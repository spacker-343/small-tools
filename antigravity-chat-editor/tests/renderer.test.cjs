'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const React = require('react');
const { createRoot } = require('react-dom/client');
const { flushSync } = require('react-dom');
const { findResponse } = require('../renderer.js');
const script = fs.readFileSync(path.join(__dirname, '../renderer.js'), 'utf8');

test('shows a scoped rejection without hover, folds it, and clears it without disturbing the draft', async () => {
  const main = '11111111-1111-4111-8111-111111111111', child = '22222222-2222-4222-8222-222222222222';
  const dom = new JSDOM('<main data-testid="conversation-view" data-cascade-id="' + main +
    '"></main><aside data-testid="subagent-tab-conversation" data-cascade-id="' + child + '"></aside>',
    { url: 'https://127.0.0.1/c/' + main, pretendToBeVisual: true, runScripts: 'outside-only' });
  const w = dom.window, doc = w.document;
  const at = Date.now() - 5000;
  const issue = { scope: child, at, title: '摘要模型拒绝了输入', detail: '服务未说明具体原因。本轮主请求未发送。',
    model: 'gemini-4-neon-xhigh', code: 'PROMPT_BLOCKED / OTHER', checkpoint: 1407 };
  let tick, calls = [], notices = [issue];
  w.setInterval = fn => { tick = fn; return 1; };
  w.agyChatEditor = { invoke: async data => {
    calls.push(data);
    return { rules: [], notices, last: { scope: main, state: 'forwarded', status: 200 } };
  } };
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));
  const refresh = async () => { tick(); await settle(); };
  const card = () => doc.querySelector('.agy-request-notice');
  try {
    w.eval(script); await settle();
    assert.ok(calls[0].noticeScopes.includes(child));
    assert.equal(card().dataset.scope, child);
    const alert = card().querySelector('[role=alert]');
    for (const value of [issue.title, issue.detail, issue.model, issue.code, '1407']) assert.ok(alert.textContent.includes(value));
    assert.equal(card().querySelector('button').getAttribute('aria-expanded'), 'true');
    card().querySelector('button').click();
    await refresh();
    assert.equal(card().querySelector('button').textContent, '查看错误');
    assert.equal(w.getComputedStyle(alert).display, 'none');
    assert.equal(doc.querySelectorAll('.agy-request-notice').length, 1);
    const dialog = doc.createElement('section'); dialog.className = 'agy-edit-dialog';
    const draft = doc.createElement('textarea'); draft.value = 'draft'; dialog.append(draft); doc.body.append(dialog);
    doc.querySelector('aside').hidden = true; await refresh(); assert.equal(card(), null);
    doc.querySelector('aside').hidden = false; await refresh();
    assert.equal(card().querySelector('button').textContent, '查看错误');
    card().querySelector('button').click();
    assert.equal(card().hasAttribute('data-folded'), false);
    card().querySelector('button').click();
    notices = [{ ...issue, at: at + 1000, title: '摘要生成被安全过滤中止' }];
    await refresh();
    assert.equal(card().hasAttribute('data-folded'), false);
    assert.match(card().textContent, /安全过滤/);
    notices = []; await refresh();
    assert.equal(card(), null); assert.equal(draft.value, 'draft');
    notices = [{ ...issue, scope: main }]; await refresh();
    assert.equal(card().dataset.scope, main);
    doc.querySelector('main').dataset.cascadeId = child; await refresh();
    assert.equal(card(), null);
    assert.ok(calls.every(call => call.action === 'list'));
  } finally { w.dispatchEvent(new w.Event('pagehide')); w.close(); }
});

