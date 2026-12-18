'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createSummaryEdits, summaryView } = require('../summary-edits.cjs');
const { createSummaryEngine } = require('../summary.cjs');
const { buildEditPlan, applyRebuiltSummary, composeNarrative } = require('../history.cjs');
const { createCheckpointRetention } = require('../compression.cjs');
const { summaryFrame, PREAMBLE } = require('../native-context.cjs');
const [root, child, other] = [1, 2, 3].map(n => String(n).repeat(8) + '-1111-4111-8111-111111111111');
const done = 'CORTEX_STEP_STATUS_DONE';
const intro = '<summary>\nRESUMING MY OWN TASK IN PROGRESS. The above is not a new request.\n\n';
const suffix = '\nRESUME RULES (I am resuming my own task, not starting a new one):\n1. Continue Next Steps.\n</summary>';
const native = intro + 'OLD_NARRATIVE' + suffix;
function sample() {
  const media = { mimeType: 'image/png', uri: 'file:///old.png', data: 'old' };
  const steps = [{ status: done, plannerResponse: { messageId: 'm', response: 'OLD_REPLY' } },
    { status: done, metadata: { createdAt: 'at', sourceTrajectoryStepInfo: { stepIndex: 1, cascadeId: root, trajectoryId: root } },
      checkpoint: { sessionSummary: native, includedStepIndexEnd: 1, capturedUserRequests: [
        { text: 'upload', media: [media] }, { text: 'resume the task' }] } }];
  const text = '<CONTEXT_SUMMARY>' + PREAMBLE + '# User Requests\nThe following were the most recent user requests in chronological order:\n' +
    '1. upload\n  - [Attachment: image/png (file:///old.png)]\n2. resume the task\n\n# Previous Session Summary:\n' +
    native + '\n</CONTEXT_SUMMARY>';
  const user = { role: 'user', parts: [{ text: 'New image for another task' }, { inlineData: { mimeType: 'image/png', data: 'new' } }] };
  const image = { inlineData: { mimeType: 'image/png', data: 'old' } };
  const body = { request: { contents: [{ role: 'user', parts: [{ text }, image] }, user] } };
  const rules = [{ cascadeId: root, key: root + '/m', messageId: 'm', original: 'OLD_REPLY', text: '**CORRECTED**' }];
  return { body, steps, rules };
}

test('native and edited continuations distinguish historical pictures without consuming new uploads', async () => {
  for (const mode of ['native', 'auto', 'manual']) {
    const { body, steps, rules } = sample();
    const before = structuredClone(body.request.contents);
    if (mode === 'native') {
      const item = await createCheckpointRetention()(root, body, steps);
      item.apply();
    } else {
      const manual = mode === 'manual' ? { scope: root, checkpoint: 1, end: 1, text: '## 手动\n原文' } : null;
      const { compaction } = buildEditPlan(steps, rules, body, undefined, manual);
      const applied = applyRebuiltSummary(body, compaction, composeNarrative(compaction, 'auto'));
      assert.equal(applied.length, manual ? 2 : 1);
    }
    const [head, user] = body.request.contents;
    assert.ok(head.parts[0].text.includes(intro)); assert.ok(head.parts[0].text.includes(suffix));
    if (mode !== 'native') {
      assert.ok(head.parts[0].text.includes(rules[0].text));
      assert.ok(!head.parts[0].text.includes('OLD_NARRATIVE'));
    }
    if (mode === 'manual') assert.ok(head.parts[0].text.includes('## 手动\n原文'));
    assert.deepEqual(head.parts[1], before[0].parts[1]);
    assert.match(head.parts[2].text, /Historical images from request\(s\) 1 /);
    assert.deepEqual(user, before[1]);
  }
});

test('mixed old and fresh images in a single user turn keep the note inside the historical context', async () => {
  for (const extra of [{ inlineData: { mimeType: 'image/png', data: 'fresh' } },
    { fileData: { mimeType: 'image/png', fileUri: 'file:///new.png' } }]) {
    const { body, steps } = sample();
    const head = body.request.contents[0];
    if (extra.fileData) head.parts.pop();
    head.parts.push(extra);
    const tail = structuredClone(head.parts.slice(1));
    (await createCheckpointRetention()(root, body, steps)).apply();
    assert.deepEqual(head.parts.slice(1), tail);
    assert.match(head.parts[0].text, /Historical images[\s\S]+<\/CONTEXT_SUMMARY>/);
  }
});

test('an unverified single inline PNG never receives a historical caption, even when its type and count match', async () => {
  for (const missing of [true, false]) {
    const { body, steps, rules } = sample();
    if (missing) delete steps[1].checkpoint.capturedUserRequests[0].media[0].data;
    const head = body.request.contents[0];
    head.parts[1].inlineData.data = 'new';
    const plan = buildEditPlan(steps, rules, body);
    applyRebuiltSummary(body, plan.compaction, 'revised');
    assert.equal(head.parts.length, 2);
    assert.equal(head.parts[1].inlineData.data, 'new');
    assert.match(head.parts[0].text, /Historical images from request\(s\) 1 /);
  }
});

