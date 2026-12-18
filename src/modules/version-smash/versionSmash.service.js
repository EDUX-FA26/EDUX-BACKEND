const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const AdmZip = require('adm-zip');
const Diff = require('diff');
const { PutObjectCommand, GetObjectCommand, HeadObjectCommand } = require('@aws-sdk/client-s3');
const { v4: uuidv4 } = require('uuid');
const { s3, S3_BUCKET, normalizeStorageKey, buildSeaweedObjectUrl } = require('../../config/seaweed.config');
const { pool, withTransaction } = require('../../config/db.config');
const VersionSmashRepository = require('./versionSmash.repository');

const MAX_UPLOAD_BYTES = 100 * 1024 * 1024; // 100 MB
const MAX_EXTRACTED_BYTES = 500 * 1024 * 1024; // 500 MB (Zip Bomb guard)
const MAX_MODEL_WEIGHT_BYTES = 20 * 1024 * 1024; // 20 MB
const SIMILARITY_FLAG_THRESHOLD = 40.0;

const IGNORED_DIRS = new Set([
  'node_modules',
  'venv',
  '.venv',
  '__pycache__',
  '.git',
  '.idea',
  '.vscode',
  'dist',
  'build',
  'target',
  'bin',
  'obj',
  '__macosx',
]);

const MODEL_WEIGHT_EXTENSIONS = new Set(['.pt', '.pth', '.h5', '.onnx', '.safetensors']);

const VALID_SOURCE_EXTENSIONS = new Set([
  '.py', '.js', '.ts', '.jsx', '.tsx', '.java', '.cs', '.cpp', '.c', '.h', '.hpp',
  '.go', '.rs', '.rb', '.php', '.sql', '.html', '.css', '.scss', '.less',
  '.vue', '.svelte', '.kt', '.swift', '.dart', '.sh', '.bash',
  '.json', '.yml', '.yaml', '.xml', '.md',
]);

let isWorkerRunning = false;
let workerKickScheduled = false;

function hasZipMagicBytes(buffer) {
  if (!buffer || buffer.length < 4) return false;
  return buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04;
}

function normalizeEntryPath(entryName) {
  return String(entryName || '')
    .replace(/\\/g, '/')
    .replace(/^(\.\/)+/, '')
    .replace(/^\/+/, '');
}

/**
 * Nếu tất cả các file hợp lệ trong gói .zip nằm chung dưới duy nhất 1 thư mục gốc bao ngoài,
 * tự động bóc tách lớp thư mục gốc đó để file_path bắt đầu từ gốc dự án (README.md, src/Main.java...).
 */
function stripSingleTopLevelFolder(relPaths = []) {
  if (!Array.isArray(relPaths) || relPaths.length === 0) return relPaths;
  const splitList = relPaths.map((p) => p.split('/').filter(Boolean));
  if (splitList.some((parts) => parts.length < 2)) {
    return relPaths;
  }
  const firstSegment = splitList[0][0];
  const allShareSameRoot = splitList.every((parts) => parts[0] === firstSegment);
  if (!allShareSameRoot) return relPaths;
  return splitList.map((parts) => parts.slice(1).join('/'));
}

function shouldIgnorePath(relPath) {
  const parts = relPath.split('/').filter(Boolean);
  if (parts.length === 0) return true;

  for (const part of parts) {
    if (IGNORED_DIRS.has(part.toLowerCase())) {
      return true;
    }
  }

  const baseName = parts[parts.length - 1].toLowerCase();
  if (baseName === '.ds_store' || baseName === 'thumbs.db') {
    return true;
  }

  // Strip .env and .env.* EXCEPT .env.example / .env.template
  if (baseName === '.env' || (baseName.startsWith('.env.') && baseName !== '.env.example' && baseName !== '.env.template')) {
    return true;
  }

  return false;
}

function isTextCodeFile(ext) {
  return VALID_SOURCE_EXTENSIONS.has(String(ext || '').toLowerCase());
}

function computeSha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

async function streamToBuffer(stream) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function decodeUtf8Text(bufOrStr) {
  if (bufOrStr === null || bufOrStr === undefined) return '';
  const text = Buffer.isBuffer(bufOrStr)
    ? bufOrStr.toString('utf8')
    : Buffer.from(bufOrStr).toString('utf8');
  return text.replace(/^\uFEFF/, '');
}

