#!/usr/bin/env node
/* V14.9.11 — LIVE TEST (chạy TRÊN MÁY BẠN, không phải trong app). Mặc định KHÔNG gọi API: chỉ in kế hoạch (dry-run).
   Gọi model thật CHỈ khi có cả --confirm-cost và biến môi trường LIVE_TEST_API_KEY. Không đụng truyện thật, không ghi key vào file/log, không đổi model/provider của app.
   Cách dùng:
     LIVE_TEST_API_KEY=... node scripts/live-test.js --endpoint https://openrouter.ai/api/v1/chat/completions --model <model> --out live-report [--chapters 3] [--scenes 5] [--scene-words 700] [--temperature 0.8] [--max-requests 40] [--confirm-cost]
   Mỗi chương chạy 2 nhánh: Components OFF và AUTO (cùng model/temperature/system prompt/outline/word target). Số từ là SỐ THỰC TẾ, không điều chỉnh ngưỡng. Token/chi phí chỉ ghi khi provider trả `usage`. */
const fs = require('fs'), vm = require('vm'), path = require('path');
const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i < 0 ? d : (process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : true); };
const A = { endpoint: arg('endpoint', ''), model: arg('model', ''), out: arg('out', 'live-report'), chapters: +arg('chapters', 3), scenes: +arg('scenes', 5), sceneWords: +arg('scene-words', 700), temperature: +arg('temperature', 0.8), maxRequests: +arg('max-requests', 40), confirm: process.argv.includes('--confirm-cost'), allowLocal: process.argv.includes('--allow-local'), pricePerMIn: +arg('price-in', NaN), pricePerMOut: +arg('price-out', NaN) };
const KEY = process.env.LIVE_TEST_API_KEY || '';
const sb = { console, URL }; vm.createContext(sb);
vm.runInContext(fs.readFileSync(path.join(__dirname, '../shared/core.js'), 'utf8') + '\n;this.C={buildAdaptiveSceneWritePrompt,countWords,normalizeComponent,SCENE_SYSTEM_PROMPT:(typeof SCENE_SYSTEM_PROMPT!=="undefined"?SCENE_SYSTEM_PROMPT:"")};', sb);
const C = sb.C;
const REQUESTS_PLAN = A.chapters * A.scenes * 2;
const redact = s => String(s || '').split(KEY || '\u0000').join('[KEY]');
const OUTLINE = [['Vụ mất hồ sơ', 'Lan phát hiện hồ sơ dự án biến mất khỏi tủ.'], ['Dấu vết ở kho', 'Lan lần theo camera tới kho cũ, gặp người gác kho.'], ['Cái giá của sự thật', 'Lan đối chất với người đứng sau và phải chọn giữa công việc và sự thật.']];
const mkLib = () => { const mk = (id, type, text, tags) => { const c = C.normalizeComponent({ id, name: id, type, source: 'user', sourceId: id, originalContent: text, translatedContent: text, tags }); c.validationStatus = 'PASSED'; c.enabled = true; return c; };
  return { items: [mk('thoai', 'style', 'Đối thoại ngắn, có khoảng lặng; mỗi người một cách nói riêng.', ['dialogue', 'talk']), mk('dieutra', 'rule', 'Manh mối phải được phát hiện qua hành động cụ thể, không kể lể.', ['investigation']), mk('cang', 'theme', 'Giữ căng thẳng bằng chi tiết nhỏ (âm thanh, nhịp thở) thay vì nêu cảm xúc.', ['tension'])] }; };
