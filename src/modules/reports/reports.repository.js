/**
 * ===========================================================================
 * FILE: src/modules/reports/reports.repository.js
 * MÔ TẢ: Tầng truy vấn dữ liệu (Repository) phục vụ báo cáo & thống kê cho School Admin & Lecturer
 * ===========================================================================
 */

const { pool } = require("../../config/db.config");
const { collectUsage, classifyDeclaration } = require("./aiUsageReport");

/**
 * Helper trích xuất danh sách khai báo AI từ chuỗi JSON note trong submission_versions
 */
const extractDeclarationsFromNote = (rawNote) => {
  if (!rawNote) return { declarations: [], scopeCount: 0, parsed: null };
  try {
    const parsed =
      typeof rawNote === "string" ? JSON.parse(rawNote.trim().replace(/^note:\s*/i, "")) : rawNote;
    if (!parsed || typeof parsed !== "object") {
      return { declarations: [], scopeCount: 0, parsed: null };
    }

    const list = [];
    let scopeCount = 0;

    const addDeclarations = (items) => {
      if (Array.isArray(items)) list.push(...items);
      else if (items && typeof items === "object") list.push(...Object.values(items));
    };
    if (Array.isArray(parsed.scopes) && parsed.scopes.length > 0) {
      scopeCount = parsed.scopes.length;
      for (const scope of parsed.scopes) {
        if (scope) addDeclarations(scope.declarations || scope.aiAuditLog);
      }
    } else if (parsed.declarations || parsed.aiAuditLog || Array.isArray(parsed)) {
      scopeCount = 1;
      addDeclarations(parsed.declarations || parsed.aiAuditLog || parsed);
    } else if (["decomposition", "pattern", "pattern_recognition", "abstraction", "algorithmic", "algorithmic_thinking", "reflection"].some(k => parsed[k])) {
      scopeCount = 1;
      addDeclarations(parsed);
    }

    const validDeclarations = list
      .filter((item) => item && typeof item === "object")
      .map((item) => ({
        ...item,
        tool: String(item.aiTool || item.tool || item.ai_tool || item.ai_tool_used || item.toolUsed || item.tool_used || "").trim(),
        decision: String(
          item.decision || item.student_decision || item.studentDecision || item.decisionStatus || item.decision_status || item.yourDecision || item.your_decision || ""
        ).trim(),
        criterion: String(
          item.title || item.rubricKey || item.criterion || ""
        ).trim(),
      }))
      .filter((item) => classifyDeclaration(item).recorded);

    return { declarations: validDeclarations, scopeCount, parsed };
  } catch {
    return { declarations: [], scopeCount: 0, parsed: null };
  }
};

/**
 * 1. Thống kê tổng quan trường học (School Overview)
 * Lọc theo schoolId và phân quyền role (Lecturer chỉ thấy các lớp phụ trách)
 */
const getSystemStats = async (schoolId, userId, role) => {
  if (!schoolId) throw new Error("SCHOOL_ID_REQUIRED_FOR_REPORTS");

  const isLecturer = role === "lecturer";
  const params = isLecturer ? [schoolId, userId] : [schoolId];
  const lecturerFilter = isLecturer ? "AND c.lecturer_id = $2" : "";

  const [
    usersRes,
    classesRes,
    subjectsRes,
    departmentsRes,
    semestersRes,
    assignmentsRes,
    submissionsRes,
    gradesRes,
    aiEvalsRes,
    classesBySemesterRes,
    subjectsByDeptRes,
    gradeDistRes,
  ] = await Promise.all([
    // Người dùng trong phạm vi trường học (public.school_memberships)
    pool.query(
      `SELECT
        COUNT(*)::int AS total_users,
        COUNT(*) FILTER (WHERE status = 'active')::int AS active_users,
        COUNT(*) FILTER (WHERE status != 'active')::int AS inactive_users,
        COUNT(*) FILTER (WHERE role = 'student' AND status = 'active')::int AS total_students,
        COUNT(*) FILTER (WHERE role = 'lecturer' AND status = 'active')::int AS total_lecturers,
        COUNT(*) FILTER (WHERE (role = 'school_admin' OR role = 'admin') AND status = 'active')::int AS total_admins
      FROM public.school_memberships
      WHERE school_id = $1`,
      [schoolId]
    ),
    // Lớp học thuộc trường
    pool.query(
      `SELECT
        COUNT(*)::int AS total_classes,
        COUNT(*) FILTER (WHERE is_active = true)::int AS active_classes
      FROM classes c
      WHERE c.school_id = $1 ${lecturerFilter}`,
      params
    ),
    // Môn học thuộc trường
    pool.query(
      `SELECT
        COUNT(DISTINCT c.subject_id)::int AS total_subjects,
        COUNT(DISTINCT c.subject_id) FILTER (WHERE c.is_active = true)::int AS active_subjects
      FROM classes c
      WHERE c.school_id = $1 ${lecturerFilter}`,
      params
    ),
    // Khoa/Bộ môn
    pool.query(
      `SELECT COUNT(DISTINCT s.department_id)::int AS total_departments
      FROM classes c
      JOIN subjects s ON s.id = c.subject_id
      WHERE c.school_id = $1 ${lecturerFilter}`,
      params
    ),
    // Học kỳ
    pool.query(
      `SELECT
        COUNT(DISTINCT c.semester_id)::int AS total_semesters,
        COUNT(DISTINCT c.semester_id) FILTER (WHERE c.is_active = true)::int AS active_semesters
      FROM classes c
      WHERE c.school_id = $1 ${lecturerFilter}`,
      params
    ),
    // Bài tập
    pool.query(
      `SELECT
        COUNT(*)::int AS total_assignments,
        COUNT(*) FILTER (WHERE a.publish_status = 'published')::int AS published_assignments
      FROM assignments a
      JOIN classes c ON a.class_id = c.id
      WHERE c.school_id = $1 ${lecturerFilter}`,
      params
    ),
    // Bài nộp
    pool.query(
      `SELECT
        COUNT(*)::int AS total_submissions,
        COUNT(*) FILTER (WHERE s.status = 'late')::int AS late_submissions,
        COUNT(*) FILTER (WHERE s.status = 'submitted')::int AS ontime_submissions
      FROM submissions s
      JOIN assignments a ON a.id = s.assignment_id
      JOIN classes c ON c.id = a.class_id
      WHERE c.school_id = $1 ${lecturerFilter}`,
      params
    ),
    // Điểm số
    pool.query(
      `SELECT
        COUNT(*)::int AS graded_submissions,
        ROUND(AVG(g.score)::numeric, 2) AS avg_score,
        MAX(g.score)::numeric AS max_score,
        MIN(g.score)::numeric AS min_score
      FROM grades g
      JOIN classes c ON c.id = g.class_id
      WHERE c.school_id = $1 ${lecturerFilter}`,
      params
    ),
    // Đánh giá AI
    pool.query(
      `SELECT COUNT(*)::int AS total_ai_evaluations
      FROM ai_evaluations ae
      JOIN classes c ON ae.class_id = c.id
      WHERE c.school_id = $1 ${lecturerFilter}`,
      params
    ),
    // Lớp học theo học kỳ
    pool.query(
      `SELECT
        sem.code AS semester_code,
        sem.name AS semester_name,
        sem.start_date AS semester_start_date,
        COUNT(DISTINCT c.id)::int AS class_count,
        COUNT(DISTINCT cm.student_id)::int AS student_count,
        COUNT(DISTINCT a.id)::int AS assignment_count
      FROM classes c
      JOIN semesters sem ON c.semester_id = sem.id AND sem.school_id = c.school_id
      LEFT JOIN class_members cm ON cm.class_id = c.id AND cm.school_id = c.school_id
        AND (cm.status IS NULL OR cm.status = 'active')
      LEFT JOIN assignments a ON a.class_id = c.id
      WHERE c.school_id = $1 ${lecturerFilter}
      GROUP BY sem.id, sem.code, sem.name, sem.start_date
      ORDER BY class_count DESC, sem.start_date DESC NULLS LAST
      LIMIT 8`,
      params
    ),
    // Môn học theo khoa
    pool.query(
      `SELECT
        d.code AS department_code,
        d.name AS department_name,
        COUNT(DISTINCT sub.id)::int AS subject_count,
        COUNT(DISTINCT c.id)::int AS class_count
      FROM classes c
      JOIN subjects sub ON sub.id = c.subject_id AND sub.school_id = c.school_id
      JOIN departments d ON d.id = sub.department_id AND d.school_id = sub.school_id
      WHERE c.school_id = $1 ${lecturerFilter}
      GROUP BY d.id, d.code, d.name
      ORDER BY subject_count DESC, class_count DESC, d.code ASC
      LIMIT 8`,
      params
    ),
    // Phân bổ điểm
    pool.query(
      `SELECT
        COUNT(*) FILTER (WHERE g.score >= 8.5)::int AS excellent_count,
        COUNT(*) FILTER (WHERE g.score >= 7.0 AND g.score < 8.5)::int AS good_count,
        COUNT(*) FILTER (WHERE g.score >= 5.5 AND g.score < 7.0)::int AS fair_count,
        COUNT(*) FILTER (WHERE g.score < 5.5)::int AS below_avg_count
      FROM grades g
      JOIN classes c ON c.id = g.class_id
      WHERE c.school_id = $1 ${lecturerFilter} AND g.score IS NOT NULL`,
      params
    ),
  ]);

  const u = usersRes.rows[0] || {};
  const c = classesRes.rows[0] || {};
  const sub = subjectsRes.rows[0] || {};
  const d = departmentsRes.rows[0] || {};
  const sem = semestersRes.rows[0] || {};
  const a = assignmentsRes.rows[0] || {};
  const s = submissionsRes.rows[0] || {};
  const g = gradesRes.rows[0] || {};
  const ai = aiEvalsRes.rows[0] || {};
  const gd = gradeDistRes.rows[0] || {};

  const totalSubmissions = s.total_submissions || 0;
  const gradedSubmissions = g.graded_submissions || 0;
  const ungradedSubmissions = Math.max(0, totalSubmissions - gradedSubmissions);
  const lateSubmissions = s.late_submissions || 0;
  const onTimeSubmissions = Math.max(0, totalSubmissions - lateSubmissions);

  return {
    totalUsers: u.total_users || 0,
    activeUsers: u.active_users || 0,
    inactiveUsers: u.inactive_users || 0,
    totalStudents: u.total_students || 0,
    totalLecturers: u.total_lecturers || 0,
    totalAdmins: u.total_admins || 0,
    totalClasses: c.total_classes || 0,
    activeClasses: c.active_classes || 0,
    totalSubjects: sub.total_subjects || 0,
    activeSubjects: sub.active_subjects || 0,
    totalDepartments: d.total_departments || 0,
    totalSemesters: sem.total_semesters || 0,
    activeSemesters: sem.active_semesters || 0,
    totalAssignments: a.total_assignments || 0,
    publishedAssignments: a.published_assignments || 0,
    totalSubmissions,
    onTimeSubmissions,
    lateSubmissions,
    gradedSubmissions,
    ungradedSubmissions,
    avgGradeScore: g.avg_score != null ? Number(g.avg_score) : null,
    maxGradeScore: g.max_score != null ? Number(g.max_score) : null,
    minGradeScore: g.min_score != null ? Number(g.min_score) : null,
    totalAiEvaluations: ai.total_ai_evaluations || 0,
    userRoleBreakdown: [
      { role: "Sinh viên", count: u.total_students || 0 },
      { role: "Giảng viên", count: u.total_lecturers || 0 },
      { role: "Quản trị viên", count: u.total_admins || 0 },
    ],
    submissionStatusBreakdown: [
      { status: "Nộp đúng hạn", count: onTimeSubmissions },
      { status: "Nộp muộn", count: lateSubmissions },
    ],
    gradingStatusBreakdown: [
      { status: "Đã chấm điểm", count: gradedSubmissions },
      { status: "Chưa chấm điểm", count: ungradedSubmissions },
    ],
    gradeDistribution: [
      { band: "Xuất sắc (8.5 - 10)", count: gd.excellent_count || 0 },
      { band: "Giỏi (7.0 - 8.4)", count: gd.good_count || 0 },
      { band: "Khá (5.5 - 6.9)", count: gd.fair_count || 0 },
      { band: "TB / Yếu (< 5.5)", count: gd.below_avg_count || 0 },
    ],
    classesBySemester: classesBySemesterRes.rows,
    subjectsByDepartment: subjectsByDeptRes.rows,
  };
};

