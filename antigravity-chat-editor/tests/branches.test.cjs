'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const https = require('node:https'), { Readable } = require('node:stream'), { EventEmitter } = require('node:events');
const { createBranches } = require('../branches.cjs');
const { createHistoryArchive, anchor } = require('../history-archive.cjs');
const { buildEditPlan } = require('../history.cjs');
const { createProxy } = require('../proxy.cjs');
const [parent, side, fork, grandchild] = [1, 2, 3, 4].map(i => String(i).repeat(8) + '-1111-4111-8111-111111111111');
const branch = (scope, end, at) => ({ scope, end, atUs: at * 1000 });

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-branch-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const archive = createHistoryArchive(path.join(directory, 'history-archive'));
  const steps = ['a', 'b', 'c'].map((id, index) => ({
    status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { messageId: id, response: 'OLD_' + id },
    metadata: { createdAt: 't' + index, modelApiContentId: id,
      sourceTrajectoryStepInfo: { cascadeId: parent, trajectoryId: parent, stepIndex: index } },
  }));
  const rule = (scope, index, text, savedAt) => {
    const { messageId, response } = steps[index].plannerResponse;
    return { key: scope + '/' + messageId, messageId, cascadeId: scope, sourceCascadeId: parent,
      original: response, text, index, savedAt, sourceAnchor: anchor(steps[index]) };
  };
  const state = { directory, steps, rule, archive, local: [rule(parent, 0, '**before**', 5), rule(parent, 2, 'excluded', 6)],
    chains: { [side]: [branch(parent, 1, 10)], [fork]: [branch(parent, 2, 12)] }, calls: 0 };
  archive.capture(parent, steps);
  state.create = () => createBranches({ directory, archive, localRules: () => state.local,
    lineage: async (_, id) => state.chains[id] || [], getSteps: async () => { state.calls++; return state.steps; } });
  state.backup = at => {
    const folder = path.join(directory, 'backups', 'edits'); fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, at + '.json'), JSON.stringify(state.local));
  };
  return state;
}
const values = (store, id) => store.effective().filter(r => r.cascadeId === id).map(r => r.text);

test('late first open uses the edit at birth, bounded by the fork point, with independent overrides and resets', async t => {
  const f = fixture(t);
  f.backup(11); f.local[0] = f.rule(parent, 0, 'after side', 11);
  f.backup(14); f.local = [];
  const store = f.create();
  await Promise.all([store.ensure(side), store.ensure(side), store.ensure(fork)]);
  assert.equal(f.calls, 2);
  assert.deepEqual(values(store, side), ['**before**']);
  assert.deepEqual(values(store, fork), ['after side', 'excluded']);
  f.local = [f.rule(side, 0, 'child only', 20), f.rule(parent, 0, 'parent only', 21)];
  assert.deepEqual(values(store, side), ['child only']);
  assert.deepEqual(values(store, parent), ['parent only']);
  f.chains[grandchild] = [...f.chains[side], branch(side, 1, 22)];
  f.backup(25); f.local[0] = { ...f.rule(side, 0, 'OLD_a', 25), restored: true };
  const restarted = f.create();
  await Promise.all([side, fork, grandchild].map(restarted.ensure));
  assert.deepEqual(values(restarted, side), []);
  assert.deepEqual(values(restarted, grandchild), ['child only']);
  assert.deepEqual(values(restarted, fork), ['after side', 'excluded']);
  assert.deepEqual(values(restarted, parent), ['parent only']);
  assert.equal(f.calls, 3);
});

test('two parent saves in the same millisecond bracket the native creation time', async t => {
  const f = fixture(t), ms = 1797578176235, us = ms * 1000;
  f.local = [];
  f.backup(us + 100);
  f.local = [{ ...f.rule(parent, 0, 'before creation', ms), savedAtUs: us + 100 }];
  f.backup(us + 900);
  f.local = [{ ...f.rule(parent, 0, 'later parent edit', ms), savedAtUs: us + 900 }];
  f.chains[side] = [{ scope: parent, end: 1, atUs: us + 500 }];
  const store = f.create();
  await store.ensure(side);
  assert.deepEqual(values(store, side), ['before creation']);
});

test('an ambiguous legacy save cannot silently send the original or a later version', async t => {
  const f = fixture(t);
  f.backup(10); f.local = [];
  await assert.rejects(f.create().ensure(side), /先后次序/);
  f.local = [f.rule(parent, 0, 'unknown order', 10)];
  await assert.rejects(f.create().ensure(side), /先后次序/);
  f.local = [f.rule(parent, 0, '**before**', 5), f.rule(parent, 2, 'outside cut', 10)];
  const store = f.create(); await store.ensure(side);
  assert.deepEqual(values(store, side), ['**before**']);
});

