# LLM Monitor — Python SDK

Standard library only. Python 3.9+.

## Quickstart (about 2 minutes)

1. In the dashboard create a project and an API key (Project -> API keys). Copy the key once; it starts with `lm_`.
2. Install the SDK from the repository (not on PyPI yet): `pip install ./sdk/python`
3. Set the environment and add three lines:

```bash
export LLM_MONITOR_API_KEY=lm_...
export LLM_MONITOR_URL=https://your-app.vercel.app
```

```python
from llm_monitor import Monitor
from llm_monitor.integrations.openai import instrument_openai   # or .anthropic: instrument_anthropic

client = instrument_openai(OpenAI(), Monitor())    # that is it: calls now appear in the dashboard
```

No provider account yet? Run the demo, which sends a simulated support agent (traces, tools, a failing tool and a looping agent)
through the real wrappers and needs no LLM key:

```bash
python sdk/python/examples/demo.py              # sends ~80 events to your project, then open the dashboard
python sdk/python/examples/demo.py --dry-run    # no key, no network: prints what would be sent (--out events.jsonl to keep it)
```

Manual events work too:

```python
mon = Monitor()   # reads LLM_MONITOR_API_KEY and LLM_MONITOR_URL
mon.track(kind="llm", model="gpt-4o", input_tokens=120, output_tokens=40, latency_ms=830)
```

If nothing shows up: `mon.stats` (counters), `mon.config_error` (why the SDK disabled itself), and the one-time
`RuntimeWarning` printed at start-up say what is wrong. The SDK never raises into your app.

* **Never raises into your app.** Problems are counted in `mon.stats`. A missing or invalid configuration disables the SDK
  (one `RuntimeWarning` says why; `mon.config_error` has the reason; it never contains your key).
* **Never blocks on the network.** `track()` appends to a bounded in-memory queue (drops the OLDEST event when full).
  A daemon thread sends batches of up to 100 events; the remaining events are sent when the program exits
  (bounded by `exit_flush_timeout_s`, default 2 s).
* **Fork safe.** After `os.fork()` / `multiprocessing` (fork or forkserver) the child starts with an empty queue and its own
  flush thread and never re-sends the parent's events.
* **Survives outages.** A batch that fails for a transient reason (network error, timeout, 408, 429, 5xx) goes back to the
  front of the bounded queue and is retried after an exponential backoff with jitter (`retry_base_s` 1 s, up to
  `retry_max_s` 120 s), never earlier than the server's `Retry-After` (capped at `max_retry_after_s`, 60 s; a daily `quota_exceeded` 429 is honoured up to `max_quota_retry_after_s`, 15 minutes, so a blocked project is not retried every minute all day). Memory stays
  bounded (oldest events are dropped first) and events older than `max_event_age_s` (1 h) are discarded. Permanent
  failures (other 4xx, redirects) drop the batch; a 413 halves it; one event that makes the server fail is isolated and
  dropped after a few attempts. Nothing waits inside a retry loop, so your app never stalls.
* **Small requests.** Batches are split by bytes (about 200 KB) as well as by count (100) and gzip-compressed when large.
  The server's `flush_hint_ms` (clamped to 1-60 s) sets the flush interval.
* **Privacy first.** Pass raw values and the SDK keeps only SHA-256 digests:
  `mon.track(prompt=..., args=..., user_id=...)` sends `prompt_hash`, `args_hash` and `user_id_hash` and forgets the raw
  values (text is normalised first: Unicode NFC, runs of ASCII whitespace become one space, trimmed; structured values
  are hashed as canonical JSON; `hash_salt` turns the user-id hash into a keyed HMAC). Content capture is OFF by default
  (`capture_content=True` to opt in); captured content is redacted locally BEFORE it is queued (secrets, emails, card
  numbers, phone numbers; same rules as the server), then cut to 2 KB. The free-text `error` field is redacted the same
  way, because exception messages often contain emails and ids. Add your own rules with `redactor=my_function` (runs
  first). If redaction fails, the content (or error text) is dropped, never sent raw. A custom redactor must be a
  module-level function if you use multiprocessing with spawn or forkserver; otherwise pickling the Monitor fails loudly.
  Redaction is heuristic and cannot find names or free-text personal data.
* The API key is only sent over https (plain http only to localhost), redirects are never followed, and the key is
  never printed in `repr()`, logs or error labels.

## Guard

```python
from llm_monitor import Monitor, GuardConfig, GuardBlocked, trace

mon = Monitor(guard=GuardConfig(max_repeats=3, max_steps=50, max_seconds=120,
                                max_trace_usd=0.50, prices={"gpt-4o-mini": (0.15, 0.60)}))  # USD per 1M input / output tokens
try:
    with trace("agent"):
        ...                              # the 4th identical tool call, the 51st step, ... raises GuardBlocked
except GuardBlocked as stop:
    print(stop.reason, stop.detail)      # loop | steps | depth | time | budget | budget_unknown | server
```

