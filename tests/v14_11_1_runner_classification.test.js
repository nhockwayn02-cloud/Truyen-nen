'use strict';
/* @suite unit */
/* V14.11.1 — P0 Test runner: phân loại unit/e2e theo NỘI DUNG, --skip-e2e bỏ cả Playwright JS, TIMEOUT riêng, dependency Playwright khai báo. */
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), cp = require('child_process');
const R = require('./lib/runner'); const root = path.join(__dirname, '..');
let n = 0; async function t(name, f) { await f(); n++; console.log('PASS ' + name); }
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xt_cls_')); const w = (f, c) => { const p = path.join(tmp, f); fs.writeFileSync(p, c); return p; };
(async () => {
  await t('1 JS nạp playwright = e2e; python3 = e2e; unit thường = node', () => {
    assert.strictEqual(R.classifySuite(process.execPath, [w('a.js', "const { chromium } = require('playwright');")]).kind, 'e2e');
    assert.strictEqual(R.classifySuite(process.execPath, [w('b.js', 'const { chromium, devices } = require("playwright")')]).runtime, 'node-playwright');
    assert.strictEqual(R.classifySuite('python3', ['x.py']).kind, 'e2e');
    assert.strictEqual(R.classifySuite(process.execPath, [w('c.js', "const a = require('assert');")]).kind, 'node');
  });
  await t('2 thẻ @suite ghi đè (không phụ thuộc tên file)', () => {
    assert.strictEqual(R.classifySuite(process.execPath, [w('zzz.js', "// @suite e2e\nconsole.log(1)")]).kind, 'e2e');
    assert.strictEqual(R.classifySuite(process.execPath, [w('e2e_name.js', "// @suite unit\nrequire('assert')")]).kind, 'node');
  });
  await t('3 mọi suite JS thật sự dùng Playwright trong tests/ đều được phân loại e2e; không còn suite unit nào nạp playwright', () => {
    const files = fs.readdirSync(__dirname).filter(f => /\.test\.js$/.test(f)); let pw = 0;
    files.forEach(f => { const src = fs.readFileSync(path.join(__dirname, f), 'utf8'); const tag = /@suite\s+(e2e|unit)/.exec(src.slice(0, 600)); const uses = tag ? tag[1] === 'e2e' : /require\(\s*['"]playwright/.test(src); const k = R.classifySuite(process.execPath, [path.join(__dirname, f)]).kind; if (uses) { pw++; assert.strictEqual(k, 'e2e', f); } else assert.strictEqual(k, 'node', f + ' không dùng playwright nhưng bị xếp e2e'); });
    assert.ok(pw >= 3, 'cần thấy các test Playwright JS, thấy ' + pw);
  });
  await t('4 package.json khai báo playwright (devDependencies) + 4 lệnh test độc lập', () => {
    const j = require('../package.json'); assert.ok(j.devDependencies && j.devDependencies.playwright, 'thiếu devDependencies.playwright');
    ['test', 'test:unit', 'test:e2e', 'test:all'].forEach(k => assert.ok(j.scripts[k], k)); assert.ok(/--skip-e2e/.test(j.scripts['test:unit'])); assert.ok(/--only-e2e/.test(j.scripts['test:e2e'])); assert.ok(!/--skip-e2e|--only-e2e/.test(j.scripts['test:all']));
  });
  await t('5 thiếu Playwright (node) → SKIP/BLOCKED chứ không FAIL "Cannot find module"; có --require-e2e → BLOCKED; không tính PASS', async () => {
    const env = { node: process.version, platform: 'x', python: 'Python 3', playwright: true, chromium: true, nodePlaywright: false, nodeChromium: false, missing: ['node-playwright'], howToInstall: ['npm install'] };
    const s = [{ name: 'js-e2e', cmd: process.execPath, args: [w('d.js', "require('playwright')")], kind: 'e2e', optional: true }];
    const a = await R.runSuites(s, { environment: env }), b = await R.runSuites(s, { environment: env, requireE2E: true });
    assert.strictEqual(a.results[0].status, 'SKIP'); assert.strictEqual(b.results[0].status, 'BLOCKED'); assert.strictEqual(a.PASS + b.PASS, 0); assert.ok(/node-playwright/.test(a.results[0].reason));
  });
  await t('6 TIMEOUT là trạng thái riêng, runner không treo, suite độc lập kế tiếp vẫn chạy, tổng kết tách TIMEOUT', async () => {
    const env = { node: process.version, platform: 'x', python: 'Python 3', playwright: true, chromium: true, missing: [], howToInstall: [] }; const t0 = Date.now();
    const r = await R.runSuites([{ name: 'hang', cmd: process.execPath, args: [w('h.js', 'setInterval(()=>{},1000)')], timeoutMs: 600 }, { name: 'ok', cmd: process.execPath, args: [w('o.js', "console.log('PASS')")] }], { environment: env });
    assert.deepStrictEqual(r.results.map(x => x.status), ['TIMEOUT', 'PASS']); assert.ok(Date.now() - t0 < 8000); assert.strictEqual(r.TIMEOUT, 1);
    const txt = R.summaryText(r); assert.ok(/TIMEOUT: 1/.test(txt) && /CÓ FAIL\/TIMEOUT/.test(txt));
  });
  await t('7 `run-all --plan`: --skip-e2e bỏ CẢ Python lẫn JS Playwright; --only-e2e chỉ giữ e2e; mặc định không bỏ gì', () => {
    const plan = a => JSON.parse(cp.spawnSync(process.execPath, [path.join(__dirname, 'run-all.js'), '--plan', '--json'].concat(a), { encoding: 'utf8', timeout: 20000 }).stdout);
    const all = plan([]), skip = plan(['--skip-e2e']), only = plan(['--only-e2e']), unit2 = plan(['--only-unit']);
    const e2e = all.filter(x => x.kind === 'e2e'); assert.ok(e2e.length >= 15, 'e2e thấy ' + e2e.length);
    assert.ok(all.every(x => !x.skipped), 'mặc định không bỏ suite nào');
    assert.ok(skip.filter(x => x.kind === 'e2e').every(x => x.skipped) && skip.filter(x => x.kind !== 'e2e').every(x => !x.skipped), '--skip-e2e: bỏ mọi e2e, giữ mọi unit');
    assert.ok(skip.some(x => x.kind === 'e2e' && /Tự dựng hồ sơ qua job nền|QA trình duyệt/.test(x.name) && x.skipped), 'phải bỏ cả suite JS Playwright (không chỉ Python)');
    assert.ok(only.length === e2e.length && only.every(x => x.kind === 'e2e')); assert.deepStrictEqual(unit2, skip);
  });
  fs.rmSync(tmp, { recursive: true, force: true }); console.log('v14_11_1 runner classification: ' + n + ' PASS (cục bộ)'); process.exit(0);
})().catch(e => { console.error('FAIL', e.stack || e.message); process.exit(1); });
