'use strict';
const { isDeepStrictEqual } = require('node:util');
const { createHash } = require('node:crypto');
const mediaHash = data => typeof data === 'string' && data.length > 0
  ? createHash('sha256').update(data).digest('hex') : undefined;
const PREAMBLE = '\nThe following is a summary of the conversation history that has been truncated to fit within the context window:\n\n';
const REQUEST_HEADER = '# User Requests\nThe following were the most recent user requests in chronological order:\n';
const BACKGROUND_HEADER = '\n\n# Running Background Tasks\nThe following background tasks were running at the time this checkpoint was created.\n' +
  'Use the manage_task tool to interact with them (e.g. to kill them or check their status).\n\n';
const SUBAGENT_GUIDANCE = '\nView the conversation log to see the full conversation with the subagent and use send_message with the conversation_id to communicate with them.\n\n';
const LOGS_FOOTER = '\n\n# Conversation Logs\nStart with the compact transcript; if a step has `truncated_fields`, read only that specific line in `transcript_full.jsonl`:\n' +
  '- `<appDataDir>/brain/<conversation-id>/.system_generated/logs/transcript.jsonl`\n' +
  '- `<appDataDir>/brain/<conversation-id>/.system_generated/logs/transcript_full.jsonl`';

function checkpointContext(cp) {
  return {
    capturedUserRequests: cp.capturedUserRequests?.map(request => ({ text: request.text,
      media: request.media?.map(({ mimeType, uri, displayName, data }) => ({ mimeType, uri, displayName,
        ...(data && { dataHash: mediaHash(data) }) })) })),
    artifactSnapshots: cp.artifactSnapshots,
    subagentSnapshots: cp.subagentSnapshots,
    totalSubagentCount: cp.totalSubagentCount,
    runningTaskSnapshots: cp.runningTaskSnapshots,
  };
}

function consumeRequests(text, offset, requests) {
  if (!Array.isArray(requests) || !requests.length || !text.startsWith(REQUEST_HEADER, offset)) return -1;
  offset += REQUEST_HEADER.length;
  for (const [index, request] of requests.entries()) {
    if (!request || (request.text !== undefined && typeof request.text !== 'string')) return -1;
    const item = (index ? '\n' : '') + `${index + 1}.` + (request.text ? ' ' + request.text : '');
    if (!text.startsWith(item, offset)) return -1;
    offset += item.length;
    if (request.media !== undefined && !Array.isArray(request.media)) return -1;
    for (const media of request.media || []) {
      if (typeof media?.mimeType !== 'string' || !media.mimeType || typeof media.uri !== 'string' || !media.uri) return -1;
      const normal = `\n  - [Attachment: ${media.mimeType} (${media.uri})]`;
      if (text.startsWith(normal, offset)) { offset += normal.length; continue; }
      // AGY can reference an uploaded file without including its bytes.
      // Only consume the exact checkpoint metadata, never an arbitrary line.
      if (media.displayName != null && typeof media.displayName !== 'string') return -1;
      const name = media.displayName ? ', uploaded as ' + JSON.stringify(media.displayName) : '';
      const omitted = `\n  - [Attachment omitted: ${media.mimeType} (${media.uri}${name}); read it from that path if needed]`;
      if (!text.startsWith(omitted, offset)) return -1;
      offset += omitted.length;
    }
  }
  return text.startsWith('\n\n', offset) ? offset + 2 : -1;
}

// Match a fixed number of complete snapshot JSON objects. Never split on a
// heading or on braces inside strings; consume only validated snapshot bytes.
function consumeSnapshots(text, start, snapshots) {
  if (!Array.isArray(snapshots) || !snapshots.length) return -1;
  let offset = start;
  const actual = [];
  try {
    for (let count = 0; count < snapshots.length; count++) {
      while (/[ \t\r\n]/.test(text[offset] || '') && offset < text.length) offset++;
      if (text[offset] !== '{') return -1;
      const begin = offset; let depth = 0, quoted = false, escaped = false, closed = false;
      for (; offset < text.length; offset++) {
        const char = text[offset];
        if (quoted) {
          if (escaped) escaped = false;
          else if (char === '\\') escaped = true;
          else if (char === '"') quoted = false;
        } else if (char === '"') quoted = true;
        else if (char === '{' || char === '[') depth++;
        else if (char === '}' || char === ']') depth--;
        if (!quoted && depth === 0) {
          actual.push(JSON.parse(text.slice(begin, ++offset))); closed = true; break;
        }
      }
      if (!closed) return -1;
    }
    return isDeepStrictEqual(actual, JSON.parse(JSON.stringify(snapshots))) ? offset : -1;
  } catch { return -1; }
}

