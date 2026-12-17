'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const { extractText, generate, createSummaryEngine } = require('../summary.cjs');
const event = (text, finishReason, index = 0) => ({ response: { candidates: [{ index, content: { parts: [{ text }] }, ...(finishReason ? { finishReason } : {}) }] } });
const sse = (...events) => events.map(value => 'data: ' + (typeof value === 'string' ? value : JSON.stringify(value)) + '\n\n').join('');

test('SSE line endings, comments, split data fields, JSON envelopes and compressed responses', () => {
  const wire = ': heartbeat\n\n' + sse(event('正文😀'), event('', 'STOP'));
  for (const ending of ['\n', '\r\n', '\r']) assert.equal(extractText(Buffer.from(wire.replace(/\n/g, ending))), '正文😀');
  assert.equal(extractText(Buffer.from('data: {"candidates":\ndata: [{"finishReason":"STOP","content":{"parts":[{"text":"OK"}]}}]}\n\n')), 'OK');
  for (const value of [event('OK', 'STOP'), [event('O'), event('K', 'STOP')]]) assert.equal(extractText(Buffer.from(JSON.stringify(value))), 'OK');
  for (const [encoding, compress] of [['gzip', zlib.gzipSync], ['br', zlib.brotliCompressSync], ['deflate', zlib.deflateSync]]) {
    assert.equal(extractText(compress(Buffer.from(wire)), { 'content-encoding': encoding }), '正文😀');
  }
});

test('incomplete and corrupt streams never return partial text and diagnostics exclude content', () => {
  const cases = [sse(event('PRIVATE')), sse(event('PRIVATE'), ' [DONE]').slice(0, -2),
    sse(event('PRIVATE')) + 'data: {"response":', JSON.stringify(event('PRIVATE')),
    Buffer.concat([Buffer.from(sse(event('PRIVATE'))), Buffer.from([0xf0, 0x9f])])];
  for (const value of cases) assert.throws(() => extractText(Buffer.from(value)), error => {
    assert.equal(error.code, 'EDIT_SUMMARY_INCOMPLETE');
    assert.ok(!JSON.stringify(error.responseDiagnostics).includes('PRIVATE')); return true;
  });
  assert.throws(() => extractText(zlib.gzipSync(Buffer.from(sse(event('PRIVATE')))).subarray(0, 12), { 'content-encoding': 'gzip' }), { code: 'EDIT_SUMMARY_INCOMPLETE' });
});

test('explicit refusals and truncation override text, STOP and DONE and never become recoverable', () => {
  for (const [reason, code] of Object.entries({ SAFETY: 'EDIT_SUMMARY_REJECTED', RECITATION: 'EDIT_SUMMARY_REJECTED',
    BLOCKLIST: 'EDIT_SUMMARY_REJECTED', MAX_TOKENS: 'EDIT_SUMMARY_TRUNCATED', CONTINUATION: 'EDIT_SUMMARY_TRUNCATED',
    OTHER: 'EDIT_SUMMARY_STOPPED', UNRECOGNIZED_REASON: 'EDIT_SUMMARY_STOPPED' })) {
    assert.throws(() => extractText(Buffer.from(sse(event('partial'), event('', reason), '[DONE]'))), { code });
  }
  assert.throws(() => extractText(Buffer.from(sse(event('text', 'STOP'), { response: { promptFeedback: { blockReason: 'SAFETY' } } }, '[DONE]'))), { code: 'EDIT_SUMMARY_REJECTED' });
  assert.throws(() => extractText(Buffer.from(sse(event('text'), event('', 'STOP', 1)))), { code: 'EDIT_SUMMARY_INCOMPLETE' });
  assert.throws(() => extractText(Buffer.from(sse(event('text', 'STOP'), event('trailing')))), { code: 'EDIT_SUMMARY_PROTOCOL' });
  assert.throws(() => extractText(Buffer.from(sse(event('', 'STOP')))), { code: 'EDIT_SUMMARY_EMPTY' });
});

function transport(t, responder) {
  const requests = [];
  t.mock.method(https, 'request', (options, callback) => {
    const request = new EventEmitter(); request.setTimeout = () => request;
    let closed = false;
    request.destroy = error => { if (closed) return; closed = true; if (error) request.emit('error', error); request.emit('close'); };
    request.end = bytes => {
      requests.push(JSON.parse(bytes));
      queueMicrotask(() => {
        if (options.signal?.aborted) { const error = new Error('cancelled'); error.name = 'AbortError'; request.destroy(error); return; }
        const response = new EventEmitter(); response.statusCode = 200; response.headers = {}; response.complete = true;
        callback(response); responder(response, requests.length, request);
      });
    };
    return request;
  });
  return requests;
}
const context = { body: { model: 'test' }, headers: {} };
const plan = { fingerprint: 'wire-recovery', scope: 'scope', records: [{ step: 0, text: 'CORRECTED' }] };

