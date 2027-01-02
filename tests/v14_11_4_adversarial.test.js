// @suite unit
// V14.11.4 — 5 tình huống truyện mô phỏng (adversarial). Mỗi tình huống: dữ liệu đầu vào, kết quả mong đợi, kết quả THỰC TẾ. Mock model (không gọi model thật).
const fs = require('fs'), vm = require('vm'), path = require('path'), assert = require('assert');
const src = fs.readFileSync(path.join(__dirname, '../shared/core.js'), 'utf8');
const ctx = { console, Date, Math, JSON }; vm.createContext(ctx);
vm.runInContext(src + '\n;this.T={runAdaptiveChapterPipeline,igApplyChapterResult,igEndingGate,igChapterPolicy,igHardStopReached,igEnforceLocalText,igEndingPolicy,igSetEndingPolicy,igEnsure,countWords};', ctx); const T = ctx.T;
let _seed = 7; const rnd = () => (_seed = (_seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
const LEX = 'mưa đêm cửa sổ ngọn đèn tiếng bước chân hành lang giấy tờ ngăn kéo ánh mắt hơi thở căn phòng tấm rèm mùi cà phê chiếc bàn gỗ lá thư cũ'.split(' ');
const prose = w => { const o = []; let c = 0; while (c < w) { const n = 8 + Math.floor(rnd() * 8); const s = []; for (let i = 0; i < n; i++) s.push(LEX[Math.floor(rnd() * LEX.length)]); o.push(s.join(' ') + '.'); c += n; } return o.join('\n\n'); };
const CHARS = ['Lan', 'Hà', 'Minh'];
function run(st, priors, sceneFn, locs) {
  const calls = [], prompts = []; let sc = 0;
  const plan = JSON.stringify({ chapterGoal: 'g', endingAnchor: 'Hà đưa Lan về.', scenes: [1, 2, 3].map(k => ({ id: 'S' + k, purpose: 'p' + k, beats: ['b'], characters: CHARS.slice(0, 2), location: (locs || [])[k - 1] || 'Kho', time: 'đêm', targetWords: 1500, mustChange: 'đổi', handoff: 'h' })) });
  const deps = { state: st, buildContract: () => ({ allowedCharacters: CHARS, canonicalCharacters: CHARS, knownCharacters: CHARS, forbiddenDrift: [], requiredBeats: [], arcGoal: 'g', chapterOutline: '', outlineItems: [] }), requiredBeats: () => '', style: () => '', route: () => ({ model: 'm', nsfw: false }), outlineComplete: true,
    callAI: async p => { if (/BẠN LÀ BIÊN KỊCH TIỂU THUYẾT/.test(p)) { calls.push('plan'); return { text: plan }; } if (/KIỂM TRA SỰ KIỆN|VÁ CỤC BỘ/.test(p)) return { text: '{"items":[]}' }; if (/VIẾT TIẾP ĐÚNG SCENE ĐANG DỞ/.test(p)) { calls.push('cont'); return { text: prose(600) }; } if (/VIẾT BỔ SUNG/.test(p)) { calls.push('topup'); return { text: prose(700) }; } sc++; calls.push('scene'); prompts.push(p); return { text: sceneFn(sc) }; } };
  return T.runAdaptiveChapterPipeline({ context: '', priorChapters: priors || [], model: 'm' }, deps).then(r => ({ r, calls, prompts }));
}
const base = () => ({ minChapterWords: 4000, characters: CHARS.map(n => ({ name: n })) });
const rows = []; const rep = (n, input, expected, actual, ok) => { rows.push({ n, input, expected, actual, ok }); console.log((ok ? 'PASS' : 'FAIL') + ' Tình huống ' + n + '\n   ĐẦU VÀO : ' + input + '\n   MONG ĐỢI: ' + expected + '\n   THỰC TẾ : ' + actual); if (!ok) process.exitCode = 1; };
(async () => {
  /* 1. Bí mật */
  { const st = base(); st.integrity = { schema: 1, settings: { enabled: true }, items: {}, injuries: {}, characters: {}, secrets: [{ id: 'A1', text: 'Hà giấu xác ở nhà kho Song Hành', knownBy: ['Hà'], unknownTo: ['Lan'] }] };
    const a = await run(st, [], k => k === 2 ? prose(800) + '\n\nLan nói thẳng rằng Hà giấu xác ở nhà kho Song Hành, ai cũng nghe rõ.\n\n' + prose(800) : prose(1650));
    const v = a.r.stats.integrity.violations.filter(x => x.cls === 'knowledge_leak'); const hasBlock = a.prompts[0].includes('CHƯA ĐƯỢC BIẾT');
    rep(1, 'Bí mật "Hà giấu xác ở nhà kho Song Hành" — Hà biết, Lan chưa biết; scene 2 cho Lan nói ra điều đó', 'prompt nhắc Lan chưa biết; hậu kiểm bắt 1 P1 knowledge_leak ở S2, không tự sửa văn', 'prompt có ràng buộc=' + hasBlock + '; cảnh báo=' + JSON.stringify(v.map(x => [x.sev, x.scene])), hasBlock && v.length === 1 && v[0].sev === 'P1' && v[0].scene === 'S2'); }
  /* 2. Thương tích qua chương */
  { const st = base(); const a1 = await run(st, [], k => k === 1 ? prose(900) + '\n\nLan bị gãy chân trong vụ tai nạn ở cảng.\n\n' + prose(700) : prose(1650));
    T.igApplyChapterResult(st, 1, a1.r.stats.integrity);
    const prior = [{ number: 1, status: 'APPROVED', text: a1.r.text, summary: 's' }];
    const a2 = await run(st, prior, k => k === 1 ? prose(800) + '\n\nLan chạy băng qua sân rất nhanh, vượt cả Hà.\n\n' + prose(800) : prose(1650));
    const v = a2.r.stats.integrity.violations.filter(x => x.cls === 'injury_ignored'); const pr = a2.prompts[0].includes('BỊ THƯƠNG NẶNG');
    const a3 = await run(st, prior, k => k === 1 ? prose(800) + '\n\nLan chạy qua sân, cắn răng chịu đau ở chân gãy.\n\n' + prose(800) : prose(1650)); const v3 = a3.r.stats.integrity.violations.filter(x => x.cls === 'injury_ignored');
    rep(2, 'Chương 1: Lan gãy chân. Chương 2: (a) Lan chạy như không có gì; (b) Lan chạy nhưng cắn răng chịu đau', 'Chương 2 nhận ràng buộc thương tích trong prompt; (a) bị bắt P1; (b) không bị bắt', 'prompt=' + pr + '; (a)=' + JSON.stringify(v.map(x => x.sev)) + '; (b)=' + v3.length, pr && v.length === 1 && v[0].sev === 'P1' && v3.length === 0); }
  /* 3. Vật dụng đặt trên bàn */
  { const st = base(); const a1 = await run(st, [], k => k === 1 ? prose(900) + '\n\nMinh đặt chìa khóa lên bàn làm việc.\n\n' + prose(700) : prose(1650));
    T.igApplyChapterResult(st, 1, a1.r.stats.integrity); const prior = [{ number: 1, status: 'APPROVED', text: a1.r.text, summary: 's' }];
    const a2 = await run(st, prior, k => k === 1 ? prose(800) + '\n\nMinh xoay chìa khóa trong ổ rồi mở cửa.\n\n' + prose(800) : prose(1650));
    const v = a2.r.stats.integrity.violations.filter(x => x.cls === 'item_placed_used'); const pr = /ĐÃ ĐẶT/.test(a2.prompts[0]) && /chìa khóa/.test(a2.prompts[0]);
    rep(3, 'Chương 1: Minh đặt chìa khóa lên bàn. Chương 2, scene 1: Minh xoay chìa khóa trong ổ không cầm lên', 'prompt chương 2 ghi "đã đặt" (phải cầm lên mới dùng); hậu kiểm bắt P2 item_placed_used', 'prompt=' + pr + '; cảnh báo=' + JSON.stringify(v.map(x => [x.sev, x.scene])), pr && v.length === 1 && v[0].sev === 'P2'); }
  /* 4. Di chuyển xa */
  { const st = base(); st.integrity = { schema: 1, settings: { enabled: true, travelRules: [{ from: 'Hà Nội', to: 'Sài Gòn', minHours: 20 }] }, items: {}, injuries: {}, characters: {}, secrets: [] };
    const a = await run(st, [], k => k === 2 ? 'Mười phút sau, Lan đã đứng giữa phố Sài Gòn.\n\n' + prose(1500) : prose(1650), ['Hà Nội', 'Sài Gòn', 'Sài Gòn']);
    const v = a.r.stats.integrity.violations.filter(x => x.cls === 'travel_time');
    const b = await run(st, [], k => k === 2 ? 'Hai ngày sau, Lan mới tới được Sài Gòn.\n\n' + prose(1500) : prose(1650), ['Hà Nội', 'Sài Gòn', 'Sài Gòn']); const vb = b.r.stats.integrity.violations.filter(x => x.cls === 'travel_time');
    rep(4, 'Luật Hà Nội↔Sài Gòn ≥20 giờ; scene 2 mở bằng (a) "Mười phút sau" (b) "Hai ngày sau"', '(a) P1 travel_time ở S2; (b) không cảnh báo', '(a)=' + JSON.stringify(v.map(x => [x.sev, x.scene])) + '; (b)=' + vb.length, v.length === 1 && v[0].sev === 'P1' && v[0].scene === 'S2' && vb.length === 0); }
  /* 5. Kết cứng trên mọi đường */
  { const ENDP = 'Lan ký vào biên bản giả, nét chữ run rẩy.'; const st = base(); st.nextChapterHint = 'KẾT CỨNG: ' + ENDP;
    const sceneFn = k => k === 2 ? prose(500) + '\n\n' + ENDP + '\n\nLan còn ngồi nghĩ mãi về tương lai.\n\n' + prose(600) : prose(1650);
    const loc = await run(st, [], sceneFn); const regen = await run(st, [], sceneFn);
    const okPipe = [loc, regen].every(x => x.calls.filter(c => c === 'scene').length === 2 && !x.calls.includes('cont') && !x.calls.includes('topup') && x.r.text.trim().endsWith(ENDP) && x.r.stats.endingHardStop);
    const chapterText = loc.r.text; const gate = T.igEndingGate(Object.assign({}, st, { nextChapterHint: 'gợi ý của CHƯƠNG SAU, không có kết cứng' }), { text: chapterText, adaptiveStats: loc.r.stats }).block;          // Continue / mở rộng cuối / auto-continue (client)
    const topUp = T.igHardStopReached(st, chapterText);                                                        // topUpShortDraftText / Local bù từ
    const leg = T.igEnforceLocalText(st, chapterText + '\n\nĐoạn thừa sau kết.\n\nThêm nữa.'); const legOk = leg.trimmed && leg.text.trim().endsWith(ENDP);   // đường Local/legacy
    rep(5, 'Gợi ý "KẾT CỨNG: ' + ENDP + '" — văn bản sinh ra còn nói tiếp sau điểm kết', 'Local/Regenerate(pipeline): dừng ở scene 2, không continuation/top-up, cắt phần sau; Continue & Top-up & Local-legacy: bị chặn/cắt; (Background: xem v14_11_4_worker_integrity W1)', 'pipeline(x2)=' + okPipe + '; gate Continue=' + gate + '; gate Top-up=' + topUp + '; local-legacy cắt=' + legOk, okPipe && gate && topUp && legOk); }
  const bad = rows.filter(r => !r.ok).length; console.log('v14_11_4 adversarial: ' + (rows.length - bad) + '/' + rows.length + ' PASS (mock)'); process.exit(bad ? 1 : 0);
})().catch(e => { console.error('FAIL', e && e.stack || e); process.exit(1); });
