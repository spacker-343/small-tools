'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const script = fs.readFileSync(path.join(__dirname, '../renderer.js'), 'utf8');
const ID = '11111111-1111-4111-8111-111111111111', CHILD = '22222222-2222-4222-8222-222222222222';
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
function sample() { return { selected: 0, items: [{ key: 'a'.repeat(64), name: 'run_command', before: 1000, after: 300, occurrences: 1,
  enabled: false, laterExecution: true, original: { text: '<img src=x onerror=alert(1)>\nERROR' }, compact: { text: 'all warnings retained' } }] }; }

test('tool panel previews readonly output, applies only the selected key, and restores it', async () => {
  const dom = new JSDOM('<div data-testid="conversation-view" data-cascade-id="' + ID + '"></div>',
    { url: 'https://127.0.0.1/c/' + ID, pretendToBeVisual: true, runScripts: 'outside-only' });
  const w = dom.window, calls = [], data = sample();
  w.agyChatEditor = { invoke: async request => {
    calls.push(request);
    if (request.action === 'list') return { rules: [] };
    if (request.action === 'tool-log-set') { data.items[0].enabled = request.request.enabled; data.selected = Number(request.request.enabled); }
    if (request.action === 'tool-log-restore') { data.items[0].enabled = false; data.selected = 0; }
    return structuredClone(data);
  } };
  try {
    w.eval(script); await settle(); w.document.querySelector('.agy-tools-toolbar button').click(); await settle();
    const field = w.document.querySelector('[aria-label="原始工具输出"]'); assert.equal(field.readOnly, true);
    assert.equal(w.document.querySelector('.agy-tools-panel img'), null);
    assert.match(w.document.querySelector('.agy-tools-panel').textContent, /后面还有同参数执行/);
    field.value = 'pretend success';
    [...w.document.querySelectorAll('.agy-tools-panel button')].find(button => button.textContent === '应用这项压缩').click(); await settle();
    const applied = calls.find(request => request.action === 'tool-log-set');
    assert.deepEqual(JSON.parse(JSON.stringify(applied.request)), { cascadeId: ID, key: 'a'.repeat(64), enabled: true });
    [...w.document.querySelectorAll('.agy-tools-panel button')].find(button => button.textContent === '恢复这项原文').click(); await settle();
    assert.equal(calls.filter(request => request.action === 'tool-log-set').at(-1).request.enabled, false);
    w.document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.equal(w.document.querySelector('.agy-tools-overlay'), null);
  } finally { w.dispatchEvent(new w.Event('pagehide')); w.close(); }
});

test('child panel uses child scope, hidden views have no toolbar, and closed dialogs do not resurrect', async () => {
  const dom = new JSDOM('<main data-testid="conversation-view" data-cascade-id="' + ID + '"></main><aside><div data-testid="subagent-tab-conversation" data-cascade-id="' + CHILD + '"></div></aside><aside hidden><div data-testid="subagent-tab-conversation" data-cascade-id="33333333-3333-4333-8333-333333333333"></div></aside><aside aria-hidden="true"><div data-testid="subagent-tab-conversation" data-cascade-id="44444444-4444-4444-8444-444444444444"></div></aside>',
    { url: 'https://127.0.0.1/c/' + ID, pretendToBeVisual: true, runScripts: 'outside-only' });
  const w = dom.window; let pending, asked;
  w.agyChatEditor = { invoke: async request => {
    if (request.action === 'list') return { rules: [] };
    asked = request; return new Promise(resolve => { pending = resolve; });
  } };
  try {
    w.eval(script); await settle(); assert.equal(w.document.querySelectorAll('.agy-tools-toolbar').length, 2);
    w.document.querySelector('aside .agy-tools-toolbar button').click(); await settle();
    assert.equal(asked.cascadeId, CHILD);
    [...w.document.querySelectorAll('.agy-tools-panel button')].find(button => button.textContent === '关闭').click();
    pending(sample()); await settle(); assert.equal(w.document.querySelector('.agy-tools-overlay'), null);
    w.dispatchEvent(new w.Event('pagehide')); assert.equal(w.document.querySelector('.agy-tools-toolbar'), null);
  } finally { w.close(); }
});
