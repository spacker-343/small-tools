'use strict';
// Native language-server footer template, copied without user conversation data.
const LOGS_FOOTER = '\n\n# Conversation Logs\nStart with the compact transcript; if a step has `truncated_fields`, read only that specific line in `transcript_full.jsonl`:\n' +
  '- `<appDataDir>/brain/<conversation-id>/.system_generated/logs/transcript.jsonl`\n' +
  '- `<appDataDir>/brain/<conversation-id>/.system_generated/logs/transcript_full.jsonl`';
module.exports = { LOGS_FOOTER };