/**
 * 2. Thống kê tình hình sử dụng AI (AI Usage & Transparency)
 * Lọc theo schoolId và phân quyền role
 */
const getAiUsageStats = async (schoolId, userId, role) => {
  if (!schoolId) throw new Error("SCHOOL_ID_REQUIRED_FOR_REPORTS");

  const isLecturer = role === "lecturer";
  const params = isLecturer ? [schoolId, userId] : [schoolId];
  const lecturerFilter = isLecturer ? "AND c.lecturer_id = $2" : "";

  const [interactionsRes, versionsRes, aiEvalsRes] =
    await Promise.all([
      pool.query(
        `SELECT ai.id, ai.submission_id, ai.submission_version_id,
          ai.ai_tool, ai.student_decision,
          s.no_ai_used, a.title AS assignment_title, c.class_code
        FROM ai_interactions ai
        JOIN submission_versions sv ON sv.id = ai.submission_version_id AND sv.submission_id = ai.submission_id
        JOIN submissions s ON s.id = sv.submission_id AND s.assignment_id = ai.assignment_id AND s.student_id = ai.student_id
        JOIN assignments a ON a.id = s.assignment_id
        JOIN classes c ON c.id = a.class_id
        WHERE c.school_id = $1 ${lecturerFilter}
          AND ai.school_id = $1 AND sv.school_id = $1 AND s.school_id = $1
          AND sv.is_latest = true AND s.status <> 'draft'`,
        params
      ),
      pool.query(
        `SELECT
          sv.id AS submission_version_id, sv.submission_id,
          sv.note, s.no_ai_used,
          a.title AS assignment_title,
          c.class_code
        FROM submission_versions sv
        JOIN submissions s ON s.id = sv.submission_id
        JOIN assignments a ON a.id = s.assignment_id
        JOIN classes c ON c.id = a.class_id
        WHERE c.school_id = $1 ${lecturerFilter}
          AND sv.school_id = $1 AND s.school_id = $1
          AND sv.is_latest = true AND s.status <> 'draft'`,
        params
      ),
      pool.query(
        `SELECT
          ae.submission_id,
          ae.pattern,
          ae.risk_level,
          ae.transparency_score,
          ae.prompt_quality_score,
          ae.reflection_quality_score,
          ae.ai_dependency_score,
          ae.total_score,
          ae.evaluation_data,
          a.title AS assignment_title,
          c.class_code
        FROM ai_evaluations ae
        JOIN submission_versions sv ON sv.id = ae.submission_version_id AND sv.submission_id = ae.submission_id
        JOIN submissions s ON s.id = sv.submission_id
        JOIN assignments a ON a.id = s.assignment_id
        JOIN classes c ON c.id = a.class_id AND c.id = ae.class_id
        WHERE c.school_id = $1 ${lecturerFilter}
          AND ae.school_id = $1 AND sv.school_id = $1 AND s.school_id = $1
          AND sv.is_latest = true AND s.status <> 'draft'`,
        params
      ),
    ]);

  const usage = collectUsage({
    notes: versionsRes.rows,
    interactions: interactionsRes.rows,
    extract: extractDeclarationsFromNote,
  });
  const riskCounts = new Map();
  const patternCounts = new Map();

  let totalTransparency = 0;
  let countTransparency = 0;
  let totalAiScore = 0;
  let countAiScore = 0;
  let totalPromptScore = 0;
  let totalReflectionScore = 0;
  let totalDependencyScore = 0;
  let countPrompt = 0, countReflection = 0, countDependency = 0;
  const rubricCriteriaMap = new Map();

  for (const evalRow of aiEvalsRes.rows) {
    const rLevel = String(evalRow.risk_level || "").toLowerCase().replace(/_risk$/, "");
    const riskLabel = { high: "Cao (High)", medium: "Trung bình (Medium)", low: "Thấp (Low)" }[rLevel];
    if (riskLabel) riskCounts.set(riskLabel, (riskCounts.get(riskLabel) || 0) + 1);

    if (evalRow.pattern) {
      const patternKey = String(evalRow.pattern).replaceAll("_", " ");
      patternCounts.set(patternKey, (patternCounts.get(patternKey) || 0) + 1);
    }

    if (evalRow.transparency_score != null) {
      totalTransparency += Number(evalRow.transparency_score);
      countTransparency += 1;
    }
    if (evalRow.total_score != null) {
      totalAiScore += Number(evalRow.total_score);
      countAiScore += 1;
    }
    if (evalRow.prompt_quality_score != null && Number.isFinite(Number(evalRow.prompt_quality_score))) {
      totalPromptScore += Number(evalRow.prompt_quality_score);
      countPrompt++;
    }
    if (evalRow.reflection_quality_score != null && Number.isFinite(Number(evalRow.reflection_quality_score))) {
      totalReflectionScore += Number(evalRow.reflection_quality_score);
      countReflection++;
    }
    if (evalRow.ai_dependency_score != null && Number.isFinite(Number(evalRow.ai_dependency_score))) {
      totalDependencyScore += Number(evalRow.ai_dependency_score);
      countDependency++;
    }

    let evalData = evalRow.evaluation_data;
    if (typeof evalData === "string") {
      try { evalData = JSON.parse(evalData); } catch { evalData = null; }
    }
    if (evalData && Array.isArray(evalData.rubrics)) {
      for (const rub of evalData.rubrics) {
        const label =
          rub.criterion_name || rub.criterion_id || "Tiêu chí hậu kiểm";
        const prev = rubricCriteriaMap.get(label) || {
          criterion: label,
          totalScore: 0,
          maxScore: Number(rub.max_score) || 2,
          count: 0,
        };
        prev.totalScore += Number(rub.score) || 0;
        prev.count += 1;
        rubricCriteriaMap.set(label, prev);
      }
    }
  }

  const riskDistribution = Array.from(riskCounts.entries())
    .map(([risk_level, count]) => ({ risk_level, count }))
    .filter((item) => item.count > 0);

  const patternDistribution = Array.from(patternCounts.entries())
    .map(([pattern, count]) => ({ pattern, count }))
    .sort((a, b) => b.count - a.count);

  const rubricBreakdown = Array.from(rubricCriteriaMap.values()).map((item) => ({
    criterion: item.criterion,
    avg_score:
      item.count > 0
        ? Number((item.totalScore / item.count).toFixed(2))
        : 0,
    max_score: item.maxScore,
    percent:
      item.count > 0 && item.maxScore > 0
        ? Number(
            (((item.totalScore / item.count) / item.maxScore) * 100).toFixed(1)
          )
        : 0,
  }));

  const evalCount = aiEvalsRes.rows.length;

  return {
    ...usage,
    totalEvaluations: evalCount,
    avgTransparencyScore:
      countTransparency > 0
        ? Number((totalTransparency / countTransparency).toFixed(2))
        : null,
    avgTotalScore:
      countAiScore > 0
        ? Number((totalAiScore / countAiScore).toFixed(2))
        : null,
    avgPromptScore:
      countPrompt > 0 ? Number((totalPromptScore / countPrompt).toFixed(2)) : null,
    avgReflectionScore:
      countReflection > 0 ? Number((totalReflectionScore / countReflection).toFixed(2)) : null,
    avgDependencyScore:
      countDependency > 0 ? Number((totalDependencyScore / countDependency).toFixed(2)) : null,
    riskDistribution,
    patternDistribution,
    rubricBreakdown,
  };
};

/**
 * 3. Nhật ký cảnh báo & kiểm toán (Audit Logs)
 * Lọc theo schoolId và phân quyền role
 */
const getAuditLogs = async (schoolId, userId, role) => {
  if (!schoolId) throw new Error("SCHOOL_ID_REQUIRED_FOR_REPORTS");

  const isLecturer = role === "lecturer";
  const params = isLecturer ? [schoolId, userId] : [schoolId];
  const lecturerFilter = isLecturer ? "AND c.lecturer_id = $2" : "";

  const [evalLogsRes, submissionLogsRes] = await Promise.all([
    pool.query(
      `SELECT
        ae.id::text AS id,
        'ai_evaluation' AS flag_type,
        COALESCE(up.full_name, u.username, u.email, 'Hệ thống AI') AS flagged_by,
        COALESCE(up.full_name, u.username, u.email) AS student_name,
        up.student_code,
        u.email AS student_email,
        c.class_code,
        sub.code AS subject_code,
        a.title AS assignment_title,
        COALESCE(ae.risk_level, 'low') AS risk_level,
        ae.transparency_score,
        ae.total_score,
        COALESCE(ae.overall_verdict, ae.pattern, 'Đánh giá minh bạch AI') AS details,
        CASE
          WHEN ae.risk_level IN ('high', 'medium') THEN 'open'
          ELSE 'reviewed'
        END AS status,
        ae.evaluated_at AS created_at
      FROM ai_evaluations ae
      JOIN submissions s ON s.id = ae.submission_id
      JOIN users u ON u.id = s.student_id
      LEFT JOIN user_profiles up ON up.user_id = u.id
      JOIN assignments a ON a.id = s.assignment_id
      JOIN classes c ON c.id = a.class_id
      JOIN subjects sub ON sub.id = c.subject_id
      WHERE c.school_id = $1 ${lecturerFilter}
      ORDER BY ae.evaluated_at DESC
      LIMIT 30`,
      params
    ),
    pool.query(
      `SELECT
        s.id::text AS id,
        s.status AS submission_status,
        COALESCE(up.full_name, u.username, u.email) AS student_name,
        up.student_code,
        u.email AS student_email,
        c.class_code,
        sub.code AS subject_code,
        a.title AS assignment_title,
        sv.version_no,
        sv.note,
        g.score AS grade_score,
        COALESCE(s.last_submitted_at, s.submitted_at, s.created_at) AS created_at
      FROM submissions s
      JOIN users u ON u.id = s.student_id
      LEFT JOIN user_profiles up ON up.user_id = u.id
      JOIN assignments a ON a.id = s.assignment_id
      JOIN classes c ON c.id = a.class_id
      JOIN subjects sub ON sub.id = c.subject_id
      LEFT JOIN submission_versions sv ON sv.submission_id = s.id AND sv.is_latest = true
      LEFT JOIN grades g ON g.submission_id = s.id
      WHERE c.school_id = $1 ${lecturerFilter}
      ORDER BY COALESCE(s.last_submitted_at, s.submitted_at, s.created_at) DESC
      LIMIT 50`,
      params
    ),
  ]);

  const logs = [...evalLogsRes.rows];

  for (const row of submissionLogsRes.rows) {
    const { declarations } = extractDeclarationsFromNote(row.note);
    const declCount = declarations.length;
    const toolsUsed = [
      ...new Set(declarations.map((d) => d.tool).filter(Boolean)),
    ];
    const notDeclaredCount = declarations.filter(
      (d) => d.decision === "Not Declared"
    ).length;

    const isLate = row.submission_status === "late";
    const isGraded = row.grade_score !== null && row.grade_score !== undefined;

    let flagType = "submitted";
    if (isLate) {
      flagType = "late_submission";
    } else if (declCount > 0) {
      flagType = "ai_declaration";
    } else if (isGraded) {
      flagType = "graded_submission";
    }

    let status = "pending";
    if (isGraded) {
      status = "resolved";
    } else if (notDeclaredCount > 0 || isLate) {
      status = "open";
    }

    const detailParts = [];
    if (declCount > 0) {
      detailParts.push(
        `Khai báo ${declCount} mục AI${
          toolsUsed.length ? ` (${toolsUsed.join(", ")})` : ""
        }`
      );
    } else {
      detailParts.push("Không khai báo sử dụng AI");
    }
    if (row.version_no) {
      detailParts.push(`Lần nộp v${row.version_no}`);
    }
    if (isGraded) {
      detailParts.push(`Điểm: ${row.grade_score}`);
    }

    logs.push({
      id: row.id,
      flag_type: flagType,
      flagged_by: `${row.student_name || "Sinh viên"}${
        row.student_code ? ` (${row.student_code})` : ""
      }`,
      student_name: row.student_name,
      student_code: row.student_code,
      student_email: row.student_email,
      class_code: row.class_code,
      subject_code: row.subject_code,
      assignment_title: row.assignment_title,
      risk_level:
        notDeclaredCount > 0 ? "medium" : isLate ? "medium" : "low",
      transparency_score: null,
      total_score: row.grade_score,
      details: detailParts.join(" - "),
      status,
      created_at: row.created_at,
    });
  }

  logs.sort(
    (a, b) =>
      new Date(b.created_at || 0).getTime() -
      new Date(a.created_at || 0).getTime()
  );

  return logs.slice(0, 50);
};

