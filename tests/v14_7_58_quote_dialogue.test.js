// V14.7.58: thoại kiểu ngoặc kép bị cắt giữa chừng được nối lại.
const assert = require('assert'), fs = require('fs'), path = require('path'), vm = require('vm');
const ctx = {}; vm.createContext(ctx); vm.runInContext(fs.readFileSync(path.join(__dirname, '../shared/core.js'), 'utf8') + '\n;this.e={joinOpenQuotes,cleanModelArtifacts,quoteOpenCount};', ctx); const E = ctx.e;
const t = ['"Đồ chó canh cửa mà đứng giữa đường thế hả?', 'Áo gì mà rách rưới như ăn mày, dám đứng trong sảnh này!"', 'Cô ta đi tiếp, gót giày gõ trên đá hoa.', '"Một: tập hồ sơ này quay về đúng chỗ.', 'Hai: cô cứ đuổi tôi — kèm câu hỏi vì sao nó bị giấu."', '"Nghe không?" Hắn thì thầm.', '"Cô biết nghe lời.', 'Chỉ cần biết nghe lời thế này thì mọi chuyện sẽ rất nhanh." Hắn dừng lại trước mặt cô, gần đến mức cô ngửi thấy mùi mồ hôi.'].join('\n\n');
const o = E.joinOpenQuotes(t).split('\n\n');
assert.strictEqual(o.length, 5, o.join('|')); assert.ok(/thế hả\? Áo gì mà/.test(o[0])); assert.ok(/chỗ\. Hai: cô cứ đuổi/.test(o[2])); assert.ok(/lời\. Chỉ cần biết/.test(o[4]) && /mùi mồ hôi\.$/.test(o[4]));
// không nối: đoạn đã đóng ngoặc; đoạn sau mở ngoặc mới (đúng quy ước nhiều đoạn); đoạn kể dài; dấu ngoặc hỏng
const ok = ['"Một câu trọn vẹn."', '"Câu khác trọn vẹn nữa."', 'Hắn đi.'].join('\n\n'); assert.strictEqual(E.joinOpenQuotes(ok), ok);
const conv = ['"Đoạn một của bài nói dài.', '"Đoạn hai mở ngoặc lại theo quy ước nhiều đoạn."'].join('\n\n'); assert.strictEqual(E.joinOpenQuotes(conv), conv, 'đoạn sau mở ngoặc mới thì không nối');
const long = '"Và bà—" hắn nói, giọng chậm rãi"—bà đang đề nghị trở thành người bạn luyện đó?""'; const narr = 'Lâm Thu Hà không trả lời ngay. Bà ta đứng dậy, bước đến bên cửa sổ, nhìn ra khu vườn tối om đẫm nước mưa, rồi quay lại nhìn hắn rất lâu bằng đôi mắt không còn chút thương hại nào cả.'; const bad = long + '\n\n' + narr; assert.strictEqual(E.joinOpenQuotes(bad), bad, 'ngoặc hỏng + đoạn kể dài thì không nối');
assert.strictEqual(E.joinOpenQuotes('Không thoại.\n\nĐoạn hai.'), 'Không thoại.\n\nĐoạn hai.');
assert.ok(E.cleanModelArtifacts(t).split('\n\n').length <= 5, 'cleanModelArtifacts nối thoại ngoặc kép');
const real = '/mnt/user-data/attachments/2715c23c-f06e-5342-ab65-5b57b1080754/4aa2f818-attachment.txt';
if (fs.existsSync(real)) { const x = fs.readFileSync(real, 'utf8').replace(/^\s*\d+\t/gm, ''); const c = E.joinOpenQuotes(x); assert.ok(c.split(/\n{2,}/).length < x.split(/\n{2,}/).length && /Đưa điều kiện đi\. Tôi nghe\./.test(c) && /Thấy gì trong kho hôm nay thì thôi luôn ở trong kho\. Dọn xong/.test(c), 'file thật'); console.log('PASS file thật 4aa2f818: ' + x.split(/\n{2,}/).length + '→' + c.split(/\n{2,}/).length + ' đoạn'); }
console.log('PASS nối thoại ngoặc kép bị cắt; không nối nhầm'); process.exit(0);
