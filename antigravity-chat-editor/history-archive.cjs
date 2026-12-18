'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { stepRecords, digest } = require('./history.cjs');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const terminal = new Set(['DONE', 'ERROR', 'CANCELED', 'INTERRUPTED', 'HALTED'].map(value => 'CORTEX_STEP_STATUS_' + value));

function anchor(step) {
  const metadata = step?.metadata, source = metadata?.sourceTrajectoryStepInfo;
  const sourceIndex = source?.stepIndex ?? 0; // Protobuf JSON omits scalar zero.
  if (!UUID.test(source?.cascadeId || '') || !UUID.test(source?.trajectoryId || '') ||
      !Number.isInteger(sourceIndex) || sourceIndex < 0 || !metadata.createdAt) return null;
  // Retention changes tool types to GENERIC and removes their payloads. These
  // native source coordinates and creation/content identities survive it.
  return digest(JSON.stringify([source.cascadeId, source.trajectoryId, sourceIndex,
    source.metadataIndex ?? null, metadata.createdAt, metadata.modelApiContentId ?? null]));
}

function createHistoryArchive(directory, maxBytes = 32 * 1024 * 1024) {
  function readSource(scope) {
    if (!UUID.test(scope || '')) throw new Error('无效历史来源');
    const file = path.join(directory, scope + '.json');
    if (!fs.existsSync(file)) return null;
    if (fs.statSync(file).size > maxBytes) throw new Error('本地历史缓存超过容量限制');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data.version !== 1 || data.scope !== scope || !data.entries) throw new Error('本地历史来源不兼容');
    return data;
  }
  return {
    origin(rule) {
      const saved = readSource(rule.cascadeId);
      const origin = saved?.ruleOrigins?.[rule.key];
      if (origin?.signature === digest(JSON.stringify([rule.cascadeId, rule.messageId, rule.original])) && origin.anchor) return origin;
      const entry = saved?.entries[rule.index];
      if (entry?.anchor && entry.hash === digest(JSON.stringify(entry.records)) &&
          entry.records.some(row => row.kind === 'assistant' && row.messageId === rule.messageId && row.text === rule.original)) {
        return { anchor: entry.anchor, index: rule.index };
      }
      return null;
    },
    bindRule(scope, steps, rule) {
      this.partitionRules(scope, steps, [rule]);
      const saved = JSON.parse(fs.readFileSync(path.join(directory, scope + '.json'), 'utf8'));
      const origin = saved.ruleOrigins?.[rule.key];
      const signature = digest(JSON.stringify([scope, rule.messageId, rule.original]));
      if (origin?.signature !== signature || !origin.anchor || !origin.trajectoryId || origin.detached ||
          anchor(steps[origin.index] || {}) !== origin.anchor) {
        throw new Error('缺少可核验的原生消息来源，未保存编辑；请重新打开该会话');
      }
    },
    partitionRules(scope, steps, rules) {
      if (!UUID.test(scope || '')) throw new Error('无效历史缓存会话');
      const file = path.join(directory, scope + '.json');
      let saved;
      if (fs.existsSync(file) && fs.statSync(file).size <= maxBytes) saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      const origins = saved?.ruleOrigins || {};
      let changed = false;
      const active = [], inactive = [];
      const { matchesResponse } = require('./identity.cjs');
      for (const rule of rules) {
        const found = steps.map((step, index) => ({ step, index })).filter(({ step }) => matchesResponse(step.plannerResponse, step.metadata, rule.messageId));
        const signature = digest(JSON.stringify([scope, rule.messageId, rule.original]));
        if (found.length) {
          const bound = origins[rule.key];
          if (found.length === 1 && ((bound?.signature === signature && bound.anchor &&
              anchor(found[0].step) !== bound.anchor) || (rule.sourceAnchor && anchor(found[0].step) !== rule.sourceAnchor))) {
            throw new Error('编辑绑定的原生消息来源存在冲突或无法核验，已阻止应用修改');
          }
          if (found.length === 1 && found[0].step.plannerResponse?.response === rule.original) {
            const step = found[0].step, source = step.metadata?.sourceTrajectoryStepInfo;
            if (anchor(step) && source?.trajectoryId) {
              const origin = { signature, anchor: anchor(step), trajectoryId: source.trajectoryId, index: found[0].index };
              if (JSON.stringify(origins[rule.key]) !== JSON.stringify(origin)) { origins[rule.key] = origin; changed = true; }
            }
          }
          active.push(rule); continue;
        }
        // A fully read native trajectory may have been rewound. Only archive
        // witnesses beyond its current end can retire a rule for this request;
        // missing/changed replies inside the live range still fail closed.
        const witnesses = saved?.version === 1 && saved.scope === scope ? Object.entries(saved.entries || {}).filter(([index, entry]) =>
          Number.isInteger(Number(index)) && Number(index) >= 0 && Array.isArray(entry.records) && entry.hash === digest(JSON.stringify(entry.records)) &&
          entry.records.some(row => row.kind === 'assistant' && row.messageId === rule.messageId && row.text === rule.original))
          : [];
        const origin = origins[rule.key];
        if (origin?.signature === signature && witnesses.length <= 1 && steps.length > 0) {
          const current = steps[origin.index], source = current?.metadata?.sourceTrajectoryStepInfo;
          if (origin.detached || (!current && steps.length > 0) ||
              (source?.trajectoryId && source.trajectoryId !== origin.trajectoryId)) {
            inactive.push(rule); continue;
          }
        }
        if (witnesses.length === 1 && Number(witnesses[0][0]) >= steps.length && steps.length > 0) {
          inactive.push(rule);
          origins[rule.key] = { signature, detached: true, index: Number(witnesses[0][0]) }; changed = true;
        }
        else active.push(rule);
      }
      if (changed && saved) {
        const data = JSON.stringify({ ...saved, ruleOrigins: origins });
        if (Buffer.byteLength(data) > maxBytes) throw new Error('本地历史缓存超过容量限制');
        fs.writeFileSync(file + '.tmp', data, { mode: 0o600 }); fs.renameSync(file + '.tmp', file);
      }
      return { active, inactive };
    },
    capture(scope, steps, parents = []) {
      if (!UUID.test(scope || '')) throw new Error('无效历史缓存会话');
      const file = path.join(directory, scope + '.json');
      let previous = '', entries = {}, ruleOrigins = {};
      if (fs.existsSync(file)) {
        if (fs.statSync(file).size > maxBytes) throw new Error('本地历史缓存超过容量限制');
        previous = fs.readFileSync(file, 'utf8');
        const saved = JSON.parse(previous);
        if (saved.version !== 1 || saved.scope !== scope || !saved.entries || typeof saved.entries !== 'object' || Array.isArray(saved.entries)) throw new Error('本地历史缓存格式不兼容');
        entries = saved.entries;
        ruleOrigins = saved.ruleOrigins || {};
      }
      // A transient partial/native snapshot must not erase the only full copy.
      // Retained entries are usable only after matching the current anchor.
      const next = { ...entries }, cleared = new Map(), sources = new Map();
      for (const [index, step] of steps.entries()) {
        const identity = anchor(step);
        if (!identity) continue;
        if (step.status === 'CORTEX_STEP_STATUS_CLEARED') {
          let stored = entries[index];
          // A new branch may already contain CLEARED steps. Only transfer
          // records whose immutable native origin is identical in both views.
          if (stored?.anchor !== identity) {
            for (const parent of parents) {
              if (index > parent.end) continue;
              if (!sources.has(parent.scope)) sources.set(parent.scope, readSource(parent.scope)?.entries);
              const candidate = sources.get(parent.scope)?.[index];
              if (candidate?.anchor === identity) { stored = candidate; break; }
            }
          }
          if (!stored || stored.anchor !== identity || !Array.isArray(stored.records) ||
              stored.hash !== digest(JSON.stringify(stored.records)) ||
              stored.records.some(row => !row || row.step !== index || typeof row.kind !== 'string')) continue;
          const text = step.plannerResponse?.response;
          if (typeof text === 'string' && text !== stored.records.find(row => row.kind === 'assistant')?.text) continue;
          next[index] = stored; cleared.set(index, stored.records);
        } else if (terminal.has(step.status)) {
          const records = stepRecords(step, index);
          next[index] = { anchor: identity, records, hash: digest(JSON.stringify(records)) };
        }
      }
      const data = JSON.stringify({ version: 1, scope, entries: next, ruleOrigins });
      if (Buffer.byteLength(data) > maxBytes) throw new Error('本地历史缓存超过容量限制，已保留上一份缓存');
      if (data !== previous) {
        fs.mkdirSync(directory, { recursive: true });
        fs.writeFileSync(file + '.tmp', data, { mode: 0o600 }); fs.renameSync(file + '.tmp', file);
      }
      return cleared;
    },
  };
}

module.exports = { createHistoryArchive, anchor };
