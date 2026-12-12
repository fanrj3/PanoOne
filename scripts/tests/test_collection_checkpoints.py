from pathlib import Path
import sqlite3
import sys
import unittest
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "mapillary-runtime"))
from checkpoint_store import CollectionCheckpointStore


class CollectionCheckpointTests(unittest.TestCase):
    def test_checkpoint_states_survive_reopening(self):
        directory = Path(__file__).resolve().parents[2] / ".integration" / ("checkpoint-" + uuid.uuid4().hex)
        directory.mkdir(parents=True)
        path = directory / "checkpoints.sqlite"
        store = CollectionCheckpointStore(path)
        store.pending("sequence", ["8NMpRcfGwSjQXHClEK5JP7", "rAasYKxZE5OUIngCMqV3yo"])
        store.update("sequence", "8NMpRcfGwSjQXHClEK5JP7", "temporarily_failed", after="500", error="连接中断")
        store.update("sequence", "rAasYKxZE5OUIngCMqV3yo", "completed")
        store.connection.close()
        with sqlite3.connect(path) as connection:
            rows = dict((key, (status, after, error)) for key, status, after, error in connection.execute("SELECT key, status, after_cursor, last_error FROM work"))
        self.assertEqual(rows["8NMpRcfGwSjQXHClEK5JP7"], ("temporarily_failed", "500", "连接中断"))
        self.assertEqual(rows["rAasYKxZE5OUIngCMqV3yo"], ("completed", None, None))
        reopened = CollectionCheckpointStore(path)
        reopened.pending("sequence", list(rows))
        reopened.update("sequence", "8NMpRcfGwSjQXHClEK5JP7", "completed")
        reopened.connection.close()
        with sqlite3.connect(path) as connection:
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM work WHERE status='completed'").fetchone()[0], 2)


if __name__ == "__main__":
    unittest.main()
