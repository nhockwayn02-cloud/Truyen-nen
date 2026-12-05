// V14.8.10: văn bản cuối = nguồn chuẩn số từ/completion; chính sách số từ thống nhất; trạng thái hậu kỳ trung thực. CHỈ mock.
const fs = require('fs'), vm = require('vm'), path = require('path'), assert = require('assert');
const ROOT = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');
const loadCore = () => { const sb = { console }; vm.createContext(sb); vm.runInContext(read('shared/core.js') + '\n;this.__c={countWords,chapterWordLimits,chapterWordPolicy,evaluateWordPolicy,finalChapterWordCount,decideChapterCompletion,syncChapterFinalMetrics,chapterCanonBlockReason,chapterTextHash,applyManualAcceptance,invalidateStaleAcceptance,summarizePostProcessTasks,recordPostProcessTask,postProcessTaskStatus,reevaluateChapterCompletion};', sb); return sb.__c; };
const C = loadCore();
const words = (n, tag) => Array.from({ length: n }, (_, i) => (tag || 'w') + (i % 97)).join(' ') + '.';
const clone = x => JSON.parse(JSON.stringify(x));
let pass = 0, fail = 0; const t = async (name, fn) => { try { await fn(); pass++; console.log('  ok  ' + name); } catch (e) { fail++; console.log('  FAIL ' + name + '\n      ' + (e && e.message)); } };
const ledger = (n, done) => Array.from({ length: n }, (_, i) => ({ sceneId: 'S' + (i + 1), targetWords: 1000, actualWords: i < done ? 1000 : 0, status: i < done ? 'accepted' : 'pending', missingBeats: [] }));

