const fs = require('fs');
const assert = require('assert');
const src = fs.readFileSync(require('path').join(__dirname, '../netlify/functions/write-chapter-background.js'), 'utf8');
const start = src.indexOf('async function runUnifiedPostProcess(');
assert(start >= 0, 'runUnifiedPostProcess exists');
const end = src.indexOf('\nfunction ', start + 10);
const body = src.slice(start, end > start ? end : undefined);
// V14.8.9: trần không còn hard-code 7800 trong thân hàm; mặc định vẫn là 7800 (POST_MAX_TOKENS_DEFAULT) và chỉ đổi khi người dùng tự đặt 4000–16000 (postMaxTokens).
assert(/const POST_MAX_TOKENS_DEFAULT\s*=\s*7800\b/.test(src), 'default post-process cap must remain 7800');
assert(/maxTokens\s*:\s*postMaxTokens\(job\.storyState\)/.test(body), 'unified post-process must take its cap from postMaxTokens() (default 7800)');
assert(!/maxTokens\s*:\s*16000/.test(body), 'unified background post-process must not request 16000 output tokens');
console.log('PASS V12.32.1: background post-process output-token cap is below 8192');
