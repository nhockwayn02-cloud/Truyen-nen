// V14.7.61: sơ đồ quan hệ — khớp tên linh hoạt, gộp hai chiều, không vẽ trùng NV chính, báo quan hệ chưa nối được.
const fs = require('fs'), path = require('path'), vm = require('vm'), assert = require('assert');
const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'client.js'), 'utf8');
const a = src.indexOf('/* ========== SƠ ĐỒ QUAN HỆ NHÂN VẬT (SVG) ========== */');
const b = src.indexOf('function openRelationshipGraph');
assert(a > 0 && b > a, 'không tìm thấy khối sơ đồ');
const norm = src.match(/function normalizeName[\s\S]*?\n}\n/)[0];
const ctx = { escapeHtml: s => String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'), state: {} };
vm.createContext(ctx);
vm.runInContext(norm + src.slice(a, b) + '\nthis.svg=buildRelationshipGraphSVG; this.model=buildRelationshipGraphModel;', ctx);
let pass = 0;
function t(name, fn) { try { fn(); pass++; console.log('PASS', name); } catch (e) { console.error('FAIL', name, '-', e.message); process.exitCode = 1; } }
const R = (w, x) => Object.assign({ withName: w, stage: 'giai đoạn' }, x || {});
const base = rels => ({ mainCharProfile: { name: 'Bùi Lạc' }, characters: [
  { name: 'Phạm Như Ý', tier: 'major', relationships: rels }, { name: 'Đặng Thu Hà', tier: 'major', relationships: [] }, { name: 'Trần Mai Anh', tier: 'major', relationships: [] }] });
const edges = st => { ctx.state = st; return ctx.model(st); };

[['"Bùi Lạc" đúng', 'Bùi Lạc'], ['"Nhân vật chính"', 'Nhân vật chính'], ['viết thường', 'bùi lạc'], ['tên gọi tắt "Lạc"', 'Lạc'],
 ['kèm chú thích', 'Bùi Lạc (bảo vệ)'], ['không dấu', 'Bui Lac'], ['thừa dấu cách', ' Bùi  Lạc '], ['"NVC"', 'NVC']].forEach(([n, w]) =>
  t('nối được với NV chính: ' + n, () => { const m = edges(base([R(w)])); assert.strictEqual(m.edges.length, 1); assert.strictEqual(m.unresolved.length, 0); }));
[['Mai Anh', 'Trần Mai Anh'], ['Thu Hà', 'Đặng Thu Hà'], ['Đặng  Thu Hà ', 'Đặng Thu Hà'], ['Trần Mai Anh (CEO)', 'Trần Mai Anh']].forEach(([w, full]) =>
  t('nối "' + w + '" → ' + full, () => { const m = edges(base([R(w)])); assert.strictEqual(m.edges.length, 1); assert(m.edges[0].to === full); }));
t('tên lạ → liệt kê chưa nối, không im lặng', () => { const m = edges(base([R('Người lạ mặt')])); assert.strictEqual(m.edges.length, 0); assert.strictEqual(m.unresolved.length, 1); assert(/Người lạ mặt/.test(ctx.svg())); assert(/CHƯA nối/.test(ctx.svg())); });
t('tên gọi tắt trùng nhiều người → báo mơ hồ, không nối bừa', () => {
  const st = { mainCharProfile: { name: 'Bùi Lạc' }, characters: [{ name: 'Lê Hà', relationships: [R('Hà')] }, { name: 'Đặng Thu Hà', relationships: [] }] };
  const m = edges(st); assert.strictEqual(m.edges.length, 0); assert(m.unresolved[0].ambiguous && m.unresolved[0].ambiguous.length === 2); });
t('alias được dùng để khớp', () => {
  const st = { mainCharProfile: { name: 'Bùi Lạc' }, characters: [{ name: 'Phạm Như Ý', aliases: ['Chị Ý'], relationships: [] }, { name: 'Trần Mai Anh', relationships: [R('Chị Ý')] }] };
  assert.strictEqual(edges(st).edges.length, 1); });
t('NV chính nằm trong danh sách nhân vật → không vẽ trùng, vẫn nối', () => {
  const st = { mainCharProfile: { name: 'Bùi Lạc' }, characters: [{ name: 'Bùi Lạc', tier: 'major', relationships: [R('Phạm Như Ý')] }, { name: 'Phạm Như Ý', tier: 'major', relationships: [] }] };
  const m = edges(st); assert.strictEqual(m.nodes.length, 2); assert.strictEqual(m.edges.length, 1);
  assert.strictEqual((ctx.svg().match(/<circle/g) || []).length, 2); });
t('hai chiều gộp một đường, giữ cả hai nhãn', () => {
  const st = { mainCharProfile: { name: 'Bùi Lạc' }, characters: [
    { name: 'Phạm Như Ý', relationships: [R('Bùi Lạc', { stage: 'bị khống chế' })] }, { name: 'Đặng Thu Hà', relationships: [] }] };
  st.mainCharProfile.relationships = []; st.characters[1].relationships = [R('Phạm Như Ý', { stage: 'đồng minh' })];
  st.characters[0].relationships.push(R('Đặng Thu Hà', { stage: 'đối thủ cũ' }));
  const m = edges(st); assert.strictEqual(m.edges.length, 2);
  const st2 = { mainCharProfile: { name: 'Bùi Lạc' }, characters: [{ name: 'A B', relationships: [R('C D', { stage: 'x1' })] }, { name: 'C D', relationships: [R('A B', { stage: 'x2' })] }] };
  const m2 = edges(st2); assert.strictEqual(m2.edges.length, 1); assert(/x1/.test(m2.edges[0].label) && /x2/.test(m2.edges[0].label) && m2.edges[0].both); });
t('quan hệ với chính mình bị bỏ', () => { const st = { mainCharProfile: { name: 'Bùi Lạc' }, characters: [{ name: 'Phạm Như Ý', relationships: [R('Như Ý')] }] }; assert.strictEqual(edges(st).edges.length, 0); });
t('30 nhân vật: đủ nút, đủ cạnh, hai vòng không NaN', () => {
  const st = { mainCharProfile: { name: 'Bùi Lạc' }, characters: Array.from({ length: 30 }, (_, i) => ({ name: 'Nhân vật ' + i, tier: i < 8 ? 'major' : 'minor', relationships: [R('Bùi Lạc')] })) };
  ctx.state = st; const out = ctx.svg(); assert.strictEqual((out.match(/<line/g) || []).length, 30); assert.strictEqual((out.match(/<circle/g) || []).length, 31); assert(!/NaN/.test(out)); });
t('ô "Với nhân vật..." có gợi ý tên (datalist) và được chèn một lần', () => {
  assert(/list="relNameList"/.test(src)); assert.strictEqual((src.match(/relNameDatalistHtml\(\)/g) || []).length, 2); assert(/function relNameDatalistHtml/.test(src)); });
t('giá trị cảnh nóng của người dùng được giữ nguyên (2000 / 4000)', () => {
  const core = fs.readFileSync(path.join(__dirname, '..', 'shared', 'core.js'), 'utf8');
  assert(/sc\.targetWords = Math\.max\(Number\(sc\.targetWords\) \|\| 0, 2000\)/.test(core));
  assert(/buildHotFinishPrompt\([^)]*\)[^;]*maxTokens: 4000/.test(core.replace(/\n/g, ' '))); });
console.log(`\n${pass} PASS`);
