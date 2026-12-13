/**
 * AI Audit Data Helper - EDUX Platform
 * Chuẩn hóa dữ liệu Khai báo Liêm chính Học thuật AI (ART-AI)
 * Hỗ trợ mô hình Đa phân rã theo Module (Multi-Scope AI Audit Declarations)
 * Đảm bảo 100% Tương thích ngược (Backward Compatibility) với các bài nộp cũ.
 */

const COMPUTATIONAL_THINKING_KEYS = [
  'decomposition',
  'pattern_recognition',
  'abstraction',
  'algorithmic_thinking',
  'reflection',
];

/**
 * Tạo một bộ 5 declarations mặc định cho một scope
 */
function createDefaultDeclarations() {
  return {
    decomposition: {
      tool: '',
      decision: '',
      prompt: '',
      response: '',
      reflection: '',
    },
    pattern_recognition: {
      tool: '',
      decision: '',
      prompt: '',
      response: '',
      reflection: '',
    },
    abstraction: {
      tool: '',
      decision: '',
      prompt: '',
      response: '',
      reflection: '',
    },
    algorithmic_thinking: {
      tool: '',
      decision: '',
      prompt: '',
      response: '',
      reflection: '',
    },
    reflection: {
      tool: '',
      decision: '',
      prompt: '',
      response: '',
      reflection: '',
    },
  };
}

/**
 * Tạo một scope mặc định mới
 * @param {number} index
 * @param {string} title
 * @param {string} description
 */
function createEmptyScope(index = 0, title = '', description = '') {
  const scopeId = `scope-${Date.now()}-${index + 1}`;
  return {
    id: scopeId,
    scopeId: scopeId,
    scope_title: title || `Module ${index + 1}`,
    title: title || `Module ${index + 1}`,
    scope_description: description || '',
    description: description || '',
    declarations: createDefaultDeclarations(),
  };
}

/**
 * Chuẩn hóa một item declaration đơn lẻ để tương thích cả camelCase và snake_case
 */
function normalizeDeclarationItem(item) {
  if (!item || typeof item !== 'object') {
    return {
      tool: 'Not Declared',
      aiTool: 'Not Declared',
      decision: 'Not Declared',
      prompt: '',
      response: '',
      responseSummary: '',
      reflection: '',
      studentReflection: '',
      isCompleted: false,
    };
  }

  const tool =
    item.tool ||
    item.aiTool ||
    item.ai_tool ||
    item.ai_tool_used ||
    item.toolUsed ||
    item.tool_used ||
    '';

  const decision =
    item.decision ||
    item.decisionStatus ||
    item.decision_status ||
    item.yourDecision ||
    item.your_decision ||
    '';

  const prompt =
    item.prompt ||
    item.prompt_used ||
    item.promptUsed ||
    item.promptContent ||
    item.prompt_content ||
    item.input_used ||
    item.inputUsed ||
    '';

  const response =
    item.response ||
    item.responseSummary ||
    item.response_summary ||
    item.aiResponseSummary ||
    item.ai_response_summary ||
    item.aiRespond ||
    item.ai_respond ||
    item.aiResponse ||
    item.ai_response ||
    item.output ||
    '';

  const reflection =
    item.reflection ||
    item.studentReflection ||
    item.student_reflection ||
    item.selfReflection ||
    item.self_reflection ||
    item.evaluation ||
    item.self_evaluation ||
    '';

  const hasPrompt = Boolean(prompt && prompt.trim().length > 0);
  const hasResponse = Boolean(response && response.trim().length > 0);
  const hasReflection = Boolean(reflection && reflection.trim().length > 0);
  const normDecision = String(decision || '').trim().toLowerCase();
  const hasDecision = Boolean(
    normDecision.length > 0 &&
    normDecision !== 'not declared' &&
    normDecision !== 'not_declared' &&
    normDecision !== 'chưa khai báo'
  );
  const normTool = String(tool || '').trim().toLowerCase();
  const hasAiTool = Boolean(
    normTool.length > 0 &&
    normTool !== 'no_ai' &&
    normTool !== 'not declared' &&
    normTool !== 'not_declared' &&
    normTool !== 'no ai used (self-written)' &&
    normTool !== 'chưa khai báo'
  );

  // Chỉ tính là hoàn thành khi ĐÃ ĐIỀN ĐỦ cả 3 mục text và đã chọn decision
  const isCompleted = hasPrompt && hasResponse && hasReflection && hasDecision;
  const isPartiallyFilled = (hasPrompt || hasResponse || hasReflection || hasDecision || hasAiTool) && !isCompleted;

  // Nếu chưa có quyết định và chưa điền gì thì coi như Not Declared
  const finalDecision = hasDecision
    ? decision.trim()
    : 'Not Declared';

  return {
    tool,
    aiTool: tool,
    decision: finalDecision,
    prompt,
    response,
    responseSummary: response,
    aiResponseSummary: response,
    reflection,
    studentReflection: reflection,
    isCompleted,
    isPartiallyFilled,
  };
}

