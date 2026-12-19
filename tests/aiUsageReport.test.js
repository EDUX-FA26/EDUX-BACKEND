const { test } = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const calls = [];
let fixture = {};
const pool = {
  async query(sql, params) {
    calls.push({ sql, params });
    if (sql.includes("FROM ai_interactions ai")) return { rows: fixture.interactions || [] };
    if (sql.includes("FROM ai_evaluations ae")) return { rows: fixture.evals || [] };
    if (sql.includes("FROM submission_versions sv")) return { rows: fixture.notes || [] };
    throw new Error("Unexpected query");
  },
};
const originalLoad = Module._load;
Module._load = function(request, ...args) {
  if (request === "../../config/db.config") return { pool };
  return originalLoad.call(this, request, ...args);
};
let repo;
try { repo = require("../src/modules/reports/reports.repository"); }
finally { Module._load = originalLoad; }
const { classifyDeclaration } = require("../src/modules/reports/aiUsageReport");

const version = (id, declarations, extra = {}) => ({
  submission_id: id, submission_version_id: "v-" + id, class_code: "SE01", assignment_title: "Assignment",
  note: JSON.stringify({ scopes: [{ declarations }] }), ...extra,
});
const interaction = (id, tool, decision) => ({
  submission_id: id, submission_version_id: "v-" + id, ai_tool: tool, student_decision: decision,
});
function reset(data = {}) { calls.length = 0; fixture = data; }

test("canonicalizes actual tool and decision aliases, excludes non-AI and placeholder values", () => {
  assert.equal(classifyDeclaration({tool:" chatgpt ",decision:"Fully Accepted"}).decision,"Accepted Directly");
  assert.equal(classifyDeclaration({tool:"CHATGPT",decision:"Heavily_Adapted"}).tool,"ChatGPT");
  assert.equal(classifyDeclaration({tool:"None",decision:"SELF_WRITTEN_NO_AI"}).noAi,true);
  assert.equal(classifyDeclaration({tool:"No AI Used (Self-Written)",decision:"Not Declared"}).noAi,true);
  assert.equal(classifyDeclaration({tool:"Chưa Chọn Công Cụ",decision:"NOT_DECLARED"}).tool,null);
  assert.equal(classifyDeclaration({tool:"Gemini",decision:"Not Declared"}).decision,null);
  assert.equal(classifyDeclaration({tool:"ChatGPT",decision:"SELF_WRITTEN_NO_AI"}).incomplete,true);
});

test("real data is normalized and note and interaction are not counted twice", async () => {
  reset({
    notes: [
      version("a", [{tool:"ChatGPT",decision:"Accepted Directly"},{tool:"chatgpt",decision:"Fully Accepted"},{tool:"None",decision:"SELF_WRITTEN_NO_AI"},{tool:"",decision:"NOT_DECLARED"},{tool:"Gemini",decision:"Not Declared"}]),
      version("b", [{tool:"",decision:"Not Declared"}]),
    ],
    interactions: [interaction("a","ChatGPT","Accepted Directly"),interaction("b"," Claude ","Heavily Adapted"),interaction("c","CLAUDE","Heavily Modified"),interaction("d","My custom tool","Rejected")],
    evals: [],
  });
  const result = await repo.getAiUsageStats("schoolA","teacher","lecturer");
  assert.deepEqual(Object.fromEntries(result.tools.map(x=>[x.ai_tool,x.count])), {ChatGPT:2, Claude:2, Gemini:1, "My custom tool":1});
  assert.deepEqual(Object.fromEntries(result.decisions.map(x=>[x.student_decision,x.count])), {"Accepted Directly":2,"Heavily Modified":2,"Rejected / Reference Only":1});
  assert.equal(result.totalInteractions,6);
  assert.equal(result.totalDecisions,5);
  assert.equal(result.noAiCount,1);
  assert.equal(result.incompleteCount,2);
  assert.deepEqual(result.sourceCounts,{submissionNote:5,interactionTable:3});
  assert.deepEqual(result.riskDistribution,[]);
  assert.equal(result.avgTransparencyScore,null);
  for (const q of calls) {
    assert.deepEqual(q.params,["schoolA","teacher"]);
    assert.match(q.sql,/c\.school_id = \$1/); assert.match(q.sql,/c\.lecturer_id = \$2/);
    assert.match(q.sql,/sv\.is_latest = true/); assert.match(q.sql,/s\.status <> 'draft'/);
  }
});

test("supports single-scope legacy JSON and explicit whole-submission no-AI pledge", async () => {
  reset({ notes: [
    version("a", [], {note: "Note: " + JSON.stringify({aiAuditLog:{decomposition:{aiTool:"GitHub_Copilot",decision:"Rejected / Reference Only"}}})}),
    version("b",[],{no_ai_used:true,note:null}),
    version("c",[{tool:"No AI used (Self-written)",decision:"SELF_WRITTEN_NO_AI"}]),
  ], interactions: [interaction("b","ChatGPT","Accepted Directly")] });
  const r=await repo.getAiUsageStats("schoolA","admin","school_admin");
  assert.equal(r.totalInteractions,1); assert.equal(r.tools[0].ai_tool,"GitHub Copilot");
  assert.equal(r.zeroAiSubmissionsCount,1); assert.equal(r.noAiCount,1);
});

test("empty data has zero counts and unknown evaluation metrics stay null", async () => {
  reset(); const r=await repo.getAiUsageStats("schoolA","admin","school_admin");
  assert.equal(r.totalInteractions,0); assert.equal(r.noAiCount,0);
  assert.deepEqual(r.tools,[]); assert.deepEqual(r.decisions,[]);
  assert.equal(r.avgTransparencyScore,null);
  assert.equal(r.avgPromptScore,null);
});

test("only saved evaluation scores contribute, and missing metrics do not become zeros", async () => {
  reset({evals:[{risk_level:"HIGH_RISK", transparency_score:82, prompt_quality_score:8, evaluation_data:"bad JSON"},{risk_level:null, transparency_score:null,prompt_quality_score:null}]});
  const r=await repo.getAiUsageStats("schoolA","admin","school_admin");
  assert.equal(r.avgTransparencyScore,82); assert.equal(r.avgPromptScore,8);
  assert.deepEqual(r.riskDistribution,[{risk_level:"Cao (High)",count:1}]);
});

test("export leaves the score and risk unknown before assessment", async () => {
  reset({notes:[version("a",[{tool:"ChatGPT",decision:"Accepted Directly"}])],evals:[]});
  const result=await repo.getAiTransparencyExportData("schoolA","admin","school_admin");
  assert.equal(result.length,1);
  assert.equal(result[0].transparency_score,null);
  assert.equal(result[0].risk_level,null);
  for(const q of calls) assert.match(q.sql,/c\.school_id = \$1/);
});

test("fails closed without school context",async()=>{
  reset(); await assert.rejects(()=>repo.getAiUsageStats(null,"admin","school_admin"),/SCHOOL_ID_REQUIRED_FOR_REPORTS/);
  assert.equal(calls.length,0);
});
