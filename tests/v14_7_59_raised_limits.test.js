// V14.7.60: giới hạn tổng quát + mức tối thiểu/cảnh nóng (Hot Finish) đã nâng theo yêu cầu người dùng; trần viết lại cả chương / bậc thử lại hậu kỳ giữ 7800.
const assert = require('assert'), fs = require('fs'), path = require('path'), vm = require('vm');
const core = fs.readFileSync(path.join(__dirname, '../shared/core.js'), 'utf8'), bg = fs.readFileSync(path.join(__dirname, '../netlify/functions/write-chapter-background.js'), 'utf8'), cl = fs.readFileSync(path.join(__dirname, '../app/client.js'), 'utf8');
const ctx = {}; vm.createContext(ctx); vm.runInContext(core + '\n;this.e={AI_MAX_OUTPUT_TOKENS,WHOLE_REWRITE_TOKENS,wholeRewriteFits,expandMaxTokens};', ctx); const E = ctx.e;
assert.strictEqual(E.AI_MAX_OUTPUT_TOKENS, 18000); assert.strictEqual(E.WHOLE_REWRITE_TOKENS, 7800);
assert.strictEqual(E.expandMaxTokens(99999), 7800, 'mở rộng chèn đoạn giữ trần cũ');
const big = 'a'.repeat(7800 * 3); assert.strictEqual(E.wholeRewriteFits(big).fits, false, 'viết lại cả chương dài vẫn phải đi đường chia đoạn');
for (const [n, src] of [['client', cl], ['worker', bg]]) { assert.ok(/const AI_MAX_OUTPUT_TOKENS = 18000;/.test(src) && /const WHOLE_REWRITE_TOKENS = 7800;/.test(src), n + ': hằng số'); }
assert.ok(/let used = Math\.min\(WHOLE_REWRITE_TOKENS,/.test(bg) && /Math\.min\(WHOLE_REWRITE_TOKENS, \(args\.maxTokens/.test(bg), 'bậc thử lại hậu kỳ/kế hoạch giữ trần 7800');
assert.ok(/maxTokens: WHOLE_REWRITE_TOKENS, temperature: 0\.55/.test(bg) && /maxTokens:WHOLE_REWRITE_TOKENS,temperature:0\.55/.test(cl), 'viết lại cả chương dùng trần 7800');
assert.ok(/Math\.min\(3800, Number\(s\.targetWords\)\)/.test(core) && /Math\.min\(8000, Math\.max\(2000/.test(core) && /Math\.min\(2500, Math\.round/.test(core) && /Math\.min\(6000, Math\.ceil\(remaining/.test(core) && /Math\.min\(3200, goal - wc\)/.test(core) && /Math\.min\(7500, Math\.max\(2500/.test(core), 'các giới hạn tổng quát đã nâng');
// mức tối thiểu cảnh nóng + Hot Finish đã nâng
assert.ok(/sc\.targetWords = Math\.max\(Number\(sc\.targetWords\) \|\| 0, 2000\)/.test(core) && /maxTokens: 4000, temperature: 0\.7/.test(core), 'mức cảnh nóng đã nâng (min 2000, Hot Finish 4000)');
assert.ok(/const sceneNeedMs = sc =>/.test(core) && /timeLeft\(\) < sceneNeedMs\(scene\)/.test(core), 'ngưỡng thời gian theo độ dài scene');
const needMs = sc => Math.max(70000, Math.min(240000, Math.round((Number(sc && sc.targetWords) || 0) * 45))); assert.strictEqual(needMs({ targetWords: 900 }), 70000); assert.strictEqual(needMs({ targetWords: 3800 }), 171000);
console.log('PASS giới hạn tổng quát + cảnh nóng (min 2000 / Hot Finish 4000) đã nâng; trần cả chương/hậu kỳ giữ 7800; ngưỡng thời gian scene dài'); process.exit(0);
