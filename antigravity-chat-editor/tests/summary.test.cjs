'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const { createSummaryEngine, extractText, chunks, generate } = require('../summary.cjs');

test('the real summary transport classifies its idle timeout and preserves the original main configuration', async t => {
  let timeoutMs, callback, captured;
  t.mock.method(https, 'request', () => {
    const request = new EventEmitter();
    request.setTimeout = (ms, listener) => { timeoutMs = ms; callback = listener; };
    request.destroy = error => { request.emit('error', error); request.emit('close'); };
    request.end = bytes => { captured = JSON.parse(bytes); queueMicrotask(callback); };
    return request;
  });
  const body = { model: 'gemini-4-carbon-high', request: { generationConfig: {
    maxOutputTokens: 65536, thinkingConfig: { thinkingLevel: 'HIGH', includeThoughts: true } } } };
  const before = structuredClone(body);
  await assert.rejects(generate('https://example.com', body, {}, 'INPUT'), error => {
    assert.equal(error.code, 'EDIT_SUMMARY_IDLE_TIMEOUT'); return true;
  });
  assert.equal(timeoutMs, 120000);
  assert.equal(captured.request.generationConfig.thinkingConfig.thinkingLevel, 'LOW');
  assert.deepEqual(body, before);
});

test('reports scoped progress and marks completion without exposing history or headers', async () => {
  const progress = [];
  const engine = createSummaryEngine({ upstream: 'https://example.com', generateText: async () => 'updated summary',
    onProgress: event => progress.push(event) });
  await engine.rebuild({ fingerprint: 'progress', scope: 'conversation-a', checkpoint: 3,
    records: [{ step: 0, text: 'PRIVATE_HISTORY' }] }, { body: { model: 'test' }, headers: { authorization: 'PRIVATE_TOKEN' } });
  assert.equal(progress[0].state, 'summary-building'); assert.equal(progress.at(-1).state, 'summary-ready');
  assert.equal(progress[0].scope, 'conversation-a'); assert.equal(progress[0].chunk, 1); assert.equal(progress[0].chunks, 1);
  assert.equal(progress.at(-1).scope, 'conversation-a'); assert.equal(progress.at(-1).checkpoint, 3);
  assert.equal(progress.at(-2).completed, 1);
  assert.ok(progress.every(event => Number.isFinite(event.at)));
  assert.ok(!JSON.stringify(progress).includes('PRIVATE_'));
});

test('rebuilds once from corrected history, deduplicates callers, and persists the cache', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-summary-'));
  const file = path.join(directory, 'cache.json'); const prompts = [];
  const generateText = async (_upstream, _body, _headers, prompt) => { prompts.push(prompt); return 'Corrected summary.'; };
  const plan = { fingerprint: 'corrected-history-v1', checkpoint: 4, records: [{ kind: 'assistant', edited: true, text: '**NEW_ONLY**' }] };
  const context = { body: { model: 'test-model' }, headers: { authorization: 'SECRET_TOKEN' } };
  try {
    const engine = createSummaryEngine({ upstream: 'https://example.com', cacheFile: file, generateText });
    const [first, second] = await Promise.all([engine.rebuild(plan, context), engine.rebuild(plan, context)]);
    assert.equal(first.summary, 'Corrected summary.'); assert.equal(second.summary, first.summary);
    assert.equal(prompts.length, 1); assert.ok(prompts[0].includes('**NEW_ONLY**'));
    assert.ok(!fs.readFileSync(file, 'utf8').includes('SECRET_TOKEN'));
    const restarted = createSummaryEngine({ upstream: 'https://example.com', cacheFile: file,
      generateText: async () => { throw new Error('cache should have been used'); } });
    assert.equal((await restarted.rebuild(plan, context)).cached, true);
    const reused = await engine.rebuild({ ...plan, fingerprint: 'corrected-history-v2' }, context);
    assert.equal(reused.cacheHits, 1); assert.equal(prompts.length, 1);
    await engine.rebuild({ ...plan, fingerprint: 'changed-history', records: [{ kind: 'assistant', edited: true, text: 'NEW_EDIT' }] }, context);
    assert.equal(prompts.length, 2);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('stream extraction ignores thinking and accepts SSE or JSON envelopes', () => {
  const first = { response: { candidates: [{ content: { parts: [{ text: 'hidden', thought: true }, { text: 'Fresh ' }] } }] } };
  const second = { response: { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'summary.' }] } }] } };
  assert.equal(extractText(Buffer.from('data: ' + JSON.stringify(first) + '\n\ndata: ' + JSON.stringify(second) + '\n\ndata: [DONE]\n\n'), {}), 'Fresh summary.');
  assert.equal(extractText(Buffer.from(JSON.stringify([first, second])), {}), 'Fresh summary.');
  assert.throws(() => extractText(Buffer.from('{"error":{"message":"failed"}}'), {}), { code: 'EDIT_SUMMARY_SERVICE_ERROR' });
  assert.throws(() => extractText(Buffer.from(JSON.stringify({ candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: 'incomplete' }] } }] })), {}), /未完整生成/);
  assert.throws(() => extractText(Buffer.from('data: ' + JSON.stringify(first) + '\n\n'), {}), /缺少完成标记/);
  assert.throws(() => extractText(Buffer.from(JSON.stringify(first)), {}), /缺少完成标记/);
  assert.equal(extractText(Buffer.from('data: ' + JSON.stringify(first) + '\n\ndata: [DONE]\n\n'), {}), 'Fresh');
});