/**
 * 4. Xuất dữ liệu hoạt động học tập (Export Learning Activity)
 * Lọc theo schoolId và phân quyền role
 */
const getLearningActivityExportData = async (schoolId, userId, role) => {
  if (!schoolId) throw new Error("SCHOOL_ID_REQUIRED_FOR_REPORTS");

  const isLecturer = role === "lecturer";
  const params = isLecturer ? [schoolId, userId] : [schoolId];
  const lecturerFilter = isLecturer ? "AND c.lecturer_id = $2" : "";

  const query = `
    SELECT
      u.id AS student_id,
      up.student_code,
      COALESCE(up.full_name, u.username, u.email) AS student_name,
      u.email,
      c.id AS class_id,
      c.class_code,
      sem.code AS semester_code,
      sub.code AS subject_code,
      sub.name AS subject_name,
      a.id AS assignment_id,
      a.title AS assignment_title,
      a.deadline AS assignment_deadline,
      a.max_score AS assignment_max_score,
      a.weight AS assignment_weight,
      s.id AS submission_id,
      s.status AS submission_status,
      s.latest_version_no,
      COALESCE(s.last_submitted_at, s.submitted_at, s.created_at) AS last_submitted_at,
      COUNT(sv.id)::int AS version_count,
      g.id AS grade_id,
      g.score,
      g.max_score,
      g.feedback,
      g.rubrics,
      COALESCE(grader_up.full_name, grader.username, grader.email) AS grader_name,
      g.graded_at,
      CASE
        WHEN g.id IS NOT NULL THEN 'Đã chấm'
        ELSE 'Chưa chấm'
      END AS grading_status
    FROM submissions s
    JOIN users u ON s.student_id = u.id
    LEFT JOIN user_profiles up ON up.user_id = u.id
    JOIN assignments a ON s.assignment_id = a.id
    JOIN classes c ON a.class_id = c.id
    JOIN subjects sub ON c.subject_id = sub.id
    LEFT JOIN semesters sem ON c.semester_id = sem.id
    LEFT JOIN submission_versions sv ON sv.submission_id = s.id
    LEFT JOIN grades g ON g.submission_id = s.id
    LEFT JOIN users grader ON g.graded_by = grader.id
    WHERE c.school_id = $1 ${lecturerFilter}
    GROUP BY
      u.id, up.id, c.id, sem.id, sub.id, a.id, s.id, g.id, grader.id, grader_up.id
    ORDER BY COALESCE(s.last_submitted_at, s.submitted_at, s.created_at) DESC NULLS LAST;
  `;
  const { rows } = await pool.query(query, params);
  return rows;
};

