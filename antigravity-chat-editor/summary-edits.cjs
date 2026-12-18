'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { readLineage } = require('./branches.cjs');
const { anchor } = require('./history-archive.cjs');
const { digest, composeNarrative, editLedger } = require('./history.cjs');
const { summaryFrame } = require('./native-context.cjs');

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const hash = value => digest(JSON.stringify(value));

// Keep the save timeline, including restores. A branch can first be opened
// after its parent was edited again. Never borrow by title or summary text.
function createSummaryEdits(directory, lineage = readLineage) {
  const folder = path.join(directory, 'summary-edits');
  const timelines = new Map(), parents = new Map();
  const file = scope => path.join(folder, scope + '.json');
  function load(scope) {
    if (!UUID.test(scope)) throw new Error('摘要会话标识无效');
    if (timelines.has(scope)) return timelines.get(scope);
    const data = fs.existsSync(file(scope)) ? JSON.parse(fs.readFileSync(file(scope), 'utf8')) : [];
    if (!Array.isArray(data) || data.some(({ signature, ...row }) =>
      row.scope !== scope || signature !== hash(row))) throw new Error('手动摘要存档校验失败');
    timelines.set(scope, data);
    return data;
  }
  async function prepare(scope) {
    if (!fs.existsSync(folder) || parents.has(scope)) return;
    const chain = await lineage(directory, scope);
    if (chain === null) {
      if (load(scope).length) return;
      throw new Error('摘要分支来源尚未就绪，请重试');
    }
    parents.set(scope, chain);
  }
  function candidates(scope) {
    if (!scope || !fs.existsSync(folder)) return [];
    const values = [];
    for (const parent of parents.get(scope) || []) {
      for (const row of load(parent.scope)) {
        if (row.checkpoint > parent.end || row.atUs > parent.atUs) continue;
        if (row.atUs === parent.atUs) throw new Error('无法确定分叉与摘要修改的顺序');
        values.push(row);
      }
    }
    return values.concat(load(scope));
  }
  function current(scope, steps) {
    for (const row of candidates(scope).reverse()) {
      const step = steps[row.checkpoint];
      if (!step) continue; // Rewind to before the saved checkpoint.
      if (anchor(step) !== row.anchor) {
        const trajectory = step.metadata?.sourceTrajectoryStepInfo?.trajectoryId;
        if (trajectory && trajectory !== row.trajectory) continue;
        throw new Error('手动摘要的原生来源发生变化，已停止发送');
      }
      const raw = step.checkpoint?.sessionSummary;
      if (raw ? digest(raw) !== row.nativeHash : step.status !== 'CORTEX_STEP_STATUS_CLEARED') {
        throw new Error('原生摘要发生变化，请核对该会话');
      }
      return row.text === null ? null : { ...row, scope };
    }
    return null;
  }
  function save(scope, steps, checkpoint, text) {
    if (text !== null && (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 256 * 1024 ||
        /<\/?(?:CONTEXT_SUMMARY|summary)>/i.test(text))) throw new Error('请输入非空摘要正文，勿包含摘要边界标签，最大 256 KiB');
    const step = steps[checkpoint], source = step?.metadata?.sourceTrajectoryStepInfo, id = step && anchor(step);
    if (!id || !step.checkpoint?.sessionSummary || step.status !== 'CORTEX_STEP_STATUS_DONE') throw new Error('压缩点来源不完整，未保存');
    const history = load(scope);
    const atUs = Math.max(Math.floor((performance.timeOrigin + performance.now()) * 1000), (history.at(-1)?.atUs || 0) + 1);
    const row = { scope, checkpoint, end: step.checkpoint.includedStepIndexEnd || checkpoint,
      anchor: id, trajectory: source.trajectoryId, nativeHash: digest(step.checkpoint.sessionSummary), atUs, text };
    const next = [...history, { ...row, signature: hash(row) }];
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(file(scope) + '.tmp', JSON.stringify(next), { mode: 0o600 });
    fs.renameSync(file(scope) + '.tmp', file(scope));
    timelines.set(scope, next);
  }
  return { prepare, current, save,
    has: scope => scope ? !!candidates(scope).length : fs.existsSync(folder),
    revision: scope => candidates(scope).at(-1)?.signature || '' };
}

function summaryView(scope, steps, index, plan, engine) {
  const step = steps[index], native = step.checkpoint.sessionSummary;
  const cp = plan.compaction;
  const cached = cp && (cp.manualText && cp.delta !== null ? '' : engine.preview(cp));
  const pending = !!cp && cached == null;
  const text = !cp ? summaryFrame(native).text : pending ? cp.manualText || '' : composeNarrative(cp, cached);
  const ledger = editLedger(cp?.edits || []);
  const revision = hash([scope, index, anchor(step), native, text, ledger, pending, !!cp?.manualText]);
  return { scope, index, native, text, ledger, pending, manual: !!cp?.manualText, revision };
}

module.exports = { createSummaryEdits, summaryView };