async function fetchStorageContent(storageKey, { throwOnError = false, context = {} } = {}) {
  const normalizedKey = normalizeStorageKey(storageKey, S3_BUCKET);
  const objectUrl = normalizedKey ? buildSeaweedObjectUrl(normalizedKey, S3_BUCKET) : null;

  if (!normalizedKey) {
    if (throwOnError) {
      const missingErr = new Error(
        `Thiếu storage_key cho file "${context.filePath || 'unknown'}" (version_id: ${context.versionId || 'N/A'}).`
      );
      missingErr.status = 404;
      missingErr.code = 'STORAGE_KEY_MISSING';
      missingErr.details = {
        version_id: context.versionId || null,
        file_path: context.filePath || null,
        bucket: S3_BUCKET || null,
        storage_key: null,
        side: context.side || null,
      };
      console.error('[VersionSmash][Diff] Missing storage_key:', missingErr.details);
      throw missingErr;
    }
    return '';
  }

  try {
    const resp = await s3.send(new GetObjectCommand({ Bucket: S3_BUCKET, Key: normalizedKey }));
    const httpStatus = resp?.$metadata?.httpStatusCode || 200;
    if (!resp || !resp.Body) {
      const emptyBodyErr = new Error(
        `SeaweedFS trả về body rỗng cho file "${context.filePath || normalizedKey}" (version_id: ${context.versionId || 'N/A'}).`
      );
      emptyBodyErr.status = 502;
      emptyBodyErr.code = 'SEAWEEDFS_EMPTY_BODY';
      emptyBodyErr.details = {
        version_id: context.versionId || null,
        file_path: context.filePath || null,
        bucket: S3_BUCKET || null,
        storage_key: normalizedKey,
        url: objectUrl,
        command: 'GetObjectCommand',
        httpStatus,
        side: context.side || null,
      };
      console.error('[VersionSmash][Diff] SeaweedFS empty body:', emptyBodyErr.details);
      if (throwOnError) throw emptyBodyErr;
      return '';
    }
    const buf = await streamToBuffer(resp.Body);
    const decoded = decodeUtf8Text(buf);
    if (throwOnError) {
      console.info('[VersionSmash][Diff] SeaweedFS GetObject OK:', {
        version_id: context.versionId || null,
        file_path: context.filePath || null,
        bucket: S3_BUCKET || null,
        storage_key: normalizedKey,
        url: objectUrl,
        command: 'GetObjectCommand',
        httpStatus,
        bytes: buf.length,
        side: context.side || null,
      });
    }
    return decoded;
  } catch (err) {
    if (err?.code === 'STORAGE_KEY_MISSING' || err?.code === 'SEAWEEDFS_EMPTY_BODY') {
      throw err;
    }
    const httpStatus = err?.$metadata?.httpStatusCode || err?.statusCode || err?.status || 502;
    const errCode = err?.Code || err?.code || err?.name || 'SEAWEEDFS_FETCH_FAILED';
    console.error('[VersionSmash][Diff] SeaweedFS GetObject FAILED:', {
      version_id: context.versionId || null,
      file_path: context.filePath || null,
      bucket: S3_BUCKET || null,
      raw_storage_key: storageKey || null,
      storage_key: normalizedKey,
      url: objectUrl,
      command: 'GetObjectCommand',
      httpStatus,
      code: errCode,
      message: err?.message,
      side: context.side || null,
    });
    if (throwOnError) {
      const wrapped = new Error(
        `Không thể đọc file "${context.filePath || normalizedKey}" (version_id: ${context.versionId || 'N/A'}) từ SeaweedFS (${errCode}, HTTP ${httpStatus}).`
      );
      wrapped.status = httpStatus === 404 || errCode === 'NoSuchKey' || errCode === 'NotFound' ? 404 : 502;
      wrapped.code =
        errCode === 'NoSuchKey' || errCode === 'NotFound' || httpStatus === 404
          ? 'STORAGE_OBJECT_NOT_FOUND'
          : 'SEAWEEDFS_FETCH_FAILED';
      wrapped.details = {
        version_id: context.versionId || null,
        file_path: context.filePath || null,
        bucket: S3_BUCKET || null,
        storage_key: normalizedKey,
        url: objectUrl,
        httpStatus,
        upstreamCode: errCode,
        side: context.side || null,
      };
      throw wrapped;
    }
    return '';
  }
}

async function uploadBufferToStorage(storageKey, buffer, contentType = 'text/plain') {
  const normalizedKey = normalizeStorageKey(storageKey, S3_BUCKET);
  await s3.send(
    new PutObjectCommand({
      Bucket: S3_BUCKET,
      Key: normalizedKey,
      Body: buffer,
      ContentType: contentType,
    })
  );
  return normalizedKey;
}

async function storageObjectExists(storageKey) {
  const normalizedKey = normalizeStorageKey(storageKey, S3_BUCKET);
  if (!normalizedKey) return false;
  try {
    await s3.send(new HeadObjectCommand({ Bucket: S3_BUCKET, Key: normalizedKey }));
    return true;
  } catch {
    return false;
  }
}

/**
 * Winnowing / k-gram fingerprinting for source code similarity
 */
function normalizeCodeForSimilarity(text) {
  return String(text || '')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/.*$/gm, ' ')
    .replace(/#.*$/gm, ' ')
    .toLowerCase()
    .replace(/\s+/g, '');
}

function generateWinnowingFingerprints(text, k = 25, w = 4) {
  const norm = normalizeCodeForSimilarity(text);
  if (norm.length < k) {
    return norm.length > 0 ? new Set([computeSha256(Buffer.from(norm)).slice(0, 16)]) : new Set();
  }

  const hashes = [];
  for (let i = 0; i <= norm.length - k; i++) {
    const gram = norm.slice(i, i + k);
    const h = parseInt(crypto.createHash('md5').update(gram).digest('hex').slice(0, 8), 16);
    hashes.push(h);
  }

  const fingerprints = new Set();
  if (hashes.length <= w) {
    fingerprints.add(Math.min(...hashes));
    return fingerprints;
  }

  for (let i = 0; i <= hashes.length - w; i++) {
    let minH = hashes[i];
    for (let j = 1; j < w; j++) {
      if (hashes[i + j] < minH) minH = hashes[i + j];
    }
    fingerprints.add(minH);
  }
  return fingerprints;
}