/**
 * 5. Xuất dữ liệu minh bạch AI (Export AI Transparency)
 * Lọc theo schoolId và phân quyền role
 */
const getAiTransparencyExportData = async (schoolId, userId, role) => {
  if (!schoolId) throw new Error("SCHOOL_ID_REQUIRED_FOR_REPORTS");

  const isLecturer = role === "lecturer";
  const params = isLecturer ? [schoolId, userId] : [schoolId];
  const lecturerFilter = isLecturer ? "AND c.lecturer_id = $2" : "";

  const [evalRes, declRes] = await Promise.all([
    pool.query(
      `SELECT
        s.id AS submission_id,
        u.email,
        COALESCE(up.full_name, u.username, u.email) AS full_name,
        up.student_code,
        c.class_code,
        sub.code AS subject_code,
        sub.name AS subject_name,
        a.title AS assignment_title,
        ae.pattern,
        ae.risk_level,
        ae.transparency_score,
        ae.prompt_quality_score,
        ae.reflection_quality_score,
        ae.ai_dependency_score,
        ae.total_score,
        ae.overall_verdict,
        ae.evaluation_data,
        ae.rubric_scores,
        ae.viva_questions,
        ae.evaluated_at,
        'AI Evaluation' AS source_type
      FROM ai_evaluations ae
      JOIN submission_versions sv ON sv.id = ae.submission_version_id AND sv.submission_id = ae.submission_id
      JOIN submissions s ON ae.submission_id = s.id
      JOIN users u ON s.student_id = u.id
      LEFT JOIN user_profiles up ON up.user_id = u.id
      JOIN assignments a ON s.assignment_id = a.id
      JOIN classes c ON a.class_id = c.id
      JOIN subjects sub ON c.subject_id = sub.id
      WHERE c.school_id = $1 ${lecturerFilter}
        AND s.school_id = $1 AND sv.school_id = $1 AND ae.school_id = $1
        AND sv.is_latest = true AND s.status <> 'draft'
      ORDER BY ae.evaluated_at DESC`,
      params
    ),
    pool.query(
      `SELECT
        s.id AS submission_id,
        u.email,
        COALESCE(up.full_name, u.username, u.email) AS full_name,
        up.student_code,
        c.class_code,
        sub.code AS subject_code,
        sub.name AS subject_name,
        a.title AS assignment_title,
        sv.version_no,
        sv.note, s.no_ai_used,
        COALESCE(sv.submitted_at, s.last_submitted_at, s.submitted_at, s.created_at) AS evaluated_at
      FROM submission_versions sv
      JOIN submissions s ON sv.submission_id = s.id
      JOIN users u ON s.student_id = u.id
      LEFT JOIN user_profiles up ON up.user_id = u.id
      JOIN assignments a ON s.assignment_id = a.id
      JOIN classes c ON a.class_id = c.id
      JOIN subjects sub ON c.subject_id = sub.id
      WHERE c.school_id = $1 ${lecturerFilter}
        AND s.school_id = $1 AND sv.school_id = $1
        AND sv.is_latest = true AND (sv.note IS NOT NULL OR s.no_ai_used = true) AND s.status <> 'draft'
      ORDER BY COALESCE(sv.submitted_at, s.last_submitted_at, s.submitted_at, s.created_at) DESC`,
      params
    ),
  ]);

  const results = [...evalRes.rows];
  const evaluatedSubIds = new Set(evalRes.rows.map((r) => r.submission_id));

  for (const row of declRes.rows) {
    if (evaluatedSubIds.has(row.submission_id)) continue;
    const { declarations, parsed } = extractDeclarationsFromNote(row.note);
    const zeroAi = row.no_ai_used === true || parsed?.no_ai_used === true || parsed?.noAiUsed === true;
    if (declarations.length === 0 && !zeroAi) continue;

    const classified = declarations.map(classifyDeclaration);
    const tools = zeroAi ? [] : [...new Set(classified.map(d => d.tool).filter(Boolean))];
    const decisions = zeroAi ? [] : [...new Set(classified.filter(d => d.tool).map(d => d.decision).filter(Boolean))];

    results.push({
      submission_id: row.submission_id,
      email: row.email,
      full_name: row.full_name,
      student_code: row.student_code,
      class_code: row.class_code,
      subject_code: row.subject_code,
      subject_name: row.subject_name,
      assignment_title: row.assignment_title,
      pattern: zeroAi ? "declared_no_ai" : "declared_usage",
      risk_level: null,
      transparency_score: null,
      prompt_quality_score: null,
      reflection_quality_score: null,
      ai_dependency_score: null,
      total_score: null,
      overall_verdict: zeroAi ? "Sinh viên cam kết không dùng AI; chưa có đánh giá xác minh." : `Khai báo ${declarations.length} mục | Công cụ: ${
        tools.join(", ") || "Chưa chọn"
      } | Quyết định: ${decisions.join(", ") || "Chưa rõ"}`,
      evaluation_data: parsed,
      rubric_scores: null,
      viva_questions: null,
      evaluated_at: row.evaluated_at,
      source_type: "Khai báo AI của SV",
    });
  }

  return results;
};

module.exports = {
  getSystemStats,
  getAiUsageStats,
  getAuditLogs,
  getLearningActivityExportData,
  getAiTransparencyExportData,
};
