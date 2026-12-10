from __future__ import annotations

import pickle
import unittest
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace as NS

from _fake_openai import StubMonitor
from _helpers import API_KEY, FakeTransport
from llm_monitor import Guard, GuardBlocked, GuardConfig, Monitor, observe, span, trace
from llm_monitor.guard import MAX_SERVER_BLOCK_S
from llm_monitor.integrations.openai import instrument_openai
from llm_monitor._transport import SendResult


class Clock(object):
    def __init__(self) -> None:
        self.t = 1000.0

    def __call__(self) -> float:
        return self.t


def mon_with(**guard):
    m = StubMonitor()
    m.guard = Guard(GuardConfig(**guard))
    return m


def stops(m):
    return [e for e in m.events if e.get("name") == "guard.stopped"]


class TestConfig(unittest.TestCase):
    def test_invalid_values_raise_at_configuration_time(self):
        for bad in ({"max_repeats": 0}, {"max_steps": -1}, {"max_repeats": True}, {"max_seconds": 0}, {"max_trace_usd": float("nan")},
                    {"max_day_usd": "5"}, {"prices": {"m": (1,)}}, {"prices": {"m": (-1, 2)}}, {"prices": 5}):
            with self.assertRaises(ValueError, msg=str(bad)):
                GuardConfig(**bad)

    def test_coerce(self):
        self.assertIsNone(GuardConfig.coerce(None))
        self.assertIsNone(GuardConfig.coerce(False))
        self.assertIsInstance(GuardConfig.coerce(True), GuardConfig)
        self.assertEqual(GuardConfig.coerce({"max_steps": 3}).max_steps, 3)
        with self.assertRaises(ValueError):
            GuardConfig.coerce("yes")
        with self.assertRaises(ValueError):
            GuardConfig.coerce({"nope": 1})

    def test_picklable_and_exception_picklable(self):
        c = pickle.loads(pickle.dumps(GuardConfig(max_repeats=2, prices={"m": (1.0, 2.0)})))
        self.assertEqual((c.max_repeats, c.prices), (2, {"m": (1.0, 2.0)}))
        e = pickle.loads(pickle.dumps(GuardBlocked("loop", "x")))
        self.assertEqual((e.reason, e.detail), ("loop", "x"))

    def test_monitor_rejects_a_bad_guard_option_loudly(self):
        with self.assertRaises(ValueError):
            Monitor(API_KEY, "https://example.test", transport=FakeTransport(), guard={"max_steps": 0})


class TestLocalLimits(unittest.TestCase):
    def test_loop_same_tool_same_args_more_than_max_repeats(self):
        m = mon_with(max_repeats=2)

        @observe("search", kind="tool", monitor=m)
        def search(q):
            return q

        with trace("run", monitor=m):
            search("a")
            search("a")
            search("b")  # different arguments: its own count
            with self.assertRaises(GuardBlocked) as cm:
                search("a")
        self.assertEqual(cm.exception.reason, "loop")
        self.assertEqual(len(stops(m)), 1)
        self.assertEqual(stops(m)[0]["tags"], ["guard", "guard:loop"])
        self.assertEqual(stops(m)[0]["status"], "error")
        # the blocked call did not run and left no span behind: only the 3 allowed calls and the root were recorded
        self.assertEqual(len([e for e in m.events if e["name"] == "search"]), 3)

    def test_loop_is_per_trace(self):
        m = mon_with(max_repeats=1)

        @observe("search", kind="tool", monitor=m)
        def search(q):
            return q

        for _ in range(3):
            with trace("run", monitor=m):
                search("a")  # a new trace every time: never blocked

    def test_steps_and_only_step_kinds_count(self):
        m = mon_with(max_steps=3)
        with trace("run", monitor=m):
            with span("x", kind="custom", monitor=m):
                pass
            for i in range(3):
                with span("t%d" % i, kind="tool", monitor=m):
                    pass
            with self.assertRaises(GuardBlocked) as cm:
                with span("t3", kind="tool", monitor=m):
                    pass
        self.assertEqual(cm.exception.reason, "steps")

    def test_depth(self):
        m = mon_with(max_depth=2)
        with trace("run", monitor=m):  # depth 0
            with span("a", kind="tool", monitor=m):  # 1
                with span("b", kind="tool", monitor=m):  # 2
                    with self.assertRaises(GuardBlocked) as cm:
                        with span("c", kind="tool", monitor=m):  # 3
                            pass
        self.assertEqual(cm.exception.reason, "depth")

    def test_time_since_the_first_step_of_the_trace(self):
        clock = Clock()
        m = StubMonitor()
        m.guard = Guard(GuardConfig(max_seconds=10), clock=clock)
        with trace("run", monitor=m):
            with span("a", kind="tool", monitor=m):
                pass
            clock.t += 9
            with span("b", kind="tool", monitor=m):
                pass
            clock.t += 2
            with self.assertRaises(GuardBlocked) as cm:
                with span("c", kind="tool", monitor=m):
                    pass
        self.assertEqual(cm.exception.reason, "time")

    def test_the_block_is_raised_to_the_host_and_the_stack_is_clean_afterwards(self):
        from llm_monitor._context import current_ids
        m = mon_with(max_steps=1)
        try:
            with trace("run", monitor=m):
                with span("a", kind="tool", monitor=m):
                    pass
                with span("b", kind="tool", monitor=m):
                    pass
        except GuardBlocked:
            pass
        self.assertEqual(current_ids(), {})

    def test_one_stop_event_per_trace_and_reason(self):
        m = mon_with(max_steps=1)
        with trace("run", monitor=m):
            with span("a", kind="tool", monitor=m):
                pass
            for _ in range(5):
                with self.assertRaises(GuardBlocked):
                    with span("b", kind="tool", monitor=m):
                        pass
        self.assertEqual(len(stops(m)), 1)
        self.assertEqual(m.guard.snapshot()["blocked"]["steps"], 5)

    def test_internal_errors_fail_open(self):
        m = mon_with(max_steps=1)
        m.guard._decide = lambda *a, **k: 1 / 0  # type: ignore[assignment]
        with trace("run", monitor=m):
            for _ in range(3):
                with span("a", kind="tool", monitor=m):
                    pass

    def test_a_broken_monitor_track_does_not_hide_the_block(self):
        m = mon_with(max_steps=1)
        m.raises = True
        with self.assertRaises(GuardBlocked):
            with trace("run", monitor=m):
                pass  # the root is not a step
                with span("a", kind="tool", monitor=m):
                    pass
                with span("b", kind="tool", monitor=m):
                    pass

    def test_no_guard_no_effect_and_no_limits_no_effect(self):
        m = StubMonitor()
        with trace("run", monitor=m):
            for _ in range(50):
                with span("a", kind="tool", monitor=m):
                    pass
        m2 = mon_with()
        with trace("run", monitor=m2):
            for _ in range(50):
                with span("a", kind="tool", monitor=m2):
                    pass


class TestBudget(unittest.TestCase):
    PRICES = {"gpt-4o-mini": (1_000_000.0, 2_000_000.0)}  # $1 per input token, $2 per output token: easy arithmetic

    def test_trace_budget_uses_token_counts_and_prefix_prices(self):
        m = mon_with(max_trace_usd=10, prices=self.PRICES)
        with trace("run", monitor=m):
            m.guard.record({"kind": "llm", "model": "gpt-4o-mini-2024-07-18", "input_tokens": 4, "output_tokens": 3, "trace_id": _tid()})
            with self.assertRaises(GuardBlocked) as cm:
                with span("a", kind="tool", monitor=m):
                    pass
        self.assertEqual(cm.exception.reason, "budget")

    def test_process_and_day_budgets_span_traces(self):
        for key in ("max_process_usd", "max_day_usd"):
            m = mon_with(prices=self.PRICES, **{key: 5})
            m.guard.record({"kind": "llm", "model": "gpt-4o-mini", "input_tokens": 5, "output_tokens": 0, "trace_id": "t1"})
            with self.assertRaises(GuardBlocked, msg=key):
                with trace("other", monitor=m):
                    with span("a", kind="tool", monitor=m):
                        pass

    def test_unknown_model_counts_zero_unless_strict(self):
        m = mon_with(max_trace_usd=1, prices=self.PRICES)
        m.guard.record({"kind": "llm", "model": "mystery", "input_tokens": 10 ** 6, "output_tokens": 10 ** 6, "trace_id": "t"})
        self.assertEqual(m.guard.snapshot()["process_spent_usd"], 0.0)
        s = mon_with(max_trace_usd=1, prices=self.PRICES, strict_budget=True)
        with trace("run", monitor=s):
            with self.assertRaises(GuardBlocked) as cm:
                from llm_monitor._context import gate_call
                gate_call(s, "llm", "llm", model="mystery")
            self.assertEqual(cm.exception.reason, "budget_unknown")
            self.assertEqual(stops(s)[0]["tags"], ["guard", "guard:budget"])  # the server knows "budget", not "budget_unknown"
            gate_call(s, "llm", "llm", model="gpt-4o-mini")  # priced: fine

    def test_strict_budget_needs_a_local_budget(self):
        s = mon_with(prices=self.PRICES, strict_budget=True)
        from llm_monitor._context import gate_call
        with trace("run", monitor=s):
            gate_call(s, "llm", "llm", model="mystery")

    def test_non_llm_and_garbage_events_do_not_cost(self):
        m = mon_with(max_process_usd=1, prices=self.PRICES)
        for f in ({"kind": "tool", "model": "gpt-4o-mini", "input_tokens": 9}, {"kind": "llm", "model": "gpt-4o-mini", "input_tokens": "x"},
                  {"kind": "llm", "model": "gpt-4o-mini", "input_tokens": True}, {"kind": "llm"}, {}):
            m.guard.record(f)
        self.assertEqual(m.guard.snapshot()["process_spent_usd"], 0.0)

    def test_monitor_track_feeds_the_estimate(self):
        mon = Monitor(API_KEY, "https://example.test", transport=FakeTransport(), guard=GuardConfig(max_process_usd=5, prices=self.PRICES))
        mon.track(kind="llm", model="gpt-4o-mini", input_tokens=3, output_tokens=1)
        self.assertEqual(mon.stats["guard"]["process_spent_usd"], 5.0)
        mon.shutdown()

    def test_a_disabled_monitor_still_guards_locally(self):
        mon = Monitor(None, None, guard=GuardConfig(max_steps=1))
        self.assertFalse(mon.enabled)
        with trace("run", monitor=mon):
            with span("a", kind="tool", monitor=mon):
                pass
            with self.assertRaises(GuardBlocked):
                with span("b", kind="tool", monitor=mon):
                    pass


def _tid():
    from llm_monitor._context import current_frame
    return current_frame().trace_id


class TestServerVerdict(unittest.TestCase):
    def setUp(self):
        self.clock = Clock()
        self.m = StubMonitor()
        self.m.guard = Guard(GuardConfig(), clock=self.clock)

    def blocked(self, tid="t"):
        try:
            self.m.guard.check(self.m, kind="tool", name="x", args_hash=None, trace_id=tid, depth=0)
            return None
        except GuardBlocked as e:
            return e.reason

    def test_kill_switch_blocks_everything_until_it_expires(self):
        self.m.guard.apply_server({"status": "block", "reason": "kill_switch", "exceeded": [], "ttl_s": 60})
        self.assertEqual(self.blocked(), "server")
        self.assertEqual(self.blocked("other"), "server")
        self.clock.t += 61
        self.assertIsNone(self.blocked())

    def test_an_ok_verdict_never_clears_a_block(self):
        self.m.guard.apply_server({"status": "block", "reason": "kill_switch", "exceeded": [], "ttl_s": 60})
        self.m.guard.apply_server({"status": "ok", "exceeded": [], "ttl_s": 60})
        self.assertEqual(self.blocked(), "server")

    def test_project_budget_block_uses_the_shorter_of_ttl_and_until(self):
        until = (datetime.now(timezone.utc) + timedelta(seconds=20)).isoformat().replace("+00:00", "Z")
        self.m.guard.apply_server({"status": "block", "reason": "budget", "until": until, "ttl_s": 60,
                                   "exceeded": [{"budget_id": "b", "scope": "project", "period": "day", "period_key": "2026-12-10", "action": "block"}]})
        self.assertEqual(self.blocked(), "server")
        self.clock.t += 25
        self.assertIsNone(self.blocked())

    def test_ttl_is_capped_and_garbage_is_ignored(self):
        self.m.guard.apply_server({"status": "block", "reason": "kill_switch", "exceeded": [], "ttl_s": 10 ** 9})
        self.clock.t += MAX_SERVER_BLOCK_S + 1
        self.assertIsNone(self.blocked())
        for bad in (None, 5, "block", [], {"status": "block", "ttl_s": "x", "reason": "kill_switch", "exceeded": 7}, {"status": "alert"}):
            self.m.guard.apply_server(bad)  # never raises
        self.clock.t += 1000
        self.assertIsNone(self.blocked())

    def test_a_per_run_block_stops_only_that_trace(self):
        self.m.guard.apply_server({"status": "block", "reason": "budget", "ttl_s": 60,
                                   "exceeded": [{"budget_id": "b", "scope": "trace", "period": "run", "period_key": "bad-trace", "action": "block"}]})
        self.assertEqual(self.blocked("bad-trace"), "server")
        self.assertIsNone(self.blocked("good-trace"))

    def test_an_alert_only_budget_blocks_nothing(self):
        self.m.guard.apply_server({"status": "alert", "exceeded": [{"scope": "project", "action": "alert"}], "ttl_s": 60})
        self.assertIsNone(self.blocked())

    def test_honour_server_false_ignores_it(self):
        g = Guard(GuardConfig(honour_server=False), clock=self.clock)
        g.apply_server({"status": "block", "reason": "kill_switch", "exceeded": [], "ttl_s": 60})
        g.check(self.m, kind="tool", name="x", args_hash=None, trace_id="t", depth=0)

    def test_the_response_of_a_real_flush_reaches_the_guard(self):
        class T(FakeTransport):
            def send(self, events):
                super().send(events)
                return SendResult(True, 202, {"accepted": len(events), "duplicates": 0, "rejected": [],
                                              "guard": {"status": "block", "reason": "kill_switch", "exceeded": [], "ttl_s": 60}}, None, None)

        mon = Monitor(API_KEY, "https://example.test", transport=T(), guard=GuardConfig(max_steps=1000))
        mon.track(kind="custom", name="x")
        self.assertTrue(mon.flush(5))
        self.assertTrue(mon.stats["guard"]["server_block"])
        with self.assertRaises(GuardBlocked) as cm:
            with trace("run", monitor=mon):
                with span("a", kind="tool", monitor=mon):
                    pass
        self.assertEqual(cm.exception.reason, "server")
        mon.shutdown()

    def test_an_api_that_cannot_be_reached_blocks_nothing(self):
        mon = Monitor(API_KEY, "https://example.test", transport=FakeTransport(ok=False), guard=GuardConfig(max_steps=1000))
        mon.track(kind="custom", name="x")
        mon.flush(1)
        with trace("run", monitor=mon):
            with span("a", kind="tool", monitor=mon):
                pass
        self.assertFalse(mon.stats["guard"]["server_block"])
        mon.shutdown()


