/**
 * Fail-closed `ALLOWED_EMAILS` membership check (R4, KTD5).
 *
 * The allowlist is a comma-separated secret. Entries are trimmed, lowercased and
 * empty entries are dropped, so `""`, `" , "` and a trailing comma never produce
 * an empty entry that an empty email could match. An unset/blank allowlist or a
 * blank email always returns `false`.
 */
export function parseAllowlist(rawAllowlist: string | undefined | null): string[] {
  if (typeof rawAllowlist !== "string") return [];
  return rawAllowlist
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

export function isEmailAllowed(
  rawAllowlist: string | undefined | null,
  email: string | undefined | null,
): boolean {
  if (typeof email !== "string") return false;
  const normalized = email.trim().toLowerCase();
  if (!normalized) return false;
  const list = parseAllowlist(rawAllowlist);
  if (list.length === 0) return false;
  return list.includes(normalized);
}
