export function installToolLogPanel({ window, document, bridge }) {
  let active = true, overlay, opener, generation = 0, selectedKey, currentScope, busy = false;
  const toolbars = new Map();
  const style = document.createElement('style');
  style.textContent = `.agy-tools-toolbar{display:flex;justify-content:flex-end;position:sticky;top:0;z-index:10;pointer-events:none}.agy-tools-toolbar button{pointer-events:auto;background:#20242a;color:inherit;border:1px solid #7778;border-radius:6px;padding:5px 9px;cursor:pointer}.agy-tools-overlay{position:fixed;inset:0;z-index:2147483647;background:#0009;display:flex;align-items:center;justify-content:center;padding:20px;box-sizing:border-box}.agy-tools-panel{box-sizing:border-box;width:100%;max-width:1080px;max-height:90vh;overflow:auto;background:#1c1e22;color:#eee;border:1px solid #777;border-radius:12px;padding:18px;font:13px/1.6 sans-serif}.agy-tools-panel h2{font-size:18px;margin:0 0 8px}.agy-tools-panel p{white-space:pre-wrap}.agy-tools-panel button{background:#292f38;color:inherit;border:1px solid #7778;border-radius:5px;padding:6px 10px;margin:3px 8px 3px 0;cursor:pointer}.agy-tools-panel button:disabled{opacity:.5;cursor:default}.agy-tools-panel button[aria-pressed=true]{border-color:#8ab4f8}.agy-tools-list{max-height:180px;overflow:auto;border-top:1px solid #7776;border-bottom:1px solid #7776;padding:8px 0;margin:10px 0}.agy-tools-columns{display:grid;grid-template-columns:1fr 1fr;gap:12px}.agy-tools-columns label{min-width:0}.agy-tools-panel textarea{box-sizing:border-box;width:100%;height:260px;resize:vertical;background:#101216;color:#eee;border:1px solid #666;border-radius:6px;padding:10px;font:12px/1.5 monospace}.agy-tools-error{color:#ffb4ab}@media(max-width:700px){.agy-tools-columns{grid-template-columns:1fr}.agy-tools-panel textarea{height:180px}}`;
  document.head.append(style);
  const make = (tag, text, className) => {
    const node = document.createElement(tag); if (text !== undefined) node.textContent = text;
    if (className) node.className = className; return node;
  };
  function close() {
    generation++; overlay?.remove(); overlay = undefined; busy = false;
    if (opener?.isConnected) opener.focus();
  }
  function showError(error) {
    const node = overlay?.querySelector('.agy-tools-error');
    if (node) node.textContent = String(error.message || error).replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '');
  }
  async function invoke(action) {
    if (!overlay || busy) return;
    const ticket = ++generation; busy = true;
    for (const button of overlay.querySelectorAll('button')) if (!button.dataset.close) button.disabled = true;
    try {
      const result = await bridge.invoke(action);
      if (active && overlay && ticket === generation) render(result);
    } catch (error) { if (ticket === generation) showError(error); }
    finally {
      if (ticket === generation) {
        busy = false;
        for (const button of overlay?.querySelectorAll('button') || []) button.disabled = button.dataset.disabled === '1';
      }
    }
  }
  function render(data) {
    if (!overlay) return;
    const panel = make('section', undefined, 'agy-tools-panel'); panel.tabIndex = -1;
    panel.setAttribute('role', 'dialog'); panel.setAttribute('aria-modal', 'true'); panel.setAttribute('aria-label', '工具日志整理');
    const heading = make('h2', '工具日志整理');
    const explanation = make('p', '仅无损压缩重复命令日志，独特内容、执行状态、错误和警告均保留。设置影响下一次请求；恢复原文不会回滚文件或已执行的命令。');
    const error = make('p', data.error || '', 'agy-tools-error'); error.setAttribute('role', 'alert');
    const refresh = make('button', '刷新预览'); refresh.onclick = () => void invoke({ action: 'tool-log-list', cascadeId: currentScope });
    const restore = make('button', '全部恢复原文'); restore.disabled = !data.selected; restore.dataset.disabled = data.selected ? '0' : '1';
    restore.onclick = () => void invoke({ action: 'tool-log-restore', cascadeId: currentScope });
    const dismiss = make('button', '关闭'); dismiss.dataset.close = '1'; dismiss.onclick = close;
    panel.append(heading, explanation, refresh, restore, dismiss, error);
    const items = data.items || [];
    if (!items.length) panel.append(make('p', '尚未捕获可压缩的重复命令日志。下一次会话请求会刷新列表；普通输出保持原样。'));
    else {
      const list = make('div', undefined, 'agy-tools-list');
      if (!items.some(item => item.key === selectedKey)) selectedKey = items[0].key;
      for (const [index, item] of items.entries()) {
        const label = item.name === 'run_command' ? '命令输出' : item.name === 'command_status' ? '命令状态' : '后台任务输出';
        const button = make('button', `${index + 1}. ${label} · 可节省 ${Math.round((1 - item.after / item.before) * 100)}%${item.enabled ? ' · 已压缩' : ''}`);
        button.setAttribute('aria-pressed', String(selectedKey === item.key));
        button.onclick = () => { selectedKey = item.key; render(data); };
        list.append(button);
      }
      panel.append(list);
      const selected = items.find(item => item.key === selectedKey);
      panel.append(make('p', `同样输出出现 ${selected.occurrences} 次，设置会一起应用。${selected.laterExecution ? '后面还有同参数执行；较早的执行事实仍保留。' : ''}`));
      const columns = make('div', undefined, 'agy-tools-columns');
      for (const [label, preview] of [['原始工具输出', selected.original], ['无损压缩预览', selected.compact]]) {
        const field = make('label', label + (preview.truncated ? '（仅预览首尾）' : ''));
        const textarea = make('textarea'); textarea.readOnly = true; textarea.value = preview.text; textarea.setAttribute('aria-label', label);
        field.append(textarea); columns.append(field);
      }
      const apply = make('button', selected.enabled ? '恢复这项原文' : '应用这项压缩'); apply.disabled = !!data.error; apply.dataset.disabled = data.error ? '1' : '0';
      apply.onclick = () => void invoke({ action: 'tool-log-set', request: { cascadeId: currentScope, key: selected.key, enabled: !selected.enabled } });
      panel.append(columns, apply);
    }
    overlay.replaceChildren(panel);
    if (!overlay.contains(document.activeElement)) panel.querySelector('button')?.focus();
  }
  function open(scope, button) {
    close(); opener = button; currentScope = scope; selectedKey = undefined;
    overlay = make('div', undefined, 'agy-tools-overlay');
    overlay.addEventListener('click', event => { if (event.target === overlay) close(); });
    document.body.append(overlay); render({ items: [], selected: 0 });
    overlay.querySelector('button').focus();
    void invoke({ action: 'tool-log-list', cascadeId: scope });
  }
  const keyboard = event => {
    if (!overlay) return;
    if (event.key === 'Escape') { event.preventDefault(); close(); }
    else if (event.key === 'Tab') {
      const focusable = [...overlay.querySelectorAll('button:not(:disabled),textarea')];
      const first = focusable[0], last = focusable.at(-1);
      if (!overlay.contains(document.activeElement)) { event.preventDefault(); first?.focus(); }
      else if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    }
  };
  document.addEventListener('keydown', keyboard);
  return {
    scan() {
      if (!active) return;
      const views = [...document.querySelectorAll('[data-testid="conversation-view"][data-cascade-id], [data-testid="subagent-tab-conversation"][data-cascade-id], [data-testid="side-question-tab-conversation"][data-cascade-id]')];
      const route = /^\/c\/([0-9a-f-]{36})/.exec(window.location.pathname)?.[1];
      if (route && !views.some(view => view.dataset.cascadeId === route)) views.unshift(document.body);
      const current = new Set(), visibleScopes = new Set();
      for (const view of views) {
        const scope = view === document.body ? route : view.dataset.cascadeId;
        let visible = !!scope;
        for (let ancestor = view; ancestor && visible; ancestor = ancestor.parentElement) {
          const css = window.getComputedStyle(ancestor);
          if (ancestor.hidden || ancestor.getAttribute('aria-hidden') === 'true' || css.display === 'none' || css.visibility === 'hidden') visible = false;
        }
        if (!visible) continue;
        visibleScopes.add(scope);
        current.add(view);
        let toolbar = toolbars.get(view);
        if (toolbar?.dataset.scope !== scope) { toolbar?.remove(); toolbar = undefined; }
        if (!toolbar?.isConnected) {
          toolbar = make('div', undefined, 'agy-tools-toolbar'); toolbar.dataset.scope = scope;
          const button = make('button', '整理工具日志'); button.type = 'button';
          button.onclick = event => { event.stopPropagation(); open(scope, button); };
          toolbar.append(button); view.prepend(toolbar); toolbars.set(view, toolbar);
        }
      }
      for (const [view, toolbar] of toolbars) if (!current.has(view)) { toolbar.remove(); toolbars.delete(view); }
      if (overlay && !visibleScopes.has(currentScope)) close();
    },
    dispose() {
      active = false; close(); style.remove(); document.removeEventListener('keydown', keyboard);
      for (const toolbar of toolbars.values()) toolbar.remove(); toolbars.clear();
    },
  };
}