test('summary dialog targets the visible side question, keeps drafts on failure and saves silently', async () => {
  const main = '11111111-1111-4111-8111-111111111111', side = '22222222-2222-4222-8222-222222222222';
  const dom = new JSDOM('<div data-testid="conversation-view" data-cascade-id="' + main +
    '"></div><div data-testid="side-question-tab-conversation" data-cascade-id="' + side + '"></div>',
    { url: 'https://127.0.0.1/c/' + main, pretendToBeVisual: true, runScripts: 'outside-only' });
  const w = dom.window, doc = w.document, calls = [];
  let reject = true;
  w.agyChatEditor = { invoke: async data => {
    if (data.action === 'list') return { rules: [] };
    calls.push(data);
    if (data.action === 'summary-read') return { scope: side, index: 12, text: 'effective', native: 'native', ledger: 'edited', revision: 'rev' };
    if (reject) throw new Error('stale');
    return { ok: true };
  } };
  try {
    w.eval(script);
    assert.equal(doc.querySelectorAll('.agy-summary-open').length, 2);
    await doc.querySelector('[data-scope="' + side + '"]').onclick();
    const dialog = doc.querySelector('.agy-summary-panel');
    const draft = dialog.querySelector('textarea');
    assert.equal(draft.value, 'effective');
    draft.value = '**draft**';
    dialog.querySelector('[data-action=compare]').click();
    assert.equal(dialog.querySelector('[readonly]').value, 'native');
    await dialog.querySelector('[data-action=save]').onclick();
    assert.equal(dialog.querySelector('[role=alert]').textContent, 'stale');
    assert.equal(draft.value, '**draft**');
    reject = false;
    await dialog.querySelector('[data-action=save]').onclick();
    assert.equal(calls.at(-1).scope, side); assert.equal(calls.at(-1).revision, 'rev');
    assert.equal(calls.at(-1).text, '**draft**');
    assert.equal(doc.querySelector('.agy-summary-panel'), null);
    assert.equal(doc.querySelector('.agy-edit-notice'), null);
  } finally { w.dispatchEvent(new w.Event('pagehide')); w.close(); }
});

test('keeps scoped summary progress in the button title, updates it, and clears it after forwarding or a polling error', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const dom = new JSDOM('<div data-testid="conversation-view" data-cascade-id="' + id + '"></div>',
    { url: 'https://127.0.0.1/c/' + id, pretendToBeVisual: true, runScripts: 'outside-only' });
  const w = dom.window; let tick, failed = false, last = { state: 'summary-building', scope: id, chunk: 3, chunks: 10 };
  const originalInterval = w.setInterval.bind(w);
  w.setInterval = (fn, ms) => { if (ms === 6000) tick = fn; return originalInterval(fn, ms); };
  w.agyChatEditor = { invoke: async () => { if (failed) throw new Error('unavailable'); return { rules: [], last }; } };
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));
  try {
    w.eval(script); await settle();
    assert.equal(w.document.querySelector('.agy-history-progress,[role="status"]'), null);
    assert.match(w.document.querySelector('.agy-summary-open').title, /3\/10/);
    const draft = w.document.createElement('section'); draft.className = 'agy-edit-dialog';
    const textarea = w.document.createElement('textarea'); textarea.value = 'UNSAVED_DRAFT'; draft.append(textarea); w.document.body.append(draft);
    last = { ...last, chunk: 6 }; tick(); await settle();
    assert.match(w.document.querySelector('.agy-summary-open[title]').title, /6\/10/);
    assert.equal(textarea.value, 'UNSAVED_DRAFT');
    last = { ...last, phase: 'map', completed: 4, cacheHits: 3 }; tick(); await settle();
    assert.match(w.document.querySelector('.agy-summary-open[title]').title, /已完成 4\/10/);
    assert.match(w.document.querySelector('.agy-summary-open[title]').title, /复用 3 段/);
    last = { ...last, phase: 'retry', recoveries: 1 }; tick(); await settle();
    assert.match(w.document.querySelector('.agy-summary-open[title]').title, /正在自动恢复/);
    assert.equal(textarea.value, 'UNSAVED_DRAFT');
    last = { ...last, phase: 'merge', completed: 10 }; tick(); await settle();
    assert.match(w.document.querySelector('.agy-summary-open[title]').title, /正在合并/);
    last = { state: 'summary-building', scope: 'another-conversation', chunk: 7, chunks: 10 }; tick(); await settle();
    assert.equal(w.document.querySelector('.agy-summary-open[title]'), null);
    last = { state: 'summary-ready', scope: id }; tick(); await settle();
    assert.equal(w.document.querySelector('.agy-summary-open[title]'), null);
    last = { state: 'forwarded', status: 200 }; tick(); await settle();
    assert.equal(w.document.querySelector('.agy-summary-open[title]'), null);
    last = { state: 'summary-building', scope: id, chunk: 2, chunks: 10 }; tick(); await settle();
    last = { state: 'blocked' }; tick(); await settle();
    assert.equal(w.document.querySelector('.agy-summary-open[title]'), null);
    assert.equal(textarea.value, 'UNSAVED_DRAFT');
    last = { state: 'summary-building', scope: id, chunk: 2, chunks: 10 }; tick(); await settle();
    failed = true; tick(); await settle();
    assert.equal(w.document.querySelector('.agy-summary-open[title]'), null);
  } finally { w.dispatchEvent(new w.Event('pagehide')); w.close(); }
});