function artifactSection(snapshots) {
  if (!Array.isArray(snapshots) || !snapshots.length) return null;
  const items = [];
  for (const snapshot of snapshots) {
    if (typeof snapshot?.artifactName !== 'string' || typeof snapshot.artifactAbsoluteUri !== 'string' ||
        typeof snapshot.lastEdited !== 'string' || !Number.isFinite(Date.parse(snapshot.lastEdited))) return null;
    const time = new Date(snapshot.lastEdited).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const fraction = /\.(\d+)(?:Z|[+-]\d{2}:\d{2})$/.exec(snapshot.lastEdited)?.[1] || '';
    items.push({ ms: Date.parse(snapshot.lastEdited), fraction: fraction.padEnd(9, '0'),
      text: `[ARTIFACT: ${snapshot.artifactName}]\nPath: ${snapshot.artifactAbsoluteUri}\nLast Edited: ${time}` });
  }
  items.sort((a, b) => b.ms - a.ms || b.fraction.localeCompare(a.fraction));
  return `\n\n# Artifacts\nYou have the ${items.length} following artifacts written to the artifacts directory:\n` + items.map(item => item.text).join('\n');
}

function nativeTailMatches(tail, context) {
  let offset = 0;
  if (tail.startsWith('\n\n# Artifacts\n', offset)) {
    const section = artifactSection(context.artifactSnapshots);
    if (!section || !tail.startsWith(section, offset)) return false;
    offset += section.length;
  }
  if (tail.startsWith('\n\n# Subagents ', offset)) {
    const snapshots = context.subagentSnapshots;
    const total = context.totalSubagentCount ?? snapshots?.length;
    if (!Array.isArray(snapshots) || !snapshots.length || !Number.isSafeInteger(total) || total < snapshots.length) return false;
    const heading = `\n\n# Subagents (${total} total)\n`;
    const full = heading + 'The following subagents were spawned during this conversation.' + SUBAGENT_GUIDANCE;
    const limited = heading + `The following subagents were spawned during this conversation (up to ${snapshots.length}).` + SUBAGENT_GUIDANCE;
    const header = tail.startsWith(full, offset) ? full : (total > snapshots.length && tail.startsWith(limited, offset) ? limited : null);
    if (!header) return false;
    offset = consumeSnapshots(tail, offset + header.length, snapshots);
    if (offset < 0) return false;
  }
  if (tail.startsWith(BACKGROUND_HEADER, offset)) {
    offset = consumeSnapshots(tail, offset + BACKGROUND_HEADER.length, context.runningTaskSnapshots);
    if (offset < 0) return false;
  }
  const remaining = tail.slice(offset);
  return !remaining.trim() || remaining.trimEnd() === LOGS_FOOTER;
}