(async () => {
  console.log('Nhóm A — Final Text Integrity');
  await t('A1 sinh xong: wordCount tính từ văn bản thực, không lấy AdaptiveStats', () => {
    const ch = { text: words(6287), wordCount: 4056, adaptiveStats: { words: 4056, scenes: 3, plannedScenes: 4, sceneLedger: ledger(4, 3) } };
    C.syncChapterFinalMetrics(ch, { minChapterWords: 3500 });
    assert.strictEqual(ch.wordCount, 6287); assert.strictEqual(ch.adaptiveStats.words, 4056, 'thống kê sinh giữ nguyên'); assert.strictEqual(ch.adaptiveStats.finalWords, 6287);
    assert.strictEqual(C.finalChapterWordCount(ch), 6287);
  });
  const mkComplete = n => { const text = words(n); return { text, wordCount: n, status: 'DRAFTED', adaptiveStats: { scenes: 4, plannedScenes: 4, sceneLedger: ledger(4, 4) }, completion: Object.assign({ textHash: C.chapterTextHash(text) }, C.decideChapterCompletion({ wordCount: n, policy: C.chapterWordPolicy({ minChapterWords: 5000 }), stats: { scenes: 4, plannedScenes: 4, sceneLedger: ledger(4, 4) } })) }; };
  await t('A2 viết tiếp/ghép cảnh/hậu xử lý/AI sửa/sửa tay: số từ + hash cập nhật', () => {
    for (const n2 of [5600, 5200, 4900, 1200]) {
      const ch = mkComplete(5000); assert.strictEqual(ch.completion.state, 'COMPLETE');
      ch.text = words(n2, 'z'); const r = C.syncChapterFinalMetrics(ch, { minChapterWords: 5000 });
      assert.strictEqual(ch.wordCount, n2); assert.strictEqual(ch.completion.textHash, C.chapterTextHash(ch.text)); assert.ok(r.stale);
    }
  });
  await t('A3 khôi phục bản cũ (ngắn) → COMPLETE cũ bị hạ, không giữ canonEligible', () => {
    const ch = mkComplete(5000); ch.text = words(1500, 'old'); const r = C.syncChapterFinalMetrics(ch, { minChapterWords: 5000 });
    assert.ok(r.downgraded); assert.notStrictEqual(ch.completion.state, 'COMPLETE'); assert.strictEqual(ch.completion.canonEligible, false); assert.strictEqual(ch.status, 'INCOMPLETE');
    assert.ok(C.chapterCanonBlockReason(ch), 'Canon phải bị chặn');
  });
  await t('A4 sửa chữ nhẹ, vẫn đủ điều kiện → tính lại trên văn bản mới (COMPLETE giữ vì gate đạt, hash mới)', () => {
    const ch = mkComplete(5000); ch.text = ch.text + ' thêm một câu.'; const h0 = ch.completion.textHash; C.syncChapterFinalMetrics(ch, { minChapterWords: 5000 });
    assert.strictEqual(ch.completion.state, 'COMPLETE'); assert.notStrictEqual(ch.completion.textHash, h0); assert.strictEqual(C.chapterCanonBlockReason(ch), '');
  });
  await t('A5 hash đổi → chấp nhận thủ công cũ bị vô hiệu hóa', () => {
    const ch = { text: words(800), status: 'INCOMPLETE', completion: { state: 'INCOMPLETE', reasons: ['thiếu từ'], textHash: '' } };
    ch.completion.textHash = C.chapterTextHash(ch.text); ch.completion = C.applyManualAcceptance(ch, 1); assert.strictEqual(C.chapterCanonBlockReason(ch), '');
    ch.text += ' sửa thêm'; C.syncChapterFinalMetrics(ch, { minChapterWords: 5000 });
    assert.strictEqual(ch.completion.userAccepted, false); assert.ok(C.chapterCanonBlockReason(ch));
  });
  await t('A6 sửa tay KHÔNG tự chuyển INCOMPLETE thành COMPLETE (kể cả khi đủ từ)', () => {
    const ch = { text: words(900), status: 'INCOMPLETE', completion: { state: 'INCOMPLETE', reasons: ['thiếu scene: 3/4'], textHash: 'sha256:' + 'a'.repeat(64) } };
    ch.text = words(6000, 'q'); C.syncChapterFinalMetrics(ch, { minChapterWords: 5000 });
    assert.strictEqual(ch.completion.state, 'INCOMPLETE'); assert.strictEqual(ch.completion.canonEligible, false); assert.ok(ch.completion.reasons.some(r => /thiếu scene/.test(r)), 'giữ lý do cũ');
  });
  await t('A7 Completion không dùng số từ cũ; Canon không dùng trạng thái COMPLETE cũ', () => {
    const ch = mkComplete(5000); ch.completion.wordCount = 5000; ch.text = words(900, 'n');
    assert.ok(/COMPLETE cũ/.test(C.chapterCanonBlockReason(ch)), 'chưa sync mà gọi cổng → chặn COMPLETE cũ');
  });
  await t('A8 chương cũ không có completion/hash: chỉ cập nhật wordCount, không chặn (tương thích ngược)', () => {
    const ch = { text: words(1234), wordCount: 99, status: 'SYNCED' }; C.syncChapterFinalMetrics(ch, {});
    assert.strictEqual(ch.wordCount, 1234); assert.strictEqual(ch.completion, undefined); assert.strictEqual(C.chapterCanonBlockReason(ch), '');
  });
  await t('A9 idempotent: gọi lại không đổi gì', () => { const ch = mkComplete(5000); C.syncChapterFinalMetrics(ch, { minChapterWords: 5000 }); const s = JSON.stringify(ch); const r = C.syncChapterFinalMetrics(ch, { minChapterWords: 5000 }); assert.ok(!r.changed); assert.strictEqual(JSON.stringify(ch), s); });
  await t('A10 trường hợp A thực tế: 6.287 từ, AdaptiveStats 4.056, thiếu S4 → không COMPLETE, Canon không đủ điều kiện', () => {
    const d = C.decideChapterCompletion({ wordCount: 6287, policy: { minWords: 3000, targetWords: 3500, maxWords: 8000, hardMaxWords: 8500 }, stats: { words: 4056, scenes: 3, plannedScenes: 4, sceneLedger: ledger(4, 3) } });
    assert.notStrictEqual(d.state, 'COMPLETE'); assert.strictEqual(d.canonEligible, false); assert.strictEqual(d.wordCount, 6287); assert.ok(d.reasons.some(r => /S4|scene/.test(r)), d.reasons.join('|'));
  });

  console.log('Nhóm B — Word Policy');
  const P = { minWords: 3500, targetWords: 5000, maxWords: 8000, hardMaxWords: 8500 };
  const dec = n => C.decideChapterCompletion({ wordCount: n, policy: P, stats: { scenes: 4, plannedScenes: 4, sceneLedger: ledger(4, 4).map(x => Object.assign(x, { actualWords: Math.round(n / 4), targetWords: Math.round(n / 4) })) } });
  await t('B1 2.999 từ, min 3.500 → INCOMPLETE', () => { const d = dec(2999); assert.strictEqual(d.state, 'INCOMPLETE'); assert.ok(d.reasons.some(r => /thiếu từ: 2999\/3500/.test(r))); });
  await t('B2 3.113 từ, min 3.500 (Scene Ledger 3.987, Adaptive 3.817 không cứu) → INCOMPLETE, Canon không', () => {
    const d = C.decideChapterCompletion({ wordCount: 3113, policy: P, stats: { words: 3817, scenes: 4, plannedScenes: 4, sceneLedger: [{ sceneId: 'S1', targetWords: 1000, actualWords: 3987, status: 'accepted' }] } });
    assert.strictEqual(d.state, 'INCOMPLETE'); assert.strictEqual(d.canonEligible, false);
  });
  await t('B3 3.500 từ = min → được xét tiếp (COMPLETE nếu đủ điều kiện khác), nhưng cảnh báo chưa đạt mục tiêu', () => { const d = dec(3500); assert.strictEqual(d.state, 'COMPLETE'); assert.ok(d.warnings.some(w => /chưa đạt số từ mục tiêu/.test(w))); assert.strictEqual(d.wordPolicy.level, 'min_met'); });
  await t('B4 5.000 từ = target → đạt mục tiêu', () => { const d = dec(5000); assert.strictEqual(d.state, 'COMPLETE'); assert.strictEqual(d.wordPolicy.level, 'target_met'); assert.ok(!d.warnings.some(w => /mục tiêu/.test(w))); });
  await t('B5 6.287 từ, max 8.000 → không báo vượt', () => { const d = dec(6287); assert.strictEqual(d.state, 'COMPLETE'); assert.ok(!d.warnings.some(w => /vượt/.test(w))); assert.strictEqual(d.wordPolicy.aboveMax, false); });
  await t('B6 vượt max → cảnh báo; vượt hardMax → chặn', () => {
    const a = dec(8200); assert.ok(a.warnings.some(w => /vượt số từ tối đa/.test(w))); assert.strictEqual(a.state, 'COMPLETE');
    const b = dec(8600); assert.notStrictEqual(b.state, 'COMPLETE'); assert.ok(b.reasons.some(r => /vượt giới hạn cứng/.test(r))); assert.strictEqual(b.wordPolicy.blocked, true);
  });
  await t('B7 tối thiểu ≠ mục tiêu: không dùng thay nhau', () => { const w = C.evaluateWordPolicy(4000, P); assert.strictEqual(w.belowMin, false); assert.strictEqual(w.targetMet, false); });
  await t('B8 chế độ bắt buộc đạt mục tiêu', () => {
    const pol = C.chapterWordPolicy({ minChapterWords: 5000, requireTargetWords: true }); assert.strictEqual(pol.minWords, 5000);
    const d = C.decideChapterCompletion({ wordCount: 4700, policy: pol, stats: {} }); assert.strictEqual(d.state, 'INCOMPLETE'); assert.ok(d.reasons.some(r => /bắt buộc đạt mục tiêu/.test(r)));
    assert.strictEqual(C.chapterWordPolicy({ minChapterWords: 5000 }).minWords, 4500, 'mặc định giữ ±500');
  });
  await t('B9 min/max riêng của người dùng được tôn trọng (3.500–8.000)', () => {
    const st = { chapterWordMin: 3500, chapterWordMax: 8000, minChapterWords: 5000 }, pol = C.chapterWordPolicy(st);
    assert.deepStrictEqual([pol.minWords, pol.targetWords, pol.maxWords, pol.hardMaxWords], [3500, 5000, 8000, 8000]);
    assert.strictEqual(C.decideChapterCompletion({ wordCount: 3113, policy: pol, stats: {} }).state, 'INCOMPLETE');
  });
  await t('B10 Worker và Client dùng CÙNG chính sách (một bản shared/core.js đồng bộ + worker/client gọi chapterWordPolicy)', () => {
    const W = read('netlify/functions/write-chapter-background.js'), CL = read('app/client.js');
    for (const f of ['function chapterWordPolicy', 'function evaluateWordPolicy', 'function syncChapterFinalMetrics', 'function summarizePostProcessTasks']) { assert.ok(W.includes(f) && CL.includes(f), f); }
    assert.ok(/policy: _policy/.test(W) && /policy: chapterWordPolicy\(state\)/.test(CL), 'cả hai nơi truyền policy vào decideChapterCompletion');
    assert.ok(/requireTargetWords/.test(CL) && /requireTargetWordsChk/.test(read('index.html')), 'thiết lập có trong UI và được lưu');
  });
  await t('B11 tương thích ngược: gọi cũ chỉ có minAccept vẫn hoạt động', () => { assert.strictEqual(C.decideChapterCompletion({ wordCount: 100, minAccept: 500, stats: {} }).state, 'INCOMPLETE'); assert.strictEqual(C.decideChapterCompletion({ wordCount: 600, minAccept: 500, stats: {} }).state, 'COMPLETE'); });

  console.log('Nhóm C — PostProcess');
  const T = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { status: v }]));
  const all = ['Summary', 'NV', 'Thế giới', 'Status', 'Memory', 'Continuity', 'Scene', 'Gợi ý chương sau'];
  await t('C1 tất cả thành công → DONE', () => { const s = C.summarizePostProcessTasks(T(Object.fromEntries(all.map(k => [k, 'DONE'])))); assert.strictEqual(s.overall, 'DONE'); assert.strictEqual(JSON.stringify(s.failedTasks), '[]'); });
  await t('C2 tác vụ bắt buộc lỗi → PARTIAL, failedTasks chứa nó', () => { const o = Object.fromEntries(all.map(k => [k, 'DONE'])); o.Memory = 'FAILED'; const s = C.summarizePostProcessTasks(T(o)); assert.strictEqual(s.overall, 'PARTIAL'); assert.strictEqual(JSON.stringify(s.failedTasks), '["Memory"]'); assert.notStrictEqual(s.status, 'DONE'); });
  await t('C3 toàn bộ bắt buộc lỗi hoặc gói lỗi → FAILED', () => { const o = Object.fromEntries(all.map(k => [k, 'FAILED'])); assert.strictEqual(C.summarizePostProcessTasks(T(o)).overall, 'FAILED'); assert.strictEqual(C.summarizePostProcessTasks(T({ NV: 'DONE' }), { packageFailed: true }).overall, 'FAILED'); });
  await t('C4 đúng ca thực tế: Gợi ý chương sau FAILED → không còn "DONE" câm, failedTasks không rỗng giả', () => {
    const o = Object.fromEntries(all.map(k => [k, 'DONE'])); o['Gợi ý chương sau'] = C.postProcessTaskStatus('Gợi ý chương sau', false); assert.strictEqual(o['Gợi ý chương sau'], 'OPTIONAL_FAILED');
    const s = C.summarizePostProcessTasks(T(o)); assert.strictEqual(s.overall, 'DONE_WITH_WARNINGS'); assert.strictEqual(JSON.stringify(s.optionalFailedTasks), '["Gợi ý chương sau"]'); assert.strictEqual(JSON.stringify(s.failedTasks), '[]');
  });
  await t('C5 tùy chọn lỗi → OPTIONAL_FAILED; bỏ qua → SKIPPED; bắt buộc lỗi → FAILED', () => { assert.strictEqual(C.postProcessTaskStatus('Scene', false), 'OPTIONAL_FAILED'); assert.strictEqual(C.postProcessTaskStatus('Scene', false, true), 'SKIPPED'); assert.strictEqual(C.postProcessTaskStatus('NV', false), 'FAILED'); });
  await t('C6 retry thành công → DONE, lỗi cũ vào history, không còn trong failedTasks', () => {
    let e = C.recordPostProcessTask(null, 'Memory', false, { error: 'JSON cắt', now: 1 }); assert.strictEqual(e.status, 'FAILED');
    e = C.recordPostProcessTask(e, 'Memory', true, { now: 2 }); assert.strictEqual(e.status, 'DONE'); assert.strictEqual(e.error, null); assert.strictEqual(e.attempts, 2); assert.ok(e.history.some(h => h.status === 'FAILED' && /JSON cắt/.test(h.error)));
    const o = Object.fromEntries(all.map(k => [k, { status: 'DONE' }])); o.Memory = e; assert.strictEqual(C.summarizePostProcessTasks(o).overall, 'DONE');
  });
  const runPP = async (id, script) => {
    const h = require('./qa/worker_harness'); h.reset(); h.setScript(script);
    const ch = { id: 'c1', number: 1, title: 't', text: h.prose(900, 'X'), wordCount: 900, status: 'SYNCED' };
    return h.runJob(id, { status: 'queued', mode: 'postprocess', chapterNumber: 1, storyState: { chapters: [ch], timeline: [], foreshadowing: [], knowledgeLedger: [], memoryEvents: [] } });
  };
  const brief = pp => JSON.stringify(Object.fromEntries(Object.entries(pp.tasks).map(([k, v]) => [k, v.status])));
  await t('C7 worker thật (mock): chỉ "Gợi ý chương sau" lỗi → status DONE nhưng overall DONE_WITH_WARNINGS, optionalFailedTasks khớp, không câm', async () => {
    const j = await runPP('c7', null); const pp = j.resultChapter && j.resultChapter.postProcess; assert.ok(pp, j.error || j.status);
    assert.strictEqual(pp.tasks['Gợi ý chương sau'].status, 'OPTIONAL_FAILED', brief(pp));
    assert.strictEqual(pp.overall, 'DONE_WITH_WARNINGS'); assert.strictEqual(JSON.stringify(pp.failedTasks), '[]'); assert.strictEqual(JSON.stringify(pp.optionalFailedTasks), '["Gợi ý chương sau"]');
    assert.strictEqual(JSON.stringify(j.postProcessOptionalFailed), '["Gợi ý chương sau"]'); assert.strictEqual(j.postProcessOverall, 'DONE_WITH_WARNINGS');
  });
  await t('C8 worker thật (mock): AI trả rác (không JSON) → KHÔNG báo DONE; failedTasks khớp đúng các task FAILED', async () => {
    const j = await runPP('c8', () => ({ content: 'xin lỗi, không thể trả JSON' })); const pp = j.resultChapter && j.resultChapter.postProcess; assert.ok(pp, j.error || j.status);
    const failed = Object.keys(pp.tasks).filter(k => pp.tasks[k].status === 'FAILED');
    assert.ok(failed.length > 0, 'phải có task FAILED: ' + brief(pp)); assert.notStrictEqual(pp.status, 'DONE', brief(pp)); assert.notStrictEqual(pp.overall, 'DONE');
    assert.strictEqual(JSON.stringify([...pp.failedTasks].sort()), JSON.stringify(failed.sort()), 'failedTasks phản ánh đúng trạng thái từng tác vụ');
    assert.strictEqual(j.postProcessStatus, pp.status);
  });
  console.log('Nhóm D — Bảo toàn dữ liệu');
  await t('D1 dữ liệu chương cũ (thiếu mọi trường mới) mở không lỗi, text/memory không bị đụng', () => {
    const old = { id: 'x', title: 'T', text: words(300), wordCount: 300, summary: 'tóm tắt', versions: [{ text: 'v1' }], sync: { status: 'SYNCED' }, postProcess: { status: 'DONE', failedTasks: [] } };
    const before = clone(old); C.syncChapterFinalMetrics(old, {});
    assert.strictEqual(old.text, before.text); assert.strictEqual(old.summary, before.summary); assert.deepStrictEqual(old.versions, before.versions); assert.deepStrictEqual(old.postProcess, before.postProcess); assert.strictEqual(old.id, 'x');
  });
  await t('D2 chạy sync không phát sinh chương trùng và không đụng Memory/World Bible', () => {
    const st = { chapters: [mkComplete(5000)], timeline: [{ id: 'e1' }], knowledgeLedger: [{ id: 'k1' }], characters: [{ name: 'A' }], locations: [{ name: 'L' }] }, b = clone({ timeline: st.timeline, knowledgeLedger: st.knowledgeLedger, characters: st.characters, locations: st.locations });
    st.chapters.forEach(c => C.syncChapterFinalMetrics(c, st)); assert.strictEqual(st.chapters.length, 1);
    assert.deepStrictEqual({ timeline: st.timeline, knowledgeLedger: st.knowledgeLedger, characters: st.characters, locations: st.locations }, b);
  });
  await t('D3 xuất/nhập JSON: chương đã sync round-trip không đổi', () => { const c = mkComplete(5000); C.syncChapterFinalMetrics(c, {}); const rt = JSON.parse(JSON.stringify(c)); const r = C.syncChapterFinalMetrics(rt, {}); assert.ok(!r.changed); assert.strictEqual(JSON.stringify(rt), JSON.stringify(c)); });
  await t('D4 checkpoint/HMAC/acceptedTextHash/postMaxTokens còn nguyên trong mã', () => {
    const W = read('netlify/functions/write-chapter-background.js');
    for (const k of ['function checkpointMac', 'verifyResumeForJob', 'function postMaxTokens', 'POST_MAX_TOKENS_DEFAULT']) assert.ok(W.includes(k), k);
    assert.ok(/acceptedTextHash/.test(read('shared/core.js')) && /sha256:\[0-9a-f\]\{64\}/.test(read('shared/core.js')));
    assert.ok(/Math\.max\([^)]*2000\)/.test(read('app/client.js')) || /targetWords\s*=\s*Math\.max\([^;]*2000/.test(read('shared/core.js') + read('app/client.js')), '2000 giữ nguyên');
  });
  await t('D5 chế độ viết nền (adaptive) vẫn ra chương có completion + wordCount = số từ văn bản', async () => {
    const h = require('./qa/worker_harness'); h.reset(); h.setScript(null); h.sceneWords = 1500;
    const j = await h.runJob('d5', { status: 'queued', storyState: { minChapterWords: 3000 } }); const c = j.resultChapter; assert.ok(c, j.error);
    assert.strictEqual(c.wordCount, C.countWords(c.text)); assert.strictEqual(c.completion.textHash, C.chapterTextHash(c.text)); assert.strictEqual(c.completion.wordCount, c.wordCount);
    assert.strictEqual(c.adaptiveStats.words, c.wordCount, 'adaptiveStats.words của lần sinh = số từ cuối');
  });
  console.log('\nv14_8_10: ' + pass + ' PASS, ' + fail + ' FAIL'); process.exit(fail ? 1 : 0);
})();