test('keeps progress in the button title for a visible child conversation but not hidden or unrelated conversations', async () => {
  const id = '11111111-1111-4111-8111-111111111111', child = '22222222-2222-4222-8222-222222222222';
  const dom = new JSDOM('<main data-testid="conversation-view" data-cascade-id="' + id + '"></main>' +
    '<aside><div data-testid="subagent-tab-conversation" data-cascade-id="' + child + '"></div></aside>',
    { url: 'https://127.0.0.1/c/' + id, pretendToBeVisual: true, runScripts: 'outside-only' });
  const w = dom.window; let tick, last = { state: 'summary-building', scope: child, chunk: 2, chunks: 4 };
  const originalInterval = w.setInterval.bind(w);
  w.setInterval = (fn, ms) => { if (ms === 6000) tick = fn; return originalInterval(fn, ms); };
  w.agyChatEditor = { invoke: async () => ({ rules: [], last }) };
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));
  try {
    w.eval(script); await settle();
    assert.equal(w.document.querySelector('.agy-tools-toolbar, .agy-tools-overlay'), null);
    assert.match(w.document.querySelector('.agy-summary-open[title]').title, /2\/4/);
    w.document.querySelector('aside').style.display = 'none'; tick(); await settle();
    assert.equal(w.document.querySelector('.agy-summary-open[title]'), null);
    w.document.querySelector('aside').style.display = ''; tick(); await settle();
    assert.ok(w.document.querySelector('.agy-summary-open[title]'));
    assert.doesNotMatch(w.document.body.textContent, /整理工具日志/);
    last = { ...last, scope: 'unrelated' }; tick(); await settle();
    assert.equal(w.document.querySelector('.agy-summary-open[title]'), null);
  } finally { w.dispatchEvent(new w.Event('pagehide')); w.close(); }
});

test('reads Markdown and identity from the correct React owner', () => {
  const dom = new JSDOM('<div id="root"></div>', { pretendToBeVisual: true, runScripts: 'outside-only' });
  const previousWindow = global.window, previousDocument = global.document;
  global.window = dom.window; global.document = dom.window.document;
  try {
    const step = { status: 3, metadata: { modelApiContentId: 'content-also-present', sourceTrajectoryStepInfo: { stepIndex: 7 } },
      step: { case: 'plannerResponse', value: { response: '**原始**\n\n代码', messageId: 'bot-a' } } };
    function Response({ step }) {
      return React.createElement('div', { 'data-bubble-side': 'agent', 'data-step-index': 7 }, '原始 代码');
    }
    const root = createRoot(document.querySelector('#root'));
    flushSync(() => root.render(React.createElement(Response, { step })));
    const bubble = document.querySelector('[data-bubble-side]');
    assert.deepEqual(findResponse(bubble, 7), { index: 7, messageId: 'bot-a',
      messageIds: ['bot-a', 'content:content-also-present'], original: '**原始**\n\n代码' });
    assert.equal(findResponse(bubble, 8), null);
    root.unmount();
  } finally { dom.window.close(); global.window = previousWindow; global.document = previousDocument; }
});