function summaryOccurrences(text, summary, stage = 'all', context = {}) {
  if (!summary) return [];
  const envelope = /^\s*<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/.exec(text);
  if (!envelope) return [];
  let start = text.indexOf('<CONTEXT_SUMMARY>') + '<CONTEXT_SUMMARY>'.length;
  const end = envelope[0].lastIndexOf('</CONTEXT_SUMMARY>');
  const nativePreamble = text.startsWith(PREAMBLE, start);
  if (nativePreamble) start += PREAMBLE.length;
  const exactIndex = text.indexOf(summary, start);
  if (text.slice(start, end).trim() === summary.trim() && exactIndex >= start && exactIndex + summary.length <= end) return [exactIndex];
  if (stage === 'raw') return [];
  if (nativePreamble) {
    const timestamp = /^This summary was generated at \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})\.\n\n/.exec(text.slice(start, end));
    if (timestamp) start += timestamp[0].length;
    if (text.startsWith('# User Requests\n', start)) {
      start = consumeRequests(text, start, context.capturedUserRequests);
      if (start < 0 || start >= end) return [];
    }
  }
  const heading = '# Previous Session Summary:\n', headingAt = text.indexOf(heading, start);
  if (headingAt >= start && headingAt < end && text.slice(start, headingAt).trim() === '') start = headingAt + heading.length;
  const index = text.indexOf(summary, start);
  if (index >= start && text.slice(start, index).trim() === '' && index + summary.length <= end &&
      nativeTailMatches(text.slice(index + summary.length, end), context)) return [index];
  if (stage === 'field') return [];
  const open = text.indexOf('<summary>', start);
  if (open < start || text.slice(start, open).trim() !== '') return [];
  const inner = open + '<summary>'.length, position = text.indexOf(summary, inner);
  if (position < inner || text.slice(inner, position).trim() !== '') return [];
  const close = text.indexOf('</summary>', position + summary.length);
  if (close < position || close >= end || text.slice(position + summary.length, close).trim() !== '') return [];
  return nativeTailMatches(text.slice(close + '</summary>'.length, end), context) ? [position] : [];
}

// Only the narrative is editable. Keep the host's actual resumption contract
// (including its version-specific wording), never a copy from an older turn.
function summaryFrame(text) {
  const open = /^\s*<summary>[ \t]*\r?\n?/.exec(text)?.[0] || '';
  const close = open && /(?:\r?\n)?<\/summary>\s*$/.exec(text)?.[0] || '';
  const body = text.slice(open.length, text.length - close.length);
  const intro = /^RESUMING MY OWN TASK IN PROGRESS\.[^\r\n]*(?:\r?\n)+/.exec(body)?.[0] || '';
  const boundary = body.lastIndexOf('\nRESUME RULES (');
  const end = boundary >= intro.length ? boundary : body.length;
  return { before: open + intro, text: body.slice(intro.length, end), after: body.slice(end) + close };
}

// Keep the media bytes and the latest user turn intact. Scope the reminder
// to attachment references validated against this exact checkpoint.
function imageReminder(text, context) {
  if (!text.startsWith('<CONTEXT_SUMMARY>' + PREAMBLE) || !text.includes(REQUEST_HEADER)) return '';
  const numbers = [], images = [];
  for (const [index, request] of (context?.capturedUserRequests || []).entries()) {
    const referenced = request.media?.filter(m => /^image\//i.test(m.mimeType) && m.uri &&
        text.includes('\n  - [Attachment: ' + m.mimeType + ' (' + m.uri + ')]'));
    if (!referenced?.length) continue;
    images.push(...referenced.map(({ mimeType, uri, dataHash }) => ({ mimeType, uri, dataHash })));
    numbers.push(index + 1);
  }
  if (!numbers.length) return '';
  return { images, text: 'Historical images from request(s) ' + numbers.join(', ') + ' in this checkpoint belong to those earlier turns. ' +
    'They do not indicate a new upload or a change of task. Resume the active task and its next steps unless the user gives a newer instruction. ' +
    'This applies only to the listed historical images. Follow any new user messages and attachments normally.' };
}

function placeReminder(body, part, reminder) {
  if (!reminder) return '';
  const parts = body.request.contents[0].parts;
  // A standalone media tail otherwise looks like a fresh, uncaptioned
  // screenshot. Don't cross an intervening text part or another user turn.
  if (parts[0] === part && parts.length === reminder.images.length + 1 && parts.slice(1).every((item, index) => {
    const media = item.inlineData || item.inline_data || item.fileData || item.file_data;
    const ref = reminder.images[index], uri = media?.fileUri || media?.file_uri;
    const verified = uri ? uri === ref.uri : ref.dataHash && mediaHash(media?.data) === ref.dataHash;
    return !item.text && ref.mimeType === (media?.mimeType || media?.mime_type) && verified;
  })) {
    parts.push({ text: reminder.text });
    return '';
  }
  return '\n\n' + reminder.text + '\n';
}

module.exports = { checkpointContext, summaryOccurrences, summaryFrame, imageReminder, placeReminder, PREAMBLE };
