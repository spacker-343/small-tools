'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { packLog, unpackLog, compactOutput, createToolLogs, MARKER } = require('../tool-logs.cjs');
const ID = '11111111-1111-4111-8111-111111111111', OTHER = '22222222-2222-4222-8222-222222222222';
const output = 'unique ERROR: permission denied\r\n' + 'same warning 中文😀\r\n'.repeat(400) + 'exit failed\n';
function request(text = output) {
  return { requestId: 'agent/' + ID + '/turn', request: { cachedContent: 'cache', continuationToken: 'token', turnToken: 'turn', contents: [
    { role: 'user', parts: [{ text: 'keep this task' }] },
    { role: 'model', parts: [{ functionCall: { name: 'run_command', id: 'call-1', args: { command: 'run tests' } } }] },
    { role: 'user', parts: [{ functionResponse: { name: 'run_command', id: 'call-1', response: { stdout: text, exitCode: 1 } }, ptoken: 'obsolete' }] }
  ] } };
}

test('log packing retains all unique content, exact CRLF, Unicode and repeat counts', () => {
  const packed = packLog(output);
  assert.ok(packed.after < packed.before * 0.8); assert.equal(unpackLog(packed.value), output);
  assert.ok(packed.value.includes('permission denied') && packed.value.includes('exit failed'));
  assert.equal(packLog(packed.value), null);
  assert.equal(packLog('unique\n'), null);
  assert.equal(packLog('x'.repeat(1024 * 1024 + 1)), null);
  assert.throws(() => unpackLog(MARKER + JSON.stringify({ format: 'agy-line-runs-v1', characters: 10, runs: [['x', 1e12]] })), /无效/);
});

test('compression changes only output strings while retaining status and other structured facts', () => {
  const before = { result: { content: [{ type: 'text', text: output }] }, exitCode: 1, error: { message: 'SAFETY WARNING' },
    status: { text: output }, args: { command: 'original command', content: output, nested: { stdout: output } } };
  const result = compactOutput(before);
  assert.equal(result.fields, 1); assert.equal(unpackLog(result.value.result.content[0].text), output);
  assert.deepEqual(result.value.error, before.error); assert.deepEqual(result.value.args, before.args);
  assert.deepEqual(result.value.status, before.status);
  assert.equal(result.value.exitCode, 1); assert.equal(before.result.content[0].text, output);
});

test('preview is inactive by default; enabling, restarting and restoring are isolated by conversation', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tool-logs-')), file = path.join(directory, 'settings.json');
  try {
    let organizer = createToolLogs(file); const before = request(), input = structuredClone(before);
    assert.equal(organizer.rewrite(ID, input).changed, false); assert.deepEqual(input, before);
    const item = organizer.list(ID).items[0]; assert.equal(item.enabled, false);
    organizer.set({ cascadeId: ID, key: item.key, enabled: true });
    organizer = createToolLogs(file);
    const changed = request(); const result = organizer.rewrite(ID, changed);
    assert.equal(result.changed, true); assert.equal(result.evidence[0].state, 'tool-log-compacted');
    const part = changed.request.contents[2].parts[0];
    assert.equal(unpackLog(part.functionResponse.response.stdout), output);
    assert.equal(part.functionResponse.id, 'call-1'); assert.equal(part.functionResponse.response.exitCode, 1);
    assert.equal(part.ptoken, undefined); assert.equal(changed.request.cachedContent, undefined);
    assert.deepEqual(changed.request.contents.slice(0, 2), before.request.contents.slice(0, 2));
    assert.equal(organizer.rewrite(OTHER, request()).changed, false);
    organizer.restore(ID); assert.equal(organizer.rewrite(ID, request()).changed, false);
    assert.ok(!fs.readFileSync(file, 'utf8').includes('warning'));
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('stale previews cannot enable changed results and arbitrary replacement text is not accepted', () => {
  const organizer = createToolLogs(); organizer.rewrite(ID, request());
  const old = organizer.list(ID).items[0].key;
  organizer.rewrite(ID, request(output + 'new fact'));
  assert.throws(() => organizer.set({ cascadeId: ID, key: old, enabled: true }), /变化/);
  const key = organizer.list(ID).items[0].key;
  organizer.set({ cascadeId: ID, key, enabled: true, text: 'pretend success' });
  const input = request(output + 'new fact'); organizer.rewrite(ID, input);
  assert.equal(unpackLog(input.request.contents[2].parts[0].functionResponse.response.stdout), output + 'new fact');
});

test('signed outputs, unrecognized tools, user messages, thinking and function arguments are unchanged', () => {
  const organizer = createToolLogs(); const input = request();
  input.request.contents[0].parts[0].text = output;
  input.request.contents[1].parts.push({ thought: true, text: output });
  input.request.contents[2].parts[0].thoughtSignature = 'native-signature';
  input.request.contents.push({ role: 'user', parts: [{ functionResponse: { name: 'unknown', response: { stdout: output } } }] });
  const before = structuredClone(input); organizer.rewrite(ID, input);
  assert.deepEqual(input, before); assert.equal(organizer.list(ID).items.length, 0);
  assert.equal(organizer.rewrite(null, request()).changed, false);
});

test('later executions are identified from matching arguments without discarding older results', () => {
  const organizer = createToolLogs(), input = request();
  input.request.contents.push(
    { role: 'model', parts: [{ functionCall: { name: 'run_command', id: 'call-2', args: { command: 'run tests' } } }] },
    { role: 'user', parts: [{ functionResponse: { name: 'run_command', id: 'call-2', response: { stdout: 'new successful result', exitCode: 0 } } }] });
  const before = structuredClone(input); organizer.rewrite(ID, input);
  assert.equal(organizer.list(ID).items[0].laterExecution, true); assert.deepEqual(input, before);
});

test('duplicate outputs are grouped explicitly, and corrupt settings disable this feature without modifying requests', () => {
  const organizer = createToolLogs(), input = request();
  input.request.contents.push(structuredClone(input.request.contents[2])); organizer.rewrite(ID, input);
  assert.equal(organizer.list(ID).items[0].occurrences, 2);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tool-log-invalid-')), file = path.join(directory, 'settings.json');
  try {
    fs.writeFileSync(file, '{invalid'); const invalid = createToolLogs(file), original = request();
    invalid.rewrite(ID, original); assert.deepEqual(original, request());
    assert.match(invalid.list(ID).error, /读取失败/);
    assert.throws(() => invalid.set({ cascadeId: ID, key: invalid.list(ID).items[0].key, enabled: true }), /读取失败/);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
