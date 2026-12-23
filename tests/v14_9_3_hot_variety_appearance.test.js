// V14.9.3: biến thể cảnh nóng (phá công thức lặp/chăm sóc sau/thoại tròn/thế một chiều), neo ngoại hình bớt "tiết kiệm". CHỈ MOCK — không đánh giá chất lượng văn thật.
const fs = require('fs'), vm = require('vm'), path = require('path'), assert = require('assert');
const ROOT = path.join(__dirname, '..'); const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');
const coreSrc = read('shared/core.js');
const sb = { console, URL }; vm.createContext(sb);
vm.runInContext(coreSrc + '\n;this.__c={eroticVarietyBlock,aftercareRitualScore,HOT_SCENE_SHAPES,INTRO_STAGE_TAG,SCENE_APPEARANCE_ANCHOR,EROTIC_SCENE_LOCK,textHasNsfwKeyword};', sb);
const C = sb.__c;
let pass = 0, fail = 0; const t = async (n, f) => { try { await f(); pass++; console.log('  ok  ' + n); } catch (e) { fail++; console.log('  FAIL ' + n + '\n      ' + (e && e.message)); } };
const HOT = 'Họ làm tình trong phòng làm việc ngoài giờ. ';
const hotCh = tail => ({ text: 'Chương. ' + HOT + 'Cô rên khẽ, hắn đẩy mạnh hơn.'.repeat(6) + ' ' + (tail || 'Hắn rời đi.') });
const shapeOf = txt => (/HÌNH THỨC KẾT CẢNH LẦN NÀY: (.*)/.exec(txt) || [])[1];
const st = (n, extra) => Object.assign({ mature: true, chapters: Array.from({ length: n }, () => hotCh()) }, extra || {});
(async () => {
  console.log('Khối biến thể cảnh nóng');
  await t('1 18+ tắt → không thêm gì', () => { assert.strictEqual(C.eroticVarietyBlock({ mature: false, chapters: [] }), ''); assert.strictEqual(C.eroticVarietyBlock(null), ''); });
  await t('2 18+ bật → có đủ 5 phần: không công thức chăm sóc sau, hình thức kết, thoại vỡ, bất ngờ thể xác, không gian bẩn, thế không một chiều', () => {
    const b = C.eroticVarietyBlock(st(2));
    assert.ok(/BIẾN THỂ CẢNH NÓNG/.test(b) && /KHÔNG theo công thức/.test(b) && /HÌNH THỨC KẾT CẢNH/.test(b) && /THOẠI Ở CAO TRÀO phải VỠ/.test(b) && /GỢI Ý CHI TIẾT THỂ XÁC/.test(b) && /KHÔNG GIAN/.test(b) && /NẾU truyện đã thiết lập chênh lệch quyền lực|KHÔNG một chiều|KHÔNG MỘT CHIỀU|không một chiều/i.test(b), b);
  });
  await t('3 Giữ ràng buộc: người trưởng thành + đồng thuận; không có ngôn ngữ ép buộc/uy hiếp', () => {
    const b = C.eroticVarietyBlock(st(7, { dominantSlipChapter: 8 }));
    assert.ok(/người trưởng thành/.test(b) && /đồng thuận/.test(b)); assert.ok(!/cưỡng|uy hiếp|tống tiền|chống đối/i.test(b), 'không dùng từ ép buộc: ' + b);
  });
  await t('4 Hình thức kết cảnh xoay vòng: các chương liên tiếp không trùng nhau', () => {
    const seen = []; for (let n = 1; n <= 8; n++) seen.push(shapeOf(C.eroticVarietyBlock(st(n))));
    for (let i = 1; i < seen.length; i++) assert.notStrictEqual(seen[i], seen[i - 1], 'chương ' + (i + 1) + ' trùng chương trước: ' + seen[i]);
    assert.ok(new Set(seen).size >= 4, 'phải đa dạng: ' + new Set(seen).size);
  });
  await t('5 Không hình thức nào là nghi thức chăm sóc sau (ôm/lau người/hỏi han/ngủ)', () => {
    C.HOT_SCENE_SHAPES.forEach(s => assert.ok(!/(?:nên|phải|hãy) (?:ôm|lau|hỏi han|vuốt)|ngủ thiếp|đắp chăn/.test(s) && /không|KHÔNG|cắt|phá|lạnh|im lặng|lộn xộn|đi tiếp/i.test(s), s));
  });
  await t('6 Phát hiện nghi thức chăm sóc sau ở cuối cảnh nóng gần nhất → cấm lặp', () => {
    const ritual = hotCh('Hắn lau người cho cô bằng khăn ấm, ôm cô vào lòng, vuốt tóc, hỏi cô có đau không rồi cô ngủ thiếp.');
    assert.ok(C.aftercareRitualScore(ritual.text) >= 2);
    assert.ok(/TUYỆT ĐỐI không lặp lại kiểu kết đó/.test(C.eroticVarietyBlock({ mature: true, chapters: [ritual] })));
    assert.ok(!/TUYỆT ĐỐI không lặp lại kiểu kết đó/.test(C.eroticVarietyBlock({ mature: true, chapters: [hotCh('Điện thoại reo. Hắn bắt máy ngay.')] })));
  });
  await t('7 "Mất kiểm soát một lần": theo chu kỳ (chương chia hết 5, đã có cảnh nóng), ép chương cụ thể, hoặc tắt', () => {
    assert.ok(/MỘT LẦN MẤT KIỂM SOÁT/.test(C.eroticVarietyBlock(st(4))), 'chương 5 (4 chương trước) phải có');
    assert.ok(!/MỘT LẦN MẤT KIỂM SOÁT/.test(C.eroticVarietyBlock(st(3))), 'chương 4 không có');
    assert.ok(/MỘT LẦN MẤT KIỂM SOÁT/.test(C.eroticVarietyBlock(st(2, { dominantSlipChapter: 3 }))), 'ép đúng chương 3');
    assert.ok(!/MỘT LẦN MẤT KIỂM SOÁT/.test(C.eroticVarietyBlock(st(4, { dominantSlipChapter: 9 }))), 'đã ép chương khác thì chu kỳ không chen vào');
    assert.ok(!/MỘT LẦN MẤT KIỂM SOÁT/.test(C.eroticVarietyBlock(st(4, { dominantSlipMode: 'off' }))), 'tắt');
    assert.ok(!/MỘT LẦN MẤT KIỂM SOÁT/.test(C.eroticVarietyBlock({ mature: true, chapters: [] })), 'chưa có cảnh nóng nào thì chưa chen');
  });
  await t('8 Cảnh mất kiểm soát vẫn đồng thuận, có hệ quả, chỉ một lần', () => {
    const b = C.eroticVarietyBlock(st(2, { dominantSlipChapter: 3 })); assert.ok(/đồng thuận và có thể dừng/.test(b) && /hệ quả/.test(b) && /Chỉ MỘT lần/.test(b));
  });
  await t('9 Hàm thuần: không đổi state; cùng dữ liệu → cùng kết quả (worker và client nhất quán)', () => {
    const s = st(5), before = JSON.stringify(s); const a = C.eroticVarietyBlock(s), b = C.eroticVarietyBlock(JSON.parse(before)); assert.strictEqual(a, b); assert.strictEqual(JSON.stringify(s), before);
  });
  console.log('Nhịp cảnh nóng + ngoại hình');
  await t('10 EROTIC_SCENE_LOCK: không còn tỷ lệ cố định (V14.10.2 bỏ 20/65/15 theo yêu cầu người dùng), vẫn không theo công thức cố định', () => {
    assert.ok(!/sau cảnh ~25%/.test(C.EROTIC_SCENE_LOCK) && !/~15%|~20%|~65%/.test(C.EROTIC_SCENE_LOCK) && /KHÔNG theo công thức cố định/.test(C.EROTIC_SCENE_LOCK));
    assert.ok(/viết thẳng, không tự kiểm duyệt/.test(C.EROTIC_SCENE_LOCK) && /4 lớp/.test(C.EROTIC_SCENE_LOCK), 'phần còn lại của khóa giữ nguyên');
  });
  await t('11 Ngoại hình: nhân vật "đã giới thiệu" vẫn PHẢI có 1–2 chi tiết thân thể/vẻ ngoài MỚI mỗi scene; lần đầu tả 6–8 chi tiết có nét không hoàn hảo', () => {
    assert.ok(/thêm 1–2 chi tiết/.test(C.INTRO_STAGE_TAG.done) && /không bắt buộc mỗi scene/.test(C.INTRO_STAGE_TAG.done) && /KHÔNG đọc lại số đo như báo cáo/.test(C.INTRO_STAGE_TAG.done));
    assert.ok(/chỉ thêm 1–2 chi tiết thân thể\/vẻ ngoài MỚI \(KHÔNG bắt buộc mỗi scene\)/.test(C.SCENE_APPEARANCE_ANCHOR)   /* V14.11.1: bỏ ép mỗi scene */);
    assert.ok(/6–8 chi tiết/.test(C.INTRO_STAGE_TAG.first) && /KHÔNG hoàn hảo/.test(C.INTRO_STAGE_TAG.first) && /giác quan/.test(C.INTRO_STAGE_TAG.first));
    assert.ok(/không phải chỉ nhớ số đo/.test(C.SCENE_APPEARANCE_ANCHOR) && /TUYỆT ĐỐI không nhắc lại chiều cao/.test(C.SCENE_APPEARANCE_ANCHOR), 'vẫn cấm đọc lại số đo');
  });

  console.log('Móc vào prompt scene (compactSceneStyleLock, chạy bản mirror thật)');
  const mkLock = (src, over) => { const s2 = { console, URL, EXPLICIT_PROMPTS: { sensual: 'nhẹ', strong: 'mạnh', wild: 'cực mạnh' }, buildVocabularyBlock: () => '' }; vm.createContext(s2);
    const m = /function compactSceneStyleLock\(usingNsfw\)\{[\s\S]*?\n\}\n/.exec(src); assert.ok(m, 'không thấy hàm trong nguồn');
    vm.runInContext(coreSrc.replace(/^const EXPLICIT_PROMPTS[\s\S]*?\};\n/m, '') + '\nvar state=' + JSON.stringify(over) + ';\n' + m[0] + '\n;this.run=compactSceneStyleLock;', s2); return s2.run; };
  for (const [label, src] of [['client', read('app/client.js')], ['worker', read('netlify/functions/write-chapter-background.js')]]) {
    await t('12 (' + label + ') mức Mạnh + 18+ bật → prompt scene có khối biến thể và vẫn có khóa cảnh nóng', () => {
      const run = mkLock(src, Object.assign(st(2), { explicitLevel: 'strong' })); const out = run(true); assert.ok(/BIẾN THỂ CẢNH NÓNG/.test(out) && /QUY TẮC CẢNH NÓNG/.test(out), out.slice(0, 200));
    });
    await t('13 (' + label + ') mức Nhẹ hoặc 18+ tắt → không có khối biến thể', () => {
      assert.ok(!/BIẾN THỂ CẢNH NÓNG/.test(mkLock(src, Object.assign(st(2), { explicitLevel: 'sensual' }))(true)));
      assert.ok(!/BIẾN THỂ CẢNH NÓNG/.test(mkLock(src, { mature: false, explicitLevel: 'strong', chapters: [] })(false)));
    });
  }
  console.log('\n' + pass + ' PASS, ' + fail + ' FAIL'); process.exit(fail ? 1 : 0);
})();
