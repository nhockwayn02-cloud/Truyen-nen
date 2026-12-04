// V14.8.3: Checkpoint & Resume — khôi phục scene đã xong, không viết lại, chống ghi đè bản mới hơn.
// V14.5.9: sổ bằng chứng sự kiện Outline — mỗi mục được giao cho scene, AI trích câu bằng chứng, thiếu thì vá cục bộ đúng scene, cuối chương chốt bằng sổ.
const fs = require('fs'), vm = require('vm'), path = require('path'), assert = require('assert');
const src = fs.readFileSync(path.join(__dirname, '../shared/core.js'), 'utf8');
const ctx = { console, Date, Math, JSON }; vm.createContext(ctx);
vm.runInContext(src + '\n;this.__t={decideChapterCompletion,makeResumeSignature,validateResumeCheckpoint,shouldReplaceCheckpoint,beatEvidenceInText,buildBeatEvidencePrompt,parseBeatEvidence,beatMissingError,buildSceneFixPrompt,buildAdaptiveScenePlanPrompt,runAdaptiveChapterPipeline,countWords};', ctx);
const T = ctx.__t; let pass = 0; const t = async (n, f) => { await f(); console.log('PASS ' + n); pass++; };
let _seed = 4242; const rnd = () => (_seed = (_seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
const LEX = 'mưa đêm cửa sổ ngọn đèn tiếng bước chân hành lang giấy tờ ngăn kéo chìa khóa điện thoại ánh mắt hơi thở căn phòng tấm rèm mùi cà phê chiếc bàn gỗ lá thư cũ'.split(' ');
function prose(words, first) {
  const out = []; let w = 0;
  while (w < words) { const n = 8 + Math.floor(rnd() * 8); const s = []; for (let i = 0; i < n; i++) s.push(LEX[Math.floor(rnd() * LEX.length)]); out.push(s.join(' ') + '.'); w += n; }
  return (first ? first + '\n\n' : '') + out.join('\n\n');
}
const contract = { allowedCharacters: ['Lan'], canonicalCharacters: ['Lan'], knownCharacters: ['Lan', 'Kim Chi'], forbiddenDrift: [], requiredBeats: [], arcGoal: 'Hà theo dõi kho', chapterOutline: 'Sự kiện: Hà quan sát nhà kho.', mustChange: '', openingContinuity: '', userBrief: '', nameSource: '' };
const ITEMS = ['Hà quan sát nhà kho Song Hành', 'Đêm về, gọi Lan xuống tầng hầm B2', 'Bắt Lan ký biên bản giả, đứng yên giữa phòng', 'Bắt Lan tự nói một câu cam kết'];
const SENT = ['', 'Hà đứng quan sát nhà kho Song Hành từ xa suốt buổi tối mưa.', 'Đêm về Hà gọi Lan xuống tầng hầm B2 và khóa cửa lại.', 'Hà bắt Lan ký biên bản giả rồi bắt cô đứng yên giữa phòng.', 'Hà bắt Lan tự nói một câu cam kết trước mặt anh, giọng Lan run lên nhưng cô vẫn nói hết câu.'];
const PLAN = JSON.stringify({ chapterGoal: 'Hà theo dõi kho', endingAnchor: 'Hà đưa Lan về.', scenes: [[1], [2], [3, 4]].map((m, k) => ({ id: 'S' + (k + 1), purpose: 'p', beats: ['b'], characters: ['Lan'], location: 'Kho ' + (k + 1), time: 'Đêm', targetWords: 1650, mustChange: 'Lan biết thêm ' + (k + 1), handoff: 'sang cảnh', outlineItems: m })) });
function mk(opts) {
  opts = opts || {}; const calls = []; let sc = 0; const seenEv = [];
  const sceneFirst = n => opts.noMap ? (n === 1 ? SENT[1] : '') : n === 1 ? SENT[1] : n === 2 ? SENT[2] : (opts.omit4 ? SENT[3] : SENT[3] + ' ' + SENT[4]);
  const deps = Object.assign({
    state: { minChapterWords: 5000, characters: [{ name: 'Lan' }] },
    buildContract: () => Object.assign(JSON.parse(JSON.stringify(contract)), opts.noMap ? { outlineItems: [], chapterOutline: 'Sự kiện: ' + ITEMS[0] + '; ' + ITEMS[1] + '.' } : { outlineItems: ITEMS, outlineMeta: { hook: 'Hà đưa cô về' } }),
    requiredBeats: () => '', style: () => '', route: () => ({ model: 'm', nsfw: false }), outlineComplete: true,
    callAI: async (p) => {
      if (/BẠN LÀ BIÊN KỊCH TIỂU THUYẾT/.test(p)) { calls.push('plan'); return { text: PLAN }; }
      if (/KIỂM TRA SỰ KIỆN BẮT BUỘC/.test(p)) {
        const scope = /của CHƯƠNG/.test(p) ? 'chapter' : 'scene'; calls.push('evidence:' + scope);
        const body = p.split('VĂN BẢN:\n')[1] || '';
        const ns = Array.from(p.split('SỰ KIỆN CẦN KIỂM TRA:\n')[1].split('\n\nVĂN BẢN:')[0].matchAll(/^(\d+)\. /gm)).map(x => Number(x[1]));
        seenEv.push(ns.join(','));
        const items = ns.map(n => body.includes(SENT[n]) ? { n, done: true, evidence: opts.fakeEvidence ? 'câu này hoàn toàn không có trong văn bản đâu nhé' : SENT[n] } : { n, done: false, evidence: '' });
        return { text: JSON.stringify({ items }) };
      }
      if (/VÁ CỤC BỘ MỘT SCENE/.test(p)) {
        calls.push('fix');
        const body = (p.split(/=====\n/)[1] || '').split('\n\n')[0].trim().split(/\s+/);
        return { text: '>>> SAU: ' + body.slice(-8).join(' ') + '\n' + (opts.noMap ? SENT[2] : SENT[4]) };
      }
      if (/VIẾT BỔ SUNG/.test(p)) { calls.push('topup'); return { text: prose(700, 'Lan viết thêm.') }; }
      sc++; calls.push('scene');
      return { text: prose(1650, sceneFirst(sc)) };
    }
  }, opts.deps);
  return { deps, calls, seenEv };
}
const OPTS = { context: '', priorChapters: [], model: 'm' };
const isScene = p => !/BẠN LÀ BIÊN KỊCH|KIỂM TRA SỰ KIỆN|VÁ CỤC BỘ|VIẾT BỔ SUNG|VIẾT TIẾP ĐÚNG SCENE/.test(p);
function stopAfter(m, nScenes) { let n = 0; const orig = m.deps.callAI; m.deps.callAI = async (p, o) => { if (isScene(p)) n++; return orig(p, o); }; m.deps.timeLeft = () => (n >= nScenes ? 1 : 900000); m.deps.sceneContinuation = false; }
(async () => {
await t('onSceneDone: một checkpoint sau MỖI scene, seq tăng dần, scene liền mạch', async () => {
  const m = mk(); const cps = []; m.deps.onSceneDone = async cp => { cps.push(JSON.parse(JSON.stringify(cp))); };
  const r = await T.runAdaptiveChapterPipeline(Object.assign({ resumeSig: 'S1' }, OPTS), m.deps); assert.ok(!r.rejected, r.reason);
  assert.deepStrictEqual(cps.map(c => c.scenes.length), [1, 2, 3]); assert.ok(cps.every(c => c.v === 1 && c.sig === 'S1' && c.graph.scenes.length === 3));
  assert.ok(cps[2].scenes.every((s, k) => s.index === k && s.text.length > 100));
});
await t('hết giờ sau scene 2 -> checkpoint 2 scene; chạy lại: KHÔNG gọi plan, chỉ viết scene 3, scene cũ giữ nguyên chữ', async () => {
  const m1 = mk(); let last = null; m1.deps.onSceneDone = async cp => { last = JSON.parse(JSON.stringify(cp)); }; stopAfter(m1, 2);
  const r1 = await T.runAdaptiveChapterPipeline(Object.assign({ resumeSig: 'S2' }, OPTS), m1.deps);
  assert.ok(!r1.rejected, r1.reason); assert.strictEqual(r1.timedOut, true); assert.strictEqual(last.scenes.length, 2);
  const m2 = mk(); m2.deps.sceneContinuation = false; let sceneCalls = 0, planCalls = 0; const o2 = m2.deps.callAI;
  m2.deps.callAI = async (p, o) => { if (/BẠN LÀ BIÊN KỊCH/.test(p)) planCalls++; else if (isScene(p)) sceneCalls++; return o2(p, o); };
  const r2 = await T.runAdaptiveChapterPipeline(Object.assign({ resumeSig: 'S2', resume: last }, OPTS), m2.deps);
  assert.ok(!r2.rejected, r2.reason); assert.strictEqual(planCalls, 0, 'không lập plan lại'); assert.strictEqual(sceneCalls, 1, 'chỉ viết scene 3, gọi ' + sceneCalls);
  assert.strictEqual(r2.stats.resumedScenes, 2); assert.strictEqual(r2.stats.scenes, 3);
  last.scenes.forEach(s => assert.ok(r2.text.includes(s.text.slice(0, 120)), 'scene ' + s.index + ' phải giữ nguyên'));
  const L = r2.stats.sceneLedger; assert.strictEqual(L[0].restored, true); assert.strictEqual(L[1].restored, true); assert.strictEqual(L[2].restored, false);
  /* mock đếm scene theo thứ tự gọi nên scene 3 ở lượt chạy lại mang nội dung scene 1 -> không kiểm sự kiện Outline ở đây */
  const dc = T.decideChapterCompletion({ wordCount: T.countWords(r2.text), minAccept: 3000, stats: Object.assign({}, r2.stats, { outlineMissing: [], sceneLedger: (r2.stats.sceneLedger || []).map(x => Object.assign({}, x, { missingBeats: [] })) }) });   /* V14.8.7: Strict Completion đọc cả sổ scene; mock gán nhầm nội dung scene 1 cho scene 3 nên bỏ qua sự kiện Outline như dòng trên */ assert.strictEqual(dc.state, 'COMPLETE', JSON.stringify(dc.reasons));
});
await t('sig khác (chương/Outline khác) -> bỏ checkpoint, chạy đầy đủ', async () => {
  const m1 = mk(); let last = null; m1.deps.onSceneDone = async cp => { last = JSON.parse(JSON.stringify(cp)); }; stopAfter(m1, 1);
  await T.runAdaptiveChapterPipeline(Object.assign({ resumeSig: 'A' }, OPTS), m1.deps);
  const m2 = mk(); let planCalls = 0; const o2 = m2.deps.callAI; m2.deps.callAI = async (p, o) => { if (/BẠN LÀ BIÊN KỊCH/.test(p)) planCalls++; return o2(p, o); };
  const r = await T.runAdaptiveChapterPipeline(Object.assign({ resumeSig: 'B', resume: last }, OPTS), m2.deps);
  assert.ok(!r.rejected, r.reason); assert.ok(planCalls >= 1); assert.strictEqual(r.stats.resumedScenes, 0);
});
await t('checkpoint hỏng (rác, scene không liền mạch, text quá ngắn, v sai) -> bị bỏ, không crash', () => {
  const good = { v: 1, sig: 'X', savedAt: 1, graph: { scenes: [{ id: 'a' }, { id: 'b' }] }, scenes: [{ index: 0, text: 'từ '.repeat(60) }], beatLedger: {} };
  assert.ok(T.validateResumeCheckpoint(good, 'X'));
  [null, undefined, 'x', {}, Object.assign({}, good, { v: 2 }), Object.assign({}, good, { scenes: [{ index: 1, text: 'từ '.repeat(60) }] }), Object.assign({}, good, { scenes: [{ index: 0, text: 'ngắn' }] }), Object.assign({}, good, { graph: { scenes: [] } }), Object.assign({}, good, { scenes: [good.scenes[0], good.scenes[0], good.scenes[0]] })].forEach((c, i) => assert.strictEqual(T.validateResumeCheckpoint(c, 'X'), null, 'ca ' + i));
  assert.strictEqual(T.validateResumeCheckpoint(good, 'Y'), null);
});
await t('version: chỉ ghi checkpoint MỚI HƠN, không ghi đè bản nhiều scene hơn bằng bản cũ', () => {
  const mk2 = (sig, n, at) => ({ v: 1, sig, savedAt: at, scenes: new Array(n).fill({}) });
  assert.strictEqual(T.shouldReplaceCheckpoint(null, mk2('a', 1, 1)), true);
  assert.strictEqual(T.shouldReplaceCheckpoint(mk2('a', 2, 5), mk2('a', 1, 9)), false);
  assert.strictEqual(T.shouldReplaceCheckpoint(mk2('a', 2, 5), mk2('a', 2, 9)), false);
  assert.strictEqual(T.shouldReplaceCheckpoint(mk2('a', 2, 5), mk2('a', 3, 9)), true);
  assert.strictEqual(T.shouldReplaceCheckpoint(mk2('a', 3, 9), mk2('b', 1, 4)), false);
  assert.strictEqual(T.shouldReplaceCheckpoint(mk2('a', 3, 9), mk2('b', 1, 10)), true);
  assert.strictEqual(T.shouldReplaceCheckpoint(mk2('a', 1, 1), { v: 9 }), false);
});
await t('lỗi khi lưu checkpoint không làm hỏng chương', async () => {
  const m = mk(); m.deps.onSceneDone = async () => { throw new Error('quota exceeded'); };
  const r = await T.runAdaptiveChapterPipeline(Object.assign({ resumeSig: 'Q' }, OPTS), m.deps); assert.ok(!r.rejected, r.reason); assert.strictEqual(r.stats.scenes, 3);
});
await t('makeResumeSignature: ổn định, đổi khi đổi chương/Outline/mục tiêu', () => {
  const a = T.makeResumeSignature({ n: 3, o: 'x', w: 4500 }); assert.strictEqual(a, T.makeResumeSignature({ n: 3, o: 'x', w: 4500 }));
  assert.notStrictEqual(a, T.makeResumeSignature({ n: 4, o: 'x', w: 4500 })); assert.notStrictEqual(a, T.makeResumeSignature({ n: 3, o: 'y', w: 4500 }));
});
console.log(pass + ' PASS');
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });
