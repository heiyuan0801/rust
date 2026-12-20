"""Run from the project root: python3 tests/smoke.py ./target/debug/wangguan-rs"""

import argparse
import json
import os
import secrets
import socket
import subprocess
import tempfile
import threading
import time
from contextlib import closing, contextmanager
from http.client import HTTPConnection, HTTPException
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


HOST = "127.0.0.1"
CHAT = "/v1/chat/completions"
RESPONSES = "/v1/responses"
SUCCESS = range(200, 300)
DENIED = (401, 403)
CLIENT_HEADERS = {"Cookie": "session=private-cookie", "X-Api-Key": "private-header"}


def check(condition, message):
    if not condition:
        raise AssertionError(message)


def result(path, model, site):
    if path == CHAT:
        fields = {"object": "chat.completion", "choices": [{"index": 0, "message": {"role": "assistant", "content": site}}]}
    else:
        fields = {"object": "response", "status": "completed", "output": []}
    return {"id": "test-" + site, "model": model, **fields}


def frames(path):
    if path == CHAT:
        return b'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n', b"data: [DONE]\n\n"
    return (
        b'event: response.created\ndata: {"type":"response.created"}\n\n',
        b'event: response.completed\ndata: {"type":"response.completed"}\n\n',
    )


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, status, data):
        body = json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Set-Cookie", "session=" + self.server.key)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def authorized(self, body=None):
        site = self.server
        site.calls.append((site.name, self.path, body))
        if self.headers.get_all("Authorization") != ["Bearer " + site.key] or any(
            name in self.headers for name in CLIENT_HEADERS
        ):
            self.reply(401, {"error": "incorrect credentials or leaked client headers"})
            return False
        return True

    def do_GET(self):
        if not self.authorized():
            return
        if self.path != "/v1/models":
            return self.reply(404, {"error": "wrong models path"})
        if self.server.sync_failed:
            return self.reply(503, {"error": "model discovery rejected " + self.server.key})
        data = [{"id": model, "object": "model"} for model in self.server.models]
        self.reply(200, {"object": "list", "data": data})

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if not self.authorized(body):
            return
        if self.path not in (CHAT, RESPONSES):
            return self.reply(404, {"error": "wrong inference path"})
        if self.server.failure_status:
            return self.reply(self.server.failure_status, {"error": "rejected " + self.server.key})
        if not body.get("stream"):
            return self.reply(200, result(self.path, body["model"], self.server.name))

        first, last = frames(self.path)
        gate = self.server.gate
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        self.wfile.write(first)
        self.wfile.flush()
        # The client must receive the first frame before we send the rest.
        if gate.wait(10):
            self.wfile.write(last)


@contextmanager
def upstream(name, calls):
    with ThreadingHTTPServer((HOST, 0), Handler) as site:
        site.name = name
        site.key = "mock-" + secrets.token_hex(16)
        site.models = ["shared", name + "-only"]
        site.url = f"http://{HOST}:{site.server_port}"
        site.calls = calls
        site.sync_failed = False
        site.failure_status = None
        site.gate = threading.Event()
        thread = threading.Thread(target=site.serve_forever, args=(0.05,), daemon=True)
        thread.start()
        try:
            yield site
        finally:
            site.gate.set()
            site.shutdown()
            thread.join()


class Gateway:
    def __init__(self, port, private):
        self.port = port
        self.private = private

    @contextmanager
    def response(self, method, path, token=None, body=None, expected=SUCCESS):
        headers = {}
        if token:
            headers["Authorization"] = "Bearer " + token
        if body is not None:
            headers["Content-Type"] = "application/json"
            body = json.dumps(body).encode()
        if path in (CHAT, RESPONSES):
            headers.update(CLIENT_HEADERS)
        with closing(HTTPConnection(HOST, self.port, timeout=5)) as conn:
            conn.request(method, path, body, headers)
            with conn.getresponse() as response:
                check(response.status in expected, f"{method} {path} returned HTTP {response.status}")
                self.redacted(str(response.headers).encode(), path)
                yield response

    def redacted(self, body, path):
        check(all(value.encode() not in body for value in self.private), f"secret exposed by {path}")

    def request(self, method, path, token=None, body=None, expected=SUCCESS):
        with self.response(method, path, token, body, expected) as response:
            data = response.read()
            self.redacted(data, path)
            if data and response.status in SUCCESS:
                return json.loads(data)

    def stream(self, path, token, body, site):
        first, last = frames(path)
        site.gate = threading.Event()
        try:
            with self.response("POST", path, token, body) as response:
                check(response.headers.get_content_type() == "text/event-stream", f"wrong MIME type on {path}")
                check(response.read(len(first)) == first, f"changed first frame on {path}")
                site.gate.set()
                check(response.read() == last, f"changed final frame on {path}")
        except TimeoutError as error:
            raise AssertionError(f"{path} timed out, check SSE buffering") from error
        finally:
            site.gate.set()


