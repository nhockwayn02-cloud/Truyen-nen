// V14.9.5: bỏ cổng giai đoạn SPICE (mặc định), gợi ý dài hơn, PLOT/TENSION sắc hơn. Vẫn giữ: dưới 18, đã chết, nhân vật chính, người trưởng thành + đồng thuận. CHỈ MOCK.
const fs = require('fs'), vm = require('vm'), path = require('path'), assert = require('assert');
const ROOT = path.join(__dirname, '..'); const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');
const coreSrc = read('shared/core.js');
const sb = { console, URL }; vm.createContext(sb);
vm.runInContext(coreSrc + '\n;this.__c={spiceHintEligibility,buildHintOptionsPrompt,validateHintOptions};', sb);
const C = sb.__c; let pass = 0, fail = 0;
const t = async (n, f) => { try { await f(); pass++; console.log('  ok  ' + n); } catch (e) { fail++; console.log('  FAIL ' + n + '\n      ' + (e && e.message)); } };
const roster = [{ name: 'Phạm Vân Anh', gender: 'nữ', age: '32' }, { name: 'Lâm Thu Hà', gender: 'nữ', age: '29' }, { name: 'Tiểu Mai', gender: 'nữ', age: '15' }, { name: 'Cố Lan', gender: 'nữ', age: '40', dead: true }, { name: 'Bùi Lạc', gender: 'nam', age: '30' }];
const st = (extra) => Object.assign({ mature: true, mainCharProfile: { name: 'Bùi Lạc', gender: 'nam', age: '30' }, characters: roster, chapters: [{ text: 'Bùi Lạc gặp Phạm Vân Anh ở bãi xe.' }], nextChapterHint: 'x' }, extra || {});
const names = e => e.eligible.map(x => x.name);
(async () => {
  console.log('Điều kiện SPICE');
  await t('1 Mặc định (không đặt) = luôn cho phép: chưa có tiếp xúc thân mật vẫn đủ điều kiện, có cờ always', () => {
    const e = C.spiceHintEligibility(st(), 2, st().chapters); assert.ok(e.adult && e.always && e.eligible.length >= 2, JSON.stringify(e)); assert.ok(names(e).includes('Phạm Vân Anh') && names(e).includes('Lâm Thu Hà'));
  });
  await t('2 Vẫn loại: nhân vật dưới 18, đã chết, nhân vật chính', () => {
    const n = names(C.spiceHintEligibility(st(), 2, st().chapters)); assert.ok(!n.includes('Tiểu Mai') && !n.includes('Cố Lan') && !n.includes('Bùi Lạc'), n.join(','));
  });
  await t('3 18+ tắt → không đủ, kể cả khi bật luôn cho phép', () => { const e = C.spiceHintEligibility(st({ mature: false }), 2, []); assert.ok(!e.adult && !e.eligible.length); });
  await t('4 Tắt công tắc (spiceAlways=false) → quay lại cổng cũ: chưa có tiếp xúc thì KHÔNG đủ', () => {
    const e = C.spiceHintEligibility(st({ spiceAlways: false }), 2, st().chapters); assert.ok(e.adult && !e.always && e.eligible.length === 0, JSON.stringify(e));
  });
  console.log('Prompt gợi ý');
  const P = (extra) => C.buildHintOptionsPrompt({ chapterNumber: 2, eligibility: C.spiceHintEligibility(st(extra), 3, st().chapters), endingTail: 'kết', summary: 's' });
  await t('5 Chế độ luôn cho phép: gợi ý dài 100–180 từ, level 1–4 không bị giới hạn giai đoạn, nhân vật phụ mới tối đa 1', () => {
    const p = P(); assert.ok(/100–180 từ/.test(p) && /SPICE LUÔN ĐƯỢC PHÉP/.test(p) && /KHÔNG bị giới hạn bởi giai đoạn/.test(p) && /tối đa 1 nhân vật phụ mới/.test(p) && !/không nhảy bước tâm lý/.test(p) && !/KHÔNG vượt giai đoạn của nhân vật đó/.test(p), p.slice(0, 600));
  });
  await t('6 PLOT/TENSION phải sắc, có giá phải trả (trả thù, phản đòn, thủ đoạn, bẫy…)', () => { const p = P(); assert.ok(/PLOT\/TENSION phải SẮC/.test(p) && /trả thù, phản đòn, thủ đoạn, bẫy/.test(p)); });
  await t('7 Điều khoản người trưởng thành + đồng thuận + tôn trọng từ chối VẪN còn trong prompt', () => {
    const p = P(); assert.ok(/người trưởng thành và đồng thuận/.test(p) && /lời từ chối\/kháng cự của nhân vật được tôn trọng/.test(p) && /không dùng ép buộc, uy hiếp hay bí mật làm đòn bẩy/.test(p));
  });
  await t('8 Công tắc tắt: prompt giữ nguyên văn bản cũ (40–90 từ, không vượt giai đoạn, không nhảy bước tâm lý)', () => {
    const p = P({ spiceAlways: false }); assert.ok(/ĐIỀU KIỆN SPICE CHƯA ĐỦ/.test(p) && /40–90 từ/.test(p) && /không nhảy bước tâm lý/.test(p));
  });
  console.log('Kiểm tra đầu ra');
  const ctx = (extra) => ({ eligibility: C.spiceHintEligibility(st(extra), 3, st().chapters), rosterNames: roster.map(r => r.name) });
  const mk = o => JSON.stringify({ options: o });
  const opt = (g, lvl, ch) => ({ groups: g, title: 't' + lvl + g.join(''), characters: ch || ['Phạm Vân Anh'], level: lvl, newElement: 'yếu tố mới ' + lvl, text: 'Nội dung hướng ' + lvl + ' ' + g.join('+') + ' đủ dài để qua kiểm tra độ dài tối thiểu của hệ thống.' });
  await t('9 Level 4 ngay chương đầu được chấp nhận ở chế độ luôn cho phép (không còn "vượt giai đoạn")', () => {
    const v = C.validateHintOptions(mk([opt(['SPICE', 'PLOT'], 4), opt(['PLOT'], 0, [])]), ctx()); assert.ok(v.ok && v.options.some(o => o.level === 4), JSON.stringify(v.issues));
  });
  await t('10 Công tắc tắt: level cao vẫn bị loại như cũ', () => {
    const v = C.validateHintOptions(mk([opt(['SPICE'], 4), opt(['PLOT'], 0, [])]), ctx({ spiceAlways: false })); assert.ok(!v.ok || !v.options.some(o => o.groups.includes('SPICE')), JSON.stringify(v));
  });
  await t('11 SPICE gắn nhân vật dưới 18/đã chết/nhân vật chính vẫn bị loại', () => {
    for (const bad of ['Tiểu Mai', 'Cố Lan', 'Bùi Lạc']) { const v = C.validateHintOptions(mk([opt(['SPICE'], 1, [bad]), opt(['PLOT'], 0, [])]), ctx()); assert.ok(!v.ok || !v.options.some(o => o.groups.includes('SPICE')), bad + ' ' + JSON.stringify(v)); }
  });
  await t('12 Level được kẹp tối đa 4', () => { const v = C.validateHintOptions(mk([opt(['SPICE'], 9), opt(['PLOT'], 0, [])]), ctx()); assert.ok(v.options.every(o => o.level <= 4)); });
  console.log('Đường truyền');
  await t('13 spiceAlways có trong GLOBAL_KEYS, re-add (2 nơi), giao diện; worker đổi spiceNote + nới câu NEXT HINT theo mật độ', () => {
    const cl = read('app/client.js'), wk = read('netlify/functions/write-chapter-background.js'), h = read('index.html');
    assert.ok(/const GLOBAL_KEYS = \["spiceAlways"/.test(cl)); assert.strictEqual((cl.match(/"hotSceneLength","spiceAlways"\]\.forEach/g) || []).length, 2);
    assert.ok(/id="spiceAlwaysChk" checked/.test(h) && /state\.spiceAlways !== false/.test(cl));
    assert.ok(/_el\.always\s*\?\s*"18\+ LUÔN ĐƯỢC PHÉP/.test(wk) && /đều trưởng thành và đồng thuận, lời từ chối được tôn trọng/.test(wk) && /plotDensityLevel\(state\.plotDensity\) === "tight"/.test(wk));
  });
  console.log('\n' + pass + ' PASS, ' + fail + ' FAIL'); process.exit(fail ? 1 : 0);
})();
