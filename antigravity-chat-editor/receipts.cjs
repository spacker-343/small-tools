'use strict';
const fs = require('node:fs');
const path = require('node:path');

// Bounded diagnostic history: a success in another conversation cannot erase
// the evidence for the failed request. No prompts or request headers belong here.
function createReceipts(directory, maxEntries = 128) {
  const file = path.join(directory, 'forward-history.json');
  let entries = [];
  try {
    if (fs.statSync(file).size <= 2 * 1024 * 1024) entries = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {}
  if (!Array.isArray(entries)) entries = [];
  return value => {
    if (value.state === 'summary-building' && !value.recovery) return;
    const entry = { state: value.state, at: value.at, scope: value.scope,
      status: value.status, error: value.error?.slice(0, 300), summary: value.summary, recovery: value.recovery,
      checkpoint: value.checkpoint, cacheHits: value.cacheHits, recoveries: value.recoveries,
      evidence: value.evidence?.map(item => ({ key: item.key, state: item.state, cached: item.cached, checkpoint: item.checkpoint,
        ...(item.summarySourceModel ? { summarySourceModel: item.summarySourceModel } : {}),
        payloadHash: item.payloadHash, replaced: item.replaced, summaryReplaced: item.summaryReplaced, inactive: item.inactive,
        ...(item.toolLogsCompacted ? { toolLogsCompacted: item.toolLogsCompacted } : {}) })) };
    entries.push(entry);
    const failures = new Map();
    for (const item of entries) if (item.scope && ['blocked', 'upstream-error'].includes(item.state)) failures.set(item.scope, item);
    const protectedFailures = new Set([...failures.values()].slice(-Math.min(32, maxEntries)));
    while (entries.length > maxEntries || Buffer.byteLength(JSON.stringify(entries)) > 2 * 1024 * 1024) {
      const remove = entries.findIndex(item => !protectedFailures.has(item));
      entries.splice(remove < 0 ? 0 : remove, 1);
    }
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(file + '.tmp', JSON.stringify(entries), { mode: 0o600 }); fs.renameSync(file + '.tmp', file);
  };
}
module.exports = { createReceipts };
