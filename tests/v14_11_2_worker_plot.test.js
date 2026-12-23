/* @suite unit */
'use strict';
/* V14.11.2 — Worker: dùng ĐÚNG Plot Index + Context Package của job (prompt thật), ghi lại hash/nguồn/snapshot, không trộn dữ liệu sửa sau,
   hậu kỳ Worker KHÔNG ghi vào hồ sơ nhân vật bị khóa, Client/Worker dùng chung mã (SHARED-CORE + CLIENT-MIRROR). Mock model, không gọi model thật. */
const assert = require('assert'), fs = require('fs'), path = require('path'), vm = require('vm');
process.env.ALLOW_INSECURE_ENDPOINT = process.env.ALLOW_INSECURE_ENDPOINT || '1';
const h = require('./qa/worker_harness.js');
const root = path.join(__dirname, '..'), core = fs.readFileSync(path.join(root, 'shared/core.js'), 'utf8'), workerSrc = fs.readFileSync(path.join(root, 'netlify/functions/write-chapter-background.js'), 'utf8'), clientSrc = fs.readFileSync(path.join(root, 'app/client.js'), 'utf8');
const ctx = {}; vm.createContext(ctx); vm.runInContext(core + '\n;this.P={plotAddItem,plotEnsure,plotHash,plotSnapshot,plotSnapshotStale,slimPlotForJob,plotContextForChapter,plotSetLock,plotWriteItem,plotChapterRecord};', ctx); const P = ctx.P;
let pass = 0, fail = 0; async function t(n, f) { try { await f(); pass++; console.log('PASS ' + n); } catch (e) { fail++; console.error('FAIL ' + n + ' - ' + ((e && e.stack) || e).split('\n').slice(0, 3).join(' | ')); } }
function plotState() { const st = { mainCharProfile: { name: 'Lan' } }; P.plotEnsure(st); const add = (ty, f) => P.plotAddItem(st, ty, f).item;
  add('mainPlot', { name: 'Trục chính', summary: 'Lan lần theo vụ án cũ của gia đình.' }); add('mainArcs', { name: 'Arc Sương Mù', summary: 'Điều tra tại thị trấn sương', chapterRange: [1, 9], threadStatus: 'active' });
  const r = add('worldRules', { name: 'Luật chuông đêm', summary: 'Không ai ra đường sau tiếng chuông mười giờ.' }); P.plotSetLock(st, r.id, true);
  add('mysteries', { name: 'Người gửi thư nặc danh', summary: 'Thực ra là Hạ', knownBy: ['Hạ'], revealed: false }); return st; }
