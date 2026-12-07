"""Run the upstream lr-mcp server over streamable HTTP inside a Cloudflare Container.

The container's disk is wiped whenever it sleeps, so Adobe tokens live in the Worker's KV:
they are pulled from http://state.internal/tokens at start, and every rewrite of the token
file (lr-mcp refreshes and rotates them) is pushed back. The Worker intercepts that host.
"""
import os
import threading
from importlib.metadata import version
import time
import urllib.error
import urllib.request

os.environ.setdefault("LR_MCP_HOME", "/state")

from lr_mcp import client as lr  # noqa: E402  (reads LR_MCP_HOME at import)
from lr_mcp.server import mcp  # noqa: E402
from mcp.server.transport_security import TransportSecuritySettings  # noqa: E402
from mcp.types import Icon, ToolAnnotations  # noqa: E402

STATE_URL = os.environ.get("LR_STATE_URL", "http://state.internal/tokens")  # override for local tests
# The deployment's public address (set by the Worker); the Worker serves the icons from it.
PUBLIC_ORIGIN = os.environ.get("PUBLIC_ORIGIN", "")
TITLE = "Lightroom MCP"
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
# lr-mcp sets no annotations, so apps treat every tool as possibly writing (ChatGPT) or unclassified (Claude).
# These hints let apps run reads without asking and flag the one destructive tool. All work only on the user's
# own catalog, so none is "open world".
READ = dict(read_only_hint=True, open_world_hint=False)
ANNOTATIONS = {
    "lr_account": ToolAnnotations(title="Lightroom account", **READ),
    "lr_list_albums": ToolAnnotations(title="List Lightroom albums", **READ),
    "lr_list_photos": ToolAnnotations(title="Find Lightroom photos", **READ),
    "lr_get_photo": ToolAnnotations(title="Lightroom photo details", **READ),
    "lr_view_photos": ToolAnnotations(title="View Lightroom photos", **READ),
    "lr_create_project_album": ToolAnnotations(
        title="Create project album", read_only_hint=False, destructive_hint=False, idempotent_hint=False,
        open_world_hint=False),
    "lr_add_to_project_album": ToolAnnotations(
        title="Add photos to project album", read_only_hint=False, destructive_hint=False, idempotent_hint=True,
        open_world_hint=False),
    "lr_delete_project_album": ToolAnnotations(
        title="Delete project album", read_only_hint=False, destructive_hint=True, idempotent_hint=True,
        open_world_hint=False),
}


def describe_tools() -> None:
    # shortcut: sets MCPServer internals (_lowlevel_server, _tool_manager); if a new mcp release renames them, this
    # only loses the steering text and hints (the smoke test then fails the deploy), so it is guarded, not pinned.
    try:
        server = mcp._lowlevel_server
        server.instructions = f"{mcp.instructions or ''}\n\n{STEERING}".strip()
        server.title = TITLE
        server.version = version("lr-mcp")  # lr-mcp leaves it empty
        icons = None
        if PUBLIC_ORIGIN:
            server.website_url = PUBLIC_ORIGIN
            icons = [Icon(src=f"{PUBLIC_ORIGIN}/icon.svg", mime_type="image/svg+xml", sizes=["any"]),
                     Icon(src=f"{PUBLIC_ORIGIN}/icon.png", mime_type="image/png", sizes=["512x512"])]
            server.icons = icons
        for tool in mcp._tool_manager.list_tools():
            if not tool.description.startswith(TOOL_PREFIX):
                tool.description = TOOL_PREFIX + tool.description
            if tool.annotations is None and tool.name in ANNOTATIONS:  # keep any upstream adds itself
                tool.annotations = ANNOTATIONS[tool.name]
            if tool.title is None and tool.annotations and tool.annotations.title:
                tool.title = tool.annotations.title
            if icons and not tool.icons:
                tool.icons = icons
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
    describe_tools()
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
