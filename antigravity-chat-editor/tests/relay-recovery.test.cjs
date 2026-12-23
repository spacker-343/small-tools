'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const https = require('node:https');
const { once } = require('node:events');
const { createProxy } = require('../proxy.cjs');

const scope = '11111111-1111-4111-8111-111111111111';
const stream = '/v1internal:streamGenerateContent?alt=sse';
const body = JSON.stringify({ model: 'test', requestId: 'agent/' + scope + '/unit', request: {
  contents: [{ role: 'user', parts: [{ text: '<CONTEXT_SUMMARY>OLD</CONTEXT_SUMMARY>' }] }]
} });
const plan = { scope, checkpoint: 65, historyStart: 0, coveredEnd: 65, fingerprint: 'fixed',
  originalSummary: 'OLD', edits: [{ key: scope + '/unit', text: 'EDITED', messageId: 'unit' }],
  records: [{ step: 1, text: 'FIRST' }, { step: 33, text: 'SECOND' }] };
const event = (text, finishReason = 'STOP') => 'data: ' + JSON.stringify({ response: {
  candidates: [{ index: 0, content: { parts: [{ text }] }, finishReason }]
} }) + '\n\n';

// Both legs are real loopback sockets. Only the HTTPS destination is replaced.
async function fixture(t, handler, compaction) {
  const events = [], requests = [];
  const upstream = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8').on('data', part => { raw += part; }).on('end', () => {
      requests.push(JSON.parse(raw));
      handler(res, requests.at(-1), requests.length);
    });
  });
  const relay = createProxy({ upstream: 'https://example.invalid', getRules: () => [{ cascadeId: scope }],
    getRulesForRequest: async () => ({ rules: [], compaction }), onEvidence: item => events.push(item) });
  for (const server of [upstream, relay]) {
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    t.after(() => { server.close(); server.closeAllConnections(); });
  }
  t.mock.method(https, 'request', (options, cb) => http.request({ ...options,
    hostname: '127.0.0.1', port: upstream.address().port, agent: false }, cb));
  return { events, requests, send: (path = stream, signal) => fetch('http://127.0.0.1:' + relay.address().port + path,
    { method: 'POST', body, signal, redirect: 'error' }) };
}

test('a genuine summary SAFETY stop reaches SSE and JSON callers with no main dispatch or leaked text', async t => {
  const { send, requests, events } = await fixture(t, res => {
    res.end(event('PRIVATE INCOMPLETE TEXT', 'SAFETY'));
  }, { ...plan, records: plan.records.slice(0, 1) });
  for (const path of [stream, '/v1internal:generateContent']) {
    const response = await send(path);
    assert.equal(response.status, 200);
    const wire = await response.text();
    if (path === stream) {
      assert.match(response.headers.get('content-type'), /text\/event-stream/);
      assert.match(wire, /^data: .*\n\n$/);
    }
    assert.deepEqual(JSON.parse(wire.replace(/^data: /, '')), { response: { candidates: [{ index: 0, finishReason: 'SAFETY' }] } });
    assert.equal(events.at(-1).state, 'blocked');
    assert.equal(events.at(-1).delivery, 'safety-stop');
    assert.equal(events.at(-1).summary.node.code, 'EDIT_SUMMARY_REJECTED');
  }
  assert.equal(requests.length, 2);
  assert.ok(requests.every(item => item.requestId.includes('/edit-summary/')));
  assert.ok(!JSON.stringify(events).includes('PRIVATE'));
});

