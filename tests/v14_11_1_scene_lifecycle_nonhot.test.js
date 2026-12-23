'use strict';
/* V14.11.1 — Scene Lifecycle cho scene KHÔNG nóng + tín hiệu đa nguồn + Plan/Writer thống nhất (mock/fixture/prompt-structure; KHÔNG gọi model thật). */
const assert = require('assert'), fs = require('fs'), path = require('path'), vm = require('vm');
process.env.ALLOW_INSECURE_ENDPOINT = process.env.ALLOW_INSECURE_ENDPOINT || '1';
const h = require('./qa/worker_harness.js');
const core = fs.readFileSync(path.join(__dirname, '../shared/core.js'), 'utf8');
const ctx = { console, Date, Math, JSON }; vm.createContext(ctx);
vm.runInContext(core + '\n;this.C={classifySceneLifecycle,sceneFlowIntent,lifecycleCarriesOver,chapterEndsUnfinished,submissionLadderBlock,buildChapterPlanPrompt,matureScenePlanBlock,buildAdaptiveSceneWritePrompt,CHARACTER_EMBODIMENT_GUIDANCE,SCENE_ADULT_BODY_ANCHOR,NATURAL_SCENE_ENGINE_BLOCK,HOT_SCENE_COMPLETION_RULE,UNFINISHED_PREV_SCENE_RULE,UNFINISHED_SCENE_RULE,CONTINUITY_GUARD_RULE,HOT_SCENE_FINISH_RULE,EROTIC_ARC_PACING_CRAFT,SCENE_APPEARANCE_ANCHOR};', ctx); const C = ctx.C;
let pass = 0, fail = 0; async function t(n, f) { try { await f(); pass++; console.log('PASS ' + n); } catch (e) { fail++; console.error('FAIL ' + n + ' - ' + e.message); } }
const P = x => x + ' Hắn ngậm lấy môi nàng, thúc vào sâu hơn, nàng rên khẽ, hông cong lên đón hắn, hai bàn tay siết lấy nhau.';
const openAct = ['Một.', 'Hai.', 'Ba.', 'Bốn.', 'Năm.'].map(P).join('\n\n') + '\n\nHắn đút vào sâu hơn, nàng ôm chặt lấy vai hắn và gật đầu.';
const closedAct = openAct + '\n\nNàng lên đỉnh, run bần bật, hắn gục xuống bên cạnh nàng, hơi thở dần chậm lại.';
const talk = '— Chị nghĩ ai là người đã chuyển hồ sơ đi? — Mai hỏi.\n\nLan không trả lời ngay. Cô nhìn ra cửa sổ, nơi ánh đèn tầng dưới vẫn sáng.\n\n— Chưa biết. Nhưng không phải người trong phòng này. — Cô nói khẽ.';
const mkScene = (i, o) => Object.assign({ id: 'S' + i, location: 'Văn phòng', time: 'Tối ' + i, characters: ['Lan', 'Mai'], purpose: 'p' + i, beats: ['b' + i], mustChange: 'Lan biết ' + i, handoff: 'h' + i, targetWords: 700 }, o || {});
const planOf = scenes => JSON.stringify({ chapterGoal: 'g', endingAnchor: 'Lan khóa cửa.', scenes });
const ST = (o) => Object.assign({ chapterWordMin: 600, chapterWordMax: 2600, minChapterWords: 600 }, o || {});
async function run(id, scenes, texts, st, over) {
  const prompts = []; h.reset(); h.planScenes = scenes.length;
  h.setScript(rec => { if (rec.kind === 'plan') return { content: planOf(scenes) }; if (rec.kind !== 'scene') return null; prompts.push(rec.usr); const v = texts && texts[rec.n]; return v ? (typeof v === 'string' ? { content: v } : v) : null; });
  const j = await h.runJob(id, Object.assign({ storyState: ST(st) }, over || {})); return { j, prompts }; }
