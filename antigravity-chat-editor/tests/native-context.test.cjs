'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildEditPlan, applyRebuiltSummary } = require('../history.cjs');
const { checkpointContext } = require('../native-context.cjs');
const { LOGS_FOOTER } = require('./native-context.cjs');
const ID = '11111111-1111-4111-8111-111111111111';

function sample({ media = true, artifacts = true, subagents = true, background = true, limited = false } = {}) {
  const summary = '<summary>COMPRESSED_ORIGINAL';
  const requests = [{ text: 'Continue' }];
  let requestText = '1. Continue';
  if (media) {
    requests.push({ media: [{ mimeType: 'image/png', uri: 'C:/work/pasted.png', thumbnail: 'PRIVATE_BASE64' }] });
    requestText += '\n2.\n  - [Attachment: image/png (C:/work/pasted.png)]';
  }
  const cp = { sessionSummary: summary, includedStepIndexEnd: 1, capturedUserRequests: requests };
  let tail = '';
  if (artifacts) {
    cp.artifactSnapshots = [
      { artifactName: 'older', artifactAbsoluteUri: 'file:///C:/work/older.md', lastEdited: '2026-11-29T02:18:15.123000001Z' },
      { artifactName: 'newer', artifactAbsoluteUri: 'file:///C:/work/newer.md', lastEdited: '2026-11-29T02:18:15.123000003Z' }];
    tail += '\n\n# Artifacts\nYou have the 2 following artifacts written to the artifacts directory:\n' +
      '[ARTIFACT: newer]\nPath: file:///C:/work/newer.md\nLast Edited: 2026-11-29T02:18:15Z\n' +
      '[ARTIFACT: older]\nPath: file:///C:/work/older.md\nLast Edited: 2026-11-29T02:18:15Z';
  }
  if (subagents) {
    cp.subagentSnapshots = [{ spec: { typeName: 'worker', role: 'Worker "quoted" {role}' },
      result: { conversationId: 'child-a', workspaceUris: ['file:///C:/work'] } }];
    cp.totalSubagentCount = limited ? 4 : 1;
    tail += `\n\n# Subagents (${cp.totalSubagentCount} total)\n` +
      (limited ? 'The following subagents were spawned during this conversation (up to 1).' : 'The following subagents were spawned during this conversation.') +
      '\nView the conversation log to see the full conversation with the subagent and use send_message with the conversation_id to communicate with them.\n\n' +
      JSON.stringify(cp.subagentSnapshots[0], null, 2);
  }
  if (background) {
    cp.runningTaskSnapshots = [{ taskId: 'task-a', description: 'A } brace and\nnew line', isDaemon: true }];
    tail += '\n\n# Running Background Tasks\nThe following background tasks were running at the time this checkpoint was created.\n' +
      'Use the manage_task tool to interact with them (e.g. to kill them or check their status).\n\n' + JSON.stringify(cp.runningTaskSnapshots[0], null, 2);
  }
  tail += LOGS_FOOTER + '\n</CONTEXT_SUMMARY>';
  const prefix = '<CONTEXT_SUMMARY>\nThe following is a summary of the conversation history that has been truncated to fit within the context window:\n\n' +
    'This summary was generated at 2026-11-29T10:58:30+08:00.\n\n' +
    '# User Requests\nThe following were the most recent user requests in chronological order:\n' + requestText + '\n\n# Previous Session Summary:\n';
  const body = { requestId: 'agent/' + ID + '/turn', request: { contents: [{ role: 'user', parts: [{ text: prefix + summary + tail }] }] } };
  const rules = [{ key: ID + '/a', cascadeId: ID, messageId: 'a', original: 'OLD_REPLY', text: '**EDITED_REPLY**' }];
  const steps = [{ status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { messageId: 'a', response: 'OLD_REPLY' } },
    { status: 'CORTEX_STEP_STATUS_DONE', checkpoint: cp }];
  return { steps, rules, body, cp, prefix, tail };
}

test('supports every combination of native media, artifacts, subagents and background tasks', () => {
  for (let flags = 0; flags < 16; flags++) {
    const x = sample({ media: !!(flags & 1), artifacts: !!(flags & 2), subagents: !!(flags & 4), background: !!(flags & 8) });
    const before = structuredClone(x.steps), plan = buildEditPlan(x.steps, x.rules, x.body);
    assert.equal(plan.compaction?.checkpoint, 1, 'section combination ' + flags);
    assert.equal(plan.rules.length, 0);
    applyRebuiltSummary(x.body, plan.compaction, 'UPDATED_SUMMARY');
    const sent = x.body.request.contents[0].parts[0].text;
    assert.ok(sent.startsWith(x.prefix)); assert.ok(sent.endsWith(x.tail));
    assert.ok(sent.includes('**EDITED_REPLY**')); assert.ok(!sent.includes('COMPRESSED_ORIGINAL'));
    assert.deepEqual(x.steps, before);
  }
});

