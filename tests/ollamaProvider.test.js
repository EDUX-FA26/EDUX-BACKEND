const test = require('node:test');
const assert = require('node:assert/strict');
const { chat } = require('../src/ai/providers/ollama.provider');
const { runWithProvider } = require('../src/ai/aiProvider');
const { getOllamaConfig, providerCacheKey, isAiEnabled } = require('../src/config/ai.config');
const { normalizeSchema, conforms } = require('../src/ai/aiOutput.validator');

const keys = ['AI_PROVIDER','AI_FALLBACK_PROVIDER','GEMINI_API_KEY','OLLAMA_BASE_URL','OLLAMA_MODEL','AI_GATEWAY_TOKEN','CF_ACCESS_CLIENT_ID','CF_ACCESS_CLIENT_SECRET','AI_MAX_CONCURRENT_REQUESTS','AI_MAX_QUEUED_REQUESTS','OLLAMA_TIMEOUT_MS'];
const original = Object.fromEntries(keys.map(k => [k, process.env[k]]));
const fetchOriginal = global.fetch;
test.beforeEach(() => {
  for (const key of keys) delete process.env[key];
  process.env.AI_PROVIDER = 'ollama';
});
test.afterEach(() => {
  global.fetch = fetchOriginal;
  for (const key of keys) {
    if (original[key] === undefined) delete process.env[key];
    else process.env[key] = original[key];
  }
});
const messages = [{role:'user',content:'Explain OOP'}];
const schema = {type:'OBJECT',required:['topic'],properties:{topic:{type:'STRING'}}};
const reply = (content, reason='stop') => new Response(JSON.stringify({
  model:'qwen3:4b-instruct', done:true, done_reason:reason, message:{content},
  eval_count:10, eval_duration:1000000000,
}));
test('structured response validates and records actual model without API key', async () => {
  global.fetch = async (url, opts) => {
    assert.equal(url, 'http://localhost:11434/api/chat');
    const body = JSON.parse(opts.body);
    assert.equal(body.format.type,'object');
    assert.equal(body.format.properties.topic.type,'string');
    assert.equal(body.stream,false);
    return reply('{"topic":"OOP"}');
  };
  assert.equal(isAiEnabled(),true);
  const r = await chat({messages,schema});
  assert.equal(r.provider,'ollama');
  assert.equal(r.parsed.topic,'OOP');
  assert.equal(r.metadata.tokensPerSecond,10);
});
test('invalid and incomplete model outputs are rejected', async () => {
  global.fetch = async () => reply('{"topic":7}');
  await assert.rejects(chat({messages,schema}),/SCHEMA_MISMATCH/);
  global.fetch = async () => reply('{"topic":');
  await assert.rejects(chat({messages,schema}),/INVALID_JSON/);
  global.fetch = async () => reply('{"topic":"OOP"}','length');
  await assert.rejects(chat({messages,schema}),/INCOMPLETE_RESPONSE/);
});
test('default local failure never sends input to cloud', async () => {
  process.env.GEMINI_API_KEY = 'test-only';
  let calls=0;
  await assert.rejects(runWithProvider({local:async()=>{throw new Error('offline')},cloud:async()=>{calls++;}}),/offline/);
  assert.equal(calls,0);
  process.env.AI_FALLBACK_PROVIDER='gemini';
  assert.equal(await runWithProvider({local:async()=>{throw new Error('offline')},cloud:async()=>{calls++;return 'cloud'}}),'cloud');
  assert.equal(calls,1);
});
test('remote URL requires HTTPS and auth; token sent only to configured URL',async()=>{
  process.env.OLLAMA_BASE_URL='https://gateway.example.com';
  assert.throws(getOllamaConfig,/REMOTE_AUTH_REQUIRED/);
  process.env.AI_GATEWAY_TOKEN='test-only';
  global.fetch=async(url,opts)=>{
    assert.equal(url,'https://gateway.example.com/api/chat');
    assert.equal(opts.headers.Authorization,'Bearer test-only');
    assert.equal(opts.redirect,'error');
    return reply('ok');
  };
  assert.equal((await chat({messages})).text,'ok');
  process.env.OLLAMA_BASE_URL='http://gateway.example.com';
  assert.throws(getOllamaConfig,/BASE_URL_INVALID/);
});
test('concurrency defaults to one, queue rejects excess work',async()=>{
  process.env.AI_MAX_QUEUED_REQUESTS='1';
  let active=0, peak=0;
  global.fetch=async()=>{
    active++;peak=Math.max(peak,active);
    await new Promise(r=>setTimeout(r,30));
    active--;return reply('ok');
  };
  const first=chat({messages});
  const second=chat({messages});
  await assert.rejects(chat({messages}),/QUEUE_FULL/);
  await Promise.all([first,second]);
  assert.equal(peak,1);
});
test('cache distinguishes configured models; nested validators check bounds',()=>{
  const first=providerCacheKey();
  process.env.OLLAMA_MODEL='another:4b';
  assert.notEqual(providerCacheKey(),first);
  const normalized=normalizeSchema({type:'ARRAY',minItems:1,items:{type:'OBJECT',required:['score'],properties:{score:{type:'NUMBER',minimum:0,maximum:10}}}});
  assert.equal(conforms([{score:10}],normalized),true);
  assert.equal(conforms([{score:11}],normalized),false);
});
test('Gemini is still the default and disabled mode invokes neither transport', async()=>{
  delete process.env.AI_PROVIDER;
  assert.equal(await runWithProvider({local:async()=>{throw new Error('wrong')},cloud:async()=> 'gemini'}),'gemini');
  process.env.AI_PROVIDER='rule_based';
  await assert.rejects(runWithProvider({local:async()=>{throw new Error('wrong')},cloud:async()=>{throw new Error('wrong')}}),/AI_DISABLED/);
});
