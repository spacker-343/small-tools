'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const https = require('node:https');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const { createProxy } = require('../proxy.cjs');
const { createToolLogs, unpackLog } = require('../tool-logs.cjs');
const ID = '11111111-1111-4111-8111-111111111111';
const log = 'warning retained\n'.repeat(800) + 'unique final error\n';
const body = () => ({ requestId: 'agent/' + ID + '/turn', request: { cachedContent: 'old', contents: [
  { role: 'model', parts: [{ text: 'OLD_REPLY' }, { functionCall: { name: 'run_command', args: { command: 'test' } } }] },
  { role: 'user', parts: [{ functionResponse: { name: 'run_command', response: { stdout: log, exitCode: 1 } } }] }
] } });
function mock(t, captured) {
  t.mock.method(https, 'request', (options, callback) => {
    const request = new EventEmitter(); request.setTimeout = () => request;
    request.end = bytes => {
      captured.push({ bytes: Buffer.from(bytes), headers: options.headers });
      const response = Readable.from(['{}']); response.statusCode = 200; response.headers = {};
      callback(response);
    };
    request.destroy = () => {}; return request;
  });
}
async function listen(server) { await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); return 'http://127.0.0.1:' + server.address().port; }

test('preview forwards exact bytes by default, then compacts and restores actual tool output', async t => {
  const captured = [], receipts = [], toolLogs = createToolLogs(); mock(t, captured);
  const server = createProxy({ upstream: 'https://example.com', getRules: () => [], toolLogs, onEvidence: receipt => receipts.push(receipt) });
  try {
    const url = await listen(server), original = JSON.stringify(body(), null, 2);
    const send = async () => { const response = await fetch(url + '/v1internal:generateContent', { method: 'POST', body: original }); assert.equal(response.status, 200); await response.text(); };
    await send(); assert.equal(captured[0].bytes.toString(), original);
    const item = toolLogs.list(ID).items[0]; toolLogs.set({ cascadeId: ID, key: item.key, enabled: true });
    await send(); const sent = JSON.parse(captured[1].bytes);
    assert.equal(unpackLog(sent.request.contents[1].parts[0].functionResponse.response.stdout), log);
    assert.equal(sent.request.contents[1].parts[0].functionResponse.response.exitCode, 1);
    assert.deepEqual(sent.request.contents[0], body().request.contents[0]);
    assert.equal(receipts.at(-1).evidence.at(-1).toolLogsCompacted, 1);
    toolLogs.restore(ID); await send(); assert.equal(captured[2].bytes.toString(), original);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('tool compression coexists with assistant editing and proof hashes exact gzip bytes', async t => {
  const captured = [], receipts = [], toolLogs = createToolLogs(); mock(t, captured);
  toolLogs.rewrite(ID, body()); toolLogs.set({ cascadeId: ID, key: toolLogs.list(ID).items[0].key, enabled: true });
  const rule = { key: ID + '/reply', cascadeId: ID, original: 'OLD_REPLY', text: 'NEW_REPLY', occurrence: 0, matchCount: 1 };
  const server = createProxy({ upstream: 'https://example.com', getRules: () => [rule], toolLogs, onEvidence: receipt => receipts.push(receipt) });
  try {
    const url = await listen(server), bytes = zlib.gzipSync(JSON.stringify(body()));
    const response = await fetch(url + '/v1internal:streamGenerateContent', { method: 'POST', headers: { 'content-encoding': 'gzip', authorization: 'DO_NOT_STORE_THIS' }, body: bytes });
    assert.equal(response.status, 200); await response.text();
    const actual = JSON.parse(zlib.gunzipSync(captured[0].bytes));
    assert.equal(actual.request.contents[0].parts[0].text, 'NEW_REPLY');
    assert.equal(unpackLog(actual.request.contents[1].parts[0].functionResponse.response.stdout), log);
    const proof = receipts.at(-1).evidence.at(-1);
    assert.equal(proof.payloadHash, crypto.createHash('sha256').update(captured[0].bytes).digest('hex'));
    assert.equal(proof.replaced, 1); assert.equal(proof.toolLogsCompacted, 1);
    assert.ok(!JSON.stringify(receipts).includes('DO_NOT_STORE_THIS'));
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('preview-only operation does not block unknown payloads or rewrite unscoped checks', async t => {
  const captured = [], toolLogs = createToolLogs(); mock(t, captured);
  const server = createProxy({ upstream: 'https://example.com', getRules: () => [], toolLogs, onEvidence() {} });
  try {
    const url = await listen(server);
    for (const text of ['unrecognized wire format', JSON.stringify({ ...body(), requestId: 'native-background-check' }),
      JSON.stringify({ ...body(), requestId: 'agent/not-a-native-id' }), JSON.stringify({ request: { contents: {} } })]) {
      const response = await fetch(url + '/v1internal:generateContent', { method: 'POST', body: text });
      assert.equal(response.status, 200); await response.text(); assert.equal(captured.at(-1).bytes.toString(), text);
    }
  } finally { await new Promise(resolve => server.close(resolve)); }
});
