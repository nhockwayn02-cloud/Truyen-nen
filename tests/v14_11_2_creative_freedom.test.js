/* @suite unit */
'use strict';
/* V14.11.2 Creative Freedom: prompt không còn ép mỗi chương/cảnh phải đổi/cao trào/bước ngoặt; Quality Check chỉ gợi ý;
   Canon/continuity/khóa vẫn là lỗi nặng. Kiểm tra prompt/logic (mock) — KHÔNG đo chất lượng văn thật. */
const assert = require('assert'), fs = require('fs'), path = require('path'), vm = require('vm');
const core = fs.readFileSync(path.join(__dirname, '../shared/core.js'), 'utf8'), sb = {}; vm.createContext(sb);
vm.runInContext(core + '\n;Object.assign(this,{buildChapterPlanPrompt,progressRulesPrompt,noveltyLedgerBlock,matureScenePlanBlock,chapterCraftPlanBlock,evaluateReview,buildRewritePrompt,HOT_SCENE_COMPLETION_RULE,NATURAL_SCENE_ENGINE_BLOCK,BODY_PROSE_CRAFT});', sb);
let pass = 0, fail = 0; const t = (n, f) => { try { f(); pass++; console.log('PASS ' + n); } catch (e) { fail++; console.error('FAIL ' + n + ' - ' + e.message.split('\n')[0]); } };
const HARD = [/(?<!không bắt buộc )(?<!không cần )mỗi (chương|cảnh|scene|lượt viết) (đều )?(phải|bắt buộc|cần) (có )?(một )?(thay đổi|cao trào|bước ngoặt|biến chuyển|yếu tố mới)/i, /(ít nhất|ÍT NHẤT) MỘT (điều|yếu tố) (mới|phải)/, /cảnh phải đổi được/i, /bắt buộc, mỗi chương một lần/i, /mỗi cảnh nóng phải thêm/i, /Mỗi cảnh phải có hành động hoặc lựa chọn làm tình thế dịch chuyển/];
const st = { chapters: [{ text: 'x'.repeat(50) }], chapterMatureFocus: 'primary', mature: true };
const texts = () => [sb.buildChapterPlanPrompt({ chapterNumber: 3, context: 'c', recent: 'r', directive: 'd' }), sb.progressRulesPrompt(st), sb.noveltyLedgerBlock({ chapters: [{ text: 'nóng cảnh làm tình trong phòng' }] }, [{ text: 'làm tình trong phòng ngủ' }]), sb.matureScenePlanBlock(st, 3, st.chapters), sb.chapterCraftPlanBlock({ chapters: [] }, 6), sb.NATURAL_SCENE_ENGINE_BLOCK, sb.HOT_SCENE_COMPLETION_RULE, sb.BODY_PROSE_CRAFT].join('\n');
t('F1-F4 prompt không còn quy tắc cứng "mỗi chương/cảnh phải thay đổi/cao trào/bước ngoặt/yếu tố mới"', () => { const all = texts(); for (const re of HARD) assert.ok(!re.test(all), 'còn quy tắc cứng: ' + re); });
t('F1 chương sinh hoạt/đối thoại/chuyển tiếp được nêu rõ là hợp lệ trong luật tiến triển', () => { const p = sb.progressRulesPrompt(st); assert.ok(/KHÔNG bắt buộc mỗi chương phải có thay đổi/.test(p) && /sinh hoạt thường ngày/.test(p) && /chuyển tiếp/.test(p)); });
t('F5 stagnation/arcStall/thiếu novelty KHÔNG là lỗi nặng và KHÔNG kích hoạt viết lại tự động', () => {
  const r = sb.evaluateReview({ score: 95, stagnation: true, stagnationNotes: ['cảnh lặp'], arcStall: true, arcNotes: ['chưa tiến'] }, {});
  assert.notStrictEqual(r.verdict, 'HARD_FAIL'); assert.strictEqual(r.hardFailures.length, 0); assert.ok(JSON.stringify(r).includes('Gợi ý'));
});
t('F6 Canon/continuity vẫn bảo vệ: retcon, knowledgeViolation, nhân vật lạ => vẫn HARD_FAIL', () => {
  for (const k of ['retcon', 'knowledgeViolation', 'unauthorizedImportantCharacter']) { const r = sb.evaluateReview({ score: 95, [k]: true }, {}); assert.strictEqual(r.verdict, 'HARD_FAIL', k); }
});
t('F6b khối Plot đã gắn nhãn: mục [KHÓA]/[ĐÃ XÁC NHẬN] là canon không được mâu thuẫn; AI suy luận chỉ tham khảo', () => { assert.ok(/mục \[KHÓA\]\/\[ĐÃ XÁC NHẬN\] là canon, không được mâu thuẫn/.test(core) && /AI suy luận chỉ để tham khảo/.test(core)); });
t('F-priority Natural Scene Engine vẫn xếp Canon/khóa/ý đồ tác giả lên trước các yếu tố sáng tác', () => { assert.ok(/TÍNH TOÀN VẸN TRUYỆN/.test(sb.NATURAL_SCENE_ENGINE_BLOCK) && /Canon/.test(sb.NATURAL_SCENE_ENGINE_BLOCK)); });
console.log('v14_11_2 creative freedom: ' + pass + ' PASS, ' + fail + ' FAIL (prompt/logic mock)'); process.exit(fail ? 1 : 0);
