'use strict';
/* V14.11.0 — Scene Lifecycle: 3 tình huống rủi ro nhất (mock/cục bộ, KHÔNG gọi model thật):
   (1) cảnh chủ động dừng ở cuối chương; (2) cảnh tiếp sang chương mới (và sang scene kế trong chương);
   (3) timeout trong Background Worker (API 504 giữa scene, và hết giờ job) + resume. */
const assert = require('assert'), fs = require('fs'), path = require('path'), vm = require('vm');
process.env.ALLOW_INSECURE_ENDPOINT = process.env.ALLOW_INSECURE_ENDPOINT || '1';
const h = require('./qa/worker_harness.js');
const core = fs.readFileSync(path.join(__dirname, '../shared/core.js'), 'utf8');
const ctx = {}; vm.createContext(ctx); vm.runInContext(core + '\n;this.C={classifySceneLifecycle,SCENE_LIFECYCLE,hotActOpen};', ctx); const C = ctx.C;
let pass = 0, fail = 0; async function t(n, f) { try { await f(); pass++; console.log('PASS ' + n); } catch (e) { fail++; console.error('FAIL ' + n + ' - ' + e.message); } }
const FIN = /CẢNH NÓNG ĐANG DỞ/;
const para = x => x + ' Hắn ngậm lấy môi nàng, thúc vào sâu hơn, nàng rên khẽ, hông cong lên đón hắn, hai bàn tay siết lấy nhau.';
const openAct = ['Một.', 'Hai.', 'Ba.', 'Bốn.', 'Năm.'].map(para).join('\n\n') + '\n\nHắn đút vào sâu hơn, nàng ôm chặt lấy vai hắn và gật đầu.';
const scenes = (rec, hotOpenAt, extra) => null;
(async () => {
  /* ---- đơn vị: bộ phân loại vòng đời ---- */
  await t('0 phân loại: dừng chủ ý/dừng sạch/đã xong/bị cắt (token, timeout, API, suy biến, đuôi cụt) khác nhau', () => {
    const c = o => C.classifySceneLifecycle(o);
    assert.strictEqual(c({ text: openAct, intent: true, isFinal: true }).state, 'PAUSED');
    assert.strictEqual(c({ text: openAct }).state, 'CONTINUABLE');
    assert.strictEqual(c({ text: 'Họ nói chuyện xong rồi cùng ra về.\n\nCô khóa cửa lại.'.padEnd(300, ' ') + 'Hết ngày.' }).state, 'COMPLETED');
    assert.deepStrictEqual([c({ text: openAct, truncated: true }).reason, c({ text: openAct, timedOut: true }).reason, c({ text: openAct, apiError: true }).reason, c({ text: openAct, degenerate: true }).reason, c({ text: openAct.slice(0, -9) }).reason, c({ text: '' }).reason],
      ['token_limit', 'timeout', 'api_error', 'degenerate_output', 'cut_tail', 'empty_output']);
    assert.ok(c({ text: openAct, truncated: true }).needsRecovery && !c({ text: openAct }).needsRecovery && !c({ text: openAct, intent: true, isFinal: true }).needsRecovery, 'chỉ INTERRUPTED cần phục hồi');
  });

  /* ---- (1) cảnh chủ động dừng ở cuối chương ---- */
  h.planScenes = 2; h.sceneWords = 700; h.hotScene = 2; let ch1 = null;
  const runOpenFinal = async (id, hint) => { const fin = []; h.reset(); h.setScript(rec => { if (rec.kind !== 'scene') return null; if (FIN.test(rec.usr)) { fin.push(1); return null; } if (rec.n === 1) return { content: openAct }; return null; });
    const j = await h.runJob(id, { storyState: { mature: true, nextChapterHint: hint || '', chapterWordMin: 700, chapterWordMax: 2400, minChapterWords: 700 } }); return { j, fin }; };
  await t('1a Outline ghi "còn tiếp": scene cuối dừng giữa hành vi → KHÔNG Hot Finish, chương hoàn tất, văn không bị thêm cao trào', async () => {
    const r = await runOpenFinal('lc1a', 'Cảnh này chưa kết thúc, nối tiếp ở chương sau.'); ch1 = r.j;
    assert.strictEqual(r.j.status, 'completed', r.j.status + ' ' + r.j.error); assert.strictEqual(r.fin.length, 0, 'Hot Finish không được chạy');
    const txt = r.j.resultChapter.text; assert.ok(txt.includes('Hắn đút vào sâu hơn, nàng ôm chặt lấy vai hắn và gật đầu.'), 'giữ nguyên đoạn dừng');
    assert.ok(!/xuất ra|lên đỉnh|cực khoái|gục xuống/.test(txt.slice(txt.indexOf('Hắn đút vào sâu hơn'))), 'không có cao trào bịa thêm');
    const cp = r.j.resumeCheckpoint; if (cp) assert.ok(cp.scenes.every(s => s.state && s.state.lifecycle), 'scene state lưu lifecycle');
  });
  await t('1b không ghi gì trong Outline: dừng sạch giữa hành vi cũng KHÔNG bị ép (CONTINUABLE, không phải lỗi)', async () => {
    const r = await runOpenFinal('lc1b', ''); assert.strictEqual(r.j.status, 'completed'); assert.strictEqual(r.fin.length, 0);
  });
  await t('1c cảnh bị CẮT thật (finish_reason=length) mới kích hoạt phục hồi Hot Finish đúng 1 lượt', async () => {
    const fin = []; h.reset(); h.setScript(rec => { if (rec.kind !== 'scene') return null; if (FIN.test(rec.usr)) { fin.push(1); return { content: h.prose(260, 'K') + ' Hắn xuất ra, nàng gục xuống thở hổn hển, im lặng dài.' }; } if (rec.n === 1) return { content: openAct, finish: 'length' }; return null; });
    const j = await h.runJob('lc1c', { storyState: { mature: true, chapterWordMin: 700, chapterWordMax: 2400, minChapterWords: 700 } });
    assert.strictEqual(fin.length, 1, 'phục hồi đúng 1 lượt, thực tế ' + fin.length); assert.ok(/gục xuống thở hổn hển/.test(j.resultChapter.text));
  });
  await t('1d cảnh bị cắt NHƯNG tác giả ghi "còn tiếp": không ép cao trào (tôn trọng ý đồ), văn đã sinh được giữ', async () => {
    const fin = []; h.reset(); h.setScript(rec => { if (rec.kind !== 'scene') return null; if (FIN.test(rec.usr)) { fin.push(1); return null; } if (rec.n === 1) return { content: openAct, finish: 'length' }; return null; });
    const j = await h.runJob('lc1d', { storyState: { mature: true, nextChapterHint: 'giai đoạn 1/3, nối tiếp chương sau', chapterWordMin: 700, chapterWordMax: 2400, minChapterWords: 700 } });
    assert.strictEqual(fin.length, 0); assert.ok(j.resultChapter.text.includes('ôm chặt lấy vai hắn và gật đầu'));
  });

  /* ---- (2) cảnh tiếp sang chương mới / scene kế ---- */
  await t('2a chương mới nối cảnh dở (chương trước dừng sạch, chưa cao trào): scene mở đầu nhận luật nối tiếp, không luật khép trọn, không Hot Finish', async () => {
    assert.ok(ch1 && ch1.resultChapter, 'cần chương 1 từ ca 1a'); const prevText = ch1.resultChapter.text; const fin = [], prompts = [];
    h.reset(); h.planScenes = 2; h.hotScene = 1; h.setScript(rec => { if (rec.kind !== 'scene') return null; if (FIN.test(rec.usr)) { fin.push(1); return null; } prompts.push(rec.usr); return null; });
    const j = await h.runJob('lc2a', { storyState: { mature: true, chapters: [{ number: 1, title: 'C1', text: prevText, summary: 's', wordCount: h.wc(prevText) }], chapterWordMin: 700, chapterWordMax: 2400, minChapterWords: 700 } });
    assert.strictEqual(j.status, 'completed', j.status + ' ' + j.error); assert.strictEqual(fin.length, 0);
    const p0 = prompts[0] || ''; assert.ok(/CHƯƠNG TRƯỚC DỪNG GIỮA CẢNH/.test(p0), 'scene mở đầu phải có luật nối cảnh dở'); assert.ok(/KHÔNG tóm tắt lại chương trước/.test(p0) && !/PHẢI ĐI TRỌN MỘT VÒNG/.test(p0));
    assert.ok(/NATURAL SCENE ENGINE/.test(p0), 'prompt có khối ưu tiên Natural Scene Engine');
  });
  await t('2b scene kế trong cùng chương nhận luật nối khi scene trước dừng sạch giữa cảnh', async () => {
    const prompts = []; h.reset(); h.planScenes = 2; h.hotScene = 1; h.setScript(rec => { if (rec.kind !== 'scene') return null; prompts.push(rec.usr); if (rec.n === 0) return { content: openAct }; return null; });
    const j = await h.runJob('lc2b', { storyState: { mature: true, chapterWordMin: 700, chapterWordMax: 2400, minChapterWords: 700 } });
    assert.strictEqual(j.status, 'completed'); assert.ok(prompts.length >= 2); assert.ok(/SCENE TRƯỚC DỪNG GIỮA CẢNH/.test(prompts[1]), 'scene 2 phải biết scene 1 chưa khép'); assert.ok(!/SCENE TRƯỚC DỪNG GIỮA CẢNH/.test(prompts[0]));
  });
  await t('2c cảnh đã khép thì scene sau KHÔNG nhận luật nối (COMPLETED không bị viết tiếp)', async () => {
    const prompts = []; h.reset(); h.planScenes = 2; h.hotScene = 1; h.setScript(rec => { if (rec.kind !== 'scene') return null; prompts.push(rec.usr); if (rec.n === 0) return { content: openAct + '\n\nNàng lên đỉnh, run bần bật, hắn gục xuống bên cạnh nàng, hơi thở dần chậm lại.' }; return null; });
    const j = await h.runJob('lc2c', { storyState: { mature: true, chapterWordMin: 700, chapterWordMax: 2400, minChapterWords: 700 } });
    assert.strictEqual(j.status, 'completed'); assert.ok(!/SCENE TRƯỚC DỪNG GIỮA CẢNH/.test(prompts[1] || ''));
  });

  /* ---- (3) timeout trong Background Worker ---- */
  h.planScenes = 3; h.sceneWords = 1500; let cpA = null;
  await t('3a API timeout (504) ở scene 2: job lỗi nhưng GIỮ checkpoint scene 1 (có lifecycle), không mất văn bản đã chấp nhận', async () => {
    h.reset(); h.setScript(rec => (rec.kind === 'scene' && rec.n >= 1 ? { status: 504, message: 'gateway timeout' } : null));
    const j = await h.runJob('lc3a', { storyState: { chapterWordMin: 700, chapterWordMax: 6000, minChapterWords: 1000 } });
    assert.strictEqual(j.status, 'failed', j.status); assert.ok(j.resumeCheckpoint && j.resumeCheckpoint.scenes.length === 1, 'checkpoint 1 scene');
    assert.strictEqual(j.resumeCheckpoint.scenes[0].state.lifecycle, 'COMPLETED'); assert.ok(h.wc(j.resumeCheckpoint.scenes[0].text) > 800); cpA = JSON.parse(JSON.stringify(j.resumeCheckpoint));
  });
  await t('3b resume từ checkpoint: không lập plan lại, không viết lại/lặp scene 1, hoàn tất', async () => {
    h.reset(); h.setScript(null); const j = await h.runJob('lc3b', { resumeCheckpoint: cpA, status: 'queued', error: null, storyState: { chapterWordMin: 700, chapterWordMax: 6000, minChapterWords: 1000 } });
    assert.strictEqual(j.status, 'completed', j.status + ' ' + j.error); assert.strictEqual(h.calls.filter(c => c.kind === 'plan').length, 0, 'không lập plan lại');
    const txt = j.resultChapter.text, s1 = cpA.scenes[0].text; assert.strictEqual(txt.split(s1.slice(0, 120)).length - 1, 1, 'scene 1 chỉ xuất hiện đúng 1 lần'); assert.ok(h.wc(txt) > 3000);
  });
  await t('3c hết giờ job (deadline) giữa chương: dừng an toàn PAUSED, giữ checkpoint, không tạo kết thúc giả; resume viết nốt scene còn lại', async () => {
    const realNow = Date.now; let off = 0; Date.now = () => realNow() + off; let j1;
    try { h.reset(); h.setScript(rec => { if (rec.kind === 'scene' && rec.n === 1) off = 14 * 60 * 1000; return null; }); j1 = await h.runJob('lc3c', { storyState: { chapterWordMin: 700, chapterWordMax: 6000, minChapterWords: 1000 } }); } finally { Date.now = realNow; }
    assert.strictEqual(j1.completionState, 'PAUSED', 'completionState=' + j1.completionState); assert.strictEqual(j1.incomplete, true);
    assert.ok(j1.resumeCheckpoint && j1.resumeCheckpoint.scenes.length === 2); assert.ok(j1.resumeCheckpoint.scenes.every(s => s.state.lifecycle === 'COMPLETED'));
    assert.ok(!/Lan khóa cửa\./.test(j1.resultChapter.text.slice(-200)) || h.wc(j1.resultChapter.text) < 3500, 'không dựng kết giả');
    const keep = JSON.parse(JSON.stringify(j1.resumeCheckpoint)); h.reset(); h.setScript(null);
    const j2 = await h.runJob('lc3c2', { resumeCheckpoint: keep, status: 'queued', error: null, storyState: { chapterWordMin: 700, chapterWordMax: 6000, minChapterWords: 1000 } });
    assert.strictEqual(j2.status, 'completed'); assert.strictEqual(h.calls.filter(c => c.kind === 'plan').length, 0); assert.strictEqual(h.calls.filter(c => c.kind === 'scene').length <= 2, true, 'chỉ viết scene còn lại');
    keep.scenes.forEach(s => assert.strictEqual(j2.resultChapter.text.split(s.text.slice(0, 120)).length - 1, 1, 'scene ' + s.index + ' không bị lặp'));
  });
  console.log('v14_11_0 scene lifecycle: ' + pass + ' PASS, ' + fail + ' FAIL (mock/cục bộ)'); process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FAIL', e.stack || e.message); process.exit(1); });