const lcOf = j => { const cps = (j.resumeCheckpoint && j.resumeCheckpoint.scenes) || []; if (cps.length) return cps.map(s => s.state && s.state.lifecycle + ':' + (s.state.lifecycleReason || '')); const tel = (((j.resultChapter || {}).adaptiveStats || {}).sceneTelemetry) || []; return tel.map(m => m.lifecycle + ':' + (m.lifecycleReason || '')); };   // job hoàn tất thì checkpoint được dọn → đọc telemetry đã lưu cùng chương
const UPREV = /SCENE TRƯỚC DỪNG GIỮA CẢNH/;
(async () => {
  await t('1 Non-hot dialogue continuation: scene đối thoại ghi "chưa kết thúc" → PAUSED; scene kế nhận luật nối', async () => {
    const r = await run('n1', [mkScene(1, { purpose: 'Lan và Mai tranh luận; cuộc đối thoại chưa kết thúc, tiếp tục ở scene sau' }), mkScene(2)], [talk + ' ' + h.prose(500, 'A')]);
    assert.strictEqual(r.j.status, 'completed', r.j.status + r.j.error); assert.ok(/^PAUSED:author_continue/.test(lcOf(r.j)[0]), lcOf(r.j)[0]); assert.ok(UPREV.test(r.prompts[1])); assert.ok(!UPREV.test(r.prompts[0]));
  });
  await t('2 Non-hot investigation continuation: điều tra "chưa có kết luận" → PAUSED, không phải COMPLETED dù có dấu chấm', async () => {
    const r = await run('n2', [mkScene(1, { beats: ['Lan lục hồ sơ, chưa có kết luận về kẻ rò rỉ'] }), mkScene(2)], null);
    assert.ok(/^PAUSED/.test(lcOf(r.j)[0]), lcOf(r.j)[0]); assert.ok(UPREV.test(r.prompts[1]));
  });
  await t('3 Explicit outline continuation: Outline/Kế hoạch ghi rõ → scene CUỐI PAUSED, lưu vào chương; chương sau nối dù KHÔNG có nội dung nóng', async () => {
    const r = await run('n3', [mkScene(1), mkScene(2)], null, { nextChapterHint: 'Cuộc tranh luận này chưa kết thúc, nối tiếp ở chương sau.' });
    assert.deepStrictEqual(lcOf(r.j).map(x => x.split(':')[0]), ['COMPLETED', 'PAUSED'], 'chỉ scene cuối nhận chỉ dẫn cấp chương: ' + lcOf(r.j));
    const ch = r.j.resultChapter; assert.strictEqual(ch.adaptiveStats.chapterLifecycle, 'PAUSED'); assert.ok(C.chapterEndsUnfinished({ text: 'Lan nói xong. Mai gật đầu.', adaptiveStats: ch.adaptiveStats }), 'chương sau phải thấy cảnh dở từ lifecycle đã lưu');
    const p2 = []; h.reset(); h.planScenes = 1; h.setScript(rec => { if (rec.kind === 'scene') p2.push(rec.usr); return null; });
    const j2 = await h.runJob('n3b', { storyState: ST({ chapters: [{ number: 1, title: 'C1', text: ch.text, summary: 's', wordCount: ch.wordCount, adaptiveStats: ch.adaptiveStats }] }) });
    assert.strictEqual(j2.status, 'completed'); assert.ok(/CHƯƠNG TRƯỚC DỪNG GIỮA CẢNH/.test(p2[0]), 'scene mở đầu chương 2 phải nhận luật nối');
  });
  await t('4 Explicit scene handoff: "chuyển sang kho hồ sơ" → COMPLETED (author_transition), scene kế KHÔNG bị buộc tiếp tục', async () => {
    const r = await run('n4', [mkScene(1, { handoff: 'Lan rời phòng, chuyển sang kho hồ sơ' }), mkScene(2, { location: 'Kho hồ sơ' })], [openAct + ' ' + h.prose(300, 'B')]);
    assert.ok(/^COMPLETED:author_transition/.test(lcOf(r.j)[0]), lcOf(r.j)[0]); assert.ok(!UPREV.test(r.prompts[1]), 'ý chuyển cảnh của tác giả thắng tín hiệu cảnh nóng');
  });
  await t('5 Clean scene completion: scene thường → COMPLETED, scene kế không nhận luật nối', async () => {
    const r = await run('n5', [mkScene(1), mkScene(2)], null); assert.ok(/^COMPLETED:closed/.test(lcOf(r.j)[0]) && /^COMPLETED/.test(lcOf(r.j)[1]), lcOf(r.j).join()); assert.ok(!UPREV.test(r.prompts[1]));
  });
  await t('6 Incomplete scene objective: mục tiêu đã kiểm và thiếu → CONTINUABLE nhưng KHÔNG ép scene sau "tiếp tục" (chống chain giả)', () => {
    const c = C.classifySceneLifecycle({ text: talk, objectiveIncomplete: true, flow: 'none' }); assert.strictEqual(c.state, 'CONTINUABLE'); assert.strictEqual(c.reason, 'objective_incomplete'); assert.strictEqual(C.lifecycleCarriesOver(c.state, c.reason), false);
    assert.strictEqual(C.classifySceneLifecycle({ text: talk, objectiveIncomplete: false }).state, 'COMPLETED'); assert.ok(/objectiveIncomplete: sceneOwnItems\(scene\)\.some\(it => beatLedger\[it\.n\] && beatLedger\[it\.n\]\.done === false\)/.test(core), 'chỉ tính khi mục đã được KIỂM và thấy thiếu');
  });
  await t('7 Non-final scene: chỉ dẫn cấp chương không lan sang scene giữa chương; chỉ dẫn cấp scene áp đúng scene đó', () => {
    const st = { nextChapterHint: 'chưa kết thúc, nối tiếp ở chương sau' };
    assert.strictEqual(C.sceneFlowIntent(st, mkScene(1), false), 'none'); assert.strictEqual(C.sceneFlowIntent(st, mkScene(2), true), 'continue');
    assert.strictEqual(C.sceneFlowIntent({}, mkScene(1, { handoff: 'cảnh này còn tiếp ở scene sau' }), false), 'continue');
  });
  await t('8 Interrupted scene (token cắt, scene KHÔNG nóng): lifecycle INTERRUPTED/token_limit, văn đã sinh được giữ', async () => {
    const r = await run('n8', [mkScene(1)], [{ content: talk + ' ' + h.prose(400, 'C'), finish: 'length' }]);
    const a = r.j.resultChapter.adaptiveStats; assert.strictEqual(a.chapterLifecycle, 'INTERRUPTED'); assert.strictEqual(a.chapterLifecycleReason, 'token_limit'); assert.ok(/Chưa biết\.\s+Nhưng không phải người trong phòng này/.test(r.j.resultChapter.text), 'văn đã sinh vẫn còn (formatter chỉ ngắt đoạn)');
  });
  await t('9 API timeout (504): job lỗi, GIỮ checkpoint scene đã xong kèm lifecycle', async () => {
    const prompts = []; h.reset(); h.planScenes = 3; h.sceneWords = 800; h.setScript(rec => { if (rec.kind === 'plan') return { content: planOf([mkScene(1, { purpose: 'tranh luận chưa kết thúc, tiếp tục ở scene sau' }), mkScene(2), mkScene(3)]) }; if (rec.kind === 'scene') { prompts.push(rec.usr); if (rec.n >= 1) return { status: 504, message: 'gateway timeout' }; } return null; });
    const j = await h.runJob('n9', { storyState: ST() }); assert.strictEqual(j.status, 'failed'); assert.ok(j.resumeCheckpoint && j.resumeCheckpoint.scenes.length === 1); assert.ok(/^PAUSED/.test(lcOf(j)[0])); global.__cp9 = JSON.parse(JSON.stringify(j.resumeCheckpoint));
  });
  await t('10 Truncated output: phân loại token_limit/degenerate/cut_tail/empty/timeout/api_error đều INTERRUPTED và cần phục hồi', () => {
    [['truncated', 'token_limit'], ['degenerate', 'degenerate_output'], ['timedOut', 'timeout'], ['apiError', 'api_error']].forEach(([k, r]) => { const c = C.classifySceneLifecycle({ text: talk, [k]: true }); assert.ok(c.state === 'INTERRUPTED' && c.reason === r && c.needsRecovery, k); });
    assert.strictEqual(C.classifySceneLifecycle({ text: talk.slice(0, -4) }).reason, 'cut_tail'); assert.strictEqual(C.classifySceneLifecycle({ text: '' }).reason, 'empty_output');
  });
  await t('11 Resume after interruption: scene PAUSED từ checkpoint vẫn khiến scene viết tiếp nhận luật nối; không lập plan lại, không lặp scene cũ', async () => {
    const cp = global.__cp9; assert.ok(cp, 'cần checkpoint từ ca 9'); const prompts = []; h.reset(); h.setScript(rec => { if (rec.kind === 'scene') prompts.push(rec.usr); return null; });
    const j = await h.runJob('n11', { resumeCheckpoint: cp, status: 'queued', error: null, storyState: ST() });
    assert.strictEqual(j.status, 'completed', j.status + j.error); assert.strictEqual(h.calls.filter(c => c.kind === 'plan').length, 0); assert.ok(UPREV.test(prompts[0]), 'scene 2 sau resume vẫn biết scene 1 chưa khép');
    assert.strictEqual(j.resultChapter.text.split(cp.scenes[0].text.slice(0, 120)).length - 1, 1, 'scene 1 không bị lặp');
  });
  await t('12 Hot scene continuation: cảnh nóng dừng sạch chưa cao trào → CONTINUABLE/open_act_clean_stop, mang sang scene kế', async () => {
    const r = await run('n12', [mkScene(1, { beats: ['cảnh nóng b1'] }), mkScene(2)], [openAct]); assert.ok(/^CONTINUABLE:open_act_clean_stop/.test(lcOf(r.j)[0]), lcOf(r.j)[0]); assert.ok(UPREV.test(r.prompts[1]));
  });
  await t('13 Hot scene completion: có cao trào → COMPLETED, scene kế không nhận luật nối', async () => {
    const r = await run('n13', [mkScene(1, { beats: ['cảnh nóng b1'] }), mkScene(2)], [closedAct]); assert.ok(/^COMPLETED/.test(lcOf(r.j)[0]), lcOf(r.j)[0]); assert.ok(!UPREV.test(r.prompts[1]));
  });
  await t('14 Ambiguous intent: Outline chung chung, câu cuối ngắn, thoại mở, nhịp chậm → KHÔNG đánh dấu dở; không có chỉ dẫn rõ ràng = none', async () => {
    const st = { chapterOutline: 'Lan gặp Mai và bàn kế hoạch tuần tới. Họ nói về hồ sơ và lịch họp.', nextChapterHint: 'Hai người nói chuyện chậm, không có sự kiện lớn.', directive: 'Giữ nhịp chậm.' };
    assert.strictEqual(C.sceneFlowIntent(st, mkScene(2), true), 'none');
    ['— Chị nghĩ sao?', 'Cô gật đầu.', 'Im lặng.'].forEach(tail => assert.strictEqual(C.classifySceneLifecycle({ text: talk + '\n\n' + tail, flow: 'none' }).state, 'COMPLETED', tail));
    const r = await run('n14', [mkScene(1), mkScene(2)], null, st); assert.ok(lcOf(r.j).every(x => /^COMPLETED/.test(x)), lcOf(r.j).join());
  });
  /* ---- A–F: fixture/prompt-structure (KHÔNG phải kiểm chất lượng văn bằng model thật) ---- */
  const stP = { chapters: [], characters: [{ name: 'Lan', tier: 'major' }, { name: 'Mai', tier: 'major' }], mainCharProfile: { name: 'Lan', age: '28', appearance: 'cao 1m65, tóc ngắn' } };
  const wp = (sc, st) => C.buildAdaptiveSceneWritePrompt({ state: Object.assign({}, stP, st), scene: sc, allowedCast: 'Lan, Mai', isOpeningScene: false });
  await t('A Scene chậm: prompt không ép biến cố/thay đổi/hành động thừa; có Natural Scene Engine', () => {
    const p = wp(mkScene(1, { purpose: 'Hai người trò chuyện dài, không có biến cố', beats: ['nói chuyện chậm'] }));
    assert.ok(/NATURAL SCENE ENGINE/.test(p) && /không cố tạo cao trào hay tình tiết chỉ để đủ độ dài/.test(p)); assert.ok(!/PHẢI (?:có )?(?:một )?thay đổi|ít nhất một thay đổi|thay đổi mới ở mỗi/.test(p), 'không còn luật ép thay đổi');
    assert.ok(/không bắt buộc đủ ở mọi cảnh/.test(p) && /cảnh chậm, tĩnh/.test(p));
  });
  await t('B Scene tiếp tục: luật nối cấm mở lại từ đầu/lặp/kết giả, không ép biến chuyển mới', () => {
    [C.UNFINISHED_PREV_SCENE_RULE, C.UNFINISHED_SCENE_RULE].forEach(r => { assert.ok(/không lặp đoạn trước/.test(r) && /không tạo kết thúc giả/.test(r) && /không mở lại sự kiện đã kết thúc/.test(r)); assert.ok(!/ít nhất một thay đổi/.test(r) && !/(?<!ép )phải có (?:một )?thay đổi/i.test(r)); });
    assert.ok(/Không ép nhân vật phải có biến chuyển mới|Không ép phải có thay đổi mới/.test(C.UNFINISHED_PREV_SCENE_RULE + C.UNFINISHED_SCENE_RULE));
  });
  await t('C Chuyển cảnh: không còn luật tuyệt đối cấm nhảy giờ/đổi địa điểm; guard có điều kiện nêu rõ khi nào được chuyển', () => {
    [C.HOT_SCENE_COMPLETION_RULE, C.HOT_SCENE_FINISH_RULE, C.CONTINUITY_GUARD_RULE].forEach(r => { assert.ok(!/TUYỆT ĐỐI/.test(r)); assert.ok(/continuity guard CÓ ĐIỀU KIỆN/.test(r)); });
    ['Outline/Kế hoạch chỉ dẫn', 'tác giả yêu cầu', 'cảnh đã làm xong chức năng', 'đoạn nối tự nhiên'].forEach(k => assert.ok(C.CONTINUITY_GUARD_RULE.includes(k), k));
    const p = wp(mkScene(1, { purpose: 'kết thúc cuộc đối thoại và chuyển sang kho hồ sơ' })); assert.ok(!/TUYỆT ĐỐI không (?:nhảy giờ|đổi địa điểm)/.test(p));
  });
  await t('D Character consistency: embodiment giữ hồ sơ + chống lặp + đồng thuận; alias cũ còn; "đã giới thiệu" không ép chi tiết mới mỗi scene', () => {
    assert.strictEqual(C.SCENE_ADULT_BODY_ANCHOR, C.CHARACTER_EMBODIMENT_GUIDANCE); const g = C.CHARACTER_EMBODIMENT_GUIDANCE;
    ['KHÔNG phải checklist', 'GIỮ HỒ SƠ', 'CHỐNG LẶP', 'ĐỒNG THUẬN', 'không bắt buộc dùng hết', 'không coi im lặng, do dự hay thiếu phản ứng là đồng thuận', 'không dùng mô tả cơ thể hay phản ứng sinh lý để che lấp hoặc thay thế sự đồng thuận', 'nhân vật trưởng thành'].forEach(k => assert.ok(g.includes(k), k));
    assert.ok(!/MỌI người tham gia cảnh nóng đều phải|Cấm chỉ viết "to lớn"|PHẢI ra chữ|phải ra chữ/.test(g)); assert.ok(/KHÔNG bắt buộc mỗi scene/.test(C.SCENE_APPEARANCE_ANCHOR));
  });
  await t('E Plan freedom: Plan Engine không áp cung kháng cự/điểm gãy/day dứt, không thang khuất phục; Outline là nguồn chính', () => {
    const p = C.buildChapterPlanPrompt({ chapterNumber: 3, context: 'c', recent: 'r', directive: 'd', mainCharName: 'A', mature: true, matureFocus: 'primary' });
    assert.ok(/KHÔNG áp một cung cố định cho mọi cảnh/.test(p) && /đồng thuận thể hiện qua hành vi/.test(p) && /Outline, tính cách, quá khứ, động cơ/.test(p));
    assert.ok(!/kháng cự →|cơ thể phản bội|điểm gãy|đổ quá nhanh|day dứt sau khi đổ|THANG KHUẤT PHỤC|khuất phục/i.test(p), 'plan không còn cấu trúc cưỡng chế');
    assert.strictEqual(C.submissionLadderBlock({ mature: true, characters: [{ name: 'Mai', tier: 'major', firstAppearance: 1 }], chapters: [{ text: 'Mai gặp Lan.' }] }, 2, []), '');
    const wpHot = wp(mkScene(1, { beats: ['cảnh nóng b1'] }), { mature: true }); assert.ok(!/THANG KHUẤT PHỤC|ĐIỂM GÃY|kháng cự →/.test(wpHot)); assert.ok(!/cơ thể phản bội/.test(wpHot.replace(/KHÔNG dùng chung công thức "[^"]*"/g, '')), 'chỉ còn lời CẤM công thức cũ, không còn chỉ dẫn dùng nó');
  });
  console.log('v14_11_1 scene lifecycle non-hot + plan/writer: ' + pass + ' PASS, ' + fail + ' FAIL (mock/fixture)'); process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FAIL', e.stack || e.message); process.exit(1); });
