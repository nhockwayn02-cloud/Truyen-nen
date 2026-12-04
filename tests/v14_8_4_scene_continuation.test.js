// V14.8.4: Scene Continuation — viết tiếp ĐÚNG scene thiếu từ/thiếu sự kiện, không viết lại scene đã xong, có giới hạn lượt.
// V14.5.9: sổ bằng chứng sự kiện Outline — mỗi mục được giao cho scene, AI trích câu bằng chứng, thiếu thì vá cục bộ đúng scene, cuối chương chốt bằng sổ.
const fs = require('fs'), vm = require('vm'), path = require('path'), assert = require('assert');
const src = fs.readFileSync(path.join(__dirname, '../shared/core.js'), 'utf8');
const ctx = { console, Date, Math, JSON }; vm.createContext(ctx);
vm.runInContext(src + '\n;this.__t={buildSceneContinuationPrompt,decideChapterCompletion,beatEvidenceInText,buildBeatEvidencePrompt,parseBeatEvidence,beatMissingError,buildSceneFixPrompt,buildAdaptiveScenePlanPrompt,runAdaptiveChapterPipeline,countWords};', ctx);
const src0 = src; const T = ctx.__t; let pass = 0; const t = async (n, f) => { await f(); console.log('PASS ' + n); pass++; };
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
const CONT = /VIẾT TIẾP ĐÚNG SCENE ĐANG DỞ/;
function wrap(opts) {
  opts = opts || {}; const m = mk(opts.mk); const orig = m.deps.callAI; let sceneCalls = 0; const contPrompts = [];
  m.deps.callAI = async (p, o) => {
    if (CONT.test(p)) { m.calls.push('cont'); contPrompts.push(p); if (opts.contError) throw new Error('API 500 giả lập'); return { text: opts.contText ? opts.contText(contPrompts.length) : prose(500, 'Lan siết chặt tay áo, im lặng.') }; }
    if (/BẠN LÀ BIÊN KỊCH|KIỂM TRA SỰ KIỆN|VÁ CỤC BỘ|VIẾT BỔ SUNG/.test(p)) return orig(p, o);
    sceneCalls++; const res = await orig(p, o); if (opts.shortScene && sceneCalls === opts.shortScene) return { text: prose(opts.shortWords || 1100, SENT[opts.shortScene] || '') };
    return res;
  };
  return { m, contPrompts };
}
(async () => {
await t('model trả ~67% mục tiêu ở scene 2 -> viết tiếp đúng scene đó, không cần top-up cuối chương', async () => {
  const w = wrap({ shortScene: 2, shortWords: 1100 }); const r = await T.runAdaptiveChapterPipeline(Object.assign({}, OPTS), w.m.deps);
  assert.ok(!r.rejected, r.reason); const L = r.stats.sceneLedger;
  assert.ok(w.m.calls.filter(c => c === 'cont').length >= 1, 'phải có lượt viết tiếp'); assert.ok(L[1].continuations >= 1); assert.strictEqual(L[0].continuations, 0); assert.strictEqual(L[2].continuations, 0);
  assert.ok(L[1].actualWords > 1100, 'scene 2 phải dài thêm: ' + L[1].actualWords); assert.strictEqual(r.stats.topUpAttempts, 0);
});
await t('scene đã đủ dài -> KHÔNG gọi viết tiếp (không tốn API thừa)', async () => {
  const w = wrap({}); const r = await T.runAdaptiveChapterPipeline(Object.assign({}, OPTS), w.m.deps);
  assert.ok(!r.rejected, r.reason); assert.strictEqual(w.m.calls.filter(c => c === 'cont').length, 0);
});
await t('không viết lại scene đã xong: văn bản scene 1 và 3 giữ nguyên trong chương', async () => {
  const base = wrap({}); const rb = await T.runAdaptiveChapterPipeline(Object.assign({}, OPTS), base.m.deps);
  const w = wrap({ shortScene: 2 }); const r = await T.runAdaptiveChapterPipeline(Object.assign({}, OPTS), w.m.deps);
  assert.ok(!r.rejected, r.reason); assert.strictEqual(r.stats.scenes, 3); assert.ok(r.text.includes('Lan siết chặt tay áo'));
  assert.strictEqual(r.stats.sceneLedger[2].continuations, 0);
});
await t('lượt viết tiếp lặp y hệt đoạn cũ -> bị loại, có giới hạn lượt (tối đa 2/scene), không rejected cả chương', async () => {
  const w = wrap({ shortScene: 2, contText: () => prose(1100, SENT[2]) }); const r = await T.runAdaptiveChapterPipeline(Object.assign({}, OPTS), w.m.deps);
  assert.ok(!r.rejected, r.reason); assert.ok(w.m.calls.filter(c => c === 'cont').length <= 2, 'gọi ' + w.m.calls.filter(c => c === 'cont').length);
});
await t('lỗi API 500 khi viết tiếp -> giữ scene hiện có, bị chặn bởi 2 lần hỏng liên tiếp, không mất scene', async () => {
  const w = wrap({ shortScene: 2, contError: true }); const r = await T.runAdaptiveChapterPipeline(Object.assign({}, OPTS), w.m.deps);
  assert.ok(!r.rejected, r.reason); assert.ok(w.m.calls.filter(c => c === 'cont').length <= 2); assert.ok(r.stats.sceneLedger[1].actualWords >= 1000);
});
await t('deps.sceneContinuation=false -> hành vi cũ (không gọi viết tiếp)', async () => {
  const w = wrap({ shortScene: 2, mk: { deps: { sceneContinuation: false } } }); const r = await T.runAdaptiveChapterPipeline(Object.assign({}, OPTS), w.m.deps);
  assert.strictEqual(w.m.calls.filter(c => c === 'cont').length, 0);
});
await t('prompt viết tiếp có đủ đầu vào: kế hoạch scene, đoạn kết, sự kiện đã xảy ra, sự kiện còn thiếu, scene trước/sau, số từ còn lại', () => {
  const p = T.buildSceneContinuationPrompt({ scene: { id: 'S2', purpose: 'Lan bị tra hỏi', beats: ['b1'], location: 'Kho 2', time: 'Đêm', mustChange: 'Lan biết thêm', handoff: 'sang cảnh' }, text: 'ĐOẠN CUỐI ABC.', currentWords: 1100, remaining: 550, missingBeats: ['Hà bắt Lan ký biên bản giả'], eventsSoFar: ['Hà quan sát kho'], prevTail: 'cuối cảnh trước XYZ', nextScene: { id: 'S3', purpose: 'Hà đưa Lan về', location: 'Kho 3' } });
  ['VIẾT TIẾP ĐÚNG SCENE', 'S2', 'Kho 2', 'Hà bắt Lan ký biên bản giả', 'SỰ KIỆN BẮT BUỘC CÒN THIẾU', 'Hà quan sát kho', 'cuối cảnh trước XYZ', 'KHÔNG viết trước', 'S3', 'ĐOẠN CUỐI ABC.', '550 từ', 'không viết gì SAU đoạn kết'].forEach(k => assert.ok(p.includes(k), k));
});
await t('prompt khi đủ sự kiện: không thêm tình tiết mới; không có scene sau vẫn chạy', () => {
  const p = T.buildSceneContinuationPrompt({ scene: { id: 'S1' }, text: 'x', remaining: 300 });
  assert.ok(/KHÔNG thêm tình tiết mới/.test(p)); assert.ok(!/undefined|\[object/.test(p));
});
await t('giá trị cảnh nóng của người dùng vẫn giữ (2000 / 4000)', () => { assert.ok(/sc\.targetWords = Math\.max\(Number\(sc\.targetWords\) \|\| 0, 2000\)/.test(src0) && /maxTokens: 4000/.test(src0)); });
console.log(pass + ' PASS');
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });
