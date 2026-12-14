// V14.10.0 P0-5 — Bảo vệ dữ liệu truyện: schema khi nhập, chụp bản trước khi ghi đè, migration có backup/rollback, tương thích V14.9.12.
// Hàm thuần trong shared/core.js (nạp bằng vm) + kiểm tra việc nối dây ở client. Mock/cục bộ; E2E nhập backup xem e2e_import_backup_v1498.py.
const fs = require("fs"), vm = require("vm"), path = require("path"), assert = require("assert");
const src = fs.readFileSync(path.join(__dirname, "../shared/core.js"), "utf8"), ctx = {}; vm.createContext(ctx);
vm.runInContext(src + "\n;this.T={validateStoryImport,snapshotReason,migrateWithBackup,STORY_SCHEMA_MAX};", ctx); const T = ctx.T;
let pass = 0, fail = 0; const t = (n, f) => { try { f(); pass++; console.log("PASS " + n); } catch (e) { fail++; console.log("FAIL " + n + " — " + e.message); } };
const story = (n, len) => ({ schemaVersion: 13, storyId: "s1", chapters: Array.from({ length: n }, (_, i) => ({ number: i + 1, text: "x".repeat(len || 500) })), characters: [], arcs: [] });
t("1 nhập hợp lệ (dạng phẳng và dạng StoryMetaData/ChapterData) ⇒ ok", () => { assert.ok(T.validateStoryImport(story(3)).ok); assert.ok(T.validateStoryImport({ StoryMetaData: {}, ChapterData: { chapters: [{ text: "a" }] } }).ok); });
t("2 dữ liệu hỏng bị chặn TRƯỚC khi ghi: chapters không phải mảng, chương không phải object, text không phải chuỗi, trường mảng sai kiểu, JSON không phải object", () => {
  for (const bad of [{ chapters: "x" }, { chapters: [1] }, { chapters: [{ text: 5 }] }, { chapters: [], characters: {} }, null, [], "s"]) assert.ok(!T.validateStoryImport(bad).ok, JSON.stringify(bad)); });
t("3 cảnh báo (không chặn): chương rỗng, schema mới hơn app, toàn bộ chương rỗng, thiếu chapters", () => { const r = T.validateStoryImport({ schemaVersion: 99, chapters: [{ text: "" }] }); assert.ok(r.ok && r.warnings.length >= 2, JSON.stringify(r)); assert.ok(T.validateStoryImport({ storyId: "x" }).warnings.length); });
t("4 không ghi đè dữ liệu có bằng dữ liệu rỗng/ít hơn mà không chụp bản trước: rỗng hóa / giảm chương / giảm >50% nội dung / nâng schema ⇒ có lý do; ghi bình thường ⇒ không", () => {
  const prev = story(5, 1000); assert.ok(T.snapshotReason(prev, story(0)).includes("rỗng")); assert.ok(/giảm 5→4/.test(T.snapshotReason(prev, story(4, 1000)))); assert.ok(/nửa/.test(T.snapshotReason(prev, story(5, 100)))); const up = story(5, 1000); up.schemaVersion = 14; assert.ok(/schema/.test(T.snapshotReason(prev, up)));
  assert.strictEqual(T.snapshotReason(prev, story(6, 1000)), ""); assert.strictEqual(T.snapshotReason(story(0), story(0)), ""); assert.strictEqual(T.snapshotReason(null, story(2)), ""); });
t("5 migration có backup & rollback: lỗi giữa chừng ⇒ dữ liệu gốc KHÔNG đổi; migration làm mất chương ⇒ bị hủy; migration đúng ⇒ backup vẫn nguyên bản gốc", () => {
  const d = story(3); const snap = JSON.stringify(d);
  let r = T.migrateWithBackup(d, (x) => { x.chapters[0].text = "ĐÃ SỬA"; throw new Error("boom"); }); assert.ok(!r.ok && /boom/.test(r.error)); assert.strictEqual(JSON.stringify(d), snap, "dữ liệu gốc bị đổi"); assert.strictEqual(JSON.stringify(r.data), snap);
  r = T.migrateWithBackup(d, (x) => { x.chapters.pop(); return x; }); assert.ok(!r.ok && /mất chương/.test(r.error)); assert.strictEqual(JSON.stringify(r.data), snap);
  r = T.migrateWithBackup(d, (x) => { x.schemaVersion = 14; x.newField = []; return x; }); assert.ok(r.ok); assert.strictEqual(r.data.schemaVersion, 14); assert.strictEqual(JSON.stringify(r.backup), snap, "backup phải là bản gốc"); assert.strictEqual(JSON.stringify(d), snap); });
t("6 tương thích V14.9.12: dữ liệu thật dạng V14.9.12 (schema 13, đủ trường) qua validate + migrate đồng nhất không mất gì", () => {
  const d = story(4); d.timeline = [{ summary: "a" }]; d.foreshadowing = []; d.knowledgeLedger = []; d.layeredMemory = { schemaVersion: 1, summaries: { L1: [] } }; assert.ok(T.validateStoryImport(d).ok); const r = T.migrateWithBackup(d, (x) => x); assert.ok(r.ok); assert.strictEqual(JSON.stringify(r.data), JSON.stringify(d)); });
t("7 client nối dây: nhập JSON gọi validateStoryImport TRƯỚC persist/ghi; saveStoryStateToDisk chụp '<id>::prev' khi snapshotReason có lý do; không có lệnh xóa bản trước", () => {
  const c = fs.readFileSync(path.join(__dirname, "../app/client.js"), "utf8"); const i = c.indexOf("validateStoryImport(parsed)"), p = c.indexOf("persist();\n      saveStoryStateToDisk(storyBlob.storyId"); assert.ok(i > 0 && p > i, "validate phải đứng trước persist"); assert.ok(/snapshotReason\(_prev,s\)/.test(c) && /id\+"::prev"/.test(c));
  assert.ok(!/idbDelete\([^)]*::prev/.test(c)); assert.ok(/STORY_SCHEMA_MAX\s*=\s*13/.test(c)); });
console.log(`\n${pass} PASS, ${fail} FAIL (mock/cục bộ — IndexedDB/trình duyệt thật chỉ được kiểm bằng e2e_*.py)`); process.exit(fail ? 1 : 0);
