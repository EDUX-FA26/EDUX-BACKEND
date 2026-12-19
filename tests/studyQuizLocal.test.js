const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const day = { day: 4, topicId: 'topic', topicName: 'Tối ưu hóa Truy vấn & Caching', activity: 'practice', subjectId: 'subject', contentStatus: 'pending' };
let sources, cards, calls, saved, checks, fail, duplicate;
const repo = {
    findDayForStudent: async () => day,
    findDiagnosticSources: async () => sources,
    saveGeneratedQuestions: async payload => { saved = payload; return { created: true }; },
    findPublicDayQuestions: async () => saved.questions.map(({ question, options }) => ({ question, options })),
};
const original = Module._load;
Module._load = function(request, ...args) {
    if (request === './studyPlannerContent.repository') return repo;
    if (request === './learning.repository') return { isStudentActiveInSubject: async () => true };
    if (request === '../topics/topicSimilar.repository') return { findSourceFlashcard: async id => cards[id] };
    if (request === './advancedMathQuality.validator') return { checkAdvancedMathQuestion: item => { checks.push(item); } };
    if (request === '../../config/ai.config') return { getProvider: () => 'ollama' };
    if (request === '../../config/gemini.config') return {
        askAI: async (prompt, options) => {
            calls.push({prompt, options});
            if (fail) throw new Error('OLLAMA_TIMEOUT');
            return { provider: 'ollama', parsed: { questions: Array.from({length: 5}, (_, i) => ({
                q: duplicate ? 'Cùng một câu hỏi' : 'Câu hỏi mới ' + i, o: ['Bộ đệm','Chỉ mục','Tệp','Bảng'], a: 'A', e: 'Giải thích ngắn.', m: null,
            })) }};
        },
        askGemini: async () => { throw new Error('Legacy generation should not run for local'); },
    };
    return original.call(this, request, ...args);
};
let service;
try { service = require('../src/modules/learning/studyPlannerContent.service'); }
finally { Module._load = original; }

function reset(count = 0) {
    sources = []; cards = {}; calls = []; checks = []; saved = null; fail = false; duplicate = false;
    for (let i=0; i<count; i++) {
        const id = 'card' + i;
        sources.push({flashcardId:id});
        cards[id] = { id, is_active: true, deck_is_active: true, subject_id: day.subjectId, type:'multiple_choice', question: 'Câu hỏi nguồn ' + i, answer: 'B', options: ['Một','Hai','Ba','Bốn'], explanation: 'Giải thích nguồn.' };
    }
}
const generate = () => service.generateDay('day', 'student', 'school');

test('local compact output expands into five checked MCQs in one bounded call', async () => {
    reset();
    const result = await generate();
    assert.equal(result.questionCount, 5);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.timeoutMs, 150000);
    assert.equal(calls[0].options.maxOutputTokens, 1100);
    assert.equal(calls[0].options.schema.properties.questions.minItems, 5);
    assert.equal(calls[0].options.schema.properties.questions.maxItems, 5);
    assert.ok(calls[0].prompt.includes(day.topicName));
    assert.ok(calls[0].prompt.length < 1800);
    assert.equal(checks.length, 5);
    assert.deepEqual(saved.questions[0].options.map(o => o.key), ['A','B','C','D']);
    assert.equal(saved.questions[0].answer, 'A');
    assert.equal(result.questions[0].answer, undefined);
});

test('source-based local generation includes the selected card', async () => {
    reset(1);
    const result = await generate();
    assert.equal(result.questionCount, 5);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].prompt.includes(cards.card0.question));
    assert.equal(saved.sourceFlashcardId, 'card0');
});

test('local timeout without bank returns failure without fictional questions or retry', async () => {
    reset(); fail = true;
    await assert.rejects(generate, error => error.message === 'AI_GENERATION_FAILED' && error.status === 503);
    assert.equal(calls.length, 1); assert.equal(saved, null);
});

test('duplicate generated questions cannot silently become a ready quiz', async () => {
    reset(); duplicate = true;
    await assert.rejects(generate, /AI_GENERATION_FAILED/);
    assert.equal(calls.length, 1); assert.equal(saved, null);
});

test('local timeout with five valid topic cards returns real bank with immediate provenance', async () => {
    reset(5); fail = true;
    const result = await generate();
    assert.equal(calls.length, 1); assert.equal(result.generationSource, 'flashcard_bank');
    assert.equal(saved.questions.length, 5);
    assert.equal(saved.questions[0].answer, 'B');
    assert.equal(new Set(saved.questions.map(q => q.question)).size, 5);
});

test('small bank does not repeat or invent questions after failure', async () => {
    reset(2); fail = true;
    await assert.rejects(generate, /AI_GENERATION_FAILED/);
    assert.equal(calls.length, 1); assert.equal(saved, null);
});