test('malformed function output is discarded and only the failed summary request is retried', async t => {
  const malformed = event('PARTIAL', 'MALFORMED_FUNCTION_CALL');
  const requests = transport(t, (response, count) => {
    response.emit('data', Buffer.from(count === 1 ? sse(malformed) : sse(event('COMPLETE', 'STOP'))));
    response.emit(count === 1 ? 'aborted' : 'end');
  });
  const progress = [];
  const engine = createSummaryEngine({ upstream: 'https://example.com', onProgress: item => progress.push(item) });
  const result = await engine.rebuild(plan, context);
  assert.equal(result.summary, 'COMPLETE');
  assert.equal(result.recoveries, 1);
  assert.deepEqual(requests[0].request, requests[1].request);
  const recovery = progress.find(item => item.recovery).recovery;
  assert.equal(recovery.reason, 'EDIT_SUMMARY_MALFORMED_CALL');
  assert.equal(recovery.response.finishReason, 'MALFORMED_FUNCTION_CALL');
  assert.equal(recovery.split, false);
  assert.ok(!JSON.stringify(progress).includes('PARTIAL'));
  assert.equal((await engine.rebuild(plan, context)).summary, 'COMPLETE');
  assert.equal(requests.length, 2);
});

test('persistent malformed output retries once and splits a short input only once without poisoning reuse', async t => {
  const requests = transport(t, (response, count) => {
    const value = count <= 4 ? event('PARTIAL', 'MALFORMED_FUNCTION_CALL') : event('VERIFIED', 'STOP');
    response.emit('data', Buffer.from(JSON.stringify(value))); response.emit('end');
  });
  const input = { ...plan, checkpoint: 380, historyStart: 0, coveredEnd: 380, edits: [] };
  const engine = createSummaryEngine({ upstream: 'https://example.com' });
  await assert.rejects(engine.rebuild(input, context), { code: 'EDIT_SUMMARY_MALFORMED_CALL' });
  assert.equal(requests.length, 4);
  assert.deepEqual(requests[0].request, requests[1].request);
  for (const [i, child] of requests.slice(2).entries()) {
    assert.ok(child.request.contents[0].parts[0].text.includes('Recovery fragment ' + (i + 1) + '/2'));
  }
  assert.equal((await engine.rebuild(input, context)).summary, 'VERIFIED');
  assert.deepEqual(await engine.rebuild(input, { body: { model: 'other' } }),
    { summary: 'VERIFIED', cached: true, sourceModel: context.body.model });
  assert.equal(requests.length, 5);
});

test('a format event never overrides a block, truncation, service error or HTTP permission failure', async t => {
  const malformed = event('PARTIAL', 'MALFORMED_FUNCTION_CALL');
  const bodies = [
    [200, sse(malformed, event('', 'SAFETY')), 'EDIT_SUMMARY_REJECTED'],
    [200, sse(malformed, event('', 'MAX_TOKENS')), 'EDIT_SUMMARY_TRUNCATED'],
    [200, sse(malformed, event('', 'CONTINUATION'), event('', 'SAFETY')), 'EDIT_SUMMARY_REJECTED'],
    [200, JSON.stringify([malformed, { promptFeedback: { blockReason: 'SAFETY' } }]), 'EDIT_SUMMARY_REJECTED'],
    [200, sse(malformed, { error: { code: 403 } }), 'EDIT_SUMMARY_SERVICE_ERROR'],
    [403, sse(malformed), 403],
  ];
  let current;
  const requests = transport(t, response => {
    response.statusCode = current[0];
    response.emit('data', Buffer.from(current[1])); response.emit('end');
  });
  for (current of bodies) {
    const before = requests.length;
    await assert.rejects(createSummaryEngine({ upstream: 'https://example.com' }).rebuild(plan, context),
      typeof current[2] === 'number' ? { statusCode: current[2] } : { code: current[2] });
    assert.equal(requests.length, before + 1);
  }
});

