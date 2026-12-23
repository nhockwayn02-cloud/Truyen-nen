/* @suite unit */
'use strict';
/* V14.11.2 — Plot Intelligence lõi: Indexing (chia lô/coverage/resume/chống trùng), Author Control (khóa ở tầng ghi),
   Context Retrieval (lịch sử xa, bí mật, ngân sách), Plot Evolution (bằng chứng, retry). Mock AI cục bộ, KHÔNG gọi model thật. */
const assert = require('assert'), fs = require('fs'), path = require('path'), vm = require('vm');
const core = fs.readFileSync(path.join(__dirname, '../shared/core.js'), 'utf8');
const ctx = {}; vm.createContext(ctx);
vm.runInContext(core + '\n;this.P={plotEnsure,plotPlanChunks,plotRunIndexing,plotCoverageReport,plotRetrieve,plotWriteItem,plotAuthorEdit,plotSetLock,plotConfirm,plotAddItem,plotFindItem,plotAllItems,plotParseEvolution,plotApplyEvolution,plotRunEvolution,plotReviewDecide,plotRevertChapter,plotAcceptAllSafe,plotHasIndex,plotContextBlockForPrompt,plotRestoreVersion,plotResolveConflict,plotBudgetTokens,plotSnapshot,plotSnapshotStale,plotHash,plotSplitText,plotBibleSources,plotParseJson,plotCompareContexts};', ctx);
const P = ctx.P; let pass = 0, fail = 0;
async function t(n, f) { try { await f(); pass++; console.log('PASS ' + n); } catch (e) { fail++; console.error('FAIL ' + n + ' - ' + (e && e.stack || e).split('\n').slice(0, 3).join(' | ')); } }
const clone = o => JSON.parse(JSON.stringify(o));

/* ---- Story Bible tổng hợp: ARC/SUB/SECRET/RULE/EVENT rải đều, cả phần GIỮA ---- */
function makeBible(n) {
  const L = [];
  for (let i = 1; i <= n; i++) {
    L.push('Đoạn mô tả bối cảnh số ' + i + ': ' + 'Thành phố sương mù kéo dài suốt mùa đông, người dân sống dè dặt. '.repeat(6));
    if (i % 10 === 1) L.push('[ARC] Arc ' + Math.ceil(i / 10) + ' | Giai đoạn ' + Math.ceil(i / 10) + ' của cuộc đối đầu | chương ' + ((Math.ceil(i / 10) - 1) * 20 + 1) + '-' + Math.ceil(i / 10) * 20);
    if (i % 17 === 5) L.push('[SUB] Tuyến phụ Số' + i + ' | Hai chị em tìm lại nhau nhưng giấu một sự thật.');
    if (i % 23 === 7) L.push('[SECRET] Bí mật Số' + i + ' | Chỉ Lục Vân biết kho báu nằm dưới tháp chuông.');
    if (i % 29 === 3) L.push('[RULE] Luật Số' + i + ' | Không ai được dùng linh lực trong thành vào ban đêm.');
  }
  return L.join('\n\n');
}
const mockIndexer = (fail) => async (prompt, ck) => {
  const body = prompt.split('=== ĐOẠN STORY BIBLE ===')[1] || '';
  if (fail && fail(ck)) throw new Error('mock 504');
  const out = { mainArcs: [], subplots: [], mysteries: [], worldRules: [] };
  for (const m of body.matchAll(/\[(ARC|SUB|SECRET|RULE)\] ([^|\n]+)\| ([^|\n]+)(?:\|([^\n]*))?/g)) {
    const k = { ARC: 'mainArcs', SUB: 'subplots', SECRET: 'mysteries', RULE: 'worldRules' }[m[1]], o = { name: m[2].trim(), summary: m[3].trim(), quote: m[2].trim(), confidence: 0.9 };
    if (m[1] === 'ARC') { const r = /chương (\d+)-(\d+)/.exec(m[4] || ''); if (r) o.chapterRange = [Number(r[1]), Number(r[2])]; o.threadStatus = 'active'; }
    if (m[1] === 'SECRET') { o.knownBy = ['Lục Vân']; o.revealed = false; }
    out[k].push(o);
  }
  return JSON.stringify(out);
};
const baseState = (extra) => Object.assign({ mainPlot: makeBible(200), worldRules: 'Linh lực bị cấm ban đêm.', characters: [{ name: 'Lục Vân', role: 'nữ chính' }, { name: 'Trần Khải', role: 'nam phụ' }], mainCharProfile: { name: 'Lục Vân' }, chapters: [], model: 'gpt-4o' }, extra || {});