@contextmanager
def gateway(binary, home, private):
    with socket.socket() as sock:
        sock.bind((HOST, 0))
        port = sock.getsockname()[1]
    api = Gateway(port, private)
    env = {"WG_HOME": str(home), "WG_PORT": str(port), "HOME": str(home),
           "PATH": os.defpath, "NO_PROXY": HOST, "no_proxy": HOST}
    # Only the native PG test harness supplies this pair. Never inherit a production URL.
    schema = os.environ.get("WG_TEST_PG_SCHEMA", "")
    if schema.startswith("wg_test_") and os.environ.get("WG_TEST_POSTGRES_URL"):
        env["WG_PG_SCHEMA"] = schema
        env["WG_DATABASE_URL"] = os.environ["WG_TEST_POSTGRES_URL"]
    with subprocess.Popen([binary], cwd=home, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as proc:
        try:
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                check(proc.poll() is None, f"gateway exited during startup ({proc.returncode})")
                try:
                    token = (home / "admin.token").read_text().strip()
                    if token:
                        private.add(token)
                        with api.response("GET", "/health") as response:
                            response.read()
                        api.admin = token
                        break
                except (OSError, HTTPException):
                    pass
                time.sleep(0.05)
            else:
                raise AssertionError("gateway did not create admin.token and serve /health within 10s")
            yield api
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=6)
            except subprocess.TimeoutExpired:
                proc.kill()


def models(api, key):
    rows = api.request("GET", "/v1/models", key)["data"]
    return sorted(row["id"] for row in rows)


def wait_for_history(api):
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        if api.request("GET", "/admin/requests", api.admin)["data"]:
            return
        time.sleep(0.05)
    raise AssertionError("missing request history after 5s")


