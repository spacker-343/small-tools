'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildEditPlan, applyRebuiltSummary } = require('../history.cjs');
const { LOGS_FOOTER } = require('./native-context.cjs');
const ID = '11111111-1111-4111-8111-111111111111';
const assistant = (messageId, response) => ({ status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { messageId, response, thinking: 'PRIVATE_THINKING' } });
const checkpoint = (summary, end) => ({ status: 'CORTEX_STEP_STATUS_DONE', checkpoint: { sessionSummary: summary, includedStepIndexEnd: end } });
const rule = (messageId, original, text) => ({ key: ID + '/' + messageId, cascadeId: ID, messageId, original, text });
const request = summary => ({ requestId: 'agent/' + ID + '/turn', request: { labels: { cascade_id: ID },
  cachedContent: 'old-cache', contents: [{ role: 'user', parts: [{ text: '<CONTEXT_SUMMARY>' + summary + '</CONTEXT_SUMMARY>' }] },
    { role: 'user', parts: [{ text: 'Continue the task.' }] }] } });

const backgroundHeader = '\n\n# Running Background Tasks\nThe following background tasks were running at the time this checkpoint was created.\n' +
  'Use the manage_task tool to interact with them (e.g. to kill them or check their status).\n\n';
function nativeEnvelope(summary, requests, tasks = []) {
  return '<CONTEXT_SUMMARY>\nThe following is a summary of the conversation history that has been truncated to fit within the context window:\n\n' +
    'This summary was generated at 2026-11-28T16:54:09+08:00.\n\n' +
    '# User Requests\nThe following were the most recent user requests in chronological order:\n' +
    requests.map((item, index) => `${index + 1}. ${item.text}`).join('\n') + '\n\n' +
    '# Previous Session Summary:\n' + summary + (tasks.length ? backgroundHeader + tasks.map(task => JSON.stringify(task, null, 2)).join('\n\n') : '') +
    LOGS_FOOTER + '\n</CONTEXT_SUMMARY>';
}

test('rewrites only the summary while preserving checkpoint-validated running tasks', () => {
  const requests = [{ text: 'Continue' }], tasks = [
    { taskId: 'task-a', description: 'a } brace, "quote", 中文 and\na new line', isDaemon: true },
    { taskId: 'task-b', details: { nested: ['[{}]', 'second'] } }];
  for (const summary of ['<summary>old summary', 'old summary']) {
    const cp = checkpoint(summary, 1); Object.assign(cp.checkpoint, { capturedUserRequests: requests, runningTaskSnapshots: tasks });
    const body = request('unused'); body.request.contents[0].parts[0].text = nativeEnvelope(summary, requests, tasks);
    const before = body.request.contents[0].parts[0].text, start = before.indexOf(summary);
    const plan = buildEditPlan([assistant('a', 'old'), cp], [rule('a', 'old', 'new')], body);
    assert.equal(plan.compaction.checkpoint, 1); assert.equal(plan.rules.length, 0);
    applyRebuiltSummary(body, plan.compaction, 'rebuilt');
    const after = body.request.contents[0].parts[0].text;
    assert.equal(after.slice(0, start), before.slice(0, start));
    assert.ok(after.endsWith(before.slice(start + summary.length)));
  }
});

test('unknown or modified task snapshots cannot identify a checkpoint', () => {
  const requests = [{ text: 'Continue' }], tasks = [{ taskId: 'known', isDaemon: true }];
  for (const snapshots of [undefined, [{ taskId: 'different', isDaemon: true }]]) {
    const cp = checkpoint('SUMMARY', 1); Object.assign(cp.checkpoint, { capturedUserRequests: requests, runningTaskSnapshots: snapshots });
    const body = request('unused'); body.request.contents[0].parts[0].text = nativeEnvelope('SUMMARY', requests, tasks);
    assert.equal(buildEditPlan([assistant('a', 'old'), cp], [rule('a', 'old', 'new')], body).compaction, undefined);
  }
});

test('task-like text inside a summary cannot make a newer prefix checkpoint win', () => {
  const requests = [{ text: 'Continue' }], tasks = [{ taskId: 'task-a' }];
  const summary = 'first section' + backgroundHeader + JSON.stringify(tasks[0], null, 2);
  const longer = checkpoint(summary, 1), shorter = checkpoint('first section', 2);
  for (const cp of [longer, shorter]) Object.assign(cp.checkpoint, { capturedUserRequests: requests, runningTaskSnapshots: tasks });
  const body = request('unused'); body.request.contents[0].parts[0].text = nativeEnvelope(summary, requests);
  assert.equal(buildEditPlan([assistant('a', 'old'), longer, shorter], [rule('a', 'old', 'new')], body).compaction.checkpoint, 1);
});