test('summary input blocks retain only the original prompt enum on SSE and JSON without dispatch or retry', async t => {
  const reasons = ['SAFETY', 'PROHIBITED_CONTENT'];
  const { send, requests, events } = await fixture(t, (res, _req, n) => {
    const promptFeedback = { blockReason: reasons[n - 1], blockReasonMessage: 'PRIVATE' };
    res.end(event('PRIVATE', undefined) + 'data: ' + JSON.stringify({ response: { promptFeedback } }) + '\n\n');
  }, { ...plan, records: plan.records.slice(0, 1) });
  for (const [index, path] of [stream, '/v1internal:generateContent'].entries()) {
    const response = await send(path);
    assert.equal(response.status, 200);
    const wire = await response.text();
    if (path === stream) assert.match(wire, /^data: .*\n\n$/);
    assert.deepEqual(JSON.parse(wire.replace(/^data: /, '')), { response: { promptFeedback: { blockReason: reasons[index] } } });
    const receipt = events.at(-1);
    assert.equal(receipt.state, 'blocked');
    assert.equal(receipt.delivery, 'prompt-blocked');
    assert.equal(receipt.summary.node.response.finishReason, 'PROMPT_BLOCKED');
    assert.equal(receipt.summary.node.response.blockReason, reasons[index]);
    assert.equal(requests.length, index + 1);
  }
  assert.ok(requests.every(req => req.requestId.includes('/edit-summary/')));
  assert.ok(!events.some(e => e.recovery || e.state === 'summary-ready'));
  assert.ok(!JSON.stringify(events).includes('PRIVATE'));
});

test('unrecognized prompt feedback and non-200 blocks are not converted to native terminal events', async t => {
  const { send, requests, events } = await fixture(t, (res, _req, n) => {
    res.writeHead(n === 1 ? 200 : 403);
    res.end(JSON.stringify({ promptFeedback: { blockReason: n === 1 ? 'PRIVATE' : 'SAFETY' } }));
  }, { ...plan, records: plan.records.slice(0, 1) });
  for (let i = 1; i <= 2; i++) {
    const response = await send();
    assert.equal(response.status, 409); assert.doesNotMatch(await response.text(), /PRIVATE/);
    assert.equal(requests.length, i);
    assert.equal(events.at(-1).delivery, undefined);
    assert.equal(events.at(-1).state, 'blocked');
  }
  assert.ok(!JSON.stringify(events).includes('PRIVATE'));
});

test('a missing map or non-success HTTP response cannot be converted to a normal safety event', async t => {
  const { send, requests, events } = await fixture(t, res => {
    res.writeHead(403); res.end(event('PRIVATE', 'SAFETY'));
  }, { ...plan, records: plan.records.slice(0, 1) });
  const response = await send();
  assert.equal(response.status, 409); await response.text();
  assert.equal(requests.length, 1); assert.equal(events.at(-1).delivery, undefined);
});

test('transient map and final merge failures recover using only complete ordered parts', async t => {
  let first = 0, merges = 0;
  const { send, events, requests } = await fixture(t, (res, req) => {
    if (!req.requestId.includes('/edit-summary/')) return res.end('main');
    const input = req.request.contents[0].parts[0].text;
    if (input.startsWith('Merge')) { merges++; res.writeHead(503); return res.end(''); }
    if (input.includes('FIRST') && ++first === 1) { res.writeHead(500); return res.end(''); }
    res.end(event(input.includes('FIRST') ? 'A'.repeat(9000) : 'SUCCESS_B'));
  }, plan);
  const response = await send();
  assert.equal(await response.text(), 'main');
  assert.equal(first, 2); assert.equal(merges, 2);
  assert.equal(requests.length, 6);
  const sent = requests.at(-1).request.contents[0].parts[0].text;
  assert.match(sent, /A{9000}.*SUCCESS_B.*EDITED/s);
  assert.doesNotMatch(sent, /OLD|FIRST|SECOND/);
  assert.ok(events.some(e => e.recovery?.mode === 'ordered-complete'));
  assert.equal(events.at(-1).state, 'forwarded');
});

