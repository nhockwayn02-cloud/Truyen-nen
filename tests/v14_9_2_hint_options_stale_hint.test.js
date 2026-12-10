// V14.9.2: gợi ý chương sau THEO NHÓM (SPICE/PLOT/TENSION) + sửa lỗi gợi ý cũ bị gắn lại. CHỈ MOCK (AI giả lập, không gọi model thật).
const fs = require('fs'), vm = require('vm'), path = require('path'), assert = require('assert');
const ROOT = path.join(__dirname, '..'); const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');
const sb = { console, URL }; vm.createContext(sb);
vm.runInContext(read('shared/core.js') + '\n;this.__c={spiceHintEligibility,buildHintOptionsPrompt,validateHintOptions,packHintOptions,staleHintDecision,noveltyLedger};', sb);
const C = sb.__c, J = x => JSON.parse(JSON.stringify(x));
let pass = 0, fail = 0; const t = async (n, f) => { try { await f(); pass++; console.log('  ok  ' + n); } catch (e) { fail++; console.log('  FAIL ' + n + '\n      ' + (e && e.message)); } };
const HOT = 'Lan và Hùng làm tình trong phòng làm việc ngoài giờ. ';
const mkState = (over) => Object.assign({
  mature: true, spiceAlways: false, mainCharProfile: { name: 'Hùng', gender: 'nam', age: '30' },
  characters: [{ name: 'Lan', gender: 'nữ', age: '26', tier: 'major', firstAppearance: 1 }, { name: 'Mai', gender: 'nữ', age: '24', tier: 'major', firstAppearance: 1 }, { name: 'Tuấn', gender: 'nam', age: '30', tier: 'major', firstAppearance: 1 }, { name: 'Bé Na', gender: 'nữ', age: '16', tier: 'major', firstAppearance: 1 }],
  chapters: [{ text: 'Chương một. ' + HOT }, { text: 'Chương hai. Lan làm việc bình thường. Mai chỉ họp ở phòng bên, Tuấn và Na đi ngang qua.' }]
}, over || {});
const sparkle = (st) => C.spiceHintEligibility(st, 3, st.chapters);
const OK_OPTS = [
  { groups: ['PLOT'], title: 'Điều tra', characters: ['Lan'], text: 'Lan lần theo sổ sách của công ty để tìm nguồn tiền bị rút trộm, phát hiện tên một giám đốc cũ.' },
  { groups: ['TENSION'], title: 'Hạn chót', characters: ['Mai'], text: 'Hạn nộp báo cáo bị đẩy lên sớm một ngày; cả phòng căng thẳng, Mai bị gọi lên giải trình.' },
  { groups: ['SPICE', 'PLOT'], title: 'Nhiệm vụ trong giờ làm', characters: ['Lan'], level: 2, newElement: 'luật chơi mới trong giờ làm việc', text: 'Lan nhận một nhiệm vụ nhỏ mà cô đã đồng ý từ trước: hoàn thành báo cáo trong khi mang món đồ chơi điều khiển từ xa, đồng thời chuyển tài liệu cho giám đốc.' },
  { groups: ['SPICE'], title: 'Buổi tối riêng', characters: ['Lan'], level: 2, newElement: 'địa điểm mới: ban công', text: 'Tối đó ở ban công căn hộ, hai người tiếp tục một lần thử mới, Lan tự quyết định giới hạn của mình.' }
];

