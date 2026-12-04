'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createHistoryArchive } = require('../history-archive.cjs');
const { buildEditPlan } = require('../history.cjs');
const { matchesResponse } = require('../identity.cjs');
const ID = '11111111-1111-4111-8111-111111111111', OTHER = '22222222-2222-4222-8222-222222222222';
function fixture() {
  const steps = [{ plannerResponse: { messageId: 'a', response: 'same', thinking: 'PRIVATE_THOUGHT' } },
    { type: 'CORTEX_STEP_TYPE_VIEW_FILE', viewFile: { content: 'actual tool output' } },
    { plannerResponse: { messageId: 'b', response: 'same' } },
    { checkpoint: { sessionSummary: 'OLD_SUMMARY', includedStepIndexEnd: 3 } }]
    .map((step, index) => ({ ...step, status: 'CORTEX_STEP_STATUS_DONE', metadata: { createdAt: 'time-' + index,
      modelApiContentId: step.plannerResponse?.messageId || 'content-' + index,
      sourceTrajectoryStepInfo: { cascadeId: ID, trajectoryId: OTHER, stepIndex: index } } }));
  const rules = ['a', 'b'].map(messageId => ({ key: ID + '/' + messageId, cascadeId: ID, messageId, original: 'same', text: 'edited-' + messageId }));
  const body = { request: { contents: [{ role: 'user', parts: [{ text: '<CONTEXT_SUMMARY>OLD_SUMMARY</CONTEXT_SUMMARY>' }] }] } };
  return { steps, rules, body };
}
function clear(steps) {
  const copy = structuredClone(steps);
  for (const step of copy.slice(0, 3)) {
    step.status = 'CORTEX_STEP_STATUS_CLEARED';
    if (step.plannerResponse) step.plannerResponse = { response: step.plannerResponse.response };
    else { step.type = 'CORTEX_STEP_TYPE_GENERIC'; delete step.viewFile; step.generic = {}; }
  }
  return copy;
}

