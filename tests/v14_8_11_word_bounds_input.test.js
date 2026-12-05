// V14.8.11: nhập min/max từ từng ô một không bị xóa. Kiểm tra hành vi của saveChapterWordBounds bằng DOM giả (mock).
const fs = require('fs'), path = require('path'), vm = require('vm'), assert = require('assert');
const src = fs.readFileSync(path.join(__dirname, '../app/client.js'), 'utf8');
const a = src.indexOf('function saveChapterWordBounds()'), b = src.indexOf('chapterWordMinInput.addEventListener("change", saveChapterWordBounds);');
assert(a > 0 && b > a); const fn = src.slice(a, b);
const mk = () => { const st = { chapterWordMin: null, chapterWordMax: null, minChapterWords: 5000 }, msgs = [];
  const sb = { state: st, chapterWordMinInput: { value: '' }, chapterWordMaxInput: { value: '' }, minWordsInput: { value: '' }, persist() { sb.saved = (sb.saved || 0) + 1; }, setStatus: m => msgs.push(m), Number, Math };
  vm.createContext(sb); vm.runInContext(fn + ';this.f=saveChapterWordBounds;', sb); return { sb, st, msgs }; };
let n = 0; const ok = (c, m) => { assert.ok(c, m); n++; };
{ const { sb, st } = mk(); sb.chapterWordMinInput.value = '3500'; sb.f();
  ok(sb.chapterWordMinInput.value === '3500', 'gõ min trước: ô không bị xóa'); ok(st.chapterWordMin === null, 'chưa lưu khi mới có một ô');
  sb.chapterWordMaxInput.value = '8000'; sb.f();
  ok(st.chapterWordMin === 3500 && st.chapterWordMax === 8000, 'đủ hai ô thì lưu'); ok(sb.chapterWordMinInput.value === '3500'); }
{ const { sb, st } = mk(); sb.chapterWordMaxInput.value = '8000'; sb.f(); ok(sb.chapterWordMaxInput.value === '8000' && st.chapterWordMax === null, 'gõ max trước cũng không bị xóa'); }
{ const { sb, st } = mk(); sb.chapterWordMinInput.value = '9000'; sb.chapterWordMaxInput.value = '4000'; sb.f(); ok(st.chapterWordMin === null, 'min>max bị từ chối, không lưu'); }
{ const { sb, st } = mk(); st.chapterWordMin = 3500; st.chapterWordMax = 8000; sb.chapterWordMinInput.value = ''; sb.chapterWordMaxInput.value = ''; sb.f(); ok(st.chapterWordMin === null && st.chapterWordMax === null, 'xóa cả hai = về mặc định ±500'); }
console.log('v14_8_11: PASS ' + n);
