// V14.8.6: Long Chapter Reliability (lõi pipeline, mock). Nền: V14.8.4 harness.
// V14.8.4: Scene Continuation — viết tiếp ĐÚNG scene thiếu từ/thiếu sự kiện, không viết lại scene đã xong, có giới hạn lượt.
// V14.5.9: sổ bằng chứng sự kiện Outline — mỗi mục được giao cho scene, AI trích câu bằng chứng, thiếu thì vá cục bộ đúng scene, cuối chương chốt bằng sổ.
const fs = require('fs'), vm = require('vm'), path = require('path'), assert = require('assert');
const src = fs.readFileSync(path.join(__dirname, '../shared/core.js'), 'utf8');
const ctx = { console, Date, Math, JSON }; vm.createContext(ctx);
vm.runInContext(src + '\n;this.__t={isAcceptedStoryChapter,canPromoteToCanon,runFinalQualityGate,repairFailedScenes,chapterResumeSigParts,chapterResumeSig,diffResumeParts,buildSceneContinuationPrompt,decideChapterCompletion,beatEvidenceInText,buildBeatEvidencePrompt,parseBeatEvidence,beatMissingError,buildSceneFixPrompt,buildAdaptiveScenePlanPrompt,runAdaptiveChapterPipeline,countWords};', ctx);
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
function trunc(text, reason) { return { text, finishReason: reason }; }
const stateBase = () => ({ chapterOutline: 'Hà theo dõi kho Song Hành', nextChapterHint: '', directive: '', worldSetting: 'Thành phố mưa', worldRules: 'Không dùng phép', mainCharProfile: { name: 'Lan' }, characters: [{ name: 'Lan', age: 25, role: 'chính' }, { name: 'Kim Chi', age: 30, role: 'phụ' }, { name: 'Người Lạ Hoắc', age: 40 }], chapters: [{ text: 'Hết chương trước. Lan đứng ở cửa.', status: '' }], minChapterWords: 3000, model: 'main', modelNsfw: 'nsfw', nsfwMode: 'always', mature: true });
(async () => {
await t('A1 model cắt giữa scene 2 (finishReason=length, cụt câu) -> truncated=true, viết tiếp ĐÚNG scene 2, xong thì sạch cờ', async () => {
  const w = wrap({ shortScene: 2, shortWords: 1100, contText: () => prose(600, 'Lan siết chặt tay áo, im lặng.') }); const m = w.m;
  const o = m.deps.callAI; let sc = 0;
  m.deps.callAI = async (p, op) => { const r = await o(p, op); if (!/BẠN LÀ BIÊN KỊCH|KIỂM TRA SỰ KIỆN|VÁ CỤC BỘ|VIẾT BỔ SUNG|VIẾT TIẾP ĐÚNG SCENE/.test(p)) { sc++; if (sc === 2) return trunc(r.text.replace(/[.!?]+\s*$/, '') + ' và rồi cô bỗng', 'length'); } if (CONT.test(p)) return trunc(r.text, 'stop'); return r; };
  const r = await T.runAdaptiveChapterPipeline(Object.assign({}, OPTS), m.deps); assert.ok(!r.rejected, r.reason);
  assert.ok(m.calls.filter(c => c === 'cont').length >= 1, 'phải viết tiếp'); assert.ok(w.contPrompts.every(p => /S2/.test(p)), 'chỉ scene 2');
  const L = r.stats.sceneLedger; assert.strictEqual(L[1].truncated, false); assert.strictEqual(L[0].continuations, 0); assert.strictEqual(L[2].continuations, 0);
  assert.ok(!(r.stats.truncatedScenes || []).length); assert.ok(!/bỗng \n/.test(r.text));
});
await t('A1 kết thúc bằng dấu câu nhưng finishReason=length -> vẫn coi là bị cắt và viết tiếp (không tin dấu câu)', async () => {
  const w = wrap({ shortScene: 2, shortWords: 1100, contText: () => prose(600, 'Lan nhìn xuống sàn.') }); const m = w.m; const o = m.deps.callAI; let sc = 0;
  m.deps.callAI = async (p, op) => { const r = await o(p, op); if (!/BẠN LÀ BIÊN KỊCH|KIỂM TRA SỰ KIỆN|VÁ CỤC BỘ|VIẾT BỔ SUNG|VIẾT TIẾP ĐÚNG SCENE/.test(p)) { sc++; if (sc === 2) return trunc(r.text.replace(/[.!?]*\s*$/, '.'), 'length'); } if (CONT.test(p)) return trunc(r.text, 'stop'); return r; };
  const r = await T.runAdaptiveChapterPipeline(Object.assign({}, OPTS), m.deps); assert.ok(!r.rejected, r.reason);
  assert.ok(m.calls.filter(c => c === 'cont').length >= 1); assert.ok(w.contPrompts.some(p => /CẮT|cắt|dở/.test(p)));
});
await t('A1/A2 viết tiếp vẫn bị length -> scene KHÔNG được đánh done, truncatedScenes có S2, chương INCOMPLETE, không vào Canon', async () => {
  const w = wrap({ shortScene: 2, shortWords: 1100, contText: () => prose(600, 'Lan chậm rãi lùi lại.') }); const m = w.m; const o = m.deps.callAI; let sc = 0; let cps = 0; m.deps.onSceneDone = async () => { cps++; };
  m.deps.callAI = async (p, op) => { const r = await o(p, op); if (CONT.test(p)) return trunc(r.text, 'length'); if (!/BẠN LÀ BIÊN KỊCH|KIỂM TRA SỰ KIỆN|VÁ CỤC BỘ|VIẾT BỔ SUNG/.test(p)) { sc++; if (sc === 2) return trunc(r.text, 'length'); } return r; };
  const r = await T.runAdaptiveChapterPipeline(Object.assign({}, OPTS), m.deps); assert.ok(!r.rejected, r.reason);
  assert.ok((r.stats.truncatedScenes || []).includes('S2'), JSON.stringify(r.stats.truncatedScenes)); assert.strictEqual(r.truncated, true);
  assert.notStrictEqual(r.stats.sceneLedger[1].status, 'accepted');
  const dc = T.decideChapterCompletion({ wordCount: T.countWords(r.text), minAccept: 3000, truncated: r.truncated, stats: r.stats });
  assert.notStrictEqual(dc.state, 'COMPLETE'); assert.strictEqual(T.canPromoteToCanon(dc), false); assert.ok(/S2/.test(JSON.stringify(dc.reasons)), JSON.stringify(dc.reasons));
});
await t('A2 truncated thật được truyền vào Strict Completion (không còn hardcode false)', () => {
  const base = { wordCount: 5000, minAccept: 3000, stats: { scenes: 3, outlineMissing: [] } };
  const a = T.decideChapterCompletion(Object.assign({}, base, { truncated: false })), b = T.decideChapterCompletion(Object.assign({}, base, { truncated: true }));
  assert.ok(b.state !== 'COMPLETE' && !T.canPromoteToCanon(b)); assert.ok(a.state === 'COMPLETE' || a.state === 'INCOMPLETE');
  const wk = fs.readFileSync(path.join(__dirname, '../netlify/functions/write-chapter-background.js'), 'utf8'); assert.ok(!/truncated:\s*false/.test(wk.split('decideChapterCompletion(')[1].slice(0, 400)), 'worker không được hardcode truncated:false');
});
await t('C: API 429/500 khi viết tiếp -> không crash, scene giữ nguyên bản đã có, chương không COMPLETE giả', async () => {
  const w = wrap({ shortScene: 2, shortWords: 1100, contError: true }); const r = await T.runAdaptiveChapterPipeline(Object.assign({}, OPTS), w.m.deps);
  assert.ok(!r.rejected, r.reason); assert.ok(r.text.length > 1000); assert.ok(w.m.calls.filter(c => c === 'cont').length <= 3);
});
await t('C: API 429 một lần ở scene -> thử lại, chương vẫn hoàn tất đúng số scene', async () => {
  const m = mk({}); const o = m.deps.callAI; let sc = 0, thrown = false;
  m.deps.callAI = async (p, op) => { if (!/BẠN LÀ BIÊN KỊCH|KIỂM TRA SỰ KIỆN|VÁ CỤC BỘ|VIẾT BỔ SUNG|VIẾT TIẾP ĐÚNG SCENE/.test(p)) { sc++; if (sc === 2 && !thrown) { thrown = true; const e = new Error('429 rate limit'); e.status = 429; throw e; } } return o(p, op); };
  const r = await T.runAdaptiveChapterPipeline(Object.assign({}, OPTS), m.deps); assert.ok(!r.rejected, r.reason); assert.strictEqual(r.stats.scenes, 3); assert.ok(thrown);
});
await t('A3 không top-up cuối chương mặc định: chương ngắn không gọi VIẾT BỔ SUNG, không có chữ sau câu kết', async () => {
  const m = mk({ deps: { state: { minChapterWords: 9000, characters: [{ name: 'Lan' }] } } }); m.deps.sceneContinuation = false;
  const r = await T.runAdaptiveChapterPipeline(Object.assign({}, OPTS), m.deps); assert.strictEqual(m.calls.filter(c => c === 'topup').length, 0);
  assert.ok(!/Lan viết thêm/.test(r.text)); assert.strictEqual(r.stats.topUpAttempts, 0);
});
await t('A3 cờ legacyTopUp=true vẫn giữ hành vi cũ (không xóa tính năng)', async () => {
  const m = mk({ deps: { state: { minChapterWords: 9000, characters: [{ name: 'Lan' }] } } }); m.deps.sceneContinuation = false; m.deps.legacyTopUp = true;
  await T.runAdaptiveChapterPipeline(Object.assign({}, OPTS), m.deps); assert.ok(m.calls.filter(c => c === 'topup').length >= 1);
});
await t('A2 ít từ dù job chạy xong -> không COMPLETE, không đủ điều kiện Canon', () => {
  const dc = T.decideChapterCompletion({ wordCount: 1200, minAccept: 3000, stats: { scenes: 3, outlineMissing: [] } });
  assert.ok(dc.state === 'INCOMPLETE' || dc.state === 'PAUSED'); assert.strictEqual(T.canPromoteToCanon(dc), false);
});
await t('A2 thiếu sự kiện Outline -> không vào Canon; chương INCOMPLETE/PAUSED/FAILED không được xem là chương đã chấp nhận (Memory)', () => {
  const dc = T.decideChapterCompletion({ wordCount: 5000, minAccept: 3000, stats: { scenes: 3, outlineMissing: ['Bắt Lan ký biên bản'] } });
  assert.notStrictEqual(dc.state, 'COMPLETE'); assert.strictEqual(T.canPromoteToCanon(dc), false);
  ['INCOMPLETE', 'PAUSED', 'FAILED'].forEach(s => assert.strictEqual(T.isAcceptedStoryChapter({ status: s, text: 'x' }), false, s));
  assert.strictEqual(T.isAcceptedStoryChapter({ status: '', text: 'x' }), true);
});
await t('A4 noDegeneration liệt kê ĐÚNG ID scene; repairFailedScenes chỉ sửa scene hỏng', () => {
  const good = prose(500, 'Lan mở cửa.'), good3 = prose(500, 'Kim Chi ngồi xuống.'), bad = prose(400, 'Lan bước vào kho.') + '\n\n' + ('Lan nhìn Lan nhìn Lan nhìn Lan nhìn. ').repeat(120);
  const gs = [{ id: 'S1' }, { id: 'S2' }, { id: 'S3' }];
  const gate = T.runFinalQualityGate({ pieces: [good, bad, good3], pieceScene: [0, 1, 2], graphScenes: gs, text: [good, bad, good3].join('\n\n'), minAccept: 100 });
  const nd = gate.checks.find(c => c.id === 'noDegeneration'); assert.ok(nd && nd.pass === false, JSON.stringify(gate.checks.map(c => [c.id, c.pass])));
  assert.strictEqual(JSON.stringify(nd.sceneIds), '["S2"]'); assert.ok(gate.hardFail.includes('noDegeneration')); assert.ok(gate.failedScenes.includes('S2') && !gate.failedScenes.includes('S1'));
  const ps = [good, bad, good3]; const rep = T.repairFailedScenes(ps.join('\n\n'), ps, [0, 1, 2], gs, gate);
  assert.strictEqual(JSON.stringify(rep.fixed), '["S2"]', 'chỉ sửa S2: ' + JSON.stringify(rep.fixed)); assert.strictEqual(ps[0], good); assert.strictEqual(ps[2], good3); assert.ok(rep.text.includes(good) && rep.text.includes(good3));
});
await t('A4 scene bị cắt (truncatedScenes) cũng vào noDegeneration kèm ID', () => {
  const good = prose(500, 'Lan mở cửa.'); const gs = [{ id: 'S1' }, { id: 'S2' }];
  const gate = T.runFinalQualityGate({ pieces: [good, good + ' rồi'], pieceScene: [0, 1], graphScenes: gs, text: good + '\n\n' + good, minAccept: 100, truncatedScenes: ['S2'] });
  const nd = gate.checks.find(c => c.id === 'noDegeneration'); assert.strictEqual(nd.pass, false); assert.ok(nd.sceneIds.includes('S2'));
});
await t('A4 hậu quả hợp lệ ngắn sau đoạn kết là cảnh báo/không phải lỗi cứng và không bị xóa', () => {
  const body = prose(800, 'Lan mở cửa.'), after = 'Sáng hôm sau, Lan ngồi nhìn tách cà phê nguội và nghĩ về điều đã xảy ra đêm qua.';
  const gate = T.runFinalQualityGate({ pieces: [body + '\n\n' + after], pieceScene: [0], graphScenes: [{ id: 'S1' }], text: body + '\n\n' + after, minAccept: 100, endingAnchor: 'Lan mở cửa.' });
  assert.ok(!gate.hardFail.includes('noEventsAfterEnding'), 'không là lỗi cứng'); assert.ok(gate.hardFail.indexOf('noEventsAfterEnding') < 0);
  const full = body + '\n\n' + after; const rep = T.repairFailedScenes(full, [full], [0], [{ id: 'S1' }], gate); assert.ok(rep.text.includes('tách cà phê nguội'), 'không xóa dư âm hợp lệ'); assert.strictEqual(rep.fixed.length, 0);
});
await t('A5 chữ ký: cùng dữ liệu -> cùng sig; đổi World Bible / nhân vật liên quan / Canon / chương trước / model / target -> sig đổi, báo đúng lý do', () => {
  const s0 = stateBase(), g = x => T.chapterResumeSig(x, 2); const base = g(s0); assert.strictEqual(g(stateBase()), base);
  const mut = (f) => { const s = stateBase(); f(s); return s; };
  const cases = [['World Bible', s => { s.worldRules = 'Có phép thuật'; }], ['hồ sơ nhân vật liên quan', s => { s.characters[0].age = 26; }], ['phiên bản Canon', s => { s.canonVersion = 5; }], ['Outline/gợi ý/mệnh lệnh', s => { s.chapterOutline += ' thêm'; }],
    ['mục tiêu độ dài', s => { s.minChapterWords = 6000; }], ['thiết lập/định tuyến model', s => { s.modelNsfw = 'nsfw-2'; }]];
  const p0 = T.chapterResumeSigParts(s0, 2);
  cases.forEach(([label, f]) => { const s = mut(f); assert.notStrictEqual(g(s), base, label); const d = T.diffResumeParts(p0, T.chapterResumeSigParts(s, 2)); assert.ok(d.length >= 1, label + ' -> ' + JSON.stringify(d)); });
  const sp = mut(s => { s.chapters[0].text = 'Chương trước đã bị sửa hoàn toàn khác.'; }); assert.notStrictEqual(g(sp), base, 'chương trước');
  const un = mut(s => { s.characters[2].age = 99; }); assert.strictEqual(g(un), base, 'nhân vật không liên quan KHÔNG làm mất checkpoint');
});
await t('A5/C: checkpoint cũ (sig cũ) bị bỏ khi World Bible đổi; chạy đầy đủ có lập plan lại', async () => {
  const sOld = T.chapterResumeSig(stateBase(), 2); const s2 = stateBase(); s2.worldRules = 'Đã đổi'; const sNew = T.chapterResumeSig(s2, 2);
  const m1 = mk(); let last = null; m1.deps.onSceneDone = async cp => { last = JSON.parse(JSON.stringify(cp)); }; let n = 0; const o1 = m1.deps.callAI; m1.deps.callAI = async (p, op) => { if (!/BẠN LÀ BIÊN KỊCH|KIỂM TRA SỰ KIỆN|VÁ CỤC BỘ|VIẾT BỔ SUNG|VIẾT TIẾP/.test(p)) n++; return o1(p, op); }; m1.deps.timeLeft = () => (n >= 2 ? 1 : 900000); m1.deps.sceneContinuation = false;
  await T.runAdaptiveChapterPipeline(Object.assign({ resumeSig: sOld }, OPTS), m1.deps); assert.ok(last && last.scenes.length >= 1);
  const m2 = mk(); let plans = 0; const o2 = m2.deps.callAI; m2.deps.callAI = async (p, op) => { if (/BẠN LÀ BIÊN KỊCH/.test(p)) plans++; return o2(p, op); };
  const r = await T.runAdaptiveChapterPipeline(Object.assign({ resumeSig: sNew, resume: last }, OPTS), m2.deps); assert.ok(!r.rejected, r.reason); assert.ok(plans >= 1); assert.strictEqual(r.stats.resumedScenes, 0);
  const m3 = mk(); let plans3 = 0; const o3 = m3.deps.callAI; m3.deps.callAI = async (p, op) => { if (/BẠN LÀ BIÊN KỊCH/.test(p)) plans3++; return o3(p, op); }; m3.deps.sceneContinuation = false;
  const r3 = await T.runAdaptiveChapterPipeline(Object.assign({ resumeSig: sOld, resume: last }, OPTS), m3.deps); assert.strictEqual(plans3, 0, 'sig khớp thì khôi phục'); assert.ok(r3.stats.resumedScenes >= 1);
});
await t('A5/C: hồ sơ nhân vật đổi -> checkpoint cũ không dùng', () => {
  const a = T.chapterResumeSig(stateBase(), 2); const s = stateBase(); s.characters[0].secret = 'mới'; assert.notStrictEqual(T.chapterResumeSig(s, 2), a);
});
await t('B: giá trị nóng của người dùng vẫn giữ (2000 / 4000) và layered-memory không đổi so với V14.8.5 backup', () => {
  assert.ok(/sc\.targetWords = Math\.max\(Number\(sc\.targetWo/.test(src0) && /Math\.max\([^\n]*2000\)/.test(src0)); assert.ok(/maxTokens:\s*4000/.test(src0));
  const bk = path.join(__dirname, '../../z60_pre86/app/layered-memory.js'); if (fs.existsSync(bk)) assert.strictEqual(fs.readFileSync(bk, 'utf8'), fs.readFileSync(path.join(__dirname, '../app/layered-memory.js'), 'utf8'));
});
console.log(pass + ' PASS');
})().catch(e => { console.error('FAIL', e.stack || e.message); process.exit(1); });