(async () => {
  let jobA = null, promptsA = [];
  await t('G1 job nền: prompt viết chương THỰC TẾ chứa khối Plot Index của job (arc, luật khóa), KHÔNG chứa bí mật POV chưa biết', async () => {
    const st = plotState(); const snap = P.plotSnapshot(st, 'plotA'); h.reset(); h.planScenes = 2; h.setScript(rec => { if (rec.kind === 'scene') promptsA.push(rec.usr); return null; });
    jobA = await h.runJob('plotA', { storyState: { plotContext: P.slimPlotForJob(st.plotContext), plotSnapshot: snap, mainCharProfile: { name: 'Lan' }, directive: 'Lan vào thị trấn sương mù, nhớ luật chuông đêm.' } });
    assert.strictEqual(jobA.status, 'completed', jobA.status + ' ' + jobA.error); assert.ok(promptsA.length >= 1);
    const p0 = promptsA[0]; assert.ok(/BỐI CẢNH CỐT TRUYỆN TRUY XUẤT CHO CHƯƠNG 1/.test(p0), 'thiếu khối Plot Index trong prompt scene'); assert.ok(p0.includes('Arc Sương Mù') && p0.includes('Luật chuông đêm') && /\[KHÓA\]/.test(p0));
    assert.ok(!p0.includes('Thực ra là Hạ'), 'bí mật POV không biết đã lọt vào prompt của Worker'); assert.ok(/bí mật chưa (được phép )?lộ/i.test(p0), 'phải có ràng buộc không lộ bí mật (không kèm nội dung)');
  });
  await t('G2 kết quả job ghi context THỰC TẾ: hash = hash(văn bản đã gửi), nguồn/lý do/bị loại, snapshot; text nằm trong prompt', async () => {
    const rec = jobA.resultChapter.adaptiveStats.plotContext; assert.ok(rec, 'adaptiveStats.plotContext trống'); assert.strictEqual(rec.hash, P.plotHash(rec.text)); assert.ok(promptsA[promptsA.length - 1].includes(rec.text), 'text ghi lại phải nằm nguyên văn trong prompt scene cuối (lần truy xuất cuối của job)'); assert.ok(promptsA.every(p => /BỐI CẢNH CỐT TRUYỆN TRUY XUẤT/.test(p)), 'MỌI prompt scene phải có khối Plot'); assert.ok(rec.log.length >= 2 && rec.log.every(l => l.side === 'worker' && l.hash), 'nhật ký từng lần truy xuất (kế hoạch + từng scene)');
    assert.ok(rec.items.length >= 3 && rec.items.every(i => i.id && i.reasons && i.reasons.length)); assert.ok(rec.excluded.some(e => e.reason === 'secret_not_allowed')); assert.strictEqual(rec.side, 'worker'); assert.strictEqual(rec.snapshot.jobId, 'plotA'); assert.strictEqual(rec.plotIndexVersion, rec.snapshot.plotIndexVersion);
  });
  await t('G1b/G6 Worker dùng snapshot: sửa Plot Index ở client SAU khi tạo job không làm đổi context job đã chạy; job mới thấy bản mới', async () => {
    const st = plotState(), snap = P.plotSnapshot(st, 'plotB'), blob = P.slimPlotForJob(st.plotContext); st.plotContext.index.mainArcs[0].summary = 'ĐÃ SỬA SAU KHI TẠO JOB'; P.plotAddItem(st, 'subplots', { name: 'Tuyến thêm sau', summary: 'x' });
    assert.ok(P.plotSnapshotStale(snap, st).stale, 'client phải báo snapshot cũ');
    const pr = []; h.reset(); h.planScenes = 1; h.setScript(rec => { if (rec.kind === 'scene') pr.push(rec.usr); return null; });
    const j = await h.runJob('plotB', { storyState: { plotContext: blob, plotSnapshot: snap, directive: 'Arc Sương Mù' } }); assert.strictEqual(j.status, 'completed');
    assert.ok(pr[0].includes('Điều tra tại thị trấn sương') && !pr[0].includes('ĐÃ SỬA SAU KHI TẠO JOB') && !pr[0].includes('Tuyến thêm sau'), 'job cũ không được trộn dữ liệu mới');
    const pr2 = []; h.reset(); h.planScenes = 1; h.setScript(rec => { if (rec.kind === 'scene') pr2.push(rec.usr); return null; });
    await h.runJob('plotB2', { storyState: { plotContext: P.slimPlotForJob(st.plotContext), plotSnapshot: P.plotSnapshot(st, 'plotB2'), directive: 'Arc Sương Mù' } }); assert.ok(pr2[0].includes('ĐÃ SỬA SAU KHI TẠO JOB'), 'job tiếp theo dùng phiên bản mới');
  });
  await t('G-same Worker chạy hai lần cùng dữ liệu => cùng context hash (ổn định, không phụ thuộc thời gian)', async () => {
    const st = plotState(), run = async id => { h.reset(); h.planScenes = 1; h.setScript(() => null); const j = await h.runJob(id, { storyState: { plotContext: P.slimPlotForJob(st.plotContext), directive: 'Arc Sương Mù' } }); return j.resultChapter.adaptiveStats.plotContext.hash; };
    assert.strictEqual(await run('plotC1'), await run('plotC2'));
  });
  await t('G-old Truyện cũ không có plotContext: prompt Worker không có khối Plot, không lỗi, adaptiveStats.plotContext = null', async () => {
    const pr = []; h.reset(); h.planScenes = 1; h.setScript(rec => { if (rec.kind === 'scene') pr.push(rec.usr); return null; }); const j = await h.runJob('plotOld', {}); assert.strictEqual(j.status, 'completed'); assert.ok(!/BỐI CẢNH CỐT TRUYỆN TRUY XUẤT/.test(pr[0])); assert.strictEqual(j.resultChapter.adaptiveStats.plotContext, null);
  });
  /* ---- khóa hồ sơ ở Worker (hậu kỳ) ---- */
  const mod = { exports: {} }, sandbox = { module: mod, exports: mod.exports, console, process, Buffer, setTimeout, clearTimeout, URL, AbortController, TextDecoder, TextEncoder, require: n => (n === '@netlify/blobs' ? { getStore() { }, connectLambda() { } } : require(n)), fetch: async () => { throw new Error('offline'); } };
  vm.createContext(sandbox); vm.runInContext(workerSrc + '\n;module.exports.__t={runUnifiedPostProcess,mergeCharacter};', sandbox); const T = mod.exports.__t;
  const src = 'Trần Thu Hà, một cô gái trẻ mặc áo dài trắng, đến muộn mười phút. Thu Hà cười gượng gạo và xin lỗi. Ông Bảy chủ quán đặt hai ly cà phê lên bàn.';
  const baseSt = locked => ({ chapters: [], mainCharProfile: { name: 'Lan', age: '25' }, characters: [{ id: 'c1', name: 'Trần Thu Hà', tier: 'supporting', coreLocked: true, relationships: [], history: [], lastAppearance: 1, mentalState: 'bình tĩnh', age: '24', profileLocked: locked }], locations: [], items: [], threads: [], timeline: [], foreshadowing: [], knowledgeLedger: [], statusState: { schemaVersion: 2, currentState: {}, longTerm: {}, characterStates: [], changeLog: [], conflicts: [] }, currentStatus: '', lastStatusChapter: 1, lastMemorySyncChapter: 1, nextChapterHint: '', canonVersion: 0 });
  const ai = { summary: '**Tóm tắt:** Thu Hà đến muộn.', characters: [{ id: 'c1', name: 'Trần Thu Hà', mentalState: 'ngượng ngùng, áy náy', chapterEvent: 'đến muộn', evidence: 'Thu Hà cười gượng gạo và xin lỗi.', stateEvidence: { mentalState: 'Thu Hà cười gượng gạo và xin lỗi.' } }], world: { locations: [], items: [], threads: [] }, status: { changes: {} }, memory: { events: [], foreshadowing: [], knowledge: [] }, continuityWarnings: [], nextChapterHint: '' };
  await t('B-Worker hậu kỳ Worker: hồ sơ KHÓA không bị ghi (mental/lastAppearance giữ nguyên); không khóa thì cập nhật bình thường', async () => {
    sandbox.callWithRetry = async () => ({ text: JSON.stringify(ai), finishReason: 'stop' });
    const free = baseSt(false); await T.runUnifiedPostProcess({ apiEndpoint: 'x', apiKey: 'k', model: 'm' }, { text: src, summary: '' }, 2, free); assert.ok(/ngượng/.test(free.characters[0].mentalState), 'đối chứng: không khóa thì phải cập nhật');
    const lk = baseSt(true); await T.runUnifiedPostProcess({ apiEndpoint: 'x', apiKey: 'k', model: 'm' }, { text: src, summary: '' }, 2, lk); assert.strictEqual(lk.characters[0].mentalState, 'bình tĩnh', 'Worker đã ghi vào hồ sơ KHÓA'); assert.strictEqual(lk.characters[0].lastAppearance, 1);
    assert.ok(lk.plotContext && lk.plotContext.blocked.some(b => b.name === 'Trần Thu Hà' && b.by === 'worker'), 'phải ghi nhận lần ghi bị chặn');
    const direct = baseSt(true); const r = T.mergeCharacter(direct, { name: 'Trần Thu Hà', age: '99', personality: 'x' }, 3, src); assert.strictEqual(r.blockedLocked, true); assert.strictEqual(direct.characters[0].age, '24');
  });
  /* ---- dùng chung mã ---- */
  await t('Parity: Plot Engine nằm trong SHARED-CORE (cùng bản ở client và worker); buildContextBlock của cả hai gọi cùng plotContextForChapter; hai nơi có khóa hồ sơ', () => {
    for (const fn of ['plotRetrieve', 'plotWriteItem', 'plotApplyEvolution', 'plotRunIndexing', 'plotContextForChapter', 'characterWriteBlocked']) { assert.ok(workerSrc.includes('function ' + fn + '('), 'worker thiếu ' + fn); assert.ok(clientSrc.includes('function ' + fn + '('), 'client thiếu ' + fn); }
    const cut = s => s.slice(s.indexOf('function plotHash('), s.indexOf('function plotChapterRecord(')); assert.strictEqual(cut(workerSrc), cut(clientSrc), 'lõi Plot ở client và worker phải GIỐNG HỆT');
    const bc = s => { const i = s.indexOf('function buildContextBlock('); return s.slice(i, s.indexOf('\n}\n', i) + 3); }; assert.ok(bc(workerSrc).includes('plotContextForChapter(') && bc(clientSrc).includes('plotContextForChapter('), 'buildContextBlock phải nhúng Plot Index ở cả hai'); assert.strictEqual(bc(workerSrc), bc(clientSrc));
    assert.ok(/characterWriteBlocked\(state, cleanName\)/.test(clientSrc) && /characterWriteBlocked\(state, name\)/.test(workerSrc));
    const ev = s => /plotEvolveAfterCanon/.test(s); assert.ok(ev(clientSrc), 'client phải gọi Plot Evolution sau Sync Canon');
  });
  console.log('v14_11_2 worker plot: ' + pass + ' PASS, ' + fail + ' FAIL (mock Worker harness, không gọi model thật)'); process.exit(fail ? 1 : 0);
})();
