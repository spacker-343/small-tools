'use strict';
const { TextDecoder } = require('node:util');

// The local RPC returns the complete remaining trajectory, not a bounded page.
// Parse one step at a time to avoid buffering and copying the entire JSON body.
function createTrajectoryReader({ maxBytes = 256 * 1024 * 1024,
  maxStepBytes = 32 * 1024 * 1024, maxSteps = 100000, selectStep } = {}) {
  const decoder = new TextDecoder('utf-8', { fatal: true }), steps = [];
  let bytes = 0, prefix = '', suffix = '', phase = 'prefix', afterComma = false;
  let depth = 0, quoted = false, escaped = false, fragments = [], stepBytes = 0;
  const invalid = () => { throw new Error('本地会话数据不完整或格式不兼容'); };
  function append(fragment) {
    stepBytes += Buffer.byteLength(fragment);
    if (stepBytes > maxStepBytes) throw new Error('单条会话步骤超过读取上限（32 MiB）');
    fragments.push(fragment);
  }
  function consume(text) {
    let fragmentStart = phase === 'step' ? 0 : -1;
    for (let i = 0; i < text.length; i++) {
      const char = text[i];
      if (phase === 'prefix') {
        prefix += char;
        if (prefix.length > 1024) invalid();
        if (/^\s*\{\s*"steps"\s*:\s*\[$/.test(prefix)) phase = 'item';
        continue;
      }
      if (phase === 'suffix') {
        suffix += char;
        if (suffix.length > 1024) invalid();
        continue;
      }
      if (phase === 'separator') {
        if (/[ \t\r\n]/.test(char)) continue;
        if (char === ',') { phase = 'item'; afterComma = true; continue; }
        if (char === ']') { phase = 'suffix'; suffix = ']'; continue; }
        invalid();
      }
      if (phase === 'item') {
        if (/[ \t\r\n]/.test(char)) continue;
        if (char === ']' && !afterComma) { phase = 'suffix'; suffix = ']'; continue; }
        if (char !== '{') invalid();
        if (steps.length >= maxSteps) throw new Error('会话步骤超过读取上限');
        phase = 'step'; fragmentStart = i; depth = 0; quoted = false; escaped = false;
      }
      if (quoted) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') quoted = false;
      } else if (char === '"') quoted = true;
      else if (char === '{' || char === '[') depth++;
      else if (char === '}' || char === ']') depth--;
      if (!quoted && depth === 0) {
        append(text.slice(fragmentStart, i + 1));
        const step = JSON.parse(fragments.join(''));
        steps.push(selectStep ? selectStep(step) : step);
        fragments = []; stepBytes = 0; fragmentStart = -1; phase = 'separator';
      }
    }
    if (phase === 'step' && fragmentStart >= 0) append(text.slice(fragmentStart));
  }
  return {
    write(chunk) {
      bytes += chunk.length;
      if (bytes > maxBytes) throw new Error('会话数据超过流式读取上限（256 MiB）');
      consume(decoder.decode(chunk, { stream: true }));
    },
    finish() {
      consume(decoder.decode());
      if (phase === 'prefix') {
        const empty = JSON.parse(prefix);
        if (!empty || Array.isArray(empty) || typeof empty !== 'object' || Object.keys(empty).length) invalid();
        return { steps: [] };
      }
      if (phase !== 'suffix' || !/^\]\s*}\s*$/.test(suffix)) invalid();
      const envelope = JSON.parse(prefix + suffix);
      if (!Array.isArray(envelope.steps) || Object.keys(envelope).length !== 1) invalid();
      return { steps };
    },
  };
}
module.exports = { createTrajectoryReader };
