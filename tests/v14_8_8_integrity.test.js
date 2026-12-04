// V14.8.8 INTEGRITY: (A) chấp nhận thủ công bắt buộc acceptedTextHash khớp; (B) worker tự xác minh checkpoint (HMAC server + tính lại chữ ký từ storyState);
// (C) scene bắt buộc thiếu nghiêm trọng chặn COMPLETE. Tất cả là MOCK — không gọi model thật.
const fs = require('fs'), vm = require('vm'), path = require('path'), assert = require('assert'), crypto = require('crypto');
const root = path.join(__dirname, '..'); const rd = f => fs.readFileSync(path.join(root, f), 'utf8');
const h = require('./qa/worker_harness.js');
const core = rd('shared/core.js');
function load(txt) { const ctx = { console, Date, Math, JSON }; vm.createContext(ctx); vm.runInContext(txt + '\n;this.__t={decideChapterCompletion,canPromoteToCanon,reevaluateChapterCompletion,chapterCanonBlockReason,applyManualAcceptance,invalidateStaleAcceptance,chapterTextHash,chapterResumeSig,chapterResumeSigParts,verifyResumeForJob,checkpointMacPayload,classifySceneShortfall,buildSceneLedger,SCENE_SHORT_POLICY,countWords};', ctx); return ctx.__t; }
const T = load(core);
const mirror = f => { const t = rd(f); const a = t.indexOf('<<SHARED-CORE:BEGIN>>'); return t.slice(t.indexOf('\n', a), t.indexOf('<<SHARED-CORE:END>>')); };
const CL = load(mirror('app/client.js')), WK = load(mirror('netlify/functions/write-chapter-background.js'));
let pass = 0, fail = 0; const t = async (n, f) => { try { await f(); console.log('PASS ' + n); pass++; } catch (e) { console.error('FAIL ' + n + ' - ' + e.message); fail++; process.exitCode = 1; } };
const words = n => Array.from({ length: n }, (_, i) => 'từ' + (i % 50)).join(' ') + '.';
const clone = o => JSON.parse(JSON.stringify(o));
const inc = (text, comp) => ({ text, status: 'INCOMPLETE', completion: Object.assign({ state: 'INCOMPLETE', reasons: ['thiếu sự kiện Outline'] }, comp || {}) });
const midEdit = txt => { const p = Math.floor(txt.length / 2); return txt.slice(0, p) + (txt[p] === 'x' ? 'y' : 'x') + txt.slice(p + 1); };
(async () => {
// =================== Nhóm A — Accepted Text Hash ===================
await t('1. userAccepted=true nhưng KHÔNG có acceptedTextHash -> BLOCK', () => { const ch = inc(words(500), { userAccepted: true }); assert.ok(/chưa có dấu nội dung/.test(T.chapterCanonBlockReason(ch))); });
await t('2. acceptedTextHash rỗng -> BLOCK', () => { ['', null, undefined, 0].forEach(v => assert.ok(T.chapterCanonBlockReason(inc(words(500), { userAccepted: true, acceptedTextHash: v })), String(v))); });
await t('3. acceptedTextHash sai định dạng -> BLOCK (kể cả chuỗi "đúng" nhưng không sha256:<64hex>)', () => {
  const txt = words(500), good = T.chapterTextHash(txt);
  ['abc', 'sha256:xyz', good.toUpperCase(), good.replace('sha256:', ''), good.slice(0, -1), good + '0', 'sha256:' + 'g'.repeat(64), 123, {}].forEach(v => assert.ok(T.chapterCanonBlockReason(inc(txt, { userAccepted: true, acceptedTextHash: v })), JSON.stringify(v)));
});
await t('4. acceptedTextHash khớp nội dung hiện tại -> cho phép theo chính sách chấp nhận thủ công', () => {
  const ch = inc(words(500)); ch.completion = T.applyManualAcceptance(ch, 1700000000000); assert.strictEqual(T.chapterCanonBlockReason(ch), ''); assert.ok(/^sha256:[0-9a-f]{64}$/.test(ch.completion.acceptedTextHash));
});
await t('5. sửa MỘT ký tự sau khi duyệt -> BLOCK', () => { const ch = inc(words(500)); ch.completion = T.applyManualAcceptance(ch, 1); ch.text += ' .'; assert.ok(/sửa sau khi bạn chấp nhận/.test(T.chapterCanonBlockReason(ch))); const c2 = inc(words(500)); c2.completion = T.applyManualAcceptance(c2, 1); c2.text = 'X' + c2.text.slice(1); assert.ok(T.chapterCanonBlockReason(c2)); });
await t('6. sửa giữa chương, GIỮ NGUYÊN độ dài -> BLOCK', () => { const ch = inc(words(2000)); ch.completion = T.applyManualAcceptance(ch, 1); const len = ch.text.length; ch.text = midEdit(ch.text); assert.strictEqual(ch.text.length, len); assert.ok(T.chapterCanonBlockReason(ch)); });
await t('7. dữ liệu cũ (V14.8.6: userAccepted không hash) -> chưa xác minh: bị vô hiệu hóa, yêu cầu duyệt lại; KHÔNG tự tạo hash/COMPLETE/xóa INCOMPLETE; nội dung không đổi', () => {
  const ch = inc(words(500), { userAccepted: true, checkedAt: 5 }); const before = JSON.stringify(ch); assert.ok(T.chapterCanonBlockReason(ch));
  const inv = T.invalidateStaleAcceptance(ch, 99); assert.ok(inv); assert.strictEqual(JSON.stringify(ch), before, 'hàm thuần, không sửa chương');
  assert.strictEqual(inv.userAccepted, false); assert.ok(inv.acceptanceInvalidated && inv.acceptanceInvalidated.reason); assert.strictEqual(inv.state, 'INCOMPLETE'); assert.ok(!inv.acceptedTextHash, 'không tự tạo hash'); assert.ok(inv.history.some(x => x.event === 'acceptance_invalidated'));
  const after = Object.assign({}, ch, { completion: inv }); assert.ok(T.chapterCanonBlockReason(after), 'vẫn chặn sau khi vô hiệu hóa');
  assert.strictEqual(T.invalidateStaleAcceptance(inc(words(10)), 1), null, 'chưa từng chấp nhận -> không đổi gì');
});
await t('7b. sửa sau khi duyệt -> acceptance vô hiệu hóa, hash cũ chuyển sang lastAcceptedTextHash, hash hiện hành không còn', () => {
  const ch = inc(words(500)); ch.completion = T.applyManualAcceptance(ch, 1); const old = ch.completion.acceptedTextHash; ch.text = midEdit(ch.text);
  const inv = T.invalidateStaleAcceptance(ch, 2); assert.strictEqual(inv.userAccepted, false); assert.strictEqual(inv.lastAcceptedTextHash, old); assert.ok(!inv.acceptedTextHash);
});
await t('8. chấp nhận thủ công KHÔNG biến INCOMPLETE thành COMPLETE, không canonEligible', () => {
  const ch = inc(words(500)); ch.completion = T.applyManualAcceptance(ch, 1); assert.strictEqual(ch.completion.state, 'INCOMPLETE'); assert.ok(!T.canPromoteToCanon(ch.completion)); assert.strictEqual(ch.completion.acceptedBy, 'user');
  assert.strictEqual(T.reevaluateChapterCompletion(ch, { minAccept: 100 }).state, 'INCOMPLETE');
});
await t('9a. client: xtaEnsureChapterAcceptable vô hiệu hóa chấp nhận cũ rồi hỏi lại; không Canon bằng nội dung chưa xác minh', async () => {
  const cl = rd('app/client.js'); const a = cl.indexOf('async function xtaEnsureChapterAcceptable'), b = cl.indexOf('async function runCanonPostProcess'); const fn = cl.slice(a, b);
  const run = (answer) => { const ctx = { prompts: 0, window: {}, state: {}, adaptiveChapterWordLimits: () => ({ minAccept: 100 }), persist() {}, showConfirm: async () => { ctx.prompts++; return answer; }, chapterCanonBlockReason: T.chapterCanonBlockReason, reevaluateChapterCompletion: T.reevaluateChapterCompletion, applyManualAcceptance: T.applyManualAcceptance, invalidateStaleAcceptance: T.invalidateStaleAcceptance, Date, console }; vm.createContext(ctx); vm.runInContext(fn + '\n;this.f=xtaEnsureChapterAcceptable;', ctx); return ctx; };
  const legacy = inc(words(500), { userAccepted: true }); const c1 = run(false); assert.strictEqual(await c1.f(legacy), false); assert.strictEqual(c1.prompts, 1, 'phải hỏi lại'); assert.strictEqual(legacy.completion.userAccepted, false);
  const legacy2 = inc(words(500), { userAccepted: true }); const c2 = run(true); assert.strictEqual(await c2.f(legacy2), true); assert.ok(/^sha256:/.test(legacy2.completion.acceptedTextHash)); assert.strictEqual(legacy2.completion.state, 'INCOMPLETE');
  const edited = inc(words(500)); edited.completion = T.applyManualAcceptance(edited, 1); edited.text = midEdit(edited.text); const c3 = run(false); assert.strictEqual(await c3.f(edited), false); assert.strictEqual(c3.prompts, 1);
  const okc = inc(words(500)); okc.completion = T.applyManualAcceptance(okc, 1); const c4 = run(false); assert.strictEqual(await c4.f(okc), true); assert.strictEqual(c4.prompts, 0, 'đã duyệt đúng nội dung -> không hỏi lại');
});
await t('9b. worker postprocess: chấp nhận thiếu/sai/lệch hash bị từ chối, KHÔNG có lời gọi model nào (Canon/Memory không đổi); hash khớp thì qua cổng', async () => {
  const mkJob = ch => ({ status: 'queued', mode: 'postprocess', chapterNumber: 1, storyState: { chapters: [ch], timeline: [], foreshadowing: [], knowledgeLedger: [], memoryEvents: [] } });
  const txt = h.prose(800, 'X'); const base = () => ({ id: 'c1', number: 1, title: 't', text: txt, wordCount: 800, status: 'INCOMPLETE' });
  const cases = { 'thiếu hash': { state: 'INCOMPLETE', userAccepted: true }, 'hash rỗng': { state: 'INCOMPLETE', userAccepted: true, acceptedTextHash: '' }, 'hash sai': { state: 'INCOMPLETE', userAccepted: true, acceptedTextHash: 'sha256:zz' }, 'hash cũ (đã sửa)': { state: 'INCOMPLETE', userAccepted: true, acceptedTextHash: T.chapterTextHash(txt + ' khác') } };
  for (const [name, comp] of Object.entries(cases)) { h.reset(); h.setScript(null); const j = await h.runJob('p-' + name.length + name, mkJob(Object.assign(base(), { completion: comp }))); assert.strictEqual(j.status, 'failed', name + ': ' + j.status); assert.ok(/chưa hoàn tất/.test(String(j.error)), name + ': ' + j.error); assert.strictEqual(h.calls.length, 0, name + ': không được gọi model'); }
  h.reset(); h.setScript(null); const okj = await h.runJob('p-ok', mkJob(Object.assign(base(), { completion: { state: 'INCOMPLETE', userAccepted: true, acceptedTextHash: T.chapterTextHash(txt) } }))); assert.ok(!/chưa hoàn tất/.test(String(okj.error || '')), 'hash khớp phải qua cổng: ' + okj.error);
});
await t('9c. mọi đường vào hậu kỳ/Canon dùng cùng cổng (không đường bypass hash)', () => {
  const cl = rd('app/client.js'), wk = rd('netlify/functions/write-chapter-background.js');
  assert.ok(!/userAccepted\s*===\s*true\s*&&\s*\(!c\.acceptedTextHash/.test(cl + wk + core), 'còn điều kiện cũ cho phép thiếu hash');
  const users = (txt) => (txt.match(/\.userAccepted/g) || []).length; assert.ok(/chapterCanonBlockReason\(chapterObj\)/.test(cl) && /chapterCanonBlockReason\(chapter\)/.test(wk));
  assert.ok(!/userAccepted\s*:\s*true/.test(cl.replace(/\/\*[\s\S]*?\*\//g, '').replace(/function applyManualAcceptance[\s\S]*?\n}\n/, '')), 'client không được tự đặt userAccepted ngoài applyManualAcceptance');
});

// =================== Nhóm B — Worker xác minh checkpoint ===================
h.planScenes = 3; h.sceneWords = 1500;
const PREV = { id: 'c1', number: 1, title: 'Chương 1', text: h.prose(900, 'P'), status: '', wordCount: 900 };
const baseState = () => ({ chapters: [clone(PREV)], chapterOutline: 'Lan theo dõi kho', worldRules: 'Không phép', worldSetting: 'Thành phố mưa', canonVersion: 2, characters: [{ name: 'Mai', tier: 'supporting', firstAppearance: 1 }, { name: 'Người Lạ Hoắc', age: 40 }] });
async function makeCp(id, stOver, jobOver) { h.reset(); h.setScript(rec => (rec.kind === 'scene' && rec.n >= 2 ? { status: 500, message: 'down' } : null)); const j = await h.runJob(id, Object.assign({ status: 'queued', storyState: Object.assign(baseState(), stOver || {}) }, jobOver || {})); assert.ok(j.resumeCheckpoint && j.resumeCheckpoint.scenes.length === 2, 'cần checkpoint 2 scene: ' + j.status + ' ' + j.error); LAST = j; return clone(j.resumeCheckpoint); }
async function resume(id, cp, stOver, jobOver) { h.reset(); h.setScript(null); const j = await h.runJob(id, Object.assign({ status: 'queued', resumeCheckpoint: cp, storyState: Object.assign(baseState(), stOver || {}) }, jobOver || {})); return { j, plans: h.calls.filter(c => c.kind === 'plan').length, scenes: h.calls.filter(c => c.kind === 'scene').length }; }
const TRUST = r => { assert.strictEqual(r.plans, 0, 'phải TIN checkpoint (plan gọi ' + r.plans + '): ' + JSON.stringify(r.j.resumeRejected)); assert.ok(r.scenes >= 1 && r.scenes <= 2, 'scene gọi ' + r.scenes); };
const REJECT = (r, why) => { assert.ok(r.plans >= 1, 'phải TỪ CHỐI checkpoint ' + (why || '')); assert.ok(r.j.resumeRejected && r.j.resumeRejected.reasons.length, 'phải ghi lý do từ chối'); assert.ok(r.j.resultChapter && r.j.resultChapter.text.length > 1000, 'vẫn viết xong theo luồng an toàn'); };
let CP = null, LAST = null;
await t('0. checkpoint do worker tạo có chapter, originJobId, parts sigv=2, mac HMAC 64 hex; chữ ký == chữ ký client tính từ cùng dữ liệu', async () => {
  CP = await makeCp('cp0'); assert.strictEqual(CP.chapter, 2); assert.strictEqual(CP.originJobId, 'cp0'); assert.strictEqual(CP.parts.sigv, 2); assert.ok(/^[0-9a-f]{64}$/.test(CP.mac));
  const used = clone(LAST.storyState); used.modelNsfw = used.modelNsfw || 'NSFW'; /* đúng storyState worker đã dùng (gồm phần mặc định của harness) */ assert.strictEqual(CP.sig, CL.chapterResumeSig(used, 2), 'client và worker phải cùng chữ ký trên CÙNG dữ liệu (để client không bỏ nhầm checkpoint)'); assert.strictEqual(CL.chapterResumeSig(used, 2), WK.chapterResumeSig(used, 2));
});
await t('10. checkpoint hợp lệ, dữ liệu không đổi -> TRUST: không lập plan lại, giữ nguyên chữ scene đã xong', async () => { const r = await resume('t10', clone(CP)); TRUST(r); CP.scenes.forEach(s => assert.ok(r.j.resultChapter.text.includes(s.text.slice(0, 100)))); });
await t('11. đổi nội dung chương trước (giữa chương, giữ độ dài) -> REJECT', async () => { const st = baseState(); st.chapters[0].text = midEdit(st.chapters[0].text); assert.strictEqual(st.chapters[0].text.length, PREV.text.length); REJECT(await resume('t11', clone(CP), { chapters: st.chapters }), 'prev'); });
await t('12. đổi Outline -> REJECT', async () => REJECT(await resume('t12', clone(CP), { chapterOutline: 'Outline khác hẳn' })));
await t('13. đổi World Bible -> REJECT', async () => REJECT(await resume('t13', clone(CP), { worldRules: 'Có phép thuật' })));
await t('14. đổi phiên bản Canon -> REJECT', async () => REJECT(await resume('t14', clone(CP), { canonVersion: 3 })));
await t('15. đổi model/routing (modelNsfw của job, nsfwMode) -> REJECT', async () => { REJECT(await resume('t15a', clone(CP), {}, { modelNsfw: 'OTHER-NSFW' })); REJECT(await resume('t15b', clone(CP), { nsfwMode: 'never' })); });
await t('16. chỉ đổi dữ liệu KHÔNG liên quan (nhân vật không được nhắc) -> giữ checkpoint', async () => { const st = baseState(); st.characters[1].age = 99; TRUST(await resume('t16', clone(CP), { characters: st.characters })); });
await t('16b. đổi hồ sơ nhân vật LIÊN QUAN (nhân vật chính) -> REJECT', async () => REJECT(await resume('t16b', clone(CP), { mainCharProfile: { name: 'Lan', age: 30 } })));
await t('17. resumeParts có sigv=2 nhưng chữ ký không khớp -> REJECT (kể cả khi client gửi resumeSig/resumeParts "khớp" với checkpoint giả)', async () => {
  const forged = clone(CP); forged.sig = 'cpfakefake_1'; REJECT(await resume('t17a', forged, {}, { resumeSig: forged.sig, resumeParts: forged.parts }), 'sig giả');
  const other = clone(CP); other.parts.world = 'deadbeef.1'; REJECT(await resume('t17b', other, {}, { resumeSig: other.sig, resumeParts: other.parts }), 'parts giả');
});
await t('18. resumeSig giả do client gửi kèm: bị BỎ QUA hoàn toàn — không làm checkpoint hỏng được tin, cũng không làm checkpoint hợp lệ bị từ chối oan', async () => {
  const r1 = await resume('t18a', clone(CP), {}, { resumeSig: 'cp_gia_mao', resumeParts: { sigv: 2, chapter: 99 } }); TRUST(r1);
  const stale = await makeCp('t18s', { worldRules: 'Bản cũ' }); const r2 = await resume('t18b', stale, {}, { resumeSig: stale.sig, resumeParts: stale.parts }); REJECT(r2, 'cặp sig/parts client khớp checkpoint cũ nhưng dữ liệu thật đã đổi');
});
await t('18b. checkpoint do client tự dựng/sửa (không có mac server, hoặc mac sai, hoặc sửa chữ scene) -> REJECT', async () => {
  const noMac = clone(CP); delete noMac.mac; REJECT(await resume('t18c', noMac), 'không mac');
  const badMac = clone(CP); badMac.mac = 'a'.repeat(64); REJECT(await resume('t18d', badMac), 'mac sai');
  const tamper = clone(CP); tamper.scenes[0].text = tamper.scenes[0].text + ' CHỮ CHÈN THÊM từ client.'; REJECT(await resume('t18e', tamper), 'sửa scene');
  const sceneSwap = clone(CP); sceneSwap.scenes.reverse(); REJECT(await resume('t18f', sceneSwap), 'đảo scene');
});
await t('19. Chapter ID không khớp -> REJECT (cp của chương khác dù mọi thứ còn lại giống)', async () => {
  const other = clone(CP); other.chapter = 5; other.parts.chapter = 5; REJECT(await resume('t19a', other), 'cp.chapter');
  const st3 = baseState(); st3.chapters.push({ id: 'c2', number: 2, title: 'c2', text: h.prose(300, 'Q'), status: '' }); REJECT(await resume('t19b', clone(CP), { chapters: st3.chapters }), 'job đang viết chương 3');
});
await t('19b. checkpoint ký bằng khóa server KHÁC (JOB_SECRET đổi / client không có khóa) -> REJECT', async () => { const saved = process.env.JOB_SECRET; process.env.JOB_SECRET = 'khoa-khac'; try { REJECT(await resume('t19c', clone(CP)), 'khóa khác'); } finally { process.env.JOB_SECRET = saved; } });
await t('19c. server không có JOB_SECRET -> không thể xác thực -> REJECT có log lý do (không tin mặc định)', async () => { const saved = process.env.JOB_SECRET; const s2 = process.env.NETLIFY_JOB_SECRET, s3 = process.env.NETLIFY_API_TOKEN; delete process.env.JOB_SECRET; delete process.env.NETLIFY_JOB_SECRET; delete process.env.NETLIFY_API_TOKEN; try { const r = await resume('t19d', clone(CP)); REJECT(r); assert.ok(/JOB_SECRET/.test(r.j.resumeRejected.reasons.join())); } finally { process.env.JOB_SECRET = saved; if (s2) process.env.NETLIFY_JOB_SECRET = s2; if (s3) process.env.NETLIFY_API_TOKEN = s3; } });
await t('20. checkpoint cũ không hỗ trợ (V14.8.3–14.8.7: không sigv/mac, sig kiểu cũ) -> xử lý an toàn: từ chối, viết lại theo luồng an toàn, KHÔNG ghi đè/mất chương lưu sẵn', async () => {
  const legacy = clone(CP); delete legacy.mac; delete legacy.chapter; delete legacy.originJobId; legacy.sig = 'cpabc123_1f'; legacy.parts = { chapter: 2, prev: 'abc.12' };
  const st = baseState(); const prevBefore = JSON.stringify(st.chapters[0]); const r = await resume('t20', legacy, { chapters: st.chapters }); REJECT(r, 'legacy'); assert.ok(r.j.resumeRejected.reasons.some(x => /sigv|chữ ký|không được hỗ trợ/.test(x)));
  assert.strictEqual(JSON.stringify(r.j.storyState && r.j.storyState.chapters ? r.j.storyState.chapters[0] : st.chapters[0]), prevBefore, 'chương trước không bị đụng'); assert.ok(r.j.resultChapter && r.j.resultChapter.text.length > 1000);
});
await t('B-mã nguồn: worker KHÔNG dùng job.resumeSig/job.resumeParts để quyết định tin checkpoint; dùng cùng hàm core như client', () => {
  const wk = rd('netlify/functions/write-chapter-background.js'); assert.ok(!/job\.resumeSig|job\.resumeParts/.test(wk.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')), 'worker còn đọc resumeSig/Parts của client');
  assert.ok(/verifyResumeForJob\(/.test(wk) && /chapterResumeSigParts\(state, chapterNumber/.test(wk) && /createHmac\("sha256"/.test(wk));
  assert.ok(!/createHash\(["']sha256["']\)\.update\(String\(prevText/.test(wk), 'không có thuật toán hash riêng cho worker');
});

// =================== Nhóm C — Scene completion ===================
const graph = (arr) => arr.map((x, i) => Object.assign({ id: 'S' + (i + 1), outlineItems: [] }, x));
const ledgerOf = (scenes, actuals, extra) => { const pieces = actuals.map((n, i) => words(n)); const tel = scenes.map((s, i) => Object.assign({ sceneId: s.id, status: 'accepted' }, extra && extra[i] || {})); return T.buildSceneLedger(scenes, tel, pieces, scenes.map((_, i) => i), {}); };
const decideL = (led, over) => T.decideChapterCompletion(Object.assign({ wordCount: 6000, minAccept: 3000, stats: { scenes: led.length, plannedScenes: led.length, outlineMissing: [], truncatedScenes: [], sceneLedger: led } }, over || {}));
await t('21. scene bắt buộc đủ từ -> không bị chặn, COMPLETE', () => { const led = ledgerOf(graph([{ targetWords: 1000 }, { targetWords: 1000 }]), [1000, 900]); const d = decideL(led); assert.strictEqual(d.state, 'COMPLETE', JSON.stringify(d.reasons)); assert.ok(T.canPromoteToCanon(d)); });
await t('22. scene bắt buộc thiếu nghiêm trọng (100/1000, status accepted, short:true) -> INCOMPLETE + không canonEligible + ghi rõ scene ID', () => {
  const led = ledgerOf(graph([{ targetWords: 1000 }, { targetWords: 1000 }]), [1000, 100]); assert.strictEqual(led[1].short, true); assert.strictEqual(led[1].status, 'accepted');
  const d = decideL(led); assert.strictEqual(d.state, 'INCOMPLETE'); assert.strictEqual(d.canonEligible, false); assert.ok(/S2/.test(d.reasons.join()) && !/S1/.test(d.reasons.join())); assert.ok(!T.canPromoteToCanon(d)); assert.strictEqual(d.resumable, true);
});
await t('23. scene mềm (targetKind soft) thiếu từ -> chỉ cảnh báo; scene bắt buộc thiếu NHẸ (60–80%) cũng chỉ cảnh báo theo chính sách', () => {
  const soft = ledgerOf(graph([{ targetWords: 1000 }, { targetWords: 1000, targetKind: 'soft' }]), [1000, 100]); const d = decideL(soft); assert.strictEqual(d.state, 'COMPLETE'); assert.ok(d.warnings.some(w => /S2/.test(w)), JSON.stringify(d.warnings));
  const light = ledgerOf(graph([{ targetWords: 1000 }]), [700]); const d2 = decideL(light); assert.strictEqual(d2.state, 'COMPLETE'); assert.ok(d2.warnings.length === 1);
  const edge = T.SCENE_SHORT_POLICY; assert.ok(edge.hardFloorRatio < edge.softWarnRatio && edge.hardFloorRatio > 0);
});
await t('24. scene short nhưng allowShort + đủ Required Beats + không bị cắt -> không chặn sai; thiếu beat hoặc bị cắt thì vẫn chặn', () => {
  const ok = ledgerOf(graph([{ targetWords: 1000, allowShort: true }]), [100]); assert.strictEqual(decideL(ok).state, 'COMPLETE'); assert.ok(decideL(ok).warnings.length);
  const beatMiss = T.buildSceneLedger(graph([{ targetWords: 1000, allowShort: true, outlineItems: [1] }]), [{ sceneId: 'S1', status: 'accepted' }], [words(100)], [0], {}); assert.strictEqual(decideL(beatMiss).state, 'INCOMPLETE');
  const cut = ledgerOf(graph([{ targetWords: 1000, allowShort: true }]), [100], [{ truncated: true }]); assert.strictEqual(decideL(cut).state, 'INCOMPLETE');
  const minW = ledgerOf(graph([{ targetWords: 1000, minWords: 700 }]), [650]); assert.strictEqual(decideL(minW).state, 'INCOMPLETE', 'minWords của scene được ưu tiên hơn tỷ lệ');
  const minOk = ledgerOf(graph([{ targetWords: 1000, minWords: 300 }]), [320]); assert.strictEqual(decideL(minOk).state, 'COMPLETE');
});
await t('25. scene bị truncated -> INCOMPLETE', () => { const led = ledgerOf(graph([{ targetWords: 1000 }, { targetWords: 1000 }]), [1000, 1000], [{}, { truncated: true }]); assert.strictEqual(led[1].status, 'truncated'); const d = decideL(led); assert.strictEqual(d.state, 'INCOMPLETE'); assert.ok(/S2/.test(d.reasons.join())); });
await t('26. MỘT scene thiếu bắt buộc dù TỔNG SỐ TỪ chương vẫn đạt -> INCOMPLETE (không dùng tổng từ thay kiểm tra từng scene)', () => {
  const led = ledgerOf(graph([{ targetWords: 3000 }, { targetWords: 1000 }, { targetWords: 1000 }]), [4200, 150, 1000]); const total = led.reduce((a, x) => a + x.actualWords, 0); assert.ok(total >= 3000);
  const d = decideL(led, { wordCount: total, minAccept: 3000 }); assert.strictEqual(d.state, 'INCOMPLETE'); assert.ok(/S2/.test(d.reasons.join())); assert.strictEqual(d.canonEligible, false);
});
await t('27. sửa/viết tiếp đúng scene thiếu -> đánh giá lại (freshStats) và được COMPLETE; stats thiếu thì không', () => {
  const bad = ledgerOf(graph([{ targetWords: 1000 }, { targetWords: 1000 }]), [1000, 100]); const ch = { text: words(1100), status: 'INCOMPLETE', completion: { state: 'INCOMPLETE', reasons: ['scene thiếu'] } };
  const fixed = ledgerOf(graph([{ targetWords: 1000 }, { targetWords: 1000 }]), [1000, 950]); const mkStats = led => ({ scenes: 2, plannedScenes: 2, outlineMissing: [], truncatedScenes: [], sceneLedger: led });
  assert.strictEqual(T.reevaluateChapterCompletion(ch, { minAccept: 100, freshStats: mkStats(bad) }).state, 'INCOMPLETE');
  const r = T.reevaluateChapterCompletion(ch, { minAccept: 100, freshStats: mkStats(fixed) }); assert.strictEqual(r.state, 'COMPLETE'); assert.ok(T.canPromoteToCanon(r));
  assert.strictEqual(T.reevaluateChapterCompletion(ch, { minAccept: 100 }).state, 'INCOMPLETE');
});
await t('28. parity: cùng Scene Ledger -> client, worker và core cho kết quả GIỐNG HỆT (ma trận nhiều ca)', () => {
  const cases = [[[1000, 100], {}], [[1000, 700], {}], [[1000, 1000], {}], [[1000, 100], { 1: { truncated: true } }], [[2000, 1100], {}], [[500, 480, 20], {}]];
  cases.forEach(([acts, ex], k) => { const sc = graph(acts.map((n, i) => ({ targetWords: n < 100 ? 500 : 1000, allowShort: k === 5 && i === 2 }))); const mk = X => { const pieces = acts.map(words); const tel = sc.map((s, i) => Object.assign({ sceneId: s.id, status: 'accepted' }, ex[i] || {})); const led = X.buildSceneLedger(sc, tel, pieces, sc.map((_, i) => i), {}); return JSON.stringify([led, X.decideChapterCompletion({ wordCount: 7000, minAccept: 3000, stats: { scenes: sc.length, plannedScenes: sc.length, outlineMissing: [], truncatedScenes: [], sceneLedger: led } })]); };
    const a = mk(T), b = mk(CL), c = mk(WK); assert.strictEqual(a, b, 'client lệch ca ' + k); assert.strictEqual(a, c, 'worker lệch ca ' + k); });
});
await t('28b. worker thật: scene ngắn nghiêm trọng dù tổng từ đạt -> chương INCOMPLETE, giữ nháp, không Canon, ghi scene ID', async () => {
  h.planScenes = 3; h.sceneWords = 1500; h.reset(); h.setScript(rec => (rec.kind === 'scene' && rec.n === 1 ? { content: h.prose(120, 'X') } : null));
  const j = await h.runJob('c28', { status: 'queued', storyState: { minChapterWords: 1500 } }); const c = j.resultChapter; assert.ok(c, j.error);
  const led = (c.adaptiveStats && c.adaptiveStats.sceneLedger) || []; assert.ok(led.some(x => x.actualWords > 0 && x.actualWords < 400), 'cần một scene ngắn: ' + JSON.stringify(led.map(x => [x.sceneId, x.targetWords, x.actualWords])));
  assert.notStrictEqual(c.completion.state, 'COMPLETE', JSON.stringify(c.completion)); assert.ok(/thiếu nghiêm trọng|thiếu sự kiện|chưa hoàn thành|thiếu từ/.test(c.completion.reasons.join()), c.completion.reasons.join()); assert.ok(!(c.sync && c.sync.canonVersion)); assert.strictEqual(c.completion.canonEligible, false);
});

// =================== Nhóm D — hồi quy ===================
await t('D. model chính/18+, routing, layered-memory, 2000/4000, top-up mặc định TẮT: không đổi so với V14.8.7', () => {
  const bk = path.join(root, '../z60_pre88'); if (!fs.existsSync(bk)) return; const o = f => fs.readFileSync(path.join(bk, f), 'utf8');
  assert.strictEqual(o('app/layered-memory.js'), rd('app/layered-memory.js'));
  ['glm-4.7-flash-heretic', 'glm-5.3-flash-uncensored'].forEach(m => assert.strictEqual(o('app/client.js').split(m).length, rd('app/client.js').split(m).length, m));
  const f = (x, k, n) => { const i = x.indexOf(k); return x.slice(i, i + n); }; assert.strictEqual(f(o('app/client.js'), 'function adaptiveSceneRoute', 1800), f(rd('app/client.js'), 'function adaptiveSceneRoute', 1800));
  const fr = x => { const i = x.indexOf('const route = (scene, o, tail)'); return x.slice(i, x.indexOf('\n  };\n', i)); }; assert.ok(fr(rd('netlify/functions/write-chapter-background.js')).length > 300); assert.strictEqual(fr(o('netlify/functions/write-chapter-background.js')), fr(rd('netlify/functions/write-chapter-background.js')), 'hàm route của worker phải GIỮ NGUYÊN');
  assert.strictEqual((o('shared/core.js').match(/const legacyTopUp[^\n]*/) || [''])[0], (core.match(/const legacyTopUp[^\n]*/) || [''])[0]);
  assert.ok(/sc\.targetWords = Math\.max\(Number\(sc\.targetWo/.test(core) && /maxTokens:\s*4000/.test(core));
});
console.log(pass + ' PASS, ' + fail + ' FAIL'); if (fail) process.exit(1);
})();
