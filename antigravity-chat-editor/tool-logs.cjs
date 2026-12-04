'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const hash = text => crypto.createHash('sha256').update(text).digest('hex');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY = /^[a-f0-9]{64}$/;
const MARKER = '[Lossless tool log: repeat each run text by its count; all original errors, warnings and results are retained]\n';
const TOOLS = new Set(['run_command', 'command_status', 'manage_task']);
const OUTPUT = /^(?:output|stdout|stderr|combinedOutput|combined_output|text|result|content)$/i;
const MAX_LOG = 1024 * 1024;

function unpackLog(value) {
  if (!value.startsWith(MARKER)) throw new Error('不是可恢复的重复日志');
  const data = JSON.parse(value.slice(MARKER.length));
  if (data.format !== 'agy-line-runs-v1' || !Array.isArray(data.runs) || data.characters > MAX_LOG) throw new Error('重复日志格式不兼容');
  let text = '';
  for (const run of data.runs) {
    if (!Array.isArray(run) || typeof run[0] !== 'string' || !Number.isSafeInteger(run[1]) || run[1] < 1 ||
        run[0].length * run[1] > MAX_LOG - text.length) throw new Error('重复日志长度无效');
    text += run[0].repeat(run[1]);
  }
  if (text.length !== data.characters || hash(text) !== data.sha256) throw new Error('重复日志还原校验失败');
  return text;
}

function packLog(text) {
  if (typeof text !== 'string' || text.length < 256 || text.length > MAX_LOG || text.startsWith(MARKER)) return null;
  const runs = []; let start = 0, repeated = 0;
  while (start < text.length) {
    const newline = text.indexOf('\n', start), end = newline < 0 ? text.length : newline + 1;
    const line = text.slice(start, end), last = runs.at(-1);
    if (last?.[0] === line) { last[1]++; repeated++; } else runs.push([line, 1]);
    start = end;
  }
  if (repeated < 2) return null;
  const value = MARKER + JSON.stringify({ format: 'agy-line-runs-v1', characters: text.length, sha256: hash(text), runs });
  const before = Buffer.byteLength(text), after = Buffer.byteLength(value);
  if (before - after < 128 || after > before * 0.8) return null;
  if (unpackLog(value) !== text) throw new Error('重复日志无法完整还原');
  return { value, repeated, before, after };
}

function compactOutput(value, depth = 0, eligible = true) {
  if (depth > 12) return { value, fields: 0 };
  if (typeof value === 'string') {
    const packed = eligible && packLog(value);
    return packed ? { value: packed.value, fields: 1 } : { value, fields: 0 };
  }
  if (!value || typeof value !== 'object') return { value, fields: 0 };
  let fields = 0;
  const pairs = Object.entries(value).map(([key, child]) => {
    const next = (Array.isArray(value) ? eligible : OUTPUT.test(key)) ? compactOutput(child, depth + 1, true) : { value: child, fields: 0 };
    fields += next.fields; return [key, next.value];
  });
  if (!fields) return { value, fields: 0 };
  return { value: Array.isArray(value) ? pairs.map(([, child]) => child) : Object.fromEntries(pairs), fields };
}

function preview(text) {
  if (text.length <= 24000) return { text, truncated: false };
  return { text: text.slice(0, 12000) + '\n…（预览仅显示首尾；完整内容仍参与无损校验）…\n' + text.slice(-12000), truncated: true };
}

