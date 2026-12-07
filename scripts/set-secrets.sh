#!/usr/bin/env bash
# Upload the Adobe credential and the allow-list to the Worker's secrets without printing them.
#   scripts/set-secrets.sh 'you@example.com,friend@example.com'
# Reads ADOBE_CLIENT_ID / ADOBE_CLIENT_SECRET from lr-mcp's .env, which
# `uvx lr-mcp setup --from <credential>.json --delete` writes.
set -euo pipefail
[ $# -eq 1 ] || { echo "usage: $0 'email[,email...]'" >&2; exit 2; }
env_file="${LR_MCP_HOME:-${XDG_CONFIG_HOME:-$HOME/.config}/lr-mcp}/.env"
[ -f "$env_file" ] || { echo "No $env_file: run 'uvx lr-mcp setup --from <credential>.json --delete' first." >&2; exit 1; }
id=$(sed -n 's/^ADOBE_CLIENT_ID=//p' "$env_file")
secret=$(sed -n 's/^ADOBE_CLIENT_SECRET=//p' "$env_file")
[ -n "$id" ] && [ -n "$secret" ] || { echo "ADOBE_CLIENT_ID or ADOBE_CLIENT_SECRET missing in $env_file" >&2; exit 1; }

umask 077
body=$(mktemp)
trap 'rm -f "$body"' EXIT
jq -n --arg id "$id" --arg secret "$secret" --arg emails "$1" '{secrets: {
  ADOBE_CLIENT_ID: {type: "secret_text", text: $id},
  ADOBE_CLIENT_SECRET: {type: "secret_text", text: $secret},
  ALLOWED_EMAILS: {type: "secret_text", text: $emails}
}}' > "$body"
cf workers secrets bulk-edit --worker lr-mcp --body "@$body" > /dev/null
echo "Secrets set on lr-mcp (client id ${id:0:6}…, $(tr ',' '\n' <<< "$1" | grep -c @) allowed emails)."