/**
 * Chuẩn hóa một map declarations (5 tiêu chí)
 */
function normalizeDeclarationsMap(decs) {
  const result = createDefaultDeclarations();

  if (!decs || typeof decs !== 'object') {
    return result;
  }

  // Hỗ trợ trường hợp decs là Array các phases (như mappedPhases)
  if (Array.isArray(decs)) {
    decs.forEach((item) => {
      const k = (item.phaseKey || item.rubricKey || item.key || item.name || '').toLowerCase();
      let targetKey = null;
      if (k.includes('decomp')) targetKey = 'decomposition';
      else if (k.includes('pattern')) targetKey = 'pattern_recognition';
      else if (k.includes('abstr')) targetKey = 'abstraction';
      else if (k.includes('algo')) targetKey = 'algorithmic_thinking';
      else if (k.includes('reflec')) targetKey = 'reflection';

      if (targetKey) {
        result[targetKey] = normalizeDeclarationItem(item);
      }
    });
  } else {
    // Decomposition
    const decomp = decs.decomposition || decs.Decomposition || decs['decomposition'];
    if (decomp) result.decomposition = normalizeDeclarationItem(decomp);

    // Pattern Recognition
    const pattern =
      decs.pattern_recognition ||
      decs.patternRecognition ||
      decs.pattern ||
      decs['pattern_recognition'] ||
      decs['Pattern Recognition'];
    if (pattern) result.pattern_recognition = normalizeDeclarationItem(pattern);

    // Abstraction
    const abstraction = decs.abstraction || decs.Abstraction || decs['abstraction'];
    if (abstraction) result.abstraction = normalizeDeclarationItem(abstraction);

    // Algorithmic Thinking
    const algo =
      decs.algorithmic_thinking ||
      decs.algorithmicThinking ||
      decs.algorithmic ||
      decs['algorithmic_thinking'] ||
      decs['Algorithmic Thinking'];
    if (algo) result.algorithmic_thinking = normalizeDeclarationItem(algo);

    // Reflection
    const reflection =
      decs.reflection ||
      decs.aiReflection ||
      decs.ai_reflection ||
      decs['reflection'] ||
      decs['AI Reflection'];
    if (reflection) result.reflection = normalizeDeclarationItem(reflection);
  }

  // Đảm bảo cả hai alias key 'pattern' và 'algorithmic' đều truy cập được
  result.pattern = result.pattern_recognition;
  result.algorithmic = result.algorithmic_thinking;

  // Giữ lại các tiêu chí tùy biến (custom rubrics) mà giảng viên thêm mới
  if (!Array.isArray(decs)) {
    const standardHandled = new Set([
      'decomposition', 'Decomposition',
      'pattern_recognition', 'patternRecognition', 'pattern', 'Pattern Recognition',
      'abstraction', 'Abstraction',
      'algorithmic_thinking', 'algorithmicThinking', 'algorithmic', 'Algorithmic Thinking',
      'reflection', 'aiReflection', 'ai_reflection', 'AI Reflection',
    ]);
    Object.entries(decs).forEach(([k, val]) => {
      if (!standardHandled.has(k) && val && typeof val === 'object') {
        result[k] = normalizeDeclarationItem(val);
      }
    });
  } else {
    decs.forEach((item) => {
      const rawKey = item?.criterion_key || item?.rubricKey || item?.key;
      if (rawKey && !result[rawKey]) {
        result[rawKey] = normalizeDeclarationItem(item);
      }
    });
  }

  return result;
}

