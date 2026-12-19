/**
 * studyPlanAi.provider.js
 * Adapter tương tác với Google Gemini cho Phase 5C với strict timeout, feature flag và schema validation.
 */
const { normalizeGeminiModel, getGeminiClient } = require('../../config/gemini.config');
const { getProvider, isAiEnabled, getOllamaConfig } = require('../../config/ai.config');
const { runWithProvider, localChat } = require('../../ai/aiProvider');
const { z } = require('zod');
const {
  geminiPlanOutputSchema,
  geminiDayFeedbackOutputSchema,
} = require('./studyPlanAi.schema');
const {
  buildPlanInsightsPrompt,
  buildDayFeedbackPrompt,
} = require('./studyPlanAi.prompt');

function parseJsonCleanly(rawText) {
  if (typeof rawText !== 'string') return null;
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  try {
    return JSON.parse(cleaned);
  } catch (err) {
    return null;
  }
}

const CIRCUIT_BREAKER = {
  state: 'CLOSED', // 'CLOSED' | 'OPEN' | 'HALF_OPEN'
  consecutiveFailures: 0,
  lastFailureTime: 0,
  FAILURE_THRESHOLD: 3,
  COOLDOWN_MS: Number(process.env.STUDY_PLAN_AI_COOLDOWN_MS) || 60000, // 60 seconds
};

function canAttemptAiCall() {
  if (CIRCUIT_BREAKER.state === 'OPEN') {
    const elapsed = Date.now() - CIRCUIT_BREAKER.lastFailureTime;
    if (elapsed > CIRCUIT_BREAKER.COOLDOWN_MS) {
      CIRCUIT_BREAKER.state = 'HALF_OPEN';
      return true;
    }
    return false;
  }
  return true;
}

function recordAiSuccess() {
  CIRCUIT_BREAKER.state = 'CLOSED';
  CIRCUIT_BREAKER.consecutiveFailures = 0;
}

function recordAiFailure(err) {
  CIRCUIT_BREAKER.consecutiveFailures++;
  CIRCUIT_BREAKER.lastFailureTime = Date.now();
  if (CIRCUIT_BREAKER.consecutiveFailures >= CIRCUIT_BREAKER.FAILURE_THRESHOLD) {
    CIRCUIT_BREAKER.state = 'OPEN';
    console.warn(`[StudyPlanAiProvider] Circuit breaker TRIPPED to OPEN (${CIRCUIT_BREAKER.consecutiveFailures} failures). Fast-failing to rule-based for ${CIRCUIT_BREAKER.COOLDOWN_MS}ms.`);
  }
}

function sanitizeLogMessage(msg) {
  if (typeof msg !== 'string') return '';
  return msg.replace(/AIza[0-9A-Za-z-_]{35}/g, '[REDACTED_KEY]');
}

async function callWithTimeout(promiseFn, timeoutMs) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error('AI_TIMEOUT');
      err.code = 'ETIMEDOUT';
      reject(err);
    }, timeoutMs);
  });

  try {
    return await Promise.race([promiseFn(), timeoutPromise]);
  } finally {
    clearTimeout(timer);
  }
}

async function generateStructured(provider, prompt, schema) {
  if (!provider.isAiEnabled() || !canAttemptAiCall()) return null;
  try {
    const data = await runWithProvider({
      local: async () => {
        const result = await localChat({
          prompt, schema: z.toJSONSchema(schema), temperature: 0.2,
          timeoutMs: provider.getTimeoutMs(),
        });
        return { ...schema.parse(result.parsed), aiProvider: 'ollama', aiModel: result.model };
      },
      cloud: async () => {
        const ai = await getGeminiClient();
        const models = [...new Set([provider.getModelName(), 'gemini-2.5-flash', 'gemini-2.5-flash-lite'])];
        for (const model of models) {
          try {
            const response = await callWithTimeout(() => ai.models.generateContent({
              model, contents: prompt, config: { responseMimeType: 'application/json', temperature: 0.2 },
            }), Number(process.env.STUDY_PLAN_AI_TIMEOUT_MS) || 4000);
            const validated = schema.safeParse(parseJsonCleanly(response?.text));
            if (validated.success) return { ...validated.data, aiProvider: 'gemini', aiModel: model };
          } catch (err) {
            console.warn('[StudyPlanAiProvider] Cloud call failed:', err.code || err.name);
          }
        }
        throw new Error('STUDY_PLAN_AI_UNAVAILABLE');
      },
    });
    recordAiSuccess();
    return data;
  } catch (err) {
    recordAiFailure(err);
    console.warn('[StudyPlanAiProvider] AI unavailable; using rule-based:', err.code || err.name);
    return null;
  }
}

const StudyPlanAiProvider = {
  isAiEnabled() {
    return process.env.STUDY_PLAN_AI_ENABLED === 'true' && isAiEnabled();
  },

  getModelName() {
    const raw = process.env.STUDY_PLAN_AI_MODEL || process.env.GEMINI_MODEL || 'gemini-2.5-flash';
    return normalizeGeminiModel(raw.trim(), 'gemini-2.5-flash');
  },

  getTimeoutMs() {
    return Number(process.env.STUDY_PLAN_AI_TIMEOUT_MS) || (getProvider() === 'ollama' ? getOllamaConfig().timeoutMs : 4000);
  },

  getCircuitBreakerStatus() {
    return {
      state: CIRCUIT_BREAKER.state,
      consecutiveFailures: CIRCUIT_BREAKER.consecutiveFailures,
    };
  },

  resetCircuitBreakerForTesting() {
    CIRCUIT_BREAKER.state = 'CLOSED';
    CIRCUIT_BREAKER.consecutiveFailures = 0;
    CIRCUIT_BREAKER.lastFailureTime = 0;
  },

  generatePlanInsights(context) {
    return generateStructured(this, buildPlanInsightsPrompt(context), geminiPlanOutputSchema);
  },

  generateDayFeedback(context) {
    return generateStructured(this, buildDayFeedbackPrompt(context), geminiDayFeedbackOutputSchema);
  },
};

module.exports = StudyPlanAiProvider;