test('chunking preserves edited message characters even when a record is large', () => {
  const records = [{ kind: 'assistant', edited: true, text: 'x'.repeat(250) }];
  assert.equal(chunks(records, 100).join(''), JSON.stringify(records[0]) + '\n');
});

test('later compaction reuses a corrected prefix instead of resummarizing the old history', async () => {
  const prompts = [], context = { body: { model: 'test-model' }, headers: {} };
  const engine = createSummaryEngine({ upstream: 'https://example.com', generateText: async (_u, _b, _h, prompt) => {
    prompts.push(prompt); return prompt.includes('NEW_USER') ? 'New history: NEW_USER' : 'Corrected prefix state.';
  } });
  const first = { fingerprint: 'first', scope: 'same-conversation', historyStart: 0, coveredEnd: 2,
    checkpoint: 2, edits: [{ text: 'EDITED_EXACT' }], records: [{ step: 0, kind: 'user', text: 'EARLIER_USER' },
      { step: 1, kind: 'assistant', text: 'EDITED_EXACT' }] };
  await engine.rebuild(first, context);
  const later = await engine.rebuild({ ...first, fingerprint: 'later', coveredEnd: 4, checkpoint: 4,
    records: [...first.records, { step: 3, kind: 'user', text: 'NEW_USER' }] }, { body: { model: 'other' } });
  assert.equal(prompts.length, 1);
  assert.equal(later.incremental, true);
  assert.ok(later.summary.includes('Corrected prefix state.'));
  assert.ok(later.summary.includes('NEW_USER'));
  assert.ok(!later.summary.includes('EARLIER_USER'));
});

test('a verified legacy prefix and a large tool delta require no generation across models or restart', async t => {
  const { digest, applyRebuiltSummary } = require('../history.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-delta-')), cacheFile = path.join(dir, 'summary.json');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const edit = { key: 'scope/a', messageId: 'a', text: '**改过的正文**\n\n`x`' };
  const initial = [{ step: 1, kind: 'assistant', messageId: 'a', text: edit.text, edited: true }];
  const prefix = { scope: 'scope', historyStart: 0, coveredEnd: 2, model: 'old', summary: 'SAFE', edits: [edit],
    prefixHash: digest(JSON.stringify(initial)), complete: true, at: Date.now() };
  fs.writeFileSync(cacheFile, JSON.stringify({ oldModelKey: prefix }));
  const records = [...initial, { step: 2, kind: 'user', query: '中途插话' }];
  for (let i = 0; i < 146; i++) {
    records.push({ step: i + 3, kind: 'tool-call', data: JSON.stringify({ name: 'read', thinkingSignature: 'NEVER_COPY' }) },
      { step: i + 3, kind: 'tool-result', status: 'CORTEX_STEP_STATUS_DONE', type: 'READ', data: 'z'.repeat(6000) });
  }
  const second = { ...edit, key: 'scope/b', messageId: 'b', text: '第二次修改\n**保留**' };
  records.push({ step: 149, kind: 'assistant', messageId: 'b', edited: true, text: second.text });
  const plan = { scope: 'scope', checkpoint: 150, historyStart: 0, coveredEnd: 150, records,
    fingerprint: 'new', originalSummary: 'STALE', edits: [edit, second] };
  const options = { upstream: 'https://example.com', cacheFile, generateText: async () => assert.fail('unexpected generation') };
  const result = await createSummaryEngine(options).rebuild(plan, { body: { model: 'new' } });
  assert.equal(result.segments, 0);
  assert.match(result.summary, /SAFE.*中途插话.*"call:read":146/s);
  assert.doesNotMatch(result.summary, /NEVER_COPY|zzz/);
  const reused = await createSummaryEngine(options).rebuild({ ...plan, fingerprint: 'different-wrapper' }, { body: { model: 'third' } });
  assert.equal(reused.cached, true);
  const part = { text: '<CONTEXT_SUMMARY>STALE</CONTEXT_SUMMARY>' };
  applyRebuiltSummary({ request: { contents: [{ role: 'user', parts: [part] }] } }, plan, reused.summary);
  assert.ok(part.text.includes(edit.text) && part.text.includes(second.text) && !part.text.includes('STALE'));
});

