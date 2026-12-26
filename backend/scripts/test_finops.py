"""Run with python -m unittest -v test_finops in backend/scripts."""
from contextlib import closing
import hashlib
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest

import finops


class SnapshotTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.db = self.root / "usage test #1.db"
        with closing(sqlite3.connect(self.db)) as conn:
            conn.executescript("""
                CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT);
                CREATE TABLE interview_sessions (id INTEGER PRIMARY KEY, user_id INTEGER);
                CREATE TABLE llm_usages (id INTEGER PRIMARY KEY, user_id INTEGER,
                    session_id INTEGER, created_at TEXT, provider TEXT, model TEXT,
                    input_tokens INTEGER, output_tokens INTEGER, cost_yuan REAL);
                INSERT INTO users VALUES (1, 'demo'), (2, 'other');
                INSERT INTO interview_sessions VALUES (10, 1), (11, 2);
                INSERT INTO llm_usages VALUES
                (1, 1, 10, '2026-09-30 15:59:59', 'a','too early',1,2,9),
                (2, 1, 10, '2026-09-30 16:00:00', 'a','small',3,4,0.000001),
                (3, 1, 10, '2026-09-30 16:00:01', 'a','small',5,6,0.000002),
                (4, 1, NULL, '2026-11-03 12:30:00', 'b','large',7,8,0.3),
                (5, 2, 11, '2026-11-03 12:30:00', 'b','other-private',9,10,7),
                (6, 1, 11, '2026-11-04 01:02:03', 'b','large',11,12,0),
                (7, 1, 10, '2026-12-31 15:59:59', 'a','small',1,1,0.1),
                (8, 1, 10, '2026-12-31 16:00:00', 'a','too late',1,1,9);
            """)
        self.data = finops.sqlite_report(self.db, "demo", "2026-12")

    def test_month_boundary_and_grouping(self):
        self.assertEqual(self.data["months"], ["2026-12", "2026-11", "2026-10"])
        self.assertEqual(len(self.data["rows"]), 4)
        row = self.data["rows"][0]
        self.assertEqual([row[k] for k in ("day", "calls", "input", "output", "micro")],
                         ["2026-10-01", 2, 8, 10, 3])
        self.assertEqual(self.data["rows"][-1]["day"], "2026-12-31")

    def test_user_and_session_ownership(self):
        self.assertNotIn("other-private", json.dumps(self.data))
        self.assertEqual([r["sid"] for r in self.data["rows"]], [10, None, None, 10])
        self.assertEqual(sum(r["zeros"] for r in self.data["rows"]), 1)
        with self.assertRaises(ValueError):
            finops.sqlite_report(self.db, "' OR 1=1 --", "2026-12")

    def test_no_db_writes_or_new_db(self):
        digest = hashlib.sha256(self.db.read_bytes()).digest()
        finops.sqlite_report(self.db, "demo", "2027-01")
        self.assertEqual(digest, hashlib.sha256(self.db.read_bytes()).digest())
        absent = self.root / "missing.db"
        with self.assertRaises(FileNotFoundError):
            finops.sqlite_report(absent, "demo", "2026-12")
        self.assertFalse(absent.exists())

    def test_trace_projection_and_malformed_input(self):
        event = {"node": "ask_question", "session_id": 10, "duration_ms": 11.4,
                 "outcome": "ok", "prompt": "do-not-export"}
        lines = [event, dict(event, duration_ms=-2), dict(event, session_id=11),
                 dict(event, outcome="error"), dict(event, node="private-detail"),
                 dict(event, duration_ms=float("nan")), None]
        (self.root / "10.jsonl").write_text("\n".join(map(json.dumps, lines)) + "\n{",
                                             encoding="utf-8")
        (self.root / "11.jsonl").write_text(json.dumps(dict(event, session_id=11)),
                                             encoding="utf-8")
        finops.attach_traces(self.data, self.root)
        self.assertEqual(self.data["traces"], [[10, "ask_question", 11.4, True],
                                              [10, "ask_question", 11.4, False]])
        self.assertEqual(self.data["skipped"], 6)
        self.assertNotIn("do-not-export", json.dumps(self.data))

    def test_html_safe_roundtrip(self):
        payload = '</script><img src=x onerror="alert(1)">'
        self.data["rows"][0]["model"] = payload
        page = finops.render(self.data)
        self.assertNotIn(payload, page)
        raw = page.split('id="snapshot">', 1)[1].split("</script>", 1)[0]
        self.assertEqual(json.loads(raw), self.data)
        self.assertNotIn('<script src=', page)

    def test_cli_snapshot_exclusive_output(self):
        output = self.root / "private.html"
        cmd = [sys.executable, str(finops.HERE / "finops.py"), "--user", "demo",
               "--db", str(self.db), "--month", "2026-12", "--out", str(output)]
        subprocess.run(cmd, check=True, capture_output=True)
        page = output.read_text(encoding="utf-8")
        self.assertIn('"traceEnabled":false', page)
        self.assertNotIn("other-private", page)
        self.assertNotEqual(subprocess.run(cmd, capture_output=True).returncode, 0)
        self.assertEqual(output.read_text(encoding="utf-8"), page)

    def test_empty_user_period(self):
        report = finops.sqlite_report(self.db, "demo", "2027-05")
        self.assertEqual(report["rows"], [])
        self.assertNotIn('id="snapshot">null', finops.render(report))


def benchmark():
    """Synthetic SQLite benchmark, separate from any real OfferBuddy database."""
    from statistics import median
    from time import perf_counter

    with tempfile.TemporaryDirectory() as tmp:
        db = Path(tmp) / "benchmark.db"
        with closing(sqlite3.connect(db)) as conn:
            conn.executescript("""
                CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT);
                CREATE TABLE interview_sessions (id INTEGER PRIMARY KEY, user_id INTEGER);
                CREATE TABLE llm_usages (id INTEGER PRIMARY KEY, user_id INTEGER,
                    session_id INTEGER, created_at TEXT, provider TEXT, model TEXT,
                    input_tokens INTEGER, output_tokens INTEGER, cost_yuan REAL);
                INSERT INTO users VALUES (1, 'bench');
            """)
            conn.executemany("INSERT INTO interview_sessions VALUES (?, 1)",
                             ((i,) for i in range(1, 1001)))
            conn.executemany("INSERT INTO llm_usages VALUES (?,1,?,?,'test','model',500,120,0.001234)",
                             ((i, i // 10 + 1, f"2026-11-{i // 10 % 30 + 1:02d} 01:00:00")
                              for i in range(10_000)))
            conn.commit()
        times = []
        for i in range(11):
            start = perf_counter()
            data = finops.sqlite_report(db, "bench", "2026-11")
            data.update(traceEnabled=False, generated="2026-12-01 00:00")
            html = finops.render(data)
            (Path(tmp) / f"sample-{i}.html").write_text(html, encoding="utf-8")
            elapsed = (perf_counter() - start) * 1000
            assert len(data["rows"]) == 1000
            assert sum(row["calls"] for row in data["rows"]) == 10_000
            assert sum(row["micro"] for row in data["rows"]) == 12_340_000
            if i:
                times.append(elapsed)
        print(f"SQLite 10000 calls / 1000 sessions, 1 warmup + {len(times)} timed runs")
        print(f"Median {median(times):.2f} ms, range {min(times):.2f}–{max(times):.2f} ms")


if __name__ == "__main__":
    if sys.argv[1:] == ["--benchmark"]:
        benchmark()
    else:
        unittest.main()
