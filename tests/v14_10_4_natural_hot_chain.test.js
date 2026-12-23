'use strict';
const fs = require('fs'), path = require('path'), vm = require('vm'), assert = require('assert');
const src = fs.readFileSync(path.join(__dirname, '../shared/core.js'), 'utf8');
const ctx = {}; vm.createContext(ctx);
vm.runInContext(src + '\n;this.E={HOT_SCENE_COMPLETION_RULE,HOT_SCENE_FINISH_RULE,UNFINISHED_SCENE_RULE,hotContinueIntent,hotActOpen,endsMidScene,buildHotFinishPrompt};', ctx);
const E = ctx.E; let pass = 0;
function t(n, f) { f(); pass++; console.log('PASS ' + n); }
t('1 luật viết cảnh nóng là luật mềm, không ép khép trọn', () => {
  const r = E.HOT_SCENE_COMPLETION_RULE;
  assert.ok(/KHÔNG ÉP KHÉP TRỌN/.test(r) && /được dừng giữa chừng/.test(r) && /KHÔNG viết cao trào/.test(r));
  assert.ok(!/PHẢI ĐI TRỌN MỘT VÒNG/.test(r));
  assert.ok(/dư âm NGẮN/.test(r) && /không cần chăm sóc\/trò chuyện sau cảnh/.test(r) && /continuity guard CÓ ĐIỀU KIỆN/.test(r) && !/TUYỆT ĐỐI/.test(r)   /* V14.11.1: bỏ luật tuyệt đối nhảy giờ/đổi chỗ */);
});
t('2 luật cũ (khép trọn) chỉ còn dùng cho lượt viết tiếp khi cảnh dở', () => {
  assert.ok(/PHẢI ĐI TRỌN MỘT VÒNG/.test(E.HOT_SCENE_FINISH_RULE));
  assert.ok(/HOT_SCENE_FINISH_RULE,/.test(src) && /function buildHotFinishPrompt/.test(src));
  assert.ok(E.buildHotFinishPrompt({ text: 'a', scene: { characters: ['A'] }, state: {} }).includes('PHẢI ĐI TRỌN MỘT VÒNG'));
});
t('3 nhận ý "cảnh còn tiếp" từ Outline/Kế hoạch/Mệnh lệnh', () => {
  assert.strictEqual(E.hotContinueIntent({ chapterOutline: 'Cảnh này chưa kết thúc, nối tiếp ở chương sau' }), true);
  assert.strictEqual(E.hotContinueIntent({ nextChapterHint: 'giai đoạn 2/3, tiếp nối nguyên khoảnh khắc' }), true);
  assert.strictEqual(E.hotContinueIntent({ directive: 'Kết giữa cảnh, không cao trào' }), true);
  assert.strictEqual(E.hotContinueIntent({ chapterOutline: 'Vân Hà mời Bùi Lạc về nhà, hai người làm tình rồi ngủ' }), false);
  assert.strictEqual(E.hotContinueIntent({}), false);
});
t('4 chương trước dừng giữa cảnh nóng (câu trọn, chưa cao trào) → chương sau nhận là cảnh dở', () => {
  const p = (x) => x + ' Hắn ngậm lấy môi nàng, thúc vào sâu hơn, nàng rên khẽ, hông cong lên đón hắn.';
  const open = [p('Một.'), p('Hai.'), p('Ba.'), p('Bốn.')].join('\n\n') + '\n\nHắn đút vào, nàng ôm chặt lấy vai hắn.';
  assert.strictEqual(E.endsMidScene(open.padEnd(400, ' ')), false, 'câu trọn: không phải cụt câu');
  assert.strictEqual(E.hotActOpen(open), true, 'nhưng cảnh nóng chưa cao trào');
  assert.ok(/const prevUnfinished = .*chapterEndsUnfinished\(/.test(src) && /function chapterEndsUnfinished[\s\S]{0,400}hotActOpen\(/.test(src))   /* V14.11.1: logic chuyển vào hàm dùng chung, vẫn gồm hotActOpen */;
});
t('5 chương đã có cao trào thì không bị coi là dở', () => {
  const p = (x) => x + ' Hắn ngậm lấy môi nàng, thúc vào sâu hơn, nàng rên khẽ, hông cong lên đón hắn.';
  const done = [p('Một.'), p('Hai.'), p('Ba.')].join('\n\n') + '\n\nNàng lên đỉnh, run bần bật, hắn gục xuống bên cạnh nàng.';
  assert.strictEqual(E.hotActOpen(done), false);
});
t('6 chỉ phục hồi khi INTERRUPTED, không ép cao trào khi người dùng ghi còn tiếp; sàn 2000 từ giữ nguyên', () => {
  assert.ok(/lcPre\.state === 'INTERRUPTED' && hotActOpen\(accepted\) && flowIntent !== 'continue'/.test(src));   /* V14.11.0: gating theo Scene Lifecycle thay cho 'không phải scene cuối' */
  assert.ok(src.includes('sc.targetWords = Math.max(Number(sc.targetWords) || 0, 2000);'));
  assert.ok(/KHÔNG tóm tắt lại chương trước/.test(E.UNFINISHED_SCENE_RULE) && !/Cho cảnh đi trọn nhịp/.test(E.UNFINISHED_SCENE_RULE));
});
console.log('v14_10_4 natural hot chain: ' + pass + ' PASS');
