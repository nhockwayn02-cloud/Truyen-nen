// V14.8.1 Strict Completion: COMPLETE / INCOMPLETE / PAUSED / FAILED; chỉ COMPLETE mới vào Canon.
const fs = require('fs'), path = require('path'), assert = require('assert'), vm = require('vm');
const root = path.join(__dirname, '..');
const ctx = vm.createContext({ console }); vm.runInContext(fs.readFileSync(path.join(root, 'shared', 'core.js'), 'utf8'), ctx);
const D = ctx.decideChapterCompletion, P = ctx.canPromoteToCanon;
let pass = 0; function t(n, f) { try { f(); pass++; console.log('PASS', n); } catch (e) { console.error('FAIL', n, '-', e.message); process.exitCode = 1; } }
const ok = { wordCount: 4600, minAccept: 4500, stats: { scenes: 4, plannedScenes: 4, outlineMissing: [] } };
t('đủ từ, đủ scene, đủ sự kiện -> COMPLETE', () => { const r = D(ok); assert.strictEqual(r.state, 'COMPLETE'); assert(P(r)); });
t('model trả 70% mục tiêu -> INCOMPLETE, không vào Canon', () => { const r = D(Object.assign({}, ok, { wordCount: 3150 })); assert.strictEqual(r.state, 'INCOMPLETE'); assert(!P(r)); assert(r.resumable); });
t('thiếu scene -> INCOMPLETE', () => assert.strictEqual(D(Object.assign({}, ok, { stats: { scenes: 3, plannedScenes: 4, outlineMissing: [] } })).state, 'INCOMPLETE'));
t('đủ chữ nhưng thiếu sự kiện Outline -> INCOMPLETE', () => { const r = D(Object.assign({}, ok, { stats: { scenes: 4, plannedScenes: 4, outlineMissing: ['Nữ chính nhận thư'] } })); assert.strictEqual(r.state, 'INCOMPLETE'); assert(/sự kiện/.test(r.reasons.join())); });
t('hết thời gian job khi còn thiếu -> PAUSED (viết tiếp được)', () => { const r = D(Object.assign({}, ok, { wordCount: 2417, timedOut: true })); assert.strictEqual(r.state, 'PAUSED'); assert(r.resumable && !P(r)); });
t('timedOut trong stats cũng tính PAUSED', () => assert.strictEqual(D({ wordCount: 2000, minAccept: 4500, stats: { timedOut: true } }).state, 'PAUSED'));
t('hết giờ nhưng đã đủ mọi thứ -> vẫn COMPLETE (không phạt oan)', () => assert.strictEqual(D(Object.assign({}, ok, { timedOut: true })).state, 'COMPLETE'));
t('văn bản bị cắt cụt -> không COMPLETE', () => assert.notStrictEqual(D(Object.assign({}, ok, { truncated: true })).state, 'COMPLETE'));
t('bị từ chối/lỗi/không có văn bản -> FAILED', () => { assert.strictEqual(D({ rejected: true, reason: 'PLAN_REJECTED' }).state, 'FAILED'); assert.strictEqual(D({ wordCount: 0, minAccept: 100 }).state, 'FAILED'); assert.strictEqual(D({ failed: true, wordCount: 5000, minAccept: 100 }).state, 'FAILED'); });
t('không có đầu vào -> không bao giờ COMPLETE', () => assert.notStrictEqual(D().state, 'COMPLETE'));
t('canPromoteToCanon từ chối mọi trạng thái khác và giá trị rác', () => { ['INCOMPLETE', 'PAUSED', 'FAILED'].forEach(s => assert(!P({ state: s, canonEligible: true }))); assert(!P(null)); assert(!P({ state: 'COMPLETE' })); });
const client = fs.readFileSync(path.join(root, 'app', 'client.js'), 'utf8');
t('client nối cổng completion trước nhánh lưu Canon', () => { const a = client.indexOf('decideChapterCompletion({ wordCount'), b = client.indexOf('if(!gate.approved || notComplete)'); assert(a > 0 && b > a); });
t('chương chưa hoàn tất không thuộc isAcceptedStoryChapter (không chạy Memory/Canon)', () => { const f = new Function(client.slice(client.indexOf('function isActiveStoryChapter'), client.indexOf('function acceptedStoryChapters')) + '; return isAcceptedStoryChapter;')(); ['INCOMPLETE', 'PAUSED', 'FAILED'].forEach(s => assert(!f({ status: s, text: 'x' }), s)); assert(f({ status: 'SYNCED', text: 'x' })); });
t('giá trị cảnh nóng của người dùng vẫn giữ (2000 / 4000)', () => { const core = fs.readFileSync(path.join(root, 'shared', 'core.js'), 'utf8'); assert(/sc\.targetWords = Math\.max\(Number\(sc\.targetWords\) \|\| 0, 2000\)/.test(core)); });
console.log(pass + ' PASS');