def exercise(binary, home, first, second, calls):
    private = {first.key, second.key, *CLIENT_HEADERS.values()}
    with gateway(binary, home, private) as api:
        admin = api.admin
        request = api.request
        for path in ("/admin/keys", "/v1/models"):
            for token in (None, "bogus-token"):
                request("GET", path, token, expected=DENIED)
        request("GET", "/v1/models", admin, expected=DENIED)

        main, isolated = [request("POST", "/admin/groups", admin, {"name": name})["id"]
                          for name in ("main", "isolated")]
        for priority, site, suffix, groups in [(1, first, "", [main]), (2, second, "/v1", [main, isolated])]:
            row = request("POST", "/admin/upstreams", admin, {
                "name": site.name, "base_url": site.url + suffix, "api_key": site.key,
                "group_ids": groups, "enabled": True, "priority": priority,
            })
            site.id = row["id"]
            check(sorted(row["models"]) == sorted(site.models), f"{site.name} discovery failed")
        check(len(request("GET", "/admin/upstreams", admin)["data"]) == 2, "missing upstream")

        keys = []
        for group, name in [(main, "full"), (isolated, "limited")]:
            row = request("POST", "/admin/keys", admin, {"name": name, "group_id": group})
            check(row["key"] and row["key"] not in private, "missing or reused downstream key")
            private.add(row["key"])
            keys.append((row["id"], row["key"]))
        (_, full), (limited_id, limited) = keys
        check(len(request("GET", "/admin/keys", admin)["data"]) == 2, "missing downstream key")
        request("GET", "/admin/keys", limited, expected=DENIED)
        check(models(api, full) == sorted(set(first.models + second.models)), "incorrect model union")
        check(models(api, limited) == sorted(second.models), "incorrect group visibility")
        only = first.models[1]
        check(request("GET", "/v1/models/" + only, full)["id"] == only, "model lookup failed")
        calls.clear()
        request("GET", "/v1/models/" + only, limited, expected=(403, 404))
        chat = {"model": "shared", "messages": [{"role": "user", "content": "hello"}], "temperature": 0.25}
        request("POST", CHAT, limited, {**chat, "model": only}, expected=(400, 403, 404))
        check(not calls, "isolated key reached an unauthorized model")
        request("POST", CHAT, limited, chat)
        check(calls == [(second.name, CHAT, chat)], "shared model escaped the key's group")
        print("OK  authentication, discovery, group isolation and credential masking")

        reply = {"model": "shared", "input": "hello", "metadata": {"test": "original"}}
        for path, body in [(CHAT, chat), (RESPONSES, reply)]:
            calls.clear()
            check(request("POST", path, full, body) == result(path, "shared", first.name), f"changed JSON from {path}")
            stream_body = {**body, "stream": True}
            api.stream(path, full, stream_body, first)
            check(calls == [(first.name, path, body), (first.name, path, stream_body)], f"wrong route or payload on {path}")
        print("OK  JSON and incremental SSE on both endpoints")

        first.sync_failed = True
        base = f"/admin/upstreams/{first.id}"
        calls.clear()
        request("POST", base + "/sync", admin, expected=range(500, 600))
        check(calls == [(first.name, "/v1/models", None)], "sync did not reach the selected upstream")
        check(only in models(api, full), "failed sync discarded previous models")
        first.sync_failed = False
        first.models[1] = "replacement"
        request("POST", base + "/sync", admin)
        check(models(api, full) == sorted(set(first.models + second.models)), "sync did not replace stale models")

        first.failure_status = 400
        calls.clear()
        request("POST", CHAT, full, chat, expected=(400,))
        check(calls == [(first.name, CHAT, chat)], "client error was retried")
        first.failure_status = 502
        calls.clear()
        check(request("POST", CHAT, full, chat) == result(CHAT, "shared", second.name), "failover response mismatch")
        check(calls == [(first.name, CHAT, chat), (second.name, CHAT, chat)], "incorrect failover order")
        first.failure_status = 429
        stream_body = {**reply, "stream": True}
        calls.clear()
        api.stream(RESPONSES, full, stream_body, second)
        check(calls == [(first.name, RESPONSES, stream_body), (second.name, RESPONSES, stream_body)],
              "incorrect streaming failover order")
        first.failure_status = None
        calls.clear()
        request("POST", CHAT, full, chat)
        check(calls == [(second.name, CHAT, chat)], "rate-limited upstream was retried immediately")
        wait_for_history(api)
        request("PATCH", base, admin, {"enabled": False})
        check(models(api, full) == sorted(second.models), "disabled upstream is still visible")
        request("PATCH", f"/admin/keys/{limited_id}", admin, {"enabled": False})
        request("GET", "/v1/models", limited, expected=DENIED)
        print("OK  resync, 400/502/429 handling, request history and disabling")

    with gateway(binary, home, private) as api:
        check(api.admin == admin, "admin token changed after restart")
        check(api.request("GET", "/admin/requests", admin)["data"], "request history lost on restart")
        check(models(api, full) == sorted(second.models), "routes did not persist")
        api.request("GET", "/v1/models", limited, expected=DENIED)
        calls.clear()
        api.request("POST", RESPONSES, full, reply)
        check(calls == [(second.name, RESPONSES, reply)], "unexpected route after restart")
        print("OK  persisted credentials, permissions, routing and history after restart")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    args = parser.parse_args()
    calls = []
    with tempfile.TemporaryDirectory(prefix="wangguan-rs-smoke-") as directory:
        with upstream("alpha", calls) as first, upstream("beta", calls) as second:
            exercise(args.binary.resolve(strict=True), Path(directory), first, second, calls)


if __name__ == "__main__":
    main()
