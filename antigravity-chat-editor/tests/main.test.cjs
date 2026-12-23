'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const ID = '11111111-1111-4111-8111-111111111111';
const CHILD = '22222222-2222-4222-8222-222222222222';

test('native-only startup skips the editor, including broken local history, IPC and endpoint changes', t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-direct-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  fs.mkdirSync(path.join(folder, '.local'));
  fs.writeFileSync(path.join(folder, '.local', 'native-only'), '');
  fs.writeFileSync(path.join(folder, '.local', 'edits.json'), 'invalid json');
  const context = vm.createContext({ module: { exports: {} }, __dirname: folder, process, console, Buffer, URL,
    require: name => name === 'electron' ? {} : name.startsWith('./') ? require(path.join(__dirname, '..', name)) : require(name) });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../main.cjs'), 'utf8'), context);
  const server = new Proxy({}, { get() { throw new Error('native mode must not touch the language server'); } });
  assert.equal(context.module.exports.start(server), undefined);
  assert.equal(context.__agyChatEditorRuntime, undefined);
  assert.deepEqual(fs.readdirSync(path.join(folder, '.local')).sort(), ['edits.json', 'native-only']);
});

test('accepts a live /c/id chat, persists an edit, and never quits the app', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-main-test-'));
  fs.writeFileSync(path.join(directory, 'renderer.js'), 'void 0;');
  const calls = [], handlers = new Map(), application = new EventEmitter();
  let quit = false, configuredEndpoint = 'https://example.com', observe, planRequest, ownerPage = [];
  application.quit = () => { quit = true; };
  const steps = [{ type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE',
    metadata: { createdAt: '2026-11-28T00:00:00Z', modelApiContentId: 'bot-a',
      sourceTrajectoryStepInfo: { cascadeId: ID, trajectoryId: ID, stepIndex: 0 } },
    plannerResponse: { messageId: 'bot-a', response: 'original' } }];
  const fakeHTTPS = { request(url, options, callback) {
    const request = new EventEmitter(); request.setTimeout = () => request;
    request.end = body => {
      const method = url.split('/').at(-1), data = JSON.parse(body); calls.push({ method, data });
      if (method === 'SetCloudCodeURL') configuredEndpoint = data.url;
      const response = new EventEmitter(); response.statusCode = 200;
      queueMicrotask(() => {
        callback(response);
        const page = data.disableRehydration ? ownerPage : data.stepOffset ? [] : steps;
        response.emit('data', Buffer.from(JSON.stringify(method === 'GetCascadeTrajectorySteps' ? { steps: page } : {})));
        response.emit('end');
      });
    };
    return request;
  } };
  let base = 'https://127.0.0.1:12345', httpCalls = 0;
  const fakeHTTP = { request(url, ...args) {
    assert.ok(url.startsWith('http://127.0.0.1:12345/')); httpCalls++;
    return fakeHTTPS.request(url, ...args);
  } };
  const electron = { app: application, ipcMain: { removeHandler: key => handlers.delete(key), handle: (key, handler) => handlers.set(key, handler) },
    webContents: { getAllWebContents: () => [] }, webFrameMain: {} };
  const lockFile = path.join(directory, 'update_lock.json');
  fs.writeFileSync(lockFile, JSON.stringify({ locked: true }));
  const prevLockEnv = process.env.AGY_UPDATE_GUARD_LOCK_FILE;
  process.env.AGY_UPDATE_GUARD_LOCK_FILE = lockFile;
  const module = { exports: {} };
  const context = vm.createContext({ module, exports: module.exports, __dirname: directory, process, console, Buffer, URL, AbortSignal,
    require: name => name === 'electron' ? electron : name === 'node:http' ? fakeHTTP : name === 'node:https' ? fakeHTTPS : name === './branches.cjs' ? {
      createBranches: options => require('../branches.cjs').createBranches({ ...options,
        lineage: async (_, scope) => scope === CHILD ? [{ scope: ID, end: 0, atUs: (Date.now() + 1000) * 1000 }] : [] }),
    } : name === './summary-edits.cjs' ? {
      ...require('../summary-edits.cjs'),
      createSummaryEdits: directory => require('../summary-edits.cjs').createSummaryEdits(directory, async () => []),
    } : name === './proxy.cjs' ? {
      createProxy: options => {
        observe = options.onEvidence;
        planRequest = options.getRulesForRequest;
        return { editorSummaryEngine: { preview: () => 'summary without old reply' },
          once() {}, listen(_port, _host, callback) { callback(); }, address: () => ({ port: 23456 }), close() {} };
      },
    } : name.startsWith('./') ? require(path.join(__dirname, '..', name)) : require(name) });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../main.cjs'), 'utf8'), context);
  let runtime;
  try {
    runtime = module.exports.start({ getLsBaseUrl: () => base, getLsPort: () => 12345,
      getLsCsrfToken: () => 'test-token', getLsProcess: () => ({ pid: 42, spawnargs: ['server', '--cloud_code_endpoint', 'https://example.com'] }) });
    const handler = handlers.get('agy-chat-editor:invoke');
    const frame = { url: 'https://127.0.0.1:12345/c/' + ID };
    const event = { senderFrame: frame, sender: { mainFrame: frame } };
    for (const action of ['tool-log-list', 'tool-log-set', 'tool-log-restore']) {
      await assert.rejects(handler(event, { action, cascadeId: ID }), /未知编辑器操作/);
    }
    const result = await handler(event, { action: 'save', request: { index: 0, cascadeId: ID, viewCascadeId: ID,
      messageId: 'bot-a', original: 'original', text: 'edited' } });
    assert.equal(result.rules[0].text, 'edited'); assert.equal(quit, false);
    assert.equal(httpCalls, 0);
    base = 'http://example.com:12345';
    await assert.rejects(runtime.activate(), /无效的本地/);
    base = 'http://127.0.0.1:12345';
    await assert.rejects(handler(event, { action: 'list' }), /禁止/);
    frame.url = base + '/c/' + ID;
    const listed = await handler(event, { action: 'list' });
    assert.ok(httpCalls > 0);
    assert.equal(listed.updateLocked, true);
    observe({ scope: CHILD, at: Date.now(), state: 'blocked', summary: { node: {
      code: 'EDIT_SUMMARY_REJECTED', response: { finishReason: 'PROMPT_BLOCKED', blockReason: 'OTHER' } } } });
    observe({ scope: ID, at: Date.now(), state: 'forwarded', status: 200, evidence: [{ state: 'rewritten' }] });
    assert.equal((await handler(event, { action: 'list' })).notices.length, 0);
    const childNotice = () => handler(event, { action: 'list', noticeScopes: [CHILD] });
    assert.equal((await childNotice()).notices[0].code, 'PROMPT_BLOCKED / OTHER');
    observe({ scope: CHILD, at: Date.now(), state: 'forwarded', status: 200, evidence: [] });
    assert.equal((await childNotice()).notices.length, 0);
    fs.writeFileSync(lockFile, JSON.stringify({ locked: false }));
    const listedUnlocked = await handler(event, { action: 'list' });
    assert.equal(listedUnlocked.updateLocked, false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(directory, '.local/edits.json')))[0].cascadeId, ID);
    assert.ok(calls.some(call => call.method === 'SetCloudCodeURL'));
    const bindingsBefore = calls.filter(call => call.method === 'SetCloudCodeURL').length;
    // Simulate native configuration resetting the route without restarting PID 42.
    configuredEndpoint = 'https://example.com';
    await runtime.activate();
    assert.equal(configuredEndpoint, 'http://127.0.0.1:23456');
    await runtime.activate();
    const bindings = calls.filter(call => call.method === 'SetCloudCodeURL');
    assert.equal(bindings.length, bindingsBefore + 2);
    assert.equal(bindings.at(-1).data.url, 'http://127.0.0.1:23456');
    const beforeConcurrent = bindings.length;
    await Promise.all([runtime.activate(), runtime.activate()]);
    assert.equal(calls.filter(call => call.method === 'SetCloudCodeURL').length, beforeConcurrent + 1);
    const bad = { senderFrame: { url: 'https://evil.example/c/' + ID }, sender: { mainFrame: frame } };
    await assert.rejects(handler(bad, { action: 'list' }), /禁止/);
    const sideList = await handler(event, { action: 'list', scopes: [ID, CHILD] });
    assert.equal(sideList.rules.find(rule => rule.cascadeId === CHILD).text, 'edited');
    const saveChild = text => handler(event, { action: 'save', request: { index: 0, cascadeId: ID,
      viewCascadeId: CHILD, messageId: 'bot-a', original: 'original', text } });
    const childEdit = await saveChild('independent');
    assert.equal(childEdit.rules.find(rule => rule.cascadeId === ID).text, 'edited');
    assert.equal(childEdit.rules.find(rule => rule.cascadeId === CHILD).text, 'independent');
    const childReset = await saveChild('original');
    assert.equal(childReset.rules.length, 1);
    assert.equal(childReset.rules[0].cascadeId, ID);
    assert.equal(JSON.parse(fs.readFileSync(path.join(directory, '.local/edits.json'))).find(rule => rule.cascadeId === CHILD).restored, true);
    const reverted = await handler(event, { action: 'save', request: { index: 0, cascadeId: ID,
      messageId: 'bot-a', original: 'original', text: 'original' } });
    assert.equal(reverted.rules.length, 0);
    await handler(event, { action: 'save', request: { index: 0, cascadeId: ID,
      messageId: 'bot-a', original: 'original', text: 'before clearing' } });
    steps[0].status = 'CORTEX_STEP_STATUS_CLEARED';
    steps[0].metadata = { ...steps[0].metadata, modelApiContentId: 'bot-a' };
    delete steps[0].plannerResponse.messageId;
    const retained = await handler(event, { action: 'save', request: { index: 0, cascadeId: ID,
      messageId: 'content:bot-a', original: 'original', text: 'after clearing' } });
    assert.equal(retained.rules.length, 1); assert.equal(retained.rules[0].messageId, 'bot-a');
    assert.equal(retained.rules[0].text, 'after clearing');
    const restored = await handler(event, { action: 'save', request: { index: 0, cascadeId: ID,
      messageId: 'content:bot-a', original: 'original', text: 'original' } });
    assert.equal(restored.rules.length, 0);
    steps.push({ status: 'CORTEX_STEP_STATUS_DONE', metadata: { modelApiContentId: 'native-content-a',
      createdAt: '2026-11-28T00:01:00Z', sourceTrajectoryStepInfo: { cascadeId: ID, trajectoryId: ID, stepIndex: 1 } },
      plannerResponse: { response: 'native reply without messageId' } });
    const native = await handler(event, { action: 'save', request: { index: 1, cascadeId: ID, viewCascadeId: ID,
      messageId: 'content:native-content-a', original: 'native reply without messageId', text: '**edited native reply**' } });
    assert.equal(native.rules[0].messageId, 'content:native-content-a');
    assert.equal(native.rules[0].text, '**edited native reply**');
    const source = steps[1].metadata.sourceTrajectoryStepInfo;
    delete steps[1].metadata.sourceTrajectoryStepInfo;
    // An existing binding is not sufficient when the live identity cannot be verified.
    await assert.rejects(handler(event, { action: 'save', request: { index: 1, cascadeId: ID,
      messageId: 'content:native-content-a', original: 'native reply without messageId', text: 'must not persist' } }), /原生消息来源/);
    steps[1].metadata.sourceTrajectoryStepInfo = source;
    const readSummary = () => handler(event, { action: 'summary-read', scope: ID });
    assert.equal((await readSummary()).empty, true);
    steps.push({ status: 'CORTEX_STEP_STATUS_DONE', metadata: { createdAt: 'at',
      sourceTrajectoryStepInfo: { cascadeId: ID, trajectoryId: ID, stepIndex: 2 } },
      checkpoint: { sessionSummary: 'native summary', includedStepIndexEnd: 2 } });
    const current = await readSummary();
    assert.match(current.ledger, /edited native reply/);
    assert.equal(current.text, 'summary without old reply');
    const change = { action: 'summary-save', scope: ID, revision: current.revision, text: 'my handoff' };
    await assert.rejects(handler(bad, change), /禁止/);
    assert.equal((await handler(event, change)).ok, true);
    const manual = await readSummary();
    assert.equal(manual.text, 'my handoff'); assert.equal(manual.native, 'native summary');
    await assert.rejects(handler(event, change), /已变化/);
    await handler(event, { action: 'summary-reset', scope: ID, revision: manual.revision });
    assert.equal((await readSummary()).text, current.text);
    // Keep the already archived checkpoint at index 2. The gap must be
    // genuinely absent, not a reused position with a conflicting identity.
    const origin = { createdAt: 'prior', modelApiContentId: 'prior-token',
      sourceTrajectoryStepInfo: { cascadeId: CHILD, trajectoryId: CHILD, stepIndex: 3 } };
    steps.push({ status: 'CORTEX_STEP_STATUS_CLEARED', metadata: origin, generic: {} },
      { status: 'CORTEX_STEP_STATUS_DONE', checkpoint: { sessionSummary: 'old checkpoint', includedStepIndexEnd: 4 } });
    const requestPlan = () => planRequest({ requestId: 'agent/' + ID + '/t', request: { contents: [
      { role: 'user', parts: [{ text: '<CONTEXT_SUMMARY>old checkpoint</CONTEXT_SUMMARY>' }] }
    ] } }, runtime.getRules());
    const lookups = () => calls.filter(c => c.data.disableRehydration);
    await assert.rejects(requestPlan(), { code: 'EDIT_HISTORY_GAP', stepIndex: 3 });
    assert.equal(lookups().length, 1);
    assert.deepEqual(lookups()[0].data, { cascadeId: CHILD, stepOffset: 3, disableRehydration: true });
    ownerPage = [{ status: 'CORTEX_STEP_STATUS_INVALID', metadata: origin }];
    const repaired = await requestPlan();
    assert.equal(repaired.compaction.records.some(row => row.step === 3), false);
    assert.ok(repaired.compaction.records.some(row => row.text === '**edited native reply**'));
    assert.equal(lookups().length, 2);
    assert.equal((await requestPlan()).compaction.fingerprint, repaired.compaction.fingerprint);
    assert.equal(lookups().length, 2);
    steps.splice(2);
    assert.equal(quit, false);
    // The native endpoint can return >32 MiB even though the edited reply is tiny.
    for (let index = 0; index < 34; index++) steps.push({ type: 'tool', payload: 'x'.repeat(1024 * 1024) });
    const longSaved = await handler(event, { action: 'save', request: { index: 1, cascadeId: ID, viewCascadeId: ID,
      messageId: 'content:native-content-a', original: 'native reply without messageId', text: '**edited in a long session**' } });
    assert.equal(longSaved.rules[0].text, '**edited in a long session**');
    assert.equal(JSON.parse(fs.readFileSync(path.join(directory, '.local/edits.json'))).find(rule => rule.cascadeId === ID).text, '**edited in a long session**');
    const duplicate = id => ({ status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { messageId: id, response: 'original' } });
    const refreshed = module.exports.refreshRule([duplicate('bot-a'), duplicate('bot-b'), duplicate('bot-c')],
      { cascadeId: ID, messageId: 'bot-a', original: 'original', text: 'edited', occurrence: 0, matchCount: 2 });
    assert.equal(refreshed.matchCount, 3);
    const { rewriteRequest } = require('../proxy.cjs');
    assert.throws(() => rewriteRequest({ requestId: 'agent/' + ID + '/turn', request: { labels: { cascade_id: ID },
      contents: [{ role: 'model', parts: [{ text: 'original' }] }, { role: 'model', parts: [{ text: 'original' }] }] } }, [refreshed]), /重复回复/);
  } finally {
    if (prevLockEnv === undefined) delete process.env.AGY_UPDATE_GUARD_LOCK_FILE;
    else process.env.AGY_UPDATE_GUARD_LOCK_FILE = prevLockEnv;
    if (runtime) await runtime.dispose();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
