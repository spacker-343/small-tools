'use strict';
const zlib = require('node:zlib');
const LIMIT = 8 * 1024 * 1024;
function responseError(code, message, diagnostics) {
  const error = new Error(message); error.code = code; error.responseDiagnostics = diagnostics; return error;
}
const refusals = new Set(['PROMPT_BLOCKED', 'SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT',
  'SPII', 'IMAGE_SAFETY', 'IMAGE_PROHIBITED_CONTENT', 'IMAGE_RECITATION', 'MODEL_ARMOR']);
// Only retain known protocol enums. Never log free-form provider feedback.
const promptBlocks = new Set(['SAFETY', 'OTHER', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'IMAGE_SAFETY', 'MODEL_ARMOR']);
function finishCode(reason) {
  if (reason === 'MALFORMED_FUNCTION_CALL') return 'EDIT_SUMMARY_MALFORMED_CALL';
  if (reason === 'MAX_TOKENS' || reason === 'CONTINUATION') return 'EDIT_SUMMARY_TRUNCATED';
  // An unknown termination is never usable or retried. It does not by itself
  // establish a refusal for later requests at the same checkpoint.
  return refusals.has(reason) ? 'EDIT_SUMMARY_REJECTED' : 'EDIT_SUMMARY_STOPPED';
}
function finishError(reason, diagnostics) {
  return responseError(finishCode(reason), '摘要模型未完整生成：' + reason, { ...diagnostics, finishReason: reason });
}
function rejected(response) {
  if (response?.promptFeedback?.blockReason && response.promptFeedback.blockReason !== 'BLOCK_REASON_UNSPECIFIED') return 'PROMPT_BLOCKED';
  const reason = response?.candidates?.find(item => (item.index ?? 0) === 0)?.finishReason;
  return reason && !['STOP', 'FINISH_REASON_UNSPECIFIED'].includes(reason) ? (/^[A-Z_]{1,64}$/.test(reason) ? reason : 'UNKNOWN') : null;
}
// Only reject from intact events already received. This never authorizes partial
// output, even when transport termination obscures the rest of the response.
function findResponseRejection(buffer, headers = {}) {
  try {
    const options = { maxOutputLength: LIMIT, finishFlush: zlib.constants.Z_SYNC_FLUSH };
    if (headers['content-encoding'] === 'gzip') buffer = zlib.gunzipSync(buffer, options);
    else if (headers['content-encoding'] === 'deflate') buffer = zlib.inflateSync(buffer, options);
    else if (headers['content-encoding'] === 'br') buffer = zlib.brotliDecompressSync(buffer, {
      maxOutputLength: LIMIT, finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH });
    if (buffer.length > LIMIT) return null;
    const text = buffer.toString('utf8');
    let values;
    if (/^\s*[\[{]/.test(text)) { const value = JSON.parse(text); values = Array.isArray(value) ? value : [value]; }
    else values = text.replace(/\r\n?/g, '\n').split('\n\n').slice(0, -1).flatMap(event => {
      const data = event.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /, '')).join('\n');
      try { return [JSON.parse(data)]; } catch { return []; }
    });
    // A later explicit block or truncation always wins over a format error.
    let malformed, terminal, serviceError = false;
    for (const value of values) {
      const response = value?.response || value;
      if (value?.error || response?.error) serviceError = true;
      const reason = rejected(response);
      if (!reason) continue;
      const error = finishError(reason, { bytes: buffer.length });
      if (reason === 'PROMPT_BLOCKED' && promptBlocks.has(response?.promptFeedback?.blockReason)) {
        error.responseDiagnostics.blockReason = response.promptFeedback.blockReason;
      }
      if (error.code === 'EDIT_SUMMARY_REJECTED') return error;
      if (error.code === 'EDIT_SUMMARY_MALFORMED_CALL') malformed = error;
      else terminal = error;
    }
    if (terminal) return terminal;
    if (serviceError) return responseError('EDIT_SUMMARY_SERVICE_ERROR', '摘要模型返回错误', { bytes: buffer.length });
    return malformed || null;
  } catch {}
  return null;
}
function extractText(buffer, headers = {}) {
  const rejection = findResponseRejection(buffer, headers);
  if (rejection) throw rejection;
  const diagnostics = { bytes: buffer.length, events: 0, textChars: 0, stop: false, done: false };
  const fail = (code, message) => { throw responseError(code, message, { ...diagnostics }); };
  if (buffer.length > LIMIT) fail('EDIT_SUMMARY_TOO_LARGE', '摘要响应过大');
  try {
    const options = { maxOutputLength: LIMIT };
    if (headers['content-encoding'] === 'gzip') buffer = zlib.gunzipSync(buffer, options);
    else if (headers['content-encoding'] === 'br') buffer = zlib.brotliDecompressSync(buffer, options);
    else if (headers['content-encoding'] === 'deflate') buffer = zlib.inflateSync(buffer, options);
    else if (headers['content-encoding'] && headers['content-encoding'] !== 'identity') fail('EDIT_SUMMARY_ENCODING', '摘要响应编码不兼容');
  } catch (error) {
    if (error.code?.startsWith('EDIT_SUMMARY_')) throw error;
    fail(error.code === 'ERR_BUFFER_TOO_LARGE' ? 'EDIT_SUMMARY_TOO_LARGE' : 'EDIT_SUMMARY_INCOMPLETE', '摘要压缩响应不完整或超过大小限制');
  }
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buffer); }
  catch { fail('EDIT_SUMMARY_INCOMPLETE', '摘要响应包含不完整的 UTF-8 数据'); }
  let result = '';
  const parse = value => {
    try { return JSON.parse(value); }
    catch { fail('EDIT_SUMMARY_INCOMPLETE', '摘要响应 JSON 不完整'); }
  };
  const consume = message => {
    diagnostics.events++;
    if (!message || typeof message !== 'object' || Array.isArray(message)) fail('EDIT_SUMMARY_PROTOCOL', '摘要响应结构不兼容');
    const response = message.response || message;
    if (message.error || response.error) fail('EDIT_SUMMARY_SERVICE_ERROR', '摘要模型返回错误');
    const block = response.promptFeedback?.blockReason;
    if (block && block !== 'BLOCK_REASON_UNSPECIFIED') fail('EDIT_SUMMARY_REJECTED', '摘要模型拒绝生成');
    // A finish event for another candidate must not validate candidate zero.
    const candidate = response.candidates?.find(item => (item.index ?? 0) === 0);
    if (!candidate) return;
    const reason = candidate.finishReason;
    if (reason && !['STOP', 'FINISH_REASON_UNSPECIFIED'].includes(reason)) {
      throw finishError(/^[A-Z_]{1,64}$/.test(reason) ? reason : 'UNKNOWN', diagnostics);
    }
    for (const part of candidate.content?.parts || []) {
      if (part.thought || typeof part.text !== 'string') continue;
      if ((diagnostics.stop || diagnostics.done) && part.text) fail('EDIT_SUMMARY_PROTOCOL', '摘要完成标记之后出现正文');
      result += part.text; diagnostics.textChars += part.text.length;
    }
    if (reason === 'STOP') diagnostics.stop = true;
  };
  if (/^\s*[\[{]/.test(text)) {
    diagnostics.format = 'json';
    const value = parse(text); (Array.isArray(value) ? value : [value]).forEach(consume);
  } else {
    diagnostics.format = 'sse';
    // SSE accepts CR, LF and CRLF. The final event also needs its blank line.
    const events = text.replace(/\r\n?/g, '\n').split('\n\n');
    for (let index = 0; index < events.length; index++) {
      const lines = events[index].split('\n');
      const data = lines.filter(line => line === 'data' || line.startsWith('data:'))
        .map(line => line.slice(5).replace(/^ /, '')).join('\n');
      if (!data) continue;
      if (index === events.length - 1) fail('EDIT_SUMMARY_INCOMPLETE', '摘要响应末尾事件不完整');
      if (data === '[DONE]') { diagnostics.done = true; continue; }
      consume(parse(data));
    }
  }
  if (!diagnostics.stop && !diagnostics.done) fail('EDIT_SUMMARY_INCOMPLETE', '摘要响应缺少完成标记，已保留完成的分段，请重试');
  if (!result.trim()) fail('EDIT_SUMMARY_EMPTY', '摘要模型未返回可用文本');
  return result.trim();
}
module.exports = { extractText, findResponseRejection, finishCode };
