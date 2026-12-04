// V14.7.63: luật chống lệch tuyến viết chung chung, không nêu tên tuyến cụ thể (vệ sĩ / khách sạn / váy cưới).
const fs = require('fs'), path = require('path'), assert = require('assert');
const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'client.js'), 'utf8');
let pass = 0; function t(n, f) { try { f(); pass++; console.log('PASS', n); } catch (e) { console.error('FAIL', n, '-', e.message); process.exitCode = 1; } }
t('hợp đồng chương mặc định không nêu tên tuyến cụ thể', () => {
  const m = src.match(/forbiddenDrift:\[[^\]]*\]/); assert(m, 'không thấy forbiddenDrift mặc định');
  assert(!/vệ sĩ|khách sạn|váy cưới/i.test(m[0])); assert(/tuyến truyện, địa điểm hoặc nhân vật mới không liên quan/.test(m[0])); });
t('adaptiveForbiddenDrift không nêu tên tuyến cụ thể', () => {
  const a = src.indexOf('function adaptiveForbiddenDrift'), b = src.indexOf('}\n', src.indexOf('.join(', a)); const body = src.slice(a, b);
  assert(a > 0 && !/vệ sĩ|khách sạn|váy cưới/i.test(body)); assert(/Không mở tuyến truyện, địa điểm hoặc nhân vật mới không liên quan nếu Outline chương không ghi rõ/.test(body)); });
t('giữ nguyên ý: vẫn cấm lệch Arc và nhân vật ngoài Story Bible', () => {
  const a = src.indexOf('function adaptiveForbiddenDrift'), body = src.slice(a, a + 900);
  assert(/Không rời mục tiêu Arc hiện tại/.test(body)); assert(/Không tự thêm nhân vật mới thành tuyến chính/.test(body)); });
t('giá trị cảnh nóng của người dùng vẫn giữ (2000 / 4000)', () => {
  const core = fs.readFileSync(path.join(__dirname, '..', 'shared', 'core.js'), 'utf8');
  assert(/sc\.targetWords = Math\.max\(Number\(sc\.targetWords\) \|\| 0, 2000\)/.test(core)); assert(/buildHotFinishPrompt\([^)]*\)[^;]*maxTokens: 4000/.test(core.replace(/\n/g, ' '))); });
console.log(`${pass} PASS`);