test('real transport and engine recover normal EOF without STOP, without caching the partial text', async t => {
  const requests = transport(t, (response, count) => {
    response.emit('data', Buffer.from(count === 1 ? sse(event('PARTIAL')) : sse(event('COMPLETE', 'STOP'))));
    response.emit('end');
  });
  const progress = [];
  const engine = createSummaryEngine({ upstream: 'https://example.com', onProgress: event => progress.push(event) });
  const result = await engine.rebuild(plan, context);
  assert.equal(result.summary, 'COMPLETE'); assert.equal(requests.length, 2); assert.equal(result.recoveries, 1);
  assert.equal(progress.find(item => item.recovery)?.recovery.reason, 'EDIT_SUMMARY_INCOMPLETE');
  assert.equal((await engine.rebuild(plan, context)).summary, 'COMPLETE'); assert.equal(requests.length, 2);
});

test('persistent normal EOF has a bounded retry count and leaves scoped protocol diagnostics', async t => {
  const requests = transport(t, response => { response.emit('data', Buffer.from(sse(event('PARTIAL')))); response.emit('end'); });
  const engine = createSummaryEngine({ upstream: 'https://example.com' });
  await assert.rejects(engine.rebuild(plan, context), error => {
    assert.equal(error.summaryProgress.scope, 'scope');
    assert.equal(error.summaryProgress.node.response.stop, false);
    assert.ok(!JSON.stringify(error.summaryProgress).includes('PARTIAL')); return true;
  });
  assert.equal(requests.length, 2);
});

test('HTTP truncation and connection close cannot validate a complete-looking response', async t => {
  transport(t, (response, count, request) => {
    if (count === 1) { response.complete = false; response.emit('data', Buffer.from(sse(event('text', 'STOP')))); response.emit('end'); }
    else request.destroy();
  });
  await assert.rejects(generate('https://example.com', context.body, {}, 'input'), { code: 'EDIT_SUMMARY_INCOMPLETE' });
  await assert.rejects(generate('https://example.com', context.body, {}, 'input'), { code: 'EDIT_SUMMARY_RESPONSE_ABORTED' });
});

test('temporary HTTP service failures recover while authentication and explicit refusals do not retry', async t => {
  const requests = transport(t, (response, count) => { response.statusCode = count === 1 ? 503 : 200; response.emit('data', Buffer.from(sse(event('ok', 'STOP')))); response.emit('end'); });
  assert.equal((await createSummaryEngine({ upstream: 'https://example.com' }).rebuild(plan, context)).summary, 'ok');
  assert.equal(requests.length, 2);
  for (const statusCode of [400, 401, 403]) {
    let calls = 0;
    const engine = createSummaryEngine({ upstream: 'https://example.com', generateText: async () => { calls++; const error = new Error('rejected'); error.statusCode = statusCode; throw error; } });
    await assert.rejects(engine.rebuild(plan, context)); assert.equal(calls, 1);
  }
});

test('truncation takes priority even if the stream subsequently aborts or has a malformed tail', async t => {
  let mode = 'aborted';
  const requests = transport(t, (response, _count, request) => {
    response.emit('data', Buffer.from(sse(event('partial'), event('', 'MAX_TOKENS'))));
    response.emit('data', Buffer.from('data: {"broken":'));
    if (mode === 'aborted') response.emit('aborted');
    else if (mode === 'close') request.destroy();
    else { response.complete = mode !== 'complete-false'; response.emit('end'); }
  });
  for (mode of ['aborted', 'close', 'complete-false', 'malformed']) {
    const before = requests.length;
    await assert.rejects(createSummaryEngine({ upstream: 'https://example.com' }).rebuild(plan, context), { code: 'EDIT_SUMMARY_TRUNCATED' });
    assert.equal(requests.length, before + 1);
  }
});

test('intact truncation events in gzip, deflate and Brotli take priority over incomplete compression', () => {
  const { findResponseRejection } = require('../summary-response.cjs');
  const wire = Buffer.from(sse(event('', 'MAX_TOKENS')) + ': ' + 'trailing-data '.repeat(100));
  for (const [encoding, compress] of [['gzip', zlib.gzipSync], ['deflate', zlib.deflateSync], ['br', zlib.brotliCompressSync]]) {
    const bytes = compress(wire);
    for (let cut = 1; cut <= 3; cut++) {
      const partial = bytes.subarray(0, bytes.length - cut);
      assert.equal(findResponseRejection(partial, { 'content-encoding': encoding })?.code, 'EDIT_SUMMARY_TRUNCATED');
      assert.throws(() => extractText(partial, { 'content-encoding': encoding }), { code: 'EDIT_SUMMARY_TRUNCATED' });
    }
  }
});

test('configured concurrency cannot exceed the production limit', () => {
  assert.throws(() => createSummaryEngine({ upstream: 'https://example.com', concurrency: 4 }), /1–3/);
});
