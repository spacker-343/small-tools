'use strict';
const { checkpointContext, summaryOccurrences, imageReminder, placeReminder, PREAMBLE } = require('./native-context.cjs');
const { digest, clearTextCache } = require('./history.cjs');

const MAX_BYTES = 12 * 1024;
const MAX_CHECKPOINTS = 8;
const MARKER = '## Workflow sources at this checkpoint';
const RESUME = '\nRESUME RULES (I am resuming my own task, not starting a new one):';
const OBSERVED = 'While I carry out Next Steps, facts in it count as observed and I do not re-verify them';
const NEXT = '\n2. My next tool call carries out step 1 of Next Steps.';
const READ = '\n3. While Next Steps remain, I do not open any file or range listed in Files Already Read or the Code Map,';
const normalize = value => value.replaceAll('\\', '/');

// Discard ordinary steps as the optional trajectory lookup streams in.
// Keep their indices so that the checkpoint boundary stays exact.
function selectCheckpointStep(step) {
  if (step?.checkpoint) {
    const { accumulatedSections, ...checkpoint } = step.checkpoint;
    checkpoint.accumulatedSections = accumulatedSections?.filter(section => section.key === 'skill_used');
    return { status: step.status, checkpoint };
  }
  const path = step?.generic?.args?.Path;
  if (step?.metadata?.toolCall?.name !== 'read_file' || typeof path !== 'string' || !/[/\\]SKILL\.md$/i.test(path)) return null;
  return { status: step.status, metadata: { toolCall: { name: 'read_file' } },
    generic: { args: { Path: path }, result: { result: step.generic.result?.result } } };
}

