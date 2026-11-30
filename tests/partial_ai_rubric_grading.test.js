const test = require('node:test');
const assert = require('node:assert/strict');

const {
  SELF_WRITTEN_NOTE,
  normalizeDeclarationItem,
  isCriterionDeclaredAiUsage,
  buildNormalizedRubricAuditForGrading,
} = require('../src/utils/aiAuditHelper');

const {
  buildDynamicGradingSystemInstruction,
  applyScoringGuardrails,
  generatePedagogicalFallbackResult,
} = require('../src/config/gemini.config');

test('normalizeDeclarationItem & isCriterionDeclaredAiUsage: treats NOT_DECLARED as undeclared self-written', () => {
  const normalized = normalizeDeclarationItem({
    aiTool: '',
    decision: 'NOT_DECLARED',
    prompt: '',
    responseSummary: '',
    reflection: '',
  });
  assert.equal(normalized.decision, 'Not Declared');
  assert.equal(normalized.isCompleted, false);
  assert.equal(isCriterionDeclaredAiUsage({ aiTool: '', decision: 'NOT_DECLARED' }), false);
  assert.equal(isCriterionDeclaredAiUsage({ aiTool: 'NO_AI', decision: 'Not Declared' }), false);
  assert.equal(isCriterionDeclaredAiUsage({ aiTool: 'Claude', decision: 'Partially Modified' }), true);
});

test('buildNormalizedRubricAuditForGrading: maps 2/5 DECLARED_AI_USAGE and 3/5 SELF_WRITTEN_NO_AI without dividing by 5', () => {
  const scopes = [
    {
      scope_title: 'Backend Module',
      scope_description: 'Order checkout logic',
      declarations: {
        decomposition: {
          aiTool: 'ChatGPT',
          decision: 'Partially Modified',
          prompt: 'Break down order processing',
          responseSummary: 'Suggested 4 steps',
          reflection: 'Merged validation and inventory check',
        },
        pattern_recognition: {
          aiTool: 'Claude',
          decision: 'Heavily Modified',
          prompt: 'Design repository pattern',
          responseSummary: 'Suggested Map lookup',
          reflection: 'Adapted to avoid N+1 query',
        },
        abstraction: {
          aiTool: '',
          decision: 'NOT_DECLARED',
          prompt: '',
          responseSummary: '',
          reflection: '',
        },
        algorithmic_thinking: {
          aiTool: '',
          decision: 'Not Declared',
          prompt: '',
          responseSummary: '',
          reflection: '',
        },
        reflection: {
          aiTool: '',
          decision: '',
          prompt: '',
          responseSummary: '',
          reflection: '',
        },
      },
    },
  ];

  const audit = buildNormalizedRubricAuditForGrading({ scopes, noAiUsed: false });

  assert.equal(audit.declaredAiCount, 2);
  assert.equal(audit.selfWrittenCount, 3);
  assert.equal(audit.totalCriteriaCount, 5);
  assert.equal(audit.declaredCompletenessAvg, 100);

  const [c1, c2, c3, c4, c5] = audit.scopes[0].criteria;
  assert.equal(c1.status, 'DECLARED_AI_USAGE');
  assert.equal(c1.aiToolUsed, 'ChatGPT');
  assert.equal(c2.status, 'DECLARED_AI_USAGE');
  assert.equal(c2.aiToolUsed, 'Claude');

  assert.equal(c3.status, 'SELF_WRITTEN_NO_AI');
  assert.equal(c3.note, SELF_WRITTEN_NOTE);
  assert.equal(c4.status, 'SELF_WRITTEN_NO_AI');
  assert.equal(c5.status, 'SELF_WRITTEN_NO_AI');
});

test('buildNormalizedRubricAuditForGrading: 0/5 criteria using AI avoids division by zero and marks 100% self-written', () => {
  const scopes = [
    {
      scope_title: 'Full Manual',
      declarations: {
        decomposition: { aiTool: '', decision: 'NOT_DECLARED', prompt: '', responseSummary: '', reflection: '' },
        pattern: { aiTool: '', decision: 'NOT_DECLARED', prompt: '', responseSummary: '', reflection: '' },
        abstraction: { aiTool: '', decision: 'NOT_DECLARED', prompt: '', responseSummary: '', reflection: '' },
        algorithmic: { aiTool: '', decision: 'NOT_DECLARED', prompt: '', responseSummary: '', reflection: '' },
        reflection: { aiTool: '', decision: 'NOT_DECLARED', prompt: '', responseSummary: '', reflection: '' },
      },
    },
  ];

  const audit = buildNormalizedRubricAuditForGrading({ scopes, noAiUsed: true });

  assert.equal(audit.declaredAiCount, 0);
  assert.equal(audit.selfWrittenCount, 5);
  assert.equal(Number.isNaN(audit.declaredCompletenessAvg), false);
  assert.equal(audit.declaredCompletenessAvg, 100);
  assert.equal(audit.auditStatusLabel, '100% Tự thực hiện');
});

