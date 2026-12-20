"""Exercise metering against two temporary, loopback-only HTTP relays."""

import json
import sys
import tempfile
from contextlib import ExitStack
from pathlib import Path

from smoke import CHAT, CLIENT_HEADERS, Handler, check, gateway, models, upstream


class UsageRelay(Handler):
    def do_GET(self):
        if not self.authorized():
            return
        if self.path == "/v1/videos/vid_meter":
            return self.reply(200, {"model": self.server.name, "id": "vid_meter", "status": "completed",
                                    "usage": {"input_tokens": 500, "output_tokens": 200}})
        return self.reply(404, {"error": "unknown resource"})

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if not self.authorized(body):
            return
        if self.path == "/v1/videos" and body.get("model") == self.server.name:
            return self.reply(200, {"model": self.server.name, "id": "vid_meter", "status": "queued"})
        if body.get("model") != self.server.name or self.path != CHAT:
            return self.reply(400, {"error": "alias not resolved"})
        if self.server.failure_status:
            return self.reply(503, {"error": "first upstream unavailable"})
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        self.wfile.write(b'data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n')
        self.wfile.flush()
        if self.server.gate.wait(10):
            self.wfile.write(b'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n')
            frame = (b'data: {"choices":[],"usage":{"prompt_tokens":20,"completion_tokens":5,'
                     b'"total_tokens":25,"prompt_tokens_details":{"cached_tokens":10}}}\n\n')
            self.wfile.write(frame + frame + b"data: [DONE]\n\n")


def exercise(api, calls, first, second):
    def admin(method, path, body=None):
        return api.request(method, "/admin" + path, api.admin, body)

    group = admin("POST", "/groups", {"name": "meter"})["id"]
    key = admin("POST", "/keys", {"name": "meter", "group_id": group})
    token = key["key"]
    api.private.add(token)
    policy_path = f"/keys/{key['id']}/policy"
    for priority, site in enumerate((first, second), 1):
        site.RequestHandlerClass = UsageRelay
        row = admin("POST", "/upstreams", {
            "name": site.name, "base_url": site.url, "api_key": site.key, "priority": priority,
            "models": [site.name], "group_ids": [group], "manual_multiplier": priority / 4,
        })
        site.id = row["id"]
        admin("PUT", f"/upstreams/{site.id}/options", {
            "revision": row["revision"], "base_url": row["base_url"],
            "options": {"aliases": {"public-model": site.name}, "aliases_only": True},
        })
    first.failure_status = 503
    admin("PUT", "/prices", {
        "model": "public-model", "input": 2, "output": 6, "cache_read": 1, "sale_multiplier": 1.5,
    })
    admin("PUT", policy_path + "?revision=0", {
        "max_requests": 1, "max_cost": 1, "max_concurrency": 1, "sale_multiplier": 2,
        "allowed_models": ["public-*"], "allowed_upstreams": [first.id, second.id],
    })
    check(models(api, token) == ["public-model"], "native names leaked through alias-only policy")
    market = admin("GET", "/marketplace")["data"]
    check(len(market) == 1 and market[0]["model"] == "public-model" and
          [u["actual_model"] for u in market[0]["upstreams"]] == [first.name, second.name],
          "market and effective aliases disagree")
    payload = {"model": "public-model", "stream": True, "stream_options": {"include_usage": True},
               "max_tokens": 32, "messages": [{"role": "user", "content": "billing"}]}
    try:
        with api.response("POST", CHAT, token, payload) as response:
            check(b"hi" in response.readline(), "stream never started")
            rid = response.headers["x-request-id"]
            pending = admin("GET", policy_path)
            check(pending["active"] == 1 and pending["held_cost"] > 0, "reservation lost across stream")
            api.request("POST", CHAT, token, payload, expected=(429,))
            second.gate.set()
            check(b"[DONE]" in response.read(), "stream did not terminate")
    finally:
        second.gate.set()
    check([name for name, path, _ in calls if path == CHAT] == [first.name, second.name],
          "quota rejected traffic reached the upstream or failover did not occur")
    rows = admin("GET", f"/usage/requests?request_id={rid}")["data"]
    check(len(rows) == 1 and rows[0]["state"] == "completed" and rows[0]["upstream_id"] == second.id,
          "a retry created an extra logical charge or selected the wrong upstream")
    total = admin("GET", f"/usage?by=model&key_id={key['id']}")["total"]
    check([total[k] for k in ("requests", "input_tokens", "output_tokens", "cache_read_tokens",
                              "total_tokens")] == [1, 10, 5, 10, 25], "duplicate or missing final usage")
    check([total[k] for k in ("cost", "revenue", "profit")] == [0.00003, 0.00018, 0.00015],
          "purchase, sale or margin mismatch")
    final = admin("GET", policy_path)
    check(final["active"] == 0 and final["held_cost"] == 0 and final["used_requests"] == 1 and
          final["used_cost"] == total["revenue"], "key quota differs from the usage ledger")
    print("OK  alias-only market, failover, streaming usage, budget protection and margin")

    # A status poll can contain a copy of usage and must not repeat the charge.
    admin("PUT", policy_path, {"allowed_upstreams": [second.id], "max_cost": 1})
    admin("PUT", "/prices", {"model": "public-model", "per_request": 0.25})
    api.request("POST", "/v1/videos", token, {"model": "public-model", "prompt": "meter test"})
    for _ in range(2):
        api.request("GET", "/v1/videos/vid_meter", token)
    total = admin("GET", "/usage?by=model")["total"]
    check(total["resource_requests"] == 2 and total["requests"] == 4, "missing resource reads")
    check(total["total_tokens"] == 25 and total["revenue"] == 0.25018, "status poll charged twice")
    print("OK  flat-price request and repeated resource polls with historical usage")


def main():
    binary = Path(sys.argv[1]).resolve(strict=True)
    calls = []
    with ExitStack() as stack:
        home = Path(stack.enter_context(tempfile.TemporaryDirectory(prefix="wg-meter-")))
        sites = [stack.enter_context(upstream(name, calls)) for name in ("primary", "backup")]
        private = {site.key for site in sites} | set(CLIENT_HEADERS.values())
        api = stack.enter_context(gateway(binary, home, private))
        exercise(api, calls, *sites)


if __name__ == "__main__":
    main()