test('recognizes the timestamp and checkpoint-owned user requests in a native compressed conversation', () => {
  const requests = [{ text: 'Continue\n# Previous Session Summary:\nquoted heading' }, { text: 'Keep existing edits' }];
  const cp = checkpoint('<summary>original truncated summary', 1);
  cp.checkpoint.capturedUserRequests = requests;
  const body = request('unused'); body.request.contents[0].parts[0].text = nativeEnvelope(cp.checkpoint.sessionSummary, requests);
  const original = body.request.contents[0].parts[0].text;
  const plan = buildEditPlan([assistant('a', 'old'), cp], [rule('a', 'old', '**new**')], body);
  assert.equal(plan.compaction.checkpoint, 1); assert.equal(plan.rules.length, 0);
  applyRebuiltSummary(body, plan.compaction, 'Corrected history');
  const replacement = body.request.contents[0].parts[0].text;
  assert.equal(replacement.slice(0, original.indexOf(cp.checkpoint.sessionSummary)), original.slice(0, original.indexOf(cp.checkpoint.sessionSummary)));
  assert.ok(replacement.endsWith(LOGS_FOOTER + '\n</CONTEXT_SUMMARY>'));
  assert.ok(replacement.includes('**new**')); assert.ok(!replacement.includes(cp.checkpoint.sessionSummary));
});

test('rejects a user request preface that does not belong to the checkpoint', () => {
  const cp = checkpoint('SUMMARY', 1); cp.checkpoint.capturedUserRequests = [{ text: 'real request' }];
  const body = request('unused'); body.request.contents[0].parts[0].text = nativeEnvelope('SUMMARY', [{ text: 'unrelated quote' }]);
  assert.equal(buildEditPlan([assistant('a', 'old'), cp], [rule('a', 'old', 'new')], body).compaction, undefined);
});

test('native metadata does not let an inner summary select a newer checkpoint', () => {
  const requests = [{ text: 'Continue' }], long = checkpoint('<summary>abc</summary>', 1), short = checkpoint('abc', 2);
  long.checkpoint.capturedUserRequests = short.checkpoint.capturedUserRequests = requests;
  const body = request('unused'); body.request.contents[0].parts[0].text = nativeEnvelope(long.checkpoint.sessionSummary, requests);
  const plan = buildEditPlan([assistant('a', 'old'), long, short], [rule('a', 'old', 'new')], body);
  assert.equal(plan.compaction.checkpoint, 1);
});

test('native content identity supports direct rewriting and survives compaction', () => {
  const step = { status: 'CORTEX_STEP_STATUS_DONE', metadata: { modelApiContentId: 'native-content-a' },
    plannerResponse: { response: 'OLD_NATIVE_REPLY' } };
  const edit = rule('content:native-content-a', 'OLD_NATIVE_REPLY', '**EDITED_NATIVE_REPLY**');
  const direct = buildEditPlan([step], [edit], request('unrelated'));
  const body = { requestId: 'agent/' + ID + '/turn', request: { contents: [{ role: 'model', parts: [{ text: 'OLD_NATIVE_REPLY' }] }] } };
  require('../proxy.cjs').rewriteRequest(body, direct.rules);
  assert.equal(body.request.contents[0].parts[0].text, '**EDITED_NATIVE_REPLY**');
  const compacted = buildEditPlan([step, checkpoint('OLD_SUMMARY', 1)], [edit], request('OLD_SUMMARY'));
  assert.deepEqual(compacted.compaction.records, [{ step: 0, kind: 'assistant', messageId: 'content:native-content-a',
    edited: true, text: '**EDITED_NATIVE_REPLY**' }]);
  const ambiguous = { ...step, plannerResponse: { response: 'OLD_NATIVE_REPLY' } };
  assert.throws(() => buildEditPlan([step, ambiguous], [edit], request('unrelated')), /无法可靠应用/);
});

test('recognizes native summary preamble and preserves checkpoint summary tags', () => {
  for (const summary of ['<summary>native summary</summary>', '<summary>truncated native summary']) {
    const body = request('unused');
    body.request.contents[0].parts[0].text = '<CONTEXT_SUMMARY>\nThe following is a summary of the conversation history that has been truncated to fit within the context window:\n\n' + summary + '\n</CONTEXT_SUMMARY>';
    const plan = buildEditPlan([assistant('a', 'old'), checkpoint(summary, 1)], [rule('a', 'old', 'new')], body);
    assert.equal(plan.rules.length, 0);
    assert.equal(plan.compaction.originalSummary, summary);
    applyRebuiltSummary(body, plan.compaction, 'corrected');
    assert.ok(body.request.contents[0].parts[0].text.includes('corrected'));
    assert.ok(!body.request.contents[0].parts[0].text.includes(summary));
  }
});

