// Report semantics: explicit declarations, not inferred usage or AI-call telemetry.
const clean = (value) => typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
const keyOf = (value) => clean(value).normalize("NFKC").toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
const NO_AI = new Set(["none", "no ai", "no ai used", "no ai used (self written)", "self written", "self written no ai", "không sử dụng ai", "không dùng ai", "tự làm"]);
const MISSING = new Set(["", "not declared", "chưa khai báo", "chưa chọn công cụ", "chưa chọn", "n/a", "unknown", "null", "undefined"]);
const TOOL_ALIASES = new Map([
  ["chatgpt", "ChatGPT"], ["chat gpt", "ChatGPT"], ["claude", "Claude"],
  ["gemini", "Gemini"], ["google gemini", "Gemini"], ["github copilot", "GitHub Copilot"],
  ["copilot", "GitHub Copilot"], ["other", "Other"], ["khác", "Other"],
]);
const DECISION_ALIASES = new Map([
  ["accepted directly", "Accepted Directly"], ["fully accepted", "Accepted Directly"],
  ["partially modified", "Partially Modified"],
  ["heavily modified", "Heavily Modified"], ["heavily adapted", "Heavily Modified"],
  ["rejected", "Rejected / Reference Only"], ["rejected / reference only", "Rejected / Reference Only"],
  ["reference only", "Rejected / Reference Only"],
]);
const truthy = (v) => v === true || v === "true";
const explicitZeroAi = (note, dbFlag) => truthy(dbFlag) || truthy(note?.no_ai_used) || truthy(note?.noAiUsed);

function classifyDeclaration(item) {
  const rawTool = clean(item.tool || item.aiTool || item.ai_tool || item.ai_tool_used || item.toolUsed || item.tool_used);
  const rawDecision = clean(item.decision || item.student_decision || item.studentDecision || item.decisionStatus || item.decision_status || item.yourDecision || item.your_decision);
  const tk = keyOf(rawTool);
  const dk = keyOf(rawDecision);
  const hasContent = Boolean(clean(item.prompt || item.prompt_content || item.promptUsed || item.response || item.responseSummary || item.ai_response_summary || item.reflection || item.studentReflection || item.reflection_text));
  const toolNoAi = NO_AI.has(tk), decisionNoAi = NO_AI.has(dk);
  const conflict = (toolNoAi && !MISSING.has(dk) && !decisionNoAi) ||
    (decisionNoAi && !MISSING.has(tk) && !toolNoAi);
  const noAi = !conflict && (toolNoAi || decisionNoAi);
  const tool = noAi || conflict || MISSING.has(tk) ? null : TOOL_ALIASES.get(tk) || rawTool;
  const decision = noAi || conflict || MISSING.has(dk) ? null : DECISION_ALIASES.get(dk) || rawDecision;
  return {
    tool, decision, noAi,
    meaningful: Boolean(tool || decision || noAi || conflict || hasContent),
    recorded: Boolean(rawTool || rawDecision || hasContent),
    incomplete: !noAi && (!tool || !decision),
  };
}

function incrementGroup(map, label, count = 1) {
  const k = keyOf(label);
  const entry = map.get(k) || { label, count: 0 };
  entry.count += count;
  map.set(k, entry);
}
const asGroups = (map, field) => Array.from(map.values()).map(({ label, count }) => ({ [field]: label, count })).sort((a, b) => b.count - a.count || a[field].localeCompare(b[field]));

function collectUsage({ notes, interactions, extract }) {
  const notesByVersion = new Map();
  const rowsByVersion = new Map();
  const identity = (row) => row.submission_version_id || row.submission_id;
  for (const row of notes) {
    const id = identity(row);
    if (id == null) continue;
    const extracted = extract(row.note);
    const note = { ...row, ...extracted, records: extracted.declarations.map(classifyDeclaration).filter(d => d.recorded) };
    notesByVersion.set(id, note);
  }
  for (const row of interactions) {
    const id = identity(row);
    if (id == null) continue;
    const entry = rowsByVersion.get(id) || { row, records: [] };
    const record = classifyDeclaration(row);
    if (record.recorded) entry.records.push(record);
    rowsByVersion.set(id, entry);
  }
  const toolCounts = new Map();
  const decisionCounts = new Map();
  const assignmentMap = new Map();
  const sourceCounts = { submissionNote: 0, interactionTable: 0 };
  let declaredSubmissionsCount = 0, totalScopesCount = 0, zeroAiSubmissionsCount = 0;
  let noAiCount = 0, incompleteCount = 0, totalRecords = 0;
  for (const id of new Set([...notesByVersion.keys(), ...rowsByVersion.keys()])) {
    const note = notesByVersion.get(id);
    const legacy = rowsByVersion.get(id);
    const zeroAi = explicitZeroAi(note?.parsed, note?.no_ai_used ?? legacy?.row?.no_ai_used);
    // One source for each latest submission version: a meaningful rubric note is authoritative.
    // Historical/legacy interaction rows fill in only when no meaningful structured note exists.
    const useNote = Boolean(note && (zeroAi || note.records.some(d => d.meaningful) || !legacy?.records.length));
    const records = useNote ? note.records : (legacy?.records || []);
    if (zeroAi) {
      zeroAiSubmissionsCount += 1;
      // A whole-submission pledge is not an invented per-rubric interaction.
    }
    if (!records.length) continue;

    if (useNote) {
      sourceCounts.submissionNote += records.length;
      totalScopesCount += note.scopeCount;
    } else sourceCounts.interactionTable += records.length;
    declaredSubmissionsCount += 1;
    totalRecords += records.length;
    const context = note || legacy.row;
    const assignKey = `${context.class_code || "Lớp"} - ${context.assignment_title || "Bài tập"}`;
    const assign = assignmentMap.get(assignKey) || { assignment_label: assignKey, declaration_count: 0, submission_count: 0 };
    assign.declaration_count += records.length;
    assign.submission_count += 1;
    assignmentMap.set(assignKey, assign);

    for (const record of records) {
      if (record.noAi) { noAiCount += 1; continue; }
      // Contradictory/missing details must not be presented as verified AI usage.
      if (zeroAi) { if (record.meaningful) incompleteCount += 1; continue; }
      if (record.incomplete) incompleteCount += 1;
      if (!record.tool) continue;
      incrementGroup(toolCounts, record.tool);
      if (record.decision) incrementGroup(decisionCounts, record.decision);
    }
  }
  const tools = asGroups(toolCounts, "ai_tool");
  const decisions = asGroups(decisionCounts, "student_decision");
  return {
    tools, decisions, sourceCounts, totalRecords, declaredSubmissionsCount, totalScopesCount,
    zeroAiSubmissionsCount, noAiCount, incompleteCount,
    totalInteractions: tools.reduce((n, x) => n + x.count, 0),
    totalDecisions: decisions.reduce((n, x) => n + x.count, 0),
    assignmentBreakdown: Array.from(assignmentMap.values()).sort((a, b) => b.declaration_count - a.declaration_count),
  };
}

module.exports = { collectUsage, classifyDeclaration, explicitZeroAi };
