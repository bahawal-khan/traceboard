"""The `llm-monitor eval run` command against a fake /api/v1/eval server on 127.0.0.1 (real HTTP, real child interpreter for the exit codes)."""
import io
import json
import os
import subprocess
import sys
import tempfile
import textwrap
import threading
import unittest
from contextlib import redirect_stderr, redirect_stdout
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Dict, List

from llm_monitor import cli

SDK_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
KEY = "lm_" + "K" * 43
EXP = "11111111-1111-4111-8111-111111111111"
BASE = "22222222-2222-4222-8222-222222222222"
ITEMS = [{"id": "00000000-0000-4000-8000-00000000000%d" % i, "input": "q%d" % i, "expected": "a%d" % i} for i in range(1, 4)]


class FakeEval(object):
    def __init__(self, final_status: str = "completed", means: Any = 0.5, flaky: int = 0) -> None:
        self.requests: List[Dict[str, Any]] = []
        self.final_status = final_status
        self.means = means
        self.flaky = flaky  # first N requests answer 503
        outer = self

        class H(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def _send(self, status: int, body: Any) -> None:
                payload = json.dumps(body).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def _handle(self, method: str) -> None:
                length = int(self.headers.get("Content-Length") or 0)
                body = json.loads(self.rfile.read(length).decode()) if length else None
                outer.requests.append({"method": method, "path": self.path, "body": body, "auth": self.headers.get("authorization")})
                if outer.flaky > 0:
                    outer.flaky -= 1
                    return self._send(503, {"error": "busy"})
                if self.headers.get("authorization") != "Bearer " + KEY:
                    return self._send(401, {"error": "unauthorized"})
                p = self.path.split("?")[0]
                if p == "/api/v1/eval/datasets":
                    return self._send(200, {"datasets": [{"id": "d1", "name": "capitals"}]})
                if p == "/api/v1/eval/evaluators":
                    return self._send(200, {"evaluators": [{"id": "e1", "name": "exact"}, {"id": "e2", "name": "judge"}]})
                if p == "/api/v1/eval/datasets/d1/items":
                    return self._send(200, {"items": ITEMS, "total": len(ITEMS)})
                if p == "/api/v1/eval/experiments" and method == "GET":
                    return self._send(200, {"experiments": [{"id": BASE, "name": "main-baseline", "status": "completed"}]})
                if p == "/api/v1/eval/experiments" and method == "POST":
                    return self._send(201, {"id": EXP, "items": 3, "estimate": {"units": 6, "judgeUnits": 3, "costMicro": 1200, "budgetMicro": 2_000_000}, "warnings": []})
                if p.endswith("/outputs"):
                    return self._send(200, {"updated": len(body["outputs"])})
                if p.endswith("/run"):
                    return self._send(200, {"queuedJobs": 1, "units": 6})
                if p == "/api/v1/eval/experiments/" + BASE:
                    return self._send(200, {"experiment": _exp("main-baseline", "completed", 0.4, 0.4)})
                if p == "/api/v1/eval/experiments/" + EXP:
                    polls = sum(1 for r in outer.requests if r["path"] == "/api/v1/eval/experiments/" + EXP)
                    status = "running" if polls == 1 else outer.final_status
                    return self._send(200, {"experiment": _exp("cli", status, outer.means, outer.means)})
                self._send(404, {"error": "not_found"})

            def do_GET(self) -> None:  # noqa: N802
                self._handle("GET")

            def do_POST(self) -> None:  # noqa: N802
                self._handle("POST")

            def log_message(self, *a: Any) -> None:
                pass

        self._srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
        self._srv.daemon_threads = True
        self._t = threading.Thread(target=self._srv.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)

    @property
    def url(self) -> str:
        return "http://127.0.0.1:%d" % self._srv.server_address[1]

    def __enter__(self) -> "FakeEval":
        self._t.start()
        return self

    def __exit__(self, *e: Any) -> None:
        self._srv.shutdown()
        self._srv.server_close()


def _exp(name: str, status: str, mean: float, pass_rate: float) -> Dict[str, Any]:
    return {"name": name, "status": status, "error": None if status != "failed" else "budget_exceeded", "scoredUnits": 6, "unitsTotal": 6, "errorUnits": 0, "spentMicro": 1000, "budgetMicro": 2_000_000,
            "evaluators": [{"name": "exact", "n": 3, "mean": mean, "passRate": pass_rate, "errors": 0}, {"name": "judge", "n": 3, "mean": mean, "passRate": pass_rate, "errors": 0}]}


def write_app(body: str) -> str:
    d = tempfile.mkdtemp()
    path = os.path.join(d, "app.py")
    with open(path, "w") as f:
        f.write(textwrap.dedent(body))
    return path


GOOD_APP = """
    def answer(q):
        if q == "q2":
            raise ValueError("secret-in-message")
        return {"text": "ok-" + q}
"""


def run_cli(args: List[str], env_url: str, extra_env: Dict[str, str] = None) -> "subprocess.CompletedProcess[str]":
    env = dict(os.environ, LLM_MONITOR_API_KEY=KEY, LLM_MONITOR_URL=env_url, PYTHONPATH=SDK_ROOT)
    env.update(extra_env or {})
    return subprocess.run([sys.executable, "-m", "llm_monitor.cli"] + args, env=env, capture_output=True, text=True, timeout=60)


class TestCliEvalRun(unittest.TestCase):
    def test_runs_the_function_posts_outputs_and_prints_numbers_with_baseline_deltas(self):
        app = write_app(GOOD_APP)
        with FakeEval() as srv:
            p = run_cli(["eval", "run", "--dataset", "capitals", "--target", app + ":answer", "--evaluators", "exact,judge", "--baseline", "main-baseline", "--poll", "0.05", "--budget", "2"], srv.url)
            self.assertEqual(p.returncode, 0, p.stderr)
            self.assertIn("exact", p.stdout)
            self.assertIn("mean=0.500", p.stdout)
            self.assertIn("vs baseline mean +0.100", p.stdout)
            self.assertIn("ran your function on 3 items (1 raised)", p.stdout)
            create = [r for r in srv.requests if r["method"] == "POST" and r["path"] == "/api/v1/eval/experiments"][0]["body"]
            self.assertEqual(create["outputs"], "submitted")
            self.assertEqual(create["evaluator_ids"], ["e1", "e2"])
            self.assertEqual(create["budget_usd"], 2.0)
            posted = [r for r in srv.requests if r["path"].endswith("/outputs")][0]["body"]["outputs"]
            self.assertEqual([o["dataset_item_id"] for o in posted], [i["id"] for i in ITEMS])
            self.assertEqual(posted[0]["output"], {"text": "ok-q1"})
            self.assertEqual(posted[1]["error"], "target_raised_ValueError")  # the class only, never the message
            self.assertNotIn("secret-in-message", json.dumps(srv.requests))
            order = [r["path"].rsplit("/", 1)[-1] for r in srv.requests if r["method"] == "POST"]
            self.assertEqual(order, ["experiments", "outputs", "run"])
            self.assertNotIn(KEY, p.stdout + p.stderr)

    def test_exit_codes_for_a_failed_run_a_missed_threshold_and_a_met_one(self):
        app = write_app("def answer(q):\n    return q\n")
        base = ["eval", "run", "--dataset", "capitals", "--target", app + ":answer", "--evaluators", "exact", "--poll", "0.05"]
        with FakeEval(final_status="failed") as srv:
            p = run_cli(base, srv.url)
            self.assertEqual(p.returncode, 1)
            self.assertIn("stopped: budget_exceeded", p.stdout)
        with FakeEval(means=0.5) as srv:
            p = run_cli(base + ["--fail-under", "exact=0.8"], srv.url)
            self.assertEqual(p.returncode, 1)
            self.assertIn("FAIL: exact mean 0.500 is below 0.800", p.stdout)
        with FakeEval(means=0.9) as srv:
            self.assertEqual(run_cli(base + ["--fail-under", "exact=0.8"], srv.url).returncode, 0)

    def test_usage_errors_exit_two_without_a_traceback(self):
        app = write_app("def answer(q):\n    return q\n")
        with FakeEval() as srv:
            for args, needle in (
                (["--dataset", "nope", "--target", app + ":answer", "--evaluators", "exact"], "no dataset named or with id 'nope'"),
                (["--dataset", "capitals", "--target", app + ":missing", "--evaluators", "exact"], "no callable named missing"),
                (["--dataset", "capitals", "--target", "nocolon", "--evaluators", "exact"], "--target must look like"),
                (["--dataset", "capitals", "--target", app + ":answer", "--evaluators", "ghost"], "no evaluator named"),
                (["--dataset", "capitals", "--target", app + ":answer", "--evaluators", "exact", "--fail-under", "judge=0.5"], "not in --evaluators"),
                (["--dataset", "capitals", "--target", app + ":answer", "--evaluators", "exact", "--fail-under", "exact"], "evaluator=0.8"),
            ):
                p = run_cli(["eval", "run"] + args, srv.url)
                self.assertEqual(p.returncode, 2, (args, p.stdout, p.stderr))
                self.assertIn(needle, p.stderr)
                self.assertNotIn("Traceback", p.stderr)
            self.assertEqual([r for r in srv.requests if r["method"] == "POST"], [])  # nothing was created by a bad invocation

    def test_a_wrong_key_is_explained_and_configuration_is_checked(self):
        app = write_app("def answer(q):\n    return q\n")
        args = ["eval", "run", "--dataset", "capitals", "--target", app + ":answer", "--evaluators", "exact"]
        with FakeEval() as srv:
            p = run_cli(args, srv.url, {"LLM_MONITOR_API_KEY": "lm_" + "W" * 43})
            self.assertEqual(p.returncode, 2)
            self.assertIn("'eval' scope", p.stderr)
            self.assertNotIn("W" * 43, p.stdout + p.stderr)
            p = run_cli(args, srv.url, {"LLM_MONITOR_API_KEY": ""})
            self.assertEqual(p.returncode, 2)
            self.assertIn("no API key", p.stderr)
        p = run_cli(args, "http://example.com")
        self.assertEqual(p.returncode, 2)
        self.assertIn("plain http", p.stderr)

    def test_transient_503s_are_retried(self):
        slept: List[float] = []
        with FakeEval(flaky=2) as srv:
            api = cli.Api(srv.url, KEY, sleep=slept.append)
            self.assertEqual(api.request("GET", "/datasets")["datasets"][0]["name"], "capitals")
        self.assertEqual(len(slept), 2)

    def test_outputs_are_posted_in_batches_of_200(self):
        calls: List[int] = []

        class Stub(object):
            def request(self, method, path, body=None):  # noqa: ANN001
                if path.startswith("/datasets/"):
                    n = int(path.split("offset=")[1])
                    return {"items": [{"id": "i%d" % (n + k), "input": "x"} for k in range(min(200, 450 - n))], "total": 450}
                if path == "/datasets":
                    return {"datasets": [{"id": "d", "name": "big"}]}
                if path == "/evaluators":
                    return {"evaluators": [{"id": "e", "name": "exact"}]}
                if path == "/experiments" and method == "POST":
                    return {"id": "x", "items": 450, "estimate": {}}
                if path.endswith("/outputs"):
                    calls.append(len(body["outputs"]))
                    return {"updated": len(body["outputs"])}
                if path == "/experiments/x":
                    return {"experiment": _exp("c", "completed", 1, 1)}
                return {}

        app = write_app("def f(q):\n    return 'y'\n")
        args = cli.build_parser().parse_args(["eval", "run", "--dataset", "big", "--target", app + ":f", "--evaluators", "exact", "--poll", "0"])
        with redirect_stdout(io.StringIO()):
            self.assertEqual(cli.run_eval(args, Stub(), sleep=lambda s: None), 0)  # type: ignore[arg-type]
        self.assertEqual(calls, [200, 200, 50])


if __name__ == "__main__":
    unittest.main()