test('cross-model requests share in-flight work and unchanged nodes, never changed edits or another scope', async () => {
  let calls = 0;
  const engine = createSummaryEngine({ upstream: 'https://example.com', generateText: async () => 'result-' + ++calls });
  const plan = { fingerprint: 'same', historyStart: 0, scope: 'one', coveredEnd: 40, edits: [{ messageId: 'a', text: 'v1' }],
    records: [{ step: 0, kind: 'assistant', messageId: 'a', text: 'v1' }, { step: 32, kind: 'user', query: 'Q' }] };
  const run = (p, model) => engine.rebuild(p, { body: { model } });
  const [first, shared] = await Promise.all([run(plan, 'a'), run(plan, 'b')]);
  assert.equal(calls, 3); assert.equal(shared.summary, first.summary);
  const changed = structuredClone(plan);
  changed.edits[0].text = changed.records[0].text = 'v2';
  const updated = await run(changed, 'b');
  assert.notEqual(updated.summary, first.summary); assert.equal(updated.cacheHits, 1); assert.equal(calls, 5);
  const other = await run({ ...changed, scope: 'two' }, 'b');
  assert.notEqual(other.summary, updated.summary); assert.equal(calls, 8);
});

test('trailing tool results retain archived details in order or fall back together', () => {
  const { compactDelta } = require('../summary-delta.cjs');
  const result = i => ({ step: i, kind: 'tool-result', status: 'CORTEX_STEP_STATUS_DONE', data: 'RESULT_' + i });
  const rows = [result(0), { step: 1, kind: 'assistant', text: 'DONE' },
    ...Array.from({ length: 8 }, (_, i) => result(i + 2))];
  const delta = compactDelta(rows);
  assert.doesNotMatch(delta, /RESULT_0/);
  assert.match(delta, /DONE.*RESULT_2.*RESULT_9/s);
  assert.equal(compactDelta([...rows, result(10)]), null);
  assert.equal(compactDelta([...rows.slice(0, 2), { ...result(2), data: 'x'.repeat(50000) }]), null);
});

test('bounded increments merge once on overflow and use semantic summaries for tool-only or failed work', async () => {
  const prompts = [];
  const engine = createSummaryEngine({ upstream: 'https://example.com', generateText: async (_u, _b, _h, prompt) => {
    prompts.push(prompt); return prompts.length === 1 ? 'p'.repeat(47999) : 'MERGED';
  } });
  const records = [{ step: 0, kind: 'assistant', text: 'EDITED' }];
  const run = end => engine.rebuild({ scope: 'scope', historyStart: 0, fingerprint: String(end), coveredEnd: end,
    records: records.slice(), edits: [{ text: 'EDITED' }] }, { body: { model: 'a' } });
  await run(1);
  records.push({ step: 1, kind: 'user', query: 'NEXT' });
  assert.equal((await run(2)).summary, 'MERGED');
  assert.equal(prompts.length, 2); assert.match(prompts[1], /^Merge.*EDITED.*NEXT/s);
  records.push({ step: 2, kind: 'tool-result', status: 'CORTEX_STEP_STATUS_DONE', data: 'TOOL_ONLY' });
  await run(3); assert.match(prompts[2], /TOOL_ONLY/);
  records.push({ step: 3, kind: 'assistant', text: 'A' }, { step: 3, kind: 'tool-result', status: 'CORTEX_STEP_STATUS_ERROR', data: 'FAILED' });
  await run(4); assert.match(prompts[4], /FAILED/);
});

test('an interrupted multi-part rebuild resumes from a completed segment', async () => {
  const prompts = []; let failed = false;
  const engine = createSummaryEngine({ upstream: 'https://example.com', generateText: async (_u, _b, _h, prompt) => {
    prompts.push(prompt); if (prompts.length === 2 && !failed) { failed = true; throw new Error('temporary failure'); } return 'Progress summary.';
  } });
  const plan = { fingerprint: 'large-history', checkpoint: 3, records: [{ step: 0, text: 'x'.repeat(150000) }] };
  const context = { body: { model: 'test-model' }, headers: {} };
  await assert.rejects(engine.rebuild(plan, context), /temporary failure/);
  const result = await engine.rebuild(plan, context);
  assert.equal(result.summary, 'Progress summary.'); assert.equal(prompts.length, 4);
  assert.equal(result.cacheHits, 1); assert.ok(prompts[3].includes('Progress summary.'));
});
