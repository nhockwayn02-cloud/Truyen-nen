/* V14.10.0 — MOCK PROVIDER có kịch bản xác định (OpenAI-compatible, không stream) để kiểm thử PHẦN MỀM. KHÔNG phải model thật.
   Nhận diện loại request theo prompt thật của app: plan / scene / review (QUALITY AUDITOR) / unified (HẬU KỲ TỔNG HỢP) / other. */
const http = require("http");
const _cr = require("crypto"); let sd = 0; const rn = () => _cr.createHash("sha256").update("mock-" + (sd++)).digest().readUInt32BE(0) / 4294967296;   // tất định, không chu kỳ ngắn
const ON = "b c d g h k l m n t v x ch th nh kh ph tr gi qu s r".split(" "), RI = "a à á ạ e ê ề i í o ô ố ơ u ư ừ an ân ăn em ên in on ôn ơn un ang anh ênh inh ong ông ung".split(" ");
const syl = () => ON[Math.floor(rn() * ON.length)] + RI[Math.floor(rn() * RI.length)];
function prose(words, tag, extra) { const paras = []; let n = 0; while (n < words) { const s = []; for (let i = 0; i < 4 && n < words; i++) { const L = 9 + Math.floor(rn() * 8); const w = Array.from({ length: L }, syl); if (i === 0) w[0] = tag + n; s.push(w.join(" ") + (i === 3 ? "." : ",")); n += L; } paras.push(s.join(" ").replace(/,$/, ".")); } return paras.join("\n\n") + "\n\n" + (extra || ""); }
/* Kịch bản 3 chương: ch1 giới thiệu + sự kiện nền; ch2 đổi quan hệ + tin thế giới; ch3 dùng lại hậu quả. chapter suy từ "CHƯƠNG THỨ n"/"Chương n" trong prompt; mặc định dùng bộ đếm. */
const STORY = {
  1: { extra: "Lan gặp Minh tại Phố cũ. Minh giữ chiếc chìa khóa kho cũ. Lan nhắc tới hồ sơ.", ev: ["Lan gặp Minh tại Phố cũ.", "Minh giữ chiếc chìa khóa kho cũ."], fore: { d: "Minh giữ chiếc chìa khóa kho cũ", e: "Minh giữ chiếc chìa khóa kho cũ.", s: "seeded" }, know: { c: "Lan", f: "Minh giữ chiếc chìa khóa kho cũ", e: "Minh giữ chiếc chìa khóa kho cũ." } },
  2: { extra: "Minh phản bội Lan ở kho cũ. Lan mất niềm tin vào Minh. Cửa kho bị khóa sau lưng cô.", ev: ["Minh phản bội Lan ở kho cũ.", "Lan mất niềm tin vào Minh."], fore: { d: "Minh giữ chiếc chìa khóa kho cũ", e: "Cửa kho bị khóa sau lưng cô.", s: "developing" }, know: { c: "Lan", f: "Minh phản bội Lan ở kho cũ", e: "Minh phản bội Lan ở kho cũ." } },
  3: { extra: "Lan dùng chìa khóa kho cũ mở cánh cửa. Sự thật về hồ sơ lộ ra, Lan phải chọn.", ev: ["Lan dùng chìa khóa kho cũ mở cánh cửa.", "Sự thật về hồ sơ lộ ra, Lan phải chọn."], fore: { d: "Minh giữ chiếc chìa khóa kho cũ", e: "Lan dùng chìa khóa kho cũ mở cánh cửa.", s: "paid_off" }, know: { c: "Lan", f: "Sự thật về hồ sơ lộ ra", e: "Sự thật về hồ sơ lộ ra, Lan phải chọn." } }
};
function create(opts) {
  const M = Object.assign({ reqs: [], behavior: null, usage: true, nScenes: 3, words: 1800, chapter: 1, reviewOk: true, port: 0 }, opts || {});
  const srv = http.createServer((req, res) => {
    let raw = ""; req.on("data", (d) => (raw += d)); req.on("end", () => {
      let body = {}; try { body = JSON.parse(raw); } catch (_) {}
      const sys = ((body.messages || []).find((m) => m.role === "system") || {}).content || "", usr = ((body.messages || []).find((m) => m.role === "user") || {}).content || "", all = sys + "\n" + usr;
      const kind = /HẬU KỲ TỔNG HỢP CHO CHƯƠNG/.test(all) ? "unified" : /QUALITY AUDITOR/.test(all) ? "review" : /Lập kế hoạch scene/.test(sys) ? "plan" : /scene nối tiếp/.test(sys) ? "scene" : "other";
      if (M.autoChapter) { if (kind === "plan") M.planSeen = (M.planSeen || 0) + 1; M.chapter = Math.min(3, Math.max(1, M.planSeen || 1)); }   // mỗi chương có đúng 1 request kế hoạch
      const sid = (usr.match(/\{"id":"S(\d)","purpose"/) || [])[1] || null;
      const rec = { kind, sid, chapter: M.chapter, model: body.model, sys: sys.slice(0, 80), maxTokens: body.max_tokens, n: M.reqs.filter((r) => r.kind === kind && r.sid === sid).length, at: Date.now() }; M.reqs.push(rec);
      const b = M.behavior && M.behavior(rec, req, res, usr); if (b === "handled") return;
      const S = STORY[M.chapter] || STORY[1]; let content;
      if (b && b.content != null) content = b.content;
      else if (kind === "plan") content = JSON.stringify({ chapterGoal: "g", endingAnchor: "Lan khóa cửa.", scenes: Array.from({ length: M.nScenes }, (_, i) => ({ id: "S" + (i + 1), location: "Văn phòng", time: "Tối " + (i + 1), characters: M.planChars || ["Lan", "Minh"], purpose: (M.scenePurpose && M.scenePurpose(i)) || "p" + (i + 1), beats: ["b" + (i + 1)], mustChange: "Lan biết " + (i + 1), handoff: "h" + (i + 1), targetWords: M.words })) });
      else if (kind === "scene") content = prose(M.words, "SC" + (sid || 0) + "x", sid === String(M.nScenes) ? S.extra : "");
      else if (kind === "review") content = M.reviewOk ? JSON.stringify({ score: 96, verdict: "PASS", dimensions: { continuity: 20, characterConsistency: 15, canonConsistency: 15, plotDiscipline: 15, worldRules: 10, outlineCompliance: 10, style: 5, pacing: 5, knowledgeConsistency: 5 }, mainEventCount: 1, namedCharacterCount: 2, unauthorizedImportantCharacter: false, knowledgeViolation: false, retcon: false, outlineDeviation: false, hardFailures: [], warnings: [], suggestions: [], rewriteInstructions: [] }) : '{"ok":true}';
      else if (kind === "unified") content = JSON.stringify({ summary: "**Tóm tắt chương:** " + S.extra.split(". ")[0] + ". Chương " + M.chapter + " tiếp nối mạch truyện.", characters: [{ name: "Minh", tier: "supporting", chapterEvent: S.ev[0], evidence: S.extra.split(". ")[0] + "." }], world: { locations: [{ name: "Kho cũ", description: "Kho bỏ hoang", status: "active", evidence: "kho cũ" }], items: [{ name: "Chìa khóa kho cũ", description: "Chìa khóa của Minh", owner: "Minh", status: "active", evidence: "chìa khóa kho cũ" }], threads: [] }, status: { changes: { characterChanges: [], conflicts: [] } }, memory: { events: S.ev.map((t) => ({ summary: t, evidence: t })), foreshadowing: [{ description: S.fore.d, status: S.fore.s, evidence: S.fore.e }], knowledge: [{ character: S.know.c, fact: S.know.f, evidence: S.know.e }] }, continuityWarnings: [], nextChapterHint: "**Gợi ý ngắn Chương " + (M.chapter + 1) + ":** Lan tiếp tục từ diễn biến vừa xảy ra, tập trung vào một diễn biến chính và hậu quả của nó." });
      else content = '{"summary":"x","timeline":[],"foreshadowing":[],"knowledgeLedger":[],"status":"ổn"}';
      if (b && b.status) { res.writeHead(b.status, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: { message: b.message || "err" } })); }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(Object.assign({ choices: [{ message: { content }, finish_reason: "stop" }] }, M.usage ? { usage: { prompt_tokens: 1000, completion_tokens: 1500 } } : {})));
    });
  });
  M.start = () => new Promise((r) => srv.listen(M.port, "127.0.0.1", () => { M.url = "http://127.0.0.1:" + srv.address().port + "/v1/chat/completions"; r(M); }));
  M.stop = () => new Promise((r) => { srv.closeAllConnections && srv.closeAllConnections(); srv.close(() => r()); });
  M.count = (kind) => M.reqs.filter((r) => r.kind === kind).length;
  return M;
}
module.exports = { create, prose, STORY };
