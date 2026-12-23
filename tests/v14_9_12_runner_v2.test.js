// V14.9.12 — kiểm Runner V2: PASS/FAIL/SKIP/BLOCKED, timeout + kill, không SKIP=PASS, không BLOCKED=FAIL, báo cáo JSON.
const R = require("./lib/runner"), fs = require("fs"), os = require("os"), path = require("path"), assert = require("assert");
let pass = 0, fail = 0; const t = async (n, f) => { try { await f(); pass++; console.log("PASS " + n); } catch (e) { fail++; console.log("FAIL " + n + " — " + e.message); } };
const node = process.execPath, js = c => ["-e", c];
const envNoPw = { node: process.version, platform: "x", python: "Python 3", playwright: false, chromium: false, missing: ["python-playwright"], howToInstall: ["pip install playwright && python3 -m playwright install chromium"] };
const envOk = Object.assign({}, envNoPw, { playwright: true, chromium: true, missing: [], howToInstall: [] });
(async () => {
  await t("1 PASS/FAIL được phân loại đúng, FAIL giữ exit code", async () => {
    const r = await R.runSuites([{ name: "ok", cmd: node, args: js("console.log('3 PASS')") }, { name: "bad", cmd: node, args: js("console.log('FAIL x');process.exit(3)") }], { environment: envOk });
    assert.deepStrictEqual([r.results[0].status, r.results[1].status], ["PASS", "FAIL"]); assert.strictEqual(r.results[1].reason, "exit 3");
  });
  await t("2 E2E tuỳ chọn thiếu Playwright = SKIP (không phải PASS), có hướng dẫn cài", async () => {
    const r = await R.runSuites([{ name: "e2e", cmd: "python3", args: ["-c", "print(1)"], kind: "e2e", optional: true }], { environment: envNoPw });
    assert.strictEqual(r.results[0].status, "SKIP"); assert.strictEqual(r.PASS, 0); assert.ok(R.summaryText(r).includes("playwright install chromium"));
    assert.ok(/KHÔNG PHẢI 100% PASS/.test(R.summaryText(r)), "không được báo 100% PASS khi còn SKIP");
  });
  await t("3 E2E BẮT BUỘC thiếu môi trường = BLOCKED (không phải FAIL), và --require-e2e biến tuỳ chọn thành BLOCKED", async () => {
    const r = await R.runSuites([{ name: "e2e-req", cmd: "python3", args: ["-c", "1"], kind: "e2e", optional: false }, { name: "e2e-opt", cmd: "python3", args: ["-c", "1"], kind: "e2e", optional: true }], { environment: envNoPw, requireE2E: true });
    assert.deepStrictEqual(r.results.map(x => x.status), ["BLOCKED", "BLOCKED"]); assert.strictEqual(r.FAIL, 0);
  });
  await t("4 lỗi thật vẫn là FAIL kể cả trong suite E2E khi môi trường đủ (không nuốt lỗi)", async () => {
    const r = await R.runSuites([{ name: "e2e-real", cmd: node, args: js("console.log('FAIL thật');process.exit(1)"), kind: "e2e", optional: true }], { environment: envOk });
    assert.strictEqual(r.results[0].status, "FAIL");
  });
  await t("5 timeout: tiến trình treo bị kill, ghi TIMEOUT, tách khỏi lỗi assertion", async () => {
    const t0 = Date.now();
    const r = await R.runSuites([{ name: "hang", cmd: node, args: js("setInterval(()=>{},1000)"), timeoutMs: 700 }], { environment: envOk });
    assert.strictEqual(r.results[0].status, "TIMEOUT"); /* V14.11.1: TIMEOUT là trạng thái riêng (không phải PASS, không lẫn FAIL) */ assert.strictEqual(r.TIMEOUT, 1); assert.strictEqual(r.PASS, 0); assert.ok(/TIMEOUT/.test(r.results[0].reason)); assert.ok(Date.now() - t0 < 8000);
  });
  await t("6 kill cả cây tiến trình con (cháu không sống sót)", async () => {
    if (process.platform === "win32") return;
    const marker = path.join(os.tmpdir(), "xt_child_" + process.pid);
    try { fs.unlinkSync(marker); } catch (_) {}
    const code = "const {spawn}=require('child_process');spawn(process.execPath,['-e',\"setTimeout(()=>require('fs').writeFileSync(process.argv[1],'alive'),2500)\",'" + marker.replace(/\\/g, "/") + "'],{stdio:'ignore'});setInterval(()=>{},1000)";
    await R.runSuites([{ name: "tree", cmd: node, args: js(code), timeoutMs: 600 }], { environment: envOk });
    await new Promise(r => setTimeout(r, 3200)); assert.ok(!fs.existsSync(marker), "tiến trình cháu vẫn chạy sau khi hết giờ");
  });
  await t("7 không khởi chạy được lệnh bắt buộc = BLOCKED (không phải FAIL)", async () => {
    const r = await R.runSuites([{ name: "nocmd", cmd: "/nonexistent/binary", args: [] }], { environment: envOk });
    assert.strictEqual(r.results[0].status, "BLOCKED");
  });
  await t("8 báo cáo JSON + text: đủ trường; mỗi lần chạy là mới (runId khác, không dùng lại kết quả cũ)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xrep_"));
    const a = await R.runSuites([{ name: "a", cmd: node, args: js("1") }], { environment: envOk }); await new Promise(r => setTimeout(r, 5));
    const b = await R.runSuites([{ name: "a", cmd: node, args: js("process.exit(2)") }], { environment: envOk });
    const f = R.writeReports(a, dir); const j = JSON.parse(fs.readFileSync(f.json, "utf8"));
    for (const k of ["PASS", "FAIL", "SKIP", "BLOCKED", "total", "durationMs", "environment", "results", "runId"]) assert.ok(k in j, k);
    assert.ok(j.environment.node && "missing" in j.environment); assert.notStrictEqual(a.runId, b.runId); assert.strictEqual(a.FAIL, 0); assert.strictEqual(b.FAIL, 1);
    assert.ok(/Các suite bị chặn/.test(fs.readFileSync(f.txt, "utf8")));
  });
  await t("9 detectEnvironment: thiếu python3 → ghi vào missing", async () => {
    const e = R.detectEnvironment(() => ({ error: new Error("ENOENT"), status: null }));
    assert.ok(e.missing.includes("python3")); assert.strictEqual(e.playwright, false);
  });
  console.log(`\n${pass} PASS, ${fail} FAIL (runner V2 — mock/cục bộ)`); process.exit(fail ? 1 : 0);
})();