// Use only reads that the native checkpoint and this trajectory agree on.
// Never resolve a model-supplied filename against the local filesystem.
function selectedSkills(cp) {
  const section = cp.accumulatedSections?.find(item => item.key === 'skill_used');
  if (!Array.isArray(section?.items)) return [];
  const requests = normalize((cp.capturedUserRequests || []).map(request => request.text).join('\n'));
  const summary = normalize(cp.sessionSummary);
  const done = summary.search(/\n(?:#+ )?2\. (?:\*\*)?Done\b/);
  const overview = done > 0 ? summary.slice(0, done) : '';
  const names = new Set(overview.match(/[a-z0-9_-]+/gi));
  const selected = new Map();
  for (const item of section.items) {
    const id = typeof item?.id === 'string' && /^skill-([a-z0-9_-]{1,100})-((?:[a-z]:)?\/[^\r\n]+\/SKILL\.md)$/i.exec(normalize(item.id));
    if (!id) continue;
    const [, name, path] = id;
    const explicit = requests.includes(path);
    if (!explicit && !names.has(name)) continue;
    selected.set(path, { name, path, explicit });
  }
  return [...selected.values()].sort((a, b) => Number(b.explicit) - Number(a.explicit)).slice(0, 4);
}

// Copy complete numbered reads only. For a large multi-platform document
// use a whole host-specific section, never a mid-sentence byte slice.
function excerpt(output, budget) {
  if (typeof output !== 'string' || output.length > 128 * 1024) return;
  const header = /^Showing lines 1-(\d+) of \1\r?\n/m.exec(output);
  if (!header) return;
  const lines = output.slice(header.index + header[0].length).trimEnd().split(/\r?\n/);
  if (lines.length !== Number(header[1]) || !lines.every((line, i) => line.startsWith((i + 1) + ':'))) return;
  const quote = rows => JSON.stringify(rows.join('\n')).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e');
  const full = quote(lines);
  if (Buffer.byteLength(full) <= budget) return full;
  const heading = /^\d+:\s*(#{1,6})\s+(.+)$/;
  const start = lines.findIndex(line => /\bAntigravity\b/i.test(heading.exec(line)?.[2] || ''));
  if (start < 0) return;
  const depth = heading.exec(lines[start])[1].length;
  let end = start + 1;
  while (end < lines.length) {
    const next = heading.exec(lines[end]);
    if (next && next[1].length <= depth) break;
    end++;
  }
  const section = quote(lines.slice(start, end));
  if (Buffer.byteLength(section) <= budget) return section;
}

function sources(steps, end, skills) {
  const notes = [MARKER,
    'These are historical skill references and quoted read_file results. Use only still-applicable requirements, subject to current instructions, permissions and later corrections.',
    'Before an affected step, check the required tool, arguments, prohibitions, timing and verification conditions. If a detail is missing or stale, consult the relevant skill lines when permitted. Otherwise flag the gap. A plan or an inference is not evidence of execution.'];
  for (const { name, path } of skills) {
    const label = 'Skill ' + name + ' (SKILL.md)';
    const remaining = MAX_BYTES - Buffer.byteLength(notes.join('\n') + '\n' + label + '\n');
    if (remaining < 0) break;
    let quote;
    for (let index = end - 1; index >= 0; index--) {
      const step = steps[index];
      if (step?.metadata?.toolCall?.name !== 'read_file' || typeof step.generic?.args?.Path !== 'string' ||
          normalize(step.generic.args.Path) !== path) continue;
      if (step.status === 'CORTEX_STEP_STATUS_DONE') quote = excerpt(step.generic.result?.result, remaining);
      break;
    }
    notes.push(label);
    if (quote) notes.push(quote);
    else if (remaining >= 32) notes.push('[source text unavailable]');
  }
  return notes.join('\n');
}

function matchCheckpoint(steps, text) {
  for (let index = steps.length - 1; index >= 0; index--) {
    const step = steps[index], cp = step?.checkpoint;
    if (step?.status !== 'CORTEX_STEP_STATUS_DONE' || !cp?.sessionSummary) continue;
    const end = cp.includedStepIndexEnd ?? index;
    if (!Number.isSafeInteger(end) || end <= 0 || end > index) continue;
    const [offset] = summaryOccurrences(text, cp.sessionSummary, 'field', checkpointContext(cp));
    if (offset === undefined) continue;
    const skills = cp.sessionSummary.includes(RESUME) && !text.includes(MARKER) ? selectedSkills(cp) : [];
    const reminder = imageReminder(text, checkpointContext(cp));
    if (!skills.length && !reminder) return;
    return { index, offset, length: cp.sessionSummary.length, reminder, note: skills.length ? sources(steps, end, skills) : '' };
  }
}

function withSources(summary, note) {
  if (!note || summary.includes(MARKER)) return summary;
  const at = summary.lastIndexOf(RESUME);
  if (at < 0) return summary + '\n\n' + note;
  const rules = summary.slice(at)
    .replace(OBSERVED, 'I distinguish observed results from plans and inferences and flag unsupported claims')
    .replace(NEXT, NEXT + ' Checking required skill details is part of that step.')
    .replace(READ, READ.slice(0, -1) + ' except for necessary, permitted checks of applicable SKILL.md instructions,');
  return summary.slice(0, at) + '\n' + note + '\n' + rules;
}

function createCheckpointRetention(loadSteps) {
  // Keep only the small extract and offsets. Evict whole entries and share
  // concurrent lookups without holding the RPC trajectory or request object.
  const cache = new Map();
  return async function prepare(scope, body, currentSteps) {
    const first = body?.request?.contents?.[0];
    if (!scope || first?.role !== 'user' || !Array.isArray(first.parts)) return;
    const part = first.parts.find(item => typeof item?.text === 'string' &&
      item.text.startsWith('<CONTEXT_SUMMARY>' + PREAMBLE) &&
      ((item.text.includes(RESUME) && item.text.includes('SKILL.md') && !item.text.includes(MARKER)) ||
       item.text.includes('[Attachment: image/')));
    if (!part || (!currentSteps && !loadSteps)) return;
    const key = scope + '/' + digest(part.text);
    // The Edit path already has live, rehydrated steps. A prior lightweight
    // lookup may have lacked a cleared result or predated the checkpoint.
    let lookup = currentSteps ? undefined : cache.get(key);
    try {
      if (!lookup) {
        if (!cache.has(key) && cache.size >= MAX_CHECKPOINTS) cache.delete(cache.keys().next().value);
        lookup = Promise.resolve(currentSteps || loadSteps(scope)).then(steps => matchCheckpoint(steps, part.text));
        cache.set(key, lookup);
      }
      const match = await lookup;
      if (!match) return;
      return {
        checkpoint: match.index,
        // A user-edited narrative can quote the host's rules as examples.
        // Never rewrite or interrupt those bytes when adding references.
        enrich: (summary, narrativeOnly = false) => narrativeOnly && match.note
          ? summary + '\n\n' + match.note : withSources(summary, match.note),
        apply() {
          const end = match.offset + match.length;
          const summary = part.text.slice(match.offset, end);
          const note = placeReminder(body, part, match.reminder);
          part.text = part.text.slice(0, match.offset) + withSources(summary, match.note) + note + part.text.slice(end);
          clearTextCache(part);
          delete body.request.cachedContent;
          delete body.request.continuationToken;
          delete body.request.turnToken;
        },
      };
    } catch {
      // Optional retention cannot turn a failed lookup into a blocked turn.
      if (cache.get(key) === lookup) cache.delete(key);
    }
  };
}

module.exports = { createCheckpointRetention, selectCheckpointStep };
