"""Exercise routing through a disposable gateway and three loopback relays."""

import argparse
import tempfile
import time
from contextlib import ExitStack
from pathlib import Path

from smoke import CHAT, CLIENT_HEADERS, DENIED, RESPONSES, Handler, check, gateway, result, upstream


MODEL = "shared"
CHAT_BODY = {"model": MODEL, "messages": [{"role": "user", "content": "route check"}]}
PROBE_BODY = {"model": MODEL, "input": "Reply OK", "stream": False, "store": False, "max_output_tokens": 16}
POLICY = {
    "strategy": "lowest_cost", "breaker_enabled": True, "failure_threshold": 1,
    "cooldown_seconds": 10, "recovery_threshold": 1, "probe_enabled": False, "probe_interval_minutes": 5,
}


class RoutingHandler(Handler):
    def do_GET(self):
        site = self.server
        if self.path == "/v1/models":
            return super().do_GET()
        if not self.authorized():
            return
        if site.name == "budget":
            if self.path == "/v1/usage":
                return self.reply(200, {"isValid": True, "remaining": site.balance, "unit": "USD"})
            if self.path == "/v1/sub2api/billing?include=group":
                return self.reply(200, {
                    "object": "sub2api.key_billing", "schema_version": 1, "billing_scope": "token",
                    "group_name": "regular", "group_rate_multiplier": 3, "effective_rate_multiplier": 0.5,
                })
        if site.name == "unpriced" and self.path == "/api/usage/token/":
            # A very low group rate alone must never undercut a known effective price.
            return self.reply(200, {"success": True, "data": {"total_available": 6000, "group_ratio": 0.1}})
        return self.reply(404, {"error": "unexpected billing endpoint"})

    def reply(self, status, data):
        if self.path == RESPONSES and status == 200:
            data["output"] = [{"type": "message", "role": "assistant",
                               "content": [{"type": "output_text", "text": "OK"}]}]
        super().reply(status, data)


def eventually(condition, failure, seconds=15):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if condition():
            return
        time.sleep(0.15)
    raise AssertionError(f"{failure} after {seconds}s")


