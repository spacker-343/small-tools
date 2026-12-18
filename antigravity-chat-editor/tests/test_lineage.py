import sqlite3
import tempfile
import unittest
from pathlib import Path
from uuid import UUID

from lineage import lineage
from wire import blob_field, encode_varint


def integer(number, value):
    return encode_varint(number * 8) + encode_varint(value)


ROOT, FORK, SIDE, CHILD = (str(UUID(int=i)) for i in range(1, 5))


class LineageTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.directory = Path(temp.name) / 'conversations'
        self.directory.mkdir()

    def conversation(self, scope, kind, created, refs):
        with sqlite3.connect(self.directory / (scope + '.db')) as db:
            db.executescript('''
                create table trajectory_meta(cascade_id text, trajectory_type integer);
                create table trajectory_metadata_blob(data blob);
                create table parent_references(idx integer, data blob);
                create table steps(idx integer, metadata blob);
            ''')
            db.execute('insert into trajectory_meta values(?, ?)', (scope, kind))
            stamp = integer(1, created) + integer(2, 123456789)
            db.execute('insert into trajectory_metadata_blob values(?)', (blob_field(2, stamp),))
            db.execute('insert into steps values(0, ?)', (blob_field(20, blob_field(4, scope.encode())),))
            for i, (parent, end) in enumerate(refs):
                payload = integer(2, end) + blob_field(6, parent.encode())
                db.execute('insert into parent_references values (?, ?)', (i, payload))
        db.close()

    def test_side_question_fork_and_same_view_rewind(self):
        self.conversation(ROOT, 4, 10, [(ROOT, 0)])
        self.conversation(FORK, 4, 20, [(ROOT, 0), (ROOT, 8), (FORK, 18)])
        self.conversation(SIDE, 22, 30, [(ROOT, 8), (FORK, 18), (FORK, 19), (SIDE, 20)])
        self.assertEqual(lineage(self.directory, ROOT), [])
        self.assertEqual(lineage(self.directory, SIDE), [
            dict(scope=ROOT, end=8, atUs=20123456), dict(scope=FORK, end=19, atUs=30123456)])
        self.assertIsNone(lineage(self.directory, CHILD))
        self.assertFalse((self.directory / (CHILD + '.db')).exists())

    def test_historical_fork_before_first_parent_authored_step(self):
        self.conversation(FORK, 4, 20, [(ROOT, 9)])
        self.conversation(CHILD, 4, 30, [(ROOT, 5)])
        with sqlite3.connect(self.directory.parent / 'conversation_summaries.db') as db:
            db.execute('create table conversation_parents(conversation_id text, parent_id text)')
            db.execute('create table conversation_summaries(conversation_id text, raw_summary blob)')
            db.execute('insert into conversation_summaries values(?,?)', (CHILD, blob_field(24, FORK.encode())))
        db.close()
        self.assertEqual(lineage(self.directory, CHILD), [
            dict(scope=ROOT, end=5, atUs=20123456), dict(scope=FORK, end=5, atUs=30123456)])

    def test_promoted_side_question_requires_proof_of_missing_intermediate_origin(self):
        self.conversation(CHILD, 4, 30, [(ROOT, 8), (SIDE, 14)])
        with sqlite3.connect(self.directory / (CHILD + '.db')) as db:
            metadata = blob_field(1, integer(1, 20)) + blob_field(20, blob_field(4, SIDE.encode()))
            db.execute('insert into steps values(9, ?)', (metadata,))
        db.close()
        self.assertEqual(lineage(self.directory, CHILD)[0], dict(scope=ROOT, end=8, atUs=20000000))
        with sqlite3.connect(self.directory / (CHILD + '.db')) as db:
            db.execute('update steps set metadata=?', (metadata.replace(SIDE.encode(), FORK.encode()),))
        db.close()
        with self.assertRaises(ValueError):
            lineage(self.directory, CHILD)