/**
 * Chuẩn hóa một Scope object
 */
function normalizeScope(scope, index = 0) {
  if (!scope || typeof scope !== 'object') {
    return createEmptyScope(index);
  }

  const id = scope.id || scope.scopeId || `scope-${index + 1}`;
  const scope_title =
    scope.scope_title ||
    scope.title ||
    scope.name ||
    scope.module_name ||
    `Module ${index + 1}`;
  const scope_description =
    scope.scope_description ||
    scope.description ||
    scope.desc ||
    '';

  const rawDecs = scope.declarations || scope.aiAuditLog || scope;
  const declarations = normalizeDeclarationsMap(rawDecs);

  return {
    id,
    scopeId: id,
    scope_title,
    title: scope_title,
    scope_description,
    description: scope_description,
    declarations,
  };
}

/**
 * Helper chính: normalizeAuditData(rawData)
 * Dùng chung cho cả FE và BE.
 * 
 * @param {any} rawData Chuỗi JSON hoặc Object lưu trong submission.note hoặc declarations
 * @returns {{ version: string, scopes: Array<{ id: string, scope_title: string, scope_description: string, declarations: Object }> }}
 */
function normalizeAuditData(rawData) {
  if (!rawData) {
    return {
      version: '2.0',
      scopes: [
        {
          id: 'default',
          scopeId: 'default',
          scope_title: 'Khai báo tổng quan',
          title: 'Khai báo tổng quan',
          scope_description: '',
          description: '',
          declarations: createDefaultDeclarations(),
        },
      ],
    };
  }

  let parsed = rawData;

  // Nếu là string JSON
  if (typeof parsed === 'string') {
    let trimmed = parsed.trim();
    if (trimmed.toLowerCase().startsWith('note:')) {
      trimmed = trimmed.substring(5).trim();
    }
    try {
      parsed = JSON.parse(trimmed);
    } catch (e) {
      // Chuỗi thuần không phải JSON -> trả về default với note trong description
      return {
        version: '2.0',
        scopes: [
          {
            id: 'default',
            scopeId: 'default',
            scope_title: 'Khai báo tổng quan',
            title: 'Khai báo tổng quan',
            scope_description: trimmed,
            description: trimmed,
            declarations: createDefaultDeclarations(),
          },
        ],
      };
    }
  }

  if (!parsed || typeof parsed !== 'object') {
    return {
      version: '2.0',
      scopes: [createEmptyScope(0, 'Khai báo tổng quan')],
    };
  }

  const no_ai_used = Boolean(
    parsed.no_ai_used === true ||
    parsed.no_ai_used === 'true' ||
    parsed.noAiUsed === true ||
    parsed.noAiUsed === 'true'
  );
  const no_ai_note = parsed.no_ai_note || parsed.noAiNote || null;

  // 1. Trường hợp rawData ĐÃ CÓ mảng scopes (Multi-Scope format v2.0)
  if (Array.isArray(parsed.scopes) && parsed.scopes.length > 0) {
    const normalizedScopes = parsed.scopes.map((s, idx) => normalizeScope(s, idx));
    return {
      version: parsed.version || '2.0',
      scopes: normalizedScopes,
      no_ai_used,
      noAiUsed: no_ai_used,
      no_ai_note,
      noAiNote: no_ai_note,
    };
  }

  // 2. Trường hợp rawData là dạng cũ (Single-Scope với object declarations phẳng)
  let rawDeclarations = parsed.declarations || parsed.aiAuditLog || null;

  // Nếu object chính là map declarations (chứa các key decomposition, pattern...)
  if (!rawDeclarations && (parsed.decomposition || parsed.pattern || parsed.abstraction || parsed.algorithmic || parsed.reflection)) {
    rawDeclarations = parsed;
  }

  const normalizedDeclarations = normalizeDeclarationsMap(rawDeclarations);

  return {
    version: '2.0',
    no_ai_used,
    noAiUsed: no_ai_used,
    no_ai_note,
    noAiNote: no_ai_note,
    scopes: [
      {
        id: 'default',
        scopeId: 'default',
        scope_title: parsed.scope_title || parsed.title || 'Khai báo tổng quan',
        title: parsed.scope_title || parsed.title || 'Khai báo tổng quan',
        scope_description: parsed.scope_description || parsed.description || '',
        description: parsed.scope_description || parsed.description || '',
        declarations: normalizedDeclarations,
      },
    ],
  };
}

const GRADING_CRITERIA_DEFS = [
  { key: 'decomposition', name: 'Decomposition (Phân rã bài toán)' },
  { key: 'pattern_recognition', altKey: 'pattern', name: 'Pattern Recognition (Nhận diện mẫu)' },
  { key: 'abstraction', name: 'Abstraction (Trừu tượng hóa & Mô hình)' },
  { key: 'algorithmic_thinking', altKey: 'algorithmic', name: 'Algorithmic Thinking (Tư duy thuật toán)' },
  { key: 'reflection', name: 'Reflection (Phản tư & Đánh giá giải pháp)' },
];

const SELF_WRITTEN_NOTE =
  'Sinh viên xác nhận tự thực hiện thủ công 100% ở tiêu chí này, không sử dụng công cụ AI';

/**
 * Kiểm tra một tiêu chí Rubric có khai báo sử dụng AI hay không.
 * Các giá trị trống, "Not Declared", "NOT_DECLARED", "NO_AI", "No AI used (Self-written)"
 * đều được coi là chưa sử dụng AI (tự thực hiện thủ công).
 */
function isCriterionDeclaredAiUsage(item, noAiUsed = false) {
  if (noAiUsed || !item || typeof item !== 'object') return false;
  const tool = String(item.tool || item.aiTool || item.ai_tool || item.ai_tool_used || '').trim();
  const decision = String(item.decision || item.yourDecision || '').trim();
  const prompt = String(item.prompt || item.prompt_used || item.promptUsed || '').trim();
  const response = String(item.response || item.responseSummary || item.aiResponseSummary || item.ai_response_summary || '').trim();
  const reflection = String(item.reflection || item.studentReflection || item.student_reflection || item.selfReflection || '').trim();

  const normTool = tool.toLowerCase();
  const isNoAiTool =
    normTool === '' ||
    normTool === 'no_ai' ||
    normTool === 'not declared' ||
    normTool === 'not_declared' ||
    normTool === 'no ai used (self-written)' ||
    normTool === 'chưa khai báo';

  const normDecision = decision.toLowerCase();
  const isNoDecision =
    normDecision === '' ||
    normDecision === 'not declared' ||
    normDecision === 'not_declared' ||
    normDecision === 'chưa khai báo';

  return !isNoAiTool || !isNoDecision || prompt.length > 0 || response.length > 0 || reflection.length > 0;
}

