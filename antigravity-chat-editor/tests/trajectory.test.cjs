'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createTrajectoryReader } = require('../trajectory.cjs');

test('preserves all step fields, escapes, nested containers and UTF-8 across byte boundaries', () => {
  const steps = [{ status: 'done', plannerResponse: { response: '中文😀 "quoted" \\ ] }', messageId: 'a' },
    metadata: { modelApiContentId: 'id' }, checkpoint: { sessionSummary: '<summary>完整摘要</summary>' },
    tools: [null, true, { result: '[{nested}]' }] }, { type: 'user', userInput: { query: '下一步' } }];
  const bytes = Buffer.from(JSON.stringify({ steps }));
  const reader = createTrajectoryReader();
  for (const byte of bytes) reader.write(Buffer.from([byte]));
  assert.deepEqual(reader.finish(), { steps });
});

test('reads a trajectory larger than 32 MiB without buffering the whole response', () => {
  const reader = createTrajectoryReader(), payload = 'x'.repeat(1024 * 1024);
  reader.write(Buffer.from('{"steps":['));
  for (let index = 0; index < 34; index++) {
    reader.write(Buffer.from((index ? ',' : '') + JSON.stringify({ index, toolResult: payload })));
  }
  reader.write(Buffer.from(']}'));
  const result = reader.finish();
  assert.equal(result.steps.length, 34);
  assert.equal(result.steps[33].toolResult, payload);
});

test('accepts empty responses and rejects malformed or interrupted history', () => {
  for (const text of ['{}', ' { "steps" : [] } ']) {
    const reader = createTrajectoryReader(); reader.write(Buffer.from(text));
    assert.deepEqual(reader.finish(), { steps: [] });
  }
  for (const text of ['{"steps":[', '{"steps":[{"text":"unfinished', '{"steps":[{},]}',
    '{"steps":[1]}', '{"steps":[]}garbage', '{"steps":[],"steps":[]}', '{"steps":[{"x":]}]}',
    '{"steps":[{}\u00a0,{}]}', '{"steps":[\u00a0{}]}', '{"steps":[{}\u00a0]}']) {
    assert.throws(() => { const reader = createTrajectoryReader(); reader.write(Buffer.from(text)); reader.finish(); });
  }
});

test('keeps total byte, individual step and step count limits', () => {
  assert.throws(() => createTrajectoryReader({ maxBytes: 3 }).write(Buffer.from('{"steps":[]}')), /流式读取上限/);
  const step = createTrajectoryReader({ maxStepBytes: 5 });
  assert.throws(() => step.write(Buffer.from('{"steps":[{"long":"value"}]}')), /单条会话步骤/);
  const count = createTrajectoryReader({ maxSteps: 1 });
  assert.throws(() => count.write(Buffer.from('{"steps":[{},{}]}')), /步骤超过/);
});

test('rejects invalid or truncated UTF-8 rather than changing reply text', () => {
  const prefix = Buffer.from('{"steps":[{"text":"');
  for (const tail of [Buffer.from([0xc3]), Buffer.concat([Buffer.from([0xc3]), Buffer.from('"}]}')])]) {
    assert.throws(() => {
      const reader = createTrajectoryReader(); reader.write(prefix); reader.write(tail); reader.finish();
    }, /encoded data|encoding/i);
  }
});