function createToolLogs(file) {
  let scopes = {}, readError;
  const snapshots = new Map();
  try {
    if (file && fs.existsSync(file)) {
      if (fs.statSync(file).size > 128 * 1024) throw new Error('配置过大');
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (data.version !== 1 || !data.scopes || Array.isArray(data.scopes) || typeof data.scopes !== 'object') throw new Error('格式不兼容');
      for (const [scope, keys] of Object.entries(data.scopes)) {
        if (!UUID.test(scope) || !Array.isArray(keys) || keys.length > 128 || keys.some(key => !KEY.test(key))) throw new Error('配置内容无效');
        scopes[scope] = [...new Set(keys)];
      }
      if (Object.keys(scopes).length > 64) throw new Error('配置会话过多');
    }
  } catch (error) { scopes = {}; readError = '工具日志配置读取失败：' + error.message; }
  function persist(next) {
    if (readError) throw new Error(readError);
    const data = JSON.stringify({ version: 1, scopes: next });
    if (Buffer.byteLength(data) > 128 * 1024) throw new Error('工具日志设置达到上限，请先恢复其他会话');
    if (file) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file + '.tmp', data, { mode: 0o600 }); fs.renameSync(file + '.tmp', file);
    }
    scopes = next;
  }
  function list(scope) {
    if (!UUID.test(scope || '')) throw new Error('无效会话');
    const snapshot = snapshots.get(scope);
    return { ok: true, scope, observedAt: snapshot?.at, error: readError,
      selected: scopes[scope]?.length || 0,
      items: (snapshot?.items || []).map(item => ({ ...item, enabled: (scopes[scope] || []).includes(item.key) })) };
  }
  return {
    list,
    set({ cascadeId, key, enabled }) {
      if (!UUID.test(cascadeId || '') || !KEY.test(key || '') || typeof enabled !== 'boolean') throw new Error('无效工具日志设置');
      const existing = scopes[cascadeId] || [];
      if (enabled && !snapshots.get(cascadeId)?.items.some(item => item.key === key)) throw new Error('日志已变化或尚未预览，请刷新后再试');
      const keys = existing.filter(item => item !== key); if (enabled) keys.push(key);
      if (keys.length > 128) throw new Error('本会话的工具日志设置达到上限');
      const next = { ...scopes };
      if (keys.length) next[cascadeId] = keys; else delete next[cascadeId];
      if (Object.keys(next).length > 64) throw new Error('工具日志设置的会话达到上限');
      persist(next); return list(cascadeId);
    },
    restore(scope) {
      if (!UUID.test(scope || '')) throw new Error('无效会话');
      const next = { ...scopes }; delete next[scope]; persist(next); return list(scope);
    },
    rewrite(scope, body) {
      if (!UUID.test(scope || '') || !Array.isArray(body?.request?.contents)) return { changed: false, evidence: [] };
      const rows = new Map(), targets = [], calls = new Map(), signatures = new Map(); let position = 0;
      for (const content of body.request.contents) {
        if (!content || !Array.isArray(content.parts)) continue;
        for (const part of content.parts) {
          if (!part || typeof part !== 'object') continue;
          const call = part.functionCall;
          if (content.role === 'model' && TOOLS.has(call?.name)) {
            const queue = calls.get(call.name) || [];
            queue.push({ id: call.id, signature: hash(call.name + '\n' + JSON.stringify(call.args)) }); calls.set(call.name, queue);
          }
          const response = part.functionResponse;
          if (!['function', 'user'].includes(content.role) || !TOOLS.has(response?.name) ||
              part.thought || part.thoughtSignature || part.thought_signature) continue;
          position++;
          const queue = calls.get(response.name) || [];
          const at = response.id ? queue.findIndex(call => call.id === response.id) : 0;
          const matched = at >= 0 ? queue.splice(at, 1)[0] : undefined;
          if (matched) signatures.set(matched.signature, position);
          const original = JSON.stringify(response.response);
          if (!original || original.length > 2 * MAX_LOG) continue;
          const transformed = compactOutput(response.response);
          if (!transformed.fields) continue;
          const compact = JSON.stringify(transformed.value), before = Buffer.byteLength(original), after = Buffer.byteLength(compact);
          if (after >= before) continue;
          const key = hash(response.name + '\n' + original);
          const row = rows.get(key);
          if (row) row.occurrences++;
          else if (rows.size < 32) rows.set(key, { key, name: response.name, occurrences: 1, fields: transformed.fields,
            before, after, original: preview(original), compact: preview(compact), positions: [] });
          rows.get(key)?.positions.push({ position, signature: matched?.signature });
          targets.push({ key, part, transformed });
        }
      }
      const items = [...rows.values()].map(({ positions, ...row }) => ({ ...row,
        laterExecution: positions.some(value => value.signature && signatures.get(value.signature) > value.position) }));
      snapshots.delete(scope); snapshots.set(scope, { at: Date.now(), items });
      while (snapshots.size > 4) snapshots.delete(snapshots.keys().next().value);
      const selected = new Set(scopes[scope] || []), evidence = [];
      for (const { key, part, transformed } of targets) {
        if (!selected.has(key)) continue;
        part.functionResponse.response = transformed.value;
        for (const name of ['ptoken', 'cacheControl', 'cache_control', 'partMetadata', 'part_metadata']) delete part[name];
        evidence.push({ key: scope + '/tool-log/' + key, state: 'tool-log-compacted', fields: transformed.fields });
      }
      if (evidence.length) for (const key of ['cachedContent', 'continuationToken', 'turnToken']) delete body.request[key];
      return { changed: !!evidence.length, evidence };
    },
  };
}
module.exports = { packLog, unpackLog, compactOutput, createToolLogs, MARKER };
