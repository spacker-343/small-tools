'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { anchor } = require('./history-archive.cjs');
const { matchesResponse } = require('./identity.cjs');
const { digest } = require('./history.cjs');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const run = promisify(execFile);

async function readLineage(directory, scope) {
  const config = path.join(directory, 'config.json');
  const python = fs.existsSync(config) ? read(config).python : 'python';
  try {
    const result = await run(python, ['-X', 'utf8', path.join(__dirname, 'lineage.py'), scope], {
      windowsHide: true, timeout: 5000, maxBuffer: 128 * 1024,
    });
    return JSON.parse(result.stdout);
  } catch {
    throw new Error('无法核对分支创建时间和来源，已阻止发送旧历史，请重试');
  }
}

// Every edit backup is the complete state immediately BEFORE that save.
// The first backup after a fork therefore contains the state at the fork,
// even if a parent reply was later edited again or restored to its original.
function rulesAt(directory, { scope, end, atUs }, current) {
  const backups = path.join(directory, 'backups', 'edits');
  const atMs = Math.floor(atUs / 1000);
  let next, earliest = Infinity, tied;
  for (const name of fs.existsSync(backups) ? fs.readdirSync(backups) : []) {
    const match = /^(\d+)\.json$/.exec(name);
    if (!match) continue;
    // A timestamp tie is harmless only if the copied prefix did not change.
    const legacy = match[1].length <= 13;
    const us = Number(match[1]) * (legacy ? 1000 : 1);
    if (legacy ? Number(match[1]) === atMs : us === atUs) tied = name;
    else if (us > atUs && us < earliest) {
      earliest = us; next = name;
    }
  }
  const prefix = list => list.filter(rule => rule.cascadeId === scope && rule.index <= end);
  const rules = prefix(next ? read(path.join(backups, next)) : current);
  if ((tied && JSON.stringify(prefix(read(path.join(backups, tied)))) !== JSON.stringify(rules)) ||
      rules.some(r => r.savedAtUs != null ? r.savedAtUs === atUs : r.savedAt === atMs || !Number.isSafeInteger(r.savedAt))) {
    throw new Error('无法确认分叉和编辑的先后次序，已阻止发送旧内容');
  }
  return rules.filter(rule => rule.savedAtUs != null ? rule.savedAtUs < atUs : rule.savedAt < atMs);
}

function createBranches({ directory, archive, getSteps, localRules, lineage = readLineage }) {
  const folder = path.join(directory, 'branches');
  const snapshots = new Map(), pending = new Map();
  const file = id => path.join(folder, id + '.json');
  function load(id) {
    if (snapshots.has(id)) return snapshots.get(id);
    if (!fs.existsSync(file(id))) return null;
    const { scope, rules, hash } = read(file(id));
    if (scope !== id || !Array.isArray(rules) || rules.some(r => r.cascadeId !== id || !r.sourceAnchor) ||
        digest(JSON.stringify(rules)) !== hash) throw new Error('分支编辑快照校验失败');
    return rules;
  }
  function effective() {
    const edits = new Map();
    for (const base of snapshots.values()) for (const rule of base) edits.set(rule.key, rule);
    for (const rule of localRules()) {
      if (rule.restored) edits.delete(rule.key);
      else edits.set(rule.key, rule);
    }
    return [...edits.values()];
  }
  async function resolve(scope) {
    const saved = load(scope);
    if (saved) return saved;
    const parents = await lineage(directory, scope);
    if (parents === null) {
      // The native database can lag the first provider request.
      const steps = await getSteps(scope);
      if (!steps.length || steps.some(step => step.metadata?.sourceTrajectoryStepInfo?.cascadeId !== scope)) {
        throw new Error('分支信息尚未就绪，已阻止发送旧历史，请重试');
      }
      return [];
    }
    if (!Array.isArray(parents) || parents.some(p => !UUID.test(p.scope) || p.scope === scope ||
        !Number.isSafeInteger(p.atUs) || !Number.isSafeInteger(p.end) || p.end < 0)) throw new Error('分支元数据无效');
    if (!parents.length) return [];
    const candidates = new Map();
    for (const parent of parents) {
      const base = load(parent.scope);
      if (base?.length) {
        candidates.clear();
        for (const rule of base) if (rule.index <= parent.end) candidates.set(rule.messageId, rule);
      }
      for (const rule of rulesAt(directory, parent, localRules())) {
        if (rule.restored) candidates.delete(rule.messageId);
        else candidates.set(rule.messageId, rule);
      }
    }
    if (!candidates.size) return [];
    const steps = await getSteps(scope);
    if (!steps.length) throw new Error('分支历史尚未就绪，请重试');
    const cleared = archive.capture(scope, steps, [...parents].reverse());
    const inherited = [];
    for (const rule of candidates.values()) {
      let origin = rule.sourceAnchor ? { anchor: rule.sourceAnchor, index: rule.index, trajectoryId: rule.sourceTrajectoryId } : archive.origin(rule);
      if (!origin) {
        // Older edits can predate the archive. Verify them against the actual
        // source, never infer an inherited edit from matching text alone.
        const root = (await getSteps(rule.cascadeId))[rule.index];
        if (!anchor(root) || !matchesResponse(root.plannerResponse, root.metadata, rule.messageId) ||
            root.plannerResponse?.response !== rule.original) throw new Error('无法核对旧版编辑来源，已阻止发送旧内容');
        origin = { anchor: anchor(root), index: rule.index };
      }
      const index = origin.index;
      const step = steps[index];
      if (!step) throw new Error('分支历史不完整，已阻止发送旧内容');
      const source = step.metadata?.sourceTrajectoryStepInfo;
      const matches = matchesResponse(step.plannerResponse, step.metadata, rule.messageId);
      const original = step.plannerResponse?.response ?? cleared.get(index)?.find(row => row.kind === 'assistant')?.text;
      // A rewind can reuse a step number with an entirely new trajectory.
      if (!matches && origin.trajectoryId && source?.trajectoryId && source.trajectoryId !== origin.trajectoryId) continue;
      if (!matches || original !== rule.original || !anchor(step) || origin.anchor !== anchor(step)) {
        throw new Error('分支回复来源、标识或原文不符，已阻止发送旧内容');
      }
      inherited.push({ ...rule, key: scope + '/' + rule.messageId, cascadeId: scope, index,
        sourceCascadeId: source.cascadeId, sourceTrajectoryId: source.trajectoryId, sourceAnchor: anchor(step), inheritedFrom: rule.cascadeId });
    }
    archive.partitionRules(scope, steps, inherited);
    const data = JSON.stringify({ scope, rules: inherited, hash: digest(JSON.stringify(inherited)) });
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(file(scope) + '.tmp', data, { mode: 0o600 });
    fs.renameSync(file(scope) + '.tmp', file(scope));
    return inherited;
  }
  async function ensure(scope) {
    if (!UUID.test(scope || '')) throw new Error('无效分支会话');
    if (snapshots.has(scope)) return;
    if (!pending.has(scope)) {
      pending.set(scope, resolve(scope).then(base => snapshots.set(scope, base)).finally(() => pending.delete(scope)));
    }
    await pending.get(scope);
  }
  return { ensure, effective, inherited: (scope, key) => snapshots.get(scope)?.some(rule => rule.key === key) };
}
module.exports = { createBranches, readLineage };
