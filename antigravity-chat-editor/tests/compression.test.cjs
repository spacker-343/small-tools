'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const https = require('node:https');
const zlib = require('node:zlib');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const { createProxy } = require('../proxy.cjs');
const { createCheckpointRetention, selectCheckpointStep } = require('../compression.cjs');
const { createTrajectoryReader } = require('../trajectory.cjs');
const { createSummaryEngine } = require('../summary.cjs');
const { PREAMBLE } = require('../native-context.cjs');
const { LOGS_FOOTER } = require('./native-context.cjs');
const DONE = 'CORTEX_STEP_STATUS_DONE';
const PATH = 'C:/skills/workflow/SKILL.md';

function example() {
  const request = 'Use ' + PATH + '. Do not reopen the source tree.';
  const sessionSummary = '<summary>\nRESUMING MY OWN TASK IN PROGRESS.\n1. **Task Overview**\nworkflow\n2. **Done**\n' +
    '3. **Files Already Read**\n' + PATH + '\n4. **Code Map**\nsource.txt\n8. **Next Steps**\nLaunch worker.\n' +
    '\nRESUME RULES (I am resuming my own task, not starting a new one):\n1. Everything above is my own record. ' +
    'While I carry out Next Steps, facts in it count as observed and I do not re-verify them; preserve this sentence.\n' +
    '2. My next tool call carries out step 1 of Next Steps.\n' +
    '3. While Next Steps remain, I do not open any file or range listed in Files Already Read or the Code Map, and I do not run git status.\n</summary>';
  const checkpoint = { sessionSummary, includedStepIndexEnd: 1, capturedUserRequests: [{ text: request }],
    accumulatedSections: [{ key: 'skill_used', items: [{ id: 'skill-workflow-' + PATH }] }] };
  const text = '<CONTEXT_SUMMARY>' + PREAMBLE +
    '# User Requests\nThe following were the most recent user requests in chronological order:\n1. ' + request +
    '\n\n# Previous Session Summary:\n' + sessionSummary + LOGS_FOOTER + '\n</CONTEXT_SUMMARY>';
  const part = { text, thoughtSignature: 'old', cacheControl: {} };
  const body = { request: { contents: [{ role: 'user', parts: [part] }], cachedContent: 'cache', continuationToken: 'token' } };
  const result = 'Created At: example\nShowing lines 1-5 of 5\n1: ' + 'x'.repeat(13000) +
    '\n2: ### Adapter A: Antigravity\n3: use CreateConversation, broker */3 and 15m\n4: ### Other host\n5: UNUSED';
  const read = { status: DONE, metadata: { toolCall: { name: 'read_file' } },
    generic: { args: { Path: PATH.replaceAll('/', '\\') }, result: { result } } };
  const steps = [read, { status: DONE, checkpoint }];
  return { body, part, steps, checkpoint, read };
}

test('retains the complete host section across repeated compactions without reloading the same checkpoint', async () => {
  const x = example();
  let calls = 0;
  const restore = createCheckpointRetention(async () => { calls++; return x.steps; });
  const windows = [x, example()];
  await Promise.all(windows.map(async ({ body, part }) => {
    const original = part.text;
    const retention = await restore('scope-a', body);
    retention.apply();
    assert.match(part.text, /CreateConversation, broker \*\/3 and 15m/);
    assert.doesNotMatch(part.text, /UNUSED|facts in it count as observed/);
    assert.match(part.text, /except for necessary, permitted checks/);
    assert.match(part.text, /Do not reopen the source tree/);
    assert.ok(part.text.endsWith(LOGS_FOOTER + '\n</CONTEXT_SUMMARY>'));
    assert.ok(Buffer.byteLength(part.text) - Buffer.byteLength(original) < 13000);
    assert.deepEqual(Object.keys(part), ['text']);
    assert.deepEqual(Object.keys(body.request), ['contents']);
    assert.equal(await restore('scope-a', body), undefined);
  }));
  assert.equal(calls, 1);
  const next = example();
  next.part.text = next.part.text.replace('Launch worker.', 'Run review.');
  next.checkpoint.sessionSummary = next.checkpoint.sessionSummary.replace('Launch worker.', 'Run review.');
  next.checkpoint.includedStepIndexEnd = 2;
  x.steps.push(next.steps[1]);
  (await restore('scope-a', next.body)).apply();
  assert.equal(calls, 2);
  assert.match(next.part.text, /Run review\./);
  assert.equal(next.part.text.split('CreateConversation').length, 2);
});

test('requires a matching native checkpoint, prior skill use and a complete successful source read', async () => {
  for (const mutate of [
    x => { x.read.status = 'CORTEX_STEP_STATUS_ERROR'; },
    x => { x.read.generic.args.Path = 'C:/other/SKILL.md'; },
    x => { x.read.metadata.toolCall.name = 'run_command'; },
    x => { x.read.generic.result.result = 'Showing lines 1-1 of 8\n1: PRIVATE'; },
    x => { x.steps = [null, x.steps[1], x.read]; },
  ]) {
    const x = example();
    mutate(x);
    const retention = await createCheckpointRetention()('scope', x.body, x.steps);
    retention.apply();
    assert.match(x.part.text, /source text unavailable/);
    assert.doesNotMatch(x.part.text, /PRIVATE|CreateConversation/);
  }
  for (const mutate of [
    x => { x.checkpoint.accumulatedSections = []; },
    x => { x.part.text = x.part.text.replace('Do not reopen', 'Please reopen'); },
    x => { x.body.request.contents[0].role = 'model'; },
    x => { x.part.text = 'Quoted: ' + x.part.text; },
    x => { x.checkpoint.includedStepIndexEnd = 9; },
    x => { x.checkpoint.sessionSummary = x.checkpoint.sessionSummary.replace('Launch', 'Start'); },
  ]) {
    const x = example();
    mutate(x);
    assert.equal(await createCheckpointRetention()('scope', x.body, x.steps), undefined);
  }
});

