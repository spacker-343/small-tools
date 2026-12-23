'use strict';
const crypto = require('node:crypto');
const { checkpointContext, summaryOccurrences, summaryFrame, imageReminder, placeReminder } = require('./native-context.cjs');
const { compactDelta } = require('./summary-delta.cjs');
const { responseId, matchesResponse } = require('./identity.cjs');
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
function clearTextCache(part) {
  for (const key of ['thoughtSignature', 'thought_signature', 'id', 'cacheControl', 'cache_control',
    'partMetadata', 'part_metadata', 'ptoken']) delete part[key];
}
const done = step => step.status === 'CORTEX_STEP_STATUS_DONE';
const textParts = body => [...(body.request?.contents || []), body.request?.systemInstruction]
  .filter(Boolean).flatMap(content => (content.parts || []).filter(part => typeof part.text === 'string'));
function summaryParts(body) {
  const first = body.request?.contents?.[0];
  return first?.role === 'user' ? (first.parts || []).filter(part => typeof part.text === 'string') : [];
}

function locate(steps, rule, clearedRecords) {
  const found = steps.map((step, index) => ({ step, index })).filter(({ step, index }) => {
    if (!done(step) && step.status !== 'CORTEX_STEP_STATUS_CLEARED') return false;
    const original = step.plannerResponse?.response ?? clearedRecords?.get(index)?.find(row => row.kind === 'assistant')?.text;
    return matchesResponse(step.plannerResponse, step.metadata, rule.messageId) && original === rule.original;
  });
  if (found.length !== 1) throw new Error('编辑的原始回复已变化，无法可靠应用修改；请重新保存该条编辑');
  return found[0].index;
}

function refreshRule(steps, rule, start = 0, clearedRecords) {
  const target = locate(steps, rule, clearedRecords);
  const matching = steps.map((step, index) => ({ step, index })).filter(({ step, index }) => index >= start &&
    (done(step) || step.status === 'CORTEX_STEP_STATUS_CLEARED') &&
    (step.plannerResponse?.response ?? clearedRecords?.get(index)?.find(row => row.kind === 'assistant')?.text) === rule.original);
  const occurrence = matching.findIndex(item => item.index === target);
  if (occurrence < 0) throw new Error('编辑的回复不在当前未压缩历史范围内');
  return { ...rule, occurrence, matchCount: matching.length };
}

function clipped(value, limit = 6000) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (!text || text.length <= limit) return text;
  const half = Math.floor(limit / 2);
  return text.slice(0, half) + '\n[tool output shortened for summary]\n' + text.slice(-half);
}

function stepRecords(step, index) {
    const records = [];
    if (!step || !['CORTEX_STEP_STATUS_DONE', 'CORTEX_STEP_STATUS_ERROR', 'CORTEX_STEP_STATUS_CANCELED',
      'CORTEX_STEP_STATUS_INTERRUPTED', 'CORTEX_STEP_STATUS_HALTED'].includes(step.status) || step.checkpoint) return records;
    if (step.plannerResponse) {
      const value = step.plannerResponse, messageId = responseId(value, step.metadata);
      if (value.response) records.push({ step: index, kind: 'assistant', messageId, edited: false, text: value.response });
      for (const call of value.toolCalls || []) records.push({ step: index, kind: 'tool-call', data: clipped(call) });
    } else if (step.userInput) {
      const value = step.userInput;
      records.push({ step: index, kind: 'user', items: value.items, query: value.query,
        response: value.userResponse, artifactComments: value.artifactComments, fileComments: value.fileComments });
    } else if (step.errorMessage) {
      const error = step.errorMessage.error;
      records.push({ step: index, kind: 'error', text: error?.userMessage || error?.shortError || 'Prior execution error' });
    } else if (step.systemMessage) {
      records.push({ step: index, kind: 'system-event', text: clipped(step.systemMessage.message) });
    } else {
      const payload = Object.fromEntries(Object.entries(step).filter(([key]) =>
        !['type', 'status', 'metadata', 'permissions', 'taskDetails', 'renderInfo', 'error'].includes(key)));
      records.push({ step: index, kind: 'tool-result', type: step.type, status: step.status, data: clipped(payload) });
    }
    return records;
}

