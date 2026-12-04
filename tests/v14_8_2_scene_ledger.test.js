// V14.8.2: Scene Word Ledger — sổ cái từ theo scene (dựng từ dữ liệu pipeline, không thêm lời gọi model).
// V14.5.9: sổ bằng chứng sự kiện Outline — mỗi mục được giao cho scene, AI trích câu bằng chứng, thiếu thì vá cục bộ đúng scene, cuối chương chốt bằng sổ.
const fs = require('fs'), vm = require('vm'), path = require('path'), assert = require('assert');
const src = fs.readFileSync(path.join(__dirname, '../shared/core.js'), 'utf8');
const ctx = { console, Date, Math, JSON }; vm.createContext(ctx);
vm.runInContext(src + '\n;this.__t={buildSceneLedger,sceneLedgerSummary,decideChapterCompletion,beatEvidenceInText,buildBeatEvidencePrompt,parseBeatEvidence,beatMissingError,buildSceneFixPrompt,buildAdaptiveScenePlanPrompt,runAdaptiveChapterPipeline,countWords};', ctx);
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
(async () => {
await t('buildSceneLedger: đủ trường theo spec, đếm từ thật, scene chưa viết = pending', () => {
  const scenes = [{ id: 'S1', targetWords: 1000, outlineItems: [1] }, { id: 'S2', targetWords: 1000, outlineItems: [2, 3] }, { id: 'S3', targetWords: 800, outlineItems: [4] }];
  const pieces = ['một hai ba bốn năm. '.repeat(100).trim(), 'a b c d e f g h i j. '.repeat(30).trim()];
  const L = T.buildSceneLedger(scenes, [{ sceneId: 'S1', status: 'accepted', retries: 1, attempts: 2 }, { sceneId: 'S2', status: 'patched' }], pieces, [0, 1], { 1: { done: true }, 2: { done: true }, 3: { done: false } });
  ['sceneId', 'targetWords', 'actualWords', 'status', 'retryCount', 'checkpoint', 'completedBeats', 'missingBeats'].forEach(k => assert.ok(k in L[0], k));
  assert.strictEqual(L[0].actualWords, 500); assert.strictEqual(L[0].retryCount, 1); assert.strictEqual(L[0].short, true);
  assert.deepStrictEqual(Array.from(L[1].completedBeats), [2]); assert.deepStrictEqual(Array.from(L[1].missingBeats), [3]); assert.strictEqual(L[1].status, 'patched');
  assert.strictEqual(L[2].status, 'pending'); assert.strictEqual(L[2].actualWords, 0); assert.deepStrictEqual(Array.from(L[2].missingBeats), [4]); assert.strictEqual(L[2].shortfall, 800);
});
await t('buildSceneLedger/summary chịu được đầu vào rỗng/rác', () => {
  assert.deepStrictEqual(Array.from(T.buildSceneLedger(null, null, null, null, null)), []);
  const s = T.sceneLedgerSummary(undefined); assert.strictEqual(s.scenes, 0); assert.strictEqual(s.actualWords, 0);
});
await t('pipeline: stats.sceneLedger có 1 dòng/scene, tổng từ khớp văn bản, không thêm lời gọi model nào để đếm', async () => {
  const m = mk(); const r = await T.runAdaptiveChapterPipeline(Object.assign({}, OPTS), m.deps);
  assert.ok(!r.rejected, r.reason); const L = r.stats.sceneLedger; assert.ok(Array.isArray(L) && L.length === 3);
  L.forEach(x => { assert.strictEqual(x.status === 'pending', false); assert.ok(x.actualWords > 1000); });
  const sum = L.reduce((a, x) => a + x.actualWords, 0); assert.ok(Math.abs(sum - T.countWords(r.text)) <= 40, sum + ' vs ' + T.countWords(r.text));
  assert.strictEqual(r.stats.sceneLedgerSummary.written, 3);
  assert.ok(!m.calls.some(c => /count|ledger|words/i.test(c)), 'không gọi model để đếm');
});
await t('pipeline: dừng sớm (hết giờ) -> scene chưa viết hiện pending trong sổ cái và chương không COMPLETE', async () => {
  let n = 0; const m = mk(); const orig = m.deps.callAI; m.deps.callAI = async (p, o) => { if (!/BẠN LÀ BIÊN KỊCH|KIỂM TRA SỰ KIỆN/.test(p)) n++; return orig(p, o); };
  m.deps.timeLeft = () => (n >= 1 ? 1 : 900000);
  const r = await T.runAdaptiveChapterPipeline(Object.assign({}, OPTS), m.deps);
  assert.ok(!r.rejected, 'pipeline bị từ chối: ' + r.reason);
  const L = r.stats.sceneLedger; assert.ok(L.some(x => x.status === 'pending'), JSON.stringify(L.map(x => x.status)));
  assert.strictEqual(r.timedOut, true); const c = T.decideChapterCompletion({ wordCount: T.countWords(r.text), minAccept: 4500, stats: r.stats, timedOut: r.timedOut }); assert.strictEqual(c.state, 'PAUSED');
});
console.log(pass + ' PASS');
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });
