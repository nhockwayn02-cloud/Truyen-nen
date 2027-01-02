/* @suite unit */
'use strict';
/* V14.11.4 — Đường BACKGROUND (worker thật + mock model): KẾT CỨNG dừng đúng mốc, sổ Canon trả về adaptiveStats.integrity, không thêm API call. */
const assert = require('assert');
process.env.ALLOW_INSECURE_ENDPOINT = process.env.ALLOW_INSECURE_ENDPOINT || '1';
const h = require('./qa/worker_harness.js');
let pass = 0, fail = 0; async function t(n, f) { try { await f(); pass++; console.log('PASS ' + n); } catch (e) { fail++; console.error('FAIL ' + n + ' - ' + ((e && e.stack) || e).split('\n').slice(0, 3).join(' | ')); } }
const ENDP = 'Lan khóa cửa kho lại, nét mặt lạnh tanh.';
(async () => {
  await t('W1 Background: KẾT CỨNG -> chỉ 1/3 scene được gọi, không continuation/top-up, văn sau điểm kết bị cắt, trạng thái không INCOMPLETE vì thiếu từ', async () => {
    h.reset(); h.planScenes = 3; const sceneCalls = []; let k = 0;
    h.setScript(rec => { if (rec.kind === 'scene') { k++; sceneCalls.push(rec.usr); return { content: h.prose(700, 'Mở đầu.') + '\n\n' + ENDP + '\n\nRồi Lan đứng đó nghĩ rất lâu về cả đời mình và mọi lời hứa.\n\n' + h.prose(500, '') }; } return null; });
    const j = await h.runJob('igEnd1', { storyState: { nextChapterHint: 'KẾT CỨNG: ' + ENDP } });
    assert.strictEqual(j.status, 'completed', j.status + ' ' + j.error); assert.strictEqual(h.calls.filter(c => c.kind === 'scene').length, 1, 'số lần gọi scene: ' + h.calls.filter(c => c.kind === 'scene').length);
    const ch = j.resultChapter, ad = ch.adaptiveStats; assert.ok(ch.text.trim().endsWith(ENDP), ch.text.slice(-120)); assert.ok(!ch.text.includes('nghĩ rất lâu'));
    assert.strictEqual(ad.endingHardStop, true); assert.strictEqual(ad.integrity.ending.status, 'trimmed'); assert.ok(ad.integrity.ending.removedTail.includes('nghĩ rất lâu'));
    assert.ok(!/thiếu từ|thiếu scene/.test(((ch.completion && ch.completion.reasons) || []).join('|')), JSON.stringify(ch.completion));
  });
  await t('W2 Background: không đặt kết -> chạy đủ scene như cũ, có sổ integrity trong adaptiveStats (tương thích truyện cũ)', async () => {
    h.reset(); h.planScenes = 2; h.setScript(() => null); const j = await h.runJob('igNone', {}); const withIg = h.calls.length;
    h.reset(); h.planScenes = 2; h.setScript(() => null); await h.runJob('igOff', { storyState: { integrity: { settings: { enabled: false } } } });
    assert.strictEqual(withIg, h.calls.length, 'bật kiểm tra toàn vẹn không được thêm API call so với tắt: ' + withIg + ' vs ' + h.calls.length);
    assert.strictEqual(j.status, 'completed'); const ad = j.resultChapter.adaptiveStats; assert.ok(ad.integrity && ad.integrity.events.length >= 2); assert.strictEqual(ad.endingHardStop, false);
  });
  await t('W3 Background nhận sổ Canon từ client: vật dụng đã phá hủy -> cảnh dùng lại bị gắn cảnh báo; prompt scene chứa khối TOÀN VẸN TRUYỆN', async () => {
    h.reset(); h.planScenes = 1; const prompts = []; h.setScript(rec => { if (rec.kind === 'scene') { prompts.push(rec.usr); return { content: h.prose(500, 'Mở đầu.') + '\n\nMai dùng điện thoại của Mai gọi cho Lan.\n\n' + h.prose(500, '') }; } return null; });
    const ig = { schema: 1, settings: { enabled: true }, items: { 'dien thoai@mai': { itemId: 'I1', name: 'điện thoại', owner: 'Mai', holder: 'Mai', status: 'destroyed', condition: 'destroyed', confirmed: true, lastChangedAt: { chapter: 1, scene: 'S1' }, history: [] } }, injuries: {}, characters: {}, secrets: [] };
    const j = await h.runJob('igCanon', { storyState: { integrity: ig } }); assert.strictEqual(j.status, 'completed', j.error);
    assert.ok(/TOÀN VẸN TRUYỆN/.test(prompts[0]) && /PHÁ HỦY/.test(prompts[0]), 'prompt worker thiếu khối Canon');
    const v = j.resultChapter.adaptiveStats.integrity.violations; assert.ok(v.some(x => x.cls === 'item_destroyed' && x.sev === 'P0'), JSON.stringify(v));
  });
  console.log('v14_11_4 worker integrity: ' + pass + ' PASS, ' + fail + ' FAIL (worker thật + mock model)'); process.exit(fail ? 1 : 0);
})();
