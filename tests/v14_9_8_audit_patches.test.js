// V14.9.8: vá lỗi từ audit V14.9.7 (B-1, W-1, R-4, R-1/R-2 phần tĩnh). CHỈ tĩnh/MOCK.
const fs = require('fs'), path = require('path'), assert = require('assert'), vm = require('vm');
const R = p => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
let pass = 0, fail = 0; const t = (n, f) => { try { f(); pass++; console.log('  ok  ' + n); } catch (e) { fail++; console.log('  FAIL ' + n + '\n     ' + e.message); } };
const core = R('shared/core.js'), cl = R('app/client.js'), wk = R('netlify/functions/write-chapter-background.js');
const ctx = {}; vm.createContext(ctx); vm.runInContext(core.match(/function countWords[^\n]*\n/)[0] + ';this.countWords=countWords;', ctx);
const cw = ctx.countWords;
t('1 W-1: gạch thoại / "…" đứng riêng không tính là từ', () => { assert.strictEqual(cw('— Anh đi đâu? — cô hỏi.'), 5); assert.strictEqual(cw('…'), 0); assert.strictEqual(cw('x—y'), 1); });
t('2 W-1: tiếng Việt thường, số, tiêu đề, dòng trống vẫn đếm đúng', () => { assert.strictEqual(cw('Chương 12: Đêm mưa\n\nAnh đứng đó.'), 7); assert.strictEqual(cw('  '), 0); assert.strictEqual(cw(null), 0); assert.strictEqual(cw('2026 năm'), 2); });
t('3 W-1: core, client, worker dùng cùng một countWords (đồng bộ)', () => { const re = /function countWords\(text\) \{[^\n]*\n/; assert.strictEqual(cl.match(re)[0], core.match(re)[0]); assert.strictEqual(wk.match(re)[0], core.match(re)[0]); });
t('4 B-1: netlify.toml chặn /plan_memory6.md', () => { assert.ok(/from = "\/plan_memory6\.md"\s+to = "\/404\.html"\s+status = 404/.test(R('netlify.toml'))); });
t('5 R-1: import giải nén file backup V10.2 (StoryMetaData + ChapterData)', () => { assert.ok(/parsed\.StoryMetaData && parsed\.ChapterData && !Array\.isArray\(parsed\.chapters\)[\s\S]{0,200}hydrateFromRecord\(parsed\)/.test(cl)); });
t('6 R-2: import không xoá apiKey bằng chuỗi rỗng, không đổi apiEndpoint đang dùng', () => { assert.ok(/k === "apiKey" && !String\(parsed\[k\] \|\| ""\)\.trim\(\)\) return/.test(cl)); assert.ok(/k === "apiEndpoint" && String\(state\.apiEndpoint/.test(cl)); });
t('7 R-4: không đọc .text của phần tử undefined khi chưa có chương', () => { assert.ok(!/state\.chapters\[state\.chapters\.length-1\]\.text, state\)/.test(cl)); });
console.log('\n' + pass + ' PASS, ' + fail + ' FAIL'); process.exit(fail ? 1 : 0);
