import { acceptedContent, type ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";

const DESTRUCTIVE_CONFIRM_SCHEMA = z.object({
  confirm: z
    .boolean()
    .describe("Set to true to confirm and execute this destructive Lightroom action."),
});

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
 * Honors an in-flight confirmation response carried on a retry from a pre-deploy
 * prompt without ever issuing a new prompt on fresh calls. Any retry carrying
 * `requestState`, `inputResponses`, or SDK-dropped `inputResponses` entries
 * other than an explicit `{ confirm: true }` acceptance cancels cleanly.
 */
export function checkOutstandingCancellation(
  extra: ServerContext,
): { isError: true; content: [{ type: "text"; text: string }] } | null {
  const hasRetryContext =
    extra.mcpReq.inputResponses !== undefined ||
    extra.mcpReq.requestState() !== undefined ||
    (extra.mcpReq.droppedInputResponseKeys?.length ?? 0) > 0;
  if (!hasRetryContext) {
    return null;
  }
  const accepted = acceptedContent(
    extra.mcpReq.inputResponses,
    "confirm",
    DESTRUCTIVE_CONFIRM_SCHEMA,
  );
  if (accepted?.confirm !== true) {
    return cancelledResponse();
  }
  return null;
}