test('does not match a checkpoint quoted inside unrelated summary prose', () => {
  const body = request('unrelated prefix <summary>old summary</summary> unrelated suffix');
  const plan = buildEditPlan([assistant('a', 'old'), checkpoint('old summary', 1)], [rule('a', 'old', 'new')], body);
  assert.equal(plan.compaction, undefined);
  const quotedHeading = request('user quotation\n# Previous Session Summary:\nold summary');
  assert.equal(buildEditPlan([assistant('a', 'old'), checkpoint('old summary', 1)],
    [rule('a', 'old', 'new')], quotedHeading).compaction, undefined);
});

test('a complete checkpoint field wins over newer heading or wrapper substrings', () => {
  for (const summary of ['# Previous Session Summary:\nabc', '<summary>abc</summary>']) {
    const body = request(summary);
    const steps = [assistant('a', 'old'), checkpoint(summary, 1), checkpoint('abc', 2)];
    const plan = buildEditPlan(steps, [rule('a', 'old', 'new')], body);
    assert.equal(plan.compaction.checkpoint, 1);
    applyRebuiltSummary(body, plan.compaction, 'corrected');
    assert.ok(!body.request.contents[0].parts[0].text.includes(summary));
  }
});

test('rebuild plan applies edits before summarization and does not reuse an unsafe summary', () => {
  const steps = [assistant('a', 'OLD_UNIQUE_MARKER'), checkpoint('STALE_SUMMARY', 1), assistant('b', 'recent')];
  const before = structuredClone(steps);
  const plan = buildEditPlan(steps, [rule('a', 'OLD_UNIQUE_MARKER', '**NEW_UNIQUE_MARKER**')], request('STALE_SUMMARY'));
  const serialized = JSON.stringify(plan.compaction.records);
  assert.equal(plan.rules.length, 0);
  assert.ok(serialized.includes('**NEW_UNIQUE_MARKER**'));
  assert.ok(!serialized.includes('OLD_UNIQUE_MARKER'));
  assert.ok(!serialized.includes('STALE_SUMMARY'));
  assert.ok(!serialized.includes('PRIVATE_THINKING'));
  assert.deepEqual(steps, before);
});

test('summary segment weights depend on original history without leaking superseded reply text', () => {
  const steps = [assistant('a', 'OLD_UNIQUE_MARKER'.repeat(100)), assistant('b', 'second'), checkpoint('SUMMARY', 2)];
  const first = buildEditPlan(steps, [rule('a', steps[0].plannerResponse.response, 'short')], request('SUMMARY')).compaction;
  const changed = buildEditPlan(steps, [rule('a', steps[0].plannerResponse.response, 'long'.repeat(500))], request('SUMMARY')).compaction;
  assert.deepEqual(first.segmentWeights, changed.segmentWeights);
  assert.equal(first.segmentWeights.length, first.records.length);
  assert.ok(first.segmentWeights.every(Number.isSafeInteger));
  assert.ok(!JSON.stringify(changed.records).includes('OLD_UNIQUE_MARKER'));
  assert.notEqual(first.fingerprint, changed.fingerprint);
});

test('uses only a checkpoint before all edits as a safe prefix', () => {
  const steps = [assistant('a', 'first'), checkpoint('SAFE_PREFIX', 1), assistant('b', 'old'),
    checkpoint('UNSAFE_MIDDLE', 3), assistant('c', 'after'), checkpoint('CURRENT_STALE', 5)];
  const plan = buildEditPlan(steps, [rule('b', 'old', 'new')], request('CURRENT_STALE'));
  const history = JSON.stringify(plan.compaction.records);
  assert.ok(history.includes('SAFE_PREFIX')); assert.ok(!history.includes('UNSAFE_MIDDLE'));
  assert.ok(!history.includes('CURRENT_STALE')); assert.ok(history.includes('after'));
});

test('matches the summary actually used by the request despite a newer checkpoint', () => {
  const steps = [assistant('a', 'old'), checkpoint('FIRST_SUMMARY', 1), assistant('b', 'recent'), checkpoint('NEWER_SUMMARY', 3)];
  const plan = buildEditPlan(steps, [rule('a', 'old', 'new')], request('FIRST_SUMMARY'));
  assert.equal(plan.compaction.checkpoint, 1);
});

