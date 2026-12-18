"""Read only the branch boundaries and creation times from native AGY metadata."""
import json
from contextlib import closing
from pathlib import Path
import sqlite3
import sys
from uuid import UUID

from wire import one


def checked_id(value):
    if str(UUID(value)) != value:
        raise ValueError('invalid conversation id')
    return value


def opened(file):
    return closing(sqlite3.connect(file.as_uri() + '?mode=ro', timeout=1, uri=True))


def timestamp(data):
    seconds, nanos = one(data, 1, kind=0), one(data, 2, 0, 0)
    if not seconds or nanos >= 1_000_000_000:
        raise ValueError('invalid creation time')
    return seconds * 1_000_000 + nanos // 1000


def created(db, scope):
    if db.execute('select cascade_id from trajectory_meta').fetchall() != [(scope,)]:
        raise ValueError('conversation identity mismatch')
    (blob,), = db.execute('select data from trajectory_metadata_blob')
    return timestamp(one(blob, 2, kind=2))


def direct_parent(directory, scope):
    # A historical fork can cut before the first step authored by its parent.
    # Native references then point to an older owner of the copied prefix.
    file = directory.parent / 'conversation_summaries.db'
    if not file.is_file():
        return None
    with opened(file) as db:
        row = db.execute('select parent_id from conversation_parents where conversation_id=?', (scope,)).fetchone()
        if row and row[0]:
            return checked_id(row[0])
        row = db.execute('select raw_summary from conversation_summaries where conversation_id=?', (scope,)).fetchone()
        parent = one(row[0], 24, b'', 2) if row and row[0] else None
        return checked_id(parent.decode('ascii')) if parent else None


def lineage(directory, scope):
    file = directory / (checked_id(scope) + '.db')
    if not file.is_file():
        return None
    with opened(file) as db:
        db.execute('begin')
        kind, cid = db.execute('select trajectory_type, cascade_id from trajectory_meta').fetchone()
        if cid != scope:
            raise ValueError('conversation identity mismatch')
        if kind not in (4, 22):  # Native chat / Side Question, not tool workers.
            return []
        refs = []
        for (data,) in db.execute('select data from parent_references order by idx'):
            parent = checked_id(one(data, 6, kind=2).decode('ascii'))
            if parent == scope:  # In-place rewind, not a child branch.
                continue
            end = one(data, 2, 0, 0)
            if refs and refs[-1][0] == parent:
                refs.pop()
            refs.append((parent, end))
        direct = direct_parent(directory, scope)
        if direct and direct != scope and direct not in dict(refs):
            if not refs:
                raise ValueError('missing branch boundary')
            refs.append((direct, refs[-1][1]))
        if not refs:
            if kind == 22:
                raise ValueError('missing side question boundary')
            first = db.execute('select metadata from steps order by idx limit 1').fetchone()
            if not first:
                return None
            if one(one(first[0], 20, kind=2), 4, kind=2) != scope.encode('ascii'):
                raise ValueError('inherited steps without branch boundary')
            return []
        if len(dict(refs)) != len(refs) or len(refs) > 128:
            raise ValueError('invalid branch chain')
        result = []
        for i, (parent, end) in enumerate(refs):
            if i + 1 == len(refs):
                at = created(db, scope)
            else:
                child = refs[i + 1][0]
                child_file = directory / (child + '.db')
                if child_file.is_file():
                    with opened(child_file) as other:
                        at = created(other, child)
                else:
                    # A promoted side question can lose its own file. Its first
                    # native step in the surviving prefix still identifies it.
                    (metadata,) = db.execute('select metadata from steps where idx=?', (end + 1,)).fetchone()
                    if one(one(metadata, 20, kind=2), 4, kind=2) != child.encode('ascii'):
                        raise ValueError('missing branch origin')
                    at = timestamp(one(metadata, 1, kind=2))
            if result and (end < result[-1]['end'] or at < result[-1]['atUs']):
                raise ValueError('inconsistent branch boundaries')
            result.append(dict(scope=parent, end=end, atUs=at))
        return result


if __name__ == '__main__':
    print(json.dumps(lineage(Path.home() / '.gemini/antigravity/conversations', sys.argv[1])))
