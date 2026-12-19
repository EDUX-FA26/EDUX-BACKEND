const { getOllamaConfig } = require('../../config/ai.config');
const { normalizeSchema, conforms } = require('../aiOutput.validator');
const { enqueue } = require('../aiQueue');

async function chat({ messages, schema, temperature, maxOutputTokens, timeoutMs }) {
  const config = getOllamaConfig();
  if (!Array.isArray(messages) || !messages.length || messages.some(m =>
    !['system', 'user', 'assistant'].includes(m.role) || typeof m.content !== 'string')) {
    throw new Error('OLLAMA_MESSAGES_INVALID');
  }
  const deadline = Date.now() + Math.min(timeoutMs || config.timeoutMs, config.timeoutMs);
  const format = schema ? normalizeSchema(schema) : null;
  const headers = { 'Content-Type': 'application/json' };
  if (config.gatewayToken) headers.Authorization = 'Bearer ' + config.gatewayToken;
  if (config.accessId) {
    headers['CF-Access-Client-Id'] = config.accessId;
    headers['CF-Access-Client-Secret'] = config.accessSecret;
  }
  const body = {
    model: config.model, messages, stream: false,
    options: {
      temperature: temperature ?? config.temperature,
      num_ctx: config.numCtx,
      num_predict: Math.min(maxOutputTokens || config.numPredict, config.numPredict),
    },
    ...(format ? { format } : {}),
  };
  return enqueue(async () => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('OLLAMA_TIMEOUT');
    try {
      const response = await fetch(config.baseUrl + '/api/chat', {
        method: 'POST', headers, body: JSON.stringify(body),
        signal: AbortSignal.timeout(remaining), redirect: 'error',
      });
      if (!response.ok) throw new Error('OLLAMA_HTTP_ERROR_' + response.status);
      const result = await response.json();
      if (result.done !== true || result.done_reason === 'length') throw new Error('OLLAMA_INCOMPLETE_RESPONSE');
      const text = result.message?.content?.trim();
      if (!text) throw new Error('OLLAMA_EMPTY_RESPONSE');
      let parsed = null;
      if (format) {
        try { parsed = JSON.parse(text); } catch { throw new Error('OLLAMA_INVALID_JSON'); }
        if (!conforms(parsed, format)) throw new Error('OLLAMA_SCHEMA_MISMATCH');
      }
      return {
        provider: 'ollama', model: result.model || config.model, text, parsed,
        metadata: {
          totalDurationMs: (result.total_duration || 0) / 1e6,
          promptTokens: result.prompt_eval_count || 0,
          outputTokens: result.eval_count || 0,
          tokensPerSecond: result.eval_count && result.eval_duration
            ? result.eval_count / (result.eval_duration / 1e9) : null,
        },
      };
    } catch (error) {
      if (error.name === 'AbortError' || error.name === 'TimeoutError') throw new Error('OLLAMA_TIMEOUT');
      throw error;
    }
  }, { limit: config.concurrency, maxQueued: config.maxQueued, deadline });
}

module.exports = { chat };
