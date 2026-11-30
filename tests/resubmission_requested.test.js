/**
 * Tests for resubmission_requested logic in submission.service.js
 * Request 4: Unlock editing & resubmit when status === 'resubmission_requested'
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

// ---- Minimal inline copies of helpers from submission.service.js ----
// (Avoids requiring DB/external deps in isolated unit test)

function isResubmissionRequestedStatus(status) {
  if (!status) return false;
  const s = status.toLowerCase();
  return (
    s === 'resubmission_requested' ||
    s === 'resubmit_requested' ||
    s === 'resubmit requested' ||
    s === 'resubmission requested'
  );
}

function isEditableDraftOrResubmit(submission) {
  if (!submission) return false;
  const s = (submission.status || '').toLowerCase();
  return s === 'draft' || isResubmissionRequestedStatus(submission.status);
}

function isSubmissionGraded(submission) {
  if (!submission) return false;
  if (isResubmissionRequestedStatus(submission.status)) return false;
  if ((submission.status || '').toLowerCase() === 'resubmitted') return false;
  if (submission.needs_regrade === true) return false;
  return (
    (submission.status || '').toLowerCase() === 'graded' ||
    submission.final_score != null
  );
}

// ---- Tests ----

describe('isResubmissionRequestedStatus()', () => {
  test('recognises resubmission_requested', () => {
    assert.equal(isResubmissionRequestedStatus('resubmission_requested'), true);
  });
  test('recognises resubmit_requested', () => {
    assert.equal(isResubmissionRequestedStatus('resubmit_requested'), true);
  });
  test('recognises resubmit requested (space)', () => {
    assert.equal(isResubmissionRequestedStatus('resubmit requested'), true);
  });
  test('recognises resubmission requested (space)', () => {
    assert.equal(isResubmissionRequestedStatus('resubmission requested'), true);
  });
  test('case insensitive', () => {
    assert.equal(isResubmissionRequestedStatus('RESUBMISSION_REQUESTED'), true);
  });
  test('returns false for graded', () => {
    assert.equal(isResubmissionRequestedStatus('graded'), false);
  });
  test('returns false for submitted', () => {
    assert.equal(isResubmissionRequestedStatus('submitted'), false);
  });
  test('returns false for null', () => {
    assert.equal(isResubmissionRequestedStatus(null), false);
  });
});

describe('isEditableDraftOrResubmit()', () => {
  test('draft is editable', () => {
    assert.equal(isEditableDraftOrResubmit({ status: 'draft' }), true);
  });
  test('resubmission_requested is editable', () => {
    assert.equal(isEditableDraftOrResubmit({ status: 'resubmission_requested' }), true);
  });
  test('resubmit_requested is editable', () => {
    assert.equal(isEditableDraftOrResubmit({ status: 'resubmit_requested' }), true);
  });
  test('submitted is NOT editable via this helper', () => {
    assert.equal(isEditableDraftOrResubmit({ status: 'submitted' }), false);
  });
  test('graded is NOT editable', () => {
    assert.equal(isEditableDraftOrResubmit({ status: 'graded' }), false);
  });
  test('null submission returns false', () => {
    assert.equal(isEditableDraftOrResubmit(null), false);
  });
});

describe('isSubmissionGraded()', () => {
  test('graded status returns true', () => {
    assert.equal(isSubmissionGraded({ status: 'graded', final_score: 8 }), true);
  });
  test('resubmission_requested with old score returns FALSE (never graded-locked)', () => {
    assert.equal(isSubmissionGraded({ status: 'resubmission_requested', final_score: 8 }), false);
  });
  test('resubmit_requested with old score returns FALSE', () => {
    assert.equal(isSubmissionGraded({ status: 'resubmit_requested', final_score: 7 }), false);
  });
  test('resubmitted status returns FALSE', () => {
    assert.equal(isSubmissionGraded({ status: 'resubmitted', final_score: null }), false);
  });
  test('needs_regrade=true returns FALSE even if score exists', () => {
    assert.equal(isSubmissionGraded({ status: 'submitted', final_score: 9, needs_regrade: true }), false);
  });
  test('submitted with no score is not graded', () => {
    assert.equal(isSubmissionGraded({ status: 'submitted', final_score: null }), false);
  });
  test('null submission returns false', () => {
    assert.equal(isSubmissionGraded(null), false);
  });
});
