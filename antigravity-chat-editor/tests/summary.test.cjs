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
  await engine.rebuild({ ...first, fingerprint: 'later', coveredEnd: 4, checkpoint: 4,
    records: [...first.records, { step: 3, kind: 'user', text: 'NEW_USER' }] }, context);
  assert.equal(prompts.length, 3);
  assert.ok(prompts[2].includes('Corrected prefix state.'));
  assert.ok(prompts[2].includes('EDITED_EXACT'));
  assert.ok(prompts[2].includes('NEW_USER'));
  assert.ok(!prompts[2].includes('EARLIER_USER'));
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
