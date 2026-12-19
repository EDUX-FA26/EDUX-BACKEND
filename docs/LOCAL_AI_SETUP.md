# Self-hosted AI (Local / optional Cloud)
 
The default remains Gemini if AI_PROVIDER is unset. To test Qwen, append the
AI-only settings from .env.example to the existing backend .env and set
AI_PROVIDER=ollama, AI_FALLBACK_PROVIDER=rule_based. Existing database, auth
and storage settings must remain in place. Local Ollama calls do not need a
Google key. Cloud fallback is explicitly opt-in (AI_FALLBACK_PROVIDER=gemini)
and must only be enabled when the school's data policies permit it.

## Windows smoke test
- ollama list
- curl http://localhost:11434/api/tags
- node --test tests/ollamaProvider.test.js
- npm run dev

Direct provider test (run in the backend repository root):
 
    node --env-file=.env -e "require('./src/ai/providers/ollama.provider').chat({messages:[{role:'user',content:'Explain OOP briefly in Vietnamese.'}]}).then(console.log).catch(console.error)"

Enable STUDY_PLAN_AI_ENABLED=true to test plan insights and day feedback. Remove
a previous 4000 ms STUDY_PLAN_AI_TIMEOUT_MS override for local inference.
The 8192 context / 1536 output / 240 s settings are starting points, not a
performance guarantee. If a quiz or audit is too large, test smaller input,
adjust context/output, and measure quality before increasing the timeout.
 
## Audit and grades
Gemini names in legacy backend exports are compatibility wrappers. The real
provider/model are recorded in new audit results and study insights. Existing
locked grading snapshots stay intact until the lecturer explicitly regrades.
Study insights cache keys include the configured provider and model.
A rule-based audit is provisional and must not replace the locked evaluation.
It is not a verified transparency measurement or a final academic grade.
 
## Deployment (next phase)
Keep Ollama bound to loopback. Run a separate authenticated restricted HTTP
gateway on the local host and point Cloudflare Tunnel at that gateway, not
the raw Ollama server. The deployed backend can change OLLAMA_BASE_URL to the
HTTPS gateway hostname and use AI_GATEWAY_TOKEN and/or CF_ACCESS_CLIENT_ID /
CF_ACCESS_CLIENT_SECRET. The gateway itself is not implemented in this branch.
Never expose Ollama directly. Rate limits and queue limits must also be enforced
on the shared gateway (the backend queue is per Node process). A long-running
CPU inference may outlast a hosting/tunnel HTTP request; asynchronous job
processing may be necessary. Do not send a real student dataset before reviewing
data minimization, school isolation, consent, and infrastructure logs.
 
## Validation
The provider tests use mocked HTTP, not a live model. Run the existing suite
with a test database and verify actual study insights, quiz, Viva, grading,
sanity check, advisor, topic matching and chat on the chosen Qwen deployment.
