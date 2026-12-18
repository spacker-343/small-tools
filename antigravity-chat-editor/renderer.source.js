import { renderMarkdown } from './markdown.js';
import { responseId, responseIds } from './identity.cjs';
export { renderMarkdown } from './markdown.js';

export function findResponse(element, index) {
    const key = Object.keys(element).find(key => key.startsWith('__reactFiber$'));
    let fiber = key && element[key]; const seen = new Set();
    function inspect(value, depth = 0) {
      if (!value || typeof value !== 'object' || depth > 5 || seen.has(value)) return null;
      seen.add(value);
      const messageId = value.step?.case === 'plannerResponse' && responseId(value.step.value, value.metadata);
      if (messageId && value.step.value?.response &&
          [3, 5].includes(value.status) && value.metadata?.sourceTrajectoryStepInfo?.stepIndex === index) {
        const source = value.metadata.sourceTrajectoryStepInfo;
        const view = element.closest('[data-testid="conversation-view"][data-cascade-id], [data-testid="subagent-tab-conversation"][data-cascade-id], [data-testid="side-question-tab-conversation"][data-cascade-id]');
        const route = /^\/c\/([0-9a-f-]{36})/.exec(element.ownerDocument.defaultView.location.pathname)?.[1];
        const aliases = responseIds(value.step.value, value.metadata);
        return { index, messageId, original: value.step.value.response,
          ...(aliases.length > 1 && { messageIds: aliases }),
          ...(source.cascadeId && { cascadeId: source.cascadeId }), ...(source.trajectoryId && { trajectoryId: source.trajectoryId }),
          ...((view?.dataset.cascadeId || route) && { viewCascadeId: view?.dataset.cascadeId || route }) };
      }
      const children = Array.isArray(value) ? value : ['step', 'steps', 'node', 'content', 'lastTextResponse', 'children', 'props'].map(key => value[key]);
      for (const child of children) { const found = inspect(child, depth + 1); if (found) return found; }
      return null;
    }
    for (let count = 0; fiber && count < 14; count++, fiber = fiber.return) {
      const found = inspect(fiber.memoizedProps); if (found) return found;
      if (fiber.memoizedProps?.['data-step-index'] !== undefined && Number(fiber.memoizedProps['data-step-index']) !== index) break;
    }
    return null;
  }
