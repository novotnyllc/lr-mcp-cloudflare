"""Start serve.py against a stand-in token store and check what an MCP client would see.

CI runs this before every deploy, so a new lr-mcp release that breaks the wrapper (renamed
tools, a changed MCP API) fails the workflow instead of replacing the running server.
Run locally with lr-mcp installed: python container/smoke_test.py
"""
import http.server
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request

PORT = 8080
EXPECTED_TOOLS = {"lr_account", "lr_list_albums", "lr_list_photos", "lr_get_photo", "lr_view_photos"}
HIDDEN_TOOLS = {"lr_login", "lr_download_photos"}
pushed = []


class TokenStore(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = b'{"access_token":"a","refresh_token":"r","obtained_at":9999999999,"expires_in":86400}'
        self.send_response(200)
        self.end_headers()
        self.wfile.write(body)

    def do_PUT(self):
        pushed.append(self.rfile.read(int(self.headers["Content-Length"])))
        self.send_response(204)
        self.end_headers()

    def log_message(self, *a):
        pass


def rpc(method, params=None, id_=1):
    req = urllib.request.Request(
        f"http://127.0.0.1:{PORT}/mcp",
        data=json.dumps({"jsonrpc": "2.0", "id": id_, "method": method, "params": params or {}}).encode(),
        headers={"Content-Type": "application/json", "Accept": "application/json, text/event-stream",
                 "MCP-Protocol-Version": "2025-06-18"},
    )
    with urllib.request.urlopen(req, timeout=10) as r:
        return json.load(r)["result"]


def main():
    store = http.server.HTTPServer(("127.0.0.1", 0), TokenStore)
    threading.Thread(target=store.serve_forever, daemon=True).start()
    home = tempfile.mkdtemp()
    env = {**os.environ, "LR_MCP_HOME": home, "LR_STATE_URL": f"http://127.0.0.1:{store.server_port}/tokens",
           "ADOBE_CLIENT_ID": "test", "ADOBE_CLIENT_SECRET": "test", "PUBLIC_ORIGIN": "https://lr.example.com"}
    server = subprocess.Popen([sys.executable, os.path.join(os.path.dirname(__file__), "serve.py")], env=env)
    try:
        for _ in range(60):
            try:
                init = rpc("initialize", {"protocolVersion": "2025-06-18", "capabilities": {},
                                          "clientInfo": {"name": "smoke", "version": "1"}})
                break
            except OSError:
                time.sleep(0.5)
        else:
            sys.exit("serve.py did not start")
        listed = rpc("tools/list", id_=2)["tools"]
        tools = {t["name"]: t["description"] for t in listed}
        hints = {t["name"]: t.get("annotations") or {} for t in listed}
        assert EXPECTED_TOOLS <= tools.keys(), f"missing tools: {EXPECTED_TOOLS - tools.keys()}"
        assert not HIDDEN_TOOLS & tools.keys(), f"tools that should be hidden: {HIDDEN_TOOLS & tools.keys()}"
        assert all(hints[n].get("readOnlyHint") is True for n in EXPECTED_TOOLS), "read-only hints missing"
        assert hints.get("lr_delete_project_album", {}).get("destructiveHint") is True, "destructive hint missing"
        assert all(d.startswith("Lightroom (cloud) catalog: ") for d in tools.values()), "tool steering missing"
        assert "Adobe's Creative Cloud" in (init.get("instructions") or ""), "server instructions steering missing"
        info = init["serverInfo"]
        assert info.get("title") == "Lightroom MCP" and info.get("version"), f"server identity missing: {info}"
        assert [i["src"] for i in info.get("icons", [])] == [
            "https://lr.example.com/icon.svg", "https://lr.example.com/icon.png"], "server icons missing"
        assert all(t.get("title") and t.get("icons") for t in listed), "tool titles or icons missing"
        with open(os.path.join(home, ".tokens.json"), "w") as f:  # simulate a refresh by lr-mcp
            f.write('{"access_token":"b"}')
        for _ in range(20):
            if pushed:
                break
            time.sleep(0.5)
        assert pushed, "a rewritten token file was not pushed back to the store"
        print(f"ok: {len(tools)} tools, steering and hints present, token sync works")
    finally:
        server.terminate()


if __name__ == "__main__":
    main()
