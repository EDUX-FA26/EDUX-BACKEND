const ExcelJS = require('exceljs');
const GradingRepository = require('./grading.repository');
const {
  evaluateRubricWithGemini,
  evaluateRubricAuditOnlyWithGemini,
  generateVivaQuestionsFromAstWithGemini,
  generatePedagogicalFallbackResult,
  applyScoringGuardrails,
  filterAndRescaleRubricsForNonAi,
} = require('../../config/gemini.config');
const { normalizeAuditData, buildNormalizedRubricAuditForGrading } = require('../../utils/aiAuditHelper');
const AssignmentRepository = require('../assignments/assignment.repository');
const { DEFAULT_RUBRIC_CONFIGS } = require('../assignments/assignment.constants');

// ─── Helpers ────────────────────────────────────────────────────────────────

const MAIN_LOGIC_EXT_REGEX = /\.(java|js|jsx|ts|tsx|py|go|cpp|cs)$/i;
const IGNORED_DIR_REGEX = /(^|\/)(node_modules|\.git|dist|build|\.next|out|target|bin|obj|coverage|__pycache__|\.venv|venv|\.idea|\.vscode)\//i;
const IGNORED_FILE_REGEX = /(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|composer\.lock|cargo\.lock|poetry\.lock|\.min\.(js|css)|\.map|\.d\.ts|\.(png|jpe?g|gif|svg|ico|webp|bmp|pdf|woff2?|ttf|eot|mp4|mp3|zip|tar|gz|jar|class|exe|dll|so|dylib|pyc|o|a))$/i;
const MAX_SOURCE_CONTEXT_CHARS = 12000;
const MAX_AUDIT_SOURCE_CHARS = 9000;
const MAX_VIVA_SOURCE_CHARS = 5000;

function isIgnoredEntry(filePath = '') {
  const normalized = String(filePath).replace(/\\/g, '/');
  return IGNORED_DIR_REGEX.test(normalized) || IGNORED_FILE_REGEX.test(normalized);
}

/**
 * Rút gọn mã nguồn trước khi đưa vào prompt Gemini:
 * - Loại bỏ block comment dài (/* ... *\/, docstring Python dài)
 * - Loại bỏ khoảng trắng cuối dòng và dòng trống dư thừa
 */
function compactSourceCode(rawText = '') {
  if (typeof rawText !== 'string' || !rawText) return '';
  return rawText
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/"""[\s\S]{80,}?"""/g, '')
    .replace(/'''[\s\S]{80,}?'''/g, '')
    .replace(/[ \t]+$/gm, '')
    .replace(/\r?\n\s*\r?\n+/g, '\n')
    .trim();
}

/**
 * Trích xuất AST summary nhẹ (imports, classes, functions) dùng chung cho ZIP và file đơn lẻ
 */
function extractAstSummary(text = '') {
  const imports = [];
  const classes = [];
  const functions = [];

  text.split('\n').forEach((line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (trimmed.startsWith('import ') || trimmed.startsWith('from ') || trimmed.startsWith('package ') || trimmed.startsWith('using ') || trimmed.startsWith('#include ')) {
      imports.push(trimmed);
    }
    const classMatch =
      trimmed.match(/^(?:public\s+|protected\s+|private\s+)?(?:abstract\s+|final\s+)?class\s+([A-Za-z0-9_]+)/) ||
      trimmed.match(/^(?:export\s+)?class\s+([A-Za-z0-9_]+)/) ||
      trimmed.match(/^type\s+([A-Za-z0-9_]+)\s+struct\b/);
    if (classMatch) classes.push(classMatch[1]);

    const funcMatch =
      trimmed.match(/^(?:async\s+)?def\s+([A-Za-z0-9_]+)\s*\(/) ||
      trimmed.match(/^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z0-9_]+)\s*\(/) ||
      trimmed.match(/^func\s+(?:\([^)]+\)\s*)?([A-Za-z0-9_]+)\s*\(/) ||
      trimmed.match(/(?:public|protected|private|static|\s)+[\w<>\[\]]+\s+([A-Za-z0-9_]+)\s*\([^)]*\)\s*\{?/);
    if (funcMatch) functions.push(funcMatch[1]);
  });

  return {
    imports: imports.slice(0, 15),
    classes: classes.slice(0, 15),
    functions: functions.slice(0, 20),
  };
}

/**
 * Chấm điểm ưu tiên file logic chính để đưa vào ngân sách 12,000 ký tự
 */
function scoreFilePriority(filePath = '', ast = { classes: [], functions: [] }) {
  const p = String(filePath).replace(/\\/g, '/');
  let score = 0;
  if (/(src|app|core|service|controller|handler|model|entity|domain|api|routes|logic|algorithm)/i.test(p)) score += 50;
  if (/(main|index|app|server|service|controller|manager|engine|solver)/i.test(p)) score += 30;
  score += (ast.classes?.length || 0) * 5 + (ast.functions?.length || 0) * 3;
  if (/(\.test\.|\.spec\.|__tests__|\/tests?\/|mock|fixture|config|constant|setup)/i.test(p)) score -= 40;
  return score;
}

/**
 * Giới hạn tổng ngữ cảnh mã nguồn gửi sang Gemini tối đa maxTotalChars (~12,000 ký tự),
 * ưu tiên các file có logic xử lý chính.
 */
function applyContextBudget(codeContents = [], maxTotalChars = MAX_SOURCE_CONTEXT_CHARS) {
  const sorted = [...codeContents].sort((a, b) => (b.priorityScore || 0) - (a.priorityScore || 0));
  const selected = [];
  let remaining = maxTotalChars;

  for (const item of sorted) {
    if (remaining <= 200) break;
    const perFileCap = Math.min(4000, remaining);
    const compacted = compactSourceCode(item.rawText || item.sampleContent || '');
    if (!compacted) continue;
    const sampleContent = compacted.slice(0, perFileCap);
    remaining -= sampleContent.length;
    selected.push({
      path: item.path,
      size: item.size,
      imports: item.imports || [],
      classes: item.classes || [],
      functions: item.functions || [],
      sampleContent,
    });
  }

  return selected;
}

/**
 * Tạo chuỗi ngữ cảnh mã nguồn có giới hạn ký tự, luôn ưu tiên AST summary + file/hàm trọng yếu trước khi đưa code snippet.
 */
