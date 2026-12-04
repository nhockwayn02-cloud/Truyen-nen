// V14.8.5: Final Quality Gate — 10 kiểm tra, route lỗi tới ĐÚNG scene, sửa xác định, không viết lại cả chương.
// V14.5.9: sổ bằng chứng sự kiện Outline — mỗi mục được giao cho scene, AI trích câu bằng chứng, thiếu thì vá cục bộ đúng scene, cuối chương chốt bằng sổ.
const fs = require('fs'), vm = require('vm'), path = require('path'), assert = require('assert');
const src = fs.readFileSync(path.join(__dirname, '../shared/core.js'), 'utf8');
const ctx = { console, Date, Math, JSON }; vm.createContext(ctx);
vm.runInContext(src + '\n;this.__t={runFinalQualityGate,repairFailedScenes,decideChapterCompletion,beatEvidenceInText,buildBeatEvidencePrompt,parseBeatEvidence,beatMissingError,buildSceneFixPrompt,buildAdaptiveScenePlanPrompt,runAdaptiveChapterPipeline,countWords};', ctx);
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
const EN = 'The quick brown fox jumps over the lazy dog while everyone was watching the river flow quietly past the old stone bridge and nobody said anything about it.';
const isScene = p => !/BẠN LÀ BIÊN KỊCH|KIỂM TRA SỰ KIỆN|VÁ CỤC BỘ|VIẾT BỔ SUNG|VIẾT TIẾP ĐÚNG SCENE/.test(p);
function wrapScene(m, mutate) { let n = 0; const orig = m.deps.callAI; m.deps.callAI = async (p, o) => { const r = await orig(p, o); if (!isScene(p)) return r; n++; return { text: mutate(n, r.text) }; }; }
const piece = (n, tag) => (tag + ' ').repeat(1) + 'Lan bước vào căn phòng tối, siết chặt tay áo và im lặng nhìn người đàn ông ngồi sau bàn làm việc suốt một lúc lâu. '.repeat(n);
(async () => {
await t('10 mục đều có mặt và có cờ cứng/mềm đúng', () => {
  const g = T.runFinalQualityGate({ text: 'Một câu. ' , pieces: [], pieceScene: [], graphScenes: [], ledger: [], minAccept: 0 });
  assert.deepStrictEqual(Array.from(g.checks.map(c => c.id)), ['minWords', 'requiredScenes', 'requiredBeats', 'noRepetition', 'noEnglishLeak', 'noDegeneration', 'sensibleEnding', 'timeContinuity', 'characterConsistency', 'noEventsAfterEnding']);
  assert.strictEqual(g.checks.filter(c => c.hard).length, 7);
});
await t('lỗi được gắn đúng scene: scene 2 lọt tiếng Anh -> failedScenes = [S2], scene khác không bị đụng', () => {
  const p1 = piece(6, 'a'), p2 = piece(6, 'b') + '\n\n' + EN, p3 = piece(6, 'c');
  const g = T.runFinalQualityGate({ text: [p1, p2, p3].join('\n\n'), pieces: [p1, p2, p3], pieceScene: [0, 1, 2], graphScenes: [{ id: 'S1' }, { id: 'S2' }, { id: 'S3' }], ledger: [], minAccept: 0 });
  assert.ok(g.hardFail.includes('noEnglishLeak')); assert.deepStrictEqual(Array.from(g.failedScenes), ['S2']); assert.strictEqual(g.pass, false);
});
await t('đoạn lặp giữa scene -> noRepetition trỏ vào scene lặp (S3), không phải S1', () => {
  const para = piece(8, 'x'); const p1 = para + '\n\n' + piece(5, 'y'), p3 = piece(5, 'z') + '\n\n' + para;
  const g = T.runFinalQualityGate({ text: p1 + '\n\n' + p3, pieces: [p1, p3], pieceScene: [0, 1], graphScenes: [{ id: 'S1' }, { id: 'S2' }], ledger: [], minAccept: 0 });
  assert.ok(g.hardFail.includes('noRepetition')); assert.deepStrictEqual(Array.from(g.checks.find(c => c.id === 'noRepetition').sceneIds), ['S2']);
});
await t('kết chương cụt giữa câu -> sensibleEnding fail, trỏ scene cuối', () => {
  const p = piece(6, 'a') + ' Lan nhìn'; const g = T.runFinalQualityGate({ text: p, pieces: [p], pieceScene: [0], graphScenes: [{ id: 'S1' }], ledger: [], minAccept: 0 });
  assert.ok(g.hardFail.includes('sensibleEnding')); assert.deepStrictEqual(Array.from(g.checks.find(c => c.id === 'sensibleEnding').sceneIds), ['S1']);
});
await t('thiếu từ / scene pending / thiếu beat -> 3 mục cứng báo đúng scene', () => {
  const led = [{ sceneId: 'S1', status: 'accepted', actualWords: 500, short: true, missingBeats: ['b'] }, { sceneId: 'S2', status: 'pending', actualWords: 0, missingBeats: ['c'] }];
  const p = piece(6, 'a'); const g = T.runFinalQualityGate({ text: p, pieces: [p], pieceScene: [0], graphScenes: [{ id: 'S1' }, { id: 'S2' }], ledger: led, minAccept: 5000, outlineMissing: [] });
  ['minWords', 'requiredScenes', 'requiredBeats'].forEach(h => assert.ok(g.hardFail.includes(h), h));
  assert.deepStrictEqual(Array.from(g.checks.find(c => c.id === 'requiredScenes').sceneIds), ['S2']); assert.deepStrictEqual(Array.from(g.checks.find(c => c.id === 'requiredBeats').sceneIds), ['S1']);
});
await t('mục mềm (quá nhiều mốc giờ) chỉ cảnh báo, không chặn', () => {
  const p = piece(6, 'a') + ' Lúc 7 giờ 10, rồi 8 giờ 20, rồi 9 giờ 30, sau cùng 10 giờ 40 Lan về.'; const g = T.runFinalQualityGate({ text: p, pieces: [p], pieceScene: [0], graphScenes: [{ id: 'S1' }], ledger: [], minAccept: 0 });
  assert.ok(g.softFail.includes('timeContinuity')); assert.strictEqual(g.pass, true);
});
await t('repairFailedScenes: sửa xác định ĐÚNG scene lỗi (tiếng Anh + đoạn lặp), scene khác giữ nguyên từng chữ, rồi gate PASS', () => {
  const uniq = (tag, n) => Array.from({ length: n }, (_, i) => 'Câu ' + tag + i + ' Lan bước qua cánh cửa số ' + (i + 7) + ' rồi dừng lại ngắm ' + tag + ' lần thứ ' + (i * 3 + 1) + '.').join(' ');
  const para = uniq('x', 4), p1 = para + '\n\n' + uniq('y', 3), p2 = uniq('b', 4) + '\n\n' + EN + '\n\n' + para, p3 = uniq('c', 4);
  const pieces = [p1, p2, p3], text = pieces.join('\n\n'), defs = [{ id: 'S1' }, { id: 'S2' }, { id: 'S3' }];
  const gi = t => ({ text: t, pieces, pieceScene: [0, 1, 2], graphScenes: defs, ledger: [], minAccept: 0 });
  const g = T.runFinalQualityGate(gi(text)); assert.ok(g.hardFail.includes('noEnglishLeak') && g.hardFail.includes('noRepetition')); assert.deepStrictEqual(Array.from(g.failedScenes), ['S2']);
  const rp = T.repairFailedScenes(text, pieces, [0, 1, 2], defs, g, t => t);
  assert.deepStrictEqual(Array.from(rp.fixed), ['S2']); assert.ok(!rp.text.includes('quick brown fox')); assert.strictEqual(rp.text.split(para.slice(0, 60)).length - 1, 1);
  assert.ok(rp.text.startsWith(p1) && rp.text.endsWith(p3), 'scene 1 và 3 phải y nguyên');
  assert.strictEqual(T.runFinalQualityGate(gi(rp.text)).pass, true);
});
await t('pipeline: lọt tiếng Anh ở scene 2 -> sửa XÁC ĐỊNH đúng scene đó, không thêm lời gọi model, scene 1/3 giữ nguyên', async () => {
  const base = mk(); wrapScene(base, (n, t) => t); const rb = await T.runAdaptiveChapterPipeline(Object.assign({}, OPTS), base.deps); const callsBase = base.calls.length;
  const m = mk(); wrapScene(m, (n, t) => (n === 2 ? t + '\n\n' + EN : t)); const r = await T.runAdaptiveChapterPipeline(Object.assign({}, OPTS), m.deps);
  assert.ok(!r.rejected, r.reason); assert.ok(!r.text.includes('quick brown fox'), 'tiếng Anh phải bị loại');
  assert.ok(r.stats.qualityGate && r.stats.qualityGate.checks.length === 10); assert.ok(r.stats.qualityGate.pass, JSON.stringify(r.stats.qualityGate.hardFail));
  assert.ok(Math.abs(m.calls.length - callsBase) <= 3, 'không được viết lại cả chương: ' + m.calls.length + ' vs ' + callsBase);
});
await t('pipeline: scene 3 chép lại một đoạn của scene 1 -> đoạn lặp bị bỏ ở scene 3, gate cuối PASS', async () => {
  const DUP = 'Lan đứng im trước cánh cửa sắt nặng nề, nghe tiếng bước chân vọng lại từ cuối hành lang vắng và hiểu rằng mình không còn đường lui nào nữa.';
  const m = mk(); wrapScene(m, (n, t) => (n === 1 || n === 3 ? t + '\n\n' + DUP : t));
  const r = await T.runAdaptiveChapterPipeline(Object.assign({}, OPTS), m.deps); assert.ok(!r.rejected, r.reason);
  const occ = r.text.split(DUP.slice(0, 60)).length - 1; assert.ok(occ <= 1, 'đoạn lặp xuất hiện ' + occ + ' lần'); assert.ok(r.stats.qualityGate.pass, JSON.stringify(r.stats.qualityGate.hardFail));
});
await t('deps.gateRepair=false: lỗi còn nguyên -> completion INCOMPLETE kèm lý do Quality Gate (không vào Canon)', async () => {
  const m = mk(); m.deps.gateRepair = false; wrapScene(m, (n, t) => (n === 2 ? t + '\n\n' + EN : t));
  const r = await T.runAdaptiveChapterPipeline(Object.assign({}, OPTS), m.deps); assert.ok(!r.rejected, r.reason);
  if (r.stats.qualityGate.hardFail.includes('noEnglishLeak')) {
    const c = T.decideChapterCompletion({ wordCount: T.countWords(r.text), minAccept: 100, stats: Object.assign({}, r.stats, { outlineMissing: [] }) });
    assert.strictEqual(c.state, 'INCOMPLETE'); assert.ok(/Quality Gate: noEnglishLeak/.test(c.reasons.join()), c.reasons.join());
  } else assert.ok(!r.text.includes('quick brown fox'), 'lọc cũ đã loại sớm — vẫn an toàn');
});
await t('mục mềm không biến chương COMPLETE thành INCOMPLETE', () => {
  const st = { scenes: 3, plannedScenes: 3, outlineMissing: [], qualityGate: { hardFail: [], softFail: ['timeContinuity'], failedScenes: ['S2'] } };
  assert.strictEqual(T.decideChapterCompletion({ wordCount: 5000, minAccept: 4500, stats: st }).state, 'COMPLETE');
});
await t('giá trị cảnh nóng của người dùng vẫn giữ (2000 / 4000)', () => { assert.ok(/sc\.targetWords = Math\.max\(Number\(sc\.targetWords\) \|\| 0, 2000\)/.test(src0) && /maxTokens: 4000/.test(src0)); });
console.log(pass + ' PASS');
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });
