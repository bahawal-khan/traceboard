"""Guard: stops a runaway agent before it burns money.

    from llm_monitor import Monitor, GuardConfig, GuardBlocked

    mon = Monitor(guard=GuardConfig(max_repeats=3, max_steps=50, max_seconds=120, max_trace_usd=0.50))
    try:
        with trace("agent", monitor=mon):
            ...                      # the 4th identical tool call, the 51st step, ... raises GuardBlocked
    except GuardBlocked as stop:
        print(stop.reason)           # "loop", "steps", "depth", "time", "budget", "budget_unknown" or "server"

What it checks, locally and before the call is made (tool, retrieval and llm spans and the instrumented OpenAI/Anthropic clients):
  * loop    the same (tool name, args hash) more than `max_repeats` times in one trace
  * steps   more than `max_steps` steps in one trace; depth: nested deeper than `max_depth`
  * time    a trace older than `max_seconds` (wall clock since its first step)
  * budget  estimated spend of a trace / of this process / of this UTC day reached its limit. The estimate needs token counts
            and `prices` (model -> (input USD per 1M tokens, output USD per 1M tokens)); a model without a price counts as 0,
            unless `strict_budget=True`, which refuses (reason "budget_unknown") a call whose model has no price while a
            local budget is set. Strict mode concerns the LOCAL limits only.
  * server  the platform's verdict that comes back with every ingest response: a project budget set to "block" or the
            project's kill switch. It stops every guarded call until it expires (the response says how long, at most 5 minutes
            without a new one) and a per-run budget stops that one trace.

Honest limits: the checks run in the process that has the Monitor. A block from the server is only learned with the next flush
(seconds), so a few calls can slip through until then; once a server block expires, calls pass again until the next report,
and a project that is still over budget is blocked again by that report. The SDK fails OPEN: if the platform cannot be reached
nothing is blocked because of it. `GuardBlocked` is the only exception the SDK ever raises into your application.
"""
from __future__ import annotations

import os
import threading
import time
from collections import OrderedDict
from datetime import datetime, timezone
from typing import Any, Dict, Mapping, Optional, Tuple

STEP_KINDS = frozenset({"tool", "llm", "retrieval"})
MAX_TRACKED_TRACES = 1_000
MAX_KEYS_PER_TRACE = 500
MAX_SERVER_BLOCK_S = 300.0
DEFAULT_SERVER_TTL_S = 60.0

REASONS = ("loop", "steps", "depth", "time", "budget", "budget_unknown", "server")
# The server alerts on these tags only (lib/guard/alerts.ts); an SDK-side reason it does not know maps to "budget" or "server".
_TAG_REASON = {"budget_unknown": "budget"}


class GuardBlocked(Exception):
    """Raised before a guarded step runs. `reason` is one of REASONS; `detail` is a short human-readable text."""

    def __init__(self, reason: str, detail: str = "") -> None:
        super().__init__("llm_monitor guard stopped the call (%s)%s" % (reason, (": " + detail) if detail else ""))
        self.reason = reason
        self.detail = detail

    def __reduce__(self) -> Any:
        return (GuardBlocked, (self.reason, self.detail))


def _pos_int(name: str, v: Any) -> Optional[int]:
    if v is None:
        return None
    if isinstance(v, bool) or not isinstance(v, int) or v < 1:
        raise ValueError("guard: %s must be a positive integer or None" % name)
    return v


def _pos_num(name: str, v: Any) -> Optional[float]:
    if v is None:
        return None
    if isinstance(v, bool) or not isinstance(v, (int, float)) or v != v or v <= 0 or v == float("inf"):
        raise ValueError("guard: %s must be a positive number or None" % name)
    return float(v)


class GuardConfig(object):
    """Limits. Every one is optional; with none set only the server's verdict applies. A wrong value raises ValueError here, at
    configuration time: a guard that silently does not guard would be worse than an error."""

    __slots__ = ("max_repeats", "max_steps", "max_depth", "max_seconds", "max_trace_usd", "max_process_usd", "max_day_usd",
                 "prices", "strict_budget", "honour_server")

    def __init__(self, *, max_repeats: Optional[int] = None, max_steps: Optional[int] = None, max_depth: Optional[int] = None,
                 max_seconds: Optional[float] = None, max_trace_usd: Optional[float] = None, max_process_usd: Optional[float] = None,
                 max_day_usd: Optional[float] = None, prices: Optional[Mapping[str, Tuple[float, float]]] = None,
                 strict_budget: bool = False, honour_server: bool = True) -> None:
        self.max_repeats = _pos_int("max_repeats", max_repeats)
        self.max_steps = _pos_int("max_steps", max_steps)
        self.max_depth = _pos_int("max_depth", max_depth)
        self.max_seconds = _pos_num("max_seconds", max_seconds)
        self.max_trace_usd = _pos_num("max_trace_usd", max_trace_usd)
        self.max_process_usd = _pos_num("max_process_usd", max_process_usd)
        self.max_day_usd = _pos_num("max_day_usd", max_day_usd)
        clean: Dict[str, Tuple[float, float]] = {}
        if prices is not None:
            if not isinstance(prices, Mapping):
                raise ValueError("guard: prices must map a model name to (input, output) USD per 1M tokens")
            for model, pair in prices.items():
                try:
                    a, b = pair
                    a, b = float(a), float(b)
                except Exception:
                    raise ValueError("guard: prices[%r] must be (input, output) USD per 1M tokens" % (model,))
                if not isinstance(model, str) or not model or a < 0 or b < 0 or a != a or b != b:
                    raise ValueError("guard: prices[%r] must be (input, output) USD per 1M tokens" % (model,))
                clean[model] = (a, b)
        self.prices = clean
        self.strict_budget = bool(strict_budget)
        self.honour_server = bool(honour_server)

    @property
    def has_budget(self) -> bool:
        return any(v is not None for v in (self.max_trace_usd, self.max_process_usd, self.max_day_usd))

    @classmethod
    def coerce(cls, value: Any) -> Optional["GuardConfig"]:
        """None/False -> no guard; True -> server verdict only; a dict -> GuardConfig(**dict); a GuardConfig as is."""
        if value is None or value is False:
            return None
        if value is True:
            return cls()
        if isinstance(value, cls):
            return value
        if isinstance(value, dict):
            try:
                return cls(**value)
            except TypeError as err:  # an unknown option name
                raise ValueError("guard: %s" % err)
        raise ValueError("guard must be a GuardConfig, a dict of its options, True or None")

    def __repr__(self) -> str:
        parts = ["%s=%r" % (k, getattr(self, k)) for k in ("max_repeats", "max_steps", "max_depth", "max_seconds", "max_trace_usd", "max_process_usd", "max_day_usd") if getattr(self, k) is not None]
        return "GuardConfig(%s)" % ", ".join(parts)

    def __getstate__(self) -> Dict[str, Any]:
        return dict((k, getattr(self, k)) for k in self.__slots__)

    def __setstate__(self, state: Dict[str, Any]) -> None:
        for k, v in state.items():
            object.__setattr__(self, k, v)


class _Trace(object):
    __slots__ = ("started", "steps", "spent", "keys", "block_until", "reported")

    def __init__(self, now: float) -> None:
        self.started = now
        self.steps = 0
        self.spent = 0.0
        self.keys: Dict[Tuple[str, str], int] = {}
        self.block_until = 0.0
        self.reported: set = set()


def _parse_iso(text: Any) -> Optional[float]:
    """Seconds from now until an ISO timestamp, or None when it is unusable."""
    if not isinstance(text, str):
        return None
    try:
        dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.timestamp() - time.time()
    except Exception:
        return None