const CRITERION_ALIAS_LOOKUP = {
  DECOMPOSITION: ['decomposition', 'DECOMPOSITION', 'PROBLEM_ABSTRACTION'],
  PROBLEM_ABSTRACTION: ['decomposition', 'DECOMPOSITION', 'PROBLEM_ABSTRACTION'],
  PATTERN_RECOGNITION: ['pattern_recognition', 'pattern', 'PATTERN_RECOGNITION', 'IMPLEMENTATION_QUALITY'],
  IMPLEMENTATION_QUALITY: ['pattern_recognition', 'pattern', 'PATTERN_RECOGNITION', 'IMPLEMENTATION_QUALITY'],
  ABSTRACTION: ['abstraction', 'ABSTRACTION', 'CRITICAL_EVALUATION'],
  CRITICAL_EVALUATION: ['abstraction', 'ABSTRACTION', 'CRITICAL_EVALUATION'],
  ALGORITHMIC_THINKING: ['algorithmic_thinking', 'algorithmic', 'ALGORITHMIC_THINKING', 'AI_INTERACTION'],
  AI_INTERACTION: ['algorithmic_thinking', 'algorithmic', 'ALGORITHMIC_THINKING', 'AI_INTERACTION'],
  REFLECTION: ['reflection', 'REFLECTION', 'METACOGNITIVE_REFLECTION'],
  METACOGNITIVE_REFLECTION: ['reflection', 'REFLECTION', 'METACOGNITIVE_REFLECTION'],
};

function findDeclarationForCriterion(decs, crit) {
  if (!decs || typeof decs !== 'object') return {};
  const candidates = [
    crit.criterion_key,
    crit.key,
    crit.altKey,
    crit.criterion_key ? String(crit.criterion_key).toLowerCase() : null,
    crit.criterion_key ? String(crit.criterion_key).toUpperCase() : null,
    ...(CRITERION_ALIAS_LOOKUP[String(crit.criterion_key || crit.key || '').toUpperCase()] || []),
  ].filter(Boolean);

  for (const cand of candidates) {
    if (decs[cand] && typeof decs[cand] === 'object') {
      return decs[cand];
    }
  }
  return {};
}

/**
 * Chuẩn hóa các tiêu chí Rubric của các Scope trước khi gửi sang Gemini AI Grading / Audit.
 * Hỗ trợ đồng bộ 1-1 theo `rubricConfigs` của bài tập (bao gồm cả tiêu chí custom giảng viên thêm mới).
 * - Tiêu chí có dùng AI -> status: "DECLARED_AI_USAGE" kèm aiToolUsed, decision, prompt, responseSummary, selfReflection.
 * - Tiêu chí để trống / Not Declared / noAiUsed -> status: "SELF_WRITTEN_NO_AI" kèm ghi chú tự thực hiện.
 * - Chỉ tính điểm trung bình hoàn thiện AI Audit trên số lượng tiêu chí DECLARED_AI_USAGE (tránh chia 0 khi = 0).
 */
