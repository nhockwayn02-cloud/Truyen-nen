// V14.10.0 P1-5 — Định tuyến model 18+ (NEVER/AUTO/ALWAYS/MATURE_ONLY): hàm dùng chung client↔worker, đường worker thật + mock AI, Resume.
// Mock/cục bộ: KHÔNG gọi model thật; chỉ kiểm tra MODEL ID nào được gửi ở từng request. Age gate (>=18) không bị đụng tới.
process.env.ALLOW_INSECURE_ENDPOINT = "1";
const assert = require("assert"), fs = require("fs"), path = require("path"), vm = require("vm"), D = require("../scripts/lib/pipeline-driver"), MM = require("../scripts/lib/mock-model");
let pass = 0, fail = 0; const run = async (n, f) => { try { await f(); pass++; console.log("PASS " + n); } catch (e) { fail++; console.log("FAIL " + n + " — " + (e.stack || e.message).split("\n").slice(0, 3).join(" | ")); } };
const read = (f) => fs.readFileSync(path.join(__dirname, "..", f), "utf8");
function load(src) { const a = src.indexOf("function decideSceneRoute"), pre = src.indexOf("const _NSFW_WEAK"), h = src.indexOf("function classifyHeat"); const core = read("shared/core.js"); /* dùng đúng khối chia sẻ có trong file nguồn */
  const i0 = src.indexOf("const NSFW_KEYWORDS"), i1 = src.indexOf("function textHasNsfwKeyword"), i2 = src.indexOf("function normalizeChapterMatureFocus"); assert.ok(i0 > 0 && a > 0 && pre > 0 && h > 0 && i2 > 0);
  const e = src.indexOf("}\n", a) + 2; const parts = [src.slice(i2, src.indexOf("}\n", i2) + 2), src.slice(i0, src.indexOf("function unfinishedHotSceneNote")), src.slice(i1, src.indexOf("}\n", i1) + 2), src.slice(pre, e)];
  return vm.runInNewContext(parts.join("\n") + ";({decideSceneRoute,classifyHeat})", {}); }
