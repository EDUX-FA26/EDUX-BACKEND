const config = require('../config/ai.config');
const ollama = require('./providers/ollama.provider');

// Cloud fallback is opt-in: student data is never sent to Gemini by default
// when Ollama is selected. Existing Gemini mode remains the default.
async function runWithProvider({ local, cloud, geminiKey = process.env.GEMINI_API_KEY }) {
  const provider = config.getProvider();
  if (provider === 'rule_based') throw new Error('AI_DISABLED');
  if (provider === 'gemini') return cloud();
  try {
    return await local();
  } catch (err) {
    if (config.getFallbackProvider() !== 'gemini' || !geminiKey) throw err;
    console.warn('[AI] Local inference unavailable; explicit Gemini fallback enabled.');
    return cloud();
  }
}

function localChat({ prompt, systemInstruction, ...options }) {
  const messages = [];
  if (systemInstruction) messages.push({ role: 'system', content: systemInstruction });
  messages.push({ role: 'user', content: prompt });
  return ollama.chat({ messages, ...options });
}

module.exports = { runWithProvider, localChat };