function buildBoundedSourceContext(extractedData, clientContext = {}, filesList = [], maxChars = MAX_AUDIT_SOURCE_CHARS) {
  if (extractedData && Array.isArray(extractedData.fileTree) && extractedData.fileTree.length > 0) {
    const cappedTree = extractedData.fileTree.slice(0, 30);
    const filesOverview = cappedTree
      .map(f => `- ${f.path} (${f.size} bytes)`)
      .join('\n') + (extractedData.fileTree.length > 30 ? `\n... và ${extractedData.fileTree.length - 30} tệp khác` : '');

    const astSummaryLines = (extractedData.codeContents || []).map((c) => {
      const parts = [c.path];
      if (c.classes?.length) parts.push(`Class: ${c.classes.join(', ')}`);
      if (c.functions?.length) parts.push(`Hàm: ${c.functions.join(', ')}`);
      if (c.imports?.length) parts.push(`Import: ${c.imports.slice(0, 5).join(', ')}`);
      return `- ${parts.join(' | ')}`;
    });

    const headerSection = [
      `[DANH SÁCH TẬP TIN LOGIC CHÍNH (${extractedData.fileTree.length} tệp)]:`,
      filesOverview,
      '',
      `[TÓM TẮT AST CÁC FILE TRỌNG YẾU]:`,
      astSummaryLines.join('\n') || '(Không có AST)',
      '',
      `[MÃ NGUỒN RÚT GỌN (ƯU TIÊN FILE TRỌNG YẾU)]:`,
    ].join('\n');

    let remaining = Math.max(0, maxChars - headerSection.length);
    const snippetBlocks = [];

    for (const c of (extractedData.codeContents || [])) {
      if (remaining <= 120) break;
      const prefix = `\n--- TỆP TIN: ${c.path} (${c.size} bytes) ---\n`;
      if (remaining <= prefix.length + 60) break;
      const codeBudget = remaining - prefix.length;
      const body = String(c.sampleContent || '');
      const slicedBody = body.length > codeBudget
        ? `${body.slice(0, Math.max(0, codeBudget - 25))}\n... [truncated]`
        : body;
      const block = `${prefix}${slicedBody}`;
      snippetBlocks.push(block);
      remaining -= block.length + 1;
    }

    return `${headerSection}\n${snippetBlocks.join('\n')}`.slice(0, maxChars);
  }

  const filesDescription = filesList.length > 0
    ? filesList.slice(0, 20).map((f, i) => `- Tệp ${i + 1}: ${f.name || f.filename || 'Tập tin'} (${f.size || 0} bytes)`).join('\n')
    : 'Không tìm thấy tệp đính kèm.';

  const rawClientCode = clientContext.fileTextContent || clientContext.codeSnippet || '';
  const ast = extractAstSummary(rawClientCode);
  const astHeader = [
    ast.classes.length > 0 ? `• Class: ${ast.classes.join(', ')}` : '',
    ast.functions.length > 0 ? `• Hàm: ${ast.functions.join(', ')}` : '',
    ast.imports.length > 0 ? `• Import: ${ast.imports.slice(0, 8).join(', ')}` : '',
  ].filter(Boolean).join('\n');

  const prefix = [
    `[DANH SÁCH TẬP TIN]:`,
    filesDescription,
    astHeader ? `\n[TÓM TẮT AST]:\n${astHeader}` : '',
    '',
    `[MÃ NGUỒN]:`,
  ].filter(Boolean).join('\n');

  const codeBudget = Math.max(400, maxChars - prefix.length - 2);
  const compactedClientCode = compactSourceCode(rawClientCode);
  const boundedClientCode = compactedClientCode.length > codeBudget
    ? `${compactedClientCode.slice(0, Math.max(0, codeBudget - 20))}\n... [truncated]`
    : compactedClientCode;

  return `${prefix}\n${boundedClientCode || 'Mã nguồn đã được gửi qua client editor.'}`.slice(0, maxChars);
}

/**
 * Kiểm tra lecturer có phải là giảng viên của class_id đó trong trường hiện tại không.
 */
function assertLecturer(tenant, lecturerId) {
  if (tenant.role === 'school_admin') return; // school_admin được phép trong phạm vi trường đã kiểm tra
  if (tenant.role !== 'lecturer') throw new Error('FORBIDDEN');
  if (tenant.userId !== lecturerId) throw new Error('FORBIDDEN');
}

/**
 * Trích xuất tập tin bài nộp, cấu trúc AST và Lịch sử Git commit thực tế
 * (Đã tối ưu: chỉ đọc file logic chính, bỏ qua lock/config/ảnh/build, rút gọn & giới hạn ~12,000 ký tự)
 */
async function extractSubmissionFiles(filesList) {
  let zipBuffer = null;
  const { s3, S3_BUCKET } = require('../../config/seaweed.config');
  const { GetObjectCommand } = require('@aws-sdk/client-s3');
  const AdmZip = require('adm-zip');
  const fs = require('fs');

  const zipFileMeta = (filesList || []).find(f => 
    (f.name || f.filename || '').toLowerCase().endsWith('.zip') || 
    (f.key || '').toLowerCase().endsWith('.zip')
  );

  if (zipFileMeta && zipFileMeta.key) {
    try {
      const command = new GetObjectCommand({ Bucket: S3_BUCKET, Key: zipFileMeta.key });
      const res = await s3.send(command);
      const chunks = [];
      for await (const chunk of res.Body) {
        chunks.push(chunk);
      }
      zipBuffer = Buffer.concat(chunks);
    } catch (err) {
      if (fs.existsSync('temp_sub.zip')) {
        zipBuffer = fs.readFileSync('temp_sub.zip');
      }
    }
  } else if (fs.existsSync('temp_sub.zip')) {
    zipBuffer = fs.readFileSync('temp_sub.zip');
  }

  if (zipBuffer) {
    try {
      const zip = new AdmZip(zipBuffer);
      const entries = zip.getEntries();
      const fileTree = [];
      const rawCodeContents = [];
      let gitHistory = null;

      for (const entry of entries) {
        if (entry.isDirectory) continue;

        // Trích xuất git log từ .git/logs/HEAD
        if (entry.entryName.endsWith('.git/logs/HEAD')) {
          const logText = entry.getData().toString('utf8');
          const lines = logText.trim().split('\n').filter(Boolean);
          const commits = lines.map(line => {
            const parts = line.split('\t');
            const header = parts[0] || '';
            const msg = parts[1] || '';
            const match = header.match(/^(\w+)\s+(\w+)\s+([^<]+)<([^>]+)>\s+(\d+)\s+([+-]\d+)/);
            if (match) {
              const ts = parseInt(match[5], 10);
              return {
                commitHash: match[2].slice(0, 7),
                author: match[3].trim(),
                email: match[4].trim(),
                timestamp: ts,
                date: new Date(ts * 1000).toISOString(),
                message: msg
              };
            }
            return { raw: line };
          });
          gitHistory = {
            totalCommits: commits.length,
            commits: commits.slice(-15)
          };
          continue;
        }

        if (isIgnoredEntry(entry.entryName)) continue;

        if (!MAIN_LOGIC_EXT_REGEX.test(entry.entryName)) continue;

        fileTree.push({
          path: entry.entryName,
          size: entry.header.size
        });

        const text = entry.getData().toString('utf8');
        const ast = extractAstSummary(text);
        rawCodeContents.push({
          path: entry.entryName,
          size: entry.header.size,
          ...ast,
          priorityScore: scoreFilePriority(entry.entryName, ast),
          rawText: text,
        });
      }

      const codeContents = applyContextBudget(rawCodeContents, MAX_SOURCE_CONTEXT_CHARS);
      return { fileTree, codeContents, gitHistory };
    } catch (zipErr) {
      console.warn('Lỗi giải nén ZIP bài nộp:', zipErr.message);
    }
  }

  // Nếu không có file ZIP, ưu tiên danh sách file mã nguồn logic chính; chỉ fallback sang doc/text nếu không có file code nào
  const standaloneLogicFiles = (filesList || []).filter(f =>
    !isIgnoredEntry(f.name || f.filename || f.key || '') &&
    MAIN_LOGIC_EXT_REGEX.test(f.name || f.filename || f.key || '') &&
    f.key
  );
  const fallbackDocRegex = /\.(md|txt|docx)$/i;
  const standaloneFiles = standaloneLogicFiles.length > 0
    ? standaloneLogicFiles
    : (filesList || []).filter(f =>
        !isIgnoredEntry(f.name || f.filename || f.key || '') &&
        fallbackDocRegex.test(f.name || f.filename || f.key || '') &&
        f.key
      );

  if (standaloneFiles.length > 0) {
    try {
      const fileTree = [];
      const rawCodeContents = [];

      await Promise.all(standaloneFiles.map(async (f) => {
        const fileName = f.name || f.filename || f.key;
        try {
          const command = new GetObjectCommand({ Bucket: S3_BUCKET, Key: f.key });
          const res = await s3.send(command);
          const chunks = [];
          for await (const chunk of res.Body) {
            chunks.push(chunk);
          }
          const buffer = Buffer.concat(chunks);
          let text = '';
          if (fileName.toLowerCase().endsWith('.docx')) {
            try {
              const zip = new AdmZip(buffer);
              const docXml = zip.getEntry('word/document.xml');
              if (docXml) {
                text = docXml.getData().toString('utf-8').replace(/<w:p[^>]*>/g, '\n').replace(/<[^>]+>/g, '').trim();
              }
            } catch (e) {}
          } else {
            text = buffer.toString('utf-8');
          }

          if (text) {
            fileTree.push({
              path: fileName,
              size: buffer.length
            });

            const ast = extractAstSummary(text);
            rawCodeContents.push({
              path: fileName,
              size: buffer.length,
              ...ast,
              priorityScore: scoreFilePriority(fileName, ast),
              rawText: text,
            });
          }
        } catch (fErr) {
          console.warn(`[extractSubmissionFiles] Lỗi đọc file ${fileName}:`, fErr.message);
        }
      }));

      if (rawCodeContents.length > 0) {
        const codeContents = applyContextBudget(rawCodeContents, MAX_SOURCE_CONTEXT_CHARS);
        return { fileTree, codeContents, gitHistory: null };
      }
    } catch (err) {
      console.warn('Lỗi đọc các file đơn lẻ của bài nộp:', err.message);
    }
  }

  return null;
}