const sceneOf = (ci, si) => ({ id: 'C' + (ci + 1) + 'S' + (si + 1), title: OUTLINE[ci % 3][0] + ' ' + (si + 1), tags: ['dialogue', 'investigation', 'tension'], targetWords: A.sceneWords, purpose: OUTLINE[ci % 3][1], location: 'Văn phòng công ty', time: 'Buổi chiều', characters: ['Lan', 'Minh'], beats: ['Một bước tiến cụ thể của vụ việc'], mustChange: 'Lan biết thêm một sự thật', handoff: 'Lan mang theo một manh mối mới' });
async function callModel(prompt, sysPrompt) {
  const t0 = Date.now();
  const res = await fetch(A.endpoint, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + KEY }, body: JSON.stringify({ model: A.model, temperature: A.temperature, max_tokens: 4000, messages: [{ role: 'system', content: sysPrompt }, { role: 'user', content: prompt }] }) });
  const ms = Date.now() - t0; let data = null, text = '', err = null;
  try { const raw = await res.text(); data = JSON.parse(raw); text = (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || ''; if (!res.ok) err = 'HTTP ' + res.status + ': ' + redact((data.error && data.error.message) || raw).slice(0, 200); } catch (e) { err = redact(e.message || e).slice(0, 200); }
  return { text, ms, usage: data && data.usage ? { in: data.usage.prompt_tokens, out: data.usage.completion_tokens } : null, finish: data && data.choices && data.choices[0] && data.choices[0].finish_reason || null, error: err, status: res.status };
}
async function main() {
  console.log('LIVE TEST — kế hoạch: ' + A.chapters + ' chương × ' + A.scenes + ' scene × 2 nhánh (OFF/AUTO) = ' + REQUESTS_PLAN + ' request; model=' + (A.model || '(chưa đặt)') + '; endpoint=' + (A.endpoint ? new URL(A.endpoint).origin : '(chưa đặt)'));
  if (REQUESTS_PLAN > A.maxRequests) { console.error('Vượt --max-requests (' + A.maxRequests + '). Dừng, không gọi API.'); process.exit(2); }
  if (!A.confirm) { console.log('DRY-RUN: chưa gọi API. Thêm --confirm-cost và đặt LIVE_TEST_API_KEY để chạy thật (có thể tốn phí).'); return; }
  if (!KEY || !A.endpoint || !A.model) { console.error('Thiếu LIVE_TEST_API_KEY / --endpoint / --model. Dừng.'); process.exit(2); }
  if (!A.allowLocal) { let u; try { u = new URL(A.endpoint); } catch (_) { console.error('Endpoint không hợp lệ.'); process.exit(2); } if (u.protocol !== 'https:') { console.error('Endpoint phải dùng https (trừ --allow-local cho máy chủ giả khi tự kiểm).'); process.exit(2); } }
  const report = { startedAt: new Date().toISOString(), model: A.model, provider: new URL(A.endpoint).hostname, params: { temperature: A.temperature, maxTokens: 4000, sceneWords: A.sceneWords, scenes: A.scenes, chapters: A.chapters }, promptVersion: 'core@' + (fs.existsSync(path.join(__dirname, '../package.json')) ? JSON.parse(fs.readFileSync(path.join(__dirname, '../package.json'), 'utf8')).version : '?'), branches: {} };
  let sent = 0; const system = C.SCENE_SYSTEM_PROMPT || 'Bạn là tiểu thuyết gia tiếng Việt.';
  for (const mode of ['OFF', 'AUTO']) {
    const br = report.branches[mode] = { chapters: [] }; const state = { characters: [], chapters: [], mature: false }; if (mode === 'AUTO') state.componentLibrary = mkLib();
    for (let ci = 0; ci < A.chapters; ci++) {
      const ch = { chapter: ci + 1, target: A.scenes * A.sceneWords, scenes: [], words: 0, errors: [], text: '' }; let tail = '';
      for (let si = 0; si < A.scenes; si++) {
        const scene = sceneOf(ci, si); const prompt = C.buildAdaptiveSceneWritePrompt({ state, scene, chapterNumber: ci + 1, chapterGoal: OUTLINE[ci % 3][1], isOpeningScene: si === 0, isFinalScene: si === A.scenes - 1, previousTail: tail, allowedCast: 'Lan, Minh', style: '' });
        sent++; const r = await callModel(prompt, system);
        const words = C.countWords(r.text || ''); ch.scenes.push({ id: scene.id, words, ms: r.ms, usage: r.usage, finish: r.finish, error: r.error, promptChars: prompt.length, componentInPrompt: /COMPONENT HỖ TRỢ SÁNG TÁC/.test(prompt) });
        if (r.error) ch.errors.push(scene.id + ': ' + r.error); if (r.text) { ch.text += (ch.text ? '\n\n' : '') + r.text; tail = r.text.slice(-2400); ch.words += words; }
      }
      br.chapters.push(ch); console.log(mode + ' chương ' + (ci + 1) + ': ' + ch.words + '/' + ch.target + ' từ, lỗi ' + ch.errors.length);
    }
  }
  report.requests = sent; report.finishedAt = new Date().toISOString();
  const tot = m => report.branches[m].chapters.flatMap(c => c.scenes); const sum = (a, f) => a.reduce((x, y) => x + (f(y) || 0), 0), allU = a => a.every(s => s.usage);
  report.summary = {}; for (const m of ['OFF', 'AUTO']) { const sc = tot(m); const hasU = allU(sc); report.summary[m] = { words: sum(report.branches[m].chapters, c => c.words), requests: sc.length, errors: sum(sc, s => (s.error ? 1 : 0)), msTotal: sum(sc, s => s.ms), tokensIn: hasU ? sum(sc, s => s.usage.in) : null, tokensOut: hasU ? sum(sc, s => s.usage.out) : null, cost: (hasU && isFinite(A.pricePerMIn) && isFinite(A.pricePerMOut)) ? (sum(sc, s => s.usage.in) * A.pricePerMIn + sum(sc, s => s.usage.out) * A.pricePerMOut) / 1e6 : null, note: hasU ? '' : 'provider không trả đủ usage → không ghi token/chi phí' }; }
  fs.mkdirSync(path.dirname(path.resolve(String(A.out) + '.json')), { recursive: true });
  fs.writeFileSync(String(A.out) + '.json', JSON.stringify(report, null, 2));
  const md = ['# LIVE TEST REPORT', '', 'Model: ' + report.model + ' · Provider: ' + report.provider + ' · Prompt: ' + report.promptVersion, 'Thông số: ' + JSON.stringify(report.params), '', ...['OFF', 'AUTO'].flatMap(m => ['## Components ' + m, ...report.branches[m].chapters.map(c => '- Chương ' + c.chapter + ': ' + c.words + '/' + c.target + ' từ' + (c.errors.length ? ' · lỗi: ' + c.errors.join('; ') : '')), 'Tổng: ' + JSON.stringify(report.summary[m]), '']), '(Số từ là số THỰC TẾ; không điều chỉnh ngưỡng. Chấm chất lượng văn: gửi file .json/.md này để đánh giá theo rubric.)'];
  fs.writeFileSync(String(A.out) + '.md', md.join('\n')); fs.writeFileSync(String(A.out) + '.texts.md', ['OFF', 'AUTO'].map(m => report.branches[m].chapters.map(c => '# ' + m + ' — Chương ' + c.chapter + '\n\n' + c.text).join('\n\n')).join('\n\n'));
  console.log('Đã ghi ' + A.out + '.json / .md / .texts.md (không chứa API key).');
}
main().catch(e => { console.error('Lỗi:', redact(e && e.message || e)); process.exit(1); });