test('retention preserves exact corrected history, partition weights and fingerprint across restart', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-archive-'));
  try {
    const x = fixture(), archive = createHistoryArchive(dir);
    delete x.steps[0].metadata.sourceTrajectoryStepInfo.stepIndex;
    archive.capture(ID, x.steps);
    assert.ok(!fs.readFileSync(path.join(dir, ID + '.json'), 'utf8').includes('PRIVATE_THOUGHT'));
    const before = buildEditPlan(x.steps, x.rules, x.body).compaction;
    const cleared = clear(x.steps), cached = createHistoryArchive(dir).capture(ID, cleared);
    const after = buildEditPlan(cleared, x.rules, x.body, cached).compaction;
    assert.deepEqual(after, before);
    assert.ok(after.records.some(row => row.data?.includes('actual tool output')));
    const changed = buildEditPlan(cleared, [{ ...x.rules[0], text: 'later edit' }, x.rules[1]], x.body, cached).compaction;
    assert.equal(changed.records[0].text, 'later edit');
    assert.notEqual(changed.fingerprint, after.fingerprint);
    assert.deepEqual(changed.segmentWeights, after.segmentWeights);
    assert.equal(archive.capture(OTHER, cleared).size, 0);
    delete cleared[0].plannerResponse.response;
    const withoutBody = createHistoryArchive(dir).capture(ID, cleared);
    assert.deepEqual(buildEditPlan(cleared, x.rules, x.body, withoutBody).compaction, before);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('retention never silently omits missing history or substitutes index-only and conflicting matches', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-archive-'));
  try {
    const x = fixture(), cleared = clear(x.steps);
    assert.throws(() => buildEditPlan(cleared, x.rules, x.body), /缺少可核验/);
    for (const mutation of [s => { s.metadata.createdAt = 'other'; },
      s => { s.metadata.sourceTrajectoryStepInfo.trajectoryId = ID; },
      s => { s.metadata.modelApiContentId = 'different'; }]) {
      const archive = createHistoryArchive(dir); archive.capture(ID, x.steps);
      const changed = structuredClone(cleared); mutation(changed[1]);
      assert.throws(() => buildEditPlan(changed, x.rules, x.body, archive.capture(ID, changed)), /缺少可核验/);
      assert.equal(archive.capture(ID, cleared).size, 3);
    }
    const archive = createHistoryArchive(dir); archive.capture(ID, x.steps);
    cleared[0].plannerResponse.response = 'changed';
    assert.throws(() => buildEditPlan(cleared, x.rules, x.body, archive.capture(ID, cleared)), /无法可靠应用/);
    assert.equal(matchesResponse({ messageId: 'new' }, { modelApiContentId: 'a' }, 'a'), false);
    assert.equal(matchesResponse({}, { modelApiContentId: 'a' }, 'a'), true);
    assert.equal(matchesResponse({ messageId: 'new' }, { modelApiContentId: 'a' }, 'content:a'), true);
    assert.throws(() => buildEditPlan(x.steps, [...x.rules, { ...x.rules[0], messageId: 'content:a' }], x.body), /重复编辑规则/);
    const duplicate = [...x.steps, structuredClone(x.steps[0])];
    assert.throws(() => buildEditPlan(duplicate, x.rules, x.body), /无法可靠应用/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('cleared replies in direct request history retain exact duplicate occurrence checks', () => {
  const x = fixture(), steps = clear(x.steps).slice(0, 3);
  const direct = { request: { contents: [{ role: 'model', parts: [{ text: 'same' }] },
    { role: 'model', parts: [{ text: 'same' }] }] } };
  const plan = buildEditPlan(steps, x.rules, direct);
  assert.deepEqual(plan.rules.map(rule => [rule.occurrence, rule.matchCount]), [[0, 2], [1, 2]]);
  const { rewriteRequest } = require('../proxy.cjs');
  direct.requestId = 'agent/' + ID + '/turn';
  rewriteRequest(direct, plan.rules);
  assert.deepEqual(direct.request.contents.map(content => content.parts[0].text), ['edited-a', 'edited-b']);
  direct.request.contents.pop();
  direct.request.contents[0].parts[0].text = 'same';
  assert.throws(() => rewriteRequest(direct, plan.rules), /重复回复/);
});

test('bounded archive leaves previous data intact and only writes changes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-archive-'));
  try {
    const { steps } = fixture(), file = path.join(dir, ID + '.json');
    const archive = createHistoryArchive(dir); archive.capture(ID, steps);
    const previous = fs.readFileSync(file, 'utf8'), modified = fs.statSync(file).mtimeMs;
    archive.capture(ID, steps); assert.equal(fs.statSync(file).mtimeMs, modified);
    assert.throws(() => createHistoryArchive(dir, 100).capture(ID, steps), /容量限制/);
    assert.equal(fs.readFileSync(file, 'utf8'), previous);
    assert.throws(() => archive.capture('../escape', steps), /无效/);
    const broken = JSON.parse(previous); broken.entries[1].records[0].data = 'corrupt';
    fs.writeFileSync(file, JSON.stringify(broken));
    assert.equal(archive.capture(ID, clear(steps)).has(1), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('rewound histories suspend only archive-proven edits beyond the live end and restore them on return', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-rewind-'));
  try {
    const x = fixture(), archive = createHistoryArchive(dir); archive.capture(ID, x.steps);
    const rewind = x.steps.slice(0, 2);
    assert.deepEqual(archive.partitionRules(ID, rewind, x.rules), { active: [x.rules[0]], inactive: [x.rules[1]] });
    archive.capture(ID, rewind);
    const regrown = structuredClone(x.steps);
    regrown[2].plannerResponse.messageId = 'replacement'; regrown[2].metadata.modelApiContentId = 'replacement';
    regrown[2].metadata.sourceTrajectoryStepInfo.trajectoryId = ID;
    assert.deepEqual(archive.partitionRules(ID, regrown, x.rules).inactive, [x.rules[1]]);
    archive.capture(ID, regrown);
    assert.deepEqual(createHistoryArchive(dir).partitionRules(ID, regrown, x.rules).inactive, [x.rules[1]]);
    assert.deepEqual(archive.partitionRules(ID, x.steps, x.rules), { active: x.rules, inactive: [] });
    const replaced = structuredClone(x.steps); replaced[2].plannerResponse.messageId = 'other'; replaced[2].metadata.modelApiContentId = 'other';
    assert.equal(archive.partitionRules(ID, replaced, x.rules).inactive.length, 0);
    assert.equal(archive.partitionRules(OTHER, rewind, x.rules).inactive.length, 0);
    const altered = [{ ...x.rules[1], original: 'other text' }];
    assert.equal(archive.partitionRules(ID, rewind, altered).inactive.length, 0);
    assert.equal(archive.partitionRules(ID, [], x.rules).inactive.length, 0);
    const duplicate = structuredClone(x.steps);
    duplicate[0].plannerResponse = structuredClone(x.steps[2].plannerResponse);
    archive.capture(ID, duplicate);
    const missing = structuredClone(duplicate.slice(0, 2)); missing[0].plannerResponse.messageId = 'changed';
    assert.equal(archive.partitionRules(ID, missing, [x.rules[1]]).inactive.length, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('native source bindings distinguish same-timeline corruption from replacement timelines at reused indices', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-source-'));
  try {
    const x = fixture(), archive = createHistoryArchive(dir); archive.capture(ID, x.steps);
    archive.partitionRules(ID, x.steps, x.rules);
    const changed = structuredClone(x.steps); changed[2].plannerResponse.messageId = 'replacement'; changed[2].metadata.modelApiContentId = 'replacement';
    assert.equal(archive.partitionRules(ID, changed, x.rules).inactive.length, 0);
    changed[2].metadata.sourceTrajectoryStepInfo.trajectoryId = ID;
    assert.deepEqual(archive.partitionRules(ID, changed, x.rules).inactive, [x.rules[1]]);
    changed.push(...Array.from({ length: 5 }, () => structuredClone(changed[1])));
    archive.capture(ID, changed);
    assert.deepEqual(createHistoryArchive(dir).partitionRules(ID, changed, x.rules).inactive, [x.rules[1]]);
    assert.equal(archive.partitionRules(ID, x.steps, x.rules).inactive.length, 0);
    const altered = structuredClone(x.steps); altered[2].plannerResponse.response = 'different';
    assert.equal(archive.partitionRules(ID, altered, x.rules).inactive.length, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('bound replies reject reused identities with conflicting or unverifiable native sources', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-origin-conflict-'));
  try {
    const x = fixture(), archive = createHistoryArchive(dir), file = path.join(dir, ID + '.json');
    archive.capture(ID, x.steps); archive.partitionRules(ID, x.steps, x.rules);
    const saved = fs.readFileSync(file, 'utf8');
    for (const mutate of [
      step => { step.metadata.sourceTrajectoryStepInfo.trajectoryId = ID; },
      step => { step.metadata.createdAt = 'replacement-time'; },
      step => { delete step.metadata.sourceTrajectoryStepInfo; },
    ]) {
      const reused = structuredClone(x.steps); mutate(reused[2]);
      const runtime = createHistoryArchive(dir);
      assert.throws(() => runtime.partitionRules(ID, reused, x.rules), /原生消息来源.*冲突/);
      assert.throws(() => runtime.bindRule(ID, reused, x.rules[1]), /原生消息来源.*冲突/);
      assert.equal(fs.readFileSync(file, 'utf8'), saved);
    }
    assert.deepEqual(archive.partitionRules(ID, x.steps, x.rules), { active: x.rules, inactive: [] });
    assert.deepEqual(archive.partitionRules(ID, clear(x.steps), x.rules), { active: x.rules, inactive: [] });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('one session survives rewind, regrowth, compaction and restoration without resurrecting detached edits', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lifecycle-'));
  try {
    const x = fixture(), archive = createHistoryArchive(dir);
    archive.capture(ID, x.steps); archive.partitionRules(ID, x.steps, x.rules);
    const branch = structuredClone(x.steps);
    branch[2].plannerResponse = { messageId: 'branch-b', response: 'current branch reply' };
    branch[2].metadata.modelApiContentId = 'branch-b';
    branch[2].metadata.sourceTrajectoryStepInfo.trajectoryId = ID;
    const versions = [x.steps.slice(0, 2), branch, [...branch, ...structuredClone(branch.slice(1, 2))], x.steps];
    for (const [turn, steps] of versions.entries()) {
      const runtime = createHistoryArchive(dir), { active, inactive } = runtime.partitionRules(ID, steps, x.rules);
      const restored = runtime.capture(ID, steps);
      assert.equal(inactive.length, turn === 3 ? 0 : 1);
      if (turn) {
        const plan = buildEditPlan(steps, active, x.body, restored).compaction;
        assert.equal(plan.edits.length, turn === 3 ? 2 : 1);
        assert.equal(plan.records.some(row => row.text === 'edited-b'), turn === 3);
        if (turn !== 3) assert.ok(plan.records.some(row => row.text === 'current branch reply'));
      }
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
