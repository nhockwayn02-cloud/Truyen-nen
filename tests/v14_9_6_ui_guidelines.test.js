// V14.9.6: kiểm tra tĩnh các sửa theo web-design-guidelines (nhãn liên kết, focus-visible, reduced-motion, aria-label). CHỈ tĩnh/MOCK.
const fs = require('fs'), path = require('path'), assert = require('assert');
const R = p => fs.readFileSync(path.join(__dirname, '..', p), 'utf8'); const h = R('index.html'), css = R('app/app.css');
let pass = 0, fail = 0; const t = (n, f) => { try { f(); pass++; console.log('  ok  ' + n); } catch (e) { fail++; console.log('  FAIL ' + n + '\n      ' + e.message); } };
t('1 Nhãn có for= trỏ tới id điều khiển TỒN TẠI (không for= mồ côi)', () => {
  const ids = new Set([...h.matchAll(/\bid="([^"]+)"/g)].map(m => m[1])); const fors = [...h.matchAll(/<label\b[^>]*\bfor="([^"]+)"/g)].map(m => m[1]);
  assert.ok(fors.length >= 38, 'số nhãn đã liên kết: ' + fors.length); const orphan = fors.filter(f => !ids.has(f)); assert.deepStrictEqual(orphan, []);
});
t('2 Không có id điều khiển bị 2 nhãn cùng trỏ vào', () => { const fors = [...h.matchAll(/<label\b[^>]*\bfor="([^"]+)"/g)].map(m => m[1]); const d = fors.filter((x, i) => fors.indexOf(x) !== i); assert.deepStrictEqual(d, []); });
t('3 Nút icon toggleKeyVis có aria-label và type=button', () => { assert.ok(/id="toggleKeyVis" type="button" aria-label="[^"]+"/.test(h)); });
t('4 CSS: :focus-visible, prefers-reduced-motion, touch-action, overscroll-behavior', () => { for (const k of [':focus-visible', 'prefers-reduced-motion:reduce', 'touch-action:manipulation', 'overscroll-behavior:contain']) assert.ok(css.includes(k), k); });
t('5 Không chặn zoom (user-scalable/maximum-scale) và vẫn giữ viewport-fit=cover', () => { assert.ok(!/user-scalable|maximum-scale/i.test(h) && /viewport-fit=cover/.test(h)); });
console.log('\n' + pass + ' PASS, ' + fail + ' FAIL'); process.exit(fail ? 1 : 0);
