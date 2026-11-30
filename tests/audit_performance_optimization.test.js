const test = require('node:test');
const assert = require('node:assert/strict');
const GradingService = require('../src/modules/grading/grading.service');

const {
  isIgnoredEntry,
  compactSourceCode,
  extractAstSummary,
  scoreFilePriority,
  applyContextBudget,
  MAX_SOURCE_CONTEXT_CHARS,
} = GradingService._astHelpers;

test('isIgnoredEntry skips lock files, node_modules, build outputs, and images', () => {
  assert.equal(isIgnoredEntry('node_modules/express/index.js'), true);
  assert.equal(isIgnoredEntry('dist/bundle.js'), true);
  assert.equal(isIgnoredEntry('build/output.class'), true);
  assert.equal(isIgnoredEntry('package-lock.json'), true);
  assert.equal(isIgnoredEntry('yarn.lock'), true);
  assert.equal(isIgnoredEntry('assets/logo.png'), true);
  assert.equal(isIgnoredEntry('src/services/OrderService.java'), false);
  assert.equal(isIgnoredEntry('src/app.ts'), false);
});

test('compactSourceCode strips block comments and collapses excessive blank lines', () => {
  const raw = `/*
 * Very long license header
 * Copyright 2026
 */
public class OrderService {


  public void process() {

    return;
  }
}`;
  const compacted = compactSourceCode(raw);
  assert.equal(compacted.includes('Very long license header'), false);
  assert.equal(compacted.includes('\n\n'), false);
  assert.equal(compacted.includes('public class OrderService'), true);
});

test('applyContextBudget caps total source context at 12000 chars and prioritizes core logic files', () => {
  const bigLogic = 'function calculate() {\n  return 42;\n}\n'.repeat(250);
  const bigTest = 'describe("test", () => {\n  it("works", () => {});\n});\n'.repeat(250);

  const items = [
    {
      path: 'tests/order.test.js',
      size: bigTest.length,
      ...extractAstSummary(bigTest),
      priorityScore: scoreFilePriority('tests/order.test.js', extractAstSummary(bigTest)),
      rawText: bigTest,
    },
    {
      path: 'src/services/OrderService.js',
      size: bigLogic.length,
      ...extractAstSummary(bigLogic),
      priorityScore: scoreFilePriority('src/services/OrderService.js', extractAstSummary(bigLogic)),
      rawText: bigLogic,
    },
    {
      path: 'src/controllers/OrderController.js',
      size: bigLogic.length,
      ...extractAstSummary(bigLogic),
      priorityScore: scoreFilePriority('src/controllers/OrderController.js', extractAstSummary(bigLogic)),
      rawText: bigLogic,
    },
    {
      path: 'src/models/OrderModel.js',
      size: bigLogic.length,
      ...extractAstSummary(bigLogic),
      priorityScore: scoreFilePriority('src/models/OrderModel.js', extractAstSummary(bigLogic)),
      rawText: bigLogic,
    },
  ];

  const selected = applyContextBudget(items, MAX_SOURCE_CONTEXT_CHARS);
  const totalChars = selected.reduce((sum, s) => sum + s.sampleContent.length, 0);

  assert.ok(totalChars <= MAX_SOURCE_CONTEXT_CHARS, `Expected total <= ${MAX_SOURCE_CONTEXT_CHARS}, got ${totalChars}`);
  assert.equal(selected[0].path.startsWith('src/'), true);
});
