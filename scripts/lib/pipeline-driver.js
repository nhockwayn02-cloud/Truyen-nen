/* V14.9.12 — PIPELINE DRIVER: chạy HANDLER THẬT của worker (write-chapter-background.js) với Blobs trong bộ nhớ, và chuỗi nhiều chương bằng cách mang trạng thái từ job N sang job N+1.
   THẬT: worker, Scene Pipeline, kiểm tra Strict Completion/Final Gate, checkpoint HMAC, secureFetch (ghim IP khi endpoint https công khai), CostGuard (qua proxy đo).
   MÔ PHỎNG (phải nêu trong mọi báo cáo): phần "client" — hợp nhất chương vào storyState, cập nhật Memory L0–L5/Canon/Timeline từ chương (ở đây là quy tắc tất định, KHÔNG phải bước hậu kỳ AI của app),
   Blobs (bộ nhớ thay vì Netlify Blobs), và cổng mạng (proxy đo cục bộ http://127.0.0.1 do ALLOW_INSECURE_ENDPOINT=1 chỉ trong tiến trình này). */
const path = require('path'), Module = require('module'), crypto = require('crypto'), http = require('http');
const PROJ = path.resolve(__dirname, '../..'); const sec = require(path.join(PROJ, 'lib/security')); const { estTokens } = require('./cost-guard');
process.env.JOB_SECRET = process.env.JOB_SECRET || 'live-driver-job-secret-not-real';
const db = new Map();
const mockBlobs = { connectLambda() {}, getStore() { return { async get(k) { const v = db.get(k); return v ? JSON.parse(v) : null; }, async setJSON(k, v) { db.set(k, JSON.stringify(v)); }, async delete(k) { db.delete(k); }, async list() { return { blobs: [] }; } }; } };
const _load = Module._load; Module._load = function (req, ...a) { return req === '@netlify/blobs' ? mockBlobs : _load.call(this, req, ...a); };

/* Proxy đo: nhận request của worker, kiểm tra CostGuard TRƯỚC khi chuyển tiếp lên upstream (qua secureFetch → ghim IP), ghi usage thực sau đó. */
function startMeter(o) {
  const stats = { forwarded: 0, blocked: 0, errors: 0, requests: [] };
  const srv = http.createServer(async (req, res) => {
    let raw = ''; req.on('data', (d) => { raw += d; }); await new Promise((r) => req.on('end', r));
    let body = {}; try { body = JSON.parse(raw); } catch (_) {}
    const chars = (body.messages || []).reduce((n, m) => n + String(m && m.content || '').length, 0), eIn = estTokens(chars), eOut = Number(body.max_tokens) || 4000;
    const tag = o.tag ? o.tag() : '';
    const ok = o.guard ? o.guard.check(eIn, eOut, tag) : { ok: true };
    if (!ok.ok) { stats.blocked++; res.writeHead(402, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'BUDGET_STOP: ' + ok.reason } })); }
    let usage = null, status = 599, text = '';
    try {
      const r = await sec.secureFetch(o.upstream, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: req.headers.authorization || '', 'HTTP-Referer': req.headers['http-referer'] || '' }, body: raw }, { env: o.upstreamEnv || process.env, lookup: o.lookup });
      status = r.status; text = await sec.readTextLimited(r, 16 * 1024 * 1024); stats.forwarded++;
      try { const j = JSON.parse(text); if (j && j.usage) usage = { in: j.usage.prompt_tokens, out: j.usage.completion_tokens }; } catch (_) { const m = text.match(/"usage":\s*(\{[^}]*\})/g); if (m) { try { const u = JSON.parse(m[m.length - 1].replace(/^"usage":\s*/, '')); usage = { in: u.prompt_tokens, out: u.completion_tokens }; } catch (_) {} } }
    } catch (e) { stats.errors++; text = JSON.stringify({ error: { message: String(e && e.message || e).replace(/Bearer\s+\S+/g, 'Bearer [KEY]') } }); status = 502; }
    if (o.guard) o.guard.record(eIn, eOut, usage, tag); stats.requests.push({ tag, status, estIn: eIn, maxOut: eOut, usage });
    res.writeHead(status, { 'content-type': /^\s*data:/.test(text) ? 'text/event-stream' : 'application/json' }); res.end(text);
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ url: 'http://127.0.0.1:' + srv.address().port + '/v1/chat/completions', stats, close: () => new Promise((r) => srv.close(r)) })));
}