const S = (o) => Object.assign({ mature: true, chapterMatureFocus: "secondary", nsfwMode: "auto", modelNsfw: "NSFW" }, o);
const O = { model: "MAIN", usingNsfw: false }; const sc = (t) => ({ purpose: t, beats: [] });
(async () => {
  const impls = { "shared/core.js": load(read("shared/core.js")), "app/client.js": load(read("app/client.js")), "worker": load(read("netlify/functions/write-chapter-background.js")) };
  await run("1 ma trận chế độ (hàm dùng chung): NEVER→MAIN; ALWAYS/MATURE_ONLY→NSFW; AUTO theo tín hiệu; tắt Mature / focus none thắng mọi chế độ", () => {
    const R = impls["shared/core.js"].decideSceneRoute, hot = sc("Hai người làm tình trên giường"), calm = sc("Lan đọc hợp đồng");
    assert.strictEqual(R(hot, O, "", { state: S({ nsfwMode: "never" }) }).model, "MAIN"); assert.strictEqual(R(calm, O, "", { state: S({ nsfwMode: "always" }) }).model, "NSFW"); assert.strictEqual(R(calm, O, "", { state: S({ nsfwMode: "mature_only" }) }).model, "NSFW");
    assert.strictEqual(R(hot, O, "", { state: S() }).model, "NSFW"); assert.strictEqual(R(calm, O, "", { state: S() }).model, "MAIN");
    for (const m of ["always", "auto", "mature_only"]) { assert.strictEqual(R(hot, O, "", { state: S({ nsfwMode: m, mature: false }) }).model, "MAIN", m + " mature=off"); assert.strictEqual(R(hot, O, "", { state: S({ nsfwMode: m, chapterMatureFocus: "none" }) }).model, "MAIN", m + " focus=none"); }
    assert.strictEqual(R(calm, { model: "NSFW", usingNsfw: true }, "", { state: S({ nsfwMode: "auto" }) }).model, "NSFW", "đã ở model 18+ thì không tụt về MAIN"); });
  await run("2 AUTO không nhầm nghĩa thường/bóng thành cảnh 18+ (cao trào cốt truyện, bị đâm, kích thích tò mò, liếm vết thương…) nhưng vẫn nhận cảnh thật", () => {
    const R = impls["shared/core.js"].decideSceneRoute, auto = { state: S() };
    for (const t of ["Cao trào của vụ án đến khi thám tử lật bài", "Hắn bị đâm một nhát vào vai, máu chảy ròng", "Tin đồn kích thích sự tò mò của cả phố", "Con chó liếm vết thương ở chân", "Dục vọng quyền lực nuốt chửng ông ta", "Bà mẹ cho con bú giữa đêm"]) { const r = R(sc(t), O, "", auto); assert.strictEqual(r.nsfw, false, t + " → " + r.reason); }
    for (const t of ["Họ làm tình suốt đêm", "Cô cởi áo, hôn cổ anh trên giường", "Anh vuốt ve đôi môi cô, hơi thở gấp, đêm tân hôn"]) { const r = R(sc(t), O, "", auto); assert.strictEqual(r.nsfw, true, t + " → " + r.reason); }
    assert.ok(R(sc("Lan đọc hợp đồng"), O, "", auto).reason.length > 0, "luôn có lý do để ghi log"); });
  await run("3 client, worker và shared/core.js dùng CÙNG một quy tắc: kết quả giống hệt trên 5×6 tổ hợp; cả hai nơi gọi decideSceneRoute (không còn bản chép riêng)", () => {
    const texts = ["làm tình", "Lan đọc hợp đồng", "bị đâm một nhát", "cởi áo hôn cổ", "kích thích sự tò mò", ""], modes = ["never", "auto", "always", "mature_only", undefined];
    for (const t of texts) for (const m of modes) for (const nm of ["NSFW", ""]) { const st = S({ nsfwMode: m, modelNsfw: nm }); const outs = Object.values(impls).map((I) => JSON.stringify(I.decideSceneRoute(sc(t), O, "", { state: st }))); assert.strictEqual(new Set(outs).size, 1, t + "/" + m + "/" + nm + " " + outs.join(" ≠ ")); }
    const cl = read("app/client.js"), w = read("netlify/functions/write-chapter-background.js"); assert.ok((cl.match(/function adaptiveSceneRoute[^{]*\{\s*(?:\/\*[^*]*\*\/\s*)?return decideSceneRoute/g) || []).length >= 1); assert.ok(!/textHasNsfwKeyword\(text\) \? \{ model: state\.modelNsfw/.test(cl), "client còn bản chép cũ"); assert.ok(/const route = \(scene, o, tail\) => decideSceneRoute\(/.test(w), "worker chưa dùng hàm chung"); });
  await run("4 thiếu model 18+: ALWAYS/MATURE_ONLY không gọi nhầm — dùng model chính và GHI RÕ lý do + cờ missingNsfwModel", () => {
    const R = impls["shared/core.js"].decideSceneRoute; for (const m of ["always", "mature_only"]) { const r = R(sc("x"), O, "", { state: S({ nsfwMode: m, modelNsfw: "" }) }); assert.strictEqual(r.model, "MAIN"); assert.strictEqual(r.nsfw, false); assert.ok(r.missingNsfwModel && /model 18\+/.test(r.reason)); }
    assert.strictEqual(R(sc("x"), O, "", { state: S({ nsfwMode: "always", modelNsfw: "" }), nsfwModel: "CFG" }).model, "CFG", "cấu hình job (cfg.nsfwModel) được dùng khi state không giữ modelNsfw"); });

  /* ---- Worker thật + Mock AI: model ID thực sự gửi đi ---- */
  const m = await MM.create().start(); const base = (o) => Object.assign({ sceneContinuation: false, chapters: [], characters: [{ name: "Minh", tier: "supporting", firstAppearance: 1 }], locations: [], items: [], threads: [], mainCharProfile: { name: "Lan", age: 28 }, arcs: [], mature: true, chapterMatureFocus: "secondary", nsfwMode: "auto" }, o || {});
  const reset = () => { m.reqs.length = 0; m.behavior = null; m.reviewOk = true; m.usage = true; m.nScenes = 3; m.words = 1800; m.scenePurpose = null; m.chapter = 1; };
  const J = (id, st, over) => D.runJob(id, { endpoint: m.url, storyState: st, jobOver: Object.assign({ draftOnly: false }, over || {}) });
  const sceneModels = () => m.reqs.filter((r) => r.kind === "scene").reduce((a, r) => { a[r.sid] = a[r.sid] || new Set(); a[r.sid].add(r.model); return a; }, {});
  await run("5 worker: NEVER → mọi scene dùng MAIN; ALWAYS → mọi scene dùng NSFW (kể cả khi sửa/viết lại scene); telemetry ghi model THỰC SỰ dùng từng scene", async () => {
    reset(); let j = await J("r1", base({ nsfwMode: "never" })); for (const [k, v] of Object.entries(sceneModels())) assert.deepStrictEqual([...v], ["MAIN"], "scene " + k);
    reset(); j = await J("r2", base({ nsfwMode: "always" })); const sm = sceneModels(); assert.ok(Object.keys(sm).length >= 3); for (const [k, v] of Object.entries(sm)) assert.deepStrictEqual([...v], ["NSFW"], "scene " + k);
    const tel = (j.resultChapter.adaptiveStats || {}).sceneTelemetry || []; assert.ok(tel.length >= 3 && tel.every((t) => t.model === "NSFW" && t.nsfw === true && /ALWAYS/.test(t.routeReason)), JSON.stringify(tel.map((t) => [t.sceneId, t.model, t.routeReason]))); assert.ok(!JSON.stringify(tel).includes("k-test-not-real"), "không ghi API key vào log"); });
  await run("6 worker AUTO: chỉ scene có tín hiệu 18+ đi qua NSFW; scene thường và scene dùng nghĩa bóng ở lại MAIN", async () => {
    reset(); m.scenePurpose = (i) => (i === 1 ? "Hai người làm tình trên giường" : i === 2 ? "Hắn bị đâm một nhát, cao trào vụ án" : "Lan đọc hợp đồng"); const j = await J("r3", base()); const sm = sceneModels(); assert.deepStrictEqual([...sm["1"]], ["MAIN"]); assert.deepStrictEqual([...sm["2"]], ["NSFW"]);
    const tel = j.resultChapter.adaptiveStats.sceneTelemetry; assert.ok(/AUTO/.test(tel.find((t) => t.sceneId === "S2").routeReason)); assert.strictEqual(tel.find((t) => t.sceneId === "S1").model, "MAIN"); });
  await run("7 worker: thiếu model 18+ (job.modelNsfw rỗng) ở ALWAYS ⇒ không gọi model lạ; dùng MAIN; không hỏng chương", async () => {
    reset(); const j = await J("r4", base({ nsfwMode: "always" }), { modelNsfw: "" }); for (const v of Object.values(sceneModels())) assert.deepStrictEqual([...v], ["MAIN"]); assert.ok(!m.reqs.some((r) => !["MAIN"].includes(r.model)), JSON.stringify([...new Set(m.reqs.map((r) => r.model))]));
    const tel = j.resultChapter.adaptiveStats.sceneTelemetry; assert.ok(tel.every((t) => /chưa cấu hình model 18\+/.test(t.routeReason)), JSON.stringify(tel.map((t) => t.routeReason))); });
  await run("8 Resume giữ model: scene đã xong không bị viết lại; scene còn lại vẫn đi NSFW; đổi chế độ viết (ALWAYS→NEVER) ⇒ checkpoint bị TỪ CHỐI, không trộn model", async () => {
    reset(); m.behavior = (r) => (r.kind === "scene" && r.sid === "2" ? { status: 504, message: "x" } : null); const f = await J("r5", base({ nsfwMode: "always" })); assert.strictEqual(f.status, "failed"); assert.ok(f.resumeCheckpoint, "cần checkpoint");
    reset(); const g = await J("r6", base({ nsfwMode: "always" }), { resumeCheckpoint: f.resumeCheckpoint }); assert.strictEqual(g.status, "completed"); assert.ok(!g.resumeRejected, JSON.stringify(g.resumeRejected)); const sm = sceneModels(); assert.ok(!sm["1"], "scene 1 đã xong không được viết lại"); for (const v of Object.values(sm)) assert.deepStrictEqual([...v], ["NSFW"]);
    reset(); const h = await J("r7", base({ nsfwMode: "never" }), { resumeCheckpoint: f.resumeCheckpoint }); assert.ok(h.resumeRejected, "đổi chế độ phải làm checkpoint bị từ chối"); for (const v of Object.values(sceneModels())) assert.deepStrictEqual([...v], ["MAIN"]); });
  await run("9 NSFW model không truy cập được (HTTP 403 trên model đó): chương KHÔNG COMPLETE giả, không âm thầm đổi sang MAIN, lỗi được báo", async () => {
    reset(); m.behavior = (r) => (r.model === "NSFW" ? { status: 403, message: "model not accessible" } : null); const j = await J("r8", base({ nsfwMode: "always" })); assert.notStrictEqual((j.resultChapter || {}).lifecycle, "COMPLETE"); assert.ok(["failed", "incomplete"].includes(j.status) || j.incomplete || j.phase !== "COMPLETED", j.status + " " + j.phase); assert.ok(!m.reqs.some((r) => r.kind === "scene" && r.model === "MAIN"), "đã âm thầm viết scene bằng MAIN"); });
  await m.stop();
  console.log(`\n${pass} PASS, ${fail} FAIL (Định tuyến — Worker THẬT + Mock AI; KHÔNG model thật)`); process.exit(fail ? 1 : 0);
})();
