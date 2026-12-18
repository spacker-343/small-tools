'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createSummaryEngine, chunks, summaryGenerationConfig } = require('../summary.cjs');
const { segments, legacySegments, recoverySlices, checkAbort, pause } = require('../summary-jobs.cjs');
const hash = text => crypto.createHash('sha256').update(text).digest('hex');
const context = { body: { model: 'gemini-4-carbon', request: { generationConfig: { thinkingConfig: { thinkingLevel: 'HIGH' } } } }, headers: {} };
function plan(records, scope = 'scope-a') {
  return { fingerprint: hash(JSON.stringify({ records, scope })), scope, historyStart: 0, coveredEnd: 1000,
    checkpoint: 1000, records, edits: [] };
}
const records = count => Array.from({ length: count }, (_, index) => ({ step: index * 32, kind: 'assistant', text: 'RECORD_' + index }));

test('only a verified inherited edit can use its source prefix, including after a model switch', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-prefix-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cacheFile = path.join(dir, 'summary.json');
  const old = { key: 'root/a', messageId: 'a', text: 'corrected' };
  const first = [{ step: 0, kind: 'assistant', edited: true, messageId: 'a', text: old.text }];
  const entry = { scope: 'root', model: 'other', at: Date.now(), summary: 'Verified parent', checkpoint: 1,
    historyStart: 0, coveredEnd: 1, complete: true, prefixHash: hash(JSON.stringify(first)), edits: [old] };
  const input = { ...plan([...first, { step: 2, kind: 'user', query: 'new question' }], 'child'),
    edits: [{ ...old, key: 'child/a' }], inherited: [{ key: 'child/a', scopes: ['root'] }] };
  let calls = 0;
  const run = async (request, parent = entry) => {
    fs.writeFileSync(cacheFile, JSON.stringify({ parent }));
    return createSummaryEngine({ upstream: 'https://example.com', cacheFile,
      generateText: async () => { calls++; return 'new generation'; } }).rebuild(request, context);
  };
  const result = await run(input);
  assert.equal(result.incremental, true);
  assert.match(result.summary, /Verified parent.*new question/s);
  const exact = await run({ ...input, records: first, coveredEnd: 1, checkpoint: 1 });
  assert.equal(exact.cached, true);
  assert.equal(calls, 0);
  assert.ok(Object.values(JSON.parse(fs.readFileSync(cacheFile))).some(e => e.scope === 'child' && e.edits[0].key === 'child/a'));
  for (const [request, cache] of [
    [{ ...input, inherited: undefined }, entry],
    [input, { ...entry, scope: 'unrelated' }],
    [input, { ...entry, edits: [{ ...old, text: 'stale' }] }],
    [input, { ...entry, prefixHash: 'stale' }],
    [input, { ...entry, crossModelDenied: true }],
    [input, { ...entry, complete: false }],
    [{ ...input, edits: [{ ...old, key: 'child/a', text: 'branch override' }] }, entry],
  ]) {
    assert.equal((await run(request, cache)).summary, 'new generation');
  }
});

