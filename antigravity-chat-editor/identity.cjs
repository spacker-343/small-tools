'use strict';

// Some completed native replies omit messageId but retain the content identity
// shared by the rendered step and the language server's trajectory record.
function responseId(response, metadata) {
  if (typeof response?.messageId === 'string' && response.messageId) return response.messageId;
  if (typeof metadata?.modelApiContentId === 'string' && metadata.modelApiContentId) return 'content:' + metadata.modelApiContentId;
  return null;
}

function responseIds(response, metadata) {
  const ids = [responseId(response, metadata)];
  const content = metadata?.modelApiContentId;
  if (typeof content === 'string' && content) {
    ids.push('content:' + content);
    // Native retention drops messageId, but preserves its value in contentId.
    // A different live messageId must not be overridden by this legacy alias.
    if (!response?.messageId) ids.push(content);
  }
  return [...new Set(ids.filter(Boolean))];
}

function matchesResponse(response, metadata, id) {
  return typeof id === 'string' && responseIds(response, metadata).includes(id);
}

module.exports = { responseId, responseIds, matchesResponse };
