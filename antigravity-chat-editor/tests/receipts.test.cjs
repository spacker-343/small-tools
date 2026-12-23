'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createReceipts } = require('../receipts.cjs');
test('notices distinguish refusal, truncation, network, and local errors without exposing free text', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-notice-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = createReceipts(dir);
  const blocked = (code, response) => {
    write({ state: 'blocked', scope: 'a', at: Date.now(), error: 'PRIVATE', summary: {
      checkpoint: 1407, model: 'gemini-4-neon-xhigh', node: { code, response } } });
    return write.noticesFor(['a'])[0];
  };
  const input = blocked('EDIT_SUMMARY_REJECTED', { finishReason: 'PROMPT_BLOCKED', blockReason: 'OTHER', blockReasonMessage: 'PRIVATE' });
  assert.equal(input.title, '摘要模型拒绝了输入');
  assert.equal(input.checkpoint, 1407);
  assert.equal(input.model, 'gemini-4-neon-xhigh');
  assert.match(input.detail, /未说明具体原因.*主请求未发送/);
  assert.equal(input.code, 'PROMPT_BLOCKED / OTHER');
  assert.doesNotMatch(JSON.stringify(input), /PRIVATE/);
  assert.equal(blocked('EDIT_SUMMARY_REJECTED', { finishReason: 'PROMPT_BLOCKED', blockReason: 'PRIVATE' }).code, 'PROMPT_BLOCKED');
  assert.equal(blocked('EDIT_SUMMARY_REJECTED', { finishReason: 'SAFETY' }).title, '摘要生成被安全过滤中止');
  assert.equal(blocked('EDIT_SUMMARY_TRUNCATED', { finishReason: 'MAX_TOKENS' }).title, '摘要生成被截断');
  assert.equal(blocked('ECONNRESET').title, '摘要服务连接异常');
  write({ state: 'upstream-error', scope: 'a', at: Date.now(), phase: 'streaming', code: 'ECONNRESET' });
  assert.match(write.noticesFor(['a'])[0].detail, /回复可能不完整/);
  write({ state: 'blocked', scope: 'a', at: Date.now(), error: 'PRIVATE' });
  assert.equal(write.noticesFor(['a'])[0].code, 'EDIT_BLOCKED');
  write({ state: 'forwarded', scope: 'a', at: Date.now(), status: 429 });
  assert.equal(write.noticesFor(['a'])[0].code, 'HTTP 429');
});

test('historical rejection codes use actual stop reasons, including records scoped only inside summary', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-notice-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cases = [
    ['MAX_TOKENS', '摘要生成被截断'], ['CONTINUATION', '摘要生成被截断'],
    ['MALFORMED_FUNCTION_CALL', '摘要响应格式错误'], ['OTHER', '摘要重建失败'],
    ['PRIVATE', '摘要重建失败'], [undefined, '摘要重建失败'],
    ['SAFETY', '摘要生成被安全过滤中止'], ['PROMPT_BLOCKED', '摘要模型拒绝了输入'],
  ];
  fs.writeFileSync(path.join(dir, 'forward-history.json'), JSON.stringify(cases.map(([finishReason], i) =>
    ({ state: 'blocked', at: Date.now(), summary: { scope: String(i), node: {
      code: 'EDIT_SUMMARY_REJECTED', response: { finishReason } } } }))));
  const write = createReceipts(dir, cases.length + 1);
  for (let i = 0; i < 4; i++) write({ scope: 'unrelated', state: 'forwarded', status: 200, at: Date.now() });
  const notices = createReceipts(dir).noticesFor(cases.map((_, i) => String(i)));
  assert.deepEqual(notices.map(n => n.title), cases.map(([, title]) => title));
  assert.doesNotMatch(JSON.stringify(notices), /PRIVATE/);
});

test('only recent, unresolved errors from requested views survive polling, restart and history eviction', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-notice-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = createReceipts(dir, 5);
  const record = (scope, state, age = 0) => write({ scope, state, status: 200, at: Date.now() - age });
  record('expired', 'blocked', 3600001);
  record('a', 'blocked');
  record('b', 'upstream-error');
  record('c', 'forwarded');
  assert.deepEqual(write.noticesFor(['expired', 'a', 'c']).map(e => e.scope), ['a']);
  assert.deepEqual(createReceipts(dir).noticesFor(['a', 'b']).map(e => e.scope), ['a', 'b']);
  record('a', 'forwarded');
  record('b', 'client-cancelled');
  for (let i = 0; i < 10; i++) record('c', 'forwarded');
  assert.deepEqual(createReceipts(dir).noticesFor(['a', 'b']), []);
});
test('transport receipts retain the source of shutdown without recording requests', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-receipts-'));
  try {
    const write = createReceipts(directory);
    write({ state: 'client-cancelled', phase: 'awaiting-headers', elapsedMs: 80, body: 'PRIVATE' });
    write({ state: 'upstream-error', phase: 'streaming', code: 'ECONNRESET', headers: { secret: 'PRIVATE' } });
    write({ state: 'blocked', delivery: 'safety-stop' });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory, 'forward-history.json'))), [
      { state: 'client-cancelled', phase: 'awaiting-headers', elapsedMs: 80 },
      { state: 'upstream-error', phase: 'streaming', code: 'ECONNRESET' },
      { state: 'blocked', delivery: 'safety-stop' },
    ]);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
test('a different conversation success cannot erase a failure; records survive restart and stay bounded', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-receipts-'));
  try {
    const write = createReceipts(directory, 4), file = path.join(directory, 'forward-history.json');
    write({ state: 'blocked', scope: 'first', error: 'failed', at: 1, body: 'PRIVATE', headers: { authorization: 'SECRET' } });
    for (let i = 0; i < 10; i++) write({ state: 'summary-building', scope: 'second', completed: i });
    write({ state: 'forwarded', scope: 'second', status: 200, at: 2 });
    assert.equal(JSON.parse(fs.readFileSync(file)).length, 2);
    assert.equal(JSON.parse(fs.readFileSync(file))[0].scope, 'first');
    assert.ok(!fs.readFileSync(file, 'utf8').includes('SECRET'));
    const restarted = createReceipts(directory, 4);
    for (let i = 3; i < 200; i++) restarted({ state: 'forwarded', scope: 'third', at: i });
    assert.equal(JSON.parse(fs.readFileSync(file)).length, 4);
    assert.equal(JSON.parse(fs.readFileSync(file))[0].scope, 'first');
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
