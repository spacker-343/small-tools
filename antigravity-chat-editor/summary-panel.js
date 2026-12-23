const views = ['conversation-view', 'side-question-tab-conversation', 'subagent-tab-conversation']
  .map(name => '[data-testid="' + name + '"][data-cascade-id]').join(',');
const css = `
.agy-summary-open{position:fixed;z-index:42;cursor:pointer;padding:4px 10px;border-radius:8px;background:#22252a;color:#e7eaf1;border:1px solid #64697399;font:12px/18px system-ui;box-shadow:0 2px 8px #0003}
.agy-summary-open:hover,.agy-summary-panel button:hover{background:#343a43}
.agy-request-notice{position:fixed;z-index:43;box-sizing:border-box;background:#231e1d;color:#f5eeea;border:1px solid #77533e;border-radius:11px;box-shadow:0 5px 22px #0005;padding:12px 14px;max-height:45vh;overflow:auto;overflow-wrap:anywhere;font:13px/1.55 system-ui;text-align:left}
.agy-request-notice strong{display:block;margin-right:40px;font-weight:600;color:#ffc28e;font-size:14px}
.agy-request-notice p{margin:5px 0 8px}
.agy-request-notice code{display:block;font:12px/1.5 Consolas,monospace;color:#ffcdab;white-space:normal}
.agy-request-notice small{display:block;font-size:11px;color:#cbbcb2;margin-top:3px}
.agy-request-notice button{position:absolute;right:9px;top:9px;color:#ffcdab;background:none;border:0;border-radius:5px;cursor:pointer;font:12px/20px system-ui;padding:2px 5px}
.agy-request-notice button:hover{background:#ffffff14}
.agy-request-notice[data-folded]{padding:2px;border-radius:8px;width:auto!important}
.agy-request-notice[data-folded] button{position:static}
.agy-request-notice[data-folded] [role=alert]{display:none}
.agy-summary-panel{box-sizing:border-box;position:fixed;inset:0;margin:auto;color-scheme:dark;color:#edeff5;background:#191b20;border:1px solid #41464f;border-radius:16px;padding:20px;width:min(960px,94vw);height:min(760px,89vh);box-shadow:0 16px 80px #0008;font:14px/1.55 system-ui}
.agy-summary-panel[open]{display:flex;flex-direction:column;gap:12px}
.agy-summary-panel::backdrop{background:#0008}
.agy-summary-panel header,.agy-summary-panel footer,.agy-summary-panel nav{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.agy-summary-panel strong{font:600 18px system-ui}
.agy-summary-panel header span,.agy-summary-panel small{font-size:12px;color:#adb5c4}
.agy-summary-panel button{font:13px system-ui;background:transparent;color:inherit;border:1px solid #444b58;border-radius:7px;padding:6px 12px;cursor:pointer}
.agy-summary-panel button:disabled{opacity:.45;cursor:default}
.agy-summary-panel button[aria-pressed=true]{color:#bfdaff;border-color:#699bee;background:#263350}
.agy-summary-panel button[data-action=save]{color:#101624;background:#a8c7fa;font-weight:600}
.agy-summary-panel [data-action=cancel]{margin-left:auto}
.agy-summary-panel main{display:flex;flex:1;min-height:0;gap:12px}
.agy-summary-panel textarea{box-sizing:border-box;flex:1;min-width:0;width:100%;resize:none;color:#e5e8ed;background:#111318;border:1px solid #39404c;border-radius:9px;padding:14px;font:14px/1.65 Consolas,monospace;white-space:pre-wrap;overflow:auto}
.agy-summary-panel textarea:focus{outline:1px solid #8ab4f8}
.agy-summary-panel textarea[readonly]{background:#1e2229;color:#c9ced8}
.agy-summary-panel [role=alert]{color:#ffb4ab;white-space:pre-wrap}
.agy-summary-panel [hidden]{display:none!important}
@media(max-width:620px){.agy-summary-panel main{flex-direction:column}.agy-summary-panel{padding:12px;gap:8px}}
`;