test('supports a native limited subagent list and excludes thumbnail payloads from summary context', () => {
  const x = sample({ limited: true });
  assert.equal(buildEditPlan(x.steps, x.rules, x.body).compaction?.checkpoint, 1);
  assert.ok(!JSON.stringify(checkpointContext(x.cp)).includes('PRIVATE_BASE64'));
  assert.equal(x.cp.capturedUserRequests[1].media[0].thumbnail, 'PRIVATE_BASE64');
});

test('supports multiple attachments with or without accompanying user text', () => {
  for (const text of [undefined, 'Two screenshots']) {
    const x = sample();
    x.cp.capturedUserRequests[1].text = text;
    x.cp.capturedUserRequests[1].media.push({ mimeType: 'image/jpeg', uri: 'C:/work/second.jpg' });
    x.body.request.contents[0].parts[0].text = x.body.request.contents[0].parts[0].text.replace(
      '2.\n  - [Attachment: image/png (C:/work/pasted.png)]',
      '2.' + (text ? ' ' + text : '') + '\n  - [Attachment: image/png (C:/work/pasted.png)]\n  - [Attachment: image/jpeg (C:/work/second.jpg)]');
    assert.equal(buildEditPlan(x.steps, x.rules, x.body).compaction?.checkpoint, 1);
  }
});

test('mixed inline images and omitted ZIP attachments keep the native envelope and exact edited history', () => {
  const x = sample({ subagents: false });
  const zip = { mimeType: 'application/zip', uri: 'C:/work/upload (1).zip', displayName: '项目 版本.zip' };
  x.cp.capturedUserRequests.push({ text: 'Next', media: [zip] });
  const line = '3. Next\n  - [Attachment omitted: application/zip (C:/work/upload (1).zip, uploaded as "项目 版本.zip"); read it from that path if needed]';
  const part = x.body.request.contents[0].parts[0];
  part.text = part.text.replace('\n\n# Previous', '\n' + line + '\n\n# Previous');
  const before = part.text;
  for (const token of ['项目 版本.zip', 'application/zip', 'C:/work/upload (1).zip', 'read it from that path if needed']) {
    part.text = before.replace(token, 'other');
    assert.equal(buildEditPlan(x.steps, x.rules, x.body).compaction, undefined);
  }
  part.text = before;
  const plan = buildEditPlan(x.steps, x.rules, x.body);
  assert.equal(plan.compaction?.checkpoint, 1);
  applyRebuiltSummary(x.body, plan.compaction, 'UPDATED_SUMMARY');
  assert.ok(part.text.includes(line) && part.text.endsWith(x.tail));
  assert.ok(part.text.includes('**EDITED_REPLY**') && !part.text.includes('COMPRESSED_ORIGINAL'));
});

test('rejects mismatched native attachments, artifacts, subagents and running task snapshots', () => {
  for (const change of [
    cp => { cp.capturedUserRequests[1].media[0].uri = 'C:/work/different.png'; },
    cp => { cp.artifactSnapshots[0].artifactAbsoluteUri = 'file:///C:/work/different.md'; },
    cp => { cp.subagentSnapshots[0].result.conversationId = 'different'; },
    cp => { cp.runningTaskSnapshots[0].taskId = 'different'; },
    cp => { cp.artifactSnapshots[0].lastEdited = 'invalid'; },
  ]) {
    const x = sample(); change(x.cp);
    assert.equal(buildEditPlan(x.steps, x.rules, x.body).compaction, undefined);
  }
});

test('rejects unknown trailing sections and a media preface quoted by an unrelated user', () => {
  const unknown = sample();
  unknown.body.request.contents[0].parts[0].text = unknown.body.request.contents[0].parts[0].text.replace('</CONTEXT_SUMMARY>', '\n# Unknown Section\nquoted data\n</CONTEXT_SUMMARY>');
  assert.equal(buildEditPlan(unknown.steps, unknown.rules, unknown.body).compaction, undefined);
  const quote = sample();
  quote.body.request.contents[0].parts[0].text = quote.body.request.contents[0].parts[0].text.replace('# User Requests', 'A user quotation\n# User Requests');
  assert.equal(buildEditPlan(quote.steps, quote.rules, quote.body).compaction, undefined);
});