// ─── Grade Service ───────────────────────────────────────────────────────────

const GradingService = {
  // ── UC 37 – Create Grade ───────────────────────────────────────────────────
  /**
   * Chỉ nhận submissionId từ frontend.
   * Backend tự lấy assignment_id, student_id, class_id, lecturer_id
   * từ DB thông qua submission JOIN theo school_id.
   * Gom toàn bộ việc lưu điểm và trạng thái vào 1 Atomic Database Transaction.
   */
  async createGrade({ submissionId, score, maxScore, feedback, rubrics, reviewTopics }, tenant) {
    // 1. Lấy submission + context trong trường hiện tại
    const submission = await GradingRepository.findSubmissionById(submissionId, tenant.schoolId);
    if (!submission || submission.submission_status === 'draft') throw new Error('SUBMISSION_NOT_FOUND');

    // 2. Kiểm tra quyền (lecturer của class đó hoặc school_admin của trường)
    assertLecturer(tenant, submission.lecturer_id);

    // 3. max_score: ưu tiên dùng giá trị gửi lên, fallback về assignment.max_score
    const resolvedMaxScore = maxScore ?? submission.assignment_max_score ?? 10;

    // 4. Validate và khóa trần điểm tuyệt đối trong khoảng [0, max_score]
    const clampedScore = Math.min(resolvedMaxScore, Math.max(0, Number(Number(score || 0).toFixed(2))));

    // 5. Gom toàn bộ thao tác Publish Grade vào 1 Database Transaction nguyên tử:
    //    Lưu điểm (score, max_score, feedback, rubrics),
    //    cập nhật trạng thái bài nộp (status = 'graded', published_at = NOW(), final_score = score),
    //    cập nhật submission_version, và cập nhật graded_count trong assignments
    const grade = await GradingRepository.saveGradeAndPublishAtomic({
      school_id: tenant.schoolId,
      submission_id: submissionId,
      assignment_id: submission.assignment_id,
      student_id: submission.student_id,
      class_id: submission.class_id,
      score: clampedScore,
      max_score: resolvedMaxScore,
      feedback: feedback ?? '',
      graded_by: tenant.userId,
      rubrics: rubrics ?? null,
    });

    // 6. Tự động lưu/duyệt danh sách review topics vào submission_review_topics (chạy độc lập, không block điểm)
    try {
      if (Array.isArray(reviewTopics) && reviewTopics.length > 0) {
        await this.approveSubmissionReviewTopics(submissionId, { topics: reviewTopics }, tenant);
      } else {
        const existingTopics = await GradingRepository.getReviewTopicsBySubmission(submissionId, tenant.schoolId);
        if (!existingTopics || existingTopics.length === 0) {
          const evalRec = await GradingRepository.findAiEvaluationBySubmissionId(submissionId, tenant.schoolId);
          const evalData = typeof evalRec?.evaluation_data === 'string'
            ? JSON.parse(evalRec.evaluation_data)
            : evalRec?.evaluation_data;
          const recTopics = evalData?.recommended_topics || [];
          if (Array.isArray(recTopics) && recTopics.length > 0) {
            await this.approveSubmissionReviewTopics(submissionId, { topics: recTopics }, tenant);
          }
        }
      }
    } catch (syncErr) {
      console.warn('[createGrade] Auto-sync review topics notice:', syncErr.message);
    }

    // 7. TÁCH CÁC TÁC VỤ AI VÀ THÔNG BÁO CHẠY NGẦM HOÀN TOÀN KHỎI LUỒNG HTTP RESPONSE:
    setImmediate(async () => {
      try {
        const ClassAiAdvisorService = require('../classes/classAiAdvisor.service');
        await ClassAiAdvisorService.generateAndSaveAdvisory(
          submission.class_id,
          {
            id: submission.assignment_id,
            title: submission.assignment_title || 'Bài tập'
          },
          tenant.schoolId
        );
      } catch (e) {
        console.warn('[createGrade] Background advisor snapshot generation failed:', e.message);
      }
    });

    setImmediate(async () => {
      try {
        const notify = require('../../utils/notify');
        await notify.gradePublished({
          userId: submission.student_id,
          assignmentTitle: submission.assignment_title || 'Bài tập',
          score,
          submissionId,
        });
      } catch (notifErr) {
        console.warn('[createGrade] Background notification failed:', notifErr.message);
      }
    });

    return grade;
  },

  // ── UC 38 – Update Grade ───────────────────────────────────────────────────
  async updateGrade(gradeId, { score, maxScore, feedback, rubrics, reviewTopics }, tenant) {
    // 1. Lấy grade trong trường hiện tại
    const grade = await GradingRepository.findById(gradeId, tenant.schoolId);
    if (!grade) throw new Error('GRADE_NOT_FOUND');

    // 2. Kiểm tra quyền
    assertLecturer(tenant, grade.lecturer_id);

    // 3. Nếu đổi score, validate và khóa trần không vượt max_score
    const effectiveMax = maxScore ?? grade.max_score ?? 10;
    const effectiveScore = score !== undefined ? Math.min(effectiveMax, Math.max(0, Number(Number(score).toFixed(2)))) : grade.score;

    // 4. Gom toàn bộ thao tác Update Grade vào 1 Database Transaction nguyên tử:
    //    Cập nhật điểm, nhận xét, trạng thái bài nộp, version và graded_count
    const updated = await GradingRepository.saveGradeAndPublishAtomic({
      school_id: tenant.schoolId,
      submission_id: grade.submission_id,
      assignment_id: grade.assignment_id,
      student_id: grade.student_id,
      class_id: grade.class_id,
      score: effectiveScore,
      max_score: effectiveMax,
      feedback: feedback !== undefined ? feedback : (grade.feedback ?? ''),
      graded_by: tenant.userId,
      rubrics: rubrics !== undefined ? rubrics : (grade.rubrics ?? null),
    });

    // 5. Tự động lưu/duyệt danh sách review topics vào submission_review_topics
    if (grade.submission_id) {
      try {
        if (Array.isArray(reviewTopics) && reviewTopics.length > 0) {
          await this.approveSubmissionReviewTopics(grade.submission_id, { topics: reviewTopics }, tenant);
        } else {
          const existingTopics = await GradingRepository.getReviewTopicsBySubmission(grade.submission_id, tenant.schoolId);
          if (!existingTopics || existingTopics.length === 0) {
            const evalRec = await GradingRepository.findAiEvaluationBySubmissionId(grade.submission_id, tenant.schoolId);
            const evalData = typeof evalRec?.evaluation_data === 'string'
              ? JSON.parse(evalRec.evaluation_data)
              : evalRec?.evaluation_data;
            const recTopics = evalData?.recommended_topics || [];
            if (Array.isArray(recTopics) && recTopics.length > 0) {
              await this.approveSubmissionReviewTopics(grade.submission_id, { topics: recTopics }, tenant);
            }
          }
        }
      } catch (syncErr) {
        console.warn('[updateGrade] Auto-sync review topics notice:', syncErr.message);
      }
    }

    // 6. TÁCH CÁC TÁC VỤ AI VÀ THÔNG BÁO CHẠY NGẦM HOÀN TOÀN KHỎI LUỒNG HTTP RESPONSE:
    setImmediate(async () => {
      try {
        const ClassAiAdvisorService = require('../classes/classAiAdvisor.service');
        await ClassAiAdvisorService.generateAndSaveAdvisory(
          grade.class_id,
          {
            id: grade.assignment_id,
            title: grade.assignment_title || 'Bài tập'
          },
          tenant.schoolId
        );
      } catch (e) {
        console.warn('[updateGrade] Background advisor snapshot generation failed:', e.message);
      }
    });

    setImmediate(async () => {
      try {
        const notify = require('../../utils/notify');
        await notify.gradePublished({
          userId: grade.student_id,
          assignmentTitle: grade.assignment_title || 'Bài tập',
          score: effectiveScore,
          submissionId: grade.submission_id,
        });
      } catch (notifErr) {
        console.warn('[updateGrade] Background notification failed:', notifErr.message);
      }
    });

    return updated;
  },

  // ── UC 39 – View Grade ────────────────────────────────────────────────────
  async getGrade(gradeId, tenant) {
    const grade = await GradingRepository.findById(gradeId, tenant.schoolId);
    if (!grade) throw new Error('GRADE_NOT_FOUND');

    if (tenant.role === 'student') {
      // Student chỉ xem grade của mình
      if (grade.student_id !== tenant.userId) throw new Error('FORBIDDEN');
    } else if (tenant.role === 'lecturer') {
      // Lecturer chỉ xem grade thuộc class mình quản lý
      if (grade.lecturer_id !== tenant.userId) throw new Error('FORBIDDEN');
    } else if (tenant.role !== 'school_admin') {
      throw new Error('FORBIDDEN');
    }

    return grade;
  },

  // ── UC 41 – View Gradebook ────────────────────────────────────────────────
  async getGradebook(classId, tenant) {
    // Kiểm tra class tồn tại trong trường hiện tại
    const classData = await GradingRepository.findClassById(classId, tenant.schoolId);
    if (!classData) throw new Error('CLASS_NOT_FOUND');

    // Chỉ lecturer của class hoặc school_admin mới xem gradebook
    if (tenant.role === 'student') throw new Error('FORBIDDEN');
    assertLecturer(tenant, classData.lecturer_id);

    // Lấy dữ liệu song song trong phạm vi trường hiện tại
    const [assignments, students, grades] = await Promise.all([
      GradingRepository.findAssignmentsByClass(classId, tenant.schoolId),
      GradingRepository.findStudentsByClass(classId, tenant.schoolId),
      GradingRepository.findGradesByClass(classId, tenant.schoolId),
    ]);

    // Map grades → { student_id → { assignment_id → grade } }
    const gradeMap = {};
    for (const g of grades) {
      if (!gradeMap[g.student_id]) gradeMap[g.student_id] = {};
      gradeMap[g.student_id][g.assignment_id] = g;
    }

    // Tổng hợp gradebook
    const gradebook = students.map((student) => {
      const studentGrades = gradeMap[student.student_id] || {};
      let totalWeightedScore = 0;
      let totalWeight = 0;

      const assignmentRows = assignments.map((a) => {
        const g = studentGrades[a.id] || null;
        const weight = Number(a.weight) || 0;

        if (g && weight > 0) {
          totalWeightedScore += (Number(g.score) / Number(g.max_score)) * weight;
          totalWeight += weight;
        }

        return {
          assignmentId: a.id,
          assignmentTitle: a.title,
          maxScore: g ? Number(g.max_score) : Number(a.max_score),
          score: g ? Number(g.score) : null,
          feedback: g ? g.feedback : null,
          gradedAt: g ? g.graded_at : null,
        };
      });

      // Tính điểm trung bình quy về thang điểm 10
      const averageScore = totalWeight > 0
        ? parseFloat(((totalWeightedScore / totalWeight) * 10).toFixed(2))
        : null;

      return {
        studentId: student.student_id,
        studentCode: student.student_code,
        studentName: student.full_name,
        email: student.email,
        assignments: assignmentRows,
        averageScore,
      };
    });

    return {
      classId,
      classCode: classData.class_code,
      assignments: assignments.map((a) => ({
        assignmentId: a.id,
        assignmentTitle: a.title,
        maxScore: Number(a.max_score),
        weight: Number(a.weight),
      })),
      students: gradebook,
    };
  },

  // ── UC 42 – Export Gradebook ──────────────────────────────────────────────
  async exportGradebook(classId, format = 'xlsx', tenant) {
    const gradebook = await this.getGradebook(classId, tenant);

    if (format === 'csv') {
      return _buildCsv(gradebook);
    }
    // Default: xlsx
    return _buildXlsx(gradebook);
  },

  // ── AI Audit Rubric Grading ────────────────────────────────────────────────
  /**
   * Thẩm định và gợi ý điểm 5 tiêu chí Rubric qua Gemini AI (đối soát chéo AI audit + Q&A vấn đáp)
   * @param {string} submissionId
   * @param {Object} clientContext
   * @param {Object} tenant
   */
  async auditRubricForSubmission(submissionId, clientContext = {}, tenant) {
    const prepareStart = Date.now();
    const force = Boolean(clientContext.force);

    // 1. Lấy toàn bộ thông tin bài nộp, đề bài, version từ Database thực tế theo school_id
    const auditData = await GradingRepository.getSubmissionAuditData(submissionId, tenant.schoolId);
    if (!auditData || !auditData.submission || auditData.submission.submission_status === 'draft') {
      throw new Error('SUBMISSION_NOT_FOUND');
    }

    // 2. Kiểm tra quyền truy cập của giảng viên / school_admin trước khi đọc cache hoặc gọi AI
    assertLecturer(tenant, auditData.submission.lecturer_id);

    // 3. Nếu không force, kiểm tra Database xem đã có bản ghi snapshot evaluation chưa
    let partialCachedEval = null;
    if (!force) {
      try {
        const existingEval = await GradingRepository.findAiEvaluationBySubmissionId(submissionId, tenant.schoolId);
        if (existingEval) {
          partialCachedEval = existingEval;
        }
        if (existingEval && existingEval.evaluation_data) {
          const cachedData = typeof existingEval.evaluation_data === 'string'
            ? JSON.parse(existingEval.evaluation_data)
            : existingEval.evaluation_data;

          // Đồng bộ viva_questions từ cột riêng nếu evaluation_data chưa có
          if ((!Array.isArray(cachedData.viva_questions) || cachedData.viva_questions.length === 0) && existingEval.viva_questions) {
            const parsedViva = typeof existingEval.viva_questions === 'string'
              ? JSON.parse(existingEval.viva_questions)
              : existingEval.viva_questions;
            if (Array.isArray(parsedViva) && parsedViva.length > 0) {
              cachedData.viva_questions = parsedViva;
            }
          }

          if (cachedData && cachedData.audit_integrity) {
            const rLevel = normalizeRiskLevel(cachedData.audit_integrity.risk_level || cachedData.audit_integrity.riskLevel || existingEval.risk_level);
            cachedData.audit_integrity.riskLevel = rLevel;
            cachedData.audit_integrity.risk_level = rLevel === 'high' ? 'HIGH_RISK' : (rLevel === 'medium' ? 'MEDIUM_RISK' : 'LOW_RISK');
          }

          cachedData.course_topics = auditData.courseTopics || [];
          cachedData.has_course_topics = Boolean(auditData.hasCourseTopics);
          if (!cachedData.recommended_topics) {
            cachedData.recommended_topics = [];
          }

          // Lấy danh sách review topics mới nhất từ bảng submission_review_topics
          try {
            const currentReviewTopics = await GradingRepository.getReviewTopicsBySubmission(submissionId, tenant.schoolId);
            if (currentReviewTopics && currentReviewTopics.length > 0) {
              cachedData.recommended_topics = currentReviewTopics;
            }
          } catch (tErr) {
            console.warn('[ART-AI] Failed to load current review topics for cached evaluation:', tErr.message);
          }

          console.log(`[ART-AI] Returning locked evaluation snapshot from DB for submission ${submissionId}`);
          return cachedData;
        }
      } catch (err) {
        console.warn('[ART-AI] Failed to read cached evaluation snapshot:', err.message);
      }
    }

    // 2. Chuẩn bị thông tin bài tập (assignmentInfo)
    const assignmentInfo = [
      `Tiêu đề bài tập: ${auditData.submission.assignment_title || 'N/A'}`,
      `Mô tả yêu cầu kỹ thuật: ${auditData.submission.assignment_description || 'Không có mô tả chi tiết'}`,
      `Hướng dẫn thực hiện: ${auditData.submission.assignment_instructions || 'Tuân thủ các yêu cầu kiến trúc và chuẩn coding convention'}`,
      `Điểm tối đa bài tập: ${auditData.submission.assignment_max_score || 10} điểm`
    ].join('\n');

    // 3. Chuẩn bị thông tin mã nguồn và tập tin bài nộp (sourceCode)
    let filesList = [];
    if (auditData.latestVersion && auditData.latestVersion.files) {
      try {
        const rawFiles = typeof auditData.latestVersion.files === 'string'
          ? JSON.parse(auditData.latestVersion.files)
          : auditData.latestVersion.files;
        filesList = Array.isArray(rawFiles) ? rawFiles : [];
      } catch (err) {
        filesList = [];
      }
    }

    // Trích xuất mã nguồn và Git history thực tế từ gói bài nộp
    const extractedData = await extractSubmissionFiles(filesList);

    const sourceCode = buildBoundedSourceContext(extractedData, clientContext, filesList, MAX_AUDIT_SOURCE_CHARS);
    const vivaSourceCode = buildBoundedSourceContext(extractedData, clientContext, filesList, MAX_VIVA_SOURCE_CHARS);
    let gitHistoryStr = '';

    if (extractedData && extractedData.fileTree.length > 0) {
      if (extractedData.gitHistory && extractedData.gitHistory.commits.length > 0) {
        const commitsText = extractedData.gitHistory.commits
          .map(c => `• [${c.commitHash}] ${c.date} | ${c.author}: ${c.message}`)
          .join('\n');

        let intervalNote = '';
        if (extractedData.gitHistory.commits.length >= 2) {
          const first = extractedData.gitHistory.commits[0];
          const second = extractedData.gitHistory.commits[1];
          if (first.timestamp && second.timestamp) {
            const diffMin = Math.round(Math.abs(second.timestamp - first.timestamp) / 60);
            intervalNote = `\n• Lưu ý kiểm toán: Khoảng cách giữa commit khởi tạo và commit code chính là ${diffMin} phút. Nếu commit thêm hơn 1000 dòng trong vòng vài phút mà không có lịch sử phát triển từng bước, đây là dấu hiệu dump code AI hoặc copy dự án có sẵn.`;
          }
        }

        gitHistoryStr = [
          `Tổng số commit ghi nhận: ${extractedData.gitHistory.totalCommits}`,
          commitsText,
          intervalNote
        ].join('\n');
      }
    } else {
      gitHistoryStr = 'Không tìm thấy thư mục .git trong bài nộp.';
    }

    // Chặn chấm ảo (Hallucination Guardrail): Nếu cả file trong storage và text client đều rỗng -> Báo lỗi, không cho AI bịa điểm
    const hasExtractedCode = Boolean(extractedData && extractedData.codeContents && extractedData.codeContents.length > 0);
    const hasClientCode = Boolean(
      (clientContext.fileTextContent && clientContext.fileTextContent.trim().length > 15) ||
      (clientContext.codeSnippet && clientContext.codeSnippet.trim().length > 15 && !clientContext.codeSnippet.includes('Mã nguồn đã được gửi qua client editor'))
    );

    if (!hasExtractedCode && !hasClientCode) {
      throw new Error('Không đọc được nội dung tệp bài nộp để AI đánh giá, vui lòng kiểm tra tệp hoặc chấm thủ công');
    }

    // Kiểm tra cờ Cam kết không dùng AI (Zero-AI / 100% tự thực hiện) hoặc chuẩn hóa 5 tiêu chí khai báo
    const normalizedAudit = normalizeAuditData(
      auditData.latestVersion?.note ||
      clientContext.aiAuditData ||
      clientContext.aiDeclarations
    );

    const scopes = normalizedAudit?.scopes || [];
    const explicitNoAiFlag = Boolean(
      auditData.submission?.no_ai_used === true ||
      auditData.submission?.no_ai_used === 'true' ||
      auditData.submission?.noAiUsed === true ||
      clientContext.no_ai_used === true ||
      clientContext.noAiUsed === true ||
      (normalizedAudit && (normalizedAudit.no_ai_used === true || normalizedAudit.noAiUsed === true))
    );

    // Lấy cấu hình Rubric của bài tập (hoặc mặc định) để đồng bộ 1-1 từ Audit Log -> AI Grading
    let rawConfigs = null;
    try {
      if (auditData?.submission?.assignment_id) {
        rawConfigs = await AssignmentRepository.getRubricConfigs(auditData.submission.assignment_id);
      }
      if (!rawConfigs || rawConfigs.length === 0) {
        rawConfigs = DEFAULT_RUBRIC_CONFIGS;
      }
    } catch (rubricErr) {
      console.warn('[ART-AI] Failed to fetch assignment rubric configs, using default:', rubricErr?.message || rubricErr);
      rawConfigs = DEFAULT_RUBRIC_CONFIGS;
    }

    const rubricAuditStats = buildNormalizedRubricAuditForGrading({
      scopes,
      noAiUsed: explicitNoAiFlag,
      rubricConfigs: rawConfigs,
    });

    const hasAiInteractionsInDb = Array.isArray(auditData.aiInteractions) && auditData.aiInteractions.length > 0;
    const hasDeclaredAnyAi = Boolean(rubricAuditStats.declaredAiCount > 0 || hasAiInteractionsInDb);
    const isNoAiUsed = Boolean(explicitNoAiFlag || !hasDeclaredAnyAi);
    const noAiNote =
      auditData.submission?.no_ai_note ||
      auditData.submission?.noAiNote ||
      clientContext.no_ai_note ||
      clientContext.noAiNote ||
      (normalizedAudit && (normalizedAudit.no_ai_note || normalizedAudit.noAiNote)) ||
      null;

    // Kiểm tra xem bài tập có yêu cầu khai báo AI Audit Log hay không
    const isAiRequired =
      auditData.submission.assignment_ai_declaration_required !== false &&
      auditData.submission.ai_declaration_required !== false &&
      clientContext.ai_declaration_required !== false;

    // 4. Phân tích ghi chú phiên bản và Khai báo AI của sinh viên qua helper chuẩn hóa
    let aiAuditSummary = '';

    if (isNoAiUsed) {
      aiAuditSummary = `[CAM KẾT LIÊM CHÍNH HỌC THUẬT: 100% TỰ THỰC HIỆN / ZERO-AI]:
Sinh viên xác nhận tự thực hiện thủ công 100% ở tất cả tiêu chí (${rubricAuditStats.selfWrittenCount}/${rubricAuditStats.totalCriteriaCount} tiêu chí ở trạng thái SELF_WRITTEN_NO_AI), không sử dụng công cụ AI.
${noAiNote ? `Ghi chú tiến trình / phương pháp tự thực hiện của sinh viên: "${noAiNote}".` : 'Sinh viên tự nghiên cứu và hoàn thành mã nguồn.'}
Chế độ thẩm định: Kích hoạt Code Ownership Verification (Kiểm tra quyền tác giả mã nguồn độc lập).
Tập trung phân tích trực tiếp nội dung bài nộp đối chiếu với yêu cầu đề bài (tính đúng đắn kỹ thuật, cấu trúc OOP, xử lý ngoại lệ, mức độ hoàn thiện) để đề xuất điểm số công bằng trên thang 10.
Sinh 3–5 câu hỏi vấn đáp Viva để giảng viên phỏng vấn kiểm tra mức độ nắm vững cấu trúc giải thuật, kiến trúc hàm, luồng dữ liệu, xử lý ngoại lệ và ca biên của code trước khi chốt điểm chính thức.`;
    } else if (isAiRequired) {
      // 5. Chuẩn bị AI Audit Declarations đã chuẩn hóa rõ DECLARED_AI_USAGE vs SELF_WRITTEN_NO_AI
      if (rubricAuditStats.scopes.length > 0) {
        aiAuditSummary += `[KIỂM TOÁN KHAI BÁO AI THEO TỪNG TIÊU CHÍ RUBRIC (${rubricAuditStats.auditStatusLabel})]:\n`;
        aiAuditSummary += `Lưu ý: Sinh viên chỉ cần khai báo ở các tiêu chí có dùng AI (DECLARED_AI_USAGE). Các tiêu chí SELF_WRITTEN_NO_AI là sinh viên tự làm thủ công hoàn toàn và hợp lệ.\n`;

        const allPrompts = [];

        rubricAuditStats.scopes.forEach((normScope, sIdx) => {
          aiAuditSummary += `\n--- PHẠM VI ${sIdx + 1}: ${normScope.scopeTitle} ---\n`;
          aiAuditSummary += `Mô tả: ${normScope.scopeDescription}\n`;
          aiAuditSummary += `Chi tiết 5 tiêu chí:\n`;

          normScope.criteria.forEach((entry) => {
            if (entry.status === 'DECLARED_AI_USAGE') {
              if (entry.prompt) allPrompts.push(entry.prompt);
              aiAuditSummary += `  * [${entry.criteriaName}] -> status: "DECLARED_AI_USAGE"
      - aiToolUsed: ${entry.aiToolUsed}
      - decision: ${entry.decision}
      - prompt: ${entry.prompt || '(Không có)'}
      - responseSummary: ${entry.responseSummary || '(Không có)'}
      - selfReflection: ${entry.selfReflection || '(Không có)'}\n`;
            } else {
              aiAuditSummary += `  * [${entry.criteriaName}] -> status: "SELF_WRITTEN_NO_AI"
      - Ghi chú: ${entry.note}\n`;
            }
          });
        });

        const uniquePrompts = new Set(allPrompts);
        if (allPrompts.length >= 3 && uniquePrompts.size === 1) {
          aiAuditSummary += `\n\n[CẢNH BÁO KIỂM TOÁN TỰ ĐỘNG]: Tất cả ${allPrompts.length} câu lệnh (Prompt) ở các tiêu chí có khai báo AI đều copy-paste giống hệt nhau ('${allPrompts[0].slice(0, 80)}...'). Cần kiểm tra xem nội dung khai báo có khớp với mã nguồn thực tế hay không.`;
        }
      } else {
        aiAuditSummary = 'Sinh viên tự thực hiện thủ công các tiêu chí (SELF_WRITTEN_NO_AI).';
      }

      // Tích hợp dữ liệu từ bảng ai_interactions (nếu có)
      if (Array.isArray(auditData.aiInteractions) && auditData.aiInteractions.length > 0) {
        aiAuditSummary += '\n\n[LỊCH SỬ TƯƠNG TÁC AI TỪ DATABASE (AI INTERACTIONS)]:\n';
        auditData.aiInteractions.forEach((interaction, idx) => {
          aiAuditSummary += `\n* Lượt tương tác #${idx + 1}:
    - Công cụ: ${interaction.ai_tool} | Mục đích: ${interaction.usage_purpose}
    - Quyết định: ${interaction.student_decision}
    - Nội dung prompt: ${interaction.prompt_content}
    - Tóm tắt phản hồi AI: ${interaction.ai_response_summary}
    - Tự phản tư: ${interaction.reflection_text}`;
        });
      }

      // Tích hợp kết quả đánh giá AI từ bảng ai_evaluations (nếu có)
      if (auditData.aiEvaluation) {
        aiAuditSummary += `\n\n[KẾT QUẢ ĐÁNH GIÁ AI TỪ DATABASE (AI EVALUATION)]: Pattern: ${auditData.aiEvaluation.pattern}, Risk: ${auditData.aiEvaluation.risk_level}, Transparency Score: ${auditData.aiEvaluation.transparency_score}, Summary: ${auditData.aiEvaluation.summary}`;
      }
    } else {
      aiAuditSummary = null;
    }

    // 6. Oral Exam / Viva Logs nếu client đã cung cấp từ trước
    let oralExamLogs = '';
    if (Array.isArray(clientContext.oralExamLogs) && clientContext.oralExamLogs.length > 0) {
      // Bỏ qua nếu là mock data cũ
      const isLegacyMock = clientContext.oralExamLogs.some(l => 
        (l.question && (l.question.includes('MongoDB') || l.question.includes('HttpOnly') || l.question.includes('SeaweedFS')))
      );
      if (!isLegacyMock) {
        oralExamLogs = clientContext.oralExamLogs.map((item, idx) => {
          return [
            `[CÂU HỎI VẤN ĐÁP #${idx + 1}]`,
            `• Câu hỏi của Giảng viên: ${item.question}`,
            `• Sinh viên trả lời: ${item.studentResponse || item.answer || 'Chưa có câu trả lời'}`,
            `• Đánh giá: ${item.evaluation || item.assessment || 'Hiểu rõ'}`
          ].join('\n');
        }).join('\n\n');
      }
    }

    // 7. Chuẩn hóa danh sách Rubric Active của bài tập (đã fetch ở bước trên)
    // Khi bài tập không yêu cầu AI hoặc sinh viên cam kết Zero-AI: giữ nguyên toàn bộ tiêu chí và chuẩn hóa trọng số về 10.0đ
    if (!isAiRequired || isNoAiUsed) {
      rawConfigs = filterAndRescaleRubricsForNonAi(rawConfigs);
    }

    // BƯỚC 1: LỌC DANH SÁCH TIÊU CHÍ ACTIVE (is_enabled = true và weight_percent > 0)
    const activeRubrics = (rawConfigs || [])
      .filter((c) => c.is_enabled === true && Number(c.weight_percent) > 0)
      .map((c, idx) => ({
        index: idx + 1,
        criterion_key: c.criterion_key,
        criteria_name: c.criterion_name,
        weight_percent: Number(c.weight_percent),
        max_score: Number(((Number(c.weight_percent) / 100) * 10).toFixed(2)),
      }));

    // Đảm bảo luôn có ít nhất 1 rubric active (fallback 5 tiêu chí chuẩn mới)
    const finalActiveRubrics = activeRubrics.length > 0
      ? activeRubrics
      : [
          { index: 1, criterion_key: 'DECOMPOSITION', criteria_name: 'Decomposition', weight_percent: 20, max_score: 2.0 },
          { index: 2, criterion_key: 'PATTERN_RECOGNITION', criteria_name: 'Pattern Recognition', weight_percent: 20, max_score: 2.0 },
          { index: 3, criterion_key: 'ABSTRACTION', criteria_name: 'Abstraction', weight_percent: 25, max_score: 2.5 },
          { index: 4, criterion_key: 'ALGORITHMIC_THINKING', criteria_name: 'Algorithmic Thinking', weight_percent: 25, max_score: 2.5 },
          { index: 5, criterion_key: 'REFLECTION', criteria_name: 'Reflection', weight_percent: 10, max_score: 1.0 },
        ];

    // 8. Chạy song song (Promise.all): (1) Thanh tra AI Audit & Rubric và (2) Sinh 3 câu hỏi vấn đáp từ AST
    // Mỗi bước hoàn thành sẽ tự động lưu cache từng phần xuống PostgreSQL ngay lập tức.
    const effectiveAuditStats = hasAiInteractionsInDb && rubricAuditStats.declaredAiCount === 0
      ? null
      : rubricAuditStats;

    const geminiParams = {
      assignmentInfo,
      sourceCode,
      gitHistory: gitHistoryStr,
      aiAuditSummary,
      oralExamLogs,
      activeRubrics: finalActiveRubrics,
      rubricConfigs: finalActiveRubrics,
      aiDeclarationRequired: isAiRequired && !isNoAiUsed,
      noAiUsed: isNoAiUsed,
      noAiNote: noAiNote,
      courseTopics: auditData.courseTopics || [],
      rubricAuditStats: effectiveAuditStats,
    };

    const canPartialCache = Boolean(auditData.latestVersion && auditData.submission);
    const cachedViva = (!force && partialCachedEval?.viva_questions)
      ? (typeof partialCachedEval.viva_questions === 'string'
          ? JSON.parse(partialCachedEval.viva_questions)
          : partialCachedEval.viva_questions)
      : null;

    const prepareInputMs = Date.now() - prepareStart;
    let auditGeminiMs = 0;
    let vivaGeminiMs = 0;
    const cachedVivaUsed = Array.isArray(cachedViva) && cachedViva.length > 0;

    const auditStart = Date.now();
    const auditPromise = evaluateRubricAuditOnlyWithGemini(geminiParams)
      .catch((evalErr) => {
        console.warn(`[ART-AI] evaluateRubricAuditOnlyWithGemini thất bại (${evalErr.status || evalErr.message}). Kích hoạt Fallback...`);
        return generatePedagogicalFallbackResult(geminiParams);
      })
      .then(async (auditRes) => {
        auditGeminiMs = Date.now() - auditStart;
        if (canPartialCache) {
          const safeRisk = !isAiRequired ? 'low' : normalizeRiskLevel(
            auditRes?.risk_level || auditRes?.audit_integrity?.riskLevel || auditRes?.audit_integrity?.risk_level || 'low'
          );
          const rawScore = Number(auditRes?.audit_integrity?.match_percentage);
          const safeTransparency = !isAiRequired ? 100.0 : (Number.isFinite(rawScore) ? Math.max(0, Math.min(100, rawScore)) : 95.0);
          GradingRepository.saveAiEvaluation({
            school_id: tenant.schoolId,
            submission_id: submissionId,
            submission_version_id: auditData.latestVersion.id,
            assignment_id: auditData.submission.assignment_id,
            student_id: auditData.submission.student_id,
            class_id: auditData.submission.class_id,
            pattern: normalizePattern(auditRes?.pattern || 'collaborative_usage'),
            risk_level: safeRisk,
            transparency_score: safeTransparency,
            summary: auditRes?.overall_verdict || auditRes?.ai_verdict || '',
            evaluation_data: auditRes,
            rubric_scores: auditRes?.rubric_scores || null,
            viva_questions: null,
            total_score: auditRes?.total_score_10 ?? auditRes?.total_score ?? null,
            overall_verdict: auditRes?.overall_verdict || auditRes?.ai_verdict || ''
          }).catch((e) => console.warn('[ART-AI] Partial save (Audit) failed:', e.message));
        }
        return auditRes;
      });

    const vivaStart = Date.now();
    const vivaPromise = (cachedVivaUsed
      ? Promise.resolve(cachedViva)
      : generateVivaQuestionsFromAstWithGemini({ ...geminiParams, sourceCode: vivaSourceCode })
          .catch((vivaErr) => {
            console.warn(`[ART-AI] generateVivaQuestionsFromAstWithGemini thất bại (${vivaErr.status || vivaErr.message}). Dùng fallback Viva...`);
            const fb = generatePedagogicalFallbackResult({ ...geminiParams, sourceCode: vivaSourceCode });
            return Array.isArray(fb?.viva_questions) ? fb.viva_questions.slice(0, 3) : [];
          })
          .then(async (vivaRes) => {
            vivaGeminiMs = Date.now() - vivaStart;
            if (canPartialCache && Array.isArray(vivaRes) && vivaRes.length > 0) {
              GradingRepository.saveAiEvaluation({
                school_id: tenant.schoolId,
                submission_id: submissionId,
                submission_version_id: auditData.latestVersion.id,
                assignment_id: auditData.submission.assignment_id,
                student_id: auditData.submission.student_id,
                class_id: auditData.submission.class_id,
                viva_questions: vivaRes,
              }).catch((e) => console.warn('[ART-AI] Partial save (Viva) failed:', e.message));
            }
            return vivaRes;
          })
    );

    const [auditResult, vivaQuestions] = await Promise.all([auditPromise, vivaPromise]);
    let result = {
      ...auditResult,
      viva_questions: Array.isArray(vivaQuestions) && vivaQuestions.length > 0
        ? vivaQuestions
        : (auditResult?.viva_questions || []),
    };

    // BƯỚC 3: CƠ CHẾ PHÒNG VỆ HẬU KỲ (BACKEND SCORING GUARDRAILS)
    result = applyScoringGuardrails(result, finalActiveRubrics, isAiRequired && !isNoAiUsed, isNoAiUsed, effectiveAuditStats);

    result.no_ai_used = isNoAiUsed;
    result.no_ai_note = noAiNote;

    result.course_topics = auditData.courseTopics || [];
    result.has_course_topics = Boolean(auditData.hasCourseTopics);
    if (!result.recommended_topics) {
      result.recommended_topics = [];
    }

    // 9. Lưu kết quả snapshot vào DB để cố định, không bị tự động thay đổi điểm số khi reload
    const persistStart = Date.now();
    try {
      if (auditData.latestVersion && auditData.submission) {
        const safeRiskLevel = !isAiRequired ? 'low' : normalizeRiskLevel(
          result?.risk_level || result?.audit_integrity?.riskLevel || result?.audit_integrity?.risk_level || 'low'
        );
        const rawScore = Number(result?.audit_integrity?.match_percentage);
        const safeTransparencyScore = !isAiRequired ? 100.0 : (Number.isFinite(rawScore) ? Math.max(0, Math.min(100, rawScore)) : 95.0);

        const savedEval = await GradingRepository.saveAiEvaluation({
          school_id: tenant.schoolId,
          submission_id: submissionId,
          submission_version_id: auditData.latestVersion.id,
          assignment_id: auditData.submission.assignment_id,
          student_id: auditData.submission.student_id,
          class_id: auditData.submission.class_id,
          pattern: normalizePattern(result?.pattern || 'collaborative_usage'),
          risk_level: safeRiskLevel,
          transparency_score: safeTransparencyScore,
          summary: result?.overall_verdict || result?.ai_verdict || '',
          evaluation_data: result,
          rubric_scores: result?.rubric_scores || null,
          viva_questions: result?.viva_questions || [],
          total_score: result?.total_score_10 ?? result?.total_score ?? null,
          overall_verdict: result?.overall_verdict || result?.ai_verdict || ''
        });
        console.log(`[ART-AI] Saved locked evaluation snapshot to DB for submission ${submissionId} (risk_level: "${safeRiskLevel}")`);

        // Lưu các topic đề xuất vào bảng submission_review_topics ở trạng thái pending_review (chờ Giảng viên duyệt)
        if (Array.isArray(result?.recommended_topics) && result.recommended_topics.length > 0) {
          try {
            const savedTopics = await GradingRepository.saveSubmissionReviewTopics({
              school_id: tenant.schoolId,
              submission_id: submissionId,
              submission_version_id: auditData.latestVersion.id,
              ai_evaluation_id: savedEval?.id || null,
              student_id: auditData.submission.student_id,
              class_id: auditData.submission.class_id,
              subject_id: auditData.submission.subject_id,
              topics: result.recommended_topics,
              source: 'ai',
              status: 'pending_review',
            });
            if (savedTopics && savedTopics.length > 0) {
              result.recommended_topics = savedTopics;
            }
            console.log(`[ART-AI] Saved ${savedTopics.length} recommended review topics (pending_review) for submission ${submissionId}`);
          } catch (rErr) {
            console.warn('[ART-AI] Failed to save submission review topics:', rErr.message);
          }
        }
      }
    } catch (saveErr) {
      console.warn('[ART-AI] Failed to save evaluation snapshot to DB:', saveErr.message);
    }
    const persistMs = Date.now() - persistStart;

    const auditMeta = auditResult?._geminiMeta;
    const vivaMeta = vivaQuestions?._geminiMeta;
    console.log(`[ART-AI Timing] submission=${submissionId}`, {
      prepareInputMs,
      auditGeminiMs,
      vivaGeminiMs,
      persistMs,
      auditModel: auditMeta?.model || 'fallback',
      auditPromptTokens: auditMeta?.promptTokens ?? null,
      auditThoughtsTokenCount: auditMeta?.thoughtsTokenCount ?? null,
      vivaModel: cachedVivaUsed ? 'cached' : (vivaMeta?.model || 'fallback'),
      vivaPromptTokens: vivaMeta?.promptTokens ?? null,
      vivaThoughtsTokenCount: vivaMeta?.thoughtsTokenCount ?? null,
      auditSourceChars: sourceCode.length,
      vivaSourceChars: vivaSourceCode.length,
    });

    return result;
  },

  /**
   * Lấy danh sách topic cần ôn của bài nộp
   */
  async getSubmissionReviewTopics(submissionId, tenant) {
    const submission = await GradingRepository.findSubmissionById(submissionId, tenant.schoolId);
    if (!submission) throw new Error('SUBMISSION_NOT_FOUND');
    assertLecturer(tenant, submission.lecturer_id);

    return await GradingRepository.getReviewTopicsBySubmission(submissionId, tenant.schoolId);
  },

  /**
   * Giảng viên duyệt hoặc cập nhật danh sách topic cần ôn cho sinh viên
   */
  async approveSubmissionReviewTopics(submissionId, { topics = [] }, tenant) {
    const submission = await GradingRepository.findSubmissionById(submissionId, tenant.schoolId);
    if (!submission) throw new Error('SUBMISSION_NOT_FOUND');
    assertLecturer(tenant, submission.lecturer_id);

    if (!Array.isArray(topics) || topics.length === 0) {
      throw new Error('TOPICS_REQUIRED');
    }

    // 1. Kiểm tra các topic_id gửi lên phải thuộc đúng môn học (khớp theo id hoặc tên/code)
    const auditData = await GradingRepository.getSubmissionAuditData(submissionId, tenant.schoolId);
    const validTopicById = new Map();
    const validTopicByName = new Map();
    for (const t of (auditData?.courseTopics || [])) {
      if (t.id) validTopicById.set(t.id, t);
      if (t.name) validTopicByName.set(t.name.trim().toLowerCase(), t);
      if (t.code) validTopicByName.set(t.code.trim().toLowerCase(), t);
    }

    const validatedTopics = [];
    for (const item of topics) {
      let topicId = item.topic_id || item.id || item.topicId;
      let matched = topicId ? validTopicById.get(topicId) : null;
      if (!matched && (item.name || item.topic_name || item.title)) {
        const nameKey = String(item.name || item.topic_name || item.title).trim().toLowerCase();
        matched = validTopicByName.get(nameKey);
        if (matched) topicId = matched.id;
      }
      if (!matched || !topicId) {
        continue;
      }
      validatedTopics.push({
        topic_id: topicId,
        priority: ['high', 'medium', 'low'].includes(String(item.priority).toLowerCase())
          ? String(item.priority).toLowerCase()
          : 'medium',
        reason: String(item.reason || item.comment || '').trim() || `Giảng viên yêu cầu củng cố kiến thức: ${matched.name}.`,
        status: item.status === 'rejected' ? 'rejected' : 'approved',
      });
    }

    if (validatedTopics.length === 0) {
      throw new Error('NO_VALID_TOPICS_FOR_SUBJECT');
    }

    const targetStudentId = submission.student_id || auditData?.submission?.student_id;
    const targetClassId = submission.class_id || auditData?.submission?.class_id;
    const targetSubjectId = submission.subject_id || auditData?.submission?.subject_id;

    // 2. Lưu hoặc cập nhật các topic này vào submission_review_topics
    await GradingRepository.saveSubmissionReviewTopics({
      school_id: tenant.schoolId,
      submission_id: submissionId,
      student_id: targetStudentId,
      class_id: targetClassId,
      subject_id: targetSubjectId,
      topics: validatedTopics,
      source: 'lecturer',
      status: 'approved',
      reviewerId: tenant.userId,
    });

    // 3. Đánh dấu đã được duyệt bởi giảng viên
    await GradingRepository.updateSubmissionReviewTopics({
      submissionId,
      schoolId: tenant.schoolId,
      reviewerId: tenant.userId,
      topics: validatedTopics,
    });

    return await GradingRepository.getReviewTopicsBySubmission(submissionId, tenant.schoolId);
  },
};

