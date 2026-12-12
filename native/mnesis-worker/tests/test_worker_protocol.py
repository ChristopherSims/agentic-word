"""Worker protocol contract tests (updates-2.md §E).

Runnable with the bundled venv:

    native/mnesis-worker/.venv/Scripts/python.exe -B -m unittest discover native/mnesis-worker/tests

Covers resume-without-new-session, absent history, explicit load, disposal,
cached-handle release and the real installed version — no network/provider
calls.

Every worker created here is shut down and every pooled database connection is
closed in cleanup, including on assertion failure, so the run exits on its own.
A suite that prints "OK" and then hangs is not a passing result.

aiosqlite connections own a non-daemon thread and are bound to the event loop
that opened them, so all work — test bodies and teardown alike — shares one
loop.
"""

import asyncio
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from worker import Worker, PROTOCOL_VERSION, installed_mnesis_version  # noqa: E402


_loop = asyncio.new_event_loop()


def run(coro):
    return _loop.run_until_complete(coro)


def tearDownModule():
    try:
        _loop.run_until_complete(_loop.shutdown_default_executor())
    finally:
        _loop.close()


class WorkerProtocolTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="mnesis-contract-")
        self.db = os.path.join(self.tmp, "sessions.db")
        self._workers = []
        # Cleanups run last-registered-first, so the directory outlives the
        # workers and connections that use it.
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.addCleanup(self._close_owned)
        self.worker = self.make_worker()

    def make_worker(self, db_path=None, model="openai/gpt-4o"):
        worker = Worker(db_path or self.db, model)
        self._workers.append(worker)
        return worker

    def _close_owned(self):
        for worker in reversed(self._workers):
            try:
                run(worker.shutdown())
            except Exception as exc:
                print(f"cleanup: worker shutdown failed: {exc}", file=sys.stderr)
        self._workers.clear()
        # Session close alone leaves the pooled aiosqlite connection — and its
        # non-daemon thread — open, which keeps the interpreter alive forever.
        try:
            from mnesis.store.pool import StorePool

            run(StorePool.default().close_all())
        except Exception as exc:
            print(f"cleanup: pool close failed: {exc}", file=sys.stderr)

    @staticmethod
    def _stop_process(proc):
        if proc.poll() is None:
            proc.kill()
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                pass
        for stream in (proc.stdin, proc.stdout, proc.stderr):
            if stream is not None:
                try:
                    stream.close()
                except Exception:
                    pass

    def _session_count(self):
        if not os.path.exists(self.db):
            return 0
        conn = sqlite3.connect(self.db)
        try:
            return conn.execute("SELECT COUNT(*) FROM sessions").fetchone()[0]
        except sqlite3.OperationalError:
            return 0  # database created but never initialized by mnesis
        finally:
            conn.close()

    def test_ping_reports_real_version_and_protocol(self):
        pong = run(self.worker.ping())
        self.assertTrue(pong["mnesis"])
        self.assertEqual(pong["protocol"], PROTOCOL_VERSION)
        self.assertIn("load", pong["capabilities"])
        # The version is read from the installed package, not hardcoded.
        self.assertEqual(pong["version"], installed_mnesis_version())

    def test_resume_after_restart_does_not_create_extra_sessions(self):
        recorded = run(
            self.worker.record(
                {"documentId": "doc-a", "userMessage": "hello", "assistantResponse": "world"}
            )
        )
        self.assertTrue(recorded.get("sessionId"))
        self.assertEqual(self._session_count(), 1)

        # Simulate a restart: a fresh Worker over the same database.
        restarted = self.make_worker()
        history = run(restarted.messages({"documentId": "doc-a"}))
        self.assertEqual(len(history), 2)
        self.assertEqual(history[0]["role"], "user")
        self.assertEqual(history[0]["content"], "hello")
        # Reading history must not have created a second session.
        self.assertEqual(self._session_count(), 1)

        resumed = run(restarted.load({"documentId": "doc-a"}))
        self.assertTrue(resumed["found"])
        self.assertEqual(resumed["sessionId"], recorded["sessionId"])

    def test_absent_history_is_absent_and_creates_nothing(self):
        restarted = self.make_worker()
        self.assertEqual(run(restarted.messages({"documentId": "missing"})), [])
        self.assertFalse(run(restarted.load({"documentId": "missing"}))["found"])
        self.assertEqual(self._session_count(), 0)

    def test_forget_disposes_the_document_sessions(self):
        run(self.worker.record({"documentId": "doc-a", "userMessage": "a", "assistantResponse": "b"}))
        result = run(self.worker.forget({"documentId": "doc-a"}))
        self.assertEqual(result["sessionsDeleted"], 1)
        self.assertEqual(self._session_count(), 0)

    def test_sessions_lists_ids_and_agents_read_only(self):
        run(self.worker.record({"documentId": "doc-a", "userMessage": "a", "assistantResponse": "b"}))
        run(self.worker.record({"documentId": "doc-b", "userMessage": "c", "assistantResponse": "d"}))
        listed = run(self.worker.list_sessions({}))
        self.assertEqual({s["agent"] for s in listed}, {"doc-a", "doc-b"})
        self.assertTrue(all(s["sessionId"] for s in listed))
        # Listing must not create or alter anything.
        self.assertEqual(self._session_count(), 2)

    def test_sessions_on_absent_database_is_empty(self):
        self.assertEqual(run(self.worker.list_sessions({})), [])

    def test_purge_disposes_only_named_sessions(self):
        a = run(self.worker.record({"documentId": "doc-a", "userMessage": "a", "assistantResponse": "b"}))
        run(self.worker.record({"documentId": "doc-b", "userMessage": "c", "assistantResponse": "d"}))
        result = run(self.worker.purge({"sessionIds": [a["sessionId"]]}))
        self.assertEqual(result["sessionsDeleted"], 1)
        remaining = run(self.worker.list_sessions({}))
        self.assertEqual([s["agent"] for s in remaining], ["doc-b"])
        # An empty list is a no-op — never a whole-store purge by omission.
        self.assertEqual(run(self.worker.purge({"sessionIds": []})), {"sessionsDeleted": 0, "messagesDeleted": 0})

    def test_purge_closes_the_live_handle_and_spares_other_documents(self):
        a = run(self.worker.record({"documentId": "doc-a", "userMessage": "a", "assistantResponse": "b"}))
        run(self.worker.record({"documentId": "doc-b", "userMessage": "c", "assistantResponse": "d"}))
        key_a = (self.db, "doc-a")
        key_b = (self.db, "doc-b")
        live_b = self.worker.sessions[key_b]

        run(self.worker.purge({"sessionIds": [a["sessionId"]]}))

        # The cache is keyed by document id, so the named session id must be
        # matched against the live handle itself or the handle survives with
        # its rows deleted underneath it.
        self.assertNotIn(key_a, self.worker.sessions)
        self.assertIs(self.worker.sessions.get(key_b), live_b)
        self.assertEqual(run(self.worker.messages({"documentId": "doc-a"})), [])
        self.assertEqual(len(run(self.worker.messages({"documentId": "doc-b"}))), 2)

        # The next record for the purged document must start a fresh session
        # rather than write through the released handle into deleted rows.
        again = run(
            self.worker.record({"documentId": "doc-a", "userMessage": "e", "assistantResponse": "f"})
        )
        self.assertNotEqual(again["sessionId"], a["sessionId"])
        self.assertEqual(self.worker.sessions[key_a]._session_id, again["sessionId"])
        self.assertEqual(self._session_count(), 2)
        self.assertEqual(len(run(self.worker.messages({"documentId": "doc-a"}))), 2)

    def test_purge_releases_a_handle_loaded_from_the_store(self):
        recorded = run(
            self.worker.record({"documentId": "doc-a", "userMessage": "a", "assistantResponse": "b"})
        )
        restarted = self.make_worker()
        self.assertEqual(len(run(restarted.messages({"documentId": "doc-a"}))), 2)
        key = (self.db, "doc-a")
        self.assertIn(key, restarted.sessions)

        run(restarted.purge({"sessionIds": [recorded["sessionId"]]}))

        self.assertNotIn(key, restarted.sessions)
        self.assertEqual(run(restarted.messages({"documentId": "doc-a"})), [])

    def test_purge_releases_handles_only_in_the_requested_database(self):
        db_a = os.path.join(self.tmp, "gen-a.db")
        db_b = os.path.join(self.tmp, "gen-b.db")
        worker = self.make_worker()
        a = run(
            worker.record(
                {"documentId": "doc-a", "userMessage": "a", "assistantResponse": "b", "dbPath": db_a}
            )
        )
        b = run(
            worker.record(
                {"documentId": "doc-a", "userMessage": "c", "assistantResponse": "d", "dbPath": db_b}
            )
        )
        self.assertIn((db_a, "doc-a"), worker.sessions)
        live_b = worker.sessions[(db_b, "doc-a")]

        run(worker.purge({"sessionIds": [a["sessionId"]], "dbPath": db_a}))

        self.assertNotIn((db_a, "doc-a"), worker.sessions)
        self.assertIs(worker.sessions.get((db_b, "doc-a")), live_b)
        # Purging one generation must not disturb the other, even though both
        # handles belong to the same document id.
        self.assertEqual(len(run(worker.messages({"documentId": "doc-a", "dbPath": db_b}))), 2)
        self.assertEqual(
            run(worker.load({"documentId": "doc-a", "dbPath": db_b}))["sessionId"], b["sessionId"]
        )

    def test_generation_databases_are_isolated(self):
        db_a = os.path.join(self.tmp, "gen-a.db")
        db_b = os.path.join(self.tmp, "gen-b.db")
        worker = self.make_worker()
        run(worker.record({"documentId": "doc-a", "userMessage": "a", "assistantResponse": "b", "dbPath": db_a}))
        run(worker.record({"documentId": "doc-a", "userMessage": "c", "assistantResponse": "d", "dbPath": db_b}))

        self.assertEqual(len(run(worker.messages({"documentId": "doc-a", "dbPath": db_a}))), 2)
        self.assertEqual(len(run(worker.messages({"documentId": "doc-a", "dbPath": db_b}))), 2)

        # Disposing one generation leaves the other untouched.
        run(worker.forget({"documentId": "doc-a", "dbPath": db_a}))
        self.assertEqual(run(worker.messages({"documentId": "doc-a", "dbPath": db_a})), [])
        self.assertEqual(len(run(worker.messages({"documentId": "doc-a", "dbPath": db_b}))), 2)

    def test_session_ids_are_scoped_per_database(self):
        db_a = os.path.join(self.tmp, "gen-a.db")
        db_b = os.path.join(self.tmp, "gen-b.db")
        worker = self.make_worker()
        a = run(worker.record({"documentId": "doc-a", "userMessage": "a", "assistantResponse": "b", "dbPath": db_a}))
        b = run(worker.record({"documentId": "doc-a", "userMessage": "c", "assistantResponse": "d", "dbPath": db_b}))
        self.assertNotEqual(a["sessionId"], b["sessionId"])
        # Resuming each generation returns its own session.
        self.assertEqual(run(worker.load({"documentId": "doc-a", "dbPath": db_a}))["sessionId"], a["sessionId"])
        self.assertEqual(run(worker.load({"documentId": "doc-a", "dbPath": db_b}))["sessionId"], b["sessionId"])

    def test_exits_on_shutdown_while_stdin_stays_open(self):
        worker_path = os.path.join(
            os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "worker.py"
        )
        db = os.path.join(self.tmp, "proc.db")
        proc = subprocess.Popen(
            [sys.executable, worker_path, "--db", db, "--model", "openai/gpt-4o"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            encoding="utf-8",
        )
        self.addCleanup(self._stop_process, proc)

        def send(op):
            proc.stdin.write(json.dumps({"id": 1, "op": op, "params": {}}) + "\n")
            proc.stdin.flush()
            return json.loads(proc.stdout.readline())

        pong = send("ping")
        self.assertTrue(pong["ok"])
        self.assertTrue(pong["result"]["mnesis"])
        send("shutdown")
        # stdin is intentionally left open; the worker must still exit.
        proc.wait(timeout=10)
        self.assertEqual(proc.returncode, 0)


if __name__ == "__main__":
    unittest.main()