test('a long cold rebuild reduces tool logs before mapping and retains failures, skills and unfinished work', async () => {
  const prompts = [];
  const rows = [{ step: 0, kind: 'user', query: 'PRESERVE_USER' }];
  const tool = (data, status = 'DONE') => rows.push({ step: rows.length, kind: 'tool-result',
    type: 'CORTEX_STEP_TYPE_RUN_COMMAND', status: 'CORTEX_STEP_STATUS_' + status, data });
  for (let i = 0; i < 300; i++) tool('HUGE_OLD_RESULT' + 'x'.repeat(5900));
  tool('FAILED_STEP', 'ERROR'); tool('STOPPED_STEP', 'CANCELED');
  tool('Error: missing input'); tool('command failed while running'); tool('Exited with code 2');
  tool('Permission denied'); tool('No such file or directory'); tool('unrecognized diagnostic');
  tool('{"status":"cancelled","detail":"CANCELLED_PAYLOAD"}');
  tool('{"status":"failed","detail":"FAILED_PAYLOAD"}');
  tool('{"exitCode":17,"message":"NONZERO"}'); tool('workflow/SKILL.md');
  rows.push({ step: rows.length, kind: 'assistant', messageId: 'a', text: 'EDITED_REPLY', edited: true });
  rows.push({ step: rows.length, kind: 'tool-call', data: 'LAST_CALL' }); tool('LAST_RESULT');
  const p = { ...plan(rows), segmentWeights: rows.map(row => JSON.stringify(row).length + 1),
    edits: [{ key: 'scope-a/a', messageId: 'a', text: 'EDITED_REPLY' }] };
  const before = hash(JSON.stringify(p));
  const engine = createSummaryEngine({ upstream: 'https://example.com',
    generateText: async (_u, _b, _h, prompt) => { prompts.push(prompt); return 'SUMMARY'; } });
  const result = await engine.rebuild(p, context);
  assert.equal(result.segments, 1); assert.equal(prompts.length, 1);
  assert.match(prompts[0], /PRESERVE_USER.*tool-counts.*FAILED_STEP.*STOPPED_STEP.*NONZERO.*SKILL\.md.*EDITED_REPLY.*LAST_CALL.*LAST_RESULT/s);
  assert.doesNotMatch(prompts[0], /HUGE_OLD_RESULT/);
  assert.match(prompts[0], /Error: missing input.*command failed while running.*Exited with code 2/s);
  assert.match(prompts[0], /Permission denied.*No such file or directory.*unrecognized diagnostic/s);
  assert.match(prompts[0], /CANCELLED_PAYLOAD.*FAILED_PAYLOAD/s);
  assert.equal(hash(JSON.stringify(p)), before);
  assert.equal((await engine.rebuild(p, context)).cached, true);
  assert.equal(prompts.length, 1);
});

test('parallel map work is globally bounded and the merge input remains chronological', async () => {
  let active = 0, peak = 0; const mergeInputs = [];
  const engine = createSummaryEngine({ upstream: 'https://example.com', concurrency: 3,
    generateText: async (_u, _b, _h, prompt, signal) => {
      active++; peak = Math.max(peak, active);
      try {
        await pause(prompt.includes('RECORD_0') ? 20 : 5, signal);
        if (prompt.startsWith('Merge')) { mergeInputs.push(prompt); return 'MERGED'; }
        return 'S' + /RECORD_(\d+)/.exec(prompt)[1];
      } finally { active--; }
    } });
  await Promise.all([engine.rebuild(plan(records(5)), context), engine.rebuild(plan(records(4), 'scope-b'), context)]);
  assert.equal(peak, 3); assert.equal(active, 0);
  for (const prompt of mergeInputs) {
    assert.ok(prompt.indexOf('S0') < prompt.indexOf('S1'));
    assert.ok(prompt.indexOf('S1') < prompt.indexOf('S2'));
    assert.ok(prompt.indexOf('S2') < prompt.indexOf('S3'));
  }
});

