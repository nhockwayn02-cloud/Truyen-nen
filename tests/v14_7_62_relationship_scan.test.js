// V14.7.62: quét quan hệ nhân vật — prompt bắt buộc, lượt nhỏ chỉ trích quan hệ, áp dụng an toàn, fallback, nút toàn truyện.
const fs = require('fs'), path = require('path'), vm = require('vm'), assert = require('assert');
const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'client.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
let pass = 0;
function t(name, fn) { return Promise.resolve().then(fn).then(() => { pass++; console.log('PASS', name); }, e => { console.error('FAIL', name, '-', e.message); process.exitCode = 1; }); }
const a = src.indexOf('/* ========== SƠ ĐỒ QUAN HỆ NHÂN VẬT (SVG) ========== */'), b = src.indexOf('function openRelationshipGraph');
const c0 = src.indexOf('function canonicalRelName'), c1 = src.indexOf('$ID("relScanBtn")');
assert(a > 0 && b > a && c0 > 0 && c1 > c0, 'thiếu khối mã');
const norm = src.match(/function normalizeName[\s\S]*?\n}\n/)[0];
const newRel = src.match(/function newRelationship[\s\S]*?\n}\n/)[0];
const ctx = { escapeHtml: s => String(s), state: {}, persist() {}, renderCharacters() {}, setStatus() {}, isAcceptedStoryChapter: () => true,
  profileAgeNum: c => (c && c.age != null ? Number(c.age) : null), mergeTextSegments: (o, n) => o + ' | ' + n, safeJsonParse: s => { try { return JSON.parse(s); } catch (e) { return null; } },
  repairTruncatedArray: () => [], calls: [], reply: '[]', callAI: async function (p) { ctx.calls.push(p); return { text: ctx.reply }; } };
vm.createContext(ctx);
vm.runInContext(norm + newRel + src.slice(a, b) + src.slice(c0, c1) + '\nthis.apply=applyRelationshipUpdates;this.scan=updateRelationshipsIncremental;this.canon=canonicalRelName;this.model=buildRelationshipGraphModel;', ctx);
const mk = () => ({ mainCharProfile: { name: 'Bùi Lạc' }, chapters: [{ text: 'Như Ý gặp Thu Hà. '.repeat(10) }], characters: [
  { name: 'Phạm Như Ý', age: 33, relationships: [] }, { name: 'Đặng Thu Hà', age: 35, relationships: [] }, { name: 'Trần Mai Anh', age: 30, relationships: [] }] });