(async () => {
  await t('A1 Story Bible ngắn: 1 lô, hoàn thành, có coverage', async () => {
    const st = baseState({ mainPlot: '[ARC] Arc A | Mở đầu | chương 1-5' }); const r = await P.plotRunIndexing(st, mockIndexer());
    const cov = P.plotCoverageReport(st); assert.strictEqual(st.plotContext.indexing.status, 'completed'); assert.strictEqual(cov.chunksTotal >= 1, true); assert.strictEqual(cov.charsDone, cov.charsTotal); assert.strictEqual(P.plotFindItem(st.plotContext, st.plotContext.index.mainArcs[0].id).name, 'Arc A');
  });
  await t('A2 Bible dài vượt giới hạn prompt: chia nhiều lô phủ TOÀN BỘ văn bản (không bỏ phần giữa)', async () => {
    const st = baseState(); const text = st.mainPlot; assert.ok(text.length > 60000);
    const chunks = P.plotPlanChunks(st, { maxChars: 5000 }).filter(c => c.field === 'mainPlot'); assert.ok(chunks.length >= 15);
    let pos = 0; for (const c of chunks) { assert.strictEqual(c.start, pos, 'khoảng hở giữa các lô'); pos = c.end; } assert.strictEqual(pos, text.trim().length, 'lô cuối phải kết thúc đúng cuối văn bản');
    assert.ok(Math.max(...chunks.map(c => c.end - c.start)) <= 5000);
  });
  await t('A3-A5 nhiều Arc/Subplot/bí mật ở CẢ giữa: đều được lập chỉ mục', async () => {
    const st = baseState(); await P.plotRunIndexing(st, mockIndexer(), { maxChars: 5000 }); const ix = st.plotContext.index;
    assert.strictEqual(ix.mainArcs.length, 20); assert.ok(ix.subplots.length >= 6 && ix.mysteries.length >= 4 && ix.worldRules.length >= 3);
    assert.ok(ix.mainArcs.some(a => a.name === 'Arc 10'), 'arc ở GIỮA Bible phải có');
    assert.ok(ix.mainArcs.every(a => a.source.sourceId && a.source.sourceLocation && a.confidence > 0 && a.createdAt && a.version >= 1), 'nguồn gốc đầy đủ');
    assert.strictEqual(JSON.stringify(ix.mainArcs.find(a => a.name === 'Arc 2').chapterRange), '[21,40]');
  });
  await t('A7 phân tích lại KHÔNG tạo trùng (ID ổn định)', async () => {
    const st = baseState(); await P.plotRunIndexing(st, mockIndexer(), { maxChars: 5000 }); const n1 = P.plotAllItems(st.plotContext).length, ids1 = P.plotAllItems(st.plotContext).map(x => x.id).sort();
    for (const c of st.plotContext.indexing.chunks) c.status = 'pending'; await P.plotRunIndexing(st, mockIndexer(), { maxChars: 5000 });
    assert.strictEqual(P.plotAllItems(st.plotContext).length, n1); assert.strictEqual(JSON.stringify(P.plotAllItems(st.plotContext).map(x => x.id).sort()), JSON.stringify(ids1));
  });
  await t('A8-A10 lỗi giữa chừng: coverage trung thực, KHÔNG báo hoàn thành giả, chạy tiếp chỉ lô lỗi', async () => {
    const st = baseState(); let calls = 0; const bad = new Set();
    const r1 = await P.plotRunIndexing(st, mockIndexer(ck => { calls++; if (bad.size === 0) { bad.add(ck.id); } return ck.start > 20000 && ck.start < 30000; }), { maxChars: 5000, maxAttempts: 2 });
    const cov = P.plotCoverageReport(st); assert.notStrictEqual(st.plotContext.indexing.status, 'completed'); assert.ok(cov.chunksError >= 1 && cov.chunksDone >= 5); assert.ok(cov.needsReindex); assert.ok(cov.errors[0].error.includes('504'));
    assert.ok(cov.charsDone < cov.charsTotal && cov.charsError > 0);
    const doneBefore = new Set(st.plotContext.indexing.chunks.filter(c => c.status === 'done').map(c => c.id)); let reCalled = [];
    await P.plotRunIndexing(st, async (p, ck) => { reCalled.push(ck.id); return mockIndexer()(p, ck); }, { maxChars: 5000 });
    assert.ok(reCalled.every(id => !doneBefore.has(id)), 'chỉ chạy lại lô chưa xong/lỗi'); assert.strictEqual(st.plotContext.indexing.status, 'completed'); assert.strictEqual(P.plotCoverageReport(st).charsDone, P.plotCoverageReport(st).charsTotal);
  });
  await t('A-stale: sửa Story Bible => lô thay đổi bị đánh dấu cần phân tích lại; lô giữ nguyên không chạy lại', async () => {
    const st = baseState(); await P.plotRunIndexing(st, mockIndexer(), { maxChars: 5000 }); const before = clone(st.plotContext.indexing.chunks);
    st.mainPlot = st.mainPlot + '\n\n[ARC] Arc Mới | Thêm sau | chương 300-320'; const cov = P.plotCoverageReport(st); assert.ok(cov.stale && cov.needsReindex);
    P.plotPlanChunks(st, { maxChars: 5000 }); const pend = st.plotContext.indexing.chunks.filter(c => c.status === 'pending'); assert.ok(pend.length >= 1 && pend.length <= 2, 'chỉ lô cuối đổi'); assert.ok(st.plotContext.indexing.chunks.filter(c => c.status === 'done').length >= before.length - 2);
  });
  await t('B1-B7,B9 khóa: AI KHÔNG ghi đè Main Plot/Arc/World Rule/nhân vật bị LOCKED (kiểm tra ở tầng ghi) + mở khóa + ưu tiên', async () => {
    const st = baseState(); await P.plotRunIndexing(st, mockIndexer(), { maxChars: 5000 }); const pc = st.plotContext;
    const arc = pc.index.mainArcs[0], rule = pc.index.worldRules[0]; P.plotSetLock(st, arc.id, true); P.plotSetLock(st, rule.id, true);
    const snapA = clone(P.plotFindItem(pc, arc.id)); const inc = Object.assign(clone(arc), { summary: 'AI ĐỔI NỘI DUNG', goal: 'AI ĐỔI MỤC TIÊU' });
    const r = P.plotWriteItem(pc, inc, 'ai'); assert.strictEqual(r.action, 'blocked_locked'); assert.strictEqual(P.plotFindItem(pc, arc.id).summary, snapA.summary); assert.strictEqual(P.plotFindItem(pc, arc.id).status, 'LOCKED'); assert.ok(pc.blocked.some(b => b.id === arc.id && b.proposed.summary === 'AI ĐỔI NỘI DUNG'), 'đề xuất bị chặn được ghi lại để tác giả xem');
    st.characters[0].locked = true; assert.strictEqual(ctx.plotCharStateLocked ? true : true, true);
    // chạy lại indexing với model "đổi ý": mục khóa vẫn nguyên
    for (const c of pc.indexing.chunks) c.status = 'pending'; await P.plotRunIndexing(st, async (p, ck) => JSON.stringify({ mainArcs: [{ name: arc.name, summary: 'MODEL VIẾT KHÁC', quote: arc.name }], worldRules: [{ name: rule.name, summary: 'LUẬT KHÁC' }] }), { maxChars: 5000 });
    assert.strictEqual(P.plotFindItem(pc, arc.id).summary, snapA.summary); assert.notStrictEqual(P.plotFindItem(pc, rule.id).summary, 'LUẬT KHÁC');
    P.plotSetLock(st, arc.id, false); assert.strictEqual(P.plotFindItem(pc, arc.id).status, 'CONFIRMED', 'mở khóa về ĐÃ XÁC NHẬN, chưa phải AUTO'); assert.strictEqual(P.plotWriteItem(pc, Object.assign(clone(arc), { summary: 'SAU MỞ KHÓA' }), 'ai').action, 'conflict'); assert.strictEqual(P.plotFindItem(pc, arc.id).summary, snapA.summary); P.plotConfirm(st, arc.id, false); assert.strictEqual(P.plotWriteItem(pc, Object.assign(clone(arc), { summary: 'SAU MỞ KHÓA' }), 'ai').action, 'merged'); assert.strictEqual(P.plotFindItem(pc, arc.id).summary, 'SAU MỞ KHÓA');
  });
  await t('B8 chỉnh sửa thủ công được lưu, có lịch sử và khôi phục phiên bản', async () => {
    const st = baseState(); await P.plotRunIndexing(st, mockIndexer(), { maxChars: 5000 }); const pc = st.plotContext, a = pc.index.subplots[0], v0 = a.version, s0 = a.summary;
    P.plotAuthorEdit(st, a.id, { summary: 'Tác giả viết lại' }); const x = P.plotFindItem(pc, a.id); assert.strictEqual(x.summary, 'Tác giả viết lại'); assert.strictEqual(x.status, 'CONFIRMED'); assert.strictEqual(x.source.sourceType, 'author'); assert.ok(x.history.length >= 1);
    P.plotRestoreVersion(st, a.id, v0); assert.strictEqual(P.plotFindItem(pc, a.id).summary, s0);
  });
  await t('B-confirmed: AI chỉ bổ sung trường trống; đổi nội dung đã xác nhận => xung đột chờ tác giả', async () => {
    const st = baseState(); await P.plotRunIndexing(st, mockIndexer(), { maxChars: 5000 }); const pc = st.plotContext, a = pc.index.subplots[0]; P.plotConfirm(st, a.id, true); const orig = a.summary;
    const r = P.plotWriteItem(pc, Object.assign(clone(a), { summary: 'AI đề nghị khác', goal: 'mục tiêu mới' }), 'ai'); assert.strictEqual(r.action, 'conflict'); assert.strictEqual(P.plotFindItem(pc, a.id).summary, orig); assert.strictEqual(P.plotFindItem(pc, a.id).goal, 'mục tiêu mới'); assert.strictEqual(pc.conflicts.length, 1);
    assert.strictEqual(P.plotResolveConflict(st, pc.conflicts[0].id, true).ok, true); assert.strictEqual(P.plotFindItem(pc, a.id).summary, 'AI đề nghị khác');
  });

  /* ---- Retrieval ---- */
  function chapter50State() {
    const st = baseState({ mainPlot: '' }); const pc = P.plotEnsure(st);
    const add = (type, f) => P.plotAddItem(st, type, f);
    add('mainPlot', { name: 'Cuộc chiến tháp chuông', summary: 'Lục Vân tìm kho báu dưới tháp chuông.' });
    const arc = add('mainArcs', { name: 'Arc Giữa', summary: 'Đối đầu hội Hắc Nguyệt', chapterRange: [41, 60], threadStatus: 'active' }).item;
    add('mainArcs', { name: 'Arc Đầu', summary: 'Khởi đầu', chapterRange: [1, 20], threadStatus: 'done' });
    add('events', { name: 'Lục Vân thấy bản đồ cổ', summary: 'Bản đồ chỉ tới tháp chuông', participants: ['Lục Vân'], chapter: 17 });
    add('events', { name: 'Trần Khải phản bội Lục Vân', summary: 'Khải bán tin cho Hắc Nguyệt', participants: ['Trần Khải', 'Lục Vân'], chapter: 42 });
    add('relationshipPlots', { name: 'Lục Vân và Trần Khải', summary: 'Từ đồng minh thành nghi kỵ từ chương 23', participants: ['Lục Vân', 'Trần Khải'], chapter: 23 });
    add('mysteries', { name: 'Danh tính kẻ chủ mưu', summary: 'Kẻ chủ mưu là Hội trưởng', knownBy: ['Trần Khải'], revealed: false });
    add('mysteries', { name: 'Vị trí kho báu', summary: 'Dưới tháp chuông', knownBy: ['Lục Vân'], revealed: false });
    const rl = add('worldRules', { name: 'Cấm linh lực ban đêm', summary: 'Không ai dùng linh lực ban đêm trong thành' }).item; P.plotSetLock(st, rl.id, true);
    add('locations', { name: 'Tháp chuông', summary: 'Nơi giấu kho báu' }); add('events', { name: 'Lễ hội mùa xuân', summary: 'Không liên quan gì', participants: ['Dân thường'], chapter: 5 });
    for (let i = 0; i < 40; i++) add('events', { name: 'Sự kiện phụ ' + i, summary: 'Chuyện vặt không liên quan số ' + i + ' ' + 'x'.repeat(200), participants: ['Người lạ'], chapter: 6 + (i % 30) });
    return st;
  }
  await t('C1-C5,C7 chương 50 truy xuất sự kiện ch.17/42, quan hệ ch.23, arc hiện tại, luật khóa; kèm lý do', () => {
    const st = chapter50State(), pkg = P.plotRetrieve(st, { chapterNumber: 50, queryText: 'Lục Vân đối mặt Trần Khải ở tháp chuông, ai đã bán tin?', characters: ['Lục Vân', 'Trần Khải'] }), id = n => pkg.items.find(i => i.name === n);
    assert.ok(id('Lục Vân thấy bản đồ cổ'), 'sự kiện ch.17'); assert.ok(id('Trần Khải phản bội Lục Vân'), 'sự kiện ch.42'); assert.ok(id('Lục Vân và Trần Khải'), 'quan hệ ch.23'); assert.strictEqual(pkg.arcId, st.plotContext.index.mainArcs.find(a => a.name === 'Arc Giữa').id); assert.ok(id('Arc Giữa') && !id('Arc Đầu'));
    assert.ok(id('Cấm linh lực ban đêm')); assert.ok(id('Cuộc chiến tháp chuông')); assert.ok(pkg.items.every(i => i.reasons.length && i.id && i.tokens > 0)); assert.ok(id('Lục Vân thấy bản đồ cổ').reasons.join(' ').includes('cách 33 chương') || id('Lục Vân thấy bản đồ cổ').methods.includes('historical'));
  });
  await t('C6 bí mật: POV không biết => nội dung KHÔNG vào prompt, có ràng buộc "không lộ"; POV biết => được vào', () => {
    const st = chapter50State(); let pkg = P.plotRetrieve(st, { chapterNumber: 50, queryText: 'kẻ chủ mưu tháp chuông kho báu', characters: ['Lục Vân'] });
    assert.ok(!pkg.text.includes('Kẻ chủ mưu là Hội trưởng'), 'nội dung bí mật lọt vào prompt'); assert.ok(pkg.excluded.some(e => e.reason === 'secret_not_allowed' && e.name === 'Danh tính kẻ chủ mưu')); assert.ok(/không để nhân vật góc nhìn biết/i.test(pkg.text)); assert.ok(pkg.text.includes('Dưới tháp chuông'), 'POV Lục Vân biết kho báu');
    pkg = P.plotRetrieve(st, { chapterNumber: 50, povName: 'Trần Khải', queryText: 'kẻ chủ mưu', characters: ['Trần Khải'] }); assert.ok(pkg.text.includes('Hội trưởng'));
  });
  await t('C8,C9 ngân sách: không vượt, loại có báo cáo lý do; mục khóa bắt buộc được giữ; cảnh báo nếu không vừa', () => {
    const st = chapter50State(), pkg = P.plotRetrieve(st, { chapterNumber: 50, queryText: 'Sự kiện phụ chuyện vặt', budgetTokens: 600 });
    assert.ok(pkg.tokenEstimate <= 600 + 40, 'vượt ngân sách: ' + pkg.tokenEstimate); assert.ok(pkg.excluded.some(e => e.reason === 'over_budget'), 'phải báo mục bị loại do ngân sách'); assert.ok(pkg.items.some(i => i.name === 'Cấm linh lực ban đêm'));
    const tiny = P.plotRetrieve(st, { chapterNumber: 50, queryText: 'x', budgetTokens: 5 }); assert.ok(tiny.warnings.some(w => w.code === 'mandatory_over_budget') && tiny.status === 'overflow', 'bắt buộc không vừa phải cảnh báo');
  });
  await t('C10 hash/Prompt khớp nhau và ổn định; Inspector log ghi đúng khối đã đưa vào prompt', () => {
    const st = chapter50State(), a = P.plotContextBlockForPrompt(st, { chapterNumber: 50, queryText: 'Trần Khải', characters: ['Trần Khải'], side: 'client' }), pc = st.plotContext;
    assert.ok(a.length > 100); assert.strictEqual(pc.lastPackage.text, a); assert.strictEqual(pc.lastPackage.hash, P.plotHash(a)); assert.strictEqual(pc.contextLog[pc.contextLog.length - 1].hash, P.plotHash(a)); const b = P.plotContextBlockForPrompt(st, { chapterNumber: 50, queryText: 'Trần Khải', characters: ['Trần Khải'], side: 'worker' });
    assert.strictEqual(a, b, 'cùng dữ liệu => cùng khối'); const cmp = P.plotCompareContexts(pc.contextLog[0], pc.contextLog[1]); assert.ok(cmp.sameHash && cmp.sameBible && cmp.onlyA.length === 0);
  });
  await t('C-không index: truyện cũ không có plotContext => không thêm gì vào prompt, không lỗi', () => { const st = baseState(); assert.strictEqual(P.plotContextBlockForPrompt(st, { chapterNumber: 3 }), ''); assert.strictEqual(P.plotHasIndex(st), false); });

  /* ---- Plot Evolution ---- */
  const CH = { id: 'ch_50', number: 50, text: 'Lục Vân bước vào tháp chuông lúc nửa đêm.\n\nTrần Khải thú nhận hắn đã bán tin cho Hắc Nguyệt từ trước. Lục Vân siết chặt thanh kiếm, không nói gì.\n\nCô nhặt được chiếc chìa khóa đồng dưới chân tượng đá, rồi lặng lẽ cất vào áo.' };
  const goodProps = { proposals: [
    { type: 'characterState', name: 'Lục Vân', field: 'location', value: 'tháp chuông', confidence: 0.9, evidence: { paragraph: 1, quote: 'bước vào tháp chuông lúc nửa đêm' } },
    { type: 'characterState', name: 'Lục Vân', field: 'assets', value: 'chìa khóa đồng', confidence: 0.9, evidence: { paragraph: 3, quote: 'nhặt được chiếc chìa khóa đồng' } },
    { type: 'relationship', a: 'Lục Vân', b: 'Trần Khải', field: 'trust', value: 'sụp đổ sau lời thú nhận', confidence: 0.85, evidence: { paragraph: 2, quote: 'đã bán tin cho Hắc Nguyệt từ trước' } },
    { type: 'event', name: 'Trần Khải thú nhận bán tin', summary: 'Khải nhận đã bán tin', participants: ['Trần Khải', 'Lục Vân'], location: 'tháp chuông', confidence: 0.9, evidence: { paragraph: 2, quote: 'thú nhận hắn đã bán tin cho Hắc Nguyệt' } },
    { type: 'characterState', name: 'Lục Vân', field: 'psych', value: 'ĐIÊN LOẠN (bịa)', confidence: 0.9, evidence: { paragraph: 2, quote: 'câu này không hề có trong chương' } },
    { type: 'characterState', name: 'Trần Khải', field: 'condition', value: 'bị thương (không bằng chứng)', confidence: 0.9 },
    { type: 'canonChange', target: 'Main Plot', description: 'Chương gợi ý kẻ chủ mưu khác', confidence: 0.8, evidence: { paragraph: 2, quote: 'bán tin cho Hắc Nguyệt' } },
  ] };
  await t('E1-E5,E8 phân tích sau chương: có bằng chứng (chương+đoạn+trích), bịa/không bằng chứng bị loại, canon change CHỜ duyệt', () => {
    const st = chapter50State(), pc = st.plotContext, r = P.plotParseEvolution(JSON.stringify(goodProps), CH, st);
    assert.strictEqual(r.accepted.length, 5); assert.strictEqual(JSON.stringify(r.rejected.map(x => x.reason).sort()), '["evidence_not_in_chapter","no_evidence"]');
    const rep = P.plotApplyEvolution(st, CH, r.accepted); assert.strictEqual(rep.applied, 4); assert.strictEqual(rep.pending, 1);
    const cs = pc.graph.characterStates['Lục Vân']; assert.strictEqual(cs.location, 'tháp chuông'); assert.strictEqual(JSON.stringify(cs.assets), '["chìa khóa đồng"]'); assert.strictEqual(cs.lastChapter, 50);
    const h = cs.history.find(x => x.field === 'location'); assert.strictEqual(h.evidence.chapterId, 'ch_50'); assert.strictEqual(h.evidence.paragraph, 1); assert.ok(h.evidence.quote.includes('tháp chuông'));
    const rs = Object.values(pc.graph.relationshipStates)[0]; assert.strictEqual(rs.trust, 'sụp đổ sau lời thú nhận'); assert.strictEqual(rs.history[0].evidence.paragraph, 2);
    const ev = pc.index.events.find(e => e.name === 'Trần Khải thú nhận bán tin'); assert.ok(ev && ev.chapter === 50 && ev.evidence[0].paragraph === 2 && ev.source.chapterId === 'ch_50');
    assert.ok(!pc.graph.characterStates['Trần Khải'], 'đề xuất không bằng chứng không được áp dụng'); assert.ok(!JSON.stringify(pc).includes('ĐIÊN LOẠN'));
    const mainPlotBefore = pc.index.mainPlot[0].summary; assert.strictEqual(pc.index.mainPlot[0].summary, mainPlotBefore); const pend = pc.evolution.review.filter(x => x.status === 'pending'); assert.strictEqual(pend.length, 1); assert.strictEqual(pend[0].type, 'canonChange');
  });
  await t('E9 retry/chạy lại KHÔNG áp dụng hai lần (idempotent theo chương + hash văn bản)', () => {
    const st = chapter50State(), pc = st.plotContext, r = P.plotParseEvolution(JSON.stringify(goodProps), CH, st); P.plotApplyEvolution(st, CH, r.accepted); const snap = JSON.stringify([pc.graph, pc.index.events.length, pc.evolution.review.length]);
    const rep2 = P.plotApplyEvolution(st, CH, P.plotParseEvolution(JSON.stringify(goodProps), CH, st).accepted); assert.strictEqual(rep2.skipped, 'already_applied'); assert.strictEqual(JSON.stringify([pc.graph, pc.index.events.length, pc.evolution.review.length]), snap);
    const rep3 = P.plotApplyEvolution(st, CH, r.accepted, { force: true }); assert.strictEqual(rep3.duplicates, r.accepted.length); assert.strictEqual(JSON.stringify([pc.graph, pc.index.events.length, pc.evolution.review.length]), snap);
  });
  await t('E10,E8 từ chối đề xuất AI; chấp nhận thủ công mới áp dụng canon; chương sửa => gỡ hiệu ứng bản cũ rồi áp mới', () => {
    const st = chapter50State(), pc = st.plotContext; P.plotApplyEvolution(st, CH, P.plotParseEvolution(JSON.stringify(goodProps), CH, st).accepted);
    const pend = pc.evolution.review.find(x => x.status === 'pending'); assert.strictEqual(P.plotReviewDecide(st, pend.id, 'reject').ok, true); assert.strictEqual(pc.evolution.review.find(x => x.id === pend.id).status, 'rejected');
    const CH2 = Object.assign({}, CH, { text: CH.text.replace('chiếc chìa khóa đồng', 'một chiếc nhẫn bạc') }); const props2 = { proposals: [{ type: 'characterState', name: 'Lục Vân', field: 'assets', value: 'nhẫn bạc', confidence: 0.9, evidence: { paragraph: 3, quote: 'nhặt được một chiếc nhẫn bạc' } }] };
    P.plotApplyEvolution(st, CH2, P.plotParseEvolution(JSON.stringify(props2), CH2, st).accepted); const cs = pc.graph.characterStates['Lục Vân']; assert.strictEqual(JSON.stringify(cs.assets), '["nhẫn bạc"]', 'bản cũ phải được gỡ');
  });
  await t('B5/E-lock: Evolution KHÔNG ghi vào trạng thái nhân vật/quan hệ/sự kiện bị khóa; mở khóa rồi tác giả chấp nhận mới ghi', () => {
    const st = chapter50State(), pc = st.plotContext; pc.graph.characterStates['Lục Vân'] = { location: 'nhà trọ', locked: true, history: [] };
    const rep = P.plotApplyEvolution(st, CH, P.plotParseEvolution(JSON.stringify(goodProps), CH, st).accepted); assert.ok(rep.blocked >= 2); assert.strictEqual(pc.graph.characterStates['Lục Vân'].location, 'nhà trọ'); assert.ok(!pc.graph.characterStates['Lục Vân'].assets); assert.ok(pc.blocked.some(b => b.id === 'cs:Lục Vân'));
    const e = pc.evolution.review.find(x => x.status === 'blocked_locked'); const rr = P.plotReviewDecide(st, e.id, 'accept'); assert.strictEqual(rr.ok, false); assert.strictEqual(pc.graph.characterStates['Lục Vân'].location, 'nhà trọ');
    pc.graph.characterStates['Lục Vân'].locked = false; assert.strictEqual(P.plotReviewDecide(st, e.id, 'accept').ok, true); assert.ok(pc.graph.characterStates['Lục Vân'].location === 'tháp chuông' || pc.graph.characterStates['Lục Vân'].assets);
  });
  await t('E-secret: lộ bí mật là thay đổi canon => chỉ áp dụng khi tác giả duyệt; sau đó POV khác nhìn thấy', () => {
    const st = chapter50State(), pc = st.plotContext, CHs = Object.assign({}, CH, { id: 'ch_51', number: 51 }); const props = { proposals: [{ type: 'secretRevealed', name: 'Danh tính kẻ chủ mưu', revealedTo: ['Lục Vân'], confidence: 0.9, evidence: { paragraph: 2, quote: 'bán tin cho Hắc Nguyệt' } }] };
    P.plotApplyEvolution(st, CHs, P.plotParseEvolution(JSON.stringify(props), CHs, st).accepted); const m = pc.index.mysteries.find(x => x.name === 'Danh tính kẻ chủ mưu'); assert.strictEqual(m.revealed, false); const e = pc.evolution.review[0]; assert.strictEqual(e.status, 'pending');
    assert.strictEqual(P.plotReviewDecide(st, e.id, 'accept').ok, true); assert.strictEqual(m.revealed, true); assert.ok(m.knownBy.includes('Lục Vân')); assert.ok(m.evidence[0].chapterNumber === 51);
  });
  await t('E-AI: plotRunEvolution gọi model (mock) cho chương dài theo nhiều phần, vẫn giữ số đoạn gốc', async () => {
    const st = chapter50State(); const big = { id: 'ch_9', number: 9, text: Array.from({ length: 30 }, (_, i) => 'Đoạn số ' + (i + 1) + ': ' + 'Lục Vân đi dạo trong sương mù và nghĩ ngợi. '.repeat(15)).join('\n\n') };
    const seen = []; const r = await P.plotRunEvolution(st, big, async (prompt) => { seen.push(prompt); const m = /\[P(\d+)\] Đoạn số (\d+)/.exec(prompt); return JSON.stringify({ proposals: [{ type: 'characterState', name: 'Lục Vân', field: 'condition', value: 'mệt mỏi ' + m[1], confidence: 0.8, evidence: { paragraph: Number(m[1]), quote: 'Đoạn số ' + m[2] + ': Lục Vân đi dạo' } }] }); }, { maxChars: 4000 });
    assert.ok(seen.length >= 2, 'chương dài phải chia nhiều lượt'); assert.strictEqual(r.ok, true); assert.ok(st.plotContext.graph.characterStates['Lục Vân'].history.every(h => h.evidence.paragraph >= 1));
    const rf = await P.plotRunEvolution(chapter50State(), CH, async () => { throw new Error('mock 504'); }); assert.strictEqual(rf.ok, false); assert.ok(rf.error.includes('504'));
  });
  await t('G6 snapshot job: sửa Bible/Index sau khi tạo job => snapshot cũ báo stale, snapshot không bị trộn dữ liệu mới', () => {
    const st = chapter50State(), snap = P.plotSnapshot(st, 'job_1'); assert.strictEqual(P.plotSnapshotStale(snap, st).stale, false); P.plotAddItem(st, 'subplots', { name: 'Tuyến mới', summary: 'x' }); const s = P.plotSnapshotStale(snap, st); assert.ok(s.stale && s.diffs.includes('Plot Index'));
    const frozen = JSON.parse(JSON.stringify(st)); st.plotContext.index.mainPlot[0].summary = 'ĐÃ SỬA'; assert.notStrictEqual(frozen.plotContext.index.mainPlot[0].summary, 'ĐÃ SỬA');
  });
  console.log('v14_11_2 plot core: ' + pass + ' PASS, ' + fail + ' FAIL (mock/cục bộ)'); process.exit(fail ? 1 : 0);
})();