test('injects bubble button, edits source, and sends the replacement to the native bridge', async () => {
  const dom = new JSDOM('<div data-bubble-side="agent" data-step-index="7">rendered message</div>',
    { pretendToBeVisual: true, runScripts: 'outside-only' });
  const w = dom.window, calls = [];
  w.agyChatEditor = { invoke: async data => {
    calls.push(data);
    return { ok: true, rules: data.action === 'save' ? [{ key: 'undefined/bot-a', text: data.request.text }] : [] };
  } };
  const bubble = w.document.querySelector('div');
  bubble.__reactFiber$test = { memoizedProps: { step: { status: 3,
    metadata: { sourceTrajectoryStepInfo: { stepIndex: 7 } },
    step: { case: 'plannerResponse', value: { response: '**original**', messageId: 'bot-a' } } } } };
  w.eval(script);
  bubble.querySelector('.agy-edit-button').click();
  const textarea = w.document.querySelector('textarea');
  assert.equal(textarea.value, '**original**');
  textarea.value = '新回复';
  assert.equal(textarea.closest('[data-step-index]'), bubble);
  w.document.querySelector('.agy-edit-dialog button').click();
  await new Promise(resolve => setTimeout(resolve, 0));
  const save = calls.find(call => call.action === 'save');
  assert.equal(save.request.text, '新回复');
  assert.equal(save.request.original, '**original**');
  assert.equal(save.request.messageId, 'bot-a');
  assert.equal(w.document.querySelector('.agy-markdown p').textContent, '新回复');
  assert.equal(w.document.querySelector('.agy-edit-dialog'), null);
  assert.equal(w.document.querySelector('.agy-edit-notice'), null);
  w.eval(script);
  assert.equal(w.document.querySelectorAll('.agy-edit-button').length, 1);
  w.dispatchEvent(new w.Event('pagehide'));
  dom.window.close();
});

test('only reports a save failure inline and keeps background failures silent', async () => {
  const dom = new JSDOM('<div data-step-index="7">body</div><div class="agy-edit-notice">old success</div>',
    { pretendToBeVisual: true, runScripts: 'outside-only' });
  const w = dom.window;
  const bubble = w.document.querySelector('[data-step-index]');
  bubble.__reactFiber$test = { memoizedProps: { step: { status: 3,
    metadata: { sourceTrajectoryStepInfo: { stepIndex: 7 } },
    step: { case: 'plannerResponse', value: { response: 'original', messageId: 'bot-a' } } } } };
  w.agyChatEditor = { invoke: async data => { throw new Error(data.action === 'save' ?
    "Error invoking remote method 'agy-chat-editor:invoke': Error: 服务未就绪" : 'background failure'); } };
  w.eval(script); await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(w.document.querySelector('.agy-edit-notice'), null);
  bubble.querySelector('.agy-edit-button').click();
  assert.equal(bubble.querySelector('.agy-edit-dialog p').hidden, true);
  await bubble.querySelector('.agy-edit-dialog button').onclick();
  assert.equal(bubble.querySelector('.agy-edit-dialog p').textContent, '保存失败：服务未就绪');
  assert.equal(bubble.querySelector('.agy-edit-dialog p').hidden, false);
  assert.equal(w.document.querySelector('.agy-edit-notice'), null);
  w.dispatchEvent(new w.Event('pagehide')); w.close();
});

test('refuses unsupported UI structure instead of editing DOM text', async () => {
  const dom = new JSDOM('<div data-bubble-side="agent" data-step-index="2">unchanged</div>',
    { pretendToBeVisual: true, runScripts: 'outside-only' });
  dom.window.agyChatEditor = { invoke: async () => ({ rules: [] }) };
  dom.window.eval(script);
  assert.equal(dom.window.document.querySelector('.agy-edit-dialog'), null);
  assert.equal(dom.window.document.querySelector('button'), null);
  await new Promise(resolve => setTimeout(resolve, 0));
  dom.window.dispatchEvent(new dom.window.Event('pagehide'));
  dom.window.close();
});

