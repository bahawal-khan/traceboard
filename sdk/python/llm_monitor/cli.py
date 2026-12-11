"""Command line: ``llm-monitor eval run`` runs a dataset through your function and scores it on the server.

Standard library only. The flow: look up the dataset and evaluators, create an experiment with outputs "submitted", run your function
on every dataset item locally, post the outputs (200 per call), start the run, poll until it ends, print means, pass rates and
deltas against a baseline, and exit non-zero when the run failed or a ``--fail-under`` threshold was missed.

Your function and your data never leave your machine except the outputs you submit. The API key is read from the environment
(``LLM_MONITOR_API_KEY``, ``LLM_MONITOR_URL``) or flags, and is never printed.
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import os
import re
import sys
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

from ._config import ENV_API_KEY, ENV_URL, _LOCAL_HOSTS

EXIT_OK = 0
EXIT_FAILED = 1  # the run failed or was cancelled, or a threshold was missed
EXIT_USAGE = 2  # bad arguments, missing configuration, unreachable server, bad target
OUTPUTS_PER_CALL = 200
_UUID = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")


class CliError(Exception):
    """A user-facing failure: the message is printed (never a traceback) and the exit code used."""

    def __init__(self, message: str, code: int = EXIT_USAGE) -> None:
        super().__init__(message)
        self.code = code


class Api(object):
    """Minimal JSON client for /api/v1/eval. Retries 429 and 5xx a few times; never logs the key."""

    def __init__(self, base_url: str, api_key: str, *, timeout: float = 30.0, retries: int = 3, sleep: Callable[[float], None] = time.sleep) -> None:
        self._base = base_url.rstrip("/")
        self._key = api_key
        self._timeout = timeout
        self._retries = retries
        self._sleep = sleep

    def request(self, method: str, path: str, body: Any = None) -> Any:
        url = self._base + "/api/v1/eval" + path
        data = None if body is None else json.dumps(body).encode("utf-8")
        headers = {"authorization": "Bearer " + self._key, "accept": "application/json", "user-agent": "llm-monitor-cli"}
        if data is not None:
            headers["content-type"] = "application/json"
        attempt = 0
        while True:
            req = urllib.request.Request(url, data=data, method=method, headers=headers)
            try:
                with urllib.request.urlopen(req, timeout=self._timeout) as resp:  # noqa: S310 (scheme checked in resolve_connection)
                    raw = resp.read()
                    return json.loads(raw.decode("utf-8")) if raw else {}
            except urllib.error.HTTPError as e:
                detail = _error_detail(e)
                e.close()  # release the socket now, not at garbage collection (ResourceWarning)
                if e.code in (429, 500, 502, 503, 504) and attempt < self._retries:
                    attempt += 1
                    self._sleep(min(2 ** attempt, 8))
                    continue
                if e.code in (401, 403):
                    raise CliError("the server refused the API key (HTTP %d): use a key with the 'eval' scope%s" % (e.code, detail))
                raise CliError("%s %s failed: HTTP %d%s" % (method, path, e.code, detail))
            except (urllib.error.URLError, OSError) as e:
                if attempt < self._retries:
                    attempt += 1
                    self._sleep(min(2 ** attempt, 8))
                    continue
                raise CliError("cannot reach the server: %s" % getattr(e, "reason", e))


def _error_detail(e: "urllib.error.HTTPError") -> str:
    try:
        j = json.loads(e.read().decode("utf-8"))
        parts = [str(j[k]) for k in ("error", "code") if isinstance(j, dict) and k in j]
        return " (%s)" % ": ".join(parts) if parts else ""
    except Exception:  # noqa: BLE001 - the body is only a hint
        return ""


def resolve_connection(url: Optional[str], api_key: Optional[str], env: Optional[Dict[str, str]] = None, allow_insecure_http: bool = False) -> Tuple[str, str]:
    env = os.environ if env is None else env
    key = api_key or env.get(ENV_API_KEY)
    base = url or env.get(ENV_URL)
    if not key:
        raise CliError("no API key: set %s or pass --api-key" % ENV_API_KEY)
    if not base:
        raise CliError("no server URL: set %s or pass --url" % ENV_URL)
    parts = urllib.parse.urlsplit(base)
    if parts.scheme not in ("http", "https") or not parts.hostname:
        raise CliError("the server URL must be http(s)://host")
    if parts.scheme == "http" and parts.hostname not in _LOCAL_HOSTS and not allow_insecure_http:
        raise CliError("refusing to send the API key over plain http to a non-local host (use https)")
    return base, key


def load_target(spec: str) -> Callable[[Any], Any]:
    """``./app.py:function`` or ``package.module:function`` -> the callable."""
    if ":" not in spec:
        raise CliError("--target must look like ./app.py:function or package.module:function")
    where, _, attr = spec.rpartition(":")
    if not where or not attr:
        raise CliError("--target must look like ./app.py:function or package.module:function")
    if where.endswith(".py") or os.sep in where or where.startswith("."):
        path = os.path.abspath(where)
        if not os.path.isfile(path):
            raise CliError("target file not found: %s" % where)
        sys.path.insert(0, os.path.dirname(path))
        mod_spec = importlib.util.spec_from_file_location("_llm_monitor_target", path)
        if mod_spec is None or mod_spec.loader is None:
            raise CliError("cannot load target file: %s" % where)
        module = importlib.util.module_from_spec(mod_spec)
        try:
            mod_spec.loader.exec_module(module)  # type: ignore[union-attr]
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            raise CliError("importing %s failed: %s" % (where, type(e).__name__))
    else:
        sys.path.insert(0, os.getcwd())
        try:
            module = importlib.import_module(where)
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            raise CliError("importing %s failed: %s" % (where, type(e).__name__))
    fn = getattr(module, attr, None)
    if not callable(fn):
        raise CliError("%s has no callable named %s" % (where, attr))
    return fn  # type: ignore[no-any-return]


def _find(items: Sequence[Dict[str, Any]], ref: str, what: str) -> Dict[str, Any]:
    by_id = [i for i in items if i.get("id") == ref]
    if by_id:
        return by_id[0]
    named = [i for i in items if i.get("name") == ref]
    if len(named) == 1:
        return named[0]
    if len(named) > 1:
        raise CliError("%s name %r is ambiguous: pass its id" % (what, ref))
    raise CliError("no %s named or with id %r" % (what, ref))


def _jsonable(v: Any) -> Any:
    try:
        json.dumps(v)
        return v
    except (TypeError, ValueError):
        return str(v)


def collect_outputs(target: Callable[[Any], Any], items: Sequence[Dict[str, Any]], *, clock: Callable[[], float] = time.monotonic) -> List[Dict[str, Any]]:
    """Runs the function on each item's input. A raised exception becomes an error row (class name only; the traceback stays local)."""
    rows: List[Dict[str, Any]] = []
    for it in items:
        started = clock()
        row: Dict[str, Any] = {"dataset_item_id": it["id"]}
        try:
            row["output"] = _jsonable(target(it.get("input")))
        except Exception as e:  # noqa: BLE001 - any failure of the user's function is a result, not a crash
            traceback.print_exc(file=sys.stderr)
            row["error"] = "target_raised_" + type(e).__name__[:60]
        row["latency_ms"] = max(0, min(int((clock() - started) * 1000), 3_600_000))
        rows.append(row)
    return rows