export function summaryPanel(bridge, style) {
  style.textContent += css;
  const buttons = new Map();
  const cards = new Map(), folded = new Map();
  let notices = new Map();
  let dialog;
  function node(tag, parent, text) {
    const el = document.createElement(tag);
    if (text) el.textContent = text;
    parent.append(el);
    return el;
  }
  function control(parent, label, action, click) {
    const button = node('button', parent, label);
    button.type = 'button'; button.dataset.action = action; button.onclick = click;
    return button;
  }
  function renderNotice(scope, button, rect) {
    const notice = notices.get(scope);
    let card = cards.get(scope);
    if (card && (!notice || card.dataset.at !== String(notice.at))) {
      card.remove(); cards.delete(scope); card = null;
    }
    if (!notice) return;
    if (!card) {
      card = document.createElement('section');
      card.className = 'agy-request-notice';
      card.dataset.scope = scope; card.dataset.at = String(notice.at);
      const body = node('div', card); body.setAttribute('role', 'alert');
      node('strong', body, notice.title);
      node('p', body, notice.detail);
      node('code', body, notice.code);
      const time = new Date(notice.at).toTimeString().slice(0, 8);
      node('small', body, ['Edit', time, notice.checkpoint != null && '检查点 ' + notice.checkpoint, notice.model].filter(Boolean).join(' · '));
      const toggle = control(card, '', 'toggle-notice', () => {
        if (folded.get(scope) === notice.at) folded.delete(scope);
        else folded.set(scope, notice.at);
        update();
      });
      function update() {
        const hidden = folded.get(scope) === notice.at;
        card.toggleAttribute('data-folded', hidden);
        toggle.textContent = hidden ? '查看错误' : '收起';
        toggle.setAttribute('aria-expanded', String(!hidden));
        toggle.setAttribute('aria-label', hidden ? '查看错误 · ' + notice.title : '收起错误提示');
      }
      update();
      cards.set(scope, card); document.body.append(card);
    }
    card.style.top = Math.min(parseFloat(button.style.top) + 36, Math.max(8, window.innerHeight * .54)) + 'px';
    card.style.right = button.style.right;
    card.style.width = Math.min(356, Math.max(0, (rect?.width || window.innerWidth) - 34)) + 'px';
  }
  function route() { return /^\/c\/([0-9a-f-]{36})/i.exec(location.pathname)?.[1]; }
  function live(scope, view) {
    return view ? view.isConnected && view.dataset.cascadeId === scope && visible(view) : route() === scope;
  }
  function visible(view) {
    for (let parent = view; parent; parent = parent.parentElement) {
      const style = window.getComputedStyle(parent);
      if (parent.hidden || parent.getAttribute('aria-hidden') === 'true' ||
          style.display === 'none' || style.visibility === 'hidden') return false;
    }
    return true;
  }
  function close() {
    dialog?.close?.(); dialog?.remove(); dialog = null;
  }
  async function open(scope, view) {
    if (dialog || !live(scope, view)) return;
    const panel = dialog = node('dialog', document.body);
    panel.className = 'agy-summary-panel'; panel.setAttribute('aria-label', '会话摘要');
    const head = node('header', panel);
    node('strong', head, '会话摘要');
    const meta = node('span', head, '正在读取…');
    const tabs = node('nav', panel);
    const content = node('main', panel);
    const draft = node('textarea', content), reference = node('textarea', content);
    draft.setAttribute('aria-label', '摘要正文'); reference.setAttribute('aria-label', '只读参考');
    draft.spellcheck = false; draft.disabled = true; reference.readOnly = true; reference.hidden = true;
    const hint = node('small', panel);
    const error = node('div', panel); error.setAttribute('role', 'alert'); error.hidden = true;
    const foot = node('footer', panel);
    const cancel = control(foot, '关闭', 'cancel', close);
    const report = exception => {
      error.textContent = String(exception.message || exception).replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '').slice(0, 160);
      error.hidden = false;
    };
    panel.oncancel = event => { event.preventDefault(); if (!cancel.disabled) close(); };
    panel.onkeydown = event => event.stopPropagation();
    if (panel.showModal) panel.showModal(); else panel.setAttribute('open', '');
    try {
      const value = await bridge.invoke({ action: 'summary-read', scope });
      if (panel !== dialog) return;
      if (!live(scope, view) || value.scope !== scope) throw new Error('会话已切换，请重新打开');
      if (value.empty) {
        meta.textContent = '尚未压缩'; draft.hidden = true;
        node('p', content, '这段对话还没有生成压缩摘要。'); return;
      }
      draft.value = value.text; draft.disabled = false;
      const update = () => {
        meta.textContent = '第 ' + value.index + ' 步 · ' + (value.manual ? '手动' : '自动') + ' · ' +
          draft.value.length.toLocaleString() + ' 字符';
      };
      draft.oninput = update; update();
      async function submit(reset) {
        if (!live(scope, view)) { report(new Error('会话已切换，未保存。可先复制草稿。')); return; }
        if (reset && !window.confirm('恢复自动摘要？已编辑的聊天消息会保留。')) return;
        if (!reset && value.pending && !window.confirm('新增历史尚未汇总。确定用当前正文覆盖整个压缩范围？')) return;
        const buttons = [...panel.querySelectorAll('button')];
        for (const button of buttons) button.disabled = true;
        draft.disabled = true;
        try {
          const saved = await bridge.invoke({ action: reset ? 'summary-reset' : 'summary-save',
            scope, revision: value.revision, ...(!reset && { text: draft.value }) });
          if (!saved?.ok) throw new Error('摘要保存失败');
          if (dialog === panel) close();
        } catch (exception) {
          report(exception); draft.disabled = false;
          for (const button of buttons) button.disabled = false;
        }
      }
      if (value.manual) foot.prepend(control(foot, '恢复自动摘要', 'reset', () => submit(true)));
      const save = control(foot, '保存', 'save', () => submit(false));
      function select(mode) {
        for (const button of tabs.children) button.setAttribute('aria-pressed', String(mode === button.dataset.action));
        draft.hidden = mode === 'native' || mode === 'edits';
        reference.hidden = mode === 'edit'; save.hidden = draft.hidden;
        reference.value = mode === 'edits' ? value.ledger.trim() : value.native;
        hint.textContent = mode === 'native' ? 'AGY 原生摘要，只读。' :
          mode === 'edits' ? '压缩范围内的编辑原文会单独发送。请在对应聊天气泡中修改。' :
          (mode === 'compare' ? '第一栏可编辑，第二栏为 AGY 原文。' : '') +
          (value.pending ? '自动摘要尚未就绪。保存将用这里的正文覆盖当前压缩范围。' :
            '保存后从下次请求生效。原生续跑规则和历史编辑原文会单独保留。');
      }
      for (const [mode, name] of [['edit', '摘要正文'], ['native', 'AGY 原文'], ['compare', '对比'], ['edits', '历史编辑']]) {
        if (mode !== 'edits' || value.ledger) control(tabs, name, mode, () => select(mode));
      }
      select('edit'); draft.focus();
    } catch (exception) { meta.textContent = '读取失败'; draft.hidden = true; report(exception); }
  }
  function scan() {
    const targets = new Map();
    const main = route();
    let hasMainView = false;
    for (const view of document.querySelectorAll(views)) {
      if (view.dataset.testid === 'conversation-view' || view.dataset.cascadeId === main) hasMainView = true;
      if (!view.dataset.cascadeId || !visible(view)) continue;
      targets.set(view.dataset.cascadeId, view);
    }
    if (main && !hasMainView && !window.frameElement) targets.set(main, null);
    for (const [id, button] of buttons) {
      if (targets.has(id)) continue;
      button.remove(); buttons.delete(id);
      cards.get(id)?.remove(); cards.delete(id);
    }
    for (const [id, view] of targets) {
      let button = buttons.get(id);
      if (!button) {
        button = control(document.body, '摘要', 'summary');
        button.className = 'agy-summary-open'; button.dataset.scope = id;
        button.setAttribute('aria-label', '查看和编辑会话摘要'); buttons.set(id, button);
      }
      button.onclick = () => open(id, view);
      const rect = view?.getBoundingClientRect();
      button.style.top = (rect?.height ? Math.max(8, rect.top + 8) : 56) + 'px';
      button.style.right = (rect?.width ? Math.max(12, window.innerWidth - rect.right + 18) : 20) + 'px';
      renderNotice(id, button, rect);
    }
  }
  window.addEventListener('resize', scan);
  return { scan, setNotices(values) {
    notices = new Map((values || []).map(item => [item.scope, item]));
    for (const [id, at] of folded) if (notices.has(id) && notices.get(id).at !== at) folded.delete(id);
  }, dispose() {
    window.removeEventListener('resize', scan); close();
    for (const button of buttons.values()) button.remove();
    for (const card of cards.values()) card.remove();
  } };
}