/* Chạy MỘT job (một chương) bằng handler thật. */
async function runJob(jobId, o) {
  const worker = require(path.join(PROJ, 'netlify/functions/write-chapter-background.js')); const token = 'tok-' + jobId;
  process.env.ALLOW_INSECURE_ENDPOINT = '1';
  const job = Object.assign({ jobId, createdAt: Date.now(), status: 'queued', schemaVersion: 9, workerTokenHash: crypto.createHash('sha256').update(token).digest('hex'), apiKeyEncrypted: { encrypted: false, value: o.apiKey || 'k-test-not-real' }, apiEndpoint: o.endpoint, model: o.model || 'MAIN', modelNsfw: o.modelNsfw || o.model || 'NSFW', draftOnly: true, storyState: o.storyState }, o.jobOver || {});
  db.set(jobId, JSON.stringify(job));
  await worker.handler({ httpMethod: 'POST', body: JSON.stringify({ jobId, workerToken: token }), headers: {} });
  return JSON.parse(db.get(jobId));
}
async function callHandlerAgain(jobId) { const worker = require(path.join(PROJ, 'netlify/functions/write-chapter-background.js')); const j = JSON.parse(db.get(jobId)); await worker.handler({ httpMethod: 'POST', body: JSON.stringify({ jobId, workerToken: 'tok-' + jobId }), headers: {} }); return JSON.parse(db.get(jobId)); }

/* Mô phỏng phần client: hợp nhất chương vừa xong vào storyState và dựng ledger liên tục. Quy tắc tất định, không phải hậu kỳ AI. */
function mergeChapter(state, job, n, fx) {
  const ch = job.resultChapter || {}; const text = String(ch.text || ''); const cst = typeof job.completionState === 'string' ? job.completionState : (job.completionState || {}).state; const done = cst === 'COMPLETE';   /* chỉ chương COMPLETE mới thành Canon */
  const st = JSON.parse(JSON.stringify(job.storyState || state)); st.chapters = (state.chapters || []).slice(); st.chapters.push({ title: ch.title || 'Chương ' + n, text, sync: { canonVersion: n }, completionState: job.completionState || null });
  /* Mang theo dữ liệu toàn cục mà worker không trả lại: nhân vật, outline, thư viện Components. */
  for (const k of ['characters', 'mainCharProfile', 'arcs', 'chapterOutline', 'componentLibrary', 'world', 'storyBible', 'locations', 'items', 'threads']) if (state[k] !== undefined && st[k] === undefined) st[k] = state[k];
  const mem = JSON.parse(JSON.stringify(state.__memory || { L0: [], L1: [], L2: [], L3: [], L4: [], L5: [] }));
  const firstSentence = (text.split(/(?<=[.!?…])\s+/)[0] || '').slice(0, 160);
  mem.L0.push({ chapter: n, note: 'nhân vật chính: ' + ((st.mainCharProfile && st.mainCharProfile.name) || '')}); mem.L1.push({ chapter: n, summary: firstSentence }); mem.L2 = mem.L2.length ? mem.L2 : [{ rule: 'thế giới: văn phòng công ty hiện đại' }]; mem.L3.push({ chapter: n, event: firstSentence }); mem.L4 = mem.L4.length ? mem.L4 : [{ style: 'chậm – lạnh – tỉ mỉ' }]; mem.L5.push({ chapter: n, words: text.split(/\s+/).filter(Boolean).length });
  st.__memory = mem; st.__canon = (state.__canon || []).concat(done && text ? [{ id: 'E' + n, chapter: n, evidence: firstSentence.slice(0, 60) }] : []);
  return st;
}
const vm = require('vm'), fs = require('fs'); let _core = null;
function coreForLib() { if (_core) return _core; const sb = { console, URL }; vm.createContext(sb); vm.runInContext(fs.readFileSync(path.join(PROJ, 'shared/core.js'), 'utf8') + '\n;this.C={normalizeComponent};', sb); return (_core = sb.C); }
module.exports = { coreForLib, startMeter, runJob, callHandlerAgain, mergeChapter, db };