test('a nested historical fork cannot resurrect an ancestor reply after a branch-local restore', async t => {
  const f = fixture(t);
  f.chains[grandchild] = [...f.chains[side], branch(side, 1, 35)];
  f.local.push({ ...f.rule(side, 0, 'OLD_a', 20), restored: true });
  const store = f.create();
  await store.ensure(grandchild);
  assert.deepEqual(values(store, grandchild), []);
  assert.equal(f.calls, 0);
});

test('source, response identity, original text and persisted snapshot conflicts fail closed', async t => {
  const f = fixture(t), original = structuredClone(f.steps);
  const store = f.create();
  for (const mutate of [s => { s.metadata.createdAt = 'other'; },
    s => { s.plannerResponse.messageId = 'different'; }, s => { s.plannerResponse.response = 'conflict'; }]) {
    f.steps = structuredClone(original); mutate(f.steps[0]);
    await assert.rejects(store.ensure(side), /分支回复来源/);
    assert.deepEqual(values(store, side), []);
  }
  f.steps = original; await store.ensure(side);
  const file = path.join(f.directory, 'branches', side + '.json');
  const saved = JSON.parse(fs.readFileSync(file)); saved.rules[0].text = 'corrupt';
  fs.writeFileSync(file, JSON.stringify(saved));
  await assert.rejects(f.create().ensure(side), /快照校验/);
});

test('first request before UI activation rewrites exact assistant text, then preserves it through compaction', async t => {
  const f = fixture(t), captured = [];
  f.backup(16); f.local = []; // Parent restored before the first request.
  f.steps = f.steps.slice(0, 2);
  const store = f.create();
  t.mock.method(https, 'request', (_options, callback) => {
    const stream = new EventEmitter();
    stream.setTimeout = () => stream;
    stream.end = body => {
      captured.push(JSON.parse(body));
      const response = Readable.from(['{}']); response.statusCode = 200; response.headers = {}; callback(response);
    };
    return stream;
  });
  const server = createProxy({ upstream: 'https://example.invalid', getRules: store.effective, prepareScope: store.ensure,
    getRulesForRequest: (body, snapshot) => {
      const applicable = f.archive.partitionRules(side, f.steps, snapshot.filter(r => r.cascadeId === side));
      return buildEditPlan(f.steps, applicable.active, body, f.archive.capture(side, f.steps));
    }, onEvidence() {}, summaryEngine: { rebuild: async plan => {
      assert.equal(plan.scope, side);
      assert.deepEqual(plan.inherited, [{ key: side + '/a', scopes: [parent] }]);
      assert.equal(plan.records[0].text, '**before**');
      assert.ok(!JSON.stringify(plan.records).includes('OLD_a'));
      return { summary: 'rebuilt' };
    } } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const send = async contents => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/v1internal:generateContent', {
      method: 'POST', body: JSON.stringify({ requestId: 'agent/' + side + '/test', request: { contents } }) });
    await response.text(); return response.status;
  };
  try {
    const direct = [{ role: 'model', parts: [{ text: 'OLD_a' }] }, { role: 'user', parts: [{ text: 'OLD_a' }] }];
    assert.equal(await send(direct), 200);
    assert.deepEqual(captured[0].request.contents.map(c => c.parts[0].text), ['**before**', 'OLD_a']);
    f.steps.push({ status: 'CORTEX_STEP_STATUS_DONE', checkpoint: { sessionSummary: 'STALE', includedStepIndexEnd: 2 } });
    assert.equal(await send([{ role: 'user', parts: [{ text: '<CONTEXT_SUMMARY>STALE</CONTEXT_SUMMARY>' }] }]), 200);
    assert.match(captured[1].request.contents[0].parts[0].text, /rebuilt[\s\S]*\*\*before\*\*/);
    assert.doesNotMatch(JSON.stringify(captured[1]), /STALE|OLD_a/);
    f.steps[0].metadata.createdAt = 'conflict';
    assert.equal(await send(direct), 409);
    assert.equal(captured.length, 2);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('an already cleared copied step borrows only matching parent archive entries', async t => {
  const f = fixture(t);
  f.archive.bindRule(parent, f.steps, f.local[0]);
  delete f.local[0].sourceAnchor;
  f.steps[0].status = 'CORTEX_STEP_STATUS_CLEARED';
  delete f.steps[0].plannerResponse;
  f.steps = f.steps.slice(0, 2);
  const store = f.create(); await store.ensure(side);
  const cached = f.archive.capture(side, f.steps);
  assert.equal(cached.get(0)[0].text, 'OLD_a');
  assert.equal(buildEditPlan(f.steps, store.effective().filter(r => r.cascadeId === side),
    { request: { contents: [] } }, cached).rules[0].text, '**before**');
  f.steps[0].metadata.createdAt = 'conflicting';
  await assert.rejects(store.ensure(fork), /分支回复来源/);
});
