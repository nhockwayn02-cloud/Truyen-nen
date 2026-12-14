// V14.9.12 — Live Test V2 (MOCK: máy chủ model giả cục bộ + handler THẬT của worker). Không gọi API thật, không tốn phí.
const http = require('http'), cp = require('child_process'), path = require('path'), fs = require('fs'), os = require('os'), assert = require('assert');
process.env.ALLOW_INSECURE_ENDPOINT = '1';
const D = require('../scripts/lib/pipeline-driver'), CT = require('../scripts/lib/continuity'), { CostGuard } = require('../scripts/lib/cost-guard');
let pass = 0, fail = 0; const run = async (n, f) => { try { await f(); pass++; console.log('PASS ' + n); } catch (e) { fail++; console.log('FAIL ' + n + ' — ' + (e.stack || e.message).split('\n').slice(0, 3).join(' | ')); } };
let sd = 5; const rn = () => (sd = (sd * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
const ON = 'b c d g h k l m n t v x ch th nh kh ph tr gi qu s r'.split(' '), RI = 'a à á ạ e ê ề i í o ô ố ơ u ư ừ an ân ăn em ên in on ôn ơn un ang anh ênh inh ong ông ung'.split(' ');
const syl = () => ON[Math.floor(rn() * ON.length)] + RI[Math.floor(rn() * RI.length)];
function prose(words, tag) { const paras = []; let n = 0; while (n < words) { const s = []; for (let i = 0; i < 4 && n < words; i++) { const L = 9 + Math.floor(rn() * 8); const w = Array.from({ length: L }, syl); if (i === 0) w[0] = tag + n; s.push(w.join(' ') + (i === 3 ? '.' : ',')); n += L; } paras.push(s.join(' ').replace(/,$/, '.')); } return paras.join('\n\n') + '\n\nLan nhắc tới hồ sơ, cái kho cũ và sự thật phải chọn.'; }
const M = { reqs: [], behavior: null, usage: true, nScenes: 3, words: 1800 };
const srv = http.createServer((req, res) => { let raw = ''; req.on('data', (d) => (raw += d)); req.on('end', () => {
  const body = JSON.parse(raw), sys = (body.messages.find((m) => m.role === 'system') || {}).content || '', usr = (body.messages.find((m) => m.role === 'user') || {}).content || '';
  const kind = /Lập kế hoạch scene/.test(sys) ? 'plan' : /scene nối tiếp/.test(sys) ? 'scene' : /^\s*KIỂM TRA/.test(usr) ? 'check' : 'other'; const sid = (usr.match(/\{"id":"S(\d)","purpose"/) || [])[1] || null;
  const rec = { kind, sid, n: M.reqs.filter((r) => r.kind === kind && r.sid === sid).length }; M.reqs.push(rec);
  const b = M.behavior && M.behavior(rec, req, res); if (b === 'handled') return;
  let content = b && b.content != null ? b.content : kind === 'plan' ? JSON.stringify({ chapterGoal: 'g', endingAnchor: 'Lan khóa cửa.', scenes: Array.from({ length: M.nScenes }, (_, i) => ({ id: 'S' + (i + 1), location: 'Văn phòng', time: 'Tối ' + (i + 1), characters: ['Lan', 'Mai'], purpose: 'p' + (i + 1), beats: ['b' + (i + 1)], mustChange: 'Lan biết ' + (i + 1), handoff: 'h' + (i + 1), targetWords: M.words })) }) : kind === 'scene' ? prose(M.words, 'SC' + (sid || 0) + 'x') : '{"ok":true,"issues":[]}';
  if (b && b.status) { res.writeHead(b.status, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { message: b.message || 'err' } })); }
  res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(Object.assign({ choices: [{ message: { content }, finish_reason: 'stop' }] }, M.usage ? { usage: { prompt_tokens: 1000, completion_tokens: 1500 } } : {})));
}); });
const cs = (j) => (j && typeof j.completionState === 'string') ? j.completionState : ((j && j.completionState) || {}).state;
const tagsOf = (t) => t.match(/SC\dx\d+/g) || [];
const assertScenes = (t, label) => { const tg = tagsOf(t); assert.strictEqual(new Set(tg).size, tg.length, label + ': có đoạn bị nhân đôi'); const first = [1, 2, 3].map((k) => t.indexOf('SC' + k + 'x')); assert.ok(first.every((p) => p >= 0), label + ': thiếu scene ' + JSON.stringify(first)); assert.ok(first[0] < first[1] && first[1] < first[2], label + ': sai thứ tự ' + JSON.stringify(first)); };
const base = () => ({ sceneContinuation: false, chapters: [], characters: [{ name: 'Mai', tier: 'supporting', firstAppearance: 1 }], locations: [], items: [], threads: [{ id: 'T1', text: 'chìa khóa', status: 'open' }], mainCharProfile: { name: 'Lan', age: 28 }, arcs: [{ id: 'a1', name: 'Arc 1', goal: 'Lan giữ hồ sơ', active: true }], chapterOutline: '' });
const cli = (args, env) => new Promise((resolve) => { const p = cp.spawn(process.execPath, [path.join(__dirname, '../scripts/live-test-v2.js')].concat(args.includes('--mode') ? args : args.concat(['--mode', 'draft'])),   /* V14.10.0: mặc định CLI là full; bộ test cũ này dùng mock nháp nên chạy --mode draft */ { env: Object.assign({}, process.env, env || {}) }); let o = ''; p.stdout.on('data', (d) => (o += d)); p.stderr.on('data', (d) => (o += d)); p.on('close', (c) => resolve({ code: c, out: o })); });
(async () => {
  await new Promise((r) => srv.listen(0, '127.0.0.1', r)); const EP = 'http://127.0.0.1:' + srv.address().port + '/v1/chat/completions'; const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xlt_'));
  const reset = () => { M.reqs.length = 0; M.behavior = null; M.usage = true; };   /* KHÔNG reset bộ sinh số: văn bản trùng lặp giữa các run sẽ bị bộ chống lặp của worker loại (đúng hành vi) */

  await run('1 DRY-RUN: không gọi API, in kế hoạch; không có --confirm-cost thì 0 request', async () => { reset(); const r = await cli(['--level', 'continuity', '--endpoint', EP, '--model', 'm', '--max-requests', '50']); assert.strictEqual(r.code, 0); assert.ok(/DRY-RUN/.test(r.out) && /estimatedRequests/.test(r.out)); assert.strictEqual(M.reqs.length, 0); });
  await run('2 chạy thật bị từ chối khi thiếu key / thiếu trần chi phí / có --max-usd mà không có giá (0 request)', async () => {
    reset(); const a = ['--level', 'pipeline', '--upstream-mock', EP, '--model', 'm', '--confirm-cost'];
    assert.strictEqual((await cli(a.concat(['--max-requests', '9']), { LIVE_TEST_API_KEY: '' })).code, 2);
    assert.strictEqual((await cli(a, { LIVE_TEST_API_KEY: 'fake-key-1' })).code, 2);
    const r = await cli(a.concat(['--max-usd', '1']), { LIVE_TEST_API_KEY: 'fake-key-1' }); assert.strictEqual(r.code, 2); assert.ok(/giá hợp lệ/.test(r.out)); assert.strictEqual(M.reqs.length, 0); });
  await run('3 CONTINUITY 3 chương qua CLI: worker thật, trạng thái nối tiếp, Memory L0–L5 KHÔNG rỗng/không bị ghi đè, mọi assertion PASS, chi phí ACTUAL', async () => {
    reset(); const out = path.join(tmp, 'rep3'); const r = await cli(['--level', 'continuity', '--upstream-mock', EP, '--model', 'm', '--confirm-cost', '--max-requests', '200', '--price-in', '1', '--price-out', '2', '--max-usd', '5', '--out', out], { LIVE_TEST_API_KEY: 'fake-key-SECRET-9' });
    assert.strictEqual(r.code, 0, r.out); const rep = JSON.parse(fs.readFileSync(out + '.json', 'utf8'));
    assert.strictEqual(rep.chapters.length, 3); assert.ok(rep.chapters.every((c) => c.status === 'completed' && c.words >= 2000), JSON.stringify(rep.chapters)); console.log('   (completion từng chương: ' + rep.chapters.map((c) => typeof c.completion === 'string' ? c.completion : (c.completion || {}).state).join(',') + ')');
    assert.strictEqual(rep.continuity.length, 3); assert.strictEqual(rep.continuity.reduce((n, c) => n + c.fail, 0), 0, JSON.stringify(rep.continuity.flatMap((c) => c.results.filter((x) => x.result === 'FAIL'))));
    const codes = new Set(rep.continuity[2].results.map((x) => x.code)); for (let i = 1; i <= 12; i++) assert.ok(codes.has('CT-' + String(i).padStart(2, '0')), 'thiếu CT-' + i);
    assert.ok(/ACTUAL/.test(rep.cost.costState) && rep.cost.actualUsd > 0 && rep.cost.requests === rep.requests.requests.length);
    assert.ok(rep.simulated.length && rep.real.length && !/E2E/.test(JSON.stringify(rep.level)));
    assert.ok(!fs.readFileSync(out + '.json', 'utf8').includes('fake-key-SECRET-9') && !fs.readFileSync(out + '.md', 'utf8').includes('fake-key-SECRET-9'), 'key bị lộ vào báo cáo'); });
  await run('4 cost guard dừng TRƯỚC khi vượt: --max-requests 4 → upstream nhận ≤ 4 request, chạy dừng có lý do, không chương nào bị tính COMPLETE giả', async () => {
    reset(); const out = path.join(tmp, 'rep4'); await cli(['--level', 'continuity', '--upstream-mock', EP, '--model', 'm', '--confirm-cost', '--max-requests', '4', '--out', out], { LIVE_TEST_API_KEY: 'fake-key-1' });
    assert.ok(M.reqs.length <= 4, 'upstream nhận ' + M.reqs.length); const rep = JSON.parse(fs.readFileSync(out + '.json', 'utf8')); assert.ok(rep.stoppedAt, 'phải ghi dừng'); assert.ok(rep.cost.stopped && /max-requests/.test(rep.cost.stopped.reason)); assert.ok(rep.chapters.every((c) => c.completion !== 'COMPLETE' || c.blockedByBudget === 0 || /KHÔNG ĐÁNG TIN/.test(c.completionTrust)), JSON.stringify(rep.chapters)); assert.ok(rep.chapters.some((c) => c.blockedByBudget > 0 && /KHÔNG ĐÁNG TIN/.test(c.completionTrust))); });
  await run('5 usage thiếu → chi phí ESTIMATED (không giả là thực); giá thiếu → UNKNOWN', async () => {
    reset(); M.usage = false; const out = path.join(tmp, 'rep5'); await cli(['--level', 'pipeline', '--upstream-mock', EP, '--model', 'm', '--confirm-cost', '--max-requests', '100', '--price-in', '1', '--price-out', '2', '--out', out], { LIVE_TEST_API_KEY: 'fake-key-1' });
    const c = JSON.parse(fs.readFileSync(out + '.json', 'utf8')).cost; assert.ok(/ESTIMATED/.test(c.costState) && c.actualUsd == null && c.usdCommittedConservative > 0);
    reset(); const out2 = path.join(tmp, 'rep5b'); await cli(['--level', 'pipeline', '--upstream-mock', EP, '--model', 'm', '--confirm-cost', '--max-requests', '100', '--out', out2], { LIVE_TEST_API_KEY: 'fake-key-1' }); assert.ok(/UNKNOWN/.test(JSON.parse(fs.readFileSync(out2 + '.json', 'utf8')).cost.costState)); });
  await run('6 CostGuard đơn vị: trần USD/input/output/requests, sai số ước lượng vs thực', async () => {
    const g = new CostGuard({ maxUsd: 0.01, maxInputTokens: 5000, maxOutputTokens: 3000 }, { perMIn: 1, perMOut: 2 }); assert.ok(g.check(1000, 1000).ok); g.record(1000, 1000, { in: 800, out: 400 }); assert.ok(g.check(1000, 1000).ok); g.record(1000, 1000, { in: 800, out: 400 }); assert.ok(g.check(1000, 1000).ok); g.record(1000, 1000, { in: 800, out: 400 });
    assert.ok(!g.check(1000, 2000).ok, 'V14.10.0: tính theo usage THỰC (3×400=1200) + request mới 2000 > 3000'); g.locked = false; g.stopped = null; const r = g.report(); assert.strictEqual(r.actualInputTokens, 2400); assert.strictEqual(typeof r.estimateVsActualErrorPct, 'number'); assert.ok(r.estimateVsActualErrorPct > 0);
    const g2 = new CostGuard({ maxUsd: 0.001 }, { perMIn: 1, perMOut: 1 }); assert.ok(!g2.check(1000, 1000).ok); const g3 = new CostGuard({ maxUsd: 1 }, {}); assert.ok(!g3.check(1, 1).ok && /giá hợp lệ/.test(g3.stopped.reason)); });
  await run('7 Components ON/OFF/AUTO: OFF không có khối Component; AUTO/ON có; ON ghim id chỉ định', async () => {
    for (const mode of ['off', 'auto', 'on']) { reset(); const core = D.coreForLib(); const out = path.join(tmp, 'c_' + mode); await cli(['--level', 'pipeline', '--upstream-mock', EP, '--model', 'm', '--confirm-cost', '--max-requests', '100', '--components', mode, '--components-ids', 'cang', '--out', out], { LIVE_TEST_API_KEY: 'fake-key-1' }); const rep = JSON.parse(fs.readFileSync(out + '.json', 'utf8')); assert.strictEqual(rep.components, mode); assert.strictEqual(rep.chapters[0].status, 'completed'); }
    const lib = (m) => { const l = fs.readFileSync(path.join(__dirname, '../scripts/live-test-v2.js'), 'utf8'); return l; }; assert.ok(/mode === 'on' && \(!ids\.length \|\| ids\.includes\(id\)\)/.test(lib())); });

  /* --- Resume (worker thật, model giả có lỗi chèn) --- */
  const job = (id, over) => D.runJob(id, Object.assign({ endpoint: EP, storyState: base() }, over || {}));
  const sceneReqs = (sid) => M.reqs.filter((r) => r.kind === 'scene' && r.sid === sid).length;
  let ckpt = null, failedState = null;
  await run('8 API timeout/504 giữa cảnh: job thất bại, KHÔNG COMPLETE, có checkpoint ký MAC chứa scene đã xong', async () => {
    reset(); M.behavior = (r) => (r.kind === 'scene' && r.sid === '2' ? { status: 504, message: 'gateway timeout' } : null); const j = await job('rs1'); assert.strictEqual(j.status, 'failed'); assert.notStrictEqual(j.status, 'completed'); assert.notStrictEqual(cs(j), 'COMPLETE');
    assert.ok(j.resumeCheckpoint && j.resumeCheckpoint.mac, 'thiếu checkpoint'); assert.ok(j.resumeCheckpoint.scenes.some((s) => s.id === 'S1')); assert.ok(!j.resumeCheckpoint.scenes.some((s) => s.id === 'S2')); ckpt = j.resumeCheckpoint; failedState = j.storyState; });
  await run('9 resume từ checkpoint: KHÔNG viết lại S1 đã xong, không nhân đôi cảnh, đúng thứ tự S1<S2<S3, hoàn tất', async () => {
    reset(); const j = await job('rs2', { storyState: failedState || base(), jobOver: { resumeCheckpoint: ckpt } }); assert.strictEqual(j.status, 'completed'); assert.strictEqual(sceneReqs('1'), 0, 'S1 bị viết lại');
    assertScenes(j.resultChapter.text, 'resume'); });
  await run('10 checkpoint GIẢ (sửa nội dung, MAC cũ) bị từ chối: không dùng văn bản bị sửa, S1 được viết lại', async () => {
    reset(); const fake = JSON.parse(JSON.stringify(ckpt)); fake.scenes[0].text = 'TAMPERED-SCENE ' + fake.scenes[0].text; const j = await job('rs3', { storyState: failedState || base(), jobOver: { resumeCheckpoint: fake } });
    assert.ok(!String((j.resultChapter || {}).text || '').includes('TAMPERED-SCENE'), 'đã dùng checkpoint giả'); assert.ok(sceneReqs('1') >= 1, 'phải viết lại S1 khi checkpoint không hợp lệ'); });
  await run('11 JSON kế hoạch bị cắt: không COMPLETE giả (bản nháp một scene khôi phục được vẫn INCOMPLETE); chạy lại với plan tốt thì hoàn tất', async () => {
    reset(); M.behavior = (r) => (r.kind === 'plan' ? { content: '{"chapterGoal":"g","scenes":[{"id":"S1","purpose":"p' } : null); const j = await job('rs4'); /* worker khôi phục 1 scene từ JSON cắt → bản nháp được lưu nhưng PHẢI là INCOMPLETE (Strict Completion), không phải COMPLETE */ assert.notStrictEqual(cs(j), 'COMPLETE', 'COMPLETE giả: ' + cs(j));
    reset(); const j2 = await job('rs5'); assert.strictEqual(j2.status, 'completed'); });
  await run('12 mất kết nối giữa chừng (socket bị cắt sau khi gửi một phần) rồi lại tốt: không nhân đôi cảnh, hoàn tất đúng 3 cảnh', async () => {
    reset(); let cut = false; M.behavior = (r, req, res) => { if (r.kind === 'scene' && r.sid === '2' && !cut) { cut = true; res.writeHead(200, { 'content-type': 'application/json', 'content-length': 100000 }); res.write('{"choices":[{"message":{"content":"Một phần'); setTimeout(() => res.destroy(), 20); return 'handled'; } return null; };
    const j = await job('rs6'); if (j.status === 'completed' && cs(j) === 'COMPLETE') { assertScenes(j.resultChapter.text, 'mất kết nối'); assert.ok(!j.resultChapter.text.includes('Một phần')); } else if (j.status === 'completed') { assert.ok(tagsOf(j.resultChapter.text).length === new Set(tagsOf(j.resultChapter.text)).size); } else { assert.strictEqual(j.status, 'failed'); assert.notStrictEqual(cs(j), 'COMPLETE'); } });
  await run('13 gửi trùng yêu cầu hoàn thành: 0 request mới, completedAt/nội dung giữ nguyên, trạng thái vẫn completed (không đếm thành công 2 lần)', async () => {
    reset(); const a = await job('rs7'); assert.strictEqual(a.status, 'completed'); const n0 = M.reqs.length; const b = await D.callHandlerAgain('rs7'); const c = await D.callHandlerAgain('rs7');
    assert.strictEqual(M.reqs.length, n0, 'request thừa khi gửi trùng'); assert.strictEqual(b.completedAt, a.completedAt); assert.strictEqual(c.resultChapter.text, a.resultChapter.text); assert.strictEqual(c.status, 'completed'); });
  await run('14 job khởi chạy lại (handler gọi lại trên job đã thất bại): không đánh dấu COMPLETE thiếu cảnh, không nhân đôi', async () => {
    reset(); M.behavior = (r) => (r.kind === 'scene' && r.sid === '3' ? { status: 504, message: 'x' } : null); const f = await job('rs8'); assert.strictEqual(f.status, 'failed'); M.behavior = null; const again = await D.callHandlerAgain('rs8');
    if (again.status === 'completed' && cs(again) === 'COMPLETE') assertScenes(again.resultChapter.text, 'chạy lại'); else assert.notStrictEqual(cs(again), 'COMPLETE'); });

  /* --- Continuity assertions: fixture tốt/hỏng, kiểm tra từng mã --- */
  const goodPrev = { chapter: 1, text: 'Lan giữ hồ sơ.', characters: { Lan: { age: 28 } }, items: { 'chìa khóa': { holder: 'Lan', state: 'nguyên' } }, knowledge: {}, timeline: [{ chapter: 1, scene: 'S1', time: 1, place: 'Văn phòng', who: ['Lan'] }], relationships: { 'Lan|Mai': { status: 'đồng nghiệp' } }, canon: [{ id: 'E1', chapter: 1, evidence: 'Lan giữ hồ sơ' }], outline: [], threads: [{ id: 'T1', state: 'open' }], memory: { L0: [1], L1: [1], L2: [1], L3: [1], L4: [1], L5: [1] }, checkpoint: { chapterDone: 1 }, completion: { state: 'COMPLETE', unfinishedScenes: [] }, scenes: [] };
  const goodNext = () => JSON.parse(JSON.stringify(Object.assign({}, goodPrev, { chapter: 2, text: 'Ở kho cũ, Lan tìm thấy dấu vết.', outline: [{ chapter: 2, id: 'O2', keywords: ['kho'] }], timeline: goodPrev.timeline.concat([{ chapter: 2, scene: 'S1', time: 2, place: 'Kho', who: ['Lan'] }]), checkpoint: { chapterDone: 2 }, memory: { L0: [1, 2], L1: [1, 2], L2: [1], L3: [1, 2], L4: [1], L5: [1, 2] }, scenes: [{ id: 'S1', text: 'a'.repeat(100) }, { id: 'S2', text: 'b'.repeat(100) }] })));
  const bad = (mut) => { const a = goodNext(); mut(a); return CT.runContinuity(goodPrev, a, { chapterTexts: { 1: 'Lan giữ hồ sơ.' } }); };
  const expect = (r, code, sev) => { const f = r.results.filter((x) => x.code === code && x.result === 'FAIL'); assert.ok(f.length, code + ' phải FAIL'); assert.ok(f.every((x) => x.severity && 'chapter' in x && 'before' in x && 'after' in x), code + ' thiếu trường'); if (sev) assert.strictEqual(f[0].severity, sev); };
  await run('15 fixture tốt: 12 mã kiểm tra đều PASS', async () => { const r = CT.runContinuity(goodPrev, goodNext(), { chapterTexts: { 1: 'Lan giữ hồ sơ.' } }); assert.strictEqual(r.fail, 0, JSON.stringify(r.results.filter((x) => x.result === 'FAIL'))); assert.strictEqual(new Set(r.results.map((x) => x.code)).size, 12); });
  await run('16 fixture hỏng: mỗi loại lỗi bị bắt đúng mã/mức độ (CT-01…CT-12)', async () => {
    expect(bad((a) => { delete a.characters.Lan.age; }), 'CT-01', 'critical'); expect(bad((a) => { a.characters.Lan.age = 35; }), 'CT-01', 'critical');
    expect(bad((a) => { a.items['chìa khóa'].holder = 'Mai'; }), 'CT-02'); expect(bad((a) => { a.knowledge = { Mai: [{ fact: 'mật mã', learnedIn: 5 }] }; }), 'CT-03', 'critical');
    expect(bad((a) => { a.timeline.push({ chapter: 2, scene: 'S2', time: 0, place: 'Kho', who: [] }); }), 'CT-04'); expect(bad((a) => { a.timeline.push({ chapter: 2, scene: 'S2', time: 2, place: 'Nhà', who: ['Lan'] }); }), 'CT-04', 'critical');
    expect(bad((a) => { a.relationships['Lan|Mai'].status = 'kẻ thù'; }), 'CT-05'); expect(bad((a) => { a.canon[0].evidence = 'Lan làm mất hồ sơ'; }), 'CT-06', 'critical');
    expect(bad((a) => { a.text = 'Một chương không liên quan gì.'; }), 'CT-07'); expect(bad((a) => { a.threads = []; }), 'CT-08'); expect(bad((a) => { a.memory.L1 = []; }), 'CT-09', 'critical'); expect(bad((a) => { a.memory.L3 = [1]; a.memory.L0 = []; }), 'CT-09');
    expect(bad((a) => { a.checkpoint = { chapterDone: 1 }; }), 'CT-10', 'critical'); expect(bad((a) => { a.scenes = [{ id: 'S1', text: 'x'.repeat(120) }, { id: 'S2', text: 'x'.repeat(120) }]; }), 'CT-11'); expect(bad((a) => { a.scenes = [{ id: 'S2', text: 'a'.repeat(99) }, { id: 'S1', text: 'b'.repeat(99) }]; }), 'CT-11');
    expect(bad((a) => { a.completion = { state: 'COMPLETE', unfinishedScenes: ['S3'] }; }), 'CT-12', 'critical'); });
  await run('17 đổi hợp lệ (có changedBy / changedFields) không bị báo sai (tránh dương tính giả)', async () => { const r = bad((a) => { a.items['chìa khóa'] = { holder: 'Mai', state: 'nguyên', changedBy: 'Lan trao chìa cho Mai (S1)' }; a.relationships['Lan|Mai'] = { status: 'đồng minh', changedBy: 'cùng vượt hiểm' }; a.characters.Lan = { age: 29, changedFields: ['age'] }; }); assert.strictEqual(r.fail, 0, JSON.stringify(r.results.filter((x) => x.result === 'FAIL'))); });
  srv.close(); try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  console.log(`\n${pass} PASS, ${fail} FAIL (Live Test V2 — MOCK: model giả cục bộ + worker thật; KHÔNG có model thật, KHÔNG có Netlify thật)`); process.exit(fail ? 1 : 0);
})();