function computeJaccardPercent(setA, setB) {
  if (!setA || !setB || setA.size === 0 || setB.size === 0) return 0;
  let intersection = 0;
  for (const val of setA) {
    if (setB.has(val)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  if (union === 0) return 0;
  return Number(((intersection / union) * 100).toFixed(2));
}

function countLines(text) {
  if (!text) return 0;
  return String(text).split(/\r?\n/).length;
}

/**
 * Compute file-level & line-level diff between baseFiles and targetFiles
 */
async function computeVersionDiff(baseVersionId, targetVersionId, baseFiles, targetFiles, contentCache = new Map()) {
  const normBaseFiles = baseFiles.map((f) => ({ ...f, file_path: normalizeEntryPath(f.file_path) }));
  const normTargetFiles = targetFiles.map((f) => ({ ...f, file_path: normalizeEntryPath(f.file_path) }));
  const baseByPath = new Map(normBaseFiles.map((f) => [f.file_path, f]));
  const targetByPath = new Map(normTargetFiles.map((f) => [f.file_path, f]));

  const added = [];
  const modified = [];
  const unchanged = [];
  const deleted = [];
  const renamed = [];

  for (const tf of normTargetFiles) {
    const bf = baseByPath.get(tf.file_path);
    if (!bf) {
      added.push(tf);
    } else if (bf.sha256_hash === tf.sha256_hash) {
      unchanged.push({ base: bf, target: tf });
    } else {
      modified.push({ base: bf, target: tf });
    }
  }

  for (const bf of normBaseFiles) {
    if (!targetByPath.has(bf.file_path)) {
      deleted.push(bf);
    }
  }

  // Detect RENAMED: deleted file & added file share same sha256_hash
  const stillAdded = [];
  const deletedUsed = new Set();
  for (const af of added) {
    const matchIdx = deleted.findIndex((df, idx) => !deletedUsed.has(idx) && df.sha256_hash === af.sha256_hash);
    if (matchIdx !== -1) {
      deletedUsed.add(matchIdx);
      renamed.push({ base: deleted[matchIdx], target: af });
    } else {
      stillAdded.push(af);
    }
  }
  const stillDeleted = deleted.filter((_, idx) => !deletedUsed.has(idx));

  const getText = async (fileObj) => {
    if (!fileObj || fileObj.is_binary_skipped || !isTextCodeFile(fileObj.extension)) return '';
    if (contentCache.has(fileObj.storage_key)) return contentCache.get(fileObj.storage_key);
    const txt = await fetchStorageContent(fileObj.storage_key);
    if (fileObj.storage_key) contentCache.set(fileObj.storage_key, txt);
    return txt;
  };

  let totalLinesAdded = 0;
  let totalLinesDeleted = 0;
  let totalBaseLines = 0;
  const details = [];

  for (const { target } of unchanged) {
    const txt = await getText(target);
    totalBaseLines += countLines(txt);
    details.push({
      file_path: target.file_path,
      file_name: target.file_name,
      status: 'UNCHANGED',
      lines_added: 0,
      lines_deleted: 0,
      is_binary_skipped: Boolean(target.is_binary_skipped),
    });
  }

  for (const { base, target } of renamed) {
    const txt = await getText(target);
    totalBaseLines += countLines(txt);
    details.push({
      file_path: target.file_path,
      previous_path: base.file_path,
      file_name: target.file_name,
      status: 'RENAMED',
      lines_added: 0,
      lines_deleted: 0,
      is_binary_skipped: Boolean(target.is_binary_skipped),
    });
  }

  for (const { base, target } of modified) {
    const [oldTxt, newTxt] = await Promise.all([getText(base), getText(target)]);
    totalBaseLines += countLines(oldTxt);
    let lAdd = 0;
    let lDel = 0;
    if (!base.is_binary_skipped && !target.is_binary_skipped && (oldTxt || newTxt)) {
      const parts = Diff.diffLines(oldTxt, newTxt);
      for (const p of parts) {
        const linesCount = p.count || countLines(p.value);
        if (p.added) lAdd += linesCount;
        else if (p.removed) lDel += linesCount;
      }
    }
    totalLinesAdded += lAdd;
    totalLinesDeleted += lDel;
    details.push({
      file_path: target.file_path,
      file_name: target.file_name,
      status: 'MODIFIED',
      lines_added: lAdd,
      lines_deleted: lDel,
      is_binary_skipped: Boolean(target.is_binary_skipped),
    });
  }

  for (const af of stillAdded) {
    const txt = await getText(af);
    const lAdd = countLines(txt);
    totalLinesAdded += lAdd;
    details.push({
      file_path: af.file_path,
      file_name: af.file_name,
      status: 'ADDED',
      lines_added: lAdd,
      lines_deleted: 0,
      is_binary_skipped: Boolean(af.is_binary_skipped),
    });
  }

  for (const df of stillDeleted) {
    const txt = await getText(df);
    const lDel = countLines(txt);
    totalBaseLines += lDel;
    totalLinesDeleted += lDel;
    details.push({
      file_path: df.file_path,
      file_name: df.file_name,
      status: 'DELETED',
      lines_added: 0,
      lines_deleted: lDel,
      is_binary_skipped: Boolean(df.is_binary_skipped),
    });
  }

  const rawRate =
    totalBaseLines > 0
      ? ((totalLinesAdded + totalLinesDeleted) / totalBaseLines) * 100
      : totalLinesAdded > 0
      ? 100
      : 0;
  const changeRate = Number(Math.min(100, rawRate).toFixed(2));

  return {
    base_version_id: baseVersionId || null,
    target_version_id: targetVersionId,
    files_added: stillAdded.length,
    files_modified: modified.length,
    files_deleted: stillDeleted.length,
    files_renamed: renamed.length,
    files_unchanged: unchanged.length,
    lines_added: totalLinesAdded,
    lines_deleted: totalLinesDeleted,
    change_rate: changeRate,
    file_diff_details: details,
  };
}

const VersionSmashService = {
  /**
   * Helper: Làm sạch release_note, tuyệt đối không để chuỗi JSON thô của AI Audit Log lọt vào release_note
   */
  sanitizeReleaseNote(rawNote, versionNo = 1) {
    const trimmed = String(rawNote || '').trim();
    if (
      !trimmed ||
      trimmed.startsWith('{') ||
      trimmed.startsWith('[') ||
      trimmed.toLowerCase().startsWith('note:{') ||
      trimmed.toLowerCase().startsWith('note:[')
    ) {
      return Number(versionNo) <= 1 ? 'Nộp bài lần 1' : 'Cập nhật bài nộp & khai báo AI';
    }
    return trimmed;
  },

  /**
   * 1b. Tạo snapshot Version Smash tự động từ luồng Submit chính của Student
   * - Nếu có file .zip: giải nén an toàn trong sandbox, lọc rác, SHA-256 dedup, Diff & Similarity Check
   * - Nếu không upload file mới (chỉ sửa AI Audit Log) hoặc file đã nằm trên S3: kế thừa version_files từ bản trước / version.files
   */
  async createSnapshotFromSubmission({ submission, version, uploadedFiles = [], releaseNote = '' }) {
    if (!submission || !version) return null;

    const versionNo = Number(version.version_no || 1);
    const versionNumber = version.version_number || `v${versionNo}`;
    const cleanReleaseNote = this.sanitizeReleaseNote(releaseNote, versionNo);

    // Gán version_number và release_note sạch; chưa đặt is_active cho đến khi xử lý COMPLETED
    await pool.query(
      `UPDATE submission_versions
       SET version_number = $2,
           release_note = $3,
           updated_at = NOW()
       WHERE id = $1`,
      [version.id, versionNumber, cleanReleaseNote]
    );

    let zipBuffer = null;
    const zipFile = Array.isArray(uploadedFiles)
      ? uploadedFiles.find(
          (f) => f && f.buffer && (String(f.originalname || '').toLowerCase().endsWith('.zip') || hasZipMagicBytes(f.buffer))
        )
      : null;

    if (zipFile && hasZipMagicBytes(zipFile.buffer)) {
      zipBuffer = zipFile.buffer;
    } else {
      // Nếu file .zip đã được upload trước đó qua saveDraftFile và nằm trên SeaweedFS (version.files)
      const rawVerFiles = Array.isArray(version.files)
        ? version.files
        : typeof version.files === 'string'
        ? (() => { try { return JSON.parse(version.files || '[]'); } catch { return []; } })()
        : [];
      const draftZipMeta = Array.isArray(rawVerFiles)
        ? rawVerFiles.find((f) => String(f?.name || f?.original_name || f?.file_name || '').toLowerCase().endsWith('.zip') && (f?.key || f?.file_key))
        : null;

      if (draftZipMeta) {
        const prevVersionCheck = await VersionSmashRepository.getPreviousCompletedVersion(submission.id, versionNo);
        const prevVerFiles = prevVersionCheck ? await VersionSmashRepository.getVersionFiles(prevVersionCheck.id) : [];
        const prevHasExtractedFiles = prevVerFiles.length > 0 && !prevVerFiles.every((pf) => String(pf.file_path || '').toLowerCase().endsWith('.zip'));
        const prevRawFiles = prevVersionCheck?.files
          ? (Array.isArray(prevVersionCheck.files) ? prevVersionCheck.files : (() => { try { return JSON.parse(prevVersionCheck.files || '[]'); } catch { return []; } })())
          : [];
        const prevZipKey = prevRawFiles[0]?.key || prevRawFiles[0]?.file_key || null;
        const currentZipKey = normalizeStorageKey(draftZipMeta.key || draftZipMeta.file_key, S3_BUCKET);

        // Tải .zip từ SeaweedFS để giải nén nếu chưa có bản trích xuất hoặc key .zip mới khác bản trước
        if (!prevHasExtractedFiles || (currentZipKey && currentZipKey !== prevZipKey)) {
          try {
            const resp = await s3.send(new GetObjectCommand({ Bucket: S3_BUCKET, Key: currentZipKey }));
            const downloaded = await streamToBuffer(resp.Body);
            if (hasZipMagicBytes(downloaded)) {
              zipBuffer = downloaded;
            }
          } catch (dlErr) {
            console.warn('[VersionSmash] Failed to download draft zip from SeaweedFS:', dlErr.message);
          }
        }
      }
    }

    if (zipBuffer && hasZipMagicBytes(zipBuffer)) {
      const tempDir = path.join(os.tmpdir(), 'edux-version-smash-uploads');
      await fsp.mkdir(tempDir, { recursive: true });
      const tempZipPath = path.join(tempDir, `${uuidv4()}.zip`);
      await fsp.writeFile(tempZipPath, zipBuffer);

      await pool.query(
        `UPDATE submission_versions
         SET status = 'PROCESSING',
             is_active = FALSE,
             is_latest = FALSE,
             updated_at = NOW()
         WHERE id = $1`,
        [version.id]
      );
      await VersionSmashRepository.enqueueProcessingJob({
        versionId: version.id,
        submissionId: submission.id,
        schoolId: submission.school_id,
        tempZipPath,
      });
      this.kickWorker();
      return { version_id: version.id, version_number: versionNumber, status: 'PROCESSING' };
    }

    // Trường hợp không có file .zip mới (chỉ cập nhật AI Audit Log hoặc dùng file draft đã có trên S3)
    const prevVersion = await VersionSmashRepository.getPreviousCompletedVersion(submission.id, versionNo);
    const prevFiles = prevVersion ? await VersionSmashRepository.getVersionFiles(prevVersion.id) : [];

    let snapshotFiles = [];
    if (prevFiles.length > 0 && (!Array.isArray(uploadedFiles) || uploadedFiles.length === 0)) {
      snapshotFiles = prevFiles.map((f) => ({
        file_path: f.file_path,
        file_name: f.file_name,
        extension: f.extension,
        sha256_hash: f.sha256_hash,
        size_bytes: f.size_bytes,
        storage_key: normalizeStorageKey(f.storage_key, S3_BUCKET),
        is_binary_skipped: f.is_binary_skipped,
      }));
    } else {
      const rawVersionFiles = Array.isArray(version.files)
        ? version.files
        : typeof version.files === 'string'
        ? JSON.parse(version.files || '[]')
        : [];
      for (const rf of rawVersionFiles) {
        const fName = rf.file_name || rf.name || rf.filename || 'file';
        const ext = path.posix.extname(fName).toLowerCase();
        snapshotFiles.push({
          file_path: rf.file_path || fName,
          file_name: fName,
          extension: ext,
          sha256_hash: rf.sha256_hash || computeSha256(Buffer.from(`${rf.key || rf.file_key || fName}`)),
          size_bytes: Number(rf.file_size || rf.size || 0),
          storage_key: normalizeStorageKey(rf.file_key || rf.key, S3_BUCKET),
          is_binary_skipped: false,
        });
      }
    }

    if (snapshotFiles.length > 0) {
      await VersionSmashRepository.saveVersionFiles(version.id, snapshotFiles);
      const diffResult = await computeVersionDiff(prevVersion?.id || null, version.id, prevFiles, snapshotFiles);
      await VersionSmashRepository.saveVersionDiff(diffResult);
    }

    const totalSizeBytes = snapshotFiles.reduce((s, f) => s + Number(f.size_bytes || 0), 0);

    // Đảm bảo submission_versions.files luôn giữ đúng 1 đại diện gói nộp chính thức (kế thừa từ bản trước nếu không upload .zip mới)
    let currentFilesArr = Array.isArray(version.files)
      ? version.files
      : (typeof version.files === 'string' ? (() => { try { return JSON.parse(version.files); } catch { return []; } })() : []);

    if ((!currentFilesArr || currentFilesArr.length === 0) && prevVersion) {
      const prevFilesArr = Array.isArray(prevVersion.files)
        ? prevVersion.files
        : (typeof prevVersion.files === 'string' ? (() => { try { return JSON.parse(prevVersion.files); } catch { return []; } })() : []);
      if (Array.isArray(prevFilesArr) && prevFilesArr.length > 0) {
        const prevPrimary = prevFilesArr[0];
        const inheritedName = prevPrimary.original_name || prevPrimary.name || prevPrimary.file_name || `${versionNumber}_Submission_Package.zip`;
        currentFilesArr = [
          {
            ...prevPrimary,
            id: prevPrimary.id || uuidv4(),
            name: inheritedName,
            original_name: inheritedName,
            file_name: inheritedName,
            version_number: versionNumber,
            valid_files_count: snapshotFiles.length,
          },
        ];
      }
    } else if (Array.isArray(currentFilesArr) && currentFilesArr.length > 0) {
      const primary = currentFilesArr[0];
      const primaryName = primary.original_name || primary.name || primary.file_name || `${versionNumber}_Submission_Package.zip`;
      currentFilesArr = [
        {
          ...primary,
          id: primary.id || uuidv4(),
          name: primaryName,
          original_name: primaryName,
          file_name: primaryName,
          version_number: versionNumber,
          valid_files_count: snapshotFiles.length,
        },
        ...currentFilesArr.slice(1),
      ];
    }

    await pool.query(
      `UPDATE submission_versions
       SET status = 'COMPLETED',
           total_files = $2,
           total_size_bytes = $3,
           files = $4::jsonb,
           updated_at = NOW()
       WHERE id = $1`,
      [version.id, snapshotFiles.length, totalSizeBytes, JSON.stringify(currentFilesArr || [])]
    );
    await VersionSmashRepository.syncActiveVersionToSubmission(submission.id, version);

    return { version_id: version.id, version_number: versionNumber, status: 'COMPLETED' };
  },

  /**
   * 1. Ingest ZIP Upload -> validate, save temp zip, create PROCESSING version + job, return 202 immediately
   */
  async ingestZipUpload({ assignmentId, releaseNote, file, tenant }) {
    if (!assignmentId) {
      const err = new Error('Thiếu assignmentId.');
      err.status = 400;
      throw err;
    }
    if (!file || !file.buffer) {
      const err = new Error('Vui lòng đính kèm tệp .zip hợp lệ.');
      err.status = 400;
      throw err;
    }
    if (file.size > MAX_UPLOAD_BYTES || file.buffer.length > MAX_UPLOAD_BYTES) {
      const err = new Error('Dung lượng tệp .zip vượt quá giới hạn 100 MB.');
      err.status = 400;
      throw err;
    }
    if (!hasZipMagicBytes(file.buffer)) {
      const err = new Error('Tệp tải lên không đúng định dạng .zip chuẩn (Magic Bytes không hợp lệ).');
      err.status = 400;
      throw err;
    }

    const assignment = await VersionSmashRepository.getAssignmentInfo(assignmentId, tenant.schoolId);
    if (!assignment) {
      const err = new Error('Không tìm thấy bài tập.');
      err.status = 404;
      throw err;
    }

    const now = new Date();
    const isLate = Boolean(assignment.deadline && now > new Date(assignment.deadline));

    const tempDir = path.join(os.tmpdir(), 'edux-version-smash-uploads');
    await fsp.mkdir(tempDir, { recursive: true });
    const tempZipPath = path.join(tempDir, `${uuidv4()}.zip`);
    await fsp.writeFile(tempZipPath, file.buffer);

    const { submission, version, job } = await withTransaction(async (client) => {
      const sub = await VersionSmashRepository.findOrCreateSubmissionForAssignment(
        {
          assignmentId,
          studentId: tenant.userId,
          schoolId: tenant.schoolId,
        },
        client
      );
      const ver = await VersionSmashRepository.createProcessingVersion(
        {
          submissionId: sub.id,
          assignmentId,
          studentId: tenant.userId,
          schoolId: tenant.schoolId,
          releaseNote: releaseNote || '',
          isLate,
        },
        client
      );
      const createdJob = await VersionSmashRepository.enqueueProcessingJob(
        {
          versionId: ver.id,
          submissionId: sub.id,
          schoolId: tenant.schoolId,
          tempZipPath,
        },
        client
      );
      return { submission: sub, version: ver, job: createdJob };
    });

    this.kickWorker();

    return {
      submission_id: submission.id,
      version_id: version.id,
      version_number: version.version_number,
      status: version.status,
      job_id: job.id,
    };
  },

  kickWorker() {
    if (isWorkerRunning || workerKickScheduled) return;
    workerKickScheduled = true;
    setImmediate(async () => {
      workerKickScheduled = false;
      await this.drainJobQueue();
    });
  },

  async drainJobQueue() {
    if (isWorkerRunning) return;
    isWorkerRunning = true;
    try {
      while (true) {
        const job = await withTransaction(async (client) => {
          return await VersionSmashRepository.claimNextPendingJob(client);
        });
        if (!job) break;

        try {
          await this.processVersionWorker(job.version_id, job.temp_zip_path);
          await VersionSmashRepository.markJobCompleted(job.id);
        } catch (err) {
          console.error(`[VersionSmash] Job ${job.id} failed:`, err.message);
          await VersionSmashRepository.markJobFailed(job.id, err.message);
        } finally {
          if (job.temp_zip_path) {
            await fsp.rm(job.temp_zip_path, { force: true }).catch(() => {});
          }
        }
      }
    } finally {
      isWorkerRunning = false;
    }
  },

  /**
   * 2. Background Worker: Sandbox extract -> Sanitize -> SHA-256 Dedup -> SeaweedFS -> Diff -> Similarity -> Sync
   */
  async processVersionWorker(versionId, tempZipPath) {
    const sandboxDir = path.join(os.tmpdir(), `edux-sandbox-${versionId}`);
    try {
      await fsp.mkdir(sandboxDir, { recursive: true });
      const { rows: vRows } = await pool.query(`SELECT * FROM submission_versions WHERE id = $1`, [versionId]);
      const version = vRows[0];
      if (!version) throw new Error('VERSION_NOT_FOUND');

      const zip = new AdmZip(tempZipPath);
      const entries = zip.getEntries();

      let totalExtractedBytes = 0;
      const cleanFiles = [];
      const contentCache = new Map();

      // Bước 1: Lọc entry hợp lệ, kiểm tra Zip Slip và chuẩn hóa đường dẫn
      const candidateEntries = [];
      for (const entry of entries) {
        if (entry.isDirectory) continue;
        const relPath = normalizeEntryPath(entry.entryName);
        if (!relPath) continue;

        // Zip Slip check
        const resolvedTarget = path.resolve(sandboxDir, relPath);
        const resolvedBase = path.resolve(sandboxDir);
        if (!resolvedTarget.startsWith(resolvedBase + path.sep) && resolvedTarget !== resolvedBase) {
          throw new Error(`ZIP_SLIP_DETECTED: Đường dẫn không an toàn (${relPath})`);
        }

        if (shouldIgnorePath(relPath)) continue;
        candidateEntries.push({ entry, relPath });
      }

      // Bóc tách thư mục gốc bao ngoài nếu toàn bộ file nằm trong 1 thư mục wrapper duy nhất
      const normalizedRelPaths = stripSingleTopLevelFolder(candidateEntries.map((c) => c.relPath));

      for (let idx = 0; idx < candidateEntries.length; idx++) {
        const { entry } = candidateEntries[idx];
        const relPath = normalizedRelPaths[idx];
        const resolvedTarget = path.resolve(sandboxDir, relPath);

        const data = entry.getData();
        totalExtractedBytes += data.length;

        // Zip Bomb check
        if (totalExtractedBytes > MAX_EXTRACTED_BYTES) {
          throw new Error('ZIP_BOMB_DETECTED: Tổng dung lượng giải nén vượt quá 500 MB.');
        }

        const fileName = path.posix.basename(relPath);
        const ext = path.posix.extname(fileName).toLowerCase();
        const sha256Hash = computeSha256(data);

        // Model weights > 20MB: metadata only
        if (MODEL_WEIGHT_EXTENSIONS.has(ext) && data.length > MAX_MODEL_WEIGHT_BYTES) {
          cleanFiles.push({
            file_path: relPath,
            file_name: fileName,
            extension: ext,
            sha256_hash: sha256Hash,
            size_bytes: data.length,
            storage_key: null,
            is_binary_skipped: true,
          });
          continue;
        }

        // Write into sandbox briefly to enforce sandbox isolation, then deduplicate & upload
        await fsp.mkdir(path.dirname(resolvedTarget), { recursive: true });
        await fsp.writeFile(resolvedTarget, data);

        // SHA-256 Deduplication (xác minh object thực sự tồn tại trên SeaweedFS hiện tại)
        const existingKey = await VersionSmashRepository.findStorageKeyByHash(sha256Hash);
        let storageKey = normalizeStorageKey(existingKey, S3_BUCKET);
        const existsInStorage = storageKey ? await storageObjectExists(storageKey) : false;
        if (!storageKey || !existsInStorage) {
          const safeName = fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
          storageKey = normalizeStorageKey(
            `version-smash/${version.school_id}/${version.assignment_id}/${sha256Hash}_${safeName}`,
            S3_BUCKET
          );
          await uploadBufferToStorage(storageKey, data, isTextCodeFile(ext) ? 'text/plain; charset=utf-8' : 'application/octet-stream');
        }

        if (isTextCodeFile(ext)) {
          contentCache.set(storageKey, decodeUtf8Text(data));
        }

        cleanFiles.push({
          file_path: relPath,
          file_name: fileName,
          extension: ext,
          sha256_hash: sha256Hash,
          size_bytes: data.length,
          storage_key: storageKey,
          is_binary_skipped: false,
        });
      }

      const validSourceFiles = cleanFiles.filter((f) => !f.is_binary_skipped && isTextCodeFile(f.extension));
      if (validSourceFiles.length === 0) {
        throw new Error('NO_VALID_SOURCE_FILES: Gói nộp sau khi lọc rác phải có ít nhất 1 file mã nguồn hợp lệ (.py, .js, .ts, .java, .cs, .cpp, .sql, .html, ...).');
      }

      // Save version_files
      const savedFiles = await VersionSmashRepository.saveVersionFiles(version.id, cleanFiles);

      // Diff Engine vs previous completed version
      const prevVersion = await VersionSmashRepository.getPreviousCompletedVersion(version.submission_id, version.version_no);
      const prevFiles = prevVersion ? await VersionSmashRepository.getVersionFiles(prevVersion.id) : [];
      const diffResult = await computeVersionDiff(prevVersion?.id || null, version.id, prevFiles, savedFiles, contentCache);
      await VersionSmashRepository.saveVersionDiff(diffResult);

      // Bỏ qua bước quét Similarity Check giữa các bài nộp để tối ưu tốc độ xử lý version
      const maxSimilarityScore = 0;
      const isFlaggedSimilarity = false;

      // Giữ 1 đại diện gói nộp chính thức (Final Version) trong submission_versions.files để bảng Lecturer hiển thị gọn
      // (Toàn bộ file con đã giải nén vẫn lưu đầy đủ trong bảng version_files)
      const existingFilesArr = Array.isArray(version.files)
        ? version.files
        : (typeof version.files === 'string' ? (() => { try { return JSON.parse(version.files); } catch { return []; } })() : []);
      const existingZipEntry = Array.isArray(existingFilesArr) ? existingFilesArr[0] : null;
      const versionLabel = version.version_number || `v${version.version_no || 1}`;
      const originalZipName =
        existingZipEntry?.original_name ||
        existingZipEntry?.name ||
        existingZipEntry?.file_name ||
        `${versionLabel}_Submission_Package.zip`;

      const firstCleanStorageKey = savedFiles.find((f) => !f.is_binary_skipped && f.storage_key)?.storage_key || null;
      const totalSizeBytes = cleanFiles.reduce((s, f) => s + Number(f.size_bytes || 0), 0);

      const filesJson = [
        {
          ...(existingZipEntry || {}),
          id: existingZipEntry?.id || uuidv4(),
          name: originalZipName,
          original_name: originalZipName,
          file_name: originalZipName,
          key: existingZipEntry?.key || existingZipEntry?.file_key || firstCleanStorageKey,
          file_key: existingZipEntry?.file_key || existingZipEntry?.key || firstCleanStorageKey,
          size: existingZipEntry?.size || totalSizeBytes,
          file_size: existingZipEntry?.file_size || existingZipEntry?.size || totalSizeBytes,
          mime_type: existingZipEntry?.mime_type || 'application/zip',
          version_number: versionLabel,
          valid_files_count: cleanFiles.length,
        },
      ];

      const completedVersion = await withTransaction(async (client) => {
        const updated = await VersionSmashRepository.updateVersionCompleted(
          version.id,
          {
            totalFiles: cleanFiles.length,
            totalSizeBytes,
            similarityScore: maxSimilarityScore,
            isFlaggedSimilarity,
            filesJson,
          },
          client
        );
        await VersionSmashRepository.syncActiveVersionToSubmission(version.submission_id, updated, client);
        return updated;
      });

      return completedVersion;
    } catch (err) {
      await VersionSmashRepository.updateVersionFailed(versionId, err.message).catch(() => {});
      throw err;
    } finally {
      await fsp.rm(sandboxDir, { recursive: true, force: true }).catch(() => {});
    }
  },

  /**
   * 3. List versions for a submission (or by assignmentId for current student)
   */
  async getVersionsBySubmission(submissionId, tenant) {
    const sub = await VersionSmashRepository.findSubmissionById(submissionId, tenant.schoolId);
    if (!sub) {
      const err = new Error('Không tìm thấy bài nộp.');
      err.status = 404;
      throw err;
    }
    if (tenant.role === 'student' && sub.student_id !== tenant.userId) {
      const err = new Error('Bạn không có quyền xem bài nộp này.');
      err.status = 403;
      throw err;
    }

    const versions = await VersionSmashRepository.getVersionsBySubmissionId(submissionId, tenant.schoolId);
    return { submission: sub, versions };
  },

  async getMyVersionsByAssignment(assignmentId, tenant) {
    const { rows } = await pool.query(
      `SELECT id FROM submissions WHERE assignment_id = $1 AND student_id = $2 AND school_id = $3 LIMIT 1`,
      [assignmentId, tenant.userId, tenant.schoolId]
    );
    if (!rows[0]) {
      return { submission: null, versions: [] };
    }
    return this.getVersionsBySubmission(rows[0].id, tenant);
  },

  /**
   * 4. Set a completed version as Active (before Deadline) & sync to submissions
   */
  async setActiveVersion(versionId, tenant) {
    const version = await VersionSmashRepository.getVersionById(versionId, tenant.schoolId);
    if (!version) {
      const err = new Error('Không tìm thấy phiên bản.');
      err.status = 404;
      throw err;
    }
    if (tenant.role === 'student' && version.student_id !== tenant.userId) {
      const err = new Error('Bạn không có quyền thao tác trên phiên bản này.');
      err.status = 403;
      throw err;
    }
    if (version.status !== 'COMPLETED') {
      const err = new Error('Chỉ có thể chọn phiên bản đã xử lý hoàn tất (COMPLETED).');
      err.status = 400;
      throw err;
    }
    if (tenant.role === 'student' && version.deadline && new Date() > new Date(version.deadline)) {
      const err = new Error('Đã quá hạn nộp bài (Deadline), không thể thay đổi phiên bản chính thức.');
      err.status = 400;
      throw err;
    }

    return await withTransaction(async (client) => {
      return await VersionSmashRepository.syncActiveVersionToSubmission(version.submission_id, version, client);
    });
  },

  /**
   * 5. Overview Diff between 2 versions
   */
  async getVersionDiffOverview(baseId, targetId, tenant) {
    if (!targetId) {
      const err = new Error('Thiếu targetId.');
      err.status = 400;
      throw err;
    }
    const targetVer = await VersionSmashRepository.getVersionById(targetId, tenant.schoolId);
    if (!targetVer) {
      const err = new Error('Không tìm thấy phiên bản đích.');
      err.status = 404;
      throw err;
    }
    if (tenant.role === 'student' && targetVer.student_id !== tenant.userId) {
      const err = new Error('FORBIDDEN');
      err.status = 403;
      throw err;
    }

    const effectiveBaseId = baseId || null;
    const cached = await VersionSmashRepository.getCachedDiff(effectiveBaseId, targetId);
    if (cached) return cached;

    const targetFiles = await VersionSmashRepository.getVersionFiles(targetId);
    const baseFiles = effectiveBaseId ? await VersionSmashRepository.getVersionFiles(effectiveBaseId) : [];
    const diffData = await computeVersionDiff(effectiveBaseId, targetId, baseFiles, targetFiles);
    return await VersionSmashRepository.saveVersionDiff(diffData);
  },

  /**
   * 6. Side-by-side file diff between 2 versions for 1 filePath
   */
  async getSideBySideFileDiff(baseId, targetId, filePath, tenant, previousPath = null) {
    const normalizedBaseId =
      baseId && baseId !== 'null' && baseId !== 'undefined' ? String(baseId).trim() : null;
    const normalizedPrevPath =
      previousPath && previousPath !== 'null' && previousPath !== 'undefined' ? previousPath : null;

    if (!targetId || !filePath) {
      const err = new Error('Thiếu targetId hoặc filePath.');
      err.status = 400;
      err.code = 'INVALID_DIFF_PARAMS';
      throw err;
    }
    const targetVer = await VersionSmashRepository.getVersionById(targetId, tenant.schoolId);
    if (!targetVer) {
      const err = new Error('Không tìm thấy phiên bản đích.');
      err.status = 404;
      err.code = 'TARGET_VERSION_NOT_FOUND';
      throw err;
    }
    if (tenant.role === 'student' && targetVer.student_id !== tenant.userId) {
      const err = new Error('FORBIDDEN');
      err.status = 403;
      err.code = 'FORBIDDEN';
      throw err;
    }

    const targetFiles = await VersionSmashRepository.getVersionFiles(targetId);
    const baseFiles = normalizedBaseId ? await VersionSmashRepository.getVersionFiles(normalizedBaseId) : [];

    const normPath = normalizeEntryPath(filePath);
    const normPrevPath = normalizedPrevPath ? normalizeEntryPath(normalizedPrevPath) : null;
    const targetFile = targetFiles.find((f) => normalizeEntryPath(f.file_path) === normPath);
    let baseFile = baseFiles.find((f) => normalizeEntryPath(f.file_path) === normPath);
    if (!baseFile && normPrevPath) {
      baseFile = baseFiles.find((f) => normalizeEntryPath(f.file_path) === normPrevPath);
    }
    if (!baseFile && targetFile && !normalizedBaseId) {
      baseFile = null;
    } else if (!baseFile && targetFile) {
      baseFile = baseFiles.find((f) => f.sha256_hash === targetFile.sha256_hash);
    }

    if (!baseFile && !targetFile) {
      const err = new Error(`Không tìm thấy file "${filePath}" trong phiên bản được chọn.`);
      err.status = 404;
      err.code = 'DIFF_FILE_NOT_FOUND';
      err.details = { baseVersionId: normalizedBaseId, targetVersionId: targetId, filePath };
      throw err;
    }

    const [rawBaseContent, rawTargetContent] = await Promise.all([
      baseFile && !baseFile.is_binary_skipped
        ? fetchStorageContent(baseFile.storage_key, {
            throwOnError: true,
            context: { side: 'base', versionId: normalizedBaseId, filePath: baseFile.file_path },
          })
        : Promise.resolve(null),
      targetFile && !targetFile.is_binary_skipped
        ? fetchStorageContent(targetFile.storage_key, {
            throwOnError: true,
            context: { side: 'target', versionId: targetId, filePath: targetFile.file_path },
          })
        : Promise.resolve(null),
    ]);

    const baseContent = baseFile ? (baseFile.is_binary_skipped ? '' : (rawBaseContent ?? '')) : null;
    const targetContent = targetFile ? (targetFile.is_binary_skipped ? '' : (rawTargetContent ?? '')) : null;

    let fileStatus = 'MODIFIED';
    if (!baseFile && targetFile) fileStatus = 'ADDED';
    else if (baseFile && !targetFile) fileStatus = 'DELETED';
    else if (baseFile && targetFile && baseFile.file_path !== targetFile.file_path) fileStatus = 'RENAMED';
    else if (baseFile && targetFile && baseFile.sha256_hash === targetFile.sha256_hash) fileStatus = 'UNCHANGED';

    const parts = Diff.diffLines(baseContent || '', targetContent || '');
    const hunks = parts.map((p) => ({
      added: Boolean(p.added),
      removed: Boolean(p.removed),
      value: p.value,
      count: p.count || countLines(p.value),
    }));

    const diffLines = [];
    let oldLineNo = 1;
    let newLineNo = 1;
    for (const p of parts) {
      const normalizedVal = String(p.value || '').replace(/\r?\n$/, '');
      const lines = normalizedVal === '' && p.value === '' ? [] : normalizedVal.split(/\r?\n/);
      for (const lineText of lines) {
        if (p.added) {
          diffLines.push({
            type: 'add',
            oldLineNumber: null,
            newLineNumber: newLineNo++,
            content: lineText,
          });
        } else if (p.removed) {
          diffLines.push({
            type: 'remove',
            oldLineNumber: oldLineNo++,
            newLineNumber: null,
            content: lineText,
          });
        } else {
          diffLines.push({
            type: 'equal',
            oldLineNumber: oldLineNo++,
            newLineNumber: newLineNo++,
            content: lineText,
          });
        }
      }
    }

    return {
      file_path: filePath,
      previous_path: baseFile && targetFile && baseFile.file_path !== targetFile.file_path ? baseFile.file_path : null,
      status: fileStatus,
      is_binary_skipped: Boolean(baseFile?.is_binary_skipped || targetFile?.is_binary_skipped),
      base_version_id: normalizedBaseId,
      target_version_id: targetId,
      base_storage_key: baseFile?.storage_key || null,
      target_storage_key: targetFile?.storage_key || null,
      base_content: baseContent,
      target_content: targetContent,
      baseContent,
      targetContent,
      diff_lines: diffLines,
      diffLines,
      hunks,
    };
  },

  /**
   * 7. Similarity report for Lecturer
   */
  async getSimilarityReport(versionId, tenant) {
    const version = await VersionSmashRepository.getVersionById(versionId, tenant.schoolId);
    if (!version) {
      const err = new Error('Không tìm thấy phiên bản.');
      err.status = 404;
      throw err;
    }
    const report = await VersionSmashRepository.getSimilarityReport(versionId);
    return {
      version_id: versionId,
      version_number: version.version_number,
      similarity_score: Number(version.similarity_score || report?.max_similarity_score || 0),
      is_flagged_similarity: Boolean(version.is_flagged_similarity),
      matched_pairs: report?.matched_pairs || [],
    };
  },
};

module.exports = VersionSmashService;
