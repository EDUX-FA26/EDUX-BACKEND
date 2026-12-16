const { v4: uuidv4 } = require('uuid');
const { pool } = require('../../config/db.config');

const VersionSmashRepository = {
  async getAssignmentInfo(assignmentId, schoolId, client = pool) {
    const { rows } = await client.query(
      `SELECT id, school_id, class_id, title, deadline, allow_late_submission
       FROM assignments
       WHERE id = $1 AND school_id = $2`,
      [assignmentId, schoolId]
    );
    return rows[0] || null;
  },

  async findSubmissionById(submissionId, schoolId, client = pool) {
    const { rows } = await client.query(
      `SELECT s.*, a.deadline, a.class_id, a.title AS assignment_title
       FROM submissions s
       JOIN assignments a ON a.id = s.assignment_id
       WHERE s.id = $1 AND s.school_id = $2`,
      [submissionId, schoolId]
    );
    return rows[0] || null;
  },

  async findOrCreateSubmissionForAssignment({ assignmentId, studentId, schoolId }, client = pool) {
    const { rows: existing } = await client.query(
      `SELECT * FROM submissions WHERE assignment_id = $1 AND student_id = $2 AND school_id = $3 LIMIT 1`,
      [assignmentId, studentId, schoolId]
    );
    if (existing[0]) return existing[0];

    const newId = uuidv4();
    const { rows: created } = await client.query(
      `INSERT INTO submissions (
        id, uuid, school_id, assignment_id, student_id, latest_version_no, status
      ) VALUES ($1, $2, $3, $4, $5, 0, 'draft')
      RETURNING *`,
      [newId, newId, schoolId, assignmentId, studentId]
    );
    return created[0];
  },

  async createProcessingVersion({ submissionId, assignmentId, studentId, schoolId, releaseNote, isLate }, client = pool) {
    const { rows: maxRows } = await client.query(
      `SELECT COALESCE(MAX(version_no), 0) AS max_ver FROM submission_versions WHERE submission_id = $1`,
      [submissionId]
    );
    const nextVerNo = Number(maxRows[0]?.max_ver || 0) + 1;
    const versionNumber = `v${nextVerNo}`;
    const id = uuidv4();

    const { rows } = await client.query(
      `INSERT INTO submission_versions (
        id, school_id, submission_id, assignment_id, student_id,
        version_no, version_number, files, note, release_note,
        status, is_latest, is_active, is_late, submitted_at
      ) VALUES (
        $1, $2, $3, $4, $5,
        $6, $7, '[]'::jsonb, $8, $8,
        'PROCESSING', FALSE, FALSE, $9, NOW()
      ) RETURNING *`,
      [id, schoolId, submissionId, assignmentId, studentId, nextVerNo, versionNumber, releaseNote || '', Boolean(isLate)]
    );
    return rows[0];
  },

  async enqueueProcessingJob({ versionId, submissionId, schoolId, tempZipPath }, client = pool) {
    const { rows } = await client.query(
      `INSERT INTO version_processing_jobs (
        version_id, submission_id, school_id, temp_zip_path, status
      ) VALUES ($1, $2, $3, $4, 'PENDING')
      RETURNING *`,
      [versionId, submissionId, schoolId, tempZipPath]
    );
    return rows[0];
  },

  async claimNextPendingJob(client) {
    const { rows } = await client.query(
      `SELECT * FROM version_processing_jobs
       WHERE status = 'PENDING'
       ORDER BY created_at ASC
       LIMIT 1
       FOR UPDATE SKIP LOCKED`
    );
    if (!rows[0]) return null;
    const job = rows[0];
    await client.query(
      `UPDATE version_processing_jobs
       SET status = 'PROCESSING', attempts = attempts + 1, updated_at = NOW()
       WHERE id = $1`,
      [job.id]
    );
    return job;
  },

  async markJobCompleted(jobId, client = pool) {
    await client.query(
      `UPDATE version_processing_jobs SET status = 'COMPLETED', updated_at = NOW() WHERE id = $1`,
      [jobId]
    );
  },

  async markJobFailed(jobId, errorMsg, client = pool) {
    await client.query(
      `UPDATE version_processing_jobs SET status = 'FAILED', last_error = $2, updated_at = NOW() WHERE id = $1`,
      [jobId, String(errorMsg || 'Unknown error')]
    );
  },

  async findStorageKeyByHash(sha256Hash, client = pool) {
    const { rows } = await client.query(
      `SELECT storage_key FROM version_files
       WHERE sha256_hash = $1 AND storage_key IS NOT NULL AND is_binary_skipped = FALSE
       LIMIT 1`,
      [sha256Hash]
    );
    return rows[0]?.storage_key || null;
  },

  async saveVersionFiles(versionId, filesList, client = pool) {
    if (!Array.isArray(filesList) || filesList.length === 0) return [];
    const inserted = [];
    for (const f of filesList) {
      const { rows } = await client.query(
        `INSERT INTO version_files (
          version_id, file_path, file_name, extension, sha256_hash, size_bytes, storage_key, is_binary_skipped
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        RETURNING *`,
        [
          versionId,
          f.file_path,
          f.file_name,
          f.extension || '',
          f.sha256_hash,
          Number(f.size_bytes) || 0,
          f.storage_key || null,
          Boolean(f.is_binary_skipped),
        ]
      );
      inserted.push(rows[0]);
    }
    return inserted;
  },

  async getVersionFiles(versionId, client = pool) {
    const { rows } = await client.query(
      `SELECT * FROM version_files WHERE version_id = $1 ORDER BY file_path ASC`,
      [versionId]
    );
    return rows;
  },

  async getPreviousCompletedVersion(submissionId, currentVersionNo, client = pool) {
    const { rows } = await client.query(
      `SELECT * FROM submission_versions
       WHERE submission_id = $1 AND version_no < $2 AND status = 'COMPLETED'
       ORDER BY version_no DESC
       LIMIT 1`,
      [submissionId, currentVersionNo]
    );
    return rows[0] || null;
  },

  async saveVersionDiff(diffRecord, client = pool) {
    const { rows } = await client.query(
      `INSERT INTO version_diffs (
        base_version_id, target_version_id,
        files_added, files_modified, files_deleted, files_renamed, files_unchanged,
        lines_added, lines_deleted, change_rate, file_diff_details
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)
      RETURNING *`,
      [
        diffRecord.base_version_id || null,
        diffRecord.target_version_id,
        diffRecord.files_added || 0,
        diffRecord.files_modified || 0,
        diffRecord.files_deleted || 0,
        diffRecord.files_renamed || 0,
        diffRecord.files_unchanged || 0,
        diffRecord.lines_added || 0,
        diffRecord.lines_deleted || 0,
        diffRecord.change_rate || 0,
        JSON.stringify(diffRecord.file_diff_details || []),
      ]
    );
    return rows[0];
  },

  async getCachedDiff(baseVersionId, targetVersionId, client = pool) {
    const { rows } = await client.query(
      `SELECT * FROM version_diffs
       WHERE target_version_id = $1
         AND (($2::uuid IS NULL AND base_version_id IS NULL) OR base_version_id = $2::uuid)
       ORDER BY created_at DESC
       LIMIT 1`,
      [targetVersionId, baseVersionId || null]
    );
    return rows[0] || null;
  },

  async getPeerVersionsForSimilarity(assignmentId, excludeStudentId, schoolId, client = pool) {
    const { rows } = await client.query(
      `SELECT sv.id AS version_id, sv.submission_id, sv.student_id, sv.version_number,
              COALESCE(u.username, u.email, 'Student') AS student_name,
              u.email AS student_code
       FROM submission_versions sv
       JOIN users u ON u.id = sv.student_id
       WHERE sv.assignment_id = $1
         AND sv.school_id = $2
         AND sv.student_id <> $3
         AND sv.status = 'COMPLETED'
         AND (sv.is_active = TRUE OR sv.is_latest = TRUE)
       ORDER BY sv.created_at DESC`,
      [assignmentId, schoolId, excludeStudentId]
    );
    return rows;
  },

  async saveSimilarityReport(versionId, maxScore, matchedPairs, client = pool) {
    const { rows } = await client.query(
      `INSERT INTO version_similarity_reports (
        version_id, max_similarity_score, matched_pairs
      ) VALUES ($1, $2, $3::jsonb)
      RETURNING *`,
      [versionId, maxScore || 0, JSON.stringify(matchedPairs || [])]
    );
    return rows[0];
  },

  async getSimilarityReport(versionId, client = pool) {
    const { rows } = await client.query(
      `SELECT * FROM version_similarity_reports
       WHERE version_id = $1
       ORDER BY created_at DESC
       LIMIT 1`,
      [versionId]
    );
    return rows[0] || null;
  },

  async updateVersionCompleted(versionId, { totalFiles, totalSizeBytes, similarityScore, isFlaggedSimilarity, filesJson }, client = pool) {
    const { rows } = await client.query(
      `UPDATE submission_versions
       SET status = 'COMPLETED',
           error_message = NULL,
           total_files = $2,
           total_size_bytes = $3,
           similarity_score = $4,
           is_flagged_similarity = $5,
           files = $6::jsonb,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [versionId, totalFiles, totalSizeBytes, similarityScore || 0, Boolean(isFlaggedSimilarity), JSON.stringify(filesJson || [])]
    );
    return rows[0];
  },

  async updateVersionFailed(versionId, errorMessage, client = pool) {
    const { rows } = await client.query(
      `UPDATE submission_versions
       SET status = 'FAILED',
           error_message = $2,
           is_active = FALSE,
           is_latest = FALSE,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [versionId, String(errorMessage || 'Processing failed')]
    );
    const failedVer = rows[0];
    if (failedVer) {
      // Đảm bảo phiên bản COMPLETED gần nhất trước đó vẫn giữ trạng thái Active/Latest
      const prev = await this.getPreviousCompletedVersion(failedVer.submission_id, failedVer.version_no, client);
      if (prev) {
        await this.syncActiveVersionToSubmission(failedVer.submission_id, prev, client);
      }
    }
    return failedVer;
  },

  async syncActiveVersionToSubmission(submissionId, versionRecord, client = pool) {
    // 1. Deactivate all other versions of this submission
    await client.query(
      `UPDATE submission_versions
       SET is_latest = FALSE, is_active = FALSE, updated_at = NOW()
       WHERE submission_id = $1`,
      [submissionId]
    );

    // 2. Activate target version
    const { rows: activated } = await client.query(
      `UPDATE submission_versions
       SET is_latest = TRUE, is_active = TRUE, updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [versionRecord.id]
    );

    // 3. Sync lightweight metadata onto submissions row so AI Grading reads it seamlessly
    const nextStatus = versionRecord.is_late ? 'late' : 'submitted';
    await client.query(
      `UPDATE submissions
       SET latest_version_no = $2,
           status = CASE WHEN status = 'graded' THEN 'graded' ELSE $3 END,
           submitted_at = COALESCE(submitted_at, NOW()),
           last_submitted_at = NOW(),
           updated_at = NOW()
       WHERE id = $1`,
      [submissionId, versionRecord.version_no, nextStatus]
    );

    return activated[0];
  },

  async getVersionById(versionId, schoolId, client = pool) {
    const { rows } = await client.query(
      `SELECT sv.*, a.deadline, a.title AS assignment_title, s.student_id AS submission_student_id
       FROM submission_versions sv
       JOIN submissions s ON s.id = sv.submission_id
       JOIN assignments a ON a.id = sv.assignment_id
       WHERE sv.id = $1 AND sv.school_id = $2`,
      [versionId, schoolId]
    );
    return rows[0] || null;
  },

  async getVersionsBySubmissionId(submissionId, schoolId, client = pool) {
    const { rows } = await client.query(
      `SELECT sv.*,
              vd.files_added, vd.files_modified, vd.files_deleted, vd.files_renamed, vd.files_unchanged,
              vd.lines_added, vd.lines_deleted, vd.change_rate,
              vsr.max_similarity_score
       FROM submission_versions sv
       LEFT JOIN LATERAL (
         SELECT files_added, files_modified, files_deleted, files_renamed, files_unchanged,
                lines_added, lines_deleted, change_rate
         FROM version_diffs
         WHERE target_version_id = sv.id
         ORDER BY created_at DESC
         LIMIT 1
       ) vd ON TRUE
       LEFT JOIN LATERAL (
         SELECT max_similarity_score
         FROM version_similarity_reports
         WHERE version_id = sv.id
         ORDER BY created_at DESC
         LIMIT 1
       ) vsr ON TRUE
       WHERE sv.submission_id = $1 AND sv.school_id = $2
       ORDER BY sv.version_no DESC, sv.created_at DESC`,
      [submissionId, schoolId]
    );
    return rows;
  },
};

module.exports = VersionSmashRepository;
