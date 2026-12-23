'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { finishCode } = require('./summary-response.cjs');

// Never pass provider messages, prompts, or the raw receipt to the alert UI.
const blockReasons = new Set(['SAFETY', 'OTHER', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'IMAGE_SAFETY', 'MODEL_ARMOR']);
const networkCodes = new Set(['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ECONNREFUSED', 'EAI_AGAIN',
  'EDIT_SUMMARY_IDLE_TIMEOUT', 'EDIT_SUMMARY_DEADLINE', 'EDIT_SUMMARY_RESPONSE_ABORTED']);
const terminal = new Set(['blocked', 'upstream-error', 'client-cancelled', 'forwarded']);
function receiptScope(entry) {
  const scope = entry?.scope || entry?.summary?.scope;
  return entry?.summary?.scope && entry.summary.scope !== scope ? undefined : scope;
}
function requestNotice(entry) {
  const { at, summary } = entry;
  const scope = receiptScope(entry);
  const node = summary?.node;
  const reason = node?.response?.finishReason;
  // Older receipts grouped every non-STOP event under REJECTED. Use the
  // recorded finish reason as the summary engine does when restoring caches.
  const failure = node?.code === 'EDIT_SUMMARY_REJECTED' && node.response ? finishCode(reason) : node?.code;
  const block = node?.response?.blockReason;
  const notice = (title, detail, code) => ({ scope, at, title, detail, code,
    ...(Number.isSafeInteger(summary?.checkpoint) && summary.checkpoint >= 0 && { checkpoint: summary.checkpoint }),
    ...(typeof summary?.model === 'string' && /^[a-z0-9._-]{1,80}$/i.test(summary.model) && { model: summary.model }) });
  const unsent = '本轮主请求未发送。';
  if (entry.state === 'upstream-error') {
    return notice('模型服务连接中断', entry.phase === 'streaming' ? '回复可能不完整。请先检查已执行的操作。' :
      '尚未收到响应头。请检查网络，并确认任务进度。', networkCodes.has(entry.code) ? entry.code : 'UPSTREAM_ERROR');
  }
  if (entry.state === 'forwarded' && Number.isInteger(entry.status) && entry.status >= 400 && entry.status < 600)
    return notice('模型服务返回错误', entry.status === 429 ? '请求受到限流，请稍后再试。' : '请求已发出，服务未正常处理。', 'HTTP ' + entry.status);
  if (entry.state !== 'blocked') return null;
  if (entry.code === 'EDIT_HISTORY_GAP' && Number.isSafeInteger(entry.stepIndex) && entry.stepIndex >= 0)
    return notice('Edit 无法核验第 ' + entry.stepIndex + ' 步', 'AGY 已清理这一步，本地缓存不足以还原。' + unsent, entry.code);
  if (!summary) return notice('Edit 未能核对请求', '请检查最近的编辑。' + unsent, 'EDIT_BLOCKED');
  if (failure === 'EDIT_SUMMARY_REJECTED') {
    if (reason === 'PROMPT_BLOCKED') {
      const known = blockReasons.has(block);
      const why = !known || block === 'OTHER' ? '服务未说明具体原因。' : '摘要输入触发了内容过滤。';
      return notice('摘要模型拒绝了输入', why + unsent, 'PROMPT_BLOCKED' + (known ? ' / ' + block : ''));
    }
    if (reason === 'SAFETY') return notice('摘要生成被安全过滤中止', '模型在生成摘要时停止。' + unsent, 'SAFETY');
    return notice('摘要模型拒绝了请求', '无法完成历史摘要。' + unsent, reason || failure);
  }
  if (networkCodes.has(failure)) return notice('摘要服务连接异常', '请检查网络后重试。' + unsent, failure);
  if (failure === 'EDIT_SUMMARY_TRUNCATED') return notice('摘要生成被截断', '模型未返回完整摘要。' + unsent,
    ['MAX_TOKENS', 'CONTINUATION'].includes(reason) ? reason : failure);
  if (failure === 'EDIT_SUMMARY_MALFORMED_CALL') return notice('摘要响应格式错误', unsent, 'MALFORMED_FUNCTION_CALL');
  if (Number.isInteger(node?.statusCode) && node.statusCode >= 400 && node.statusCode < 600)
    return notice('摘要服务返回错误', unsent, 'HTTP ' + node.statusCode);
  return notice('摘要重建失败', '没有可用的完整摘要。' + unsent, 'SUMMARY_FAILED');
}

// Bounded diagnostic history: a success in another conversation cannot erase
// the evidence for the failed request. No prompts or request headers belong here.
function createReceipts(directory, maxEntries = 128) {
  const file = path.join(directory, 'forward-history.json');
  let entries = [];
  try {
    if (fs.statSync(file).size <= 2 * 1024 * 1024) entries = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {}
  if (!Array.isArray(entries)) entries = [];
  // A protected failure can outlive the newer success in the bounded log.
  // Retire its UI notice without removing the rejection evidence.
  const latest = new Map();
  function observe(entry) {
    const scope = receiptScope(entry);
    if (!scope || !terminal.has(entry.state)) return;
    const previous = latest.get(scope);
    if (previous) previous.noticeClosed = true;
    latest.delete(scope);
    if (!entry.noticeClosed && requestNotice(entry)) latest.set(scope, entry);
    if (latest.size > maxEntries) latest.delete(latest.keys().next().value);
  }
  entries.forEach(observe);
  function record(value) {
    if (value.state === 'summary-building' && !value.recovery) return;
    const entry = { state: value.state, at: value.at, scope: value.scope,
      phase: value.phase, code: value.code, stepIndex: value.stepIndex, elapsedMs: value.elapsedMs, delivery: value.delivery,
      status: value.status, error: value.error?.slice(0, 300), summary: value.summary, recovery: value.recovery,
      checkpoint: value.checkpoint, cacheHits: value.cacheHits, recoveries: value.recoveries,
      evidence: value.evidence?.map(item => ({ key: item.key, state: item.state, cached: item.cached, checkpoint: item.checkpoint,
        ...(item.summarySourceModel ? { summarySourceModel: item.summarySourceModel } : {}),
        summaryHash: item.summaryHash, newHash: item.newHash,
        payloadHash: item.payloadHash, replaced: item.replaced, summaryReplaced: item.summaryReplaced, inactive: item.inactive })) };
    observe(entry);
    entries.push(entry);
    const failures = new Map();
    for (const item of entries) {
      const scope = receiptScope(item);
      if (scope && ['blocked', 'upstream-error'].includes(item.state)) failures.set(scope, item);
    }
    const protectedFailures = new Set([...failures.values()].slice(-Math.min(32, maxEntries)));
    while (entries.length > maxEntries || Buffer.byteLength(JSON.stringify(entries)) > 2 * 1024 * 1024) {
      const remove = entries.findIndex(item => !protectedFailures.has(item));
      entries.splice(remove < 0 ? 0 : remove, 1);
    }
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(file + '.tmp', JSON.stringify(entries), { mode: 0o600 }); fs.renameSync(file + '.tmp', file);
  }
  record.noticesFor = scopes => {
    const now = Date.now(), notices = [];
    for (const scope of scopes) {
      const entry = latest.get(scope);
      if (entry && Number.isSafeInteger(entry.at) && entry.at <= now && now - entry.at < 3600000)
        notices.push(requestNotice(entry));
    }
    return notices;
  };
  return record;
}
module.exports = { createReceipts };