(() => {
  'use strict';
  if (typeof window === 'undefined') return;
  let bridge; try { bridge = window.agyChatEditor || window.parent.agyChatEditor; } catch { return; }
  if (!bridge || window.__agyLiveEditorLoaded) return;
  window.__agyLiveEditorLoaded = true;
  let active = true, rules = [], scheduled = false, frameId, lastProgress, lastViews, requestNumber = 0;
  // Hot migration from v1: preserve the draft and remove only its own editor nodes.
  const drafts = [];
  for (const old of document.querySelectorAll('.agy-edit-dialog')) {
    const bubble = old.closest('[data-step-index]'), text = old.querySelector('textarea')?.value;
    if (bubble && text !== undefined) drafts.push({ bubble, text });
    old.querySelectorAll('button')[1]?.click();
    if (old.isConnected) { for (const child of bubble?.children || []) child.style.display = ''; old.remove(); }
  }
  const style = document.createElement('style'); style.id = 'agy-live-editor-style';
  style.textContent = `.agy-edit-button{font:12px sans-serif;color:inherit;background:transparent;border:1px solid #7776;border-radius:6px;padding:3px 8px;cursor:pointer;align-self:flex-start;flex-shrink:0;margin:4px}.agy-edit-dialog,.agy-edited-preview{box-sizing:border-box;background:#1c1e22;color:#eee;border:1px solid #666;border-radius:10px;width:100%;min-width:0;flex:1;padding:14px}.agy-edit-dialog textarea{box-sizing:border-box;width:100%;height:300px;max-height:60vh;background:#121417;color:#eee;border:1px solid #666;border-radius:6px;padding:12px;font:14px/1.6 monospace;resize:vertical}.agy-edit-dialog button{padding:7px 12px;margin:10px 8px 0 0;cursor:pointer}.agy-edit-dialog p,.agy-edited-preview small{font:12px/1.6 sans-serif;white-space:pre-wrap}.agy-markdown{white-space:normal;overflow-wrap:anywhere;font:inherit;line-height:1.65}.agy-markdown>:first-child{margin-top:0}.agy-markdown>:last-child{margin-bottom:0}.agy-markdown p{margin:.75em 0}.agy-markdown h1,.agy-markdown h2,.agy-markdown h3,.agy-markdown h4,.agy-markdown h5,.agy-markdown h6{font-weight:650;line-height:1.35;margin:1.2em 0 .55em}.agy-markdown h1{font-size:1.65em}.agy-markdown h2{font-size:1.4em}.agy-markdown h3{font-size:1.2em}.agy-markdown ul,.agy-markdown ol{display:block;padding-left:1.7em;margin:.7em 0}.agy-markdown ul{list-style:disc}.agy-markdown ol{list-style:decimal}.agy-markdown li{display:list-item;margin:.25em 0}.agy-markdown strong{font-weight:700}.agy-markdown em{font-style:italic}.agy-markdown :not(pre)>code{font-family:Consolas,monospace;background:#ffffff12;border-radius:4px;padding:.12em .35em;white-space:break-spaces}.agy-markdown pre{white-space:pre;overflow:auto;max-width:100%;padding:12px;background:#101216;border-radius:6px;margin:.8em 0;overflow-wrap:normal}.agy-markdown pre code{white-space:pre;display:block;font:13px/1.55 Consolas,monospace}.agy-markdown blockquote{border-left:3px solid #8190a0;padding-left:1em;margin:.8em 0;color:#bbc2cc}.agy-markdown a{color:#8ab4f8;text-decoration:underline}.agy-markdown table{border-collapse:collapse;display:block;overflow:auto;margin:.8em 0}.agy-markdown th,.agy-markdown td{border:1px solid #7776;padding:6px 10px}.agy-markdown th{font-weight:650;background:#ffffff0a}.agy-markdown img{max-width:100%;height:auto}.agy-markdown hr{border:0;border-top:1px solid #7776;margin:1em 0}.agy-native-hidden{display:none!important}html[data-agy-update-locked="1"] .update-nudge,html[data-agy-update-locked="1"] .update-nudge-pill{display:none!important;pointer-events:none!important}.agy-edit-notice{position:fixed;bottom:30px;right:24px;z-index:2147483647;max-width:420px;background:#20262f;color:#eee;border:1px solid #8792a3;border-radius:8px;padding:14px;font:13px/1.6 sans-serif}`;
  style.textContent += '.agy-history-progress{position:fixed;bottom:24px;right:24px;z-index:2147483647;max-width:420px;padding:12px 16px;border:1px solid #8792a3;border-radius:8px;background:#20262f;color:#eee;font:13px/1.6 sans-serif;pointer-events:none}';
  document.head.append(style);
  const keyOf = identity => (identity.viewCascadeId || identity.cascadeId) + '/' + identity.messageId;
  const ruleOf = identity => {
    const keys = (identity.messageIds || [identity.messageId]).map(messageId => keyOf({ ...identity, messageId }));
    const matches = rules.filter(rule => keys.includes(rule.key));
    return matches.length === 1 ? matches[0] : undefined;
  };
  for (const notice of document.querySelectorAll('.agy-edit-notice,.agy-history-progress')) notice.remove();
  function renderHistoryProgress(progress) {
    let node = document.querySelector('.agy-history-progress');
    const route = /^\/c\/([0-9a-f-]{36})/.exec(window.location.pathname)?.[1];
    const ids = new Set(route ? [route] : []);
    const selector = (route ? '' : '[data-testid="conversation-view"][data-cascade-id], ') +
      '[data-testid="subagent-tab-conversation"][data-cascade-id], [data-testid="side-question-tab-conversation"][data-cascade-id]';
    for (const view of document.querySelectorAll(selector)) {
      let visible = true;
      for (let parent = view; parent; parent = parent.parentElement) {
        const css = window.getComputedStyle(parent);
        if (parent.hidden || parent.getAttribute('aria-hidden') === 'true' || css.display === 'none' || css.visibility === 'hidden') {
          visible = false; break;
        }
      }
      if (visible) ids.add(view.dataset.cascadeId);
    }
    const building = progress?.state === 'summary-building' && Number.isInteger(progress.chunk) &&
      Number.isInteger(progress.chunks) && progress.chunk > 0 && progress.chunk <= progress.chunks;
    if (!progress?.scope || !ids.has(progress.scope) || (!building && progress.state !== 'summary-ready')) {
      node?.remove(); return;
    }
    if (!node) {
      node = document.createElement('div'); node.className = 'agy-history-progress';
      node.setAttribute('role', 'status'); node.setAttribute('aria-live', 'polite'); document.body.append(node);
    }
    let text = '已编辑的历史更新完成，正在等待回复。';
    if (building) {
      if (progress.phase === 'merge') text = '历史分段已处理完成，正在合并更新后的摘要。';
      else if (progress.phase === 'retry') text = `摘要响应暂时失败，正在自动恢复：已完成 ${progress.completed}/${progress.chunks} 段，完成的分段已保留。`;
      else if (Number.isInteger(progress.completed)) text = `正在更新已编辑的历史：已完成 ${progress.completed}/${progress.chunks} 段，完成后自动继续。`;
      else text = `正在更新已编辑的历史：第 ${progress.chunk}/${progress.chunks} 段。首次更新可能较慢，完成后自动继续。`;
      if (progress.cacheHits > 0) text += ` 已复用 ${progress.cacheHits} 段缓存。`;
      if (progress.recoveries > 0 && progress.phase !== 'retry') text += ` 已尝试自动恢复 ${progress.recoveries} 次。`;
    }
    if (node.textContent !== text) node.textContent = text;
  }
  function preview(bubble, identity) {
    if (bubble.querySelector(':scope > .agy-edit-dialog')) return;
    const rule = ruleOf(identity);
    let node = bubble.querySelector(':scope > .agy-edited-preview');
    node?.querySelector(':scope > small')?.remove();
    if (!rule) {
      node?.remove(); for (const child of bubble.children) child.classList.remove('agy-native-hidden'); return;
    }
    for (const child of bubble.children) if (!child.matches('.agy-edit-button,.agy-edited-preview')) child.classList.add('agy-native-hidden');
    if (!node) {
      node = document.createElement('div'); node.className = 'agy-edited-preview';
      const content = document.createElement('div'); content.className = 'agy-markdown';
      node.append(content); bubble.prepend(node);
    }
    const content = node.lastChild;
    if (node.__agyMarkdownSource !== rule.text) {
      content.classList.add('agy-markdown');
      content.innerHTML = renderMarkdown(rule.text);
      for (const link of content.querySelectorAll('a')) { link.target = '_blank'; link.rel = 'noopener noreferrer'; }
      for (const code of content.querySelectorAll('pre > code')) {
        if (code.textContent.length < 20000 && window.Prism?.highlightElement) {
          try { window.Prism.highlightElement(code); } catch { /* Code remains readable without highlighting. */ }
        }
      }
      node.__agyMarkdownSource = rule.text;
    }
  }
  function open(bubble, draft) {
    if (bubble.querySelector(':scope > .agy-edit-dialog')) return;
    const index = Number(bubble.dataset.stepIndex), identity = findResponse(bubble, index);
    if (!identity) return;
    const rule = ruleOf(identity);
    const editor = document.createElement('section'); editor.className = 'agy-edit-dialog'; editor.setAttribute('aria-label', '编辑 AI 回复');
    const title = document.createElement('h3'); title.textContent = '编辑 AI 回复';
    const info = document.createElement('p'); info.hidden = true;
    const textarea = document.createElement('textarea'); textarea.value = draft ?? rule?.text ?? identity.original;
    textarea.setAttribute('aria-label', 'AI 回复正文');
    const save = document.createElement('button'); save.textContent = '保存';
    const cancel = document.createElement('button'); cancel.textContent = '取消';
    const hidden = [...bubble.children].map(node => [node, node.style.display]);
    for (const [node] of hidden) node.style.display = 'none';
    const close = () => { for (const [node, display] of hidden) node.style.display = display; editor.remove(); };
    cancel.onclick = () => { close(); scan(); };
    save.onclick = async () => {
      save.disabled = cancel.disabled = textarea.disabled = true;
      try {
        const current = bubble.isConnected && findResponse(bubble, index);
        if (current?.messageId !== identity.messageId || current.original !== identity.original || keyOf(current) !== keyOf(identity)) throw new Error('会话或消息已变化，请重新编辑');
        const result = await bridge.invoke({ action: 'save', request: { ...identity, text: textarea.value } });
        requestNumber++; rules = result.rules; close(); scan();
      } catch (error) {
        const message = String(error.message || error).replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '');
        info.textContent = '保存失败：' + (message.length > 100 ? message.slice(0, 100) + '…' : message);
        info.hidden = false; save.disabled = cancel.disabled = textarea.disabled = false;
      }
    };
    editor.append(title, info, textarea, save, cancel); bubble.append(editor); textarea.focus();
  }
  function scan() {
    renderHistoryProgress(lastProgress);
    for (const bubble of document.querySelectorAll('[data-step-index]')) {
      const identity = findResponse(bubble, Number(bubble.dataset.stepIndex)); if (!identity) continue;
      const parent = bubble.parentElement?.closest('[data-step-index]');
      if (parent?.dataset.stepIndex === bubble.dataset.stepIndex && findResponse(parent, Number(parent.dataset.stepIndex))) continue;
      let button = bubble.querySelector(':scope > .agy-edit-button');
      if (button?.dataset.agyLive !== '2') { button?.remove(); button = null; }
      if (!button) {
        button = document.createElement('button'); button.className = 'agy-edit-button'; button.dataset.agyLive = '2';
        button.textContent = '编辑'; button.setAttribute('aria-label', '编辑这条 AI 回复');
        button.onclick = event => { event.stopPropagation(); open(bubble); }; bubble.append(button);
      }
      preview(bubble, identity);
    }
  }
  const observer = new MutationObserver(() => {
    if (scheduled || !active) return; scheduled = true;
    frameId = requestAnimationFrame(() => {
      scheduled = false;
      if (!active) return;
      if (viewIds().join() !== lastViews) void refresh();
      scan();
    });
  });
  observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-cascade-id'] });
  const setUpdateLocked = locked => {
    if (locked) document.documentElement.dataset.agyUpdateLocked = '1';
    else delete document.documentElement.dataset.agyUpdateLocked;
  };
  const blockUpdateClick = event => {
    if (document.documentElement.dataset.agyUpdateLocked === '1' &&
        event.target?.closest?.('.update-nudge, .update-nudge-pill')) {
      event.preventDefault(); event.stopImmediatePropagation();
    }
  };
  document.addEventListener('click', blockUpdateClick, true);
  function viewIds() {
    const scopes = new Set([...document.querySelectorAll('[data-testid="conversation-view"][data-cascade-id], [data-testid="side-question-tab-conversation"][data-cascade-id]')]
      .map(view => view.dataset.cascadeId));
    const route = /^\/c\/([0-9a-f-]{36})/i.exec(window.location.pathname);
    if (route) scopes.add(route[1]);
    return [...scopes];
  }
  async function refresh() {
    const request = ++requestNumber;
    try {
      const scopes = viewIds(); lastViews = scopes.join();
      const result = await bridge.invoke({ action: 'list', scopes }); if (!active || request !== requestNumber) return;
      setUpdateLocked(typeof result.updateLocked === 'boolean' ? result.updateLocked : true);
      lastProgress = result.last;
      if (document.querySelector('.agy-edit-dialog')) renderHistoryProgress(lastProgress);
      else { rules = result.rules || []; scan(); }
    } catch { lastProgress = undefined; renderHistoryProgress(null); /* Saving reports connection errors inline. */ }
  }
  scan(); void refresh(); for (const draft of drafts) open(draft.bubble, draft.text);
  const timer = setInterval(() => { void refresh(); }, 6000);
  const dispose = () => {
    active = false; observer.disconnect(); cancelAnimationFrame(frameId); clearInterval(timer);
    document.removeEventListener('click', blockUpdateClick, true);
    document.querySelector('.agy-history-progress')?.remove();
  };
  window.addEventListener('pagehide', dispose, { once: true });
  window.__agyLiveEditorDispose = dispose;
})();