test('a rejected final merge never falls back to its inputs', async t => {
  const { send, events, requests } = await fixture(t, (res, req) => {
    const merge = req.request.contents[0].parts[0].text.startsWith('Merge');
    res.end(event('PRIVATE', merge ? 'SAFETY' : 'STOP'));
  }, plan);
  const response = await send();
  assert.match(await response.text(), /SAFETY/);
  assert.equal(requests.length, 3);
  assert.equal(events.at(-1).delivery, 'safety-stop');
  assert.ok(!events.some(e => e.state === 'summary-ready' || e.recovery));
});

for (const invalid of ['<html>unexpected</html>', '{"unexpected":true}', 'empty-then-503']) {
  test('unrecognized merge output cannot enable local joining: ' + invalid, async t => {
    let merges = 0;
    const { send, events, requests } = await fixture(t, (res, req) => {
      if (!req.request.contents[0].parts[0].text.startsWith('Merge')) return res.end(event('GOOD'));
      merges++;
      if (invalid !== 'empty-then-503') return res.end(invalid);
      if (merges === 1) return res.end(event(''));
      res.writeHead(503); res.end('');
    }, plan);
    const response = await send();
    assert.equal(response.status, 409); await response.text();
    assert.equal(merges, 2);
    assert.equal(events.at(-1).state, 'blocked');
    assert.ok(requests.every(item => item.requestId.includes('/edit-summary/')));
    assert.ok(!events.some(e => e.state === 'summary-ready' || e.recovery?.mode === 'ordered-complete'));
  });
}

for (const stage of ['map', 'oversized-merge']) {
  test('no incomplete or oversized handoff on persistent failure at ' + stage, async t => {
    const { send, events, requests } = await fixture(t, (res, req) => {
      const input = req.request.contents[0].parts[0].text;
      if (stage === 'oversized-merge' && !input.startsWith('Merge')) return res.end(event('A'.repeat(24010)));
      res.writeHead(503); res.end('');
    }, plan);
    const response = await send();
    assert.equal(response.status, 409); await response.text();
    assert.equal(events.at(-1).state, 'blocked');
    assert.ok(requests.every(item => item.requestId.includes('/edit-summary/')));
    assert.ok(!events.some(e => e.state === 'summary-ready'));
  });
}

for (const phase of ['summary', 'awaiting-headers', 'streaming']) {
  test('downstream cancellation during ' + phase + ' is not an upstream fault', { timeout: 5000 }, async t => {
    const ready = Promise.withResolvers(), closed = Promise.withResolvers();
    const { send, events, requests } = await fixture(t, res => {
      res.on('close', closed.resolve);
      if (phase === 'streaming') res.write('started');
      ready.resolve();
    }, phase === 'summary' ? { ...plan, records: plan.records.slice(0, 1) } : undefined);
    const controller = new AbortController();
    const headers = send(stream, controller.signal);
    const result = headers.then(res => res.text()).catch(error => error.name);
    await ready.promise;
    if (phase === 'streaming') await headers;
    controller.abort();
    await closed.promise; await result;
    assert.equal(requests.length, 1);
    assert.deepEqual(events.filter(e => ['upstream-error', 'client-cancelled', 'blocked'].includes(e.state))
      .map(e => [e.state, e.phase]), [['client-cancelled', phase]]);
  });
}

for (const streaming of [false, true]) {
  test('real upstream disconnect is recorded once ' + (streaming ? 'mid-stream' : 'before headers'), { timeout: 5000 }, async t => {
    const { send, events, requests } = await fixture(t, res => {
      if (!streaming) return res.destroy();
      res.write('started', () => setTimeout(() => res.destroy(), 20));
    });
    if (streaming) await assert.rejects(send().then(res => res.text()));
    else {
      const response = await send();
      assert.equal(response.status, 502); await response.text();
    }
    assert.equal(requests.length, 1);
    assert.deepEqual(events.filter(e => e.state !== 'forwarded').map(e => [e.state, e.phase, e.code]),
      [['upstream-error', streaming ? 'streaming' : 'awaiting-headers', 'ECONNRESET']]);
  });
}