// ─── Private: Build XLSX ─────────────────────────────────────────────────────
async function _buildXlsx(gradebook) {
  const workbook = new ExcelJS.Workbook();
  const worksheet = workbook.addWorksheet('Gradebook');

  // Header row 1 – fixed columns + one column per assignment
  const fixedHeaders = ['STT', 'MSSV', 'Họ và tên', 'Email'];
  const assignmentHeaders = gradebook.assignments.map(
    (a) => `${a.assignmentTitle} (/${a.maxScore})`
  );
  const trailingHeaders = ['Điểm TB'];

  worksheet.columns = [
    ...fixedHeaders.map((h, i) => ({ header: h, key: `fixed_${i}`, width: i === 2 ? 30 : 18 })),
    ...gradebook.assignments.map((a, i) => ({ header: assignmentHeaders[i], key: `a_${i}`, width: 22 })),
    { header: 'Điểm TB', key: 'avg', width: 12 },
  ];

  // Style header
  worksheet.getRow(1).font = { bold: true };
  worksheet.getRow(1).alignment = { vertical: 'middle', horizontal: 'center' };

  // Data rows
  gradebook.students.forEach((student, idx) => {
    const row = {
      fixed_0: idx + 1,
      fixed_1: student.studentCode,
      fixed_2: student.studentName,
      fixed_3: student.email,
      avg: student.averageScore ?? 'N/A',
    };
    student.assignments.forEach((a, i) => {
      row[`a_${i}`] = a.score !== null ? a.score : '';
    });
    worksheet.addRow(row);
  });

  return { workbook, classCode: gradebook.classCode };
}