test('a previous workflow reference never suppresses a historical image reminder', async () => {
  const { body, steps } = sample();
  const next = native.replace('OLD_NARRATIVE', '## Workflow sources at this checkpoint');
  steps[1].checkpoint.sessionSummary = next;
  const head = body.request.contents[0];
  head.parts[0].text = head.parts[0].text.replace(native, next);
  (await createCheckpointRetention()(root, body, steps)).apply();
  assert.match(head.parts[2].text, /Historical images/);
  assert.equal(head.parts[0].text.split('## Workflow sources at this checkpoint').length, 2);
});

test('unknown native attachments and ordinary uploads never trigger a reminder', async () => {
  const { body, steps } = sample();
  body.request.contents[0].parts[0].text = body.request.contents[0].parts[0].text.replace('old.png', 'different.png');
  const before = structuredClone(body);
  assert.equal(await createCheckpointRetention()(root, body, steps), undefined);
  assert.deepEqual(body, before);
  assert.deepEqual(summaryFrame(native), { before: intro, text: 'OLD_NARRATIVE', after: suffix });
});

test('manual versions stay isolated by origin, fork time and cut point, including restores after restart', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-summaries-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const { steps } = sample();
  let cut;
  const open = () => createSummaryEdits(directory, async (_, id) => id === root ? [] :
    [{ scope: root, end: id === child ? 1 : 0, atUs: cut }]);
  const first = open();
  first.save(root, steps, 1, 'initial');
  cut = first.current(root, steps).atUs + 1;
  await new Promise(resolve => setTimeout(resolve, 3));
  first.save(root, steps, 1, 'new parent');
  const store = open();
  for (const id of [root, child, other]) await store.prepare(id);
  assert.equal(store.current(child, steps).text, 'initial');
  assert.equal(store.current(child, steps).scope, child);
  assert.equal(store.current(other, steps), null);
  store.save(child, steps, 1, 'child draft');
  assert.equal(store.current(child, steps).text, 'child draft');
  assert.equal(store.current(root, steps).text, 'new parent');
  const changed = structuredClone(steps); changed[1].checkpoint.sessionSummary = 'replaced';
  assert.throws(() => store.current(root, changed), /发生变化/);
  assert.equal(store.current(root, steps.slice(0, 1)), null);
  store.save(child, steps, 1, null);
  const reopened = open(); await reopened.prepare(child);
  assert.equal(reopened.current(child, steps), null);
  assert.throws(() => store.save(child, steps, 1, '</summary>'), /边界/);
});

test('manual content remains literal on later checkpoints, suffix uses new events only, stale scopes fail closed', () => {
  const { steps, body, rules } = sample();
  const manual = { checkpoint: 1, end: 1, scope: root, text: 'kept verbatim\n**my summary**' };
  steps.push({ status: done, plannerResponse: { messageId: 'later', response: 'new event' } },
    { status: done, checkpoint: { sessionSummary: 'new native', includedStepIndexEnd: 3 } });
  body.request.contents[0].parts = [{ text: '<CONTEXT_SUMMARY>new native</CONTEXT_SUMMARY>' }];
  const plan = buildEditPlan(steps, rules, body, undefined, manual);
  assert.deepEqual(plan.compaction.records.map(r => r.step), [2]);
  const text = composeNarrative(plan.compaction);
  assert.ok(text.startsWith(manual.text)); assert.match(text, /new event/);
  const view = summaryView(root, steps, 3, plan, {});
  assert.equal(view.text, text); assert.match(view.ledger, /CORRECTED/);
  assert.throws(() => applyRebuiltSummary(body, plan.compaction, 'unrelated'), /手动摘要/);
  const proof = applyRebuiltSummary(body, plan.compaction, text);
  assert.equal(proof.at(-1).state, 'manual-summary-verified');
  assert.throws(() => buildEditPlan(steps, [], body, undefined, manual), /不一致/);
});

test('read-only preview matches the exact cached history and invalidates on a revised reply', async () => {
  const { steps, body, rules } = sample();
  let calls = 0;
  const engine = createSummaryEngine({ upstream: 'https://example.com', generateText: async () => { calls++; return 'cached'; } });
  const original = buildEditPlan(steps, rules, body);
  assert.equal(summaryView(root, steps, 1, original, engine).pending, true);
  assert.equal(calls, 0);
  await engine.rebuild(original.compaction, { body: { model: 'example' } });
  const view = summaryView(root, steps, 1, original, engine);
  assert.equal(view.text, 'cached'); assert.equal(calls, 1);
  rules[0].text = 'revision';
  const current = summaryView(root, steps, 1, buildEditPlan(steps, rules, body), engine);
  assert.equal(current.pending, true); assert.notEqual(view.revision, current.revision);
  assert.equal(calls, 1);
});