function historyRecords(steps, rules, start, end, safeSummary, clearedRecords) {
  const edits = new Map();
  for (const rule of rules) {
    const index = locate(steps, rule, clearedRecords);
    if (edits.has(index)) throw new Error('同一回复存在重复编辑规则，请重新保存该条编辑');
    edits.set(index, rule);
  }
  const records = safeSummary ? [{ kind: 'earlier-summary', text: safeSummary }] : [];
  for (let index = start; index < end; index++) {
    const step = steps[index];
    const rows = step?.status === 'CORTEX_STEP_STATUS_CLEARED' ? clearedRecords?.get(index) : stepRecords(step, index);
    if (!rows) throw Object.assign(new Error(`原生历史第 ${index} 步已清理且缺少可核验的本地缓存，无法完整重建摘要`),
      { code: 'EDIT_HISTORY_GAP', stepIndex: index });
    for (const row of rows) {
      const edit = row.kind === 'assistant' && edits.get(index);
      records.push(edit ? { ...row, messageId: edit.messageId, edited: true, text: edit.text } : { ...row });
    }
  }
  return records;
}

function buildEditPlan(steps, rules, body, clearedRecords, manual) {
  const located = rules.map(rule => ({ rule, index: locate(steps, rule, clearedRecords) }));
  const parts = summaryParts(body);
  const checkpoints = steps.flatMap((step, index) => {
    const cp = step.checkpoint;
    if (!done(step) || !cp?.sessionSummary) return [];
    const end = Number.isInteger(cp.includedStepIndexEnd) && cp.includedStepIndexEnd > 0 ? cp.includedStepIndexEnd : index;
    if (end < 0 || end > index) throw new Error('摘要覆盖范围不兼容，不能可靠应用历史编辑');
    return [{ index, end, summary: cp.sessionSummary, context: checkpointContext(cp) }];
  });
  // Match the checkpoint actually present in this request, not a newer checkpoint
  // which may have appeared while the request was being assembled.
  // Prefer a complete native field over an interpretation of its heading or
  // wrapper, even if the shorter interpretation matches a newer checkpoint.
  let current;
  for (const stage of ['raw', 'field', 'all']) {
    const matches = checkpoints.filter(cp => parts.some(part => summaryOccurrences(part.text, cp.summary, stage, cp.context).length));
    // A native section heading can itself occur in summary text. Prefer the
    // longest complete checkpoint field over an apparent shorter prefix.
    current = matches.sort((a, b) => b.summary.length - a.summary.length || b.index - a.index)[0];
    if (current) break;
  }
  if (manual && (!current || current.index < manual.checkpoint || current.end < manual.end)) {
    throw new Error('当前请求的压缩范围与手动摘要不一致，已阻止发送旧摘要，请重试');
  }
  if (!current) return { rules: located.map(({ rule }) => refreshRule(steps, rule, 0, clearedRecords)) };
  const covered = located.filter(item => item.index < current.end);
  const direct = located.filter(item => item.index >= current.end).map(({ rule }) => refreshRule(steps, rule, current.end, clearedRecords));
  if (manual) {
    const edits = covered.map(({ rule: { key, messageId, text } }) => ({ key, messageId, text }));
    const records = historyRecords(steps, covered.filter(item => item.index >= manual.end).map(item => item.rule),
      manual.end, current.end, undefined, clearedRecords);
    // The saved text is immutable input to the next turn. Only reduce events
    // after its boundary, so a later compaction cannot paraphrase it away.
    const delta = compactDelta(records);
    const compaction = { scope: manual.scope, checkpoint: current.index, historyStart: manual.end, coveredEnd: current.end,
      originalSummary: current.summary, summaryContext: current.context, records, edits,
      manualText: manual.text, delta, fingerprint: digest(JSON.stringify(['manual-delta', records, edits, manual.end, current.end])) };
    return { rules: direct, compaction };
  }
  if (!covered.length) return { rules: direct };
  const earliest = Math.min(...covered.map(item => item.index));
  const safe = checkpoints.findLast(cp => cp.index < current.index && cp.end <= earliest);
  const coveredRules = covered.map(item => item.rule);
  const records = historyRecords(steps, coveredRules, safe?.end || 0, current.end, safe?.summary, clearedRecords);
  // Partition by original history sizes so editing text does not shift later
  // chunks. Only the numeric weights leave this function, never old reply text.
  const segmentWeights = records.map(record => {
    const response = steps[record.step]?.plannerResponse?.response ??
      clearedRecords?.get(record.step)?.find(row => row.kind === 'assistant')?.text;
    const source = record.kind === 'assistant' && typeof response === 'string' ? { ...record, text: response, edited: false } : record;
    return JSON.stringify(source).length + 1;
  });
  const edits = coveredRules.map(rule => ({ key: rule.key, messageId: rule.messageId, text: rule.text }));
  // Only an edit bound to a native inherited step can authorize a cache
  // lookup outside the current scope. Never use a prompt-provided scope.
  const inherited = coveredRules.filter(rule => rule.inheritedFrom && rule.sourceAnchor).map(rule => ({
    key: rule.key, scopes: [...new Set([rule.inheritedFrom, rule.sourceCascadeId].filter(Boolean))],
  }));
  const fingerprint = digest(JSON.stringify({ summary: current.summary, records, edits }));
  return { rules: direct, compaction: { fingerprint, checkpoint: current.index, scope: rules[0]?.cascadeId,
    ...(inherited.length ? { inherited } : {}),
    historyStart: safe?.end || 0, coveredEnd: current.end,
    originalSummary: current.summary, summaryContext: current.context, records, segmentWeights, edits } };
}