- Checked before the step runs: `@observe` / `span` of kind `tool`, `retrieval` or `llm`, and calls through the instrumented
  OpenAI and Anthropic clients. Limits are per trace except `max_process_usd` and `max_day_usd`. Every option is optional.
- Spend is an estimate from token counts and the `prices` you pass (a dated model name uses the longest matching price key).
  A model without a price counts as 0, unless `strict_budget=True`: then, while a local budget is set, a call to a model
  without a price is refused with `budget_unknown`. Strict mode concerns the local limits only.
- The server's verdict (project budget set to block, per-run budget, kill switch) comes back with every flush and also stops
  guarded calls, until it expires (the response's `ttl_s`, never more than 5 minutes). `honour_server=False` ignores it.
- `GuardBlocked` is the only exception the SDK raises into your application. A wrong option raises `ValueError` when the
  Monitor is created, on purpose. If the platform cannot be reached, nothing is blocked because of it (fail open).
- Every stop sends one `guard.stopped` event per (trace, reason); the dashboard raises an alert from it.
- Limits: the checks run in the process that owns the Monitor (a forked child starts with fresh counters); a server verdict is
  learned with the next flush, so a few calls can slip through until then.
- `python examples/demo.py` runs a looping agent with Guard on (`--no-guard` turns it off).

## Development

```bash
cd sdk/python
python3 -m venv .venv                 # kept out of git (.gitignore)
source .venv/bin/activate             # Windows: .venv\Scripts\activate
python -m pip install -e ".[dev]"     # installs pytest; the SDK itself has no dependencies
python -m pytest                      # or, with no extra packages at all:  python -m unittest discover -s tests
```

The wrappers are also tested against the REAL `openai` and `anthropic` packages (talking to a local fake HTTP server, so no API
key and no network). Those tests are skipped unless the packages are installed; CI installs them at exact pins
(`ci/requirements-providers.txt`, dev-only: they are never a dependency of the SDK) on Python 3.9 to 3.15:

```bash
python -m pip install -r ci/requirements-providers.txt
LLM_MONITOR_REQUIRE_REAL_SDKS=1 python -m pytest   # a missing or wrong-version package now FAILS instead of skipping
```

## Traces, tools and OpenAI

```python
from openai import OpenAI
from llm_monitor import Monitor, span, observe, set_default_monitor
from llm_monitor.integrations.openai import instrument_openai

mon = Monitor()
set_default_monitor(mon)
client = instrument_openai(OpenAI())           # also AsyncOpenAI; streaming included

@observe(kind="tool")                           # one event per call; arguments are hashed, never stored
def search(q): ...

with span("support agent", kind="agent"):       # starts a trace; everything inside is a child
    search("refund policy")
    client.chat.completions.create(model="gpt-4o", messages=[...])
```

- LLM calls record the model the API reports, input/output/cached tokens, latency, time to first token (streams) and a hash of the messages. Message text is sent only if you opted in with `capture_content=True`, and is redacted locally first.
- Streams: if you did not pass `stream_options`, the wrapper adds `include_usage` so token counts exist and hides the extra usage-only chunk from you. A stream you abandon is still recorded (tag `incomplete`).
- Context follows asyncio tasks. Plain threads do not inherit it: start them with `contextvars.copy_context().run(...)`.
- Not covered yet: `responses.create`, `with_raw_response`, `beta.*`; call `instrument_openai` again on clients made with `with_options()`.

### Anthropic

```python
from anthropic import Anthropic
from llm_monitor.integrations.anthropic import instrument_anthropic

client = instrument_anthropic(Anthropic(), mon)      # also AsyncAnthropic; create(), create(stream=True) and messages.stream()
```

Anthropic reports `input_tokens` without cached tokens; the event carries the total prompt (`input + cache_read + cache_creation`) with `cache_read` as `cached_tokens`, which is what the platform's cost model expects. For `messages.stream()`, time to first token is recorded when you iterate the stream object (not `text_stream`); tokens and latency are always recorded.

## Command line: `llm-monitor eval run`

Installed with the package. Needs an API key with the `eval` scope (`LLM_MONITOR_API_KEY`, `LLM_MONITOR_URL`).

```bash
llm-monitor eval run --dataset NAME --target ./app.py:function --evaluators a,b \
  [--baseline EXPERIMENT] [--budget USD] [--fail-under evaluator=0.8] [--timeout SECONDS]
```

`function(input)` is called once per dataset item; its return value (any JSON value) is the output that gets scored. An exception
in your function becomes an error row (only the exception class name is sent). Exit code 0 = completed and thresholds met,
1 = failed, cancelled or a threshold missed, 2 = usage or connection problem.