def parse_thresholds(values: Sequence[str]) -> Dict[str, float]:
    out: Dict[str, float] = {}
    for v in values:
        name, sep, num = v.rpartition("=")
        if not sep or not name:
            raise CliError("--fail-under must look like evaluator=0.8")
        try:
            out[name] = float(num)
        except ValueError:
            raise CliError("--fail-under %r: %r is not a number" % (v, num))
    return out


def _fmt(v: Optional[float]) -> str:
    return "-" if v is None else "%.3f" % v


def render(experiment: Dict[str, Any], baseline: Optional[Dict[str, Any]]) -> List[str]:
    """Numbers only: status, per-evaluator mean and pass rate (with deltas against the baseline), and spend."""
    lines = ["experiment %s: %s (%d/%d units scored, %d errors)" % (experiment.get("name"), experiment.get("status"), experiment.get("scoredUnits", 0), experiment.get("unitsTotal", 0), experiment.get("errorUnits", 0))]
    base = {e["name"]: e for e in (baseline or {}).get("evaluators", [])}
    for e in experiment.get("evaluators", []):
        text = "  %-24s n=%-5d mean=%s pass=%s" % (e["name"], e["n"], _fmt(e.get("mean")), _fmt(e.get("passRate")))
        b = base.get(e["name"])
        if b is not None and e.get("mean") is not None and b.get("mean") is not None:
            text += "  (vs baseline mean %+.3f" % (e["mean"] - b["mean"])
            if e.get("passRate") is not None and b.get("passRate") is not None:
                text += ", pass %+.3f" % (e["passRate"] - b["passRate"])
            text += ")"
        if e.get("errors"):
            text += "  errors=%d" % e["errors"]
        lines.append(text)
    lines.append("spent $%.4f of $%.4f budget" % (experiment.get("spentMicro", 0) / 1e6, experiment.get("budgetMicro", 0) / 1e6))
    if experiment.get("error"):
        lines.append("stopped: %s" % experiment["error"])
    return lines


