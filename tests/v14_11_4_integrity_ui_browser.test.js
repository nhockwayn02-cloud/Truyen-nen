// @suite e2e
/* V14.11.4 — Trình duyệt thật (Chromium, iPhone giả lập): panel Toàn vẹn truyện hiển thị/chấp nhận/từ chối/khóa/sửa/đặt điểm kết thật,
   lưu & nạp lại sau reload (IndexedDB), truyện cũ không có state.integrity vẫn mở được, không lỗi JS, không tràn ngang. Mock dữ liệu, không gọi model. */
const { chromium, devices } = require('playwright'); const path = require('path');
const res = []; const ok = (n, c, d) => { res.push({ n, pass: !!c }); console.log((c ? 'PASS ' : 'FAIL ') + n + (c ? '' : ' - ' + (d || ''))); };
(async () => {
  const b = await chromium.launch(), ctx = await b.newContext(Object.assign({}, devices['iPhone 13'])); await ctx.addInitScript('window.__XTA_TEST__=true'); const p = await ctx.newPage(); const errs = []; p.on('pageerror', e => errs.push(String(e && e.message || e)));
  await p.goto('file://' + path.join(__dirname, '../index.html')); await p.waitForTimeout(1500);
  ok('0 nạp trang sạch, không lỗi JS; có mục Toàn vẹn truyện + lõi ig* dùng chung', errs.length === 0 && await p.evaluate(() => !!document.getElementById('integrityCenter') && document.getElementById('integrityCenter').innerHTML.length > 50 && typeof __XTA__.ig.igSummary === 'function'), errs.join(' | '));
  ok('0b truyện cũ (không state.integrity): panel mở được, không tạo dữ liệu thừa', await p.evaluate(() => __xta.state.integrity === undefined || __xta.state.integrity === null));
  await p.evaluate(() => { const s = __xta.state; s.chapters = [{ number: 1, title: 'c1', text: 'Lan tháo khẩu trang.', wordCount: 4, status: 'COMPLETE' }];
    s.integrity = { schema: 1, settings: { enabled: true }, events: [{ eventId: 'E1-S1', chapterId: 1, status: 'established', location: 'Kho', participants: ['Lan'], eventDescription: 'Lan vào kho' }, { eventId: 'O1-2', chapterId: 1, status: 'planned', eventDescription: 'Hà bị bắt' }],
      items: { 'khau trang@lan': { itemId: 'I1', name: 'khẩu trang', owner: '', holder: 'Lan', status: 'removed', lastChangedAt: { chapter: 1, scene: 'S1' } } }, injuries: { Lan: { name: 'Lan', desc: 'Lan bị gãy chân', severity: 'severe', chapter: 1, healed: false } }, characters: {}, secrets: [], applied: {}, snapshots: {},
      warnings: [{ id: 'Wt1', sev: 'P1', cls: 'item_repeat', msg: 'tháo lại khẩu trang khi đã tháo', evidence: 'Lan tháo khẩu trang lần nữa.', chapter: 1, scene: 'S3', status: 'open', itemKey: 'khau trang@lan' }, { id: 'Wt2', sev: 'P0', cls: 'dead_acts', msg: 'Minh đã chết nhưng nói', chapter: 1, scene: 'S2', status: 'open' }] };
    window.__integrityUI.render(); });
  await p.click('#integritySection .section-head'); if (!(await p.isVisible('#integrityCenter'))) await p.click('#integritySection .section-head');
  await p.evaluate(() => document.getElementById('integrityCenter').scrollIntoView());
  ok('1 tổng quan hiển thị số cảnh báo mở', await p.evaluate(() => /Cảnh báo \(2\)/.test(document.getElementById('integrityCenter').innerText)));
  await p.click('#integrityCenter [data-ig="tab"][data-v="warnings"]');
  ok('2 tab Cảnh báo: thấy câu gây lỗi, cảnh/chương, mức P0/P1', await p.evaluate(() => { const t = document.getElementById('integrityCenter').innerText; return /Lan tháo khẩu trang lần nữa/.test(t) && /S3/.test(t) && /P0/.test(t) && /P1/.test(t); }));
  await p.click('#integrityCenter [data-ig="w-dismiss"][data-id="Wt1"]');
  ok('3 bấm Từ chối: cảnh báo đổi trạng thái thật trong dữ liệu', await p.evaluate(() => __xta.state.integrity.warnings.find(w => w.id === 'Wt1').status === 'dismissed'));
  await p.click('#integrityCenter [data-ig="w-accept"][data-id="Wt2"]'); ok('3b bấm Chấp nhận ghi nhận lỗi, KHÔNG tự sửa Canon', await p.evaluate(() => __xta.state.integrity.warnings.find(w => w.id === 'Wt2').status === 'accepted' && __xta.state.integrity.items['khau trang@lan'].status === 'removed'));
  await p.click('#integrityCenter [data-ig="tab"][data-v="resource"]');
  await p.click('#integrityCenter [data-ig="i-lock"][data-id="khau trang@lan"]'); ok('4 bấm KHÓA vật dụng: locked thật; sửa tay bị từ chối khi khóa', await p.evaluate(() => { const it = __xta.state.integrity.items['khau trang@lan']; return it.locked === true && __XTA__.ig.igEditItem(__xta.state, 'khau trang@lan', { status: 'equipped' }) === false && it.status === 'removed'; }));
  await p.click('#integrityCenter [data-ig="i-lock"][data-id="khau trang@lan"]'); await p.selectOption('#integrityCenter select[data-ig-st="khau trang@lan"]', 'equipped');
  ok('4b mở khóa rồi sửa tay qua UI: trạng thái đổi + đánh dấu tác giả xác nhận', await p.evaluate(() => { const it = __xta.state.integrity.items['khau trang@lan']; return it.status === 'equipped' && it.confirmed === true; }));
  await p.click('#integrityCenter [data-ig="tab"][data-v="canon"]'); ok('5 tab Sự kiện Canon: sự kiện dự kiến ghi rõ CHƯA là Canon', await p.evaluate(() => /CHƯA là Canon/.test(document.getElementById('integrityCenter').innerText) && /đã diễn ra/.test(document.getElementById('integrityCenter').innerText)));
  await p.click('#integrityCenter [data-ig="tab"][data-v="ending"]'); await p.fill('#igEv', 'Lan ký vào biên bản giả'); await p.selectOption('#igMode', 'hard'); await p.click('#integrityCenter [data-ig="end-save"]');
  ok('6 lưu điểm kết cứng qua UI: chính sách hiệu lực ở lõi', await p.evaluate(() => { const pol = __XTA__.ig.igEndingPolicy(__xta.state, []); return pol.mode === 'hard' && /Lan ký/.test(pol.requiredFinalEvent); }));
  await p.click('#integrityCenter [data-ig="tab"][data-v="rules"]'); await p.fill('#igSec', 'Hà giấu xác ở kho | Hà | Lan'); await p.fill('#igTr', 'Hà Nội | Sài Gòn | 20'); await p.click('#integrityCenter [data-ig="rules-save"]');
  ok('7 lưu quy tắc bí mật/di chuyển', await p.evaluate(() => { const g = __xta.state.integrity; return g.secrets.some(s => s.unknownTo[0] === 'Lan') && g.settings.travelRules[0].minHours === 20; }));
  const ov = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth); ok('8 iPhone: không tràn ngang trang', ov <= 2, 'tràn ' + ov);
  await p.evaluate(() => __xta.persistNow ? __xta.persistNow() : __xta.persist()); await p.waitForTimeout(900); await p.reload(); await p.waitForTimeout(1800);
  ok('9 reload: sổ integrity (vật dụng đã sửa, điểm kết, quy tắc, cảnh báo đã xử lý) còn nguyên', await p.evaluate(() => { const g = __xta.state.integrity; return !!g && g.items['khau trang@lan'] && g.items['khau trang@lan'].status === 'equipped' && g.settings.endingPolicy && g.settings.endingPolicy.hardEnding === true && g.warnings.find(w => w.id === 'Wt1').status === 'dismissed' && g.events.length === 2; }));
  const mig = await p.evaluate(() => { const X = __xta; const rec = X.serializeStoryRecord(X.state); const full = JSON.parse(JSON.stringify(rec)); function strip(o) { if (o && typeof o === 'object') { delete o.integrity; Object.values(o).forEach(strip); } return o; } const legacy = strip(JSON.parse(JSON.stringify(rec))); const h1 = X.hydrateFromRecord(legacy), h2 = X.hydrateFromRecord(full); return { legacyOk: !!h1, legacyHasIg: !!(h1 && h1.integrity), chaptersKept: h1 && (h1.chapters || []).length === X.state.chapters.length, restored: !!(h2 && h2.integrity && h2.integrity.items && h2.integrity.items['khau trang@lan'] && h2.integrity.items['khau trang@lan'].status === 'equipped' && h2.integrity.settings.endingPolicy.hardEnding) }; });
  ok('9b migration V14.11.3 -> V14.11.4: bản ghi KHÔNG có integrity hydrate được, không mất chương, không bịa dữ liệu; bản có integrity sao lưu/nạp lại nguyên vẹn', mig.legacyOk && !mig.legacyHasIg && mig.chaptersKept && mig.restored, JSON.stringify(mig));
  ok('10 không lỗi JS suốt phiên', errs.length === 0, errs.join(' | '));
  await b.close(); const f = res.filter(r => !r.pass).length; console.log('v14_11_4 integrity ui: ' + (res.length - f) + ' PASS, ' + f + ' FAIL (Chromium thật, dữ liệu mock)'); process.exit(f ? 1 : 0);
})().catch(e => { console.error('FAIL', e && e.stack || e); process.exit(1); });
