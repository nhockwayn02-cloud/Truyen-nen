// V14.9.7: dọn các điểm ghi nhận ở V14.9.6 (nhãn, nút đóng hộp thoại, dấu "…"). CHỈ tĩnh/MOCK.
const fs = require('fs'), path = require('path'), assert = require('assert');
const R = p => fs.readFileSync(path.join(__dirname, '..', p), 'utf8'); const h = R('index.html'), css = R('app/app.css'), js = ['app/client.js', 'app/components.js', 'app/features.js'].map(R).join('\n');
let pass = 0, fail = 0; const t = (n, f) => { try { f(); pass++; console.log('  ok  ' + n); } catch (e) { fail++; console.log('  FAIL ' + n + '\n      ' + e.message); } };
t('1 5 nhãn có ô nhập riêng đã liên kết đúng id', () => { for (const id of ['storyClock', 'directive', 'hintStyle', 'nextChapterHint', 'chapterWordMinInput']) assert.ok(new RegExp('<label for="' + id + '"').test(h) && new RegExp('id="' + id + '"').test(h), id); });
t('2 Mọi for= vẫn trỏ tới id tồn tại, không trùng', () => { const ids = new Set([...h.matchAll(/\bid="([^"]+)"/g)].map(m => m[1])), f = [...h.matchAll(/<label\b[^>]*\bfor="([^"]+)"/g)].map(m => m[1]); assert.ok(f.every(x => ids.has(x))); assert.strictEqual(new Set(f).size, f.length); });
t('3 Không còn .modal-close dạng div; tất cả là <button type=button aria-label="Đóng">', () => { assert.ok(!/<div class="modal-close"/.test(js)); const b = js.match(/<button type="button" class="modal-close" id="\w+" aria-label="Đóng">/g) || []; assert.ok(b.length >= 10, 'số nút: ' + b.length); assert.ok(/button\.modal-close\{background:none;border:0/.test(css)); });
t('4 Chuỗi trạng thái đang tải dùng "…" thay "..."', () => { assert.ok(!/["'`](?:⏳|🔄|⌛|Đang|Chờ)[^"'`\n]{0,70}\.\.\.["'`]/.test(js)); assert.ok(/Đang kiểm tra…/.test(js) && /Đang quét scene…/.test(js)); });
t('5 Ví dụ định dạng trong prompt/chú thích KHÔNG bị đổi ("Ch12: ...")', () => { assert.ok(/Ch12: \.\.\./.test(js)); });
console.log('\n' + pass + ' PASS, ' + fail + ' FAIL'); process.exit(fail ? 1 : 0);