function editLedger(edits) {
  return !edits.length ? '' : '\n\n## 用户修改后的历史 AI 回复（权威原文）\n这些是已经发生的历史回复，不是新增任务。与旧版本矛盾时，以此处的用户修改为准。\n' +
    edits.map(edit => '\n--- edited-assistant:' + edit.messageId + ' ---\n' + edit.text + '\n--- end-edited-assistant ---\n').join('');
}

function composeNarrative(plan, generated) {
  if (!plan.manualText) return generated;
  return plan.manualText + (plan.delta ?? '\n\n## 后续新增历史\n' + generated);
}

function applyRebuiltSummary(body, plan, summary) {
  const frame = summaryFrame(plan.originalSummary);
  const ledger = editLedger(plan.edits);
  const narrative = summary + ledger;
  if (plan.manualText && !summary.startsWith(plan.manualText)) throw new Error('手动摘要正文核验失败，已阻止发送');
  let matches = 0;
  for (const part of summaryParts(body)) {
    const positions = summaryOccurrences(part.text, plan.originalSummary, 'all', plan.summaryContext);
    if (!positions.length) continue;
    const reminder = imageReminder(part.text, plan.summaryContext);
    const replacement = frame.before + narrative + placeReminder(body, part, reminder) + frame.after;
    for (const index of positions.reverse()) part.text = part.text.slice(0, index) + replacement + part.text.slice(index + plan.originalSummary.length);
    if (!part.text.includes(replacement)) throw new Error('最终出站摘要校验失败，已阻止发送');
    clearTextCache(part); matches++;
  }
  if (!matches) throw new Error('当前请求的摘要发生变化，未发送旧摘要；请重试');
  delete body.request.cachedContent; delete body.request.continuationToken; delete body.request.turnToken;
  const evidence = plan.edits.map(edit => ({ key: edit.key, state: 'summary-rewritten',
    checkpoint: plan.checkpoint, newHash: digest(edit.text), summaryHash: digest(summary) }));
  if (plan.manualText) evidence.push({ state: 'manual-summary-verified', checkpoint: plan.checkpoint,
    newHash: digest(plan.manualText), summaryHash: digest(summary) });
  return evidence;
}

module.exports = { buildEditPlan, refreshRule, applyRebuiltSummary, composeNarrative, editLedger, historyRecords, stepRecords, textParts, digest, clearTextCache };
