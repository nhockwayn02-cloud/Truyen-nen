// @suite unit
// V14.11.4 — Story Integrity: Canon ledger, vật dụng/thể trạng, ranh giới tri thức, thời gian di chuyển, nhân quả, KẾT CỨNG (mock, không gọi model thật).
const fs = require('fs'), vm = require('vm'), path = require('path'), assert = require('assert');
const src = fs.readFileSync(path.join(__dirname, '../shared/core.js'), 'utf8'), cl = fs.readFileSync(path.join(__dirname, '../app/client.js'), 'utf8'), wk = fs.readFileSync(path.join(__dirname, '../netlify/functions/write-chapter-background.js'), 'utf8');
const ctx = { console, Date, Math, JSON }; vm.createContext(ctx);
vm.runInContext(src + '\n;this.__t={igNorm,igEnsure,igEndingPolicy,igEndingMatch,igEnforceEnding,igEndingGate,igChapterPolicy,igHardStopReached,igEnforceLocalText,igScanText,igKnownNames,igEmptyLedger,igLedgerFrom,igTravelCheck,igBuildEvents,igPromptBlock,igApplyChapterResult,igSyncFromChapters,igConfirmChapter,igSetWarningStatus,igLockItem,igEditItem,igSetEndingPolicy,igSummary,igSlimForJob,igPipelineSetup,igCompact,igDurationHours,runAdaptiveChapterPipeline,decideChapterCompletion,countWords};', ctx);
const T = ctx.__t; let pass = 0; const results = [];
const t = async (n, f) => { await f(); console.log('PASS ' + n); pass++; results.push(n); };
const names = (...a) => T.igKnownNames(null, a);
const scan = (text, L, extra) => T.igScanText(text, L || T.igEmptyLedger(), Object.assign({ names: names('Lan', 'Hà', 'Minh'), chapter: 1, scene: 'S1' }, extra || {}));
const has = (r, cls, sev) => r.violations.some(v => v.cls === cls && (!sev || v.sev === sev));
(async () => {
/* ---------- A. ENDING ---------- */
await t('A1 chính sách kết: đọc "KẾT CỨNG:" từ gợi ý; tác giả đặt explicit thì ưu tiên', () => {
  const p = T.igEndingPolicy({}, ['Gợi ý\nKẾT CỨNG: Lan ký vào biên bản giả\nCẤM SAU KẾT: giải thích; độc thoại']);
  assert.strictEqual(p.mode, 'hard'); assert.ok(/Lan ký/.test(p.requiredFinalEvent)); assert.strictEqual(JSON.stringify(p.forbiddenAfterEnding), JSON.stringify(['giải thích', 'độc thoại']));
  const st = { integrity: { settings: { endingPolicy: { softEnding: true, requiredFinalEvent: 'Hà rời khỏi căn phòng' } } } };
  assert.strictEqual(T.igEndingPolicy(st, ['KẾT CỨNG: gì đó khác nữa']).mode, 'soft'); assert.strictEqual(T.igEndingPolicy({}, ['không có gì']).mode, 'none');
});
const TXT = 'Mưa rơi trên mái kho.\n\nHà đặt bút xuống bàn.\n\nLan ký vào biên bản giả, nét chữ run rẩy.\n\nRồi cô ngồi thừ ra rất lâu, nghĩ về mọi chuyện đã qua.\n\nSáng hôm sau một vụ nổ bất ngờ xảy ra ở cảng.';
await t('A2 hard: cắt MỌI đoạn sau điểm kết, giữ bản gốc trong removed', () => {
  const p = T.igEndingPolicy({}, ['KẾT CỨNG: Lan ký vào biên bản giả']); const r = T.igEnforceEnding(TXT, p);
  assert.strictEqual(r.status, 'trimmed'); assert.ok(r.text.endsWith('run rẩy.')); assert.ok(r.removed.includes('vụ nổ') && r.removedWords > 10);
});
await t('A3 soft không cắt; chưa đạt -> not_reached; allowEpilogue chỉ cắt phần bị cấm', () => {
  const soft = T.igEndingPolicy({}, ['KẾT MỀM: Lan ký vào biên bản giả']); assert.strictEqual(T.igEnforceEnding(TXT, soft).text, TXT); assert.strictEqual(T.igEnforceEnding(TXT, soft).status, 'reached');
  assert.strictEqual(T.igEnforceEnding('Trời sáng.\n\nHà đi làm.', soft).status, 'not_reached');
  const ep = T.igEndingPolicy({ integrity: { settings: { endingPolicy: { hardEnding: true, allowEpilogue: true, requiredFinalEvent: 'Lan ký vào biên bản giả', forbiddenAfterEnding: ['vụ nổ'] } } } }, []);
  const r = T.igEnforceEnding(TXT, ep); assert.ok(r.text.includes('ngồi thừ ra') && !r.text.includes('vụ nổ') && r.status === 'trimmed');
});
await t('A4 cổng Continue/top-up: hard đã đạt -> block; chưa đạt -> cho qua; story-scope sau khi đóng truyện', () => {
  const st = { integrity: { settings: { endingPolicy: { hardEnding: true, requiredFinalEvent: 'Lan ký vào biên bản giả' } } } };
  assert.strictEqual(T.igEndingGate(st, { text: TXT }).block, true); assert.strictEqual(T.igEndingGate(st, { text: 'Trời sáng.\n\nHà đi làm.' }).block, false);
  assert.strictEqual(T.igHardStopReached(st, TXT), true); assert.strictEqual(T.igHardStopReached({}, TXT), false);
  const l = T.igEnforceLocalText(st, TXT); assert.ok(l.trimmed && !l.text.includes('vụ nổ'));
  const st2 = { integrity: { settings: { endingPolicy: { hardEnding: true, scope: 'story', requiredFinalEvent: 'Lan ký vào biên bản giả' } }, endingReached: { chapter: 9 } } };
  assert.strictEqual(T.igEndingGate(st2, { text: 'Chương mới tinh khác hẳn.' }).block, true);
});
await t('A5 chính sách kết được LƯU THEO CHƯƠNG: Gợi ý chuyển sang chương sau vẫn không cho Viết Tiếp vượt kết; chính sách tác giả cấp chương dùng một lần', () => {
  const ch = { text: TXT, adaptiveStats: { integrity: { compact: true, policy: { mode: 'hard', requiredFinalEvent: 'Lan ký vào biên bản giả', forbiddenAfterEnding: [], allowEpilogue: false, scope: 'chapter' } } } };
  assert.strictEqual(T.igEndingGate({ nextChapterHint: 'Gợi ý chương sau bình thường' }, ch).block, true);
  const st = { chapters: [], integrity: { settings: { endingPolicy: { hardEnding: true, requiredFinalEvent: 'Lan ký vào biên bản giả' } } } };
  T.igApplyChapterResult(st, 1, Object.assign({ schema: 1, signature: 's', textHash: 'h', chapter: 1, violations: [], events: [], ledgerAfter: { items: {}, injuries: {}, characters: {}, secrets: [] }, policy: { mode: 'hard', requiredFinalEvent: 'Lan ký vào biên bản giả', source: 'author', scope: 'chapter' }, ending: { status: 'trimmed', mode: 'hard' } }));
  assert.strictEqual(st.integrity.settings.endingPolicy, null, 'đã đạt kết -> chính sách tác giả cấp chương được dùng hết, không dính sang chương sau');
});
/* ---------- B. VẬT DỤNG ---------- */
await t('B1 tháo rồi lại tháo (chưa đeo lại) -> P1; tháo–đeo–tháo hợp lệ -> không lỗi', () => {
  const L = T.igEmptyLedger(); const r = scan('Lan tháo khẩu trang ra.\n\nMột lúc sau, Lan tháo khẩu trang lần nữa.', L); assert.ok(has(r, 'item_repeat', 'P1'), JSON.stringify(r.violations));
  const r2 = scan('Lan tháo khẩu trang ra.\n\nLan đeo khẩu trang lại.\n\nLan tháo khẩu trang xuống.'); assert.ok(!has(r2, 'item_repeat'), JSON.stringify(r2.violations));
});
await t('B2 đặt vật lên bàn rồi dùng mà chưa cầm lên -> P2; có nhặt lại -> không lỗi', () => {
  const r = scan('Minh đặt chìa khóa lên bàn.\n\nSau đó Minh xoay chìa khóa trong ổ.'); assert.ok(has(r, 'item_placed_used', 'P2'), JSON.stringify(r.violations));
  const r2 = scan('Minh đặt chìa khóa lên bàn.\n\nMinh cầm chìa khóa lên rồi xoay chìa khóa trong ổ.'); assert.ok(!has(r2, 'item_placed_used'), JSON.stringify(r2.violations));
});
await t('B3 vật bị phá hủy rồi lại dùng -> P1; đã xác nhận Canon -> P0; bị KHÓA -> P0', () => {
  const L = T.igEmptyLedger(); scan('Hà đập vỡ điện thoại của Lan.', L); const r = scan('Lan dùng điện thoại gọi cho Hà.', L, { chapter: 2 }); assert.ok(r.violations.some(v => v.cls === 'item_destroyed'), JSON.stringify(r.violations));
  const k = Object.keys(L.items)[0]; L.items[k].confirmed = true; const r2 = scan('Lan dùng điện thoại của Lan nhắn tin.', L); assert.ok(r2.violations.some(v => v.sev === 'P0'), JSON.stringify(r2.violations));
  L.items[k].locked = true; const r3 = scan('Lan dùng điện thoại của Lan nhắn tin.', L); assert.ok(has(r3, 'item_locked_conflict', 'P0'));
});
await t('B4 vật dụng không tự xuất hiện trạng thái khi không có căn cứ (văn bản trung tính -> sổ rỗng)', () => {
  const L = T.igEmptyLedger(); scan('Trời mưa. Lan nhìn ra cửa sổ và nghĩ về Hà.', L); assert.strictEqual(Object.keys(L.items).length, 0);
});
/* ---------- C. THỂ TRẠNG ---------- */
await t('C1 bị thương nặng rồi chạy nhảy bình thường -> P1; có dấu hiệu đau -> không lỗi; đã lành -> không lỗi', () => {
  const L = T.igEmptyLedger(); scan('Lan bị gãy chân trong vụ tai nạn.', L, { chapter: 1 });
  const r = scan('Sang chương sau, Lan chạy băng qua sân rất nhanh.', L, { chapter: 2, scene: 'S1' }); assert.ok(has(r, 'injury_ignored', 'P1'), JSON.stringify(r.violations));
  const L2 = T.igEmptyLedger(); scan('Lan bị gãy chân.', L2); const r2 = scan('Lan chạy qua sân, cắn răng chịu đau ở chân.', L2, { chapter: 2 }); assert.ok(!has(r2, 'injury_ignored'));
  const L3 = T.igEmptyLedger(); scan('Lan bị gãy chân.', L3); scan('Chân Lan đã lành hẳn sau nhiều tuần, Lan khỏi hẳn.', L3, { chapter: 5 }); const r3 = scan('Lan chạy qua sân.', L3, { chapter: 6 }); assert.ok(!has(r3, 'injury_ignored'), JSON.stringify(L3.injuries));
});
/* ---------- D. TRI THỨC ---------- */
await t('D1 B chưa biết bí mật mà hành động như đã biết -> P1; câu "không biết" không bị bắt; tiết lộ rồi thì hợp lệ', () => {
  const L = T.igEmptyLedger(); L.secrets = [{ id: 'S1', text: 'Hà giấu xác nhà kho Song Hành', knownBy: ['Hà'], unknownTo: ['Lan'] }];
  const r = scan('Lan nói thẳng rằng Hà giấu xác ở nhà kho Song Hành.', L); assert.ok(has(r, 'knowledge_leak', 'P1'), JSON.stringify(r.violations));
  const r2 = scan('Lan không biết Hà giấu xác ở nhà kho Song Hành.', L); assert.ok(!has(r2, 'knowledge_leak'));
  const L2 = T.igEmptyLedger(); L2.secrets = [{ id: 'S1', text: 'Hà giấu xác nhà kho Song Hành', knownBy: ['Hà'], unknownTo: ['Lan'] }];
  const rv = scan('Hà kể cho Lan biết Hà giấu xác ở nhà kho Song Hành.', L2); assert.ok(!has(rv, 'knowledge_leak') && rv.knowledgeChanges.length === 1 && L2.secrets[0].knownBy.includes('Lan'));
  const r3 = scan('Lan nói thẳng rằng Hà giấu xác ở nhà kho Song Hành.', L2); assert.ok(!has(r3, 'knowledge_leak'), 'sau khi tiết lộ thì Lan được phép biết');
});
/* ---------- E. DI CHUYỂN ---------- */
await t('E1 đi Hà Nội–Sài Gòn (≥20h) mà chỉ 10 phút -> P1; hai ngày -> ổn; không nêu -> P2', () => {
  const st = { integrity: { settings: { travelRules: [{ from: 'Hà Nội', to: 'Sài Gòn', minHours: 20 }] } } };
  const sc = [{ id: 'S1', location: 'Hà Nội' }, { id: 'S2', location: 'Sài Gòn' }];
  const bad = T.igTravelCheck(st, sc, ['Lan rời Hà Nội.', 'Mười phút sau, Lan đã đứng giữa Sài Gòn.']); assert.ok(bad.some(v => v.sev === 'P1'), JSON.stringify(bad));
  assert.strictEqual(T.igTravelCheck(st, sc, ['x', 'Hai ngày sau, Lan mới tới Sài Gòn.']).length, 0);
  assert.ok(T.igTravelCheck(st, sc, ['x', 'Lan bước vào quán cà phê.']).some(v => v.sev === 'P2'));
});
/* ---------- F/G. NHÂN QUẢ + CHẾT ---------- */
await t('F1 chuyển biến vô căn cứ (đột nhiên tha thứ / thức tỉnh) -> P2 causal_gap', () => {
  assert.ok(has(scan('Minh đột nhiên tha thứ cho Hà sau bao năm thù hận.'), 'causal_gap')); assert.ok(has(scan('Lan bỗng nhiên thức tỉnh sức mạnh cấp mười.'), 'causal_gap'));
  assert.ok(!has(scan('Sau nhiều đêm suy nghĩ, Minh quyết định tha thứ cho Hà.'), 'causal_gap'));
});
await t('F2 tài nguyên số: chi vượt số dư đã biết -> P1; chi hợp lệ trừ đúng số dư; nhận tiền cộng đúng; tiền tự xuất hiện -> P2; không bịa số dư khi chưa biết', () => {
  const L = T.igEmptyLedger(); scan('Lan còn 500 nghìn đồng trong ví.', L); assert.strictEqual(L.characters.Lan.resources['đồng'], 500000);
  scan('Lan trả 200 nghìn đồng tiền xe.', L); assert.strictEqual(L.characters.Lan.resources['đồng'], 300000);
  scan('Lan nhận 1 triệu đồng tiền công.', L); assert.strictEqual(L.characters.Lan.resources['đồng'], 1300000);
  const r = scan('Lan mua chiếc xe giá 5 triệu đồng.', L); assert.ok(has(r, 'resource_overdraw', 'P1'), JSON.stringify(r.violations));
  const L2 = T.igEmptyLedger(); const r2 = scan('Minh trả 5 triệu đồng tiền nhà.', L2); assert.ok(!has(r2, 'resource_overdraw') && L2.characters.Minh.resources == null || !('đồng' in (L2.characters.Minh.resources || {})), 'chưa biết số dư thì không bịa');
  assert.ok(has(scan('Hà bỗng nhiên có một khoản tiền lớn trong tài khoản.'), 'causal_gap'));
});
await t('G1 nhân vật đã chết hành động -> P0; hồi tưởng thì không', () => {
  const r = scan('Minh bước vào phòng và cười với Lan.', T.igEmptyLedger(), { deadNames: ['Minh'] }); assert.ok(has(r, 'dead_acts', 'P0'), JSON.stringify(r.violations));
  assert.ok(!has(scan('Lan nhớ lại ngày xưa, Minh bước vào phòng và cười.', T.igEmptyLedger(), { deadNames: ['Minh'] }), 'dead_acts'));
});
/* ---------- H. SỰ KIỆN + ÁP DỤNG ---------- */
await t('H1 Canon Event Ledger: scene đã viết = established, scene chưa viết/mục Outline chưa xong = planned (KHÔNG là Canon)', () => {
  const ev = T.igBuildEvents(3, [{ id: 'S1', location: 'Kho', characters: ['Lan'], purpose: 'Lan vào kho', handoff: 'Lan khóa cửa' }, { id: 'S2', location: 'Cảng' }], ['Lan vào kho. Lan đặt chìa khóa lên bàn.', ''], { items: {}, knowledge: {} }, { 1: { done: true, sceneId: 'S1' } }, ['Lan vào kho', 'Hà bị bắt'], names('Lan'));
  const by = id => ev.find(e => e.eventId === id); assert.strictEqual(by('E3-S1').status, 'established'); assert.strictEqual(by('E3-S2').status, 'planned'); assert.strictEqual(by('O3-1').status, 'established'); assert.strictEqual(by('O3-2').status, 'planned');
  ['eventId', 'chapterId', 'sceneId', 'timestamp', 'location', 'participants', 'eventDescription', 'cause', 'consequence', 'knowledgeChanges', 'involvedItems', 'status', 'sourceReference'].forEach(k => assert.ok(k in by('E3-S1'), k));
});
const mkRes = (ch, items, extra) => Object.assign({ schema: 1, signature: 'ig1:' + ch + ':1', textHash: 'h' + ch, chapter: ch, violations: [], events: [{ eventId: 'E' + ch + '-S1', chapterId: ch, status: 'established' }], ledgerAfter: { items, injuries: {}, characters: {}, secrets: [] } }, extra || {});
const itm = (name, status, ch) => ({ itemId: 'I1', name, owner: '', holder: 'Lan', location: '', condition: 'ok', status, lastChangedAt: { chapter: ch, scene: 'S1' }, sourceScene: 'S1', history: [] });
await t('H2 áp dụng chương: idempotent; regenerate khôi phục snapshot trước chương; tải lại (JSON) vẫn giữ', () => {
  const st = { chapters: [] }; assert.ok(T.igApplyChapterResult(st, 1, mkRes(1, { 'khau trang': itm('khẩu trang', 'removed', 1) })).applied);
  assert.ok(!T.igApplyChapterResult(st, 1, mkRes(1, { 'khau trang': itm('khẩu trang', 'removed', 1) })).applied, 'idempotent');
  T.igApplyChapterResult(st, 2, mkRes(2, { 'khau trang': itm('khẩu trang', 'equipped', 2) })); assert.strictEqual(st.integrity.items['khau trang'].status, 'equipped');
  T.igApplyChapterResult(st, 2, mkRes(2, { 'khau trang': itm('khẩu trang', 'lost', 2) }, { signature: 'ig1:2:2', textHash: 'h2b' })); assert.strictEqual(st.integrity.items['khau trang'].status, 'lost', 'chương 2 viết lại thay thế bản cũ');
  assert.strictEqual(st.integrity.events.filter(e => e.chapterId === 2).length, 1);
  const re = JSON.parse(JSON.stringify(st)); assert.strictEqual(re.integrity.items['khau trang'].status, 'lost'); assert.strictEqual(T.igSummary(re).items, 1);
});
await t('H3 KHÔNG ghi đè Canon khóa/đã xác nhận: mục bị khóa giữ nguyên; xung đột phá hủy sinh cảnh báo P0', () => {
  const st = { chapters: [] }; T.igApplyChapterResult(st, 1, mkRes(1, { 'dien thoai': itm('điện thoại', 'destroyed', 1) })); T.igLockItem(st, 'dien thoai', true);
  const r = T.igApplyChapterResult(st, 2, mkRes(2, { 'dien thoai': itm('điện thoại', 'equipped', 2) })); assert.strictEqual(st.integrity.items['dien thoai'].status, 'destroyed'); assert.ok(st.integrity.warnings.some(w => w.sev === 'P0' && w.cls === 'canon_overwrite_blocked'), JSON.stringify(st.integrity.warnings));
  assert.strictEqual(T.igEditItem(st, 'dien thoai', { status: 'carried' }), false, 'sửa tay mục đã khóa bị từ chối'); T.igLockItem(st, 'dien thoai', false); assert.strictEqual(T.igEditItem(st, 'dien thoai', { status: 'carried' }), true);
});
await t('H4 Sync Canon: established -> confirmed; cảnh báo có thể Chấp nhận/Từ chối; compact sau khi áp dụng', () => {
  const st = { chapters: [{ adaptiveStats: { integrity: mkRes(1, { 'ao': itm('áo', 'equipped', 1) }, { violations: [{ sev: 'P1', cls: 'x', msg: 'm', chapter: 1 }] }) } }] };
  assert.strictEqual(T.igSyncFromChapters(st), 1); assert.strictEqual(st.chapters[0].adaptiveStats.integrity.compact, true); assert.ok(!st.chapters[0].adaptiveStats.integrity.ledgerAfter); assert.strictEqual(T.igSyncFromChapters(st), 0);
  assert.strictEqual(T.igConfirmChapter(st, 1), 1); assert.strictEqual(st.integrity.events[0].status, 'confirmed'); assert.ok(st.integrity.items['ao'].confirmed);
  const w = st.integrity.warnings[0]; assert.ok(T.igSetWarningStatus(st, w.id, 'dismissed')); assert.strictEqual(T.igSummary(st).open.P1, 0);
});
await t('H5 migration: truyện cũ không có state.integrity -> không lỗi, không tạo dữ liệu thừa; igEnsure thêm đủ khóa mà giữ dữ liệu cũ', () => {
  const old = { chapters: [{ text: 'x' }], characters: [], plotContext: { a: 1 } }; assert.strictEqual(T.igSyncFromChapters(old), 0); assert.strictEqual(old.integrity, undefined); assert.strictEqual(T.igSummary(old).items, 0);
  const st = { integrity: { settings: { foo: 1 }, items: { a: { name: 'a' } } } }; T.igEnsure(st); assert.ok(Array.isArray(st.integrity.events) && st.integrity.settings.foo === 1 && st.integrity.items.a.name === 'a' && st.integrity.schema === 1);
  assert.strictEqual(T.igSlimForJob(st.integrity).events.length, 0);
});
await t('H6 khối prompt chỉ gồm Canon liên quan (≤1800 ký tự) và nêu rõ vật dụng/thương tích/bí mật/kết cứng', () => {
  const L = T.igEmptyLedger(); scan('Lan tháo khẩu trang ra.\n\nLan bị gãy chân.', L); L.secrets = [{ id: 'S1', text: 'Hà giấu xác nhà kho', knownBy: ['Hà'], unknownTo: ['Lan'] }];
  const pol = T.igEndingPolicy({}, ['KẾT CỨNG: Lan ký vào biên bản giả']); const b = T.igPromptBlock({}, { characters: ['Lan'] }, 1, L, pol);
  assert.ok(/ĐÃ THÁO/.test(b) && /BỊ THƯƠNG NẶNG/.test(b) && /CHƯA ĐƯỢC BIẾT/.test(b) && /KẾT CỨNG/.test(b) && b.length <= 1900, b);
  assert.strictEqual(T.igPromptBlock({ integrity: { settings: { enabled: false } } }, {}, 1, L, pol), '');
});
/* ---------- I. PIPELINE (mock): KẾT CỨNG ở đường Background/Local/Regenerate dùng chung ---------- */
let _seed = 99; const rnd = () => (_seed = (_seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
const LEX = 'mưa đêm cửa sổ ngọn đèn tiếng bước chân hành lang giấy tờ ngăn kéo điện thoại ánh mắt hơi thở căn phòng tấm rèm mùi cà phê chiếc bàn gỗ lá thư cũ'.split(' ');
const prose = w => { const o = []; let c = 0; while (c < w) { const n = 8 + Math.floor(rnd() * 8); const s = []; for (let i = 0; i < n; i++) s.push(LEX[Math.floor(rnd() * LEX.length)]); o.push(s.join(' ') + '.'); c += n; } return o.join('\n\n'); };
const contract = { allowedCharacters: ['Lan', 'Hà'], canonicalCharacters: ['Lan', 'Hà'], knownCharacters: ['Lan', 'Hà'], forbiddenDrift: [], requiredBeats: [], arcGoal: 'g', chapterOutline: '', outlineItems: [] };
const PLAN = JSON.stringify({ chapterGoal: 'g', endingAnchor: 'Hà đưa Lan về.', scenes: [1, 2, 3].map(k => ({ id: 'S' + k, purpose: 'p' + k, beats: ['b'], characters: ['Lan'], location: 'Kho', time: 'đêm', targetWords: 1500, mustChange: 'đổi', handoff: 'h' })) });
function mk(opts) {
  opts = opts || {}; const calls = []; let sc = 0;
  const st = Object.assign({ minChapterWords: 4000, characters: [{ name: 'Lan' }, { name: 'Hà' }] }, opts.state || {});
  const deps = { state: st, buildContract: () => JSON.parse(JSON.stringify(contract)), requiredBeats: () => '', style: () => '', route: () => ({ model: 'm', nsfw: false }), outlineComplete: true, legacyTopUp: !!opts.legacyTopUp,
    callAI: async (p) => { if (/BẠN LÀ BIÊN KỊCH TIỂU THUYẾT/.test(p)) { calls.push('plan'); return { text: PLAN }; } if (/KIỂM TRA SỰ KIỆN BẮT BUỘC|VÁ CỤC BỘ/.test(p)) { calls.push('check'); return { text: JSON.stringify({ items: [] }) }; } if (/VIẾT TIẾP ĐÚNG SCENE ĐANG DỞ/.test(p)) { calls.push('cont'); return { text: prose(600) }; } if (/VIẾT BỔ SUNG/.test(p)) { calls.push('topup'); return { text: prose(700) }; } if (/KẾT CHƯƠNG NÓNG|HOÀN TẤT CẢNH NÓNG/.test(p)) { calls.push('hot'); return { text: prose(300) }; } sc++; calls.push('scene'); return { text: opts.scene ? opts.scene(sc) : prose(1650) }; } };
  return { deps, calls, st };
}
const OPTS = { context: '', priorChapters: [], model: 'm' };
const ENDP = 'Lan ký vào biên bản giả, nét chữ run rẩy.';
await t('I1 KẾT CỨNG giữa scene 2: dừng đúng mốc — scene 3 không được viết, không continuation/top-up, văn sau điểm kết bị cắt và lưu lại', async () => {
  const m = mk({ legacyTopUp: true, state: { nextChapterHint: 'KẾT CỨNG: ' + ENDP }, scene: k => k === 2 ? prose(500) + '\n\n' + ENDP + '\n\nRồi Lan ngồi thừ ra nghĩ về mọi chuyện và cả tương lai.\n\n' + prose(600) : prose(1650) });
  const r = await T.runAdaptiveChapterPipeline(Object.assign({}, OPTS), m.deps); assert.ok(!r.rejected, r.reason);
  assert.strictEqual(m.calls.filter(c => c === 'scene').length, 2, JSON.stringify(m.calls)); ['cont', 'topup', 'hot'].forEach(x => assert.strictEqual(m.calls.filter(c => c === x).length, 0, x + ' ' + JSON.stringify(m.calls)));
  assert.ok(r.text.trim().endsWith(ENDP), r.text.slice(-200)); assert.ok(!r.text.includes('ngồi thừ ra'));
  assert.strictEqual(r.stats.endingHardStop, true); assert.strictEqual(r.stats.integrity.ending.status, 'trimmed'); assert.ok(r.stats.integrity.ending.removedTail.includes('ngồi thừ ra'));
  assert.strictEqual(r.stats.chapterLifecycle, 'COMPLETED'); assert.strictEqual(r.underTarget, false); assert.strictEqual(r.stats.scenes, 2);
  const d = T.decideChapterCompletion({ wordCount: T.countWords(r.text), minAccept: 4000, stats: r.stats }); assert.ok(!d.reasons.some(x => /thiếu từ|thiếu scene/.test(x)), JSON.stringify(d));
});
await t('I2 Regenerate dùng cùng pipeline: chạy lại lần 2 vẫn dừng đúng mốc (không phá quy tắc kết)', async () => {
  const mkm = () => mk({ state: { directive: 'KẾT CỨNG: ' + ENDP }, scene: k => k === 1 ? prose(800) + '\n\n' + ENDP + '\n\nVà thế là Lan nói mãi nói mãi.' : prose(1650) });
  for (let i = 0; i < 2; i++) { const m = mkm(); const r = await T.runAdaptiveChapterPipeline(Object.assign({}, OPTS), m.deps); assert.strictEqual(m.calls.filter(c => c === 'scene').length, 1); assert.ok(r.text.trim().endsWith(ENDP)); }
});
await t('I3 KẾT MỀM và không chính sách: KHÔNG cắt, hành vi cũ giữ nguyên (3 scene, có sổ integrity)', async () => {
  const m0 = mk({}); const r0 = await T.runAdaptiveChapterPipeline(Object.assign({}, OPTS), m0.deps); assert.strictEqual(m0.calls.filter(c => c === 'scene').length, 3); assert.ok(r0.stats.integrity && r0.stats.integrity.events.length >= 3); assert.strictEqual(r0.stats.endingHardStop, false);
  const m1 = mk({ state: { nextChapterHint: 'KẾT MỀM: ' + ENDP }, scene: k => k === 2 ? prose(500) + '\n\n' + ENDP + '\n\n' + prose(300) : prose(1650) }); const r1 = await T.runAdaptiveChapterPipeline(Object.assign({}, OPTS), m1.deps);
  assert.strictEqual(m1.calls.filter(c => c === 'scene').length, 3); assert.ok(r1.text.includes(ENDP) && r1.stats.integrity.ending.status === 'reached');
});
await t('I4 kiểm tra Canon trong pipeline không thêm API call và gắn cảnh báo khi vật dụng bị lặp', async () => {
  const base = mk({}); await T.runAdaptiveChapterPipeline(Object.assign({}, OPTS), base.deps);
  const m = mk({ scene: k => k === 1 ? prose(800) + '\n\nLan tháo khẩu trang ra.\n\n' + prose(800) : k === 3 ? prose(800) + '\n\nLan tháo khẩu trang ra lần nữa.\n\n' + prose(800) : prose(1650) }); const r = await T.runAdaptiveChapterPipeline(Object.assign({}, OPTS), m.deps);
  assert.strictEqual(m.calls.length, base.calls.length, 'không thêm API call'); assert.ok(!r.rejected);
  const v = r.stats.integrity.violations.filter(x => x.cls === 'item_repeat'); assert.ok(v.length === 1 && v[0].scene === 'S3' && v[0].sev === 'P1', JSON.stringify(r.stats.integrity.violations));
  assert.ok(r.stats.integrity.events.some(e => e.status === 'contradicted' && e.sceneId === 'S3'));
});
await t('I5 Regenerate chương N: sổ bắt đầu từ ảnh chụp TRƯỚC chương N (không nhiễm trạng thái của bản cũ)', async () => {
  const st = { chapters: [] }; T.igApplyChapterResult(st, 1, mkRes(1, { 'khau trang': itm('khẩu trang', 'equipped', 1) })); T.igApplyChapterResult(st, 2, mkRes(2, { 'khau trang': itm('khẩu trang', 'removed', 2) }));
  const ps = T.igPipelineSetup(Object.assign({}, st, { characters: [] }), [{ text: 'a' }, { text: 'b' }].slice(0, 1), []); assert.strictEqual(ps.L.items['khau trang'].status, 'equipped', 'viết lại chương 2 phải thấy trạng thái sau chương 1');
  const ps3 = T.igPipelineSetup(Object.assign({}, st, { characters: [] }), [{ text: 'a' }, { text: 'b' }], []); assert.strictEqual(ps3.L.items['khau trang'].status, 'removed', 'viết chương 3 thấy trạng thái sau chương 2');
});
/* ---------- J. TÍCH HỢP 4 ĐƯỜNG (tĩnh, đồng bộ core/client/worker) ---------- */
await t('J1 lõi dùng chung: Background (worker) & Client có cùng engine + cổng kết cứng trong pipeline', () => { [src, cl, wk].forEach(s => ['function igEnforceEnding', 'function igPipelineSetup', 'IG.endingHit', 'KẾT CỨNG: đã tới'].forEach(k => assert.ok(s.includes(k), k))); });
await t('J2 Continue/Top-up/Auto-continue/mở rộng cuối/Local đều có cổng KẾT CỨNG ở client', () => {
  ['igEndingGate(state, state.chapters[idx])', '!igHardStopReached(state, text)', 'igEndingGate(state, chapterObj).block){ endNote', '!endStillMissing && !igEndingGate(state, chapterObj).block', 'igEnforceLocalText(state, rawText)', 'if(!igHardStopReached(state, rawText))'].forEach(k => assert.ok(cl.includes(k), k));
});
await t('J3 job nền nhận sổ integrity và trả về adaptiveStats.integrity; lưu/nạp chương có trường integrity; Sync Canon xác nhận', () => {
  assert.ok(cl.includes('storyBlob.integrity=igSlimForJob(state.integrity)')); assert.ok(wk.includes('integrity: _st.integrity || null') && wk.includes('endingHardStop: !!_st.endingHardStop'));
  assert.ok(cl.includes('integrity:s.integrity||null') && cl.includes('out.integrity=ch.integrity') && cl.includes('igConfirmChapter(state, cn)') && (cl.match(/igSyncFromChapters\(state\)/g) || []).length >= 3);
});
console.log('v14_11_4 integrity: ' + pass + ' PASS (mock)');
})().catch(e => { console.error('FAIL', e && e.stack || e); process.exit(1); });