class _Completions(object):
    def create(self, **kw):
        return NS(model=kw.get("model"), usage=NS(prompt_tokens=3, completion_tokens=1, total_tokens=4, prompt_tokens_details=None),
                  choices=[NS(message=NS(role="assistant", content="hi"), finish_reason="stop")])


class TestProviderWrapper(unittest.TestCase):
    def test_the_instrumented_client_is_stopped_before_the_call(self):
        calls = []

        class C(_Completions):
            def create(self, **kw):
                calls.append(kw)
                return super().create(**kw)

        mon = Monitor(API_KEY, "https://example.test", transport=FakeTransport(), guard=GuardConfig(max_steps=2))
        client = instrument_openai(NS(chat=NS(completions=C())), mon)
        with trace("run", monitor=mon):
            client.chat.completions.create(model="gpt-4o-mini", messages=[])
            client.chat.completions.create(model="gpt-4o-mini", messages=[])
            with self.assertRaises(GuardBlocked) as cm:
                client.chat.completions.create(model="gpt-4o-mini", messages=[])
        self.assertEqual(cm.exception.reason, "steps")
        self.assertEqual(len(calls), 2)  # the third provider call never happened
        mon.shutdown()

    def test_budget_from_real_token_counts_stops_the_next_call(self):
        mon = Monitor(API_KEY, "https://example.test", transport=FakeTransport(),
                      guard=GuardConfig(max_trace_usd=5, prices={"gpt-4o-mini": (1_000_000.0, 1_000_000.0)}))
        client = instrument_openai(NS(chat=NS(completions=_Completions())), mon)
        with trace("run", monitor=mon):
            client.chat.completions.create(model="gpt-4o-mini", messages=[])  # 3 + 1 tokens = $4
            client.chat.completions.create(model="gpt-4o-mini", messages=[])  # $8 total
            with self.assertRaises(GuardBlocked) as cm:
                client.chat.completions.create(model="gpt-4o-mini", messages=[])
        self.assertEqual(cm.exception.reason, "budget")
        mon.shutdown()

    def test_without_guard_nothing_changes(self):
        mon = Monitor(API_KEY, "https://example.test", transport=FakeTransport())
        client = instrument_openai(NS(chat=NS(completions=_Completions())), mon)
        with trace("run", monitor=mon):
            for _ in range(5):
                client.chat.completions.create(model="gpt-4o-mini", messages=[])
        mon.shutdown()


class TestDemo(unittest.TestCase):
    def test_the_looping_demo_run_is_stopped(self):
        import importlib.util
        import os
        here = os.path.dirname(os.path.abspath(__file__))
        spec = importlib.util.spec_from_file_location("demo_guard", os.path.join(here, "..", "examples", "demo.py"))
        demo = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(demo)
        t = FakeTransport()
        mon = Monitor(API_KEY, "https://example.test", transport=t, guard=GuardConfig(max_repeats=demo.GUARD_MAX_REPEATS))
        done = demo.run_demo(mon, runs=2)
        mon.flush(5)
        ev = t.all_events()
        self.assertEqual(done["guard_stopped"], 1)
        searches = [e for e in ev if e["name"] == "search_docs"]
        loop = [e for e in searches if e["trace_id"] in {x["trace_id"] for x in ev if x["name"] == "support-agent (looping)"}]
        self.assertEqual(len(loop), demo.GUARD_MAX_REPEATS)
        stopped = [e for e in ev if e["name"] == "guard.stopped"]
        self.assertEqual(len(stopped), 1)
        self.assertIn("guard:loop", stopped[0]["tags"])
        self.assertEqual(stopped[0]["trace_id"], loop[0]["trace_id"])
        mon.shutdown()


if __name__ == "__main__":
    unittest.main()
