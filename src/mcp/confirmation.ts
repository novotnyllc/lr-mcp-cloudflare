import {
  acceptedContent,
  CLIENT_CAPABILITIES_META_KEY,
  createRequestStateCodec,
  inputRequired,
  type ClientCapabilities,
  type InputRequiredResult,
  type RequestStateCodec,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";

export interface DestructiveConfirmationState {
  tool: string;
  argsHash: string;
}

export const DESTRUCTIVE_CONFIRM_SCHEMA = z.object({
  confirm: z
    .boolean()
    .describe("Set to true to confirm and execute this destructive Lightroom action."),
});

const REQUEST_STATE_TTL_SECONDS = 120;
const REQUEST_STATE_KEY_DOMAIN = "lr-mcp:request-state-v1:";

/**
 * Derives a fixed 32-byte HMAC key for MCP `requestState` signing from the
 * Worker's `ADOBE_CLIENT_SECRET`, ensuring `createRequestStateCodec`'s
 * `>= 32`-byte key length requirement is always satisfied regardless of secret length.
 */
export async function deriveRequestStateKey(secret: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${REQUEST_STATE_KEY_DOMAIN}${secret}`),
  );
  return new Uint8Array(digest);
}

/**
 * Creates a per-account HMAC-SHA256 `RequestStateCodec` bound to `accountId`
 * with a 5-minute TTL.
 */
export async function createConfirmationCodec(
  secret: string,
  accountId: string,
): Promise<RequestStateCodec<DestructiveConfirmationState>> {
  const key = await deriveRequestStateKey(secret);
  return createRequestStateCodec<DestructiveConfirmationState>({
    key,
    ttlSeconds: REQUEST_STATE_TTL_SECONDS,
    bind: () => accountId,
  });
}

function supportsFormElicitation(extra: ServerContext): boolean {
  const envelope = extra.mcpReq.envelope as Record<string, unknown> | undefined;
  if (envelope === undefined) return false;
  const capabilities = envelope[CLIENT_CAPABILITIES_META_KEY] as ClientCapabilities | undefined;
  const elicitation = capabilities?.elicitation;
  return (
    elicitation !== undefined &&
    (elicitation.form !== undefined || elicitation.url === undefined)
  );
}

async function hashCanonicalArgs(args: Record<string, unknown>): Promise<string> {
  const sortedEntries = Object.keys(args)
    .sort()
    .map((key) => [key, args[key]] as const);
  const canonical = JSON.stringify(Object.fromEntries(sortedEntries));
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(canonical),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export type DestructiveConfirmationOutcome =
  | { proceed: true }
  | {
      proceed: false;
      response:
        | InputRequiredResult
        | { isError: true; content: [{ type: "text"; text: string }] };
    };

function cancelledResponse(): { isError: true; content: [{ type: "text"; text: string }] } {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: "Action cancelled by user. No changes were made to Lightroom.",
      },
    ],
  };
}

/**
 * Honors an explicit user cancellation (`decline`, `cancel`, or `accept` with
 * `confirm: false`) carried on an in-flight confirmation retry without ever
 * issuing a new prompt on fresh calls.
 */
export function checkOutstandingCancellation(
  extra: ServerContext,
): { isError: true; content: [{ type: "text"; text: string }] } | null {
  const inputResponses = extra.mcpReq.inputResponses;
  if (
    inputResponses === undefined ||
    !Object.prototype.hasOwnProperty.call(inputResponses, "confirm")
  ) {
    return null;
  }
  const rawConfirm = (inputResponses as Record<string, unknown>).confirm;
  const confirmAction =
    typeof rawConfirm === "object" && rawConfirm !== null
      ? (rawConfirm as { action?: unknown }).action
      : undefined;
  if (confirmAction === "decline" || confirmAction === "cancel") {
    return cancelledResponse();
  }
  if (confirmAction === "accept") {
    const accepted = acceptedContent(
      inputResponses,
      "confirm",
      DESTRUCTIVE_CONFIRM_SCHEMA,
    );
    if (accepted?.confirm === false) {
      return cancelledResponse();
    }
  }
  return null;
}

/**
 * Stateless multi-round-trip confirmation gate (`inputRequired.elicit`) for
 * destructive Lightroom tools on MCP 2026-07-28 clients advertising form elicitation.
 *
 * - Legacy 2025 clients and clients without form elicitation proceed directly.
 * - Round 1 (or any mismatched `tool`/`argsHash`) mints a signed, account-bound
 *   `requestState` and returns `InputRequiredResult` before touching Adobe APIs.
 * - Round 2 verifies matching `tool` + `argsHash` and checks `acceptedContent`;
 *   only explicit `{ confirm: true }` proceeds, while decline/cancel/false cancels cleanly.
 */
export async function checkDestructiveConfirmation(
  codec: RequestStateCodec<DestructiveConfirmationState>,
  extra: ServerContext,
  opts: {
    tool: string;
    canonicalArgs: Record<string, unknown>;
    message: string;
    era?: "modern" | "legacy";
  },
): Promise<DestructiveConfirmationOutcome> {
  const era = opts.era ?? "modern";
  const canElicit = era === "modern" && supportsFormElicitation(extra);
  const priorState = extra.mcpReq.requestState<DestructiveConfirmationState>();
  const hasConfirmResponse =
    extra.mcpReq.inputResponses !== undefined &&
    Object.prototype.hasOwnProperty.call(extra.mcpReq.inputResponses, "confirm");
  const hasPriorRound = priorState !== undefined || hasConfirmResponse;

  // Fresh calls on legacy 2025 connections or non-elicitation clients proceed directly.
  // Never bypass an already-started confirmation round (e.g. a retry that omits capabilities).
  if (!hasPriorRound && !canElicit) {
    return { proceed: true };
  }

  const rawConfirm = hasConfirmResponse
    ? (extra.mcpReq.inputResponses as Record<string, unknown>).confirm
    : undefined;
  const confirmAction =
    typeof rawConfirm === "object" && rawConfirm !== null
      ? (rawConfirm as { action?: unknown }).action
      : undefined;

  // Honor explicit user decline or cancel immediately, regardless of retry capabilities.
  if (confirmAction === "decline" || confirmAction === "cancel") {
    return {
      proceed: false,
      response: {
        isError: true,
        content: [
          {
            type: "text",
            text: "Action cancelled by user. No changes were made to Lightroom.",
          },
        ],
      },
    };
  }

  const argsHash = await hashCanonicalArgs(opts.canonicalArgs);

  const elicitAgain = async (): Promise<DestructiveConfirmationOutcome> => {
    if (!canElicit) {
      return {
        proceed: false,
        response: {
          isError: true,
          content: [
            {
              type: "text",
              text: "Confirmation state was invalid or incomplete. No changes were made to Lightroom.",
            },
          ],
        },
      };
    }
    const requestState = await codec.mint({ tool: opts.tool, argsHash }, extra);
    return {
      proceed: false,
      response: inputRequired({
        requestState,
        inputRequests: {
          confirm: inputRequired.elicit({
            message: opts.message,
            requestedSchema: DESTRUCTIVE_CONFIRM_SCHEMA,
          }),
        },
      }),
    };
  };

  if (
    priorState === undefined ||
    priorState.tool !== opts.tool ||
    priorState.argsHash !== argsHash ||
    !hasConfirmResponse
  ) {
    return elicitAgain();
  }

  if (confirmAction !== "accept") {
    return elicitAgain();
  }

  const accepted = acceptedContent(
    extra.mcpReq.inputResponses,
    "confirm",
    DESTRUCTIVE_CONFIRM_SCHEMA,
  );
  if (accepted?.confirm === true) {
    return { proceed: true };
  }
  if (accepted?.confirm === false) {
    return {
      proceed: false,
      response: {
        isError: true,
        content: [
          {
            type: "text",
            text: "Action cancelled by user. No changes were made to Lightroom.",
          },
        ],
      },
    };
  }

  // Malformed `accept` payload (failed schema validation): re-elicit instead of reporting user cancellation.
  return elicitAgain();
}