test('changing one old reply reuses unchanged step buckets after a process restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-segment-cache-')), file = path.join(dir, 'summary-cache.json');
  let calls = 0;
  const generateText = async (_u, _b, _h, prompt) => { calls++; return 'S:' + hash(prompt).slice(0, 16); };
  try {
    const input = records(6);
    await createSummaryEngine({ upstream: 'https://example.com', cacheFile: file, generateText }).rebuild(plan(input), context);
    assert.equal(calls, 7);
    const changed = structuredClone(input); changed[1].text = 'REPLACED';
    const result = await createSummaryEngine({ upstream: 'https://example.com', cacheFile: file, generateText }).rebuild(plan(changed), context);
    assert.equal(calls, 9); assert.equal(result.cacheHits, 5);
    const disk = fs.readFileSync(file.replace('.json', '.segments.json'), 'utf8');
    assert.ok(!disk.includes('RECORD_') && !disk.includes('REPLACED'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('switching models reuses a complete 35-segment summary after restart only for the exact checkpoint history', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-model-switch-'));
  const cacheFile = path.join(directory, 'summary-cache.json');
  const original = plan(records(35));
  const switched = { ...context, body: { ...context.body, model: 'gemini-4-neon-xhigh' } };
  let calls = 0;
  const generateText = async () => { calls++; return 'Verified summary'; };
  try {
    await createSummaryEngine({ upstream: 'https://example.com', cacheFile, generateText }).rebuild(original, context);
    assert.equal(calls, 36); // 35 map segments and one merge.
    const engine = createSummaryEngine({ upstream: 'https://example.com', cacheFile, generateText });
    assert.deepEqual(await engine.rebuild(original, switched),
      { summary: 'Verified summary', cached: true, sourceModel: context.body.model });
    assert.equal(calls, 36);

    const changed = records(35); changed[0].text = 'Corrected reply';
    for (const different of [plan(changed), plan(records(35), 'another-scope'),
      { ...original, checkpoint: original.checkpoint + 1 }]) {
      assert.equal((await engine.rebuild(different, switched)).cached, false);
    }
    const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    const key = hash(original.fingerprint + '\n' + context.body.model);
    cache[key].complete = false;
    fs.writeFileSync(cacheFile, JSON.stringify({ [key]: cache[key] }));
    assert.equal((await createSummaryEngine({ upstream: 'https://example.com', cacheFile, generateText })
      .rebuild(original, switched)).cached, false);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('legacy format and truncation receipts do not disable sharing, but an explicit rejection still does', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-model-legacy-format-'));
  const cacheFile = path.join(directory, 'summary-cache.json'), receiptFile = path.join(directory, 'forward-history.json');
  const original = plan(records(1));
  const other = { body: { model: 'other' } };
  const receipt = finishReason => ({ state: 'blocked', summary: { scope: original.scope, checkpoint: original.checkpoint,
    node: { code: 'EDIT_SUMMARY_REJECTED', response: { finishReason } } } });
  let calls = 0;
  const runtime = () => createSummaryEngine({ upstream: 'https://example.com', cacheFile, receiptFile,
    generateText: async () => 'Summary ' + (++calls) });
  try {
    fs.writeFileSync(receiptFile, JSON.stringify(['MALFORMED_FUNCTION_CALL', 'MAX_TOKENS', 'CONTINUATION',
      'OTHER', 'UNRECOGNIZED_REASON', undefined].map(receipt)));
    await runtime().rebuild(original, context);
    assert.equal((await runtime().rebuild(original, other)).cached, true);
    assert.equal(calls, 1);
    fs.writeFileSync(receiptFile, JSON.stringify([receipt('SAFETY'), receipt('MALFORMED_FUNCTION_CALL')]));
    assert.equal((await runtime().rebuild(original, other)).cached, false);
    assert.equal(calls, 2);
    fs.writeFileSync(receiptFile, JSON.stringify([receipt('MALFORMED_FUNCTION_CALL')]));
    assert.equal((await runtime().rebuild(original, { body: { model: 'third' } })).cached, false);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('an existing summary cannot be substituted across models after a recorded rejection, including after restart', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-model-rejection-'));
  const cacheFile = path.join(directory, 'summary-cache.json'), receiptFile = path.join(directory, 'forward-history.json');
  const original = plan(records(1));
  const other = { ...context, body: { ...context.body, model: 'gemini-4-neon-xhigh' } };
  const third = { ...context, body: { ...context.body, model: 'gemini-4-argon' } };
  let calls = 0;
  const generateText = async (_upstream, body) => {
    calls++;
    if (body.model === context.body.model) return 'Original summary';
    throw Object.assign(new Error('SAFETY'), { code: 'EDIT_SUMMARY_REJECTED' });
  };
  const runtime = () => createSummaryEngine({ upstream: 'https://example.com', cacheFile, receiptFile, generateText });
  try {
    await runtime().rebuild(original, context);
    fs.writeFileSync(receiptFile, JSON.stringify([{ state: 'blocked',
      summary: { scope: original.scope, checkpoint: original.checkpoint, node: { code: 'EDIT_SUMMARY_REJECTED' } } }]));
    await assert.rejects(runtime().rebuild(original, other), { code: 'EDIT_SUMMARY_REJECTED' });
    fs.writeFileSync(receiptFile, '[]'); // Bounded diagnostics can expire before a cached summary.
    await assert.rejects(runtime().rebuild(original, third), { code: 'EDIT_SUMMARY_REJECTED' });
    assert.equal(calls, 3);
    assert.equal((await runtime().rebuild(original, context)).summary, 'Original summary');
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('legacy sequential partial progress is preserved and only remaining text is processed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-legacy-cache-')), file = path.join(dir, 'summary-cache.json');
  const input = [{ step: 0, kind: 'assistant', text: 'A'.repeat(150000) }], p = plan(input), parts = chunks(input);
  const key = hash(p.fingerprint + '\n' + context.body.model), prompts = [];
  fs.writeFileSync(file, JSON.stringify({ [key]: { summary: 'LEGACY_PREFIX', complete: false, completedChunks: 1,
    partsHash: hash(JSON.stringify({ parts, prefix: '' })), at: Date.now() } }));
  try {
    const result = await createSummaryEngine({ upstream: 'https://example.com', cacheFile: file,
      generateText: async (_u, _b, _h, prompt) => { prompts.push(prompt); return prompt.startsWith('Merge') ? 'FINAL' : 'TAIL'; } }).rebuild(p, context);
    assert.equal(result.summary, 'FINAL'); assert.equal(prompts.length, 2);
    assert.ok(prompts[0].includes('Fragment metadata:') && !prompts[0].includes('A'.repeat(110000)));
    assert.ok(prompts[1].includes('LEGACY_PREFIX') && prompts[1].includes('TAIL'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('fragment metadata preserves full text and Unicode and a small edit leaves other buckets stable', () => {
  const input = [{ step: 0, kind: 'assistant', messageId: 'id', edited: true, text: '😀'.repeat(300) }];
  const parts = segments(input, 64);
  assert.equal(parts.map(part => part.text).join(''), JSON.stringify(input[0]) + '\n');
  assert.ok(parts.every(part => part.fragment.messageId === 'id' && part.fragment.edited === true));
  assert.ok(parts.every(part => !/^[\uDC00-\uDFFF]/.test(part.text) && !/[\uD800-\uDBFF]$/.test(part.text)));
  const oldParts = chunks(input, 64);
  assert.equal(legacySegments(input, oldParts, 1).map(part => part.text).join(''), oldParts.slice(1).join(''));
  const many = records(100), changed = structuredClone(many); changed[1].text = 'LONGER'.repeat(20);
  assert.deepEqual(segments(many).slice(2), segments(changed).slice(2));
});

test('original numeric weights keep later groups cached even when an edit grows beyond one segment', () => {
  const input = records(8).map((record, index) => ({ ...record, step: index }));
  const weights = input.map(record => JSON.stringify(record).length + 1), limit = weights[0] * 2 + 5;
  const before = segments(input, limit, weights), changed = structuredClone(input);
  changed[1].text = '😀'.repeat(400);
  const after = segments(changed, limit, weights);
  assert.deepEqual(before.slice(1), after.slice(-before.length + 1));
  assert.equal(after.map(part => part.text).join(''), changed.map(record => JSON.stringify(record) + '\n').join(''));
  assert.throws(() => segments(input, limit, weights.slice(1)), /权重无效/);
});

test('cancelling one coalesced request does not abort another waiter', async () => {
  let calls = 0;
  const engine = createSummaryEngine({ upstream: 'https://example.com', generateText: async (_u, _b, _h, _p, signal) => {
    calls++; await pause(25, signal); return 'SUMMARY';
  } });
  const controller = new AbortController(), p = plan(records(1));
  const first = engine.rebuild(p, { ...context, signal: controller.signal }).then(() => 'unexpected', error => error.name);
  const second = engine.rebuild(p, context);
  controller.abort();
  assert.equal(await first, 'AbortError'); assert.equal((await second).summary, 'SUMMARY'); assert.equal(calls, 1);
});

test('a failed map cancels queued peers and a retry can start cleanly', async () => {
  let calls = 0, fail = true;
  const engine = createSummaryEngine({ upstream: 'https://example.com', generateText: async (_u, _b, _h, prompt, signal) => {
    calls++; if (prompt.includes('RECORD_0') && fail) { fail = false; throw new Error('failed'); }
    await pause(10, signal); return 'OTHER';
  } });
  await assert.rejects(engine.rebuild(plan(records(8)), context), /failed/);
  await pause(5); assert.ok(calls <= 3);
  assert.equal((await engine.rebuild(plan(records(8)), context)).summary, 'OTHER');
});

test('cancelling all waiters stops queued work without invalidating existing complete summaries', async () => {
  let calls = 0;
  const engine = createSummaryEngine({ upstream: 'https://example.com', generateText: async (_u, _b, _h, _p, signal) => {
    calls++; await pause(25, signal); return 'SUMMARY';
  } });
  const controller = new AbortController();
  const pending = engine.rebuild(plan(records(8)), { ...context, signal: controller.signal }).catch(error => error.name);
  await pause(5); controller.abort(); assert.equal(await pending, 'AbortError');
  await pause(5); assert.ok(calls <= 3);
  assert.equal((await engine.rebuild(plan(records(1)), context)).summary, 'SUMMARY');
});

test('segment caches do not cross conversation scopes and empty summaries cannot be committed', async () => {
  let calls = 0;
  const engine = createSummaryEngine({ upstream: 'https://example.com', generateText: async () => { calls++; return 'SUMMARY'; } });
  await engine.rebuild(plan(records(1), 'first'), context);
  await engine.rebuild(plan(records(1), 'second'), context);
  assert.equal(calls, 2);
  const invalid = createSummaryEngine({ upstream: 'https://example.com', generateText: async () => '' });
  await assert.rejects(invalid.rebuild(plan(records(1)), context), /未返回可用/);
});

test('HTTP 429 reduces concurrency and retries once after the server cooldown', async () => {
  let calls = 0, firstAt, active = 0, peak = 0;
  const engine = createSummaryEngine({ upstream: 'https://example.com', generateText: async (_u, _b, _h, _p, signal) => {
    checkAbort(signal); calls++;
    if (calls === 1) { firstAt = Date.now(); const error = new Error('rate limited'); error.statusCode = 429; error.retryAfterMs = 1000; throw error; }
      assert.ok(Date.now() - firstAt >= 950);
      active++; peak = Math.max(peak, active);
      await pause(5, signal); active--; return 'SUMMARY';
  } });
  assert.equal((await engine.rebuild(plan(records(1)), context)).summary, 'SUMMARY'); assert.equal(calls, 2);
  await engine.rebuild(plan(records(3), 'after-cooldown'), context);
  assert.equal(peak, 3);
});

test('a timed out large map is split once, remains bounded and ordered, and persists the completed parent', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-summary-recovery-')), file = path.join(directory, 'cache.json');
  const input = records(13); input[1].text += '😀'.repeat(10000);
  let calls = 0, active = 0, peak = 0; const prompts = [], progress = [];
  const generateText = async (_u, _b, _h, prompt, signal) => {
    calls++; active++; peak = Math.max(peak, active); prompts.push(prompt);
    try {
      if (prompt.includes('😀'.repeat(10000))) { const error = new Error('idle'); error.code = 'EDIT_SUMMARY_IDLE_TIMEOUT'; throw error; }
      await pause(5, signal);
      if (prompt.startsWith('Merge')) return 'FINAL';
      return prompt.includes('Recovery fragment') ? 'RECOVERED:' + /Recovery fragment (\d)/.exec(prompt)[1] : 'MAP:' + /RECORD_(\d+)/.exec(prompt)[1];
    } finally { active--; }
  };
  try {
    const engine = createSummaryEngine({ upstream: 'https://example.com', cacheFile: file, generateText, onProgress: event => progress.push(event) });
    const result = await engine.rebuild(plan(input), context);
    assert.equal(result.summary, 'FINAL'); assert.equal(result.recoveries, 1);
    assert.equal(calls, 16); assert.equal(peak, 3); assert.equal(active, 0);
    const merge = prompts.find(prompt => prompt.startsWith('Merge'));
    assert.ok(merge.indexOf('MAP:0') < merge.indexOf('RECOVERED:1'));
    assert.ok(merge.indexOf('RECOVERED:1') < merge.indexOf('RECOVERED:2'));
    assert.ok(merge.indexOf('RECOVERED:2') < merge.indexOf('MAP:2'));
    assert.ok(progress.some(event => event.phase === 'retry' && event.recovery?.split === true));
    const restarted = createSummaryEngine({ upstream: 'https://example.com', cacheFile: file, generateText });
    assert.equal((await restarted.rebuild(plan(input), context)).cached, true); assert.equal(calls, 16);
    assert.ok(!fs.readFileSync(file.replace('.json', '.segments.json'), 'utf8').includes('😀'));
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('a small timed out summary retries once and reports failure without committing it', async () => {
  let calls = 0;
  const engine = createSummaryEngine({ upstream: 'https://example.com', generateText: async () => {
    calls++; const error = new Error('idle'); error.code = 'EDIT_SUMMARY_IDLE_TIMEOUT'; throw error;
  } });
  await assert.rejects(engine.rebuild(plan(records(1)), context), error => {
    assert.equal(error.code, 'EDIT_SUMMARY_IDLE_TIMEOUT');
    assert.equal(error.summaryProgress.scope, 'scope-a');
    assert.equal(error.summaryProgress.recoveries, 1);
    assert.equal(error.summaryProgress.completed, 0);
    assert.equal(error.summaryProgress.node.kind, 'map');
    return true;
  });
  assert.equal(calls, 2);
});

test('recovery splitting preserves the entire input and Unicode; explicit model refusals do not retry', async () => {
  assert.equal(recoverySlices('short'), null);
  assert.equal(recoverySlices('😀', { allowShort: true }), null);
  assert.deepEqual(recoverySlices('😀a', { allowShort: true }), ['😀', 'a']);
  assert.deepEqual(recoverySlices('a\n', { allowShort: true }), ['a', '\n']);
  for (const text of ['😀'.repeat(10001), 'A'.repeat(5000) + '\n' + 'B'.repeat(5000)]) {
    const slices = recoverySlices(text); assert.equal(slices.length, 2); assert.equal(slices.join(''), text);
    assert.ok(slices.every(slice => slice && !/^[\uDC00-\uDFFF]/.test(slice) && !/[\uD800-\uDBFF]$/.test(slice)));
  }
  let calls = 0;
  const engine = createSummaryEngine({ upstream: 'https://example.com', generateText: async () => {
    calls++; throw new Error('摘要模型未完整生成：SAFETY');
  } });
  await assert.rejects(engine.rebuild(plan([{ step: 0, text: 'x'.repeat(20000) }]), context), /SAFETY/);
  assert.equal(calls, 1);
});

test('a failed recovery child prevents a parent or complete summary from being cached', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-recovery-failed-')), file = path.join(directory, 'cache.json');
  let calls = 0;
  const engine = createSummaryEngine({ upstream: 'https://example.com', cacheFile: file, generateText: async (_u, _b, _h, prompt) => {
    calls++; if (prompt.includes('Recovery fragment 1/2')) return 'COMPLETED_CHILD';
    const error = new Error('idle'); error.code = 'EDIT_SUMMARY_IDLE_TIMEOUT'; throw error;
  } });
  try {
    await assert.rejects(engine.rebuild(plan([{ step: 0, text: 'x'.repeat(20000) }]), context), error => {
      assert.equal(error.summaryProgress.node.recoveryDepth, 1); return true;
    });
    assert.equal(calls, 3); assert.equal(fs.existsSync(file), false);
    assert.equal(Object.values(JSON.parse(fs.readFileSync(file.replace('.json', '.segments.json'), 'utf8'))).length, 1);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('only known Gemini 4 summary calls use LOW; the original main configuration is unchanged', () => {
  const before = structuredClone(context.body);
  const config = summaryGenerationConfig(context.body);
  assert.equal(config.thinkingConfig.thinkingLevel, 'LOW'); assert.deepEqual(context.body, before);
  const unknown = { model: 'other-model', request: { generationConfig: { thinkingConfig: { thinkingLevel: 'HIGH' } } } };
  assert.equal(summaryGenerationConfig(unknown).thinkingConfig.thinkingLevel, 'HIGH');
});
