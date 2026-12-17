'use strict';
const fs = require('node:fs');
const path = require('node:path');

function abortError() { const error = new Error('摘要更新已取消'); error.name = 'AbortError'; return error; }
function checkAbort(signal) { if (signal?.aborted) throw abortError(); }

// One cancelled request must not cancel work still awaited by another request.
function sharedTask(pending, key, work, signal) {
  if (signal?.aborted) return Promise.reject(abortError());
  let entry = pending.get(key);
  if (!entry) {
    entry = { controller: new AbortController(), waiters: 0, settled: false };
    pending.set(key, entry);
    entry.promise = Promise.resolve().then(() => work(entry.controller.signal)).catch(error => {
      entry.controller.abort(); throw error;
    }).finally(() => {
      entry.settled = true;
      if (pending.get(key) === entry) pending.delete(key);
    });
  }
  entry.waiters++;
  return new Promise((resolve, reject) => {
    let finished = false;
    const finish = (callback, value) => {
      if (finished) return; finished = true;
      signal?.removeEventListener('abort', cancelled);
      entry.waiters--;
      callback(value);
      if (!entry.waiters && !entry.settled) {
        if (pending.get(key) === entry) pending.delete(key);
        entry.controller.abort();
      }
    };
    const cancelled = () => finish(reject, abortError());
    signal?.addEventListener('abort', cancelled, { once: true });
    entry.promise.then(value => finish(resolve, value), error => finish(reject, error));
    if (signal?.aborted) cancelled();
  });
}

function createPool(concurrency) {
  let active = 0, limit = concurrency, notBefore = 0, timer, scheduled = false;
  const queue = [];
  const scheduleDrain = () => {
    if (!scheduled) { scheduled = true; setImmediate(() => { scheduled = false; drain(); }); }
  };
  function drain() {
    if (!queue.length) { clearTimeout(timer); timer = undefined; return; }
    if (Date.now() < notBefore) {
      if (!timer) timer = setTimeout(() => { timer = undefined; drain(); }, notBefore - Date.now());
      return;
    }
    while (active < limit && queue.length) {
      const item = queue.shift();
      item.signal?.removeEventListener('abort', item.cancelled);
      if (item.signal?.aborted) { item.reject(abortError()); continue; }
      active++;
      const cooldown = notBefore;
      Promise.resolve().then(() => { checkAbort(item.signal); return item.work(); })
        .then(value => {
          // Only a successful request started after the latest cooldown can
          // restore concurrency. Older in-flight work cannot clear a new 429.
          if (cooldown && cooldown === notBefore) { limit = concurrency; notBefore = 0; }
          item.resolve(value);
        }, item.reject).finally(() => { active--; scheduleDrain(); });
    }
  }
  return {
    serial(delayMs = 0) { limit = 1; notBefore = Math.max(notBefore, Date.now() + delayMs); },
    run(work, signal) {
      checkAbort(signal);
      return new Promise((resolve, reject) => {
        const item = { work, signal, resolve, reject };
        item.cancelled = () => { const at = queue.indexOf(item); if (at >= 0) queue.splice(at, 1); reject(abortError()); scheduleDrain(); };
        signal?.addEventListener('abort', item.cancelled, { once: true });
        queue.push(item); drain();
      });
    },
  };
}

function splitText(text, limit) {
  const parts = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(text.length, start + limit);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]) && /[\uDC00-\uDFFF]/.test(text[end])) end--;
    if (end === start) end = Math.min(text.length, start + 2);
    parts.push(text.slice(start, end)); start = end;
  }
  return parts;
}

function recoverySlices(text, { allowShort = false } = {}) {
  if (text.length < (allowShort ? 2 : 8192)) return null;
  const middle = Math.floor(text.length / 2);
  const before = text.lastIndexOf('\n', middle), after = text.indexOf('\n', middle);
  let end = before >= text.length / 3 ? before + 1 : after >= 0 && after < text.length * 2 / 3 ? after + 1 : middle;
  if (end >= text.length) end = middle;
  if (/[\uD800-\uDBFF]/.test(text[end - 1]) && /[\uDC00-\uDFFF]/.test(text[end])) end = end === 1 ? 2 : end - 1;
  if (end >= text.length) return null;
  return [text.slice(0, end), text.slice(end)];
}