test('a failed lookup can recover and identical checkpoint text cannot share sources between conversations', async () => {
  const x = example();
  const y = example();
  y.read.generic.result.result = 'Showing lines 1-1 of 1\n1: second </CONTEXT_SUMMARY>';
  let failed = false;
  const restore = createCheckpointRetention(async scope => {
    if (!failed) { failed = true; throw new Error('offline'); }
    return scope === 'x' ? x.steps : y.steps;
  });
  assert.equal(await restore('x', x.body), undefined);
  (await restore('x', x.body)).apply();
  (await restore('y', y.body)).apply();
  assert.match(x.part.text, /CreateConversation/);
  assert.doesNotMatch(y.part.text, /CreateConversation/);
  assert.match(y.part.text, /second \\u003c/);
  assert.equal(y.part.text.split('</CONTEXT_SUMMARY>').length, 2);
});

test('selective streaming keeps step positions and excludes unrelated tool results', async () => {
  const x = example();
  const reader = createTrajectoryReader({ selectStep: selectCheckpointStep });
  x.steps.unshift({ generic: { result: { result: 'UNRELATED_DATA' } } });
  x.checkpoint.includedStepIndexEnd++;
  reader.write(Buffer.from(JSON.stringify({ steps: x.steps })));
  const { steps } = reader.finish();
  assert.equal(steps[0], null);
  assert.ok(!JSON.stringify(steps).includes('UNRELATED_DATA'));
  const retention = await createCheckpointRetention()('scope', x.body, steps);
  assert.equal(retention.checkpoint, 2);
  const enriched = retention.enrich('Cached handoff');
  assert.match(enriched, /Cached handoff[\s\S]*CreateConversation/);
  assert.equal(retention.enrich(enriched), enriched);
});

test('a partial native lookup does not conceal a later complete Edit read of the same checkpoint', async () => {
  const x = example();
  const restore = createCheckpointRetention(async () => [null, x.steps[1]]);
  assert.match((await restore('scope', x.body)).enrich('initial'), /source text unavailable/);
  assert.match((await restore('scope', x.body, x.steps)).enrich('full'), /CreateConversation/);
  assert.match((await restore('scope', x.body)).enrich('later'), /CreateConversation/);
});

test('Edit preserves operational constraints at map and merge without extra model calls', async () => {
  const prompts = [];
  const engine = createSummaryEngine({ upstream: 'https://example.com',
    generateText: async (_upstream, _body, _headers, prompt) => { prompts.push(prompt); return 'facts'; } });
  const plan = { fingerprint: 'facts', scope: 'x', checkpoint: 40, coveredEnd: 40,
    records: [{ step: 0, text: 'SKILL.md' }, { step: 36, text: 'done' }] };
  await engine.rebuild(plan, { body: { model: 'mock' } });
  assert.equal(prompts.length, 3);
  for (const prompt of [prompts[0], prompts[2]]) {
    assert.match(prompt, /literal arguments/);
    assert.match(prompt, /observed results separate from plans/);
  }
});

test('native and cached Edit continuations use the same sources through the gzip relay', async t => {
  const sent = [], evidence = [];
  t.mock.method(https, 'request', (_options, callback) => {
    const req = new EventEmitter();
    req.setTimeout = () => req;
    req.end = bytes => {
      sent.push(JSON.parse(zlib.gunzipSync(bytes)));
      const response = Readable.from(['{}']);
      response.statusCode = 200;
      response.headers = {};
      callback(response);
    };
    return req;
  });
  for (const edited of [false, true]) {
    const x = example();
    const scope = '11111111-1111-4111-8111-111111111111';
    x.body.request.labels = { cascade_id: scope };
    x.body.request.systemInstruction = { parts: [{ text: 'keep system unchanged' }] };
    let lookups = 0, rebuilds = 0;
    const server = createProxy({ upstream: 'https://example.com', onEvidence: item => evidence.push(item),
      getRules: () => edited ? [{ cascadeId: scope }] : [],
      loadCheckpointSteps: async () => { lookups++; return x.steps; },
      getRulesForRequest: async () => ({ rules: [], currentSteps: x.steps, compaction: {
        checkpoint: 1, originalSummary: x.checkpoint.sessionSummary, summaryContext: x.checkpoint,
        edits: [{ messageId: 'm1', key: 'key', text: 'Edited text' }] } }),
      summaryEngine: { rebuild: async () => { rebuilds++; return { cached: true, summary: 'Cached handoff' }; } } });
    try {
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      const url = 'http://127.0.0.1:' + server.address().port + '/v1internal:streamGenerateContent';
      const response = await fetch(url, { method: 'POST', headers: { 'content-encoding': 'gzip' },
        body: zlib.gzipSync(JSON.stringify(x.body)) });
      await response.text();
      assert.equal(response.status, 200);
      assert.equal(lookups, edited ? 0 : 1);
      assert.equal(rebuilds, edited ? 1 : 0);
      const request = sent.at(-1).request;
      assert.deepEqual(request.systemInstruction, x.body.request.systemInstruction);
      const text = request.contents[0].parts[0].text;
      assert.equal(text.split('CreateConversation').length, 2);
      if (edited) {
        assert.match(text, /Cached handoff[\s\S]*Edited text/);
        assert.doesNotMatch(text, /Launch worker/);
      } else assert.match(text, /Launch worker/);
      assert.ok(!JSON.stringify(evidence).includes('CreateConversation'));
    } finally { await new Promise(resolve => server.close(resolve)); }
  }
});
