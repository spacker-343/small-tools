'use strict';
const { app, ipcMain, webContents, webFrameMain } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const http = require('node:http');
const https = require('node:https');
const { createProxy } = require('./proxy.cjs');
const { buildEditPlan, refreshRule } = require('./history.cjs');
const { matchesResponse } = require('./identity.cjs');
const { createHistoryArchive, anchor } = require('./history-archive.cjs');
const { createBranches } = require('./branches.cjs');
const { createTrajectoryReader } = require('./trajectory.cjs');
const { selectCheckpointStep } = require('./compression.cjs');
const { createReceipts } = require('./receipts.cjs');
const { createSummaryEdits, summaryView } = require('./summary-edits.cjs');
const LOCAL = path.join(__dirname, '.local');
const EDITS = path.join(LOCAL, 'edits.json');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHANNEL = 'agy-chat-editor:invoke';
function isUpdateLocked() {
  const lockFile = process.env.AGY_UPDATE_GUARD_LOCK_FILE ||
    path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-update-guard', 'update_lock.json');
  try { return fs.existsSync(lockFile) && JSON.parse(fs.readFileSync(lockFile, 'utf8'))?.locked === true; } catch { return false; }
}
function atomicJSON(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = file + '.tmp'; fs.writeFileSync(temporary, JSON.stringify(value, null, 2), { mode: 0o600 }); fs.renameSync(temporary, file);
}
function start(languageServer) {
  // Native startup must work even when the local edit history is unreadable.
  if (fs.existsSync(path.join(LOCAL, 'native-only'))) return;
  if (globalThis.__agyChatEditorRuntime) throw new Error('请先卸载旧的运行时实例');
  let rules = fs.existsSync(EDITS) ? JSON.parse(fs.readFileSync(EDITS, 'utf8')) : [];
  if (!Array.isArray(rules)) throw new Error('编辑规则文件损坏');
  let lastSaveUs = 0;
  let relay, activation, activatedPid, upstream, saving = false, stopped = false;
  let last = { state: 'ready' }; const listeners = [];
  const recordReceipt = createReceipts(LOCAL);
  const historyArchive = createHistoryArchive(path.join(LOCAL, 'history-archive'));
  const branches = createBranches({ directory: LOCAL, archive: historyArchive, getSteps, localRules: () => rules });
  const summaries = createSummaryEdits(LOCAL);
  async function prepareScope(scope) {
    await branches.ensure(scope);
    await summaries.prepare(scope);
  }
  async function prepareEditPlan(scope, steps, active, body) {
    const manual = summaries.current(scope, steps);
    if (!active.length && !manual) return { rules: [], currentSteps: steps };
    const applicable = historyArchive.partitionRules(scope, steps, active);
    const cleared = historyArchive.capture(scope, steps);
    const build = () => buildEditPlan(steps, applicable.active, body, cleared, manual);
    let plan;
    try { plan = build(); }
    catch (error) {
      if (error.code !== 'EDIT_HISTORY_GAP') throw error;
      // One local lookup on a proven gap only. Keep just the native origin
      // metadata of INVALID steps. No model call or reconstruction of content.
      const recovered = await historyArchive.recoverInvalid(scope, steps, error.stepIndex, async (cascadeId, stepOffset) => {
        const result = await callService('GetCascadeTrajectorySteps',
          { cascadeId, stepOffset, disableRehydration: true }, AbortSignal.timeout(3000),
          step => {
            if (step?.status !== 'CORTEX_STEP_STATUS_INVALID' || !step.metadata) return null;
            const { createdAt, modelApiContentId, sourceTrajectoryStepInfo } = step.metadata;
            return { status: step.status, metadata: { createdAt, modelApiContentId, sourceTrajectoryStepInfo } };
          }
        ).catch(() => null);
        return result?.steps;
      });
      if (!recovered.has(error.stepIndex)) throw error;
      for (const [index, rows] of recovered) cleared.set(index, rows);
      plan = build();
    }
    plan.inactive = applicable.inactive.map(rule => ({ key: rule.key, state: 'outside-current-history' }));
    return { ...plan, currentSteps: steps };
  }
  function trusted(frame) {
    try { return new URL(frame.url).origin === new URL(languageServer.getLsBaseUrl()).origin; } catch { return false; }
  }
  const callService = (method, data, signal, selectStep) => new Promise((resolve, reject) => {
    const base = new URL(languageServer.getLsBaseUrl());
    if (!['127.0.0.1', '[::1]', 'localhost'].includes(base.hostname) || base.username || base.password ||
        !['http:', 'https:'].includes(base.protocol)) throw new Error('无效的本地会话服务地址');
    const transport = base.protocol === 'https:' ? https : http;
    const request = transport.request(base.origin + '/exa.language_server_pb.LanguageServerService/' + method,
      { method: 'POST', signal, rejectUnauthorized: false, headers: { 'content-type': 'application/json', 'connect-protocol-version': '1',
        'x-codeium-csrf-token': languageServer.getLsCsrfToken() } }, response => {
        const chunks = []; let bytes = 0, failed = false;
        const trajectory = method === 'GetCascadeTrajectorySteps' && response.statusCode === 200
          ? createTrajectoryReader({ selectStep }) : null;
        const fail = error => { if (!failed) { failed = true; reject(error); request.destroy(error); } };
        response.on('error', fail);
        response.on('aborted', () => fail(new Error('本地会话读取中断，请重试')));
        response.on('data', chunk => {
          if (failed) return;
          try {
            if (trajectory) trajectory.write(chunk);
            else {
              bytes += chunk.length;
              if (bytes > 32 * 1024 * 1024) throw new Error('本地接口响应过大');
              chunks.push(chunk);
            }
          } catch (error) { fail(error); }
        });
        response.on('end', () => {
          if (failed) return;
          try {
            const data = trajectory ? trajectory.finish() : JSON.parse(Buffer.concat(chunks).toString() || '{}');
            if (response.statusCode !== 200) throw new Error(data.message || `本地接口 HTTP ${response.statusCode}`);
            resolve(data);
          } catch (error) { reject(error); }
        });
      });
    request.setTimeout(20000, () => request.destroy(new Error('本地服务响应超时')));
    request.on('error', reject); request.end(JSON.stringify(data));
  });
  async function activate() {
    if (stopped) throw new Error('编辑器已停用');
    const handle = languageServer.getLsProcess();
    if (!handle?.pid || !languageServer.getLsPort()) throw new Error('本地会话服务尚未就绪');
    // A live process can have its Cloud Code endpoint reset during startup or
    // configuration refresh. PID equality alone does not prove relay routing.
    // Reassert the route on each save/list refresh while sharing concurrent calls.
    if (activation) return activation;
    activation = (async () => {
      const at = handle.spawnargs.indexOf('--cloud_code_endpoint');
      const original = at >= 0 ? handle.spawnargs[at + 1] : undefined;
      if (!original || new URL(original).protocol !== 'https:') throw new Error('无法确认原始模型服务地址');
      upstream = original;
      if (!relay) {
        relay = createProxy({ upstream, getRules: branches.effective, prepareScope,
          summaryRevision: summaries.revision, hasManual: summaries.has,
          summaryCacheFile: path.join(LOCAL, 'summary-cache.json'),
          summaryReceiptFile: path.join(LOCAL, 'forward-history.json'),
          loadCheckpointSteps: async cascadeId => {
            const result = await callService('GetCascadeTrajectorySteps',
              { cascadeId, stepOffset: 0, disableRehydration: true }, AbortSignal.timeout(3000), selectCheckpointStep);
            return result.steps;
          },
          getRulesForRequest: async (body, snapshot) => {
          const cascadeId = body.request?.labels?.cascade_id || /^agent\/([0-9a-f-]{36})\//i.exec(body.requestId || '')?.[1];
          const active = snapshot.filter(rule => rule.cascadeId === cascadeId);
          if (!cascadeId || (!active.length && !summaries.has(cascadeId))) return [];
          const currentSteps = await getSteps(cascadeId);
          return prepareEditPlan(cascadeId, currentSteps, active, body);
        }, onEvidence: value => {
          if (value.state === 'forwarded' && !value.evidence?.length &&
              (!value.scope || (value.status < 400 && !recordReceipt.noticesFor([value.scope]).length))) return;
          last = value;
          try { atomicJSON(path.join(LOCAL, 'last-forward.json'), value); recordReceipt(value); }
          catch (error) { console.error('Unable to write local editor receipt:', error.message); }
        } });
        await new Promise((resolve, reject) => { relay.once('error', reject); relay.listen(0, '127.0.0.1', resolve); });
      }
      await callService('SetCloudCodeURL', { url: `http://127.0.0.1:${relay.address().port}` });
      activatedPid = handle.pid;
    })().finally(() => { activation = undefined; });
    return activation;
  }
  async function getSteps(cascadeId) {
    const all = [];
    while (all.length < 100000) {
      const result = await callService('GetCascadeTrajectorySteps', { cascadeId, stepOffset: all.length });
      if (!result.steps?.length) return all;
      all.push(...result.steps);
    }
    throw new Error('会话过大，无法可靠定位回复');
  }
  async function save(input) {
    if (saving) throw new Error('上一条编辑正在保存');
    const cascadeId = input?.viewCascadeId || input?.cascadeId;
    if (!UUID.test(cascadeId || '') || !input.messageId || !Number.isInteger(input.index) || typeof input.original !== 'string' ||
        typeof input.text !== 'string' || !input.text.trim() || Buffer.byteLength(input.original) > 1024 * 1024 ||
        Buffer.byteLength(input.text) > 1024 * 1024) throw new Error('无效消息');
    saving = true;
    try {
      await activate(); await branches.ensure(cascadeId);
      const steps = await getSteps(cascadeId);
      const matches = steps.map((step, index) => ({ step, index })).filter(({ step }) =>
        matchesResponse(step.plannerResponse, step.metadata, input.messageId) && step.plannerResponse?.response === input.original);
      if (matches.length !== 1 || !['CORTEX_STEP_STATUS_DONE', 'CORTEX_STEP_STATUS_CLEARED'].includes(matches[0].step.status)) throw new Error('消息已变化或尚未完成，请重新打开编辑器');
      historyArchive.capture(cascadeId, steps);
      const target = matches[0].index;
      const segment = steps.slice(0, target).findLastIndex(step => step.checkpoint) + 1;
      const matching = steps.map((step, index) => ({ step, index })).filter(({ step, index }) => index >= segment && step.plannerResponse?.response === input.original);
      const existing = branches.effective().filter(item => item.cascadeId === cascadeId &&
        matchesResponse(matches[0].step.plannerResponse, matches[0].step.metadata, item.messageId));
      if (existing.length > 1) throw new Error('同一回复存在重复编辑规则，请先核对编辑记录');
      const messageId = existing[0]?.messageId || input.messageId;
      const key = cascadeId + '/' + messageId;
      const rule = { key, cascadeId, sourceCascadeId: steps[target].metadata?.sourceTrajectoryStepInfo?.cascadeId,
        sourceTrajectoryId: steps[target].metadata?.sourceTrajectoryStepInfo?.trajectoryId,
        sourceAnchor: anchor(steps[target]), messageId, index: target,
        original: input.original, text: input.text, occurrence: matching.findIndex(item => item.index === target),
        matchCount: matching.length };
      historyArchive.bindRule(cascadeId, steps, rule);
      const nowUs = Math.floor((performance.timeOrigin + performance.now()) * 1000);
      rule.savedAtUs = lastSaveUs = Math.max(nowUs, lastSaveUs + 1);
      rule.savedAt = Math.floor(rule.savedAtUs / 1000);
      const next = rules.filter(item => item.key !== key);
      if (input.text !== input.original) next.push(rule);
      else if (branches.inherited(cascadeId, key)) next.push({ ...rule, restored: true });
      if (fs.existsSync(EDITS)) {
        const backups = path.join(LOCAL, 'backups/edits'); fs.mkdirSync(backups, { recursive: true });
        fs.copyFileSync(EDITS, path.join(backups, rule.savedAtUs + '.json'), fs.constants.COPYFILE_EXCL);
      }
      atomicJSON(EDITS, next); rules = next; last = { state: 'saved', key, at: Date.now() };
      return { ok: true, rule: input.text === input.original ? null : rule, rules: branches.effective() };
    } finally { saving = false; }
  }
  async function editSummary(data) {
    const scope = data.scope;
    if (!UUID.test(scope || '')) throw new Error('无效摘要会话');
    const write = data.action !== 'summary-read';
    if (write && saving) throw new Error('上一条修改正在保存');
    if (write) saving = true;
    try {
      await activate(); await prepareScope(scope);
      const steps = await getSteps(scope);
      const index = steps.findLastIndex(step => step.status === 'CORTEX_STEP_STATUS_DONE' && step.checkpoint?.sessionSummary);
      if (index < 0) {
        if (write) throw new Error('会话已经回退，未保存');
        return { scope, empty: true };
      }
      const native = steps[index].checkpoint.sessionSummary;
      const body = { request: { contents: [{ role: 'user', parts: [{ text: '<CONTEXT_SUMMARY>' + native + '</CONTEXT_SUMMARY>' }] }] } };
      const active = branches.effective().filter(rule => rule.cascadeId === scope);
      const plan = await prepareEditPlan(scope, steps, active, body);
      const view = summaryView(scope, steps, index, plan, relay.editorSummaryEngine);
      if (!write) return view;
      if (view.revision !== data.revision) throw new Error('摘要或历史编辑已变化，请重新打开核对，草稿尚未保存');
      if (data.action === 'summary-save' && typeof data.text !== 'string') throw new Error('摘要正文无效');
      summaries.save(scope, steps, index, data.action === 'summary-reset' ? null : data.text);
      return { ok: true };
    } finally { if (write) saving = false; }
  }
  ipcMain.removeHandler(CHANNEL);
  ipcMain.handle(CHANNEL, async (event, data) => {
    if (!trusted(event.senderFrame) || !trusted(event.sender.mainFrame)) throw new Error('禁止在非 Antigravity 页面调用');
    if (data?.action === 'save') return save(data.request);
    if (['summary-read', 'summary-save', 'summary-reset'].includes(data?.action)) return editSummary(data);
    if (data?.action === 'list') {
      await activate();
      const scopes = new Set(Array.isArray(data.scopes) ? data.scopes.filter(id => UUID.test(id)) : []);
      const route = /^\/c\/([0-9a-f-]{36})/i.exec(new URL(event.senderFrame.url).pathname);
      if (route) scopes.add(route[1]);
      // One unavailable view must not suppress saved previews in another.
      await Promise.allSettled([...scopes].map(branches.ensure));
      // Child panels can show diagnostics without initiating lineage lookups.
      if (Array.isArray(data.noticeScopes)) for (const id of data.noticeScopes) if (UUID.test(id)) scopes.add(id);
      return { ok: true, rules: branches.effective(), last, notices: recordReceipt.noticesFor(scopes), updateLocked: isUpdateLocked() };
    }
    if (data?.action === 'status') return { ok: true, state: 'live', last, updateLocked: isUpdateLocked(), active: !!relay && activatedPid === languageServer.getLsProcess()?.pid };
    throw new Error('未知编辑器操作');
  });
  const script = () => fs.readFileSync(path.join(__dirname, 'renderer.js'), 'utf8');
  const attach = contents => {
    const inject = () => {
      if (trusted(contents.mainFrame)) {
        void activate().catch(error => { last = { state: 'error', error: error.message }; }); contents.executeJavaScript(script()).catch(console.error);
      }
    };
    const child = (_event, isMain, processId, routingId) => {
      if (isMain) return; const frame = webFrameMain.fromId(processId, routingId);
      if (frame && trusted(frame) && trusted(contents.mainFrame)) frame.executeJavaScript(script()).catch(console.error);
    };
    contents.on('did-finish-load', inject); contents.on('did-frame-finish-load', child);
    listeners.push(() => { if (!contents.isDestroyed()) { contents.off('did-finish-load', inject); contents.off('did-frame-finish-load', child); } });
    if (!contents.isLoading()) inject();
  };
  const created = (_event, contents) => attach(contents); app.on('web-contents-created', created);
  for (const contents of webContents.getAllWebContents()) attach(contents);
  const runtime = { activate, save, getRules: branches.effective, getLast: () => last,
    async dispose() {
      stopped = true; app.off('web-contents-created', created); listeners.forEach(remove => remove()); ipcMain.removeHandler(CHANNEL);
      if (relay) { await callService('SetCloudCodeURL', { url: upstream }); relay.close(); }
      delete globalThis.__agyChatEditorRuntime;
    },
  };
  globalThis.__agyChatEditorRuntime = runtime; return runtime;
}
module.exports = { start, refreshRule };
