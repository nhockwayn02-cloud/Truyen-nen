// V14.9.12 — Regression Test Runner V2. PASS / FAIL / SKIP / BLOCKED được phân loại chính xác; timeout riêng từng suite; báo cáo JSON + văn bản.
//  PASS    : đã chạy và đạt (exit 0).
//  FAIL    : đã chạy và không đạt (assertion/exit≠0) HOẶC vượt timeout (reason=TIMEOUT).
//  SKIP    : suite TUỲ CHỌN (E2E) không chạy vì thiếu Playwright/Chromium/python.
//  BLOCKED : suite BẮT BUỘC không thể chạy vì thiếu môi trường/dependency (KHÔNG phải FAIL).
// Không nuốt lỗi: nếu môi trường ĐỦ mà suite lỗi → FAIL, kể cả lỗi là "No module named playwright" phát sinh bên trong test (môi trường đã được dò từ trước, không đoán bằng regex trên output).
const { spawn, spawnSync } = require('child_process'), fs = require('fs'), os = require('os'), path = require('path');

function detectEnvironment(run) {
  run = run || ((cmd, args) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 30000 }));
  const env = { node: process.version, platform: process.platform + '-' + process.arch, python: null, playwright: false, chromium: false, nodePlaywright: false, nodeChromium: false, missing: [], howToInstall: [] };
  /* V14.11.1: Playwright cho test JavaScript (require('playwright')) dò RIÊNG với Playwright của Python. */
  try { const root = path.join(__dirname, '..', '..'); const pwPath = require.resolve('playwright', { paths: [root, process.cwd()] }); env.nodePlaywright = true; try { const exe = require(pwPath).chromium.executablePath(); env.nodeChromium = !!exe && fs.existsSync(exe); } catch (_) {} } catch (_) {}
  if (!env.nodePlaywright) { env.missing.push('node-playwright'); env.howToInstall.push('npm install (playwright nằm trong devDependencies) && npx playwright install chromium'); } else if (!env.nodeChromium) { env.missing.push('node-playwright-chromium'); env.howToInstall.push('npx playwright install chromium'); }
  const py = run('python3', ['--version']);
  if (py.error || py.status !== 0) { env.missing.push('python3'); env.howToInstall.push('Cài Python 3 (https://www.python.org/downloads/).'); return env; }
  env.python = String((py.stdout || '') + (py.stderr || '')).trim();
  const pw = run('python3', ['-c', 'import playwright.sync_api']);
  if (pw.status !== 0) { env.missing.push('python-playwright'); env.howToInstall.push('pip install playwright && python3 -m playwright install chromium'); return env; }
  env.playwright = true;
  const ex = run('python3', ['-c', 'from playwright.sync_api import sync_playwright\nwith sync_playwright() as p:\n    print(p.chromium.executable_path)']);
  const exe = String(ex.stdout || '').trim().split('\n').pop();
  env.chromium = ex.status === 0 && !!exe && fs.existsSync(exe);
  if (!env.chromium) { env.missing.push('playwright-chromium'); env.howToInstall.push('python3 -m playwright install chromium'); }
  return env;
}

