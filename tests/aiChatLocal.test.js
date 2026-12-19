const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

let calls = [];
let aiCalls = [];
let enabled = true;
let failAI = false;
const schoolId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const userId = 'student-a';
const pool = {
  async query(sql, params) {
    calls.push({ sql, params });
    if (sql.includes('FROM flashcard_reviews fr')) {
      assert.match(sql, /JOIN flashcards fc ON fc\.id = fr\.flashcard_id/);
      assert.match(sql, /JOIN flashcard_decks fd ON fd\.id = fc\.deck_id/);
      assert.doesNotMatch(sql, /fr\.deck_id/);
      assert.match(sql, /fr\.school_id = \$2::uuid/);
      assert.match(sql, /fc\.school_id = \$2::uuid/);
      assert.match(sql, /fd\.school_id = \$2::uuid/);
      assert.deepEqual(params, [userId, schoolId]);
      return { rows: [{ total_reviews: 2, needs_review: 1, mastered: 1 }] };
    }
    return { rows: [] };
  },
};
const originalLoad = Module._load;
Module._load = function(request, ...args) {
  if (request === '../../config/db.config') return { pool };
  if (request === '../../config/ai.config') return { isAiEnabled: () => enabled };
  if (request === '../../config/gemini.config') return { askAI: async (prompt, options) => {
    aiCalls.push({ prompt, options });
    if (failAI) throw new Error('OLLAMA_TIMEOUT');
    return { provider: 'ollama', model: 'qwen3:4b-instruct', text: 'OOP là lập trình hướng đối tượng.' };
  } };
  return originalLoad.call(this, request, ...args);
};
let service;
let repository;
try {
  service = require('../src/modules/ai-chat/aiChat.service');
  repository = require('../src/modules/ai-chat/aiChat.repository');
} finally { Module._load = originalLoad; }

const tenant = { userId, schoolId };
function reset() { calls = []; aiCalls = []; enabled = true; failAI = false; }

test('review query joins through flashcards and scopes all three tables', async () => {
  reset();
  const result = await repository.getStudentContext(userId, schoolId);
  assert.equal(result.flashcardReviews[0].needs_review, 1);
  assert.equal(calls.length, 10);
});

test('general academic question calls Qwen without student records', async () => {
  reset();
  const result = await service.answer('Giải thích OOP là gì?', tenant);
  assert.equal(result.source, 'ollama');
  assert.equal(result.model, 'qwen3:4b-instruct');
  assert.equal(calls.length, 0);
  assert.equal(aiCalls.length, 1);
  assert.equal(aiCalls[0].options.maxOutputTokens, 256);
  assert.ok(!aiCalls[0].prompt.includes(schoolId));
});

test('concept question with an educational keyword still uses AI', async () => {
  reset();
  const result = await service.answer('Flashcard là gì?', tenant);
  assert.equal(result.source, 'ollama');
  assert.equal(calls.length, 0);
});

test('personal assignments remain tenant-scoped deterministic data', async () => {
  reset();
  const result = await service.answer('Bài tập sắp tới là gì?', tenant);
  assert.equal(result.source, 'context');
  assert.equal(aiCalls.length, 0);
  assert.equal(calls.length, 10);
  assert.ok(calls.every(c => c.params.includes(schoolId)));
});

test('missing tenant fails closed before SQL or model calls', async () => {
  reset();
  await assert.rejects(() => service.answer('OOP là gì?', { userId }), /SCHOOL_CONTEXT_REQUIRED/);
  assert.equal(aiCalls.length, 0);
  assert.equal(calls.length, 0);
});

test('disabled and failed providers produce explicit fallback', async () => {
  reset();
  enabled = false;
  assert.equal((await service.answer('OOP là gì?', tenant)).source, 'fallback');
  assert.equal(aiCalls.length, 0);
  enabled = true;
  failAI = true;
  assert.equal((await service.answer('OOP là gì?', tenant)).source, 'fallback');
  assert.equal(aiCalls.length, 1);
  assert.equal(calls.length, 0);
});