test('keeps post-summary edits as ordinary direct replacements', () => {
  const steps = [assistant('a', 'old-a'), checkpoint('SUMMARY', 1), assistant('b', 'old-b')];
  const plan = buildEditPlan(steps, [rule('a', 'old-a', 'new-a'), rule('b', 'old-b', 'new-b')], request('SUMMARY'));
  assert.deepEqual(plan.compaction.edits.map(edit => edit.messageId), ['a']);
  assert.equal(plan.rules[0].messageId, 'b');
});

test('replacement removes the stale summary and preserves exact edited Markdown and residual context', () => {
  const body = request('STALE_SUMMARY');
  Object.assign(body.request.contents[0].parts[0], { id: 'old-provider-content-id', partMetadata: { cache: 'old' } });
  const plan = { checkpoint: 2, originalSummary: 'STALE_SUMMARY', edits: [{ key: ID + '/a', messageId: 'a', text: '### New\n\n`exact` **text**' }] };
  const evidence = applyRebuiltSummary(body, plan, 'Rebuilt corrected state.');
  assert.ok(!JSON.stringify(body).includes('STALE_SUMMARY'));
  assert.ok(body.request.contents[0].parts[0].text.includes(plan.edits[0].text));
  assert.equal(body.request.contents[1].parts[0].text, 'Continue the task.');
  assert.equal(body.request.cachedContent, undefined);
  assert.equal(body.request.contents[0].parts[0].id, undefined);
  assert.equal(body.request.contents[0].parts[0].partMetadata, undefined);
  assert.equal(evidence[0].state, 'summary-rewritten');
});

test('a full-history request stays editable when a checkpoint exists but is not used', () => {
  const steps = [assistant('a', 'old'), checkpoint('SUMMARY', 1)];
  const body = request('some unrelated user text');
  const plan = buildEditPlan(steps, [rule('a', 'old', 'new')], body);
  assert.equal(plan.compaction, undefined); assert.equal(plan.rules[0].matchCount, 1);
});

test('a user quote never selects or rewrites a checkpoint summary', () => {
  const steps = [assistant('a', 'old'), checkpoint('SUMMARY', 1), checkpoint('NEWER', 2)];
  const body = request('SUMMARY');
  body.request.contents[1].parts[0].text = 'Please explain SUMMARY and NEWER.';
  body.request.contents.push({ role: 'user', parts: [{ text: '<CONTEXT_SUMMARY>NEWER</CONTEXT_SUMMARY>' }] });
  const plan = buildEditPlan(steps, [rule('a', 'old', 'new')], body);
  assert.equal(plan.compaction.checkpoint, 1);
  const user = structuredClone(body.request.contents.slice(1));
  applyRebuiltSummary(body, plan.compaction, 'corrected');
  assert.deepEqual(body.request.contents.slice(1), user);
  const quoteOnly = request('not a checkpoint');
  quoteOnly.request.contents[1].parts[0].text = 'SUMMARY';
  assert.equal(buildEditPlan(steps, [rule('a', 'old', 'new')], quoteOnly).compaction, undefined);
});

test('checkpoint summaries that contain one another are matched as complete fields', () => {
  const steps = [assistant('a', 'old'), checkpoint('abcdef', 1), checkpoint('abc', 2)];
  const body = request('abcdef');
  body.request.contents[0].parts[0].text = '<CONTEXT_SUMMARY>\nThe following is a summary of the conversation history that has been truncated to fit within the context window:\n\n# Previous Session Summary:\nabcdef' + LOGS_FOOTER + '\n</CONTEXT_SUMMARY>';
  const plan = buildEditPlan(steps, [rule('a', 'old', 'new')], body);
  assert.equal(plan.compaction.checkpoint, 1);
  applyRebuiltSummary(body, plan.compaction, 'corrected');
  assert.ok(!body.request.contents[0].parts[0].text.includes('def'));
});

test('a log heading inside stale summary text cannot select a short prefix checkpoint', () => {
  const requests = [{ text: 'Continue' }], cp = checkpoint('foo', 1);
  cp.checkpoint.capturedUserRequests = requests;
  const body = request('unused');
  body.request.contents[0].parts[0].text = nativeEnvelope('foo\n\n# Conversation Logs\nstale summary content', requests);
  assert.equal(buildEditPlan([assistant('a', 'old'), cp], [rule('a', 'old', 'new')], body).compaction, undefined);
});