test('supports plain sidebar messages and keeps main and child identities separate', async () => {
  const dom = new JSDOM('<main><div data-step-index="2"></div></main><aside><div data-step-index="2"></div></aside>',
    { pretendToBeVisual: true, runScripts: 'outside-only' });
  const w = dom.window;
  w.agyChatEditor = { invoke: async () => ({ rules: [] }) };
  for (const [i, bubble] of [...w.document.querySelectorAll('[data-step-index]')].entries()) {
    bubble.__reactFiber$test = { memoizedProps: { step: { status: 3,
      metadata: { sourceTrajectoryStepInfo: { stepIndex: 2, cascadeId: `cascade-${i}`, trajectoryId: `trajectory-${i}` } },
      step: { case: 'plannerResponse', value: { response: `response-${i}`, messageId: `bot-${i}` } } } } };
  }
  w.eval(script);
  assert.equal(w.document.querySelectorAll('.agy-edit-button').length, 2);
  const sidebar = w.document.querySelector('aside [data-step-index]');
  sidebar.querySelector('button').click();
  assert.equal(sidebar.querySelector('textarea').value, 'response-1');
  assert.equal(w.document.querySelector('main textarea'), null);
  assert.equal(findResponse(sidebar, 2).cascadeId, 'cascade-1');
  sidebar.querySelectorAll('.agy-edit-dialog button')[1].click();
  assert.equal(sidebar.querySelector('.agy-edit-dialog'), null);
  await new Promise(resolve => setTimeout(resolve, 0));
  w.dispatchEvent(new w.Event('pagehide'));
  w.close();
});

test('opening a Ctrl+E tab refreshes inherited Markdown and saves against the child view only', async () => {
  const id = '11111111-1111-4111-8111-111111111111', side = '22222222-2222-4222-8222-222222222222';
  const dom = new JSDOM('<main data-testid="conversation-view" data-cascade-id="' + id + '"></main>',
    { url: 'https://127.0.0.1/c/' + id, pretendToBeVisual: true, runScripts: 'outside-only' });
  const w = dom.window, log = [];
  const setup = owner => {
    const bubble = w.document.createElement('div'); bubble.dataset.stepIndex = '2';
    bubble.__reactFiber$test = { memoizedProps: { step: { status: 3,
      metadata: { sourceTrajectoryStepInfo: { stepIndex: 2, cascadeId: id } },
      step: { case: 'plannerResponse', value: { response: 'original', messageId: 'same-id' } } } } };
    owner.append(bubble); return bubble;
  };
  const main = setup(w.document.querySelector('main'));
  w.agyChatEditor = { invoke: async data => {
    log.push(data);
    return { rules: [{ key: id + '/same-id', text: '**parent**' },
      { key: side + '/same-id', text: data.action === 'save' ? data.request.text : '**snapshot**' }] };
  } };
  try {
    w.eval(script);
    const owner = w.document.createElement('aside'); owner.dataset.testid = 'side-question-tab-conversation';
    owner.dataset.cascadeId = side; w.document.body.append(owner);
    const child = setup(owner);
    await new Promise(resolve => w.requestAnimationFrame(() => w.requestAnimationFrame(resolve)));
    assert.ok(log.some(row => row.scopes?.includes(side)));
    assert.equal(child.querySelector('strong').textContent, 'snapshot');
    child.querySelector('button').click();
    assert.equal(child.querySelector('textarea').value, '**snapshot**');
    child.querySelector('textarea').value = '**child**';
    await child.querySelector('.agy-edit-dialog button').onclick();
    assert.equal(log.at(-1).request.viewCascadeId, side);
    assert.equal(child.querySelector('strong').textContent, 'child');
    assert.equal(main.querySelector('strong').textContent, 'parent');
  } finally { w.dispatchEvent(new w.Event('pagehide')); w.close(); }
});

