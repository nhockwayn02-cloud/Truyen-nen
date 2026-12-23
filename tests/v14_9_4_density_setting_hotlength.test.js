// V14.9.4: mật độ tình tiết, đa dạng bối cảnh, độ dài cảnh nóng, ngoại hình chia đợt, bớt "như", dư âm ngắn. CHỈ MOCK — không đánh giá chất lượng văn thật.
const fs = require('fs'), vm = require('vm'), path = require('path'), assert = require('assert');
const ROOT = path.join(__dirname, '..'); const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');
const coreSrc = read('shared/core.js');
const sb = { console, URL }; vm.createContext(sb);
vm.runInContext(coreSrc + '\n;this.__c={plotDensityBlock,plotDensityLevel,buildChapterPlanPrompt,hotLengthFactors,hotLengthLevel,hotLengthNote,settingVarietyBlock,INTRO_STAGE_TAG,BODY_PROSE_CRAFT,HOT_SCENE_COMPLETION_RULE,eroticVarietyBlock,buildHintOptionsPrompt,buildOutlineGraph};', sb);
const C = sb.__c; let pass = 0, fail = 0;
const t = async (n, f) => { try { await f(); pass++; console.log('  ok  ' + n); } catch (e) { fail++; console.log('  FAIL ' + n + '\n      ' + (e && e.message)); } };
const plan = o => C.buildChapterPlanPrompt(Object.assign({ chapterNumber: 5, context: 'ctx', recent: 'recent', hint: '', directive: '', hintVerified: true, maxNamedCharacters: 6 }, o));
const work = 'Cô vào văn phòng, đi thang máy lên tầng 12, vào phòng họp, rồi sang phòng giám đốc ở tòa nhà công ty. ';
(async () => {
  console.log('Mật độ tình tiết');
  await t('1 Mức mặc định (không đặt/sai) là VỪA; "tight" trả khối rỗng', () => {
    assert.strictEqual(C.plotDensityLevel(undefined), 'medium'); assert.strictEqual(C.plotDensityLevel('xyz'), 'medium'); assert.strictEqual(C.plotDensityLevel('tight'), 'tight'); assert.strictEqual(C.plotDensityLevel('dense'), 'dense');
    assert.strictEqual(C.plotDensityBlock('tight'), '');
  });
  await t('2 Hạn mức đúng số: vừa 2/1/1, dày 3/2/2; vẫn cấm đổi Canon/mục tiêu chính/bỏ beat [R]', () => {
    const m = C.plotDensityBlock('medium'), d = C.plotDensityBlock('dense');
    assert.ok(/TỐI ĐA 2 beat phụ/.test(m) && /TỐI ĐA 1 nhân vật phụ/.test(m) && /TỐI ĐA 1 mầm tuyến phụ/.test(m), m);
    assert.ok(/TỐI ĐA 3 beat phụ/.test(d) && /TỐI ĐA 2 nhân vật phụ/.test(d) && /TỐI ĐA 2 mầm tuyến phụ/.test(d));
    for (const b of [m, d]) assert.ok(/đổi mục tiêu chính, đổi Canon/.test(b) && /giết nhân vật quan trọng/.test(b) && /rút gọn\/bỏ\/dời beat \[R\]/.test(b) && /GẮN vào mục tiêu/.test(b));
  });
  await t('3 Prompt kế hoạch (có brief) mức CHẶT giữ NGUYÊN câu cũ, không có khối mật độ', () => {
    const p = plan({ hint: 'Cô gặp sếp.', plotDensity: 'tight' });
    assert.ok(/Không tự thêm tuyến truyện, mục tiêu, nhân vật quan trọng, địa điểm mới hoặc biến cố lớn/.test(p) && /Không 'sáng tạo thêm cho hay'/.test(p) && !/MẬT ĐỘ TÌNH TIẾT/.test(p));
  });
  await t('4 Prompt kế hoạch (có brief) mức VỪA: nới tuyến/nhân vật phụ/địa điểm trong hạn mức, vẫn cấm sự kiện lớn và vẫn giữ [R]', () => {
    const p = plan({ hint: 'Cô gặp sếp.', plotDensity: 'medium' });
    assert.ok(!/Không tự thêm tuyến truyện, mục tiêu, nhân vật quan trọng, địa điểm mới/.test(p) && !/Không 'sáng tạo thêm cho hay'/.test(p));
    assert.ok(/MẬT ĐỘ TÌNH TIẾT/.test(p) && /Không thêm sự kiện LỚN ngoài brief/.test(p) && /mọi beat \[R\] từ brief phải đủ và đúng/.test(p) && /Không tự thêm mục tiêu chính hoặc biến cố lớn làm đổi Canon/.test(p));
  });
  await t('5 Không có brief: vẫn cấm "sự kiện lớn thứ 4" ở mọi mức', () => {
    for (const lv of ['tight', 'medium', 'dense']) assert.ok(/Không thêm sự kiện lớn thứ 4/.test(plan({ plotDensity: lv })), lv);
  });
  await t('6 Khối đa dạng bối cảnh vào kế hoạch khi KHÔNG chặt; mức chặt thì bỏ (không mâu thuẫn với "không thêm địa điểm")', () => {
    assert.ok(/ĐA DẠNG BỐI CẢNH XYZ/.test(plan({ plotDensity: 'medium', settingBlock: 'ĐA DẠNG BỐI CẢNH XYZ' })));
    assert.ok(!/ĐA DẠNG BỐI CẢNH XYZ/.test(plan({ plotDensity: 'tight', settingBlock: 'ĐA DẠNG BỐI CẢNH XYZ' })));
  });
  console.log('Đa dạng bối cảnh');
  await t('7 3 chương liền toàn công ty → PHẢI có ít nhất một cảnh ngoài + cầu nối + không phải tuyến mới', () => {
    const b = C.settingVarietyBlock({ chapters: [1, 2, 3].map(() => ({ text: work.repeat(3) })) });
    assert.ok(/PHẢI có ít nhất MỘT cảnh ngoài đó/.test(b) && /cầu nối/.test(b) && /không phải là tuyến truyện mới/.test(b), b);
  });
  await t('8 Có chương ra ngoài → không ép; <2 chương → rỗng', () => {
    assert.strictEqual(C.settingVarietyBlock({ chapters: [{ text: work.repeat(3) }, { text: 'Họ ngồi ở quán cà phê rồi về căn hộ, đi qua công viên và khách sạn. ' + work }, { text: work.repeat(3) }] }), '');
    assert.strictEqual(C.settingVarietyBlock({ chapters: [{ text: work.repeat(3) }] }), '');
  });
  await t('9 Liệt kê địa điểm đã khai báo nhưng lâu chưa dùng (không kể nơi trong công ty)', () => {
    const b = C.settingVarietyBlock({ chapters: [{ text: 'Họ nói chuyện ở quán cà phê Mộc.' }, { text: 'Họ về nhà.' }], locations: [{ name: 'Công viên Thống Nhất', status: 'active' }, { name: 'Văn phòng tầng 12', status: 'active' }, { name: 'Quán cà phê Mộc', status: 'active' }] });
    assert.ok(/Công viên Thống Nhất/.test(b) && !/Văn phòng tầng 12/.test(b) && !/Quán cà phê Mộc/.test(b), b);
  });
  await t('10 Hàm thuần: không đổi state', () => { const s = { chapters: [1, 2, 3].map(() => ({ text: work.repeat(3) })) }, j = JSON.stringify(s); C.settingVarietyBlock(s); assert.strictEqual(JSON.stringify(s), j); });
  await t('11 Gợi ý chương sau (hint options) được dặn nêu địa điểm và có hướng NGOÀI môi trường cũ', () => {
    assert.ok(/NGOÀI môi trường đó/.test(coreSrc.slice(coreSrc.indexOf('function buildHintOptionsPrompt'), coreSrc.indexOf('function buildHintOptionsPrompt') + 5000)));
  });
  console.log('Độ dài cảnh nóng');
  await t('12 Mặc định DÀI (2,0 / 2,4 / +30%); chuẩn = như cũ (1,6 / 1,9)', () => {
    assert.deepStrictEqual(JSON.parse(JSON.stringify(C.hotLengthFactors({}))), { weight: 2.0, tokens: 2.4, extra: 0.3 });
    assert.deepStrictEqual(JSON.parse(JSON.stringify(C.hotLengthFactors({ hotSceneLength: 'standard' }))), { weight: 1.6, tokens: 1.9, extra: 0 });
    assert.strictEqual(C.hotLengthFactors({ hotSceneLength: 'xlong' }).weight, 2.4); assert.strictEqual(C.hotLengthLevel('bậy'), 'long');
  });
  await t('13 Ghi chú độ dài: chỉ cho cảnh nóng, mức chuẩn thì không; nói rõ mục tiêu là TỐI THIỂU và dừng khi lặp', () => {
    const hot = { purpose: 'cảnh nóng giữa A và B', beats: ['cảnh nóng'], targetWords: 2000 };
    const n = C.hotLengthNote({ hotSceneLength: 'long' }, hot);
    assert.ok(/TỐI THIỂU/.test(n) && /2600 từ/.test(n) && /Dừng khi bắt đầu lặp/.test(n), n);
    assert.strictEqual(C.hotLengthNote({ hotSceneLength: 'standard' }, hot), ''); assert.strictEqual(C.hotLengthNote({ hotSceneLength: 'long' }, { purpose: 'họp', beats: ['họp'], targetWords: 900 }), '');
  });
  await t('14 Sàn 2000 từ và trần Hot Finish 4000 KHÔNG đổi', () => {
    assert.ok(/sc\.targetWords = Math\.max\(Number\(sc\.targetWords\) \|\| 0, 2000\)/.test(coreSrc));
    assert.ok(/maxTokens: 4000/.test(coreSrc + read('app/client.js')), 'Hot Finish maxTokens 4000');
  });
  await t('15 Trần token cảnh nóng dùng hệ số theo mức, cảnh thường vẫn 1,9; tối đa 8000', () => {
    assert.ok(/route\.nsfw \? hotLengthFactors\(st\)\.tokens : 1\.9/.test(coreSrc) && /Math\.min\(8000,/.test(coreSrc));
  });
  console.log('Ngoại hình / "như" / dư âm / mục đích cảnh');
  await t('16 Ngoại hình lần đầu chia 2–3 đợt (không dồn một đoạn), có tật/mùi/đồ bất ly thân', () => {
    const f = C.INTRO_STAGE_TAG.first; assert.ok(/2–3 ĐỢT/.test(f) && /không dồn một đoạn dài/.test(f) && /tật, mùi, đồ bất ly thân/.test(f) && /6–8 chi tiết/.test(f) && !/MỘT đoạn riêng/.test(f));
  });
  await t('17 Tả thân thể: ưu tiên ẩn dụ trực tiếp, "như" tối đa 2 lần mỗi cảnh', () => { assert.ok(/hạn chế chữ "như\/giống như" \(tối đa 2 lần mỗi cảnh\)/.test(C.BODY_PROSE_CRAFT) && !/đầy như quả chín/.test(C.BODY_PROSE_CRAFT)); });
  await t('18 Dư âm cảnh nóng chỉ cần NGẮN, không bắt chăm sóc sau', () => {
    assert.ok(/dư âm NGẮN/.test(C.HOT_SCENE_COMPLETION_RULE) && /không cần chăm sóc\/trò chuyện sau cảnh/.test(C.HOT_SCENE_COMPLETION_RULE) && /continuity guard CÓ ĐIỀU KIỆN/.test(C.HOT_SCENE_COMPLETION_RULE) && !/TUYỆT ĐỐI/.test(C.HOT_SCENE_COMPLETION_RULE), 'V14.11.1: giữ mạch thời gian/địa điểm như guard có điều kiện, không còn tuyệt đối');
  });
  await t('19 Khối biến thể có "MỤC ĐÍCH CẢNH" đa dạng; beat nóng tự chèn không còn khuôn kháng cự→gãy, ghi đồng thuận', () => {
    const b = C.eroticVarietyBlock({ mature: true, chapters: [{ text: 'a' }] }); assert.ok(/MỤC ĐÍCH CẢNH/.test(b) && /không bắt mọi cảnh nóng phục vụ cùng một chức năng/.test(b));
    const i = coreSrc.indexOf("'[S] cảnh nóng giữa '"); const seg = coreSrc.slice(i, i + 700);
    assert.ok(/đồng thuận/.test(seg) && !/điểm gãy|phản bội|chưa đổ/.test(seg), seg);
  });
  await t('22 buildOutlineGraph: hệ số cảnh nóng lớn hơn → cảnh nóng nhận nhiều từ hơn, cảnh thường ít hơn (tổng không đổi)', () => {
    const items = ['Họ họp bàn dự án', 'Hai người làm tình trong phòng làm việc, cảnh nóng kéo dài', 'Cô rời đi'];
    const run = w => C.buildOutlineGraph({ scenes: [] }, items, {}, { target: 3500, minAccept: 3000, maxAccept: 4500, hardMax: 5000 }, { allowedCharacters: ['A', 'B'] }, w).scenes.map(x => x.targetWords);
    const a = run(1.6), b = run(2.4); assert.ok(b[1] > a[1] && b[0] < a[0] && b[2] < a[2], JSON.stringify([a, b]));
    assert.ok(Math.abs(a.reduce((x, y) => x + y) - b.reduce((x, y) => x + y)) < 60, 'tổng gần như nhau');
  });
  console.log('Đường truyền client ↔ worker');
  await t('20 Hai cài đặt mới có trong GLOBAL_KEYS, danh sách re-add (2 nơi) và lời gọi kế hoạch của cả client lẫn worker', () => {
    const cl = read('app/client.js'), wk = read('netlify/functions/write-chapter-background.js');
    assert.ok(/const GLOBAL_KEYS = \["(?:spiceAlways",")?plotDensity","hotSceneLength"/.test(cl));
    assert.strictEqual((cl.match(/"nextHintOptionsEnabled","plotDensity","hotSceneLength"(?:,"spiceAlways")?\]\.forEach/g) || []).length, 2);
    assert.ok(/plotDensity: state\.plotDensity, settingBlock: settingVarietyBlock\(state, \{\}\)/.test(cl) && /plotDensity: state\.plotDensity, settingBlock: settingVarietyBlock\(state, \{\}\)/.test(wk));
    assert.ok(/function settingVarietyBlock/.test(cl) && /function settingVarietyBlock/.test(wk) && /function hotLengthFactors/.test(wk));
  });
  await t('21 Giao diện có ô chọn Mật độ tình tiết và Độ dài cảnh nóng', () => { const h = read('index.html'); assert.ok(/id="plotDensitySel"/.test(h) && /id="hotSceneLengthSel"/.test(h) && /<option value="medium" selected>/.test(h) && /<option value="long" selected>/.test(h)); });
  console.log('\n' + pass + ' PASS, ' + fail + ' FAIL'); process.exit(fail ? 1 : 0);
})();
