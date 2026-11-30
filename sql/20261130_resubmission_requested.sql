-- Migration: Support resubmission_requested status, reason, and publish lock flags on submissions
-- Date: 2026-11-30

BEGIN;

-- 1. Thêm các cột phục vụ Request Resubmit và trạng thái công bố / chấm lại
ALTER TABLE submissions ADD COLUMN IF NOT EXISTS resubmit_reason TEXT;
ALTER TABLE submissions ADD COLUMN IF NOT EXISTS resubmit_requested_at TIMESTAMPTZ;
ALTER TABLE submissions ADD COLUMN IF NOT EXISTS is_published BOOLEAN DEFAULT FALSE;
ALTER TABLE submissions ADD COLUMN IF NOT EXISTS needs_regrade BOOLEAN DEFAULT FALSE;

-- 2. Cập nhật submissions_status_check hỗ trợ 'resubmission_requested' và 'resubmit_requested'
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'submissions'::regclass AND conname = 'submissions_status_check'
  ) THEN
    ALTER TABLE submissions DROP CONSTRAINT submissions_status_check;
  END IF;

  ALTER TABLE submissions ADD CONSTRAINT submissions_status_check
    CHECK (status IN (
      'draft', 'pending', 'submitted', 'resubmitted',
      'resubmission_requested', 'resubmit_requested',
      'late', 'evaluated', 'reviewed', 'graded', 'published', 'flagged', 'withdrawn'
    ));
END $$;

-- 3. Đồng bộ is_published = TRUE cho các bài nộp đã được chấm & công bố
UPDATE submissions
SET is_published = TRUE
WHERE status IN ('graded', 'published')
  AND (published_at IS NOT NULL OR final_score IS NOT NULL)
  AND COALESCE(is_published, FALSE) = FALSE;

COMMIT;