// Original-history weights keep partition membership stable across text edits.
// Without weights (legacy callers), stable step buckets provide the fallback.
function segments(records, limit = 110000, weights) {
  if (weights && (weights.length !== records.length || weights.some(value => !Number.isSafeInteger(value) || value <= 0))) throw new Error('历史分段权重无效');
  const groups = []; let group = [], size = 0, bucket;
  for (const [index, record] of records.entries()) {
    const next = Number.isInteger(record.step) ? Math.floor(record.step / 32) : 'prefix-' + index;
    const boundary = weights ? size + weights[index] > limit : next !== bucket;
    if (group.length && boundary) { groups.push(group); group = []; size = 0; }
    group.push(record); size += weights?.[index] || 0; bucket = next;
  }
  if (group.length) groups.push(group);
  const output = []; let current = '';
  const flush = () => { if (current) output.push({ text: current }); current = ''; };
  for (const batch of groups) {
    for (const record of batch) {
      const text = JSON.stringify(record) + '\n';
      if (text.length > limit) {
        flush(); const parts = splitText(text, limit);
        parts.forEach((part, fragment) => output.push({ text: part, fragment: {
          step: record.step, kind: record.kind, messageId: record.messageId, edited: record.edited,
          order: record.order, index: fragment + 1, count: parts.length } }));
      } else {
        if (current && current.length + text.length > limit) flush();
        current += text;
      }
    }
    flush();
  }
  flush(); return output.length ? output : [{ text: '[]' }];
}

function legacySegments(records, parts, first) {
  let position = 0;
  const references = records.map(record => {
    const start = position; position += (JSON.stringify(record) + '\n').length;
    return { start, end: position, step: record.step, kind: record.kind, messageId: record.messageId, edited: record.edited };
  });
  let offset = 0, cursor = 0;
  return parts.flatMap((text, index) => {
    const start = offset, end = offset + text.length; offset = end;
    if (index < first) return [];
    while (cursor < references.length && references[cursor].end <= start) cursor++;
    const fragments = [];
    for (let at = cursor; at < references.length && references[at].start < end; at++) {
      const ref = references[at];
      if (ref.start < start || ref.end > end) fragments.push({ step: ref.step, kind: ref.kind, messageId: ref.messageId,
        edited: ref.edited, startChar: Math.max(start, ref.start) - ref.start, endChar: Math.min(end, ref.end) - ref.start,
        totalChars: ref.end - ref.start });
    }
    return [{ text, ...(fragments.length ? { fragment: fragments } : {}) }];
  });
}

function createNodeCache(file, maxEntries = 256, maxBytes = 16 * 1024 * 1024) {
  let values = {};
  try { if (file && fs.existsSync(file) && fs.statSync(file).size <= maxBytes) values = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { values = {}; }
  if (!values || typeof values !== 'object' || Array.isArray(values)) values = {};
  values = Object.fromEntries(Object.entries(values).filter(([, value]) => typeof value?.summary === 'string' && value.summary.trim() && Number.isFinite(value.at)));
  function persist() {
    const ordered = Object.entries(values).sort((a, b) => b[1].at - a[1].at);
    values = {}; let bytes = 2;
    for (const [key, value] of ordered) {
      const size = Buffer.byteLength(JSON.stringify([key, value]));
      if (Object.keys(values).length >= maxEntries || bytes + size > maxBytes) continue;
      values[key] = value; bytes += size;
    }
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file + '.tmp', JSON.stringify(values), { mode: 0o600 }); fs.renameSync(file + '.tmp', file);
    } catch (error) { console.error('Unable to persist summary segment cache:', error.message); }
  }
  return {
    get(key) { const value = values[key]; if (!value) return null; value.at = Date.now(); return value.summary; },
    set(key, summary) { values[key] = { summary, at: Date.now() }; persist(); },
    remove(key) { delete values[key]; persist(); },
  };
}

function pause(ms, signal) {
  checkAbort(signal);
  return new Promise((resolve, reject) => {
    const done = () => { signal?.removeEventListener('abort', cancelled); resolve(); };
    const timer = setTimeout(done, ms);
    const cancelled = () => { clearTimeout(timer); signal?.removeEventListener('abort', cancelled); reject(abortError()); };
    signal?.addEventListener('abort', cancelled, { once: true });
    if (signal?.aborted) cancelled();
  });
}

module.exports = { sharedTask, createPool, segments, legacySegments, splitText, recoverySlices, createNodeCache, checkAbort, pause };