function buildNormalizedRubricAuditForGrading({ scopes = [], noAiUsed = false, rubricConfigs = null } = {}) {
  const effectiveScopes = Array.isArray(scopes) && scopes.length > 0
    ? scopes
    : [createEmptyScope(0, 'Khai báo tổng quan')];

  const activeCriteriaDefs =
    Array.isArray(rubricConfigs) && rubricConfigs.length > 0
      ? rubricConfigs
          .filter((c) => c.is_enabled !== false)
          .map((c) => ({
            key: c.criterion_key || c.code || String(c.criterion_name || c.name || '').toUpperCase(),
            criterion_key: c.criterion_key || c.code,
            name: c.criterion_name || c.name || c.criterion_key,
            weight_percent: Number(c.weight_percent ?? c.weight ?? 0),
          }))
      : GRADING_CRITERIA_DEFS;

  const normalizedScopes = effectiveScopes.map((scope, sIdx) => {
    const scopeTitle = scope.scope_title || scope.title || `Scope ${sIdx + 1}`;
    const scopeDescription = scope.scope_description || scope.description || 'Chưa cung cấp mô tả kỹ thuật chi tiết.';
    const decs = scope.declarations || {};

    const criteria = activeCriteriaDefs.map((crit) => {
      const raw = findDeclarationForCriterion(decs, crit);
      if (isCriterionDeclaredAiUsage(raw, noAiUsed)) {
        const aiToolUsed = String(raw.tool || raw.aiTool || raw.ai_tool || '').trim();
        const rawDecision = String(raw.decision || raw.yourDecision || '').trim();
        const normDec = rawDecision.toLowerCase();
        const decision =
          rawDecision && normDec !== 'not declared' && normDec !== 'not_declared'
            ? rawDecision
            : 'Chưa chọn quyết định';
        const prompt = String(raw.prompt || raw.prompt_used || raw.promptUsed || '').trim();
        const responseSummary = String(
          raw.response || raw.responseSummary || raw.aiResponseSummary || raw.ai_response_summary || ''
        ).trim();
        const selfReflection = String(
          raw.reflection || raw.studentReflection || raw.student_reflection || raw.selfReflection || ''
        ).trim();

        const filledParts = [
          aiToolUsed && !['not declared', 'not_declared', 'no_ai'].includes(aiToolUsed.toLowerCase()),
          decision !== 'Chưa chọn quyết định',
          prompt.length > 0,
          responseSummary.length > 0,
          selfReflection.length > 0,
        ].filter(Boolean).length;

        return {
          rubricKey: crit.key,
          criteriaName: crit.name,
          status: 'DECLARED_AI_USAGE',
          aiToolUsed: aiToolUsed || 'Chưa chọn công cụ',
          decision,
          prompt,
          responseSummary,
          selfReflection,
          completenessScore: Math.round((filledParts / 5) * 100),
        };
      }

      return {
        rubricKey: crit.key,
        criteriaName: crit.name,
        status: 'SELF_WRITTEN_NO_AI',
        note: SELF_WRITTEN_NOTE,
      };
    });

    return {
      scopeTitle,
      scopeDescription,
      criteria,
    };
  });

  const allEntries = normalizedScopes.flatMap((s) => s.criteria);
  const declaredEntries = allEntries.filter((e) => e.status === 'DECLARED_AI_USAGE');
  const selfWrittenEntries = allEntries.filter((e) => e.status === 'SELF_WRITTEN_NO_AI');

  const declaredAiCount = declaredEntries.length;
  const selfWrittenCount = selfWrittenEntries.length;
  const totalCriteriaCount = allEntries.length;

  // Tránh chia cho 0 khi sinh viên tự thực hiện 100% (declaredAiCount === 0)
  const declaredCompletenessAvg = declaredAiCount > 0
    ? Number(
        (
          declaredEntries.reduce((sum, entry) => sum + (Number(entry.completenessScore) || 0), 0) /
          declaredAiCount
        ).toFixed(2)
      )
    : 100.0;

  const auditStatusLabel =
    declaredAiCount === 0
      ? '100% Tự thực hiện'
      : `Khai báo AI ở ${declaredAiCount}/${totalCriteriaCount} tiêu chí; tự thực hiện thủ công ở ${selfWrittenCount}/${totalCriteriaCount} tiêu chí`;

  return {
    scopes: normalizedScopes,
    declaredAiCount,
    selfWrittenCount,
    totalCriteriaCount,
    declaredCompletenessAvg,
    auditStatusLabel,
  };
}

module.exports = {
  COMPUTATIONAL_THINKING_KEYS,
  GRADING_CRITERIA_DEFS,
  SELF_WRITTEN_NOTE,
  createDefaultDeclarations,
  createEmptyScope,
  normalizeAuditData,
  normalizeDeclarationsMap,
  normalizeDeclarationItem,
  isCriterionDeclaredAiUsage,
  buildNormalizedRubricAuditForGrading,
};