test('buildDynamicGradingSystemInstruction & applyScoringGuardrails: respects SELF_WRITTEN_NO_AI for 2/5 and 0/5 cases', () => {
  const rubrics = [
    { index: 1, criterion_key: 'PROBLEM_ABSTRACTION', criteria_name: 'Problem Abstraction', weight_percent: 20, max_score: 2.0 },
    { index: 2, criterion_key: 'IMPLEMENTATION_QUALITY', criteria_name: 'Implementation Quality', weight_percent: 30, max_score: 3.0 },
    { index: 3, criterion_key: 'CRITICAL_EVALUATION', criteria_name: 'Critical Evaluation', weight_percent: 25, max_score: 2.5 },
    { index: 4, criterion_key: 'AI_INTERACTION', criteria_name: 'AI Interaction', weight_percent: 15, max_score: 1.5 },
    { index: 5, criterion_key: 'METACOGNITIVE_REFLECTION', criteria_name: 'Metacognitive Reflection', weight_percent: 10, max_score: 1.0 },
  ];

  const partialStats = {
    declaredAiCount: 2,
    selfWrittenCount: 3,
    totalCriteriaCount: 5,
    declaredCompletenessAvg: 100,
    auditStatusLabel: 'Khai báo AI ở 2/5 tiêu chí; tự thực hiện thủ công ở 3/5 tiêu chí',
  };

  const partialInstruction = buildDynamicGradingSystemInstruction(rubrics, true, false, partialStats);
  assert.ok(partialInstruction.includes('SELF_WRITTEN_NO_AI'));
  assert.ok(partialInstruction.includes('DECLARED_AI_USAGE'));
  assert.ok(partialInstruction.includes('KHÔNG PHẠT LỖI "KHAI BÁO THIẾU"'));

  const partialGuarded = applyScoringGuardrails(
    {
      grading_breakdown: [
        { criterion_key: 'PROBLEM_ABSTRACTION', awarded_score: 1.8, comment: 'Phân rã rõ ràng' },
        { criterion_key: 'IMPLEMENTATION_QUALITY', awarded_score: 2.7, comment: 'Code sạch' },
        { criterion_key: 'CRITICAL_EVALUATION', awarded_score: 2.1, comment: 'Tự làm tốt' },
        { criterion_key: 'AI_INTERACTION', awarded_score: 1.3, comment: 'Prompt tốt ở 2 tiêu chí khai báo' },
        { criterion_key: 'METACOGNITIVE_REFLECTION', awarded_score: 0.9, comment: 'Phản tư sâu' },
      ],
    },
    rubrics,
    true,
    false,
    partialStats
  );

  assert.equal(partialGuarded.total_score_10, 8.8);
  assert.equal(partialGuarded.audit_integrity.match_percentage, 100);
  assert.equal(partialGuarded.audit_integrity.declared_ai_count, 2);
  assert.equal(partialGuarded.audit_integrity.self_written_count, 3);
  assert.equal(partialGuarded.audit_integrity.penalty_applied, false);
  assert.ok(partialGuarded.overall_verdict.includes('2/5'));
  assert.ok(partialGuarded.overall_verdict.includes('3/5'));

  const zeroStats = {
    declaredAiCount: 0,
    selfWrittenCount: 5,
    totalCriteriaCount: 5,
    declaredCompletenessAvg: 100,
    auditStatusLabel: '100% Tự thực hiện',
  };
  const zeroFallback = generatePedagogicalFallbackResult({
    assignmentInfo: 'Order service',
    sourceCode: 'class OrderService {}',
    aiDeclarationRequired: true,
    noAiUsed: true,
    rubricAuditStats: zeroStats,
  });

  assert.equal(zeroFallback.audit_integrity.match_percentage, 100);
  assert.equal(zeroFallback.audit_integrity.ai_transparency_index, 'A+');
  assert.equal(zeroFallback.audit_integrity.audit_status, '100% Tự thực hiện');
  assert.equal(Number.isNaN(zeroFallback.total_score_10), false);
});
