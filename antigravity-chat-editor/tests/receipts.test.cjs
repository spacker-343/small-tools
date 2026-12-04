'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createReceipts } = require('../receipts.cjs');
test('a different conversation success cannot erase a failure; records survive restart and stay bounded', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-receipts-'));
  try {
    const write = createReceipts(directory, 4), file = path.join(directory, 'forward-history.json');
    write({ state: 'blocked', scope: 'first', error: 'failed', at: 1, body: 'PRIVATE', headers: { authorization: 'SECRET' } });
    for (let i = 0; i < 10; i++) write({ state: 'summary-building', scope: 'second', completed: i });
    write({ state: 'forwarded', scope: 'second', status: 200, at: 2 });
    assert.equal(JSON.parse(fs.readFileSync(file)).length, 2);
    assert.equal(JSON.parse(fs.readFileSync(file))[0].scope, 'first');
    assert.ok(!fs.readFileSync(file, 'utf8').includes('SECRET'));
    const restarted = createReceipts(directory, 4);
    for (let i = 3; i < 200; i++) restarted({ state: 'forwarded', scope: 'third', at: i });
    assert.equal(JSON.parse(fs.readFileSync(file)).length, 4);
    assert.equal(JSON.parse(fs.readFileSync(file))[0].scope, 'first');
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
