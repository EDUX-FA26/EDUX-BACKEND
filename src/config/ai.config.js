// Provider configuration is read at call time (dotenv is loaded by the server).
function number(name, fallback, min, max, integer = true) {
  const raw = process.env[name]?.trim();
  const value = raw ? Number(raw) : fallback;
  if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    throw new Error('AI_CONFIG_INVALID_' + name);
  }
  return value;
}

function getProvider() {
  const provider = (process.env.AI_PROVIDER || 'gemini').trim().toLowerCase();
  if (!['gemini', 'ollama', 'rule_based'].includes(provider)) throw new Error('AI_PROVIDER_INVALID');
  return provider;
}

function getFallbackProvider() {
  const provider = (process.env.AI_FALLBACK_PROVIDER || 'rule_based').trim().toLowerCase();
  if (!['gemini', 'rule_based'].includes(provider)) throw new Error('AI_FALLBACK_PROVIDER_INVALID');
  return provider;
}

function getOllamaConfig() {
  const baseUrl = (process.env.OLLAMA_BASE_URL || 'http://localhost:11434').trim().replace(/\/+$/, '');
  const url = new URL(baseUrl);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
      url.username || url.password || url.hash || url.search) throw new Error('OLLAMA_BASE_URL_INVALID');
  const gatewayToken = process.env.AI_GATEWAY_TOKEN?.trim() || '';
  const accessId = process.env.CF_ACCESS_CLIENT_ID?.trim() || '';
  const accessSecret = process.env.CF_ACCESS_CLIENT_SECRET?.trim() || '';
  if (Boolean(accessId) !== Boolean(accessSecret)) throw new Error('OLLAMA_ACCESS_CONFIG_INCOMPLETE');
  if (!loopback && !gatewayToken && !accessId) throw new Error('OLLAMA_REMOTE_AUTH_REQUIRED');
  return {
    baseUrl,
    model: (process.env.OLLAMA_MODEL || 'qwen3:4b-instruct').trim(),
    timeoutMs: number('OLLAMA_TIMEOUT_MS', 240000, 1000, 600000),
    numCtx: number('OLLAMA_NUM_CTX', 8192, 1024, 32768),
    numPredict: number('OLLAMA_NUM_PREDICT', 1536, 64, 8192),
    temperature: number('OLLAMA_TEMPERATURE', 0.1, 0, 2, false),
    concurrency: number('AI_MAX_CONCURRENT_REQUESTS', 1, 1, 8),
    maxQueued: number('AI_MAX_QUEUED_REQUESTS', 12, 0, 100),
    gatewayToken, accessId, accessSecret,
  };
}

function isAiEnabled(geminiKey = process.env.GEMINI_API_KEY) {
  const provider = getProvider();
  return provider === 'ollama' || (provider === 'gemini' && Boolean(geminiKey));
}

function providerCacheKey() {
  const provider = getProvider();
  const model = provider === 'ollama' ? getOllamaConfig().model :
    provider === 'gemini' ? (process.env.STUDY_PLAN_AI_MODEL || process.env.GEMINI_MODEL || 'default') : 'none';
  return provider + ':' + model + ':' + getFallbackProvider();
}

module.exports = { getProvider, getFallbackProvider, getOllamaConfig, isAiEnabled, providerCacheKey };