function runOne(suite, o) {
  return new Promise(resolve => {
    const t0 = Date.now(); let out = '', done = false, timedOut = false;
    const child = spawn(suite.cmd, suite.args, { cwd: o.cwd, env: Object.assign({}, process.env, suite.env || {}), detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    const cap = d => { out += d; if (out.length > 400000) out = out.slice(-300000); };
    child.stdout.on('data', cap); child.stderr.on('data', cap);
    const killTree = () => { try { process.platform === 'win32' ? child.kill('SIGKILL') : process.kill(-child.pid, 'SIGKILL'); } catch (_) { try { child.kill('SIGKILL'); } catch (_) {} } };
    const timer = setTimeout(() => { timedOut = true; killTree(); }, suite.timeoutMs);
    const fin = (code, err) => { if (done) return; done = true; clearTimeout(timer); resolve({ code, err, out, ms: Date.now() - t0, timedOut }); };
    child.on('error', e => fin(null, e)); child.on('close', code => fin(code, null));
  });
}

/* suites: [{name, cmd, args(đường dẫn tuyệt đối), env, kind:'node'|'e2e', optional, timeoutMs}] */
async function runSuites(suites, opts) {
  opts = opts || {}; const env = opts.environment || detectEnvironment(), log = opts.log || (() => {}), results = [], t0 = Date.now();
  const e2eOk = env.python && env.playwright && env.chromium;
  const nodeE2eOk = env.nodePlaywright !== false && env.nodeChromium !== false;   // V14.11.1: undefined (môi trường giả trong test cũ) = coi là đủ
  for (const s of suites) {
    const base = { name: s.name, group: s.group, kind: s.kind || 'node', optional: !!s.optional };
    const needsPy = s.cmd === 'python3', needsPw = s.kind === 'e2e' && needsPy, needsNodePw = s.kind === 'e2e' && !needsPy;
    if (s.skipReason) { const r0 = Object.assign(base, { status: 'SKIP', reason: s.skipReason, ms: 0 }); results.push(r0); log(`SKIP    ${s.name}  (${s.skipReason})`); continue; }   // V14.10.0: bỏ qua CÓ CHỦ ĐÍCH (--skip-e2e) luôn hiện là SKIP, không bao giờ PASS
    let blockedWhy = null;
    if (needsPy && !env.python) blockedWhy = 'thiếu python3'; else if (needsPw && !e2eOk) blockedWhy = 'thiếu ' + (env.missing.filter(x => !/^node-/.test(x)).join(', ') || 'Playwright/Chromium');
    else if (needsNodePw && !nodeE2eOk) blockedWhy = 'thiếu ' + (env.missing.filter(x => /^node-/.test(x)).join(', ') || 'playwright (node)');
    if (blockedWhy) {
      const status = s.optional && !opts.requireE2E ? 'SKIP' : 'BLOCKED'; const r = Object.assign(base, { status, reason: blockedWhy, ms: 0 }); results.push(r); log(`${status.padEnd(7)} ${s.name}  (${blockedWhy})`); continue;
    }
    log(`RUN     ${s.name}`);
    const r = await runOne(Object.assign({ timeoutMs: 180000 }, s), { cwd: opts.cwd || process.cwd() });
    let status, reason = '';
    if (r.timedOut) { status = 'TIMEOUT'; reason = 'TIMEOUT sau ' + Math.round((s.timeoutMs || 180000) / 1000) + 's (tiến trình đã bị kết thúc)'; }
    else if (r.err) { status = needsPy || true ? 'BLOCKED' : 'FAIL'; reason = 'không khởi chạy được tiến trình: ' + (r.err.code || r.err.message); }
    else if (r.code === 0) status = 'PASS'; else { status = 'FAIL'; reason = 'exit ' + r.code; }
    const lines = r.out.trim().split('\n'); const last = lines.filter(l => /PASS|FAIL|completed/.test(l)).pop() || '';
    const res = Object.assign(base, { status, reason, ms: r.ms, summary: last.trim().slice(0, 120) });
    if (status === 'FAIL' || status === 'TIMEOUT') res.tail = lines.filter(l => /FAIL|Error|AssertionError|TIMEOUT/.test(l)).slice(0, 12).join('\n').slice(0, 3000) || lines.slice(-12).join('\n').slice(0, 3000);
    results.push(res); log(`${status.padEnd(7)} ${s.name}  ${reason || res.summary}  (${(r.ms / 1000).toFixed(1)}s)`);
    if ((status === 'FAIL' || status === 'TIMEOUT') && res.tail) log(res.tail.split('\n').slice(0, 6).join('\n'));
  }
  const count = k => results.filter(r => r.status === k).length;
  return { runId: new Date().toISOString(), startedAt: new Date(t0).toISOString(), durationMs: Date.now() - t0, environment: env, total: results.length, PASS: count('PASS'), FAIL: count('FAIL'), SKIP: count('SKIP'), BLOCKED: count('BLOCKED'), TIMEOUT: count('TIMEOUT'), byGroup: byGroup(results), results };
}

/* V14.10.0: thống kê theo nhóm (spec.group do run-all gán; thiếu ⇒ "Unit"). */
function byGroup(results) { const g = {}; results.forEach(x => { const k = x.group || 'Unit'; g[k] = g[k] || { PASS: 0, FAIL: 0, SKIP: 0, BLOCKED: 0, TIMEOUT: 0 }; g[k][x.status] = (g[k][x.status] || 0) + 1; }); return g; }
function summaryText(rep) {
  const L = []; const lst = k => rep.results.filter(r => r.status === k);
  L.push('PASS: ' + rep.PASS, 'FAIL: ' + rep.FAIL, 'SKIP: ' + rep.SKIP, 'BLOCKED: ' + rep.BLOCKED, 'TIMEOUT: ' + (rep.TIMEOUT || 0), '', 'Tổng số suite: ' + rep.total, 'Thời gian: ' + (rep.durationMs / 1000).toFixed(1) + 's',
    'Môi trường: ' + rep.environment.platform + ' · python=' + (rep.environment.python || 'KHÔNG CÓ') + ' · playwright=' + rep.environment.playwright + ' · chromium=' + rep.environment.chromium, 'Node version: ' + rep.environment.node,
    'Dependency thiếu: ' + (rep.environment.missing.length ? rep.environment.missing.join(', ') : '(không)'));
  if (rep.environment.howToInstall.length) L.push('Cách cài để chạy lại: ' + rep.environment.howToInstall.join(' ; '));
  if (rep.byGroup) { L.push('Theo nhóm:'); Object.keys(rep.byGroup).sort().forEach(k => { const v = rep.byGroup[k]; L.push('  ' + k.padEnd(14) + ' PASS ' + v.PASS + ' · FAIL ' + v.FAIL + ' · SKIP ' + v.SKIP + ' · BLOCKED ' + v.BLOCKED); }); }
  L.push('Các suite thất bại: ' + (lst('FAIL').length ? '' : '(không)')); lst('FAIL').forEach(r => L.push('  - ' + r.name + ' — ' + r.reason));
  L.push('Các suite TIMEOUT (đã bị kết thúc, KHÔNG tính PASS): ' + (lst('TIMEOUT').length ? '' : '(không)')); lst('TIMEOUT').forEach(r => L.push('  - ' + r.name + ' — ' + r.reason));
  L.push('Các suite bị chặn: ' + (lst('BLOCKED').length ? '' : '(không)')); lst('BLOCKED').forEach(r => L.push('  - ' + r.name + ' — ' + r.reason));
  L.push('Các suite được bỏ qua: ' + (lst('SKIP').length ? '' : '(không)')); lst('SKIP').forEach(r => L.push('  - ' + r.name + ' — ' + r.reason));
  L.push('');
  if (rep.FAIL || rep.TIMEOUT) L.push('KẾT QUẢ: CÓ FAIL/TIMEOUT (FAIL ' + rep.FAIL + ', TIMEOUT ' + (rep.TIMEOUT || 0) + ').');
  else if (rep.SKIP || rep.BLOCKED) L.push('KẾT QUẢ: KHÔNG PHẢI 100% PASS — ' + rep.PASS + '/' + rep.total + ' PASS, còn ' + rep.SKIP + ' SKIP và ' + rep.BLOCKED + ' BLOCKED (chưa được kiểm chứng).');
  else L.push('KẾT QUẢ: ' + rep.PASS + '/' + rep.total + ' suite PASS, không FAIL/TIMEOUT/SKIP/BLOCKED (trong phạm vi các suite này; chúng đều là mock/cục bộ trừ khi ghi khác).');
  return L.join('\n');
}
function writeReports(rep, dir) { fs.mkdirSync(dir, { recursive: true }); const stamp = rep.startedAt.replace(/[:.]/g, '-'); const j = path.join(dir, 'run-' + stamp + '.json'), t = path.join(dir, 'run-' + stamp + '.txt'); fs.writeFileSync(j, JSON.stringify(rep, null, 2)); fs.writeFileSync(t, summaryText(rep)); fs.writeFileSync(path.join(dir, 'last-run.json'), JSON.stringify(rep, null, 2)); return { json: j, txt: t }; }
/* V14.11.1: phân loại suite theo NỘI DUNG file (không chỉ tên/loại lệnh): 'e2e' nếu chạy bằng python3, hoặc file JS nạp Playwright / có thẻ `@suite e2e`; thẻ `@suite unit` ép về unit. */
function classifySuite(cmd, absArgs) {
  if (cmd === 'python3') return { kind: 'e2e', runtime: 'python-playwright' };
  const f = (absArgs || []).find(a => /\.js$/.test(String(a)));
  let src = ''; try { src = f ? fs.readFileSync(f, 'utf8') : ''; } catch (_) {}
  const tag = /@suite\s+(e2e|unit)/.exec(src.slice(0, 600));
  if (tag) return tag[1] === 'e2e' ? { kind: 'e2e', runtime: 'node-playwright' } : { kind: 'node', runtime: 'node' };
  if (/require\(\s*['"]playwright(?:\/[^'"]*)?['"]\s*\)|from\s+['"]playwright['"]|import\(\s*['"]playwright/.test(src)) return { kind: 'e2e', runtime: 'node-playwright' };
  return { kind: 'node', runtime: 'node' };
}
module.exports = { detectEnvironment, runSuites, summaryText, writeReports, classifySuite };
