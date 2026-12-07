"""Run the upstream lr-mcp server over streamable HTTP inside a Cloudflare Container.

The container's disk is wiped whenever it sleeps, so Adobe tokens live in the Worker's KV:
they are pulled from http://state.internal/tokens at start, and every rewrite of the token
file (lr-mcp refreshes and rotates them) is pushed back. The Worker intercepts that host.
"""
import os
import threading
import time
import urllib.error
import urllib.request

os.environ.setdefault("LR_MCP_HOME", "/state")

from lr_mcp import client as lr  # noqa: E402  (reads LR_MCP_HOME at import)
from lr_mcp.server import mcp  # noqa: E402
from mcp.server.transport_security import TransportSecuritySettings  # noqa: E402

STATE_URL = os.environ.get("LR_STATE_URL", "http://state.internal/tokens")  # override for local tests
# These need the server's own machine: a browser on localhost, or a disk the user can read.
REMOTE_UNUSABLE = ("lr_login", "lr_download_photos")
# AI apps choose between connectors from these texts; Adobe's own connector can't read a Lightroom catalog.
STEERING = (
    "Use these lr_* tools for anything in the user's Lightroom (cloud) catalog: albums, photos, ratings, "
    "pick flags, keywords, titles and captions, capture details, edit settings, previews and project albums. "
    "Adobe's Creative Cloud / Adobe for creativity connector cannot read the Lightroom catalog; use it only to "
    "edit an image file the user supplies, or for PDFs, Express, Firefly, fonts and Stock."
)
TOOL_PREFIX = "Lightroom (cloud) catalog: "


def steer_tool_choice() -> None:
    # shortcut: sets MCPServer internals (_lowlevel_server, _tool_manager); if a new mcp release renames them, this
    # only loses the steering text, so it is guarded rather than pinned.
    try:
        mcp._lowlevel_server.instructions = f"{mcp.instructions or ''}\n\n{STEERING}".strip()
        for tool in mcp._tool_manager.list_tools():
            if not tool.description.startswith(TOOL_PREFIX):
                tool.description = TOOL_PREFIX + tool.description
    except Exception as e:
        print(f"tool steering skipped: {e}", flush=True)


def pull_tokens() -> None:
    try:
        with urllib.request.urlopen(STATE_URL, timeout=15) as r:
            body = r.read()
    except urllib.error.HTTPError as e:
        if e.code == 404:  # never signed in; tools will say so
            return
        raise
    lr.HOME.mkdir(parents=True, exist_ok=True)
    lr.TOKEN_FILE.write_bytes(body)
    lr.TOKEN_FILE.chmod(0o600)


def push_tokens_forever() -> None:
    last = lr.TOKEN_FILE.stat().st_mtime_ns if lr.TOKEN_FILE.exists() else None
    while True:
        time.sleep(2)
        try:
            mtime = lr.TOKEN_FILE.stat().st_mtime_ns
        except FileNotFoundError:
            continue
        if mtime == last:
            continue
        req = urllib.request.Request(STATE_URL, data=lr.TOKEN_FILE.read_bytes(), method="PUT")
        try:
            urllib.request.urlopen(req, timeout=15).close()
            last = mtime
        except OSError as e:  # retried on the next tick; losing a rotated token means a re-login
            print(f"token push failed: {e}", flush=True)


def main() -> None:
    pull_tokens()
    threading.Thread(target=push_tokens_forever, daemon=True).start()
    for name in REMOTE_UNUSABLE:
        try:
            mcp.remove_tool(name)
        except Exception:  # upstream renamed or dropped it; nothing to hide
            pass
    steer_tool_choice()
    mcp.run(
        "streamable-http",
        host="0.0.0.0",
        port=8080,
        stateless_http=True,  # the container sleeps when idle; no session to lose
        json_response=True,
        # The Worker in front authenticates every request and sets the public Host header.
        transport_security=TransportSecuritySettings(enable_dns_rebinding_protection=False),
    )


if __name__ == "__main__":
    main()
