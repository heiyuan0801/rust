"""Run the browser tests with a disposable Rust process and a loopback upstream."""
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
sys.path.insert(0, str(HERE.parent))
from smoke import CHAT, Handler, gateway, upstream  # noqa: E402


class ConsoleRelay(Handler):
    """Accept only an explicit test prompt and the fixed synthetic probe."""

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if not self.authorized(body):
            return
        if self.path == "/v1/images/generations" and body.get("model")=="shared" and body.get("prompt")=="isolated image check":
            return self.reply(200, {"created":1,"data":[{"b64_json":"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7AAAAABJRU5ErkJggg=="}]})
        if self.path != CHAT or body["model"] != "shared":
            return self.reply(400, {"error": "Unexpected model"})
        if body["messages"][0]["content"] == "time sample":
            assert body.get('stream_options',{}).get('include_usage') is True
            self.send_response(200)
            self.send_header("Content-Type","text/event-stream")
            self.end_headers()
            for msg in ['first','second']:
                time.sleep(0.04)
                self.wfile.write(b'data: '+json.dumps({'choices':[{'index':0,'delta':{'content':msg}}]}).encode()+b'\n\n')
                self.wfile.flush()
            self.wfile.write(b'data: {"usage":{"prompt_tokens":50,"completion_tokens":18,"total_tokens":68},"choices":[]}\n\ndata: [DONE]\n\n')
            return
        if body["messages"][0]["content"] == "Reply OK":
            return self.reply(503, {"error": "Temporary outage"})
        if not any(x in json.dumps(body) for x in ("isolated browser check","isolated gemini check")) or body.get("stream"):
            return self.reply(400, {"error": "Unexpected test payload"})
        self.reply(200, {
            "id": "local-chat", "object": "chat.completion", "model": "shared",
            "choices": [{"index": 0, "message": {"role": "assistant", "content": "LOCAL_OK"}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 12, "completion_tokens": 4, "total_tokens": 16},
        })

    def do_GET(self):
        if self.path == "/v1/models":
            return super().do_GET()
        if not self.authorized():
            return
        if self.path == "/v1/usage":
            return self.reply(200, {"isValid": True, "remaining": 7.25, "unit": "USD"})
        if self.path == "/v1/sub2api/billing?include=group":
            return self.reply(200, {"object": "sub2api.key_billing", "schema_version": 1,
                                    "billing_scope": "token", "group_name": "test-plan",
                                    "group_rate_multiplier": 2, "effective_rate_multiplier": 0.75})
        self.reply(404, {})


def main():
    binary = Path(os.getenv("WG_TEST_BINARY", ROOT / "target/debug/wangguan-rs")).resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix="wangguan-ui-") as temp:
        home = Path(temp)
        calls = []
        with upstream("alpha", calls) as site, gateway(binary, home, {site.key}) as api:
            site.RequestHandlerClass = ConsoleRelay
            with socket.socket() as sock:
                sock.bind(("127.0.0.1", 0))
                web_port = sock.getsockname()[1]
            options = {
                "site": site.url,
                "siteKey": site.key,
                "gateway": f"http://127.0.0.1:{api.port}",
                "token": api.admin,
                "cache": str(home / "vite"),
                "port": web_port,
            }
            subprocess.run(["node", str(HERE / "console.mjs")], cwd=ROOT / "frontend",
                           input=json.dumps(options), text=True, check=True, timeout=190)
            assert len([c for c in calls if c[1] == "/v1/models"]) >= 2
            assert {c[1] for c in calls} == {
                "/v1/models", "/v1/usage", "/v1/sub2api/billing?include=group", CHAT, "/v1/images/generations"
            }
            chats=[c[2] for c in calls if c[1]==CHAT]
            assert len(chats)==5 and "isolated gemini check" in json.dumps(chats[2])
            assert chats[:2] == [
                {"model": "shared", "messages": [{"role": "user", "content": "Reply OK"}],
                 "max_tokens": 16, "stream": False},
                {"model":"shared","messages":[{"role":"user","content":"isolated browser check"}],
                 "max_tokens":32,"stream":False}
            ]


if __name__ == "__main__":
    main()