def exercise(api, calls, unpriced, standard, budget):
    def admin(method, path, body=None):
        return api.request(method, "/admin" + path, api.admin, body)

    def group_and_key(name):
        group = admin("POST", "/groups", {"name": name})["id"]
        token = admin("POST", "/keys", {"name": name, "group_id": group})["key"]
        api.private.add(token)
        return group, token

    def set_policy(group, policy):
        row = next(g for g in admin("GET", "/groups")["data"] if g["id"] == group)
        revision = row["policy_revision"]
        saved = admin("PUT", f"/groups/{group}/policy?revision={revision}", policy)
        check(saved["policy"] == policy and saved["policy_revision"] > revision, "policy not updated")

    def register(site, groups, **config):
        site.RequestHandlerClass = RoutingHandler
        row = admin("POST", "/upstreams", {
            "name": site.name, "base_url": site.url, "api_key": site.key,
            "group_ids": groups, "enabled": True, "priority": 1, "models": [MODEL], **config,
        })
        site.id = row["id"]

    def target(group, site):
        rows = admin("GET", f"/routing?group_id={group}")["data"]
        check(all(row["group_id"] == group for row in rows), "routing view mixed groups")
        matches = [row for row in rows if row["upstream_id"] == site.id and row["model"] == MODEL]
        check(len(matches) == 1, f"missing or duplicate route for {site.name}")
        return matches[0]

    def action(group, name, site):
        admin("POST", f"/groups/{group}/{name}", {"upstream_id": site.id, "model": MODEL})

    def route(key, *sites):
        start = len(calls)
        response = api.request("POST", CHAT, key, CHAT_BODY)
        actual = [name for name, path, body in calls[start:] if path == CHAT and body == CHAT_BODY]
        expected = [site.name for site in sites]
        check(actual == expected, f"expected relay order {expected}, got {actual}")
        check(response == result(CHAT, MODEL, expected[-1]), "wrong relay response")

    def refresh():
        return admin("POST", f"/upstreams/{budget.id}/billing")["billing"]

    main, key = group_and_key("cost")
    other, other_key = group_and_key("independent")
    api.request("GET", f"/admin/routing?group_id={main}", key, expected=DENIED)
    set_policy(main, POLICY)
    api.request("PUT", f"/admin/groups/{main}/policy?revision=1", api.admin, POLICY, expected=(409,))
    api.request("PUT", f"/admin/groups/{main}/policy", api.admin,
                {**POLICY, "probe_interval_minutes": 0}, expected=(400,))
    # Deliberately register in reverse cost order, with all priorities equal.
    register(unpriced, [main], billing_provider="newapi")
    register(standard, [main], manual_multiplier=2)
    budget.balance = 25
    register(budget, [main, other], billing_provider="sub2api", reserve=5, manual_multiplier=0,
             probe_model=MODEL, probe_endpoint="responses")
    quote = refresh()
    check(quote["balance"] == 25 and quote["group_ratio"] == 3 and quote["multiplier"] == 0.5
          and quote["price_source"] == "effective", "wrong Sub2API effective price")
    route(key, budget)
    route(key, budget)

    budget.failure_status = 503
    route(key, budget, standard)
    budget.failure_status = None
    opened = target(main, budget)["health"]
    check(opened["state"] == "open" and opened["retry_at"] - opened["last_checked_at"] == 10,
          "one failure did not start a ten-second cooldown")
    route(key, standard)
    route(other_key, budget)
    check(target(main, budget)["health"]["state"] == "open", "success in another group closed the breaker")
    standard.failure_status = 503
    route(key, standard, unpriced)
    standard.failure_status = None
    action(main, "reset", standard)
    check(target(main, standard)["health"]["state"] == "unknown", "manual reset did not clear health")
    print("OK  lowest effective cost, unknown price last, failover, group isolation and reset")

    # Overlap the first scheduler cycle with the cooldown. No manual New API
    # sync or Responses call has been made, so only the worker can satisfy this.
    action(other, "reset", budget)
    set_policy(other, {**POLICY, "probe_enabled": True, "probe_interval_minutes": 1})
    automatic = (unpriced.name, "/api/usage/token/", None)
    probe = (budget.name, RESPONSES, PROBE_BODY)
    eventually(lambda: automatic in calls and probe in calls, "missing background sync or scheduled probe")
    eventually(lambda: target(other, budget)["health"]["state"] == "healthy", "scheduled probe failed")
    eventually(lambda: admin("GET", f"/upstreams/{unpriced.id}")["billing"]["checked_at"],
               "automatic quote not saved")
    quote = admin("GET", f"/upstreams/{unpriced.id}")["billing"]
    check(quote["balance"] == 6000 and quote["group_ratio"] == 0.1 and quote["multiplier"] is None
          and quote["price_source"] == "unknown", "New API group rate treated as a usable price")
    print("OK  background New API sync and scheduled Responses probe")

    eventually(lambda: target(main, budget)["health"]["state"] == "half_open", "missing half-open trial")
    route(key, budget)
    check(target(main, budget)["health"]["state"] == "healthy", "successful trial did not recover")

    def recorded_transitions():
        events = admin("GET", f"/routing?group_id={main}")["events"]
        kinds = {event["kind"] for event in events if event["upstream_id"] == budget.id}
        return {"opened", "recovered"} <= kinds

    eventually(recorded_transitions, "missing breaker transition events", seconds=5)
    before = calls.count(probe)
    action(main, "probe", budget)
    check(calls.count(probe) == before + 1, "manual probe did not reach the requested upstream")

    budget.balance = 4
    check(refresh()["balance"] == 4, "missing low balance")
    check(target(main, budget)["blocked_reason"] == "low_balance", "reserve did not block the route")
    route(key, standard)
    budget.balance = 40
    check(refresh()["balance"] == 40, "missing replenished balance")
    check(not target(main, budget)["blocked_reason"], "replenished route remained blocked")
    route(key, budget)
    print("OK  half-open recovery, breaker history, reserve exclusion and restored balance")

    def audited():
        history = admin("GET", f"/requests?group_id={main}")["data"]
        return any(row["strategy"] == "lowest_cost" and row["price_source"] == "effective"
                   and row["multiplier"] == 0.5 and row["status"] == 503 for row in history)
    eventually(audited, "lost the failed attempt's original decision", seconds=5)
    admin("PATCH", f"/upstreams/{standard.id}", {"enabled": False})
    admin("PATCH", f"/upstreams/{unpriced.id}", {"enabled": False})
    budget.balance = 5
    refresh()
    start = len(calls)
    api.request("POST", CHAT, key, CHAT_BODY, expected=(503,))
    api.request("POST", f"/admin/groups/{main}/probe", api.admin,
                {"upstream_id":budget.id,"model":MODEL}, expected=(409,))
    check(not any(path in (CHAT, RESPONSES) for _,path,_ in calls[start:]), "low balance triggered paid traffic")
    print("OK  policy revisions, decision history, all blocked and no billable call at reserve")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    binary = parser.parse_args().binary.resolve(strict=True)
    calls = []
    with ExitStack() as stack:
        home = stack.enter_context(tempfile.TemporaryDirectory(prefix="wangguan-rs-routing-"))
        sites = [stack.enter_context(upstream(name, calls)) for name in ("unpriced", "standard", "budget")]
        private = {site.key for site in sites} | set(CLIENT_HEADERS.values())
        api = stack.enter_context(gateway(binary, Path(home), private))
        exercise(api, calls, *sites)


if __name__ == "__main__":
    main()