test('edits a completed native reply without messageId using its content identity', async () => {
  const id = '11111111-1111-4111-8111-111111111111', contentId = 'native-content-a';
  const dom = new JSDOM('<div data-testid="conversation-view" data-cascade-id="' + id + '"><div data-step-index="3">native reply</div></div>',
    { pretendToBeVisual: true, runScripts: 'outside-only' });
  const w = dom.window, calls = [], bubble = w.document.querySelector('[data-step-index]');
  bubble.__reactFiber$test = { memoizedProps: { step: { status: 3,
    metadata: { modelApiContentId: contentId, sourceTrajectoryStepInfo: { stepIndex: 3, cascadeId: id } },
    step: { case: 'plannerResponse', value: { response: '**native** reply', modifiedResponse: '**native** reply' } } } } };
  w.agyChatEditor = { invoke: async data => {
    calls.push(data);
    return { rules: data.action === 'save' ? [{ key: id + '/content:' + contentId, text: data.request.text }] : [] };
  } };
  try {
    w.eval(script); await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(findResponse(bubble, 3).messageId, 'content:' + contentId);
    bubble.querySelector('.agy-edit-button').click();
    const textarea = bubble.querySelector('textarea');
    assert.equal(textarea.value, '**native** reply');
    textarea.value = '**updated** reply';
    await bubble.querySelector('.agy-edit-dialog button').onclick();
    assert.equal(calls.find(call => call.action === 'save').request.messageId, 'content:' + contentId);
    assert.equal(bubble.querySelector('.agy-markdown strong').textContent, 'updated');
  } finally { w.dispatchEvent(new w.Event('pagehide')); w.close(); }
});

test('keeps replies without any stable native identity or still generating uneditable', async () => {
  const dom = new JSDOM('<div data-step-index="3"></div>', { pretendToBeVisual: true, runScripts: 'outside-only' });
  const w = dom.window, bubble = w.document.querySelector('div');
  w.agyChatEditor = { invoke: async () => ({ rules: [] }) };
  const step = { status: 3, metadata: { sourceTrajectoryStepInfo: { stepIndex: 3 } },
    step: { case: 'plannerResponse', value: { response: 'native reply' } } };
  bubble.__reactFiber$test = { memoizedProps: { step } };
  try {
    w.eval(script); await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(bubble.querySelector('.agy-edit-button'), null);
    step.status = 8; step.metadata.modelApiContentId = 'native-content-a';
    assert.equal(findResponse(bubble, 3), null);
  } finally { w.dispatchEvent(new w.Event('pagehide')); w.close(); }
});

test('cleared native replies keep the existing edit preview and draft through their retained identity', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const dom = new JSDOM('<div data-step-index="3">original</div>',
    { url: 'https://127.0.0.1/c/' + id, pretendToBeVisual: true, runScripts: 'outside-only' });
  const w = dom.window, bubble = w.document.querySelector('div');
  bubble.__reactFiber$test = { memoizedProps: { step: { status: 5,
    metadata: { modelApiContentId: 'old-id', sourceTrajectoryStepInfo: { stepIndex: 3, cascadeId: id } },
    step: { case: 'plannerResponse', value: { response: 'original' } } } } };
  w.agyChatEditor = { invoke: async () => ({ rules: [{ key: id + '/old-id', text: '**saved edit**' }] }) };
  try {
    w.eval(script); await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(bubble.querySelector('.agy-markdown').textContent.trim(), 'saved edit');
    bubble.querySelector('.agy-edit-button').click();
    assert.equal(bubble.querySelector('textarea').value, '**saved edit**');
  } finally { w.dispatchEvent(new w.Event('pagehide')); w.close(); }
});

test('disables and intercepts top update-nudge button clicks when updateLocked is active', async () => {
  const dom = new JSDOM('<button class="update-nudge update-nudge-pill"><span>Update Available</span></button>',
    { pretendToBeVisual: true, runScripts: 'outside-only' });
  const w = dom.window;
  let lockedState = true, nudgeClicked = false;
  const nudge = w.document.querySelector('.update-nudge');
  nudge.addEventListener('click', () => { nudgeClicked = true; });
  w.agyChatEditor = { invoke: async () => ({ rules: [], updateLocked: lockedState }) };
  try {
    w.eval(script); await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(w.document.documentElement.dataset.agyUpdateLocked, '1');
    nudge.querySelector('span').click();
    assert.equal(nudgeClicked, false);
  } finally { w.dispatchEvent(new w.Event('pagehide')); w.close(); }
});
