'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const https = require('node:https');
const { createProxy } = require('../proxy.cjs');
const { LOGS_FOOTER } = require('./native-context.cjs');
const ID = '11111111-1111-4111-8111-111111111111';

function fakeUpstream(t, captured) {
  t.mock.method(https, 'request', (_options, callback) => {
    const outgoing = new EventEmitter(); outgoing.setTimeout = () => outgoing;
    outgoing.end = bytes => {
      Object.defineProperty(captured, 'rawBytes', { value: Buffer.from(bytes), configurable: true });
      captured.push(JSON.parse(bytes.toString()));
      const response = Readable.from(['{"ok":true}']); response.statusCode = 200; response.headers = { 'content-type': 'application/json' };
      callback(response);
    };
    outgoing.destroy = () => {}; return outgoing;
  });
}
async function listen(server) { await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); return 'http://127.0.0.1:' + server.address().port; }

test('a summary-only save during preparation rechecks the revision and forwards the exact new text on both models', async t => {
  const captured = [], receipts = [];
  fakeUpstream(t, captured);
  let revision = 'first', attempts = 0;
  const server = createProxy({ upstream: 'https://example.com', getRules: () => [], hasManual: () => true,
    summaryRevision: () => revision, onEvidence: value => receipts.push(value),
    getRulesForRequest: async () => {
      const text = revision;
      if (++attempts === 1) revision = '**changed**\n保留正文';
      return { rules: [], compaction: { checkpoint: 1, originalSummary: 'STALE', manualText: text, delta: '', edits: [] } };
    },
    summaryEngine: { rebuild: () => { throw new Error('unexpected generation'); } } });
  try {
    const url = await listen(server);
    for (const model of ['one', 'two']) {
      const body = { model, request: { labels: { cascade_id: ID }, contents: [
        { role: 'user', parts: [{ text: '<CONTEXT_SUMMARY>STALE</CONTEXT_SUMMARY>' }] }] } };
      const response = await fetch(url + '/v1internal:generateContent', { method: 'POST', body: JSON.stringify(body) });
      await response.text(); assert.equal(response.status, 200);
      assert.equal(captured.at(-1).request.contents[0].parts[0].text, '<CONTEXT_SUMMARY>' + revision + '</CONTEXT_SUMMARY>');
      assert.equal(receipts.at(-1).evidence[0].newHash, require('../proxy.cjs').hash(revision));
      assert.equal(receipts.at(-1).evidence.at(-1).state, 'outbound-verified');
    }
    assert.equal(attempts, 3);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('native background generation without matching rules is forwarded byte for byte', async t => {
  const captured = []; fakeUpstream(t, captured);
  const body = { requestId: 'native-background-check', request: { contents: [{ role: 'user', parts: [{ text: 'native check' }] }] } };
  const server = createProxy({ upstream: 'https://example.com', getRules: () => [{ cascadeId: ID }], onEvidence() {},
    getRulesForRequest: async () => [] });
  try {
    const url = await listen(server);
    const response = await fetch(url + '/v1internal:generateContent', { method: 'POST', body: JSON.stringify(body) });
    assert.equal(response.status, 200); await response.text();
    assert.deepEqual(captured, [body]);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('conflicting identities are blocked even when rule preparation would return empty', async t => {
  const captured = []; fakeUpstream(t, captured);
  const server = createProxy({ upstream: 'https://example.com', getRules: () => [{ cascadeId: ID }], onEvidence() {},
    getRulesForRequest: async () => [] });
  try {
    const url = await listen(server);
    for (const body of [
      { requestId: 'agent/' + ID + '/turn', request: { labels: { cascade_id: '22222222-2222-4222-8222-222222222222' } } },
      { requestId: 'agent/malformed/turn', request: {} }
    ]) {
      const response = await fetch(url + '/v1internal:streamGenerateContent', { method: 'POST', body: JSON.stringify(body) });
      assert.equal(response.status, 409); await response.text();
    }
    assert.equal(captured.length, 0);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('Fork ACL sync and native GET endpoint preserve methods and payloads with edits enabled', async t => {
  const captured = [];
  t.mock.method(https, 'request', (options, callback) => {
    const request = new EventEmitter(); request.setTimeout = () => request;
    request.end = bytes => {
      captured.push({ method: options.method, path: options.path, body: bytes.toString() });
      const response = Readable.from(['{}']); response.statusCode = 200; response.headers = {};
      callback(response);
    };
    request.destroy = () => {}; return request;
  });
  const server = createProxy({ upstream: 'https://example.com', getRules: () => [{ cascadeId: ID }], onEvidence() {},
    getRulesForRequest: async () => { throw new Error('must not inspect controls'); } });
  try {
    const url = await listen(server);
    for (const entry of [{ method: 'POST', path: '/v1internal:writeTrajectoryAcls', body: '{"trajectory":"test"}' },
      { method: 'GET', path: '/v1internal/cascadeNuxes?page_size=1000', body: '' }]) {
      const response = await fetch(url + entry.path, { method: entry.method, ...(entry.method === 'POST' ? { body: entry.body } : {}) });
      assert.equal(response.status, 200); await response.text();
      assert.deepEqual(captured.at(-1), entry);
    }
    const denied = await fetch(url + '/v1internal/privateEndpoint');
    assert.equal(denied.status, 403); await denied.text();
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('listExperiments passes through while edit rules exist', async t => {
  const captured = []; fakeUpstream(t, captured);
  const server = createProxy({ upstream: 'https://example.com', getRules: () => [{ key: 'edited' }], onEvidence() {},
    getRulesForRequest: async () => { throw new Error('configuration request must not inspect chat history'); } });
  try {
    const url = await listen(server);
    const response = await fetch(url + '/v1internal:listExperiments', { method: 'POST', body: '{"project":"test"}' });
    assert.equal(response.status, 200); assert.deepEqual(await response.json(), { ok: true });
    assert.deepEqual(captured, [{ project: 'test' }]);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('a compacted request forwards only after replacing its old summary and direct reply', async t => {
  const captured = [], evidence = []; fakeUpstream(t, captured);
  const direct = { key: ID + '/b', cascadeId: ID, original: 'DIRECT_OLD', text: 'DIRECT_NEW', occurrence: 0, matchCount: 1 };
  const server = createProxy({ upstream: 'https://example.com', getRules: () => [direct], onEvidence: item => evidence.push(item),
    getRulesForRequest: async () => ({ rules: [direct], compaction: { originalSummary: 'STALE_SUMMARY', checkpoint: 2,
      edits: [{ key: ID + '/a', messageId: 'a', text: '**EDITED_HISTORY**' }] } }),
    summaryEngine: { rebuild: async () => ({ summary: 'Corrected handoff.', cached: true }) } });
  try {
    const url = await listen(server);
    const body = { requestId: 'agent/' + ID + '/turn', request: { labels: { cascade_id: ID }, contents: [
      { role: 'user', parts: [{ text: '<CONTEXT_SUMMARY><summary>STALE_SUMMARY</summary></CONTEXT_SUMMARY>' }] }, { role: 'model', parts: [{ text: 'DIRECT_OLD' }] }] } };
    const response = await fetch(url + '/v1internal:streamGenerateContent?alt=sse', { method: 'POST', body: JSON.stringify(body) });
    assert.equal(response.status, 200); await response.text();
    const sent = JSON.stringify(captured[0]);
    assert.ok(!sent.includes('STALE_SUMMARY')); assert.ok(sent.includes('**EDITED_HISTORY**'));
    assert.ok(sent.includes('DIRECT_NEW')); assert.ok(!sent.includes('DIRECT_OLD'));
    assert.deepEqual(evidence.at(-1).evidence.map(item => item.state), ['summary-rewritten', 'rewritten', 'outbound-verified']);
    const proof = evidence.at(-1).evidence.at(-1);
    assert.equal(proof.payloadHash, require('../proxy.cjs').hash(captured.rawBytes));
    assert.equal(proof.replaced, 1); assert.equal(proof.summaryReplaced, true);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('a save during compaction re-plans gzip input and sends only the latest edited Markdown', async t => {
  const zlib = require('node:zlib'), captured = [];
  fakeUpstream(t, captured);
  const originalRequest = https.request;
  t.mock.method(https, 'request', (...args) => {
    const outgoing = originalRequest(...args), send = outgoing.end;
    outgoing.end = bytes => send(zlib.gunzipSync(bytes));
    return outgoing;
  });
  let rules = [{ cascadeId: ID, key: ID + '/a', messageId: 'a', text: 'OUTDATED' }], calls = 0;
  const server = createProxy({ upstream: 'https://example.com', getRules: () => rules, onEvidence() {},
    getRulesForRequest: async (_, snapshot) => ({ rules: [], compaction: { originalSummary: 'STALE', edits: snapshot.slice(0, 1) } }),
    summaryEngine: { rebuild: async () => {
      calls++;
      if (calls === 1) rules = [{ ...rules[0], text: '**最新**\n保留换行' }];
      else rules = [...rules, { cascadeId: 'unrelated' }];
      return { summary: 'revision-' + calls };
    } } });
  try {
    const url = await listen(server);
    const body = { requestId: 'agent/' + ID + '/turn', request: { contents: [
      { role: 'user', parts: [{ text: '<CONTEXT_SUMMARY>STALE</CONTEXT_SUMMARY>' }] }] } };
    const response = await fetch(url + '/v1internal:generateContent', { method: 'POST', headers: { 'content-encoding': 'gzip' },
      body: zlib.gzipSync(JSON.stringify(body)) });
    assert.equal(response.status, 200); await response.text();
    assert.equal(calls, 2); assert.equal(captured.length, 1);
    const sent = captured[0].request.contents[0].parts[0].text;
    assert.ok(sent.includes(rules[0].text)); assert.match(sent, /revision-2/); assert.doesNotMatch(sent, /STALE|OUTDATED|revision-1/);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('unresolved archive gap displays the missing step without forwarding or exposing raw history', async t => {
  const directory = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'agy-gap-'));
  t.after(() => require('node:fs').rmSync(directory, { recursive: true, force: true }));
  const captured = []; fakeUpstream(t, captured);
  const { createReceipts } = require('../receipts.cjs');
  const { historyRecords } = require('../history.cjs');
  const server = createProxy({ upstream: 'https://example.com', getRules: () => [{ cascadeId: ID }],
    onEvidence: createReceipts(directory), getRulesForRequest: async () => {
      const steps = []; steps[548] = { status: 'CORTEX_STEP_STATUS_CLEARED' };
      return historyRecords(steps, [], 548, 549);
    } });
  try {
    const url = await listen(server);
    const response = await fetch(url + '/v1internal:generateContent', { method: 'POST',
      body: JSON.stringify({ requestId: 'agent/' + ID + '/turn', request: { text: 'PRIVATE' } }) });
    assert.equal(response.status, 409); await response.text();
    const [notice] = createReceipts(directory).noticesFor([ID]);
    assert.equal(notice.code, 'EDIT_HISTORY_GAP');
    assert.match(notice.title, /548/);
    assert.doesNotMatch(JSON.stringify(notice), /PRIVATE|模型拒绝/);
    assert.equal(captured.length, 0);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('continuous edits during preparation fail closed without forwarding', async t => {
  const captured = []; fakeUpstream(t, captured);
  let revision = 0;
  const server = createProxy({ upstream: 'https://example.com', getRules: () => [{ cascadeId: ID, text: String(revision) }],
    getRulesForRequest: async () => { revision++; return []; }, onEvidence() {} });
  try {
    const url = await listen(server);
    const response = await fetch(url + '/v1internal:generateContent', { method: 'POST',
      body: JSON.stringify({ requestId: 'agent/' + ID + '/turn', request: {} }) });
    assert.equal(response.status, 409); await response.text();
    assert.equal(revision, 3); assert.equal(captured.length, 0);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('switching models sends the verified summary to the selected model without generating it again', async t => {
  const captured = [], evidence = []; fakeUpstream(t, captured);
  const plan = { scope: ID, fingerprint: 'same-checkpoint-history', checkpoint: 2, historyStart: 0, coveredEnd: 2,
    originalSummary: 'STALE_SUMMARY', records: [{ step: 0, text: 'Edited reply' }],
    edits: [{ key: ID + '/a', messageId: 'a', text: 'Edited reply' }] };
  let summaryCalls = 0;
  const summaryEngine = require('../summary.cjs').createSummaryEngine({ upstream: 'https://example.com',
    generateText: async () => { summaryCalls++; return 'Verified handoff.'; } });
  const server = createProxy({ upstream: 'https://example.com', getRules: () => plan.edits,
    getRulesForRequest: async () => ({ rules: [], compaction: plan }), summaryEngine, onEvidence: item => evidence.push(item) });
  try {
    const url = await listen(server);
    for (const model of ['old-model', 'selected-model']) {
      const body = { model, requestId: 'agent/' + ID + '/turn', request: { contents: [
        { role: 'user', parts: [{ text: '<CONTEXT_SUMMARY><summary>STALE_SUMMARY</summary></CONTEXT_SUMMARY>' }] }] } };
      const response = await fetch(url + '/v1internal:generateContent', { method: 'POST', body: JSON.stringify(body) });
      assert.equal(response.status, 200); await response.text();
    }
    assert.equal(summaryCalls, 1);
    assert.equal(captured[1].model, 'selected-model');
    assert.match(captured[1].request.contents[0].parts[0].text, /Verified handoff/);
    assert.equal(evidence.at(-1).evidence[0].summarySourceModel, 'old-model');
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('a malformed segment retries then splits without repeating nine peers or forwarding partial history', async t => {
  const captured = [], evidence = [], progress = [], prompts = [];
  fakeUpstream(t, captured);
  const { createSummaryEngine, extractText } = require('../summary.cjs');
  const records = Array.from({ length: 10 }, (_, i) => ({ step: i * 32, kind: 'assistant', text: 'ITEM_' + i }));
  records[1].text = 'EDITED_' + 'x'.repeat(106400) + '_END';
  const plan = { scope: ID, fingerprint: 'malformed-checkpoint', checkpoint: 380, historyStart: 0, coveredEnd: 380,
    records, edits: [{ key: ID + '/a', messageId: 'a', text: records[1].text }], originalSummary: 'STALE_SUMMARY' };
  let persistent = true;
  const summaryEngine = createSummaryEngine({ upstream: 'https://example.com', onProgress: item => progress.push(item),
    generateText: async (_url, _body, _headers, prompt) => {
      prompts.push(prompt);
      if (prompt.startsWith('Merge')) {
        assert.match(prompt, /MAP_0.*FIRST_HALF.*SECOND_HALF.*MAP_2/s);
        assert.doesNotMatch(prompt, /PARTIAL/);
        return 'VERIFIED_HANDOFF';
      }
      if (prompt.includes('Recovery fragment 1/2')) return 'FIRST_HALF';
      if (prompt.includes('Recovery fragment 2/2') && !persistent) return 'SECOND_HALF';
      const item = /ITEM_(\d+)/.exec(prompt);
      if (item) return 'MAP_' + item[1];
      return extractText(Buffer.from(JSON.stringify({ candidates: [{ finishReason: 'MALFORMED_FUNCTION_CALL',
        content: { parts: [{ text: 'PARTIAL' }] } }] })));
    } });
  const server = createProxy({ upstream: 'https://example.com', getRules: () => plan.edits,
    getRulesForRequest: async () => ({ rules: [], compaction: plan }), summaryEngine, onEvidence: item => evidence.push(item) });
  try {
    const url = await listen(server);
    const send = () => fetch(url + '/v1internal:generateContent', { method: 'POST', body: JSON.stringify({
      model: 'test', requestId: 'agent/' + ID + '/turn', request: { contents: [
        { role: 'user', parts: [{ text: '<CONTEXT_SUMMARY><summary>STALE_SUMMARY</summary></CONTEXT_SUMMARY>' }] }] } }) });
    const failed = await send();
    assert.equal(failed.status, 409); await failed.text(); assert.equal(captured.length, 0);
    assert.equal(evidence.at(-1).summary.node.recoveryDepth, 1);
    assert.equal(evidence.at(-1).summary.node.code, 'EDIT_SUMMARY_MALFORMED_CALL');
    assert.deepEqual(progress.filter(e => e.recovery).map(e => e.recovery.split), [false, true]);
    assert.equal(prompts.filter(p => p.includes('EDITED_') && p.includes('_END')).length, 2);
    assert.equal(prompts.filter(p => p.includes('Recovery fragment')).length, 2);
    persistent = false;
    const success = await send();
    assert.equal(success.status, 200); await success.text();
    assert.equal(prompts.filter(p => p.includes('ITEM_')).length, 9);
    assert.equal(prompts.filter(p => p.includes('Recovery fragment 1/2')).length, 1);
    assert.equal(captured.length, 1);
    const sent = captured[0].request.contents[0].parts[0].text;
    assert.ok(sent.includes(records[1].text)); assert.match(sent, /VERIFIED_HANDOFF/);
    assert.doesNotMatch(sent, /STALE_SUMMARY|PARTIAL/);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('failed recovery blocks stale input and preserves scoped diagnostic counters without raw history', async t => {
  const captured = [], evidence = []; fakeUpstream(t, captured);
  const server = createProxy({ upstream: 'https://example.com', getRules: () => [{ cascadeId: ID }], onEvidence: item => evidence.push(item),
    getRulesForRequest: async () => ({ rules: [], compaction: {} }), summaryEngine: { rebuild: async () => {
      const error = new Error('摘要重建超时，请重试');
      error.summaryProgress = { scope: ID, checkpoint: 403, completed: 12, chunks: 13, recoveries: 1,
        node: { kind: 'map', node: 'hash', code: 'EDIT_SUMMARY_IDLE_TIMEOUT' } };
      throw error;
    } } });
  try {
    const url = await listen(server);
    const response = await fetch(url + '/v1internal:streamGenerateContent', { method: 'POST', body: JSON.stringify({
      requestId: 'agent/' + ID + '/turn', request: { contents: [{ role: 'user', parts: [{ text: 'PRIVATE_HISTORY' }] }] } }) });
    assert.equal(response.status, 409); await response.text(); assert.equal(captured.length, 0);
    assert.equal(evidence.at(-1).scope, ID); assert.equal(evidence.at(-1).summary.completed, 12);
    assert.ok(!JSON.stringify(evidence).includes('PRIVATE_HISTORY'));
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('native media, artifacts, subagents and tasks survive the full summary and relay flow', async t => {
  const captured = [], evidence = [], summaryPrompts = []; fakeUpstream(t, captured);
  const { buildEditPlan } = require('../history.cjs');
  const { createSummaryEngine } = require('../summary.cjs');
  const makeRule = (messageId, original, text) => ({ key: ID + '/' + messageId, messageId, cascadeId: ID,
    original, text, occurrence: 0, matchCount: 1 });
  const rules = [makeRule('a', 'COVERED_OLD', 'COVERED_NEW'), makeRule('b', 'RECENT_OLD', 'RECENT_NEW')];
  const tasks = [{ taskId: 'task-1', toolName: 'run_command', description: 'local development server', isDaemon: true }];
  const artifacts = [{ artifactName: 'pasted', artifactAbsoluteUri: 'file:///C:/work/pasted.png', lastEdited: '2026-11-29T02:18:15.243585300Z' }];
  const subagents = [{ spec: { typeName: 'worker', role: 'Worker' }, result: { conversationId: 'child-1', workspaceUris: ['file:///C:/work'] } }];
  const steps = [
    { status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { messageId: 'a', response: 'COVERED_OLD' } },
    { status: 'CORTEX_STEP_STATUS_DONE', checkpoint: { sessionSummary: '<summary>STALE_HISTORY', includedStepIndexEnd: 1,
      capturedUserRequests: [{ text: 'Continue the task' }, { media: [{ mimeType: 'image/png', uri: 'C:/work/pasted.png' }] }],
      artifactSnapshots: artifacts, subagentSnapshots: subagents, totalSubagentCount: 1, runningTaskSnapshots: tasks } },
    { status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { messageId: 'b', response: 'RECENT_OLD' } },
  ];
  const envelope = '<CONTEXT_SUMMARY>\nThe following is a summary of the conversation history that has been truncated to fit within the context window:\n\n' +
    'This summary was generated at 2026-11-28T16:54:09+08:00.\n\n' +
    '# User Requests\nThe following were the most recent user requests in chronological order:\n1. Continue the task\n2.\n  - [Attachment: image/png (C:/work/pasted.png)]\n\n' +
    '# Previous Session Summary:\n<summary>STALE_HISTORY' +
    '\n\n# Artifacts\nYou have the 1 following artifacts written to the artifacts directory:\n' +
    '[ARTIFACT: pasted]\nPath: file:///C:/work/pasted.png\nLast Edited: 2026-11-29T02:18:15Z' +
    '\n\n# Subagents (1 total)\nThe following subagents were spawned during this conversation.\n' +
    'View the conversation log to see the full conversation with the subagent and use send_message with the conversation_id to communicate with them.\n\n' +
    JSON.stringify(subagents[0], null, 2) +
    '\n\n# Running Background Tasks\nThe following background tasks were running at the time this checkpoint was created.\n' +
    'Use the manage_task tool to interact with them (e.g. to kill them or check their status).\n\n' + JSON.stringify(tasks[0], null, 2) +
    LOGS_FOOTER + '\n</CONTEXT_SUMMARY>';
  const body = { model: 'test-model', requestId: 'agent/' + ID + '/turn', request: { labels: { cascade_id: ID }, contents: [
    { role: 'user', parts: [{ text: envelope }] }, { role: 'model', parts: [{ text: 'RECENT_OLD' }] },
    { role: 'user', parts: [{ text: 'Continue' }] }] } };
  const server = createProxy({ upstream: 'https://example.com', getRules: () => rules, onEvidence: item => evidence.push(item),
    getRulesForRequest: async input => buildEditPlan(steps, rules, input),
    summaryEngine: createSummaryEngine({ upstream: 'https://example.com', generateText: async (_u, _b, _h, prompt) => {
      summaryPrompts.push(prompt); return 'Corrected conversation summary';
    } }) });
  try {
    const url = await listen(server);
    const response = await fetch(url + '/v1internal:streamGenerateContent', { method: 'POST', body: JSON.stringify(body) });
    assert.equal(response.status, 200); await response.text();
    assert.equal(summaryPrompts.length, 1);
    assert.ok(summaryPrompts[0].includes('COVERED_NEW')); assert.ok(!summaryPrompts[0].includes('COVERED_OLD'));
    const sent = JSON.stringify(captured[0]);
    assert.ok(sent.includes('COVERED_NEW') && sent.includes('RECENT_NEW'));
    assert.ok(!sent.includes('STALE_HISTORY') && !sent.includes('RECENT_OLD'));
    assert.ok(sent.includes('1. Continue the task') && sent.includes('transcript_full.jsonl'));
    assert.ok(captured[0].request.contents[0].parts[0].text.includes(JSON.stringify(tasks[0], null, 2)));
    assert.ok(captured[0].request.contents[0].parts[0].text.includes(JSON.stringify(subagents[0], null, 2)));
    assert.ok(captured[0].request.contents[0].parts[0].text.includes('[Attachment: image/png (C:/work/pasted.png)]'));
    assert.deepEqual(evidence.at(-1).evidence.map(item => item.state), ['summary-rewritten', 'rewritten', 'outbound-verified']);
    const proof = evidence.at(-1).evidence.at(-1);
    assert.equal(proof.payloadHash, require('../proxy.cjs').hash(captured.rawBytes));
    assert.equal(proof.replaced, 1); assert.equal(proof.summaryReplaced, true);
  } finally { await new Promise(resolve => server.close(resolve)); }
});


test('gzip outbound proof hashes the exact compressed bytes delivered to upstream', async t => {
  const zlib = require('node:zlib'), { hash } = require('../proxy.cjs');
  const evidence = []; let raw;
  t.mock.method(https, 'request', (_options, callback) => {
    const outgoing = new EventEmitter(); outgoing.setTimeout = () => outgoing;
    outgoing.end = bytes => {
      raw = Buffer.from(bytes);
      const response = Readable.from(['{}']); response.statusCode = 200; response.headers = {};
      callback(response);
    };
    outgoing.destroy = () => {}; return outgoing;
  });
  const rule = { key: ID + '/a', cascadeId: ID, original: 'OLD', text: 'NEW', occurrence: 0, matchCount: 1 };
  const server = createProxy({ upstream: 'https://example.com', getRules: () => [rule], onEvidence: e => evidence.push(e) });
  try {
    const url = await listen(server);
    const tool = { role: 'user', parts: [{ functionResponse: { name: 'run_command', id: 'call-1',
      response: { stdout: 'same line\n'.repeat(800), exitCode: 1 } } }] };
    const body = { requestId: 'agent/' + ID + '/turn', request: { contents: [{ role: 'model', parts: [{ text: 'OLD' }] }, tool] } };
    const response = await fetch(url + '/v1internal:generateContent', { method: 'POST', headers: { 'content-encoding': 'gzip' }, body: zlib.gzipSync(Buffer.from(JSON.stringify(body))) });
    assert.equal(response.status, 200); await response.text();
    assert.equal(evidence.at(-1).evidence.at(-1).payloadHash, hash(raw));
    const sent = JSON.parse(zlib.gunzipSync(raw)).request.contents;
    assert.equal(sent[0].parts[0].text, 'NEW');
    assert.deepEqual(sent[1], tool);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
