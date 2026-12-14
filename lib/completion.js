/* V14.10.0 — INVARIANT DUY NHẤT cho trạng thái hoàn thành chương.
   COMPLETE = mọi điều kiện BẮT BUỘC đã được xác minh THÀNH CÔNG trên ĐÚNG phiên bản nội dung hiện tại (so băm nội dung).
   Mọi đường trong worker đi qua `decideLifecycle`; không đường nào được tự ghi COMPLETE.
   Tách bạch: job.status (completed/failed… = tiến trình chạy xong hay không) ≠ chapter lifecycle (COMPLETE/DRAFT_READY/…).
   Máy trạng thái JOB (job.phase): QUEUED → RUNNING → DRAFT_READY | PAUSED | INCOMPLETE | FAILED | COMPLETED.
   Vòng đời CHƯƠNG (chapter.lifecycle): DRAFT_READY (nháp, chưa qua kiểm tra bắt buộc) | INCOMPLETE | PAUSED | REVISION_REQUIRED (Gate trượt) | FAILED | COMPLETE. */
const crypto = require("crypto");
const PHASES = ["QUEUED", "RUNNING", "DRAFT_READY", "PAUSED", "INCOMPLETE", "FAILED", "COMPLETED"];
const REQUIRED_FULL = ["scenes", "length", "qualityGate", "postProcess", "canonSync"];   // chế độ viết đầy đủ
const REQUIRED_DRAFT = ["scenes", "length"];                                              // nháp: Gate/hậu kỳ/Canon chạy SAU khi người dùng duyệt ⇒ không bao giờ COMPLETE ở worker
const contentHash = (t) => crypto.createHash("sha256").update(String(t || "").replace(/\s+/g, " ").trim()).digest("hex").slice(0, 16);
/* ev: { draftOnly, structural:{state,reasons}, gate:{ran,approved,error}, postProcess:{ran,ok}, canonSync:{ran,ok}, budgetStopped, timedOut, apiFailed, scenesComplete, lengthOk, text } */
function decideLifecycle(ev) {
  ev = ev || {}; const hash = contentHash(ev.text), checks = {}, missing = [], reasons = [];
  const st = ev.structural && ev.structural.state;
  checks.scenes = ev.scenesComplete !== false && st !== "INCOMPLETE" && st !== "PAUSED" && st !== "FAILED" ? true : false;
  checks.length = ev.lengthOk !== false && checks.scenes;
  checks.qualityGate = ev.gate && ev.gate.ran ? !!ev.gate.approved : null;
  checks.postProcess = ev.postProcess && ev.postProcess.ran ? !!ev.postProcess.ok : null;
  checks.canonSync = ev.canonSync && ev.canonSync.ran ? !!ev.canonSync.ok : null;
  const required = ev.draftOnly ? REQUIRED_DRAFT : REQUIRED_FULL;
  for (const k of required) if (checks[k] !== true) missing.push(k + (checks[k] === false ? ":FAILED" : ":NOT_RUN"));
  if (ev.structural && ev.structural.reasons) reasons.push(...ev.structural.reasons);
  let lifecycle, phase;
  if (ev.fatal) { lifecycle = "FAILED"; phase = "FAILED"; reasons.push(String(ev.fatal).slice(0, 200)); }
  else if (ev.budgetStopped) { lifecycle = "PAUSED"; phase = "PAUSED"; reasons.push("Ngân sách đã khóa — các bước kiểm tra bắt buộc chưa chạy xong."); }
  else if (ev.timedOut) { lifecycle = "PAUSED"; phase = "PAUSED"; reasons.push("Hết thời gian job."); }
  else if (!checks.scenes || !checks.length) { lifecycle = st === "PAUSED" ? "PAUSED" : (st === "FAILED" ? "FAILED" : "INCOMPLETE"); phase = lifecycle === "FAILED" ? "FAILED" : (lifecycle === "PAUSED" ? "PAUSED" : "INCOMPLETE"); }
  else if (checks.qualityGate === false) { lifecycle = "REVISION_REQUIRED"; phase = "INCOMPLETE"; reasons.push((ev.gate && ev.gate.error) || "Quality Gate chưa đạt."); }
  else if (ev.draftOnly) { lifecycle = "DRAFT_READY"; phase = "DRAFT_READY"; }
  else if (missing.length) { lifecycle = "INCOMPLETE"; phase = "INCOMPLETE"; reasons.push("Thiếu bước bắt buộc: " + missing.join(", ")); }
  else { lifecycle = "COMPLETE"; phase = "COMPLETED"; }
  const complete = lifecycle === "COMPLETE";
  return { lifecycle, phase, complete, canonEligible: complete, checks, missing, reasons, contentHash: hash, verifiedAt: Date.now() };
}
/* Kiểm tra bất biến trên một chương đã mang verification: COMPLETE chỉ hợp lệ nếu băm khớp nội dung hiện tại & mọi check bắt buộc true. */
function verifyInvariant(chapter) {
  const v = chapter && chapter.verification, errs = [];
  if (!chapter || chapter.lifecycle !== "COMPLETE") return { ok: true, errors: [] };
  if (!v) errs.push("COMPLETE nhưng thiếu verification");
  else { if (v.contentHash !== contentHash(chapter.text)) errs.push("COMPLETE nhưng nội dung đã đổi sau lúc xác minh"); for (const k of REQUIRED_FULL) if (!v.checks || v.checks[k] !== true) errs.push("COMPLETE nhưng thiếu check " + k); }
  return { ok: !errs.length, errors: errs };
}
module.exports = { PHASES, REQUIRED_FULL, REQUIRED_DRAFT, contentHash, decideLifecycle, verifyInvariant };