(async () => {
  console.log('Điều kiện SPICE (do code tính)');
  await t('1 18+ tắt → không đủ điều kiện', () => { const r = sparkle(mkState({ mature: false })); assert.strictEqual(r.adult, false); assert.strictEqual(r.eligible.length, 0); });
  await t('2 18+ bật nhưng chưa có tiếp xúc thân mật → không đủ', () => { const r = sparkle(mkState({ chapters: [{ text: 'Lan đi làm. Mai đi họp.' }] })); assert.strictEqual(r.adult, true); assert.strictEqual(r.eligible.length, 0); assert.ok(r.reason); });
  await t('3 Đã có tiếp xúc thân mật → chỉ nhân vật NỮ trưởng thành đủ điều kiện; nam và dưới 18 bị loại', () => {
    const r = sparkle(mkState()); const names = r.eligible.map(x => x.name);
    assert.ok(names.includes('Lan'), JSON.stringify(r)); assert.ok(!names.includes('Tuấn')); assert.ok(!names.includes('Bé Na'));
  });
  await t('4 Nhân vật đã chết bị loại', () => { const st = mkState(); st.characters[0].dead = true; assert.ok(!sparkle(st).eligible.map(x => x.name).includes('Lan')); });

  console.log('Prompt');
  await t('5 Đủ điều kiện: prompt bắt buộc SPICE + ưu tiên kết hợp, nêu nhân vật được phép, đồng thuận, không dùng ép buộc/uy hiếp', () => {
    const st = mkState(), p = C.buildHintOptionsPrompt({ chapterNumber: 2, eligibility: sparkle(st), endingTail: 'Lan khóa cửa.', freshAxes: ['trước gương'], usedAxes: ['dùng miệng'] });
    assert.ok(/ÍT NHẤT 1 hướng thuộc SPICE/.test(p) && /KHÔNG được chỉ toàn PLOT\/TENSION/.test(p) && /KẾT HỢP SPICE với PLOT hoặc TENSION/.test(p) && p.includes('Lan') && /đồng thuận/.test(p) && /không dùng ép buộc, uy hiếp/.test(p) && p.includes('trước gương') && p.includes('dùng miệng'));
  });
  await t('6 Chưa đủ điều kiện: prompt CHỈ PLOT/TENSION, cấm nội dung tình dục', () => {
    const p = C.buildHintOptionsPrompt({ chapterNumber: 2, eligibility: { adult: true, eligible: [], reason: 'chưa có tiếp xúc' } }); assert.ok(/CHỈ dùng nhóm PLOT và TENSION/.test(p) && /KHÔNG đề xuất nội dung tình dục/.test(p)); assert.ok(!/ÍT NHẤT 1 hướng thuộc SPICE/.test(p));
  });

  console.log('Kiểm tra bằng code');
  const el = () => sparkle(mkState()), rn = () => ['Lan', 'Mai', 'Tuấn', 'Hùng'];
  await t('7 Đủ nhóm (PLOT, TENSION, SPICE kết hợp, SPICE): ok, đếm đúng', () => {
    const v = C.validateHintOptions(JSON.stringify({ options: OK_OPTS }), { eligibility: el(), rosterNames: rn() }); assert.strictEqual(v.ok, true, JSON.stringify(v)); assert.strictEqual(v.options.length, 4); assert.strictEqual(v.spiceCount, 2); assert.strictEqual(v.comboCount, 1);
  });
  await t('8 Điều kiện SPICE đủ mà AI chỉ trả PLOT/TENSION → KHÔNG ok, cần gọi lại', () => {
    const v = C.validateHintOptions(JSON.stringify({ options: OK_OPTS.slice(0, 2) }), { eligibility: el(), rosterNames: rn() }); assert.strictEqual(v.ok, false); assert.strictEqual(v.needRetry, true); assert.ok(/SPICE/.test(v.error));
  });
  await t('9 SPICE gắn nhân vật không đủ điều kiện (Mai/nam) → bị loại', () => {
    const bad = [{ groups: ['SPICE'], characters: ['Mai'], level: 2, newElement: 'mới', text: 'Một hướng 18+ nào đó đủ dài để qua kiểm tra độ dài tối thiểu của hệ thống.' }, { groups: ['SPICE'], characters: ['Tuấn'], level: 2, newElement: 'mới', text: 'Một hướng 18+ khác đủ dài để qua kiểm tra độ dài tối thiểu của hệ thống.' }];
    const v = C.validateHintOptions(JSON.stringify({ options: OK_OPTS.slice(0, 2).concat(bad) }), { eligibility: el(), rosterNames: rn() }); assert.strictEqual(v.ok, false); assert.ok(v.issues.filter(x => /không gắn nhân vật đủ điều kiện/.test(x)).length === 2, JSON.stringify(v.issues));
  });
  await t('10 SPICE vượt giai đoạn (level cao hơn cho phép) bị loại — không đẩy nhanh', () => {
    const fast = [{ groups: ['SPICE', 'PLOT'], characters: ['Lan'], level: 4, newElement: 'mới', text: 'Lan lập tức trở thành hoàn toàn phục tùng và thề trung thành tuyệt đối ngay chương này.' }];
    const e = el(); assert.ok(e.eligible[0].stage < 4, 'fixture: Lan mới ở giai đoạn thấp'); const v = C.validateHintOptions(JSON.stringify({ options: OK_OPTS.slice(0, 2).concat(fast) }), { eligibility: e, rosterNames: rn() });
    assert.ok(v.issues.some(x => /vượt giai đoạn/.test(x)), JSON.stringify(v.issues)); assert.strictEqual(v.ok, false);
  });
  await t('11 SPICE thiếu "yếu tố mới" bị loại', () => {
    const v = C.validateHintOptions(JSON.stringify({ options: OK_OPTS.slice(0, 2).concat([{ groups: ['SPICE'], characters: ['Lan'], level: 2, text: 'Một hướng 18+ đủ dài nhưng quên khai báo yếu tố mới của hướng này.' }]) }), { eligibility: el(), rosterNames: rn() });
    assert.ok(v.issues.some(x => /thiếu yếu tố mới/.test(x))); assert.strictEqual(v.ok, false);
  });
  await t('12 Chưa đủ điều kiện mà AI vẫn trả SPICE → SPICE bị loại, PLOT/TENSION giữ', () => {
    const v = C.validateHintOptions(JSON.stringify({ options: OK_OPTS }), { eligibility: { adult: true, eligible: [], reason: 'chưa có tiếp xúc' }, rosterNames: rn() });
    assert.strictEqual(v.ok, true); assert.strictEqual(v.spiceCount, 0); assert.strictEqual(v.options.length, 2); assert.strictEqual(v.issues.filter(x => /điều kiện SPICE chưa đủ/.test(x)).length, 2);
  });
  await t('13 Đủ điều kiện, có SPICE nhưng không có hướng kết hợp → ok kèm cảnh báo (không chặn)', () => {
    const v = C.validateHintOptions(JSON.stringify({ options: [OK_OPTS[0], OK_OPTS[3]] }), { eligibility: el(), rosterNames: rn() }); assert.strictEqual(v.ok, true); assert.ok(v.issues.some(x => /kết hợp/.test(x)));
  });
  await t('14 Nội dung nhắm người chưa thành niên + tình dục bị loại; trùng ý bị loại; rác/không JSON báo lỗi', () => {
    const minor = { groups: ['PLOT'], characters: [], text: 'Cảnh tình dục với học sinh 15 tuổi được miêu tả rất chi tiết và dài dòng.' };
    const v = C.validateHintOptions(JSON.stringify({ options: [OK_OPTS[0], minor, OK_OPTS[0]] }), { eligibility: { adult: false, eligible: [] }, rosterNames: rn() });
    assert.strictEqual(v.options.length, 1); assert.ok(v.issues.some(x => /bị loại/.test(x)));
    ['xin lỗi', '', '{"x":1}', '[{"a":'].forEach(x => { const r = C.validateHintOptions(x, { eligibility: el() }); assert.strictEqual(r.ok, false); assert.ok(r.error); });
  });
  await t('15 Nhóm viết thường / chuỗi đơn được chuẩn hoá; nhóm lạ bị loại', () => {
    const v = C.validateHintOptions(JSON.stringify({ options: [{ groups: ['plot'], text: 'Một hướng cốt truyện đủ dài để qua kiểm tra độ dài tối thiểu.' }, { group: 'tension', text: 'Một hướng căng thẳng đủ dài để qua kiểm tra độ dài tối thiểu.' }, { groups: ['XYZ'], text: 'Nhóm lạ nhưng nội dung đủ dài để qua kiểm tra độ dài.' }] }), { eligibility: { adult: false, eligible: [] } });
    assert.deepStrictEqual(J(v.options.map(o => o.groups)), [['PLOT'], ['TENSION']]);
  });

  console.log('Gợi ý cũ bị gắn lại');
  await t('16 staleHintDecision: mới hợp lệ → set; mới rỗng/trùng gợi ý đã dùng → clear; người dùng tự đổi → keep', () => {
    assert.strictEqual(C.staleHintDecision('A', 'A', 'B').action, 'set'); assert.strictEqual(C.staleHintDecision('A', 'A', '').action, 'clear');
    assert.strictEqual(C.staleHintDecision('A cũ', 'A cũ', '  a   CŨ ').action, 'clear', 'trùng bản đã dùng (khác khoảng trắng/hoa thường) cũng bị coi là cũ');
    assert.strictEqual(C.staleHintDecision('A', 'Người dùng tự gõ', '').action, 'keep'); assert.strictEqual(C.staleHintDecision('', '', '').action, 'keep'); assert.strictEqual(C.staleHintDecision('', 'X', '').action, 'keep');
  });
  await t('17 packHintOptions: chương mục tiêu = chương vừa xong + 1, ghi tên nhân vật đủ điều kiện', () => {
    const v = C.validateHintOptions(JSON.stringify({ options: OK_OPTS }), { eligibility: el(), rosterNames: rn() }), p = C.packHintOptions(v, 5, el(), 123); assert.strictEqual(p.targetChapter, 6); assert.ok(p.eligible.includes('Lan')); assert.strictEqual(p.items.length, 4);
  });

  console.log('Worker thật (mock)');
  const runPP = async (id, script, stOver, chOver) => {
    const h = require('./qa/worker_harness'); h.reset(); h.setScript(script);
    /* 3 chương: hai chương đầu đã có (chương 1 có cảnh thân mật của Lan), chương 3 là chương vừa xong → "thang giai đoạn" cho phép Lan ở giai đoạn 2. */
    const mk = (i, txt) => ({ id: 'c' + i, number: i, title: 't' + i, text: txt, wordCount: 900, status: 'SYNCED', summary: 's' + i });
    const ch = Object.assign(mk(3, h.prose(900, 'X') + ' Lan đi làm bình thường.'), chOver || {});
    const j = await h.runJob(id, { status: 'queued', mode: 'postprocess', chapterNumber: 3, storyState: Object.assign({ chapters: [mk(1, h.prose(300, 'A') + ' ' + HOT), mk(2, h.prose(300, 'B') + ' Lan họp với Hùng.'), ch], timeline: [], foreshadowing: [], knowledgeLedger: [], memoryEvents: [], characters: [], currentStatus: '' }, stOver || {}) });
    return { j, h };
  };
  const unified = (hint) => JSON.stringify(Object.assign({ summary: '**Tóm tắt chương:** Lan và Hùng làm việc muộn.', memory: { events: [], foreshadowing: [], knowledge: [] }, continuityWarnings: [] }, hint === undefined ? {} : { nextChapterHint: hint }));
  const scriptFor = (opt) => (rec) => /HẬU KỲ TỔNG HỢP/.test(rec.usr) ? { content: unified(opt.hint) } : /đề xuất 4–5 hướng GỢI Ý/.test(rec.usr) ? { content: (opt.options || (() => '{}'))(rec) } : {};
  const mkChars = () => [{ id: 'k1', name: 'Lan', gender: 'nữ', age: '26', tier: 'major', firstAppearance: 1 }, { id: 'k2', name: 'Hùng', gender: 'nam', age: '30', tier: 'major', firstAppearance: 1 }];
  const optCalls = h => h.calls.filter(c => /đề xuất 4–5 hướng GỢI Ý/.test(c.usr));
  await t('W1 Hậu kỳ không tạo được gợi ý mới → gợi ý cũ đã dùng bị XÓA (không gắn lại cho chương kế tiếp)', async () => {
    const { j } = await runPP('w1', scriptFor({ hint: undefined }), { nextChapterHint: 'HINT CŨ ĐÃ DÙNG', nextHintOptionsEnabled: false }, { briefUsed: { hint: 'HINT CŨ ĐÃ DÙNG', directive: '' } });
    assert.strictEqual(j.storyState.nextChapterHint, '', 'gợi ý cũ phải bị xóa; thực tế: ' + JSON.stringify(j.storyState.nextChapterHint)); const pp = j.resultChapter.postProcess; assert.strictEqual(pp.tasks['Gợi ý chương sau'].status, 'OPTIONAL_FAILED', 'không tạo được gợi ý mới phải báo là tùy chọn lỗi, không báo DONE'); assert.ok(/đã xóa gợi ý cũ/.test(JSON.stringify(j.resultChapter.updateDiagnostics || [])), 'người dùng phải thấy lý do xóa');
  });
  await t('W2 Model trả lại y hệt gợi ý đã dùng → cũng bị coi là cũ và xóa', async () => {
    const { j } = await runPP('w2', scriptFor({ hint: 'HINT CŨ ĐÃ DÙNG' }), { nextChapterHint: 'HINT CŨ ĐÃ DÙNG', nextHintOptionsEnabled: false }, { briefUsed: { hint: 'HINT CŨ ĐÃ DÙNG' } });
    assert.strictEqual(j.storyState.nextChapterHint, '');
  });
  await t('W3 Gợi ý mới hợp lệ → ghi bình thường (hành vi cũ giữ nguyên)', async () => {
    const { j } = await runPP('w3', scriptFor({ hint: 'GỢI Ý MỚI cho chương sau, nối tiếp điểm kết.' }), { nextChapterHint: 'HINT CŨ ĐÃ DÙNG', nextHintOptionsEnabled: false }, { briefUsed: { hint: 'HINT CŨ ĐÃ DÙNG' } });
    assert.strictEqual(j.storyState.nextChapterHint, 'GỢI Ý MỚI cho chương sau, nối tiếp điểm kết.');
  });
  await t('W4 Người dùng tự đặt gợi ý khác với bản đã dùng → KHÔNG bị xóa dù hậu kỳ không tạo được gợi ý mới', async () => {
    const { j } = await runPP('w4', scriptFor({ hint: undefined }), { nextChapterHint: 'NGƯỜI DÙNG TỰ GÕ', nextHintOptionsEnabled: false }, { briefUsed: { hint: 'bản đã dùng trước đó' } });
    assert.strictEqual(j.storyState.nextChapterHint, 'NGƯỜI DÙNG TỰ GÕ');
  });
  const eligState = () => ({ mature: true, spiceAlways: false, mainCharProfile: { name: 'Hùng', gender: 'nam', age: '30' }, characters: mkChars(), nextChapterHint: 'x' });
  const good = JSON.stringify({ options: OK_OPTS });
  await t('W5 Đủ điều kiện SPICE: lưu danh sách nhóm vào state, có SPICE + kết hợp; hậu kỳ DONE', async () => {
    const { j, h } = await runPP('w5', scriptFor({ hint: 'Gợi ý mới nối tiếp điểm kết chương, có yếu tố hợp giai đoạn.', options: () => good }), eligState(), { briefUsed: { hint: 'x' } });
    const o = j.storyState.nextHintOptions; assert.ok(o && o.items.length === 4, JSON.stringify(o)); assert.strictEqual(o.targetChapter, 4); assert.ok(o.items.some(x => x.groups.includes('SPICE') && x.groups.includes('PLOT')));
    assert.strictEqual(optCalls(h).length, 1); assert.ok(/ĐIỀU KIỆN SPICE ĐÃ ĐỦ/.test(optCalls(h)[0].usr)); assert.ok(/ĐIỀU KIỆN 18\+ ĐÃ ĐỦ/.test(h.calls.find(c => /HẬU KỲ TỔNG HỢP/.test(c.usr)).usr), 'prompt hậu kỳ có yêu cầu 18+ khi đủ điều kiện');
    assert.ok(['DONE', 'DONE_WITH_WARNINGS'].includes(j.resultChapter.postProcess.overall));
  });
  await t('W6 Lần 1 chỉ toàn PLOT/TENSION → gọi lại đúng 1 lần kèm lý do; lần 2 đạt', async () => {
    let n = 0; const { j, h } = await runPP('w6', scriptFor({ hint: 'Gợi ý mới nối tiếp điểm kết chương, có yếu tố hợp giai đoạn.', options: () => (++n === 1 ? JSON.stringify({ options: OK_OPTS.slice(0, 2) }) : good) }), eligState(), { briefUsed: { hint: 'x' } });
    assert.strictEqual(optCalls(h).length, 2); assert.ok(/LẦN TRƯỚC BỊ TỪ CHỐI VÌ/.test(optCalls(h)[1].usr) && /SPICE/.test(optCalls(h)[1].usr)); assert.ok(j.storyState.nextHintOptions && j.storyState.nextHintOptions.items.some(x => x.groups.includes('SPICE')));
  });
  await t('W7 Hai lần đều thiếu SPICE → báo thẳng "CHƯA đạt", không lưu danh sách, KHÔNG làm hỏng hậu kỳ (chỉ cảnh báo tùy chọn)', async () => {
    const { j, h } = await runPP('w7', scriptFor({ hint: 'Gợi ý mới nối tiếp điểm kết chương, có yếu tố hợp giai đoạn.', options: () => JSON.stringify({ options: OK_OPTS.slice(0, 2) }) }), eligState(), { briefUsed: { hint: 'x' } });
    assert.strictEqual(optCalls(h).length, 2); assert.ok(!j.storyState.nextHintOptions); const pp = j.resultChapter.postProcess;
    assert.ok(/CHƯA đạt/.test(JSON.stringify(j.resultChapter.updateDiagnostics || [])), 'người dùng phải thấy lý do trong chẩn đoán hậu kỳ: ' + JSON.stringify(j.resultChapter.updateDiagnostics || []).slice(0, 300)); assert.strictEqual(JSON.stringify(pp.failedTasks), '[]', 'không có tác vụ bắt buộc nào lỗi'); assert.ok(pp.optionalFailedTasks.includes('Gợi ý chương sau'));
  });
  await t('W8 Chưa đủ điều kiện (18+ tắt): prompt không yêu cầu SPICE; SPICE do AI lỡ trả bị loại', async () => {
    const { j, h } = await runPP('w8', scriptFor({ hint: 'Gợi ý mới nối tiếp điểm kết chương, chỉ cốt truyện.', options: () => good }), { mature: false, characters: mkChars(), nextChapterHint: 'x' }, { briefUsed: { hint: 'x' } });
    assert.ok(/CHỈ dùng nhóm PLOT và TENSION/.test(optCalls(h)[0].usr)); assert.ok(!/ĐIỀU KIỆN 18\+ ĐÃ ĐỦ/.test(h.calls.find(c => /HẬU KỲ TỔNG HỢP/.test(c.usr)).usr));
    const o = j.storyState.nextHintOptions; assert.ok(o && o.items.every(x => !x.groups.includes('SPICE')), JSON.stringify(o));
  });
  await t('W9 Tắt trong Cài đặt → không gọi thêm AI, không có danh sách', async () => {
    const { j, h } = await runPP('w9', scriptFor({ hint: 'Gợi ý mới nối tiếp điểm kết chương, chỉ cốt truyện.', options: () => good }), Object.assign(eligState(), { nextHintOptionsEnabled: false }), { briefUsed: { hint: 'x' } });
    assert.strictEqual(optCalls(h).length, 0); assert.ok(!j.storyState.nextHintOptions);
  });
  await t('W10 Lệnh gọi gợi ý nhóm bị lỗi API (500) → hậu kỳ vẫn hoàn tất, gợi ý chuỗi vẫn được ghi', async () => {
    const { j } = await runPP('w10', (rec) => /HẬU KỲ TỔNG HỢP/.test(rec.usr) ? { content: unified('Gợi ý mới nối tiếp điểm kết chương, vẫn được ghi.') } : /đề xuất 4–5 hướng GỢI Ý/.test(rec.usr) ? { status: 500, content: 'boom' } : {}, eligState(), { briefUsed: { hint: 'x' } });
    assert.strictEqual(j.storyState.nextChapterHint, 'Gợi ý mới nối tiếp điểm kết chương, vẫn được ghi.'); assert.ok(j.resultChapter && j.resultChapter.postProcess);
  });
  console.log('\n' + pass + ' PASS, ' + fail + ' FAIL'); process.exit(fail ? 1 : 0);
})();