(async () => {
  await t('prompt cập nhật NV bắt buộc ghi quan hệ khi có tương tác', () => { assert(/BẮT BUỘC ghi mỗi quan hệ đó/.test(src)); assert(!/chỉ liệt kê quan hệ CÓ diễn biến\/xuất hiện trong chương này, không cần liệt kê lại/.test(src)); });
  await t('apply: cặp NV–NV lưu ở "a", NV–chính lưu ở NV kia với tên "Nhân vật chính"', () => {
    ctx.state = mk();
    const r = ctx.apply([{ a: 'Như Ý', b: 'Thu Hà', stage: 'đồng cấp', notes: 'cùng họp' }, { a: 'Bùi Lạc', b: 'Mai Anh', stage: 'xa cách' }], 5);
    assert.strictEqual(r.added, 2);
    const ny = ctx.state.characters[0].relationships, ma = ctx.state.characters[2].relationships;
    assert.strictEqual(ny[0].withName, 'Đặng Thu Hà'); assert(/Ch5: cùng họp/.test(ny[0].notes));
    assert.strictEqual(ma[0].withName, 'Nhân vật chính'); });
  await t('apply: không tạo NV mới, tên lạ/trùng/tự thân bị bỏ', () => {
    ctx.state = mk();
    const r = ctx.apply([{ a: 'Người lạ', b: 'Thu Hà', stage: 'x' }, { a: 'Như Ý', b: 'Như Ý', stage: 'x' }, { a: 'Như Ý', b: 'Thu Hà' }, { b: 'Thu Hà' }], 1);
    assert.strictEqual(r.added + r.updated, 0); assert.strictEqual(ctx.state.characters.length, 3);
    assert(ctx.state.characters.every(c => c.relationships.length === 0), 'không để lại dòng rỗng'); });
  await t('apply: lần sau cập nhật dòng cũ, không nhân đôi; không ghi đè bằng rỗng', () => {
    ctx.state = mk();
    ctx.apply([{ a: 'Như Ý', b: 'Bùi Lạc', stage: 'bị nắm thóp', trust: 'thấp' }], 1);
    const r = ctx.apply([{ a: 'Bùi Lạc', b: 'Phạm Như Ý', stage: '', suspicion: 'cao', notes: 'đòi biết mục đích' }], 2);
    const rels = ctx.state.characters[0].relationships; assert.strictEqual(rels.length, 1); assert.strictEqual(r.updated, 1);
    assert.strictEqual(rels[0].stage, 'bị nắm thóp'); assert.strictEqual(rels[0].trust, 'thấp'); assert.strictEqual(rels[0].suspicion, 'cao'); });
  await t('apply: NV <18 tuổi không ghi attraction/boundaries', () => {
    ctx.state = mk(); ctx.state.characters[0].age = 16;
    ctx.apply([{ a: 'Như Ý', b: 'Thu Hà', attraction: 'cao', boundaries: 'x', stage: 'bạn' }], 1);
    const r = ctx.state.characters[0].relationships[0]; assert.strictEqual(r.attraction, ''); assert.strictEqual(r.boundaries, ''); assert.strictEqual(r.stage, 'bạn'); });
  await t('canonicalRelName: chuẩn hóa tên, NV chính → "Nhân vật chính", tự thân → null', () => {
    ctx.state = mk();
    assert.strictEqual(ctx.canon('thu hà', 'Phạm Như Ý'), 'Đặng Thu Hà'); assert.strictEqual(ctx.canon('Bùi Lạc', 'Phạm Như Ý'), 'Nhân vật chính');
    assert.strictEqual(ctx.canon('Như Ý', 'Phạm Như Ý'), null); assert.strictEqual(ctx.canon('Người lạ', 'Phạm Như Ý'), 'Người lạ'); });
  await t('scan: gọi model 1 lượt/phần, prompt có danh sách tên và yêu cầu không tạo NV mới, ghi kết quả', async () => {
    ctx.state = mk(); ctx.calls.length = 0;
    ctx.reply = JSON.stringify([{ a: 'Phạm Như Ý', b: 'Đặng Thu Hà', stage: 'đồng cấp', notes: 'gặp nhau' }]);
    const r = await ctx.scan(ctx.state.chapters[0].text, 1, true);
    assert(r.ok && r.added === 1); assert.strictEqual(ctx.calls.length, 1);
    assert(/Phạm Như Ý; Đặng Thu Hà; Trần Mai Anh/.test(ctx.calls[0]) && /không tạo thêm/.test(ctx.calls[0])); });
  await t('scan: chương chưa duyệt không ghi Canon và không gọi model', async () => {
    ctx.state = mk(); ctx.calls.length = 0; ctx.isAcceptedStoryChapter = () => false;
    const r = await ctx.scan('x', 1, true); ctx.isAcceptedStoryChapter = () => true;
    assert.strictEqual(r.reason, 'chapter_not_accepted'); assert.strictEqual(ctx.calls.length, 0); });
  await t('scan: JSON hỏng → báo lỗi, dữ liệu cũ nguyên vẹn', async () => {
    ctx.state = mk(); ctx.state.characters[0].relationships.push({ withName: 'Đặng Thu Hà', stage: 'cũ' }); ctx.reply = 'không phải json';
    const r = await ctx.scan(ctx.state.chapters[0].text, 1, true);
    assert.strictEqual(r.ok, false); assert.strictEqual(ctx.state.characters[0].relationships[0].stage, 'cũ'); });
  await t('fallback trong updateCharactersIncremental + nút toàn truyện được nối dây', () => {
    assert(/if\(!relPairSeen && \(state\.characters\|\|\[\]\)\.length>=2/.test(src)); assert(/updateRelationshipsIncremental\(text,chapterNumber,true\)/.test(src));
    assert(/id="relScanBtn"/.test(html)); assert(/\$ID\("relScanBtn"\)\.addEventListener/.test(src)); });
  await t('giá trị cảnh nóng của người dùng vẫn giữ (2000 / 4000)', () => {
    const core = fs.readFileSync(path.join(__dirname, '..', 'shared', 'core.js'), 'utf8');
    assert(/sc\.targetWords = Math\.max\(Number\(sc\.targetWords\) \|\| 0, 2000\)/.test(core)); assert(/buildHotFinishPrompt\([^)]*\)[^;]*maxTokens: 4000/.test(core.replace(/\n/g, ' '))); });
  console.log(`\n${pass} PASS`);
})();