// ─── Private: Build CSV ──────────────────────────────────────────────────────
function _buildCsv(gradebook) {
  const header = [
    'STT', 'MSSV', 'Họ và tên', 'Email',
    ...gradebook.assignments.map((a) => `${a.assignmentTitle} (/${a.maxScore})`),
    'Điểm TB',
  ];

  const rows = gradebook.students.map((student, idx) => [
    idx + 1,
    student.studentCode,
    student.studentName,
    student.email,
    ...student.assignments.map((a) => (a.score !== null ? a.score : '')),
    student.averageScore ?? '',
  ]);

  const csvLines = [header, ...rows]
    .map((row) => row.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(','))
    .join('\r\n');

  return { csv: csvLines, classCode: gradebook.classCode };
}

/**
 * Chuẩn hóa giá trị risk_level để khớp chính xác check constraint của PostgreSQL:
 * CHECK (risk_level IN ('low', 'medium', 'high'))
 */
function normalizeRiskLevel(rawRisk) {
  if (!rawRisk || typeof rawRisk !== 'string') return 'low';
  const clean = rawRisk.trim().toLowerCase();
  if (clean === 'high' || clean === 'high_risk' || clean === 'danger' || clean === 'critical') {
    return 'high';
  }
  if (clean === 'medium' || clean === 'medium_risk' || clean === 'med' || clean === 'moderate') {
    return 'medium';
  }
  return 'low';
}

/**
 * Chuẩn hóa pattern khớp check constraint của PostgreSQL:
 * CHECK (pattern IN ('critical_engagement', 'collaborative_usage', 'passive_usage', 'high_dependency'))
 */
function normalizePattern(rawPattern) {
  const allowed = ['critical_engagement', 'collaborative_usage', 'passive_usage', 'high_dependency'];
  if (rawPattern && allowed.includes(rawPattern.trim().toLowerCase())) {
    return rawPattern.trim().toLowerCase();
  }
  return 'collaborative_usage';
}

GradingService._astHelpers = {
  isIgnoredEntry,
  compactSourceCode,
  extractAstSummary,
  scoreFilePriority,
  applyContextBudget,
  buildBoundedSourceContext,
  MAX_SOURCE_CONTEXT_CHARS,
  MAX_AUDIT_SOURCE_CHARS,
  MAX_VIVA_SOURCE_CHARS,
};

module.exports = GradingService;