class Guard(object):
    """The runtime half: per-trace counters (bounded, least recently used traces are forgotten), the spend estimate and the last
    server verdict. Thread safe; never raises anything but GuardBlocked."""

    def __init__(self, cfg: GuardConfig, clock: Any = None) -> None:
        self.cfg = cfg
        self._clock = clock or time.monotonic
        self._pid = os.getpid()
        self._lock = threading.Lock()
        self._traces: "OrderedDict[str, _Trace]" = OrderedDict()
        self._process_spent = 0.0
        self._day = ""
        self._day_spent = 0.0
        self._global_until = 0.0
        self._global_reason = ""
        self.blocked: Dict[str, int] = dict((r, 0) for r in REASONS)

    # ---- helpers -------------------------------------------------------------------------------------------------------
    def _guard_fork(self) -> None:
        if self._pid != os.getpid():  # a forked child: the parent's lock may be held by a thread that does not exist here
            self._pid = os.getpid()
            self._lock = threading.Lock()
            self._traces = OrderedDict()
            self._global_until = 0.0

    def _trace(self, trace_id: str, now: float) -> _Trace:
        t = self._traces.get(trace_id)
        if t is None:
            t = self._traces[trace_id] = _Trace(now)
            while len(self._traces) > MAX_TRACKED_TRACES:
                self._traces.popitem(last=False)
        else:
            self._traces.move_to_end(trace_id)
        return t

    def _price(self, model: Optional[str]) -> Optional[Tuple[float, float]]:
        if not model:
            return None
        prices = self.cfg.prices
        if model in prices:
            return prices[model]
        best = None
        for key in prices:  # a dated model name ("gpt-4o-mini-2024-07-18") uses the price of its family ("gpt-4o-mini")
            if model.startswith(key) and (best is None or len(key) > len(best)):
                best = key
        return prices[best] if best is not None else None

    def estimate_usd(self, model: Optional[str], input_tokens: Any, output_tokens: Any) -> Optional[float]:
        price = self._price(model)
        if price is None:
            return None
        tin = input_tokens if isinstance(input_tokens, int) and not isinstance(input_tokens, bool) and input_tokens > 0 else 0
        tout = output_tokens if isinstance(output_tokens, int) and not isinstance(output_tokens, bool) and output_tokens > 0 else 0
        return (tin * price[0] + tout * price[1]) / 1_000_000.0

    # ---- the check -------------------------------------------------------------------------------------------------------
    def check(self, monitor: Any, *, kind: str, name: str, args_hash: Optional[str], trace_id: Optional[str], depth: int,
              model: Optional[str] = None, parent_id: Optional[str] = None, thread_id: Optional[str] = None) -> None:
        """Raises GuardBlocked when the step must not run; otherwise counts it. Fails open on any internal error."""
        try:
            verdict = self._decide(kind, name, args_hash, trace_id, depth, model)
        except Exception:
            return
        if verdict is None:
            return
        reason, detail = verdict
        self._report(monitor, reason, trace_id, parent_id, thread_id)
        raise GuardBlocked(reason, detail)

    def _decide(self, kind: str, name: str, args_hash: Optional[str], trace_id: Optional[str], depth: int, model: Optional[str]) -> Optional[Tuple[str, str]]:
        if kind not in STEP_KINDS:
            return None
        cfg = self.cfg
        now = self._clock()
        with self._lock:
            self._guard_fork()
            if cfg.honour_server and now < self._global_until:
                return "server", self._global_reason
            t = self._trace(trace_id, now) if trace_id else None
            if t is not None and cfg.honour_server and now < t.block_until:
                return "server", "this run reached its budget on the server"
            if t is not None and cfg.max_seconds is not None and now - t.started > cfg.max_seconds:
                return "time", "the run is older than %g s" % cfg.max_seconds
            if cfg.max_depth is not None and depth > cfg.max_depth:
                return "depth", "nested deeper than %d" % cfg.max_depth
            if t is not None and cfg.max_steps is not None and t.steps >= cfg.max_steps:
                return "steps", "more than %d steps in one run" % cfg.max_steps
            key = None
            if t is not None and cfg.max_repeats is not None and args_hash and kind in ("tool", "retrieval"):
                key = (name, args_hash)
                if t.keys.get(key, 0) >= cfg.max_repeats:
                    return "loop", "%s was called with the same arguments more than %d times" % (name, cfg.max_repeats)
            if cfg.has_budget:
                if kind == "llm" and cfg.strict_budget and self._price(model) is None:
                    return "budget_unknown", "no price for model %r, and strict_budget is on" % (model,)
                if t is not None and cfg.max_trace_usd is not None and t.spent >= cfg.max_trace_usd:
                    return "budget", "this run spent its $%g" % cfg.max_trace_usd
                if cfg.max_process_usd is not None and self._process_spent >= cfg.max_process_usd:
                    return "budget", "this process spent its $%g" % cfg.max_process_usd
                if cfg.max_day_usd is not None and self._day_total() >= cfg.max_day_usd:
                    return "budget", "today's $%g budget is spent" % cfg.max_day_usd
            if t is not None:
                t.steps += 1
                if key is not None:
                    if len(t.keys) < MAX_KEYS_PER_TRACE or key in t.keys:
                        t.keys[key] = t.keys.get(key, 0) + 1
            return None

    def _day_total(self) -> float:
        today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        if today != self._day:
            self._day, self._day_spent = today, 0.0
        return self._day_spent

    def _report(self, monitor: Any, reason: str, trace_id: Optional[str], parent_id: Optional[str], thread_id: Optional[str]) -> None:
        """Counts the block and sends ONE `guard.stopped` event per (trace, reason): the dashboard raises an alert from it."""
        first = True
        with self._lock:
            self.blocked[reason] = self.blocked.get(reason, 0) + 1
            if trace_id:
                t = self._traces.get(trace_id)
                if t is not None:
                    first = reason not in t.reported
                    t.reported.add(reason)
        if not first:
            return
        try:
            fields: Dict[str, Any] = {"kind": "custom", "name": "guard.stopped", "status": "error",
                                      "tags": ["guard", "guard:" + _TAG_REASON.get(reason, reason)]}
            if trace_id:
                fields["trace_id"] = trace_id
            if parent_id:
                fields["parent_id"] = parent_id
            if thread_id:
                fields["thread_id"] = thread_id
            monitor.track(**fields)
        except Exception:
            pass

    # ---- cost ------------------------------------------------------------------------------------------------------------
    def record(self, fields: Mapping[str, Any]) -> None:
        """Called for every event the Monitor tracks: adds the estimated cost of an llm event to the trace, the process and the day."""
        try:
            if not self.cfg.has_budget or fields.get("kind", "llm") != "llm":
                return
            cost = self.estimate_usd(fields.get("model"), fields.get("input_tokens"), fields.get("output_tokens"))
            if not cost:
                return
            trace_id = fields.get("trace_id")
            with self._lock:
                self._guard_fork()
                self._process_spent += cost
                self._day_total()
                self._day_spent += cost
                if isinstance(trace_id, str) and trace_id:
                    self._trace(trace_id, self._clock()).spent += cost
        except Exception:
            pass

    # ---- the server's verdict --------------------------------------------------------------------------------------------
    def apply_server(self, verdict: Any) -> None:
        """Reads `guard` from an ingest response. A block is kept until it expires (at most MAX_SERVER_BLOCK_S, or the
        response's own `ttl_s`/`until`, whichever is shorter); an "ok" never clears one, so a duplicate-only batch cannot lift it."""
        try:
            if not self.cfg.honour_server or not isinstance(verdict, dict) or verdict.get("status") != "block":
                return
            ttl = verdict.get("ttl_s")
            ttl = float(ttl) if isinstance(ttl, (int, float)) and not isinstance(ttl, bool) and ttl == ttl and ttl > 0 else DEFAULT_SERVER_TTL_S
            seconds = min(ttl, MAX_SERVER_BLOCK_S)
            left = _parse_iso(verdict.get("until"))
            if left is not None and left > 0:
                seconds = min(seconds, left)
            now = self._clock()
            expires = now + seconds
            exceeded = verdict.get("exceeded")
            project_wide = verdict.get("reason") == "kill_switch"
            trace_ids = []
            if isinstance(exceeded, list):
                for e in exceeded:
                    if not isinstance(e, dict) or e.get("action") != "block":
                        continue
                    if e.get("scope") == "trace" and isinstance(e.get("period_key"), str):
                        trace_ids.append(e["period_key"])
                    else:
                        project_wide = True
            elif verdict.get("reason") == "budget":
                project_wide = True
            with self._lock:
                self._guard_fork()
                if project_wide:
                    self._global_until = max(self._global_until, expires)
                    self._global_reason = "the project's kill switch is on" if verdict.get("reason") == "kill_switch" else "the project's budget is reached"
                for tid in trace_ids[:50]:
                    self._trace(tid, now).block_until = max(self._trace(tid, now).block_until, expires)
        except Exception:
            pass

    def snapshot(self) -> Dict[str, Any]:
        with self._lock:
            return {"blocked": dict(self.blocked), "traces_tracked": len(self._traces),
                    "process_spent_usd": round(self._process_spent, 6), "server_block": self._clock() < self._global_until}
