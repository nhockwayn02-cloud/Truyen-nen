// V14.8.9: (1) trần token đầu ra của hậu kỳ cấu hình được; (2) khớp tên có danh xưng. Chỉ dùng mock.
const fs = require('fs'), vm = require('vm'), path = require('path'), assert = require('assert');
const W = fs.readFileSync(path.join(__dirname, '../netlify/functions/write-chapter-background.js'), 'utf8');
const CORE = fs.readFileSync(path.join(__dirname, '../shared/core.js'), 'utf8');
const CLIENT = fs.readFileSync(path.join(__dirname, '../app/client.js'), 'utf8');
const mod = { exports: {} };
const sb = { module: mod, exports: mod.exports, console, process, Buffer, setTimeout, clearTimeout, URL, AbortController, TextDecoder, TextEncoder,
  require: n => (n === '@netlify/blobs' ? { getStore() {}, connectLambda() {} } : require(n)), fetch: async () => { throw new Error('no network'); } };
vm.createContext(sb);
vm.runInContext(W + '\n;module.exports.__t={runUnifiedPostProcess,postMaxTokens,rosterNameMentioned,honorificCore,hasHonorificPrefix,findDuplicateCharacterGroups};', sb);
const T = mod.exports.__t;
let pass = 0; const ok = (c, m) => { assert.ok(c, m); pass++; };
const eq = (a, b, m) => { assert.strictEqual(a, b, m); pass++; };

