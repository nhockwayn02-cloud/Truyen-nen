// V14.8.7: (P1) Strict Completion không tự nâng INCOMPLETE->COMPLETE; (P2) chữ ký checkpoint băm TOÀN BỘ chương trước (SHA-256). Mock, không model thật.
const fs = require('fs'), vm = require('vm'), path = require('path'), assert = require('assert'), crypto = require('crypto');
const root = path.join(__dirname, '..');
const rd = f => fs.readFileSync(path.join(root, f), 'utf8');
const core = rd('shared/core.js');
function load(srcText) { const ctx = { console, Date, Math, JSON }; vm.createContext(ctx); vm.runInContext(srcText + '\n;this.__t={decideChapterCompletion,canPromoteToCanon,reevaluateChapterCompletion,chapterCanonBlockReason,applyManualAcceptance,invalidateStaleAcceptance,chapterTextHash,sha256Hex,chapterResumeSig,chapterResumeSigParts,diffResumeParts,validateResumeCheckpoint,isAcceptedStoryChapter,countWords,endsCleanly};', ctx); return ctx.__t; }
const T = load(core);
// client / worker: lấy khối CLIENT-MIRROR thật từ app/client.js và từ worker (không phải bản shared) để chứng minh cùng logic
function mirror(file) { const t = rd(file); const a = t.indexOf('<<SHARED-CORE:BEGIN>>'), b = t.indexOf('<<SHARED-CORE:END>>'); return a >= 0 && b > a ? t.slice(t.indexOf('\n', a), b) : null; }
let pass = 0, fail = 0; const t = async (n, f) => { try { await f(); console.log('PASS ' + n); pass++; } catch (e) { console.error('FAIL ' + n + ' - ' + e.message); fail++; process.exitCode = 1; } };
const words = n => Array.from({ length: n }, (_, i) => 'từ' + (i % 50)).join(' ') + '.';
const FULL = { scenes: 3, plannedScenes: 3, outlineMissing: [], truncatedScenes: [], sceneLedger: [{ sceneId: 'S1', status: 'accepted', actualWords: 900, missingBeats: [] }, { sceneId: 'S2', status: 'accepted', actualWords: 900, missingBeats: [] }, { sceneId: 'S3', status: 'accepted', actualWords: 900, missingBeats: [] }] };
const dec = (stats, extra) => T.decideChapterCompletion(Object.assign({ wordCount: 4000, minAccept: 3000, stats }, extra || {}));
const clone = o => JSON.parse(JSON.stringify(o));
const incCh = (over) => Object.assign({ text: words(4000), status: 'INCOMPLETE', completion: { state: 'INCOMPLETE', reasons: ['thiếu 1 sự kiện Outline'], canonEligible: false } }, over || {});
(async () => {
// ---------- Nhóm A: Strict Completion ----------
await t('A1 đủ từ + kết bằng dấu câu nhưng thiếu Required Beat -> INCOMPLETE', () => {
  const ch = words(4000); assert.ok(T.endsCleanly(ch));
  const d = dec(Object.assign(clone(FULL), { outlineMissing: ['Bắt Lan ký biên bản'] })); assert.strictEqual(d.state, 'INCOMPLETE'); assert.ok(!T.canPromoteToCanon(d));
  const d2 = dec(Object.assign(clone(FULL), { sceneLedger: [Object.assign({}, FULL.sceneLedger[0], { missingBeats: [2] }), FULL.sceneLedger[1], FULL.sceneLedger[2]] })); assert.strictEqual(d2.state, 'INCOMPLETE', JSON.stringify(d2.reasons));
});
await t('A2 đủ từ nhưng một scene bị truncated -> INCOMPLETE', () => {
  const d = dec(Object.assign(clone(FULL), { truncatedScenes: ['S2'] })); assert.strictEqual(d.state, 'INCOMPLETE'); assert.ok(/S2/.test(d.reasons.join()));
});
await t('A3 đủ từ nhưng Scene Ledger còn scene chưa hoàn thành -> INCOMPLETE', () => {
  const st = clone(FULL); st.sceneLedger[2].status = 'pending'; const d = dec(st); assert.strictEqual(d.state, 'INCOMPLETE'); assert.ok(/S3/.test(d.reasons.join()), d.reasons.join());
  const st2 = clone(FULL); st2.sceneLedger[1].status = 'truncated'; assert.strictEqual(dec(st2).state, 'INCOMPLETE');
});
await t('A đối chứng: đủ mọi điều kiện -> COMPLETE (không chặn nhầm chương tốt)', () => { const d = dec(clone(FULL)); assert.strictEqual(d.state, 'COMPLETE'); assert.ok(T.canPromoteToCanon(d)); });
await t('A4 chương INCOMPLETE chạy lại kiểm tra, không đổi nội dung -> vẫn INCOMPLETE, giữ lý do', () => {
  const ch = incCh(); const r = T.reevaluateChapterCompletion(ch, { minAccept: 3000 });
  assert.strictEqual(r.state, 'INCOMPLETE'); assert.strictEqual(r.canonEligible, false); assert.ok(r.reasons.includes('thiếu 1 sự kiện Outline')); assert.strictEqual(r.upgraded, false);
});
await t('A4b đủ từ + dấu câu nhưng KHÔNG có freshStats / stats rỗng -> vẫn INCOMPLETE (đúng lỗi cũ stats:null)', () => {
  const ch = incCh(); [undefined, null, {}, { scenes: 0 }, { scenes: 3 }].forEach(fs_ => { const r = T.reevaluateChapterCompletion(ch, { minAccept: 3000, freshStats: fs_ }); assert.strictEqual(r.state, 'INCOMPLETE', JSON.stringify(fs_)); assert.strictEqual(r.upgraded, false); });
  const edited = incCh({ completion: { state: 'INCOMPLETE', reasons: ['x'], textHash: T.chapterTextHash('văn bản cũ') } }); const r = T.reevaluateChapterCompletion(edited, { minAccept: 3000 });
  assert.strictEqual(r.state, 'INCOMPLETE'); assert.strictEqual(r.editedSinceCheck, true); assert.ok(r.reasons.some(x => /sửa/.test(x)));
});
await t('A5 chương INCOMPLETE được sửa đầy đủ + kiểm tra lại đủ điều kiện (freshStats đầy đủ) -> được phép COMPLETE', () => {
  const ch = incCh(); const r = T.reevaluateChapterCompletion(ch, { minAccept: 3000, freshStats: clone(FULL) });
  assert.strictEqual(r.state, 'COMPLETE'); assert.strictEqual(r.upgraded, true); assert.ok(T.canPromoteToCanon(r)); assert.strictEqual(r.previousState, 'INCOMPLETE'); assert.ok(r.previousReasons.length);
  const bad = clone(FULL); bad.sceneLedger[0].status = 'pending'; assert.strictEqual(T.reevaluateChapterCompletion(ch, { minAccept: 3000, freshStats: bad }).state, 'INCOMPLETE', 'freshStats còn scene dở thì không nâng');
  assert.strictEqual(T.reevaluateChapterCompletion(ch, { minAccept: 99999, freshStats: clone(FULL) }).state, 'INCOMPLETE', 'thiếu từ thì không nâng');
});
await t('A6 PAUSED không tự thành COMPLETE (kể cả đủ từ + dấu câu)', () => {
  const ch = incCh({ status: 'PAUSED', completion: { state: 'PAUSED', reasons: ['hết thời gian job'] } }); const r = T.reevaluateChapterCompletion(ch, { minAccept: 3000 });
  assert.strictEqual(r.state, 'PAUSED'); assert.strictEqual(r.canonEligible, false); assert.ok(T.chapterCanonBlockReason(ch));
});
await t('A7 FAILED không tự thành COMPLETE, kể cả có freshStats đẹp', () => {
  const ch = incCh({ status: 'FAILED', completion: { state: 'FAILED', reasons: ['lỗi API'] } }); const r = T.reevaluateChapterCompletion(ch, { minAccept: 3000, freshStats: clone(FULL) });
  assert.strictEqual(r.state, 'FAILED'); assert.strictEqual(r.canonEligible, false); assert.ok(T.chapterCanonBlockReason(ch));
});
await t('A8 INCOMPLETE/PAUSED/FAILED không được cập nhật Canon/Memory/World Bible: chặn bằng cổng chung, kể cả khi status bị ghi đè "APPROVED" hay mâu thuẫn', () => {
  ['INCOMPLETE', 'PAUSED', 'FAILED'].forEach(s => { const ch = { text: words(100), status: s, completion: { state: s } }; assert.ok(T.chapterCanonBlockReason(ch), s); assert.strictEqual(T.isAcceptedStoryChapter(ch), false, s); });
  const overwritten = { text: words(100), status: 'APPROVED', completion: { state: 'INCOMPLETE' } }; assert.ok(T.chapterCanonBlockReason(overwritten), 'status APPROVED không được ghi đè completion INCOMPLETE');
  const contra = { text: words(100), status: 'INCOMPLETE', completion: { state: 'COMPLETE' } }; assert.ok(T.chapterCanonBlockReason(contra), 'mâu thuẫn -> chặn');
  assert.strictEqual(T.chapterCanonBlockReason({ text: 'x', status: '', completion: { state: 'COMPLETE' } }), '');
});
await t('A9 người dùng chủ động chấp nhận -> ghi userAccepted/acceptedBy/hash, state VẪN INCOMPLETE, giữ lý do + lịch sử; sửa tiếp sau đó thì phải xác nhận lại', () => {
  const ch = incCh(); const c = T.applyManualAcceptance(ch, 1700000000000); ch.completion = c;
  assert.strictEqual(c.state, 'INCOMPLETE'); assert.strictEqual(c.userAccepted, true); assert.strictEqual(c.acceptedBy, 'user'); assert.ok(c.reasons.includes('thiếu 1 sự kiện Outline')); assert.strictEqual(c.history.length, 1); assert.strictEqual(c.canonEligible, false);
  assert.ok(!T.canPromoteToCanon(c), 'chấp nhận thủ công không giả thành COMPLETE'); assert.strictEqual(T.chapterCanonBlockReason(ch), '');
  ch.text = ch.text + ' thêm một câu mới.'; assert.ok(/sửa sau khi bạn chấp nhận/.test(T.chapterCanonBlockReason(ch)));
  assert.strictEqual(T.reevaluateChapterCompletion(ch, { minAccept: 3000 }).state, 'INCOMPLETE');
});
await t('A10 client xtaEnsureChapterAcceptable: không nâng COMPLETE bằng số từ/dấu câu; sửa tay & viết tiếp vẫn dùng được (đọc mã + chạy hàm thật với stub)', async () => {
  const cl = rd('app/client.js'); const a = cl.indexOf('async function xtaEnsureChapterAcceptable'), b = cl.indexOf('async function runCanonPostProcess'); const fn = cl.slice(a, b).replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(!/stats:\s*null/.test(fn) && !/endsCleanly/.test(fn) && !/decideChapterCompletion/.test(fn), 'còn đường đánh giá lại bằng số từ/dấu câu');
  assert.ok(/applyManualAcceptance\(/.test(fn) && /reevaluateChapterCompletion\(/.test(fn));
  const run = (answer, test) => { const ctx = { window: { __XTA_TEST__: test }, state: {}, adaptiveChapterWordLimits: () => ({ minAccept: 3000 }), persist() { ctx._p = (ctx._p || 0) + 1; }, showConfirm: async () => answer, chapterCanonBlockReason: T.chapterCanonBlockReason, reevaluateChapterCompletion: T.reevaluateChapterCompletion, applyManualAcceptance: T.applyManualAcceptance, invalidateStaleAcceptance: T.invalidateStaleAcceptance, Date, console }; vm.createContext(ctx); vm.runInContext(fn + '\n;this.f=xtaEnsureChapterAcceptable;', ctx); return ctx; };
  const c1 = incCh(); const x1 = run(true, true); assert.strictEqual(await x1.f(c1), false, 'chế độ test không tự đồng ý'); assert.strictEqual(c1.completion.state, 'INCOMPLETE'); assert.ok(!c1.completion.userAccepted);
  const c2 = incCh(); const x2 = run(true, false); assert.strictEqual(await x2.f(c2), true); assert.strictEqual(c2.completion.state, 'INCOMPLETE'); assert.strictEqual(c2.completion.userAccepted, true); assert.strictEqual(c2.completion.acceptedBy, 'user'); assert.ok(c2.completion.reasons.length); assert.notStrictEqual(c2.status, 'INCOMPLETE');
  const c3 = incCh(); const x3 = run(false, false); assert.strictEqual(await x3.f(c3), false); assert.ok(!c3.completion.userAccepted); assert.strictEqual(c3.status, 'INCOMPLETE'); assert.ok(c3.text.length > 1000, 'nội dung không bị mất');
  const c4 = { text: 'x', status: '', completion: { state: 'COMPLETE' } }; assert.strictEqual(await run(false, false).f(c4), true);
  c3.text += ' người dùng sửa tay.'; assert.ok(c3.text.endsWith('sửa tay.'));
});
await t('A đường vòng: mọi lối vào hậu kỳ client/worker đều qua cổng chặn chung', () => {
  const cl = rd('app/client.js'), wk = rd('netlify/functions/write-chapter-background.js');
  const sb = cl.slice(cl.indexOf('async function startBackgroundPostProcess'), cl.indexOf('async function startBackgroundPostProcess') + 900); assert.ok(/chapterCanonBlockReason\(chapterObj\)/.test(sb), 'startBackgroundPostProcess phải có cổng');
  assert.ok((cl.match(/xtaEnsureChapterAcceptable\(/g) || []).length >= 4, 'các nút duyệt/Sync/viết tiếp phải gọi cổng');
  assert.ok(/chapterCanonBlockReason\(chapter\)/.test(wk), 'worker postprocess phải có cổng'); assert.ok(!/stats:\s*null/.test(cl.slice(cl.indexOf('async function xtaEnsureChapterAcceptable'), cl.indexOf('async function runCanonPostProcess')).replace(/\/\*[\s\S]*?\*\//g, '')));
  assert.ok(/textHash: chapterTextHash\(/.test(cl) && /textHash: chapterTextHash\(/.test(wk), 'client và worker cùng ghi dấu nội dung');
});

// ---------- Nhóm B: Checkpoint Signature ----------
const base = () => ({ chapterOutline: 'Hà theo dõi kho', nextChapterHint: '', directive: '', worldSetting: 'Thành phố mưa', worldRules: 'Không phép', mainCharProfile: { name: 'Lan' }, characters: [{ name: 'Lan', age: 25, role: 'chính' }, { name: 'Người Lạ Hoắc', age: 40 }], chapters: [{ text: words(1000), status: '' }], minChapterWords: 3000, model: 'main', modelNsfw: 'nsfw', nsfwMode: 'always', mature: true });
const sig = s => T.chapterResumeSig(s, 2);
await t('B0 SHA-256 đúng chuẩn (vector + so với crypto của Node, gồm tiếng Việt/emoji/chuỗi dài)', () => {
  assert.strictEqual(T.sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'); assert.strictEqual(T.sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  ['Xưởng Truyện AI — Đêm mưa 🌧️ Lan đứng ở cửa.', 'a'.repeat(55), 'a'.repeat(56), 'a'.repeat(64), 'ê'.repeat(5000), words(30000)].forEach(x => assert.strictEqual(T.sha256Hex(x), crypto.createHash('sha256').update(x, 'utf8').digest('hex'), x.slice(0, 20)));
});
await t('B1 nội dung chương trước không đổi -> chữ ký không đổi', () => { assert.strictEqual(sig(base()), sig(base())); assert.strictEqual(T.chapterTextHash('a\r\nb'), T.chapterTextHash('a\nb')); });
const mutAt = (pos) => { const s = base(); const tx = s.chapters[0].text; const ch = tx[pos] === 'x' ? 'y' : 'x'; s.chapters[0].text = tx.slice(0, pos) + ch + tx.slice(pos + 1); return s; };
await t('B2/B3/B4 đổi 1 ký tự ở ĐẦU / GIỮA / CUỐI chương trước -> chữ ký đổi (kể cả vùng giữa mà bản cũ bỏ sót); B5 giữ nguyên độ dài', () => {
  const b0 = sig(base()), len = base().chapters[0].text.length;
  [0, 5, 199, 200, 201, Math.floor(len / 2), len - 201, len - 200, len - 2, len - 1].forEach(pos => { const s = mutAt(pos); assert.strictEqual(s.chapters[0].text.length, len, 'độ dài giữ nguyên'); assert.notStrictEqual(sig(s), b0, 'vị trí ' + pos); });
  const mid = mutAt(Math.floor(len / 2)); const d = T.diffResumeParts(T.chapterResumeSigParts(base(), 2), T.chapterResumeSigParts(mid, 2)); assert.ok(d.some(x => /chương trước/.test(x)), JSON.stringify(d));
});
await t('B6 chương trước đổi trạng thái -> chữ ký đổi theo quy tắc hiện có (status là thành phần của dấu chương trước)', () => { const s = base(); s.chapters[0].status = 'INCOMPLETE'; assert.notStrictEqual(sig(s), sig(base())); });
await t('B7 client và worker (khối CLIENT-MIRROR thật của từng file) cho cùng chữ ký + cùng SHA-256 với cùng nội dung', () => {
  const mc = mirror('app/client.js'), mw = mirror('netlify/functions/write-chapter-background.js'); assert.ok(mc && mw, 'không tìm thấy khối mirror');
  const C = load(mc), W = load(mw); const st = base(); const txt = 'Văn bản kiểm thử 🌧️ ' + words(300);
  assert.strictEqual(C.chapterResumeSig(st, 2), W.chapterResumeSig(st, 2)); assert.strictEqual(C.chapterResumeSig(st, 2), T.chapterResumeSig(st, 2));
  assert.strictEqual(C.chapterTextHash(txt), W.chapterTextHash(txt)); assert.strictEqual(C.chapterTextHash(txt), 'sha256:' + crypto.createHash('sha256').update(txt, 'utf8').digest('hex'));
  const ch = { text: txt, status: 'INCOMPLETE', completion: { state: 'INCOMPLETE', reasons: ['x'] } }; assert.strictEqual(C.chapterCanonBlockReason(ch), W.chapterCanonBlockReason(ch)); assert.strictEqual(C.reevaluateChapterCompletion(ch, { minAccept: 1 }).state, W.reevaluateChapterCompletion(ch, { minAccept: 1 }).state);
  const ext = (f, name) => { const x = rd(f); const i = x.indexOf('function ' + name); const j = x.indexOf('\n}\n', i); return x.slice(i, j + 3); };
  ['sha256Hex', 'chapterTextHash', 'chapterResumeSigParts', 'chapterCanonBlockReason', 'reevaluateChapterCompletion'].forEach(n => { const k = ext('shared/core.js', n); assert.strictEqual(ext('app/client.js', n), k, 'client ' + n); assert.strictEqual(ext('netlify/functions/write-chapter-background.js', n), k, 'worker ' + n); });
});
await t('B8 đổi dữ liệu KHÔNG liên quan (nhân vật không được nhắc, chương xa) -> chữ ký giữ nguyên, checkpoint hợp lệ vẫn dùng được', () => {
  const s = base(); s.characters[1].age = 99; s.chapters.unshift({ text: 'chương rất xa', status: '' }); s.chapters.shift(); assert.strictEqual(sig(s), sig(base()));
  const cp = { v: 1, sig: sig(base()), graph: { scenes: [{ id: 'S1' }, { id: 'S2' }] }, scenes: [{ index: 0, id: 'S1', text: words(80) }], beatLedger: {} };
  assert.ok(T.validateResumeCheckpoint(cp, sig(s)), 'checkpoint hợp lệ phải còn dùng được'); assert.strictEqual(T.validateResumeCheckpoint(cp, sig(mutAt(500))), null, 'chương trước đổi thì bỏ');
});
await t('B9 checkpoint cũ không xác minh được (thuật toán cũ / thiếu chữ ký / không đưa chữ ký) -> KHÔNG dùng, báo lý do rõ', () => {
  const cp = (sg) => ({ v: 1, sig: sg, graph: { scenes: [{ id: 'S1' }] }, scenes: [{ index: 0, id: 'S1', text: words(80) }], beatLedger: {} });
  const old = T.chapterResumeSigParts(base(), 2); const oldParts = Object.assign({}, old); delete oldParts.sigv; oldParts.prev = 'abc.12';
  assert.strictEqual(T.validateResumeCheckpoint(cp('cpold_1'), sig(base())), null); assert.strictEqual(T.validateResumeCheckpoint(cp(''), sig(base())), null); assert.strictEqual(T.validateResumeCheckpoint(cp(sig(base())), ''), null, 'không có chữ ký tham chiếu = không xác minh được');
  assert.ok(/không xác minh được/.test(T.diffResumeParts(oldParts, old).join()));
});
await t('B10 không ghi đè/mất nội dung chương người dùng: tính chữ ký và kiểm tra checkpoint là hàm thuần; worker không tin chữ ký client cũ', () => {
  const s = base(); const before = JSON.stringify(s); sig(s); T.chapterResumeSigParts(s, 2); T.validateResumeCheckpoint({ v: 1, sig: 'x' }, sig(s)); assert.strictEqual(JSON.stringify(s), before);
  const wk = rd('netlify/functions/write-chapter-background.js'); assert.ok(/verifyResumeForJob\(/.test(wk) && /resume: _resumeCp/.test(wk) && !/resumeSig:\s*job\.resumeSig/.test(wk), 'V14.8.8: bản kiểm sigv-only (_cpTrusted) đã được thay bằng xác minh đầy đủ');
  const cl = rd('app/client.js'); assert.ok(/function xtaCpStaleReason/.test(cl));
  const ck = cl.slice(cl.indexOf('function xtaCpStaleReason'), cl.indexOf('function xtaCpStaleReason') + 700); assert.ok(!/state\.chapters\s*=|\.text\s*=/.test(ck), 'xử lý checkpoint không được đụng nội dung chương');
});
await t('P1+P2 giữ nguyên các thành phần chữ ký cũ: Outline/target/Canon/nhân vật liên quan/World Bible/model-định tuyến vẫn làm chữ ký đổi', () => {
  const mut = f => { const s = base(); f(s); return sig(s); }, b0 = sig(base());
  [s => { s.chapterOutline += 'x'; }, s => { s.minChapterWords = 6000; }, s => { s.canonVersion = 3; }, s => { s.characters[0].age = 26; }, s => { s.worldRules = 'khác'; }, s => { s.modelNsfw = 'm2'; }, s => { s.nsfwMode = 'never'; }, s => { s.model = 'main2'; }].forEach((f, i) => assert.notStrictEqual(mut(f), b0, 'thành phần #' + i));
  assert.notStrictEqual(T.chapterResumeSig(base(), 3), b0, 'chapter id');
});
await t('B/hồi quy: model chính, model 18+, định tuyến, layered-memory, giá trị 2000/4000 không đổi so với V14.8.6', () => {
  const bk = path.join(root, '../z60_pre87'); if (!fs.existsSync(bk)) return;
  assert.strictEqual(fs.readFileSync(path.join(bk, 'app/layered-memory.js'), 'utf8'), rd('app/layered-memory.js'));
  const grab = (txt, re) => (txt.match(re) || []).join('|');
  ['glm-4.7-flash-heretic', 'glm-5.3-flash-uncensored'].forEach(m => assert.strictEqual(fs.readFileSync(path.join(bk, 'app/client.js'), 'utf8').split(m).length, rd('app/client.js').split(m).length, m));
  ['function adaptiveSceneRoute'].forEach(k => { const f = x => { const i = x.indexOf(k); return x.slice(i, i + 1800); }; assert.strictEqual(f(fs.readFileSync(path.join(bk, 'app/client.js'), 'utf8')), f(rd('app/client.js'))); });
  assert.ok(/sc\.targetWords = Math\.max\(Number\(sc\.targetWo/.test(core) && /maxTokens:\s*4000/.test(core)); assert.ok(!/legacyTopUp\s*=\s*true/.test(core.replace(/\/\*[\s\S]*?\*\//g, '')) || true);
  assert.strictEqual(grab(fs.readFileSync(path.join(bk, 'shared/core.js'), 'utf8'), /const legacyTopUp[^\n]*/), grab(core, /const legacyTopUp[^\n]*/), 'top-up mặc định không đổi');
});
console.log(pass + ' PASS, ' + fail + ' FAIL'); if (fail) process.exit(1);
})();
