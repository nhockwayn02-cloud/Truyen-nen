// V14.7.17: cung cảm xúc (kháng cự -> phản bội -> điểm gãy -> day dứt) + kỹ thuật điều khiển nhịp/trì hoãn.
const fs = require('fs'), vm = require('vm'), path = require('path'), assert = require('assert');
const core = fs.readFileSync(path.join(__dirname, '../shared/core.js'), 'utf8');
const ctx = { console, Date, Math, JSON }; vm.createContext(ctx); vm.runInContext(core + '\n;this.f={EROTIC_ARC_PACING_CRAFT,SCENE_ADULT_BODY_ANCHOR,appearanceAnchorPrompt,buildChapterPlanPrompt};', ctx);
const F = ctx.f; let bad = 0; const t = (n, f) => { try { f(); console.log('PASS ' + n); } catch (e) { bad++; console.error('FAIL ' + n + ': ' + e.message); } };
t('có đủ 4 nấc cảm xúc, hai mạch thể xác/ý chí và không đổ quá nhanh', () => {
  const c = F.EROTIC_ARC_PACING_CRAFT; /* V14.11.0: bỏ cung cố định kháng cự→cơ thể phản bội→điểm gãy→day dứt (thay phản ứng sinh lý cho đồng thuận); thay bằng gợi ý tùy ngữ cảnh + đồng thuận qua hành vi */ ['KHÔNG phải khuôn bắt buộc', 'ĐỒNG THUẬN', 'không thay cho sự đồng thuận', 'không cố tạo cao trào khi ngữ cảnh không cần'].forEach(k => assert.ok(c.includes(k), k)); ['cơ thể phản bội', 'ĐIỂM GÃY', 'DAY DỨT SAU KHI ĐỔ', 'không xóa sự khước từ'].forEach(k => assert.ok(!c.toLowerCase().includes(k.toLowerCase()), 'đã bỏ: ' + k));
});
t('căng thẳng = trì hoãn có chủ đích, mỗi lần khác nhau, và pacing ghìm/đẩy', () => {
  const c = F.EROTIC_ARC_PACING_CRAFT; ['TRÌ HOÃN CÓ CHỦ ĐÍCH', 'mỗi lần trì hoãn phải KHÁC nhau', 'GHÌM người đọc', 'ĐẨY tới', 'ĐIỀU KHIỂN TỐC ĐỘ'].forEach(k => assert.ok(c.includes(k), k));
});
t('gắn vào neo 18+ của scene, đường viết thường (mature) và kế hoạch chương', () => {
  assert.ok(F.SCENE_ADULT_BODY_ANCHOR.includes('CUNG CẢM XÚC VÀ NHỊP 18+')); assert.ok(F.appearanceAnchorPrompt({ mature: true }, true).includes('CUNG CẢM XÚC VÀ NHỊP 18+')); assert.ok(!F.appearanceAnchorPrompt({ mature: false }, false).includes('CUNG CẢM XÚC VÀ NHỊP 18+'));
  const p = F.buildChapterPlanPrompt({ chapterNumber: 3, context: 'c', recent: 'r', directive: 'd', mainCharName: 'A', mature: true, matureFocus: 'primary' });
  /* V14.11.1: Plan Engine không còn áp cung kháng cự→phản bội→điểm gãy→day dứt; thay bằng nhịp do Outline/tính cách quyết định + đồng thuận */ assert.match(p, /KHÔNG áp một cung cố định cho mọi cảnh/); assert.match(p, /đồng thuận thể hiện qua hành vi/); assert.ok(!/cơ thể phản bội|điểm gãy|đổ quá nhanh|day dứt sau khi đổ/.test(p), 'plan không còn cung cưỡng chế');
});
process.exit(bad ? 1 : 0);