(async () => {
  // A. postMaxTokens
  eq(T.postMaxTokens({}), 7800, 'mặc định 7800');
  eq(T.postMaxTokens(null), 7800); eq(T.postMaxTokens({ postMaxTokens: 12000 }), 12000);
  eq(T.postMaxTokens({ postMaxTokens: 16000 }), 16000); eq(T.postMaxTokens({ postMaxTokens: 4000 }), 4000);
  eq(T.postMaxTokens({ postMaxTokens: 3999 }), 7800, 'dưới sàn -> mặc định'); eq(T.postMaxTokens({ postMaxTokens: 16001 }), 7800, 'trên trần -> mặc định');
  eq(T.postMaxTokens({ postMaxTokens: 'abc' }), 7800); eq(T.postMaxTokens({ postMaxTokens: NaN }), 7800);
  ok(/GLOBAL_KEYS = \[[^\]]*"postMaxTokens"/s.test(CLIENT), 'postMaxTokens nằm trong GLOBAL_KEYS (lưu toàn cục)');
  ok(/id="postMaxTokensInput"/.test(fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8')), 'có ô nhập trong index.html');

  // B. worker truyền đúng maxTokens + hạ về 7800 khi 400
  const source = 'Lan gặp Minh tại Phố cũ. Minh nhận được chìa khóa từ Lan.';
  const mk = () => ({ chapters: [], mainCharProfile: { name: 'Lan' }, characters: [], locations: [], items: [], threads: [], timeline: [], foreshadowing: [], knowledgeLedger: [], statusState: {}, currentStatus: '', canonVersion: 0 });
  async function run(postMaxTokens, script) {
    const seen = []; sb.callWithRetry = async a => { seen.push(a.maxTokens); return script(seen.length, a); };
    const st = mk(); if (postMaxTokens) st.postMaxTokens = postMaxTokens;
    const res = await T.runUnifiedPostProcess({ storyState: st, apiEndpoint: 'x', apiKey: 'k', model: 'm' }, { text: source }, 1, st);
    return { seen, res };
  }
  let r = await run(12000, () => ({ text: '{}', finishReason: 'stop' }));
  eq(r.seen[0], 12000, 'cuộc gọi hậu kỳ đầu tiên dùng 12000');
  r = await run(null, () => ({ text: '{}', finishReason: 'stop' }));
  eq(r.seen[0], 7800, 'không cấu hình -> 7800');
  r = await run(12000, (n, a) => { if (a.maxTokens === 12000) { const e = new Error('API 400: max_tokens is too large: 12000'); e.status = 400; throw e; } return { text: '{}', finishReason: 'stop' }; });
  ok(r.seen[0] === 12000 && r.seen[1] === 7800, 'bị 400 về max_tokens -> thử lại đúng 1 lần với 7800: ' + r.seen.join(','));
  ok((r.res.notes || []).some(x => /hạ về 7800/.test(x)), 'có ghi chú hạ trần');
  // 400 không liên quan max_tokens -> KHÔNG thử lại bằng 7800 (không che lỗi khác)
  r = await run(12000, () => { const e = new Error('API 400: invalid api key format'); e.status = 400; throw e; });
  ok(!r.seen.includes(7800), 'lỗi 400 khác không kích hoạt hạ trần: ' + r.seen.join(','));

  // C. danh xưng
  eq(T.honorificCore('Chị Trang'), 'trang'); eq(T.honorificCore('ông A'), 'a'); eq(T.honorificCore('Thằng Nhân'), 'nhan');
  eq(T.honorificCore('Đỗ Hà Trang'), 'đo ha trang'); eq(T.honorificCore('Bà'), 'ba', 'tên chỉ có 1 từ giữ nguyên');
  eq(T.honorificCore('Cô Ba'), 'ba'); ok(T.hasHonorificPrefix('chị Hà') && !T.hasHonorificPrefix('Hà Linh'));
  ok(/honorificCore/.test(CORE) && /honorificCore/.test(CLIENT), 'helper có ở core và client (đã đồng bộ)');

  // D. rosterNameMentioned
  const roster = [{ name: 'Đỗ Hà Trang' }, { name: 'Lê Minh' }, { name: 'Phạm Nhân' }, { name: 'Ông A' }];
  ok(T.rosterNameMentioned('Đỗ Hà Trang', 'Chị Trang cười khẽ rồi rót trà.', roster), 'tên đầy đủ, truyện gọi "Chị Trang"');
  ok(T.rosterNameMentioned('Phạm Nhân', 'Thằng Nhân chạy ra sân.', roster), '"thằng Nhân"');
  ok(T.rosterNameMentioned('Ông A', 'Ông A gật đầu im lặng.', roster), '"Ông A" nhân vật phụ');
  ok(!T.rosterNameMentioned('Lê Minh', 'Trời mưa suốt đêm, không ai ra đường.', roster), 'không xuất hiện thì không đưa vào');
  const dup = [{ name: 'Đỗ Hà Trang' }, { name: 'Lý Thu Trang' }];
  ok(!T.rosterNameMentioned('Đỗ Hà Trang', 'Chị Trang cười khẽ.', dup), 'lõi "Trang" không duy nhất trong roster -> không đoán');

  // E. gợi ý dọn trùng (không tự gộp)
  const mkS = chars => ({ characters: chars.map((n, i) => ({ id: 'c' + i, name: n })), mainCharProfile: {} });
  const find = s => { const f = T.findDuplicateCharacterGroups || sb.findDuplicateCharacterGroups; return f(s); };
  ok(typeof (T.findDuplicateCharacterGroups || sb.findDuplicateCharacterGroups) === 'function', 'findDuplicateCharacterGroups có trong worker mirror/core');
  let s = mkS(['Chị Trang', 'Đỗ Hà Trang']); const before = JSON.stringify(s);
  let out = find(s); const flat = JSON.stringify(out);
  ok(/Đỗ Hà Trang/.test(flat) && /Chị Trang/.test(flat), '"Chị Trang" được GỢI Ý trùng "Đỗ Hà Trang": ' + flat.slice(0, 200));
  eq(JSON.stringify(s), before, 'tìm gợi ý không sửa dữ liệu (không tự gộp)');
  out = find(mkS(['Chị Trang', 'Đỗ Hà Trang', 'Lý Thu Trang']));
  ok(!/Chị Trang/.test(JSON.stringify(out)), 'nhiều ứng viên dài hơn -> không gợi ý bừa');
  console.log('v14_8_9 PASS ' + pass + ' kiểm tra');
})().catch(e => { console.error('FAIL', e && e.stack || e); process.exit(1); });