def run_eval(args: argparse.Namespace, api: Api, out: Callable[[str], None] = print, sleep: Callable[[float], None] = time.sleep) -> int:
    thresholds = parse_thresholds(args.fail_under or [])
    target = load_target(args.target)
    datasets = api.request("GET", "/datasets")["datasets"]
    dataset = _find(datasets, args.dataset, "dataset")
    evaluators = api.request("GET", "/evaluators")["evaluators"]
    wanted = [n.strip() for n in args.evaluators.split(",") if n.strip()]
    if not wanted:
        raise CliError("--evaluators needs at least one evaluator name or id")
    chosen = [_find(evaluators, w, "evaluator") for w in wanted]
    unknown = [n for n in thresholds if n not in {c["name"] for c in chosen}]
    if unknown:
        raise CliError("--fail-under names an evaluator that is not in --evaluators: %s" % ", ".join(unknown))
    baseline_ref = None
    if args.baseline:
        exps = api.request("GET", "/experiments")["experiments"]
        baseline_ref = _find(exps, args.baseline, "baseline experiment")

    items: List[Dict[str, Any]] = []
    while True:
        page = api.request("GET", "/datasets/%s/items?limit=200&offset=%d" % (dataset["id"], len(items)))
        items.extend(page["items"])
        if not page["items"] or len(items) >= page["total"]:
            break
    if not items:
        raise CliError("dataset %r has no items" % dataset.get("name"))

    body: Dict[str, Any] = {"name": args.name or "cli-%s" % time.strftime("%Y%m%d-%H%M%S"), "dataset_id": dataset["id"], "evaluator_ids": [c["id"] for c in chosen], "outputs": "submitted"}
    if args.budget is not None:
        body["budget_usd"] = args.budget
    created = api.request("POST", "/experiments", body)
    exp_id = created["id"]
    est = created.get("estimate", {})
    out("created experiment %s: %d items, estimated cost $%.4f (budget $%.4f)" % (exp_id, created.get("items", len(items)), est.get("costMicro", 0) / 1e6, est.get("budgetMicro", 0) / 1e6))
    for w in created.get("warnings", []):
        out("warning: %s" % w)

    rows = collect_outputs(target, items)
    failures = sum(1 for r in rows if "error" in r)
    for i in range(0, len(rows), OUTPUTS_PER_CALL):
        api.request("POST", "/experiments/%s/outputs" % exp_id, {"outputs": rows[i : i + OUTPUTS_PER_CALL]})
    out("ran your function on %d items (%d raised)" % (len(rows), failures))

    api.request("POST", "/experiments/%s/run" % exp_id, {})
    deadline = time.monotonic() + args.timeout
    exp: Dict[str, Any] = {}
    while True:
        exp = api.request("GET", "/experiments/%s" % exp_id)["experiment"]
        if exp.get("status") in ("completed", "failed", "cancelled"):
            break
        if time.monotonic() > deadline:
            raise CliError("timed out after %ds waiting for experiment %s (it keeps running on the server)" % (args.timeout, exp_id), EXIT_FAILED)
        sleep(args.poll)
    base_exp = api.request("GET", "/experiments/%s" % baseline_ref["id"])["experiment"] if baseline_ref else None
    for line in render(exp, base_exp):
        out(line)

    code = EXIT_OK if exp.get("status") == "completed" else EXIT_FAILED
    means = {e["name"]: e.get("mean") for e in exp.get("evaluators", [])}
    for name, floor in thresholds.items():
        got = means.get(name)
        if got is None or got < floor:
            out("FAIL: %s mean %s is below %.3f" % (name, _fmt(got), floor))
            code = EXIT_FAILED
    return code


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="llm-monitor", description="LLM Monitor command line.")
    sub = p.add_subparsers(dest="command")
    ev = sub.add_parser("eval", help="evaluation commands").add_subparsers(dest="eval_command")
    r = ev.add_parser("run", help="run a dataset through your function and score it")
    r.add_argument("--dataset", required=True, help="dataset name or id")
    r.add_argument("--target", required=True, help="./app.py:function or package.module:function; called with each item's input")
    r.add_argument("--evaluators", required=True, help="comma separated evaluator names or ids")
    r.add_argument("--name", help="experiment name (default: cli-<timestamp>)")
    r.add_argument("--baseline", help="experiment name or id to compare against")
    r.add_argument("--budget", type=float, help="budget in USD for the judge calls")
    r.add_argument("--fail-under", action="append", metavar="EVALUATOR=MEAN", help="exit 1 when the evaluator's mean score is lower (repeatable)")
    r.add_argument("--timeout", type=int, default=1800, help="seconds to wait for the run (default 1800)")
    r.add_argument("--poll", type=float, default=3.0, help="seconds between status checks")
    r.add_argument("--url", help="server URL (default: $%s)" % ENV_URL)
    r.add_argument("--api-key", help="API key (default: $%s; prefer the variable)" % ENV_API_KEY)
    r.add_argument("--allow-insecure-http", action="store_true", help="allow http to a non-local host")
    return p


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.command != "eval" or getattr(args, "eval_command", None) != "run":
        parser.print_help()
        return EXIT_USAGE
    try:
        base, key = resolve_connection(args.url, args.api_key, allow_insecure_http=args.allow_insecure_http)
        return run_eval(args, Api(base, key))
    except CliError as e:
        print("error: %s" % e, file=sys.stderr)
        return e.code
    except KeyboardInterrupt:
        print("interrupted (a started experiment keeps running on the server)", file=sys.stderr)
        return EXIT_FAILED


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
