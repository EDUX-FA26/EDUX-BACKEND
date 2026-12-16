-- Additive & Non-Destructive Migration for Submission & Version Smash
-- Does NOT drop or alter any existing columns on submissions or submission_versions.

-- 1. Extend existing submission_versions table with Version Smash columns
ALTER TABLE submission_versions ADD COLUMN IF NOT EXISTS version_number VARCHAR(20);
ALTER TABLE submission_versions ADD COLUMN IF NOT EXISTS release_note TEXT;
ALTER TABLE submission_versions ADD COLUMN IF NOT EXISTS status VARCHAR(20) DEFAULT 'COMPLETED';
ALTER TABLE submission_versions ADD COLUMN IF NOT EXISTS error_message TEXT;
ALTER TABLE submission_versions ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT false;
ALTER TABLE submission_versions ADD COLUMN IF NOT EXISTS is_late BOOLEAN DEFAULT false;
ALTER TABLE submission_versions ADD COLUMN IF NOT EXISTS total_files INT DEFAULT 0;
ALTER TABLE submission_versions ADD COLUMN IF NOT EXISTS total_size_bytes BIGINT DEFAULT 0;
ALTER TABLE submission_versions ADD COLUMN IF NOT EXISTS similarity_score NUMERIC(5,2) DEFAULT 0;
ALTER TABLE submission_versions ADD COLUMN IF NOT EXISTS is_flagged_similarity BOOLEAN DEFAULT false;

-- 2. version_files: clean files + SHA-256 deduplication metadata
CREATE TABLE IF NOT EXISTS version_files (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  version_id UUID NOT NULL REFERENCES submission_versions(id) ON DELETE CASCADE,
  file_path TEXT NOT NULL,
  file_name TEXT NOT NULL,
  extension VARCHAR(32),
  sha256_hash VARCHAR(64) NOT NULL,
  size_bytes BIGINT NOT NULL DEFAULT 0,
  storage_key TEXT,
  is_binary_skipped BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_version_files_version_id ON version_files(version_id);
CREATE INDEX IF NOT EXISTS idx_version_files_sha256_hash ON version_files(sha256_hash);

-- 3. version_diffs: Diff Engine results between base_version_id and target_version_id
CREATE TABLE IF NOT EXISTS version_diffs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  base_version_id UUID REFERENCES submission_versions(id) ON DELETE SET NULL,
  target_version_id UUID NOT NULL REFERENCES submission_versions(id) ON DELETE CASCADE,
  files_added INT NOT NULL DEFAULT 0,
  files_modified INT NOT NULL DEFAULT 0,
  files_deleted INT NOT NULL DEFAULT 0,
  files_renamed INT NOT NULL DEFAULT 0,
  files_unchanged INT NOT NULL DEFAULT 0,
  lines_added INT NOT NULL DEFAULT 0,
  lines_deleted INT NOT NULL DEFAULT 0,
  change_rate NUMERIC(5,2) NOT NULL DEFAULT 0,
  file_diff_details JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_version_diffs_target ON version_diffs(target_version_id, base_version_id);

-- 4. version_similarity_reports: Winnowing / k-gram similarity check reports
CREATE TABLE IF NOT EXISTS version_similarity_reports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  version_id UUID NOT NULL REFERENCES submission_versions(id) ON DELETE CASCADE,
  max_similarity_score NUMERIC(5,2) NOT NULL DEFAULT 0,
  matched_pairs JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_version_similarity_version_id ON version_similarity_reports(version_id);

-- 5. version_processing_jobs: Lightweight DB-backed async worker queue (FOR UPDATE SKIP LOCKED)
CREATE TABLE IF NOT EXISTS version_processing_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  version_id UUID NOT NULL REFERENCES submission_versions(id) ON DELETE CASCADE,
  submission_id UUID NOT NULL,
  school_id UUID NOT NULL,
  temp_zip_path TEXT NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
  attempts INT NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_version_jobs_status_created ON version_processing_jobs(status, created_at);
