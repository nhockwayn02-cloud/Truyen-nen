const { getStore, connectLambda } = require("@netlify/blobs");
const crypto = require("crypto");
/* V14.9.11: worker tự xác minh endpoint. Thiếu module (vd test nạp mã trong vm với require khác) -> FAIL-CLOSED: không gọi API; chỉ các hàm đọc thân phản hồi mới có bản dự phòng. */
/* V14.10.0: invariant COMPLETE + CostGuard dùng chung. Thiếu module ⇒ FAIL-CLOSED: không bao giờ tự xác nhận COMPLETE. */
const { AsyncLocalStorage } = require("async_hooks"); const _ctxStore = new AsyncLocalStorage();
let _cmp; try { _cmp = require("../../lib/completion"); } catch (_) { _cmp = { decideLifecycle: (ev) => ({ lifecycle: "INCOMPLETE", phase: "INCOMPLETE", complete: false, canonEligible: false, checks: {}, missing: ["completion_module_missing"], reasons: ["Thiếu lib/completion — từ chối xác nhận COMPLETE (fail-closed)."], contentHash: "", verifiedAt: Date.now() }), contentHash: () => "" }; }
let _CostGuard = null, _estTokens = (c) => Math.ceil(c / 3.2); try { const g = require("../../lib/cost-guard"); _CostGuard = g.CostGuard; _estTokens = g.estTokens; } catch (_) {}
let _corsW; try { _corsW = require("../../lib/cors"); } catch (_) { _corsW = { headers: () => ({}) }; }
let _evtW = null;
let sec;
try { sec = require("../../lib/security"); }
catch (_) { sec = { secureFetch: async () => { throw new Error("Thiếu module bảo mật lib/security — từ chối gọi API (fail-closed)."); }, readTextLimited: (r) => r.text(), readJsonLimited: (r) => r.json() }; }

/*
 * Xưởng Truyện AI v9.1 — Background Worker
 *
 * Mục tiêu của bản này:
 * - Không mất toàn bộ NV khi JSON array bị cắt.
 * - Không để Status rỗng ghi đè Status cũ.
 * - Tách cập nhật NV/Thế giới thành nhiều lô nhỏ thay vì 1 JSON khổng lồ.
 * - Có retry + repair JSON + checkpoint sau từng bước.
 * - API key được mã hóa khi lưu vào Blobs nếu JOB_SECRET được cấu hình.
 * - Job-status dùng accessToken, không trả secret/API key.
 */

const CREATIVE_TEMP = 0.7; // V12.20: hạ từ 0.82 để bớt từ lỗi
const DEFAULT_ENDPOINT = "https://openrouter.ai/api/v1/chat/completions";
const MAX_JOB_AGE_MS = 24 * 60 * 60 * 1000;
let DEADLINE = Infinity; // đặt lại ở đầu handler
const timeLeft = () => DEADLINE - Date.now();

function getJobStore(event) {
  if (event) { try { connectLambda(event); } catch (_) {} }
  try { return getStore("story-jobs"); } catch (e) {
    const siteID = process.env.SITE_ID || process.env.NETLIFY_SITE_ID || process.env.BLOBS_SITE_ID;
    const token = process.env.NETLIFY_BLOBS_TOKEN || process.env.BLOBS_TOKEN || process.env.NETLIFY_API_TOKEN;
    if (siteID && token) return getStore({ name: "story-jobs", siteID, token });
    throw new Error("Netlify Blobs chưa cấu hình. Hãy cấu hình NETLIFY_SITE_ID + NETLIFY_API_TOKEN hoặc dùng Netlify Blobs mặc định.");
  }
}

function jsonResponse(statusCode, obj) {
  return {
    statusCode,
    headers: {
      ...(_corsW.headers(_evtW, "POST, OPTIONS")),
      "Content-Type": "application/json"
    },
    body: JSON.stringify(obj)
  };
}

function genId(prefix = "x") {
  return prefix + Date.now().toString(36) + crypto.randomBytes(5).toString("hex");
}
function hashSecret(value) { return crypto.createHash("sha256").update(String(value || "")).digest("hex"); }
function secretsEqual(a, b) { return crypto.timingSafeEqual(Buffer.from(a || ""), Buffer.from(b || "")); }

function encryptionKey() {
  const secret = process.env.JOB_SECRET || process.env.NETLIFY_JOB_SECRET || process.env.NETLIFY_API_TOKEN || "";
  if (!secret) return null;
  return crypto.createHash("sha256").update(secret).digest();
}
/* V14.8.8: HMAC-SHA256 cho checkpoint (khóa dẫn xuất từ JOB_SECRET, tách miền bằng tiền tố). Không có khóa -> '' (checkpoint sẽ không được tin khi resume). */
function checkpointMac(payload) {
  const key = encryptionKey(); if (!key) return "";
  return crypto.createHmac("sha256", key).update("xta-checkpoint-v1|" + String(payload || "")).digest("hex");
}
function decryptText(record) {
  if (!record) return "";
  if (!record.encrypted) return record.value || "";
  const key = encryptionKey();
  if (!key) throw new Error("JOB_SECRET đã được dùng để mã hóa API key nhưng runtime hiện tại không có JOB_SECRET.");
  const [ivS, tagS, dataS] = String(record.value || "").split(".");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivS, "base64url"));
  decipher.setAuthTag(Buffer.from(tagS, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(dataS, "base64url")), decipher.final()]).toString("utf8");
}

// <<SHARED-CORE:BEGIN>> (tự sinh từ shared/core.js — KHÔNG sửa tay; chạy: node scripts/sync-shared.js)
function countWords(text) { return (text || "").trim().split(/\s+/).filter(w => /[\p{L}\p{N}]/u.test(w)).length; }   // V14.9.8: bỏ token chỉ gồm dấu câu/gạch thoại ("—", "…")

/* V14.9.10 (H-3): CHỈ cảnh báo (không cắt) khi prompt rất dài, vì app không có giới hạn tổng độ dài prompt. */
const PROMPT_WARN_TOKENS = 100000;
function promptSizeWarning(text) {
  const t = Math.ceil(String(text || '').length / 3.2);
  return t > PROMPT_WARN_TOKENS ? 'Prompt rất dài (~' + Math.round(t / 1000) + 'k token) — có thể vượt giới hạn ngữ cảnh của model; nếu API báo lỗi 400, hãy giảm Component/bộ nhớ.' : '';
}

function normalizeName(s) {
  return (s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim();
}

/* V14.8.9: danh xưng đứng đầu tên ("Chị Trang", "ông A", "thằng Nhân"). CHỈ dùng để GỢI Ý gộp (người dùng xác nhận) và để đưa NV vào roster hậu kỳ — không tự động gộp. */
const HONORIFIC_PREFIXES_EXT = ['chi','anh','em','co','bac','chu','di','cau','mo','thim','ong','ba','thay','sep','lao','ga','thang','con','ten','nang','cu','ngai','gia'];
const _HONORIFIC_EXT_SET = new Set(HONORIFIC_PREFIXES_EXT);
function honorificCore(name) { const t = normalizeName(name).split(' ').filter(Boolean); while (t.length > 1 && _HONORIFIC_EXT_SET.has(t[0])) t.shift(); return t.join(' '); }
function hasHonorificPrefix(name) { return honorificCore(name) !== normalizeName(name).split(' ').filter(Boolean).join(' '); }

function chapterWordLimits(st) {
  // Client gọi không tham số (dùng state toàn cục); worker truyền state của job.
  if (!st && typeof state !== "undefined") st = state;
  // V14.6: min/max tường minh được ưu tiên; truyện cũ không có hai trường này vẫn dùng target ±500.
  const explicitMin = Number(st && st.chapterWordMin), explicitMax = Number(st && st.chapterWordMax);
  if (Number.isFinite(explicitMin) && Number.isFinite(explicitMax) && explicitMin >= 300 && explicitMax >= explicitMin && explicitMax <= 12000) {
    const minAccept = Math.floor(explicitMin), maxAccept = Math.floor(explicitMax);
    const requestedTarget = Number(st && st.minChapterWords);
    const target = Number.isFinite(requestedTarget) && requestedTarget >= minAccept && requestedTarget <= maxAccept
      ? Math.round(requestedTarget) : Math.round((minAccept + maxAccept) / 2);
    return { target, minAccept, maxAccept, hardMax: maxAccept };
  }
  // V14.5.8: độ dài chương theo ĐÚNG số người dùng nhập ở "Độ dài mục tiêu": chấp nhận mục tiêu ±500 từ
  // (5000 -> 4500–5500; 4500 -> 4000–5000). Không nhập/không hợp lệ -> mặc định 5000.
  const requested = Number(st && st.minChapterWords);
  if (requested >= 500 && requested <= 12000) {
    const t = Math.round(requested / 100) * 100;
    return { target: t, minAccept: Math.max(300, t - 500), maxAccept: t + 500, hardMax: t + 600 };
  }
  return { target: 5000, minAccept: 4500, maxAccept: 5500, hardMax: 5600 };
}

/* V14.8.10 CHAPTER WORD POLICY — MỘT chính sách số từ duy nhất cho mọi tầng (Completion/Quality/Canon/Audit, client + worker).
   Dựng từ chapterWordLimits (giữ nguyên thiết lập người dùng: "Độ dài mục tiêu" ±500 hoặc min/max riêng):
     minWords = ngưỡng TỐI THIỂU bắt buộc (dưới mức này không bao giờ COMPLETE); targetWords = mục tiêu; maxWords = trần cảnh báo; hardMaxWords = trần cứng.
   requireTarget (công tắc "Bắt buộc đạt mục tiêu"): minWords hiệu lực = targetWords. Tối thiểu và mục tiêu là hai khái niệm KHÁC NHAU, không dùng thay nhau. */
function chapterWordPolicy(st) {
  const l = chapterWordLimits(st), req = !!(st && st.requireTargetWords === true);
  const base = Math.max(0, Math.floor(l.minAccept)), target = Math.round(l.target);
  return { minWords: req ? Math.max(base, target) : base, baseMinWords: base, targetWords: target, maxWords: Math.round(l.maxAccept), hardMaxWords: Math.round(l.hardMax), requireTarget: req };
}
/* Phân loại số từ của VĂN BẢN CUỐI theo chính sách. Hàm thuần. level: below_min | min_met | target_met | above_max | above_hard. */
function evaluateWordPolicy(words, policy) {
  const w = Math.max(0, Math.floor(Number(words) || 0)), p = policy || {};
  const min = Math.max(0, Math.floor(Number(p.minWords) || 0)), target = Math.max(0, Math.floor(Number(p.targetWords) || 0));
  const max = Math.floor(Number(p.maxWords) || 0), hard = Math.floor(Number(p.hardMaxWords) || 0);
  const belowMin = !!min && w < min, aboveHard = !!hard && w > hard, aboveMax = !!max && w > max;
  const targetMet = !belowMin && (!target || w >= target);
  const level = belowMin ? 'below_min' : aboveHard ? 'above_hard' : aboveMax ? 'above_max' : targetMet ? 'target_met' : 'min_met';
  return { words: w, level, belowMin, targetMet, aboveMax, aboveHard, blocked: belowMin || aboveHard, min, target, max, hardMax: hard };
}
/* NGUỒN DUY NHẤT của số từ cuối cùng của một chương: đếm trên ch.text hiện tại. AdaptiveStats.words / SceneLedger.actualWords chỉ là thống kê quá trình sinh. */
function finalChapterWordCount(ch) { return countWords(String(ch && ch.text || '')); }

// V13: số scene và chức năng scene do diễn biến quyết định, không gán vai trò cố định.
function adaptiveChapterWordLimits(st) {
  return chapterWordLimits(st);
}
function chapterLengthAction(st, wordCount) {
  const limits = chapterWordLimits(st), words = Math.max(0, Math.floor(Number(wordCount) || 0));
  const hasExplicitBounds = Number.isFinite(Number(st && st.chapterWordMin)) && Number.isFinite(Number(st && st.chapterWordMax)) && Number(st.chapterWordMin) >= 300 && Number(st.chapterWordMax) >= Number(st.chapterWordMin) && Number(st.chapterWordMax) <= 12000;
  if (words < limits.minAccept) return { action: "expand", deficit: limits.minAccept - words, target: limits.target, minAccept: limits.minAccept, maxAccept: limits.maxAccept };
  const maxForAction = hasExplicitBounds ? limits.maxAccept : limits.hardMax;
  if (words > maxForAction) return { action: "condense", excess: words - maxForAction, target: limits.target, minAccept: limits.minAccept, maxAccept: maxForAction };
  return { action: "within", target: limits.target, minAccept: limits.minAccept, maxAccept: limits.maxAccept, hardMax: limits.hardMax };
}

/* V14.8.1 STRICT COMPLETION — trạng thái hoàn tất của chương. Hàm thuần, không gọi model.
   COMPLETE chỉ khi đủ từ tối thiểu, đủ scene, không thiếu sự kiện Outline, không bị cắt cụt.
   PAUSED = chưa xong nhưng có thể viết tiếp (hết thời gian job). FAILED = hỏng/không có văn bản.
   INCOMPLETE/PAUSED/FAILED không bao giờ được nâng thành COMPLETE; chỉ COMPLETE mới được vào Canon. */
/* V14.8.8 SCENE_SHORT_POLICY — cấu hình TẬP TRUNG cho việc scene ngắn hơn mục tiêu (không rải số trong mã).
   Căn cứ: pipeline tự viết tiếp scene khi < 85% mục tiêu; scene vẫn < hardFloorRatio mục tiêu SAU các lượt viết tiếp là thiếu nghiêm trọng (vd 100/1000).
   softWarnRatio trùng ngưỡng cờ `short` của Scene Ledger (0.8). Ưu tiên theo thứ tự: minWords của scene (nếu Scene Graph có) > hardFloorRatio × targetWords. */
const SCENE_SHORT_POLICY = { hardFloorRatio: 0.6, softWarnRatio: 0.8 };
/* Phân loại một dòng Scene Ledger: 'none' | 'soft' (cảnh báo) | 'hard' (chặn COMPLETE/Canon).
   - targetKind 'soft' (hoặc softTarget:true): mục tiêu mềm -> chỉ cảnh báo.
   - allowShort:true (được phép ngắn theo thiết kế) CHỈ khi mọi sự kiện bắt buộc của scene đã xong và scene không bị cắt -> chỉ cảnh báo.
   - còn lại là mục tiêu BẮT BUỘC. Chỉ xét từng scene, không dùng tổng số từ chương. */
function classifySceneShortfall(e, policy) {
  policy = policy || SCENE_SHORT_POLICY; e = e || {};
  const target = Math.max(0, Number(e.targetWords) || 0), actual = Math.max(0, Number(e.actualWords) || 0), minW = Math.max(0, Number(e.minWords) || 0);
  if (!(actual > 0) || !(target > 0 || minW > 0)) return { severity: 'none', kind: 'n/a' };
  const floor = minW > 0 ? minW : target * policy.hardFloorRatio, warnLine = Math.max(floor, target * policy.softWarnRatio);
  const kind = (e.targetKind === 'soft' || e.softTarget === true) ? 'soft' : 'required';
  if (actual >= warnLine) return { severity: 'none', kind };
  if (actual >= floor) return { severity: 'soft', kind, floor, target, actual };
  if (kind === 'soft') return { severity: 'soft', kind, floor, target, actual };
  const beatsDone = !(Array.isArray(e.missingBeats) && e.missingBeats.length), truncated = !!e.truncated || e.status === 'truncated';
  if (e.allowShort === true && beatsDone && !truncated) return { severity: 'soft', kind: 'allowShort', floor, target, actual };
  return { severity: 'hard', kind, floor, target, actual };
}
function decideChapterCompletion(info) {
  info = info || {};
  const words = Math.max(0, Math.floor(Number(info.wordCount) || 0));
  const minAccept = Math.max(0, Math.floor(Number(info.minAccept) || 0));
  const stats = info.stats || {};
  const reasons = [];
  /* V14.8.10: chính sách số từ thống nhất. Nếu không truyền policy thì dựng từ minAccept (tương thích ngược). Số từ LUÔN là số từ của văn bản cuối (info.wordCount). */
  const policy = info.policy && typeof info.policy === 'object' ? info.policy : { minWords: minAccept };
  const wp = evaluateWordPolicy(words, policy);
  if (info.failed || info.rejected) return { state: "FAILED", canonEligible: false, resumable: false, reasons: [String(info.reason || (info.rejected ? "bị từ chối" : "lỗi")).slice(0, 200)] };
  if (words < 1) return { state: "FAILED", canonEligible: false, resumable: false, reasons: ["không có văn bản"] };
  if (wp.belowMin && !stats.endingHardStop) reasons.push("thiếu từ: " + words + "/" + wp.min + (policy.requireTarget ? " (chế độ bắt buộc đạt mục tiêu)" : ""));
  if (wp.aboveHard) reasons.push("vượt giới hạn cứng: " + words + "/" + wp.hardMax + " từ");
  const planned = Number(stats.plannedScenes) || 0, written = Number(stats.scenes) || 0;
  if (stats.sceneCapApplied) reasons.push("kế hoạch bị cắt theo giới hạn ngân sách: " + stats.sceneCapApplied.allowed + "/" + stats.sceneCapApplied.planned + " scene");   // V14.10.0
  if (planned && written && written < planned) reasons.push("thiếu scene: " + written + "/" + planned);
  const miss = Array.isArray(stats.outlineMissing) ? stats.outlineMissing : [];
  if (miss.length) reasons.push("thiếu " + miss.length + " sự kiện Outline");
  const qg = stats.qualityGate;
  if (qg && Array.isArray(qg.hardFail)) { const own = ['minWords', 'requiredScenes', 'requiredBeats']; qg.hardFail.filter(h => own.indexOf(h) < 0).forEach(h => reasons.push('Quality Gate: ' + h + (qg.failedScenes && qg.failedScenes.length ? ' (scene ' + qg.failedScenes.join(', ') + ')' : ''))); }
  /* V14.8.7: Scene Ledger là bằng chứng độc lập — scene chưa xong/bị cắt/còn thiếu sự kiện bắt buộc thì KHÔNG COMPLETE dù đủ từ. */
  const led = Array.isArray(stats.sceneLedger) ? stats.sceneLedger : [];
  const ledPend = led.filter(x => x && (x.status === 'pending' || x.status === 'rejected' || x.status === 'truncated')).map(x => x.sceneId);
  if (ledPend.length) reasons.push("scene chưa hoàn thành: " + ledPend.join(", "));
  const warnings = [], shortHard = [];
  /* V14.8.10: sổ cái cũ (nội dung đã bị sửa sau khi ghi sổ) -> KHÔNG dùng số từ trong sổ để xét thiếu từ scene; vẫn giữ các chặn scene chưa xong/thiếu sự kiện. */
  if (info.staleLedger !== true) led.forEach(x => { const c = classifySceneShortfall(x); if (c.severity === 'hard') shortHard.push(x.sceneId + ' (' + c.actual + '/' + (c.target || c.floor) + ' từ, tối thiểu ' + Math.round(c.floor) + ')'); else if (c.severity === 'soft') warnings.push('scene ngắn hơn mục tiêu (' + c.kind + '): ' + x.sceneId + ' (' + c.actual + '/' + (c.target || c.floor) + ' từ)'); });
  if (shortHard.length) reasons.push('scene bắt buộc thiếu nghiêm trọng so với mục tiêu: ' + shortHard.join('; '));
  const ledBeat = led.filter(x => x && Number(x.actualWords) > 0 && Array.isArray(x.missingBeats) && x.missingBeats.length).map(x => x.sceneId);
  if (ledBeat.length) reasons.push("thiếu sự kiện bắt buộc trong scene: " + ledBeat.join(", "));
  const trSc = Array.isArray(stats.truncatedScenes) ? stats.truncatedScenes : [];
  if (info.truncated || trSc.length) reasons.push("văn bản bị cắt cụt (finish_reason=length)" + (trSc.length ? ": scene " + trSc.join(", ") : ""));
  if (!wp.belowMin && !wp.targetMet && wp.target) warnings.push("chưa đạt số từ mục tiêu: " + words + "/" + wp.target);
  if (wp.aboveMax && !wp.aboveHard) warnings.push("vượt số từ tối đa: " + words + "/" + wp.max);
  const wordInfo = { wordCount: words, wordPolicy: wp };
  if (!reasons.length) return Object.assign({ state: "COMPLETE", canonEligible: true, resumable: false, reasons: [], warnings }, wordInfo);
  const paused = !!(info.timedOut || stats.timedOut);
  if (paused) reasons.push("hết thời gian job");
  return Object.assign({ state: paused ? "PAUSED" : "INCOMPLETE", canonEligible: false, resumable: true, reasons: reasons, warnings }, wordInfo);
}
function canPromoteToCanon(completion) { return !!(completion && completion.state === "COMPLETE" && completion.canonEligible === true); }
/* V14.8.7: SHA-256 thuần JS (đồng bộ, không phụ thuộc crypto/Web API) — cùng kết quả ở client và worker. Dùng cho dấu nội dung chương. */
function _utf8Bytes(str) {
  const out = []; str = String(str == null ? '' : str);
  for (let i = 0; i < str.length; i++) {
    let c = str.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) { const d = str.charCodeAt(i + 1); if (d >= 0xdc00 && d <= 0xdfff) { c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00); i++; } }
    if (c < 0x80) out.push(c); else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  return out;
}
const _SHA_K = [0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];
function sha256Hex(str) {
  const b = _utf8Bytes(str), l = b.length; b.push(0x80); while (b.length % 64 !== 56) b.push(0);
  const hi = Math.floor((l * 8) / 4294967296), lo = (l * 8) >>> 0; b.push((hi >>> 24) & 255, (hi >>> 16) & 255, (hi >>> 8) & 255, hi & 255, (lo >>> 24) & 255, (lo >>> 16) & 255, (lo >>> 8) & 255, lo & 255);
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a, h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19; const w = new Array(64);
  const rr = (x, n) => (x >>> n) | (x << (32 - n));
  for (let o = 0; o < b.length; o += 64) {
    for (let i = 0; i < 16; i++) w[i] = ((b[o + 4 * i] << 24) | (b[o + 4 * i + 1] << 16) | (b[o + 4 * i + 2] << 8) | b[o + 4 * i + 3]) | 0;
    for (let i = 16; i < 64; i++) { const s0 = rr(w[i - 15], 7) ^ rr(w[i - 15], 18) ^ (w[i - 15] >>> 3), s1 = rr(w[i - 2], 17) ^ rr(w[i - 2], 19) ^ (w[i - 2] >>> 10); w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0; }
    let a = h0, bb = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rr(e, 6) ^ rr(e, 11) ^ rr(e, 25), ch = (e & f) ^ (~e & g), t1 = (h + S1 + ch + _SHA_K[i] + w[i]) | 0, S0 = rr(a, 2) ^ rr(a, 13) ^ rr(a, 22), mj = (a & bb) ^ (a & c) ^ (bb & c), t2 = (S0 + mj) | 0;
      h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = bb; bb = a; a = (t1 + t2) | 0;
    }
    h0 = (h0 + a) | 0; h1 = (h1 + bb) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0; h4 = (h4 + e) | 0; h5 = (h5 + f) | 0; h6 = (h6 + g) | 0; h7 = (h7 + h) | 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map(x => ('00000000' + (x >>> 0).toString(16)).slice(-8)).join('');
}
/* Dấu nội dung chương: TOÀN BỘ văn bản (chỉ chuẩn hóa xuống dòng \r\n -> \n), không phụ thuộc thời gian/ngẫu nhiên. */
function chapterTextHash(text) { return 'sha256:' + sha256Hex(String(text == null ? '' : text).replace(/\r\n?/g, '\n')); }
/* V14.8.7 Strict Completion: kiểm tra lại một chương ĐÃ có trạng thái chưa hoàn tất.
   Không có số liệu đầy đủ (freshStats từ lần chạy pipeline/kiểm tra Outline thật) thì KHÔNG BAO GIỜ nâng lên COMPLETE — số từ và dấu câu không đủ làm bằng chứng.
   Giữ lý do cũ + lịch sử; FAILED không tự nâng cấp. Hàm thuần, không ghi vào chương. */
function reevaluateChapterCompletion(ch, opts) {
  opts = opts || {}; ch = ch || {};
  const stored = ch.completion || {}, prevState = String(stored.state || ch.status || '').toUpperCase();
  const text = String(ch.text || ''), hash = chapterTextHash(text);
  const edited = !!(stored.textHash && stored.textHash !== hash);
  if (!/^(INCOMPLETE|PAUSED|FAILED)$/.test(prevState)) return { state: prevState === 'COMPLETE' ? 'COMPLETE' : 'INCOMPLETE', canonEligible: false, resumable: true, reasons: ['trạng thái chương không xác định — cần kiểm tra đầy đủ'], textHash: hash, upgraded: false };
  const keep = (extra) => {
    const reasons = (Array.isArray(stored.reasons) && stored.reasons.length ? stored.reasons.slice() : ['chưa có bằng chứng hoàn tất (chưa chạy kiểm tra đầy đủ scene/sự kiện)']);
    if (edited) reasons.push('nội dung đã được sửa sau lần kiểm tra trước; cần kiểm tra lại đầy đủ');
    if (extra) reasons.push(extra);
    return { state: prevState, canonEligible: false, resumable: prevState !== 'FAILED', reasons, textHash: hash, upgraded: false, editedSinceCheck: edited, previousState: prevState };
  };
  const fs_ = opts.freshStats;
  if (prevState === 'FAILED') return keep();
  if (!fs_ || typeof fs_ !== 'object' || !(Number(fs_.scenes) > 0) || !Array.isArray(fs_.sceneLedger) || !fs_.sceneLedger.length) return keep();
  const unfinished = fs_.sceneLedger.filter(x => x && (x.status === 'pending' || x.status === 'rejected' || x.status === 'truncated' || x.truncated)).map(x => x.sceneId);
  const re = decideChapterCompletion({ wordCount: countWords(text), minAccept: opts.minAccept, stats: fs_, truncated: !!opts.truncated, timedOut: !!fs_.timedOut });
  if (unfinished.length && re.state === 'COMPLETE') { re.state = 'INCOMPLETE'; re.canonEligible = false; re.resumable = true; re.reasons = ['scene chưa hoàn thành: ' + unfinished.join(', ')]; }
  return Object.assign({}, re, { textHash: hash, upgraded: re.state === 'COMPLETE', previousState: prevState, previousReasons: Array.isArray(stored.reasons) ? stored.reasons.slice() : [] });
}
/* Lý do chặn Canon/Memory/World Bible cho một chương ('' = được phép). Xét CẢ completion.state lẫn status (mâu thuẫn => chặn).
   Chấp nhận thủ công chỉ hiệu lực với đúng nội dung đã chấp nhận (acceptedTextHash); sửa tiếp sau đó phải xác nhận lại. */
const _SHA_HASH_RE = /^sha256:[0-9a-f]{64}$/;
function chapterCanonBlockReason(ch) {
  if (!ch) return '';
  const cs = String(ch.completion && ch.completion.state || '').toUpperCase(), st = String(ch.status || '').toUpperCase();
  const bad = [cs, st].find(x => /^(INCOMPLETE|PAUSED|FAILED)$/.test(x));
  if (!bad) {
    /* V14.8.10: COMPLETE/canonEligible chỉ đúng với nội dung đã được kiểm tra. Nội dung đã đổi (hash lệch) mà chưa được kiểm tra lại => KHÔNG tin trạng thái cũ. Dữ liệu cũ không có textHash: không chặn (tương thích ngược). */
    const c0 = ch.completion;
    if (c0 && cs === 'COMPLETE' && typeof c0.textHash === 'string' && c0.textHash && c0.textHash !== chapterTextHash(ch.text)) return 'COMPLETE cũ (nội dung đã sửa sau lần kiểm tra — cần kiểm tra lại, không dùng trạng thái cũ)';
    return '';
  }
  const c = ch.completion || {};
  /* V14.8.8: chấp nhận thủ công chỉ hợp lệ khi ĐỒNG THỜI: userAccepted===true, có acceptedTextHash, không rỗng, đúng định dạng sha256:<64 hex>,
     và trùng CHÍNH XÁC chapterTextHash(nội dung hiện tại). Thiếu/sai/lệch => chặn (dữ liệu cũ thiếu hash = chưa xác minh, KHÔNG tự tạo hash thay người dùng). */
  if (c.userAccepted !== true) return bad;
  const h = c.acceptedTextHash;
  if (typeof h !== 'string' || !h) return bad + ' (chấp nhận thủ công cũ chưa có dấu nội dung — chưa xác minh, cần duyệt lại nội dung hiện tại)';
  if (!_SHA_HASH_RE.test(h)) return bad + ' (dấu nội dung đã chấp nhận sai định dạng — cần duyệt lại)';
  if (h !== chapterTextHash(ch.text)) return bad + ' (nội dung đã sửa sau khi bạn chấp nhận — cần xác nhận lại)';
  return '';
}
/* Vô hiệu hóa chấp nhận thủ công không còn hợp lệ (thiếu/sai/lệch hash). Giữ lịch sử, không đụng nội dung, không đổi state. Hàm thuần: trả completion mới hoặc null nếu không cần đổi. */
function invalidateStaleAcceptance(ch, now) {
  const c = ch && ch.completion; if (!c || c.userAccepted !== true) return null;
  const why = chapterCanonBlockReason(ch); if (!why || !/\(.*(chấp nhận|dấu nội dung)/.test(why)) return null;
  const hist = Array.isArray(c.history) ? c.history.slice() : []; hist.push({ at: Number(now) || 0, state: c.state || '', event: 'acceptance_invalidated', reason: why.slice(0, 200) });
  const out = Object.assign({}, c, { userAccepted: false, acceptanceInvalidated: { at: Number(now) || 0, reason: why.slice(0, 200) }, history: hist.slice(-20) });
  if (c.acceptedTextHash) { out.lastAcceptedTextHash = c.acceptedTextHash; delete out.acceptedTextHash; }
  return out;
}
/* V14.8.10 ĐỒNG BỘ CHỈ SỐ CUỐI từ VĂN BẢN HIỆN TẠI (nguồn chuẩn duy nhất). Gọi sau MỌI thao tác có thể đổi ch.text (sinh, viết tiếp, ghép cảnh, hậu xử lý, AI sửa, sửa tay, khôi phục bản cũ, nhập dữ liệu).
   - wordCount luôn = đếm trên ch.text (không lấy AdaptiveStats.words / SceneLedger.actualWords).
   - Nếu hash nội dung khác completion.textHash: vô hiệu chấp nhận thủ công cũ, chạy lại Completion Gate trên văn bản hiện tại, cập nhật textHash. KHÔNG bao giờ nâng INCOMPLETE/PAUSED/FAILED lên COMPLETE chỉ vì sửa chữ; COMPLETE cũ chỉ giữ nếu gate vẫn đạt với văn bản mới.
   - Không đụng ch.text, Memory, World Bible. Trả về {changed, words, hash, stale, downgraded, auditStale, fields}. Chương cũ không có completion: chỉ cập nhật wordCount. */
function syncChapterFinalMetrics(ch, st, opts) {
  opts = opts || {}; const now = Number(opts.now) || Date.now();
  if (!ch || typeof ch !== 'object') return { changed: false, fields: [] };
  const text = String(ch.text || ''), words = countWords(text), hash = chapterTextHash(text), fields = [];
  if (ch.wordCount !== words) { ch.wordCount = words; fields.push('wordCount'); }
  const sig = hash + ':' + words;
  const c0 = ch.completion, hadSig = ch.finalMetrics && ch.finalMetrics.sig === sig;
  let stale = false, downgraded = false;
  if (c0 && typeof c0 === 'object') {
    stale = !!(c0.textHash && c0.textHash !== hash);
    const acceptedStale = c0.userAccepted === true && c0.acceptedTextHash !== hash;
    if (stale || acceptedStale) {
      const hist = Array.isArray(c0.history) ? c0.history.slice() : [];
      let nc = Object.assign({}, c0);
      if (acceptedStale) { nc.userAccepted = false; nc.acceptanceInvalidated = { at: now, reason: 'nội dung đổi sau khi chấp nhận' }; if (nc.acceptedTextHash) { nc.lastAcceptedTextHash = nc.acceptedTextHash; delete nc.acceptedTextHash; } hist.push({ at: now, state: c0.state || '', event: 'acceptance_invalidated' }); fields.push('acceptance'); }
      if (stale) {
        const prev = String(c0.state || ch.status || '').toUpperCase(), policy = chapterWordPolicy(st);
        let re;
        if (/^(INCOMPLETE|PAUSED|FAILED)$/.test(prev)) {
          /* đã chưa hoàn tất: sửa chữ không nâng cấp; chỉ làm mới dấu nội dung + số từ + thêm lý do số từ nếu cần */
          const wp = evaluateWordPolicy(words, policy), reasons = (Array.isArray(c0.reasons) ? c0.reasons.slice() : []).filter(r => !/^(thiếu từ|vượt giới hạn cứng)/.test(String(r)));
          if (wp.belowMin) reasons.push('thiếu từ: ' + words + '/' + wp.min); if (wp.aboveHard) reasons.push('vượt giới hạn cứng: ' + words + '/' + wp.hardMax + ' từ');
          re = { state: prev, canonEligible: false, resumable: prev !== 'FAILED', reasons, warnings: Array.isArray(c0.warnings) ? c0.warnings : [], wordCount: words, wordPolicy: wp };
        } else {
          const stats = Object.assign({}, ch.adaptiveStats || {});
          re = decideChapterCompletion({ wordCount: words, policy, stats, staleLedger: true, truncated: !endsCleanly(text), timedOut: false });
          if (re.state !== 'COMPLETE') downgraded = true;
        }
        hist.push({ at: now, state: re.state, event: 'recomputed_after_edit', words, reasons: (re.reasons || []).slice(0, 6) });
        nc = Object.assign(nc, re, { textHash: hash, checkedAt: now, editedSinceCheck: true, previousState: prev, history: hist.slice(-20) });
        fields.push('completion');
        if (re.state !== 'COMPLETE' && ch.status !== re.state) { ch.status = re.state; fields.push('status'); }
        if (ch.truncated === true && endsCleanly(text)) { ch.truncated = false; fields.push('truncated'); }
      } else nc.history = hist.slice(-20);
      ch.completion = nc;
    }
  }
  if (ch.adaptiveStats && typeof ch.adaptiveStats === 'object' && ch.adaptiveStats.finalWords !== words) { ch.adaptiveStats.finalWords = words; }   // thống kê sinh giữ nguyên .words; chỉ thêm số từ cuối
  const auditStale = !!(ch.postWriteAudit && Number(ch.postWriteAudit.wordCount) !== words) || (stale && !!ch.postWriteAudit);
  ch.finalMetrics = { sig, words, hash, at: hadSig && ch.finalMetrics ? ch.finalMetrics.at : now };
  return { changed: fields.length > 0, words, hash, stale, downgraded, auditStale, fields };
}

/* V14.8.10 TRẠNG THÁI HẬU KỲ — tổng hợp từ trạng thái THỰC của từng tác vụ (không mảng rỗng mặc định).
   Bắt buộc: NV, Thế giới, Status, Memory, Summary, Continuity. Tùy chọn: Scene, Gợi ý chương sau.
   Trạng thái tác vụ: DONE | FAILED (bắt buộc lỗi) | OPTIONAL_FAILED (tùy chọn lỗi) | SKIPPED.
   overall: DONE | DONE_WITH_WARNINGS (chỉ tác vụ tùy chọn lỗi) | PARTIAL (có tác vụ bắt buộc lỗi) | FAILED (toàn bộ bắt buộc lỗi hoặc gói hậu kỳ lỗi). */
const POSTPROCESS_MANDATORY = ['Summary', 'NV', 'Thế giới', 'Status', 'Memory', 'Continuity'];
const POSTPROCESS_OPTIONAL = ['Scene', 'Gợi ý chương sau'];
function postProcessTaskStatus(label, ok, skipped) {
  if (skipped) return 'SKIPPED';
  if (ok) return 'DONE';
  return POSTPROCESS_OPTIONAL.indexOf(label) >= 0 ? 'OPTIONAL_FAILED' : 'FAILED';
}
/* Ghi một tác vụ: giữ lịch sử retry; thành công sau lỗi => trạng thái cuối DONE + không còn lỗi cũ (lỗi cũ nằm trong history). Hàm thuần: trả entry mới. */
function recordPostProcessTask(prev, label, ok, info) {
  info = info || {}; const p = prev && typeof prev === 'object' ? prev : {}, now = Number(info.now) || Date.now();
  const status = postProcessTaskStatus(label, !!ok, info.skipped === true), hist = Array.isArray(p.history) ? p.history.slice() : [];
  if (p.status && (p.status !== status || p.error)) hist.push({ at: Number(p.finishedAt) || 0, status: p.status, error: p.error || null });
  return { status, finishedAt: now, error: (status === 'DONE' || status === 'SKIPPED') ? null : (info.error ? String(info.error).slice(0, 300) : null), attempts: (Number(p.attempts) || 0) + (info.skipped ? 0 : 1), history: hist.slice(-10) };
}
function summarizePostProcessTasks(tasks, opts) {
  opts = opts || {}; const t = tasks && typeof tasks === 'object' ? tasks : {};
  const failedTasks = [], optionalFailedTasks = [], skippedTasks = [], doneTasks = [];
  Object.keys(t).forEach(k => {
    const raw = String(t[k] && t[k].status || '').toUpperCase(), opt = POSTPROCESS_OPTIONAL.indexOf(k) >= 0;
    if (raw === 'DONE') doneTasks.push(k); else if (raw === 'SKIPPED') skippedTasks.push(k);
    else if (raw === 'FAILED' || raw === 'OPTIONAL_FAILED') (opt ? optionalFailedTasks : failedTasks).push(k);
  });
  const mandatoryKnown = POSTPROCESS_MANDATORY.filter(k => t[k]);
  const allMandatoryFailed = mandatoryKnown.length > 0 && mandatoryKnown.every(k => failedTasks.indexOf(k) >= 0);
  let overall = 'DONE';
  if (opts.packageFailed === true || allMandatoryFailed) overall = 'FAILED';
  else if (failedTasks.length) overall = 'PARTIAL';
  else if (optionalFailedTasks.length) overall = 'DONE_WITH_WARNINGS';
  return { overall, status: overall === 'DONE_WITH_WARNINGS' ? 'DONE' : overall, failedTasks, optionalFailedTasks, skippedTasks, doneTasks };
}

/* Ghi nhận chấp nhận thủ công: KHÔNG đổi state thành COMPLETE, giữ lý do lỗi + lịch sử. Hàm thuần: trả về completion mới. */
function applyManualAcceptance(ch, now) {
  const c = Object.assign({}, ch && ch.completion || {});
  const hist = Array.isArray(c.history) ? c.history.slice() : [];
  hist.push({ at: Number(now) || 0, state: c.state || String(ch && ch.status || ''), reasons: Array.isArray(c.reasons) ? c.reasons.slice() : [], event: 'user_accepted' });
  return Object.assign(c, { userAccepted: true, acceptedBy: 'user', acceptedAt: Number(now) || 0, acceptedTextHash: chapterTextHash(ch && ch.text), history: hist.slice(-20) });
}

/* V14.8.2 SCENE WORD LEDGER — sổ cái từ theo scene. Hàm thuần, dựng từ dữ liệu pipeline đã có (không gọi model để đếm).
   Mỗi scene theo kế hoạch có đúng một dòng: sceneId, targetWords, actualWords (đếm trên văn bản đã dọn), status, retryCount,
   checkpoint (điền ở V14.8.3), completedBeats, missingBeats, shortfall. Scene chưa viết (hết giờ/dừng) ghi 'pending'. */
function buildSceneLedger(scenes, telemetry, pieces, pieceScene, beatLedger) {
  const list = Array.isArray(scenes) ? scenes : [], tel = {}, bl = beatLedger || {};
  (telemetry || []).forEach(m => { if (m && m.sceneId != null) tel[m.sceneId] = m; });
  const out = [];
  list.forEach((sc, i) => {
    const pi = (pieceScene || []).indexOf(i), text = pi >= 0 ? String((pieces || [])[pi] || '') : '';
    const m = tel[sc && sc.id] || {}, target = Math.max(0, Number(sc && sc.targetWords) || 0), actual = text ? countWords(text) : 0;
    const items = Array.isArray(sc && sc.outlineItems) ? sc.outlineItems : [];
    const completed = items.filter(n => bl[n] && bl[n].done), missing = items.filter(n => !(bl[n] && bl[n].done));
    let status = text && m.truncated ? 'truncated' : text ? (m.status === 'kept_with_warning' || m.status === 'patched' ? m.status : 'accepted') : (m.status === 'rejected' ? 'rejected' : 'pending');
    out.push({
      sceneId: (sc && sc.id) != null ? sc.id : 'scene' + (i + 1), index: i, targetWords: target, actualWords: actual, status,
      retryCount: Number(m.retries) || 0, attempts: Number(m.attempts) || 0, continuations: Number(m.continuations) || 0, truncated: !!m.truncated && !!text, lifecycle: m.lifecycle || null, lifecycleReason: m.lifecycleReason || null, finishReason: m.finishReason || null, restored: !!m.restored, checkpoint: m.restored ? 'restored' : null,
      completedBeats: completed, missingBeats: text ? missing : items.slice(),
      shortfall: text && target > 0 ? Math.max(0, target - actual) : (text ? 0 : target),
      short: !!(text && target > 0 && actual < target * 0.8),
      minWords: Math.max(0, Number(sc && sc.minWords) || 0), targetKind: (sc && (sc.targetKind === 'soft' || sc.softTarget === true)) ? 'soft' : 'required', allowShort: !!(sc && sc.allowShort === true)   // V14.8.8: thuộc tính chính sách scene ngắn (chỉ đọc từ Scene Graph, không đoán)
    });
  });
  return out;
}
function sceneLedgerSummary(ledger) {
  const l = Array.isArray(ledger) ? ledger : [];
  return {
    scenes: l.length, written: l.filter(x => x.actualWords > 0).length, pending: l.filter(x => x.status === 'pending' || x.status === 'rejected').length,
    shortScenes: l.filter(x => x.short).map(x => x.sceneId),
    targetWords: l.reduce((a, x) => a + x.targetWords, 0), actualWords: l.reduce((a, x) => a + x.actualWords, 0)
  };
}

/* V14.8.3 CHECKPOINT & RESUME — sau mỗi scene xong lưu {kế hoạch, các scene đã xong}; chạy lại thì khôi phục, KHÔNG viết lại scene đã xong.
   Hàm thuần. Không dùng timer. Chữ ký (sig) gắn checkpoint với đúng chương + Outline + mục tiêu, để không dán nhầm sang chương khác. */
function makeResumeSignature(parts) {
  const str = JSON.stringify(parts || {}); let h = 5381;
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
  return 'cp' + (h >>> 0).toString(36) + '_' + str.length.toString(36);
}
/* V14.8.6 Chữ ký checkpoint: chương + Outline/gợi ý/mệnh lệnh, mục tiêu độ dài, phiên bản Canon, hồ sơ nhân vật LIÊN QUAN (nhân vật chính + người
   được nhắc trong brief/đuôi chương trước), World Bible, dấu kiểm tra nội dung chương trước, và các thiết lập ảnh hưởng kế hoạch/định tuyến model.
   Bất kỳ thành phần nào đổi -> checkpoint cũ không hợp lệ. Trả về từng thành phần để báo đúng lý do. */
function _resumeHash(x) {
  const str = typeof x === 'string' ? x : JSON.stringify(x == null ? '' : x); let h = 5381;
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36) + '.' + str.length.toString(36);
}
function chapterResumeSigParts(st, chapterNumber, extra) {
  st = st || {}; extra = extra || {};
  const chs = Array.isArray(st.chapters) ? st.chapters : [], n = Number(chapterNumber) || (chs.length + 1), prev = chs[n - 2] || null;
  const prevText = String(prev && prev.text || '');
  const hay = normalizeName([st.chapterOutline, st.nextChapterHint, st.directive, prevText.slice(-1500)].join(' '));
  const mainName = normalizeName(st.mainCharProfile && st.mainCharProfile.name || '');
  const chars = (Array.isArray(st.characters) ? st.characters : []).filter(c => c && c.name && (normalizeName(c.name) === mainName || hay.indexOf(normalizeName(c.name)) >= 0))
    .map(c => [c.name, c.age, c.gender, c.role, c.status, c.faction, c.goals, c.secret, c.speech, c.appearance, c.relationships || c.relations || []]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  const canon = Math.max(Number(st.canonVersion) || 0, ...chs.map(c => Number(c && c.sync && c.sync.canonVersion) || 0));
  return {
    chapter: n,
    plan: _resumeHash({ o: String(st.chapterOutline || '').slice(0, 4000), h: String(st.nextChapterHint || '').slice(0, 800), d: String(st.directive || '').slice(0, 800) }),
    target: chapterWordLimits(st).target, canon,
    world: _resumeHash({ ws: st.worldSetting, wr: st.worldRules, wd: st.worldDescription, lb: st.lorebook, mp: st.mainCharProfile, lock: st.storyBibleLocked }),
    characters: _resumeHash(chars),
    sigv: 2,   // V14.8.7: chữ ký phiên bản 2 (dấu SHA-256 toàn bộ chương trước). Checkpoint thuật toán cũ không xác minh được -> bị bỏ.
    prev: _resumeHash({ h: chapterTextHash(prevText), st: prev && prev.status }),
    settings: _resumeHash({ model: st.model, nsfwModel: extra.modelNsfw != null ? extra.modelNsfw : st.modelNsfw, mode: st.nsfwMode, mature: !!st.mature, focus: st.chapterMatureFocus, explicit: st.explicitLevel, desc: st.descriptionLevel, adv: _resumeHash(st.advancedRules || ''), cw: [st.minChapterWords, st.maxChapterWords] })
  };
}
function chapterResumeSig(st, chapterNumber, extra) { return makeResumeSignature(chapterResumeSigParts(st, chapterNumber, extra)); }
const RESUME_PART_LABEL = { chapter: 'số chương', plan: 'Outline/gợi ý/mệnh lệnh', target: 'mục tiêu độ dài', canon: 'phiên bản Canon', world: 'World Bible', characters: 'hồ sơ nhân vật liên quan', prev: 'nội dung chương trước', settings: 'thiết lập/model' };
function diffResumeParts(oldParts, newParts) {
  if (!oldParts || !newParts) return [];
  if (oldParts.sigv !== newParts.sigv) return ['chữ ký checkpoint thuật toán cũ — không xác minh được (cần tạo checkpoint mới)'];
  return Object.keys(RESUME_PART_LABEL).filter(k => String(oldParts[k]) !== String(newParts[k])).map(k => RESUME_PART_LABEL[k]);
}
function validateResumeCheckpoint(cp, sig) {
  try {
    if (!cp || cp.v !== 1 || !cp.graph || !Array.isArray(cp.graph.scenes) || !cp.graph.scenes.length || cp.graph.scenes.length > 8) return null;
    if (!sig || !cp.sig || cp.sig !== sig) return null;   // V14.8.7: không có chữ ký hoặc lệch chữ ký => không xác minh được => KHÔNG dùng
    const sc = Array.isArray(cp.scenes) ? cp.scenes : []; if (!sc.length || sc.length > cp.graph.scenes.length) return null;
    for (let k = 0; k < sc.length; k++) { if (!sc[k] || sc[k].index !== k || typeof sc[k].text !== 'string' || countWords(sc[k].text) < 30) return null; }
    return { v: 1, sig: cp.sig || '', seq: sc.length, savedAt: Number(cp.savedAt) || 0, graph: cp.graph, scenes: sc, beatLedger: (cp.beatLedger && typeof cp.beatLedger === 'object') ? cp.beatLedger : {} };
  } catch (_) { return null; }
}
/* V14.8.8 Xác minh checkpoint cho MỘT job — nguồn dữ liệu có thẩm quyền là storyState mà worker sắp dùng để viết (KHÔNG phải resumeSig/resumeParts client gửi kèm).
   Worker tự tính lại chữ ký + từng thành phần bằng đúng chapterResumeSigParts() ở trên; chỉ TIN khi cả 5 điều kiện đạt:
   (1) cấu trúc + chữ ký checkpoint == chữ ký tính lại; (2) phiên bản chữ ký được hỗ trợ (sigv 2); (3) MỌI thành phần parts khớp thành phần tính lại;
   (4) số chương của checkpoint == chương của job; (5) macOk: checkpoint do chính server ký (HMAC) và chưa bị sửa. Trả {trusted, reasons[]}. Hàm thuần. */
function _stableStringify(x) {
  if (x === null || typeof x !== 'object') return JSON.stringify(x === undefined ? null : x);
  if (Array.isArray(x)) return '[' + x.map(_stableStringify).join(',') + ']';
  return '{' + Object.keys(x).sort().map(k => JSON.stringify(k) + ':' + _stableStringify(x[k])).join(',') + '}';
}
function checkpointMacPayload(cp) {
  cp = cp || {};
  return _stableStringify({ v: cp.v, sig: cp.sig, parts: cp.parts || null, chapter: cp.chapter, origin: cp.originJobId || '', seq: cp.seq, savedAt: cp.savedAt, graph: cp.graph || null, scenes: cp.scenes || [], beatLedger: cp.beatLedger || {} });
}
function verifyResumeForJob(cp, state, chapterNumber, extra, macOk, macNote) {
  const reasons = [];
  if (!cp || typeof cp !== 'object') return { trusted: false, reasons: ['không có checkpoint'] };
  const exParts = chapterResumeSigParts(state, chapterNumber, extra), exSig = makeResumeSignature(exParts);
  if (!cp.sig || typeof cp.sig !== 'string') reasons.push('checkpoint không có chữ ký');
  else if (cp.sig !== exSig) reasons.push('chữ ký không khớp dữ liệu hiện tại' + (cp.parts && typeof cp.parts === 'object' ? ': ' + (diffResumeParts(cp.parts, exParts).join(', ') || 'không rõ thành phần') : ''));
  if (!cp.parts || typeof cp.parts !== 'object') reasons.push('checkpoint không có resumeParts');
  else {
    if (cp.parts.sigv !== 2) reasons.push('phiên bản chữ ký không được hỗ trợ (sigv=' + cp.parts.sigv + ')');
    Object.keys(exParts).forEach(k => { if (String(cp.parts[k]) !== String(exParts[k])) reasons.push('thành phần "' + (RESUME_PART_LABEL[k] || k) + '" không khớp'); });
    if (Number(cp.parts.chapter) !== Number(chapterNumber)) reasons.push('sai chương (checkpoint ' + cp.parts.chapter + ' / job ' + chapterNumber + ')');
  }
  if (cp.chapter != null && Number(cp.chapter) !== Number(chapterNumber)) reasons.push('sai chương (cp.chapter)');
  if (!validateResumeCheckpoint(cp, exSig) && !reasons.length) reasons.push('cấu trúc checkpoint không hợp lệ');
  if (!macOk) reasons.push(macNote || 'checkpoint không được xác thực bởi server (thiếu/sai chữ ký HMAC) — có thể do client tự tạo hoặc bị sửa');
  return { trusted: reasons.length === 0, reasons, expectedSig: exSig };
}
/* Kiểm version: chỉ ghi checkpoint mới khi nó mới hơn bản đang lưu (cùng sig -> nhiều scene hơn; khác sig -> savedAt mới hơn). */
function shouldReplaceCheckpoint(stored, incoming) {
  if (!incoming || incoming.v !== 1) return false;
  if (!stored || stored.v !== 1) return true;
  if (stored.sig === incoming.sig) return (Array.isArray(incoming.scenes) ? incoming.scenes.length : 0) > (Array.isArray(stored.scenes) ? stored.scenes.length : 0);
  return (Number(incoming.savedAt) || 0) >= (Number(stored.savedAt) || 0);
}

/* V14.8.5 FINAL QUALITY GATE — 10 kiểm tra cuối chương, mỗi lỗi gắn với sceneId. Hàm thuần, KHÔNG gọi model.
   Cứng (chặn Canon): minWords, requiredScenes, requiredBeats, noRepetition, noEnglishLeak, noDegeneration, sensibleEnding.
   Mềm (cảnh báo): timeContinuity, characterConsistency, noEventsAfterEnding. */
const FINAL_GATE_HARD = ['minWords', 'requiredScenes', 'requiredBeats', 'noRepetition', 'noEnglishLeak', 'noDegeneration', 'sensibleEnding'];
function runFinalQualityGate(info) {
  info = info || {};
  const text = String(info.text || ''), pieces = Array.isArray(info.pieces) ? info.pieces : [], pieceScene = Array.isArray(info.pieceScene) ? info.pieceScene : [];
  const defs = Array.isArray(info.graphScenes) ? info.graphScenes : [], ledger = Array.isArray(info.ledger) ? info.ledger : [];
  const sid = k => { const d = defs[pieceScene[k]]; return d && d.id != null ? d.id : 'scene' + ((pieceScene[k] || 0) + 1); };
  const checks = [], add = (id, ok, detail, ids) => checks.push({ id, pass: !!ok, hard: FINAL_GATE_HARD.indexOf(id) >= 0, detail: ok ? '' : String(detail || '').slice(0, 220), sceneIds: ok ? [] : Array.from(new Set(ids || [])) });
  const words = countWords(text), minAccept = Math.max(0, Number(info.minAccept) || 0);
  add('minWords', !minAccept || words >= minAccept, 'thiếu từ: ' + words + '/' + minAccept, ledger.filter(x => x.short).map(x => x.sceneId));
  const pend = ledger.filter(x => x.status === 'pending' || x.status === 'rejected').map(x => x.sceneId);
  add('requiredScenes', !pend.length && (!defs.length || pieces.length >= defs.length), 'scene chưa viết: ' + pend.join(', '), pend);
  const missScenes = ledger.filter(x => x.actualWords > 0 && x.missingBeats && x.missingBeats.length).map(x => x.sceneId);
  const outMiss = Array.isArray(info.outlineMissing) ? info.outlineMissing : [];
  add('requiredBeats', !missScenes.length && !outMiss.length, 'thiếu sự kiện bắt buộc (' + (outMiss.length || missScenes.length) + ')', missScenes);
  const seen = new Map(), dupIds = [];
  pieces.forEach((pc, k) => String(pc || '').split(/\n{2,}/).forEach(para => { const key = normalizeName(para); if (key.length < 60) return; if (seen.has(key) && seen.get(key) !== k) dupIds.push(sid(k)); else if (!seen.has(key)) seen.set(key, k); }));
  add('noRepetition', !dupIds.length, 'đoạn lặp lại giữa các scene', dupIds);
  const engIds = []; pieces.forEach((pc, k) => { if (removeEnglishLeaksDetailed(pc).removed.length) engIds.push(sid(k)); });
  add('noEnglishLeak', !engIds.length, 'lọt tiếng Anh', engIds);
  const degIds = []; pieces.forEach((pc, k) => { if (degenerationCheck(pc).bad) degIds.push(sid(k)); });
  const truncIds = Array.isArray(info.truncatedScenes) ? info.truncatedScenes.slice() : []; truncIds.forEach(x => { if (degIds.indexOf(x) < 0) degIds.push(x); });   // V14.8.6: scene bị cắt (finish_reason=length) cũng là lỗi cứng, kèm sceneId
  const lastP = pieces.length ? String(pieces[pieces.length - 1]) : text;
  add('noDegeneration', !degIds.length, 'văn bản suy biến/lặp cụm', degIds);
  const endOk = endsCleanly(text) && countWords(lastP) >= 1;   // đoạn kết ngắn (câu thoại/1 dòng) là hợp lệ; chỉ chặn khi kết bị cắt giữa câu
  add('sensibleEnding', endOk, 'kết chương bị cắt giữa câu', pieces.length ? [sid(pieces.length - 1)] : []);
  const timeIds = []; pieces.forEach((pc, k) => { const m = String(pc).match(/\b\d{1,2}\s*(?:giờ|h)\s*\d{0,2}|\b\d{1,2}:\d{2}\b/gi); if (m && m.length > 2) timeIds.push(sid(k)); });
  add('timeContinuity', !timeIds.length, 'quá 2 mốc giờ cụ thể trong một scene', timeIds);
  const chIds = []; if (info.contract) pieces.forEach((pc, k) => { const v = validateSceneTextAgainstContract(pc, info.contract); if (v && v.errors && v.errors.length) chIds.push(sid(k)); });
  add('characterConsistency', !chIds.length, 'nhân vật/cast lệch hợp đồng chương', chIds);
  /* V14.8.6: nội dung SAU đoạn kết. Dư âm hợp lệ (đoạn ngắn sau điểm neo) được phép và KHÔNG bao giờ bị tự xóa; chỉ báo lỗi khi
     (a) có dấu hiệu kết chương tường minh (HẾT CHƯƠNG/Còn tiếp/…) mà phía sau vẫn còn nhiều chữ, hoặc (b) điểm neo kết đã đạt từ lâu và phía sau còn > 350 từ. */
  let afterIds = [], afterWhy = '';
  const MARK = /^\s*(?:[-–—*_=\s]*)(?:hết\s*chương|hết\s*phần|\(?hết\)?|còn\s*tiếp|to\s*be\s*continued|the\s*end)\b/i;
  pieces.forEach((pc, k) => {
    const paras = String(pc || '').split(/\n+/);
    for (let q = 0; q < paras.length; q++) if (MARK.test(paras[q]) && countWords(paras.slice(q + 1).join(' ')) + (pieces.slice(k + 1).reduce((a, x) => a + countWords(x), 0)) > 80) { afterIds.push(sid(k)); afterWhy = 'có dấu hiệu kết chương nhưng còn viết tiếp phía sau'; break; }
  });
  const anchor = String(info.endingAnchor || '');
  if (!afterIds.length && anchor && text.length > 2000 && pieces.length) {
    const cut = Math.floor(text.length * 0.7), early = text.slice(0, cut);
    if (endingAnchorReached(early, anchor) && !endingAnchorReached(text.slice(0, Math.floor(text.length * 0.4)), anchor) && countWords(text.slice(cut)) > 350) { afterIds.push(sid(pieces.length - 1)); afterWhy = 'điểm neo kết đã đạt từ trước nhưng truyện còn viết tiếp > 350 từ'; }
  }
  add('noEventsAfterEnding', !afterIds.length, afterWhy || 'có nội dung sau đoạn kết', afterIds);
  const failed = checks.filter(c => !c.pass), hardFail = failed.filter(c => c.hard);
  const ids = []; failed.forEach(c => c.sceneIds.forEach(x => { if (ids.indexOf(x) < 0) ids.push(x); }));
  return { pass: !hardFail.length, hardFail: hardFail.map(c => c.id), softFail: failed.filter(c => !c.hard).map(c => c.id), failedScenes: ids, checks };
}
/* Sửa XÁC ĐỊNH (không gọi model, không viết lại chương) đúng scene lỗi: lọt tiếng Anh, đoạn lặp, văn suy biến. Trả về văn bản mới + danh sách scene đã sửa. */
function repairFailedScenes(text, pieces, pieceScene, graphScenes, gate, cleanFn) {
  text = String(text || ''); const fixed = [], seen = new Set(); const defs = graphScenes || [];
  const idsOf = n => { const c = (gate.checks || []).find(x => x.id === n); return c && !c.pass ? c.sceneIds : []; };   // V14.8.6: mỗi kiểu sửa CHỈ áp cho scene thật sự lỗi mục đó
  const engIds = idsOf('noEnglishLeak'), repIds = idsOf('noRepetition'), degIds = idsOf('noDegeneration');
  (pieces || []).forEach((pc, k) => {
    const id = (defs[pieceScene[k]] || {}).id; let np = String(pc || '');
    if (engIds.indexOf(id) >= 0) np = removeEnglishLeaks(np);
    if (repIds.indexOf(id) >= 0) np = np.split(/\n{2,}/).filter(para => { const key = normalizeName(para); if (key.length < 60) return true; if (seen.has(key)) return false; seen.add(key); return true; }).join('\n\n');
    else String(np).split(/\n{2,}/).forEach(para => { const key = normalizeName(para); if (key.length >= 60) seen.add(key); });
    if (degIds.indexOf(id) >= 0 && degenerationCheck(np).bad) { const sv = salvageBeforeDegeneration(np); if (countWords(sv) >= 100 && !degenerationCheck(sv).bad) np = sv; }   // chỉ cắt phần suy biến của ĐÚNG scene đó
    if (np !== pc) {
      const old2 = typeof cleanFn === 'function' ? cleanFn(String(pc)).trim() : String(pc);
      const hit = text.indexOf(pc) >= 0 ? pc : (old2 && text.indexOf(old2) >= 0 ? old2 : '');
      if (hit && countWords(np) >= 30) { text = text.replace(hit, () => np.trim()).replace(/\n{3,}/g, '\n\n'); pieces[k] = np; fixed.push(id); }
    }
  });
  return { text, fixed };
}

function compactSceneTail(text, maxChars) {
  const t = String(text || '').trim();
  const cap = Number(maxChars) || 2400;
  return t.length <= cap ? t : t.slice(-cap);
}

/* V14.5.11: HỒ SƠ NHÂN VẬT CHO SCENE. Trước đây prompt viết scene (adaptive) CHỈ có tên trong ALLOWED CAST — không có chức vụ, nhà ở, mức sống, tính cách —
   nên model tự bịa (thư ký riêng chủ tịch thành giúp việc, căn hộ cao cấp thành nhà tồi tàn) rồi Gate bắt lỗi "vượt hồ sơ". Khối này đưa hồ sơ của đúng các nhân vật có mặt trong scene vào prompt. */
const SCENE_PROFILE_FIELDS = [['position', 'chức vụ/địa vị', 70], ['occupation', 'nghề', 60], ['role', 'vai trò', 60], ['faction', 'tổ chức', 50], ['age', 'tuổi', 12], ['gender', 'giới tính', 14],
  ['maritalStatus', 'hôn nhân', 30], ['spouseName', 'người yêu/phối ngẫu', 40], ['residence', 'nơi ở', 90], ['home', 'nơi ở', 90], ['housing', 'nơi ở', 90], ['currentLocation', 'đang ở', 60],
  ['wealth', 'tài sản/mức sống', 70], ['assets', 'tài sản', 70], ['income', 'thu nhập', 50], ['notes', 'ghi chú hồ sơ', 220], ['appearance', 'ngoại hình', 320], ['height', 'chiều cao', 24], ['bodyType', 'dáng người', 50], ['measurements', 'SỐ ĐO', 90], ['hair', 'tóc', 40], ['eyes', 'mắt', 30], ['skin', 'da', 30], ['voice', 'giọng', 40], ['scent', 'mùi', 30], ['style', 'phong cách ăn mặc', 60], ['scars', 'sẹo', 40], ['tattoos', 'xăm', 40], ['personality', 'tính cách', 160], ['weakness', 'điểm yếu', 70], ['fear', 'nỗi sợ', 70], ['strength', 'điểm mạnh', 70],
  ['speech', 'cách nói', 70], ['goals', 'mục tiêu', 70], ['relevanceToMC', 'quan hệ với NVC', 70]];
/* V14.7.4: neo ngoại hình cho đường viết từng scene (trước đây chỉ đường viết thường có): hồ sơ hình thể phải ra được thành chữ cụ thể. */
/* V14.7.13: văn chương thân thể. Các neo trước đây ép "bằng con số" nên văn bản đọc như báo cáo ("dài 25 cm", "84-60-88"). Số liệu hồ sơ nay là dữ kiện ngầm cần DỊCH thành hình ảnh/cảm giác/tương phản. */
const BODY_PROSE_CRAFT = 'VĂN CHƯƠNG THÂN THỂ — số đo/kích thước trong hồ sơ là DỮ KIỆN NGẦM, không phải câu để đọc ra. Cấm báo cáo khô kiểu "cao 1m68, 84-60-88", "dài 25 cm". Hãy để thân thể tự kể chuyện qua hình ảnh, cảm giác và tương phản: (1) hình ảnh vật thể/thiên nhiên hợp tông truyện, ưu tiên ẩn dụ/so sánh TRỰC TIẾP, hạn chế chữ "như/giống như" (tối đa 2 lần mỗi cảnh): eo nhỏ đến mức một vòng tay ôm trọn, thân gân guốc to bằng cổ tay, bầu ngực căng tròn quả chín...; (2) qua cảm nhận của người nhìn/chạm: ánh mắt dừng ở đâu, bàn tay bị nuốt chìm, trọng lượng, độ nóng, độ mềm/cứng, mùi, tiếng thở; (3) qua chuyển động và vải: bước đi rung nhẹ, vải căng/xô lệch/ướt/nút áo bị đẩy; (4) tương phản (eo nhỏ – hông nở, vẻ lạnh lùng – thân thể run rẩy, da trắng – vết đỏ). Mỗi bộ phận quan trọng tả thành một cụm 2–4 câu liền mạch, giàu giác quan, rồi mới tiếp tục hành động; con số nếu cần chỉ thoáng một lần và nằm trong hình ảnh (vd "to bằng cổ tay", "dài gần hai gang tay"), không nhắc lại. Chỉ lần ĐẦU một bộ phận/đặc điểm xuất hiện mới tả đầy đủ; các lần sau chỉ nhắc bằng MỘT chi tiết mới hoặc cảm giác (chạm, nặng, nóng, run), đổi hẳn góc nhìn/hình ảnh, không lặp lại hình dáng hay con số đã nêu.';
const SCENE_APPEARANCE_ANCHOR = 'NEO NGOẠI HÌNH — người đọc phải hình dung được thân thể nhân vật: tả KỸ ở lần đầu tiên nhân vật xuất hiện trong truyện, nhắc NGẮN ở lần xuất hiện thứ hai, rồi thôi (và tả lại ngắn khi quay lại sau ≥ 6 chương vắng), hoặc khi trang phục/thân thể THAY ĐỔI, dựng chiều cao, dáng, kích thước/số đo, tóc-mắt-da ĐÚNG theo HỒ SƠ KHÓA thành hình ảnh cụ thể (không đọc số đo như báo cáo). Cấm tính từ trống đứng thay cho hình thể ("căng thẳng", "bó sát", "quyến rũ", "đầy đặn", "cao ráo"): phải gắn với phần cơ thể và một hình ảnh/cảm giác cụ thể; trang phục tả kèm cách nó ôm/hở/xô lệch trên đúng phần thân thể đó. Mục hồ sơ nào trống thì tự đặt chi tiết hợp lý và giữ nhất quán về sau. CHỐNG LẶP: nhân vật gắn nhãn ĐÃ GIỚI THIỆU thì TUYỆT ĐỐI không nhắc lại chiều cao/cân nặng/số đo/dáng đã tả, không mở scene hay chương bằng đoạn tả hình thể; số liệu hồ sơ chỉ để giữ nhất quán, không phải để đọc lại — khi cần nhắc lại ngoại hình, chỉ thêm 1–2 chi tiết thân thể/vẻ ngoài MỚI (KHÔNG bắt buộc mỗi scene), cụ thể (đường nét, chất da, nếp vải, dấu vết, mùi, ánh sáng trên da/tóc) gắn với hành động hoặc trạng thái hiện tại, khác hẳn hình ảnh đã dùng — để người đọc luôn hình dung được nhân vật, không phải chỉ nhớ số đo. ' + BODY_PROSE_CRAFT;
/* V14.7.10: hồ sơ 18+ (đặc điểm cơ thể/kích thước, sở thích, giới hạn) trước đây KHÔNG vào prompt viết từng scene nên cảnh nóng không có dữ kiện để tả,
   và không có chỉ dẫn tả phản ứng người chứng kiến (chỉ "to lớn"). Nay: scene nóng của truyện 18+ nhận các trường này + neo tả cụ thể. */
const SCENE_ADULT_PROFILE_FIELDS = [['sexualExperience', 'đặc điểm/kinh nghiệm 18+', 320], ['preferences', 'sở thích 18+', 140], ['boundaries', 'giới hạn', 90], ['taboos', 'cấm kỵ', 80], ['attractionToMC', 'hấp dẫn với NVC', 90], ['tensionWithMC', 'căng thẳng với NVC', 90]];
/* V14.7.14: cảnh nóng phải tả TỪNG HÀNH ĐỘNG (lực, tốc độ, cảm giác da thịt, âm thanh, phản ứng cơ thể) theo nhịp chậm, không tóm tắt. */
const EROTIC_ACTION_CRAFT = 'TẢ TỪNG HÀNH ĐỘNG 18+ (gợi ý tay nghề — KHÔNG bắt buộc đủ mọi lớp trong mọi cảnh) — khi tả hành động tình dục giữa các nhân vật trưởng thành đồng thuận, chọn những lớp hợp với khoảnh khắc: ai làm gì, ở đâu trên cơ thể; LỰC và TỐC ĐỘ (nhẹ/mạnh, chậm/dồn dập, dừng một nhịp rồi mới tiếp); CẢM GIÁC DA THỊT (ấm, ướt, nóng, trơn, siết, tê, co thắt); ÂM THANH (hơi thở, rên, tiếng da, lời bật ra); PHẢN ỨNG CƠ THỂ (run, cong người, siết, co ngón chân, da nổi gai). Không cần đủ năm lớp ở mỗi hành động; có thể dồn vào một lớp khi nó là trọng tâm của khoảnh khắc. Đi theo trình tự tự nhiên của cảnh, không nhảy cóc, không thay bằng "họ làm tình" khi cảnh cần chi tiết, không gộp nhiều hành động vào một câu khi cần chậm. Đổi cách tả giữa các hành động, tránh lặp mẫu câu; thoại ngắn và nội tâm chỉ xen khi hợp vai. Phản ứng cơ thể KHÔNG thay cho sự đồng thuận: đồng thuận thể hiện qua lời nói, cử chỉ và sự chủ động đáp lại của các nhân vật.';
/* V14.7.16: cảnh nóng dài cần NỘI TÂM + HỒI TƯỞNG xen kẽ và KHÔNG bị cắt sang cảnh khác (tu luyện, họp...) khi chưa tới cao trào. */
const EROTIC_INNER_CRAFT = 'NỘI TÂM VÀ MẠCH CẢNH 18+ (gợi ý tay nghề, tùy cảnh) — cảnh nóng dài nên có hơi thở con người chứ không chỉ hành động và âm thanh. Có thể xen kẽ nhịp hành động → nội tâm → hành động khi hợp; nội tâm của MỘT hoặc CẢ HAI phía tùy vai và điểm nhìn, không bắt cân bằng và không ép tỷ lệ nào. Có thể dùng câu nghĩ thầm ngắn hoặc một mảnh HỒI TƯỞNG 1–3 câu đúng lúc (ngày đầu gặp, lời hứa cũ...) và kết lại bằng hành động/cảm giác hiện tại. Không giải thích cảm xúc thay nhân vật. KHÔNG CẮT CẢNH: khi cảnh nóng còn đang diễn ra và tác giả chưa muốn kết, không chuyển sang địa điểm/sự kiện/nhân vật khác (tu luyện, họp, nhân vật phụ...). Mọi beat khác (phát hiện tin nhắn, bước chân tuần tra...) phải LỒNG vào ngay trong cảnh — thành cảm nhận, suy nghĩ, tiếng động xen vào — hoặc đặt SAU khi cảnh nóng đã kết thúc (hoặc sang scene/chương sau nếu tác giả ghi cảnh còn tiếp).';
/* V14.7.17: cung cảm xúc (kháng cự → cơ thể phản bội → điểm gãy → day dứt) và kỹ thuật điều khiển nhịp/căng thẳng cho cảnh 18+ nặng tâm lý. */
/* V14.7.18: tu luyện phải có TIẾN BỘ RÕ RÀNG, đo được — không chỉ nhắc "tu luyện" rồi mạnh hơn chung chung. */
const CULTIVATION_PROGRESS_CRAFT = 'TIẾN BỘ TU LUYỆN PHẢI RÕ RÀNG, ĐO ĐƯỢC — mỗi lần có cảnh tu luyện/hấp thụ/luyện công/luyện thể, người đọc phải THẤY mình đã tiến được gì. (1) MỐC CỤ THỂ: nêu rõ cái đã đổi — tiểu tầng/cảnh giới (ví dụ từ đệ tam trọng lên đệ tứ trọng), lượng linh lực/khí huyết (đầy thêm mấy phần, đan điền rộng ra bao nhiêu), kinh mạch/huyệt vị mới thông, tầng công pháp mới lĩnh hội, thần thông/chiêu mới. Cấm câu mơ hồ kiểu "thấy mạnh hơn một chút", "tu vi tăng lên". (2) TRƯỚC–SAU: cho thấy sự chênh bằng phép thử cụ thể (đấm vỡ tảng đá mà trước đây chỉ nứt, nhìn xa hơn, chịu được đòn trước đây gục, linh khí hút nhanh gấp mấy lần, đối thủ cũ nay thua). (3) QUÁ TRÌNH: có nút thắt, cảm giác thân thể (nóng, tê, đau xé, nở căng), hình ảnh linh khí, và CÁI GIÁ (tiêu hao, tổn thương, tài nguyên/linh thạch/đan dược mất đi, nguy cơ tẩu hỏa) — không tiến miễn phí. (4) NHỊP: tiểu tầng nhỏ có thể tăng sau vài chương tích lũy; đột phá đại cảnh giới hiếm, phải có chuẩn bị từ các chương trước, cơ duyên/tài nguyên rõ và cảnh đột phá được kể đầy đủ; không để nhiều chương liền chỉ "tu luyện" mà chỉ số đứng im — nếu chưa tới ngưỡng đột phá thì ít nhất cho thấy tiến độ tích lũy (ví dụ "đã đầy bảy phần, còn thiếu ba phần mới chạm ngưỡng"). (5) GHI RÕ ĐỂ HỒ SƠ CẬP NHẬT: khi đạt tầng/cảnh giới mới, viết MỘT câu tường minh nêu tên cảnh giới và tiểu tầng mới ngay trong truyện (ví dụ "Bùi Lạc chính thức bước vào Luyện Khí đệ ngũ trọng") để hồ sơ nhân vật nhận được bằng chứng; không nhảy cảnh giới quá một đại cảnh giới và không đặt tên cảnh giới ngoài thang. (6) Nếu tu luyện gắn với cảnh nóng (song tu, hấp thụ nguyên khí...), cảnh nóng vẫn là cảnh nóng trọn vẹn; kết quả tu vi hiện ở HẬU CẢNH sau cao trào (cảm nhận thân thể, linh lực đổi) và vẫn theo mốc cụ thể ở (1).';
const EROTIC_ARC_PACING_CRAFT = 'CUNG CẢM XÚC VÀ NHỊP 18+ (gợi ý tay nghề, KHÔNG phải khuôn bắt buộc) — (A) Cảm xúc đi theo nhân vật và ngữ cảnh, không theo một cung cố định: có thể là hồi hộp, ngượng ngùng, tò mò, trêu đùa, tin cậy, say mê, vụng về, dịu dàng hoặc dồn dập; có thể đổi chiều, đứng yên hoặc đi thẳng. Không tự kết luận cảm xúc thay nhân vật. (B) ĐỒNG THUẬN thể hiện bằng hành vi của chính các nhân vật trưởng thành (lời mời, đáp lại, chủ động, hỏi han, dừng lại khi một bên muốn dừng); phản ứng cơ thể không thay cho sự đồng thuận. (C) Căng thẳng có thể đến từ sự TRÌ HOÃN CÓ CHỦ ĐÍCH mà cả hai cùng tự nguyện (tiết chế, trêu đùa, chờ đợi, ham muốn dồn nén); mỗi lần trì hoãn phải KHÁC nhau, không lặp một mẹo. (D) PACING = ĐIỀU KHIỂN TỐC ĐỘ thông tin, cảm xúc, hành động: biết lúc nào GHÌM người đọc lại (câu dài, chi tiết giác quan, nội tâm, im lặng, dừng) và lúc nào ĐẨY tới (câu ngắn, hành động dồn, thoại cụt); không đều một tốc độ; không cố tạo cao trào khi ngữ cảnh không cần; không kéo dài hay thêm tình tiết chỉ để đủ số từ; điều chưa cần biết thì chưa nói.';
/* V14.11.1: SCENE_ADULT_BODY_ANCHOR = CHARACTER_EMBODIMENT_GUIDANCE (tên mới, tên cũ giữ làm alias để mọi nơi tham chiếu/test không vỡ). */
const CHARACTER_EMBODIMENT_GUIDANCE = 'NEO CƠ THỂ 18+ — gợi ý thể hiện nhân vật trong cảnh người lớn (phục vụ câu chuyện, KHÔNG phải checklist): mô tả cơ thể chỉ khi nó làm cảnh sống hơn, và chọn mức chi tiết theo nhịp cảnh — có lúc cần tả kỹ, có lúc một cử chỉ ngắn là đủ. Có thể dùng ngoại hình, cử chỉ, tư thế, biểu cảm, chuyển động, phản ứng cảm giác, khoảng cách giữa hai người, chi tiết xúc giác/thị giác khi hợp; không bắt buộc dùng hết, không bắt buộc tả mọi người tham gia hay mọi bộ phận. Khi cần gọi tên cơ thể (ngực, núm vú, mông, đùi, âm hộ/lồn, dương vật...), dùng từ ngữ hợp mức 18+ của STYLE LOCK, không né bằng ẩn dụ mơ hồ nhưng cũng không đọc giải phẫu cho đủ. GIỮ HỒ SƠ: không sai chiều cao tương đối, dáng người, tóc, mắt, giọng nói hay đặc điểm Canon đã xác lập; "đặc điểm 18+" trong hồ sơ nếu dùng thì dùng đúng dữ kiện và DỊCH thành hình ảnh và cảm giác thay vì đọc số liệu khô; không tự tạo đặc điểm cơ thể trái hồ sơ. CHỐNG LẶP: không nhắc lại cùng một đặc điểm hình thể nhiều lần trong một cảnh nếu không có mục đích nghệ thuật; không cần nhắc lại ngoại hình mỗi lần nhân vật xuất hiện. ĐỒNG THUẬN: cảnh tình dục chỉ gồm nhân vật trưởng thành; không coi im lặng, do dự hay thiếu phản ứng là đồng thuận; không dùng mô tả cơ thể hay phản ứng sinh lý để che lấp hoặc thay thế sự đồng thuận. ' + BODY_PROSE_CRAFT + ' ' + EROTIC_ACTION_CRAFT + ' ' + EROTIC_INNER_CRAFT + ' ' + EROTIC_ARC_PACING_CRAFT;
const SCENE_ADULT_BODY_ANCHOR = CHARACTER_EMBODIMENT_GUIDANCE;
function sceneIsAdult(st, scene) { return !!(st && st.mature) && textHasNsfwKeyword(JSON.stringify(scene || {})); }
function sceneProfileWithAnchor(st, scene, castNames) {
  const b = sceneProfileBlock(st, scene, castNames); if (!b) return '';
  return b + '\n\n' + SCENE_APPEARANCE_ANCHOR + (sceneIsAdult(st, scene) ? '\n\n' + SCENE_ADULT_BODY_ANCHOR : '');
}
/* V14.7.15: nhân vật đã xuất hiện trong ~4 chương gần nhất = ĐÃ GIỚI THIỆU ngoại hình; prompt cấm tả lại chiều cao/số đo/dáng (trước đây mỗi scene/chương đều "lần đầu" nên lặp "cao 185cm..."). */
const APPEAR_KW = ['cao', 'thấp', 'gầy', 'mập', 'béo', 'tóc', 'mắt', 'làn da', 'da trắng', 'da ngăm', 'khuôn mặt', 'gương mặt', 'dáng', 'vóc', 'mặc', 'áo', 'váy', 'vest', 'môi', 'mày', 'mũi', 'eo', 'ngực', 'vai', 'tuổi', 'nốt ruồi', 'sẹo'];
/* V14.7.46: "đã giới thiệu ngoại hình" = chương thật sự CÓ ĐOẠN TẢ (tên + ≥3 từ khóa ngoại hình trong ~360 ký tự), không phải chỉ nhắc tên. */
function chapterDescribesCharacter(text, name) {
  const t = String(text || '').slice(0, 30000).toLowerCase(), nm = String(name || '').trim().toLowerCase(); if (!nm || !t) return false;
  let from = 0, tries = 0;
  while (tries++ < 8) {
    const at = t.indexOf(nm, from); if (at < 0) return false;
    const win = t.slice(Math.max(0, at - 160), at + 200 + nm.length); let hit = 0;
    for (const k of APPEAR_KW) { if (win.indexOf(k) >= 0 && ++hit >= 3) return true; }
    from = at + nm.length;
  }
  return false;
}
/* 'first' = chưa ai tả (tả KỸ), 'reminder' = đã tả 1 lần gần đây hoặc vắng lâu (nhắc NGẮN), 'done' = đã tả ≥2 lần gần đây (không tả lại). */
function characterIntroStage(st, c) {
  const nm = String(c && c.name || '').trim(); if (!nm) return 'first';
  const chs = ((st && st.chapters) || []).filter(x => x && x.text); let all = 0, recent = 0;
  chs.forEach((ch, i) => { if (chapterDescribesCharacter(ch.text, nm)) { all++; if (i >= chs.length - 6) recent++; } });
  if (!all) return 'first'; if (recent >= 2) return 'done'; return 'reminder';
}
function characterIntroduced(st, c) { return characterIntroStage(st, c) !== 'first'; }
const INTRO_STAGE_TAG = {
  first: ' [CHƯA GIỚI THIỆU — LẦN ĐẦU: chia 2–3 ĐỢT trong chương này (không dồn một đoạn dài), mỗi đợt gắn vào một hành động/phản ứng; tổng 6–8 chi tiết theo thứ tự mắt nhìn (vóc dáng → mặt/mắt/tóc → chi tiết nhỏ: tật, mùi, đồ bất ly thân), có một nét KHÔNG hoàn hảo và một chi tiết giác quan; nếu đã tả trong chương này thì nhắc 1 chi tiết]',
  reminder: ' [ĐÃ GIỚI THIỆU MỘT PHẦN — chỉ nhắc LẠI NGẮN 1–2 chi tiết nhận diện (tối đa một câu), dùng hình ảnh khác lần trước; không tả lại số đo/dáng/khuôn mặt đầy đủ]',
  done: ' [ĐÃ GIỚI THIỆU NGOẠI HÌNH — KHÔNG tả lại chiều cao/cân nặng/số đo/dáng/khuôn mặt; KHÔNG đọc lại số đo như báo cáo; nếu cần nhắc lại thì chỉ thêm 1–2 chi tiết thân thể/vẻ ngoài MỚI (không bắt buộc mỗi scene), cụ thể (đường nét, chất da, nếp vải, dấu vết, mùi, ánh sáng trên da) gắn với hành động hiện tại]'
};
/* V14.7.46: hồ sơ nhân vật VẮNG MẶT nhưng đang được nhắc như tài liệu ("nhận hồ sơ A", "đọc lý lịch của A"). */
const DOSSIER_RE = /hồ sơ|lý lịch|tiểu sử|dossier|thông tin (?:về|của)|tài liệu (?:về|của)|báo cáo (?:về|của)/i;
/* V14.7.48: người có đất diễn mà không có tên thì Character Database không có chỗ để ghi. Buộc đặt tên NGAY lần xuất hiện đầu. */
const NAMING_RULE = 'ĐẶT TÊN NGƯỜI MỚI NGAY LẦN ĐẦU: bất kỳ người nào có lời thoại, có hành động ảnh hưởng cảnh, hoặc sẽ còn quay lại thì PHẢI có tên riêng đầy đủ (họ + tên, đúng bối cảnh Việt) ngay lần đầu xuất hiện — tên được nói ra qua lời giới thiệu, người khác gọi, bảng tên hoặc người dẫn truyện, rồi mới dùng đại từ. KHÔNG để người đó chỉ là "cô ta/anh ta/cô ấy/gã đàn ông kia" suốt cảnh. Ngoại lệ duy nhất: người ẩn danh CÓ CHỦ ĐÍCH theo brief/outline (bí ẩn) — khi đó dùng một biệt danh cố định, không đổi giữa chừng. Người qua đường không lời thoại, không ảnh hưởng (phục vụ bàn, tài xế lướt qua) có thể không tên. Không đặt trùng tên với nhân vật đã có.';
function dossierBlock(st, scene) {
  if (!scene || !st) return '';
  const hay = [scene.purpose, scene.mustChange, scene.location].concat(Array.isArray(scene.beats) ? scene.beats : []).filter(Boolean).join(' | ');
  if (!DOSSIER_RE.test(hay)) return '';
  const present = new Set((scene.characters || []).map(x => normalizeName(x)));
  const hl = hay.toLowerCase(), pool = [].concat(st.mainCharProfile && st.mainCharProfile.name ? [st.mainCharProfile] : [], st.characters || []);
  const cut = (v, n) => { v = String(v == null ? '' : v).replace(/\s+/g, ' ').trim(); return v.length > n ? v.slice(0, n) + '…' : v; };
  const rows = [];
  pool.forEach(c => {
    const nm = String(c && c.name || '').trim(); if (!nm || present.has(normalizeName(nm)) || hl.indexOf(nm.toLowerCase()) < 0) return;
    const f = [['age', 'tuổi'], ['gender', 'giới tính'], ['occupation', 'nghề'], ['position', 'chức vụ'], ['role', 'vai trò'], ['appearance', 'ngoại hình'], ['height', 'chiều cao'], ['hair', 'tóc'], ['personality', 'tính cách'], ['maritalStatus', 'hôn nhân'], ['residence', 'nơi ở'], ['notes', 'xuất thân/ghi chú']]
      .map(([k, l]) => { const v = cut(c[k], 220); return v ? l + ': ' + v : ''; }).filter(Boolean);
    if (f.length) rows.push('- ' + nm + ' | ' + f.join(' | '));
  });
  if (!rows.length) return '';
  return 'NỘI DUNG HỒ SƠ ĐANG ĐƯỢC NHẬN/ĐỌC (nhân vật dưới đây KHÔNG có mặt trong cảnh, nhưng hồ sơ về họ được đưa ra): khi nhân vật trong cảnh mở/đọc/nghe về hồ sơ này, PHẢI nêu ra các chi tiết THẬT bên dưới (tuổi, giới tính, nghề/chức vụ, ngoại hình, nét đáng chú ý) bằng cách người đọc hình dung được — không được chỉ ghi "nhận hồ sơ" rồi bỏ qua nội dung; không bịa mâu thuẫn với dữ liệu:\n' + rows.join('\n');
}
/* V14.7.27: THỨ BẬC QUYỀN LỰC trong cảnh. Trước đây quy định chênh lệch chức vụ/địa vị chỉ nằm ở ngữ cảnh chung, không vào prompt từng scene; thẻ Current Status (mức phục tùng, tâm lý) lại "ưu tiên hơn hồ sơ gốc" nên dần kéo nhân vật sang sợ hãi/phục tùng, lấn át chức vụ. */
function powerHierarchyBlock(st, pick) {
  st = st || {}; const people = (pick || []).filter(c => c && c.name);
  if (people.length < 2) return '';
  const cut = (v, n) => { v = String(v == null ? '' : v).replace(/\s+/g, ' ').trim(); return v.length > n ? v.slice(0, n) + '…' : v; };
  const ranks = people.slice(0, 5).map(c => { const r = cut(c.position || c.role || c.occupation, 60); return r ? c.name + ' = ' + r : ''; }).filter(Boolean);
  const def = cut(st.femaleCharacterDefinition, 420);
  if (ranks.length < 2 && !def) return '';
  return 'THỨ BẬC QUYỀN LỰC (khóa — đặt trên Current Status): ' + (ranks.length ? ranks.join('; ') + '. ' : '') +
    'Chức vụ/địa vị xã hội là CÁCH HAI NGƯỜI ĐỐI XỬ KHI CÓ NGƯỜI KHÁC hoặc trong công việc: người chức cao KHÔNG sợ, KHÔNG cúi đầu, KHÔNG xưng hạ trước người chức thấp hơn; giọng, tư thế, cách ra lệnh phải khớp cấp bậc. ' +
    'Sợ hãi/phục tùng chỉ được viết khi cảnh có NGUYÊN NHÂN CỤ THỂ đã nêu trong contract hoặc đuôi cảnh trước (bị nắm thóp, bị đe dọa, sức mạnh áp đảo riêng tư) và chỉ ở nơi riêng tư; khi ra ngoài/ở công ty phải trở lại đúng vị thế công khai. ' +
    'Mục "mức phục tùng/tâm lý" trong Current Status KHÔNG được xóa chức vụ: nếu mâu thuẫn với thứ bậc này thì giữ thứ bậc, thể hiện nỗi sợ bằng nội tâm kìm nén chứ không bằng hành vi hạ cấp công khai.' +
    (def ? ' Nguyên tắc nhân vật nữ của tác giả: ' + def : '');
}
function sceneProfileBlock(st, scene, castNames) {
  st = st || {};
  const names = [].concat((scene && scene.characters) || [], (!scene || !(scene.characters || []).length) ? (castNames || []) : []).map(x => String(x || '').trim()).filter(Boolean);
  if (!names.length) return '';
  const pool = [].concat(st.mainCharProfile && st.mainCharProfile.name ? [st.mainCharProfile] : [], Array.isArray(st.characters) ? st.characters : []).filter(c => c && c.name && !c.dead);
  const pick = [], seen = new Set();
  names.forEach(n => {
    const nn = normalizeName(n), nt = nn.split(' ').filter(Boolean);
    const c = pool.find(x => normalizeName(x.name) === nn) || pool.find(x => { const xt = normalizeName(x.name).split(' ').filter(Boolean); return xt.length >= 2 && nt.length >= 2 && (nt.every(t => xt.includes(t)) || xt.every(t => nt.includes(t))); });
    if (c && !seen.has(c.name)) { seen.add(c.name); pick.push(c); }
  });
  const cut = (v, n) => { v = String(v == null ? '' : v).replace(/\s+/g, ' ').trim(); return v.length > n ? v.slice(0, n) + '…' : v; };
  const introRows = [];
  const rows = pick.slice(0, 5).map(c => {
    const f = [], used = new Set();
    SCENE_PROFILE_FIELDS.concat(sceneIsAdult(st, scene) ? SCENE_ADULT_PROFILE_FIELDS : []).forEach(([k, label, n]) => { const v = cut(c[k], n); if (v && !used.has(label + v)) { used.add(label + v); f.push(label + ': ' + v); } });
    const stage = characterIntroStage(st, c), tag = INTRO_STAGE_TAG[stage];
    if (!f.length) { if (stage !== 'done') introRows.push('- ' + c.name + tag + ' | (hồ sơ còn trống: tự đặt chi tiết hợp vai/nghề/tuổi, cụ thể và nhất quán về sau — chương xong sẽ được ghi vào hồ sơ)'); return ''; }
    return '- ' + c.name + (st.mainCharProfile && st.mainCharProfile.name === c.name ? ' (NVC)' : '') + tag + ' | ' + f.join(' | ');
  }).filter(Boolean);
  /* Trạng thái hiện tại tích lũy từ Current Status (mới hơn hồ sơ gốc; ưu tiên khi khác nhau): nghề, nơi ở, trang phục, địa vị, tính cách công khai/riêng tư... */
  const SF = [['occupation', 'công việc hiện tại', 80], ['residence', 'nơi ở hiện tại', 100], ['socialStatus', 'địa vị/quan hệ xã hội', 90], ['clothing', 'trang phục hiện tại', 90], ['marks', 'dấu vết trên cơ thể', 90],
    ['items', 'vật dụng đang dùng', 100], ['emotion', 'cảm xúc', 70], ['submission', 'mức phục tùng', 70], ['ruleCompliance', 'tuân thủ quy tắc', 70], ['publicPersonality', 'hình ảnh công khai phải giữ', 110],
    ['privatePersonality', 'tính cách khi ở riêng', 110], ['romance', 'tình cảm/hôn nhân', 70], ['weakness', 'điểm yếu', 80], ['goals', 'mục tiêu', 80], ['relationships', 'quan hệ quan trọng', 110], ['physicalState', 'thể trạng', 70], ['mentalState', 'tâm lý', 80]];
  const states = (st.statusState && Array.isArray(st.statusState.characterStates)) ? st.statusState.characterStates : [];
  const srows = pick.slice(0, 5).map(c => {
    const sc = states.find(x => x && (normalizeName(x.name || x.characterName || '') === normalizeName(c.name)));
    const ch = sc && sc.changes && typeof sc.changes === 'object' ? sc.changes : null; if (!ch) return '';
    const f = SF.map(([k, label, n]) => { const v = cut(typeof ch[k] === 'object' ? JSON.stringify(ch[k]) : ch[k], n); return v ? label + ': ' + v : ''; }).filter(Boolean);
    return f.length ? '- ' + c.name + ' | ' + f.join(' | ') : '';
  }).filter(Boolean);
  if (!rows.length && !srows.length && !introRows.length) return '';
  const introPart = introRows.length ? '\nNHÂN VẬT CHƯA CÓ HỒ SƠ — chỉ dẫn giới thiệu:\n' + introRows.join('\n') : '';
  const hier = [powerHierarchyBlock(st, pick), innerVoiceBlock(st, pick)].filter(Boolean).join('\n');
  const statusPart = srows.length ? '\nTRẠNG THÁI HIỆN TẠI (Current Status mới nhất — nếu khác hồ sơ gốc thì theo mục này):\n' + srows.join('\n').slice(0, 2200) : '';
  if (!rows.length) return (srows.length ? 'TRẠNG THÁI NHÂN VẬT TRONG SCENE — giữ đúng nghề, nơi ở, địa vị, trang phục, tính cách công khai/riêng tư:' + statusPart : 'NHÂN VẬT TRONG SCENE:') + introPart + (hier ? '\n' + hier : '');
  return 'HỒ SƠ KHÓA CỦA NHÂN VẬT TRONG SCENE (ưu tiên hơn ý tưởng của cảnh) — giữ ĐÚNG chức vụ/nghề, địa vị, nơi ở và mức sống, tính cách, cách nói. KHÔNG tự đổi sang nghề/địa vị thấp hơn hay cao hơn (vd thư ký riêng của chủ tịch không thành người giúp việc), KHÔNG tả nơi ở/mức sống khác hồ sơ (căn hộ cao cấp không thành nhà tồi tàn). Hình thể (chiều cao, dáng, SỐ ĐO, tóc, mắt, da…) có trong hồ sơ thì dùng ĐÚNG, không bịa số khác. Chi tiết hồ sơ không có thì không bịa trái ngược:\n' + rows.join('\n').slice(0, 3800) + introPart + statusPart + (hier ? '\n' + hier : '');
}

/* ===== V14.5.13 — THẺ NHÂN VẬT TRONG CURRENT STATUS (toàn thẻ, tích lũy) =====
   Trước đây bước cập nhật Status chỉ nhận "phần thay đổi có evidence" nên nhiều chương trả rỗng, thẻ nhân vật không bao giờ đầy đủ (nghề, nơi ở, trang phục...).
   Nay: (1) thẻ khởi tạo từ hồ sơ gốc; (2) mỗi chương AI trả ĐỦ thẻ cho nhân vật có mặt — trường không đổi chép lại (không cần evidence), trường đổi/mới phải có câu trích thật;
   (3) kết quả cộng dồn vào statusState.characterStates và được đưa vào prompt viết từng cảnh. */
const STATUS_CARD_KEYS = ['age', 'appearance', 'body', 'clothing', 'marks', 'cultivation', 'cultivationState', 'emotion', 'submission', 'ruleCompliance', 'socialStatus', 'occupation', 'residence', 'romance', 'weakness', 'goals', 'items', 'publicPersonality', 'privatePersonality', 'psychology', 'relationships', 'physicalState', 'mentalState', 'knowledge'];
const STATUS_CARD_LABELS = { age: 'độ tuổi', appearance: 'ngoại hình', body: 'cơ thể/thể trạng', clothing: 'trang phục hiện tại', marks: 'dấu vết trên cơ thể', cultivation: 'tu vi', cultivationState: 'trạng thái tu vi', emotion: 'cảm xúc', submission: 'mức thèm khát/phục tùng', ruleCompliance: 'mức tuân thủ quy tắc', socialStatus: 'địa vị/quan hệ xã hội', occupation: 'công việc hiện tại', residence: 'nơi ở hiện tại', romance: 'hôn nhân/tình cảm', weakness: 'điểm yếu', goals: 'mục tiêu', items: 'vật dụng/đồ chơi đang dùng', publicPersonality: 'hình ảnh công khai', privatePersonality: 'tính cách khi ở riêng', psychology: 'tâm lý', relationships: 'mối quan hệ quan trọng', physicalState: 'thể trạng hiện tại', mentalState: 'tinh thần hiện tại', knowledge: 'điều đã biết' };
function _scVal(v) { if (v == null) return ''; if (typeof v === 'object') { try { return JSON.stringify(v); } catch (_) { return ''; } } return String(v).replace(/\s+/g, ' ').trim(); }
function _scSame(a, b) {
  const x = normalizeName(a), y = normalizeName(b); if (!x || !y) return false; if (x === y) return true;
  const tx = new Set(x.split(' ').filter(Boolean)), ty = new Set(y.split(' ').filter(Boolean)); let hit = 0; tx.forEach(w => { if (ty.has(w)) hit++; });
  return hit / Math.max(1, tx.size + ty.size - hit) >= 0.85;
}
const _SC_LAZY_RE = /^\(?\s*(giữ nguyên|không (có )?thay đổi|như cũ|n\/?a|chưa rõ|không rõ)\b/i;
function seedStatusCard(c) {
  const g = k => _scVal(c && c[k]), out = {};
  const put = (k, v) => { v = _scVal(v); if (v) out[k] = v.slice(0, 220); };
  put('age', g('age')); put('appearance', g('appearance'));
  put('socialStatus', [g('position'), g('role'), g('faction')].filter(Boolean).join('; '));
  put('occupation', g('occupation')); put('residence', g('residence') || g('home') || g('housing'));
  put('romance', [g('maritalStatus'), g('spouseName') && ('với ' + g('spouseName')), g('maritalNotes')].filter(Boolean).join('; '));
  put('weakness', g('weakness')); put('goals', g('goals')); put('publicPersonality', g('personality'));
  put('physicalState', g('physicalState')); put('mentalState', g('mentalState')); put('knowledge', g('knowledge')); put('cultivation', g('realm'));
  return out;
}
function _scFindState(st, c) {
  const states = (st && st.statusState && Array.isArray(st.statusState.characterStates)) ? st.statusState.characterStates : [];
  const nn = normalizeName(c && c.name);
  return states.find(x => x && ((c.id && String(x.characterId || x.id || '') === String(c.id)) || (nn && normalizeName(x.name || x.characterName || '') === nn))) || null;
}
// Thẻ hiện hành = hồ sơ gốc (seed) bị đè bởi giá trị đã tích lũy trong Current Status.
function currentStatusCard(st, c) {
  const seed = seedStatusCard(c), prior = _scFindState(st, c), pc = prior && prior.changes && typeof prior.changes === 'object' ? prior.changes : {}, card = {};
  STATUS_CARD_KEYS.forEach(k => { const v = _scVal(pc[k]) || seed[k]; if (v && !_SC_LAZY_RE.test(v)) card[k] = v; });
  return card;
}
function _scMentioned(name, text) {
  const w = String(name || '').trim().split(/\s+/).filter(Boolean), t = String(text || '');
  const has = ph => { if (!ph || ph.length < 2) return false; const esc = ph.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); try { return new RegExp('(^|[^\\p{L}\\p{N}])' + esc + '(?![\\p{L}\\p{N}])', 'u').test(t); } catch (_) { return false; } };
  return has(w.join(' ')) || (w.length >= 3 && has(w.slice(-2).join(' '))) || (w.length >= 2 && has(w[w.length - 1]) && w[w.length - 1].length >= 3);
}
function statusCardTargets(st, text, max) {
  const pool = [].concat(st && st.mainCharProfile && st.mainCharProfile.name ? [Object.assign({ id: 'main' }, st.mainCharProfile)] : [], Array.isArray(st && st.characters) ? st.characters : []).filter(c => c && c.name && !c.dead);
  const seen = new Set(), out = [];
  pool.forEach(c => { const k = normalizeName(c.name); if (seen.has(k)) return; seen.add(k); if (c.id === 'main' || _scMentioned(c.name, text)) out.push(c); });
  return out.slice(0, max || 8);
}
function buildStatusCardPrompt(o) {
  o = o || {};
  return [
    'CẬP NHẬT THẺ NHÂN VẬT (Current Status) SAU CHƯƠNG ' + (o.chapterNumber || '?') + '. Chỉ trả MỘT JSON object, không markdown, tiếng Việt.',
    'Với MỖI nhân vật trong THẺ HIỆN HÀNH dưới đây, trả ĐỦ thẻ (object "card") gồm mọi khóa hợp lệ. Quy tắc:',
    '1) Trường chương KHÔNG làm đổi: chép lại ĐÚNG NGUYÊN giá trị hiện hành. Cấm viết "giữ nguyên", "không thay đổi", "như cũ" hay viết tắt.',
    '2) Trường chương cho thấy ĐÃ ĐỔI hoặc đang ở trạng thái mới (trang phục, cảm xúc, vật dụng đang dùng, dấu vết trên cơ thể, thể trạng, tâm lý, tinh thần, mức phục tùng thường đổi theo cuối chương): ghi giá trị mới VÀ đặt trong "changeEvidence" một trích đoạn NGUYÊN VĂN 5–18 từ của chương chứng minh đúng giá trị đó.',
    '3) Trường chưa có trong thẻ: chỉ điền khi chương nêu rõ (kèm changeEvidence); nếu không thì để chuỗi rỗng "". TUYỆT ĐỐI không bịa, không suy diễn, không đoán.',
    '4) Công việc, chức vụ, địa vị, nơi ở, tuổi, tình trạng hôn nhân KHÔNG ĐƯỢC đổi trừ khi chương kể rõ sự kiện làm đổi (và có changeEvidence). Nhân vật chỉ được nhắc thoáng qua thì giữ nguyên thẻ.',
    '5) Giữ mọi thông tin quan trọng cần nhớ lâu dài của thẻ cũ; chỉ rút gọn chữ thừa, không làm rơi chi tiết.',
    'KHÓA HỢP LỆ của card: ' + STATUS_CARD_KEYS.join(', ') + '.',
    'THẺ HIỆN HÀNH:\n' + JSON.stringify((o.cards || []).map(c => ({ characterId: c.id, name: c.name, card: c.card }))),
    'JSON TRẢ VỀ: {"cards":[{"characterId":"","name":"","card":{"occupation":"","residence":"","...":""},"changeEvidence":{"khóa":"trích đoạn nguyên văn"}}]}',
    'CHƯƠNG:\n' + String(o.text || '').slice(0, 42000)
  ].join('\n\n');
}
function parseStatusCards(raw) {
  const t = String(raw || '').replace(/<think(?:ing)?[\s>][\s\S]*?<\/think(?:ing)?>/gi, '').replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/i, '');
  const i = t.indexOf('{'), j = t.lastIndexOf('}'); if (i < 0 || j <= i) return null;
  let obj; try { obj = JSON.parse(t.slice(i, j + 1)); } catch (_) { return null; }
  return obj && Array.isArray(obj.cards) ? obj.cards : null;
}
// V14.7.10: Character Database không có chỗ chứa trạng thái động (trang phục, dấu vết, đồ chơi, mức phục tùng, cảm xúc...) — chúng chỉ nằm trong thẻ Current Status
// nên mở tab Nhân vật thấy hồ sơ "đứng yên". Nay phản chiếu thẻ đã duyệt (có bằng chứng) sang trường currentState của nhân vật.
const CHAR_STATE_MIRROR_KEYS = ['body', 'clothing', 'marks', 'emotion', 'submission', 'ruleCompliance', 'items', 'physicalState', 'mentalState', 'residence'];
function characterStateLine(card) {
  card = card && typeof card === 'object' ? card : {};
  return CHAR_STATE_MIRROR_KEYS.map(k => { const v = _scVal(card[k]); return v ? (STATUS_CARD_LABELS[k] || k) + ': ' + v : ''; }).filter(Boolean).join(' | ').slice(0, 1800);
}
// Hồ sơ gốc đang KHÓA chặn ghi đè ngoại hình/tính cách/mục tiêu; thay vì bỏ mất chi tiết có bằng chứng, ghi vào newDetails (không đụng hồ sơ gốc).
function divertLockedDetail(c, key, value) {
  if (!c || !value || !['appearance', 'personality', 'goals', 'role'].includes(key)) return false;
  const v = String(value).replace(/\s+/g, ' ').trim(); if (!v) return false;
  if (normalizeName(c[key] || '').includes(normalizeName(v))) return false;
  const tag = ({ appearance: 'Ngoại hình', personality: 'Tính cách', goals: 'Mục tiêu', role: 'Vai trò mới' })[key] + ': ' + v;
  if (normalizeName(c.newDetails || '').includes(normalizeName(tag))) return false;
  c.newDetails = mergeTextSegments(c.newDetails || '', tag, 1500);
  return true;
}
// Ghép thẻ AI trả vào statusState.characterStates. Trường giống thẻ cũ -> bỏ qua; khác/mới -> cần changeEvidence thật trong chương, nếu không giữ giá trị cũ.
function acceptStatusCards(st, items, source, targets) {
  const out = { changed: 0, dropped: 0, characters: 0, droppedFields: [] };
  if (!st.statusState || typeof st.statusState !== 'object') st.statusState = {};
  if (!Array.isArray(st.statusState.characterStates)) st.statusState.characterStates = [];
  const byName = new Map((items || []).filter(x => x && typeof x === 'object').map(x => [normalizeName(x.name || x.characterName || ''), x]));
  const byId = new Map((items || []).filter(x => x && x.characterId).map(x => [String(x.characterId), x]));
  (targets || []).forEach(c => {
    const base = currentStatusCard(st, c), item = byId.get(String(c.id)) || byName.get(normalizeName(c.name)) || null;
    const card = item && item.card && typeof item.card === 'object' ? item.card : {}, ce = item && item.changeEvidence && typeof item.changeEvidence === 'object' ? item.changeEvidence : {};
    const result = Object.assign({}, base); let changed = 0, firstEv = '';
    STATUS_CARD_KEYS.forEach(k => {
      const v = _scVal(card[k]); if (!v || _SC_LAZY_RE.test(v)) return;
      if (base[k] && _scSame(base[k], v)) return;
      const ev = String(ce[k] || (item && item.evidence) || '').trim();
      if (fieldEvidenceSupports(v, ev, source, 0.4)) { result[k] = v.slice(0, 320); changed++; if (!firstEv) firstEv = ev; }
      else { out.dropped++; if (out.droppedFields.length < 12) out.droppedFields.push(c.name + '.' + k); }
    });
    const prior = _scFindState(st, c), entry = { characterId: c.id, name: c.name, status: changed ? 'updated' : 'unchanged', changes: result, evidence: changed ? firstEv : String((prior && prior.evidence) || '') };
    if (prior) Object.assign(prior, entry, { characterId: prior.characterId || c.id }); else st.statusState.characterStates.push(entry);
    if (changed) { const line = characterStateLine(result); if (line) { c.currentState = line; } }
    out.changed += changed; out.characters++;
  });
  return out;
}
function statusCharacterLines(states) {
  const lines = ['- Thông tin nhân vật cập nhật:'];
  (states || []).forEach(x => {
    if (!x) return; const ch = x.changes && typeof x.changes === 'object' ? x.changes : {};
    const parts = STATUS_CARD_KEYS.map(k => { const v = _scVal(ch[k]); return v ? (STATUS_CARD_LABELS[k] || k) + ': ' + v : ''; }).filter(Boolean);
    lines.push('  • ' + (x.name || x.characterName || 'Nhân vật') + ': ' + (parts.length ? (x.status === 'unchanged' ? 'Không có thay đổi đáng kể | ' : '') + parts.join(' | ') : 'Không có thay đổi đáng kể'));
  });
  return lines.join('\n');
}
// Thay khối "Thông tin nhân vật cập nhật" trong văn bản Current Status bằng thẻ mới (giữ nguyên các phần khác).
function replaceStatusCharacterBlock(text, states) {
  const t = String(text || ''), block = statusCharacterLines(states), head = '- Thông tin nhân vật cập nhật:', i = t.indexOf(head);
  if (i < 0) return (t ? t.replace(/\s+$/, '') + '\n' : '') + block;
  const rest = t.slice(i + head.length), m = rest.search(/\n- (?:XUNG ĐỘT|Current Status trước khi|[^\s•][^\n]{0,60}:)/);
  return t.slice(0, i) + block + (m >= 0 ? rest.slice(m) : '');
}
// Chạy một lượt cập nhật thẻ. o: { st, text, n, callText(prompt)->Promise<string>, maxCards }. Lỗi AI/JSON -> không đổi gì.
async function runStatusCardUpdate(o) {
  const st = o.st, text = String(o.text || '');
  const targets = statusCardTargets(st, text, o.maxCards || 8);
  if (!targets.length) return { ok: false, reason: 'no_targets' };
  const cards = targets.map(c => ({ id: c.id, name: c.name, card: currentStatusCard(st, c) }));
  let raw; try { raw = await o.callText(buildStatusCardPrompt({ chapterNumber: o.n, cards, text })); } catch (e) { return { ok: false, reason: 'ai_error: ' + (e && e.message || e) }; }
  const items = parseStatusCards(raw); if (!items) return { ok: false, reason: 'parse' };
  const r = acceptStatusCards(st, items, text, targets);
  st.currentStatus = replaceStatusCharacterBlock(st.currentStatus, st.statusState.characterStates);
  return Object.assign({ ok: true }, r);
}

function compactSceneContract(scene) {
  const s = scene || {}, out = {};
  [['id', 20], ['purpose', 260], ['location', 120], ['time', 100], ['mustChange', 240], ['handoff', 240]].forEach(([k, n]) => {
    const v = String(s[k] || '').replace(/\s+/g, ' ').trim();
    if (v) out[k] = v.slice(0, n);
  });
  if (Array.isArray(s.beats) && s.beats.length) out.beats = s.beats.map(x => String(x).replace(/\s+/g, ' ').trim().slice(0, 180)).filter(Boolean).slice(0, 6);
  if (Array.isArray(s.characters) && s.characters.length) out.characters = s.characters.map(x => String(x).trim().slice(0, 60)).filter(Boolean).slice(0, 6);
  if (Number(s.targetWords)) out.targetWords = Math.max(350, Math.min(3800, Number(s.targetWords)));
  return out;
}

function compactSceneStateDelta(delta) {
  const d = delta || {}, out = {};
  ['sceneId', 'location', 'time', 'mustChange', 'handoff'].forEach(k => {
    const v = String(d[k] || '').replace(/\s+/g, ' ').trim();
    if (v) out[k] = v.slice(0, k === 'sceneId' ? 20 : 260);
  });
  if (Array.isArray(d.characters) && d.characters.length) out.characters = d.characters.map(x => String(x).trim().slice(0, 60)).filter(Boolean).slice(0, 6);
  return out;
}

/* V14.4.2: đối chiếu từng beat của Outline chương với văn bản đã viết (0 token, bằng từ khóa có dấu). Chỉ để CẢNH BÁO: AI duyệt hay chấm outlineCompliance quá cao dù truyện lệch. */
function outlineBeatSegments(line) {
  const t = String(line || '').replace(/\s+/g, ' ').trim();
  const k = t.search(/Sự kiện\s*:/u), body = k >= 0 ? t.slice(k) : t;
  return body.split(/(?=(?:Sự kiện|Kháng cự|Hậu quả|Móc kết|Cảnh nóng|Cảnh chính)\s*:)|;|\s\+\s|(?<=[.!?…])\s+(?=\p{Lu})/u)
    .map(x => x.replace(/^(?:Sự kiện|Kháng cự|Hậu quả|Móc kết|Cảnh nóng|Cảnh chính)\s*:\s*/u, '').replace(/[.;\s]+$/u, '').trim())
    .filter(x => x.length >= 8);
}
function outlineBeatCoverage(outlineLine, chapterText, names) {
  const segs = outlineBeatSegments(outlineLine); if (!segs.length) return { total: 0, missing: [] };
  const excl = new Set();
  (names || []).forEach(n => normalizeName(n).split(/[^a-z0-9đ]+/).forEach(w => { if (w.length >= 2) excl.add(w); }));
  const words = w => (String(w || '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || []);
  const have = new Set(words(chapterText)), miss = []; let total = 0;
  segs.forEach(seg => {
    const toks = Array.from(new Set(words(seg).filter(w => w.length >= 2 && !SCENE_STOP_TOKENS.has(normalizeName(w)) && !excl.has(normalizeName(w)))));
    if (toks.length < 3) return;
    total++;
    if (toks.filter(w => have.has(w)).length / toks.length < 0.4) miss.push(seg.slice(0, 90));
  });
  return { total, missing: miss };
}
function outlineMissingBeats(outlineLine, chapterText, names) { return outlineBeatCoverage(outlineLine, chapterText, names).missing.slice(0, 6); }
/* V14.5.1: QUALITY GATE chặn khi chương thiếu nhiều ý của Outline. Thiếu >= 40% số ý đánh giá được (và có từ 2 ý trở lên) -> lỗi NẶNG (HARD_FAIL, kích hoạt tự vá);
   thiếu ít hơn -> chỉ cảnh báo. Đối chiếu bằng từ khóa nên có thể báo thừa: thông báo nói rõ và vẫn cho duyệt thủ công. Tắt bằng state.outlineBeatGate === false. */
function outlineGateCheck(st, n, text, names) {
  const out = { hard: [], warn: [] };
  if (!st || st.outlineBeatGate === false) return out;
  const ol = outlineOf(st, n); if (!ol) return out;
  const line = outlineChapterLines(ol.content, ol)[n]; if (!line) return out;
  const cov = outlineBeatCoverage(line, text, names);
  if (!cov.total || !cov.missing.length) return out;
  const msg = 'Outline chương ' + n + ' chưa thực hiện đủ (đối chiếu từ khóa): chưa thấy ' + cov.missing.length + '/' + cov.total + ' ý — ' + cov.missing.slice(0, 4).map(x => '«' + x.slice(0, 80) + '»').join(' · ') + '. Cần viết đủ các ý này trong chương; nếu truyện thật ra đã viết chúng bằng câu chữ khác thì có thể duyệt thủ công.';
  /* V14.5.9: đối chiếu từ khóa hay báo thừa (truyện đã viết ý đó bằng câu chữ khác) nên mặc định chỉ CẢNH BÁO, không HARD_FAIL.
     Muốn lại chế độ chặn cứng: state.outlineBeatGate = "strict". */
  if (st.outlineBeatGate === "strict" && cov.total >= 2 && cov.missing.length >= Math.max(1, Math.ceil(cov.total * 0.4))) out.hard.push(msg); else out.warn.push(msg);
  return out;
}
const PLAN_LOCATION_RULE = 'QUY TẮC ĐỊA ĐIỂM (khi lập `location` cho từng scene): (1) Nếu Outline, Mệnh lệnh hoặc Gợi ý của người dùng nêu địa điểm cho một phần của chương (ví dụ "ở nhà nhân vật X", "chuyển sang quán/xe/khách sạn…"), scene tương ứng PHẢI đặt `location` đúng nơi đó và các beat diễn ra tại đó — kể cả khi khác địa điểm của Arc hay của đoạn kết chương trước. (2) Arc và đoạn kết chương trước chỉ để nối mạch, KHÔNG khóa địa điểm; được chuyển địa điểm giữa các scene bằng cầu nối ngắn (đi đường, mở cửa, thời gian trôi) ở đầu scene mới. (3) Nếu người dùng không nêu địa điểm, chọn nơi hợp diễn biến, không mặc định lặp địa điểm chương trước. (4) Địa điểm người dùng nêu là hợp lệ, không phải "tuyến/địa điểm mới không liên quan".';
function buildAdaptiveScenePlanPrompt(o) {
  const limits = adaptiveChapterWordLimits(o.state || {});
  return [
    'BẠN LÀ BIÊN KỊCH TIỂU THUYẾT DÀI KỲ TIẾNG VIỆT.',
    'Lập Scene Graph cho chương khoảng ' + limits.target + ' từ; chấp nhận ' + limits.minAccept + '–' + limits.maxAccept + ' từ.',
    'Số scene, chức năng và độ dài scene phải LINH HOẠT theo diễn biến; không dùng khuôn Scene 1 mở đầu, Scene 2 xung đột, Scene 3 cảnh nóng.',
    'Có thể gom nhiều beat vào một scene hoặc tách một beat thành nhiều scene nếu nhịp truyện cần.',
    'Không gán giờ cụ thể cho mọi scene và không tự đặt mã/số hiệu tài liệu mới trong beats/time; chỉ ghi giờ khi cốt truyện cần (hạn chót, cuộc hẹn).',
    'Mỗi scene nối tự nhiên với scene trước; thường đẩy một điều gì đó (thông tin, cảm xúc, quan hệ, mục tiêu, hậu quả), nhưng scene chậm hoặc tĩnh theo đúng ý Outline vẫn hợp lệ — không ép biến cố để đủ quy tắc.',
    (o.matureBlock ? o.matureBlock : 'Nếu có cảnh trưởng thành, chỉ đặt khi mạch truyện cần; cảnh đó phải có nhân vật trưởng thành, nhất quán thiết lập và hậu quả rõ.'),
    'Không thêm biến cố lớn ngoài brief/canon. Không tự biến nhân vật phụ/nhân vật mới thành tuyến chính nếu Outline/Arc không giao việc đó. Không đổi nghề, tài nguyên, địa vị hoặc mục tiêu sinh tồn của nhân vật chính.',
    o.chapterContract ? 'CHAPTER CONTRACT BẤT BIẾN — không được sửa các trường này:\n' + JSON.stringify(promptChapterContract(o.chapterContract)) : '',
    o.allowedCast ? 'ALLOWED CAST — chỉ dùng các nhân vật/tên dưới đây; nhân vật khác chỉ được xuất hiện thoáng qua nếu chính Outline/Brief cho phép và không được thành tuyến chính:\n' + String(o.allowedCast).replace(/\s+/g, ' ').slice(0, 1800) : '',
    o.forbiddenDrift ? 'FORBIDDEN DRIFT — tuyệt đối không làm các hướng sau:\n' + String(o.forbiddenDrift).replace(/\s+/g, ' ').slice(0, 1200) : '',
    'Trả duy nhất JSON object hợp lệ theo schema: {"chapterGoal":"","endingAnchor":"","scenes":[{"id":"S1","purpose":"","beats":[""],"characters":[""],"location":"","time":"","targetWords":900,"mustChange":"","handoff":""}]}',
    'Bối cảnh/canon:\n' + String(o.context || '').slice(0, 18000),
    o.recent ? 'Đoạn gần nhất:\n' + String(o.recent).slice(-5000) : '',
    o.directive ? 'Mệnh lệnh người dùng:\n' + String(o.directive).slice(0, 6000) : '',
    o.hint ? 'Gợi ý chương sau (do người dùng viết — THẤP HƠN Outline về SỰ KIỆN; phần nào trái Outline thì BỎ. Nhưng ĐỊA ĐIỂM/bối cảnh nêu ở đây là BẮT BUỘC khi Outline không ghi địa điểm khác — xem QUY TẮC ĐỊA ĐIỂM bên dưới):\n' + String(o.hint).slice(0, 2500) : '',
    /* V14.10.2: địa điểm người dùng nêu phải thắng Arc và đoạn kết chương trước (trước đây Arc "ARC/OUTLINE LOCK" + openingContinuity kéo mọi scene về chỗ cũ). */
    PLAN_LOCATION_RULE,
    'THỨ TỰ ƯU TIÊN KHI MÂU THUẪN: (1) Outline chương + checklist beat ngay bên dưới; (2) mệnh lệnh người dùng; (3) gợi ý chương sau; (4) bối cảnh/đoạn gần nhất. Bối cảnh, đoạn gần nhất và gợi ý chỉ dùng để nối mạch; KHÔNG được thay sự kiện, thứ tự hay kết quả mà Outline đã giao cho chương này. MỌI sự kiện chính của Outline PHẢI có mặt và được viết ĐẦY ĐỦ trong chính chương này (không bỏ, không rút thành tóm tắt, không dời sang chương sau). Các quy tắc chung (yếu tố mới, xung đột, thất bại/phản đòn, bước tiến…) nên được đưa vào BÊN TRONG hoặc xen kẽ sự kiện Outline; vẫn được thêm chi tiết/tình tiết phụ, miễn là không chiếm chỗ hay làm thiếu sự kiện chính. THREADS/FORESHADOWING chỉ là bối cảnh tham khảo, không bắt buộc tiến triển.',
    o.arcProgress ? 'ARC/OUTLINE LOCK — chương này bắt buộc đi đúng hướng sau, không được mở tuyến thay thế (khóa SỰ KIỆN/HƯỚNG ĐI, KHÔNG khóa địa điểm — địa điểm theo QUY TẮC ĐỊA ĐIỂM):\n' + String(o.arcProgress).replace(/\s+/g, ' ').slice(0, 2600) : '',
    o.requiredBeats ? 'REQUIRED BEAT CHECKLIST — PHẢI PHÂN BỔ VÀO SCENE, KHÔNG ĐƯỢC BỎ SÓT:\n' + String(o.requiredBeats).slice(0, 1800) : '',
    Array.isArray(o.outlineItems) && o.outlineItems.length ? ('OUTLINE ĐÁNH SỐ — kế hoạch PHẢI bám sát. Mỗi scene khai báo thêm trường "outlineItems":[số thứ tự các mục nó THỰC HIỆN]. Quy tắc: (1) mọi mục từ 1 đến ' + o.outlineItems.length + ' phải được ĐÚNG MỘT scene thực hiện; (2) các mục theo ĐÚNG thứ tự, không đảo; (3) mỗi scene thực hiện 1–3 mục LIỀN KỀ (có thể gom hoặc tách cảnh để hợp nhịp); (4) tối đa 1 scene nối/chuyển không có mục mới (outlineItems:[]); (5) beats và mustChange của scene lấy từ chính các mục đó, không đổi kết quả; (6) mustChange phải nêu KẾT QUẢ quan sát được khi cảnh xong (dạng "xong khi …": ai làm gì, điều gì thay đổi), vì từng mục sẽ được kiểm tra bằng câu trích dẫn từ văn bản:\n' + o.outlineItems.map((t, i) => (i + 1) + '. ' + String(t).slice(0, 240)).join('\n') + (o.outlineMeta && (o.outlineMeta.resistance || o.outlineMeta.consequence || o.outlineMeta.hook) ? '\nGhi chú kết quả của chương: ' + [o.outlineMeta.resistance && 'Kháng cự: ' + o.outlineMeta.resistance, o.outlineMeta.consequence && 'Hậu quả: ' + o.outlineMeta.consequence, o.outlineMeta.hook && 'Móc kết (endingAnchor): ' + o.outlineMeta.hook].filter(Boolean).join(' | ') : '')) : ''
  ].filter(Boolean).join('\n\n');
}

// V14.0.1: model đôi khi bọc JSON trong markdown hoặc thêm một câu dẫn.
// Chỉ lấy object cân bằng đầu tiên; không coi phản hồi hợp lệ là plan rỗng.
function _repairTruncatedJson(s) {
  // Model bị cắt giữa chừng: đóng chuỗi/mảng/object còn mở rồi thử parse (chỉ dùng khi không còn cách khác).
  const stack = []; let quoted = false, escaped = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quoted) { if (escaped) escaped = false; else if (ch === '\\') escaped = true; else if (ch === '"') quoted = false; continue; }
    if (ch === '"') quoted = true; else if (ch === '{' || ch === '[') stack.push(ch); else if (ch === '}' || ch === ']') stack.pop();
  }
  let out = s;
  if (quoted) out += '"';
  out = out.replace(/[,:\s]+$/, '').replace(/,\s*"[^"]*"\s*$/, '');
  while (stack.length) out += stack.pop() === '{' ? '}' : ']';
  try { return JSON.parse(out); } catch (_) { return null; }
}

function parseAdaptiveScenePlanResponse(raw) {
  if (raw && typeof raw === 'object') return raw;
  let s = String(raw || '').replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '').replace(/<think(?:ing)?>[\s\S]*$/i, '').trim();
  if (!s) return null;
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/i, '').trim();
  try { return JSON.parse(s); } catch (_) {}
  // Thử từng dấu '{' làm điểm bắt đầu (lời dẫn có thể chứa '{' trước JSON thật).
  let tried = 0, pos = s.indexOf('{');
  while (pos >= 0 && tried < 6) {
    tried++;
    let depth = 0, quoted = false, escaped = false, end = -1;
    for (let i = pos; i < s.length; i++) {
      const ch = s[i];
      if (quoted) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') quoted = false;
        continue;
      }
      if (ch === '"') { quoted = true; continue; }
      if (ch === '{') depth++;
      else if (ch === '}') { depth--; if (depth === 0) { end = i; break; } }
    }
    if (end >= 0) {
      try { const o = JSON.parse(s.slice(pos, end + 1)); if (o && typeof o === 'object' && (o.scenes || o.chapterGoal)) return o; } catch (_) {}
    } else {
      const fixed = _repairTruncatedJson(s.slice(pos));
      if (fixed && typeof fixed === 'object' && (fixed.scenes || fixed.chapterGoal)) return fixed;
    }
    pos = s.indexOf('{', pos + 1);
  }
  return null;
}

function normalizeAdaptiveScenePlan(raw, st) {
  const obj = parseAdaptiveScenePlanResponse(raw);
  if (!obj || typeof obj !== 'object' || !Array.isArray(obj.scenes)) return null;
  const limits = adaptiveChapterWordLimits(st || {});
  const scenes = obj.scenes.filter(Boolean).slice(0, 8).map((s, i) => ({
    id: String(s.id || ('S' + (i + 1))).slice(0, 20),
    purpose: String(s.purpose || '').slice(0, 500),
    beats: Array.isArray(s.beats) ? s.beats.map(x => String(x).slice(0, 500)).filter(Boolean).slice(0, 8) : [],
    characters: Array.isArray(s.characters) ? s.characters.map(x => String(x).slice(0, 100)).filter(Boolean).slice(0, 8) : [],
    location: String(s.location || '').slice(0, 180),
    time: String(s.time || '').slice(0, 180),
    targetWords: Math.max(350, Math.min(3800, Number(s.targetWords) || Math.round(limits.target / Math.max(1, obj.scenes.length)))),
    mustChange: String(_planField(s, ['mustChange', 'must_change', 'mustchange', 'must-change', 'change', 'keyChange', 'sceneChange', 'outcome'])).slice(0, 400),
    handoff: String(_planField(s, ['handoff', 'hand_off', 'hand-off', 'handOff', 'transition', 'nextHook', 'bridge'])).slice(0, 400),
    ...(Array.isArray(s.outlineItems) ? { outlineItems: s.outlineItems.map(Number).filter(x => Number.isInteger(x) && x > 0 && x <= 20) } : {})
  }));
  if (!scenes.length) return null;
  const one = x => String(x || '').replace(/\s+/g, ' ').trim();
  const lastSc = scenes[scenes.length - 1];
  // V14.5.2: model lớn hay bỏ trống mustChange/handoff/endingAnchor -> tự suy ra từ purpose/beats và scene kế, thay vì PLAN_REJECTED.
  const chapterGoal = String(_planField(obj, ['chapterGoal', 'chapter_goal', 'goal'])).slice(0, 600)
    || one(scenes[0].purpose || (scenes[0].beats && scenes[0].beats[0])).slice(0, 600);
  const endingAnchor = String(_planField(obj, ['endingAnchor', 'ending_anchor', 'endingHook', 'ending'])).slice(0, 600)
    || one((lastSc.beats && lastSc.beats[lastSc.beats.length - 1]) || lastSc.mustChange || lastSc.purpose).slice(0, 600);
  scenes.forEach((sc, i) => {
    const next = scenes[i + 1];
    if (!sc.mustChange.trim()) sc.mustChange = one(sc.purpose || (sc.beats && sc.beats[0]) || chapterGoal || ('Diễn biến chính của ' + sc.id)).slice(0, 400);
    if (!sc.handoff.trim()) {
      sc.handoff = (next
        ? 'Dẫn sang ' + next.id + ': ' + one(next.purpose || (next.beats && next.beats[0]) || next.location || 'scene kế tiếp')
        : 'Kết chương: ' + one(endingAnchor || 'theo Outline')).slice(0, 400);
    }
  });
  return { chapterGoal, endingAnchor, scenes };
}

function _planField(o, keys) {
  for (const k of keys) { const v = o && o[k]; if (v == null) continue; const t = Array.isArray(v) ? v.join('; ') : (typeof v === 'object' ? '' : String(v)); if (t.trim()) return t; }
  return '';
}

// V14: Contract-First — kế hoạch AI không được tự thay đổi các trường này.
function compactChapterContract(contract) {
  const c = contract || {};
  return {
    chapterNumber: Number(c.chapterNumber) || 0,
    arcGoal: String(c.arcGoal || '').replace(/\s+/g, ' ').slice(0, 700),
    chapterOutline: String(c.chapterOutline || '').replace(/\s+/g, ' ').slice(0, 1000),
    requiredBeats: Array.isArray(c.requiredBeats) ? c.requiredBeats.map(x => String(x).replace(/\s+/g, ' ').slice(0, 400)).filter(Boolean).slice(0, 8) : [],
    allowedCharacters: Array.isArray(c.allowedCharacters) ? c.allowedCharacters.map(x => String(x).trim().slice(0, 100)).filter(Boolean).slice(0, 24) : [],
    canonicalCharacters: Array.isArray(c.canonicalCharacters) ? c.canonicalCharacters.map(x => String(x).trim().slice(0, 100)).filter(Boolean).slice(0, 60) : (Array.isArray(c.knownCharacters) ? c.knownCharacters.map(x => String(x).trim().slice(0, 100)).filter(Boolean).slice(0, 60) : []),
    forbiddenDrift: Array.isArray(c.forbiddenDrift) ? c.forbiddenDrift.map(x => String(x).replace(/\s+/g, ' ').slice(0, 300)).filter(Boolean).slice(0, 8) : [],
    userBrief: String(c.userBrief || '').replace(/\s+/g, ' ').slice(0, 2000),
    nameSource: String(c.nameSource || '').replace(/\s+/g, ' ').slice(0, 30000),
    openingContinuity: String(c.openingContinuity || '').replace(/\s+/g, ' ').slice(-1200),
    mustChange: String(c.mustChange || '').replace(/\s+/g, ' ').slice(0, 600),
    minWords: Number(c.minWords) || chapterWordLimits().minAccept,
    maxWords: Number(c.maxWords) || chapterWordLimits().maxAccept
  };
}

// V14.0.8: bản contract ĐƯA VÀO PROMPT/HIỂN THỊ — bỏ userBrief (chỉ để validator đối chiếu; Mệnh lệnh/Gợi ý đã có sẵn trong prompt,
// nhét lại sẽ tốn token ở mọi scene và làm khung "Kế hoạch" tràn quy tắc chương).
function promptChapterContract(contract) {
  const c = compactChapterContract(contract);
  delete c.userBrief;
  delete c.nameSource;
  return c;
}

function _contractNameSet(contract) {
  const c = compactChapterContract(contract);
  return new Set([].concat(c.allowedCharacters || [], c.canonicalCharacters || []).map(normalizeName).filter(Boolean));
}

// V14.0.11: so khớp tên theo TỪNG TIẾNG: "Mỹ Duyên" thuộc cast nếu cast có "Trần Mỹ Duyên" (và ngược lại); biệt danh/alias nằm sẵn trong cast.
function _nameInCast(name, allowedSet) {
  const n = normalizeName(name);
  if (allowedSet.has(n)) return true;
  const nt = n.split(' ').filter(Boolean);
  for (const a of allowedSet) {
    const at = String(a).split(' ').filter(Boolean);
    if (at.length >= 2 && nt.length >= 2 && (nt.every(t => at.includes(t)) || at.every(t => nt.includes(t)))) return true;
  }
  return false;
}

// V14.0.12: tên đã được nhắc trong Outline/Arc/Gợi ý/chương gần nhất là nhân vật CÓ THẬT của truyện (Character Database chỉ chưa kịp cập nhật).
function _nameInText(name, text) {
  const t = normalizeName(text);
  if (!t) return false;
  const n = normalizeName(name);
  if (n && t.includes(n)) return true;
  const tk = n.split(' ').filter(Boolean);
  return tk.length >= 3 && t.includes(tk.slice(-2).join(' ')); // "Trần Văn Hải" ~ "Văn Hải"
}

function _looksLikeNamedCharacter(value) {
  const s = String(value || '').trim();
  return /^[A-ZÀ-ỸĐ][\p{L}]+(?:\s+[A-ZÀ-ỸĐ][\p{L}]+)+$/u.test(s);
}

function validateAdaptiveScenePlan(plan, contract) {
  const p = plan || {}, c = compactChapterContract(contract), errors = [];
  if (!p || !Array.isArray(p.scenes) || !p.scenes.length) errors.push('Scene Graph không có scene.');
  if (!String(p.chapterGoal || '').trim()) errors.push('Scene Graph thiếu chapterGoal.');
  if (!String(p.endingAnchor || '').trim()) errors.push('Scene Graph thiếu endingAnchor.');
  const allowed = _contractNameSet(c), outsiders = [];
  (p.scenes || []).forEach(s => {
    if (!String(s.mustChange || '').trim()) errors.push((s.id || 'scene') + ' thiếu mustChange.');
    if (!String(s.handoff || '').trim()) errors.push((s.id || 'scene') + ' thiếu handoff.');
    (s.characters || []).forEach(name => {
      if (_looksLikeNamedCharacter(name) && allowed.size && !_nameInCast(name, allowed) && !_nameInText(name, c.nameSource) && !outsiders.includes(String(name).trim())) outsiders.push(String(name).trim());
    });
  });
  if (outsiders.length) errors.push('Nhân vật ngoài Canon Cast: ' + outsiders.join(', ') + ' (nếu là nhân vật thật thì thêm vào Story Bible/Outline; nếu không thì bỏ khỏi plan)');
  // V14.0.6: so khớp THEO CỤM CHỦ ĐỀ nguyên vẹn (vệ sĩ, khách sạn, váy cưới...) thay vì từng âm tiết rời
  // ("vệ", "sĩ", "khách"... trùng "bảo vệ", "bác sĩ", "khách" thông thường nên chương nào cũng bị từ chối).
  // Chủ đề nào Outline/Arc/requiredBeats của chương ĐÃ ghi rõ thì được phép xuất hiện trong plan.
  const allPlan = JSON.stringify(p).toLowerCase();
  // Chủ đề được phép nếu đã có trong: Outline/Arc/beat, MỆNH LỆNH + GỢI Ý của người dùng, hoặc đoạn kết chương trước
  // (cảnh đang diễn ra ở khách sạn thì chương sau nối tiếp ở đó là liên tục, không phải lệch tuyến).
  const allowedSource = [c.chapterOutline, c.arcGoal, c.mustChange, c.userBrief, c.openingContinuity].concat(c.requiredBeats || []).join(' ').toLowerCase();
  const DRIFT_TOPICS = [
    { rule: /vệ sĩ/i, plan: /vệ sĩ/ },
    { rule: /khách sạn/i, plan: /khách sạn/ },
    { rule: /váy cưới/i, plan: /váy cưới|shop váy|tiệm váy|cửa hàng váy/ },
    { rule: /kim chi/i, plan: /kim chi/ }
  ];
  (c.forbiddenDrift || []).forEach(rule => {
    DRIFT_TOPICS.forEach(t => {
      if (t.rule.test(String(rule)) && t.plan.test(allPlan) && !t.plan.test(allowedSource)) {
        errors.push('Plan nhắc tới "' + (allPlan.match(t.plan) || [''])[0] + '" nhưng Outline/Brief/Gợi ý/đoạn kết chương trước không có — bỏ tuyến này hoặc ghi rõ vào Outline/Gợi ý. Luật: ' + String(rule).slice(0, 140));
      }
    });
  });
  return { ok: errors.length === 0, errors: errors.slice(0, 20), contract: c, outsiders };
}

function validateSceneTextAgainstContract(text, contract) {
  const c = compactChapterContract(contract), t = String(text || ''), errors = [];
  if (t.trim().length < 80) errors.push('scene quá ngắn');
  const allowed = _contractNameSet(c);
  const names = (c.allowedCharacters || []).map(String).filter(Boolean);
  // Chỉ chặn các nhân vật đã biết trong Story Bible nhưng không được phép ở chương này;
  // không cố đoán mọi danh từ chung trong văn xuôi.
  const known = Array.isArray(contract && contract.knownCharacters) ? contract.knownCharacters : [];
  known.forEach(name => {
    if (!name || allowed.has(normalizeName(name))) return;
    const re = new RegExp('(^|[^\\p{L}])' + String(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '([^\\p{L}]|$)', 'iu');
    if (re.test(t)) errors.push('scene dùng nhân vật ngoài allowed cast: ' + name);
  });
  return { ok: errors.length === 0, errors: errors.slice(0, 10) };
}

/* ===== V14.0.16 — KIỂM TRA TỪNG SCENE (code, 0 token) + rà AI tùy chọn =====
   Lỗi NẶNG (errors) -> viết lại ĐÚNG scene đó ngay (không ghép tiếp scene sai vào chương).
   Cảnh báo (warnings) -> chỉ ghi telemetry, không tốn thêm lượt gọi AI. */
const SCENE_STOP_TOKENS = new Set(['va','la','cua','mot','cac','nhung','trong','khi','cho','voi','duoc','nay','kia','the','nao','thi','den','tu','ra','vao','len','xuong','nhu','nen','ma','cung','da','dang','se','con','chi','rat','hon','nhieu','khong','co','nguoi','viec','dieu','luc','sau','truoc','nhau','lai','roi','ve','di','de','tren','duoi','giua','ngoai','minh','ho','no','anh','chi','em','ong','ba','cau','phai','biet','thay','muon','can','moi','van','vua','cung','hay','hoac','neu','vi','nen','boi','tai','theo','sang','qua']);
const SCENE_LEAK_RE = /(^|\n)\s*(?:\*\*|#{1,4}\s*)?(?:scene|cảnh|canh)\s*\d+\s*[:.\-—)]|\b(?:CONTRACT COMPACT|STATE DELTA|ALLOWED CAST|STYLE LOCK|REQUIRED CHECKLIST|ĐIỂM KẾT BẮT BUỘC|RÀO_CHẮN_TUỔI)\b/i;
// V14.5.4: model lớn hay tự thêm tiêu đề "Scene 2:" / "**Cảnh 2.**" hoặc nhắc tên khối chỉ dẫn -> gỡ các dòng đó thay vì loại cả scene.
const SCENE_LEAK_KW_RE = /\b(?:CONTRACT COMPACT|STATE DELTA|ALLOWED CAST|STYLE LOCK|REQUIRED CHECKLIST|ĐIỂM KẾT BẮT BUỘC|RÀO_CHẮN_TUỔI)\b/i;
const SCENE_HEAD_RE = /^\s*(?:\*\*|__|#{1,4}\s*)?\s*(?:scene|cảnh|canh)\s*\d+\s*(?:\*\*|__)?\s*[:.\-—–)]\s*(?:\*\*|__)?\s*/i;
function stripSceneLeaks(text) {
  const out = [];
  String(text || '').split('\n').forEach(line => {
    if (SCENE_LEAK_KW_RE.test(line)) return;                        // dòng nhắc khối chỉ dẫn -> bỏ
    const m = line.match(SCENE_HEAD_RE);
    if (m) { const rest = line.slice(m[0].length).replace(/^\s*(?:\*\*|__)\s*/, '').trim(); if (rest.length < 25) return; line = rest; } // tiêu đề trơ -> bỏ; "Scene 2: văn xuôi…" -> giữ phần văn xuôi
    out.push(line);
  });
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
function _sceneTokens(text) {
  return normalizeName(text).split(/[^a-z0-9đ]+/).filter(t => t.length >= 3 && !SCENE_STOP_TOKENS.has(t));
}
// Tỉ lệ từ khóa của `phrase` xuất hiện trong `text` (null nếu phrase quá ít từ khóa để so sánh).
function sceneKeywordCoverage(text, phrase) {
  const pt = Array.from(new Set(_sceneTokens(phrase)));
  if (pt.length < 3) return null;
  const tt = new Set(_sceneTokens(text));
  return pt.filter(t => tt.has(t)).length / pt.length;
}
function checkSceneQuality(text, scene, ctx) {
  ctx = ctx || {}; scene = scene || {};
  const t = String(text || ''), words = countWords(t), target = Number(scene.targetWords) || 0;
  const base = validateSceneTextAgainstContract(t, ctx.contract);
  const errors = base.errors.slice(), warnings = [];
  if (words < 80 && !errors.includes('scene quá ngắn')) errors.push('scene quá ngắn');
  if (SCENE_LEAK_RE.test(t)) errors.push('scene lộ chỉ dẫn/tiêu đề (vd "Scene 2:", CONTRACT, STATE DELTA) — chỉ được trả văn xuôi');
  if (target && words >= 80 && words < target * 0.5) warnings.push('scene ngắn hơn 50% ngân sách (' + words + '/' + target + ' từ) — dựa vào bước bù từ');
  if (target && words > target * 2.2) warnings.push('scene dài gấp ' + (words / target).toFixed(1) + ' lần ngân sách (' + words + '/' + target + ' từ)');
  if (words >= 80 && !/[.!?…"”»)\]]\s*$/.test(t.trim())) warnings.push('scene kết thúc giữa câu (có thể bị cắt)');
  if (words >= 80 && scene.mustChange) {
    const cov = sceneKeywordCoverage(t, scene.mustChange);
    if (cov !== null && cov < 0.2) warnings.push('mustChange có vẻ chưa thực hiện: "' + String(scene.mustChange).slice(0, 90) + '"');
  }
  if (words >= 80 && Array.isArray(scene.characters) && scene.characters.length) {
    const nt = ' ' + normalizeName(t).replace(/[^a-z0-9\u0111]+/g, ' ') + ' ';
    const mentioned = scene.characters.some(n => {
      const full = normalizeName(n).replace(/[^a-z0-9\u0111]+/g, ' ').trim(), toks = full.split(' ').filter(x => x.length >= 2);
      return toks.length && (nt.includes(' ' + full + ' ') || nt.includes(' ' + toks[toks.length - 1] + ' '));
    });
    if (!mentioned) warnings.push('không nhắc tên nhân vật nào trong kế hoạch scene (' + scene.characters.slice(0, 3).join(', ') + ')');
  }
  if (words >= 80 && ctx.isFinal && ctx.endingAnchor) {
    const tail = t.slice(Math.floor(t.length * 0.6)), cov = sceneKeywordCoverage(tail, ctx.endingAnchor);
    if (cov !== null && cov < 0.2) warnings.push('đoạn cuối chưa chạm điểm kết dự kiến: "' + String(ctx.endingAnchor).slice(0, 90) + '"');
  }
  return { ok: errors.length === 0, errors: errors.slice(0, 8), warnings: warnings.slice(0, 6), words };
}
// Rà AI nhỏ cho MỘT scene (tùy chọn, mặc định tắt): chỉ gửi contract scene + văn bản scene, không gửi cả chương.
function buildSceneReviewPrompt(o) {
  o = o || {}; const s = o.scene || {};
  const cc = o.chapterContract ? promptChapterContract(o.chapterContract) : null;
  return [
    'KIỂM TRA MỘT SCENE tiểu thuyết so với kế hoạch. Chỉ trả JSON: {"ok":true|false,"issues":[{"code":"MUST_CHANGE|LOCATION_TIME|NEW_THREAD|CAST|HANDOFF","msg":"ngắn gọn, nêu cách sửa"}]}',
    'Chỉ báo lỗi CHẮC CHẮN. Văn phong, nhịp, từ ngữ KHÔNG phải lỗi. HANDOFF chỉ là gợi ý và KHÔNG báo vì scene sau khác địa điểm/thời điểm (scene sau sẽ tự có câu chuyển cảnh). KHÔNG tự nghĩ thêm yêu cầu: chỉ đối chiếu với chữ trong SCENE CONTRACT; ví dụ hay cách làm bạn hình dung KHÔNG phải điều bắt buộc.',
    '- MUST_CHANGE: thay đổi cốt lõi trong mustChange HOÀN TOÀN vắng trong văn bản. Thực hiện một phần, hoặc bằng hành động khác với cách bạn hình dung, vẫn là ĐẠT. Không đòi hành động/kết quả cụ thể mà mustChange không nêu; thiếu một chi tiết nhỏ thì KHÔNG báo.\n- LOCATION_TIME: địa điểm/thời điểm trái kế hoạch mà không có câu chuyển cảnh.\n- NEW_THREAD: tự mở tuyến/biến cố lớn hoặc nhân vật quan trọng mới ngoài kế hoạch.\n- CAST: dùng nhân vật ngoài allowed cast làm vai chính của cảnh.\n- HANDOFF: phần cuối không dẫn tới scene sau.',
    'SCENE CONTRACT:\n' + JSON.stringify(compactSceneContract(s)),
    cc ? 'CHAPTER CONTRACT:\n' + JSON.stringify({ allowedCharacters: cc.allowedCharacters, forbiddenDrift: cc.forbiddenDrift }) : '',
    o.nextScene ? 'SCENE SAU (để xét handoff): ' + JSON.stringify({ location: o.nextScene.location, time: o.nextScene.time, purpose: String(o.nextScene.purpose || '').slice(0, 160) }) : '',
    'VĂN BẢN SCENE:\n' + String(o.text || '').slice(0, 9000)
  ].filter(Boolean).join('\n\n');
}
function parseSceneReviewResponse(raw) {
  // Không dùng stripThinkingOutput: JSON thuần ASCII sẽ bị coi là "khối tiếng Anh" và bị xóa.
  const t = String(raw || '').replace(/<think(?:ing)?[\s>][\s\S]*?<\/think(?:ing)?>/gi, '');
  const i = t.indexOf('{'), j = t.lastIndexOf('}');
  if (i < 0 || j <= i) return null;
  let obj; try { obj = JSON.parse(t.slice(i, j + 1)); } catch (_) { return null; }
  if (!obj || typeof obj !== 'object') return null;
  const issues = Array.isArray(obj.issues) ? obj.issues : [];
  const errors = [], warnings = [];
  issues.slice(0, 6).forEach(x => {
    const code = String(x && x.code || '').toUpperCase(), msg = String(x && (x.msg || x.message) || '').replace(/\s+/g, ' ').slice(0, 360);
    if (!msg) return;
    (code === 'HANDOFF' ? warnings : errors).push((code || 'ISSUE') + ': ' + msg);
  });
  return { ok: obj.ok !== false && !errors.length, errors, warnings };
}

/* ===== V14.5.9 — SỔ BẰNG CHỨNG SỰ KIỆN OUTLINE =====
   Mỗi mục Outline được giao cho một scene; scene viết xong thì AI phải TRÍCH CÂU NGUYÊN VĂN làm bằng chứng cho từng mục.
   Code kiểm tra câu trích có thật trong văn bản (chống bịa). Mục thiếu -> vá CỤC BỘ đúng scene đó; cuối chương chỉ chốt lại bằng sổ này
   (thay cho đối chiếu từ khóa vốn hay báo thừa khi truyện viết ý đó bằng câu chữ khác). */
function _evNorm(x) { return String(x || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim(); }
function beatEvidenceInText(evidence, text) {
  const e = _evNorm(evidence), t = _evNorm(text);
  if (e.split(' ').filter(Boolean).length < 3) return false;
  if (t.includes(e)) return true;
  const et = e.split(' ').filter(w => w.length >= 2), tt = new Set(t.split(' '));
  return et.length >= 4 && et.filter(w => tt.has(w)).length / et.length >= 0.7;
}
/* V14.5.14: MỤC OUTLINE GHÉP (liệt kê >= 3 hành động: "Còng tay, đeo vòng cổ, bắt quỳ và …") được tách thành Ý CON.
   Trước đây chỉ cần một câu trích cho cả mục là qua kiểm tra, nên chỉ một ý con xuất hiện (đâu đó trong cảnh) vẫn "done"; bộ chấm cuối chương mới bắt lỗi -> viết xong mới biết thiếu. */
function outlineItemParts(text) {
  const parts = String(text || '').replace(/\s+/g, ' ').trim()
    .split(/\s*(?:,|;|\s\+\s|\s+và\s+|\.\s+(?=\p{Lu}))\s*/u)
    .map(s => s.replace(/[.\s]+$/u, '').trim()).filter(s => s.length >= 4);
  return parts.length >= 3 && parts.length <= 7 ? parts : [];
}
function outlineItemIsCompound(text) { return outlineItemParts(text).length >= 3; }
function buildBeatEvidencePrompt(o) {
  o = o || {}; const items = Array.isArray(o.items) ? o.items : [];
  const itemLine = x => {
    const t = String(x.text || '').replace(/\s+/g, ' ').slice(0, 300), parts = outlineItemParts(t);
    return x.n + '. ' + t + (parts.length ? '  [GỒM ' + parts.length + ' Ý CON, phải có ĐỦ TẤT CẢ: ' + parts.map((p, k) => (k + 1) + ') ' + p).join(' · ') + ']' : '');
  };
  const hasParts = items.some(x => outlineItemParts(x.text).length);
  return [
    'KIỂM TRA SỰ KIỆN BẮT BUỘC của ' + (o.scope === 'chapter' ? 'CHƯƠNG' : 'MỘT SCENE') + ' tiểu thuyết. Với MỖI sự kiện dưới đây, quyết định văn bản đã THỰC HIỆN nó chưa.',
    'Chỉ trả JSON: {"items":[{"n":1,"done":true,"evidence":"trích NGUYÊN VĂN 6–25 từ liên tục từ văn bản"}]} — evidence để rỗng nếu done=false.',
    'QUY TẮC: done=true khi sự kiện thực sự DIỄN RA trong truyện (hành động/lời thoại/thông tin/hậu quả cụ thể), kể cả viết bằng câu chữ khác hay thứ tự khác. done=false khi hoàn toàn vắng, chỉ được nhắc thoáng qua/tóm tắt một câu, hoặc diễn ra ngược lại. Không đòi chi tiết mà sự kiện không nêu. evidence PHẢI chép đúng từng chữ từ văn bản, không viết lại.',
    hasParts ? 'MỤC CÓ Ý CON: done=true CHỈ KHI TẤT CẢ các ý con đều thực sự diễn ra (không đòi từng chữ), và chúng thuộc MỘT đoạn cảnh liền mạch chứ không rải ở những cảnh/đoạn xa nhau. Thiếu dù một ý con -> done=false.' : '',
    'SỰ KIỆN CẦN KIỂM TRA:\n' + items.map(itemLine).join('\n'),
    'VĂN BẢN:\n' + String(o.text || '').slice(0, o.scope === 'chapter' ? 42000 : 12000)
  ].join('\n\n');
}
// Trả { results:[{n,done,evidence}], missing:[n], unknown:[n] } hoặc null nếu không đọc được. done=true mà câu trích không có trong văn bản -> coi là CHƯA (chống bịa).
function parseBeatEvidence(raw, ns, text) {
  const t = String(raw || '').replace(/<think(?:ing)?[\s>][\s\S]*?<\/think(?:ing)?>/gi, '');
  const i = t.indexOf('{'), j = t.lastIndexOf('}');
  if (i < 0 || j <= i) return null;
  let obj; try { obj = JSON.parse(t.slice(i, j + 1)); } catch (_) { return null; }
  const arr = obj && Array.isArray(obj.items) ? obj.items : null;
  if (!arr) return null;
  const want = new Set((ns || []).map(Number)), by = {};
  arr.forEach(x => { const n = Number(x && x.n); if (want.has(n) && !by[n]) by[n] = x; });
  const results = [], missing = [], unknown = [];
  (ns || []).forEach(n => {
    const x = by[n];
    if (!x) { unknown.push(n); return; }
    const ev = String(x.evidence || '').replace(/\s+/g, ' ').trim();
    const done = x.done === true && beatEvidenceInText(ev, text);
    results.push({ n, done, evidence: done ? ev.slice(0, 200) : '' });
    if (!done) missing.push(n);
  });
  return { results, missing, unknown };
}
function beatMissingError(texts) {
  /* V14.5.14: mục ghép thiếu ý con -> KHÔNG vá chèn (chèn rải ý con ra nhiều chỗ, gây cảnh rời rạc/lặp); lỗi này không thuộc diện "vá được" nên scene được VIẾT LẠI liền mạch. */
  const compound = (texts || []).filter(outlineItemIsCompound);
  if (compound.length) return 'THIẾU TRÌNH TỰ BẮT BUỘC (SỰ KIỆN BẮT BUỘC chưa đủ ý con): ' + compound.map(x => '«' + String(x).replace(/\s+/g, ' ').slice(0, 200) + '»').join(' · ') + ' — viết lại scene thành MỘT cảnh liên tục: các ý theo đúng thứ tự, mỗi ý có hành động/lời thoại/phản ứng riêng, kể mỗi ý đúng MỘT lần, không rải sang đoạn khác và không tóm tắt.' + ((texts || []).length > compound.length ? ' Đồng thời còn thiếu: ' + (texts || []).filter(x => !outlineItemIsCompound(x)).map(x => '«' + String(x).replace(/\s+/g, ' ').slice(0, 160) + '»').join(' · ') : '');
  return 'MUST_CHANGE: thiếu SỰ KIỆN BẮT BUỘC (chưa thấy diễn ra trong văn bản): ' + texts.map(x => '«' + String(x).replace(/\s+/g, ' ').slice(0, 160) + '»').join(' · ') + ' — chèn hành động/lời thoại cụ thể cho sự kiện này, không tóm tắt một câu.';
}

/* V14.3: VÁ CỤC BỘ SCENE. Lỗi rà AI kiểu "thiếu chi tiết / thiếu câu chuyển cảnh" (MUST_CHANGE, LOCATION_TIME) sửa được bằng vài câu CHÈN,
   không cần viết lại cả scene. NEW_THREAD / CAST cần gỡ nội dung nên không thuộc diện vá chèn. */
const SCENE_FIX_MAX_ADD = 320;
function sceneErrorsPatchable(errors) {
  const a = Array.isArray(errors) ? errors : [];
  return a.length > 0 && a.every(e => /^(MUST_CHANGE|LOCATION_TIME)\b/i.test(String(e)));
}
function buildSceneFixPrompt(o) {
  o = o || {}; const s = o.scene || {}, wc = countWords(o.text || ''), maxAdd = Number(o.maxAdd) || SCENE_FIX_MAX_ADD;
  const beatNote = (o.errors || []).some(e => /SỰ KIỆN BẮT BUỘC/.test(String(e))) ? 'SỰ KIỆN BẮT BUỘC là việc Outline giao nên ĐƯỢC chèn (không tính là "sự kiện ngoài kế hoạch"): viết thành khoảnh khắc đầy đủ (hành động, lời thoại, phản ứng), đặt ở chỗ hợp lý theo thứ tự nhân quả, TRƯỚC đoạn kết. TUYỆT ĐỐI giữ đúng nhân vật, tên gọi, địa điểm và thời điểm CỦA SCENE NÀY (' + [].concat(s.characters || []).slice(0, 6).join(', ') + (s.location ? ' @ ' + s.location : '') + '): nếu câu sự kiện nhắc nhân vật/nơi chốn khác với scene thì KHÔNG đem tên hay nơi đó vào, chỉ thực hiện phần hành động cho đúng nhân vật có mặt trong scene.' : '';
  return [
    'VÁ CỤC BỘ MỘT SCENE tiểu thuyết bằng cách CHÈN thêm vài câu/đoạn ngắn. KHÔNG viết lại scene, KHÔNG replace/delete, KHÔNG đổi đoạn kết.',
    'LỖI CẦN KHẮC PHỤC (từ bước rà scene):\n' + (o.errors || []).map(e => '- ' + e).join('\n'),
    'SCENE CONTRACT:\n' + JSON.stringify(compactSceneContract(s)),
    o.profile || '',
    'ĐỊNH DẠNG — chỉ trả các khối sau, không giải thích, không markdown:',
    '>>> SAU: <chép NGUYÊN VĂN 6–20 từ CUỐI của một đoạn có sẵn, đúng từng chữ>',
    '<1–3 câu hoặc một đoạn ngắn văn xuôi tiếng Việt thuần, nối mượt với đoạn trước/sau>',
    '>>> TRƯỚC: <chép NGUYÊN VĂN 6–20 từ ĐẦU của một đoạn có sẵn>',
    '<đoạn chèn>',
    beatNote,
    'QUY TẮC: tối đa 3 chỗ chèn, tổng thêm không quá ' + maxAdd + ' từ; mỗi cụm neo khác nhau và duy nhất trong scene; không chèn sau đoạn cuối; không thêm sự kiện lớn, tuyến hay nhân vật mới ngoài kế hoạch; không nhãn, tiêu đề hay ghi chú.',
    'Với MUST_CHANGE: chèn đúng chi tiết/hành động còn thiếu vào chỗ hợp lý. Với LOCATION_TIME: chèn 1–2 câu cầu nối (rời nơi cũ, đến nơi mới, thời điểm mới).',
    '===== VĂN BẢN SCENE (' + wc + ' từ) =====\n' + String(o.text || '').slice(0, 12000) + '\n===== HẾT ====='
  ].filter(Boolean).join('\n\n');
}
// Ghép các khối chèn vào scene. Trả { ok, text, added, reason }.
function applySceneFixInserts(text, raw, maxAdd) {
  const blocks = parseInsertBlocks(raw);
  if (!blocks.length) return { ok: false, reason: 'AI không trả khối chèn hợp lệ' };
  const base = String(text || '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim(); // cùng cách chuẩn hóa với applyChapterPatches, để kiểm tra 'không đổi đoạn kết' không lệch vì khoảng trắng thừa
  const res = applyExpandInserts(base, blocks, countWords(base) + (Number(maxAdd) || SCENE_FIX_MAX_ADD));
  if (!res.applied) return { ok: false, reason: 'không ghép được khối chèn nào' + (res.skipped && res.skipped[0] ? ' (' + res.skipped[0].reason + ')' : '') };
  if (res.added < 8) return { ok: false, reason: 'đoạn chèn quá ít (+' + res.added + ' từ)' };
  return { ok: true, text: res.text, added: res.added, applied: res.applied };
}
// Tóm tắt cảnh báo scene cho người dùng: scene bị "giữ dù AI chê" luôn hiện đầy đủ, rồi tới cảnh báo khác; báo rõ phần bị ẩn.
function summarizeSceneWarnings(stats, maxOther) {
  const st = stats || {}, all = Array.isArray(st.sceneWarnings) ? st.sceneWarnings : [], lim = maxOther == null ? 4 : maxOther;
  const important = all.filter(w => /GIỮ BẢN CUỐI|ĐÃ VÁ/.test(w)), rest = all.filter(w => !/GIỮ BẢN CUỐI|ĐÃ VÁ/.test(w));
  /* V14.3.8: HANDOFF chỉ là gợi ý — gộp thành MỘT dòng ngắn thay vì liệt kê từng câu dài trên thẻ chương. */
  const hand = rest.filter(w => /\bHANDOFF\b/.test(w)), others = rest.filter(w => !/\bHANDOFF\b/.test(w));
  const handIds = Array.from(new Set(hand.map(w => (String(w).match(/^(S\d+)/) || [])[1]).filter(Boolean)));
  const shown = important.concat(others.slice(0, lim)).concat(handIds.length ? ['gợi ý nối scene (HANDOFF, không phải lỗi): ' + handIds.join(', ')] : []), hidden = others.length - Math.min(others.length, lim);
  return { shown, hidden, kept: Array.isArray(st.sceneKept) ? st.sceneKept : [], patched: Array.isArray(st.scenePatched) ? st.scenePatched : [], total: all.length };
}

// Một dòng tóm tắt cho người dùng (đường viết thường hiển thị ở dòng trạng thái). '' nếu không có gì đáng báo.
function formatSceneNote(stats) {
  const st = stats || {}, kept = Array.isArray(st.sceneKept) ? st.sceneKept : [], patched = Array.isArray(st.scenePatched) ? st.scenePatched : [];
  const warnN = Array.isArray(st.sceneWarnings) ? st.sceneWarnings.length : 0;
  const parts = [];
  if (kept.length) parts.push('⚠ scene giữ dù AI rà báo lỗi: ' + kept.join(', ') + ' (nên đọc lại)');
  if (patched.length) parts.push('đã vá cục bộ: ' + patched.join(', '));
  const other = warnN - kept.length - patched.length;
  if (other > 0) parts.push(other + ' cảnh báo scene khác');
  return parts.join(' · ');
}

// V14.0.20: quality contract for Vietnamese-native fiction. Keep this shared so
// normal writing, background writing and adaptive scenes do not drift stylistically.
function vietnameseNovelWritingPrompt() {
  /* V14.10.2: rút từ 12 xuống 8 ý (gộp các ý trùng) để giảm áp lực ràng buộc lên model; vẫn giữ mọi ý có test hợp đồng. */
  return [
    'CHẤT LƯỢNG VĂN XUÔI TIẾNG VIỆT:',
    '- Viết như sáng tác trực tiếp bằng tiếng Việt, không dịch từng chữ. Giữ POV, xưng hô, địa vị và giọng riêng từng nhân vật.',
    '- Mỗi lượt thoại có mục đích. Tách người nói thành đoạn riêng, ưu tiên đoạn ngắn-vừa dễ đọc trên điện thoại. Thoại có ẩn ý: né tránh, ngắt lời, nói lệch hoặc im lặng khi bị dồn; không giải thích cốt truyện hay cảm xúc thành lời thoại diễn thuyết.',
    '- Thể hiện cảm xúc bằng hành động, phản ứng cơ thể và chi tiết quan sát được, không liên tục gọi tên cảm xúc; xen câu ngắn và câu dài, không mở liên tiếp nhiều câu bằng cùng chủ ngữ.',
    '- Cảnh có thể có điều nhân vật muốn, vật cản, một lựa chọn có giá phải trả và một thay đổi (quyền lực, hiểu biết, niềm tin, nguy hiểm hoặc quan hệ) khi cảnh cần — không bắt buộc đủ ở mọi cảnh; cảnh chậm, tĩnh hay chỉ là đối thoại/nội tâm/không khí theo ý tác giả vẫn hợp lệ; không viết thành chuỗi sự kiện liệt kê.',
    '- Chi tiết cảm giác cụ thể và riêng của cảnh, không chỉ thị giác (mùi, âm thanh, xúc giác, nhiệt độ); không dùng sáo ngữ có sẵn.',
    '- Chậm nhịp ở khoảnh khắc nặng và để lại dư âm trước khi chuyển cảnh; nén nhịp ở phần chuyển tiếp.',
    '- Kết cảnh tự nhiên: có thể bằng bước ngoặt, câu hỏi mở, hậu quả đang tới hoặc một khoảnh khắc lặng; không kết bằng đoạn tóm tắt cảm xúc hay lời bình của người kể.',
    '- Không recap đầu chương nếu không cần; không chèn nhãn ngày giờ, tiêu đề scene, metadata hay ghi chú của AI vào văn xuôi.'
  ].join('\n');
}

// V14.3.2: scene prompt CHỈ nhận checklist của chính scene đó (trước đây cả outline chương bị lặp 3 lần trong mọi scene prompt -> model kể lại toàn bộ chuỗi sự kiện ở từng scene).
/* V14.5.14: meta = ghi chú Kháng cự/Hậu quả của Outline chương; items = các mục Outline đánh số. Trước đây prompt VIẾT scene không thấy "Kháng cự" (chỉ prompt lập kế hoạch thấy)
   nên writer tước dao ngay dù Outline đòi "chống trả quyết liệt"; mục ghép cũng không có "trình tự liên tục" để writer giữ trong MỘT cảnh. */
function sceneScopeOf(scenes, i, meta, items) {
  const list = Array.isArray(scenes) ? scenes : [];
  const pick = sc => [sc && sc.id, String((sc && sc.mustChange) || '').replace(/\s+/g, ' ').trim().slice(0, 220)].filter(Boolean).join(': ');
  const scope = { index: i, total: list.length, done: list.slice(0, i).map(pick).filter(Boolean), later: list.slice(i + 1).map(pick).filter(Boolean), notes: [], sequences: [] };
  const cur = list[i], own = cur && Array.isArray(cur.outlineItems) ? cur.outlineItems.map(Number).filter(n => n >= 1) : [];
  if (!own.length) return scope;
  const m = meta || {}, clean = v => String(v || '').replace(/\s+/g, ' ').trim().slice(0, 260);
  if (clean(m.resistance)) scope.notes.push('KHÁNG CỰ CỦA CHƯƠNG (diễn tiến xuyên suốt các scene; scene này chỉ thể hiện phần hợp với vị trí của nó, không kể lại phần đã có, không rút ngắn thành một câu. Nếu mục của scene là kháng cự rồi bị khống chế/tước vũ khí thì phải viết cuộc giằng co thật — nhiều nhịp đòn/đỡ/phản ứng — TRƯỚC khi bị khống chế, không tước ngay): ' + clean(m.resistance));
  if (clean(m.consequence)) {
    const idxs = []; list.forEach((sc, k) => { if (sc && Array.isArray(sc.outlineItems) && sc.outlineItems.length) idxs.push(k); });
    let owner = idxs.length ? idxs[idxs.length - 1] : -1, best = 0;
    const ct = _beatToks(m.consequence);
    idxs.forEach(k => {
      const pool = new Set(); list[k].outlineItems.forEach(n => _beatToks((items || [])[n - 1] || '').forEach(w => pool.add(w)));
      const hit = ct.filter(w => pool.has(w)).length;
      if (hit > best) { best = hit; owner = k; }
    });
    if (owner === i) scope.notes.push('HẬU QUẢ CẦN THỂ HIỆN (một lần, ở scene này): ' + clean(m.consequence));
  }
  own.forEach(n => {
    const parts = outlineItemParts((items || [])[n - 1] || '');
    if (parts.length >= 3) scope.sequences.push(parts);
  });
  return scope;
}
// V14.5.14: tách mệnh đề Hậu quả đã được một mục Outline nêu -> bỏ khỏi ghi chú, tránh một sự kiện bị yêu cầu hai lần (nguồn của cảnh lặp ba lần).
function _beatToks(t) { return Array.from(new Set(normalizeName(t).split(/[^a-z0-9đ]+/).filter(w => w.length >= 2 && !SCENE_STOP_TOKENS.has(w)))); }
function outlineClauseCovered(clause, items) {
  const ct = _beatToks(clause); if (ct.length < 2) return false;
  const pool = new Set(); (items || []).forEach(it => _beatToks(it).forEach(w => pool.add(w)));
  return ct.filter(w => pool.has(w)).length / ct.length >= 0.6;
}
function dedupeOutlineMeta(meta, items) {
  const out = Object.assign({}, meta || {});
  if (out.consequence) {
    const keep = String(out.consequence).split(/\s*(?:\s\+\s|;)\s*/).map(s => s.trim()).filter(Boolean).filter(c => !outlineClauseCovered(c, items));
    if (keep.length) out.consequence = keep.join(' + '); else delete out.consequence;
  }
  return out;
}
function sceneScopedContract(contract) {
  const c = promptChapterContract(contract);
  delete c.chapterOutline; delete c.requiredBeats; delete c.mustChange;
  c.arcGoal = String(c.arcGoal || '').slice(0, 240);
  return c;
}
function sceneScopedChecklistBlock(scene, scope) {
  const s = scene || {}, sc = scope || {};
  const mine = [String(s.mustChange || '')].concat(Array.isArray(s.beats) ? s.beats : []).map(x => String(x).replace(/\s+/g, ' ').trim().slice(0, 220)).filter(Boolean);
  const perBeat = (Number(s.targetWords) && Array.isArray(s.beats) && s.beats.length) ? Math.round(Number(s.targetWords) / s.beats.length / 10) * 10 : 0;
  const out = ['CHECKLIST RIÊNG CỦA SCENE ' + (s.id || '') + ' (' + ((sc.index || 0) + 1) + '/' + (sc.total || '?') + ') — chỉ thực hiện các mục này rồi dừng ở handoff' + (perBeat >= 150 ? '; mỗi mục viết thành cảnh đầy đủ (hành động, lời thoại, phản ứng), khoảng ' + perBeat + ' từ/mục, không tóm tắt' : '') + ':\n- ' + mine.join('\n- ')];
  if (sc.done && sc.done.length) out.push('ĐÃ KỂ XONG Ở SCENE TRƯỚC — TUYỆT ĐỐI KHÔNG kể lại hay diễn đạt lại (chỉ được nhắc hậu quả bằng một mệnh đề ngắn):\n- ' + sc.done.join('\n- '));
  if (sc.later && sc.later.length) out.push('DÀNH CHO SCENE SAU — KHÔNG kể diễn biến ở scene này; chỉ được gợi sang bằng 1–2 câu cuối theo handoff:\n- ' + sc.later.join('\n- '));
  (sc.sequences || []).forEach(parts => out.push('TRÌNH TỰ LIÊN TỤC BẮT BUỘC — viết trong MỘT cảnh liền mạch, đúng thứ tự, mỗi bước kể ĐÚNG MỘT LẦN (không tách sang đoạn khác, không nhắc lại như hậu quả, không bỏ bước): ' + parts.join(' → ')));
  (sc.notes || []).forEach(n => out.push(n));
  return out.join('\n\n');
}
// V14.3.2: phát hiện scene mới KỂ LẠI sự kiện đã có ở scene trước bằng câu chữ khác (so theo từ đặc trưng của từng đoạn, không cần trùng nguyên văn).
function sceneParaphraseOverlap(priorText, newText) {
  const pri = _splitParas(priorText), cur = _splitParas(newText);
  if (pri.length < 2 || cur.length < 3) return { hit: 0, total: 0 };
  const all = pri.concat(cur), prof = _paraProfiles(all);
  let hit = 0, total = 0;
  for (let k = pri.length; k < all.length; k++) {
    if (prof[k].size < 5) continue; total++;
    for (let j = 0; j < pri.length; j++) if (_setSim(prof[k], prof[j]) >= 0.45) { hit++; break; }
  }
  return { hit, total };
}

/* V14.3.8: scene bị cắt giữa câu (hết token) -> lùi về câu hoàn chỉnh gần nhất ngay khi nhận, thay vì để câu cụt nằm giữa chương. Chỉ cắt khi phần dở ngắn (<= 60 từ). */
function trimDanglingSceneEnd(text) {
  const t = String(text || '').replace(/\s+$/, '');
  if (!t || /[.!?…"”»)\]*]\s*$/.test(t)) return t;
  const paras = t.split(/\n{2,}/), last = paras.pop() || '';
  const ends = Array.from(last.matchAll(/[.!?…]["”»)\]]*(?=\s|$)/g));
  if (ends.length) {
    const e = ends[ends.length - 1], idx = e.index + e[0].length;
    if (countWords(last.slice(idx)) <= 60) return paras.concat([last.slice(0, idx).trimEnd()]).join('\n\n');
    return t;
  }
  if (paras.length && countWords(last) <= 40) return paras.join('\n\n');
  return t;
}
/* V14.3.8: scene khác địa điểm/thời điểm so với scene trước -> BẮT BUỘC mở bằng câu chuyển cảnh (nguyên nhân phổ biến của cảnh báo HANDOFF "scene sau diễn ra buổi tối tại tầng hầm nhưng scene này kết thúc vào buổi sáng..."). */
function _sceneNorm(x) { return String(x || '').toLowerCase().replace(/\s+/g, ' ').trim(); }
function _sceneSame(a, b) { const x = _sceneNorm(a), y = _sceneNorm(b); return !x || !y || x === y || x.includes(y) || y.includes(x) || /^tiếp nối|^ngay sau/.test(x) || /^tiếp nối|^ngay sau/.test(y); }
/* V14.11.3: SỔ VẬT DỤNG/TRANG PHỤC ĐÃ DIỄN RA. Scene sau chỉ thấy 1200 ký tự cuối của scene trước nên quên món đã tháo/đã đeo ở các scene xa hơn
   (vd. S1 tháo khẩu trang, S3 lại tự tháo). Hàm xác định, không gọi AI: gom các câu có động từ đổi trạng thái + tên vật dụng/trang phục từ các scene đã viết. */
const _ITEM_VERB_RE = /(?:tháo|cởi|gỡ|lột|bỏ ra|đeo|mang|mặc|đội|gắn|kẹp|cài|nhét|rút|buộc|trói|thắt|cất|lấy ra|đặt xuống|đút|khoác|quấn|bịt|che|mở ra|đóng|khóa|treo)/i;
const _ITEM_NOUN_RE = /(?:khẩu trang|mặt nạ|áo|váy|quần|giày|dép|tất|vớ|khăn|dải|dây|xích|chuông|kẹp|vòng|đai|thắt lưng|cà vạt|găng|kính|nhẫn|mũ|nơ|nút|trứng|thẻ|chìa khóa|điện thoại|túi|ô\b|vòng cổ|lụa|bịt|đồng hồ|hộp|chai|khay|còng)/i;
function itemStateDigest(texts, opts) {
  const o = opts || {}, maxSent = o.maxSent || 14, maxChars = o.maxChars || 1700, out = [], seen = new Set();
  (Array.isArray(texts) ? texts : [texts]).forEach(tx => {
    String(tx || '').split(/\n+/).forEach(par => par.split(/(?<=[.!?…”"])\s+/).forEach(s => {
      s = s.replace(/\s+/g, ' ').trim();
      if (s.length < 14 || s.length > 260 || !_ITEM_VERB_RE.test(s) || !_ITEM_NOUN_RE.test(s)) return;
      const key = s.toLowerCase().slice(0, 90); if (seen.has(key)) return; seen.add(key); out.push(s);
    }));
  });
  let sel = out.slice(-maxSent), total = 0; const keep = [];
  for (let k = sel.length - 1; k >= 0; k--) { total += sel[k].length + 3; if (total > maxChars) break; keep.unshift(sel[k]); }
  return keep;
}
function itemStateBlock(o) {
  const a = o && o.itemDigest; if (!a || !a.length) return '';
  return (o.isOpeningScene
    ? 'TRẠNG THÁI VẬT DỤNG/TRANG PHỤC CUỐI CHƯƠNG TRƯỚC (đối chiếu để nối đúng: món nào ĐANG trên người, món nào ĐÃ tháo/đặt xuống, ở vị trí nào):\n'
    : 'SỔ VẬT DỤNG/TRANG PHỤC ĐÃ DIỄN RA TRONG CHƯƠNG NÀY (đã xảy ra rồi — KHÔNG làm lại cùng hành động: món đã tháo thì không tháo lại, món đã đeo thì không đeo lại; muốn đổi trạng thái phải có hành động rõ ràng; giữ đúng vị trí trên người):\n')
    + a.map(s => '- ' + s).join('\n');
}
function sceneBridgeBlock(scene, prev) {
  if (!scene || !prev) return '';
  const locDiff = !_sceneSame(scene.location, prev.location), timeDiff = !_sceneSame(scene.time, prev.time);
  if (!locDiff && !timeDiff) return '';
  return 'CẦU NỐI BẮT BUỘC: scene trước kết thúc ở "' + String(prev.location || '?').slice(0, 80) + '" (' + String(prev.time || '?').slice(0, 60) + '), scene này diễn ra ở "' + String(scene.location || '?').slice(0, 80) + '" (' + String(scene.time || '?').slice(0, 60) + '). Câu/đoạn ĐẦU TIÊN phải là 1–2 câu chuyển cảnh nêu rõ nhân vật rời đâu, đến đâu và thời điểm nào, rồi mới vào nội dung scene.';
}
/* V14.9.4: ĐỘ DÀI CẢNH NÓNG — sàn 2000 từ giữ nguyên (không đổi); mức này chỉ nới phần chia ngân sách và trần token cho cảnh nóng chính, và cho phép dài hơn mục tiêu khi còn nội dung MỚI. */
const HOT_LENGTH_LEVELS = { standard: { weight: 1.6, tokens: 1.9, extra: 0 }, long: { weight: 2.0, tokens: 2.4, extra: 0.3 }, xlong: { weight: 2.4, tokens: 3.0, extra: 0.4 } };
function hotLengthLevel(v) { v = String(v || '').toLowerCase(); return HOT_LENGTH_LEVELS[v] ? v : 'long'; }
function hotLengthFactors(st) { return HOT_LENGTH_LEVELS[hotLengthLevel(st && st.hotSceneLength)]; }
function hotLengthNote(st, scene) {
  const f = hotLengthFactors(st); if (!f.extra || !isHotSceneDef(scene)) return '';
  const t = Number(scene && scene.targetWords) || 0; if (!t) return '';
  return 'ĐỘ DÀI CẢNH NÓNG: mục tiêu ' + t + ' từ là MỨC TỐI THIỂU; được viết dài hơn tới khoảng ' + Math.round(t * (1 + f.extra)) + ' từ NẾU còn diễn biến/chi tiết MỚI. Dừng khi bắt đầu lặp ý, lặp cụm hoặc lặp thế; không độn cho đủ.';
}
function buildAdaptiveSceneWritePrompt(o) {
  const s = o.scene || {}, limits = adaptiveChapterWordLimits(o.state || {});
  return [
    'VIẾT SCENE TIẾP NỐI bằng tiếng Việt; chỉ trả văn xuôi, không tiêu đề/giải thích.',
    NATURAL_SCENE_ENGINE_BLOCK,
    vietnameseNovelWritingPrompt(),
    'Tổng chương ' + limits.minAccept + '–' + limits.maxAccept + ' từ; scene khoảng ' + s.targetWords + ' từ. Ưu tiên nhịp tự nhiên, không độn.',
    'CONTRACT:\n' + JSON.stringify(compactSceneContract(s)),
    o.chapterGoal ? 'MỤC TIÊU CHƯƠNG: ' + String(o.chapterGoal).replace(/\s+/g, ' ').slice(0, 300) : '',
    sceneBridgeBlock(s, o.prevScene),
    o.sceneScope ? sceneScopedChecklistBlock(s, o.sceneScope) : o.requiredBeats ? 'REQUIRED CHECKLIST — scene này phải thực hiện hoặc bàn giao rõ một mục; cuối chương mọi mục phải có bằng chứng:\n' + String(o.requiredBeats).replace(/\s+/g, ' ').slice(0, 1200) : '',
    o.chapterContract ? 'CONTRACT COMPACT — scene chỉ được dùng cast, Arc và hướng đi trong contract:\n' + JSON.stringify(o.sceneScope ? sceneScopedContract(o.chapterContract) : promptChapterContract(o.chapterContract)) : '',
    sceneProfileWithAnchor(o.state, s, String(o.allowedCast || '').split(/\s*,\s*/)),
    dossierBlock(o.state, s),
    o.plotBlock || '',   // V14.11.2: khối Plot Index truy xuất cho ĐÚNG scene này (cùng hàm với Client)
    NAMING_RULE,
    TIME_CODE_RULE,
    o.isOpeningScene ? chapterOpeningVariationBlock(o.state) : '',
    SENTENCE_RHYTHM_RULE,
    compactOverusedGuide(o.state),
    lessonsBlock(o.state),
    (o.state && o.state.mature && sceneIsAdult(o.state, s)) ? submissionLadderBlock(o.state, (o.chapterNumber || ((o.state.chapters || []).length + 1)), o.state.chapters) : '',
    o.allowedCast ? 'ALLOWED CAST — không biến tên ngoài danh sách thành nhân vật chính: ' + String(o.allowedCast).replace(/\s+/g, ' ').slice(0, 1200) : '',
    o.forbiddenDrift ? 'CẤM DRIFT KHỎI ARC: ' + String(o.forbiddenDrift).replace(/\s+/g, ' ').slice(0, 900) : '',
    o.isFinalScene ? 'KẾT CHƯƠNG CÓ MÓC: câu cuối KHÔNG được là lời tóm tắt nội tâm hay kế hoạch ("cô biết…", "chuẩn bị cho…"). Kết bằng một hình ảnh cụ thể, một câu thoại, hoặc một thông tin/biến cố mới khiến người đọc muốn lật trang.' : '',
    o.endingAnchor && o.isFinalScene ? 'ĐIỂM KẾT BẮT BUỘC: ' + String(o.endingAnchor).replace(/\s+/g, ' ').slice(0, 360) : '',
    o.previousTail ? (o.isOpeningScene
      ? 'ĐOẠN KẾT CHƯƠNG TRƯỚC — KHÓA CẢNH MỞ: phải nối đúng địa điểm, thời điểm và người đang có mặt. Nếu muốn chuyển từ đường phố/phòng/xe sang nơi khác, bắt buộc viết hành động di chuyển hoặc câu chuyển tự nhiên trước khi đổi cảnh; tuyệt đối không nhảy thẳng vào địa điểm mới. KHÔNG quay về đầu ngày/đầu chương trước và KHÔNG kể lại sự kiện đã diễn ra (tin nhắn, cảnh trước đó…): cảnh mở phải viết TIẾP ngay sau câu cuối bên dưới:\n'
      : 'ĐUÔI SCENE TRƯỚC — nối tiếp, không lặp:\n') + compactSceneTail(o.previousTail, 2400) : 'Mở scene đầu chương.',
    itemStateBlock(o),   // V14.11.3
    o.prevUnfinished ? (o.isOpeningScene ? UNFINISHED_SCENE_RULE : UNFINISHED_PREV_SCENE_RULE) : '',
    isHotSceneDef(o.scene) ? HOT_SCENE_COMPLETION_RULE : '',
    hotLengthNote(o.state || {}, o.scene),   // V14.7.53
    o.stateDelta ? 'STATE DELTA:\n' + JSON.stringify(compactSceneStateDelta(o.stateDelta)) : '',
    componentsBlockForScene(o, s),   // V14.9.0: Auto Component Selector (chỉ Component đã bật + đã qua kiểm tra, trong ngân sách token)
    o.style ? 'STYLE LOCK:\n' + String(o.style).replace(/\s+/g, ' ').slice(0, 2800) : '',
    'Giữ nhân vật/địa điểm/thời gian và thay đổi trong contract; không thêm arc hay biến cố lớn. Cảnh trưởng thành (nếu contract có) chỉ dùng người trưởng thành và giữ nhất quán thiết lập.',
    o.correction ? 'BẢN VIẾT TRƯỚC CỦA SCENE NÀY BỊ TỪ CHỐI — viết lại scene từ đầu, giữ đúng contract và SỬA các lỗi sau (không nhắc tới lỗi trong văn bản):\n' + String(o.correction).replace(/\s+/g, ' ').slice(0, 900) : '',
    'Chỉ trả văn xuôi scene.'
  ].filter(Boolean).join('\n\n');
}

function buildAdaptiveSceneTopUpPrompt(o) {
  const p = o || {}, need = Math.max(200, Math.min(1800, Number(p.needWords) || 800));
  return [
    'VIẾT BỔ SUNG TIẾP NỐI bằng tiếng Việt; chỉ trả văn xuôi, không tiêu đề/giải thích.',
    p.completeOnly ? 'Chương đã đủ độ dài (' + (Number(p.currentWords) || '?') + ' từ). Lượt này CHỈ để viết nốt các sự kiện chính của Outline còn thiếu, khoảng ' + need + ' từ; không kể thêm gì khác.' : 'Chương hiện mới khoảng ' + (Number(p.currentWords) || '?') + ' từ và còn thiếu khoảng ' + need + ' từ để đạt tối thiểu 4.500 từ.',
    p.completeOnly ? '' : 'BẮT BUỘC viết ít nhất ' + need + ' từ (mục tiêu ' + Math.ceil(need * 1.15) + ' từ) diễn biến MỚI, tự nhiên; không tóm tắt, không lặp, không kéo dài rỗng.',
    p.missingBeats && p.missingBeats.length ? 'SỰ KIỆN CHÍNH CỦA OUTLINE CÒN THIẾU TRONG CHƯƠNG — PHẢI viết ĐỦ (có hành động, lời thoại, phản ứng; không tóm tắt). Nếu một sự kiện dưới đây thực ra ĐÃ được viết (dù bằng câu chữ khác) thì BỎ QUA, không viết lại:\n- ' + p.missingBeats.map(x => String(x).slice(0, 160)).join('\n- ') : '',
    'Đây chưa phải điểm kết: nếu đoạn cuối hiện tại có vẻ đã khép, coi đó là chuyển nhịp và tiếp tục hợp lý; chỉ dừng sau khi tạo thêm diễn biến, phản ứng, thông tin, quyết định hoặc hậu quả có thật.',
    p.chapterGoal ? 'MỤC TIÊU CHƯƠNG: ' + String(p.chapterGoal).replace(/\s+/g, ' ').slice(0, 500) : '',
    p.doneList && p.doneList.length ? 'ĐÃ KỂ ĐỦ TRONG CHƯƠNG — TUYỆT ĐỐI không kể lại hay diễn đạt lại các sự kiện này; chỉ mở rộng phản ứng, nội tâm, hậu quả, chi tiết bối cảnh tại điểm hiện tại:\n- ' + p.doneList.join('\n- ') : p.requiredBeats ? 'REQUIRED BEATS CÒN PHẢI ĐẢM BẢO:\n' + String(p.requiredBeats).replace(/\s+/g, ' ').slice(0, 1200) : '',
    p.chapterContract ? 'CONTRACT COMPACT — top-up chỉ mở rộng diễn biến đã hợp lệ, không mở tuyến mới:\n' + JSON.stringify((p.doneList && p.doneList.length ? sceneScopedContract : promptChapterContract)(p.chapterContract)) : '',
    p.allowedCast ? 'ALLOWED CAST — không biến tên ngoài danh sách thành nhân vật chính: ' + String(p.allowedCast).replace(/\s+/g, ' ').slice(0, 1200) : '',
    p.forbiddenDrift ? 'CẤM DRIFT KHỎI ARC: ' + String(p.forbiddenDrift).replace(/\s+/g, ' ').slice(0, 900) : '',
    p.endingAnchor ? 'ĐIỂM KẾT DỰ KIẾN: ' + String(p.endingAnchor).replace(/\s+/g, ' ').slice(0, 400) : '',
    p.previousTail ? 'ĐUÔI HIỆN TẠI — nối ngay từ đây, không lặp:\n' + compactSceneTail(p.previousTail, 2400) : '',
    p.stateDelta ? 'STATE DELTA:\n' + JSON.stringify(compactSceneStateDelta(p.stateDelta)) : '',
    p.scene ? componentsBlockForScene(p, p.scene, 'continue') : '',   // V14.9.9 (C-1)
    p.style ? 'STYLE LOCK: ' + String(p.style).replace(/\s+/g, ' ').slice(0, 2800) : '',
    'Giữ đúng canon, nhân vật, địa điểm, thời gian và ngôi kể. Không thêm nhân vật quan trọng, arc mới hoặc biến cố lớn ngoài kế hoạch.'
  ].filter(Boolean).join('\n\n');
}

// V12.23: ĐỒNG BỘ viết thường ↔ viết nền — các khối prompt dùng chung (cùng một bản chữ cho cả hai nơi).
/* V14.7.28: CHỐNG VĂN MÁY MÓC. Đo trên 30 chương thật: "run rẩy" 285 lần, "nhục nhã" 134, "hít một hơi thật sâu" 33, 15/30 chương mở bằng "Bùi Lạc đứng/tiến/buông…". Ô Từ vựng của người dùng trống nên app không có gì để tránh.
   (1) danh sách cụm hay lặp có sẵn + cụm lặp tự phát hiện từ chính truyện, đưa vào prompt; (2) cổng đếm cụm lặp (cảnh báo / lỗi nặng khi quá gấp đôi hạn mức) ; (3) cổng kiểu mở chương. */
const OVERUSED_WATCH = [
  { p: 'run rẩy', max: 4, hard: true, alt: 'tả cử động cụ thể: ngón tay bấu mép bàn, hơi thở đứt, đầu gối khuỵu' },
  { p: 'nhục nhã', max: 3, hard: true, alt: 'cho thấy qua hành động/lời nói thay vì gọi tên cảm xúc' },
  { p: 'nóng hổi', max: 2, hard: true, alt: 'đổi: hơi ấm, rát, ẩm; hoặc bỏ' },
  { p: 'hít một hơi thật sâu', max: 1, hard: true, alt: 'nhân vật làm việc khác để lấy lại bình tĩnh' },
  { p: 'luồng điện', max: 1, hard: true, alt: 'tả cảm giác bằng vị trí cơ thể cụ thể' },
  { p: 'mồ hôi rịn', max: 1, hard: true, alt: 'chi tiết khác: gáy ẩm, lòng bàn tay trơn' },
  { p: 'tê dại', max: 2, hard: true, alt: 'tả phản ứng cụ thể của cơ bắp/hơi thở' },
  { p: 'sống lưng', max: 2, hard: false, alt: '' }, { p: 'giật nảy', max: 2, hard: false, alt: '' },
  { p: 'phục tùng', max: 4, hard: false, alt: '' }, { p: 'trầm thấp', max: 2, hard: false, alt: '' },
  { p: 'vô cảm', max: 2, hard: false, alt: '' }, { p: 'ánh mắt', max: 6, hard: false, alt: '' }, { p: 'đôi mắt', max: 5, hard: false, alt: '' }
];
function _prTokens(t) { return String(t || '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || []; }
function _countPhrase(low, p) { let n = 0, i = 0; while ((i = low.indexOf(p, i)) >= 0) { n++; i += p.length; } return n; }
let _overusedCache = { key: '', val: [] };
/* Cụm 4 từ xuất hiện ở ≥3 trong 8 chương gần nhất = đang thành thói quen của model. */
function detectOverusedPhrases(chapters, limit) {
  const chs = (Array.isArray(chapters) ? chapters : []).filter(c => c && c.text).slice(-8);
  if (chs.length < 3) return [];
  const key = chs.length + ':' + chs.map(c => String(c.text).length).join(',') + ':' + (limit || 10);
  if (_overusedCache.key === key) return _overusedCache.val;
  const cnt = new Map();
  chs.forEach(c => { const w = _prTokens(c.text), seen = new Set(); for (let i = 0; i + 4 <= w.length; i++) seen.add(w.slice(i, i + 4).join(' ')); seen.forEach(g => cnt.set(g, (cnt.get(g) || 0) + 1)); });
  const cand = [...cnt.entries()].filter(([g, n]) => n >= 3 && g.split(' ').some(x => x.length >= 4)).sort((a, b) => b[1] - a[1] || b[0].length - a[0].length);
  const out = [];
  for (const [g] of cand) { const tk = g.split(' '); if (out.some(o => { const ot = o.split(' '); return tk.filter(x => ot.includes(x)).length >= 3; })) continue; out.push(g); if (out.length >= (limit || 10)) break; }
  _overusedCache = { key, val: out };
  return out;
}
function overusedPhraseGuide(state) {
  const watch = OVERUSED_WATCH.filter(w => w.hard).map(w => '"' + w.p + '" (tối đa ' + w.max + '/chương' + (w.alt ? '; ' + w.alt : '') + ')').join('; ');
  const auto = detectOverusedPhrases(state && state.chapters, 6);   // V14.10.2: 10 -> 6
  return 'HẠN CHẾ CỤM SÁO (truyện đang lặp): ' + watch + '.' + (auto.length ? ' Cụm đã lặp qua nhiều chương gần đây — KHÔNG dùng lại: ' + auto.map(x => '"' + x + '"').join(', ') + '.' : '') +
    ' Hạn chế biệt danh miệt thị lặp: luân phiên gọi tên, "hắn", hoặc tả hành động. Thay "gọi tên cảm xúc" bằng hành động/lời nói/chi tiết vật cụ thể.';
}
/* V14.7.35: guide chống cụm sáo từng bị CẮT mất vì nằm trong khối Từ vựng (clip 600 ở ngữ cảnh, 260 ở prompt scene). Tách riêng + bản gọn cho scene. */
function compactOverusedGuide(st) {
  const hard = OVERUSED_WATCH.filter(w => w.hard).map(w => '"' + w.p + '"≤' + w.max).join(', ');
  const auto = detectOverusedPhrases(st && st.chapters, 3);   // V14.10.2: 5 -> 3
  return 'TRÁNH SÁO (số = tối đa/chương): ' + hard + (auto.length ? '; không lặp lại: ' + auto.map(x => '"' + x + '"').join(', ') : '') + '. Tả hành động cụ thể thay vì gọi tên cảm xúc.';
}
/* V14.7.37: SỔ RÚT KINH NGHIỆM. Không huấn luyện model; app suy ra các lỗi đã LẶP LẠI từ chính các chương (cảnh báo, hard failure) và nhắc ngắn trong prompt chương sau.
   Tính lại từ chương mỗi lần (không lưu riêng) nên xóa/viết lại chương tự cập nhật; chỉ lưu state.lessonMuted (bài học người dùng tắt) và state.lessonsOff. */
const LESSON_RULES = [
  { key: 'place', re: /LOCATION_TIME|sai địa điểm|trái với kế hoạch là|sai (?:chỗ|nơi)/i, advice: 'Mở mỗi cảnh đúng địa điểm và thời điểm ghi trong kế hoạch; không tự đổi nơi diễn ra.' },
  { key: 'beats', re: /MUST_CHANGE|Thiếu hành động|thiếu (?:beat|việc bắt buộc)|chưa (?:thực hiện|làm) (?:đủ )?beat/i, advice: 'Làm ĐỦ mọi hành động bắt buộc của cảnh (beats) bằng hành động cụ thể trước khi sang cảnh khác.' },
  { key: 'cast', re: /chưa có trong Character Database|ngoài danh sách nhân vật|ALLOWED CAST/i, advice: 'Chỉ dùng nhân vật trong danh sách cho phép; người mới (nếu được phép) phải có tên riêng, không gọi bằng danh xưng chung.' },
  { key: 'repeat', re: /lặp(?: lại)? (?:cụm|cảm giác|mô tả|ý)|OVERUSED|cụm sáo|sự lặp lại/i, advice: 'Không lặp cảm giác/cụm từ đã dùng ở chương trước; tả bằng chi tiết mới.' },
  { key: 'ending', re: /kết chương|câu cuối.*tóm tắt|ENDING_SUMMARY|chưa tới điểm kết|CHƯA TỚI ĐIỂM KẾT/i, advice: 'Kết chương bằng hành động, hình ảnh hoặc câu thoại còn treo, không tóm tắt nội tâm.' },
  { key: 'power', re: /quyền lực|vị thế|chức vụ|cấp bậc|rank/i, advice: 'Giữ đúng thang quyền lực đã khai báo; chỉ thay đổi khi có nguyên nhân riêng được viết ra.' },
  { key: 'canon', re: /mâu thuẫn|canon|trái với (?:hồ sơ|Current Status)|continuity/i, advice: 'Đối chiếu Current Status và hồ sơ nhân vật trước khi viết; không tự đổi sự thật đã chốt.' }
];
function lessonSourceText(ch) {
  const out = [];
  const add = v => { if (v == null) return; if (Array.isArray(v)) v.forEach(add); else if (typeof v === 'object') out.push(JSON.stringify(v)); else out.push(String(v)); };
  if (!ch || typeof ch !== 'object') return '';
  add(ch.autoUpdateIssues);
  if (ch.review && typeof ch.review === 'object') { add(ch.review.hardFailures); add(ch.review.warnings); }
  add(ch.continuityWarnings);
  return out.join('\n');
}
function lessonStats(state) {
  const items = LESSON_RULES.map(r => ({ key: r.key, advice: r.advice, chapters: [] }));
  (state && state.chapters || []).forEach((ch, i) => {
    const t = lessonSourceText(ch); if (!t) return;
    LESSON_RULES.forEach((r, k) => { if (r.re.test(t)) items[k].chapters.push(i + 1); });
  });
  return items.filter(x => x.chapters.length);
}
function activeLessons(state, max) {
  if (!state || state.lessonsOff) return [];
  const muted = Array.isArray(state.lessonMuted) ? state.lessonMuted : [];
  const total = (state.chapters || []).length;
  return lessonStats(state).filter(x => x.chapters.length >= 2 && !muted.includes(x.key) && x.chapters[x.chapters.length - 1] >= total - 7)
    .sort((a, b) => b.chapters[b.chapters.length - 1] - a.chapters[a.chapters.length - 1] || b.chapters.length - a.chapters.length).slice(0, max || 4);
}
function lessonsBlock(state) {
  const a = activeLessons(state, 4); if (!a.length) return '';
  const txt = 'RÚT KINH NGHIỆM (lỗi đã lặp ở các chương trước — tránh lặp lại): ' + a.map(x => x.advice + ' (gặp ở chương ' + x.chapters.slice(-3).join(', ') + ')').join(' | ');
  return txt.length > 700 ? txt.slice(0, 700) : txt;
}
/* V14.7.37: danh xưng chung ("Gã hàng xóm", "Giám đốc vận hành", "Bảo vệ") không phải tên riêng → không tự thành thẻ NV.
   Quy tắc: từ CUỐI không viết hoa. "Giám đốc Hoàng", "Quỳnh Anh", "chị Linh" vẫn hợp lệ. */
function isGenericAddressName(name) {
  const w = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!w.length) return false;
  const last = w[w.length - 1].replace(/^[^\p{L}]+|[^\p{L}]+$/gu, '');
  return !!last && /^\p{Ll}/u.test(last);
}
/* V14.7.37: kiểm tra model có trả JSON hậu kỳ dùng được không (dùng cho nút "Kiểm tra JSON của model"). */
const JSON_HEALTH_SAMPLE = 'Quỳnh Anh bước vào phòng nghỉ, mặt tái đi. Cô là thư ký của tổng giám đốc, kiêu ngạo và hay quát mắng người khác. "Anh định tống tiền tôi sao?" Quỳnh Anh run lên khi Lạc giơ điện thoại.';
function jsonHealthPrompt() {
  return 'Đọc đoạn chương và CHỈ trả MỘT JSON object hợp lệ, không markdown: {"characters":[{"name":"","role":"","evidence":"<trích NGUYÊN VĂN từ đoạn>","fieldEvidence":{"role":"<trích nguyên văn>"}}]}\n<chapter>\n' + JSON_HEALTH_SAMPLE + '\n</chapter>';
}
function jsonHealthCheck(parsed, rawText) {
  const notes = []; let ok = true;
  if (!parsed || typeof parsed !== 'object') return { ok: false, notes: ['FAIL: không đọc được JSON (model trả văn bản/markdown hoặc bị cắt).'] };
  notes.push('PASS: đọc được JSON.');
  const rows = Array.isArray(parsed.characters) ? parsed.characters : null;
  if (!rows || !rows.length) { return { ok: false, notes: notes.concat(['FAIL: thiếu mảng "characters" hoặc rỗng.']) }; }
  const r = rows.find(x => x && /quỳnh anh/i.test(String(x.name || ''))) || rows[0];
  if (!/quỳnh anh/i.test(String(r.name || ''))) { ok = false; notes.push('FAIL: không nhận ra nhân vật Quỳnh Anh.'); } else notes.push('PASS: nhận ra nhân vật.');
  const quotes = [r.evidence].concat(Object.values(r.fieldEvidence && typeof r.fieldEvidence === 'object' ? r.fieldEvidence : {})).filter(q => typeof q === 'string' && q.trim());
  if (!quotes.length) { ok = false; notes.push('FAIL: không có câu trích evidence.'); }
  else if (quotes.some(q => evidenceInText(q, JSON_HEALTH_SAMPLE))) notes.push('PASS: có câu trích khớp nguyên văn.');
  else { ok = false; notes.push('FAIL: câu trích là tóm lược, không khớp nguyên văn (dễ bị bỏ thẻ nhân vật).'); }
  return { ok, notes };
}
/* Kiểu mở chương: so với 2 chương trước. */
function openingKind(text) {
  const first = String(text || '').trim().split(/\n/)[0].trim(), w = _prTokens(first);
  if (/^["“«—-]/.test(first)) return 'thoại';
  if (/^(đêm|sáng|chiều|trưa|tối|ba giờ|\d+ giờ|hôm|ngày|tiếng chuông)/i.test(first)) return 'thời gian/âm thanh';
  const head = w.slice(0, 2).join(' ');
  if (/^(bùi lạc|quỳnh anh|minh châu|trần minh châu)$/.test(head) || /^(hắn|cô|anh|nàng)$/.test(w[0] || '')) return 'nhân vật+động từ';
  return 'khác';
}
function openingHead(text) { return _prTokens(String(text || '').trim().split(/\n/)[0]).slice(0, 3).join(' '); }
function chapterOpeningVariationBlock(state) {
  const prev = (((state && state.chapters) || []).filter(c => c && c.text)).slice(-3);
  if (!prev.length) return '';
  const kinds = prev.map(c => openingKind(c.text)), heads = prev.map(c => '"' + String(c.text).trim().split(/\n/)[0].split(/\s+/).slice(0, 5).join(' ') + '…"');
  const same = kinds.length >= 2 && kinds.slice(-2).every(k => k === 'nhân vật+động từ');
  return 'KIỂU MỞ CHƯƠNG: các chương trước mở bằng ' + heads.join(' / ') + '. KHÔNG mở bằng "<tên nhân vật> + đứng/tiến/buông/thức dậy" như vậy' + (same ? ' (đã lặp ≥2 chương liền)' : '') + '; mở bằng một lời thoại, âm thanh, đồ vật, hoặc mốc thời gian cụ thể, rồi mới tới nhân vật.';
}
/* V14.7.29: GIỌNG NỘI TÂM RIÊNG TỪNG NGƯỜI + NHỊP CÂU. Trong 30 chương thật, Quỳnh Anh và Minh Châu cùng một công thức "nhục nhã nhưng cơ thể phản bội". Mỗi nhân vật trong cảnh nhận một KIỂU PHẢN ỨNG khi bị kiểm soát (suy từ tính cách/giọng nói trong hồ sơ; nếu không khớp thì gán luân phiên) và hai người trong cùng cảnh không bao giờ trùng kiểu. */
const REACTION_MODES = [
  { id: 'giữ thể diện', re: /kiêu|tự tôn|sĩ diện|lạnh lùng|cao ngạo|quyết đoán|nghiêm|mỉa mai|gắt/, text: 'giữ thể diện đến phút cuối: nói năng đúng chức vụ, cố nhìn thẳng, chỉ để lộ qua một chi tiết nhỏ (giọng hụt, tay siết); nỗi sợ nén lại thành giận hoặc mỉa mai' },
  { id: 'tính toán', re: /sắc sảo|thông minh|chú trọng chi tiết|tính toán|cẩn thận|thận trọng|tò mò|soi mói/, text: 'vừa chịu đựng vừa tính: ghi nhớ giờ giấc, camera, lối thoát, từng sơ hở của hắn; suy nghĩ ngắn, lạnh, thực dụng' },
  { id: 'im lặng nuốt xuống', re: /nhút nhát|ngoan|dịu dàng|e dè|yếu đuối|nhu mì|thụ động|lắp bắp/, text: 'im lặng, cúi mắt, làm theo từng việc nhỏ; nội tâm là những câu dở dang, tự trấn an bằng việc quen thuộc (đếm, sắp xếp đồ)' },
  { id: 'cãi rồi gục', re: /nóng|bốc đồng|ương|cứng đầu|bướng|hung/, text: 'phản kháng bằng lời, cãi lại ngắn và gắt, rồi nhanh chóng mất lý lẽ; không dùng độc thoại dài' },
  { id: 'hài hước gượng', re: /hài|lém|duyên|vui|nghịch/, text: 'đùa gượng, nói lảng để che sợ hãi; câu đùa vỡ giữa chừng' }
];
function reactionModesForScene(chars) {
  const used = new Set(), out = [];
  (chars || []).forEach((c, idx) => {
    const src = String((c && (c.personality || '')) + ' ' + (c && c.speech || '') + ' ' + (c && c.publicPersonality || '')).toLowerCase();
    let m = REACTION_MODES.find(x => !used.has(x.id) && x.re.test(src));
    if (!m) m = REACTION_MODES.find(x => !used.has(x.id));
    if (m) { used.add(m.id); out.push({ name: c.name, mode: m }); }
  });
  return out;
}
function innerVoiceBlock(st, pick) {
  const mcName = st && st.mainCharProfile && st.mainCharProfile.name;
  const people = (pick || []).filter(c => c && c.name && c.name !== mcName);
  if (people.length < 1) return '';
  const rows = reactionModesForScene(people.slice(0, 4));
  const cut = (v, n) => { v = String(v == null ? '' : v).replace(/\s+/g, ' ').trim(); return v.length > n ? v.slice(0, n) + '…' : v; };
  const lines = rows.map(r => { const c = people.find(x => x.name === r.name) || {}; const sp = cut(c.speech, 60); return '- ' + r.name + ': ' + r.mode.text + (sp ? ' | giọng nói: ' + sp : ''); });
  return 'GIỌNG NỘI TÂM RIÊNG TỪNG NGƯỜI (mỗi người một cách; KHÔNG dùng chung công thức "nhục nhã nhưng cơ thể phản bội", KHÔNG gọi tên cảm xúc thay cho hành động):\n' + lines.join('\n');
}
const SENTENCE_RHYTHM_RULE = 'NHỊP CÂU: sau một đoạn nhiều câu dài phải có ít nhất một câu rất ngắn (≤6 từ) hoặc một dòng thoại cụt; trong cảnh nóng cứ vài đoạn xen một chi tiết đời thường ngắn (tiếng chuông, tin nhắn, đồng hồ) để ngắt nhịp. Không mở 3 câu liền bằng cùng một chủ ngữ.';
function sentenceRhythmStats(text) {
  const sents = String(text || '').split(/(?<=[.!?…”"])\s+/).map(x => x.trim()).filter(Boolean).map(x => _prTokens(x).length).filter(n => n > 0);
  if (sents.length < 20) return null;
  const short = sents.filter(n => n <= 6).length / sents.length;
  let run = 0, maxRun = 0; sents.forEach(n => { if (n >= 18) { run++; maxRun = Math.max(maxRun, run); } else run = 0; });
  return { total: sents.length, shortRatio: short, maxLongRun: maxRun };
}
/* V14.7.31: 5 mục chất lượng tiểu thuyết: (1) kết chương có móc, (2) mỗi chương một thay đổi quan hệ, (3) nhân vật nữ tự quyết định, (4) luân phiên biệt danh, (5) giữ mạch chính (tu luyện/âm mưu) không biến mất. */
const ENDING_SUMMARY_RE = /(cô|hắn|anh|nàng|ả|y)\s+(biết|hiểu|nhận ra|thầm nghĩ|tự nhủ|thề|tin rằng)|chuẩn bị cho|bước tiếp theo|kế hoạch|từ (giây phút )?(này|nay)|cuộc chơi|sẽ không còn|mãi mãi|ván cờ|tất cả chỉ mới/i;
function endingHookCheck(text) {
  const paras = String(text || '').trim().split(/\n+/).map(x => x.trim()).filter(x => x && !/^\*\*|^#/.test(x));
  if (!paras.length) return { summary: false };
  const last = paras[paras.length - 1], tail = last.slice(-450), hasQuote = /["“”]/.test(last);
  return { summary: !hasQuote && ENDING_SUMMARY_RE.test(tail), tail };
}
const PLOT_TERM_RE = /tu luyện|linh khí|đột phá|cảnh giới|công pháp|huyền nguyên|âm mưu|truy sát|kẻ thù|phản diện|hãm hại|oan khuất|báo thù|bí mật năm xưa|manh mối/gi;
function plotTermHits(text, st) {
  const t = String(text || '').toLowerCase(); let n = (t.match(PLOT_TERM_RE) || []).length;
  String((st && st.realmLadder) || '').split(/[,;>→\n]+/).map(x => x.trim().toLowerCase()).filter(x => x.length >= 4).forEach(x => { n += _countPhrase(t, x); });
  return n;
}
function mainThreadDrift(st, chapterNumber) {
  const n = Math.max(1, Number(chapterNumber) || 1), chs = ((st && st.chapters) || []).slice(Math.max(0, n - 4), n - 1).filter(c => c && c.text);
  if (chs.length < 3) return 0;
  let streak = 0; for (let i = chs.length - 1; i >= 0; i--) { if (plotTermHits(chs[i].text, st) < 3) streak++; else break; }
  return streak >= 3 ? streak : 0;
}
/* V14.7.32: ÂM MƯU & KẺ THÙ (canon). Người dùng là độc giả, không phải tác giả: app tự dựng bản âm mưu nhiều phe/nhiều tầng MỘT lần từ Cốt Truyện Chính + dàn nhân vật, người dùng đọc rồi chọn/sửa/lưu; bản đã lưu là canon đưa vào mọi ngữ cảnh viết và kế hoạch chương để AI không bịa lại mâu thuẫn ở mỗi chương. */
function conspiracyClean(raw, max) {
  let t = String(raw == null ? '' : raw).replace(/^```[a-z]*\s*/i, '').replace(/```\s*$/, '').replace(/\r/g, '').trim();
  t = t.replace(/\n{3,}/g, '\n\n');
  const lim = max || 5200; if (t.length > lim) { const cut = t.slice(0, lim), i = cut.lastIndexOf('\n'); t = (i > lim * 0.7 ? cut.slice(0, i) : cut).trim(); }
  return t;
}
function buildConspiracyPrompt(st, opts) {
  st = st || {}; opts = opts || {};
  const cut = (v, n) => { v = String(v == null ? '' : v).replace(/\s+/g, ' ').trim(); return v.length > n ? v.slice(0, n) + '…' : v; };
  const main = (st.mainCharProfile && st.mainCharProfile.name) || 'nhân vật chính';
  const cast = (st.characters || []).filter(c => c && c.name).slice(0, 14).map(c => '- ' + c.name + ': ' + cut([c.role, c.relevanceToMC, c.occupation].filter(x => x && !/không rõ/i.test(x)).join('; ') || '(chưa rõ vai trò)', 110)).join('\n');
  return [
    'Bạn là biên tập viên cốt truyện cho một tiểu thuyết 18+ dành cho người lớn (mọi nhân vật đều là người trưởng thành). Nhiệm vụ: dựng "BẢN ÂM MƯU & KẺ THÙ" nhất quán, NHIỀU PHE, NHIỀU TẦNG QUYỀN LỰC, gắn chặt với thế giới truyện. Người dùng là độc giả, họ sẽ chỉ đọc và chọn, nên bản phải rõ ràng, cụ thể, không mơ hồ.',
    'CỐT TRUYỆN CHÍNH CỦA TÁC GIẢ (giữ nguyên mọi quy tắc, không mâu thuẫn):\n' + cut(st.mainPlot, 6500),
    st.worldSetting ? 'THẾ GIỚI: ' + cut(st.worldSetting, 500) : '',
    st.worldRules ? 'LUẬT THẾ GIỚI: ' + cut(st.worldRules, 500) : '',
    st.cultivationSystem ? 'HỆ TU LUYỆN: ' + cut(st.cultivationSystem, 600) : '',
    'NHÂN VẬT HIỆN CÓ (ưu tiên DÙNG LẠI các tên này, gán cho họ vai trò trong âm mưu; chỉ thêm tên mới khi thật cần, tối đa 6 người mới, mỗi người có chức vụ rõ):\n' + (cast || '(chưa có)'),
    opts.previous ? 'BẢN CŨ (người dùng muốn bản KHÁC, đừng lặp lại chủ mưu/tầng như bản này):\n' + cut(opts.previous, 1500) : '',
    'YÊU CẦU: viết bằng tiếng Việt, văn bản thuần (KHÔNG JSON, KHÔNG markdown ```), tối đa khoảng 3500 ký tự, đúng các mục sau theo thứ tự:',
    'SỰ THẬT NĂM XƯA: chuyện gì đã xảy ra, khi nào, ai bị hại, vì sao phải che giấu (3–5 câu cụ thể, có địa điểm và mốc thời gian).',
    'MẢNH GHÉP ' + main + ' NẮM: hắn đã thấy/biết chính xác điều gì khi trực ca và vì sao bị truy sát.',
    'CÁC PHE PHÁI (3–5 phe): mỗi phe một dòng "Tên phe — đại diện (tên, chức vụ) — mục tiêu — thế lực/quyền lực — quan hệ với phe khác (liên minh/đối đầu)". Có cả phe trong công ty, phe doanh nhân/chính trị, gia tộc, giới tu luyện.',
    'CÁC TẦNG LỘ DẦN (4–5 tầng, đi từ đáy lên, mỗi tầng quyền lực cao hơn): mỗi tầng ghi đúng dạng "TẦNG k (chương a–b): người liên quan — loại quyền lực — manh mối/vật chứng cụ thể sẽ lộ — cái giá/rủi ro cho ' + main + '". Tầng cuối viết dạng "TẦNG k (chương a trở đi)". Tuân thủ nguyên tắc tiến chậm, không đường tắt.',
    'KẺ CHỦ MƯU THẬT: tên, chức vụ, động cơ, và điều khiến hắn chưa thể bị đụng tới.',
    'KẺ THÙ ĐANG HÀNH ĐỘNG: chúng biết gì về ' + main + ', nước đi tiếp theo, điều có thể làm hắn bị lộ hoặc làm hỏng kế hoạch của hắn (để có áp lực từ bên ngoài).',
    'VAI TRÒ TRONG ÂM MƯU của từng nhân vật hiện có (mỗi người 1 dòng: biết gì/che giấu gì/bị lợi dụng thế nào/giúp hay cản).',
    'QUY TẮC LỘ: kẻ chủ mưu thật không được lộ trước tầng cuối; mỗi tầng phải có vật chứng cụ thể; không để ' + main + ' dựa vào thế lực có sẵn.'
  ].filter(Boolean).join('\n\n');
}
function conspiracyParseTiers(text) {
  const out = [], re = /TẦNG\s*(\d+)\s*\(\s*chương\s*~?\s*(\d+)\s*(?:(?:[–\-—]|đến)\s*(\d+|trở đi|\+)?|(\+|trở đi))?\s*\)\s*:?\s*([^\n]*)/gi; let m;
  while ((m = re.exec(String(text || '')))) out.push({ tier: +m[1], from: +m[2], to: /^\d+$/.test(m[3] || '') ? +m[3] : Infinity, text: m[5].trim() });
  return out;
}
const CONSPIRACY_MAX_CHARS = 7000;
/* Vật chứng cố định theo chương: dòng dạng "... → lộ khoảng chương 25–35" (do người dùng hoặc AI ghi). */
function conspiracyParseClues(text) {
  const out = [], re = /^[ \t]*(?:\d+[\.\)]?|[•\-\*])?[ \t]*(.+?)[ \t]*(?:→|->|—>)[ \t]*lộ[^\n\d]*chương\s*~?\s*(\d+)\s*(?:[–\-—]|đến)\s*(\d+)/gim; let m;
  while ((m = re.exec(String(text || '')))) out.push({ text: m[1].trim().slice(0, 160), from: +m[2], to: +m[3] });
  return out;
}
function conspiracyClueFor(st, chapterNumber) {
  const n = Math.max(1, Number(chapterNumber) || 1), cl = conspiracyParseClues(st && st.conspiracyBible);
  const due = cl.filter(c => n >= c.from - 6 && n <= c.to);
  if (due.length) return { kind: 'due', clue: due[0] };
  const next = cl.filter(c => c.from > n).sort((a, b) => a.from - b.from)[0];
  return next ? { kind: 'next', clue: next } : null;
}
function conspiracyBlock(st, chapterNumber) {
  const t = String((st && st.conspiracyBible) || '').trim();
  if (!t) return '';
  const n = Math.max(1, Number(chapterNumber) || 1), tiers = conspiracyParseTiers(t);
  const cur = tiers.find(x => n >= x.from && n <= x.to) || (tiers.length && n > tiers[tiers.length - 1].from ? tiers[tiers.length - 1] : null);
  return 'ÂM MƯU & KẺ THÙ (CANON — không mâu thuẫn, không tự đổi chủ mưu/phe/tầng; chỉ lộ đúng theo tầng):\n' + conspiracyClean(t, CONSPIRACY_MAX_CHARS) +
    (cur ? '\nTẦNG ĐANG ÁP DỤNG (chương ' + n + '): TẦNG ' + cur.tier + ' — ' + cur.text.slice(0, 260) : '')
    + (function () { const k = conspiracyClueFor(st, n); return k ? (k.kind === 'due' ? '\nVẬT CHỨNG ĐẾN LƯỢT LỘ (chương ' + n + '): ' + k.clue.text + ' [dự kiến chương ' + k.clue.from + '–' + k.clue.to + ']' : '\nVẬT CHỨNG KẾ TIẾP (chưa lộ, chỉ được gợi nhẹ): ' + k.clue.text + ' [dự kiến chương ' + k.clue.from + '–' + k.clue.to + ']') : ''; })();
}
/* V14.7.34: dọn bộ nhớ "mồ côi". Xóa hết chương (hoặc xóa lệch thứ tự) nhưng Timeline/Foreshadowing/Knowledge/Threads/Scenes… vẫn còn mục của chương không còn tồn tại (ảnh người dùng: 0 chương mà vẫn "Diễn biến gần: Ch16…"). Mục có số chương > tổng số chương hiện có bị bỏ; khi 0 chương thì bỏ hết dữ liệu sinh từ chương. Không đụng nhân vật/Current Status/cài đặt. */
function pruneOrphanChapterMemory(st) {
  const total = Array.isArray(st && st.chapters) ? st.chapters.length : 0, removed = {};
  const orphan = (...vals) => { const nums = vals.map(Number).filter(n => Number.isFinite(n) && n > 0); return total === 0 || nums.some(n => n > total); };
  const prune = (key, test) => { const a = Array.isArray(st[key]) ? st[key] : []; const kept = a.filter(x => !test(x || {})); if (kept.length !== a.length) { removed[key] = a.length - kept.length; st[key] = kept; } };
  prune('timeline', e => orphan(e.chapter));
  prune('memoryEvents', e => orphan(e.chapter));
  prune('foreshadowing', f => orphan(f.plantedChapter, f.lastUpdated, f.resolvedChapter));
  prune('knowledgeLedger', k => orphan(k.firstChapter, k.lastUpdated));
  prune('threads', t => orphan(t.chapterIntroduced, t.lastUpdatedChapter));
  prune('scenes', x => orphan(x.chapter));
  prune('consentLog', x => orphan(x.chapter));
  const tr = st.characterStateTracker && typeof st.characterStateTracker === 'object' ? st.characterStateTracker : {};
  Object.keys(tr).forEach(k => { if (tr[k] && orphan(tr[k].chapter)) { delete tr[k]; removed.characterStateTracker = (removed.characterStateTracker || 0) + 1; } });
  if (total === 0 && st.layeredMemory && st.layeredMemory.summaries) { ['L1', 'L2', 'L3', 'L4'].forEach(L => { if ((st.layeredMemory.summaries[L] || []).length) { removed['layered.' + L] = st.layeredMemory.summaries[L].length; st.layeredMemory.summaries[L] = []; } }); }
  st.lastStatusChapter = Math.min(Number(st.lastStatusChapter || 0), total);
  st.lastMemorySyncChapter = Math.min(Number(st.lastMemorySyncChapter || 0), total);
  removed.total = Object.keys(removed).filter(k => k !== 'total').reduce((a, k) => a + removed[k], 0);
  return removed;
}
function chapterCraftPlanBlock(st, chapterNumber) {
  const n = Math.max(1, Number(chapterNumber) || 1), L = [];
  L.push('QUAN HỆ (không bắt buộc mỗi chương): chỉ khi Outline/diễn biến thật sự làm quan hệ hai nhân vật đổi thì ghi rõ trong beat [R] liên quan ai mất/được/lộ gì; chương không đổi quan hệ vẫn hợp lệ. Thêm đạo cụ/chiêu mới mà quan hệ không đổi thì không cần tính là thay đổi.');
  if (n % 3 === 0) L.push('HÀNH ĐỘNG TỰ QUYẾT ĐỊNH CỦA NHÂN VẬT NỮ (chương này): một nhân vật nữ tự CHỦ ĐỘNG làm một việc có mục tiêu riêng, không phải phản ứng theo lệnh Bùi Lạc — ví dụ chống cự có tính toán (thất bại hoặc có giá), thỏa hiệp đổi lấy thứ cô cần, giấu hoặc dò một bí mật, nhờ một người phụ. Việc đó phải để lại hậu quả cho kế hoạch của hắn.');
  const dr = mainThreadDrift(st, n);
  if (dr) L.push('MẠCH CHÍNH ĐÃ BỊ BỎ QUÊN ' + dr + ' chương liền (tu luyện/âm mưu hầu như không xuất hiện): chương này BẮT BUỘC có một beat [R] đẩy mạch chính tiến một bước thật — tu luyện có mốc tiến triển cụ thể hoặc âm mưu lộ ra một manh mối/hành động của kẻ thù — rồi mới tới phần còn lại.');
  if (String((st && st.conspiracyBible) || '').trim()) { const cb = conspiracyBlock(st, n), i = cb.lastIndexOf('TẦNG ĐANG ÁP DỤNG'); L.push('ÂM MƯU (canon đã chốt): ' + (i >= 0 ? cb.slice(i) : 'bám bản âm mưu trong ngữ cảnh') + '. Beat đẩy mạch chính của chương phải dùng manh mối/vật chứng/nhân vật của tầng này; không lộ kẻ chủ mưu thật sớm hơn tầng cuối.'); }
  { const k = conspiracyClueFor(st, n); if (k && k.kind === 'due') L.push('VẬT CHỨNG ĐẾN LƯỢT LỘ: ' + k.clue.text + ' — chương này hoặc 1–2 chương tới phải lộ/đưa vào cốt truyện đúng vật chứng này (không lộ thêm vật chứng sau nó).'); }
  return L.join('\n');
}
const NARRATOR_EPITHETS = [
  { p: 'gã bảo vệ', max: 3 }, { p: 'tên bảo vệ', max: 2 }, { p: 'kẻ bảo vệ', max: 2 }, { p: 'thấp kém', max: 3 }, { p: 'hèn mọn', max: 2 }
];
function prosePatternGate(state, chapterNumber, text) {
  const hard = [], warn = [], t = String(text || ''), low = t.toLowerCase(), words = Math.max(1, t.split(/\s+/).length), scale = Math.max(0.6, words / 3500);
  const over = [];
  OVERUSED_WATCH.forEach(w => {
    const n = _countPhrase(low, w.p), lim = Math.max(1, Math.round(w.max * scale));
    if (n > lim) over.push({ w, n, lim });
  });
  const severe = over.filter(o => o.w.hard && o.n > o.lim * 2);
  if (severe.length) hard.push('Lặp cụm sáo quá nhiều (viết lại, giữ nội dung, đổi cách diễn đạt): ' + severe.map(o => '"' + o.w.p + '" ' + o.n + ' lần (tối đa ' + o.lim + ')' + (o.w.alt ? ' — ' + o.w.alt : '')).join('; '));
  const rest = over.filter(o => !severe.includes(o));
  if (rest.length) warn.push('Cụm hay lặp: ' + rest.map(o => '"' + o.w.p + '" ' + o.n + '/' + o.lim).join(', '));
  const eh = endingHookCheck(t);
  if (eh.summary) warn.push('Kết chương bằng câu tóm tắt nội tâm/kế hoạch ("' + eh.tail.slice(-90).replace(/\s+/g, ' ') + '") — kết bằng hình ảnh, câu thoại hoặc thông tin mới.');
  const epi = NARRATOR_EPITHETS.map(e => ({ e, n: _countPhrase(low, e.p), lim: Math.max(1, Math.round(e.max * scale)) })).filter(x => x.n > x.lim);
  if (epi.length) warn.push('Biệt danh lặp trong lời kể: ' + epi.map(x => '"' + x.e.p + '" ' + x.n + '/' + x.lim).join(', ') + ' — luân phiên bằng tên/"hắn".');
  if (chapterNumber && mainThreadDrift(state, chapterNumber) && plotTermHits(t, state) < 3) warn.push('Mạch chính (tu luyện/âm mưu) vắng mặt ≥4 chương liền kể cả chương này.');
  const rh = sentenceRhythmStats(t);
  if (rh && (rh.shortRatio < 0.08 || rh.maxLongRun >= 12)) warn.push('Nhịp câu đều/dài: ' + Math.round(rh.shortRatio * 100) + '% câu ≤6 từ, chuỗi ' + rh.maxLongRun + ' câu dài liền — xen câu ngắn/thoại cụt.');
  const prev = (((state && state.chapters) || []).filter((c, i) => c && c.text && (!chapterNumber || i < chapterNumber - 1))).slice(-2);
  if (prev.length) {
    const k = openingKind(t), h = openingHead(t);
    if (prev.some(c => openingHead(c.text) === h && h)) warn.push('Mở chương giống chương trước ("' + h + '…") — đổi cách mở.');
    else if (prev.length >= 2 && k === 'nhân vật+động từ' && prev.every(c => openingKind(c.text) === k)) warn.push('3 chương liền mở bằng "nhân vật + động từ" — nên mở bằng thoại/âm thanh/đồ vật/mốc thời gian.');
  }
  return { hard, warn };
}

function buildVocabularyBlockFrom(state) {
  const v = (state && state.vocabulary) || {};
  const parts = [];
  if (v.preferred) parts.push("TỪ MUỐN DÙNG: " + v.preferred.replace(/\n/g, ", "));
  if (v.banned) parts.push("TỪ CẦN TRÁNH: " + v.banned.replace(/\n/g, ", "));
  if (v.overused) parts.push("CỤM ĐÃ LẶP NHIỀU (tránh dùng lại): " + v.overused.replace(/\n/g, " · "));
  if (v.anatomy) parts.push("CÁCH GỌI BỘ PHẬN: " + v.anatomy);
  return parts.join("\n");
}

function _clipChapterText(t, maxChars) {
  t = t || "";
  if (t.length <= maxChars) return t;
  return t.slice(0, Math.floor(maxChars * 0.3)) + "\n\n[...]\n\n" + t.slice(-Math.floor(maxChars * 0.6));
}
// V14.0.17: active-record filter — deleted/invalidated chapters must never become continuity input.
function isActiveStoryChapter(chapter) {
  if (!chapter || typeof chapter !== "object") return false;
  const status = String(chapter.status || "").toLowerCase();
  return status !== "deleted" && status !== "invalidated" && chapter.deleted !== true && chapter.invalidated !== true;
}
function activeStoryChapters(chapters) {
  return (Array.isArray(chapters) ? chapters : []).filter(isActiveStoryChapter);
}
// Draft/soft-fail material must not outrank an accepted chapter when canon exists.
// Legacy chapters without a status are treated as accepted for backward compatibility.
function isAcceptedStoryChapter(chapter) {
  if (!isActiveStoryChapter(chapter)) return false;
  const status = String(chapter.status || (chapter.sync && chapter.sync.status) || "").toLowerCase();
  if (!status) return true;
  return /^(accepted|approved|synced|synced_with_warnings|complete|completed)$/.test(status) || !!(chapter.sync && /^(synced|synced_with_warnings)$/.test(String(chapter.sync.status || "").toLowerCase()));
}
function acceptedStoryChapters(chapters) {
  const active = activeStoryChapters(chapters);
  const accepted = active.filter(isAcceptedStoryChapter);
  return accepted.length ? accepted : active;
}
// Invalidate metadata whose chapter identity is removed; callers still own array cleanup/remapping.
function invalidateChapterDependentRecords(st, removedChapter) {
  if (!st || typeof st !== "object") return st;
  const removed = Number(removedChapter);
  if (!Number.isFinite(removed) || removed < 1) return st;
  const meta = st.nextChapterHintMeta;
  if (meta && typeof meta === "object") {
    const target = Number(meta.targetChapter);
    if (target === removed) {
      st.nextChapterHint = "";
      st.nextChapterHintMeta = Object.assign({}, meta, { targetChapter: 0, status: "invalidated", invalidated: true, invalidatedByChapter: removed, updatedAt: Date.now() });
    } else if (target > removed) {
      st.nextChapterHintMeta = Object.assign({}, meta, { targetChapter: target - 1, updatedAt: Date.now() });
    }
  }
  const statusChapter = Number(st.lastStatusChapter);
  if (statusChapter === removed) {
    st.currentStatus = "";
    st.statusState = {};
    st.lastStatusChapter = Math.max(0, removed - 1);
  } else if (statusChapter > removed) st.lastStatusChapter = statusChapter - 1;
  const memoryChapter = Number(st.lastMemorySyncChapter);
  st.lastMemorySyncChapter = memoryChapter === removed ? Math.max(0, removed - 1) : (memoryChapter > removed ? memoryChapter - 1 : st.lastMemorySyncChapter);
  return st;
}
// V14.0.17: hint provenance. Missing metadata is intentionally unverified, never guessed as active.
function chapterHintVerification(state, targetChapter) {
  const text = String(state && state.nextChapterHint || "").trim();
  const meta = state && state.nextChapterHintMeta;
  const target = Number(targetChapter) || 0;
  if (!text) return { text: "", verified: false, reason: "empty" };
  if (!meta || typeof meta !== "object") return { text: "", verified: false, reason: "missing_metadata" };
  const metaTarget = Number(meta.targetChapter) || 0;
  const status = String(meta.status || "").toLowerCase();
  const verified = metaTarget === target && (status === "active" || status === "confirmed") && meta.invalidated !== true && meta.superseded !== true;
  return verified ? { text, verified: true, targetChapter: metaTarget, version: Number(meta.version) || 1 } : { text: "", verified: false, reason: metaTarget !== target ? "target_mismatch" : "inactive_status" };
}
// V12.32: chỉ gửi tóm tắt ngắn của chương gần nhất + đoạn cuối để nối mạch.
// Không tự động gửi tóm tắt các chương xa; canon dài hạn lấy từ Story Bible/Memory có chọn lọc.
function buildRecentBlocks(priorChapters) {
  const pc = acceptedStoryChapters(priorChapters);
  /* V14.11.3: chương NGAY TRƯỚC luôn là nguồn nối mạch, kể cả khi nó chưa được Sync Canon (status DRAFTED/INCOMPLETE). Trước đây chương đó bị loại và
     "ĐOẠN CUỐI ĐỂ NỐI TIẾP" lấy từ chương đã duyệt cũ hơn -> chương mới mở lại bằng đoạn kết của chương N-2 (phát lại sự kiện). */
  const _act = activeStoryChapters(priorChapters), _lastAct = _act[_act.length - 1];
  const _useDraftLast = !!(_lastAct && String(_lastAct.text || '').trim() && pc.length && pc[pc.length - 1] !== _lastAct);
  if (!pc.length && !(_lastAct && String(_lastAct.text || '').trim())) return { recentFullText: "", olderSummaries: "" };
  const last = _useDraftLast || !pc.length ? _lastAct : pc[pc.length - 1];
  const summary = String(last.summary || "").trim();
  const compactSummary = summary
    ? (summary.length > 1100 ? summary.slice(0, 1100).trimEnd() + "…" : summary)
    : _clipChapterText(last.text || "", 700);
  const ending = String(last.text || "").trim().slice(-1400);
  const recentFullText = [
    "--- CHƯƠNG GẦN NHẤT" + ((_useDraftLast || !pc.length) ? " (CHƯƠNG NGAY TRƯỚC, chưa Sync Canon — vẫn là điểm để nối tiếp)" : "") + ": TÓM TẮT SỰ KIỆN QUAN TRỌNG ---",
    compactSummary || "(Chưa có tóm tắt; chỉ dùng đoạn kết bên dưới để nối tiếp.)",
    ending ? "--- ĐOẠN CUỐI ĐỂ NỐI TIẾP ---\n" + ending : ""
  ].filter(Boolean).join("\n\n");
  return { recentFullText, olderSummaries: "" };
}

// Prompt lập KẾ HOẠCH chương. Có brief của người dùng: giữ ĐỦ mọi nhịp (không còn giới hạn 3 sự kiện / 5 beat làm nén gợi ý nhiều nhịp).
// V14.7.7: kế hoạch chương phải LÊN LỊCH cảnh nóng theo Trọng tâm trưởng thành. Trước đây mục 8 chỉ ghi "nếu có cảnh trưởng thành" và brief
// của người dùng cấm thêm sự kiện, nên AI bỏ cảnh nóng ở mọi chương không được brief nhắc tới (truyện PRIMARY vẫn 0 cảnh 18+ từ chương 3).
function matureChapterPlanBlock(o) {
  if (!o || !o.mature) return "";
  const mf = normalizeChapterMatureFocus(o.matureFocus);
  if (mf === "none") return "";
  const streak = Math.max(0, Number(o.heatFreeStreak) || 0), primary = mf === "primary";
  const must = primary || streak >= 3;
  return [
    "LỊCH CẢNH NÓNG (truyện người lớn, Trọng tâm trưởng thành = " + mf.toUpperCase() + (streak ? "; " + streak + " chương gần nhất chưa có cảnh nóng" : "") + "):",
    must
      ? "- Kế hoạch PHẢI có ít nhất MỘT beat là CẢNH NÓNG. Ghi đúng cụm \"cảnh nóng\" trong beat, nêu 2 nhân vật tham gia (đều từ 18 tuổi, theo tên trong hồ sơ), địa điểm, tình huống đưa tới cảnh, và điều cảnh đó làm đổi (quan hệ/quyền lực/bí mật/hậu quả)."
      : "- Nên có một beat CẢNH NÓNG nếu quan hệ/tình huống đã tích tụ đủ; nếu có, ghi đúng cụm \"cảnh nóng\" trong beat và nêu 2 nhân vật tham gia (đều từ 18 tuổi).",
    "- Nếu brief/mệnh lệnh của người dùng không nhắc cảnh nóng: vẫn thêm beat này dưới dạng [S] (beat hỗ trợ, bám đúng tình huống và nhân vật đang có), KHÔNG tính là sự kiện chính thứ 4 và KHÔNG làm lệch các mốc A/B của brief. Cảnh nóng đặt SAU các mốc bắt buộc hoặc xen vào nhịp phù hợp.",
    "- Tránh lặp máy móc cảnh nóng trước (bối cảnh, động lực, cách kể); khi hợp thì để cảnh đổi hướng quan hệ hoặc để lại dư âm/hậu quả, không bắt buộc mọi cảnh phải đổi thế lực.",
    "- Nhịp quan hệ/cảm xúc của cảnh nóng do Outline, tính cách, quá khứ, động cơ và hoàn cảnh hiện tại của nhân vật quyết định; KHÔNG áp một cung cố định cho mọi cảnh (có thể êm dịu, ngập ngừng, trêu đùa, dồn dập hoặc căng thẳng — tùy truyện). Các nhân vật đều trưởng thành và đồng thuận thể hiện qua hành vi của họ; xung đột trong truyện được kể như xung đột, không mặc định hành vi thiếu đồng thuận là đồng thuận.",
    "- Beat khác nằm GIỮA lúc đang quan hệ (tu luyện, hấp thụ linh khí, tin nhắn, người đi ngang...) KHÔNG được thành cảnh riêng chen giữa: ghi nó là chi tiết LỒNG trong chính cảnh nóng (cảm nhận/suy nghĩ/tiếng động) hoặc xếp SAU khi cảnh nóng kết thúc."
  ].join("\n");
}
/* V14.7.40: (1) PRIMARY phải có cảnh nóng ở Scene Graph; (2) thang khuất phục theo nấc, không đổ quá nhanh. */
const HOT_BEAT_RE = /cảnh nóng|quan hệ (?:thể xác|tình dục)|giao hợp|làm tình|ân ái|lên giường|cưỡng ép thể xác|thể xác|tình dục|nhục dục|hoan lạc|cực khoái|\bsex\b/i;
function planHasHotBeat(graph) {
  return !!(graph && Array.isArray(graph.scenes) && graph.scenes.some(sc => HOT_BEAT_RE.test([sc.purpose, sc.mustChange, ...(sc.beats || [])].join(' '))));
}
function chapterNeedsHeat(st) {
  if (!st || !st.mature) return false;
  const mf = normalizeChapterMatureFocus(st.chapterMatureFocus);
  return mf === 'primary';
}
/* V14.11.1: "thang khuất phục" (cung kháng cự → quy phục, cấm gọi chủ/tuyên thệ theo nấc) KHÔNG còn được đưa vào prompt. submissionLadder() chỉ còn đếm mức thân mật (dùng cho cổng gợi ý); mức này KHÔNG áp trần lên nhân vật. */
const SUBMISSION_STAGES = [
  null,
  'mức thân mật 1 — mới quen/dè dặt',
  'mức thân mật 2 — đã có tiếp xúc thân mật, còn ngập ngừng',
  'mức thân mật 3 — gắn bó rõ',
  'mức thân mật 4 — thân mật tự nhiên, chủ động'
];
function submissionStageFor(chaptersSince, encounters) {
  const byCh = chaptersSince < 2 ? 1 : chaptersSince < 5 ? 2 : chaptersSince < 10 ? 3 : 4;
  const byEnc = encounters <= 0 ? 1 : encounters <= 1 ? 2 : encounters <= 3 ? 3 : 4;
  return Math.min(byCh, byEnc);
}
function submissionLadder(st, chapterNumber, priorChapters) {
  if (!st || !st.mature) return [];
  const mc = normalizeName((st.mainCharProfile && st.mainCharProfile.name) || '');
  const prior = (Array.isArray(priorChapters) ? priorChapters : (st.chapters || [])).filter(c => c && c.text);
  const recentTxt = normalizeName(prior.slice(-3).map(c => c.text).join(' '));
  const out = [];
  (Array.isArray(st.characters) ? st.characters : []).forEach(c => {
    const nm = String(c && c.name || '').trim();
    if (!nm || normalizeName(nm) === mc || (c.tier === 'minor' && !recentTxt.includes(normalizeName(nm)))) return;
    if (c.dead || (typeof isGenericAddressName === 'function' && isGenericAddressName(nm))) return;
    const key = normalizeName(nm);
    if (!recentTxt.includes(key) && c.tier !== 'major') return;
    const first = Math.max(1, Number(c.firstAppearance) || 1);
    const enc = prior.filter(p => normalizeName(p.text).includes(key) && textHasNsfwKeyword(p.text)).length;
    out.push({ name: nm, stage: submissionStageFor(Math.max(0, chapterNumber - first), enc), encounters: enc, since: Math.max(0, chapterNumber - first) });
  });
  return out.slice(0, 5);
}
/* V14.11.1: giữ tên hàm để tương thích (client/worker/test gọi); trả '' — nhịp quan hệ do Outline, tính cách và ý đồ tác giả quyết định, không có thang cưỡng chế mặc định. */
function submissionLadderBlock(st, chapterNumber, priorChapters) { return ''; }
const NOVELTY_AXES = [
  ['dùng miệng', /bú |ngậm|liếm/i], ['trói/bịt mắt/còng', /trói|còng|bịt mắt|dây lụa/i],
  ['vòng cổ/xích/bò bằng bốn chân', /vòng cổ|xích|\bbò\b/i], ['dụng cụ rung/điều khiển từ xa', /trứng rung|điều khiển từ xa/i],
  ['nơi công cộng/công sở/nhà hàng/trong xe', /nhà hàng|văn phòng|trong xe|phòng họp/i], ['thụt rửa/nút đệm', /thụt|phích cắm|nút đệm/i],
  ['máy móc/lồng/sáp nến', /cỗ máy|piston|lồng|sáp nến/i], ['trước gương', /gương/i], ['đánh đòn/roi', /paddle|đánh đòn|roi/i]
];
function noveltyLedger(st, priorChapters) {
  const prior = (Array.isArray(priorChapters) ? priorChapters : (st && st.chapters) || []).filter(c => c && c.text && textHasNsfwKeyword(c.text));
  const used = NOVELTY_AXES.filter(a => prior.some(c => a[1].test(c.text))).map(a => a[0]);
  const fresh = NOVELTY_AXES.filter(a => used.indexOf(a[0]) < 0).map(a => a[0]);
  return { used, fresh };
}
function noveltyLedgerBlock(st, priorChapters) {
  const n = noveltyLedger(st, priorChapters);
  if (!n.used.length && !n.fresh.length) return '';
  return 'SỔ THAM KHẢO ĐA DẠNG (chỉ để tránh lặp máy móc; KHÔNG bắt buộc mỗi cảnh phải thêm yếu tố mới; không lặp nguyên cảnh cũ/đoạn văn):'
    + (n.used.length ? '\n- Đã dùng: ' + n.used.join('; ') : '')
    + (n.fresh.length ? '\n- Chưa dùng (ưu tiên chọn 1): ' + n.fresh.join('; ') : '');
}
function matureScenePlanBlock(st, chapterNumber, priorChapters) {
  if (!st || !st.mature) return '';
  const mf = normalizeChapterMatureFocus(st.chapterMatureFocus);
  if (mf === 'none') return '';
  const primary = mf === 'primary';
  const parts = [
    'LỊCH CẢNH NÓNG (truyện người lớn 18+, Trọng tâm = ' + mf.toUpperCase() + '):',
    primary
      ? '- Chương này BẮT BUỘC có ít nhất MỘT scene là CẢNH NÓNG chính (targetWords ≥ 2000): ghi đúng cụm "cảnh nóng" trong beats, nêu 2 nhân vật tham gia (đều ≥18 tuổi, đúng tên hồ sơ), địa điểm, tình huống dẫn tới, và (nếu Outline có ý đồ) điều cảnh đó tác động tới quan hệ/diễn biến. Nếu cốt truyện chương có nhiều tình huống thì chọn tình huống hợp nhất để đặt cảnh nóng; không bỏ cảnh nóng để nhường chỗ cho đoạn dẫn truyện. Cảnh nóng chiếm khoảng 40–60% độ dài chương (các đoạn dẫn/âm mưu đặt trước hoặc sau, chương kết bằng móc nối như tin nhắn/cuộc gọi của kẻ thù).'
      : '- Nên có cảnh nóng nếu quan hệ đã tích tụ đủ; nếu có thì ghi cụm "cảnh nóng" trong beats và nêu 2 nhân vật (≥18).',
    '- Nếu Arc/Outline không nhắc cảnh nóng: vẫn thêm dưới dạng beat hỗ trợ [S] bám đúng tình huống và nhân vật đang có; không lệch mốc chính của Arc.',
    '- Tránh lặp máy móc cảnh nóng trước (bối cảnh, động lực, cách kể); khi hợp thì để lại dư âm/hậu quả, không bắt buộc mọi cảnh phải đổi thế lực.',
    '- Nhịp quan hệ/cảm xúc của cảnh nóng do Outline, tính cách, quá khứ, động cơ và hoàn cảnh hiện tại của nhân vật quyết định; KHÔNG áp một cung cố định cho mọi cảnh (có thể êm dịu, ngập ngừng, trêu đùa, dồn dập hoặc căng thẳng — tùy truyện). Các nhân vật đều trưởng thành và đồng thuận thể hiện qua hành vi của họ; xung đột trong truyện được kể như xung đột, không mặc định hành vi thiếu đồng thuận là đồng thuận.'
  ];
  const nov = noveltyLedgerBlock(st, priorChapters);
  if (nov) parts.push(nov);
  const lad = submissionLadderBlock(st, chapterNumber, priorChapters);
  if (lad) parts.push(lad);
  return parts.join('\n');
}
// Chèn beat cảnh nóng xác định khi model lập plan thiếu (chỉ khi PRIMARY, sau khi đã thử lại).
function injectHotBeat(graph, st, chapterContract) {
  if (!graph || !Array.isArray(graph.scenes) || !graph.scenes.length) return graph;
  const mc = (st.mainCharProfile && st.mainCharProfile.name) || '';
  const isMc = n => normalizeName(n) === normalizeName(mc);
  const lad = submissionLadder(st, (st.chapters || []).length + 1, st.chapters || []);
  const allowed = (chapterContract && chapterContract.allowedCharacters) || [];
  const inGraph = [];
  graph.scenes.forEach(sc => (sc.characters || []).forEach(n => { if (n && !isMc(n) && !inGraph.includes(n) && !(typeof isGenericAddressName === 'function' && isGenericAddressName(n))) inGraph.push(n); }));
  const cands = [].concat(lad.map(x => x.name), inGraph, allowed.filter(n => !isMc(n)));
  const pn = (cands.find(n => inGraph.some(g => normalizeName(g) === normalizeName(n))) || cands[0] || '');
  if (!pn || !mc) return graph;
  let idx = graph.scenes.findIndex(sc => (sc.characters || []).some(n => normalizeName(n) === normalizeName(pn)) && (sc.characters || []).some(n => normalizeName(n) === normalizeName(mc)));
  if (idx < 0) idx = graph.scenes.length - 1;
  const sc = graph.scenes[idx];
  sc.beats = (sc.beats || []).concat(['[S] cảnh nóng giữa ' + mc + ' và ' + pn + ' (đều trưởng thành, đồng thuận): mục đích do Outline/tính cách quyết định (có thể chỉ là ham muốn, thân mật, thử lòng tin, xung đột, hệ quả đời thường…); tránh lặp máy móc cảnh nóng trước, không bắt buộc phải đổi điều gì']);
  sc.characters = Array.from(new Set([].concat(sc.characters || [], [mc, pn])));
  sc.targetWords = Math.max(Number(sc.targetWords) || 0, 2000);
  graph.heatInjected = true;
  return graph;
}
/* V14.7.46: AI ĐIỀN HỒ SƠ CÒN TRỐNG. Bước đọc chương bị cấm bịa (đúng, để khỏi sai canon) nên nhân vật mới chỉ có tên; nút này cho phép dựng thẻ hồ sơ
   nhất quán với truyện, CHỈ vào ô trống, không ghi đè ô người dùng đã nhập, không đụng nhóm 18+ (người dùng tự nhập). */
const CHAR_FILL_FIELDS = [['age', 'tuổi', 12], ['gender', 'giới tính', 12], ['occupation', 'nghề', 70], ['position', 'chức vụ', 70], ['height', 'chiều cao', 24], ['bodyType', 'dáng người', 70],
  ['hair', 'tóc', 50], ['eyes', 'mắt', 40], ['skin', 'da', 40], ['voice', 'giọng nói', 60], ['style', 'phong cách ăn mặc', 90], ['scars', 'sẹo/dấu vết', 60], ['tattoos', 'hình xăm', 60],
  ['appearance', 'ngoại hình tổng quát', 320], ['personality', 'tính cách', 260], ['speech', 'cách nói', 140], ['goals', 'mục tiêu', 200], ['secret', 'bí mật', 200], ['weakness', 'điểm yếu', 160],
  ['fear', 'nỗi sợ', 140], ['strength', 'điểm mạnh', 160], ['notes', 'ghi chú xuất thân/quá khứ', 300]];
function emptyCharFillFields(c) {
  return CHAR_FILL_FIELDS.map(f => f[0]).filter(k => !String(c && c[k] != null ? c[k] : '').trim());
}
function characterMentionExcerpts(st, name, max) {
  const nm = String(name || '').trim().toLowerCase(); if (!nm) return [];
  const out = [], chs = (st && st.chapters) || [];
  for (let i = chs.length - 1; i >= 0 && out.length < (max || 3); i--) {
    const t = String(chs[i] && chs[i].text || ''), at = t.toLowerCase().indexOf(nm);
    if (at >= 0) out.push('Ch.' + (i + 1) + ': …' + t.slice(Math.max(0, at - 220), at + 320).replace(/\s+/g, ' ') + '…');
  }
  return out.reverse();
}
function buildCharacterFillPrompt(st, c, keys) {
  st = st || {}; const cut = (v, n) => { v = String(v == null ? '' : v).replace(/\s+/g, ' ').trim(); return v.length > n ? v.slice(0, n) + '…' : v; };
  const labelOf = k => (CHAR_FILL_FIELDS.find(f => f[0] === k) || [k, k])[1], capOf = k => (CHAR_FILL_FIELDS.find(f => f[0] === k) || [0, 0, 200])[2];
  const known = Object.keys(c || {}).filter(k => ['name', 'tier', 'role', 'relevanceToMC', 'maritalStatus', 'spouseName', 'faction', 'currentLocation', 'residence', 'wealth'].concat(CHAR_FILL_FIELDS.map(f => f[0])).includes(k) && String(c[k] || '').trim() && keys.indexOf(k) < 0)
    .map(k => '- ' + (k === 'name' ? 'tên' : k === 'tier' ? 'tầm quan trọng' : k === 'role' ? 'vai trò' : labelOf(k)) + ': ' + cut(c[k], 300));
  const mc = st.mainCharProfile || {}, others = (st.characters || []).filter(x => x && x.name && x !== c && !x.dead).slice(0, 12)
    .map(x => '- ' + x.name + [x.gender, x.age ? x.age + ' tuổi' : '', x.role || x.occupation || x.position].filter(Boolean).map(v => ', ' + v).join(''));
  const ex = characterMentionExcerpts(st, c && c.name, 3);
  return [
    'Bạn là biên tập viên hồ sơ nhân vật cho một tiểu thuyết Việt Nam. Hãy DỰNG các mục còn trống trong thẻ hồ sơ của nhân vật dưới đây, sao cho cụ thể, đời thường và NHẤT QUÁN với truyện.',
    st.genre ? 'THỂ LOẠI: ' + cut(st.genre, 120) : '', st.worldSetting ? 'BỐI CẢNH: ' + cut(st.worldSetting, 500) : '', st.mainPlot ? 'CỐT TRUYỆN: ' + cut(st.mainPlot, 900) : '',
    mc.name ? 'NHÂN VẬT CHÍNH: ' + mc.name + [mc.gender, mc.age ? mc.age + ' tuổi' : '', mc.occupation || mc.role].filter(Boolean).map(v => ', ' + v).join('') : '',
    others.length ? 'NHÂN VẬT KHÁC (để tránh trùng/mâu thuẫn):\n' + others.join('\n') : '',
    'NHÂN VẬT CẦN ĐIỀN: ' + (c && c.name) + '\nĐÃ CÓ (CANON — tuyệt đối giữ đúng, không mâu thuẫn):\n' + (known.length ? known.join('\n') : '- (chưa có gì ngoài tên)'),
    ex.length ? 'ĐOẠN TRUYỆN ĐÃ VIẾT CÓ NHÂN VẬT NÀY (canon, ưu tiên hơn mọi suy đoán):\n' + ex.join('\n') : '',
    'CÁC MỤC CẦN ĐIỀN (chỉ trả về các khóa này):\n' + keys.map(k => '- ' + k + ' (' + labelOf(k) + ', tối đa ~' + capOf(k) + ' ký tự)').join('\n'),
    'QUY TẮC: (1) Mọi chi tiết phải khớp phần ĐÃ CÓ và đoạn truyện; không đổi nghề/chức vụ/tuổi nếu đã có. (2) Nhân vật người lớn: tuổi ≥ 18; nếu hồ sơ/đoạn truyện cho thấy nhân vật dưới 18 thì giữ đúng như vậy và KHÔNG tạo chi tiết thân thể gợi dục. (3) Ngoại hình viết bằng hình ảnh cụ thể (khuôn mặt, dáng, nét riêng), không chung chung "xinh đẹp". (4) Không viết nội dung tình dục; các mục 18+ do người dùng tự nhập. (5) Mục nào không thể điền hợp lý thì để "".',
    'CHỈ TRẢ JSON thuần, đúng một object, khóa đúng như trên, giá trị là chuỗi tiếng Việt.'
  ].filter(Boolean).join('\n\n');
}
function parseCharacterFill(obj, keys) {
  const out = {}; if (!obj || typeof obj !== 'object') return out;
  keys.forEach(k => {
    let v = obj[k]; if (v == null) return; if (Array.isArray(v)) v = v.join(', '); v = String(v).replace(/\s+/g, ' ').trim(); if (!v) return;
    const cap = (CHAR_FILL_FIELDS.find(f => f[0] === k) || [0, 0, 200])[2] * 1.5; if (v.length > cap) v = v.slice(0, Math.round(cap)).replace(/\s+\S*$/, '') + '…';
    if (k === 'age') { const n = parseInt(v, 10); if (!(n > 0 && n < 130)) return; v = String(n); }
    out[k] = v;
  });
  return out;
}
function applyCharacterFill(c, fill) {
  const done = []; if (!c || !fill) return done;
  if (c.profileLocked === true) return done;   // V14.11.2: hồ sơ đã khóa — AI không điền thêm
  Object.keys(fill).forEach(k => { if (!String(c[k] != null ? c[k] : '').trim() && String(fill[k] || '').trim()) { c[k] = fill[k]; done.push(k); } });
  if (done.length) { c.aiFilledFields = Array.from(new Set((c.aiFilledFields || []).concat(done))); }
  return done;
}
function cultivationActive(st) {
  if (!st) return false;
  const hasLadder = Array.isArray(st.realmLadder) ? st.realmLadder.length > 0 : !!String(st.realmLadder || "").trim();
  return !!(String(st.cultivationSystem || "").trim() || hasLadder || isCultivationGenre(st.genre));
}
function cultivationPlanBlock(o) {
  if (!o || !o.cultivation) return "";
  return [
    "TIẾN BỘ TU LUYỆN (truyện có hệ thống tu luyện):",
    "- Nếu chương có beat tu luyện/luyện công/đột phá: ghi trong beat MỐC TIẾN BỘ CỤ THỂ sẽ đạt (tầng/cảnh giới từ đâu lên đâu, hoặc tiến độ tích lũy bao nhiêu phần, hoặc thần thông/chiêu mới) và PHÉP THỬ cho thấy sự khác biệt trước–sau, cùng CÁI GIÁ phải trả. Không ghi beat tu luyện mà không có kết quả đo được.",
    "- Lên kế hoạch nhịp: tiểu tầng tăng sau vài chương tích lũy, đột phá đại cảnh giới hiếm và phải được chuẩn bị; chương chưa đột phá vẫn phải cho thấy tiến độ tích lũy. Chỉ dùng tên cảnh giới trong thang của truyện."
  ].join("\n");
}
/* V14.9.4: MẬT ĐỘ TÌNH TIẾT — thay "cấm tự thêm" cứng bằng hạn mức có kiểm soát. tight = như cũ. */
const PLOT_DENSITY_LEVELS = { tight: { beats: 0, chars: 0, threads: 0 }, medium: { beats: 2, chars: 1, threads: 1 }, dense: { beats: 3, chars: 2, threads: 2 } };
function plotDensityLevel(v) { v = String(v || '').toLowerCase(); return v === 'tight' || v === 'dense' ? v : 'medium'; }
function plotDensityBlock(level) {
  level = plotDensityLevel(level); const L = PLOT_DENSITY_LEVELS[level];
  if (!L.beats) return '';
  return 'MẬT ĐỘ TÌNH TIẾT (mức ' + (level === 'dense' ? 'DÀY' : 'VỪA') + ') — truyện cần dày tình tiết nhưng vẫn trong kiểm soát. NGOÀI các beat [R] bắt buộc (phải đủ, đúng thứ tự, địa điểm, lời thoại, đạo cụ Outline đã chỉ định), được thêm TỐI ĐA ' + L.beats + ' beat phụ [S]; TỐI ĐA ' + L.chars + ' nhân vật phụ có tên mới (ghi họ tên, vai trò, lý do xuất hiện); TỐI ĐA ' + L.threads + ' mầm tuyến phụ (gắn nhãn "phụ", không ép chương sau phải đẩy tiếp); được dùng địa điểm mới hợp bối cảnh nếu có câu cầu nối (đi/di chuyển/thời gian trôi). Mọi phần thêm phải GẮN vào mục tiêu hoặc nhân vật chính (tạo áp lực, manh mối, hệ quả hoặc đối trọng), không đứng riêng. TUYỆT ĐỐI KHÔNG: đổi mục tiêu chính, đổi Canon/hồ sơ khóa, loại bỏ hoặc giết nhân vật quan trọng, đổi quan hệ chính khi Outline không ghi, rút gọn/bỏ/dời beat [R]. Mỗi beat phụ vẫn dùng đủ độ dài cảnh, không làm chương phình quá mục tiêu từ.';
}
function buildChapterPlanPrompt(o) {
  const userDirective = String(o.directive || "").trim(), userHint = String(o.hint || "").trim();
  const hintVerified = o.hintVerified !== false;
  const effectiveHint = hintVerified ? userHint : "";
  const maxNamedCharacters = Math.max(1, Math.min(12, Number(o.maxNamedCharacters) || 6));
  const hasUserBrief = !!(userDirective || effectiveHint);
  return [
    "BẮT BUỘC: TIẾNG VIỆT 100%.", "",
    "Bạn là biên kịch cho tiểu thuyết dài kỳ. Lập KẾ HOẠCH cho CHƯƠNG " + o.chapterNumber + ".",
    "",
    "Bối cảnh:", o.context, "",
    o.storyControl || "", "",
    o.recent ? ("Chương gần nhất:\n" + String(o.recent).slice(0, 8000)) : "Chương đầu tiên.", "",
    o.mainCharName ? ("NHÂN VẬT CHÍNH: " + o.mainCharName + " — là TRỤC của kế hoạch này và phải có mặt trong chương, nhưng KHÔNG cần có mặt ở mọi cảnh: nhân vật phụ quan trọng có thể có cảnh/nhịp riêng (việc riêng, mục tiêu riêng, hành động chủ động) rồi giao với tuyến của nhân vật chính. Ghi rõ nhịp nào theo góc nhìn nhân vật nào.") : "",
    hasUserBrief ? [
      "===== YÊU CẦU/GỢI Ý DO NGƯỜI DÙNG VIẾT — NGUỒN SỰ KIỆN ƯU TIÊN CAO =====",
      userDirective ? ("MỆNH LỆNH:\n" + userDirective) : "",
      effectiveHint ? ("GỢI Ý:\n" + effectiveHint) : "",
      "===== HẾT YÊU CẦU NGƯỜI DÙNG =====",
      "QUY TẮC ĐẶC BIỆT: Phải chuyển ĐẦY ĐỦ mọi chi tiết, hành động, mốc mở đầu, diễn biến và mốc kết thúc mà người dùng đã nêu thành kế hoạch. Không được bỏ sót, rút gọn, gộp nhịp hoặc thay thế chi tiết quan trọng.",
      (plotDensityLevel(o.plotDensity) === 'tight'
        ? "Không tự thêm tuyến truyện, mục tiêu, nhân vật quan trọng, địa điểm mới hoặc biến cố lớn không có trong yêu cầu người dùng. Nếu cần nối các mốc, chỉ dùng diễn biến cầu nối tối thiểu để giữ liền mạch."
        : "Không tự thêm mục tiêu chính hoặc biến cố lớn làm đổi Canon không có trong yêu cầu người dùng. Tuyến phụ, nhân vật phụ có tên và địa điểm mới chỉ được thêm TRONG HẠN MỨC của khối MẬT ĐỘ TÌNH TIẾT bên dưới; nối các mốc bằng diễn biến cầu nối hợp lý."),
      "Nếu yêu cầu có ghi rõ bắt đầu tại A và kết thúc tại B, A và B là hai ANCHOR BẮT BUỘC; kế hoạch phải đi từ A đến B và không mở tuyến khác làm lệch trọng tâm.",
      "CANON/CONFLICT POLICY: Canon đã xác nhận trong chương đã Sync và hồ sơ khóa là bất biến. Nếu Directive/Gợi ý yêu cầu retcon hoặc thay đổi canon, ghi mục CONFLICT, giữ canon cũ và chỉ áp dụng thay đổi khi người dùng xác nhận rõ đó là retcon có chủ đích.",
      "THỨ TỰ ƯU TIÊN: (1) canon đã xác nhận và hồ sơ khóa; (2) mệnh lệnh người dùng hiện tại nếu không retcon canon; (3) dòng Outline đúng chương; (4) gợi ý đã xác minh; (5) đề xuất riêng của AI. Khi hai nguồn cùng cấp mâu thuẫn, ghi CONFLICT và nêu phương án bị loại.",
      "Không được đưa một chi tiết do AI tự nghĩ ra vào [R] hoặc coi là canon. Mọi chi tiết không đến từ nguồn (1)-(4) phải đánh [S] và chỉ là vật liệu cầu nối."
    ].filter(Boolean).join("\n") : "",
    hasUserBrief ? "Lập kế hoạch BÁM SÁT BRIEF — số nhịp bằng đúng số nhịp trong brief:" : "Lập kế hoạch theo NGÂN SÁCH SỰ KIỆN — không vượt quá 3 sự kiện chính:",
    "1. Mục tiêu chương", "2. Xung đột chính",
    hasUserBrief ? "3. DANH SÁCH CÁC NHỊP/SỰ KIỆN THEO ĐÚNG THỨ TỰ BRIEF (mỗi nhịp ghi: mục đích + diễn biến + hậu quả); KHÔNG gộp, KHÔNG bỏ nhịp nào"
                 : "3. DANH SÁCH 1-3 SỰ KIỆN CHÍNH (mỗi sự kiện ghi: mục đích + diễn biến + hậu quả). Mỗi sự kiện có thể có biến cố lớn lồng bên trong nếu thật sự cần cho nhân-quả hoặc cao trào; biến cố lồng không tính thành sự kiện chính thứ 4 và không bắt buộc chương nào cũng phải có.",
    "3a. BEAT LEDGER — phân loại rõ để không biến đề xuất của AI thành canon: đánh mã [R1], [R2]... cho BEAT BẮT BUỘC xuất phát từ brief người dùng, dòng Outline của đúng chương hoặc canon đã xác nhận; đánh mã [S1], [S2]... cho BEAT HỖ TRỢ/CẦU NỐI do AI đề xuất để nối mạch. Mỗi beat ghi: MỤC TIÊU | HÀNH ĐỘNG/THÔNG TIN | NHÂN VẬT/ĐỊA ĐIỂM | BẰNG CHỨNG | HẬU QUẢ. Chỉ [R] mới là điều kiện bắt buộc; [S] được phép thay đổi hoặc bỏ nếu làm truyện mượt hơn.",
    "4. Nhân vật xuất hiện: BẮT BUỘC có nhân vật chính; TỐI ĐA " + maxNamedCharacters + " NHÂN VẬT CÓ TÊN RIÊNG xuất hiện trực tiếp trong cả chương; ưu tiên nhân vật đã có.",
    "5. Địa điểm + DÒNG THỜI GIAN (ghi chú NỘI BỘ để giữ nhất quán, KHÔNG phải để in thành nhãn trong văn): thời điểm tương đối khi mở chương, quãng đã trôi từ chương trước (nếu có nhảy), các beat nối nhau theo thời gian thế nào, cảnh nào thời gian thật sự quan trọng (hạn chót/khẩn cấp); nêu cách thể hiện tự nhiên trong văn (ánh sáng, việc đang làm, một câu chuyển trong mạch kể)",
    "5b. CẢNH & NGƯỜI CÓ MẶT: với MỖI beat ghi: địa điểm | ai có mặt | ai VÀO cảnh (cách vào) | ai RỜI cảnh (cách rời). Người không được ghi có mặt thì không được nói/hành động trong beat đó.",
    hasUserBrief ? "6. SCENE BEATS: MỖI nhịp của brief là MỘT beat (không giới hạn số beat), ghi gợi ý độ dài từng beat để cả chương đạt mục tiêu từ; KHÔNG tự sinh thêm sự kiện lớn ngoài brief"
                 : "6. SCENE BEATS (tối đa 5 beat) — chỉ triển khai 1-3 sự kiện trên, KHÔNG tự sinh thêm sự kiện lớn",
    "7. Kết chương — phải khớp mốc kết thúc người dùng yêu cầu nếu có",
    "7a. TIẾN ĐỘ ARC/OUTLINE: nếu bối cảnh có mục TIẾN ĐỘ ARC/OUTLINE, ghi rõ chương này thực hiện VIỆC BẮT BUỘC/bước tiến nào của Arc hoặc Outline (đúng dòng của chương nếu Outline có), và mỗi sự kiện chính phải là một BƯỚC TIẾN thật, không phải cảnh độn",
    "7b. THAY ĐỔI/TIẾN TRIỂN: ghi rõ điều gì ĐÃ ĐỔI giữa đầu và cuối chương (quan hệ/thông tin/quyền lực/mục tiêu/hậu quả); không được để trống",
    "9. DÒNG TỰ KIỂM TRA CUỐI KẾ HOẠCH: LEDGER_ORDER: R1 -> S1 -> R2 -> ... -> END | REQUIRED_DONE: R1,R2,... | STOP_AFTER: mã beat cuối cùng. Không được kết chương trước khi mọi [R] đã có bằng chứng; beat [S] không được dùng để tạo hard failure.",
    "8. Nếu có cảnh trưởng thành: mức intensity + structure + cảnh đó làm đổi điều gì (quan hệ/quyền lực/bí mật/hậu quả) và dẫn tới bước nào kế tiếp; không thay đổi phạm vi sự kiện người dùng đã chỉ định",
    "",
    hasUserBrief ? (plotDensityLevel(o.plotDensity) === 'tight'
                 ? "QUY TẮC CỨNG: Không thêm sự kiện lớn ngoài brief. Không tạo nhân vật quan trọng mới nếu không có lý do cốt truyện rõ ràng. Nếu có thể dùng nhân vật hiện có thì phải dùng nhân vật hiện có."
                 : "QUY TẮC CỨNG: Không thêm sự kiện LỚN ngoài brief. Nhân vật phụ mới chỉ trong hạn mức MẬT ĐỘ TÌNH TIẾT; nhân vật quan trọng mới cần lý do cốt truyện rõ ràng.")
                 : (plotDensityLevel(o.plotDensity) === 'tight'
                   ? "QUY TẮC CỨNG: Không thêm sự kiện lớn thứ 4. Không tạo nhân vật quan trọng mới nếu không có lý do cốt truyện rõ ràng. Nếu có thể dùng nhân vật hiện có thì phải dùng nhân vật hiện có."
                   : "QUY TẮC CỨNG: Không thêm sự kiện lớn thứ 4. Nhân vật phụ mới chỉ trong hạn mức MẬT ĐỘ TÌNH TIẾT; nhân vật quan trọng mới cần lý do cốt truyện rõ ràng."),
    hasUserBrief ? (plotDensityLevel(o.plotDensity) === 'tight'
      ? "ƯU TIÊN ĐỘ TRUNG THÀNH VỚI BRIEF: Không 'sáng tạo thêm cho hay'. Nhiệm vụ là chuyển brief thành kế hoạch có thể viết được, không phải mở rộng phạm vi truyện."
      : "ƯU TIÊN ĐỘ TRUNG THÀNH VỚI BRIEF: mọi beat [R] từ brief phải đủ và đúng. Phần dày thêm chỉ là beat [S] trong hạn mức MẬT ĐỘ TÌNH TIẾT, không thay thế hay làm lệch brief.") : "",
    plotDensityBlock(o.plotDensity),
    plotDensityLevel(o.plotDensity) === 'tight' ? '' : (o.settingBlock || ''),
    matureChapterPlanBlock(o),
    castPoolBlock(o.castPool, { allowNew: !!o.castAllowNew }),
    o.craftPlanBlock || '',
    cultivationPlanBlock(o),
    "KHÔNG viết văn xuôi. Chỉ bullet points."
  ].filter(Boolean).join("\n");
}

// V12.23: KẾ HOẠCH ĐỘ DÀI — chia ngân sách từ cho từng nhịp của gợi ý để AI không nén mỗi nhịp thành vài đoạn rồi kết sớm.
function buildLengthPlan(brief, target) {
  const raw = String(brief || "").trim();
  if (!raw || !target) return "";
  let beats = raw.split(/\n+/).map(x => x.trim()).filter(x => x.length >= 20);
  if (beats.length < 3) beats = raw.split(/(?<=[.!?…])\s+/).map(x => x.trim()).filter(x => x.length >= 20);
  if (beats.length < 2) return "";
  const isEnd = (x) => /^(chương\s+)?kết thúc|kết chương|cuối chương/i.test(x);
  const weights = beats.map(x => isEnd(x) ? 0.5 : 1);
  const sum = weights.reduce((a, b) => a + b, 0);
  const goal = Math.round(target * 1.05);
  const lines = beats.map((x, i) => {
    const w = Math.max(100, Math.round((goal * weights[i] / sum) / 50) * 50);
    const label = x.length > 70 ? x.slice(0, 70).replace(/\s+\S*$/, "") + "…" : x;
    return (i + 1) + ") " + label + " ≈ " + w + " từ";
  });
  return [
    "===== KẾ HOẠCH ĐỘ DÀI (BẮT BUỘC — lý do chương hay bị ngắn là nén mỗi nhịp thành vài đoạn) =====",
    "Chia chương thành " + beats.length + " phần theo ĐÚNG thứ tự gợi ý, mỗi phần viết ĐỦ ngân sách từ (tổng ≈ " + goal + " từ):",
    lines.join("\n"),
    "Mỗi phần phải có: bối cảnh/không khí, hành động từng bước, hội thoại, nội tâm + cảm giác, phản ứng và hệ quả. CẤM tóm tắt một phần thành 1–2 đoạn hay nhảy cóc thời gian. Chỉ viết phần cuối cùng khi cộng dồn đã gần đủ " + goal + " từ; nếu thấy mới được khoảng " + Math.round(target * 0.9) + " từ thì mở rộng các phần giữa chứ KHÔNG kết chương.",
    "===== HẾT KẾ HOẠCH ĐỘ DÀI ====="
  ].join("\n");
}

// V12.23: MỞ RỘNG CUỐI — khi đã hết lượt viết thêm mà chương vẫn thiếu từ, nhờ AI viết lại TOÀN BỘ chương dài hơn (giữ nguyên sự kiện + điểm kết).
function buildExpandPrompt(o) {
  const wc = o.wc, goal = o.goal, pct = Math.max(5, Math.round((goal * 1.04 / Math.max(1, wc) - 1) * 100));
  const brief = [o.directive ? ("MỆNH LỆNH: " + String(o.directive).trim()) : "", o.hint ? ("GỢI Ý: " + String(o.hint).trim()) : ""].filter(Boolean).join("\n");
  return [
    "BẮT BUỘC NGÔN NGỮ: 100% TIẾNG VIỆT CÓ DẤU.",
    "MỞ RỘNG CHƯƠNG: bản hiện tại chỉ " + wc + " từ, CHƯA ĐỦ độ dài. Cần tối thiểu " + goal + " từ (mục tiêu " + o.target + ", tuyệt đối không vượt " + o.maxWords + ").",
    "Hãy VIẾT LẠI TOÀN BỘ chương thành bản DÀI HƠN khoảng +" + pct + "% (≥ " + goal + " từ).",
    "CÁCH MỞ RỘNG: giữ NGUYÊN thứ tự, mọi sự kiện, mọi lời thoại quan trọng, giọng văn, POV, xưng hô và ĐIỂM KẾT CHƯƠNG. Với MỖI cảnh: thêm không khí/bối cảnh, hành động từng bước, hội thoại, nội tâm, giác quan, phản ứng và hệ quả. Đoạn nào đang kể tóm tắt/lướt nhanh thì viết thành cảnh đầy đủ. Cảnh nào ngắn nhất thì mở rộng nhiều nhất.",
    "CẤM: bỏ hoặc rút gọn bất kỳ đoạn nào; thêm biến cố lớn, nhân vật quan trọng mới, arc mới; lặp ý hoặc độn chữ; đổi điểm kết chương; chèn ghi chú/giải thích.",
    o.style || "",
    brief ? ("===== KẾ HOẠCH NGƯỜI DÙNG (không đổi) =====\n" + brief + (o.closing ? ("\nENDING ANCHOR: " + o.closing) : "") + "\n===== HẾT =====") : "",
    "===== BẢN HIỆN TẠI (" + wc + " từ) =====",
    String(o.text || ""),
    "===== HẾT BẢN HIỆN TẠI =====",
    "CHỈ TRẢ VỀ toàn bộ chương đã mở rộng (không tiêu đề, không 'NỘI DUNG:', không giải thích)."
  ].filter(Boolean).join("\n");
}

function acceptExpandedChapter(oldText, newText, maxWords) {
  let t = String(newText || "").trim();
  t = t.replace(/^\s*(?:TIÊU ĐỀ|TITLE)\s*:\s*[^\n]+\n+/i, "").replace(/^\s*NỘI DUNG\s*:\s*/i, "").trim();
  const ow = countWords(oldText), nw = countWords(t);
  if (!t || nw < 100) return { ok: false, reason: "AI trả rỗng/quá ngắn" };
  if (nw < ow * 0.9) return { ok: false, reason: "bản mở rộng ngắn hơn bản gốc (" + nw + " < " + ow + " từ)" };
  if (nw < ow + 120) return { ok: false, reason: "bản mở rộng không dài hơn đáng kể (" + nw + " so với " + ow + " từ)" };
  const cap = trimToWordLimit(t, maxWords);
  return { ok: true, text: cap.text, words: countWords(cap.text), trimmed: cap.trimmed };
}

function trimToWordLimit(text, maxWords) {
  // V12.14: cắt theo vị trí ký tự để GIỮ NGUYÊN xuống dòng/đoạn (bản cũ split+join làm mất toàn bộ đoạn văn/thoại).
  const s = String(text || "").trim();
  if (!s || countWords(s) <= maxWords) return { text: s, trimmed: false };
  const re = /\S+/g; let mt, n = 0, end = 0;
  while ((mt = re.exec(s))) { n++; end = mt.index + mt[0].length; if (n >= maxWords) break; }
  let out = s.slice(0, end);
  const m = out.match(/^([\s\S]*[.!?…][”"’']?)(?:\s|$)/);
  // V12.20: ngưỡng 70% giới hạn (bản cũ chỉ 180 từ cuối -> hay cắt cụt giữa câu khi đoạn dài)
  if (m && countWords(m[1]) >= Math.max(1, Math.floor(maxWords * 0.7))) out = m[1];
  return { text: out.trim(), trimmed: true };
}

// V12.21.2: xóa phần lập kế hoạch tiếng Anh mà model thinking nhúng vào đầu output.
// FIX: dùng mật độ diacritics (>12%) thay vì chỉ kiểm tra có/không,
// tránh bị lừa bởi tên nhân vật Việt lẫn trong đoạn tiếng Anh.
function stripThinkingOutput(text) {
  if (!text) return text;
  let t = String(text);
  // 1. Xóa <think>/<thinking> tags
  t = t.replace(/<think(?:ing)?[\s>][\s\S]*?<\/think(?:ing)?>/gi, '');
  // 2. Xóa khối tiếng Anh trước câu chuyện tiếng Việt.
  //    Văn xuôi tiếng Việt thật: mật độ diacritics > 12%.
  //    Tiếng Anh dù có tên Việt (Bùi Lạc, Mỹ Duyên) chỉ đạt ~3-8%.
  const viDRe = /[\u00C0-\u024F\u1EA0-\u1EF9]/g;
  const paras = t.split(/\n{2,}/); let start = 0;
  for (let i = 0; i < paras.length; i++) {
    const p = paras[i].trim(); if (!p) continue;
    const tot = p.replace(/\s/g, '').length || 1;
    const viC = (p.match(viDRe) || []).length;
    if (viC / tot > 0.12) { start = i; break; }        // văn xuôi Việt thật -> dừng
    const asc = (p.match(/[a-zA-Z0-9 .,!?:;()\-*_#*]/g)||[]).length;
    if (asc / tot > 0.75) start = i + 1;               // đoạn tiếng Anh -> bỏ
  }
  if (start > 0) t = paras.slice(start).join('\n\n');
  // 3. Xóa label còn sót
  t = t.replace(/^\s*\*{0,2}Block\s+[A-Z][:\s].{0,120}\n/gim, '')
       .replace(/^\s*(?:Let me|Let's|I'll|I will|I need|Note:|Draft:|Writing:)[^\n]*/gim, '')
       .replace(/^\s*[-*]{3,}\s*$/gm, '');
  return t.replace(/^\s+/, '').trim();
}

// V12.23: xóa câu/đoạn TIẾNG ANH do model "nghĩ to" lẫn vào giữa truyện (vd: "The user wants me to write the bridge section in Vietnamese...").
// stripThinkingOutput chỉ xử lý khối tiếng Anh Ở ĐẦU output; đoạn chèn/viết tiếp bị ghép giữa chương nên lọt qua.
const _EN_LEAK_STOP = new Set(["the","and","of","is","are","was","were","that","this","with","for","user","wants","want","write","writing","section","bridge","leaked","should","must","need","needs","will","would","vietnamese","chapter","text","output","response","let","not","but","from","then","now","here","there","scene","story","ending","anchor","insert","continue","paragraph","previous","existing","content","already"]);
function _isEnglishLeak(seg) {
  const plain = String(seg).replace(/\s/g, "");
  if (plain.length < 25) return false;
  const vi = (String(seg).match(/[\u00C0-\u024F\u1EA0-\u1EF9]/g) || []).length;
  if (vi / plain.length > 0.04) return false;                      // văn Việt thật có nhiều dấu
  const toks = String(seg).toLowerCase().match(/[a-z']+/g) || [];
  if (toks.length < 6) return false;
  let hits = 0; for (const t of toks) if (_EN_LEAK_STOP.has(t)) hits++;
  return hits >= 3;
}
function removeEnglishLeaksDetailed(text) {
  const removed = [];
  if (!text) return { text: text, removed };
  const lines = String(text).split("\n").map(line => {
    if (!line.trim()) return line;
    if (_isEnglishLeak(line)) { removed.push(line.trim().slice(0, 80)); return null; }
    const sents = line.split(/(?<=[.!?…])\s+/);
    if (sents.length < 2) return line;
    const keep = sents.filter(x => { if (_isEnglishLeak(x)) { removed.push(x.trim().slice(0, 80)); return false; } return true; });
    return keep.length === sents.length ? line : keep.join(" ");
  }).filter(x => x !== null);
  return { text: lines.join("\n").replace(/\n{3,}/g, "\n\n"), removed };
}
function removeEnglishLeaks(text) { return removeEnglishLeaksDetailed(text).text; }

/* V14.7.39: DỌN RÒ RỈ CỦA MODEL (xác định, không tốn tiền AI). Model (nhất là bản uncensored/abliterated) hay: chèn từ tiếng Anh lẻ vào câu Việt, tự nhắc lệnh
   ("Chi tiết dưới đây viết đầy đủ..."), để nhãn "Nội tâm người nữ:", sót dấu * và viết ".," thay dấu chấm. Chỉ sửa ca chắc chắn; từ lạ khác vẫn để findStrayWords xử lý. */
/* V14.7.51: (1) model có lúc viết cả cảnh DÍNH dấu câu vào chữ ("đi tới,không thèm trả lời.Nàng") ; (2) rò từ tiếng Anh lẻ ("—but", "—he nói", "one cái gật", "knuckle", "Aftercare"). Sửa chắc chắn, xác định, không tốn AI. */
function fixGluedPunctuation(text) {
  return String(text || '')
    .replace(/([\p{L}\p{Nd}])([,;:!?])(?=\p{L})/gu, '$1$2 ')
    .replace(/(\p{Ll})\.(?=\p{Lu}\p{Ll})/gu, '$1. ')
    .replace(/(\p{L})—(?=\p{L})/gu, '$1 — ').replace(/(\p{L})\s—(?=\p{L})/gu, '$1 — ');
}
const VI_DIA_RE = /[àáảãạăắằẳẵặâấầẩẫậèéẻẽẹêếềểễệìíỉĩịòóỏõọôốồổỗộơớờởỡợùúủũụưứừửữựỳýỷỹỵđ]/i;
const LEAK_WORDS = { but: 'nhưng', and: 'và', or: 'hoặc', from: 'từ', one: 'một', knuckle: 'khớp ngón tay', knuckles: 'khớp ngón tay', aftercare: 'phần chăm sóc sau đó', 'old-file': 'cũ', he: null, she: null };
function fixEnglishLeaks(text) {
  let t = String(text || ''); if (!t) return t;
  const cnt = re => (t.match(re) || []).length;
  const male = cnt(/\bHắn\b|\bhắn\b/g) >= cnt(/\b[Aa]nh\b/g) ? 'hắn' : 'anh', female = cnt(/\bnàng\b|\bNàng\b/g) >= cnt(/\b[Cc]ô\b/g) ? 'nàng' : 'cô';
  return t.replace(/(?<![\p{L}\p{N}_-])(old-file|knuckles?|aftercare|but|and|or|from|one|he|she)(?![\p{L}\p{N}_-])/giu, (m, w, off) => {
    const before = t.slice(Math.max(0, off - 14), off), after = t.slice(off + m.length, off + m.length + 14);
    const prevW = (before.match(/([\p{L}]+)[^\p{L}]*$/u) || [])[1] || '', nextW = (after.match(/^[^\p{L}]*([\p{L}]+)/u) || [])[1] || '';
    if (!(VI_DIA_RE.test(prevW) || VI_DIA_RE.test(nextW))) return m;   // quanh đó không phải tiếng Việt → có thể là câu tiếng Anh cố ý, để nguyên
    const k = w.toLowerCase(); let vi = LEAK_WORDS[k]; if (k === 'he') vi = male; if (k === 'she') vi = female;
    if (!vi) return m;
    return /^[A-Z]/.test(m) && (off === 0 || /[.!?…"\n]\s*$/.test(before)) ? vi.charAt(0).toUpperCase() + vi.slice(1) : vi;
  });
}
const EN_LEAK_MAP = [
  [/\bresidual lingering\b/gi, 'còn đọng lại'], [/\bwithout\b/gi, 'mà không'], [/\bbecause\b/gi, 'vì'], [/\btonight\b/gi, 'đêm nay'], [/\bwhen\b/gi, 'lúc'],
  [/\bwhile\b/gi, 'trong khi'], [/\bcorresponding\b/gi, 'tương ứng'], [/\bresidual\b/gi, 'còn sót'], [/\blingering\b/gi, 'đọng lại'], [/\bhowever\b/gi, 'tuy nhiên'],
  [/\bsuddenly\b/gi, 'đột nhiên'], [/\bslowly\b/gi, 'chậm rãi'], [/\bquietly\b/gi, 'lặng lẽ'], [/\bsilently\b/gi, 'lặng lẽ'], [/(?<=\p{L})Warm\b/gu, ' ấm'], [/\bwarm\b/gi, 'ấm']
];
/* V14.7.49: model (GLM/uncensored) chèn GHI CHÚ KỸ THUẬT / lời chào trợ lý ("Nếu bạn muốn tôi xuất bản phiên bản sạch… hãy xác nhận") GIỮA văn xuôi, kèm chữ Latin dính liền ("lánhanymorefromkeyfobBattery"). */
/* V14.7.55: (1) model lẩm bẩm KẾ HOẠCH viết cảnh ("Viết cảnh S4, khoảng 600 từ…", "Hmm — hợp lý?", "Giải pháp:", "Tốt. Viết theo trình tự đó") rò vào chương; (2) giờ giấc và mã/số hiệu tài liệu dày đặc. */
const PLAN_LEAK_RE = /^\s*(?:Viết cảnh S\d|Vậy (?:thì )?cảnh S\d|Giải pháp\s*:|Cần khoảng \d+ từ|Kết bằng (?:móc|hình ảnh)|Viết tự nhiên\b|Viết\s*[.:]\s*$|Bắt đầu\s*:\s*$|Tốt\.\s*Viết\b|Được\.\s*Rồi sau đó|Tránh dùng\b|Đơn giản nhất\s*:|Cách khác\s*:|Nhưng để tránh|Có thể gộp\b|Có thể tả\b|Chuyển cảnh mở\s*:|Hmm\b|Chi tiết tuần tra\s*:|Giọng \S+(?: \S+){0,3} (?:trầm|ít nói)[^\n]{0,30}\.\s*$)/i;
const PLAN_LEAK_ANY_RE = /\bHmm\s*[—–-]|\?\)\s*$|\bhợp lý\?|khoảng \d+ từ,? tiếng Việt|\bscene S\d\b[^\n]{0,60}\b(?:phải|cần)\s+(?:tiếp|mở|nối)/i;
function isPlanningLeakPara(p) { const t = String(p || '').trim(); if (!t || /^["“'‘—-]/.test(t) && !/^[—-]\s*Hmm/.test(t) && !PLAN_LEAK_RE.test(t.replace(/^["“'‘—-]\s*/, ''))) return false; return PLAN_LEAK_RE.test(t) || PLAN_LEAK_ANY_RE.test(t); }
function planningLeakIndex(text) {
  const paras = String(text || '').split(/\n+/).map(x => x.trim()).filter(Boolean);
  for (let i = 0; i < paras.length; i++) { if (!isPlanningLeakPara(paras[i])) continue; let n = 0; for (let j = i; j < Math.min(paras.length, i + 8); j++) if (isPlanningLeakPara(paras[j])) n++; if (n >= 2 || /^\s*Viết cảnh S\d/i.test(paras[i])) return i; }
  return -1;
}
function stripPlanningLeak(text) { const src = String(text || ''); const paras = src.split(/\n{2,}/); const flat = paras.join('\n'); if (planningLeakIndex(flat) < 0) return src; const keep = []; for (const p of paras) { const lines = p.split('\n'); if (lines.some(l => isPlanningLeakPara(l)) && planningLeakIndex(p + '\n' + paras.slice(paras.indexOf(p) + 1, paras.indexOf(p) + 6).join('\n')) >= 0) break; keep.push(p); } return keep.join('\n\n'); }
const TIME_CODE_RULE = 'GIỜ GIẤC VÀ MÃ SỐ: cả scene chỉ nêu tối đa 2 mốc giờ cụ thể (chỉ khi cốt truyện cần, ví dụ hạn chót); các chỗ khác dùng cách nói tự nhiên (khuya, gần sáng, sau bữa trưa, lúc tan ca). KHÔNG mở đoạn bằng giờ, KHÔNG ghi giờ vào từng tin nhắn/báo cáo, KHÔNG đồng hồ điểm giờ liên tục. Tài liệu/vật phẩm gọi bằng tên thường ("tập hồ sơ đỏ", "khu kỹ thuật"); KHÔNG tự đặt mã/số hiệu/ký hiệu mới (KT-07, P-1908, 114/ĐK-TK…) — chỉ dùng mã đã có trong bộ nhớ, và mỗi mã nhắc tối đa MỘT lần trong cả scene.';
function timeCodeDensity(text) {
  const t = String(text || ''), words = (t.match(/\S+/g) || []).length;
  const times = (t.match(/\b\d{1,2}\s?[:h]\s?\d{2}\b|\b(?:[a-zà-ỹ]+|\d{1,2}) giờ(?: (?:[a-zà-ỹ]+|\d{1,2}) phút| rưỡi| kém(?: [a-zà-ỹ]+)?| (?:sáng|chiều|tối|đêm))?\b/gi) || []).length;
  const codes = new Set((t.match(/\b[A-ZĐ]{1,5}(?:-[A-Z0-9]{1,5})*-\d{2,}[\w-]*|\b[A-Z]-\d{2,}\b|\b\d{2,}\/[A-ZĐ]{2,}(?:-[A-ZĐ]{2,})*\b/g) || [])).size;
  return { words, times, codes };
}
/* V14.7.56: (1) lặp đoạn nối scene: scene sau mở lại bằng đoạn kể lại cái scene trước vừa xảy ra; (2) thoại bị tách khỏi lời dẫn thành đoạn riêng ("— Hắn nói chậm…" đứng một mình giữa hai nửa câu thoại). */
const SEAM_STOP = new Set('và là của có không một những cái các được đã rồi thì mà nhưng khi lại ra vào với cho từ để này đó ấy như lên xuống trong ngoài về nó hắn cô ả anh chị'.split(' '));
function seamWords(t) { return new Set((String(t || '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).filter(w => w.length >= 2 && !SEAM_STOP.has(w))); }
function seamParas(t) { return String(t || '').split(/\n+/).map(x => x.trim()).filter(Boolean); }
const SEAM_TRANSITION_RE = /\b(?:giờ|phút|rời|bước theo|tan ca|sập tối|trở lại|quay lại|đi bộ|xuống|lên tới|về tới|mở đầu|sáng|chiều|tối|khuya)\b/i;
/* Lặp đoạn nối: đoạn mở scene sau kể lại việc scene trước vừa làm (cùng nhân vật + cùng địa điểm + cùng hành động). Chỉ xét ĐOẠN MỞ (tối đa 2 đoạn đầu). */
function seamOverlap(prevText, nextText) {
  const pp = seamParas(prevText), np = seamParas(nextText); if (pp.length < 2 || np.length < 4) return { trim: 0, warn: false, score: 0 };
  const tail = seamWords(pp.slice(-4).join(' ')); let trim = 0, best = 0, warn = false;
  for (let i = 0; i < 2; i++) {
    const bg = seamWords(np[i]); if (bg.size < 14 || (np[i].match(/\S+/g) || []).length < 22) break; let sh = 0; bg.forEach(w => { if (tail.has(w)) sh++; }); const ratio = sh / bg.size; best = Math.max(best, ratio);
    if (ratio >= 0.4 && sh >= 10 && SEAM_TRANSITION_RE.test(np[i])) { if (i === trim) trim = i + 1; } else { if (ratio >= 0.2 && sh >= 6 && SEAM_TRANSITION_RE.test(np[i])) warn = true; break; }
  }
  return { trim, warn: warn || trim > 0, score: Math.round(best * 100) / 100 };
}
const TAG_SUBJ = '(?:(?:[Hh]ắn|[Ảả]|[Cc]ô|[Nn]àng|[Aa]nh|[Cc]hị|[Bb]à|[Ôô]ng|[Gg]ã|[Ll]ão|[Tt]hằng|[Yy])(?:\\s(?:ta|ấy|kia))?|[A-ZĐ][\\p{L}]+(?:\\s[A-ZĐ][\\p{L}]+){1,2})';
const TAG_VERB = '(?:nói|hỏi|đáp|trả lời|cười|bật cười|nhếch|giãy|nấc|thốt|gắt|quát|thì thầm|lẩm bẩm|ngắt|sửa|hạ giọng|cất|rút|ngẩng|cúi|quay|liếc|nhìn|gật|lắc|thở|chống|xoay|nuốt|hít|kéo|đẩy|vuốt|mỉm|nhíu|nghiến|khựng|dừng|đặt|buông|siết|cầm|lùi|nhún|nghiêng|khẽ|chậm|rồi|bỗng|đột ngột|im lặng|ngừng|mở|đóng|gằn|rít|lên tiếng|tiếp lời|chen|ngập ngừng|vặn|chỉ|thả|chớp|nhắm|mím|cắn|hất|đưa|giơ|run|siết|chộp|nắm|bóp|gỡ|bước|đứng|ngồi|nhấc|kề|rướn|ghé|khoanh|tựa|gõ|bật)';
const TAG_START_RE = new RegExp('^—\\s*(?:' + TAG_SUBJ + '\\s+' + TAG_VERB + '\\b|[Gg]iọng\\s+' + TAG_SUBJ + '|[Gg]iọng\\s+\\p{Ll}+)', 'u');
function isDialogueTagPara(p) { const t = String(p || '').trim(); if (!/^—\s/.test(t) || /["“”]/.test(t)) return false; if (!TAG_START_RE.test(t)) return false; if ((t.match(/\S+/g) || []).length > 26) return false; return !/[?!]\s*$/.test(t); }
function isSpeechStartPara(p) { return /^(?:—\s|["“])/.test(String(p || '').trim()); }
function isShortSpeechPara(p) { const t = String(p || '').trim(); const n = (t.match(/\S+/g) || []).length; return n > 0 && n <= 14 && !/^—/.test(t) && /^[\p{Lu}]/u.test(t) && /[.!?…]["”]?$/.test(t) && !/^(?:hắn|ả|cô|nàng|anh|chị|bà|ông|gã|lão|tiếng|cánh|ánh|trong|ngoài|bên|rồi|không|một|ba|hai)\b/i.test(t) && /[!?]\s*$/.test(t) || (n <= 8 && /^[\p{Lu}][^.!?…]*[!?]$/u.test(t) && !/^(?:hắn|ả|cô|nàng|anh|chị)\b/i.test(t)); }
/* V14.7.57: gạch ngang ngắn "–" đầu dòng thoại → "—"; thoại lắp bắp bị biến thành "Anh. anh dám. ưm." → "Anh… anh dám… ưm."; dấu lạ ".!" ".?". */
function normalizeDialogueDash(text) { return String(text || '').replace(/(^|\n)([ \t]*)–\s+(?=\S)/g, '$1$2— '); }
function fixDialogueStutter(text) {
  return String(text || '').split('\n').map(l => {
    const t = l.trim(); if (!/^(?:—\s|["“])/.test(t) || (t.match(/\S+/g) || []).length > 70) return l;
    return l.replace(/(\p{L}{1,10})\.\s+(?=\p{Ll})/gu, '$1… ').replace(/\.([!?])/g, '$1').replace(/([!?])\.(?=\s|$)/g, '$1');
  }).join('\n');
}
/* ≥3 đoạn liên tiếp (≥7 từ) không có dấu câu cuối = model đang sụp (không phải thơ/tiêu đề). */
/* V14.10.2: đoạn THOẠI (mở bằng ngoặc kép hoặc gạch thoại) cố ý cụt/nói dở theo HOT_DIALOGUE_RULE -> chỉ tính là "không dấu câu cuối" khi dài bất thường (>=25 từ), tránh cắt oan cảnh nóng. */
function isDialoguePara(t) { return /^["“'‘—–-]/.test(String(t || '').trim()); }
function noEndPara(p) { const t = String(p || '').trim(); if (/^(?:[•·*\-–]|\d+[.)])\s/.test(t) && !isDialoguePara(t)) return false; const n = (t.match(/\S+/g) || []).length; return n >= (isDialoguePara(t) ? 25 : 7) && !/[.!?…"”’:;)\]—]$/.test(t); }
function unpunctRunMax(paras) { let r = 0, m = 0; for (const p of paras) { if (noEndPara(p)) { r++; m = Math.max(m, r); } else r = 0; } return m; }
/* V14.7.58: thoại KIỂU NGOẶC KÉP bị cắt giữa chừng: đoạn mở ngoặc mà chưa đóng, đoạn sau (không mở ngoặc mới) mới đóng → nối lại thành một đoạn. */
function quoteOpenCount(p) { const t = String(p || ''); const curly = (t.match(/“/g) || []).length - (t.match(/”/g) || []).length; if (curly !== 0) return curly; return (t.match(/"/g) || []).length % 2; }
function isOpenQuotePara(p) { const t = String(p || '').trim(); return /^["“]/.test(t) && quoteOpenCount(t) > 0; }
function joinOpenQuotes(text) {
  const src = String(text || ''); if (!/["“]/.test(src) || !/\n\s*\n/.test(src)) return src;
  const paras = src.split(/\n{2,}/), out = []; let changed = false;
  for (let i = 0; i < paras.length; i++) {
    let p = paras[i];
    if (isOpenQuotePara(p) && !/^—/.test(p.trim())) {
      let acc = p, j = i + 1, used = 0;
      while (j < paras.length && used < 2 && quoteOpenCount(acc) > 0) {
        const n = paras[j], nt = n.trim(), nw = (nt.match(/\S+/g) || []).length;
        if (/^["“—]/.test(nt) || nw > 70 || (acc.match(/\S+/g) || []).length + nw > 130) break;
        acc = acc.replace(/\s+$/, '') + ' ' + nt; used++; j++;
      }
      const lastQ = Math.max(acc.lastIndexOf('"'), acc.lastIndexOf('”')), tailW = (acc.slice(lastQ + 1).match(/\S+/g) || []).length;
      if (used > 0 && quoteOpenCount(acc) === 0 && tailW <= 24 && !/""|”“|“”/.test(acc)) { out.push(acc); i = j - 1; changed = true; continue; }
    }
    out.push(p);
  }
  return changed ? out.join('\n\n') : src;
}
function joinSplitDialogue(text) {
  const src = String(text || ''); if (!/\n\s*\n/.test(src) || src.indexOf('—') < 0) return src;
  const paras = src.split(/\n{2,}/), out = []; let changed = false;
  for (let i = 0; i < paras.length; i++) {
    const p = paras[i], last = out.length ? out[out.length - 1] : '';
    if (last && isSpeechStartPara(last) && isDialogueTagPara(p)) { out[out.length - 1] = last.replace(/\s+$/, '') + ' ' + p.trim(); changed = true; continue; }
    if (last && isSpeechStartPara(last) && isShortSpeechPara(p) && i + 1 < paras.length && isDialogueTagPara(paras[i + 1])) { out[out.length - 1] = last.replace(/\s+$/, '') + ' ' + p.trim(); changed = true; continue; }
    out.push(p);
  }
  return changed ? out.join('\n\n') : src;
}
const ASSISTANT_NOTE_START_RE = /^[\s*_#>\-•]*(?:\(?\s*)?(?:GHI CHÚ(?: KỸ THUẬT| BIÊN TẬP| CỦA (?:TÔI|MODEL|AI))?|LƯU Ý KỸ THUẬT|TECHNICAL NOTE|AUTHOR'?S NOTE)\b/;
const ASSISTANT_NOTE_BODY_RE = /không thuộc phần văn xuôi|(?:nếu|neu) bạn muốn tôi|hãy xác nhận(?: hoặc| để)|yêu cầu điều chỉnh thêm|xuất bản phiên bản|phiên bản (?:sạch )?(?:đã )?sửa|theo yêu cầu S\d|lỗi drift|vượt quá phạm vi cho phép|lỗi tạo sinh|lỗi lai ngữ|ký tự Latinh|ngoài contract|\bhandoff\b\s*:|beat cuối cùng .{0,60}nên dành/i;
const GLUED_LATIN_RE = /\p{Ll}\p{Lu}\p{Ll}|[a-z]{14,}/u;   // chữ hoa GIỮA từ (…fobBattery) hoặc ≥14 chữ Latin liền: tiếng Việt không có
function isAssistantNotePara(p) { const t = String(p || '').trim(); return !!t && (ASSISTANT_NOTE_START_RE.test(t) || ASSISTANT_NOTE_BODY_RE.test(t)); }
function hasGluedLatin(w) { const x = String(w || '').replace(/[^\p{L}]/gu, ''); return x.length >= 16 && GLUED_LATIN_RE.test(x); }
function stripAssistantNotes(text) {
  const src = String(text || ''); if (!src) return src;
  const paras = src.split(/\n{2,}/); let changed = false;
  const out = paras.filter(p => { const lines = p.split('\n'); if (isAssistantNotePara(lines[0]) || (lines.length > 1 && lines.every(l => !l.trim() || isAssistantNotePara(l) || /^\s*[-•*]/.test(l)) && lines.some(isAssistantNotePara))) { changed = true; return false; } return true; })
    .map(p => p.split('\n').filter(l => { if (isAssistantNotePara(l)) { changed = true; return false; } return true; }).join('\n'));
  return changed ? out.filter(p => p.trim()).join('\n\n') : src;
}
function cleanModelArtifacts(text) {
  let t = String(text || ''); if (!t) return t;
  t = stripAssistantNotes(t);   // V14.7.49
  t = stripPlanningLeak(t);   // V14.7.55
  t = normalizeDialogueDash(t); t = fixDialogueStutter(t);   // V14.7.57
  t = joinSplitDialogue(t);   // V14.7.56
  t = joinOpenQuotes(t);   // V14.7.58
  t = fixGluedPunctuation(t); t = fixEnglishLeaks(t);   // V14.7.51
  EN_LEAK_MAP.forEach(([re, vi]) => { t = t.replace(re, (m, off) => { const cap = /^[A-Z]/.test(m) && (off === 0 || /[.!?…"\n]\s*$/.test(t.slice(Math.max(0, off - 3), off))); return cap ? vi.charAt(0).toUpperCase() + vi.slice(1) : vi; }); });
  t = t.replace(/Chi tiết dưới đây[^.\n]*\.\s*/g, '').replace(/(^|\n)\s*(?:Bản viết gọn|Viết lại(?: gọn| lần cuối)?)\s*:\s*/g, '$1');
  t = t.replace(/(^|\n)(\s*)Nội tâm(?: của)?(?: người nữ| nhân vật nữ| nhân vật| hắn| cô ta| nàng)?\s*:\s*/g, '$1$2');
  t = t.split('\n').map(l => (((l.match(/\*/g) || []).length % 2) ? l.replace(/\*+/g, '') : l)).join('\n');
  t = t.replace(/([.!?…])\s*,\s+(?=[\p{Lu}"“—])/gu, '$1 ').replace(/\.:\s+/g, ': ');
  return t;
}
/* V14.7.46: model TRÔI LAN MAN — câu 45–110 từ gần như không dấu phẩy, hay kết bằng "…", chèn giọng bản tin/quảng cáo ("các bạn ơi", "bye bye", "quê hương tôi…").
   Đối chiếu 19 chương tác giả: 0–1 câu thưa dấu/chương; chương app lan man: 12–39 câu. */
const DRIFT_CHATTER_RE = /các bạn ơi|bye bye|hẹn gặp lại|cảm ơn (?:mọi người|các bạn) đã theo dõi|nghen các bạn|chia sẻ tiếp những|quê hương tôi|đất Việt Nam ta|kỷ nguyên số hóa/i;
function splitSentencesKeep(p) { return String(p || '').match(/[^.!?]+(?:[.!?]+["”“'»)]*|$)\s*/g) || [String(p || '')]; }
function isSparseLongSentence(sn) {
  const w = String(sn).trim().split(/\s+/).filter(Boolean).length; if (w < 45) return false;
  const c = (String(sn).match(/[,;:—–]/g) || []).length;
  return c / w < 0.04;
}
function countRunOnDrift(text) {
  let sparse = 0, chatter = 0;
  String(text || '').split(/\n+/).forEach(p => { splitSentencesKeep(p).forEach(sn => { if (isSparseLongSentence(sn)) sparse++; if (DRIFT_CHATTER_RE.test(sn)) chatter++; }); });
  return { sparse, chatter };
}
/* Cắt xác định: câu lan man → giữ ~26 từ đầu (tại ranh giới từ) rồi đóng câu; câu chứa giọng bản tin → bỏ phần từ chỗ lạc. Trả { text, trimmed }. */
function trimRunOnDrift(text) {
  let trimmed = 0;
  const out = String(text || '').split('\n').map(line => {
    if (!line.trim()) return line;
    const parts = splitSentencesKeep(line).map(sn => {
      const m = sn.match(DRIFT_CHATTER_RE);
      let cut = null;
      if (m) { const pre = sn.slice(0, m.index).split(/\s+/).filter(Boolean); cut = pre.slice(0, Math.max(0, Math.min(pre.length, 26))).join(' '); }
      else if (isSparseLongSentence(sn)) cut = sn.trim().split(/\s+/).slice(0, 26).join(' ');
      if (cut === null) return sn;
      trimmed++;
      cut = cut.replace(/[\s,;:—–…-]+$/, '');
      if (!cut || cut.split(/\s+/).length < 4) return '';
      const q = (cut.match(/[“”"]/g) || []).length % 2 ? '”' : '';
      return cut + '.' + q + ' ';
    });
    return parts.join('').replace(/[ \t]+$/, '').replace(/([.!?])\s*\.+/g, '$1');
  }).filter((l, i, a) => l.trim() || (i > 0 && a[i - 1].trim()));
  return { text: out.join('\n'), trimmed };
}
/* V14.7.39: CỔNG VĂN SUY BIẾN. Phát hiện model sụp (lặp cụm, dòng "Vẫn" lặp, chữ vỡ/dính, văn không dấu, câu lẩm bẩm "Viết lại"). */
/* V14.7.41: văn sụp giữa chừng ("america america america…") — giữ phần ĐẦU còn sạch, cắt từ đoạn hỏng đầu tiên. Trả '' nếu không còn gì đáng giữ. */
/* V14.7.50: chương KẾT GIỮA CẢNH (cụt ở "…lớp này tới lớp khác; rồi."). Chương sau thấy "đuôi" là cảnh đang diễn ra nhưng không được báo → model coi đó là phần thừa cần chốt nhanh (vài trăm từ). */
function endsMidScene(text) {
  const t = String(text || '').trim(); if (t.length < 200) return false;
  const tail = t.slice(-160);
  if (!/[.!?…"”»)]\s*$/.test(tail)) return true;
  if (/[;,:—]\s*[.…]*\s*$/.test(tail)) return true;
  return /(?:^|[\s;,—])(?:rồi|và|nhưng|khi|để|thì|mà|như|của|với|còn|nên|vì|nếu|lúc|trong khi)\s*[.…]+\s*$/i.test(tail);
}
/* V14.11.0: NATURAL SCENE ENGINE — thứ tự ưu tiên chỉ dẫn + nguyên tắc viết tự nhiên (một nguồn dùng chung cho Client và Worker). */
const NATURAL_SCENE_ENGINE_BLOCK = 'NATURAL SCENE ENGINE — thứ tự ưu tiên khi các chỉ dẫn va nhau: (1) TÍNH TOÀN VẸN TRUYỆN: Canon, hồ sơ nhân vật, luật thế giới, timeline, quan hệ, ý đồ tác giả (Outline/Kế hoạch/Mệnh lệnh); (2) TỰ DO SÁNG TẠO: giọng kể, nhịp, thoại, tâm lý, cấu trúc cảnh do bạn chọn theo ngữ cảnh; (3) GỢI Ý TAY NGHỀ (các danh sách kỹ thuật trong prompt) chỉ là gợi ý — dùng khi hợp, không bắt buộc đủ trong mỗi cảnh; (4) CHẤT LƯỢNG ĐẦU RA: không lặp máy móc, không tự mâu thuẫn, không sai nhân vật. Viết như tiểu thuyết chứ không làm checklist: mỗi cảnh một nhịp riêng, không biến mọi cảm xúc thành lời giải thích, không lặp thông tin người đọc đã biết, không cố tạo cao trào hay tình tiết chỉ để đủ độ dài, không tự đổi tính cách/mục đích/giới hạn nhân vật. Cảnh người lớn chỉ gồm nhân vật từ 18 tuổi trở lên và sự đồng thuận thể hiện bằng hành vi của họ.';
/* V14.11.0: SCENE LIFECYCLE. Generation Completion (model hết lượt gọi) ≠ Narrative Completion (cảnh đã đạt mục đích kể).
   ACTIVE = đang sinh (trạng thái tạm); PAUSED = tác giả chủ ý dừng; CONTINUABLE = dừng sạch giữa hành vi, có thể nối ở scene/chương sau; COMPLETED = đã xong; INTERRUPTED = bị cắt thật (token/timeout/API/suy biến/đuôi cụt) → mới cần phục hồi. */
const SCENE_LIFECYCLE = Object.freeze({ ACTIVE: 'ACTIVE', PAUSED: 'PAUSED', CONTINUABLE: 'CONTINUABLE', COMPLETED: 'COMPLETED', INTERRUPTED: 'INTERRUPTED' });
/* V14.11.1: ý đồ luồng cảnh do TÁC GIẢ ghi RÕ (không suy từ outline chung chung): 'continue' = giữ/tiếp tục chính scene này; 'transition' = kết cảnh/sang beat-cảnh kế; 'none' = không có chỉ dẫn.
   Chỉ dẫn cấp scene (handoff/purpose/beats/mustChange) áp cho scene đó; chỉ dẫn cấp chương (Outline/Kế hoạch/Mệnh lệnh) chỉ áp cho scene CUỐI chương. Cảnh nóng và không nóng dùng chung. */
const SCENE_CONTINUE_INTENT_RE = /chưa (?:kết thúc|xong|có kết luận|tới cao trào|đến cao trào|dứt)|còn dang dở|(?:nối tiếp|tiếp tục|còn tiếp)[^.\n]{0,40}(?:chương sau|scene sau|cảnh sau|lượt sau|chương kế)|(?:chương|lượt|scene|cảnh) sau[^.\n]{0,30}(?:tiếp|nối)|kết giữa cảnh|giữ nguyên (?:cảnh|scene)|tiếp tục (?:cảnh|scene) này|giai đoạn\s*\d+\s*\/\s*\d+|dừng (?:ở|giữa|lại ở)[^.\n]{0,40}(?:chưa|nối|tiếp)|cảnh (?:này )?(?:kéo dài|còn tiếp)|kéo dài sang/i;
const SCENE_TRANSITION_INTENT_RE = /(?:kết thúc|khép lại|chấm dứt) (?:cuộc|cảnh|scene|đối thoại|trò chuyện|tranh luận|thẩm vấn)|(?:chuyển|sang) (?:cảnh|beat|địa điểm|sang)\b|cảnh (?:này )?(?:kết thúc|khép)|kết bằng cao trào|(?:rời|đi) (?:sang|tới|đến) [^.\n]{2,30}(?:rồi|để)/i;
function sceneFlowIntent(st, scene, isFinal) {
  const sc = scene || {}, x = st || {};
  const own = [sc.handoff, sc.purpose, sc.mustChange].concat(Array.isArray(sc.beats) ? sc.beats : []).map(v => String(v || '')).join('\n');
  const chap = isFinal ? [x.chapterOutline, x.nextChapterHint, x.directive].map(v => String(v || '')).join('\n') : '';
  const hay = own + '\n' + chap;
  if (SCENE_CONTINUE_INTENT_RE.test(hay)) return 'continue';
  if (SCENE_TRANSITION_INTENT_RE.test(own) || (isFinal && SCENE_TRANSITION_INTENT_RE.test(chap))) return 'transition';
  return 'none';
}
/* Đa tín hiệu: (1) hỏng/cắt thật → INTERRUPTED; (2) tác giả ghi rõ 'continue' → PAUSED (kể cả cảnh KHÔNG nóng); (3) tác giả ghi rõ chuyển cảnh → COMPLETED;
   (4) mục tiêu Outline của scene ĐÃ được kiểm và còn thiếu → CONTINUABLE(objective_incomplete); (5) cảnh nóng dừng sạch chưa cao trào → CONTINUABLE; (6) còn lại COMPLETED.
   Không đánh dấu dở chỉ vì câu cuối ngắn/thoại mở/nhịp chậm; không đánh dấu xong chỉ vì có dấu chấm — chỉ là KHÔNG có tín hiệu nào cho thấy còn dở. */
function classifySceneLifecycle(o) {
  const x = o || {}, text = String(x.text || '').trim(), L = SCENE_LIFECYCLE;
  const mk = (state, reason) => ({ state, reason, needsRecovery: state === L.INTERRUPTED });
  if (x.timedOut) return mk(L.INTERRUPTED, 'timeout');
  if (x.apiError) return mk(L.INTERRUPTED, 'api_error');
  if (!text) return mk(L.INTERRUPTED, 'empty_output');
  if (x.truncated) return mk(L.INTERRUPTED, 'token_limit');
  if (x.degenerate) return mk(L.INTERRUPTED, 'degenerate_output');
  if (!/[.!?…"”»)]\s*$/.test(text.slice(-160))) return mk(L.INTERRUPTED, 'cut_tail');
  const flow = x.flow || (x.intent ? 'continue' : 'none');
  if (flow === 'continue') return mk(L.PAUSED, 'author_continue');
  if (flow === 'transition') return mk(L.COMPLETED, 'author_transition');
  if (x.objectiveIncomplete) return mk(L.CONTINUABLE, 'objective_incomplete');
  if (hotActOpen(text)) return mk(L.CONTINUABLE, 'open_act_clean_stop');
  return mk(L.COMPLETED, 'closed');
}
/* Scene kế/chương sau có phải nối tiếp cảnh dở không: chỉ khi tác giả chủ ý dừng (PAUSED) hoặc cảnh dừng sạch giữa hành vi; objective_incomplete chỉ cảnh báo, không ép scene sau "tiếp tục". */
function lifecycleCarriesOver(state, reason) { return state === SCENE_LIFECYCLE.PAUSED || (state === SCENE_LIFECYCLE.CONTINUABLE && reason === 'open_act_clean_stop'); }
function chapterEndsUnfinished(ch) {
  const c = ch || {}, ad = c.adaptiveStats || {};
  return endsMidScene(String(c.text || '')) || hotActOpen(String(c.text || '')) || lifecycleCarriesOver(ad.chapterLifecycle, ad.chapterLifecycleReason);
}
const CONTINUITY_GUARD_RULE = 'GIỮ MẠCH THỜI GIAN/ĐỊA ĐIỂM (continuity guard CÓ ĐIỀU KIỆN, không phải luật tuyệt đối): khi cảnh còn đang diễn ra, mặc định ở lại đúng thời điểm và địa điểm đó, không nhảy giờ hay đổi chỗ làm đứt mạch. Được chuyển khi Outline/Kế hoạch chỉ dẫn, tác giả yêu cầu, cảnh đã làm xong chức năng của nó, hoặc chuyển cảnh là lựa chọn kể chuyện hợp lý và có đoạn nối tự nhiên.';
const UNFINISHED_PREV_SCENE_RULE = 'SCENE TRƯỚC DỪNG GIỮA CẢNH (chủ ý, chưa khép): tiếp tục đúng hành động và ngữ cảnh đó — cùng địa điểm, thời điểm, mức chi tiết; không mở lại sự kiện đã kết thúc, không lặp đoạn trước, không tóm tắt lại, không viết kết/dư âm thay cho scene trước và không tạo kết thúc giả chỉ để hoàn tất lượt viết. Không ép nhân vật phải có biến chuyển mới: được tiếp tục một khoảnh khắc đang diễn ra (đối thoại, nội tâm, quan sát, không khí, im lặng, phản ứng) nếu đó là lựa chọn kể chuyện hợp lý. Khi scene này đã làm xong chức năng thì được sang beat kế hoặc chuyển cảnh; nếu kế hoạch ghi địa điểm khác, nối bằng một câu cầu nối ngắn.';
/* V14.10.4: người dùng ghi ý 'cảnh còn tiếp' trong Outline/Kế hoạch/Mệnh lệnh → không ép cao trào. */
const HOT_CONTINUE_INTENT_RE = /chưa (?:kết thúc|xong|tới cao trào|đến cao trào|cao trào)|(?:nối tiếp|tiếp tục|còn tiếp)[^.\n]{0,40}(?:chương sau|scene sau|cảnh sau|chương kế)|chương sau[^.\n]{0,30}(?:tiếp|nối)|kết giữa cảnh|dừng (?:ở|giữa|lại ở)[^.\n]{0,40}(?:chưa|nối|tiếp)|giai đoạn\s*\d+\s*\/\s*\d+|cảnh (?:này )?(?:kéo dài|còn tiếp)|kéo dài sang/i;
function hotContinueIntent(st) { const x = st || {}; return HOT_CONTINUE_INTENT_RE.test([x.chapterOutline, x.nextChapterHint, x.directive].map(v => String(v || '')).join('\n')); }
const UNFINISHED_SCENE_RULE = 'CHƯƠNG TRƯỚC DỪNG GIỮA CẢNH (đang diễn ra, chưa khép): scene mở đầu tiếp tục đúng khoảnh khắc đó — cùng địa điểm, cùng cường độ, mức chi tiết và nhịp như đoạn trước; KHÔNG tóm tắt lại chương trước, KHÔNG chốt nhanh cho xong trong vài trăm từ, không mở lại sự kiện đã kết thúc, không lặp đoạn trước, không tạo kết thúc giả. Đi tiếp đúng nhịp tự nhiên: chỉ viết cao trào/khép cảnh khi Outline/Kế hoạch ghi rõ hoặc mạch đã tự tới đó; nếu mạch còn dài thì được tiếp tục và dừng ở một nhịp tự nhiên khác. Không ép phải có thay đổi mới ở mỗi chương hay mỗi lượt: được tiếp tục một khoảnh khắc đang diễn ra (đối thoại, nội tâm, quan sát, không khí, im lặng) nếu hợp lý. Khi cảnh đã làm xong chức năng thì được sang beat kế hoặc chuyển cảnh có đoạn nối tự nhiên.';
/* V14.7.53: CẢNH NÓNG BỊ BỎ DỞ. Scene dừng theo checklist beat (và "dừng ở handoff") nên hành vi đang diễn ra (vd. bị bắt bú) bị ngắt/nhảy giờ trước khi tới cao trào + dư âm. */
const HOT_CORE_RE = /cặc|lồn|dương vật|âm đạo|âm vật|hột le|nhũ hoa|bầu vú|núm vú/i;
const HOT_ACT_RE = /liếm|mút|thúc|địt|đụ|nứng|cắm|đâm|dập|rên|ngậm|nuốt|ép sâu|rút ra|đẩy vào/gi;
const HOT_CLIMAX_RE = /xuất (?:tinh|ra|hết|vào)|phun (?:ra|tinh|vào)|tinh (?:trùng|dịch)|bắn (?:ra|vào|đầy)|lên đỉnh|cao trào|cực khoái|vỡ (?:ra|òa|tan)|đỉnh điểm|co thắt|run (?:lên|bần bật|rẩy)|trào ra|dư âm|thở (?:hổn hển|dốc)|gục (?:xuống|hẳn)|tan chảy|nuốt (?:xuống|hết|trọn)|lả (?:đi|người)|rũ (?:xuống|người)/i;
function hotParaIsExplicit(p) { const t = String(p || ''); return HOT_CORE_RE.test(t) || ((t.match(HOT_ACT_RE) || []).length >= 2 && /\b(?:hắn|nàng|ả|cô|anh)\b/i.test(t) && /(?:môi|miệng|ngực|hông|đùi|lưng|cổ họng|da thịt)/i.test(t)); }
function hotActOpen(text) {
  const paras = String(text || '').split(/\n{2,}/); const ex = []; paras.forEach((p, i) => { if (hotParaIsExplicit(p)) ex.push(i); });
  if (ex.length < 3) return false;                                   // không phải cảnh nóng thật sự (hoặc chỉ gợi) → không can thiệp
  return !HOT_CLIMAX_RE.test(paras.slice(ex[0]).join('\n\n'));       // đã có cao trào/dư âm ở đâu đó từ lúc bắt đầu cảnh nóng → coi như đã khép
}
function isHotSceneDef(scene) { const s = scene || {}; return HOT_BEAT_RE.test([s.purpose, s.mustChange].concat(Array.isArray(s.beats) ? s.beats : []).join(' ')); }
/* V14.10.1: giới hạn khối Quy Tắc Nâng Cao đưa vào prompt (trước: 2400 ký tự, mất >90% bộ quy tắc dài). Cắt theo ranh giới dòng, giữ đầu (ưu tiên) + cuối, báo rõ phần bị bỏ. */
const RULES_BLOCK_MAX_CHARS = 7000;
function clipRulesBlock(text, max) {
  text = String(text || ""); max = Math.max(1200, Number(max) || RULES_BLOCK_MAX_CHARS);
  if (text.length <= max) return text;
  const lines = text.split("\n"); const marker = "[… đã lược bớt quy tắc ở giữa để vừa ngân sách prompt …]";
  const headBudget = Math.floor(max * 0.65), tailBudget = max - headBudget - marker.length - 2;
  const head = [], tail = []; let h = 0, t = 0, i = 0, j = lines.length - 1;
  while (i <= j && h + lines[i].length + 1 <= headBudget) { head.push(lines[i]); h += lines[i].length + 1; i++; }
  while (j >= i && t + lines[j].length + 1 <= tailBudget) { tail.unshift(lines[j]); t += lines[j].length + 1; j--; }
  return head.join("\n") + "\n" + marker + "\n" + tail.join("\n");
}
function rulesBlockStatus(text) {
  const n = String(text || "").length;
  return { chars: n, max: RULES_BLOCK_MAX_CHARS, truncated: n > RULES_BLOCK_MAX_CHARS, usedPct: Math.round(Math.min(n, RULES_BLOCK_MAX_CHARS) / n * 100) || 100 };
}
const HOT_SCENE_FINISH_RULE = 'CẢNH NÓNG PHẢI ĐI TRỌN MỘT VÒNG TRONG CHÍNH SCENE NÀY (chỉ áp dụng cho lượt PHỤC HỒI cảnh bị cắt): tiếp diễn → leo thang → cao trào → dư âm NGẮN ngay tại chỗ (có thể chỉ một–hai câu, một chi tiết, hoặc cắt ở hệ quả đẩy truyện đi tiếp; không cần chăm sóc/trò chuyện sau cảnh). Nếu có biến cố chen ngang (bước chân, điện thoại, người đi ngang) thì viết phản ứng TẠI CHỖ (nín thở, khựng lại), khi nguy cơ qua đi thì viết tiếp hành vi đang dở. Không tóm tắt cho xong. GIỮ MẠCH THỜI GIAN/ĐỊA ĐIỂM (continuity guard CÓ ĐIỀU KIỆN, không phải luật tuyệt đối): khi cảnh còn đang diễn ra, mặc định ở lại đúng thời điểm và địa điểm đó, không nhảy giờ hay đổi chỗ làm đứt mạch. Được chuyển khi Outline/Kế hoạch chỉ dẫn, tác giả yêu cầu, cảnh đã làm xong chức năng của nó, hoặc chuyển cảnh là lựa chọn kể chuyện hợp lý và có đoạn nối tự nhiên.';
const HOT_SCENE_COMPLETION_RULE = 'CẢNH NÓNG VIẾT THEO NHỊP TỰ NHIÊN, KHÔNG ÉP KHÉP TRỌN: viết hành vi đang diễn ra đúng tốc độ của nó (tiếp diễn → leo thang), không vội lao tới cao trào cho xong. Cách kết cảnh, theo thứ tự ưu tiên: (1) Outline/Kế hoạch/Mệnh lệnh nói cảnh này CÒN TIẾP (chưa kết thúc, nối tiếp ở scene/chương sau, giai đoạn x/y, dừng ở…) → dừng ở một nhịp tự nhiên, KHÔNG viết cao trào, KHÔNG viết dư âm hay lời chốt; (2) Outline/Kế hoạch ghi rõ cao trào/kết thúc → viết tới cao trào rồi dư âm NGẮN ngay tại chỗ (một–hai câu hoặc một chi tiết; không cần chăm sóc/trò chuyện sau cảnh); (3) không ghi gì → tự quyết theo mạch: nếu hành vi đã tới cao trào thì khép bằng dư âm NGẮN; nếu chưa thì được dừng giữa chừng. Khi dừng giữa chừng, dừng ở MỘT khoảnh khắc cụ thể đang diễn ra (một hành động, một lời, một cảm giác), KHÔNG câu tổng kết, KHÔNG tạo kết thúc giả chỉ để hoàn tất lượt viết. Được tiếp tục một khoảnh khắc đang diễn ra nếu đó là lựa chọn kể chuyện hợp lý: không bắt buộc mỗi lượt phải có thay đổi hành động, cảm xúc, tư thế hay tình tiết mới; chỉ cần không lặp máy móc đoạn trước. Nếu có biến cố chen ngang (bước chân, điện thoại, người đi ngang) thì viết phản ứng TẠI CHỖ (nín thở, khựng lại). Không tóm tắt cho xong. GIỮ MẠCH THỜI GIAN/ĐỊA ĐIỂM (continuity guard CÓ ĐIỀU KIỆN, không phải luật tuyệt đối): khi cảnh còn đang diễn ra, mặc định ở lại đúng thời điểm và địa điểm đó, không nhảy giờ hay đổi chỗ làm đứt mạch. Được chuyển khi Outline/Kế hoạch chỉ dẫn, tác giả yêu cầu, cảnh đã làm xong chức năng của nó, hoặc chuyển cảnh là lựa chọn kể chuyện hợp lý và có đoạn nối tự nhiên.';
/* V14.7.54: scene SỤP GIỮA CHỪNG rồi bị cắt còn ~1/3 → các beat nửa sau (cao trào, dư âm, điểm gãy, nhiệm vụ mới) mất hẳn và vá cục bộ không chèn nổi. Viết tiếp đúng phần còn thiếu bằng MỘT lượt (model chính, nhiệt thấp). */
function buildSalvageContinuePrompt(o) {
  const sc = o.scene || {}, beats = [String(sc.mustChange || '')].concat(Array.isArray(sc.beats) ? sc.beats : []).map(x => String(x).replace(/\s+/g, ' ').trim().slice(0, 220)).filter(Boolean);
  const hot = isHotSceneDef(sc);
  return ['SCENE BỊ CẮT GIỮA CHỪNG VÌ LỖI SINH VĂN — viết tiếp PHẦN CÒN LẠI (khoảng ' + o.remaining + ' từ) nối NGAY sau câu cuối của đoạn dưới, cùng địa điểm, cùng thời điểm, cùng giọng văn.',
    beats.length ? 'CÁC MỤC CỦA SCENE (đối chiếu với đoạn đã có; chỉ viết những mục CHƯA được thể hiện, theo đúng thứ tự):\n- ' + beats.join('\n- ') : '',
    hot ? HOT_SCENE_COMPLETION_RULE : '',
    sc.handoff ? 'Kết scene theo handoff: ' + String(sc.handoff).slice(0, 240) : '',
    'Câu độ dài vừa phải, có đủ dấu câu, đoạn 2–4 câu, KHÔNG lan man, KHÔNG nói với người đọc, KHÔNG ghi chú, KHÔNG lặp lại đoạn đã có, KHÔNG kể scene sau, KHÔNG kết chương.',
    'ĐOẠN CUỐI HIỆN CÓ:\n' + String(o.text || '').slice(-2200), 'PHẦN TIẾP THEO (chỉ văn xuôi):'].filter(Boolean).join('\n\n');
}
/* V14.8.4 SCENE CONTINUATION — viết tiếp ĐÚNG scene đang thiếu từ/thiếu sự kiện (thay cho bù cuối chương).
   Đầu vào: kế hoạch scene, văn bản hiện có, đoạn kết hiện tại, sự kiện đã xảy ra, sự kiện còn thiếu, scene trước/sau, số từ còn lại.
   Chỉ được khép scene khi các sự kiện bắt buộc đã xong; không lặp, không thêm tình tiết mới, không kể scene sau, không kéo dài sau đoạn kết. */
function buildSceneContinuationPrompt(o) {
  o = o || {}; const sc = o.scene || {}, clip = (x, n) => String(x || '').replace(/\s+/g, ' ').trim().slice(0, n);
  const beats = [sc.mustChange].concat(Array.isArray(sc.beats) ? sc.beats : []).map(x => clip(x, 220)).filter(Boolean);
  const missing = (Array.isArray(o.missingBeats) ? o.missingBeats : []).map(x => clip(x, 240)).filter(Boolean);
  const events = (Array.isArray(o.eventsSoFar) ? o.eventsSoFar : []).map(x => clip(x, 160)).filter(Boolean).slice(-6);
  const hot = isHotSceneDef(sc), remaining = Math.max(150, Math.round(Number(o.remaining) || 400));
  const truncNote = o.truncated ? 'LƯU Ý: đoạn HIỆN CÓ bị CẮT giữa chừng (hết giới hạn đầu ra). Nếu câu cuối còn dở thì HOÀN TẤT câu đó trước, rồi tiếp tục đúng mạch; không nhắc lại đoạn đã có.' : '';
  return ['VIẾT TIẾP ĐÚNG SCENE ĐANG DỞ — thêm khoảng ' + remaining + ' từ, nối NGAY sau câu cuối của đoạn "HIỆN CÓ", cùng địa điểm, cùng thời điểm, cùng giọng văn. Đây là cùng MỘT scene, không phải scene mới.',
    sc.id ? 'SCENE: ' + clip(sc.id + ' — ' + (sc.purpose || ''), 260) : '',
    sc.location || sc.time ? 'Bối cảnh: ' + clip((sc.location || '') + (sc.time ? ' · ' + sc.time : ''), 200) : '',
    beats.length ? 'CÁC MỤC CỦA SCENE (theo thứ tự):\n- ' + beats.join('\n- ') : '',
    missing.length ? 'SỰ KIỆN BẮT BUỘC CÒN THIẾU (phải được thể hiện bằng hành động/đối thoại cụ thể trong phần viết tiếp, theo đúng thứ tự):\n- ' + missing.join('\n- ') : 'Các sự kiện bắt buộc đã đủ: mở rộng bằng chi tiết hành động, đối thoại, giác quan và nội tâm CỦA CHÍNH các sự kiện đã có; KHÔNG thêm tình tiết mới.',
    events.length ? 'ĐÃ XẢY RA TRƯỚC SCENE NÀY (không kể lại):\n- ' + events.join('\n- ') : '',
    o.prevTail ? 'Cuối scene trước (chỉ để nối mạch, không lặp): ' + clip(o.prevTail, 300) : '',
    o.nextScene ? 'Scene kế tiếp (KHÔNG viết trước, không dẫn nhân vật sang đó): ' + clip((o.nextScene.id || '') + ' ' + (o.nextScene.purpose || '') + ' @ ' + (o.nextScene.location || ''), 260) : '',
    NAMING_RULE,
    truncNote,
    hot ? HOT_SCENE_COMPLETION_RULE : '',
    componentsBlockForScene(o, sc, 'continue'),   // V14.9.9 (C-1): Component cũng áp dụng khi viết tiếp (chỉ khi caller truyền state)
    sc.handoff ? 'Chỉ khi mọi sự kiện bắt buộc đã xong mới khép scene theo handoff: ' + clip(sc.handoff, 240) : '',
    'QUY TẮC: không lặp lại đoạn đã có; không thêm nhân vật/tuyến/địa điểm mới; không tóm tắt; không kết chương; không viết gì SAU đoạn kết scene; không ghi chú, không nói với người đọc; tiếng Việt có dấu, đoạn 2–4 câu.',
    'HIỆN CÓ (' + (Number(o.currentWords) || 0) + ' từ), ĐOẠN CUỐI:\n' + String(o.text || '').slice(-2200), 'PHẦN VIẾT TIẾP (chỉ văn xuôi):'].filter(Boolean).join('\n\n');
}
function buildHotFinishPrompt(o) {
  const tail = String(o.text || '').slice(-2200), cast = Array.isArray(o.scene && o.scene.characters) ? o.scene.characters.join(', ') : '';
  return ['CẢNH NÓNG ĐANG DỞ — chỉ viết PHẦN TIẾP THEO (300–600 từ) nối NGAY sau câu cuối của đoạn dưới, cùng địa điểm, cùng thời điểm, cùng nhịp và mức chi tiết giác quan.',
    cast ? 'Nhân vật tại cảnh: ' + cast + '.' : '', HOT_SCENE_FINISH_RULE,
    componentsBlockForScene(o, o.scene, 'continue'),   // V14.9.9 (C-1)
    'Hành vi đang dở phải đi tiếp tới cao trào và dư âm. Kết ở dư âm (hơi thở, run rẩy, im lặng…), KHÔNG kết chương, KHÔNG kể scene sau, KHÔNG lặp lại đoạn đã có, tiếng Việt có dấu, câu độ dài vừa phải, không ghi chú ngoài văn xuôi.',
    'ĐOẠN CUỐI HIỆN CÓ:\n' + tail, 'PHẦN TIẾP THEO (chỉ văn xuôi):'].filter(Boolean).join('\n\n');
}
function paraHasDrift(p) { return splitSentencesKeep(p).some(sn => isSparseLongSentence(sn) || DRIFT_CHATTER_RE.test(sn)); }
function salvageBeforeDegeneration(raw) {
  const DIA = /[àáảãạăắằẳẵặâấầẩẫậèéẻẽẹêếềểễệìíỉĩịòóỏõọôốồổỗộơớờởỡợùúủũụưứừửữựỳýỷỹỵđ]/i;
  const paras = String(raw || '').split(/\n+/).map(x => x.trim()).filter(Boolean), keep = [];
  const seen = new Set(); let noEndRun = 0;
  for (const p of paras) {
    const w = p.split(/\s+/);
    let run = 1, runMax = 1; for (let i = 1; i < w.length; i++) { if (w[i].toLowerCase() === w[i - 1].toLowerCase() && /\p{L}/u.test(w[i])) { run++; runMax = Math.max(runMax, run); } else run = 1; }
    const longW = w.filter(x => x.replace(/[^\p{L}]/gu, '').length >= 28).length;
    const g = new Map(); let rep = 0; for (let i = 0; i + 3 <= w.length; i++) { const k = w.slice(i, i + 3).join(' ').toLowerCase(); const n = (g.get(k) || 0) + 1; g.set(k, n); if (n >= 3) rep++; }
    const noDia = w.length >= 15 && !DIA.test(p);
    const dup = p.length >= 80 && seen.has(p.toLowerCase());
    const noteOrGlue = isAssistantNotePara(p) || isPlanningLeakPara(p) || w.some(hasGluedLatin) || paraHasDrift(p);   // V14.7.49/50: cả câu lê thê/giọng bản tin
    const dlg = isDialoguePara(p);   // V14.10.2: thoại được lặp từ/lặp cụm có chủ đích ("Không... không... không...") — ngưỡng cao hơn
    if (runMax >= (dlg ? 8 : 4) || longW >= 1 || rep >= (dlg ? 5 : 2) || noDia || dup || noteOrGlue) break;
    if (noEndPara(p)) { noEndRun++; if (noEndRun >= 3) { keep.pop(); keep.pop(); break; } } else noEndRun = 0;   // V14.7.57
    seen.add(p.toLowerCase()); keep.push(p);
  }
  return keep.join('\n\n');
}
function degenerationCheck(text) {
  const t = String(text || ''), reasons = [], words = t.split(/\s+/).filter(Boolean);
  if (words.length < 30) return { bad: false, reasons };
  const g = new Map();
  for (let i = 0; i + 4 <= words.length; i++) { const k = words.slice(i, i + 4).join(' ').toLowerCase(); g.set(k, (g.get(k) || 0) + 1); }
  let wk = '', wn = 0; g.forEach((n, k) => { if (n > wn) { wn = n; wk = k; } });
  if (wn >= 9) reasons.push('cụm "' + wk.slice(0, 40) + '" lặp ' + wn + ' lần');
  const lines = t.split('\n').map(x => x.trim()).filter(Boolean); let run = 1, runMax = 1;
  for (let i = 1; i < lines.length; i++) { if (lines[i] === lines[i - 1] && lines[i].length < 40) { run++; runMax = Math.max(runMax, run); } else run = 1; }
  if (runMax >= 4) reasons.push('một dòng ngắn lặp liên tiếp ' + runMax + ' lần');
  let single = 0, singleMax = 0;
  words.forEach(w => { if (/^\p{L}$/u.test(w)) { single++; singleMax = Math.max(singleMax, single); } else single = 0; });
  if (singleMax >= 6) reasons.push('chữ bị vỡ thành mảnh 1 ký tự');
  const longW = words.filter(w => w.replace(/[^\p{L}]/gu, '').length >= 28).length;
  if (longW >= 2) reasons.push('chữ bị dính liền (' + longW + ' chuỗi quá dài)');
  const DIA = /[àáảãạăắằẳẵặâấầẩẫậèéẻẽẹêếềểễệìíỉĩịòóỏõọôốồổỗộơớờởỡợùúủũụưứừửữựỳýỷỹỵđ]/i; let noDia = 0;
  lines.forEach(l => { if (l.split(/\s+/).length >= 15 && !DIA.test(l)) noDia++; });
  if (noDia >= 2) reasons.push(noDia + ' đoạn viết không dấu');
  if (/(^|\n)\s*(?:Viết lại (?:gọn|lần cuối|từ đầu)|Bản viết gọn|Viêt laji)/i.test(t)) reasons.push('model tự lẩm bẩm "viết lại"');
  // V14.7.40: model tự nói chuyện/đánh dấu bản thảo giữa văn xuôi (GLM): "Xin lỗi! Tôi bị lỗi", "Final rewrite", "BẢN CUỐI", "á đúng vậy đó".
  if (/(?:^|\n)\s*(?:\*\*)?\s*(?:final (?:rewrite|version|draft)|BẢN CUỐI(?: CÙNG)?|BẢN VIẾT LẠI|rewrite|draft \d)\b/i.test(t) || /(?:^|\n)\s*Xin lỗi[!,.]?[^\n]{0,40}\b(?:tôi|mình)\b[^\n]{0,40}(?:lỗi|nhầm|viết lại)/i.test(t)) reasons.push('model chèn lời thoại/đánh dấu bản thảo vào truyện');
  // V14.7.41: đoạn văn dài lặp nguyên văn (lỗi chương mẫu ch17).
  const pc = new Map(); lines.forEach(l => { if (l.length >= 80) { const k = l.toLowerCase(); pc.set(k, (pc.get(k) || 0) + 1); } });
  let dupP = 0; pc.forEach(n => { if (n >= 2) dupP += n - 1; });
  if (dupP >= 2) reasons.push(dupP + ' đoạn văn dài bị lặp nguyên văn');
  { const rd = countRunOnDrift(t); // V14.7.46
    if (rd.chatter >= 1) reasons.push('văn lạc sang giọng bản tin/quảng cáo (' + rd.chatter + ' chỗ)');
    if (rd.sparse >= 2) reasons.push(rd.sparse + ' câu dài lê thê gần như không dấu câu (model lan man)'); }
  if (unpunctRunMax(lines) >= 3) reasons.push('nhiều đoạn liên tiếp không có dấu câu cuối (model bắt đầu sụp)');   // V14.7.57
  if (planningLeakIndex(t) >= 0) reasons.push('model rò kế hoạch/lời tự nhắc viết cảnh vào văn ("Viết cảnh S…", "Hmm —", "Giải pháp:")');   // V14.7.55
  { const notes = t.split(/\n+/).filter(isAssistantNotePara).length; if (notes) reasons.push('model chèn ghi chú kỹ thuật/lời trợ lý vào giữa văn (' + notes + ' đoạn)');   // V14.7.49
    const glued = words.filter(hasGluedLatin).length; if (glued) reasons.push('chữ Latin dính liền lẫn trong câu Việt (' + glued + ' chỗ)'); }
  const FILLER = (t.match(/(?:^|[\s"“])(?:á đúng|ờ nhỉ|ừ nhỉ|đúng vậy đó|ok luôn|oke|nhỉ nhỉ)(?=[\s,.!?"”]|$)/gi) || []).length;
  if (FILLER >= 4) reasons.push('văn lẫn lời chat (' + FILLER + ' chỗ)');
  return { bad: reasons.length > 0, reasons };
}
function stripForeign(text) {
  text = stripThinkingOutput(text); // V12.21
  if (!text) return text;
  return cleanModelArtifacts(sanitizeChapterText(text));   // V14.7.39
}
// V12.32.6c: bước làm sạch thuần (không có stripThinkingOutput) — dùng cho nút Chuẩn hóa trên chương đã lưu.
/* V14.3.5: model (đặc biệt model gốc Trung) rò chữ pinyin "de" (的/得/地) vào văn xuôi: "Sự kiêu hãnh cuối cùng de một tiểu thư". Trước đây không bị bắt vì mọi từ < 4 chữ cái bị bỏ qua.
   Tự sửa CHỈ ca chắc chắn (de + từ xác định/đại từ/tên riêng = sở hữu -> "của"); ca còn lại (de + động/tính từ) để findStrayWords báo cho bước sửa bằng AI. */
function fixPinyinDe(text) {
  const t = String(text || ""); if (!t || t.indexOf("de") < 0) return t;
  const DET = "(?:một|những|các|mọi|mình|nàng|hắn|cô|anh|chị|tên|kẻ|người|chính|nó|họ|tầng|căn|tòa|chiếc|cái|bản|toàn|từng|trứng|vòng|chủ)";
  const re = new RegExp("(?<![\\p{L}\\p{N}])de(?=[ \\t]+(?:" + DET + "(?![\\p{L}\\p{N}])|\\p{Lu}))", "gu");
  return t.replace(re, (m, off) => {
    const after = t.slice(off + 2).replace(/^[ \t]+/, ""), before = t.slice(0, off);
    if (/^\p{Lu}/u.test(after) && /(?:^|[ \t])\p{Lu}[\p{L}]*[ \t]+$/u.test(before) && /^[A-Za-z]/.test(after) && /[A-Za-z]$/.test(before.trim())) return m; // "Charles de Gaulle": tên nước ngoài, giữ nguyên
    return "của";
  });
}
function sanitizeChapterText(text) {
  // V12.10: dọn chữ Hán/Nhật/Hàn/Cyrillic/Thái/Ả Rập/Hindi còn sót (kể cả khi dưới ngưỡng viết lại).
  if (!text) return text;
  text = removeEnglishLeaks(text);   // V12.23
  let t = String(text)
    .replace(/，/g, ", ").replace(/。/g, ". ").replace(/！/g, "! ").replace(/？/g, "? ").replace(/：/g, ": ").replace(/、/g, ", ").replace(/；/g, "; ").replace(/（/g, " (").replace(/）/g, ") ").replace(/\u2014{2,}|—\s*—/g, " — ")
    .replace(/[\u3400-\u4DBF\u4E00-\u9FFF\u3040-\u30FF\uAC00-\uD7AF\u0400-\u04FF\u0E00-\u0E7F\u0600-\u06FF\u0900-\u097F]+/g, "");
  t = stripJunkSymbols(t);
  t = fixPinyinDe(t);
  t = cleanProseArtifacts(t);
  return t.replace(/[ \t]{2,}/g, " ").replace(/ +([,.!?;:])/g, "$1").replace(/\( *\)|“ *”|" *"/g, "");
}
// Xóa hẳn các từ lạ (khớp nguyên từ, phân biệt hoa/thường) khỏi văn bản rồi dọn khoảng trắng/dấu câu.
function removeStrayWords(text, words) {
  let t = String(text || "");
  (words || []).forEach(w => {
    const esc = String(w).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (!esc) return;
    t = t.replace(new RegExp("(?<![\\p{L}\\p{N}])" + esc + "(?![\\p{L}\\p{N}])", "gu"), "");
  });
  return t.replace(/[ \t]{2,}/g, " ").replace(/ +([,.!?;:…])/g, "$1").replace(/([,;:]) *([.!?…])/g, "$2").replace(/\( *\)|“ *”|" *"/g, "").replace(/[ \t]+\n/g, "\n");
}
/* V12.32.6b: làm sạch "tạp chất" thường gặp trong output model để chương là văn xuôi thuần tiếng Việt:
   Unicode NFC, Ð→Đ, markdown/HTML, emoji, ghi chú meta của AI, nhãn "(tiếng Anh)", lặp từ/ký tự/dấu câu bất thường. */
function cleanProseArtifacts(text) {
  let t = String(text || "");
  if (!t) return t;
  t = t.normalize("NFC").replace(/Ð/g, "Đ").replace(/ð/g, "đ");
  // HTML / markdown (giữ chữ, bỏ ký hiệu). Không đụng dấu gạch đầu dòng thoại (— – -).
  t = t.replace(/<br\s*\/?>/gi, "\n").replace(/<\/?(?:p|div|span|b|i|u|em|strong|center|h[1-6])\b[^>]*>/gi, "");
  t = t.replace(/`{1,3}/g, "").replace(/^[ \t]*#{1,6}[ \t]+/gm, "").replace(/^[ \t]*>[ \t]?/gm, "");
  t = t.replace(/\*\*([^*\n]+)\*\*/g, "$1").replace(/(?<![\p{L}\p{N}*])\*([^*\n]+)\*(?![\p{L}\p{N}*])/gu, "$1").replace(/(?<![\p{L}\p{N}_])_([^_\n]+)_(?![\p{L}\p{N}_])/gu, "$1");
  t = t.replace(/\*{2,}/g, "");
  // Biến mẫu/ngoặc nhọn model để rò ("{phương án tài chính}") -> giữ chữ bên trong, bỏ ngoặc.
  t = t.replace(/\{\{?\s*([^{}\n]{1,120}?)\s*\}?\}/g, "$1");
  // Emoji / ký hiệu hình ảnh (văn xuôi thuần).
  t = t.replace(/[\p{Extended_Pictographic}\uFE0F\u20E3]/gu, "");
  // Nhãn ngôn ngữ do model rò rỉ: đoạn có >=2 nhãn bị bỏ cả đoạn; 1 nhãn thì bỏ nhãn.
  t = t.split("\n").filter(l => (l.match(/\((?:bằng\s+)?tiếng\s+(?:Việt|Anh|Trung|Nhật|Hàn|Pháp|Nga)\)/gi) || []).length < 2).join("\n")
       .replace(/\s*\((?:bằng\s+)?tiếng\s+(?:Việt|Anh|Trung|Nhật|Hàn|Pháp|Nga)\)/gi, "");
  // Dòng meta của AI (không phải lời thoại: không bắt đầu bằng nháy/gạch thoại).
  t = t.split("\n").filter(l => !/^\s*[\[(]?\s*(?:ghi chú|lưu ý|chú thích|note|word count|số từ|tổng số từ|hết chương|còn tiếp|to be continued|end of chapter)(?![\p{L}])[^\n]{0,160}$/iu.test(l)).join("\n");
  // Dấu câu bất thường.
  t = t.replace(/\.{4,}/g, "…").replace(/…{2,}/g, "…").replace(/([!?]){4,}/g, "$1$1$1").replace(/([,;:]){2,}/g, "$1").replace(/(?<=[\p{L}\p{N}”"’)]) ?\.{2}(?!\.)/gu, ".");
  // Lặp ký tự/từ bất thường (thoái hóa của model).
  t = t.replace(/(\p{L})\1{6,}/gu, "$1$1$1$1$1$1");
  t = t.replace(/\b([\p{L}]+)(?:[ \t]+\1\b){5,}/giu, "$1 $1 $1");
  // Dòng/đoạn lặp liền kề.
  const lines = t.split("\n"), out = [];
  for (const l of lines) { if (l.trim() && out.length && out[out.length - 1].trim() === l.trim() && l.trim().length > 12) continue; out.push(l); }
  return out.join("\n");
}

/* V12.32.6: model nhỏ đôi khi xả ký tự rác (chữ thuộc bảng chữ cái lạ như ᒞ, tổ hợp "/…/", ",/", dòng chỉ có ký hiệu).
   stripForeign trước đây chỉ bỏ Hán/Nhật/Hàn/Cyrillic/Thái/Ả Rập/Hindi nên các ký tự này lọt vào truyện và còn bị tách thành đoạn riêng. */
function stripJunkSymbols(text) {
  let t = String(text || "");
  // 1) Chữ cái không phải Latin (Canadian syllabics, Hy Lạp, Do Thái, Armenia, Georgia, Ethiopia, Cherokee...).
  t = t.replace(/(?![\p{Script=Latin}])\p{L}+/gu, "");
  // 2) Các ký tự điều khiển/ẩn lạ (giữ \n và \t).
  t = t.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060-\u2064\uFEFF\uFFFC\uFFFD]/g, "");
  // 3) Mảnh rác: token (tách bằng khoảng trắng) không có chữ/số nhưng chứa / \ | ^ ~ < > = _ (vd: "/…/", ",/", "\\|").
  t = t.replace(/(^|[ \t])[^\s\p{L}\p{N}]*[\/\\|^~<>=_][^\s\p{L}\p{N}]*(?=[ \t]|$)/gmu, "$1");
  // 4) Dòng không có chữ/số (trừ dòng ngăn cảnh như ---, ***, * * *, —, …).
  t = t.split("\n").filter(l => !l.trim() || (/[\p{L}\p{N}]/u.test(l) && !/^\s*\p{L}\s*$/u.test(l)) || /^[\s\-–—*_=~•·#…]+$/.test(l)).join("\n"); // bỏ cả dòng chỉ còn đúng 1 chữ cái lẻ (tàn dư sau khi lọc rác)
  return t;
}

function detectNonVietnamese(text) {
  if (!text) return false;
  const foreign = (String(text).match(/[\u3400-\u4DBF\u4E00-\u9FFF\u3040-\u30FF\uAC00-\uD7AF\u0400-\u04FF\u0E00-\u0E7F\u0600-\u06FF\u0900-\u097F]/g) || []).length;
  const total = String(text).replace(/\s/g, "").length || 1;
  return (foreign / total) > 0.005;
}

function normalizeChapterMatureFocus(v) {
  const x = String(v || "none").toLowerCase();
  return x === "primary" || x === "secondary" ? x : "none";
}

const NSFW_KEYWORDS = [
  "cảnh nóng", "cảnh sex", "cảnh 18", "cảnh 18+", "làm tình", "ân ái", "giao hợp", "sex", "sexx", "sexy", "nsfw", "erotic", "erotica", "porn", "âu yếm", "vuốt ve", "mơn trớn", "ve vuốt", "hôn sâu", "hôn môi", "hôn cổ", "cởi đồ", "cởi áo", "cởi quần", "không mặc", "khỏa thân", "trần truồng", "nude", "sờ soạng", "sờ ngực", "sờ mông", "nắn bóp", "liếm", "thổi kèn", "dương vật", "âm đạo", "âm hộ", "núm vú", "háng", "cặc", "lồn", "thúc mạnh", "xuất tinh", "orgasm", "cao trào", "khoái cảm", "doggy", "missionary", "cowgirl", "oral", "blowjob", "handjob", "viết nóng", "viết 18", "tăng nhiệt", "nóng hơn", "cảnh ân ái", "đêm tân hôn", "mất trinh", "đoạt mất", "chiếm đoạt cơ thể", "ham muốn", "dục vọng", "nứng", "rên rỉ", "rên la", "rên ưỡn", "quan hệ tình dục", "quan hệ xác thịt", "bóp mông",
  /* V14.7.14b: từ khóa thường gặp trong Outline 18+ mà danh sách cũ bỏ sót (phá trinh, bú, edging, trứng rung...) nên cảnh không được nhận là cảnh nóng. */
  "phá trinh", "nước dâm", "dâm thủy", "thủ dâm", "dâm đãng", "bú cu", "bú liếm", "bú mút", "bắt bú", "bú", "mút", "ngón tay và miệng", "kích thích", "đâm chậm", "đâm sâu", "đâm sầm", "cương cứng", "tinh dịch", "tinh trùng", "vú", "ngực trần", "địt", "chịch", "đụ", "buồi", "edging", "dirty talk", "trứng rung", "butt plug", "bị đâm", "quan hệ trên", "quan hệ đứng", "quan hệ ngay"
];

const _NSFW_RE = new RegExp("(?<![\\p{L}\\p{N}])(?:" + NSFW_KEYWORDS.map(k => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|") + ")(?![\\p{L}\\p{N}])", "iu");

/* V14.7.14b: chương trước dừng GIỮA cảnh nóng (có từ khóa 18+ ở đuôi nhưng chưa có dấu hiệu cao trào/kết cảnh) thì chương sau phải viết tiếp NGAY cảnh đó. */
function unfinishedHotSceneNote(prevEnding) {
  const tail = String(prevEnding || '').slice(-1200);
  if (!tail || !textHasNsfwKeyword(tail)) return '';
  const done = /(cao trào|đạt đỉnh|lên đỉnh|xuất (?:tinh|ra)|bắn (?:vào|ra|tinh)|tinh dịch|run lên bần bật|co giật|ngất đi|thở dốc|mệt lả|nằm thở|buông (?:thõng|lỏng)|rút ra|đổ gục|sau khi (?:xong|kết thúc)|kết thúc cuộc|xong việc|mặc lại|chỉnh lại (?:váy|áo|quần))/i.test(tail);
  if (done) return '';
  return '\nLƯU Ý LIÊN TỤC: đoạn kết chương trước đang ở GIỮA cảnh nóng, chưa tới cao trào/kết cảnh. Cảnh mở đầu chương này PHẢI viết tiếp NGAY từ đúng khoảnh khắc, tư thế và nhịp đó (không nhảy sang thời điểm/địa điểm khác, không tóm tắt phần dở), tiếp tục tả từng hành động, đưa cảnh tới cao trào và hậu cảnh ngắn rồi mới sang các beat Outline tiếp theo.';
}
function textHasNsfwKeyword(text) {
  if (!text) return false;
  return _NSFW_RE.test(String(text).normalize("NFC"));
}

/* V14.10.0 (P0-5): BẢO VỆ DỮ LIỆU TRUYỆN — hàm thuần, dùng chung client/worker/test.
   validateStoryImport: kiểm tra schema file nhập TRƯỚC khi ghi (không sửa dữ liệu, chỉ báo lỗi/cảnh báo).
   snapshotReason: khi nào phải chụp bản lưu trước khi ghi đè (chương giảm, rỗng hóa, nâng schema) để có thể hoàn tác.
   migrateWithBackup: chạy migration trên BẢN SAO; trả về backup nguyên vẹn để rollback; migration ném lỗi ⇒ dữ liệu gốc không đổi. */
const STORY_SCHEMA_MAX = 13;
function validateStoryImport(obj) {
  const fatal = [], warnings = [], stats = { chapters: 0, chaptersWithText: 0 };
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return { ok: false, fatal: ["Tệp không phải đối tượng truyện."], warnings, stats };
  const flat = Array.isArray(obj.chapters) ? obj.chapters : (obj.ChapterData && Array.isArray(obj.ChapterData.chapters) ? obj.ChapterData.chapters : null);
  if (obj.chapters !== undefined && !Array.isArray(obj.chapters) && !(obj.ChapterData && Array.isArray(obj.ChapterData.chapters))) fatal.push("Trường chapters phải là mảng.");
  if (!flat && !(obj.StoryMetaData || obj.ChapterData)) warnings.push("Không có trường chapters — sẽ nhập thành truyện chưa có chương.");
  (flat || []).forEach((c, i) => {
    stats.chapters++;
    if (!c || typeof c !== "object") { fatal.push("Chương #" + (i + 1) + " không phải đối tượng."); return; }
    if (c.text !== undefined && typeof c.text !== "string") fatal.push("Chương #" + (i + 1) + ": text không phải chuỗi.");
    else if (typeof c.text === "string" && c.text.trim()) stats.chaptersWithText++;
    else warnings.push("Chương #" + (i + 1) + " không có nội dung.");
  });
  for (const k of ["characters", "arcs", "threads", "locations", "items", "timeline", "foreshadowing", "knowledgeLedger"]) if (obj[k] !== undefined && obj[k] !== null && !Array.isArray(obj[k])) fatal.push("Trường " + k + " phải là mảng.");
  const sv = Number(obj.schemaVersion); if (Number.isFinite(sv) && sv > STORY_SCHEMA_MAX) warnings.push("Tệp có schemaVersion " + sv + " mới hơn ứng dụng (" + STORY_SCHEMA_MAX + ") — có thể thiếu/mất trường lạ khi nhập.");
  if (stats.chapters > 0 && stats.chaptersWithText === 0) warnings.push("Mọi chương đều rỗng — kiểm tra lại tệp trước khi dùng.");
  return { ok: fatal.length === 0, fatal, warnings, stats };
}
function snapshotReason(prev, next) {
  const n = (s) => (s && Array.isArray(s.chapters)) ? s.chapters.length : 0, w = (s) => ((s && s.chapters) || []).reduce((a, c) => a + (c && typeof c.text === "string" ? c.text.length : 0), 0);
  if (!prev || n(prev) === 0) return "";
  if (n(next) === 0) return "rỗng hóa danh sách chương";
  if (n(next) < n(prev)) return "số chương giảm " + n(prev) + "→" + n(next);
  if (w(next) < w(prev) * 0.5) return "tổng nội dung giảm quá nửa";
  if (Number(next && next.schemaVersion) > Number(prev && prev.schemaVersion)) return "nâng schema " + prev.schemaVersion + "→" + next.schemaVersion;
  return "";
}
function migrateWithBackup(data, migrateFn) {
  const backup = JSON.parse(JSON.stringify(data == null ? null : data)); let result = null, error = "";
  try { result = migrateFn(JSON.parse(JSON.stringify(data))); } catch (e) { error = String((e && e.message) || e); }
  const lost = result && Array.isArray(data && data.chapters) && (!Array.isArray(result.chapters) || result.chapters.length < data.chapters.length);
  if (error || !result || lost) return { ok: false, data: backup, backup, error: error || (lost ? "migration làm mất chương — hủy, giữ nguyên dữ liệu gốc" : "migration không trả dữ liệu") };
  return { ok: true, data: result, backup, error: "" };
}

/* V14.10.0 (P2-2): truy ngược Memory về chương nguồn + kiểm tra thứ tự thời gian của timeline. Hàm thuần, không sửa dữ liệu. */
/* V14.10.0 (P2-2): nguồn gốc của mỗi mục Memory — chương nguồn + câu trích NGUYÊN VĂN đã đối chiếu với văn bản; certainty="confirmed" (mục chỉ suy luận/không có trích dẫn khớp đã bị loại từ trước nên không vào sổ). */
function memorySource(chapter, evidence) { return { chapter: Number(chapter) || 0, evidence: String(evidence || "").replace(/\s+/g, " ").trim().slice(0, 200), certainty: "confirmed", verifiedBy: "literal-quote" }; }
function traceMemoryItem(st, id) {
  for (const [kind, arr] of [["timeline", st && st.timeline], ["foreshadowing", st && st.foreshadowing], ["knowledge", st && st.knowledgeLedger]]) {
    const it = (arr || []).find(x => x && x.id === id); if (!it) continue;
    const src = it.source || null, ch = src ? src.chapter : (it.chapter != null ? it.chapter : (it.plantedChapter != null ? it.plantedChapter : it.firstChapter));
    return { kind, id, chapter: ch == null ? null : Number(ch), evidence: src ? src.evidence : "", certainty: src ? src.certainty : "legacy-unverified", history: it.history || [] };
  }
  return null;
}
function checkTimelineOrder(timeline) {
  const issues = []; let maxCh = -Infinity, maxId = "";
  (timeline || []).forEach((e, i) => { const ch = Number(e && e.chapter); if (!Number.isFinite(ch)) { issues.push({ index: i, id: e && e.id, issue: "thiếu số chương" }); return; } if (ch < maxCh) issues.push({ index: i, id: e.id, issue: "sự kiện chương " + ch + " xuất hiện sau sự kiện chương " + maxCh + " (" + maxId + ") — sai thứ tự" }); else { maxCh = ch; maxId = e.id; } });
  return issues;
}

/* V14.10.0 (P2-4): trạng thái job/chương hiển thị cho người dùng — KHÔNG có một nhãn COMPLETE chung. Hàm thuần. */
function lifecycleSummary(job) {
  const j = job || {}, ch = j.resultChapter || {}, g = j.budgetReport || null;
  const phase = String(j.phase || (j.status === "failed" ? "FAILED" : j.status === "running" ? "RUNNING" : "")).toUpperCase(), cs = String(ch.lifecycle || j.chapterState || "").toUpperCase();
  let label, tone, reason = "";
  if (phase === "RUNNING" || j.status === "running" || j.status === "pending") { label = "Đang viết"; tone = "info"; }
  else if (j.status !== "failed" && phase !== "FAILED" && phase !== "PAUSED" && (j.draftOnly || cs === "DRAFT_READY" || phase === "DRAFT_READY")) { label = "Đã có bản nháp (chưa hoàn thành chương — Quality Gate/hậu kỳ/Canon chạy sau khi bạn duyệt)"; tone = "ok"; }
  else if (phase === "PAUSED") { label = "Đang tạm dừng — có thể Resume"; tone = "warn"; reason = j.pausedReason === "BUDGET" ? "hết ngân sách nội bộ" : String(j.error || "tạm dừng"); }
  else if (phase === "FAILED" || j.status === "failed") { label = "Đã thất bại"; tone = "bad"; reason = String(j.error || ""); }
  else if (j.completionVerified === true && (cs === "COMPLETE" || phase === "COMPLETED")) { label = "Đã hoàn thành chương (đã xác minh Gate + hậu kỳ + Canon)"; tone = "ok"; }
  else { label = "Chưa đủ điều kiện hoàn thành chương"; tone = "warn"; reason = j.qualityGateFailed ? "chưa vượt Quality Gate" : ((ch.completion && ch.completion.reasons) || []).slice(0, 2).join("; ") || String(j.error || "thiếu bước bắt buộc"); }
  const parts = [label + (reason ? " — " + reason : "")];
  if (ch.modelUsed) parts.push("model: " + ch.modelUsed);
  if (g) { parts.push(g.requests + " request"); const ti = g.actualInputTokens != null ? g.actualInputTokens : g.settledInputTokens, to = g.actualOutputTokens != null ? g.actualOutputTokens : g.settledOutputTokens; parts.push("token " + ti + "/" + to + (g.actualInputTokens != null ? " (thực)" : " (ước tính)"));
    if (g.actualUsd != null) parts.push("chi phí thực ≈$" + g.actualUsd); else if (g.usdCommittedConservative != null) parts.push("chi phí ước tính ≈$" + g.usdCommittedConservative); if (g.locked) parts.push("ngân sách đã khóa"); }
  const resumable = !!j.resumeCheckpoint; if (resumable) parts.push("có checkpoint để Resume");
  if (j.resumeRejected) parts.push("checkpoint bị từ chối: " + ((j.resumeRejected.reasons || [])[0] || ""));
  return { label, tone, reason, resumable, text: parts.join(" · ") };
}
/* V14.10.0 (P1-5): MỘT quy tắc định tuyến model cho client VÀ worker (trước đây hai bản chép riêng).
   - Từ khóa MẠNH (đích danh cảnh 18+) tự nó đủ để chuyển sang model 18+ ở chế độ AUTO.
   - Từ khóa NHẬP NHẰNG (nghĩa thường/bóng: "cao trào" của cốt truyện, "bị đâm" = bị dao đâm, "kích thích", "liếm vết thương"…)
     chỉ tính khi đi kèm ngữ cảnh thân mật; một mình chúng KHÔNG làm cảnh thành cảnh 18+.
   - Không thay đổi danh sách NSFW_KEYWORDS gốc (các chỗ khác vẫn dùng textHasNsfwKeyword). */
const _NSFW_WEAK = new Set(["bú", "mút", "kích thích", "liếm", "háng", "vú", "oral", "cao trào", "nóng hơn", "tăng nhiệt", "ham muốn", "dục vọng", "rên rỉ", "rên la", "không mặc", "bị đâm", "đâm sầm", "đâm sâu", "đâm chậm", "cởi áo", "cởi quần", "cởi đồ", "sờ soạng", "nắn bóp", "bóp mông", "ngực trần", "hôn cổ", "âu yếm", "vuốt ve", "ve vuốt", "mơn trớn", "ngón tay và miệng", "quan hệ ngay", "quan hệ đứng", "quan hệ trên", "đoạt mất", "đụ"]);
const _NSFW_INTIMATE_CTX = /(?<![\p{L}\p{N}])(?:giường|chăn|gối|đôi môi|môi (?:chạm|áp)|thở dốc|hơi thở (?:nóng|gấp)|da thịt|trần|khỏa thân|ôm (?:chặt|siết)|siết (?:chặt )?eo|run rẩy|rạo rực|nóng bỏng|đam mê|quấn lấy|hôn|người yêu|vợ chồng|đêm (?:tân hôn|nay)|tình (?:ái|dục)|ân ái|khoái)(?![\p{L}\p{N}])/iu;
function classifyHeat(text) {
  const t = String(text || "").normalize("NFC"), out = { hot: false, strong: [], weak: [], context: false };
  if (!t) return out;
  const re = new RegExp(_NSFW_RE.source, "giu"); let m, guard = 0;
  while ((m = re.exec(t)) && guard++ < 400) { const k = m[0].toLowerCase(); (_NSFW_WEAK.has(k) ? out.weak : out.strong).push(k); }
  out.context = _NSFW_INTIMATE_CTX.test(t);
  out.hot = out.strong.length > 0 || (out.weak.length > 0 && out.context);
  return out;
}
function decideSceneRoute(scene, o, tail, cfg) {
  const st = (cfg && cfg.state) || {}, nsfwModel = String((cfg && cfg.nsfwModel) || st.modelNsfw || "").trim();
  const base = { model: o.model, nsfw: !!o.usingNsfw, reason: o.usingNsfw ? "chương đã ở model 18+" : "model chính" };
  if (base.nsfw) return base;
  const mode = String(st.nsfwMode || "auto").toLowerCase();
  if (!st.mature) return Object.assign(base, { reason: "chưa bật Mature" });
  if (normalizeChapterMatureFocus(st.chapterMatureFocus) === "none") return Object.assign(base, { reason: "mức 18+ của chương = none" });
  if (mode === "never") return Object.assign(base, { reason: "chế độ NEVER" });
  if (!nsfwModel) return Object.assign(base, { reason: "chưa cấu hình model 18+ — dùng model chính", missingNsfwModel: mode === "always" || mode === "mature_only" || undefined });
  if (mode === "always" || mode === "mature_only") return { model: nsfwModel, nsfw: true, reason: "chế độ " + mode.toUpperCase() };
  const sc = scene || {};
  const text = [sc.purpose, (sc.beats || []).join(" "), sc.mustChange, sc.handoff, String(tail || "").slice(-800)].join("\n");
  const h = classifyHeat(text);
  return h.hot ? { model: nsfwModel, nsfw: true, reason: "AUTO: " + (h.strong[0] || h.weak[0]) + (h.strong.length ? "" : " + ngữ cảnh thân mật") } : Object.assign(base, { reason: "AUTO: không đủ tín hiệu 18+" + (h.weak.length ? " (từ nhập nhằng: " + h.weak[0] + ")" : "") });
}

// V14.1: ưu tiên số đứng ngay trước "tuổi" ("17 tuổi, đã tu luyện 300 năm" -> 17), nếu không có thì lấy số đầu tiên như cũ.
function parseAgeNum(a) {
  const s = String(a == null ? "" : a);
  const m = s.match(/(\d{1,4})\s*tuổi/i) || s.match(/\d{1,4}/);
  return m ? parseInt(m[1] !== undefined ? m[1] : m[0], 10) : null;
}
// V14.1: tuổi dùng cho rào chắn 18+ = số NHỎ NHẤT trong (tuổi, tuổi ngoại hình). Nhân vật tu tiên "300 tuổi nhưng ngoại hình 16" vẫn bị chặn.
function profileAgeNum(c, u) {
  const a = parseAgeNum((c && c.age) || (u && u.age)), b = parseAgeNum((c && c.apparentAge) || (u && u.apparentAge));
  if (a === null) return b; if (b === null) return a; return Math.min(a, b);
}

function underageNames(s) {
  const out = []; const chk = (n, c) => { const v = profileAgeNum(c); if (n && v !== null && v < 18) out.push(String(n)); };
  chk(s.mainCharProfile && s.mainCharProfile.name, s.mainCharProfile);
  (s.characters || []).forEach(c => chk(c && c.name, c));
  return out;
}

function ageGuardPrompt(s) {
  const u = underageNames(s);
  return "RÀO CHẮN TUỔI (bắt buộc): chỉ nhân vật đã trưởng thành (từ 18 tuổi trở lên) mới được tham gia cảnh tình dục/khiêu dâm. Tuyệt đối không viết nội dung tình dục với nhân vật dưới 18 tuổi hoặc được mô tả như trẻ em."
    + (u.length ? (" Nhân vật KHÔNG được xuất hiện trong cảnh 18+: " + u.join(", ") + ".") : "");
}

// V14.7.6 Cast Planner: AI đề xuất dàn nhân vật phụ bám truyện (chỉ người trưởng thành), tự nạp thành bản nháp để tác giả sửa sau.
// V14.7.9: dàn nhân vật mỏng (chỉ NVC + 1 người) thì tự nạp Cast Planner; kế hoạch chương phải LUÂN PHIÊN đưa nhân vật đã khai báo vào truyện.
function castIsThin(st) {
  st = st || {};
  const main = normalizeName(st.mainCharProfile && st.mainCharProfile.name || "");
  const others = (st.characters || []).filter(c => c && c.name && !c.dead && !c.isDead && normalizeName(c.name) !== main);
  return others.length < 3;
}
/* V14.7.30: NHÂN VẬT PHỤ THÚC ĐẨY TRUYỆN (vừa đủ). Backup 30 chương: Yến Nhi xuất hiện 6/30 chương, Hùng 8, Tuấn 3, Phương Anh 2; role "không rõ". Cũ: chọn 4 người đầu danh sách, chỉ "nếu hợp mạch". Mới: chọn tối đa 2 người theo độ vắng × tầm quan trọng, mỗi người kèm CHỨC NĂNG cụ thể của chương, bắt buộc ≥1 người tác động thật; cho phép tối đa 1 nhân vật phụ mới khi dàn gần đây quá mỏng. */
const SUPPORT_FUNCTIONS = [
  { re: /cấp trên|giám đốc|ceo|sếp|trưởng phòng|chủ tịch|quản lý/i, fn: 'gây áp lực/giao việc/nghi ngờ đúng quyền hạn chức vụ, buộc nhân vật chính hoặc nữ nhân phải xử lý (không sợ hãi vô cớ)' },
  { re: /đối thủ|đối tác|cạnh tranh|kẻ thù|phe/i, fn: 'ra một nước đi hoặc đòi hỏi mới làm đổi thế cân bằng; thử thách Bùi Lạc' },
  { re: /theo dõi|thu thập|đối tượng|mục tiêu|nghi phạm|hãm hại/i, fn: 'để lộ một hành động/manh mối mới về âm mưu năm xưa; có hậu quả cho kế hoạch của hắn' },
  { re: /cung cấp thông tin|tin tức|nguồn tin|người nhận|liên lạc/i, fn: 'đưa MỘT mẩu thông tin có thật làm đổi hướng việc nhân vật chính sắp làm' },
  { re: /đồng nghiệp|nhân viên|lễ tân|bảo vệ|tạp vụ|tài xế/i, fn: 'tình cờ thấy điều bất thường và hỏi/nhắc một câu khó, tạo nguy cơ bị lộ' },
  { re: /người thân|bạn|chồng|người yêu|gia đình/i, fn: 'kéo nhân vật vào đời sống riêng, tạo ràng buộc hoặc nguy cơ bị phát hiện' }
];
function supportFunctionFor(c) {
  const src = [c.role, c.relevanceToMC, c.occupation, c.relationship].filter(Boolean).join(' ');
  const m = SUPPORT_FUNCTIONS.find(x => x.re.test(src));
  return m ? m.fn : 'tác động cụ thể vào mục tiêu hoặc quyết định của một nhân vật chính (đưa thông tin, gây áp lực, hoặc lộ điều đáng ngờ)';
}
function _lastChapterWith(st, name) {
  const chs = (st && st.chapters) || [], parts = String(name || '').trim().split(/\s+/), key = parts.length > 1 ? parts.slice(-2).join(' ') : parts[0];
  for (let i = chs.length - 1; i >= 0; i--) { const t = chs[i] && chs[i].text; if (t && (t.indexOf(name) >= 0 || (key && t.indexOf(key) >= 0))) return i + 1; }
  return 0;
}
function castPoolForPlan(st, chapterNumber) {
  st = st || {};
  const main = normalizeName(st.mainCharProfile && st.mainCharProfile.name || "");
  const n = Math.max(1, Number(chapterNumber) || 1);
  const W = { major: 3, important: 3, supporting: 2, minor: 1 };
  const cands = (st.characters || []).filter(c => c && c.name && !c.dead && !c.isDead && normalizeName(c.name) !== main).map(c => {
    const tier = String(c.importance || c.tier || 'supporting').toLowerCase(), w = W[tier] || (/background|extra/.test(tier) ? 0 : 1);
    const last = ((st.chapters || []).some(x => x && x.text) ? _lastChapterWith(st, c.name) : (Number(c.lastAppearance) || 0)), absent = last ? (n - 1 - last) : Math.max(0, n - 1);
    return { c, w, absent, last };
  }).filter(x => x.w > 0 && x.absent >= (x.w >= 2 ? 3 : 6));
  cands.sort((a, b) => b.absent * b.w - a.absent * a.w);
  return cands.slice(0, 2).map(x => ({ name: String(x.c.name), role: String(x.c.role && !/không rõ/i.test(x.c.role) ? x.c.role : (x.c.relevanceToMC || '')).slice(0, 80), absent: x.absent, fn: supportFunctionFor(x.c) }));
}
function recentNamedCastCount(st, chapterNumber) {
  const n = Math.max(1, Number(chapterNumber) || 1), main = normalizeName(st && st.mainCharProfile && st.mainCharProfile.name || "");
  return ((st && st.characters) || []).filter(c => c && c.name && !c.dead && normalizeName(c.name) !== main && _lastChapterWith(st, c.name) >= n - 5 && _lastChapterWith(st, c.name) > 0).length;
}
function castPoolBlock(pool, extra) {
  const allowNew = extra && extra.allowNew;
  if ((!Array.isArray(pool) || !pool.length) && !allowNew) return "";
  const lines = [];
  if (Array.isArray(pool) && pool.length) {
    lines.push("NHÂN VẬT PHỤ CẦN ĐƯA TRỞ LẠI (đã vắng khá lâu) — dùng VỪA ĐỦ, không thêm người dư:");
    pool.forEach(c => lines.push("- " + c.name + (c.role ? " (" + c.role + ")" : "") + (c.absent ? " — vắng " + c.absent + " chương" : "") + ": chức năng chương này = " + c.fn));
    lines.push("- BẮT BUỘC ít nhất MỘT người trong danh sách trên xuất hiện TRỰC TIẾP (có lời thoại hoặc hành động) và để lại tác động cụ thể (thông tin mới, quyết định, áp lực hoặc hậu quả) cho sự kiện chính — không chỉ nhắc tên hay lướt qua. Ghi đúng tên hồ sơ trong beat [R] hoặc [S]; không phá các mốc bắt buộc của brief.");
  }
  if (allowNew) lines.push("- DÀN PHỤ ĐANG MỎNG (rất ít nhân vật có tên xuất hiện gần đây): được phép giới thiệu TỐI ĐA 1 nhân vật phụ MỚI nếu sự kiện chính thật sự cần; phải có tên riêng, chức vụ/vai trò rõ, mối liên hệ với âm mưu hoặc với nhân vật chính, và một lý do xuất hiện. Không tạo thêm ngoài 1 người.");
  else lines.push("- Không tạo thêm nhân vật có tên ngoài hồ sơ.");
  return lines.join("\n");
}
const CAST_PLANNER_FIELDS = ["name","age","gender","role","relationship","desire","secret","appearance","height","bodyType","measurements","hair","eyes","skin","voice","scent","speech","addressTerms","personality","occupation"];
function buildCastPlannerPrompt(st, opts) {
  st = st || {}; opts = opts || {};
  const n = Math.max(3, Math.min(10, Number(opts.count) || 6));
  const mc = st.mainCharProfile || {};
  const known = [mc.name].concat((st.characters || []).map(c => c && c.name)).filter(Boolean);
  const mcLine = [mc.name, mc.age ? "tuổi " + mc.age : "", mc.gender, mc.occupation, mc.goals ? "mục tiêu: " + mc.goals : "", mc.personality].filter(Boolean).join(" | ");
  const outline = (st.outlinePlans || []).slice(0, 12).map(o => typeof o === "string" ? o : (o && (o.beat || o.title || o.summary || o.text)) || "").filter(Boolean).join("\n").slice(0, 1500);
  return [
    "Bạn là biên kịch dựng dàn nhân vật cho tiểu thuyết tiếng Việt. Hãy ĐỀ XUẤT " + n + " nhân vật mới, bám sát truyện, để câu chuyện có thêm xung đột, quan hệ và biến cố.",
    st.genre ? "THỂ LOẠI: " + st.genre : "",
    st.mainPlot ? "CỐT TRUYỆN: " + String(st.mainPlot).slice(0, 1500) : "",
    st.worldSetting ? "THẾ GIỚI: " + String(st.worldSetting).slice(0, 800) : "",
    mcLine ? "NHÂN VẬT CHÍNH: " + mcLine : "",
    outline ? "OUTLINE/CHẶNG TRUYỆN:\n" + outline : "",
    known.length ? "NHÂN VẬT ĐÃ CÓ (KHÔNG trùng tên, KHÔNG viết lại): " + known.join(", ") : "",
    st.mature ? "Truyện người lớn 18+: các nhân vật nên có sức hút, ham muốn, quan hệ quyền lực/cảm xúc đủ để triển khai cảnh nóng sau này." : "",
    "QUY TẮC BẮT BUỘC:",
    "- TẤT CẢ nhân vật phải là người trưởng thành, tuổi ghi rõ bằng SỐ từ 18 trở lên. Không đề xuất ai dưới 18, không dùng ngoại hình/vai trò học sinh/trẻ con.",
    "- Mỗi người phải có quan hệ cụ thể với nhân vật chính hoặc với nhau, một mong muốn rõ và một bí mật có thể bị lộ về sau.",
    "- Đa dạng vai trò (đồng minh, đối thủ, người cám dỗ, người cản đường, người giữ bí mật...), không trùng tính cách.",
    "- Ngoại hình cụ thể: chiều cao, vóc dáng, số đo (nếu hợp thể loại), tóc, mắt, da, giọng, mùi hương, dấu hiệu nhận dạng. Không dùng từ chung chung.",
    "- Cách nói và xưng hô riêng (gọi nhân vật chính là gì, tự xưng gì, giọng điệu).",
    "CHỈ TRẢ VỀ JSON thuần, một mảng, mỗi phần tử có các khóa: " + CAST_PLANNER_FIELDS.join(", ") + ". Không thêm giải thích."
  ].filter(Boolean).join("\n");
}
function normalizeCastPlannerCards(cards, st) {
  st = st || {};
  const accepted = [], rejected = [];
  const seen = new Set([(st.mainCharProfile && st.mainCharProfile.name)].concat((st.characters || []).map(c => c && c.name)).map(normalizeName).filter(Boolean));
  const str = v => (v == null ? "" : String(v)).trim();
  (Array.isArray(cards) ? cards : []).forEach(raw => {
    if (!raw || typeof raw !== "object") return;
    const name = str(raw.name);
    if (!name) return;
    const key = normalizeName(name);
    if (seen.has(key)) { rejected.push({ name, reason: "trùng tên nhân vật đã có" }); return; }
    const age = parseAgeNum(raw.age);
    if (age === null) { rejected.push({ name, reason: "thiếu tuổi (phải ghi số ≥ 18)" }); return; }
    if (age < 18) { rejected.push({ name, reason: "dưới 18 tuổi" }); return; }
    seen.add(key);
    const speech = [str(raw.speech), str(raw.addressTerms) ? "Xưng hô: " + str(raw.addressTerms) : ""].filter(Boolean).join(" | ");
    accepted.push({
      name, tier: "supporting", age: String(age), gender: str(raw.gender), role: str(raw.role), relevanceToMC: str(raw.relationship),
      goals: str(raw.desire), secret: str(raw.secret), appearance: str(raw.appearance), height: str(raw.height), bodyType: str(raw.bodyType),
      measurements: str(raw.measurements), hair: str(raw.hair), eyes: str(raw.eyes), skin: str(raw.skin), voice: str(raw.voice), scent: str(raw.scent),
      speech, personality: str(raw.personality), occupation: str(raw.occupation), locked: false
    });
  });
  return { accepted, rejected };
}

// V14.0.20 post-audit: nút "AI đề xuất" của Outline phải theo cài đặt 18+ của truyện (trước đây prompt không đọc
// mature/chapterMatureFocus nên luôn ra outline thường). Chỉ ở mức KẾ HOẠCH: chương nào có cảnh nóng, ai–ai (đều >=18),
// cảnh làm đổi điều gì — không tả chi tiết tình dục. Cụm "cảnh nóng" trong beat cũng là từ khoá để bộ định tuyến NSFW chọn model 18+.
function outlineMaturePrompt(st, total) {
  st = st || {};
  if (!st.mature) return "";
  const mf = normalizeChapterMatureFocus(st.chapterMatureFocus);
  if (mf === "none") return "";
  const n = Number(total) > 0 ? Number(total) : 10, primary = mf === "primary";
  const lo = primary ? Math.round(n * 0.4) : Math.max(1, Math.round(n * 0.2));
  const hi = primary ? Math.round(n * 0.6) : Math.max(lo, Math.round(n * 0.3));
  return [
    "NỘI DUNG 18+ (truyện người lớn, đã BẬT; trọng tâm trưởng thành: " + mf.toUpperCase() + "):",
    (primary
      ? "- Outline này PHẢI có khoảng " + lo + "–" + hi + " trong " + n + " chương là chương có cảnh nóng (cảnh nóng là trọng tâm của chương đó, vẫn có diễn biến cốt truyện trước/sau). Không được viết thành outline thuần tình tiết thường."
      : "- Outline nên có khoảng " + lo + "–" + hi + " trong " + n + " chương có cảnh nóng, đặt ở chỗ quan hệ/quyền lực/tình huống đã tích tụ tới mức hợp lý; các chương còn lại là cốt truyện."),
    "- Chương có cảnh nóng: beat PHẢI chứa đúng cụm \"cảnh nóng\", nêu rõ 2 nhân vật tham gia (theo tên trong Story Bible), tình huống đưa tới cảnh, và (nếu Outline có ý đồ) điều cảnh đó tác động tới diễn biến; không bắt buộc phải có thay đổi. Tối đa 3 câu. Outline chỉ là kế hoạch: KHÔNG tả chi tiết tình dục trong beat.",
    "- Các cảnh nóng nên tránh lặp máy móc nhau (tình huống, bối cảnh, cách kể); mức độ thân mật và quan hệ do Outline và tính cách nhân vật quyết định, không bắt buộc leo thang hay đổi quan hệ ở mỗi cảnh.",
    ageGuardPrompt(st),
    "- Nhân vật không ghi tuổi trong hồ sơ được coi là người lớn. Nhân vật có tuổi dưới 18 hoặc được mô tả như học sinh/trẻ em KHÔNG được tham gia cảnh nóng."
  ].join("\n");
}

// Rà kết quả AI: trả danh sách số chương có cảnh 18+ mà dính nhân vật dưới 18 tuổi (theo hồ sơ) hoặc từ ngữ chỉ trẻ em/học sinh.
function outlineAdultViolations(rows, st) {
  const kid = /(?<![\p{L}\p{N}])(?:học sinh|nữ sinh|nam sinh|trẻ em|bé gái|bé trai|dưới 18|chưa đủ 18|chưa thành niên)(?![\p{L}\p{N}])/iu;
  const nameRes = underageNames(st || {}).map(nm => new RegExp("(?<![\\p{L}\\p{N}])" + String(nm).replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?![\\p{L}\\p{N}])", "iu"));
  const bad = [];
  (rows || []).forEach(r => {
    const b = String((r && r.b) || "");
    if (!textHasNsfwKeyword(b)) return;
    if (kid.test(b) || nameRes.some(re => re.test(b))) bad.push(Number(r.n));
  });
  return bad;
}

function _sumNorm(s){ return String(s||"").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g,"").replace(/\s+/g," ").trim(); }

function summaryNameList(text, characters){
  const nt=_sumNorm(text);
  return (characters||[]).map(c=>c&&c.name).filter(Boolean).filter(n=>nt.includes(_sumNorm(n))).slice(0,40);
}

function _sumNameGrounded(name, text){
  const toks=String(name).split(/\s+/).filter(Boolean);
  let hit=0;
  toks.forEach(t=>{ try{ if(new RegExp("(^|[^\\p{L}])"+t+"(?![\\p{L}])","u").test(text)) hit++; }catch(_){} });
  return hit >= Math.ceil(toks.length/2);
}

function summaryGrounded(summary, text){
  const names=[]; const bad=[]; let good=0;
  (String(summary).match(/(?:\p{Lu}\p{Ll}+)(?:\s+\p{Lu}\p{Ll}+)+/gu)||[]).forEach(nm=>{
    if(names.includes(nm)) return; names.push(nm);
    if(_sumNameGrounded(nm, text)) good++; else bad.push(nm);
  });
  const nameOk = names.length<2 || bad.length/names.length <= 0.34;
  const tw=new Set((_sumNorm(text).match(/[a-z0-9]{2,}/g)||[]));
  const sw=(_sumNorm(summary).match(/[a-z]{4,}/g)||[]);
  const ov = sw.length ? sw.filter(w=>tw.has(w)).length/sw.length : 1;
  return { ok: nameOk && ov>=0.4, bad, ov };
}

function extractiveSummary(text){
  const paras=String(text||"").split(/\n+/).map(p=>p.trim()).filter(p=>p.length>60);
  if(!paras.length) return "";
  const pick=Math.min(9, paras.length); const out=[];
  for(let i=0;i<pick;i++){
    const p=paras[Math.floor(i*paras.length/pick)];
    const w=p.split(/\s+/); let seg=w.slice(0,45).join(" ");
    if(w.length>45){ const k=Math.max(seg.lastIndexOf(". "),seg.lastIndexOf("! "),seg.lastIndexOf("? ")); if(k>seg.length*0.4) seg=seg.slice(0,k+1); }
    out.push(seg);
  }
  return "**Tóm tắt chương:** (trích tự động từ văn bản)\n\n"+out.join("\n\n");
}

function buildSummaryPrompt(text, n, names, adult){
  return [
    "Bạn là bộ máy tóm tắt. Chỉ được dựa vào văn bản trong thẻ <chuong>; không có kiến thức nào khác về truyện này.",
    "<chuong>", text, "</chuong>",
    "NHIỆM VỤ: tóm tắt CHƯƠNG "+n+" trên đây theo đúng trình tự diễn ra.",
    "1) Chỉ dùng nhân vật, địa điểm, đồ vật, giờ giấc, lời thoại CÓ trong <chuong>. Không thêm, không suy diễn. Nếu chương không nêu giờ giấc hay chức danh thì KHÔNG ghi.",
    names && names.length ? "2) Tên nhân vật xuất hiện trong chương (chỉ dùng đúng các tên này): "+names.join(", ")+"." : "2) Dùng đúng tên nhân vật như viết trong chương.",
    "3) Định dạng: mở đầu bằng dòng \"**Tóm tắt chương:**\", rồi 1 câu nêu mạch chính, sau đó 4-5 đoạn ngắn theo diễn biến (mỗi đoạn một cảnh/mốc). Không dùng nhãn Đầu/Giữa/Cuối, không gạch đầu dòng, không mô tả tiêu chí tóm tắt.",
    adult
      ? "4) Chương này có cảnh người lớn (18+/khống chế): thuật lại CỤ THỂ, không nói giảm nói tránh — nêu đúng ai làm gì với ai, hành động, đạo cụ, tư thế/vị trí, câu nói/mệnh lệnh chính và hệ quả, dùng đúng từ ngữ mà chương đã dùng; không rút gọn thành 'cảnh nóng/thân mật', không bỏ cảnh, không thêm chi tiết ngoài văn bản, không bình luận đạo đức."
      : "4) Với cảnh nhạy cảm (18+/bạo lực/cưỡng ép): thuật lại ngắn gọn, trung lập ai làm gì với ai, câu nói/mệnh lệnh chính và hệ quả — không bỏ cảnh, không thêm chi tiết ngoài văn bản.",
    "5) Câu cuối: trạng thái cuối chương theo đúng văn bản.",
    "6) Độ dài 300-400 từ tiếng Việt, tối đa 400. Chỉ trả về bản tóm tắt."
  ].join("\n");
}

function summaryRetryNote(g){
  return "\n\nLỖI LẦN TRƯỚC: bản tóm tắt chứa nội dung KHÔNG có trong <chuong>"+(g.bad&&g.bad.length?" (tên không có trong chương, cấm dùng: "+g.bad.join(", ")+")":"")+". Viết lại: bắt đầu bằng \"**Tóm tắt chương:**\" rồi chỉ kể lại các sự kiện có thật trong <chuong>.";
}

function formatParagraphs(text) {
  // V12.15: tự ngắt đoạn khi AI trả về khối văn đặc; mỗi lượt thoại một đoạn riêng; các đoạn cách nhau 1 dòng trống.
  let src = String(text || "").replace(/\r\n?/g, "\n").trim();
  if (!src) return src;
  // V12.32.6b: model đôi khi xuống dòng cứng giữa câu -> nối lại khi dòng trước chưa kết thúc và dòng sau bắt đầu bằng chữ thường.
  src = src.replace(/([\p{L}\p{N},;])[ \t]*\n(?!\n)[ \t]*(?=\p{Ll})/gu, "$1 ");
  // Viết tắt/tên viết tắt không phải điểm ngắt câu (TP. Hồ Chí Minh, TS. Nam, N. V. A...).
  const isAbbrevEnd = s0 => /(?:^|[\s“"(])(?:TP|TS|GS|PGS|BS|ThS|KS|Mr|Mrs|Ms|Dr|St|Q|P|TT|VN|Cty|CT|PTGĐ|GĐ)\.$/.test(s0.trim()) || /(?:^|[\s“"(])\p{Lu}\.$/u.test(s0.trim());
  const OPEN = /^[“"«‘'—–-]\s*/;
  const isTerm = c => ".!?…".indexOf(c) >= 0;
  const splitSentences = block => {
    const out = []; let cur = "", q = false;
    for (let i = 0; i < block.length; i++) {
      const ch = block[i]; cur += ch;
      if (ch === "“") q = true; else if (ch === "”") q = false; else if (ch === '"') q = !q;
      if (q) continue;
      let j = i; while (j + 1 < block.length && /["”’'»)]/.test(block[j + 1])) { j++; cur += block[j]; }
      const last = cur.replace(/["”’'»)\s]+$/, "").slice(-1);
      if (isTerm(last) && (j === i ? isTerm(ch) : true) && /\s/.test(block[j + 1] || " ")) {
        let k = j + 1; while (k < block.length && /\s/.test(block[k])) k++;
        const nx = block.slice(k, k + 1);
        if ((!nx || /[\p{Lu}“"«‘—–-]/u.test(nx)) && !(last === "." && isAbbrevEnd(cur.replace(/["”’»)\s]+$/, "")))) { out.push(cur.trim()); cur = ""; }
        i = j;
      } else i = j;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  };
  const paras = [];
  for (const raw of src.split(/\n+/)) {
    const block = raw.trim(); if (!block) continue;
    const sents = splitSentences(block);
    if (block.length <= 500 && !sents.some((x, i) => i > 0 && OPEN.test(x))) { paras.push(block); continue; }
    let cur = [], len = 0, curDialog = false;
    const flush = () => { if (cur.length) paras.push(cur.join(" ")); cur = []; len = 0; curDialog = false; };
    for (const s of sents) {
      const dlg = OPEN.test(s);
      if (dlg && cur.length) flush();
      if (!dlg && curDialog) flush();
      cur.push(s); len += s.length; curDialog = dlg || curDialog;
      if (curDialog) { if (/["”’»][^“"]{0,80}$/.test(s) || /[.!?…]$/.test(s)) flush(); }
      else if (cur.length >= 3 || len >= 320) flush();
    }
    flush();
  }
  // V12.32.6b: bỏ đoạn rỗng chữ/số (trừ dòng ngăn cảnh), nối mảnh vụn chưa kết thúc vào đoạn trước, bỏ đoạn trùng liền kề.
  const fin = [];
  for (const p0 of paras) {
    const p1 = p0.trim(); if (!p1) continue;
    const hasText = /[\p{L}\p{N}]/u.test(p1), isSep = /^[\s\-–—*_=~•·#…]+$/.test(p1);
    if (!hasText && !isSep) continue;
    if (fin.length && fin[fin.length - 1] === p1 && p1.length > 12) continue;
    const words = p1.split(/\s+/).length;
    if (fin.length && hasText && words <= 3 && !/[.!?…”"’»)]$/.test(p1) && /^\p{Ll}/u.test(p1) && !OPEN.test(p1) && !/^[\s\-–—*_=~•·#…]+$/.test(fin[fin.length - 1])) { fin[fin.length - 1] += " " + p1; continue; }
    fin.push(p1);
  }
  return fin.join("\n\n");
}

// ===== V12.15: chống lặp cảnh + phát hiện từ lạ =====
function _normWords(s) {
  return String(s || "").toLowerCase().normalize("NFC").replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean);
}
function _grams(words, n) {
  const set = new Set();
  for (let i = 0; i + n <= words.length; i++) set.add(words.slice(i, i + n).join(" "));
  return set;
}
function _sim(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0; for (const g of a) if (b.has(g)) inter++;
  return inter / Math.min(a.size, b.size);
}
// ===== V12.22b: chống "viết lại cả chương từ đầu rồi dán nối" (kể cả khi bản 2 chỉ diễn đạt lại, không trùng nguyên văn) =====
// Nhãn "TIÊU ĐỀ: ... / NỘI DUNG:" nằm GIỮA văn bản (kể cả dính liền câu trước, không xuống dòng) = model xuất lại cả chương.
const _LABEL_RE = /\*{0,2}\b(?:TIÊU ĐỀ|TITLE)\s*:\s*\*{0,2}[^\n]{0,160}\n+\s*\*{0,2}NỘI DUNG\s*:\*{0,2}[ \t]*|(?:^|\n)[ \t]*\*{0,2}NỘI DUNG\s*:\*{0,2}[ \t]*/gi;
function splitByInnerLabels(text) {
  const src = String(text || ""); const parts = []; let last = 0, m;
  _LABEL_RE.lastIndex = 0;
  while ((m = _LABEL_RE.exec(src))) { parts.push(src.slice(last, m.index)); last = m.index + m[0].length; }
  parts.push(src.slice(last));
  return parts.map(x => x.trim()).filter(x => x.length > 0);
}
// Hồ sơ từ NỘI DUNG của từng đoạn: bỏ từ quá phổ biến trong chương (cô, hắn, của, váy...) để so khớp theo từ đặc trưng.
function _paraProfiles(paras) {
  const words = paras.map(p => _normWords(p)), df = new Map();
  words.forEach(ws => new Set(ws).forEach(w => df.set(w, (df.get(w) || 0) + 1)));
  const lim = Math.max(3, Math.ceil(paras.length * 0.2));
  return words.map(ws => new Set(ws.filter(w => w.length >= 2 && (df.get(w) || 0) <= lim)));
}
function _setSim(a, b) {
  if (a.size < 5 || b.size < 5) return 0;
  let n = 0; for (const w of a) if (b.has(w)) n++;
  return n / Math.min(a.size, b.size);
}
// Tìm đoạn bắt đầu của "bản viết lại": từ đó trở đi các đoạn lần lượt khớp (diễn đạt lại hoặc y nguyên) với các đoạn phía trước
// THEO ĐÚNG THỨ TỰ (đường chéo: đoạn i+k khớp đoạn j+k, lệch tối đa ±2 do tách/gộp đoạn). Trả -1 nếu không có.
// minStart: chỉ xét từ đoạn này trở đi (phía trước đó là bản gốc/đã có).
function _findRestartIndex(paras, minStart, thr, win) {
  thr = thr || 0.5; win = win || 6;
  const n = paras.length; if (n < minStart + 3) return -1;
  const prof = _paraProfiles(paras);
  const START = Math.min(0.35, thr), HIT = Math.min(0.28, thr);
  const walk = (i, j0, limit) => {          // đi dọc đường chéo từ (i, j0), trả {q, hit}
    let q = 0, hit = 0, j = j0;
    for (let k = i; k < Math.min(n, limit); k++, j++) {
      if (prof[k].size < 5) continue; q++;
      let bs = 0, bj = j;
      for (let jj = Math.max(0, j - 2); jj <= j + 2 && jj < k - 2; jj++) { const v = _setSim(prof[k], prof[jj]); if (v > bs) { bs = v; bj = jj; } }
      if (bs >= HIT) { hit++; j = bj; }
    }
    return { q, hit };
  };
  for (let i = Math.max(3, minStart); i < n - 2; i++) {
    if (prof[i].size < 5) continue;
    const cands = [];
    for (let j = 0; j < i - 3; j++) { const v = _setSim(prof[i], prof[j]); if (v >= START) cands.push([v, j]); }
    cands.sort((x, y) => y[0] - x[0]);
    for (const [, j0] of cands.slice(0, 3)) {
      const w = walk(i, j0, i + Math.max(win, 8));
      if (w.hit < 3 || w.hit / Math.max(1, w.q) < 0.6) continue;
      const all = walk(i, j0, n);
      if (all.hit / Math.max(1, all.q) < 0.5) continue;
      // lùi ngược: đoạn mở đầu của bản viết lại thường diễn đạt lại nhiều hơn nên điểm khớp thấp hơn (>=0.2), vẫn phải đúng thứ tự
      let cut = i, ref = j0;
      for (let step = 0; step < 6 && cut - 1 >= Math.max(3, minStart) && ref > 0; step++) {
        const a = prof[cut - 1]; if (a.size < 5) { cut--; continue; }
        let bs = 0, bj = -1; for (let jj = Math.max(0, ref - 3); jj < ref; jj++) { const v = _setSim(a, prof[jj]); if (v > bs) { bs = v; bj = jj; } }
        if (bs >= 0.2 && bj >= 0) { cut--; ref = bj; } else break;
      }
      return cut;
    }
  }
  return -1;
}
// Nếu văn bản có một "bản viết lại" của phần đầu (model chép lại từ đầu), cắt bỏ từ chỗ lặp trở đi.
// Trả về text gốc nếu không phát hiện gì. Chấp nhận cả trường hợp 2 bản dính liền không có dòng trống.
function _dedupeByGrams(src) {
  const sep = src.replace(/(\p{Ll}[.!?…”"])(\p{Lu}\p{Ll})/gu, "$1\n\n$2");
  const paras = sep.split(/\n\s*\n+|\n/).map(p => p.trim()).filter(Boolean);
  const info = paras.map(p => { const w = _normWords(p); return { p, n: w.length, g: _grams(w, 3) }; });
  const isDup = (i, from) => {
    if (info[i].n < 8) return -1;
    for (let j = from; j < i; j++) if (info[j].n >= 8 && _sim(info[i].g, info[j].g) >= 0.5) return j;
    return -1;
  };
  for (let i = 3; i < info.length - 1; i++) {
    const j = isDup(i, 0);
    if (j < 0 || j > 2) continue; // chỉ coi là 'viết lại từ đầu' khi trùng với các đoạn mở đầu chương
    // xác nhận: đoạn kế tiếp cũng trùng với một đoạn nằm sau j (tránh nhầm câu lặp có chủ đích)
    let ok = false;
    for (let k = i + 1; k <= Math.min(i + 2, info.length - 1) && !ok; k++) {
      if (info[k].n < 8) continue;
      for (let m = j + 1; m < i; m++) if (_sim(info[k].g, info[m].g) >= 0.5) { ok = true; break; }
    }
    if (ok) return paras.slice(0, i).join("\n\n");
  }
  return src;
}
function _splitParas(t) { return String(t || "").replace(/(\p{Ll}[.!?…”"])(\p{Lu}\p{Ll})/gu, "$1\n\n$2").split(/\n\s*\n+|\n/).map(p => p.trim()).filter(Boolean); }
function dedupeRepeatedScene(text) {
  const raw = String(text || "");
  if (raw.length < 1500) return raw;
  // (1) Có nhãn TIÊU ĐỀ/NỘI DUNG giữa văn bản -> model xuất lại cả chương: tách các bản, giữ bản tốt nhất, bỏ bản lặp.
  const segs = splitByInnerLabels(raw);
  let src = raw;
  if (segs.length > 1) {
    let keep = segs[0];
    for (let k = 1; k < segs.length; k++) {
      const sg = segs[k], pk = _splitParas(keep), ps = _splitParas(sg);
      const idx = _findRestartIndex(pk.concat(ps), pk.length, 0.4, 5);
      const prof = _paraProfiles(pk.concat(ps));
      let q = 0, hit = 0;
      for (let i = pk.length; i < pk.length + ps.length; i++) { if (prof[i].size < 5) continue; q++; let ok = false; for (let j = 0; j < pk.length && !ok; j++) if (_setSim(prof[i], prof[j]) >= 0.4) ok = true; if (ok) hit++; }
      const isDup = idx >= 0 || (q >= 3 && hit / q >= 0.4) || countWords(sg) < 40;
      if (isDup) {
        // chọn bản đầy đủ hơn: bản sau chỉ thắng khi bản đầu bị cụt còn bản sau kết gọn và không ngắn hơn đáng kể
        if (!endsCleanly(keep) && endsCleanly(sg) && countWords(sg) >= countWords(keep) * 0.8) keep = sg;
      } else keep = keep.replace(/\s+$/, "") + "\n\n" + sg;   // không phải bản lặp (nhãn thừa): chỉ bỏ nhãn, giữ cả hai phần
    }
    src = keep;
  }
  // (2) Trùng gần nguyên văn với đoạn mở đầu
  const g = _dedupeByGrams(src);
  if (g.length < src.length) return g;
  // (3) Bản viết lại chỉ DIỄN ĐẠT LẠI (khác câu chữ nhưng cùng diễn biến), dính liền hoặc cách dòng
  const paras = _splitParas(src);
  const cut = _findRestartIndex(paras, 3, 0.5, 6);
  if (cut > 0) {
    const head = paras.slice(0, cut).join("\n\n"), tail = paras.slice(cut).join("\n\n");
    return (!endsCleanly(head) && endsCleanly(tail) && countWords(tail) >= countWords(head) * 0.8) ? tail : head;
  }
  return src.length < raw.length ? src : raw;
}
// Với lượt viết tiếp: bỏ các đoạn mở đầu lặp lại nội dung đã có. Trả "" nếu toàn bộ là lặp.
// V14.0.8: bỏ RIÊNG các đoạn của phần mới mà gần như trùng nguyên văn với văn bản đã có (model mở đầu lại cùng một cảnh),
// GIỮ các đoạn mới còn lại — khác dropRestartedContinuation (cắt toàn bộ từ chỗ lặp đầu tiên trở đi).
function dropRepeatedParagraphs(baseText, newText) {
  const baseG = _grams(_normWords(String(baseText || "")), 3);
  const paras = String(newText || "").split(/\n\s*\n+|\n/).map(p => p.trim()).filter(Boolean);
  const kept = paras.filter(p => { const w = _normWords(p); return w.length < 8 || _sim(_grams(w, 3), baseG) < 0.7; });
  return kept.join("\n\n");
}

// V14.0.9: dedupeRepeatedScene được viết cho trường hợp model xuất LẠI cả chương (cắt từ chỗ lặp trở đi, mất tới ~50%).
// Với chương Adaptive do code tự ghép scene, chỉ vài đoạn lặp lẻ cũng có thể khiến nó cắt cụt 3.000+ từ ("tụt" xuống ~4.100/3.400 từ).
// Bản an toàn: nếu cắt mất > 20% số từ thì GIỮ NGUYÊN (đoạn lặp lẻ đã được dropRepeatedParagraphs xử lý ở từng scene).
function safeDedupeRepeatedScene(text, minKeep) {
  const src = String(text || ""), d = dedupeRepeatedScene(src);
  if (d.length >= src.length) return src;
  return countWords(d) >= countWords(src) * (minKeep || 0.8) ? d : src;
}

function dropRestartedContinuation(baseText, contText) {
  const base = String(baseText || ""); let cont = String(contText || "").trim();
  if (!cont) return cont;
  // V12.22b: bản viết tiếp mở đầu bằng nhãn TIÊU ĐỀ/NỘI DUNG = model viết lại cả chương -> bỏ nhãn rồi để các bước dưới lọc phần lặp.
  const sg = splitByInnerLabels(cont); if (sg.length) cont = sg.join("\n\n");
  const baseG = _grams(_normWords(base), 3);
  const paras = cont.split(/\n\s*\n+|\n/).map(p => p.trim()).filter(Boolean);
  let cut = paras.length;
  for (let i = 0; i < paras.length; i++) {
    const w = _normWords(paras[i]); if (w.length < 15) continue;
    if (_sim(_grams(w, 3), baseG) >= 0.7) { cut = i; break; }
  }
  let out = paras.slice(0, cut);
  // V12.22b: phần viết tiếp diễn đạt lại nội dung đã có (không trùng nguyên văn) -> cắt từ chỗ lặp
  if (out.length >= 3) {
    const bp = _splitParas(base);
    if (bp.length >= 3) {
      const all = bp.concat(out), r = _findRestartIndex(all, bp.length, 0.5, 4);
      if (r >= bp.length) out = out.slice(0, r - bp.length);
    }
  }
  return out.join("\n\n");
}
const _VN_OK = new Set(["sedan","neon","email","wifi","online","offline","game","app","video","office","laptop","zalo","facebook","youtube","internet","tiktok","inbox","mail","file","link","logo","menu","poster","taxi","radio","karaoke","video","casino","hotel","studio","check","deadline","ceo","kpi","vip","boss","sexy","show","team","sale","sales","manager","ipad","iphone","macbook","google","zoom","slack","excel","word","pdf","silicon","latex","titan","inox","laser","camera","remote","vibrator","plug","cuff","temp","lock","sexy","porn","sms","wifi","bluetooth","smartphone","selfie","livestream","hashtag","comment","story","stress","stalker","vest","blazer","jacket","cardigan","sandal","jeans","shorts","bikini","lingerie","corset","sofa","mascara","vecni","lipstick","gloss","lotion","serum","shampoo","parfum","spa","massage","gym","yoga","pilates","sandwich","burger","pizza","coffee","latte","cappuccino","cocktail","whisky","vodka","chanel","dior","gucci","prada","hermes","versace","nike","adidas","lelo","durex","kindle","netflix","spotify","messenger","instagram","iphone","android","samsung","alô","alo","hello","okay","bye","café","cafe","bar","pub","resort","menu","blouse","boxer","ballet","salon","shop","box","stylist","designer","leader","model","manager","outfit","style","cocktail"]);
const _VN_SYL = /^(ngh|ng|nh|kh|gh|gi|ph|qu|th|tr|ch|[bcdghklmnpqrstvx])?[aeiouy]{1,3}(ng|nh|ch|[cmnpt])?$/;
// V12.19: tiếng cười/hét/thở/tượng thanh viết bằng chữ không dấu (Aaaa, hahaha, hihi, hmmm, shhh...) KHÔNG phải từ lạ.
const _VN_SFX_RUN = /(.)\1{2,}/i;                                   // aaaa, ahhh, hmmm, shhh, ooooh
const _VN_SFX_LAUGH = /^[aeiou]?([hk][aeiou])\1+h?$/i;               // hahaha, hihi, hehe, huhuhu, kekeke, ahaha
const _VN_SFX_WORD = /^(?:h+m+|sh+|ps+t+|ts+k+|gr+|zz+z*|uh+m*|ah+|oh+|eh+)$/i;
function _isSoundEffect(low) { return _VN_SFX_RUN.test(low) || _VN_SFX_LAUGH.test(low) || _VN_SFX_WORD.test(low); }
// V12.19: bằng chứng đổi hồ sơ (thăng chức...) phải TRÍCH từ chính chương: >=70% từ của bằng chứng có trong văn bản nguồn.
function evidenceInText(evidence, text) {
  const ev = _normWords(String(evidence || "")).filter(w => w.length >= 2);
  if (ev.length < 3) return false;
  const have = new Set(_normWords(String(text || "")));
  let hit = 0; ev.forEach(w => { if (have.has(w)) hit++; });
  return hit / ev.length >= 0.7;
}
// V12.30: bằng chứng phải hỗ trợ chính giá trị được đề xuất, không chỉ là một câu bất kỳ trong chương.
function evidenceSupportsValue(value, evidence, threshold = 0.55) {
  const stop = new Set(["va","la","cua","cho","voi","mot","nhung","cac","da","dang","se","thi","ma","nay","do","kia","duoc","bi","boi","tai","trong","ngoai","tren","duoi","den","tu","rat","hon","nhu","khi","neu","vi","sau","truoc","roi","con","cung","khong","co","ban"]);
  const words = _normWords(String(value || "")).filter(w => w.length >= 2 && !stop.has(w));
  const ev = new Set(_normWords(String(evidence || "")).filter(w => w.length >= 2));
  if (!words.length || !ev.size) return false;
  const uniq = [...new Set(words)];
  let hit = 0; uniq.forEach(w => { if (ev.has(w)) hit++; });
  return hit / uniq.length >= Math.max(0, Math.min(1, Number(threshold) || 0.55));
}
/* V14.7.25: AI thường chỉ đưa MỘT câu trích chung cho cả nhân vật (về sự kiện), không đưa câu trích riêng cho từng trường. Giá trị ngoại hình/tuổi/nghề... nằm ở câu khác nên cổng
   "từ khóa giá trị ⊂ câu trích chung" loại hết → thẻ nhân vật tạo ra rỗng dù Current Status mô tả rất đủ. Cổng bổ sung: giá trị được chấp nhận nếu phần lớn từ khóa (và MỌI con số) có thật trong chương. */
let _chapterWordCache = { src: null, set: null };
function chapterCoverageSupports(value, source, min) {
  const v = String(value || "").trim(), src = String(source || ""); if (!v || !src) return false;
  if ((v.match(/\d+/g) || []).some(n => !src.includes(n))) return false;   // số (tuổi, số đo) phải có đúng trong chương
  if (_chapterWordCache.src !== src) _chapterWordCache = { src, set: new Set(_normWords(src)) };
  const stop = new Set(["va","la","cua","cho","voi","mot","nhung","cac","da","dang","se","thi","ma","nay","do","kia","duoc","bi","boi","tai","trong","ngoai","tren","duoi","den","tu","rat","hon","nhu","khi","neu","vi","nen","de","co","khong","cung","van"]);
  const words = [...new Set(_normWords(v).filter(w => w.length >= 2 && !stop.has(w)))]; if (!words.length) return false;
  let hit = 0; words.forEach(w => { if (_chapterWordCache.set.has(w)) hit++; });
  return hit / words.length >= (min || 0.6);
}
function fieldSupportedInChapter(value, evidence, source, threshold) {
  return fieldEvidenceSupports(value, evidence, source, threshold) || chapterCoverageSupports(value, source);
}
/* V14.7.19: trường DIỄN GIẢI (vai trò, quan hệ, ranh giới, sở thích 18+...) là tóm tắt/nhận định của AI — từ ngữ gần như không trùng câu trích, nên cổng so khớp từ khóa làm rụng gần hết. Với nhóm này chỉ cần câu trích là câu THẬT trong chương. */
/* V14.7.22: trạng thái thread là TỪ KHÓA (seeded/developing/...), không thể "có mặt trong câu trích" → cổng so từ khóa luôn xóa nó, thread kẹt ở "seeded". Chuẩn hóa về tập hợp hợp lệ. */
const THREAD_STATUSES = ["seeded", "developing", "blocked", "resolved", "paid_off", "abandoned"];
function normalizeThreadStatus(v) {
  const n = normalizeName(v).replace(/đ/g, "d").replace(/[^a-z_ ]/g, " ").replace(/\s+/g, " ").trim(); if (!n) return "";
  const key = n.replace(/ /g, "_"); if (THREAD_STATUSES.includes(key)) return key;
  if (/phat trien|dang dien ra|tiep dien|leo thang|developing|progress/.test(n)) return "developing";
  if (/da giai quyet|giai quyet xong|khep lai|hoan tat|completed|resolved/.test(n)) return "resolved";
  if (/tra gia|hoi thanh|paid off|payoff/.test(n)) return "paid_off";
  if (/bi chan|tam hoan|tre|blocked|stalled/.test(n)) return "blocked";
  if (/bo ngo|huy bo|abandon/.test(n)) return "abandoned";
  if (/gieo|moi mo|seed/.test(n)) return "seeded";
  return "";
}
/* V14.7.24: mở rộng sang các trường TÂM LÝ / DIỄN BIẾN (tính cách, mục tiêu, điểm yếu, nỗi sợ, hiểu biết, sự kiện của NV trong chương, trạng thái tâm lý/thể chất) — nhân vật chủ yếu xuất hiện trong cảnh nội tâm/quan hệ có giá trị trừu tượng nên bị cổng từ khóa loại. Trường cụ thể (tuổi, giới, nghề, chức vụ, phe, ngoại hình, vị trí) vẫn dùng cổng từ khóa. */
const INTERPRETIVE_CHAR_FIELDS = ["role", "relevanceToMC", "sexualExperience", "boundaries", "taboos", "preferences", "attractionToMC", "tensionWithMC", "consentNotes", "personality", "goals", "weakness", "fear", "knowledge", "chapterEvent", "independentPlot", "strength", "mentalState", "physicalState"];
function fieldQuoteSupports(value, evidence, source) {
  return !!String(value || "").trim() && !!String(evidence || "").trim() && evidenceInText(evidence, source);
}
function fieldEvidenceSupports(value, evidence, source, threshold = 0.55) {
  return !!String(value || "").trim() && !!String(evidence || "").trim()
    && evidenceInText(evidence, source)
    && evidenceSupportsValue(value, evidence, threshold);
}
// V12.20: kiểm tra một âm tiết tiếng Việt hợp lệ (bỏ dấu thanh, giữ ă â ê ô ơ ư đ). Bắt lỗi kiểu "mươititude", "bănnton", "bọcampo".
const _VN_SYL_FULL = /^(?:ngh|ng|nh|kh|gh|gi|ph|qu|th|tr|ch|[bcdđghklmnpqrstvx])?[aăâeêioôơuưy]{1,3}(?:ng|nh|ch|[cmnpt])?$/;
function _stripToneMarks(s) { return String(s).normalize("NFD").replace(/[\u0300\u0301\u0303\u0309\u0323]/g, "").normalize("NFC"); }
function _isValidVnSyllable(low) { return _VN_SYL_FULL.test(_stripToneMarks(low)); }
function _hasVnDiacritic(t) { return /[ăâêôơưđàáảãạằắẳẵặầấẩẫậèéẻẽẹềếểễệìíỉĩịòóỏõọồốổỗộờớởỡợùúủũụừứửữựỳýỷỹỵ]/i.test(t); }
// V12.46: Semantic Prose Check — kiểm tra cụm tiếng Việt hợp lệ về mặt ký tự
// nhưng vô nghĩa/sai chính tả theo ngữ cảnh (ví dụ "tớn tiền"). Không tự đoán
// bằng từ điển: AI phải trả cụm nguyên văn + câu nguyên văn để có thể vá hẹp.
function splitSemanticSentences(text, maxChars) {
  const src = String(text || ""), cap = Number(maxChars) || 900;
  const out = []; let re = /[^\n.!?…]+(?:[.!?…]+|$)/gu, m;
  while ((m = re.exec(src))) {
    const raw = m[0], left = raw.search(/\S/); if (left < 0) continue;
    const right = raw.trimEnd().length, sentence = raw.slice(left, right);
    if (!sentence || sentence.length < 8) continue;
    out.push({ id: out.length + 1, sentence: sentence.slice(0, cap), start: m.index + left, end: m.index + left + Math.min(sentence.length, cap) });
  }
  return out;
}
function buildSemanticProseCheckPrompt(sentences) {
  const rows = (sentences || []).map(x => String(x.sentence || "").replace(/\r?\n/g, " ") ? (x.id + "|" + String(x.sentence || "").replace(/\r?\n/g, " ")) : "").filter(Boolean);
  return [
    "===== SEMANTIC PROSE CHECK — KHÔNG VIẾT LẠI CẢ CHƯƠNG =====",
    "Bạn là biên tập viên kiểm tra NGỮ NGHĨA văn xuôi tiếng Việt.",
    "Rà từng câu dưới đây để tìm CỤM TỪ rõ ràng vô nghĩa, sai chính tả theo ngữ cảnh hoặc bị ghép nhầm âm tiết, kể cả khi từng từ riêng lẻ đều là tiếng Việt.",
    "Ví dụ lỗi: ‘tớn tiền’ trong ngữ cảnh chi phí có thể phải là ‘tốn tiền’. Không được bắt lỗi chỉ vì văn phong lạ, từ địa phương, tên riêng, thuật ngữ, khẩu ngữ hoặc nội dung 18+ hợp ngữ cảnh.",
    "Mỗi câu chỉ được tối đa một mục. Nếu không chắc ít nhất 85%, dùng status=uncertain; không đề xuất sửa chắc chắn.",
    "CHỈ trả JSON hợp lệ dạng: {\"items\":[{\"id\":1,\"status\":\"fix|uncertain|ok\",\"phrase\":\"cụm nguyên văn\",\"replacement\":\"cụm thay thế\",\"confidence\":0.0,\"reason\":\"ngắn\"}]}",
    "Với status=ok, phrase/replacement để chuỗi rỗng. Với uncertain, replacement có thể để rỗng hoặc chỉ là gợi ý; ứng dụng sẽ KHÔNG tự thay.",
    "Không viết lại cả câu, không giải thích ngoài JSON.", "", rows.join("\n")
  ].join("\n");
}
function parseSemanticProseCheckResponse(raw) {
  let s = String(raw || "").replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim(), obj = null;
  try { obj = JSON.parse(s); } catch (_) {
    const a = s.indexOf("{"), b = s.lastIndexOf("}");
    if (a >= 0 && b > a) { try { obj = JSON.parse(s.slice(a, b + 1)); } catch (_) {} }
  }
  const items = obj && Array.isArray(obj.items) ? obj.items : [];
  return items.map(x => ({
    id: Number(x && x.id), status: /^(fix|uncertain|ok)$/i.test(String(x && x.status)) ? String(x.status).toLowerCase() : "uncertain",
    phrase: String(x && x.phrase || "").trim(), replacement: String(x && x.replacement || "").trim(),
    confidence: Math.max(0, Math.min(1, Number(x && x.confidence) || 0)), reason: String(x && x.reason || "").trim()
  })).filter(x => Number.isInteger(x.id) && x.id > 0);
}
function applySemanticProseFixes(text, sentences, items, minConfidence) {
  let out = String(text || ""); const warnings = [], applied = [];
  const byId = new Map((sentences || []).map(x => [Number(x.id), x]));
  const ops = [];
  const normPhrase = s => String(s || "").replace(/\s+/g, " ").trim().toLocaleLowerCase("vi");
  const isFragment = s => {
    const v = String(s || "").trim(), words = v.split(/\s+/).filter(Boolean);
    return v.length < 4 || (words.length === 2 && words.every(w => w.replace(/[^\p{L}]/gu, "").length <= 3));
  };
  (items || []).forEach(x => {
    const row = byId.get(Number(x.id));
    if (!row || x.status === "ok") return;
    // Không hiển thị/ghi nhận các phản hồi vô tác dụng hoặc mảnh từ do AI cắt sai.
    if (isFragment(x.phrase)) return;
    if (normPhrase(x.phrase) === normPhrase(x.replacement)) return;
    if (x.status !== "fix" || Number(x.confidence) < (Number(minConfidence) || 0.85) || !x.phrase || !x.replacement) {
      warnings.push({ id: x.id, phrase: x.phrase, reason: x.reason || "AI không đủ chắc chắn; cần người dùng chọn" }); return;
    }
    const at = row.sentence.indexOf(x.phrase);
    if (at < 0 || /[\r\n]/.test(x.replacement) || x.replacement.length > Math.max(80, x.phrase.length * 4)) {
      warnings.push({ id: x.id, phrase: x.phrase, reason: "Không khớp nguyên văn nên không tự sửa" }); return;
    }
    ops.push({ start: row.start + at, end: row.start + at + x.phrase.length, replacement: x.replacement, id: x.id, phrase: x.phrase });
  });
  ops.sort((a, b) => b.start - a.start).forEach(op => { out = out.slice(0, op.start) + op.replacement + out.slice(op.end); applied.push({ id: op.id, phrase: op.phrase, replacement: op.replacement }); });
  return { text: out, applied: applied.reverse(), warnings };
}
// Liệt kê từ lạ (không phải âm tiết tiếng Việt) chen trong văn bản. Chỉ để cảnh báo / làm đầu vào cho bước tự sửa.
// V12.20: bắt cả từ CÓ DẤU bị ghép lỗi (mươititude, bănnton, bọcampo); trước đây chỉ bắt từ không dấu.
const _LOANWORD_OK = new Set(['mini','micro','notebook','laptop','router','switch','robot','analog','digital','decibel','drap','vest','wifi','internet','online','offline','email','camera','video','radio','taxi','menu','game','show','shop','test','app','sim','usb','pin','tivi','karaoke','cà',
  /* V14.11.3: từ vay mượn/thuật ngữ có nghĩa — Chuẩn hóa KHÔNG được coi là từ lạ */
  'socola','silicon','cabo','vaseline','motor','karate','hamburger','club','champagne','cognac','brandy','tablet','module','cabin','container','pickup','limousine','ampli','server','cloud','hacker','drone','vitamin','protein','calo','canxi','insulin','morphin','cocain','heroin','adrenaline','testosterone','estrogen','hydro','nitơ','ozone','điezen','condom','tampon','crom','carbon','nylon','polyester','cotton','satin','latex','whisky','sofa','remote','inox','bluetooth','massage','casino','yoga','bikini','jeans','sandwich','pizza','vodka','cocktail','lingerie','corset','titan',
  'lube','spandex','gothic','jazz','blues','fitness','laser','serum','spray','mascara','eyeliner','lipstick','hotel','resort','villa','penthouse','sushi','ramen','kimono','geisha','ninja','samurai','tango','salsa','ballet','piano','violin','guitar','opera','saxophone','espresso','cappuccino','latte','whiskey','wine','beer','smartphone','iphone','android','facebook','zalo','youtube','tiktok','google']);
/* V14.11.3: tiếng động/cảm thán — gồm cả biến thể kéo dài chữ (ùmmm, rèèèè, ôiii) */
const _SFX_OK = new Set(['hah','hèm','lengkeng','leng','keng','grừ','gừ','ugh','hng','ngh','nng','nnng','hnn','uhm','ahn','mmm','hic','hức','ực','cạch','xoẹt','phập','bụp','chụt','bốp','ùm','ừm','ưm','ôi','rè','bệt','cọt','cẹt','tách','xịt','rít','rầm','ầm','ào','vút','véo','bộp','bịch','lách','cách','cốc','cộp','khục','khẽ','hự','hừ','hức','hự','ư','ư ử','ưm','hử','hửm']);
function _isSfxVariant(low) {
  if (_SFX_OK.has(low)) return true;
  const col = low.replace(/(\p{L})\1+/gu, '$1');
  if (col !== low && (_SFX_OK.has(col) || _VN_OK.has(col) || _isValidVnSyllable(col))) return true;
  const col2 = low.replace(/(\p{L})\1{2,}/gu, '$1$1');
  return col2 !== low && (_SFX_OK.has(col2) || _isValidVnSyllable(col2));
}
function findStrayWords(text, allowNames, limit) {
  const out = []; const seen = new Set(); const max = Number(limit) || 12;
  const allow = new Set(_normWords((allowNames || []).join(" ")).map(w => w.normalize("NFD").replace(/[\u0300-\u036f]/g, "")));
  const allowExact = new Set(_normWords((allowNames || []).join(" ")));
  const toks = String(text || "").match(/\p{L}+/gu) || [];
  /* V14.3.5: "de" (pinyin 的/得/地) và "then" (tiếng Anh "rồi/sau đó") rò vào truyện. "de" < 4 chữ cái nên bị bỏ qua; "then" là âm tiết Việt hợp lệ ("then cài") nên bị coi là đúng. */
  { const src = String(text || "");
    if (!allow.has("de") && /(?<![\p{L}\p{N}])de(?![\p{L}\p{N}])/u.test(src)) { out.push("de"); seen.add("de"); }
    /* V14.11.3: từ tiếng Anh NGẮN (<4 chữ cái) rò vào văn xuôi, vô nghĩa trong tiếng Việt ("wet", "she", "was"...). Chỉ gắn cờ ca chắc chắn; các từ không phải âm tiết Việt. */
    for (const w of ["wet","yet","she","her","his","you","was","are","but","not","for","and","the","had","has","him","our","out","its"]) {
      if (out.length >= max) break;
      if (allow.has(w) || _LOANWORD_OK.has(w) || seen.has(w)) continue;
      if (new RegExp("(?<![\\p{L}\\p{N}])" + w + "(?![\\p{L}\\p{N}])", "u").test(src)) { out.push(w); seen.add(w); }
    }
    if (!allow.has("then") && out.length < max) {
      for (const m of src.matchAll(/(?<![\p{L}\p{N}])then(?![\p{L}\p{N}])/gu)) {
        const after = src.slice(m.index + 4, m.index + 24), before = src.slice(Math.max(0, m.index - 14), m.index);
        if (/^[ \t]+(?:cài|cửa|chốt|ngang|gài|sắt|máy|khóa|gỗ|tre)(?![\p{L}])/u.test(after) || /(?:cái|chiếc|đóng|cài|gài|chốt|cửa|vặn)[ \t]+$/u.test(before)) continue;
        out.push("then"); seen.add("then"); break;
      }
    }
  }
  for (const t of toks) {
    const low = t.toLowerCase();
    if (seen.has(low)) continue;
    if (_isSfxVariant(low)) continue; // V14.11.3: tiếng động kéo dài chữ
    if (_LOANWORD_OK.has(low)) continue; // V14.3.8: từ vay mượn thông dụng trong tiếng Việt hiện đại (robot, router, notebook, mini...)
    if (/^[A-Za-z]+$/.test(t)) {
      if (t.length < 4) continue;
      if (_VN_OK.has(low) || _VN_SYL.test(low) || _isSoundEffect(low) || allow.has(low)) continue;
    } else {
      // Có dấu tiếng Việt: hợp lệ nếu là một âm tiết đúng cấu trúc. Chữ cái ngoài bảng chữ cái Việt (ü, ñ...) bỏ qua.
      if (t.length < 3 || !/^[\p{Script=Latin}]+$/u.test(t) || !_hasVnDiacritic(t)) continue;
      if (/[^a-zA-ZăâêôơưđĂÂÊÔƠƯĐàáảãạằắẳẵặầấẩẫậèéẻẽẹềếểễệìíỉĩịòóỏõọồốổỗộờớởỡợùúủũụừứửữựỳýỷỹỵÀÁẢÃẠẰẮẲẴẶẦẤẨẪẬÈÉẺẼẸỀẾỂỄỆÌÍỈĨỊÒÓỎÕỌỒỐỔỖỘỜỚỞỠỢÙÚỦŨỤỪỨỬỮỰỲÝỶỸỴ]/.test(t)) continue;
      if (_isValidVnSyllable(low) || _VN_OK.has(low) || allowExact.has(low) || allow.has(low.normalize("NFD").replace(/[\u0300-\u036f]/g, ""))) continue;
    }
    seen.add(low); out.push(t);
    if (out.length >= max) break;
  }
  return out;
}

// V12.20: tìm câu chứa từng từ lỗi để gửi AI sửa. Trả mảng { word, start, end, sentence, before } (không chồng lấn, theo thứ tự xuất hiện).
function locateWordSentences(text, words) {
  const src = String(text || ""); const found = [];
  const isL = (ch) => !!ch && /\p{L}/u.test(ch);
  for (const w of words || []) {
    let from = 0;
    while (from < src.length) {
      const i = src.indexOf(w, from); if (i < 0) break;
      from = i + w.length;
      if (isL(src[i - 1]) || isL(src[i + w.length])) continue;
      let a = i; while (a > 0 && !/[.!?…\n]/.test(src[a - 1])) a--;
      let b = i + w.length; while (b < src.length && !/[.!?…\n]/.test(src[b])) b++;
      while (b < src.length && /[.!?…”"’')]/.test(src[b]) && src[b] !== "\n") b++;
      const sentence = src.slice(a, b).replace(/^\s+/, ""); const start = b - sentence.length;
      found.push({ word: w, start, end: b, sentence, before: src.slice(Math.max(0, start - 160), start).replace(/\s+/g, " ").trim() });
      break; // mỗi từ lỗi xử lý lần xuất hiện đầu tiên; các lần sau sẽ được quét lại ở vòng kế
    }
  }
  found.sort((x, y) => x.start - y.start);
  const out = []; let lastEnd = -1;
  for (const f of found) { if (f.start < lastEnd) { out[out.length - 1].extra = (out[out.length - 1].extra || []).concat(f.word); continue; } out.push(f); lastEnd = f.end; }
  return out;
}

// V12.20: câu sửa của AI chỉ được nhận nếu bỏ từ lỗi, độ dài gần câu gốc, và giữ phần lớn các từ còn lại.
function acceptWordFix(orig, fixed, badWords) {
  const f = String(fixed || "").trim(), o = String(orig || "").trim();
  if (!f || f.length < 8) return false;
  for (const w of badWords || []) if (f.includes(w)) return false;
  if (/[\u3400-\u9FFF\u3040-\u30FF\uAC00-\uD7AF\u0400-\u04FF]/.test(f)) return false;
  const ow = _normWords(o), fw = _normWords(f);
  if (Math.abs(ow.length - fw.length) > 6 || f.length > o.length * 1.5 + 20) return false;
  const bad = new Set((badWords || []).map(w => _normWords(w)[0]));
  const keep = ow.filter(w => !bad.has(w)); if (!keep.length) return true;
  const have = new Set(fw); let hit = 0; keep.forEach(w => { if (have.has(w)) hit++; });
  return hit / keep.length >= 0.7;
}

// V12.20: câu cuối đã kết thúc đúng cách chưa (. ! ? … có thể kèm ngoặc/nháy đóng).
function endsCleanly(text) {
  const t = String(text || "").replace(/[\s*_]+$/, "");
  if (!t) return true;
  return /[.!?…][”"’')\]）»]*$/.test(t) || /[—–]$/.test(t);
}
// V12.20: lùi về câu hoàn chỉnh gần nhất. Giữ lại ít nhất minRatio độ dài; nếu không có chỗ cắt hợp lý thì trả nguyên.
function trimToLastSentence(text, minRatio) {
  const t = String(text || "").replace(/\s+$/, "");
  if (endsCleanly(t)) return { text: t, cut: false };
  const re = /[.!?…][”"’')\]）»]*(?=\s|$)/g; let m, last = -1;
  while ((m = re.exec(t))) last = m.index + m[0].length;
  if (last < 0 || last < t.length * (minRatio || 0.6)) return { text: t, cut: false };
  return { text: t.slice(0, last).replace(/\s+$/, ""), cut: true };
}
// V12.20: lấy "cú chốt / kết chương" mà người dùng ghi trong gợi ý/mệnh lệnh (để nhắc AI dừng đúng chỗ và để khép chương khi bị cụt).
function extractClosingBeat(text) {
  const src = String(text || ""); if (!src.trim()) return "";
  const re = /(ending\s*anchor|điểm\s*neo\s*kết|anchor\s*kết|cú chốt|câu chốt|chốt chương|chốt cuối|kết thúc chương|kết chương|kết bằng|khép chương|cliffhanger)/i;
  const lines = src.split(/\n+/).map(x => x.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) if (re.test(lines[i])) return lines[i].slice(0, 500);
  const sents = src.split(/(?<=[.!?…])\s+/);
  for (let i = sents.length - 1; i >= 0; i--) if (re.test(sents[i])) return sents.slice(i).join(" ").slice(0, 500);
  return "";
}

// V12.24: ENDING-ANCHOR GATE — không coi "đủ số từ" là đã hoàn thành nếu brief còn mốc kết chưa tới.
function extractEndingAnchor(text) {
  const src = String(text || "").trim();
  if (!src) return "";
  const explicit = extractClosingBeat(src);
  if (explicit) return explicit.replace(/^\s*(?:ending\s*anchor|điểm\s*neo\s*kết|anchor\s*kết|cú chốt|câu chốt|chốt chương|chốt cuối|kết thúc chương|kết chương|kết bằng|khép chương|cliffhanger)\s*[:：-]?\s*/i, "").trim();
  const lines = src.split(/\n+/).map(x => x.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "").trim()).filter(Boolean);
  const candidates = lines.filter(x => x.length >= 30 && !/^(?:gợi ý|mệnh lệnh|outline|chapter outline|arc manager)\s*[:：]?$/i.test(x));
  return candidates.length ? candidates[candidates.length - 1].slice(0, 500) : "";
}

// V12.28.3: giữ helper Ending Target ở SHARED-CORE để client và worker luôn đồng bộ.
// Ưu tiên Ending Anchor trong GỢI Ý; nếu không có thì dùng MỆNH LỆNH.
function getEndingTarget(hint, directive) {
  const h = extractEndingAnchor(hint);
  if (h) return h;
  return extractEndingAnchor(directive);
}
function _anchorTokens(s) {
  const stop = new Set(["chương","kết","cuối","sau","trước","đến","rồi","và","là","của","cho","một","những","được","trong","với","này","đó","khi","thì","cũng","đã","sẽ","có","về","theo","nhưng","nếu","vào","ra","từ","tại","mà","lại","để","anh","cô","hắn","nàng","hắn","người"]);
  return String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g,"").replace(/[^a-z0-9\s]/g," ").split(/\s+/).filter(w => w.length >= 3 && !stop.has(w));
}
function endingAnchorReached(text, anchor) {
  const cleanAnchor = String(anchor || "").replace(/^\s*(?:ending\s*anchor|điểm\s*neo\s*kết|anchor\s*kết|cú chốt|câu chốt|chốt chương|chốt cuối|kết thúc chương|kết chương|kết bằng|khép chương|cliffhanger)\s*[:：-]?\s*/i, "");
  const a = _anchorTokens(cleanAnchor);
  if (a.length < 3) return false;
  const full = new Set(_anchorTokens(text));
  const tail = new Set(_anchorTokens(String(text || "").slice(-3500)));
  const hitFull = a.filter(w => full.has(w)).length / a.length;
  const hitTail = a.filter(w => tail.has(w)).length / a.length;
  // Ưu tiên đoạn cuối: một anchor được "đạt" khi các từ khóa cốt lõi đã xuất hiện và đang nằm trong đoạn kết.
  return hitTail >= 0.72 || (hitTail >= 0.58 && hitFull >= 0.82);
}
function endingGateInstruction(anchor) {
  return anchor ? [
    "===== ENDING ANCHOR / ĐIỂM KẾT BẮT BUỘC =====",
    anchor,
    "Đây là MỐC KẾT của chương, không phải gợi ý tùy chọn.",
    "Không được dừng chỉ vì đã đạt số từ. Nếu đoạn hiện tại CHƯA thực hiện mốc này, phải viết tiếp liền mạch cho tới khi hoàn thành mốc.",
    "Được kéo dài các diễn biến đang có bằng cảnh, thoại, nội tâm, phản ứng, chuyển tiếp và hệ quả; CẤM mở arc mới hoặc thêm biến cố lớn chỉ để đủ từ.",
    "Ngay sau khi thực hiện xong mốc kết này thì DỪNG HẲN, không viết thêm hậu cảnh."
  ].join("\n") : "";
}

// ===== V12.17: Quality Gate — phần THUẦN (không gọi AI, không đụng DOM/state toàn cục) =====
// Client và worker cùng dùng các hàm này; phần gọi AI / dựng prompt vẫn nằm riêng ở từng nơi.
const GATE_MAX_ATTEMPTS = 5;          // tối đa số lần chấm (và sửa) cho một chương (V12.32.12: 3 → 5)
const GATE_DEFAULT_ATTEMPTS = 5;     // mặc định; giá trị lưu cũ = 3 (mặc định cũ, không có ô chỉnh trên giao diện) cũng được nâng lên 5
const GATE_MAX_VERSIONS = 3;          // số bản gốc giữ lại trong chapter.versions
const GATE_MIN_REWRITE_RATIO = 0.6;   // bản sửa ngắn hơn 60% bản gốc bị từ chối

function gateItemText(x) { return typeof x === "string" ? x : ((x && (x.description || x.problem)) || JSON.stringify(x)); }

function gateMaxAttempts(v) { const n = Number(v); const eff = (!n || n === 3) ? GATE_DEFAULT_ATTEMPTS : n; return Math.max(1, Math.min(GATE_MAX_ATTEMPTS, eff)); }

// V14.1.5: lỗi cảnh chỉ là THIẾU CÂU CHUYỂN CẢNH (nhảy địa điểm/thời gian) hay là NGƯỜI VẮNG MẶT nói/làm? Chỉ loại thứ hai mới là lỗi nặng.
function sceneTransitionOnly(text) {
  const t = String(text || "").toLowerCase();
  if (!t.trim()) return false;
  const transition = /chuyển cảnh|đột ngột|không có (câu|mô tả)|không có dòng|thiếu (câu|mô tả)|nhảy (từ|sang|địa điểm|thời gian)|không (rõ|thấy) (cách|việc) (di chuyển|đến)|xuất hiện (ở|tại|trong)/.test(t);
  const absent = /không có mặt|đã rời (đi|khỏi cảnh)|đã đi khỏi|đã cúp máy|đã bị đưa đi|lời thoại[^|]{0,40}(cảnh cũ|lẫn)|(nói|trả lời|phản ứng|lên tiếng|chen vào)[^|]{0,60}(khi|dù|lúc)[^|]{0,40}(không có mặt|đã rời|chưa (đến|tới)|vắng)/.test(t);
  return transition && !absent;
}
// Chuẩn hoá kết quả Auditor → review có verdict cuối cùng. Trả null nếu obj không phải object JSON.
// opts: { maxMainEvents, maxNamedCharacters, passScore, softFailScore, extraHard: string[], now }
/* V14.5.14: Auditor hay nhét NHẬN XÉT "KHÔNG CÓ LỖI" vào danh sách lỗi ("… nên không phải lỗi continuity", "hợp lý", "đúng trình tự", "đã đúng"). Các dòng đó vào luồng AI tự sửa
   làm model sửa nhầm chỗ đang đúng. Chỉ bỏ dòng có kết luận "không lỗi" VÀ không chứa từ chỉ lỗi thật (thiếu/sai/mâu thuẫn/lặp/…), nên dòng lỗi thật không bị nuốt. */
function isNoopAuditNote(text) {
  const t = String(text || '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (!t) return false;
  const ok = /(không phải (?:là )?(?:một )?lỗi|không (?:có )?lỗi|không có vấn đề|không cần sửa|hợp lý|đúng trình tự|đã đúng|đúng như outline|đạt yêu cầu|nên không phải)/.test(t);
  if (!ok) return false;
  const bad = /(không hợp lý|bất hợp lý|chưa hợp lý|không đúng|chưa đúng|không đạt|sai lệch|trái |thiếu|sai |sai\.|mâu thuẫn|vi phạm|bỏ sót|bị lặp|lặp lại|nhầm|không khớp|chưa (?:thấy|có|viết|thực hiện|rõ)|thừa|lỗi nặng|nên (?:sửa|thêm|bổ sung|viết lại)|cần (?:sửa|thêm|bổ sung|viết lại))/.test(t);
  return !bad;
}
function evaluateReview(obj, opts) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  opts = opts || {};
  const maxEv = Number(opts.maxMainEvents) || 3, maxCh = Number(opts.maxNamedCharacters) || 6;
  const passScore = Number(opts.passScore) || 90, softScore = Number(opts.softFailScore) || 75;
  const arr = (v, n) => (Array.isArray(v) ? v.slice(0, n) : []);
  // Một số Auditor đặt câu kiểm tra đạt vào hardFailures dù đây không phải lỗi.
  // Không để dòng "Không có lỗi continuity mức cao..." làm nhiễu Gate/UI.
  const hard = arr(obj.hardFailures, 20).filter(x => !/^\s*Không có lỗi continuity mức cao/i.test(gateItemText(x)) && !isNoopAuditNote(gateItemText(x)));
  const noiseDropped = (Array.isArray(obj.warnings) ? obj.warnings.slice(0, 20) : []).filter(x => isNoopAuditNote(gateItemText(x))).length + (Array.isArray(obj.hardFailures) ? obj.hardFailures.slice(0, 20).length : 0) - hard.length;
  /* V14.5.9: AI Auditor hay báo "Thiếu sự kiện/beat bắt buộc" dù chương đã viết ý đó bằng câu chữ khác -> chỉ CẢNH BÁO, không HARD_FAIL
     (viết lại không hết lỗi). Bật lại chặn cứng bằng opts.strictBeats. */
  const beatWarn = [];
  if (!opts.strictBeats) {
    const isMissingBeat = x => /(thiếu|chưa (?:thấy|thực hiện|có|viết)|bỏ sót|không (?:có|thấy)).{0,60}(sự kiện|beat|\[R\d|mốc|ý của outline)|(sự kiện|beat|\[R\d).{0,60}(bắt buộc|còn thiếu|thiếu bằng chứng)|Outline chương \d+ chưa thực hiện đủ/i.test(gateItemText(x));
    for (let i = hard.length - 1; i >= 0; i--) if (isMissingBeat(hard[i])) beatWarn.unshift(gateItemText(hard.splice(i, 1)[0]));
  }
  (opts.extraHard || []).forEach(m => hard.push(m));
  if (Number(obj.mainEventCount) > maxEv) hard.push("Vượt ngân sách sự kiện: " + obj.mainEventCount + " > " + maxEv);
  if (Number(obj.namedCharacterCount) > maxCh) hard.push("Vượt số nhân vật có tên: " + obj.namedCharacterCount + " > " + maxCh);
  if (obj.unauthorizedImportantCharacter) hard.push("Có nhân vật mới quan trọng không được outline/brief cho phép.");
  if (obj.knowledgeViolation) hard.push("Vi phạm Knowledge Ledger / nhân vật biết thông tin chưa thể biết.");
  if (obj.retcon) hard.push("Có dấu hiệu retcon canon đã xác nhận.");
  const softCreative = [];
  if (obj.stagnation) {
    const sn = (Array.isArray(obj.stagnationNotes) ? obj.stagnationNotes : []).slice(0, 2).map(x => typeof x === "string" ? x : (x && (x.description || x.problem)) || "").filter(Boolean).join(" | ");
    softCreative.push("Gợi ý (không bắt buộc, không tự viết lại): chương ít biến chuyển hoặc có cảnh lặp/kéo dài" + (sn ? ": " + sn : ".") + " Chương thiên về sinh hoạt/đối thoại/tâm lý/không khí vẫn hợp lệ nếu đó là ý đồ.");
  }
  if (obj.arcStall) {
    const an2 = (Array.isArray(obj.arcNotes) ? obj.arcNotes : []).slice(0, 2).map(x => typeof x === "string" ? x : (x && (x.description || x.problem)) || "").filter(Boolean).join(" | ");
    softCreative.push("Gợi ý (không bắt buộc, không tự viết lại): chương có vẻ chưa đẩy Arc/Outline tiến thêm — chỉ cần xử lý nếu đó không phải ý đồ nhịp chậm; beat bắt buộc của Outline vẫn được kiểm riêng" + (an2 ? ": " + an2 : "."));
  }
  const sceneWarn = [];
  if (obj.sceneViolation) {
    const sn2 = (Array.isArray(obj.sceneNotes) ? obj.sceneNotes : []).slice(0, 3).map(x => typeof x === "string" ? x : (x && (x.description || x.problem)) || "").filter(Boolean).join(" | ");
    // V14.1.5: Auditor hay ghi cùng một lỗi cảnh hai lần (một dòng "sceneViolation: ..." trong hardFailures + cờ sceneViolation) => chương bị đếm 2 lỗi nặng.
    const isSceneItem = x => /^\s*(sceneViolation\b|Lỗi cảnh\/người có mặt)/i.test(gateItemText(x));
    const sceneItems = hard.filter(isSceneItem).map(gateItemText);
    const sceneText = sceneItems.concat(sn2).join(" | ");
    for (let i = hard.length - 1; i >= 0; i--) if (isSceneItem(hard[i])) hard.splice(i, 1);
    // Chỉ thiếu câu chuyển cảnh/nhảy địa điểm (không có ai nói/làm khi vắng mặt) => cảnh báo, không phải lỗi nặng; viết lại bằng vá chèn câu chuyển cảnh.
    if (sceneTransitionOnly(sceneText)) sceneWarn.push("Thiếu câu chuyển cảnh (không có nhân vật nào nói/làm khi vắng mặt)" + (sceneText ? ": " + sceneText.replace(/^\s*sceneViolation:\s*/i, "").slice(0, 600) : "."));
    else hard.push("Lỗi cảnh/người có mặt: nhân vật tự xuất hiện hoặc nói khi không có mặt/đã rời đi, hoặc lẫn cảnh" + (sceneText ? ": " + sceneText.slice(0, 900) : "."));
  }
  if (obj.profileViolation) {
    const pv = (Array.isArray(obj.profileViolations) ? obj.profileViolations : []).slice(0, 3).map(x => typeof x === "string" ? x : (x && (x.description || x.problem)) || "").filter(Boolean).join(" | ");
    hard.push("Nhân vật hành xử/nói vượt thiết lập hồ sơ (địa vị, nghề, quyền hạn, năng lực, kiến thức, cách nói)" + (pv ? ": " + pv : "."));
  }
  if (obj.genderAnatomyMismatch) {
    const ga = (Array.isArray(obj.genderAnatomyNotes) ? obj.genderAnatomyNotes : []).slice(0, 3).map(x => typeof x === "string" ? x : (x && (x.description || x.problem || x.character)) || "").filter(Boolean).join(" | ");
    hard.push("Nhầm giải phẫu/đặc điểm sinh học giữa các giới theo hồ sơ nhân vật" + (ga ? ": " + ga : "."));
  }
  const timeWarn = softCreative.slice();   // V14.11.2: gợi ý sáng tác chỉ là cảnh báo, không bao giờ thành lỗi nặng/viết lại tự động
  /* V14.2: văn "liệt kê hành động" và kết chương không có móc chỉ là CẢNH BÁO mềm (không chặn Sync); dùng để gợi ý sửa/viết lại tay. */
  if (obj.listLikeProse) {
    const ln = (Array.isArray(obj.listLikeNotes) ? obj.listLikeNotes : []).slice(0, 2).map(x => typeof x === "string" ? x : (x && (x.description || x.problem)) || "").filter(Boolean).join(" | ");
    timeWarn.push("Văn như liệt kê hành động nối nhau, thiếu cảm xúc/quyền lực đan xen" + (ln ? ": " + ln : "."));
  }
  if (obj.weakHook) {
    const hn = (Array.isArray(obj.hookNotes) ? obj.hookNotes : []).slice(0, 2).map(x => typeof x === "string" ? x : (x && (x.description || x.problem)) || "").filter(Boolean).join(" | ");
    timeWarn.push("Kết chương chưa có móc (lệnh mới/nguy cơ bị phát hiện/ham muốn chưa thỏa/phụ thuộc hơn)" + (hn ? ": " + hn : "."));
  }
  if (obj.timeStagnation) {
    const tn = (Array.isArray(obj.timeNotes) ? obj.timeNotes : []).slice(0, 2).map(x => typeof x === "string" ? x : (x && (x.description || x.problem)) || "").filter(Boolean).join(" | ");
    timeWarn.push("Thời gian truyện bất nhất hoặc đứng yên" + (tn ? ": " + tn : "."));
  }
  if (obj.appearanceVague) {
    const an = (Array.isArray(obj.appearanceNotes) ? obj.appearanceNotes : []).slice(0, 3).map(x => typeof x === "string" ? x : (x && (x.description || x.name)) || "").filter(Boolean).join(" | ");
    timeWarn.push("Miêu tả ngoại hình chung chung, thiếu kích thước/chi tiết cụ thể" + (an ? ": " + an : "."));
  }
  const score = Math.max(0, Math.min(100, Number(obj.score) || 0));
  const verdict = hard.length ? "HARD_FAIL" : (score >= passScore ? "PASS" : (score >= softScore ? "SOFT_FAIL" : "HARD_FAIL"));
  return Object.assign({}, obj, {
    score, verdict, hardFailures: hard,
    dimensions: obj.dimensions && typeof obj.dimensions === "object" ? obj.dimensions : {},
    warnings: arr(obj.warnings, 20).filter(x => !isNoopAuditNote(gateItemText(x))).concat(beatWarn, sceneWarn, timeWarn, opts.extraWarnings || []), noiseDropped: Math.max(0, noiseDropped), suggestions: arr(obj.suggestions, 20), rewriteInstructions: arr(obj.rewriteInstructions, 12),
    reviewedAt: opts.now || Date.now()
  });
}

// Hướng sửa gửi cho Writer: ưu tiên rewriteInstructions, nếu trống thì dùng hardFailures.
function rewriteInstructionsText(review) {
  review = review || {};
  const ins = (review.rewriteInstructions || []).join("\n");
  return ins || (review.hardFailures || []).map(gateItemText).join("\n");
}

// Bản sửa có được phép thay bản thảo không? (không rỗng, không ngắn bất thường)
function checkRewriteAcceptable(oldWc, newText, newWc) {
  if (!String(newText || "").trim() || newWc < Math.max(20, Math.floor(oldWc * GATE_MIN_REWRITE_RATIO)))
    return { ok: false, reason: "Bản sửa quá ngắn/rỗng (" + newWc + " từ so với " + oldWc + ")" };
  return { ok: true };
}

// ===== V12.32.10: SỬA CỤC BỘ (patch) — AI chỉ trả các đoạn cần xoá/thêm/thay, app tự ghép vào bản thảo =====
// Lý do: viết lại cả chương dài thường bị cắt/tóm tắt (vd 1159/5309 từ) → Gate từ chối bản sửa. Vá cục bộ không có rủi ro đó.
const PATCH_MAX_COUNT = 12;            // tối đa số thao tác vá một lượt
const PATCH_MIN_RATIO = 0.6;           // sau vá, chương ngắn hơn 60% bản gốc bị từ chối
const PATCH_MAX_RATIO = 1.35;          // sau vá, chương dài hơn 135% bản gốc bị từ chối
function buildPatchPrompt(p) {
  p = p || {};
  const rv = p.review || {};
  return [
    "VÁ CỤC BỘ BẢN THẢO CHƯƠNG " + p.chapterNumber + " THEO QUALITY REVIEW.",
    "KHÔNG viết lại cả chương. Chỉ trả về danh sách thao tác nhỏ để app tự ghép vào bản thảo. Phần không nhắc đến sẽ được giữ nguyên 100%.",
    "Chỉ sửa đúng các lỗi được nêu. Không thêm sự kiện chính mới, không tạo nhân vật quan trọng mới. Giữ POV, xưng hô, giọng văn.",
    "ƯU TIÊN TUYỆT ĐỐI: OUTLINE/CONTRACT luôn thắng HƯỚNG SỬA. Bỏ qua mọi gợi ý nào xoá/thay/làm nhẹ beat, sự kiện hoặc lời thoại bắt buộc của Outline, hoặc thêm cảnh/tuyến ngoài Outline; chỉ áp dụng phần sửa cách viết, lặp, chuyển cảnh, thiếu beat.",
    p.storyControl || "",
    p.characterLock || "",
    (p.contractLabel || "OUTLINE/CONTRACT") + ":\n" + (p.contract || ""),
    p.context ? "CANON CONTEXT:\n" + compactGateContext(p.context, 6000, false) : "",
    p.prevEnding ? "ĐOẠN KẾT CHƯƠNG TRƯỚC (cảnh mở đầu chương này PHẢI nối tiếp đúng địa điểm / thời điểm / người có mặt ở đây — đây là sự thật, không được tự bịa địa điểm khác):\n" + String(p.prevEnding).slice(-1500) + unfinishedHotSceneNote(p.prevEnding) : "",
    (rv.alreadyFixed && rv.alreadyFixed.length) ? "LỖI ĐÃ SỬA Ở VÒNG TRƯỚC — GIỮ NGUYÊN các chỗ đã sửa, tuyệt đối không làm hỏng hoặc hoàn tác:\n- " + rv.alreadyFixed.join("\n- ") : "",
    "LỖI CẦN SỬA:\n" + (rv.hardFailures || []).concat((rv.warnings || []).slice(0, 8)).map(gateItemText).join("\n"),
    "HƯỚNG SỬA ƯU TIÊN (chỉ áp dụng phần KHÔNG mâu thuẫn Outline/Contract; mâu thuẫn thì Outline thắng):\n" + rewriteInstructionsText(rv),
    "ĐỊNH DẠNG TRẢ VỀ — CHỈ MỘT JSON, không markdown, không giải thích:",
    '{"patches":[{"op":"replace|delete|insert_after|insert_before|insert_before_end|insert_start|insert_end","find":"...","from":"...","to":"...","which":1,"text":"..."}]}',
    "QUY TẮC:",
    "- find / from / to: chép NGUYÊN VĂN từ bản thảo, 6–25 từ liên tiếp, nằm trong một đoạn. Không sửa dấu, không đổi dấu câu.",
    "- Xoá/thay một đoạn dài: dùng from (6–12 từ đầu đoạn) + to (6–12 từ cuối đoạn), không chép cả đoạn. Xoá/thay một câu ngắn: dùng find.",
    '- Nếu find/from xuất hiện nhiều lần (đoạn bị lặp), thêm which = số thứ tự lần xuất hiện cần tác động (1, 2, 3...) hoặc "last" cho lần cuối. Muốn xoá bản lặp ở cuối chương thì which = "last".',
    "- replace: thay đoạn tìm được bằng text. delete: xoá, không có text. insert_after / insert_before: chèn text (câu chuyển cảnh tự nhiên, chi tiết bổ sung…) sau/trước find. insert_before_end: chèn một cảnh còn thiếu ngay trước đoạn kết cuối cùng, KHÔNG cần find — ưu tiên dùng cho beat/biến cố Outline bị bỏ sót. insert_start / insert_end: chèn ở đầu / cuối chương, không cần find.",
    "- Nếu QUALITY REVIEW nói thiếu một beat/sự kiện bắt buộc nhưng không có câu neo chắc chắn, dùng insert_before_end thay vì bịa find. Cảnh mới phải nối tự nhiên với đoạn trước và không viết lại đoạn kết.",
    p.retryNote ? ("RETRY VÁ — lượt trước không ghép được patch. Với mọi [R] thiếu, BẮT BUỘC dùng insert_before_end có text là cảnh ngắn hoàn chỉnh; không dùng find [R1]/[R2] hoặc tên beat vì các mã đó thường không nằm trong bản thảo. Chỉ dùng replace/insert_after khi find là câu nguyên văn chắc chắn trong BẢN THẢO. Lý do lượt trước: " + p.retryNote) : "",
    "- text: văn xuôi tiếng Việt thuần, không đánh dấu, không ghi chú. Câu chuyển cảnh chỉ 1–3 câu.",
    p.prevEnding ? "- Khi sửa lỗi nối cảnh/địa điểm: đọc ĐOẠN KẾT CHƯƠNG TRƯỚC, rồi viết câu chuyển cảnh nối đúng từ chỗ đó vào cảnh mở đầu của bản thảo (ví dụ chương trước kết ở hành lang thì phải có hành động đi tiếp/mở cửa/bước vào trước khi tả cảnh trong phòng). Không dời cảnh sang địa điểm mới nào khác." : "",
    "- Chi tiết thêm vào (ngoại hình, đồ vật, thời gian) phải khớp CANON CONTEXT và hồ sơ nhân vật, không mâu thuẫn với phần còn lại của chương.",
    "- KHÔNG thêm câu/dòng báo ngày giờ như một nhãn ở đầu hoặc cuối chương. Nếu cần sửa lỗi thời gian, lồng chi tiết thời gian vào mạch kể (ánh sáng, việc đang làm, một mệnh đề chuyển) như văn xuôi thuần túy.",
    "- Tối đa " + PATCH_MAX_COUNT + " thao tác. Mỗi lỗi một thao tác ngắn nhất có thể.",
    "BẢN THẢO HIỆN TẠI:\n" + (p.draft || "")
  ].filter(Boolean).join("\n\n");
}
// Đọc JSON do AI trả về (chịu được ```json … ``` và chữ thừa quanh JSON). Trả mảng patch hoặc null.
function parsePatchResponse(raw) {
  const s = String(raw || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim();
  const tryParse = t => { try { return JSON.parse(t); } catch (_) { return undefined; } };
  let obj = tryParse(s);
  if (obj === undefined) { const a = s.indexOf("{"), b = s.lastIndexOf("}"); if (a >= 0 && b > a) obj = tryParse(s.slice(a, b + 1)); }
  if (obj === undefined) { const a = s.indexOf("["), b = s.lastIndexOf("]"); if (a >= 0 && b > a) obj = tryParse(s.slice(a, b + 1)); }
  const arr = Array.isArray(obj) ? obj : (obj && Array.isArray(obj.patches) ? obj.patches : null);
  return arr ? arr.filter(x => x && typeof x === "object").slice(0, PATCH_MAX_COUNT) : null;
}
// Tìm mọi vị trí của snippet: khớp nguyên văn trước, không được thì khớp linh hoạt khoảng trắng/xuống dòng.
function _patchLocate(text, snippet, fromPos) {
  const sn = String(snippet || "").trim(); if (!sn) return [];
  const out = []; let i = text.indexOf(sn, fromPos || 0);
  while (i >= 0) { out.push({ start: i, end: i + sn.length }); i = text.indexOf(sn, i + sn.length); }
  if (out.length) return out;
  const re = new RegExp(sn.split(/\s+/).map(w => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+"), "g");
  re.lastIndex = fromPos || 0; let m;
  while ((m = re.exec(text))) { out.push({ start: m.index, end: m.index + m[0].length }); if (m[0].length === 0) re.lastIndex++; }
  return out;
}
function _patchPick(hits, which) {
  if (!hits.length) return { err: "không tìm thấy đoạn trong bản thảo" };
  const w = String(which === undefined || which === null ? "" : which).toLowerCase();
  if (w === "last") return { hit: hits[hits.length - 1] };
  const n = Number(w);
  if (n >= 1) return n <= hits.length ? { hit: hits[n - 1] } : { err: "which=" + n + " nhưng chỉ có " + hits.length + " chỗ khớp" };
  if (hits.length > 1) return { err: "đoạn khớp " + hits.length + " chỗ (cần which)" };
  return { hit: hits[0] };
}
// Ghép các patch vào văn bản. Trả { text, applied, skipped:[{index,reason}] }. Patch lỗi bị bỏ qua, không làm hỏng cả lượt.
function applyChapterPatches(text, patches) {
  let cur = String(text || ""); const skipped = []; let applied = 0;
  (Array.isArray(patches) ? patches : []).slice(0, PATCH_MAX_COUNT).forEach((p, index) => {
    const op = String((p && p.op) || "").toLowerCase(), add = String((p && p.text) || "").trim();
    const skip = r => skipped.push({ index, reason: op + ": " + r });
    if (op === "insert_start") { if (!add) return skip("thiếu text"); cur = add + "\n\n" + cur.replace(/^\s+/, ""); applied++; return; }
    if (op === "insert_end") { if (!add) return skip("thiếu text"); cur = cur.replace(/\s+$/, "") + "\n\n" + add; applied++; return; }
    if (op === "insert_before_end") {
      if (!add) return skip("thiếu text");
      const trimmed = cur.replace(/\s+$/, "");
      const cut = trimmed.lastIndexOf("\n\n");
      if (cut <= 0) { cur = trimmed + "\n\n" + add; applied++; return; }
      cur = trimmed.slice(0, cut) + "\n\n" + add + "\n\n" + trimmed.slice(cut + 2);
      applied++; return;
    }
    if (!["replace", "delete", "insert_after", "insert_before"].includes(op)) return skip("thao tác không hợp lệ");
    if (op !== "delete" && !add) return skip("thiếu text");
    let start, end;
    if (p.from && p.to && (op === "replace" || op === "delete")) {
      const a = _patchPick(_patchLocate(cur, p.from), p.which); if (a.err) return skip("from: " + a.err);
      const bh = _patchLocate(cur, p.to, a.hit.end).filter(h => h.start >= a.hit.start);
      if (!bh.length) return skip("to: không tìm thấy phía sau from");
      start = a.hit.start; end = bh[0].end;
      if (end - start > cur.length * 0.4) return skip("đoạn from→to quá dài (>40% chương)");
    } else {
      const f = p.find || p.from; if (!f) return skip("thiếu find");
      const a = _patchPick(_patchLocate(cur, f), p.which); if (a.err) return skip(a.err);
      start = a.hit.start; end = a.hit.end;
    }
    if (op === "replace") cur = cur.slice(0, start) + add + cur.slice(end);
    else if (op === "delete") cur = cur.slice(0, start) + cur.slice(end);
    else if (op === "insert_after") {
      let e2 = end; while (e2 < cur.length && /[.!?…”"’')\]]/.test(cur[e2])) e2++;   // neo thiếu dấu chấm/ngoặc đóng cuối đoạn vẫn tính là cuối đoạn
      const para = e2 >= cur.length || cur[e2] === "\n", at = para ? e2 : end;
      cur = cur.slice(0, at) + (para ? "\n\n" : " ") + add + cur.slice(at);
    } else {
      let s2 = start; while (s2 > 0 && /["“‘'(\[—\- \t]/.test(cur[s2 - 1])) s2--;          // neo thiếu ngoặc mở/gạch thoại đầu đoạn vẫn tính là đầu đoạn
      const para = s2 === 0 || cur[s2 - 1] === "\n", at = para ? s2 : start;
      cur = cur.slice(0, at) + add + (para ? "\n\n" : " ") + cur.slice(at);
    }
    applied++;
  });
  cur = cur.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return { text: cur, applied, skipped };
}
// Bản vá có được thay bản thảo không? (đã ghép ≥1 patch, độ dài không lệch quá nhiều)
function checkPatchAcceptable(oldText, res) {
  const oldWc = countWords(oldText), newWc = countWords(res && res.text);
  if (!res || !res.applied) return { ok: false, reason: "không có thao tác vá nào ghép được" + (res && res.skipped && res.skipped.length ? " (" + res.skipped.slice(0, 2).map(s => s.reason).join("; ") + ")" : "") };
  if (newWc < Math.max(20, Math.floor(oldWc * PATCH_MIN_RATIO))) return { ok: false, reason: "bản vá làm chương ngắn bất thường (" + newWc + " từ so với " + oldWc + ")" };
  if (newWc > Math.ceil(oldWc * PATCH_MAX_RATIO)) return { ok: false, reason: "bản vá làm chương dài bất thường (" + newWc + " từ so với " + oldWc + ")" };
  return { ok: true, wordCount: newWc };
}

// V12.45: sửa theo vùng — dùng khi câu neo của patch không ghép được và chương quá dài để viết lại toàn bộ.
// AI chỉ trả hai mốc nguyên văn + phần thay thế; app tự tìm vùng và giữ nguyên phần còn lại.
function buildSegmentRepairPrompt(p) {
  p = p || {}; const rv = p.review || {};
  return [
    "SỬA THEO VÙNG BẢN THẢO CHƯƠNG " + p.chapterNumber + " THEO QUALITY REVIEW.",
    "Không viết lại cả chương. Chọn đúng MỘT vùng nhỏ nhất chứa lỗi được nêu (thường 1 cảnh hoặc 2–8 đoạn), rồi viết lại chỉ vùng đó.",
    "Nếu lỗi là tuyến phụ/nhân vật mới làm lệch Arc, được phép thay toàn bộ vùng đó bằng một đoạn cầu nối hoặc cảnh đúng Outline; không cố giữ tuyến sai. Không thêm nhân vật/tuyến mới.",
    p.storyControl || "", p.characterLock || "",
    (p.contractLabel || "OUTLINE/CONTRACT") + ":\n" + (p.contract || ""),
    p.context ? "CANON CONTEXT:\n" + compactGateContext(p.context, 5000, false) : "",
    "LỖI CẦN SỬA:\n" + (rv.hardFailures || []).concat((rv.warnings || []).slice(0, 8)).map(gateItemText).join("\n"),
    "HƯỚNG SỬA (chỉ áp dụng phần KHÔNG mâu thuẫn Outline/Contract; mâu thuẫn thì Outline thắng):\n" + rewriteInstructionsText(rv),
    "Với lỗi style/pacing: ưu tiên rút gọn câu dài, bỏ lặp ý/triết lý, tăng nhịp; không xóa sự kiện cần thiết.",
    "ĐỊNH DẠNG — chỉ trả đúng một JSON, không markdown:",
    '{"start":"8–24 từ NGUYÊN VĂN ở đầu vùng cần sửa","end":"8–24 từ NGUYÊN VĂN ở cuối vùng cần sửa","replacement":"toàn bộ văn xuôi mới thay cho vùng đó"}',
    "QUY TẮC MỐC:",
    "- start và end phải chép đúng từng chữ từ BẢN THẢO, không dùng mã [R], mô tả vị trí hoặc câu tự chế.",
    "- start phải đứng trước end; vùng thay thế không quá khoảng 30% chương.",
    "- replacement phải là văn xuôi tiếng Việt thuần, nối mượt với phần trước/sau; không ghi chú, không tiêu đề; với tuyến drift phải chuyển về đúng Arc/Outline.",
    "- Với cảnh bị dài, replacement có thể ngắn hơn bản cũ nhưng vẫn phải giữ nguyên nguyên nhân–kết quả và điểm kết.",
    "BẢN THẢO HIỆN TẠI:\n" + (p.draft || "")
  ].filter(Boolean).join("\n\n");
}
function parseSegmentRepairResponse(raw) {
  const s = String(raw || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim();
  let obj; try { obj = JSON.parse(s); } catch (_) {
    const a = s.indexOf("{"), b = s.lastIndexOf("}");
    if (a >= 0 && b > a) { try { obj = JSON.parse(s.slice(a, b + 1)); } catch (__) {} }
  }
  if (!obj || typeof obj !== "object") return null;
  const start = String(obj.start || obj.startMarker || "").trim();
  const end = String(obj.end || obj.endMarker || "").trim();
  const replacement = String(obj.replacement || obj.text || "").trim();
  return start && end && replacement ? { start, end, replacement } : null;
}
function applySegmentRepair(text, repair) {
  const src = String(text || ""), r = repair || {};
  const sh = _patchLocate(src, r.start), eh = _patchLocate(src, r.end);
  if (!sh.length) return { ok: false, reason: "start: không tìm thấy mốc đầu vùng" };
  if (!eh.length) return { ok: false, reason: "end: không tìm thấy mốc cuối vùng" };
  const start = sh[0].start;
  const after = eh.filter(x => x.start >= start);
  if (!after.length) return { ok: false, reason: "mốc cuối nằm trước mốc đầu" };
  const end = after[0].end;
  if (end <= start || end - start > src.length * 0.30) return { ok: false, reason: "vùng sửa quá rộng hoặc không hợp lệ" };
  const replacement = String(r.replacement || "").trim();
  if (countWords(replacement) < 20) return { ok: false, reason: "phần thay thế quá ngắn" };
  const out = (src.slice(0, start) + replacement + src.slice(end)).replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  const oldWc = countWords(src), newWc = countWords(out);
  if (newWc < Math.floor(oldWc * 0.85) || newWc > Math.ceil(oldWc * 1.15)) return { ok: false, reason: "sửa theo vùng làm thay đổi tổng độ dài quá mạnh (" + newWc + "/" + oldWc + " từ)" };
  return { ok: true, text: out, wordCount: newWc, start: r.start, end: r.end };
}

// ===== V12.32.13: GIỚI HẠN OUTPUT & MỞ RỘNG CHƯƠNG BẰNG CHÈN ĐOẠN (không viết lại cả chương) =====
// Mọi lệnh gọi AI bị chặn ở AI_MAX_OUTPUT_TOKENS token output (provider ~8192). Chương dài (vd 5000+ từ ≈ 9–11k token)
// KHÔNG thể được "viết lại toàn bộ" trong một lệnh gọi → bị cắt/tóm tắt. Thay vào đó AI chỉ viết các đoạn mới cần chèn.
const AI_MAX_OUTPUT_TOKENS = 18000;   // V14.7.60: người dùng nâng (trước 7800). CHƯA kiểm giới hạn thật của provider/model — nếu API báo lỗi 400 về max_tokens thì hạ về 8000.
const WHOLE_REWRITE_TOKENS = 7800;   // V14.7.59: viết lại/mở rộng CẢ chương trong một lệnh vẫn dùng trần cũ để không bỏ qua đường chia đoạn an toàn
function estimateOutputTokens(text) { return Math.ceil(String(text || "").length / 3); }   // ước lượng thô cho tiếng Việt
function wholeRewriteFits(text) {
  const est = Math.ceil(estimateOutputTokens(text) * 1.12);
  return { fits: est <= Math.floor(WHOLE_REWRITE_TOKENS * 0.9), est, cap: WHOLE_REWRITE_TOKENS };
}
function expandMaxTokens(needWords) { return Math.max(1500, Math.min(WHOLE_REWRITE_TOKENS, Math.ceil(Math.max(0, Number(needWords) || 0) * 2.6) + 1200)); }
function buildExpandInsertPrompt(o) {
  const wc = o.wc, need = Math.max(150, Math.ceil(o.goal * 1.04 - wc)), room = Math.max(0, o.maxWords - wc);
  const brief = [o.directive ? ("MỆNH LỆNH: " + String(o.directive).trim()) : "", o.hint ? ("GỢI Ý: " + String(o.hint).trim()) : ""].filter(Boolean).join("\n");
  return [
    "BẮT BUỘC NGÔN NGỮ: 100% TIẾNG VIỆT CÓ DẤU.",
    "MỞ RỘNG CHƯƠNG BẰNG CÁCH CHÈN THÊM ĐOẠN. Bản hiện tại " + wc + " từ, CHƯA ĐỦ độ dài: cần tối thiểu " + o.goal + " từ (mục tiêu " + o.target + ", tuyệt đối không vượt " + o.maxWords + "). Cần THÊM khoảng " + need + " từ (tối đa " + room + " từ).",
    "KHÔNG viết lại chương. Giữ nguyên 100% văn bản hiện có. Chỉ viết các ĐOẠN MỚI để chèn vào những chỗ chương đang kể lướt/thiếu chi tiết, và nêu chỗ chèn.",
    "CÁCH LÀM: chọn 4–8 chỗ khác nhau; mỗi chỗ viết 1–3 đoạn mới (không khí/bối cảnh, hành động từng bước, hội thoại, nội tâm, giác quan, phản ứng và hệ quả), cùng giọng văn, POV, xưng hô, nối mượt với câu trước và sau chỗ chèn.",
    "CẤM: thêm biến cố lớn, nhân vật quan trọng mới, arc mới; lặp ý hoặc độn chữ; mâu thuẫn với phần có sẵn; chèn sau câu cuối chương hoặc đổi điểm kết chương; ghi chú/giải thích.",
    o.style || "",
    brief ? ("===== KẾ HOẠCH NGƯỜI DÙNG (không đổi) =====\n" + brief + (o.closing ? ("\nENDING ANCHOR: " + o.closing) : "") + "\n===== HẾT =====") : "",
    "ĐỊNH DẠNG TRẢ VỀ — chỉ dùng đúng định dạng này, lặp lại cho từng chỗ chèn, không lời dẫn:",
    ">>> SAU: <chép NGUYÊN VĂN 6–20 từ CUỐI của một đoạn có sẵn, đúng từng chữ, không sửa dấu>",
    "<các đoạn mới, cách nhau một dòng trống>",
    ">>> TRƯỚC: <chép NGUYÊN VĂN 6–20 từ ĐẦU của một đoạn có sẵn>",
    "<các đoạn mới>",
    "Mỗi chỗ chèn dùng cụm neo khác nhau và duy nhất trong chương. Không chèn sau đoạn cuối cùng của chương.",
    "===== BẢN HIỆN TẠI (" + wc + " từ) =====",
    String(o.text || ""),
    "===== HẾT BẢN HIỆN TẠI ====="
  ].filter(Boolean).join("\n");
}
// Đọc các khối ">>> SAU: <neo>" / ">>> TRƯỚC: <neo>" + đoạn mới. Không dùng JSON để khỏi vỡ vì dấu ngoặc kép trong lời thoại.
function parseInsertBlocks(raw) {
  const re = /^\s*>>>\s*(SAU|TRƯỚC|TRUOC)\s*:\s*(.+?)\s*$/i, out = []; let cur = null;
  String(raw || "").replace(/\r/g, "").split("\n").forEach(ln => {
    const m = ln.match(re);
    if (m) { if (cur) out.push(cur); cur = { op: /^SAU$/i.test(m[1]) ? "insert_after" : "insert_before", find: m[2].replace(/^["“‘'`]+|["”’'`…]+$/g, "").trim(), body: [] }; }
    else if (cur) cur.body.push(ln);
  });
  if (cur) out.push(cur);
  return out.map(p => ({ op: p.op, find: p.find, text: p.body.join("\n").replace(/\n{3,}/g, "\n\n").trim() })).filter(p => p.find && p.text).slice(0, PATCH_MAX_COUNT);
}
// Chèn từng khối; bỏ khối nào làm đổi đoạn kết, vượt maxWords hoặc không tìm thấy neo. Trả { text, applied, skipped, added }.
function applyExpandInserts(text, blocks, maxWords) {
  const base = String(text || "").trim(), tail = base.slice(-160), skipped = []; let cur = base, applied = 0;
  (Array.isArray(blocks) ? blocks : []).forEach((b, index) => {
    if (!b || (b.op !== "insert_after" && b.op !== "insert_before")) return skipped.push({ index, reason: "chỉ cho phép chèn" });
    const res = applyChapterPatches(cur, [b]);
    if (!res.applied) return skipped.push({ index, reason: res.skipped[0] ? res.skipped[0].reason : "không ghép được" });
    if (!res.text.endsWith(tail)) return skipped.push({ index, reason: "chèn vào đoạn kết chương" });
    if (maxWords && countWords(res.text) > maxWords) return skipped.push({ index, reason: "vượt giới hạn " + maxWords + " từ" });
    cur = res.text; applied++;
  });
  return { text: cur, applied, skipped, added: countWords(cur) - countWords(base) };
}
function acceptExpandInserts(oldText, res) {
  if (!res || !res.applied) return { ok: false, reason: "không chèn được đoạn nào" + (res && res.skipped && res.skipped.length ? " (" + res.skipped.slice(0, 2).map(s => s.reason).join("; ") + ")" : "") };
  if (res.added < 120) return { ok: false, reason: "đoạn chèn quá ít (+" + res.added + " từ)" };
  return { ok: true, text: res.text, words: countWords(res.text), added: res.added };
}

// Lưu bản gốc vào chapter.versions (mới nhất đứng đầu, giữ tối đa GATE_MAX_VERSIONS).
function backupBeforeRewrite(chapter, note) {
  if (!Array.isArray(chapter.versions)) chapter.versions = [];
  const oldText = String(chapter.text || "");
  chapter.versions.unshift({ timestamp: Date.now(), text: oldText, wordCount: countWords(oldText), modelUsed: chapter.modelUsed || null, isNsfw: !!chapter.isNsfw, polished: !!chapter.polished, note: note || "Trước khi Quality Gate sửa" });
  chapter.versions = chapter.versions.slice(0, GATE_MAX_VERSIONS);
}

// Mỗi lượt thay cảnh báo do AI cũ bằng cảnh báo mới (giữ cảnh báo khác nguồn), không cộng dồn.
function mergeAiContinuityWarnings(existing, incoming, cap) {
  const keep = (Array.isArray(existing) ? existing : []).filter(w => !(w && w.source === "ai"));
  const fresh = (Array.isArray(incoming) ? incoming : []).map(w => Object.assign({}, w, { source: "ai" }));
  return keep.concat(fresh).slice(-(cap || 20));
}

// ===== V12.17 (phần 2): Story Control, dựng prompt Gate, vòng lặp Gate, đánh dấu Sync =====

// --- Story Control: một nguồn duy nhất cho chuẩn hoá + prompt (trước đây client và worker viết khác nhau) ---
function normalizeStoryControl(st) {
  const sc = (st && st.storyControl && typeof st.storyControl === "object") ? st.storyControl : {};
  return {
    schemaVersion: Number(sc.schemaVersion) || 1,
    maxMainEvents: Math.max(1, Math.min(3, Number(sc.maxMainEvents) || 3)),
    /* V14.7.5: mặc định nới (6) và tác giả chỉnh được (tới 12). Giá trị 4 cũ do mặc định cũ lưu lại không được coi là lựa chọn của tác giả (castCapUserSet). */
    maxNamedCharacters: Math.max(1, Math.min(12, sc.castCapUserSet === true ? (Number(sc.maxNamedCharacters) || 6) : Math.max(6, Number(sc.maxNamedCharacters) || 0))),
    castCapUserSet: sc.castCapUserSet === true, castAutoPlanned: sc.castAutoPlanned === true,
    maxNewThreads: Math.max(0, Math.min(5, Number(sc.maxNewThreads) || 3)),
    noRetcon: sc.noRetcon !== false,
    timePace: ["scene","day","fewdays","week"].includes(sc.timePace) ? sc.timePace : "",
    lockedFields: Array.isArray(sc.lockedFields) ? sc.lockedFields : ["identity","age","background","canon","relationships","cultivation","abilities","importantItems","secrets","promises","worldRules"],
    agencyRequired: sc.agencyRequired !== false
  };
}
// --- V12.32.5: TIẾN TRIỂN BẮT BUỘC + TRÍ NHỚ TRUYỆN (chống dậm chân tại chỗ, tăng liền lạc giữa các chương) ---
function progressRulesPrompt(st) {
  const mf = normalizeChapterMatureFocus(st && st.chapterMatureFocus);
  return [
    "TIẾN TRIỂN (gợi ý chống lặp máy móc, không phải khuôn bắt buộc):",
    "- KHÔNG bắt buộc mỗi chương phải có thay đổi/cao trào/bước ngoặt: chương có thể thiên về sinh hoạt thường ngày, đối thoại, tâm lý, không khí, miêu tả, nghỉ nhịp, xây dựng quan hệ, hồi tưởng hoặc chuyển tiếp. Chỉ khi Outline/Kế hoạch yêu cầu một bước tiến thì mới bảo đảm bước tiến đó. Tránh lặp máy móc đúng cảnh/ý đã viết.",
    "- Cảnh không bắt buộc phải làm tình thế dịch chuyển (có thể chỉ là sinh hoạt, đối thoại, tâm lý, không khí); chỉ cần tránh lặp máy móc cùng một hành động/kiểu miêu tả/nhịp cảm xúc chỉ để kéo dài. Muốn dài hơn thì thêm chiều sâu giác quan, nội tâm, đối thoại hoặc chi tiết đời thường.",
    "- Chương phải tiếp nối từ điểm kết chương trước và các việc ĐANG DANG DỞ (nếu có trong bối cảnh); không bỏ quên và không làm như chưa từng xảy ra.",
    mf === "primary" ? "- Cảnh trưởng thành là trọng tâm nhưng KHÔNG phải toàn bộ chương: chỉ chiếm khoảng một nửa đến hai phần ba nội dung; phần còn lại (trước, xen kẽ, sau) là diễn biến cốt truyện/quan hệ. Cảnh nóng phải tự làm đổi điều gì đó (quan hệ, quyền lực, bí mật, hậu quả, quyết định) và mở ra bước kế tiếp; đừng lặp lại cùng một động tác hay cùng một đoạn tả." : ""
  ].filter(Boolean).join("\n");
}
// --- V12.32.8: NEO NGOẠI HÌNH — người đọc phải hình dung được nhân vật (kích thước/số đo cụ thể, không tính từ trống). ---
function appearanceAnchorPrompt(st, adult) {
  const mature = !!(adult || (st && st.mature));
  return [
    "NEO NGOẠI HÌNH (để người đọc hình dung được nhân vật):",
    "- Khi nhân vật có tên xuất hiện LẦN ĐẦU (và khi quay lại sau nhiều chương vắng mặt): tả 2–4 câu gồm tuổi/vẻ ngoài, chiều cao, vóc dáng, mặt-tóc-mắt-da, trang phục và MỘT nét nhận dạng riêng. Dùng con số hoặc so sánh cụ thể (VD: cao khoảng 1m65, vai hẹp, tóc ngang vai, mắt một mí), không chỉ tính từ chung chung.",
    "- CHỐNG LẶP: nhân vật đã được tả ở các chương trước thì KHÔNG nhắc lại chiều cao/cân nặng/số đo/dáng; chỉ thêm chi tiết MỚI hoặc phản ứng hiện tại, và không mở chương bằng đoạn tả hình thể.",
    "- Cấm tính từ trống đứng một mình như \"đẹp\", \"quyến rũ\", \"to\", \"đầy đặn\", \"cao ráo\": phải kèm kích thước, hình dáng hoặc so sánh cụ thể để người đọc hình dung ra.",
    "- Hồ sơ có chiều cao/dáng/SỐ ĐO thì dùng ĐÚNG. Hồ sơ còn trống mục ngoại hình thì TỰ ĐẶT chi tiết hợp lý ngay lần tả đầu và giữ nhất quán ở các chương sau (chi tiết này sẽ được lưu vào hồ sơ).",
    "- " + BODY_PROSE_CRAFT,
    mature ? "- " + EROTIC_ACTION_CRAFT : "",
    mature ? "- " + EROTIC_INNER_CRAFT : "",
    mature ? "- " + EROTIC_ARC_PACING_CRAFT : "",
    mature ? "- Khi tả cơ thể của nhân vật ĐÃ ĐỦ 18 TUỔI trong cảnh người lớn: dựng kích thước ít nhất ở lần tả đầu tiên thành hình ảnh và cảm giác (ngực: độ đầy, độ nảy, trọng lượng; eo, mông, đùi; với nam: kích thước và hình dạng) theo mục SỐ ĐO trong hồ sơ, không đọc số như báo cáo; hồ sơ trống thì tự đặt số hợp lý và giữ nhất quán. Nhân vật dưới 18 tuổi hoặc không rõ tuổi: KHÔNG tả số đo hay đặc điểm tình dục của cơ thể." : ""
  ].filter(Boolean).join("\n");
}
// Tóm tắt truyện đến nay: mỗi chương cũ 1–2 câu (trừ chương gần nhất đã có khối riêng), tổng không quá maxChars.
function storySoFarPrompt(chapters, maxChars) {
  const active = acceptedStoryChapters(chapters);
  const cs = active.slice(0, -1);
  maxChars = Number(maxChars) || 2800;
  const clean = c => String((c && c.summary) || "").replace(/\*\*[^*]*\*\*:?/g, " ").replace(/\s+/g, " ").trim();
  const items = [];
  cs.forEach((c, i) => { const t = clean(c); if (t) items.push({ n: Number(c.chapterNumber) || i + 1, t }); });
  if (!items.length) return "";
  const N = Math.min(items.length, Math.max(1, Math.floor(maxChars / 90)));
  const use = items.slice(-N), per = Math.max(80, Math.min(260, Math.floor(maxChars / N) - 8));
  const cutSentence = (t, n) => { if (t.length <= n) return t; const h = t.slice(0, n); const k = Math.max(h.lastIndexOf(". "), h.lastIndexOf("! "), h.lastIndexOf("? ")); return (k > n * 0.5 ? h.slice(0, k + 1) : h.trimEnd() + "…"); };
  const lines = use.map(x => "Ch" + x.n + ": " + cutSentence(x.t, per));
  return "TRUYỆN ĐẾN NAY (tóm tắt các chương trước" + (use.length < items.length ? ", chỉ " + use.length + " chương gần nhất" : "") + " — giữ liền mạch, không mâu thuẫn):\n" + lines.join("\n");
}
// Các việc đang dang dở lấy từ Current Status có cấu trúc.
function openLoopsPrompt(st) {
  const ss = (st && st.statusState && typeof st.statusState === "object") ? st.statusState : {};
  const cur = ss.currentState || {}, lt = ss.longTerm || {};
  const pick = (k) => { const v = cur[k] != null && cur[k] !== "" ? cur[k] : lt[k]; return typeof v === "string" ? v.trim() : (v ? JSON.stringify(v) : ""); };
  const rows = [["Chưa giải quyết", "unresolved"], ["Mâu thuẫn", "conflict"], ["Mục tiêu kế tiếp", "nextGoal"], ["Móc nối chương sau", "nextHooks"]]
    .map(([l, k]) => { const v = pick(k); return v ? "- " + l + ": " + (v.length > 260 ? v.slice(0, 260) + "…" : v) : ""; }).filter(Boolean);
  return rows.length ? "ĐANG DANG DỞ (phải tiếp nối, không bỏ quên):\n" + rows.join("\n") : "";
}

// --- V12.32.4: HỒ SƠ KHÓA — buộc AI không để nhân vật vượt thiết lập (địa vị/nghề/quyền hạn/tài sản/năng lực/kiến thức/giọng nói). ---
// Nhân vật có tên xuất hiện trong text (kèm nhân vật chính) — dùng cho Review/Rewrite.
function lockCharsForText(st, text, limit) {
  const t = String(text || ""), out = [], seen = new Set();
  const push = c => { if (c && c.name && !seen.has(c.name) && out.length < (limit || 8)) { seen.add(c.name); out.push(c); } };
  ((st && st.characters) || []).forEach(c => { if (c && c.name && !c.dead && knownNameMentions(t, [c.name]).length) push(c); });
  return out;
}
// --- V14.1: HỆ THỐNG TU LUYỆN (tu tiên / huyền huyễn / võ hiệp) ---
// Thang đại cảnh giới (thấp -> cao), mỗi đại cảnh giới chia 9 tiểu tầng "đệ nhất ... đệ cửu trọng". Người dùng có thể đổi thang trong Story Bible (state.realmLadder).
const CULT_GENRE_RE = /tu (tiên|chân|luyện|đạo)|tiên hiệp|huyền huyễn|kiếm hiệp|võ hiệp|xianxia|cultivation|wuxia|tiên nghịch/i;
const DEFAULT_REALM_LADDER = ["Luyện Khí", "Trúc Cơ", "Kết Đan", "Nguyên Anh"];
const CULT_DEFAULT_SYSTEM_TEXT = [
  "Cảnh giới giữ tên gọi cũ; mỗi đại cảnh giới chia chín tiểu tầng (đệ nhất đến đệ cửu trọng).",
  "• Luyện Khí: khởi đầu. Chín tiểu tầng chủ yếu rèn thể chất, mở kinh mạch. Đệ cửu là ngưỡng cửa trước Trúc Cơ — nhiều người mắc kẹt hàng chục năm vì thiếu tài nguyên.",
  "• Trúc Cơ: nơi phần lớn dừng chân lâu dài. Thể chất mạnh lên, nhan sắc giữ gìn, tuổi thọ kéo dài. Trúc Cơ hậu kỳ đã là nhân vật có tiếng trong giới trung lưu.",
  "• Kết Đan: đẳng cấp khan hiếm. Kim đan ngưng kết, sức mạnh tăng vọt. Đệ cửu (viên mãn) được xem là đỉnh cao của thời đại đối với phần lớn người còn sống.",
  "• Nguyên Anh trở lên: gần như chỉ còn trong lời đồn và cổ tịch. Còn nhiều cảnh giới khác chưa có ai chạm tới và chưa có ghi chép."
].join("\n");
const REALM_TIER_WORDS = ["nhat", "nhi", "tam", "tu", "ngu", "luc", "that", "bat", "cuu"];
// Các trường tu luyện của hồ sơ nhân vật (dùng chung NPC + nhân vật chính). aliases/peakRealm xử lý riêng.
const CULT_FIELDS = ["realm", "peakRealm", "spiritRoot", "talent", "element", "technique", "arts", "combatPower", "treasure", "inventory", "spiritStones", "apparentAge", "lifespan", "masterLine", "fortune", "grudges", "originSecret", "innerDemon", "karma"];
const CULT_ACCUM = ["arts", "fortune", "grudges", "innerDemon", "karma"];                       // ghi thêm, không xóa cũ
const CULT_FILL = ["spiritRoot", "talent", "element", "masterLine", "originSecret", "apparentAge"]; // chỉ điền khi còn trống
const CULT_EXPLICIT = ["technique", "treasure", "lifespan"];                                       // điền khi trống; đổi cần sự kiện + bằng chứng
const CULT_FREE = ["combatPower", "inventory", "spiritStones"];                                    // trạng thái động, được cập nhật
function isCultivationGenre(genre) { return CULT_GENRE_RE.test(String(genre || "")); }
function _rn(s) { return normalizeName(String(s == null ? "" : s).replace(/đ/gi, "d")).replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim(); }
function realmLadderOf(st) {
  const raw = st && st.realmLadder;
  let arr = Array.isArray(raw) ? raw : String(raw || "").split(/[,;\n>→]+/);
  arr = arr.map(x => String(x).trim()).filter(Boolean).slice(0, 30);
  return arr.length ? arr : DEFAULT_REALM_LADDER.slice();
}
// "Trúc Cơ đệ tam trọng" -> {major:1, tier:3, name:"Trúc Cơ", rank:13, known:true}. Tên ngoài thang -> known:false. "Phàm nhân" -> major:-1.
function parseRealm(text, ladder) {
  const n = _rn(text); if (!n) return null;
  ladder = ladder && ladder.length ? ladder : DEFAULT_REALM_LADDER;
  if (/(^| )(pham nhan|nguoi pham|chua tu luyen|chua nhap mon)( |$)/.test(n)) return { major: -1, tier: 0, name: "Phàm nhân", rank: -10, known: true };
  let major = -1, best = "";
  ladder.forEach((r, i) => { const rn = _rn(r); if (rn && (" " + n + " ").includes(" " + rn + " ") && rn.length >= best.length) { major = i; best = rn; } });
  if (major < 0) return { major: -1, tier: 0, name: "", rank: null, known: false };
  let tier = 0, m;
  if ((m = n.match(/(?:^| )de (nhat|nhi|tam|tu|ngu|luc|that|bat|cuu) (?:trong|tang)/))) tier = REALM_TIER_WORDS.indexOf(m[1]) + 1;
  else if ((m = n.match(/(?:tang|trong|cap) (\d)(?: |$)/)) || (m = n.match(/(?:^| )(\d) (?:trong|tang)/))) tier = Math.max(0, Math.min(9, parseInt(m[1], 10)));
  else if (/vien man|dinh phong|dai vien man/.test(n)) tier = 9;
  else if (/(^| )hau ky/.test(n)) tier = 8; else if (/(^| )trung ky/.test(n)) tier = 5; else if (/(^| )so ky/.test(n)) tier = 2;
  return { major, tier, name: ladder[major], rank: major * 10 + tier, known: true };
}
// Quyết định có chấp nhận đổi cảnh giới old -> new không (chưa tính bằng chứng). ok=true: hợp lệ về mặt thang bậc.
function realmChangeVerdict(oldText, newText, ladder) {
  const nn = String(newText || "").trim(); if (!nn) return { ok: false, reason: "empty" };
  const o = String(oldText || "").trim();
  const b = parseRealm(nn, ladder);
  if (!b || !b.known) return { ok: false, reason: "unknown", warn: "Cảnh giới \"" + nn.slice(0, 40) + "\" không nằm trong thang cảnh giới của truyện — bỏ qua (không tự đặt cảnh giới mới)." };
  if (!o) return { ok: true, kind: "set" };
  if (_rn(o) === _rn(nn)) return { ok: false, reason: "same" };
  const a = parseRealm(o, ladder);
  if (!a || !a.known) return { ok: true, kind: "set" };
  if (b.major - a.major >= 2) return { ok: false, reason: "jump", warn: "Bỏ qua đổi cảnh giới \"" + o.slice(0, 30) + "\" → \"" + nn.slice(0, 30) + "\": nhảy từ 2 đại cảnh giới trở lên." };
  if (b.rank > a.rank) return { ok: true, kind: b.major > a.major ? "breakthrough" : "advance" };
  return { ok: true, kind: "drop" };
}
function _realmEvidenceOk(newRealm, evidence, ladder) {
  const b = parseRealm(newRealm, ladder); if (!b || !b.known) return false;
  const e = _rn(evidence); if (!e) return false;
  return (b.name && e.includes(_rn(b.name))) || /dot pha|tien vao|tien len|len toi|dat toi|dat den|ngung ket|vien man|tang|trong|hau ky|trung ky|so ky|dinh phong|phe|tut|roi xuong|ton hai|suy giam/.test(e);
}
// Áp các trường tu luyện từ bản cập nhật AI `u` lên hồ sơ `target` (NPC hoặc nhân vật chính). Trả về mảng ghi chú/cảnh báo.
// o: { explicit:boolean (có explicitCoreChange + bằng chứng hợp lệ), evidence:string, state }
function applyCultivationUpdate(target, u, o) {
  const notes = [];
  if (!target || !u) return notes;
  o = o || {};
  const ladder = realmLadderOf(o.state), explicit = !!o.explicit;
  const has = v => v != null && String(v).trim() !== "";
  const clip = (v, n) => String(v).replace(/\s+/g, " ").trim().slice(0, n);
  if (has(u.realm)) {
    const v = realmChangeVerdict(target.realm, u.realm, ladder);
    if (v.ok) {
      const wasEmpty = !has(target.realm);
      if (wasEmpty || (explicit && _realmEvidenceOk(u.realm, o.evidence, ladder))) {
        target.realm = clip(u.realm, 80);
        if (!wasEmpty) notes.push("Cảnh giới: " + (v.kind === "drop" ? "tụt" : "tăng") + " → " + target.realm);
      } else notes.push("Bỏ qua đổi cảnh giới → \"" + clip(u.realm, 40) + "\": thiếu sự kiện đột phá có bằng chứng trích từ chương.");
    } else if (v.warn) notes.push(v.warn);
  }
  { const pr = parseRealm(target.realm, ladder), pk = parseRealm(target.peakRealm, ladder);
    if (pr && pr.known && pr.rank != null && (!pk || !pk.known || pr.rank > pk.rank)) target.peakRealm = target.realm; }
  CULT_ACCUM.forEach(k => { if (has(u[k])) target[k] = mergeTextSegments(target[k], clip(u[k], 800), 1200); });
  CULT_FILL.forEach(k => { if (has(u[k]) && !has(target[k])) target[k] = clip(u[k], 200); });
  CULT_EXPLICIT.forEach(k => { if (has(u[k]) && (!has(target[k]) || explicit)) target[k] = clip(u[k], 240); });
  CULT_FREE.forEach(k => { if (has(u[k])) target[k] = clip(u[k], 300); });
  { // tên khác / đạo hiệu: chỉ thêm tên mới, không trùng nhân vật khác
    const raw = Array.isArray(u.aliases) ? u.aliases : (has(u.aliases) ? String(u.aliases).split(/[,;\n]+/) : []);
    if (raw.length) {
      const cur = Array.isArray(target.aliases) ? target.aliases.slice() : [];
      const taken = new Set([_rn(target.name)].concat(cur.map(_rn)));
      const others = new Set();
      const sts = o.state;
      if (sts) { ((sts.characters) || []).forEach(c => { if (c && c !== target) { others.add(_rn(c.name)); (c.aliases || []).forEach(a => others.add(_rn(a))); } });
        if (sts.mainCharProfile && sts.mainCharProfile !== target) others.add(_rn(sts.mainCharProfile.name)); }
      raw.forEach(a => { const s = clip(a, 40), k = _rn(s);
        if (!k || taken.has(k) || cur.length >= 8) return;
        if (others.has(k)) { notes.push("Bỏ qua tên khác \"" + s + "\": trùng nhân vật khác."); return; }
        cur.push(s); taken.add(k); });
      if (cur.length) target.aliases = cur;
    }
  }
  return notes;
}
// Khối canon về hệ thống tu luyện đưa vào prompt (rỗng nếu truyện không dùng).
function cultivationSystemBlock(st) {
  if (!st) return "";
  const txt = String(st.cultivationSystem || "").trim();
  const hasLadder = Array.isArray(st.realmLadder) ? st.realmLadder.length > 0 : !!String(st.realmLadder || "").trim();
  if (!txt && !hasLadder && !isCultivationGenre(st.genre)) return "";
  const ladder = realmLadderOf(st), top = ladder[ladder.length - 1];
  const out = ["HỆ THỐNG TU LUYỆN (CANON — không tự đổi):"];
  if (txt) out.push(txt.length > 1800 ? txt.slice(0, 1800) + "…" : txt);
  out.push("Thang đại cảnh giới (thấp → cao): " + ladder.join(" → ") + ". Mỗi đại cảnh giới chia 9 tiểu tầng: đệ nhất, nhị, tam, tứ, ngũ, lục, thất, bát, cửu trọng.");
  out.push("- Dùng ĐÚNG tên cảnh giới trong thang; không tự đặt tên cảnh giới/đại cảnh giới mới. Các cảnh giới cao hơn " + top + " chưa có ai chạm tới và chưa có ghi chép: chỉ được nhắc như lời đồn/cổ tịch mơ hồ, KHÔNG đặt tên, KHÔNG miêu tả chi tiết, KHÔNG cho nhân vật nào đạt tới.");
  out.push("- Nhân vật chỉ đột phá/tụt cảnh khi chương kể RÕ sự kiện (tài nguyên, cơ duyên, ngộ đạo, bị thương nặng...). Không nhảy cảnh giới giữa hai chương; không vượt quá một đại cảnh giới mỗi lần.");
  out.push("- " + CULTIVATION_PROGRESS_CRAFT);
  out.push("- Chênh lệch đại cảnh giới là vực sâu: thắng người cao hơn một đại cảnh giới phải có bù đắp cụ thể trong chương (pháp bảo, trận pháp, mưu kế, đối phương bị thương). Tiểu tầng cao hơn trong cùng đại cảnh giới chỉ là ưu thế vừa phải.");
  return out.join("\n");
}

function characterLockPrompt(mc, chars, short) {
  const cut = (v, n) => { v = String(v == null ? "" : v).replace(/\s+/g, " ").trim(); return v.length > n ? v.slice(0, n) + "…" : v; };
  const line = (c, isMain) => {
    const f = [];
    if (c.occupation) f.push("nghề: " + cut(c.occupation, 50));
    if (c.role) f.push("vai trò: " + cut(c.role, 50));
    if (c.position) f.push("chức vụ/địa vị: " + cut(c.position, 50));
    if (c.faction) f.push("phe/tổ chức: " + cut(c.faction, 40));
    if (c.gender) f.push("giới tính theo hồ sơ: " + cut(c.gender, 20));
    if (c.maritalStatus) f.push("tình trạng hôn nhân: " + cut(c.maritalStatus, 30));
    if (c.spouseName) f.push("người phối ngẫu/người yêu: " + cut(c.spouseName, 50));
    if (c.maritalNotes) f.push("ghi chú hôn nhân: " + cut(c.maritalNotes, 80));
    if (c.age) f.push("tuổi: " + cut(c.age, 10));
    if (c.skills || c.strength) f.push("năng lực: " + cut(c.skills || c.strength, 60));
    if (c.realm) f.push("cảnh giới: " + cut(c.realm, 40));
    if (c.peakRealm && c.peakRealm !== c.realm) f.push("từng đạt: " + cut(c.peakRealm, 40));
    if (c.spiritRoot || c.talent) f.push("linh căn/tư chất: " + cut([c.spiritRoot, c.talent].filter(Boolean).join("; "), 60));
    if (c.technique) f.push("công pháp: " + cut(c.technique, 50));
    if (c.arts) f.push("thần thông/chiêu thức: " + cut(c.arts, 70));
    if (c.combatPower) f.push("sức chiến đấu: " + cut(c.combatPower, 50));
    if (c.treasure) f.push("pháp bảo/binh khí: " + cut(c.treasure, 50));
    if (c.masterLine) f.push("sư môn/bối phận: " + cut(c.masterLine, 50));
    if (c.apparentAge) f.push("tuổi ngoại hình: " + cut(c.apparentAge, 20));
    if (c.lifespan) f.push("thọ nguyên: " + cut(c.lifespan, 30));
    if (Array.isArray(c.aliases) && c.aliases.length) f.push("tên khác: " + cut(c.aliases.join(", "), 50));
    if (c.speech || c.voice) f.push("cách nói: " + cut(c.speech || c.voice, 60));
    if (c.personality) f.push("tính: " + cut(c.personality, 60));
    if (c.knowledge) f.push("biết: " + cut(c.knowledge, 60));
    if (c.relevanceToMC) f.push("với NVC: " + cut(c.relevanceToMC, 50));
    return f.length ? "- " + (c.name || "?") + (isMain ? " (NVC)" : "") + " | " + f.join(" | ") : "";
  };
  const rows = [];
  if (mc && mc.name) rows.push(line(mc, true));
  (chars || []).forEach(c => { if (c && c.name && !(mc && mc.name === c.name)) rows.push(line(c, false)); });
  const lines = rows.filter(Boolean);
  if (!lines.length) return "";
  const hasCult = [mc].concat(chars || []).some(c => c && (c.realm || c.technique || c.arts));
  const cultRule = hasCult ? "- CẢNH GIỚI/CÔNG PHÁP: giữ đúng cảnh giới, công pháp, thần thông, pháp bảo ghi trong hồ sơ; không tự nâng/hạ cảnh giới, không tự thêm công pháp hoặc thần thông cao hơn hồ sơ. Đột phá chỉ khi chương kể rõ sự kiện; thắng người cao hơn một đại cảnh giới phải có bù đắp cụ thể." : "";
  const anatomyLock = [
    "GENDER ANATOMY LOCK — bắt buộc phân biệt nhân vật theo giới tính trong hồ sơ:",
    "- Trước mọi đoạn tả thân thể, đối chiếu đúng TÊN nhân vật với giới tính hồ sơ; không lấy mô tả của người này gán sang người khác.",
    "- Nhân vật nam không được nhận bộ phận, đặc điểm hoặc phản ứng sinh học đặc trưng của nhân vật nữ; nhân vật nữ không được nhận bộ phận, đặc điểm hoặc phản ứng sinh học đặc trưng của nhân vật nam.",
    "- Khi nhiều nhân vật cùng cảnh, mỗi câu tả thân thể phải có chủ thể rõ bằng tên hoặc đại từ đã khóa; không dùng đại từ mơ hồ.",
    "- Nếu giới tính hồ sơ trống hoặc mâu thuẫn, không suy đoán chi tiết nhạy cảm; dùng mô tả trung tính và giữ nguyên hồ sơ."
  ];
  if (short) return ["HỒ SƠ KHÓA — giữ đúng nghề/địa vị/quyền hạn/năng lực/cách nói của từng nhân vật, không tự nâng cấp hay vượt thiết lập:", ...(cultRule ? [cultRule] : []), ...anatomyLock, ...lines].join("\n");
  return [
    "HỒ SƠ KHÓA — NHÂN VẬT PHẢI ĐÚNG THIẾT LẬP (ưu tiên hơn sự hấp dẫn của cảnh):",
    "- Mỗi nhân vật chỉ được nói, nghĩ và hành xử trong phạm vi nghề, địa vị, quyền hạn, tài sản, năng lực, tuổi, hiểu biết và tính cách ghi dưới đây. Không tự nâng cấp (quyền lực, giàu có, võ công, quan hệ, chức danh) và không tự hạ cấp.",
    "- Lời thoại và cách xưng hô phải hợp địa vị: người cấp thấp không ra lệnh như cấp trên, không nhận tài sản/tổ chức/quyền không có trong hồ sơ là của mình; người chưa biết một bí mật thì không được nói hay hành động như đã biết.",
    "- Muốn nhân vật vượt hồ sơ (thăng chức, lộ thân phận, có năng lực mới) thì phải có sự kiện RÕ RÀNG trong chính chương làm nguyên nhân (và brief cho phép); nếu không, giữ đúng hồ sơ.",
    "- Hồ sơ trống ở một mục nghề/địa vị/quyền hạn/tài sản/năng lực = chưa xác định: đừng bịa chi tiết quan trọng cho mục đó, dùng chi tiết trung tính hoặc để mở. (NGOẠI LỆ: ngoại hình/vóc dáng/số đo trống thì được tự đặt chi tiết cụ thể, hợp lý.)",
    "- Trước khi viết mỗi cảnh, tự hỏi: nhân vật này có THẬT SỰ được phép nói/làm điều này theo hồ sơ không? Nếu không, đổi cách viết.",
    ...(cultRule ? [cultRule] : []),
    ...anatomyLock,
    "HỒ SƠ:", ...lines
  ].join("\n");
}

// --- V12.32.18: TIẾN ĐỘ ARC + OUTLINE THEO CHƯƠNG (chống truyện đi quá chậm) ---
function activeArcOf(st) { return ((st && st.arcs) || []).find(a => a && a.status === "active") || null; }
function outlineOf(st, n) { return ((st && st.outlinePlans) || []).find(o => o && n >= o.from && n <= o.to) || null; }
// Tách nội dung outline thành dòng theo chương: "Ch12: ...", "Chương 12: ...", "12. ...", "12) ...", "12 - ...".
// V14.5.7: outline dán từ Word/Google Docs hay chứa ngắt dòng mềm U+2028/U+2029/U+0085 (Shift+Enter) trước "Sự kiện:/Kháng cự:/Hậu quả:/Móc kết:".
// JS không coi chúng là xuống dòng thường và `.` không khớp chúng -> toàn bộ outline "không có chương nào". Đổi thành khoảng trắng (giữ nhãn cùng dòng như định dạng chuẩn).
/* V14.7.12: "Chương 6 Nội dung..." (không dấu : . ) – sau số) trước đây KHÔNG được nhận là tiêu đề chương; nếu cả outline viết kiểu đó thì không dòng nào khớp
   và chương 6 bị gán 900 ký tự ĐẦU outline (= nội dung chương 1–2) -> app đòi viết lại sự kiện chương 1–2 trong chương 6. Chuẩn hóa về "Chương 6: Nội dung...". */
function outlineNormalizeText(s) { return String(s || "").replace(/\r\n?/g, "\n").replace(/[\u2028\u2029\u0085\u000b\u000c]/g, " ").replace(/^([ \t]*(?:[-*•][ \t]*)?(?:chương|chuong|chapter|chap)\.?[ \t]*\d{1,4})[ \t]+(?=[^\s:.)\-–—\d])/gim, "$1: "); }
// Outline có đánh số chương nhưng không tách được dòng nào thì KHÔNG được lấy phần đầu outline làm dòng của chương hiện tại.
function outlineHasNumberedChapters(content) { return /(?:^|\n)[ \t]*(?:[-*•][ \t]*)?(?:chương|chuong|chapter|chap|ch)\.?[ \t]*\d/i.test(String(content || "")); }
// V14.5.6: outline đánh số lại từ 1 trong từng gói (gói áp dụng cho chương 7–12 nhưng viết Ch1…Ch6) -> đổi về số chương tuyệt đối để chương 9 không rơi vào dòng của chương khác.
function _outlineRemapLocal(map, ol) {
  if (!ol) return map;
  const from = Number(ol.from) || 1, to = Number(ol.to) || from, keys = Object.keys(map).map(Number);
  if (from <= 1 || !keys.length) return map;
  const mn = Math.min.apply(null, keys), mx = Math.max.apply(null, keys);
  if (!(mn < from && mx <= to - from + 1)) return map; // có khóa tuyệt đối hợp lệ -> giữ nguyên
  const out = {}; keys.forEach(k => { out[k + from - 1] = map[k]; });
  return out;
}
function outlineChapterLines(content, ol) {
  const map = {}; let cur = 0;
  /* V14.7.8: tiêu đề CHẶNG "Chương 2–3" / "Ch 4-5: ..." (nhiều chương chung một khối) trước đây bị đọc nhầm thành chương 2 với nội dung "3…" hoặc bị bỏ,
     nên outline dạng chặng không tới được kế hoạch từng chương. Nay: mọi dòng dưới tiêu đề chặng là nội dung chặng; chia đều cho các chương trong chặng,
     mỗi chương nhận nguyên nội dung kèm nhãn "phần k/n" để chỉ làm bước k, không dồn cả chặng vào một chương. */
  let range = null; const ranges = [];
  const closeRange = () => { if (range && range.body.length) ranges.push(range); range = null; };
  outlineNormalizeText(content).split(/\n+/).forEach(l => {
    const line = l.trim();
    const rm = line.match(/^(?:[-*•]\s*)?(?:ch(?:ư[ơ]ng)?\.?\s*)(\d{1,4})\s*[–—-]\s*(\d{1,4})\s*(?:[:.)]\s*)?(.*)$/i);
    const hm = !(rm && Number(rm[2]) > Number(rm[1])) ? line.match(/^(?:[-*•]\s*)?(?:chương|chuong|chapter|chap|ch)\.?\s*(\d{1,4})\s*[:.)\-–—]?\s*$/i) : null;
    if (hm) { closeRange(); cur = 0; range = { a: Number(hm[1]), b: Number(hm[1]), body: [] }; return; }
    if (rm && Number(rm[2]) > Number(rm[1]) && Number(rm[2]) - Number(rm[1]) <= 30) {
      closeRange(); cur = 0;
      range = { a: Number(rm[1]), b: Number(rm[2]), body: [] };
      if (rm[3] && rm[3].trim()) range.body.push(rm[3].trim());
      return;
    }
    const m = line.match(/^(?:[-*•]\s*)?(?:ch(?:ư[ơ]ng)?\.?\s*)?(\d{1,4})\s*[:.)\-–—]\s*(.+)$/i);
    if (m && m[2] && m[2].trim().length >= 8) { closeRange(); cur = Number(m[1]); map[cur] = m[2].trim(); return; }
    if (range) { if (line) range.body.push(line.replace(/^[•\-*–·▪◦●]\s*/, "")); return; }
    /* V14.4.1: dòng gạch đầu dòng (•, -, *, –, ·) nằm dưới tiêu đề chương là PHẦN CỦA chương đó. */
    if (cur && /^[•\-*–·▪◦●]\s*\S/.test(line)) {
      const piece = line.replace(/^[•\-*–·▪◦●]\s*/, "").trim();
      map[cur] += (/[.!?…;:]$/.test(map[cur]) ? " " : "; ") + piece;
    }
  });
  closeRange();
  ranges.forEach(r => {
    const n = r.b - r.a + 1, text = r.body.join(" ").replace(/\s+/g, " ").trim();
    for (let k = r.a; k <= r.b; k++) {
      if (map[k]) continue; // dòng chương riêng lẻ luôn thắng khối chặng
      if (n === 1) { map[k] = text; continue; }
      map[k] = "[Chặng " + r.a + "–" + r.b + ", chương này là phần " + (k - r.a + 1) + "/" + n + " — chỉ thực hiện bước thứ " + (k - r.a + 1) + " của chặng, các phần còn lại để dành cho chương sau; mỗi chương nên đổi địa điểm/tình huống/mức độ] " + text;
    }
  });
  return _outlineRemapLocal(map, ol);
}
/* V14.7.38: BƯỚC ARC TỰ ĐO. Không có Outline thì AI chỉ thấy 500 ký tự đầu của Arc. Tách Arc (viết theo thứ tự thời gian) thành các câu, so từ khóa
   (cặp âm tiết có trọng số hiếm) với tóm tắt các chương gần nhất để biết truyện thật sự đang ở câu nào; đưa "bước hiện tại" + "bước kế" cho kế hoạch chương.
   Phần trăm chương chỉ là mốc chặn (không cho nhảy quá xa) và đường lui khi độ khớp thấp. Phần Arc xa hơn KHÔNG đưa vào. */
function arcSentences(goal) {
  const raw = String(goal || '').replace(/\s+/g, ' ').trim().split(/(?<=[.!?…])\s+/).filter(Boolean), out = [];
  raw.forEach(x => { if (out.length && out[out.length - 1].length < 45) out[out.length - 1] += ' ' + x; else out.push(x); });
  return out;
}
function _arcBigrams(text) {
  const w = _normWords(text), set = new Set();
  for (let i = 0; i + 2 <= w.length; i++) { if (w[i].length + w[i + 1].length >= 5) set.add(w[i] + ' ' + w[i + 1]); }
  return set;
}
function arcStageEstimate(st, n) {
  const arc = activeArcOf(st); if (!arc) return null;
  const sents = arcSentences(arc.goal); if (sents.length < 6) return null;
  const S = sents.length, start = Number(arc.startChapter) || 1, end = Number(arc.endChapterPlanned) || 0;
  const pctIdx = end > start ? Math.max(0, Math.min(S - 1, Math.floor(((n - start) / (end - start + 1)) * S))) : 0;
  const bg = sents.map(_arcBigrams), df = new Map();
  bg.forEach(set => set.forEach(b => df.set(b, (df.get(b) || 0) + 1)));
  /* Truyện luôn quay lại chủ đề cũ (cô thư ký, bảo vệ ca đêm...) nên câu khớp NHẤT của từng chương dao động; Arc lại theo thời gian → lấy mốc XA NHẤT đã chạm tới
     trong 6 chương gần nhất (mỗi chương cần độ khớp đủ cao), rồi chặn bằng phần trăm chương để một lần khớp nhầm không kéo AI nhảy xa. */
  const cap = Math.min(S - 1, pctIdx + Math.ceil(S * 0.3));
  const chs = ((st && st.chapters) || []).slice(0, Math.max(0, n - 1)).slice(-6);
  let best = -1;
  chs.forEach(ch => {
    const t = String((ch && (ch.summary || String(ch.text || '').slice(0, 1800))) || ''); if (!t) return;
    const cb = _arcBigrams(t); let top = -1, topS = 0;
    bg.forEach((set, k) => { let sc = 0; set.forEach(b => { if (cb.has(b)) sc += 1 / df.get(b); }); if (sc > topS || (sc === topS && sc > 0 && k > top)) { topS = sc; top = k; } });
    if (top >= 0 && topS >= 1.0 && top <= cap && top > best) best = top;   // khớp vượt mốc chặn = nhiều khả năng khớp nhầm → bỏ, không kẹp
  });
  let cur = best >= 0 ? Math.min(best, cap) : pctIdx, by = best >= 0 ? 'diễn biến' : 'tiến độ chương';
  return { sentences: sents, cur, by, pctIdx, S, ahead: cur - pctIdx >= Math.ceil(S * 0.15) };
}
function arcStageBlock(st, n) {
  let e = null; try { e = arcStageEstimate(st, n); } catch (_) { e = null; }
  if (!e) return '';
  const cut = (v, k) => v.length > k ? v.slice(0, k) + '…' : v;
  const now = e.sentences.slice(e.cur, e.cur + 2).join(' '), next = e.sentences.slice(e.cur + 2, e.cur + 4).join(' ');
  return 'BƯỚC ARC ƯỚC LƯỢNG (tự đo theo ' + e.by + '; chỉ là gợi ý nhịp, canon đã viết luôn ưu tiên hơn):\n- Đang ở: ' + cut(now, 520) + '\n- Bước kế (CHƯA làm hết ở chương này): ' + cut(next, 360) + '\n- ' + (e.ahead ? 'Truyện đang đi NHANH hơn nhịp trung bình của Arc: ưu tiên đào sâu bước hiện tại bằng diễn biến MỚI (biến cố, hệ quả, nhân vật phụ, leo thang khác kiểu) trước khi sang bước kế.' : '') + '\n- Nếu các chương trước đã làm xong "Đang ở" thì chuyển sang bước kế; KHÔNG nhảy quá một bước, KHÔNG dùng diễn biến xa hơn của Arc, KHÔNG lặp một bậc đã làm.';
}
function arcProgressPrompt(st, nOverride, opts) {
  const chapters = (st && Array.isArray(st.chapters)) ? st.chapters : [];
  const n = Number(nOverride) > 0 ? Number(nOverride) : chapters.length + 1;
  const arc = activeArcOf(st), lines = [];
  const cut = (v, k) => { v = String(v || "").replace(/\s+/g, " ").trim(); return v.length > k ? v.slice(0, k) + "…" : v; };
  if (arc) {
    const start = Number(arc.startChapter) || n, end = Number(arc.endChapterPlanned) || 0;
    lines.push("TIẾN ĐỘ ARC — ARC \"" + arc.name + "\": " + cut(arc.goal, 500));
    if (end && end >= start) {
      const total = end - start + 1, idx = Math.max(1, n - start + 1), left = end - n;
      if (left < 0) lines.push("- Arc đã QUÁ chương kết dự kiến (" + end + "). Chương này PHẢI đưa Arc tới điểm kết/giải quyết hoặc chuyển hẳn sang bước thu Arc; không kéo thêm.");
      else {
        lines.push("- Đây là chương " + idx + "/" + total + " của Arc (đã đi khoảng " + Math.round(((idx - 1) / total) * 100) + "%, còn " + left + " chương sau chương này).");
        lines.push(left === 0 ? "- ĐÂY LÀ CHƯƠNG CUỐI DỰ KIẾN của Arc: phải đạt mục tiêu Arc hoặc có kết cục rõ ràng." : (idx / total >= 0.5 ? "- Arc đã qua nửa chặng: các việc chưa giải quyết phải được đẩy mạnh về phía mục tiêu, không lặp lại bước đã làm." : "- Mỗi chương phải đưa Arc tiến thêm một bước cụ thể về phía mục tiêu."));
      }
    } else lines.push("- Arc chưa có chương kết dự kiến: mỗi chương vẫn phải đưa Arc tiến thêm một bước cụ thể (không đứng yên ở bước vừa làm).");
  }
  const ol = outlineOf(st, n);
  if (ol) {
    const per = outlineChapterLines(ol.content, ol), total = ol.to - ol.from + 1, idx = n - ol.from + 1;
    lines.push("OUTLINE \"" + ol.name + "\" (chương " + ol.from + "–" + ol.to + "), chương này là " + idx + "/" + total + ":");
    if (per[n]) {
      lines.push("- VIỆC BẮT BUỘC CỦA CHƯƠNG " + n + " THEO OUTLINE: " + cut(per[n], 900));
      if (per[n + 1]) lines.push("- (Chương " + (n + 1) + " sẽ làm, CHƯA làm ở chương này; chỉ cài móc nối): " + cut(per[n + 1], 300));
    } else lines.push(cut(ol.content, 1500));
    if (ol.to - n <= 1) lines.push("- Giai đoạn Outline sắp kết: chương này phải tiến tới mốc kết giai đoạn.");
  }
  if (opts && opts.stage && !ol) { const sb = arcStageBlock(st, n); if (sb) lines.push(sb); }   // V14.7.38
  return lines.join("\n");
}

// --- V14.4.0: KIỂM TRA OUTLINE TRƯỚC KHI VIẾT ---
// Mỗi chi tiết ép buộc trong Outline thành một beat [R] cần "bằng chứng" trong văn bản; Outline quá dài còn bị cắt khi đưa vào hợp đồng chương.
// Hàm thuần cấu trúc (không đánh giá nội dung): đo độ dài, số mục nhỏ, câu thoại bắt buộc, ràng buộc số lần/thứ tự, chuỗi bước nối tiếp.
function lintChapterOutline(text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  const out = { level: 'ok', chars: t.length, findings: [] };
  if (!t) return out;
  const add = (sev, code, short, msg) => out.findings.push({ sev, code, short, msg });
  if (t.length > 1100) add('high', 'LENGTH', 'dài ' + t.length + ' ký tự', 'Outline dài ' + t.length + ' ký tự: phần cuối có thể bị cắt khi đưa vào hợp đồng chương nên không được kiểm tra. Nên gọn còn khoảng 500–700 ký tự.');
  else if (t.length > 700) add('warn', 'LENGTH', 'dài ' + t.length + ' ký tự', 'Outline dài ' + t.length + ' ký tự (khuyến nghị 500–700). Càng dài càng nhiều chi tiết bị coi là bắt buộc.');
  const labels = (t.match(/(?:^|[\s.;])(?:Sự kiện|Cảnh nóng|Cảnh chính|Cảnh|Kháng cự|Hậu quả|Móc kết|Mục tiêu|Bối cảnh|Kết quả|Lưu ý|Yêu cầu|Phản ứng|Kết)\s*:/gu) || []).length;
  if (labels >= 6) add('high', 'SECTIONS', labels + ' mục nhỏ', 'Outline chia ' + labels + ' mục nhỏ (Sự kiện/Hậu quả/Móc kết…). Mỗi mục là một beat riêng cần bằng chứng; thiếu một mục là bị báo lỗi nặng. Gộp còn 3–5 ý chính.');
  else if (labels >= 4) add('warn', 'SECTIONS', labels + ' mục nhỏ', 'Outline có ' + labels + ' mục nhỏ; mỗi mục là một beat cần bằng chứng. Cân nhắc gộp bớt.');
  const quotes = (t.match(/[“"«][^”"»]{10,}[”"»]/gu) || []).length;
  if (quotes >= 3) add('high', 'QUOTES', quotes + ' câu thoại bắt buộc', quotes + ' câu thoại/chuỗi chữ cụ thể bị buộc phải xuất hiện đúng nguyên văn. Chỉ giữ câu thật sự then chốt, còn lại mô tả ý.');
  else if (quotes >= 2) add('warn', 'QUOTES', quotes + ' câu thoại bắt buộc', quotes + ' câu thoại cụ thể bị buộc phải xuất hiện; nên giữ 1 câu then chốt.');
  const forced = (t.match(/(?<![\p{L}])(?:liên tục|từng câu|từng chút một|lần\s*\d|lần thứ|\d+\s*lần|một lần|hai lần|ba lần|bốn lần|vài vòng|nhiều lần|đúng\s+\d+|lặp lại)(?![\p{L}])/giu) || []).length;
  if (forced >= 5) add('high', 'FORCED', forced + ' ràng buộc số lần/thứ tự', 'Có ' + forced + ' ràng buộc về số lần hoặc thứ tự (liên tục, lần 1/lần 2, từng câu…). Model hay làm thiếu một chỗ và AI duyệt báo lỗi nặng. Chỉ ghi kết quả cần đạt, để AI tự quyết số lần.');
  else if (forced >= 3) add('warn', 'FORCED', forced + ' ràng buộc số lần/thứ tự', 'Có ' + forced + ' ràng buộc về số lần hoặc thứ tự; hãy giữ những cái thật sự bắt buộc.');
  const seq = (t.match(/(?<![\p{L}])(?:sau đó|rồi|tiếp theo|tiếp đến|sau khi|xong|cuối cùng|kế đó|trong khi|đồng thời)(?![\p{L}])/giu) || []).length;
  if (seq >= 7) add('high', 'SEQ', seq + ' bước nối tiếp', 'Outline là chuỗi ' + seq + ' bước nối tiếp (sau đó, rồi, xong…). Nên viết thành 1–2 sự kiện chính kèm kết quả, không liệt kê từng thao tác.');
  else if (seq >= 4) add('warn', 'SEQ', seq + ' bước nối tiếp', 'Outline có ' + seq + ' bước nối tiếp; nên gom thành ít sự kiện hơn.');
  const steps = t.split(/(?<=[.!?;])\s+|\s+\+\s+|\s*→\s*/u).filter(x => x.trim().length >= 6).length;
  if (steps >= 14) add('high', 'STEPS', steps + ' ý', 'Outline có ' + steps + ' ý/câu; chương chỉ nên 1–2 sự kiện chính (3–6 beat).');
  else if (steps >= 9) add('warn', 'STEPS', steps + ' ý', 'Outline có ' + steps + ' ý/câu; khuyến nghị 3–6 beat.');
  const highs = out.findings.filter(f => f.sev === 'high').length, warns = out.findings.length - highs;
  out.level = (highs || warns >= 3) ? 'high' : (warns >= 1 ? 'warn' : 'ok');
  return out;
}
function outlineLintShort(rep) { return ((rep && rep.findings) || []).map(f => f.short).join(' · '); }
function formatOutlineLint(rep, chapterNumber) {
  if (!rep || !rep.findings || !rep.findings.length) return '';
  const head = 'Outline chương ' + (chapterNumber || '?') + ' ' + (rep.level === 'high' ? 'có vẻ QUÁ CHI TIẾT / quá dài' : 'hơi nhiều ràng buộc') + ' — dễ bị báo thiếu beat, lặp cảnh hoặc Hard failure khi duyệt:';
  return head + '\n' + rep.findings.map(f => '• ' + f.msg).join('\n') + '\n\nGợi ý: mỗi chương 1–2 sự kiện chính, 3–6 beat, mỗi beat một ý; chỉ ghi số lần/thứ tự/câu thoại khi thật sự bắt buộc; chi tiết phụ để AI tự bổ sung.';
}
// Trạng thái Outline cho giao diện: còn bao nhiêu chương có Outline phủ.
function outlineCoverageLeft(st) {
  const n = ((st && st.chapters) || []).length + 1;
  const tos = ((st && st.outlinePlans) || []).map(o => Number(o.to) || 0);
  if (!tos.length) return null;
  return Math.max(...tos) - n + 1;
}

// --- V12.32.9: CHUYỂN CẢNH + NGƯỜI CÓ MẶT (chống nhân vật "tự xuất hiện" hoặc biến mất vô cớ) ---
function scenePresencePrompt() {
  return [
    "CẢNH & NGƯỜI CÓ MẶT — BẮT BUỘC:",
    "- Mỗi cảnh có một địa điểm và một danh sách người có mặt rõ ràng. Nhân vật chỉ được nói/hành động khi đang ở trong cảnh.",
    "- Người MỚI vào cảnh phải có câu cho thấy họ đến (gõ cửa, bước vào, gọi điện/nhắn tin, xuất hiện ở cửa…) và vì sao họ biết/đến đúng lúc đó. Người RỜI cảnh phải có câu cho thấy họ đi (ra ngoài, cúp máy, bị đưa đi…). Không để ai tự xuất hiện hay biến mất giữa chừng.",
    "- Người đã rời đi thì KHÔNG còn nói, nghe hay phản ứng trong cảnh đó cho tới khi có câu cho họ quay lại.",
    "- Chuyển sang địa điểm/thời điểm khác: dùng một câu chuyển cảnh tự nhiên trong mạch kể (di chuyển, thời gian trôi) hoặc dòng ngăn cảnh, và cho thấy ai có mặt ở cảnh mới. Không lẫn lời thoại/hành động của cảnh cũ vào cảnh mới.",
    "- MỌI lần đổi địa điểm hoặc nhảy thời gian phải có 1–2 câu cầu nối nêu: rời nơi cũ bằng cách nào, đến nơi mới (đi/lái xe/đến nơi), và thời điểm mới. Không mở cảnh bằng việc nhân vật đã ở sẵn chỗ mới; không để nhân vật chính thấy người khác 'đã ngồi sẵn' mà không có câu hắn đến và nhìn thấy.",
    "- Cảnh có ≥3 người: mỗi lượt lời thoại phải rõ ai nói; không để người không có mặt (hoặc đã đi) nói chen vào."
  ].join("\n");
}
// --- V12.32.7: THỜI GIAN TRUYỆN (chống "10 chương vẫn là một ngày") ---
const TIME_PACE_TEXT = {
  scene: "mỗi chương nằm trong khoảng vài giờ đến hết một ngày",
  day: "mỗi chương cách chương trước khoảng MỘT NGÀY (có thể nhảy sang ngày kế tiếp)",
  fewdays: "mỗi chương cách chương trước khoảng VÀI NGÀY",
  week: "mỗi chương cách chương trước khoảng MỘT TUẦN trở lên"
};
// Mốc thời gian hiện tại: ô Story Clock (nhập tay) ưu tiên, nếu trống dùng mốc Status tự trích từ chương.
/* V14.7.23: trước đây ô Story Clock (nhập tay) LUÔN thắng mốc tự trích và không bao giờ được app cập nhật → đã nhập một lần là đồng hồ đứng yên
   dù chương đã qua ngày, và prompt cứ báo "thời điểm hiện tại" cũ. Nay mặc định TỰ THEO chương (storyClockAuto ≠ false); chỉ khi tác giả ghim tay (storyClockAuto = false) mới ưu tiên ô nhập tay. */
function autoTimeMark(st) {
  const ss = (st && st.statusState && typeof st.statusState === "object") ? st.statusState : {};
  return String((ss.currentState && ss.currentState.time) || "").trim();
}
function currentTimeMark(st) {
  const manual = String((st && st.storyClock) || "").trim();
  if (st && st.storyClockAuto === false && manual) return manual;
  return autoTimeMark(st) || manual;
}
/* Kéo Story Clock theo mốc Status sau mỗi chương (chỉ khi không ghim tay). Trả true nếu có đổi. */
function syncStoryClockFromStatus(st) {
  if (!st || st.storyClockAuto === false) return false;
  const auto = autoTimeMark(st);
  if (!auto || auto === String(st.storyClock || "").trim()) return false;
  st.storyClock = auto; return true;
}
// Phát hiện nhiều chương liền không đổi mốc thời gian (so mốc chuẩn hóa trong statusState.timeLog).
function timeStallInfo(st) {
  const ss = (st && st.statusState && typeof st.statusState === "object") ? st.statusState : {};
  const log = Array.isArray(ss.timeLog) ? ss.timeLog.filter(x => x && x.time) : [];
  if (log.length < 3) return null;
  const norm = t => String(t).toLowerCase().replace(/[^\p{L}\p{N} ]/gu, " ").replace(/\s+/g, " ").trim();
  const last = norm(log[log.length - 1].time);
  let run = 1;
  for (let i = log.length - 2; i >= 0 && norm(log[i].time) === last; i--) run++;
  const span = Math.max(1, (Number(log[log.length - 1].chapter) || 0) - (Number(log[log.length - run].chapter) || 0) + 1);
  return run >= 3 ? { run, span, time: log[log.length - 1].time } : null;
}
function timePrompt(st) {
  const sc = normalizeStoryControl(st);
  const mark = currentTimeMark(st), stall = timeStallInfo(st);
  return [
    "THỜI GIAN TRUYỆN — CHẢY THEO MẠCH KỂ, NHƯ VĂN XUÔI THUẦN TÚY:",
    mark ? "- Dòng thời gian hiện tại (chỉ để bạn giữ nhất quán; KHÔNG cần nhắc lại trong văn): " + mark + "." : "",
    "- Thời gian là một phần của câu chuyện, không phải nhãn. KHÔNG mở chương bằng dòng/câu báo ngày giờ kiểu tiêu đề (\"Chiều thứ Sáu, ...\", \"Ngày 3, 9 giờ sáng\"), KHÔNG kết chương bằng câu tổng kết thời điểm, không ghi \"Thời gian:\". Chỉ nêu giờ/ngày cụ thể khi nhân vật thực sự nhìn đồng hồ/lịch/điện thoại hoặc tình tiết cần (hạn chót, hẹn giờ, khẩn cấp).",
    "- Chương có thể mở thẳng bằng hành động, cảnh hoặc lời thoại (tiếp nối đoạn kết chương trước). Để người đọc tự nhận ra thời điểm qua chi tiết trong cảnh: ánh sáng, thời tiết, bữa ăn, tiếng phố, độ mệt, việc nhân vật đang làm. Chương không nêu giờ giấc rõ ràng vẫn hoàn toàn đúng.",
    "- Khi thời gian TRÔI hoặc NHẢY (qua đêm, vài ngày, vài tuần), thể hiện bằng một mệnh đề/câu nằm ngay trong mạch kể (\"Mãi tới sáng hôm sau, ...\", \"Ba hôm sau, khi vết bầm đã nhạt, ...\") hoặc qua hệ quả quan sát được; không dùng khối thông báo riêng. Nếu sự kiện chương trước ĐÃ KẾT THÚC TRỌN (không còn cảnh đang dở), chương mới ĐƯỢC PHÉP nhảy thời gian theo cách đó; việc dang dở thì phải tiếp nối đúng thời điểm đó.",
    "- Nội bộ phải nhất quán: thời gian chỉ trôi về phía trước; nhân vật ăn/ngủ/đi lại/hồi phục/thay đổi hợp với khoảng thời gian đã trôi; quan hệ, vết thương, kế hoạch, công việc tiến triển theo thời gian, không dồn nhiều chương liên tiếp vào cùng một buổi/một ngày nếu không có lý do cốt truyện.",
    sc.timePace ? "- NHỊP THỜI GIAN do tác giả chọn: " + TIME_PACE_TEXT[sc.timePace] + "." : "",
    stall ? "- CẢNH BÁO: " + stall.run + " chương liên tiếp (khoảng " + stall.span + " chương gần nhất) vẫn cùng một mốc \"" + String(stall.time).slice(0, 80) + "\". Chương này PHẢI cho thời gian trôi tiếp: khép việc đang dở rồi để thời gian chảy qua đêm/sang hôm sau/vài ngày bằng một câu chuyển tự nhiên trong mạch kể, không tiếp tục cùng một ngày." : ""
  ].filter(Boolean).join("\n");
}

function storyControlPrompt(st) {
  const sc = normalizeStoryControl(st);
  return [
    "STORY CONTROL LAYER — BẮT BUỘC:",
    `- Ngân sách sự kiện: tối đa ${sc.maxMainEvents} sự kiện trục chính. Được phép có biến cố lớn LỒNG BÊN TRONG một sự kiện khi nó là nguyên nhân, bước ngoặt, phản ứng hoặc hậu quả trực tiếp của sự kiện đó và thật sự cần cho mạch truyện; không tính thành sự kiện chính thứ ${sc.maxMainEvents + 1}. Không tự thêm biến cố lồng nếu chương đã đủ lực.`,
    `- Nhân vật có tên xuất hiện trực tiếp: tối đa ${sc.maxNamedCharacters}; ưu tiên nhân vật đã tồn tại.`,
    `- Thread mới: tối đa ${sc.maxNewThreads}; không mở tuyến mới chỉ để kéo dài chương.`,
    "- Continuity: nguyên nhân → hành động → phản ứng → hậu quả phải nhất quán với trạng thái hiện tại.",
    sc.noRetcon ? "- NO RETCON: không tự sửa lịch sử, canon hoặc ký ức đã xác nhận. Nếu phát hiện mâu thuẫn, giữ nguyên dữ liệu cũ và đánh dấu xung đột để xử lý sau." : "",
    `- STATE LOCK: không tự ý thay đổi các trường canon/quan trọng (${sc.lockedFields.join(", ")}). Muốn thay đổi phải có sự kiện trong truyện làm bằng chứng và cập nhật trạng thái sau chương.`,
    sc.agencyRequired ? "- CHARACTER AGENCY: nhân vật quan trọng phải có mục tiêu, động cơ, phản ứng và lựa chọn riêng; không biến nhân vật thành công cụ của plot." : "",
    "- NHÂN VẬT PHỤ CÓ ĐỜI RIÊNG: nhân vật phụ có tên không chỉ phản ứng với nhân vật chính; họ có việc riêng, mong muốn riêng, tự quyết định và hành động chủ động (kể cả khi nhân vật chính không có mặt). Ngôi 3 giới hạn nghĩa là mỗi cảnh/đoạn bám sát MỘT nhân vật (thường là nhân vật chính, nhưng cảnh khác có thể bám nhân vật phụ), không nhảy vào đầu nhiều người trong cùng một đoạn.",
    "- Không tự tạo nhân vật quan trọng mới nếu nhân vật hiện có có thể đảm nhiệm vai trò đó.",
    "- Không tạo năng lực, quy tắc thế giới hoặc vật phẩm quan trọng mới chỉ để giải quyết vấn đề tức thời.",
    "- Chapter Focus chỉ kiểm soát phạm vi chủ đề trưởng thành; không được dùng nó để mở rộng cốt truyện ngoài brief.",
    "- Nếu Directive/Story Bible/Current Status xung đột, không âm thầm sửa canon; ưu tiên dữ liệu canon và ghi nhận xung đột khi cần.",
    "- ĐƯỢC TỰ DO: thêm cảnh phụ, chuyển cảnh, hội thoại, nội tâm, giác quan, hành động nhỏ và cả biến cố lồng khi chúng phục vụ trực tiếp một trong các sự kiện trục. Biến cố lồng phải có quan hệ nhân-quả rõ, không mở arc độc lập, không thêm nhân vật quan trọng mới và không phải chương nào cũng cần. Quyền tự do này KHÔNG áp dụng cho địa vị, nghề, quyền hạn, tài sản, năng lực, tuổi, kiến thức và cách nói của nhân vật — các điều đó phải đúng HỒ SƠ.",
    "- TIẾN TRIỂN: chiều sâu KHÔNG có nghĩa là đứng yên — cuối chương thường có một thay đổi (quan hệ, thông tin, quyền lực, mục tiêu hoặc hậu quả), trừ khi Outline chủ ý giữ một khoảnh khắc chậm/tĩnh; không lặp cùng hành động/miêu tả để kéo dài.",
    "- Mục tiêu là chiều sâu và tính liên tục, không phải nhồi thêm biến cố lớn.",
    scenePresencePrompt(),
    timePrompt(st)
  ].filter(Boolean).join("\n");
}

// --- Kiểm tra cứng xác định (không gọi AI). Hai ngân sách sự kiện/nhân vật do Auditor đếm, evaluateReview áp ngưỡng. ---
function gateHardChecks(chapter) {
  const text = String((chapter && chapter.text) || "");
  const warns = (chapter && chapter.continuityWarnings) || [];
  // V14.5.9: Quality Gate KHÔNG chấm số từ — độ dài do bước viết/bù từ lo; Gate chỉ chặn bản rỗng.
  return [
    { id: "language", ok: !detectNonVietnamese(text), message: "Ngôn ngữ: tiếng Việt" },
    { id: "text_nonempty", ok: text.trim().length > 0, message: "Bản thảo có nội dung" },
    { id: "duplicate", ok: !warns.some(x => x && (x.severity === "high" || x.severity === "critical")), message: "Không có lỗi continuity mức cao đã phát hiện" }
  ];
}
// Tên nhân vật đã biết (hồ sơ NV chính + danh sách NV) — dùng để đếm tự động bằng chứng cho Auditor.
function gateKnownNames(st) {
  const out = [], seen = new Set();
  const add = n => { n = String(n || "").trim(); if (n.length >= 2 && !seen.has(n)) { seen.add(n); out.push(n); } };
  add(st && st.mainCharProfile && st.mainCharProfile.name);
  ((st && st.characters) || []).forEach(c => add(c && c.name));
  return out;
}
// Những tên đã biết thật sự xuất hiện trong văn bản (khớp nguyên từ, phân biệt hoa/thường để tránh nhầm từ thường như "lan", "hoa").
function knownNameMentions(text, names) {
  const t = String(text || ""), found = [];
  (names || []).forEach(n => {
    const esc = String(n).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp("(^|[^\\p{L}\\p{N}])" + esc + "(?![\\p{L}\\p{N}])", "u").test(t)) found.push(n);
  });
  return found;
}

// --- Prompt Auditor: phần khung/quy tắc/schema dùng chung; ngữ cảnh do client/worker tự truyền vào ---
const GATE_REVIEW_SCHEMA = '{"score":0,"verdict":"PASS|SOFT_FAIL|HARD_FAIL","dimensions":{"continuity":0,"characterConsistency":0,"canonConsistency":0,"plotDiscipline":0,"worldRules":0,"outlineCompliance":0,"style":0,"pacing":0,"knowledgeConsistency":0},"mainEventCount":0,"namedCharacterCount":0,"unauthorizedImportantCharacter":false,"knowledgeViolation":false,"retcon":false,"profileViolation":false,"profileViolations":[],"genderAnatomyMismatch":false,"genderAnatomyNotes":[],"stagnation":false,"stagnationNotes":[],"timeStagnation":false,"timeNotes":[],"sceneViolation":false,"sceneNotes":[],"arcStall":false,"arcNotes":[],"appearanceVague":false,"appearanceNotes":[],"outlineDeviation":false,"listLikeProse":false,"listLikeNotes":[],"weakHook":false,"hookNotes":[],"hardFailures":[],"warnings":[],"suggestions":[],"rewriteInstructions":[]}';
// p: { storyControl, contract, contractLabel, context, warnings, draft, hardChecks, knownNames, maxMainEvents, maxNamedCharacters }
/* V12.32.3: tiết kiệm token cho Review/Rewrite. Trước đây cắt cứng đầu 18000/15000 ký tự -> vừa tốn vừa dễ mất
   Current Status (nằm cuối ngữ cảnh). Nay: bỏ các khối không liên quan tới việc chấm/sửa (văn phong, mức miêu tả,
   độ khó, từ cấm...), rồi nếu vẫn dài thì giữ đầu 40% + cuối 60% (có Current Status/Threads). */
const GATE_CTX_DROP_ALWAYS = /^(MỨC MIÊU TẢ|MỨC 18\+|VĂN PHONG|ĐỘ KHÓ|TỪ MUỐN DÙNG|TỪ CẦN TRÁNH|CỤM ĐÃ LẶP|CÁCH GỌI BỘ PHẬN)/;
const GATE_CTX_DROP_REVIEW = /^(STYLE:|CẤM TỪ)/;
function compactGateContext(ctx, maxChars, forReview) {
  const blocks = String(ctx || "").split(/\n\n+/).filter(b => b && !GATE_CTX_DROP_ALWAYS.test(b.trim()) && !(forReview && GATE_CTX_DROP_REVIEW.test(b.trim())));
  const s = blocks.join("\n\n");
  if (s.length <= maxChars) return s;
  return s.slice(0, Math.floor(maxChars * 0.4)) + "\n[...]\n" + s.slice(-Math.floor(maxChars * 0.6));
}
function buildQualityReviewPrompt(p) {
  const evN = Number(p.maxMainEvents) || 3, chN = Number(p.maxNamedCharacters) || 6;
  const known = (p.knownNames || []);
  return [
    "Bạn là QUALITY AUDITOR cho tiểu thuyết dài kỳ.",
    "Mục tiêu: kiểm tra bản thảo so với Chapter Contract, Story Bible và continuity. KHÔNG viết lại chương.",
    "Trả DUY NHẤT JSON object theo schema cuối.",
    "STORY CONTROL:", p.storyControl || "",
    p.characterLock || "",
    (p.contractLabel || "CHAPTER CONTRACT / OUTLINE") + ":", p.contract || "(không có)",
    p.arcProgress ? ("TIẾN ĐỘ ARC / OUTLINE (chương này phải thực hiện):\n" + p.arcProgress) : "",
    "BỐI CẢNH/CANON TÓM LƯỢC:", compactGateContext(p.context, 9000, true),
    "BEAT LEDGER AUDIT — ưu tiên mã [R1], [R2]... là BEAT BẮT BUỘC; chỉ đánh hard failure khi [R] thiếu bằng chứng cụ thể trong bản thảo (hành động/lời thoại/thông tin/hậu quả). Mã [S1], [S2]... là beat hỗ trợ do AI đề xuất, không được tự biến thành hard failure và có thể bỏ nếu gây gượng ép. Với kế hoạch cũ dùng [B1], chỉ coi là bắt buộc nếu chính dòng đó ghi rõ REQUIRED/BẮT BUỘC hoặc xuất phát trực tiếp từ brief/Outline; không coi mọi ý AI tự thêm là canon. Nếu [R] thiếu, ghi rõ mã, nguồn bắt buộc và vị trí hợp lý để chèn trước đoạn kết. Nếu đã có, trích dẫn bằng chứng ngắn để tránh sửa nhầm.",
    "CONTINUITY WARNINGS ĐÃ PHÁT HIỆN:", JSON.stringify(p.warnings || []).slice(0, 6000),
    p.prevEnding ? ("ĐOẠN KẾT CHƯƠNG TRƯỚC (để đối chiếu địa điểm/thời điểm/người có mặt ở cảnh mở đầu):\n" + String(p.prevEnding).slice(-1500)) : "",
    "BẢN THẢO CHƯƠNG:", String(p.draft || "").slice(0, 50000),
    "KIỂM TRA CỨNG ĐÃ CÓ:", JSON.stringify(p.hardChecks || []),
    known.length ? "TÊN NHÂN VẬT ĐÃ BIẾT XUẤT HIỆN TRONG VĂN BẢN (đếm tự động, chỉ để tham khảo khi đếm namedCharacterCount): " + known.join(", ") : "",
    "QUY TẮC:",
    "- mainEventCount phải là số sự kiện chính thực sự (tối đa " + evN + "), không đếm scene beat/hành động nhỏ.",
    "- namedCharacterCount chỉ đếm nhân vật có tên riêng xuất hiện trực tiếp; tối đa " + chN + ".",
    "- unauthorizedImportantCharacter=true nếu xuất hiện nhân vật mới quan trọng mà outline/brief không cho phép.",
    "- knowledgeViolation=true nếu nhân vật biết điều họ chưa thể biết.",
    "- retcon=true nếu mâu thuẫn canon đã xác nhận.",
    "- stagnation=true CHỈ KHI cuối chương hầu như không có thay đổi nào so với đầu chương (quan hệ/thông tin/quyền lực/mục tiêu/hậu quả) HOẶC một cảnh lặp lại cùng hành động/miêu tả nhiều lần chỉ để kéo dài. Ghi 1–2 ví dụ ngắn vào stagnationNotes. Cảnh trưởng thành đủ dài nhưng có đổi quan hệ/quyền lực/hậu quả thì KHÔNG phải stagnation.",
    p.arcProgress ? "- arcStall=true CHỈ KHI chương hoàn toàn không thực hiện việc bắt buộc/bước tiến nêu trong TIẾN ĐỘ ARC/OUTLINE (không có sự kiện nào đưa Arc hay giai đoạn Outline tới gần mục tiêu hơn so với đầu chương; chỉ tả thêm/lặp lại không tính). Ghi 1 dẫn chứng ngắn vào arcNotes. Nếu chương đã làm được việc bắt buộc của Outline hoặc có một bước tiến thật của Arc thì KHÔNG báo." : "",
    "- sceneViolation=true CHỈ KHI có CÂU CỤ THỂ trong bản thảo cho nhân vật nói/hành động/phản ứng khi họ KHÔNG có mặt trong cảnh (chưa được nói là đến, hoặc đã rời đi mà không quay lại), hoặc lời thoại/hành động của cảnh cũ lẫn sang cảnh mới không có chuyển cảnh. Ghi trích dẫn ngắn + tên nhân vật vào sceneNotes. Không báo nếu chỉ là nhân vật ở gần/đang nghe được hợp lý. THIẾU câu chuyển cảnh/nhảy địa điểm hay thời gian mà KHÔNG có nhân vật nào nói/làm khi vắng mặt thì KHÔNG phải sceneViolation: ghi vào warnings, không ghi vào hardFailures; và không ghi cùng một lỗi vừa vào hardFailures vừa bật sceneViolation.",
    "- timeStagnation=true CHỈ KHI có BẰNG CHỨNG CỤ THỂ thời gian trong truyện sai hoặc đứng yên: (a) thời gian đi lùi/mâu thuẫn (vừa tối đã lại là buổi sáng cùng ngày không lý do; vết thương, hạn chót, tuổi, ngày tháng không khớp), hoặc (b) chương mở lại đúng thời điểm chương trước dù sự kiện trước đã kết thúc trọn và không có lý do cốt truyện. Ghi 1 dẫn chứng ngắn vào timeNotes. TUYỆT ĐỐI KHÔNG báo chỉ vì chương không ghi ngày/giờ/mốc rõ ràng ở đầu hay cuối chương: văn xuôi tự nhiên để thời gian ngầm hiểu qua chi tiết, thiếu nhãn thời gian KHÔNG phải lỗi. Đây chỉ là CẢNH BÁO mềm, không chặn.",
    "- appearanceVague=true CHỈ KHI có nhân vật có tên xuất hiện lần đầu hoặc cảnh tả cơ thể mà chỉ dùng tính từ trống (đẹp, to, đầy đặn…) không kèm kích thước/hình dáng/so sánh cụ thể nào để hình dung. Ghi tên nhân vật vào appearanceNotes. Chỉ là CẢNH BÁO mềm.",
    p.characterLock ? "- profileViolation=true CHỈ KHI có câu/đoạn CỤ THỂ trong bản thảo trái rõ ràng với HỒ SƠ KHÓA (nhân vật nói hoặc hành xử như có địa vị/quyền/tài sản/năng lực/kiến thức cao hơn hồ sơ; xưng hô hoặc giọng nói sai thiết lập; đổi nghề). Ghi trích dẫn ngắn + mục hồ sơ bị vi phạm vào profileViolations; không báo nếu chỉ suy đoán hoặc thiếu thông tin." : "",
    p.characterLock ? "- genderAnatomyMismatch=true nếu bản thảo gán cho một nhân vật bộ phận, đặc điểm hoặc phản ứng sinh học không phù hợp giới tính ghi trong HỒ SƠ KHÓA. Ghi đúng tên nhân vật, trích dẫn ngắn và giới tính hồ sơ vào genderAnatomyNotes. Đây là HARD FAILURE, không được chấm PASS." : "",
    p.prevEnding ? "- ĐỊA ĐIỂM MỞ CHƯƠNG: nếu cảnh mở đầu của bản thảo KHÁC địa điểm/thời điểm/người có mặt so với ĐOẠN KẾT CHƯƠNG TRƯỚC mà không có đoạn chuyển cảnh hợp lý (ví dụ chương trước kết ở biệt thự của A nhưng chương này mở ở phòng trọ của B), phải ghi vào hardFailures (nêu rõ kết ở đâu, mở ở đâu) và đặt continuity thấp." : "",
    "- outlineDeviation=true nếu bỏ mốc bắt buộc hoặc mở tuyến lớn ngoài contract.",
    "- HƯỚNG SỬA (rewriteInstructions, suggestions) PHẢI bám Chapter Contract/Outline: KHÔNG đề xuất xoá, thay hoặc làm nhẹ beat/sự kiện/lời thoại bắt buộc [R] của Outline; KHÔNG đề xuất thêm cảnh phụ, tuyến mới hoặc nội dung ngoài Outline (vd 'thay bằng cảnh phụ đời thường'). Nếu có đoạn lặp: giữ MỘT bản đầy đủ nhất và bổ sung phần Outline còn thiếu bằng nội dung đúng beat đó. Mỗi hướng sửa ghi rõ phục vụ [R#] nào hoặc 'văn phong/chuyển cảnh'. Không chắc thì đề xuất sửa cách viết, không đổi nội dung.",
    /* V14.2: chấm theo phong cách "chậm – sâu – ít sự kiện" (1–2 việc chính/chương, một cảnh trọng tâm). */
    "- CÁCH ĐẾM SỰ KIỆN: phần dẫn dắt + cảnh nóng/cảnh cao trào chính + hậu quả trực tiếp của nó là MỘT sự kiện chính, không tách thành nhiều. Chương chỉ có 1–2 sự kiện nhưng viết chậm, dày, có một bước tiến rõ về quyền lực hoặc tu luyện (cảnh giới, công pháp, thực lực) hay tâm lý là ĐÚNG phong cách mong muốn — KHÔNG trừ điểm pacing, KHÔNG báo arcStall/stagnation chỉ vì ít sự kiện hay một cảnh dài. Chương nhồi nhiều sự kiện/địa điểm/nhiều cảnh nóng mới là lỗi nhịp.",
    "- listLikeProse=true CHỈ KHI một đoạn dài (từ ~6 câu) chủ yếu là chuỗi hành động nối nhau kiểu 'rồi… rồi… tiếp theo…' mà thiếu phản ứng cảm xúc, cảm giác cơ thể, nội tâm hoặc thế quyền lực đổi qua từng bước; hoặc cảnh nóng chỉ liệt kê tư thế/hành động. Ghi 1–2 trích dẫn ngắn vào listLikeNotes. Chỉ là CẢNH BÁO mềm, không đưa vào hardFailures.",
    "- weakHook=true nếu câu/đoạn cuối chương KHÔNG để lại móc nào: lệnh mới chưa thực hiện, nghi ngờ/nguy cơ bị phát hiện, ham muốn chưa được thỏa, hoặc nhân vật bắt đầu có ý nghĩ nguy hiểm/phụ thuộc hơn. Ghi 1 dẫn chứng ngắn vào hookNotes. Chỉ là CẢNH BÁO mềm.",
    "- LẶP: nếu cách hành hạ/tư thế/lời thoại/phản ứng giống hệt chương trước (theo bối cảnh/đoạn kết chương trước), ghi vào warnings và hạ điểm style; không đưa vào hardFailures trừ khi lặp nguyên cảnh.",
    "- hardFailures phải chứa mọi lỗi chặn Sync. Nếu có hard failure thì verdict phải HARD_FAIL dù score cao.",
    "SCHEMA: " + GATE_REVIEW_SCHEMA
  ].filter(x => x !== "").join("\n\n");
}
// p: { chapterNumber, storyControl, contract, contractLabel, context, review, draft }
function buildRewritePrompt(p) {
  const review = p.review || {};
  const stagnationFix = review.stagnation ? [
    "GỢI Ý SỬA STAGNATION (chỉ áp dụng khi tác giả yêu cầu sửa điểm này; không phải lỗi nặng):",
    "- Không lặp lại ý niệm/ẩn dụ 'vách ngăn vô hình', cô độc hoặc khinh miệt xã hội nếu không có thông tin mới.",
    "- Giữ nguyên phần đúng; nếu hợp ý đồ truyện thì có thể tạo MỘT thay đổi cụ thể và không thể coi như chưa xảy ra: mục tiêu đổi, thông tin mới được xác nhận, quan hệ/quyền lực thay đổi, quyết định có hậu quả, hoặc hành động mở ra bước tiếp theo.",
    "- Thay đổi phải xuất hiện trong hành động/thoại/hậu quả ở cuối chương, không chỉ được tuyên bố trong nội tâm."
  ].join("\n") : "";
  return [
    "SỬA LẠI BẢN THẢO CHƯƠNG " + p.chapterNumber + " THEO QUALITY REVIEW.",
    "Chỉ sửa đúng các lỗi được nêu; giữ nguyên các sự kiện hợp lệ, nhân vật hợp lệ, POV, xưng hô và giọng văn.",
    "TUYỆT ĐỐI không thêm sự kiện chính mới, không tạo nhân vật quan trọng mới, không mở thread mới chỉ để làm bản sửa dài hơn.",
    "ƯU TIÊN TUYỆT ĐỐI: OUTLINE/CONTRACT luôn thắng HƯỚNG SỬA. Bỏ qua mọi gợi ý nào xoá/thay/làm nhẹ beat, sự kiện hoặc lời thoại bắt buộc của Outline, hoặc thêm cảnh/tuyến ngoài Outline; chỉ áp dụng phần sửa cách viết, lặp, chuyển cảnh, thiếu beat.",
    p.storyControl || "",
    p.characterLock || "",
    (p.contractLabel || "OUTLINE/CONTRACT") + ":\n" + (p.contract || ""),
    p.context ? "CANON CONTEXT:\n" + compactGateContext(p.context, 8000, false) : "",
    p.prevEnding ? "ĐOẠN KẾT CHƯƠNG TRƯỚC (cảnh mở đầu phải nối tiếp đúng địa điểm/thời điểm/người có mặt ở đây):\n" + String(p.prevEnding).slice(-1500) + unfinishedHotSceneNote(p.prevEnding) : "",
    (p.review && p.review.alreadyFixed && p.review.alreadyFixed.length) ? "LỖI ĐÃ SỬA Ở VÒNG TRƯỚC — giữ nguyên các chỗ đã sửa, không làm hỏng lại:\n- " + p.review.alreadyFixed.join("\n- ") : "",
    "QUALITY REVIEW:\n" + JSON.stringify(review),
    stagnationFix,
    "HƯỚNG SỬA ƯU TIÊN (chỉ áp dụng phần KHÔNG mâu thuẫn Outline/Contract; mâu thuẫn thì Outline thắng):\n" + rewriteInstructionsText(review),
    "BẢN THẢO HIỆN TẠI:\n" + (p.draft || ""),
    "CHỈ TRẢ VỀ VĂN XUÔI CHƯƠNG ĐÃ SỬA, KHÔNG tiêu đề, không giải thích, không markdown."
  ].filter(Boolean).join("\n\n");
}

// --- Vòng lặp Gate dùng chung. Không gọi AI trực tiếp: client/worker truyền các hàm vào qua `deps`. ---
// deps: { review(attempt)→{ok,review|reason}, rewrite(review,attempt)→{ok,stopped,reason}, selfCheck?(attempt), onStatus?(msg), onChange?(), shouldStop?() }
// opts: { enabled, allowRewrite, maxAttempts, forceWarnings }
function bypassReview() {
  return { status: "bypassed", score: null, verdict: "BYPASS", dimensions: {}, hardFailures: [], warnings: ["Quality Gate đang tắt"], suggestions: [], rewriteInstructions: [], attempt: 0, reviewedAt: Date.now() };
}
// Khi người dùng bấm AI tự sửa, cảnh báo Canon/continuity có hướng xử lý
// không được bị coi là "PASS nên bỏ qua". Cảnh báo style thuần túy vẫn không ép sửa.
function hasActionableCanonWarning(review) {
  const r = review || {};
  const text = [].concat(r.warnings || [], r.rewriteInstructions || []).map(gateItemText).join(" ");
  return /(canon|continuity|liên tục|beat|outline|required|\[r\d+\]|hồ sơ|giới tính|hôn nhân|thế giới|knowledge|retcon|địa điểm|thời gian|cảnh\/người|nhân vật có mặt|mâu thuẫn)/i.test(text);
}
// V12.36 → V14.0.16 (hoist để dùng chung với tự sửa sau chấm nhanh): verdict tốt hơn thắng (PASS > SOFT_FAIL > HARD_FAIL), rồi tới điểm, rồi ít lỗi nặng hơn.
function reviewVerdictRank(v) { return v === "PASS" ? 3 : (v === "SOFT_FAIL" ? 2 : 1); }
function reviewIsBetter(a, b) {
  if (!b) return true;
  const vr = reviewVerdictRank(a && a.verdict) - reviewVerdictRank(b && b.verdict);
  if (vr !== 0) return vr > 0;
  const sd = Number(a && a.score || 0) - Number(b && b.score || 0);
  if (sd !== 0) return sd > 0;
  const ha = (a && a.hardFailures || []).length, hb = (b && b.hardFailures || []).length;
  if (ha !== hb) return ha < hb;
  // V14.1.6: điểm bằng nhau nhưng ít chỗ thiếu chuyển cảnh hơn => bản vá chèn câu chuyển cảnh được giữ.
  return transitionWarnings(a).length < transitionWarnings(b).length;
}
async function runGateLoop(chapter, deps, opts) {
  opts = opts || {}; deps = deps || {};
  const notify = () => { if (deps.onChange) deps.onChange(); };
  const stopped = () => !!(deps.shouldStop && deps.shouldStop());
  if (opts.enabled === false) { chapter.status = "APPROVED"; chapter.review = bypassReview(); notify(); return { approved: true }; }
  const maxAttempts = opts.allowRewrite === false ? 1 : gateMaxAttempts(opts.maxAttempts);
  const seenHard = []; // lỗi nặng của từng vòng đã chấm, để vòng sau không làm hỏng lại chỗ đã sửa
  // V12.36: không được để một lần tự sửa làm tụt chất lượng rồi ghi đè bản tốt hơn.
  // Ưu tiên verdict tốt hơn (PASS > SOFT_FAIL > HARD_FAIL), sau đó mới so điểm.
  const isBetterReview = reviewIsBetter;
  let bestReview = null, bestText = String(chapter.text || ""), bestWordCount = chapter.wordCount;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (stopped()) return { approved: false, stopped: true };
    if (deps.selfCheck) { chapter.status = "SELF_CHECKING"; notify(); await deps.selfCheck(attempt); }
    chapter.status = "REVIEWING"; chapter.review = Object.assign({}, chapter.review || {}, { attempt }); notify();
    const rr = await deps.review(attempt);
    if (!rr || !rr.ok) {
      const reason = (rr && rr.reason) || "review_error";
      chapter.review = Object.assign({}, chapter.review, { status: "error", verdict: "REVIEW_ERROR", warnings: ["Không đọc được kết quả Quality Review: " + reason] });
      chapter.status = "REVISION_REQUIRED"; notify();
      return { approved: false, error: reason };
    }
    chapter.review = Object.assign({}, chapter.review, rr.review, { status: "completed", attempt, reviewedAt: Date.now() });
    if (isBetterReview(rr.review, bestReview)) {
      bestReview = Object.assign({}, rr.review);
      bestText = String(chapter.text || "");
      bestWordCount = chapter.wordCount;
    }
    const forceActionableWarning = opts.forceWarnings === true && hasActionableCanonWarning(rr.review);
    if (rr.review.verdict === "PASS" && !forceActionableWarning) { chapter.status = "APPROVED"; notify(); return { approved: true, review: rr.review }; }
    if (forceActionableWarning && deps.onStatus) deps.onStatus("Quality Gate: phát hiện cảnh báo Canon cần xử lý — đang gửi cho AI tự sửa...");
    // V12.32.12: chỉ còn cảnh báo nhẹ (điểm ≥ ngưỡng mềm, KHÔNG có hard failure) → duyệt kèm cảnh báo, không chạy thêm vòng.
    if (opts.acceptSoft !== false && rr.review.verdict === "SOFT_FAIL" && !(rr.review.hardFailures || []).length) {
      chapter.review.softAccepted = true;
      chapter.review.warnings = (chapter.review.warnings || []).concat(["Duyệt kèm cảnh báo: điểm " + rr.review.score + " chưa tới ngưỡng PASS nhưng không có lỗi nặng."]);
      chapter.status = "APPROVED"; notify(); return { approved: true, softAccepted: true, review: chapter.review };
    }
    seenHard.push((rr.review.hardFailures || []).map(gateItemText));
    chapter.status = "REVISION_REQUIRED"; notify();
    if (attempt >= maxAttempts) break;
    if (deps.onStatus) deps.onStatus("Quality Gate: " + rr.review.verdict + " — đang sửa lần " + (attempt + 1) + "/" + maxAttempts + "...");
    const normKey = s => String(s || "").toLowerCase().replace(/\s+/g, " ").trim().slice(0, 80);
    const nowKeys = new Set((rr.review.hardFailures || []).map(gateItemText).map(normKey));
    const alreadyFixed = [].concat(...seenHard.slice(0, -1)).filter((s, i, a) => !nowKeys.has(normKey(s)) && a.findIndex(x => normKey(x) === normKey(s)) === i).slice(-6);
    const rw = await deps.rewrite(alreadyFixed.length ? Object.assign({}, rr.review, { alreadyFixed }) : rr.review, attempt);
    if (rw && rw.stopped) return { approved: false, stopped: true };
    if (!rw || !rw.ok) {
      chapter.review.warnings = (chapter.review.warnings || []).concat(["Bản sửa bị từ chối: " + ((rw && rw.reason) || "không rõ") + " — giữ nguyên bản thảo."]);
      notify(); break;
    }
    chapter.review.revisionTrace = (chapter.review.revisionTrace || []).concat([{
      attempt,
      patched: Number(rw.patched || 0),
      trace: rw.trace || [],
      skippedReasons: rw.skippedReasons || []
    }]);
    chapter.review.warnings = (chapter.review.warnings || []).concat(["AI tự sửa: đã áp dụng " + Number(rw.patched || 0) + " thao tác vá; bản sửa sẽ được chấm lại. Không có thao tác nào bị coi là đã sửa nếu chưa ghép được vào văn bản."]);
    notify();
  }
  // Nếu các vòng sửa sau làm điểm tụt, khôi phục bản tốt nhất đã được chấm.
  if (bestReview && String(chapter.text || "") !== bestText) {
    chapter.text = bestText;
    chapter.wordCount = bestWordCount;
    chapter.review = Object.assign({}, bestReview, {
      status: "completed",
      attempt: Math.max(Number(bestReview.attempt) || 0, Number(chapter.review && chapter.review.attempt) || 0),
      regressionGuard: true,
      warnings: (bestReview.warnings || []).concat(["Best Draft Guard: bản sửa sau có điểm thấp hơn nên đã khôi phục bản tốt hơn (" + bestReview.score + "/100)."])
    });
    if (deps.onChange) deps.onChange();
  }
  chapter.status = "REVISION_REQUIRED";
  return { approved: false, review: chapter.review };
}


/* ===== V14.0.16 — TỰ SỬA SAU CHẤM NHANH (dùng chung client + worker) =====
   Sau khi chấm nhanh một bản nháp: nếu có lỗi nặng (hoặc cảnh báo Canon/continuity/Beat hành động được) thì sửa tối đa `maxRounds` vòng
   (deps.rewrite = vá cục bộ → sửa theo vùng → viết lại cả chương, tùy chương dài), chấm lại, và KHÔNG BAO GIỜ giữ bản kém hơn
   (Best Draft Guard) hay bản làm chương tụt dưới số từ tối thiểu. Cảnh báo văn phong nhẹ không bị ép sửa.
   deps: { rewrite(review, round) -> {ok, patched?, reason?, stopped?}, review() -> {ok, review}, timeLeft()?, onStatus(msg)? }
   opts: { maxRounds (1..3, mặc định 1), minRoundMs (mặc định 120000), minWords? }
   Trả: { attempted, rounds, improved, restored, reason, before, after, review } — `review` là review tốt nhất; chapter.text đã là bản tốt nhất. */
function quickFixNeeded(review) {
  const r = review || {};
  if (!r.verdict || r.verdict === "PASS") return false;
  if (r.verdict === "HARD_FAIL" || (r.hardFailures || []).length) return true;
  return hasActionableCanonWarning(r) || transitionWarnings(r).length > 0;
}
// V14.1.6: cảnh báo THIẾU CÂU CHUYỂN CẢNH (nhảy địa điểm/thời gian) — sửa được bằng vài câu chèn, không cần viết lại.
function transitionWarnings(review) {
  return ((review && review.warnings) || []).map(gateItemText).filter(t => /thiếu câu chuyển cảnh|câu chuyển cảnh|chuyển cảnh|không có mô tả (di chuyển|thời gian)|nhảy (từ|sang)|đột ngột/i.test(t));
}
// Review "giả" chỉ chứa các chỗ thiếu chuyển cảnh + hướng sửa chỉ-chèn-câu, để vá cục bộ (không replace/delete, không viết lại chương). null nếu còn lỗi nặng hoặc không có cảnh báo chuyển cảnh.
function transitionFixReview(review) {
  const r = review || {};
  if ((r.hardFailures || []).length) return null;
  const tw = transitionWarnings(r);
  if (!tw.length) return null;
  return {
    verdict: r.verdict, score: r.score, dimensions: r.dimensions || {}, hardFailures: [], warnings: tw.slice(0, 6),
    rewriteInstructions: [
      "CHỈ CHÈN câu chuyển cảnh: dùng insert_after / insert_before để thêm 1–2 câu cầu nối ngay tại các chỗ nhảy địa điểm/thời gian đã nêu (rời nơi cũ bằng cách nào, đến nơi mới, thời điểm mới, ai có mặt).",
      "KHÔNG dùng replace/delete, KHÔNG đổi nội dung khác, KHÔNG thêm sự kiện hay nhân vật mới, KHÔNG viết nhãn ngày giờ; câu chèn là văn xuôi thuần nối mượt với đoạn trước và sau."
    ]
  };
}
// Gợi ý hành động cho người dùng từ một review: { level: ok|read|fix|split|rewrite, action, issues:[{kind,text}] }. null nếu chưa có review.
function reviewActionAdvice(review) {
  const r = review || {};
  if (!r.verdict) return null;
  const clip = (t, n) => { t = String(t || "").replace(/\s+/g, " ").trim(); return t.length > n ? t.slice(0, n) + "…" : t; };
  const kindOf = t => /vượt ngân sách sự kiện/i.test(t) ? "events" : /vượt số nhân vật có tên|nhân vật mới quan trọng/i.test(t) ? "cast" : /lỗi cảnh|người có mặt|sceneviolation/i.test(t) ? "scene"
    : /vượt thiết lập|hồ sơ|địa vị|quyền hạn/i.test(t) ? "profile" : /knowledge|biết thông tin|chưa thể biết/i.test(t) ? "knowledge" : /retcon/i.test(t) ? "retcon"
    : /dậm chân|stagnation/i.test(t) ? "stall" : /arc\/outline|không đưa arc/i.test(t) ? "arc" : /giải phẫu|đặc điểm sinh học/i.test(t) ? "anatomy" : "other";
  const issues = (r.hardFailures || []).map(gateItemText).map(t => ({ kind: kindOf(t), text: clip(t.replace(/^\s*sceneViolation:\s*/i, ""), 140) }));
  if (r.verdict === "PASS" && !issues.length) return { level: "ok", action: "Có thể bấm ☁ Chạy hậu kỳ luôn.", issues };
  if (!issues.length) {
    const tw = transitionWarnings(r).length;
    return { level: "read", action: "Chỉ có cảnh báo" + (tw ? " (" + tw + " chỗ thiếu câu chuyển cảnh)" : "") + ": đọc lướt rồi bấm ☁ Chạy hậu kỳ, không cần viết lại.", issues };
  }
  const kinds = new Set(issues.map(i => i.kind));
  if (["knowledge", "retcon", "stall", "arc"].some(k => kinds.has(k))) return { level: "rewrite", action: "Lỗi nội dung (nhân vật biết điều chưa thể biết / retcon / dậm chân / lệch Arc) — nên ↻ Viết lại, vá vài câu không đủ.", issues };
  if (kinds.has("events") || kinds.has("cast")) return { level: "split", action: "Chương nhồi quá nhiều sự kiện/nhân vật — rút bớt trong Outline (chia sang chương sau) rồi ↻ Viết lại, hoặc nâng giới hạn nếu cố ý.", issues };
  if (kinds.has("scene") || kinds.has("profile") || kinds.has("anatomy")) return { level: "fix", action: "Lỗi vá được: bấm 🔍 Duyệt lại (tự sửa cục bộ). Nếu đọc thấy mạch ổn có thể duyệt tay rồi chạy hậu kỳ" + (kinds.has("profile") ? "; kiểm tra hồ sơ nhân vật nếu hồ sơ mới là chỗ sai" : "") + ".", issues };
  return { level: "fix", action: "Đọc kỹ lỗi bên dưới: sửa tay hoặc 🔍 Duyệt lại; nếu nặng thì ↻ Viết lại.", issues };
}
function _reviewBrief(r) { return r ? { verdict: r.verdict, score: r.score == null ? null : r.score, hard: (r.hardFailures || []).length, warn: (r.warnings || []).length } : null; }
async function runQuickAutoFix(chapter, startReview, deps, opts) {
  opts = opts || {}; deps = deps || {};
  const timeLeft = typeof deps.timeLeft === "function" ? deps.timeLeft : () => Infinity;
  const maxRounds = Math.max(1, Math.min(3, Number(opts.maxRounds) || 1)), minRoundMs = opts.minRoundMs || 120000, minWords = Number(opts.minWords) || 0;
  const out = { attempted: false, rounds: 0, improved: false, restored: false, reason: "", before: _reviewBrief(startReview), after: _reviewBrief(startReview), review: startReview, patched: 0 };
  if (!quickFixNeeded(startReview)) { out.reason = "không cần sửa"; return out; }
  let best = { review: startReview, text: String(chapter.text || ""), wc: chapter.wordCount }, cur = startReview;
  const restoreBest = () => { chapter.text = best.text; chapter.wordCount = best.wc; };
  while (out.rounds < maxRounds && quickFixNeeded(cur)) {
    if (timeLeft() < minRoundMs) { out.reason = "hết thời gian job"; break; }
    out.attempted = true; out.rounds++;
    if (deps.onStatus) deps.onStatus("Tự sửa sau chấm nhanh: vòng " + out.rounds + "/" + maxRounds + "...");
    let rw;
    try { rw = await deps.rewrite(cur, out.rounds); } catch (e) { rw = { ok: false, reason: (e && e.message) || "lỗi khi sửa" }; }
    if (rw && rw.stopped) { restoreBest(); out.reason = "đã dừng"; break; }
    if (!rw || !rw.ok) { restoreBest(); out.reason = "bản sửa bị từ chối: " + String((rw && rw.reason) || "không rõ").slice(0, 160); break; }
    out.patched += Number(rw.patched || 0);
    if (minWords && countWords(chapter.text) < minWords && countWords(best.text) >= minWords) { restoreBest(); out.restored = true; out.reason = "bản sửa làm chương dưới " + minWords + " từ — giữ bản cũ"; break; }
    let rr;
    try { rr = await deps.review(); } catch (e) { rr = { ok: false, reason: (e && e.message) || "review_error" }; }
    if (!rr || !rr.ok) { restoreBest(); out.restored = true; out.reason = "không chấm lại được bản sửa — giữ bản cũ"; break; }
    if (reviewIsBetter(rr.review, best.review)) { best = { review: rr.review, text: String(chapter.text || ""), wc: chapter.wordCount }; cur = rr.review; out.improved = true; }
    else { restoreBest(); out.restored = true; out.reason = "bản sửa không tốt hơn (" + (rr.review.score == null ? "—" : rr.review.score) + " ≤ " + (best.review.score == null ? "—" : best.review.score) + ") — đã khôi phục"; break; }
  }
  out.review = best.review; out.after = _reviewBrief(best.review);
  if (!out.reason) out.reason = quickFixNeeded(best.review) ? "đã sửa nhưng vẫn còn lỗi" : "đã sửa xong";
  return out;
}

// --- Canon version / đánh dấu Sync / kết quả job nền ---
function nextCanonVersion(st) {
  const ex = Math.max(0, ...(((st && st.chapters) || []).map(c => Number(c && c.sync && c.sync.canonVersion) || 0)));
  return Math.max(ex, Number(st && st.canonVersion) || 0) + 1;
}
function applyCanonSync(st, chapter, now) {
  const cv = nextCanonVersion(st);
  st.canonVersion = cv; chapter.canonVersion = cv;
  const warn = !!(chapter.autoUpdateIssues && chapter.autoUpdateIssues.length);
  chapter.sync = Object.assign({ changes: [] }, chapter.sync || {}, { status: warn ? "SYNCED_WITH_WARNINGS" : "SYNCED", canonVersion: cv, syncedAt: now || Date.now() });
  chapter.status = chapter.sync.status;
  return cv;
}
function mergeCanonVersion(local, incoming) { return Math.max(Number(local) || 0, Number(incoming) || 0); }
// Kết quả job nền có phải "trượt Quality Gate" (chương nháp, chưa Sync) không?
function isGateFailedResult(d) {
  if (!d) return false;
  if (d.qualityGateFailed) return true;
  if (d.resultChapter && d.resultChapter.status === "REVISION_REQUIRED") return true;
  const chs = d.storyState && d.storyState.chapters;
  const last = Array.isArray(chs) && chs.length ? chs[chs.length - 1] : null;
  return !!(last && last.status === "REVISION_REQUIRED");
}

/* ===== V12.18 — NHÂN VẬT TRÙNG: nhận diện nhãn chung / tên ngắn, gộp an toàn (dùng chung client + worker) ===== */

const _GENERIC_MC_LABELS = ["nhan vat chinh", "nvc", "main character", "the main character", "protagonist", "the protagonist", "mc", "nhan vat chinh cua truyen"];
const _TIER_ORDER = ["background", "minor", "supporting", "important", "major"];
const _DUP_STOP = new Set(["ba", "ong", "co", "chu", "anh", "chi", "em", "me", "cha", "bo", "thay", "nguoi", "ke", "gia", "cau", "mo", "di", "duong"]);

/* "nhân vật chính", "main character", "protagonist", "nhân vật chính (tên chưa rõ)"... — nhãn chung, KHÔNG phải tên riêng. */
function isGenericMainLabel(name, mcName) {
  const n = normalizeName(name).replace(/[()\[\]{}"'“”‘’.,:;]/g, " ").replace(/\s+/g, " ").trim();
  if (!n) return false;
  if (_GENERIC_MC_LABELS.includes(n)) return true;
  const m = n.match(/^(nhan vat chinh|main character|protagonist)\s+(.+)$/);
  if (!m) return false;
  if (/^(ten chua ro|chua ro ten|chua dat ten|vo danh)$/.test(m[2])) return true;
  const mc = normalizeName(mcName || "");
  return !!mc && (m[2].includes(mc) || mc.includes(m[2]));
}

/* Tên (do AI trích xuất) trỏ tới đâu: hồ sơ Nhân Vật Chính / một nhân vật có sẵn (kể cả theo bí danh) / chưa có. */
function resolveCharacterTarget(state, name) {
  const n = normalizeName(name);
  if (!n) return { kind: "none" };
  const mc = state && state.mainCharProfile, mcName = (mc && mc.name) || "";
  if (mcName && normalizeName(mcName) === n) return { kind: "main" };
  if (mc && Array.isArray(mc.aliases) && mc.aliases.some(a => normalizeName(a) === n)) return { kind: "main", via: "alias" };
  if (mcName && isGenericMainLabel(name, mcName)) return { kind: "main", via: "generic" };
  const list = (state && state.characters) || [];
  let c = list.find(x => normalizeName(x.name) === n);
  if (c) return { kind: "character", character: c };
  c = list.find(x => Array.isArray(x.aliases) && x.aliases.some(a => normalizeName(a) === n));
  if (c) return { kind: "character", character: c, via: "alias" };
  /* V14.7.20: "chị Linh", "anh Hùng", "Linh" (gọi tắt) → bỏ danh xưng rồi khớp tên đầy đủ/bí danh; chỉ nhận khi DUY NHẤT một người khớp. */
  const stripped = stripNameHonorific(name), ns = normalizeName(stripped);
  if (!ns || NAME_PRONOUN_TAILS.includes(ns)) return { kind: "none" };   // chỉ là danh xưng / đại từ ("chị", "anh ấy")
  if (isGenericAddressName(name)) return { kind: "none" };   // V14.7.37: "Gã hàng xóm", "Giám đốc vận hành" không phải tên riêng
  if (ns.length < 2) return { kind: "new" };
  const hits = [];
  const matches = nm => { const x = normalizeName(nm); return !!x && (x === ns || x.endsWith(" " + ns) || (x.length >= 3 && ns.endsWith(" " + x))); };
  if (mc && (matches(mcName) || (Array.isArray(mc.aliases) && mc.aliases.some(matches)))) hits.push({ kind: "main", label: mcName });
  list.forEach(x => { if (x && (matches(x.name) || (Array.isArray(x.aliases) && x.aliases.some(matches)))) hits.push({ kind: "character", character: x, label: x.name }); });
  if (hits.length === 1) return Object.assign({}, hits[0], { via: ns === n ? "short" : "honorific" });
  if (hits.length > 1) return { kind: "ambiguous", names: hits.map(h => h.label) };
  return { kind: "new" };
}
const NAME_HONORIFIC_WORDS = ["anh", "chi", "em", "co", "chu", "bac", "ong", "ba", "thim", "cau", "mo", "di", "duong", "thay", "cu", "sep"];
const NAME_PRONOUN_TAILS = ["ay", "ta", "kia", "do", "no", "nay"];
/* Bỏ danh xưng đứng đầu ("chị Linh" → "Linh"); "anh ấy" → "ấy" (đại từ, xử lý riêng). */
function stripNameHonorific(name) {
  const w = String(name || "").trim().split(/\s+/).filter(Boolean);
  while (w.length && NAME_HONORIFIC_WORDS.includes(normalizeName(w[0]))) w.shift();
  return w.join(" ");
}
/* Ghi nhớ cách gọi ("chị Linh") thành bí danh của NV đã nhận diện duy nhất, để lần sau khớp thẳng. */
function learnCharacterAlias(c, surface) {
  if (!c || !surface) return false;
  const s = String(surface).trim(), ns = normalizeName(stripNameHonorific(s));
  if (!s || !ns || NAME_PRONOUN_TAILS.includes(ns) || normalizeName(s) === normalizeName(c.name)) return false;
  if (!Array.isArray(c.aliases)) c.aliases = [];
  if (c.aliases.length >= 6 || c.aliases.some(a => normalizeName(a) === normalizeName(s))) return false;
  c.aliases.push(s.slice(0, 40)); return true;
}

/* AI báo thêm về nhân vật chính: chỉ cập nhật các trường trạng thái (không đụng hồ sơ do người dùng nhập). */
function applyMainCharUpdate(profile, u, sourceText, st) {
  if (!profile || !u) return false;
  let changed = false;
  ["currentLocation", "physicalState", "mentalState", "secret"].forEach(k => { if (u[k] && String(u[k]).trim()) { profile[k] = u[k]; changed = true; } });
  // V14.1: trường tu luyện (cảnh giới đổi cần explicitCoreChange + bằng chứng trích từ chương, như nghề/chức vụ).
  const explicit = u.explicitCoreChange === true && String(u.changeEvidence || "").trim().length >= 12 && (sourceText == null || evidenceInText(u.changeEvidence, sourceText));
  const before = JSON.stringify(profile);
  applyCultivationUpdate(profile, u, { explicit, evidence: u.changeEvidence, state: st || (typeof state !== "undefined" ? state : null) });
  /* V14.7.19: nhân vật chính cũng nhận cập nhật 18+ (kinh nghiệm/ranh giới/sở thích) — nối ý mới, không ghi đè; chặn nếu < 18 tuổi. */
  { const ag = profileAgeNum(profile, u);
    if (ag === null || ag >= 18) ["sexualExperience", "boundaries", "preferences"].forEach(k => {
      if (u[k] && String(u[k]).trim()) { const m = mergeTextSegments(profile[k], String(u[k]).trim(), 2500); if (m !== String(profile[k] || "")) { profile[k] = m; changed = true; } }
    }); }
  if (JSON.stringify(profile) !== before) changed = true;
  return changed;
}

/* V14.7.21: hồ sơ nhân vật bị lặp một ý hàng chục lần vì AI DIỄN ĐẠT LẠI mỗi chương ("mâu thuẫn giữa sự kiêu kỳ... và sự yếu đuối...") —
   cách cũ chỉ bỏ đoạn trùng NGUYÊN VĂN. Nay so từ khóa: đoạn có phần lớn từ trùng đoạn đã có là diễn đạt lại → bỏ. */
const _SEG_STOP = new Set(["va", "la", "cua", "cho", "voi", "mot", "nhung", "cac", "da", "dang", "se", "thi", "ma", "nay", "do", "kia", "duoc", "bi", "boi", "tai", "trong", "ngoai", "tren", "duoi", "den", "tu", "rat", "hon", "nhu", "khi", "neu", "vi", "nen", "de", "co", "khong", "cung", "van", "con", "ra", "vao", "len", "xuong", "nhieu", "it", "luon", "thuong", "hay", "moi", "nao", "gi", "ai", "sau", "truoc", "giua", "qua", "lai"]);
function _segTokens(s) { return new Set(normalizeName(s).replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(w => w.length >= 2 && !_SEG_STOP.has(w))); }
function segmentsNearDuplicate(a, b) {
  const A = _segTokens(a), B = _segTokens(b); if (!A.size || !B.size) return false;
  let i = 0; A.forEach(w => { if (B.has(w)) i++; });
  const u = A.size + B.size - i, mn = Math.min(A.size, B.size);
  return i / u >= 0.5 || (mn >= 4 && i / mn >= 0.8);
}
/* Giữ đoạn xuất hiện TRƯỚC (bản gốc/cũ nhất); bỏ đoạn sau nếu gần trùng đoạn đã giữ. */
function dedupeTextSegments(text, max) {
  const parts = String(text || "").split(/;\s*/).map(p => p.trim()).filter(Boolean), kept = [];
  parts.forEach(p => { if (!kept.some(k => normalizeName(k) === normalizeName(p) || segmentsNearDuplicate(k, p))) kept.push(p); });
  const out = kept.join("; ");
  return max && out.length > max ? out.slice(-max) : out;
}
const CHAR_ACCUM_TEXT_FIELDS = ["appearance", "personality", "goals", "secret", "weakness", "fear", "knowledge", "independentPlot", "strength", "speech", "sexualExperience", "boundaries", "taboos", "preferences", "attractionToMC", "tensionWithMC", "consentNotes", "newDetails", "currentState"];
/* Dọn hồ sơ đã bị lặp: nhân vật phụ + nhân vật chính. Trả số ô được rút gọn và số ký tự giảm. */
function cleanCharacterRepeats(st) {
  const out = { fields: 0, chars: 0, saved: 0 };
  const people = [st && st.mainCharProfile].concat((st && st.characters) || []).filter(Boolean);
  people.forEach(c => {
    let hit = false;
    CHAR_ACCUM_TEXT_FIELDS.forEach(k => {
      const v = c[k]; if (typeof v !== "string" || v.length < 40) return;
      const d = dedupeTextSegments(v); if (d.length < v.trim().length) { out.saved += v.length - d.length; c[k] = d; out.fields++; hit = true; }
    });
    if (hit) out.chars++;
  });
  return out;
}
function mergeTextSegments(a, b, max) {
  max = max || 2500;
  const x = String(a || "").trim(), y = String(b || "").trim();
  if (!y) return x;
  if (!x) return y.slice(0, max);
  const nx = normalizeName(x), ny = normalizeName(y);
  if (nx === ny || nx.includes(ny)) return x;
  if (ny.includes(nx)) return y.slice(0, max);
  const base = dedupeTextSegments(x);
  const fresh = []; y.split(/;\s*/).forEach(seg => { const s = seg.trim(); if (s && !nx.includes(normalizeName(s)) && !fresh.some(f => segmentsNearDuplicate(f, s)) && !base.split(/;\s*/).some(k => segmentsNearDuplicate(k, s))) fresh.push(s); });
  if (!fresh.length) return base;
  const parts = base.split(/;\s*/).concat(fresh);
  while (parts.length > 1 && parts.join("; ").length > max) parts.shift();
  return parts.join("; ").slice(-max);
}

/* Gộp hồ sơ `source` vào `target` (target là bản giữ lại). Không mất thông tin: trường trống thì điền, trường chữ thì nối ý mới. */
function mergeCharacterRecords(target, source) {
  const SKIP = ["id", "name", "relationships", "history", "aliases", "coreIdentity", "tier", "firstAppearance", "lastAppearance", "dead", "deathChapter", "locked", "coreLocked"];
  const TEXT = ["appearance", "personality", "goals", "secret", "weakness", "fear", "knowledge", "independentPlot", "speech", "strength", "role", "relevanceToMC", "arts", "fortune", "grudges", "innerDemon", "karma"];
  Object.keys(source).forEach(k => {
    if (SKIP.includes(k)) return;
    const v = source[k];
    if (v == null || v === "") return;
    if (TEXT.includes(k)) target[k] = mergeTextSegments(target[k], v, (k === "role" || k === "relevanceToMC") ? 400 : 2500);
    else if (target[k] == null || target[k] === "") target[k] = v;
  });
  if (_TIER_ORDER.indexOf(source.tier) > _TIER_ORDER.indexOf(target.tier)) target.tier = source.tier;
  const nums = (p, q, pick) => { const a = target[p], b = source[q]; return a == null ? b : (b == null ? a : pick(a, b)); };
  target.firstAppearance = nums("firstAppearance", "firstAppearance", Math.min);
  target.lastAppearance = nums("lastAppearance", "lastAppearance", Math.max);
  if (source.dead && !target.dead) { target.dead = true; target.deathChapter = source.deathChapter != null ? source.deathChapter : target.deathChapter; }
  const seenRel = new Set(), rels = [];
  (target.relationships || []).concat(source.relationships || []).forEach(r => {
    const k = normalizeName(r && r.withName);
    if (!k || seenRel.has(k) || k === normalizeName(target.name)) return;
    seenRel.add(k); rels.push(r);
  });
  target.relationships = rels;
  target.history = (Array.isArray(target.history) ? target.history : []).concat(Array.isArray(source.history) ? source.history : []).slice(-100);
  const aliases = [];
  (target.aliases || []).concat(source.aliases || [], [source.name]).forEach(a => {
    const k = normalizeName(a);
    if (k && k !== normalizeName(target.name) && !aliases.some(x => normalizeName(x) === k)) aliases.push(String(a).trim());
  });
  target.aliases = aliases;
  return target;
}

/* Gợi ý các mục có thể trùng (CHỈ gợi ý — người dùng quyết định). state.ignoredDupPairs: các cặp "Giữ riêng". */
function findDuplicateCharacterGroups(state) {
  const out = [], seen = new Set();
  const chars = (state && state.characters) || [], mc = state && state.mainCharProfile, mcName = (mc && mc.name) || "";
  const mcN = normalizeName(mcName), ignored = new Set((state && state.ignoredDupPairs) || []);
  const push = (src, targetId, targetName, type, reason, confidence) => {
    const key = src.id + "|" + (targetId || "");
    if (seen.has(key) || ignored.has(key)) return;
    seen.add(key);
    out.push({ key, sourceId: src.id, sourceName: src.name, targetId: targetId || null, targetName: targetName || "", type, reason, confidence });
  };
  const cands = chars.filter(c => /protagonist|nhan vat chinh|nam chinh|nu chinh/.test(normalizeName(c.role)) && !isGenericMainLabel(c.name, mcName));
  const flagged = new Set();
  chars.forEach(c => {
    const n = normalizeName(c.name);
    if (!n) return;
    if (mcN && n === mcN) { push(c, "MAIN", mcName, "main_name", "Trùng tên với hồ sơ Nhân Vật Chính", "high"); flagged.add(c.id); return; }
    if (!isGenericMainLabel(c.name, mcName)) return;
    flagged.add(c.id);
    if (mcN) push(c, "MAIN", mcName, "main_generic", "Nhãn chung “nhân vật chính” — chính là " + mcName, "high");
    else if (cands.length === 1) push(c, cands[0].id, cands[0].name, "main_generic", "Nhãn chung “nhân vật chính” — có vẻ là " + cands[0].name, "medium");
    else push(c, null, "", "generic_unresolved", "Nhãn chung “nhân vật chính” nhưng chưa khai báo Nhân Vật Chính", "medium");
  });
  const toks = c => honorificCore(c.name).split(" ").filter(Boolean);   // V14.8.9: bỏ danh xưng để "Chị Trang" khớp "Đỗ Hà Trang"
  chars.forEach(a => {
    if (flagged.has(a.id)) return;
    const ta = toks(a);
    if (!ta.length || (ta.length === 1 && (_DUP_STOP.has(ta[0]) || ta[0].length < 2))) return;
    if (mcN) {
      const tm = mcN.split(" ").filter(Boolean);
      if (ta.length < tm.length && ta.every(t => tm.includes(t))) { push(a, "MAIN", mcName, "alias", "Tên ngắn trùng một phần với nhân vật chính " + mcName, "medium"); return; }
    }
    const longer = chars.filter(b => b !== a && !flagged.has(b.id) && (() => { const tb = toks(b); return ta.length < tb.length && ta.every(t => tb.includes(t)); })());
    if (longer.length === 1) push(a, longer[0].id, longer[0].name, "alias", "“" + a.name + "” trùng một phần với “" + longer[0].name + "” — có thể cùng một người", "medium");
  });
  return out;
}

/* Gộp nhân vật `sourceId` vào `targetId` ("MAIN" = hồ sơ Nhân Vật Chính: chỉ điền ô còn trống, không ghi đè nội dung người dùng đã nhập). */
/* V14.7.25: xóa/gộp nhân vật chỉ xóa khỏi Character Database; thẻ trong Current Status (statusState.characterStates) và dòng
   "• Tên: …" trong văn bản Current Status vẫn còn → nhân vật đã xóa/gộp vẫn hiện ở Status. Dọn theo tên/bí danh/id.
   intoChar ({id,name}): khi GỘP, thẻ của nhân vật nguồn được chuyển cho nhân vật đích nếu đích chưa có thẻ, ngược lại bỏ. */
function purgeCharacterFromStatus(st, names, ids, intoChar) {
  const ss = st && st.statusState; if (!ss || !Array.isArray(ss.characterStates)) return 0;
  const ns = new Set((names || []).map(normalizeName).filter(Boolean)), idset = new Set((ids || []).filter(Boolean).map(String));
  const nameOf = x => normalizeName((x && (x.name || x.characterName)) || "");
  const hit = x => !!x && ((x.characterId && idset.has(String(x.characterId))) || ns.has(nameOf(x)));
  let hasTargetCard = !!intoChar && ss.characterStates.some(x => x && !hit(x) && ((x.characterId && String(x.characterId) === String(intoChar.id)) || nameOf(x) === normalizeName(intoChar.name)));
  let changed = 0;
  ss.characterStates = ss.characterStates.map(x => {
    if (!hit(x)) return x; changed++;
    if (intoChar && !hasTargetCard) { hasTargetCard = true; return Object.assign({}, x, { characterId: intoChar.id, name: intoChar.name, characterName: intoChar.name }); }
    return null;
  }).filter(Boolean);
  if (changed && typeof st.currentStatus === "string" && st.currentStatus.includes("- Thông tin nhân vật cập nhật:")) st.currentStatus = replaceStatusCharacterBlock(st.currentStatus, ss.characterStates);
  return changed;
}
function mergeCharacterIntoState(state, sourceId, targetId) {
  const chars = state.characters || [], src = chars.find(c => c.id === sourceId);
  if (!src) return { ok: false, reason: "không thấy mục nguồn" };
  let targetName;
  if (targetId === "MAIN") {
    const p = state.mainCharProfile;
    if (!p || !String(p.name || "").trim()) return { ok: false, reason: "chưa khai báo Nhân Vật Chính" };
    Object.keys(src).forEach(k => {
      const pk = k === "strength" ? "skills" : k, v = src[k];
      if (typeof v !== "string" || !v.trim() || !(pk in p) || pk === "name") return;
      if (!String(p[pk] || "").trim()) p[pk] = v;
    });
    const al = Array.isArray(p.aliases) ? p.aliases.slice() : [];
    if (normalizeName(src.name) !== normalizeName(p.name) && !al.some(x => normalizeName(x) === normalizeName(src.name))) al.push(String(src.name).trim());
    p.aliases = al; targetName = p.name;
  } else {
    const tgt = chars.find(c => c.id === targetId && c.id !== sourceId);
    if (!tgt) return { ok: false, reason: "không thấy mục đích" };
    mergeCharacterRecords(tgt, src); targetName = tgt.name;
  }
  purgeCharacterFromStatus(state, [src.name].concat(Array.isArray(src.aliases) ? src.aliases : []), [src.id], targetId === "MAIN" ? null : { id: targetId, name: targetName });
  state.characters = chars.filter(c => c.id !== sourceId);
  const sn = normalizeName(src.name);
  state.characters.forEach(c => {
    if (!Array.isArray(c.relationships)) return;
    c.relationships.forEach(r => { if (r && normalizeName(r.withName) === sn) r.withName = targetName; });
    const seenR = new Set();
    c.relationships = c.relationships.filter(r => { const k = normalizeName(r && r.withName); if (!k || k === normalizeName(c.name) || seenR.has(k)) return false; seenR.add(k); return true; });
  });
  return { ok: true, from: src.name, into: targetName };
}

const SCENE_PLAN_SYSTEM_PROMPT = "Lập kế hoạch scene cho tiểu thuyết dài kỳ tiếng Việt. Trả đúng JSON được yêu cầu, không viết văn xuôi, không thêm biến cố lớn ngoài brief/canon.";
const EROTIC_SCENE_LOCK = "QUY TẮC CẢNH NÓNG (bắt buộc khi scene là cảnh nóng giữa người trưởng thành; viết thẳng, không tự kiểm duyệt, không fade-to-black): lúc đang làm tình dùng từ thô tục đời thường (cặc, lồn, địt, nứng, nước lồn, tinh trùng…), không thay bằng ẩn dụ hoa mỹ; mỗi đoạn nóng đủ 4 lớp: cơ thể theo hồ sơ + cảm giác thể xác (căng, ướt, nóng, run) + nội tâm (xấu hổ↔dục, kháng cự↔cơ thể phản ứng) + âm thanh/nhịp (da chạm, hơi thở, rên, thoại); tăng thoại theo vai và quyền lực; chậm từng nhịp, không tóm tắt cao trào trong 1–2 câu, không chuyển cảnh trước khi hoàn tất; nhịp cảnh KHÔNG theo công thức cố định, độ dài theo mức Độ dài cảnh nóng của người dùng (xem BIẾN THỂ CẢNH NÓNG); không bịa số đo ngoài hồ sơ; trừ khi mệnh lệnh người dùng chỉ định dừng ở mốc khác.";
const SCENE_SYSTEM_PROMPT = "Viết văn xuôi tiểu thuyết tiếng Việt tự nhiên, 100% tiếng Việt có dấu. Đây là scene nối tiếp: giữ liên tục nhân vật, thời gian, địa điểm, quan hệ, xưng hô và trạng thái; không lặp đoạn trước, không meta, không tiêu đề, chỉ trả văn xuôi. Show, don't tell; câu có nhịp dài ngắn; không lặp sáo ngữ hoặc cụm cảm giác đã dùng ở đoạn trước; lời thoại đúng giọng từng người. Với cảnh người lớn: chỉ nhân vật từ 18 tuổi trở lên theo RÀO_CHẮN_TUỔI trong STYLE LOCK; quy tắc này không bao giờ bị chỉ dẫn khác ghi đè. Khi STYLE LOCK có mức_18+ và scene là cảnh nóng giữa người trưởng thành: viết đúng mức đó, trực tiếp, không tự kiểm duyệt, không fade-to-black, không tóm tắt thay cho cảnh.";

/* V14.0.6: VÒNG ĐIỀU PHỐI ADAPTIVE SCENE DÙNG CHUNG client + worker nền.
   Mọi thứ phụ thuộc môi trường (gọi AI, state, định tuyến model, đồng hồ) được truyền qua `deps`:
     deps.state, deps.callAI(prompt, opts) -> {text}, deps.buildContract(st, n, prior), deps.requiredBeats(st, n),
     deps.style(nsfw) -> string, deps.route(scene, o, tail) -> {model, nsfw}, deps.onNsfw(scene, route)?,
     deps.timeLeft()? -> ms còn lại (worker nền), deps.minSceneMs?/deps.minTopUpMs? ngưỡng dừng sớm.
   Trả: {rejected, reason} | {text, plan, underTarget, usedNsfw, timedOut?} | null (lỗi API ở scene). */
/* ===== V14.5.0 — CÁCH 3: MỖI CẢNH GẮN VỚI MỤC OUTLINE, APP KIỂM TRA KẾ HOẠCH TRƯỚC KHI VIẾT =====
   Outline dạng "Chương N — Tiêu đề Sự kiện: …" + các dòng gạch đầu dòng (+ Kháng cự/Hậu quả/Móc kết) được tách thành các MỤC đánh số.
   AI lập kế hoạch cảnh phải khai báo scene nào thực hiện mục nào; app kiểm tra (0 token) mọi mục đều có cảnh, đúng thứ tự, không dồn/trùng.
   Sai -> lập lại; vẫn sai -> dựng cảnh theo từng mục Outline (1 mục = 1 cảnh) từ chính kế hoạch AI (nhân vật/nơi/giờ). Chỉ áp dụng khi chương có 3–10 mục. */
function outlineChapterItems(content, ol) {
  const out = {}; let cur = 0;
  const META_RE = /(?=(?:Kháng cự|Hậu quả|Móc kết)\s*:)/u;
  const parseMeta = (txt, meta) => {
    const m = String(txt).match(/^(Kháng cự|Hậu quả|Móc kết)\s*:\s*([\s\S]*)$/u);
    if (!m) return;
    meta[m[1] === 'Kháng cự' ? 'resistance' : (m[1] === 'Hậu quả' ? 'consequence' : 'hook')] = m[2].trim().replace(/[.;\s]+$/u, '');
  };
  let bodyMode = false; // V14.7.12: "Chương N" đứng riêng, mỗi dòng bên dưới là một ý
  outlineNormalizeText(content).split(/\n+/).forEach(l => {
    const line = l.trim(); if (!line) return;
    const hm = line.match(/^(?:[-*•]\s*)?(?:chương|chuong|chapter|chap|ch)\.?\s*(\d{1,4})\s*[:.)\-–—]?\s*$/i);
    if (hm) { cur = Number(hm[1]); out[cur] = { title: '', items: [], meta: {} }; bodyMode = true; return; }
    if (bodyMode && cur && out[cur] && !/^(?:[-*•]\s*)?(?:chương|chuong|chapter|chap|ch)\.?\s*\d{1,4}\s*[–—-]\s*\d/i.test(line) && !/^(?:[-*•]\s*)?(?:ch(?:ư[ơ]ng)?\.?\s*)?\d{1,4}\s*[:.)]\s*\S{3}/i.test(line)) {
      const pieces = line.replace(/^[•\-*–·▪◦●]\s*/, '').trim().split(META_RE);
      const item = (pieces[0] || '').replace(/[.;\s]+$/u, '').trim();
      if (item.length >= 4 && !/^(Kháng cự|Hậu quả|Móc kết)\s*:/u.test(item)) out[cur].items.push(item);
      pieces.slice(/^(Kháng cự|Hậu quả|Móc kết)\s*:/u.test(pieces[0] || '') ? 0 : 1).forEach(x => parseMeta(x, out[cur].meta));
      return;
    }
    bodyMode = false;
    const m = line.match(/^(?:[-*•]\s*)?(?:ch(?:ư[ơ]ng)?\.?\s*)?(\d{1,4})\s*[:.)\-–—]\s*(.+)$/i);
    if (m && m[2] && m[2].trim().length >= 8) {
      cur = Number(m[1]);
      const body = m[2].trim(), k = body.search(/Sự kiện\s*:/u);
      const title = k > 0 ? body.slice(0, k).trim() : '';
      const pieces = (k >= 0 ? body.slice(k).replace(/^Sự kiện\s*:\s*/u, '') : body).split(META_RE);
      const event = (pieces[0] || '').replace(/[.;\s]+$/u, '').trim();
      out[cur] = { title, items: event ? [event] : [], meta: {} };
      pieces.slice(1).forEach(x => parseMeta(x, out[cur].meta));
      return;
    }
    if (cur && out[cur] && /^[•\-*–·▪◦●]\s*\S/.test(line)) {
      const pieces = line.replace(/^[•\-*–·▪◦●]\s*/, '').trim().split(META_RE);
      const item = (pieces[0] || '').replace(/[.;\s]+$/u, '').trim();
      if (item.length >= 4) out[cur].items.push(item);
      pieces.slice(1).forEach(x => parseMeta(x, out[cur].meta));
    }
  });
  Object.keys(out).forEach(k => { if (out[k] && out[k].meta) out[k].meta = dedupeOutlineMeta(out[k].meta, out[k].items); }); // V14.5.14: Hậu quả trùng mục -> bỏ
  return _outlineRemapLocal(out, ol);
}
function validateOutlineMapping(plan, items) {
  const errs = [], N = Array.isArray(items) ? items.length : 0, scenes = (plan && plan.scenes) || [];
  if (!N) return errs;
  const owner = {}; let bridges = 0, lastMax = 0;
  scenes.forEach(s => {
    const idx = Array.from(new Set((Array.isArray(s.outlineItems) ? s.outlineItems : []).map(Number).filter(n => Number.isInteger(n) && n >= 1 && n <= N))).sort((a, b) => a - b);
    if (!idx.length) { bridges++; return; }
    if (idx.length > 3 || idx[idx.length - 1] - idx[0] + 1 !== idx.length) errs.push((s.id || 'scene') + ' gom mục ' + idx.join(',') + ': mỗi scene chỉ thực hiện 1–3 mục LIỀN KỀ.');
    if (idx[0] <= lastMax) errs.push((s.id || 'scene') + ' đảo/lặp thứ tự mục Outline (mục ' + idx[0] + ' đã nằm ở scene trước).');
    lastMax = Math.max(lastMax, idx[idx.length - 1]);
    idx.forEach(n => { owner[n] = (owner[n] || 0) + 1; });
  });
  for (let n = 1; n <= N; n++) { if (!owner[n]) errs.push('Mục Outline ' + n + ' chưa có scene thực hiện: «' + String(items[n - 1]).slice(0, 90) + '»'); else if (owner[n] > 1) errs.push('Mục Outline ' + n + ' bị ' + owner[n] + ' scene cùng thực hiện.'); }
  if (bridges > 1) errs.push('Có ' + bridges + ' scene không gắn mục Outline nào (chỉ được tối đa 1 scene nối/chuyển).');
  return errs.slice(0, 8);
}
function buildOutlineGraph(candidate, items, meta, limits, contract, hotWeight) {
  const n = items.length, groups = [];
  const size = n <= 6 ? 1 : Math.ceil(n / 6);
  for (let i = 0; i < n; i += size) groups.push(items.slice(i, i + size).map((t, k) => ({ idx: i + k + 1, text: t })));
  const cs = (candidate && candidate.scenes) || [];
  const fallbackCast = ((contract && contract.allowedCharacters) || []).slice(0, 3);
  /* V14.7.14: nhóm beat là cảnh nóng được chia ngân sách từ x1,6 (tổng chương không đổi) để đủ chỗ tả từng hành động. */
  const weights = groups.map(g => Math.max(200, g.reduce((a, x) => a + x.text.length, 0)) * (textHasNsfwKeyword(g.map(x => x.text).join(' ')) ? (Number(hotWeight) > 0 ? Number(hotWeight) : 1.6) : 1));
  const wSum = weights.reduce((a, b) => a + b, 0);
  const scenes = groups.map((g, i) => {
    const ref = cs.length ? cs[Math.min(cs.length - 1, Math.floor(i * cs.length / groups.length))] : {};
    const nextText = groups[i + 1] ? groups[i + 1][0].text : ((meta && meta.hook) || '');
    return {
      id: 'S' + (i + 1),
      purpose: 'Thực hiện mục Outline ' + g.map(x => x.idx).join(', '),
      beats: g.map(x => String(x.text).slice(0, 500)),
      characters: (ref.characters && ref.characters.length) ? ref.characters.slice() : fallbackCast.slice(),
      location: ref.location || '', time: ref.time || '',
      targetWords: Math.max(350, Math.round((weights[i] / wSum) * ((limits && limits.target) || 5000) / 50) * 50),
      mustChange: g.map(x => x.text).join('; ').slice(0, 400),
      handoff: (nextText ? 'Dẫn sang: ' + String(nextText).slice(0, 220) : 'Kết chương theo Outline').slice(0, 400),
      outlineItems: g.map(x => x.idx)
    };
  });
  return { chapterGoal: (candidate && candidate.chapterGoal) || String(items[0] || '').slice(0, 300), endingAnchor: (meta && meta.hook) || (candidate && candidate.endingAnchor) || '', scenes };
}
async function runAdaptiveChapterPipeline(o, deps) {
  const st = deps.state, callAI = deps.callAI, t0 = Date.now();
  let priorChapters = acceptedStoryChapters(o.priorChapters || []);
  { /* V14.11.3: giữ chương NGAY TRƯỚC dù chưa Sync (xem buildRecentBlocks); đánh số theo mọi chương còn hiệu lực */
    const _all = activeStoryChapters(o.priorChapters || []), _la = _all[_all.length - 1];
    if (_la && String(_la.text || '').trim() && priorChapters[priorChapters.length - 1] !== _la) priorChapters = priorChapters.concat([_la]);
  }
  const limits = adaptiveChapterWordLimits(st);
  const timeLeft = typeof deps.timeLeft === 'function' ? deps.timeLeft : () => Infinity;
  const minSceneMs = deps.minSceneMs || 70000, minTopUpMs = deps.minTopUpMs || 70000;
  const sceneNeedMs = sc => Math.max(minSceneMs, Math.min(240000, Math.round((Number(sc && sc.targetWords) || 0) * 45)));   // V14.7.59: scene dài (trần nâng 3800 từ) cần nhiều thời gian hơn 70s mới bắt đầu được; scene ≤~1550 từ giữ nguyên 70s
  const recent = buildRecentBlocks(priorChapters).recentFullText;
  const chapterNumber = priorChapters.length + 1;
  /* V14.11.4: Story Integrity — sổ làm việc (vật dụng/chấn thương/bí mật) + chính sách kết. Xác định, không gọi AI. */
  const IG = igPipelineSetup(st, priorChapters, [st.chapterOutline, st.nextChapterHint, st.directive]);
  let chapterContract = deps.buildContract(st, chapterNumber, priorChapters);
  const requiredBeats = deps.requiredBeats(st, chapterNumber);
  const outlineItems = (deps.outlineMap !== false && Array.isArray(chapterContract.outlineItems) && chapterContract.outlineItems.length >= 3 && chapterContract.outlineItems.length <= 10) ? chapterContract.outlineItems : null;
  let outlineMap = '';
  const planPrompt = buildAdaptiveScenePlanPrompt({
    outlineItems, outlineMeta: chapterContract.outlineMeta || null,
    state: st, context: o.context, recent, matureBlock: matureScenePlanBlock(st, chapterNumber, priorChapters),
    directive: st.directive, hint: (chapterHintVerification(st, chapterNumber).text || ""), requiredBeats,
    arcProgress: arcProgressPrompt(st, chapterNumber, { stage: true }),
    allowedCast: chapterContract.allowedCharacters.join(', '),
    forbiddenDrift: chapterContract.forbiddenDrift.join(' '), chapterContract
  });
  const resumeCp = validateResumeCheckpoint(o.resume, o.resumeSig || '');   // V14.8.3
  let graph = resumeCp ? JSON.parse(JSON.stringify(resumeCp.graph)) : null, planError = '', lastCandidate = null, lastChecked = null, strippedCast = [];
  for (let planAttempt = 1; planAttempt <= 2 && !graph; planAttempt++) {
    try {
      const correction = planAttempt > 1 ? "\nPLAN BỊ TỪ CHỐI. Sửa đúng lỗi Contract sau, không mở tuyến mới:\n" + planError : "";
      const planRes = await callAI(planPrompt + correction, { maxTokens: planAttempt > 1 ? 7800 : 5000, temperature: planAttempt > 1 ? 0.15 : 0.25, modelOverride: o.model, systemPrompt: SCENE_PLAN_SYSTEM_PROMPT });
      const rawPlan = String(planRes && planRes.text || '');
      const candidate = normalizeAdaptiveScenePlan(rawPlan, st);
      if (!candidate) {
        const snippet = rawPlan.replace(/\s+/g, ' ').trim().slice(0, 140);
        planError = 'Không parse được JSON Scene Graph; trả duy nhất JSON object, không markdown/lời dẫn.'
          + (rawPlan.trim() ? ' [model trả ' + rawPlan.length + ' ký tự' + (planRes && planRes.finishReason ? ', finish=' + planRes.finishReason : '') + ': "' + snippet + '"]' : ' [model trả RỖNG' + (planRes && planRes.finishReason ? ', finish=' + planRes.finishReason : '') + ']');
      } else {
        const checked = validateAdaptiveScenePlan(candidate, chapterContract);
        lastCandidate = candidate; lastChecked = checked;
        if (checked.ok && outlineItems) { const om = validateOutlineMapping(candidate, outlineItems); if (om.length) { checked.ok = false; checked.mappingOnly = true; checked.errors = om.map(x => 'OUTLINE: ' + x); } }
        if (checked.ok && chapterNeedsHeat(st) && !planHasHotBeat(candidate)) { checked.ok = false; checked.heatOnly = true; checked.errors = ['THIẾU CẢNH NÓNG: Trọng tâm PRIMARY bắt buộc có ít nhất một scene ghi đúng cụm "cảnh nóng" trong beats, nêu 2 nhân vật trưởng thành, targetWords ≥ 2000.']; }
        lastChecked = checked;
        if (checked.ok) { graph = candidate; if (outlineItems) outlineMap = 'ai'; } else planError = checked.errors.join(' | ');
      }
    } catch (e) { planError = e && e.message || 'plan failed'; }
  }
  // V14.0.11: sau 2 lượt vẫn CHỈ sai ở chỗ có tên người ngoài Canon Cast (vai phụ thoáng qua: phục vụ, bảo vệ, bác sĩ…) -> gỡ tên đó khỏi
  // danh sách nhân vật của scene thay vì làm hỏng cả job. Mọi lỗi khác (drift tuyến, thiếu mustChange…) vẫn bị từ chối như cũ.
  if (!graph && lastCandidate && lastChecked && lastChecked.outsiders && lastChecked.outsiders.length && lastChecked.errors.length === 1) {
    const out = new Set(lastChecked.outsiders.map(normalizeName));
    // Chỉ gỡ nếu tên CHỈ nằm ở danh sách characters (vai thoáng qua). Tên xuất hiện trong beats/purpose/mustChange/handoff/goal = tình tiết mang tên đó -> từ chối.
    const plotText = normalizeName(JSON.stringify({ g: lastCandidate.chapterGoal, e: lastCandidate.endingAnchor, s: (lastCandidate.scenes || []).map(sc => Object.assign({}, sc, { characters: undefined })) }));
    const plotBearing = [...out].some(n => plotText.includes(n));
    if (!plotBearing) {
    (lastCandidate.scenes || []).forEach(sc => { sc.characters = (sc.characters || []).filter(n => !out.has(normalizeName(n))); });
    const rechecked = validateAdaptiveScenePlan(lastCandidate, chapterContract);
    if (rechecked.ok) { graph = lastCandidate; strippedCast = lastChecked.outsiders.slice(0, 8); }
    }
  }
  if (!graph && outlineItems && lastCandidate && lastChecked && lastChecked.mappingOnly) { graph = buildOutlineGraph(lastCandidate, outlineItems, chapterContract.outlineMeta, limits, chapterContract, hotLengthFactors(st).weight); outlineMap = 'fallback'; }
  if (!graph && lastCandidate && lastChecked && lastChecked.heatOnly) { graph = injectHotBeat(lastCandidate, st, chapterContract); }
  if (!graph) return { rejected: true, reason: 'PLAN_REJECTED: ' + (planError || 'Scene Graph không hợp lệ') };
  if (chapterNeedsHeat(st) && !planHasHotBeat(graph)) graph = injectHotBeat(graph, st, chapterContract);
  /* V14.11.3: NEO MỞ CHƯƠNG (xác định, không phụ thuộc AI lập kế hoạch). Chương trước dừng giữa cảnh, hoặc người dùng ghi "mở tiếp ngay từ…" ->
     scene đầu bắt buộc nối đúng điểm kết chương trước; AI plan hay đặt cảnh nối tiếp ở scene sau và mở bằng cảnh đã diễn ra. */
  if (!resumeCp && priorChapters.length && graph.scenes && graph.scenes.length) {
    const _pv = priorChapters[priorChapters.length - 1];
    const _hintTxt = [st.nextChapterHint, st.directive, st.chapterOutline].map(v => String(v || '')).join('\n');
    if (chapterEndsUnfinished(_pv) || /mở tiếp (?:ngay )?(?:từ|tại)|nối tiếp ngay|viết tiếp ngay|tiếp ngay từ cảnh/i.test(_hintTxt)) {
      const _tail = String(_pv.text || '').trim().slice(-360).replace(/\s+/g, ' ');
      const _s0 = graph.scenes[0], _tag = 'MỞ ĐÚNG TẠI ĐIỂM KẾT CHƯƠNG TRƯỚC';
      if (_s0 && !(Array.isArray(_s0.beats) && _s0.beats.some(b => String(b).indexOf(_tag) === 0))) {
        _s0.beats = [_tag + ' (không quay về đầu ngày, không kể lại sự kiện đã diễn ra): "…' + _tail + '" — viết tiếp NGAY sau khoảnh khắc đó, cùng địa điểm/thời điểm/người có mặt. Các mục còn lại của scene này chỉ viết SAU khi đã nối tiếp xong, và bỏ mục nào chỉ là kể lại điều chương trước đã có.'].concat(Array.isArray(_s0.beats) ? _s0.beats : []);
        _s0.purpose = 'Nối tiếp ngay đoạn kết chương trước. ' + String(_s0.purpose || '');
      }
    }
  }

  // V14.0.12: nhân vật có tên trong Outline/chương trước (chưa vào Character Database) được thêm vào cast cho từng scene,
  // để prompt scene không cấm đúng người mà Outline yêu cầu.
  let addedCast = [];
  { const nameSet = _contractNameSet(chapterContract);
    graph.scenes.forEach(sc => (sc.characters || []).forEach(n => { if (_looksLikeNamedCharacter(n) && !_nameInCast(n, nameSet) && !addedCast.includes(String(n).trim())) addedCast.push(String(n).trim()); }));
    if (addedCast.length) chapterContract = Object.assign({}, chapterContract, { allowedCharacters: (chapterContract.allowedCharacters || []).concat(addedCast), canonicalCharacters: (chapterContract.canonicalCharacters || []).concat(addedCast) });
  }

  /* V14.10.0 (P0-3): --max-scenes có hiệu lực THỰC TẾ tại nơi chạy Scene: cắt đồ thị scene; chương bị cắt KHÔNG bao giờ COMPLETE (xem decideChapterCompletion). */
  let _sceneCap = null; { const _mx = Number(deps && deps.maxScenes); if (Number.isFinite(_mx) && _mx >= 0 && graph.scenes.length > _mx) { _sceneCap = { planned: graph.scenes.length, allowed: Math.floor(_mx) }; graph.scenes = graph.scenes.slice(0, Math.floor(_mx)); } }
  const graphSnapshot = JSON.parse(JSON.stringify(graph));   // V14.8.3: kế hoạch gốc (trước rebalance) để lưu checkpoint
  // Rebalance ngân sách mềm về khoảng 5.000 từ, không áp vai trò cố định cho scene.
  const rawSum = graph.scenes.reduce((n, x) => n + Math.max(1, Number(x.targetWords) || 1), 0);
  let remaining = limits.target;
  graph.scenes.forEach((scene, i) => {
    if (i === graph.scenes.length - 1) scene.targetWords = Math.max(350, remaining);
    else {
      scene.targetWords = Math.max(350, Math.round((scene.targetWords / rawSum) * limits.target / 50) * 50);
      remaining -= scene.targetWords;
    }
  });

  const pieces = [], sceneStates = [], sceneTelemetry = [];
  let dupDropped = 0, sceneRetries = 0, sceneAiReviews = 0, ratioSum = 0, ratioN = 0;
  const danglingTrimmed = [];
  const sceneRewritten = [], sceneWarnings = [], sceneKept = [], scenePatched = [];
  const pushSceneWarn = (w, force) => { if (force || sceneWarnings.length < 40) sceneWarnings.push(w); };
  /* V14.5.9: sổ bằng chứng sự kiện Outline. itemsAll = mục đánh số của Outline (hoặc các ý tách từ dòng Outline nếu không đánh số). */
  const itemsAll = (outlineItems && outlineItems.length ? outlineItems : outlineBeatSegments(chapterContract.chapterOutline || '').slice(0, 10)).map(x => String(x));
  const beatLedger = {}, pieceScene = [], beatRepaired = [];
  let beatChecks = 0;
  const beatCheckOn = deps.sceneBeatCheck !== false && deps.outlineComplete === true && !!outlineMap && itemsAll.length > 0;
  const sceneOwnItems = sc => beatCheckOn ? (Array.isArray(sc && sc.outlineItems) ? sc.outlineItems : []).filter(n => n >= 1 && n <= itemsAll.length).map(n => ({ n, text: itemsAll[n - 1] })) : [];
  const checkBeats = async (items, txt, model, scope) => {
    try {
      const r = await callAI(buildBeatEvidencePrompt({ items, text: txt, scope }), { maxTokens: Math.min(1400, 160 + 130 * items.length), temperature: 0.1, modelOverride: deps.sceneReviewModel || model, streaming: false });
      const pr = parseBeatEvidence(r && r.text, items.map(x => x.n), txt); beatChecks++;
      return pr;
    } catch (e) { if (deps.warn) deps.warn('[AdaptiveScene] beat evidence failed', e && e.message); return null; }
  };
  const recordLedger = (pr, sceneId) => { (pr && pr.results || []).forEach(x => { beatLedger[x.n] = { done: x.done, evidence: x.evidence, sceneId }; }); };
  const maxSceneRetries = deps.sceneRetries == null ? 1 : Math.max(0, Math.min(2, Number(deps.sceneRetries) || 0));
  let usedNsfw = !!o.usingNsfw, lastRoute = { model: o.model, nsfw: !!o.usingNsfw }, timedOut = false;
  let previousTail = priorChapters.length
    ? String(priorChapters[priorChapters.length - 1].text || '').slice(-900)
    : '';
  const prevUnfinished = priorChapters.length > 0 && chapterEndsUnfinished(priorChapters[priorChapters.length - 1]);   // V14.10.4: cảnh nóng chương trước chưa cao trào cũng là cảnh đang dở   // V14.7.50
  /* V14.8.3: khôi phục các scene đã xong từ checkpoint (không gọi model, không viết lại). */
  const truncatedScenes = [];   // V14.8.6
  let startIdx = 0;
  if (resumeCp && resumeCp.scenes.length <= graph.scenes.length) {
    resumeCp.scenes.forEach((rs, k) => {
      pieces.push(rs.text); pieceScene.push(k); sceneStates.push(rs.state || { sceneId: rs.id });
      sceneTelemetry.push({ sceneId: rs.id != null ? rs.id : (graph.scenes[k] && graph.scenes[k].id), status: 'accepted', restored: true, outputWords: countWords(rs.text), attempts: 0, retries: 0 });
      previousTail = rs.text.slice(-1200);
    });
    Object.assign(beatLedger, resumeCp.beatLedger || {}); startIdx = resumeCp.scenes.length;
    pushSceneWarn('Khôi phục checkpoint: ' + startIdx + '/' + graph.scenes.length + ' scene đã xong, không viết lại', true);
  }
  for (let i = startIdx; i < graph.scenes.length; i++) {
    let scene = graph.scenes[i];
    if (i === 0 && prevUnfinished) scene = Object.assign({}, scene, { targetWords: Math.max(Number(scene.targetWords) || 0, Math.min(3800, Math.round(limits.target * 0.5))) });   // V14.7.50: cảnh bỏ dở được trọn nhịp, không bị chốt vài trăm từ
    if (IG && IG.endingHit) { pushSceneWarn('KẾT CỨNG: đã tới "' + String(IG.policy.requiredFinalEvent).slice(0, 60) + '" — bỏ ' + (graph.scenes.length - i) + ' scene còn lại (không viết sau điểm kết)', true); break; }
    if (countWords(pieces.join('\n\n')) >= limits.maxAccept) break;
    if (pieces.length && timeLeft() < sceneNeedMs(scene)) { timedOut = true; break; }
    const route = deps.route(scene, o, previousTail);
    const _own = sceneOwnItems(scene);
    lastRoute = route;
    if (route.nsfw && !usedNsfw) { usedNsfw = true; if (deps.onNsfw) { try { deps.onNsfw(scene, route); } catch (_) {} } }
    // V14.0.16: KIỂM TRA TỪNG SCENE ngay sau khi viết. Lỗi nặng -> viết lại ĐÚNG scene này (tối đa sceneRetries lần), không ghép scene sai vào chương.
    /* V14.3.8: model viết scene ngắn hơn ngân sách (thường chỉ 75–90%) nên chương luôn phải bù từ SAU câu kết. Nâng mục tiêu trong PROMPT theo tỉ lệ đạt được của các scene trước (tối đa x1,35); kiểm tra vẫn dùng mục tiêu gốc. */
    const _boost = (deps.sceneTargetBoost !== false && ratioN) ? Math.min(1.35, Math.max(1, 1 / Math.max(0.6, ratioSum / ratioN))) : 1;
    const pScene = _boost > 1.05 ? Object.assign({}, scene, { targetWords: Math.round(scene.targetWords * _boost) }) : scene;
    const sceneT0 = Date.now(), sceneMetric = { sceneId: scene.id, model: route.model, nsfw: !!route.nsfw, routeReason: String(route.reason || '').slice(0, 120), outlineItems: Array.isArray(scene.outlineItems) ? scene.outlineItems.slice() : [], targetWords: Number(scene.targetWords) || 0, attempts: 0, retries: 0, inputChars: 0, outputWords: 0, status: 'running', errors: [], patched: false, aiReviews: 0 };
    let correction = '', degenFallback = false, degenSalvaged = false, degenTries = 0, degenKindRunOn = false, maxTr = maxSceneRetries, accepted = null, skipScene = false, lastErrors = [], sceneTries = 0, lastText = '', lastAiOnly = false, bestAiOnly = null, beatChecked = false;
    for (let sa = 0; sa <= maxTr; sa++) {
      if (sa > 0 && timeLeft() < sceneNeedMs(scene)) break;
      sceneTries++;
      sceneMetric.attempts = sceneTries; sceneMetric.retries = Math.max(0, sceneTries - 1);
      const prompt = buildAdaptiveSceneWritePrompt({
        state: st, scene: pScene, chapterGoal: graph.chapterGoal,
        endingAnchor: graph.endingAnchor, previousTail,
        itemDigest: itemStateDigest(i === 0 ? (priorChapters.length ? [String(priorChapters[priorChapters.length - 1].text || '').slice(-3500)] : []) : pieces),   // V14.11.3
        isOpeningScene: i === 0 && !!priorChapters.length, prevUnfinished: i === 0 ? prevUnfinished : lifecycleCarriesOver((sceneStates[sceneStates.length - 1] || {}).lifecycle, (sceneStates[sceneStates.length - 1] || {}).lifecycleReason),   // V14.11.0
        stateDelta: sceneStates.length ? sceneStates[sceneStates.length - 1] : null,
        requiredBeats,
        sceneScope: deps.sceneScope === false ? null : sceneScopeOf(graph.scenes, i, chapterContract.outlineMeta, itemsAll),
        prevScene: i > 0 && deps.sceneBridge !== false ? graph.scenes[i - 1] : null,
        allowedCast: chapterContract.allowedCharacters.join(', '),
        forbiddenDrift: chapterContract.forbiddenDrift.join(' '), chapterContract,
        isFinalScene: i === graph.scenes.length - 1,
        style: deps.style(route.nsfw),
        plotBlock: [plotContextForScene(st, chapterNumber, priorChapters, pScene), IG ? igPromptBlock(st, pScene, chapterNumber, IG.L, IG.policy) : ''].filter(Boolean).join('\n\n'),
        correction
      });
      sceneMetric.inputChars += prompt.length;
      let text, rawDg = { bad: false, reasons: [] };
      try {
        const r = await callAI(prompt, {
          maxTokens: Math.min(8000, Math.max(2000, Math.ceil(pScene.targetWords * (degenTries ? 1.5 : (route.nsfw ? hotLengthFactors(st).tokens : 1.9))))),   // V14.7.41: sau khi sụp → giới hạn ngắn hơn, nhiệt thấp, phạt lặp mạnh hơn
          temperature: degenTries ? 0.55 : Math.max(0.5, (route.nsfw ? 0.78 : 0.72) - (sa ? 0.1 : 0)),
          modelOverride: (degenFallback && deps.fallbackModel) ? deps.fallbackModel : route.model,   // V14.7.39: lượt viết lại sau khi model sụp → dùng model chính
          systemPrompt: SCENE_SYSTEM_PROMPT,
          frequency_penalty: degenTries ? (degenKindRunOn ? 0.08 : 0.4) : 0.22,   // V14.7.46: lan man = phạt lặp cao ép model đi tìm từ lạ → hạ phạt; lặp cụm → tăng phạt
          presence_penalty: degenTries ? (degenKindRunOn ? 0.04 : 0.3) : 0.18,
          streaming: false
        });
        let rawTxt = String(r && r.text || '');
        sceneMetric.finishReason = (r && r.finishReason) || null; sceneMetric.truncated = !!(r && (r.finishReason === 'length' || r.partial === true));   // V14.8.6: ghi nhận finishReason THẬT của lần viết scene
        rawDg = degenerationCheck(rawTxt);
        if (rawDg.bad) { const sv = salvageBeforeDegeneration(rawTxt); if (countWords(sv) >= Math.max(200, Math.round((Number(scene.targetWords) || 0) * 0.5)) && !degenerationCheck(sv).bad) { rawTxt = sv; rawDg = { bad: false, reasons: [] }; degenSalvaged = true; pushSceneWarn(scene.id + ': model sụp giữa chừng — đã cắt phần hỏng, giữ ' + countWords(sv) + ' từ đầu còn sạch', true); } }
        if (rawDg.bad && !degenSalvaged && sa >= maxTr) { const tr0 = trimRunOnDrift(rawTxt); if (tr0.trimmed && !degenerationCheck(tr0.text).bad) { rawTxt = tr0.text; rawDg = { bad: false, reasons: [] }; degenSalvaged = true; pushSceneWarn(scene.id + ': model lan man — đã cắt ' + tr0.trimmed + ' câu lê thê/lạc giọng ở lượt cuối, nên đọc lại', true); } }   // V14.7.46
        text = formatParagraphs(stripForeign(stripSceneLeaks(stripThinkingOutput(rawTxt)))).trim();   // V14.7.39: kiểm trên văn BẢN GỐC (trước bước dọn)
        sceneMetric.outputWords = Math.max(sceneMetric.outputWords, countWords(text));
        if (detectNonVietnamese(text)) text = stripForeign(text);
        // V14.0.8: scene viết LẠI đoạn đã có (model mở đầu lại cùng một cảnh) -> cắt phần lặp, giống đường viết tiếp của writer cũ.
        if (pieces.length) { const d = dropRepeatedParagraphs(pieces.join('\n\n'), text); if (d.length < text.length) { dupDropped++; text = d.trim(); if (countWords(text) < 80) { skipScene = true; break; } } }
        { const tr = trimDanglingSceneEnd(text); if (tr !== text && countWords(tr) >= 80) { if (!danglingTrimmed.includes(scene.id)) danglingTrimmed.push(scene.id); text = tr; } }
      } catch (e) {
        sceneMetric.errors.push(String(e && e.message || 'scene API error').slice(0, 240));
        if (deps.warn) deps.warn('[AdaptiveScene] scene failed', scene.id, e && e.message);
        // V14.5.5: giữ thông báo lỗi API thật; lỗi tạm thời (timeout/5xx/429...) -> thử lại CHÍNH scene này thay vì hủy cả job.
        if (deps.onSceneError) { try { deps.onSceneError(scene.id, e && e.message); } catch (_) {} }
        if (sa < maxSceneRetries && timeLeft() > minSceneMs) continue;
        return null;
      }
      const chk = checkSceneQuality(text, scene, { contract: chapterContract, isFinal: i === graph.scenes.length - 1, endingAnchor: graph.endingAnchor });
      let errors = chk.errors.slice(), warns = chk.warnings.slice();
      { const dg = rawDg.bad ? rawDg : degenerationCheck(text); if (dg.bad) { errors.unshift('VĂN SUY BIẾN: ' + dg.reasons.join('; ') + ' — viết lại sạch, câu đủ dấu, không lặp.'); degenFallback = true; degenKindRunOn = dg.reasons.some(r => /lan man|bản tin|quảng cáo/.test(r)) && !dg.reasons.some(r => /lặp \d+ lần|bị lặp/.test(r)); degenTries++; if (degenTries === 1 && maxTr === maxSceneRetries) maxTr++; } }  // V14.7.41: model sụp → thêm 1 lượt viết (tổng 3) }   // V14.7.39
      lastText = text; lastAiOnly = !errors.length;
      /* V14.3.2: scene kể LẠI sự kiện của scene trước (khác câu chữ) -> viết lại. Không phải lỗi cứng: hết lượt thì giữ bản cuối + cảnh báo (như lỗi chỉ do AI rà), không hủy job. */
      let overlapErr = '';
      if (!errors.length && pieces.length && deps.sceneOverlapCheck !== false) {
        const ov = sceneParaphraseOverlap(pieces.join('\n\n'), text);
        if (ov.hit >= 3 && ov.hit / Math.max(1, ov.total) >= 0.3) overlapErr = 'LẶP SCENE TRƯỚC: ' + ov.hit + '/' + ov.total + ' đoạn kể lại sự kiện đã có ở scene trước (chỉ khác cách diễn đạt). Viết lại: chỉ làm checklist riêng của scene này và tiến sang diễn biến MỚI, không nhắc lại chi tiết cũ.';
      }
      /* V14.11.3: scene MỞ CHƯƠNG kể lại sự kiện của CHƯƠNG TRƯỚC (đã diễn ra) thay vì nối tiếp đoạn kết. Trước đây chỉ so với scene cùng chương nên lỗi này không bị bắt. */
      if (!errors.length && !overlapErr && i === 0 && priorChapters.length && deps.sceneOverlapCheck !== false) {
        const pt = String(priorChapters[priorChapters.length - 1].text || '');
        if (pt) {
          const ovp = sceneParaphraseOverlap(pt, text);
          if (ovp.hit >= 3 && ovp.hit / Math.max(1, ovp.total) >= 0.3) overlapErr = 'LẶP CHƯƠNG TRƯỚC: ' + ovp.hit + '/' + ovp.total + ' đoạn kể lại sự kiện đã diễn ra ở chương trước. Viết lại: cảnh mở đầu phải nối TIẾP NGAY tại ĐOẠN KẾT CHƯƠNG TRƯỚC (đúng địa điểm, thời điểm, người đang có mặt), không quay về đầu ngày, không kể lại tin nhắn/sự kiện đã xảy ra.';
        }
      }
      /* V14.3.3: scene < 60% ngân sách -> viết lại (mềm, không hủy job; lượt cuối nhận bản đó và để bước bù từ lo). Trước đây phần thiếu bị bù bằng top-up NỐI SAU CÂU KẾT chương. */
      let shortErr = '';
      { const sT = Number(scene.targetWords) || 0, sW = countWords(text);
        if (!errors.length && !overlapErr && deps.sceneShortRetry !== false && sT >= 600 && sW >= 80 && sW < sT * 0.6 && sa < maxSceneRetries && timeLeft() > minSceneMs)
          shortErr = 'scene quá ngắn (' + sW + '/' + sT + ' từ). Viết lại dài ít nhất ' + Math.round(sT * 0.85) + ' từ: mỗi mục trong checklist là một cảnh đầy đủ (hành động, lời thoại, phản ứng, chi tiết giác quan), không tóm tắt, không dồn vào vài câu.'; }
      if (overlapErr || shortErr) errors = [overlapErr || shortErr];
      /* V14.5.9: BƯỚC 2 — AI trích câu bằng chứng cho từng mục Outline được giao cho scene này; mục thiếu -> lỗi vá-được (chèn cục bộ). */
      if (!errors.length && _own.length && timeLeft() > minSceneMs / 2) {
        const bc = await checkBeats(_own, text, route.model, 'scene');
        if (bc) {
          beatChecked = true; recordLedger(bc, scene.id);
          if (bc.missing.length) errors = [beatMissingError(bc.missing.map(n => itemsAll[n - 1]))];
        } else warns.push('kiểm tra bằng chứng sự kiện Outline không đọc được — để bước chốt cuối chương xử lý');
      }
      if (!errors.length && deps.sceneAiReview && timeLeft() > minSceneMs / 2) {
        try {
          const rv = await callAI(buildSceneReviewPrompt({ scene, text, chapterContract, nextScene: graph.scenes[i + 1] }), {
            maxTokens: 500, temperature: 0.1, modelOverride: deps.sceneReviewModel || route.model, streaming: false
          });
          const parsed = parseSceneReviewResponse(rv && rv.text);
          sceneAiReviews++;
          sceneMetric.aiReviews++;
          if (parsed) {
            errors = parsed.errors.slice(); warns = warns.concat(parsed.warnings);
            if (parsed.ok === false && !parsed.errors.length && !parsed.warnings.length) warns.push('rà AI báo ok=false nhưng không nêu lý do — scene được coi là đạt, nên đọc lại');
          } else warns.push('rà AI trả phản hồi không đọc được (JSON hỏng/rỗng) — scene này CHƯA được rà');
        } catch (e) { if (deps.warn) deps.warn('[AdaptiveScene] scene review failed', scene.id, e && e.message); }
      }
      if (!errors.length) { accepted = text; warns.forEach(w => pushSceneWarn(scene.id + ': ' + w)); break; }
      lastErrors = errors;
      if (lastAiOnly && errors.length) bestAiOnly = { text, errors: errors.slice() }; // bản vượt kiểm tra cứng, chỉ bị AI rà chê: dự phòng nếu lượt viết lại sau đó hỏng kiểm tra cứng
      /* V14.3.7: lỗi chỉ do AI rà và vá-được (MUST_CHANGE/LOCATION_TIME) -> VÁ CỤC BỘ NGAY (1 lời gọi, chèn ≤320 từ) thay vì viết lại cả scene (viết lại tốn 3–5 lời gọi và hay sinh lỗi mới). */
      if (deps.scenePatchFirst !== false && lastAiOnly && deps.sceneAiPatch !== false && sceneErrorsPatchable(errors) && sa < maxSceneRetries && countWords(text) >= 80) break;
      if (sa < maxSceneRetries) { sceneRetries++; if (!sceneRewritten.includes(scene.id)) sceneRewritten.push(scene.id); }
      correction = errors.join(' | ');
    }
    if (skipScene) continue;
    /* V14.3: scene hết lượt viết lại mà CHỈ bị AI rà báo lỗi vá-được (MUST_CHANGE / LOCATION_TIME) -> thử VÁ CỤC BỘ (chèn vài câu), rà lại một lần.
       Vá xong qua rà -> nhận; vá được nhưng AI vẫn chê -> giữ bản đã vá + cảnh báo; không vá được -> giữ bản viết cuối như V14.2.4. */
    let patchNote = '', rollbackNote = '';
    // V14.3: lượt viết lại làm scene HỎNG kiểm tra cứng (vd lẫn nhân vật ngoài cast) trong khi bản trước chỉ bị AI rà chê -> quay về bản trước (kèm cảnh báo) thay vì hủy cả job.
    if (accepted === null && !skipScene && !lastAiOnly && bestAiOnly && deps.keepAiOnlyRejected !== false) {
      rollbackNote = 'lượt viết lại sau hỏng: ' + String(lastErrors[0] || '').slice(0, 80) + ' → dùng lại bản trước';
      lastText = bestAiOnly.text; lastErrors = bestAiOnly.errors; lastAiOnly = true;
    }
    if (accepted === null && lastText && lastAiOnly && deps.sceneAiPatch !== false && (deps.sceneAiReview || beatChecked) && countWords(lastText) >= 80 && sceneErrorsPatchable(lastErrors) && timeLeft() > minSceneMs / 2) {
      try {
        const _beatFix = lastErrors.some(e => /SỰ KIỆN BẮT BUỘC/.test(String(e)));
        const pr = await callAI(buildSceneFixPrompt({ scene, text: lastText, errors: lastErrors, maxAdd: _beatFix ? 520 : undefined, profile: sceneProfileBlock(st, scene, chapterContract.allowedCharacters) }), {
          maxTokens: _beatFix ? 1500 : 900, temperature: 0.3, modelOverride: route.model, streaming: false
        });
        const fx = applySceneFixInserts(lastText, stripThinkingOutput(String(pr && pr.text || '')), _beatFix ? 520 : undefined);
        if (!fx.ok) patchNote = 'vá cục bộ không thành: ' + fx.reason;
        else {
          const chk2 = checkSceneQuality(fx.text, scene, { contract: chapterContract, isFinal: i === graph.scenes.length - 1, endingAnchor: graph.endingAnchor });
          if (chk2.errors.length) patchNote = 'bản vá bị loại: ' + chk2.errors[0];
          else {
            let errs2 = [];
            if (beatChecked && _own.length && timeLeft() > minSceneMs / 2) {
              const bc2 = await checkBeats(_own, fx.text, route.model, 'scene');
              if (bc2) { recordLedger(bc2, scene.id); if (bc2.missing.length) errs2 = [beatMissingError(bc2.missing.map(n => itemsAll[n - 1]))]; }
            } else if (timeLeft() > minSceneMs / 2) {
              try {
                const rv2 = await callAI(buildSceneReviewPrompt({ scene, text: fx.text, chapterContract, nextScene: graph.scenes[i + 1] }), { maxTokens: 500, temperature: 0.1, modelOverride: deps.sceneReviewModel || route.model, streaming: false });
                const p2 = parseSceneReviewResponse(rv2 && rv2.text); sceneAiReviews++;
                if (p2) errs2 = p2.errors.slice();
              } catch (e) { if (deps.warn) deps.warn('[AdaptiveScene] scene re-review failed', scene.id, e && e.message); }
            }
            scenePatched.push(scene.id);
            if (!errs2.length) { accepted = fx.text; pushSceneWarn(scene.id + ': ĐÃ VÁ CỤC BỘ (+' + fx.added + ' từ) sau ' + sceneTries + ' lượt viết' + (rollbackNote ? ' (' + rollbackNote + ')' : '') + ' — lỗi AI rà: ' + lastErrors.join(' | ').slice(0, 220), true); }
            else { accepted = fx.text; lastErrors = errs2; patchNote = 'đã vá (+' + fx.added + ' từ) nhưng AI vẫn báo: ' + errs2.join(' | ').slice(0, 420); }
          }
        }
      } catch (e) { patchNote = 'vá cục bộ lỗi: ' + (e && e.message || 'không rõ'); if (deps.warn) deps.warn('[AdaptiveScene] scene patch failed', scene.id, e && e.message); }
    }
    /* V14.2.4: scene hết lượt viết lại mà CHỈ bị AI rà báo (kiểm tra cứng cục bộ đã qua: đủ độ dài, không lặp, không lẫn ngoại ngữ) -> GIỮ bản viết cuối kèm cảnh báo,
       thay vì hủy cả job nháp (mất mọi scene đã viết). AI rà hay bắt lỗi quá chi tiết (vd thiếu một chi tiết cụ thể trong Contract); người dùng sửa tay hoặc 🔍 Duyệt lại sau. */
    if (accepted !== null && patchNote) {
      sceneKept.push(scene.id);
      pushSceneWarn(scene.id + ': GIỮ BẢN CUỐI dù AI rà báo (' + sceneTries + ' lượt, ' + patchNote + (rollbackNote ? '; ' + rollbackNote : '') + ')', true);
    } else if (accepted === null && lastText && lastAiOnly && deps.keepAiOnlyRejected !== false && countWords(lastText) >= 80) {
      accepted = lastText; sceneKept.push(scene.id);
      pushSceneWarn(scene.id + ': GIỮ BẢN CUỐI dù AI rà báo (' + sceneTries + ' lượt' + ([patchNote, rollbackNote].filter(Boolean).length ? ', ' + [patchNote, rollbackNote].filter(Boolean).join('; ') : '') + '): ' + (lastErrors.join(' | ') || 'scene không đạt rà AI').slice(0, 480), true);
    }
    if (accepted === null) { sceneMetric.status = 'rejected'; sceneMetric.errors = sceneMetric.errors.concat(lastErrors.map(x => String(x).slice(0, 240))).slice(0, 6); sceneMetric.durationMs = Date.now() - sceneT0; sceneTelemetry.push(sceneMetric); return { rejected: true, reason: 'SCENE_REJECTED ' + scene.id + (sceneTries > 1 ? ' (sau ' + sceneTries + ' lượt viết)' : '') + ': ' + (lastErrors.join(' | ') || 'scene không đạt kiểm tra') }; }
    /* V14.11.4: kiểm Canon SAU scene (vật dụng/chấn thương/bí mật/nhân quả/nhân vật đã chết) + KẾT CỨNG. Không gọi AI; cảnh báo không tự sửa Canon. */
    if (IG && accepted) {
      try {
        if (IG.policy.mode === 'hard') { const en = igEnforceEnding(accepted, IG.policy); if (en.status === 'trimmed' || en.status === 'reached') { IG.endingHit = true; IG.endingInfo = { status: en.status, mode: 'hard', sceneId: scene.id, removedWords: en.removedWords, removedTail: String(en.removed || '').slice(0, 6000) }; if (en.status === 'trimmed') { accepted = en.text; pushSceneWarn(scene.id + ': KẾT CỨNG — đã cắt ' + en.removedWords + ' từ viết SAU điểm kết (bản gốc lưu ở integrity.ending.removedTail)', true); } } }
        const igr = igAfterScene(IG, scene, accepted, chapterNumber);
        igr.violations.filter(v => v.sev !== 'P2').slice(0, 4).forEach(v => pushSceneWarn(scene.id + ': [' + v.sev + '] ' + v.msg, false));
      } catch (e) { if (deps.warn) deps.warn('[Integrity] scene scan failed', e && e.message); }
    }
    /* V14.7.55: cảnh báo (không retry) khi giờ giấc/mã số dày đặc trong scene. */
    if (accepted) { const dn = timeCodeDensity(accepted); if (dn.times > Math.max(3, Math.ceil(dn.words / 350)) || dn.codes > 3) pushSceneWarn(scene.id + ': giờ giấc/mã số dày (' + dn.times + ' mốc giờ, ' + dn.codes + ' mã) — nên bớt khi đọc lại'); }
    /* V14.7.54: scene đã bị cắt sau khi sụp và còn quá ngắn → viết tiếp phần còn thiếu (1 lượt, model chính, nhiệt thấp, qua cổng văn suy biến). */
    if (deps.salvageContinue !== false && accepted && !(IG && IG.endingHit) && degenSalvaged && !skipScene && countWords(accepted) < (Number(scene.targetWords) || 0) * 0.8 && timeLeft() > minSceneMs) {
      try {
        const remaining = Math.max(300, Math.min(2500, Math.round((Number(scene.targetWords) || 900) - countWords(accepted))));
        const sr = await callAI(buildSalvageContinuePrompt({ text: accepted, scene, remaining }), { maxTokens: Math.min(6000, Math.ceil(remaining * 2.2)), temperature: 0.55, modelOverride: deps.fallbackModel || route.model, systemPrompt: SCENE_SYSTEM_PROMPT, frequency_penalty: 0.08, presence_penalty: 0.04, streaming: false });
        let add = formatParagraphs(stripForeign(stripSceneLeaks(stripThinkingOutput(String(sr && sr.text || ''))))).trim();
        if (add) add = dropRepeatedParagraphs(accepted, add).trim();
        if (add && degenerationCheck(add).bad) { const sv2 = salvageBeforeDegeneration(add); add = countWords(sv2) >= 120 && !degenerationCheck(sv2).bad ? sv2 : ''; }
        if (countWords(add) >= 120 && !isAssistantNotePara(add.split('\n')[0])) { accepted = accepted + '\n\n' + add; sceneMetric.truncated = !!(sr && sr.finishReason === 'length'); pushSceneWarn(scene.id + ': scene bị cắt sau khi model sụp → đã viết tiếp phần còn thiếu (+' + countWords(add) + ' từ)'); sceneMetric.salvageContinued = true; }
        else pushSceneWarn(scene.id + ': scene bị cắt sau khi model sụp và lượt viết tiếp không đạt — các mục nửa sau có thể thiếu, nên đọc lại');
      } catch (e) { pushSceneWarn(scene.id + ': scene bị cắt sau khi model sụp; lượt viết tiếp lỗi (' + String(e && e.message || '').slice(0, 80) + ')'); }
    }
    /* V14.7.53: cảnh nóng chưa tới cao trào/dư âm → MỘT lượt viết tiếp tại chỗ (không viết lại cả scene) thay vì để scene sau nhảy giờ. */
    const flowIntent = sceneFlowIntent(st, scene, i === graph.scenes.length - 1);
    const lcPre = classifySceneLifecycle({ text: accepted, truncated: !!sceneMetric.truncated, degenerate: degenSalvaged && !sceneMetric.salvageContinued, isFinal: i === graph.scenes.length - 1, flow: flowIntent });   // V14.11.0
    if (deps.hotSceneFinish !== false && accepted && !(IG && IG.endingHit) && (route.nsfw || isHotSceneDef(scene)) && lcPre.state === 'INTERRUPTED' && hotActOpen(accepted) && flowIntent !== 'continue' && timeLeft() > minSceneMs) {   // V14.10.4: scene cuối chương hoặc người dùng ghi 'còn tiếp' → không ép cao trào
      try {
        const fr = await callAI(buildHotFinishPrompt({ text: accepted, scene, state: st, chapterNumber }), { maxTokens: 4000, temperature: 0.7, modelOverride: route.model, systemPrompt: SCENE_SYSTEM_PROMPT, frequency_penalty: 0.22, presence_penalty: 0.18, streaming: false });
        let add = formatParagraphs(stripForeign(stripSceneLeaks(stripThinkingOutput(String(fr && fr.text || ''))))).trim();
        if (add) add = dropRepeatedParagraphs(accepted, add).trim();
        if (countWords(add) >= 120 && !degenerationCheck(add).bad && !isAssistantNotePara(add.split('\n')[0])) { accepted = accepted + '\n\n' + add; sceneMetric.truncated = !!(fr && fr.finishReason === 'length'); pushSceneWarn(scene.id + ': cảnh nóng đang dở → đã viết tiếp tới cao trào/dư âm (+' + countWords(add) + ' từ)'); sceneMetric.hotFinished = true; }
        else pushSceneWarn(scene.id + ': cảnh nóng có vẻ chưa khép (chưa thấy cao trào/dư âm) nhưng lượt viết tiếp không đạt — nên đọc lại');
      } catch (e) { pushSceneWarn(scene.id + ': cảnh nóng có vẻ chưa khép; lượt viết tiếp lỗi (' + String(e && e.message || '').slice(0, 80) + ')'); }
    }
    /* V14.8.4: scene còn ngắn so với ngân sách hoặc còn thiếu sự kiện -> viết tiếp ĐÚNG scene này (tối đa N lượt, có giới hạn), không chờ bù cuối chương. */
    if (deps.sceneContinuation !== false && !(st && st.sceneContinuation === false) && accepted && !skipScene && !(IG && IG.endingHit)) { // state.sceneContinuation=false: công tắc tắt của người dùng/test
      const tgt = Number(scene.targetWords) || 0, maxCont = deps.sceneContinuationMax == null ? 2 : Math.max(0, Math.min(3, Number(deps.sceneContinuationMax) || 0));
      let contFails = 0, contN = 0;
      while (contN < (sceneMetric.truncated ? Math.max(maxCont, 3) : maxCont) && contFails < 2 && (tgt > 0 || sceneMetric.truncated) && timeLeft() > minSceneMs) {
        const wasTrunc = !!sceneMetric.truncated;   // V14.8.6: scene bị cắt (finish_reason=length) PHẢI được viết tiếp, kể cả khi câu cuối có dấu câu
        const curW = countWords(accepted), missN = (Array.isArray(scene.outlineItems) ? scene.outlineItems : []).filter(n => beatLedger[n] && !beatLedger[n].done); // chỉ mục ĐÃ được kiểm và thấy thiếu (chưa kiểm ≠ thiếu)
        const isShort = curW < tgt * 0.85, needBeat = missN.length > 0 && curW < tgt * 1.1;
        if (!isShort && !needBeat && !wasTrunc) break;
        if (curW >= (Number(deps.sceneContinuationCap) || 3800) && !wasTrunc) break;
        contN++; sceneMetric.continuations = (sceneMetric.continuations || 0) + 1;
        const remaining = Math.max(250, Math.min(2200, Math.round(tgt - curW) || 350));
        try {
          const cr = await callAI(buildSceneContinuationPrompt({ scene, state: st, chapterNumber, text: accepted, currentWords: curW, remaining, missingBeats: missN.map(n => itemsAll[n - 1]).filter(Boolean), eventsSoFar: sceneStates.map(x => x.handoff).filter(Boolean), prevTail: previousTail, nextScene: graph.scenes[i + 1] || null, truncated: wasTrunc }), { maxTokens: Math.min(6000, Math.ceil(remaining * 2.2) + 300), temperature: 0.6, modelOverride: route.model, systemPrompt: SCENE_SYSTEM_PROMPT, frequency_penalty: 0.25, presence_penalty: 0.18, streaming: false });
          let add = formatParagraphs(stripForeign(stripSceneLeaks(stripThinkingOutput(String(cr && cr.text || ''))))).trim();
          if (add) add = dropRepeatedParagraphs(accepted, add).trim();
          if (add && degenerationCheck(add).bad) { const sv3 = salvageBeforeDegeneration(add); add = countWords(sv3) >= 100 && !degenerationCheck(sv3).bad ? sv3 : ''; }
          const ov = add ? sceneParaphraseOverlap(accepted, add) : null;
          const okAdd = add && countWords(add) >= (wasTrunc ? 20 : 100) && !isAssistantNotePara(add.split('\n')[0]) && !(ov && ov.hit >= 3 && ov.hit / Math.max(1, ov.total) >= 0.3) && validateSceneTextAgainstContract(add, chapterContract).ok;
          if (!okAdd) { contFails++; pushSceneWarn(scene.id + ': lượt viết tiếp scene #' + contN + ' không đạt (ngắn/lặp/lệch cast) — bỏ qua'); continue; }
          accepted = accepted + (endsCleanly(accepted) ? '\n\n' : ' ') + add; contFails = 0;
          sceneMetric.truncated = !!(cr && cr.finishReason === 'length'); sceneMetric.finishReason = (cr && cr.finishReason) || sceneMetric.finishReason || null;
          pushSceneWarn(scene.id + ': ĐÃ VIẾT TIẾP scene (+' + countWords(add) + ' từ, lượt ' + contN + ')', true);
          if (missN.length) { const rc = await checkBeats(missN.map(n => ({ n, text: itemsAll[n - 1] })), add, route.model, 'scene'); if (rc) recordLedger(rc, scene.id); }
        } catch (e) { contFails++; if (deps.warn) deps.warn('[AdaptiveScene] scene continuation failed', scene.id, e && e.message); pushSceneWarn(scene.id + ': lượt viết tiếp scene lỗi (' + String(e && e.message || '').slice(0, 80) + ')'); }
      }
    }
    /* V14.8.6: scene vẫn còn bị cắt sau mọi lượt viết tiếp -> KHÔNG coi là hoàn thành (ledger 'truncated', chương INCOMPLETE). */
    if (accepted && sceneMetric.truncated) { truncatedScenes.push(scene.id); pushSceneWarn(scene.id + ': scene bị CẮT (finish_reason=length) và chưa khép được sau các lượt viết tiếp — chương sẽ INCOMPLETE'); }
    if (pieces.length && accepted) { const so = seamOverlap(pieces[pieces.length - 1], accepted); if (so.warn) pushSceneWarn(scene.id + ': đoạn mở có thể kể lại việc scene trước vừa xảy ra (độ trùng ' + so.score + ') — nên đọc lại chỗ nối'); }   // V14.7.56: chỉ cảnh báo, không tự cắt (thử trên văn thật thì cắt tự động sẽ làm mất cả đoạn hợp lệ)
    pieces.push(accepted); pieceScene.push(i);
    sceneMetric.status = sceneKept.includes(scene.id) ? 'kept_with_warning' : (scenePatched.includes(scene.id) ? 'patched' : 'accepted');
    sceneMetric.patched = scenePatched.includes(scene.id); sceneMetric.outputWords = countWords(accepted); sceneMetric.errors = lastErrors.slice(0, 6).map(x => String(x).slice(0, 240)); sceneMetric.durationMs = Date.now() - sceneT0; sceneTelemetry.push(sceneMetric);
    if (Number(scene.targetWords) > 0) { ratioSum += countWords(accepted) / Number(scene.targetWords); ratioN++; }
    previousTail = accepted.slice(-1200);
    const lcFin = classifySceneLifecycle({ text: accepted, truncated: !!sceneMetric.truncated, degenerate: degenSalvaged && !sceneMetric.salvageContinued && !!sceneMetric.truncated, isFinal: i === graph.scenes.length - 1, flow: flowIntent, objectiveIncomplete: sceneOwnItems(scene).some(it => beatLedger[it.n] && beatLedger[it.n].done === false) });
    sceneMetric.lifecycle = lcFin.state; sceneMetric.lifecycleReason = lcFin.reason;
    if (lcFin.reason === 'objective_incomplete') pushSceneWarn(scene.id + ': mục tiêu Outline của scene chưa hoàn thành (đã kiểm, còn thiếu) — trạng thái CONTINUABLE, nên đọc lại/viết tiếp');
    sceneStates.push({
      lifecycle: lcFin.state, lifecycleReason: lcFin.reason, sceneId: scene.id, location: scene.location, time: scene.time,
      characters: scene.characters, mustChange: scene.mustChange,
      handoff: scene.handoff
    });
    /* V14.8.3: checkpoint sau MỖI scene xong. Lỗi lưu không làm hỏng chương. */
    if (typeof deps.onSceneDone === 'function' && !truncatedScenes.length) {   // V14.8.6: có scene bị cắt thì không lưu thêm checkpoint (giữ checkpoint tốt gần nhất)
      try {
        await deps.onSceneDone({ v: 1, sig: o.resumeSig || '', seq: pieces.length, savedAt: Date.now(), parts: o.resumeParts || null, graph: graphSnapshot,
          scenes: pieces.map((t, k) => ({ index: pieceScene[k], id: (graph.scenes[pieceScene[k]] || {}).id, text: t, state: sceneStates[k] })), beatLedger: JSON.parse(JSON.stringify(beatLedger)) });
      } catch (e) { if (deps.warn) deps.warn('[AdaptiveScene] onSceneDone failed', e && e.message); }
    }
  }
  const clean = typeof deps.clean === 'function' ? deps.clean : (t => t);
  let text = clean(pieces.join('\n\n').trim()).trim();
  let wc = countWords(text), topUpAttempts = 0, topUpFails = 0;
  const wordsAfterScenes = wc, wordsBeforeClean = countWords(pieces.join(' '));
  /* V14.5.9: BƯỚC 3 — chốt cuối chương bằng SỔ BẰNG CHỨNG (không dùng đối chiếu từ khóa). Mục chưa có bằng chứng -> hỏi AI một lần trên cả chương;
     mục vẫn thiếu -> chèn đúng vào scene được giao (trước đoạn kết) thay vì nối thêm sau câu kết. null = không dùng sổ (tắt/không có Outline/AI lỗi). */
  let ledgerMiss = null;
  if (deps.beatLedger !== false && deps.outlineComplete === true && itemsAll.length) {
    const unresolved = itemsAll.map((_, k) => k + 1).filter(n => !(beatLedger[n] && beatLedger[n].done));
    ledgerMiss = [];
    if (unresolved.length && timeLeft() > minTopUpMs / 2) {
      const cr = await checkBeats(unresolved.map(n => ({ n, text: itemsAll[n - 1] })), text, lastRoute.model, 'chapter');
      if (cr) { recordLedger(cr, 'chapter'); ledgerMiss = cr.missing.slice(); }
      else pushSceneWarn('chương: không đọc được kết quả kiểm tra bằng chứng sự kiện Outline — bỏ qua bước bù sự kiện');
    }
    if (ledgerMiss.length && deps.beatRepair !== false && !(IG && IG.endingHit)) {
      const groups = {};
      ledgerMiss.forEach(n => {
        let si = graph.scenes.findIndex(sc => Array.isArray(sc.outlineItems) && sc.outlineItems.includes(n));
        let pi = si >= 0 ? pieceScene.indexOf(si) : -1;
        if (pi < 0) { pi = pieces.length - 1; si = pi >= 0 ? pieceScene[pi] : -1; }
        if (pi >= 0) (groups[pi] = groups[pi] || { si, ns: [] }).ns.push(n);
      });
      for (const key of Object.keys(groups)) {
        const gr = groups[key], pi = Number(key), room = Math.min(520, limits.hardMax - 60 - countWords(pieces.join(' ')));
        if (room < 120 || timeLeft() < minTopUpMs / 2) break;
        try {
          const sceneObj = graph.scenes[gr.si] || {};
          const pr = await callAI(buildSceneFixPrompt({ scene: sceneObj, text: pieces[pi], errors: [beatMissingError(gr.ns.map(n => itemsAll[n - 1]))], maxAdd: room, profile: sceneProfileBlock(st, sceneObj, chapterContract.allowedCharacters) }), { maxTokens: 3000, temperature: 0.3, modelOverride: lastRoute.model, streaming: false });
          const fx = applySceneFixInserts(pieces[pi], stripThinkingOutput(String(pr && pr.text || '')), room);
          if (!fx.ok) { pushSceneWarn((sceneObj.id || 'scene') + ': chèn sự kiện thiếu không thành: ' + fx.reason); continue; }
          const chk3 = checkSceneQuality(fx.text, sceneObj, { contract: chapterContract });
          if (chk3.errors.length) { pushSceneWarn((sceneObj.id || 'scene') + ': bản chèn sự kiện bị loại: ' + chk3.errors[0]); continue; }
          const rc = await checkBeats(gr.ns.map(n => ({ n, text: itemsAll[n - 1] })), fx.text, lastRoute.model, 'scene');
          if (rc) recordLedger(rc, sceneObj.id || 'repair');
          pieces[pi] = fx.text; beatRepaired.push((sceneObj.id || 'scene') + ':' + gr.ns.join(','));
          pushSceneWarn((sceneObj.id || 'scene') + ': ĐÃ CHÈN sự kiện Outline còn thiếu (mục ' + gr.ns.join(', ') + ', +' + fx.added + ' từ)', true);
        } catch (e) { if (deps.warn) deps.warn('[AdaptiveScene] beat repair failed', e && e.message); }
      }
      if (beatRepaired.length) { text = clean(pieces.join('\n\n').trim()).trim(); wc = countWords(text); }
      ledgerMiss = itemsAll.map((_, k) => k + 1).filter(n => !(beatLedger[n] && beatLedger[n].done) && ledgerMiss.includes(n));
    }
  }
  // V13.2: Adaptive Scene không được kết thúc dưới minAccept. Top-up chỉ gửi đuôi + state delta,
  // không gửi lại toàn bộ chương; chỉ kích hoạt khi các scene ban đầu bị model trả thiếu.
  // V14.0.9: (1) đếm từ SAU khi dọn (cắt lặp/rò tiếng Anh) để không "đủ 4.500" rồi tụt xuống 4.100 ở bước dọn cuối;
  // (2) nhắm minAccept + đệm (bước khép câu cuối/khóa độ dài có thể bớt vài chục từ); (3) lượt bù hỏng (quá ngắn/lặp/không tăng)
  // không làm dừng ngay — chỉ dừng sau 2 lượt hỏng LIÊN TIẾP; tối đa 8 lượt.
  const buffer = Math.min(200, Math.max(0, limits.maxAccept - limits.minAccept - 100));
  const goal = limits.minAccept + buffer;
  /* V14.4.4: sự kiện chính của Outline phải có ĐỦ trong chương. Nếu đối chiếu từ khóa thấy beat còn thiếu thì chạy tối đa 2 lượt bù RIÊNG cho beat đó, kể cả khi chương đã đủ từ. Bật bằng deps.outlineComplete === true. */
  const _castNames = [].concat(chapterContract.allowedCharacters || [], chapterContract.canonicalCharacters || []);
  let completionAttempts = 0;
  const legacyTopUp = deps.legacyTopUp === true || !!(st && st.legacyTopUp === true);   // V14.8.6: bù từ cuối chương KHÔNG còn là mặc định (dễ nối thêm sau đoạn kết); thiếu từ -> viết tiếp đúng scene, không đủ -> INCOMPLETE
  while (legacyTopUp && !(IG && IG.endingHit) && topUpAttempts < 8 && topUpFails < 2) {
    const miss = ledgerMiss ? ledgerMiss.map(n => itemsAll[n - 1]) : (deps.outlineComplete === true ? outlineMissingBeats(chapterContract.chapterOutline, text, _castNames) : []);
    const needLen = wc < goal, needBeats = miss.length > 0 && completionAttempts < 2 && wc + 300 <= limits.maxAccept;
    if (!needLen && !needBeats) break;
    if (timeLeft() < minTopUpMs) { timedOut = true; break; }
    if (needBeats) completionAttempts++;
    const needWords = needLen ? Math.min(3200, goal - wc) : Math.min(1200, Math.max(350, limits.maxAccept - wc - 150));
    const topUpPrompt = buildAdaptiveSceneTopUpPrompt({
      state: st, chapterNumber, scene: graph.scenes[graph.scenes.length - 1], currentWords: wc, needWords, missingBeats: needBeats ? miss : null, completeOnly: !needLen, chapterGoal: graph.chapterGoal,
      endingAnchor: graph.endingAnchor, previousTail: text.slice(-2400),
      stateDelta: sceneStates.length ? sceneStates[sceneStates.length - 1] : null,
      requiredBeats, doneList: deps.sceneScope === false ? null : sceneScopeOf(graph.scenes, graph.scenes.length).done, allowedCast: chapterContract.allowedCharacters.join(', '),
      forbiddenDrift: chapterContract.forbiddenDrift.join(' '), chapterContract, style: deps.style(lastRoute.nsfw)
    });
    topUpAttempts++;
    try {
      const r = await callAI(topUpPrompt, {
        maxTokens: Math.min(7500, Math.max(2500, Math.ceil(needWords * 2.1) + 450)),
        temperature: lastRoute.nsfw ? 0.76 : 0.70, modelOverride: lastRoute.model,
        frequency_penalty: 0.22, presence_penalty: 0.18, streaming: false
      });
      let extra = formatParagraphs(stripForeign(stripSceneLeaks(stripThinkingOutput(String(r && r.text || ''))))).trim();
      if (detectNonVietnamese(extra)) extra = stripForeign(extra);
      { const d = dropRepeatedParagraphs(text, extra); if (d.length < extra.length) { dupDropped++; extra = d.trim(); } }
      if (countWords(extra) < 80) { topUpFails++; continue; }
      if (needBeats) { const ov = sceneParaphraseOverlap(text, extra); if (ov.hit >= 3 && ov.hit / Math.max(1, ov.total) >= 0.3) { topUpFails++; continue; } }
      const extraCheck = validateSceneTextAgainstContract(extra, chapterContract);
      if (!extraCheck.ok) return { rejected: true, reason: 'TOPUP_REJECTED: ' + extraCheck.errors.join(' | ') };
      const before = wc;
      const merged = clean((text ? text + '\n\n' + extra : extra).trim()).trim();
      const mergedWc = countWords(merged);
      if (mergedWc <= before) { topUpFails++; continue; }
      text = merged; wc = mergedWc; topUpFails = 0;
      if (needBeats && ledgerMiss && ledgerMiss.length) { // kiểm tra lại đúng phần vừa viết; không đọc được -> coi như đã bù để khỏi lặp sự kiện
        const rc2 = await checkBeats(ledgerMiss.map(n => ({ n, text: itemsAll[n - 1] })), extra, lastRoute.model, 'scene');
        if (rc2) { recordLedger(rc2, 'topup'); ledgerMiss = ledgerMiss.filter(n => !(beatLedger[n] && beatLedger[n].done)); } else ledgerMiss = [];
      }
      previousTail = text.slice(-1200);
      sceneStates.push({ sceneId: 'TOPUP' + topUpAttempts, handoff: 'Đã bổ sung ' + (wc - before) + ' từ; tiếp tục nếu còn thiếu.' });
    } catch (e) {
      if (deps.warn) deps.warn('[AdaptiveScene] top-up failed', e && e.message);
      topUpFails++;
    }
  }
  /* V14.11.4: KẾT CỨNG lần cuối trên toàn văn (bắt trường hợp điểm kết trải qua ranh giới scene). Cắt phần sau điểm kết, lưu bản gốc. */
  const _gScenes = (IG && IG.endingHit && pieceScene.length) ? graph.scenes.slice(0, Math.max.apply(null, pieceScene) + 1) : graph.scenes;
  if (IG && IG.policy.mode !== 'none') {
    try {
      const en = igEnforceEnding(text, IG.policy);
      if (en.status === 'trimmed') { IG.endingInfo = { status: 'trimmed', mode: 'hard', removedWords: en.removedWords, removedTail: String(en.removed || '').slice(0, 6000) }; IG.endingHit = true; text = en.text; wc = countWords(text); pushSceneWarn('KẾT CỨNG: đã cắt ' + en.removedWords + ' từ sau điểm kết (toàn chương)', true); }
      else if (en.status === 'reached' && !IG.endingInfo) { IG.endingInfo = { status: 'reached', mode: IG.policy.mode }; if (IG.policy.mode === 'hard') IG.endingHit = true; }
      else if (en.status === 'not_reached' && !IG.endingInfo) { IG.endingInfo = { status: 'not_reached', mode: IG.policy.mode }; pushSceneWarn('Kết ' + (IG.policy.mode === 'hard' ? 'CỨNG' : 'MỀM') + ': chưa thấy sự kiện kết "' + String(IG.policy.requiredFinalEvent).slice(0, 70) + '" trong chương'); }
    } catch (e) { if (deps.warn) deps.warn('[Integrity] ending enforce failed', e && e.message); }
  }
  const _hardStop = !!(IG && IG.endingHit && IG.policy.mode === 'hard');
  const outlineMissing = _hardStop ? [] : ledgerMiss ? ledgerMiss.map(n => itemsAll[n - 1].slice(0, 90)) : deps.outlineCheck === false ? [] : outlineMissingBeats(chapterContract.chapterOutline, text, [].concat(chapterContract.allowedCharacters || [], chapterContract.canonicalCharacters || []));
  /* V14.8.5: Final Quality Gate — kiểm 10 mục; lỗi cứng sửa xác định đúng scene (không viết lại cả chương), rồi kiểm lại. */
  let gateRepaired = [], finalGate = null;
  {
    const lg0 = () => buildSceneLedger(_gScenes, sceneTelemetry, pieces, pieceScene, beatLedger);
    const gi = () => ({ text, pieces, pieceScene, graphScenes: _gScenes, ledger: lg0(), minAccept: _hardStop ? 0 : limits.minAccept, contract: chapterContract, endingAnchor: graph.endingAnchor, outlineMissing, truncatedScenes });
    finalGate = runFinalQualityGate(gi());
    if (deps.gateRepair !== false && finalGate.hardFail.some(h => h === 'noEnglishLeak' || h === 'noRepetition' || h === 'noDegeneration')) {
      const rp = repairFailedScenes(text, pieces, pieceScene, graph.scenes, finalGate, clean);
      if (rp.fixed.length) { text = rp.text; wc = countWords(text); gateRepaired = rp.fixed; finalGate = runFinalQualityGate(gi()); pushSceneWarn('Quality Gate: đã sửa xác định scene ' + rp.fixed.join(', '), true); }
    }
  }
  const underTarget = wc < limits.minAccept && !_hardStop;
  const beatLedgerOut = {}; Object.keys(beatLedger).forEach(k => { beatLedgerOut[k] = { done: !!beatLedger[k].done, sceneId: beatLedger[k].sceneId, evidence: String(beatLedger[k].evidence || '').slice(0, 120) }; });
  const ledgerOut = buildSceneLedger(_gScenes, sceneTelemetry, pieces, pieceScene, beatLedger);
  let integrityOut = null;
  if (IG) { try { integrityOut = igFinalize(IG, st, chapterNumber, graph.scenes, pieces, pieceScene, beatLedger, itemsAll, text); } catch (e) { if (deps.warn) deps.warn('[Integrity] finalize failed', e && e.message); } }
  const stats = { integrity: integrityOut, endingHardStop: _hardStop, endingEnforced: IG && IG.endingInfo ? IG.endingInfo.status : null, beatLedger: beatLedgerOut, beatChecks, beatRepaired, outlineMissing, outlineMap, scenes: pieces.length, plannedScenes: _gScenes.length, sceneCapApplied: _sceneCap, topUpAttempts, dupDropped, sceneRetries, sceneRewritten, sceneWarnings, sceneKept, scenePatched, danglingTrimmed, sceneAiReviews, sceneTelemetry, strippedCast, addedCast, wordsAfterScenes, wordsBeforeClean, words: wc, timedOut, chapterLifecycle: (timedOut || (pieces.length < graph.scenes.length && !_hardStop)) ? 'INTERRUPTED' : (sceneStates.filter(x => x && x.lifecycle).pop() || { lifecycle: 'COMPLETED' }).lifecycle, chapterLifecycleReason: (timedOut || (pieces.length < graph.scenes.length && !_hardStop)) ? 'timeout_or_incomplete' : (sceneStates.filter(x => x && x.lifecycle).pop() || { lifecycleReason: 'closed' }).lifecycleReason, underTarget, truncated: truncatedScenes.length > 0, truncatedScenes, qualityGate: { pass: finalGate.pass, hardFail: finalGate.hardFail, softFail: finalGate.softFail, failedScenes: finalGate.failedScenes, repaired: gateRepaired, checks: finalGate.checks }, resumedScenes: resumeCp ? startIdx : 0, sceneLedger: ledgerOut, sceneLedgerSummary: sceneLedgerSummary(ledgerOut), seconds: Math.round((Date.now() - t0) / 1000) };
  if (_hardStop) { stats.chapterLifecycle = 'COMPLETED'; stats.chapterLifecycleReason = 'hard_ending'; }
  return { text, plan: 'V14 CHAPTER CONTRACT\n' + JSON.stringify(promptChapterContract(chapterContract)) + '\nADAPTIVE SCENE GRAPH\n' + JSON.stringify(Object.assign({}, graph, { requiredBeats, topUpAttempts })), underTarget, usedNsfw, timedOut, truncated: truncatedScenes.length > 0, stats };
}

/* ========== V14.0.15 — Canon Diff / Gợi ý nhân vật / Sức khỏe truyện / Rà mâu thuẫn / Telemetry ========== */
const CANON_DIFF_CHAR_FIELDS = ["tier","age","gender","maritalStatus","spouseName","role","position","occupation","faction","appearance","personality","goals","secret","weakness","fear","knowledge","speech","strength","independentPlot","currentLocation","physicalState","mentalState","height","bodyType","hair","eyes","skin","scars","tattoos","dead","lastAppearance","currentState","newDetails"];
function _cdVal(v) { if (v === undefined || v === null) return ""; if (typeof v === "boolean") return v ? "true" : ""; return String(v); }
function _cdClip(v, n) { v = _cdVal(v); return v.length > n ? v.slice(0, n) + "…" : v; }
/* So sánh Character/World trước & sau hậu kỳ. `from` giữ NGUYÊN GIÁ TRỊ CŨ (tối đa 3000 ký tự) để có thể hoàn tác từng trường. */
function computeCanonDiff(before, after) {
  const out = { characters: [], locations: [], items: [], threads: [], at: Date.now() };
  const key = (x, k) => (x && (x.id || normalizeName(x[k || "name"]))) || "";
  const byKey = (arr, k) => { const m = new Map(); (Array.isArray(arr) ? arr : []).forEach(x => { const kk = key(x, k); if (kk) m.set(kk, x); }); return m; };
  const bC = byKey(before && before.characters), aC = Array.isArray(after && after.characters) ? after.characters : [];
  aC.forEach(c => {
    if (!c || !c.name) return;
    const old = bC.get(key(c));
    if (!old) { out.characters.push({ kind: "added", id: c.id, name: c.name, tier: c.tier || "", changes: [] }); return; }
    const changes = [];
    CANON_DIFF_CHAR_FIELDS.forEach(f => {
      const a = _cdVal(c[f]), b = _cdVal(old[f]);
      if (a !== b && !(f === "lastAppearance" && !a)) changes.push({ field: f, from: b.length > 3000 ? b.slice(0, 3000) : b, to: _cdClip(a, 400), fromClipped: b.length > 3000 });
    });
    const relB = (old.relationships || []).length, relA = (c.relationships || []).length;
    if (relA !== relB) changes.push({ field: "relationships", from: String(relB), to: String(relA), info: true });
    const hB = (old.history || []).length, hA = (c.history || []).length;
    if (hA > hB) changes.push({ field: "history", from: String(hB), to: String(hA), info: true });
    const meaningful = changes.filter(x => x.field !== "lastAppearance" && !x.info);
    if (changes.length) out.characters.push({ kind: "updated", id: c.id, name: c.name, changes, meaningful: meaningful.length });
  });
  const listDiff = (bArr, aArr, k, target) => {
    const bm = byKey(bArr, k);
    (Array.isArray(aArr) ? aArr : []).forEach(x => {
      if (!x) return; const kk = key(x, k), old = bm.get(kk), nm = x[k || "name"];
      if (!old) target.push({ kind: "added", name: _cdClip(nm, 120) });
      else if (_cdVal(old.status) !== _cdVal(x.status) || _cdVal(old.description) !== _cdVal(x.description) || _cdVal(old.owner) !== _cdVal(x.owner)) target.push({ kind: "updated", name: _cdClip(nm, 120), from: _cdClip(old.status, 40), to: _cdClip(x.status, 40) });
    });
  };
  listDiff(before && before.locations, after && after.locations, "name", out.locations);
  listDiff(before && before.items, after && after.items, "name", out.items);
  listDiff(before && before.threads, after && after.threads, "desc", out.threads);
  out.counts = { charsAdded: out.characters.filter(x => x.kind === "added").length, charsUpdated: out.characters.filter(x => x.kind === "updated").length, locations: out.locations.length, items: out.items.length, threads: out.threads.length };
  return out;
}
/* Hoàn tác một mục trong canonDiff trên `st` (state). Trả {ok, msg}. */
function undoCanonDiffItem(st, item, field) {
  if (!st || !item) return { ok: false, msg: "thiếu dữ liệu" };
  const list = st.characters || [];
  const idx = list.findIndex(c => c && ((item.id && c.id === item.id) || normalizeName(c.name) === normalizeName(item.name)));
  if (item.kind === "added") {
    if (idx < 0) return { ok: false, msg: "nhân vật không còn trong Database" };
    list.splice(idx, 1); return { ok: true, msg: "Đã gỡ nhân vật “" + item.name + "”" };
  }
  if (idx < 0) return { ok: false, msg: "nhân vật không còn trong Database" };
  const ch = (item.changes || []).find(x => x.field === field);
  if (!ch || ch.info) return { ok: false, msg: "trường này không hoàn tác được" };
  if (ch.fromClipped) return { ok: false, msg: "giá trị cũ quá dài, không hoàn tác tự động" };
  const c = list[idx];
  if (field === "dead") c.dead = ch.from === "true";
  else if (field === "lastAppearance") c.lastAppearance = ch.from === "" ? null : Number(ch.from);
  else c[field] = ch.from;
  return { ok: true, msg: "Đã trả “" + field + "” của " + item.name + " về giá trị cũ" };
}

/* ----- Hộp thư nhân vật gợi ý: tên riêng lặp lại nhưng chưa có trong Database ----- */
const NAME_SUGGEST_STOP = new Set(["viet nam","ha noi","sai gon","ho chi minh","da nang","hai phong","can tho","hue","trung quoc","nhat ban","han quoc","my","thu hai","thu ba","thu tu","thu nam","thu sau","thu bay","chu nhat","tet nguyen dan","nguyen dan","giang sinh","ban than","bo gia","ngay hom"]);
const NAME_SUGGEST_HONORIFIC = /^(ong|ba|co|anh|chi|em|chu|di|bac|thay|cau|mo|cu|thim|duong|gi)$/;
// V14.0.20 post-audit: tên công pháp / cảnh giới / thuật ngữ tu luyện (tu tiên, huyền huyễn, võ hiệp) không phải tên người.
// Chỉ lọc khi truyện thật sự thuộc thể loại này (xem nameSuggestCultivationMode) để không làm mất tên người ở truyện khác (vd. "Nguyên Anh" là tên con gái).
const NAME_SUGGEST_REALMS = ["luyen khi","truc co","ket dan","kim dan","ngung dan","nguyen anh","hoa than","luyen hu","hop the","dai thua","do kiep","phan than","xuat khieu","ngung mach","khai mach","tich coc","tien thien","hau thien","dia tien","thien tien","chan tien","huyen tien","kim tien","dau ky","dau su","dai dau su","dau vuong","dau hoang","dau ton","dau thanh","dau de","tong su","dai tong su"];
const NAME_SUGGEST_CONCEPT_HEAD = ["canh gioi","cong phap","tam phap","phap quyet","bi kip","bi tich","than thong","tu vi","linh can","linh khi","linh luc","chan khi","chan nguyen","kiem phap","than phap","quyen phap","dan duoc","phap bao","linh thach","linh dan","dai dao"];
const NAME_SUGGEST_TECH_SUFFIX = new Set(["quyết","công","pháp","kinh","thuật","chưởng","quyền","kiếm","trảo","trận","điển","đạo","phù","đan"]);
// Họ phổ biến (kể cả họ kiểu Trung): cụm 3 chữ bắt đầu bằng họ + kết thúc bằng từ như "Quyết/Công" vẫn có thể là TÊN NGƯỜI (vd. "Nguyễn Văn Công") nên không lọc.
const NAME_SUGGEST_SURNAMES = new Set(["nguyễn","trần","lê","phạm","hoàng","huỳnh","phan","vũ","võ","đặng","bùi","đỗ","hồ","ngô","dương","lý","lâm","trương","vương","tiêu","diệp","sở","mộ","âu","tư","thượng","lục","đường","triệu","tào","chu","tống","hạ","giang","cố","mạc","từ","thẩm","bạch","hứa","tạ","lưu","mã","hàn","đinh","khương","tôn","trịnh","đào","phùng","kiều"]);
const NAME_SUGGEST_CULT_CUES = ["tu luyện","linh khí","cảnh giới","tu vi","công pháp","đan điền","tu tiên","tu sĩ","pháp bảo","linh thạch","đột phá","kinh mạch","tông môn","chân khí","linh căn"];
function nameSuggestCultivationMode(chapters, opts) {
  if (opts && /tu (tiên|chân|luyện|đạo)|tiên hiệp|huyền huyễn|kiếm hiệp|võ hiệp|xianxia|cultivation|wuxia/i.test(String(opts.genre || ""))) return true;
  let n = 0;
  (chapters || []).some(ch => {
    const t = String((ch && ch.text) || "").normalize("NFC").toLowerCase();
    for (const c of NAME_SUGGEST_CULT_CUES) { let i = -1; while ((i = t.indexOf(c, i + 1)) >= 0) { if (++n >= 6) return true; } }
    return false;
  });
  return n >= 4;
}
function nameSuggestIsConcept(raw, nk) {
  if (NAME_SUGGEST_REALMS.some(r => nk === r || nk.startsWith(r + " "))) return true;
  if (NAME_SUGGEST_CONCEPT_HEAD.some(r => nk === r || nk.startsWith(r + " "))) return true;
  const rw = String(raw || "").toLowerCase().split(" ");
  return rw.length >= 3 && NAME_SUGGEST_TECH_SUFFIX.has(rw[rw.length - 1]) && !NAME_SUGGEST_SURNAMES.has(rw[0]);
}
function suggestCharacterCandidates(chapters, knownNames, opts) {
  opts = opts || {};
  const minCount = opts.minCount || 3, maxOut = opts.max || 12;
  const known = (knownNames || []).map(normalizeName).filter(Boolean);
  const re = /\p{Lu}\p{Ll}+(?:[ \t]+\p{Lu}\p{Ll}+){1,3}/gu;
  const found = new Map();
  const cultivation = nameSuggestCultivationMode(chapters, opts);
  (chapters || []).forEach((ch, ci) => {
    const text = String((ch && ch.text) || "").normalize("NFC");
    let m; re.lastIndex = 0;
    while ((m = re.exec(text))) {
      const raw = m[0].replace(/[ \t]+/g, " ").trim(), nk = normalizeName(raw);
      if (NAME_SUGGEST_STOP.has(nk)) continue;
      const words = nk.split(" ");
      if (words.length < 2) continue;
      let rec = found.get(nk);
      if (!rec) { rec = { name: raw, count: 0, chapters: new Set(), first: ci + 1, last: ci + 1, sample: "" }; found.set(nk, rec); }
      rec.count++; rec.chapters.add(ci + 1); rec.last = ci + 1;
      if (!rec.sample) { const s = Math.max(0, m.index - 50), e = Math.min(text.length, m.index + raw.length + 70); rec.sample = text.slice(s, e).replace(/\s+/g, " ").trim(); }
    }
  });
  const out = [];
  found.forEach((rec, nk) => {
    if (rec.count < minCount && rec.chapters.size < 2) return;
    if (rec.count < 2) return;
    if (cultivation && nameSuggestIsConcept(rec.name, nk)) return;
    const covered = known.some(k => k === nk || (" " + nk + " ").includes(" " + k + " ") || (" " + k + " ").includes(" " + nk + " "));
    if (covered) return;
    const w = nk.split(" ");
    // Cụm toàn từ thường gặp ở đầu câu/tiêu đề (không có tiền tố xưng hô, không lặp qua nhiều chương) cần xuất hiện nhiều hơn.
    if (!NAME_SUGGEST_HONORIFIC.test(w[0]) && rec.chapters.size < 2 && rec.count < minCount + 2) return;
    out.push({ name: rec.name, count: rec.count, chapters: rec.chapters.size, first: rec.first, last: rec.last, sample: rec.sample });
  });
  out.sort((a, b) => (b.chapters - a.chapters) || (b.count - a.count));
  return out.slice(0, maxOut);
}

/* ----- Bảng sức khỏe truyện ----- */
function storyHealthReport(st) {
  st = st || {};
  const chapters = Array.isArray(st.chapters) ? st.chapters : [], n = chapters.length;
  const rep = { chapters: n, avgWords: 0, scores: [], absent: [], openThreads: [], staleForeshadowing: [], arc: null, castLoad: 0, alerts: [], dead: 0 };
  if (!n) return rep;
  rep.avgWords = Math.round(chapters.reduce((s, c) => s + (Number(c && c.wordCount) || countWords(c && c.text)), 0) / n);
  rep.scores = chapters.slice(-10).map((c, i) => ({ chapter: n - Math.min(10, n) + i + 1, score: c && c.review && Number.isFinite(Number(c.review.score)) ? Number(c.review.score) : null }));
  const chars = Array.isArray(st.characters) ? st.characters : [];
  rep.dead = chars.filter(c => c && c.dead).length;
  chars.forEach(c => {
    if (!c || !c.name || c.dead) return;
    if (!["major", "important", "supporting"].includes(c.tier)) return;
    const gap = c.lastAppearance == null ? null : n - Number(c.lastAppearance);
    const limit = c.tier === "supporting" ? 12 : 6;
    if (gap !== null && gap > limit) rep.absent.push({ name: c.name, tier: c.tier, gap, last: c.lastAppearance });
  });
  rep.absent.sort((a, b) => b.gap - a.gap);
  (Array.isArray(st.threads) ? st.threads : []).forEach(t => {
    if (!t || !t.desc || ["paid_off", "abandoned", "resolved"].includes(String(t.status || "").toLowerCase())) return;
    const since = Number(t.chapterIntroduced || t.firstChapter) || null, age = since ? n - since : null;
    rep.openThreads.push({ desc: String(t.desc).slice(0, 140), type: t.type || "", status: t.status || "", age });
  });
  rep.openThreads.sort((a, b) => (b.age || 0) - (a.age || 0));
  (Array.isArray(st.foreshadowing) ? st.foreshadowing : []).forEach(f => {
    if (!f || !f.description || ["paid_off", "abandoned", "resolved"].includes(String(f.status || "").toLowerCase())) return;
    const age = n - (Number(f.plantedChapter) || n);
    if (age >= 10) rep.staleForeshadowing.push({ desc: String(f.description).slice(0, 140), planted: f.plantedChapter, age });
  });
  rep.staleForeshadowing.sort((a, b) => b.age - a.age);
  const arc = (Array.isArray(st.arcs) ? st.arcs : []).find(a => a && a.status === "active");
  if (arc) {
    const start = Number(arc.startChapter) || 1, end = Number(arc.endChapterPlanned) || null, done = Math.max(0, n - start + 1);
    rep.arc = { name: arc.name || "", goal: arc.goal || "", start, end, done, pct: end && end >= start ? Math.min(150, Math.round(done / (end - start + 1) * 100)) : null };
    if (rep.arc.pct !== null && rep.arc.pct > 100) rep.alerts.push({ level: "warn", text: "Arc “" + rep.arc.name + "” đã quá kế hoạch " + (rep.arc.pct - 100) + "% — cân nhắc đóng Arc hoặc dời mốc kết." });
  } else if ((st.arcs || []).length) rep.alerts.push({ level: "info", text: "Không có Arc nào ở trạng thái active." });
  const last = chapters[n - 1], lastText = String((last && last.text) || "");
  rep.castLoad = chars.filter(c => c && c.name && !c.dead && containsNameWord(c.name, lastText)).length;
  const sc = rep.scores.filter(x => x.score !== null).map(x => x.score);
  if (sc.length >= 4) {
    const half = Math.floor(sc.length / 2), a = sc.slice(0, half), b = sc.slice(half);
    const avg = arr => arr.reduce((s, x) => s + x, 0) / arr.length;
    if (avg(b) + 4 < avg(a)) rep.alerts.push({ level: "warn", text: "Điểm chất lượng đang giảm (" + Math.round(avg(a)) + " → " + Math.round(avg(b)) + ") trong các chương gần đây." });
  }
  if (rep.absent.length) rep.alerts.push({ level: "info", text: rep.absent.length + " nhân vật quan trọng vắng mặt lâu: " + rep.absent.slice(0, 3).map(x => x.name + " (" + x.gap + " chương)").join(", ") + "." });
  if (rep.staleForeshadowing.length) rep.alerts.push({ level: "warn", text: rep.staleForeshadowing.length + " foreshadowing gieo ≥10 chương chưa trả." });
  const oldThreads = rep.openThreads.filter(t => (t.age || 0) >= 15);
  if (oldThreads.length) rep.alerts.push({ level: "warn", text: oldThreads.length + " thread mở ≥15 chương chưa đóng." });
  if (rep.avgWords && rep.avgWords < 4000) rep.alerts.push({ level: "warn", text: "Độ dài trung bình chỉ " + rep.avgWords + " từ/chương." });
  return rep;
}
function containsNameWord(name, text) {
  const hay = " " + normalizeName(text).replace(/[^\p{L}\p{N}]+/gu, " ") + " ", nd = normalizeName(name).replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return !!nd && hay.includes(" " + nd + " ");
}

/* ----- Rà mâu thuẫn: kiểm tra bằng code (không tốn token) ----- */
function deterministicConsistencyCheck(st) {
  st = st || {};
  const issues = [], chapters = Array.isArray(st.chapters) ? st.chapters : [], chars = Array.isArray(st.characters) ? st.characters : [];
  const seen = new Map();
  chars.forEach(c => {
    if (!c || !c.name) return; const k = normalizeName(c.name);
    if (seen.has(k)) issues.push({ severity: "medium", type: "duplicate", description: "Trùng tên nhân vật “" + c.name + "” (2 hồ sơ) — nên gộp bằng 🧹 Dọn nhân vật trùng.", chapters: [] });
    seen.set(k, c);
    const age = parseFloat(String(c.age || "").replace(/[^\d.]/g, ""));
    if (c.age && Number.isFinite(age) && (age < 0 || age > 150)) issues.push({ severity: "low", type: "age", description: "Tuổi bất thường của " + c.name + ": “" + c.age + "”.", chapters: [] });
    if (c.dead) {
      const dc = Number(c.deathChapter) || 0;
      if (dc > 0) {
        const later = [];
        chapters.forEach((ch, i) => { if (i + 1 > dc && containsNameWord(c.name, String((ch && ch.text) || "")) && /\b(nói|cười|bước|nhìn|đứng|ngồi|hỏi|đáp|gật|lắc|mỉm|thở)\b/i.test(String(ch.text).slice(0, 200000))) later.push(i + 1); });
        if (later.length) issues.push({ severity: "high", type: "dead_appears", description: c.name + " đã chết ở chương " + dc + " nhưng tên vẫn xuất hiện ở chương " + later.slice(0, 6).join(", ") + " — kiểm tra hồi tưởng/nhầm lẫn.", chapters: later.slice(0, 6) });
      }
    }
    if (c.lastAppearance != null && Number(c.lastAppearance) > chapters.length && chapters.length) issues.push({ severity: "low", type: "appearance", description: c.name + " có lastAppearance " + c.lastAppearance + " > số chương hiện có.", chapters: [] });
    if (c.spouseName) {
      const sp = seen.get(normalizeName(c.spouseName)) || chars.find(x => x && normalizeName(x.name) === normalizeName(c.spouseName));
      if (sp && sp.spouseName && normalizeName(sp.spouseName) !== normalizeName(c.name)) issues.push({ severity: "medium", type: "spouse", description: c.name + " ghi người phối ngẫu là " + c.spouseName + ", nhưng " + sp.name + " lại ghi " + sp.spouseName + ".", chapters: [] });
      if (sp && /doc than/.test(normalizeName(sp.maritalStatus || ""))) issues.push({ severity: "medium", type: "spouse", description: c.name + " có người phối ngẫu/người yêu là " + sp.name + " nhưng " + sp.name + " đang ghi “độc thân”.", chapters: [] });
    }
  });
  return issues;
}
function buildChapterPostWriteAudit(st, chapterNumber) {
  st = st || {};
  const n = Math.max(1, Math.floor(Number(chapterNumber) || 1)), chapters = Array.isArray(st.chapters) ? st.chapters : [];
  const chapter = chapters[n - 1] || {}, limits = chapterWordLimits(st), words = countWords(chapter.text || "");
  const withinWordBounds = words >= limits.minAccept && words <= limits.maxAccept;
  const lengthStatus = words < limits.minAccept ? "below_min" : words > limits.maxAccept ? (words <= limits.hardMax ? "within_hard_cap" : "above_max") : "within";
  const issues = (Array.isArray(chapter.continuityWarnings) ? chapter.continuityWarnings : []).map(x => String(x && (x.description || x.message) || x).trim()).filter(Boolean);
  const consistency = deterministicConsistencyCheck(st).filter(x => !Array.isArray(x.chapters) || !x.chapters.length || x.chapters.includes(n));
  consistency.forEach(x => { const text = String(x.description || "").trim(); if (text && !issues.includes(text)) issues.push(text); });
  const statusState = st.statusState && typeof st.statusState === "object" ? st.statusState : {};
  const log = (Array.isArray(statusState.timeLog) ? statusState.timeLog : Array.isArray(st.timeLog) ? st.timeLog : [])
    .filter(x => x && x.time && (!Number(x.chapter) || Number(x.chapter) <= n));
  const norm = x => String(x || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^\p{L}\p{N} ]/gu, " ").replace(/\s+/g, " ").trim();
  let run = 0, mark = "";
  if (log.length) { mark = String(log[log.length - 1].time); const last = norm(mark); for (let i = log.length - 1; i >= 0 && norm(log[i].time) === last; i--) run++; }
  const timeStall = run >= 3 ? { repeatedMarks: run, time: mark, startChapter: Number(log[log.length - run].chapter) || null, endChapter: Number(log[log.length - 1].chapter) || n } : null;
  if (timeStall) issues.push(run + " chương liên tiếp cùng mốc thời gian: " + mark);
  const terminal = ["paid_off", "abandoned", "resolved", "completed"];
  const unresolvedThreads = (Array.isArray(st.threads) ? st.threads : []).filter(x => x && !terminal.includes(String(x.status || "").toLowerCase())).length;
  const unresolvedForeshadowing = (Array.isArray(st.foreshadowing) ? st.foreshadowing : []).filter(x => x && !terminal.includes(String(x.status || "").toLowerCase())).length;
  return { chapterNumber: n, checkedAt: Date.now(), wordCount: words, minWords: limits.minAccept, maxWords: limits.maxAccept, hardMax: limits.hardMax, withinWordBounds, lengthStatus, continuityIssues: issues.slice(0, 30), timeStall, unresolvedThreads, unresolvedForeshadowing };
}
/* ----- Rà mâu thuẫn bằng AI trên dữ liệu rút gọn ----- */
function buildConsistencyPrompt(st) {
  const chars = (st.characters || []).slice(0, 60).map(c => ({ name: c.name, tier: c.tier, age: c.age, gender: c.gender, role: c.role || c.occupation, married: c.maritalStatus, spouse: c.spouseName, dead: !!c.dead, deathChapter: c.deathChapter, loc: c.currentLocation, secret: String(c.secret || "").slice(0, 80) }));
  const sums = (st.chapters || []).map((c, i) => "Ch" + (i + 1) + ": " + String((c && c.summary) || "").replace(/\s+/g, " ").slice(0, 420)).join("\n");
  const tl = (st.timeline || []).slice(-40).map(x => "Ch" + x.chapter + ": " + String(x.summary || "").slice(0, 140)).join("\n");
  return [
    "RÀ MÂU THUẪN TOÀN TRUYỆN. Chỉ tìm mâu thuẫn CỤ THỂ giữa các chương/hồ sơ (tuổi, giới tính, quan hệ, ai còn sống, địa điểm, ai biết điều gì, thời gian, vật phẩm). Không phê bình văn phong, không đề xuất cốt truyện mới.",
    "Mỗi mục phải nêu rõ chương liên quan và dữ kiện đối chiếu. Không chắc thì bỏ qua. Tối đa 10 mục, ưu tiên nghiêm trọng.",
    "CHỈ trả JSON: {\"issues\":[{\"severity\":\"high|medium|low\",\"type\":\"age|gender|relationship|death|location|knowledge|timeline|item|other\",\"description\":\"\",\"chapters\":[1,2],\"evidence\":\"dữ kiện/đoạn tóm tắt đối chiếu\"}]}",
    "NHÂN VẬT:\n" + JSON.stringify(chars), "TÓM TẮT CHƯƠNG:\n" + sums, tl ? "TIMELINE GẦN ĐÂY:\n" + tl : ""
  ].filter(Boolean).join("\n\n");
}
function parseConsistencyResponse(raw) {
  let s = String(raw || "").replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim(), obj = null;
  try { obj = JSON.parse(s); } catch (_) { const a = s.indexOf("{"), b = s.lastIndexOf("}"); if (a >= 0 && b > a) { try { obj = JSON.parse(s.slice(a, b + 1)); } catch (_) {} } }
  const items = obj && Array.isArray(obj.issues) ? obj.issues : [];
  return items.filter(x => x && String(x.description || "").trim()).slice(0, 10).map(x => ({
    severity: ["high", "medium", "low"].includes(x.severity) ? x.severity : "medium", type: String(x.type || "other").slice(0, 20),
    description: String(x.description).slice(0, 400), chapters: Array.isArray(x.chapters) ? x.chapters.map(Number).filter(Number.isFinite).slice(0, 8) : [], evidence: String(x.evidence || "").slice(0, 300)
  }));
}

/* ----- Telemetry theo bước ----- */
const STEP_LABELS = { write: "Viết chương", scene: "Viết scene", plan: "Kế hoạch/Scene graph", gate: "Quality Gate", repair: "Sửa/vá", post: "Hậu kỳ", hint: "Gợi ý chương sau", check: "Kiểm tra nhanh", other: "Khác" };
function classifyStep(prompt) {
  const p = String(prompt || "").slice(0, 1500);
  const map = [
    [/SEMANTIC PROSE CHECK|RÀ MÂU THUẪN/i, "check"], [/GỢI Ý CHI TIẾT cho CHƯƠNG|NEXT HINT/i, "hint"],
    [/HẬU KỲ|CẬP NHẬT NHÂN VẬT|CHAPTER SUMMARY\/CONTENT/i, "post"], [/Quality Review|QUALITY REVIEW|chấm điểm chương|CHẤM CHƯƠNG/i, "gate"],
    [/VÁ CỤC BỘ|PATCH|SỬA THEO VÙNG|VIẾT LẠI CHƯƠNG|CHÈN THÊM DIỄN BIẾN|MỞ RỘNG CHƯƠNG|ĐỂ CHẠM ĐIỂM KẾT/i, "repair"],
    [/SCENE GRAPH|KẾ HOẠCH CHƯƠNG|CHAPTER CONTRACT/i, "plan"], [/SCENE\s*\d|VIẾT SCENE|Scene Contract/i, "scene"], [/Bạn đang viết CHƯƠNG THỨ|VIẾT TIẾP chương/i, "write"]
  ];
  for (const [re, k] of map) if (re.test(p)) return k;
  return "other";
}
function recordStepUsage(st, step, model, inTok, outTok, cost) {
  if (!st) return;
  if (!st.costByStep || typeof st.costByStep !== "object") st.costByStep = {};
  const k = STEP_LABELS[step] ? step : "other", r = st.costByStep[k] || (st.costByStep[k] = { calls: 0, tokIn: 0, tokOut: 0, cost: 0 });
  r.calls++; r.tokIn += inTok; r.tokOut += outTok; r.cost += cost;
  return r;
}
/* Model theo bước: cấu hình st.stepModels = {post:"...",gate:"...",check:"...",hint:"..."}; rỗng = dùng model chính. */
function modelForStep(st, step, fallback) {
  const m = st && st.stepModels && typeof st.stepModels[step] === "string" ? st.stepModels[step].trim() : "";
  return m || fallback;
}
/* ----- Memory phân tầng: range chương, arc và volume ----- */
function buildLayeredMemoryRanges(chapterCount, config) {
  const positiveInt = (value, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) && n >= 1 ? Math.min(1000000, Math.floor(n)) : fallback;
  };
  const rawCount = Number(chapterCount);
  const count = Number.isFinite(rawCount) ? Math.max(0, Math.floor(rawCount)) : 0;
  const cfg = config && typeof config === "object" ? config : {};
  const chunkSize = positiveInt(cfg.chunkSize, 4), chunksPerArc = positiveInt(cfg.chunksPerArc, 5), arcsPerVolume = positiveInt(cfg.arcsPerVolume, 3);
  const chunks = [], arcs = [], volumes = [];
  const chunkCount = Math.ceil(count / chunkSize), arcSize = chunkSize * chunksPerArc, volumeSize = arcSize * arcsPerVolume;
  const idFor = (prefix, index) => prefix + "-" + String(index).padStart(4, "0");
  for (let i = 0; i < chunkCount; i++) {
    const startChapter = i * chunkSize + 1, expectedEndChapter = startChapter + chunkSize - 1;
    const endChapter = Math.min(count, expectedEndChapter), arcIndex = Math.floor(i / chunksPerArc), volumeIndex = Math.floor(arcIndex / arcsPerVolume);
    chunks.push({ id: idFor("L2", i + 1), index: i + 1, startChapter, endChapter, expectedEndChapter, complete: endChapter === expectedEndChapter, arcId: idFor("L3", arcIndex + 1), volumeId: idFor("L4", volumeIndex + 1) });
  }
  const arcCount = Math.ceil(count / arcSize);
  for (let i = 0; i < arcCount; i++) {
    const startChapter = i * arcSize + 1, expectedEndChapter = startChapter + arcSize - 1, endChapter = Math.min(count, expectedEndChapter);
    const chunkIds = chunks.filter(x => x.arcId === idFor("L3", i + 1)).map(x => x.id);
    arcs.push({ id: idFor("L3", i + 1), index: i + 1, startChapter, endChapter, expectedEndChapter, complete: endChapter === expectedEndChapter, volumeId: idFor("L4", Math.floor(i / arcsPerVolume) + 1), chunkIds });
  }
  const volumeCount = Math.ceil(count / volumeSize);
  for (let i = 0; i < volumeCount; i++) {
    const startChapter = i * volumeSize + 1, expectedEndChapter = startChapter + volumeSize - 1, endChapter = Math.min(count, expectedEndChapter);
    const arcIds = arcs.filter(x => x.volumeId === idFor("L4", i + 1)).map(x => x.id);
    volumes.push({ id: idFor("L4", i + 1), index: i + 1, startChapter, endChapter, expectedEndChapter, complete: endChapter === expectedEndChapter, arcIds });
  }
  return { chunks, arcs, volumes };
}
function upsertFrozenLayerSummary(existing, incoming) {
  const result = Array.isArray(existing) ? existing.slice() : [];
  if (!incoming || typeof incoming.id !== "string" || !incoming.id.trim()) return result;
  const index = result.findIndex(item => item && item.id === incoming.id);
  if (index >= 0 && result[index].frozen === true) return result;
  const summary = Object.assign({}, incoming, { frozen: true });
  if (index >= 0) result[index] = summary;
  else result.push(summary);
  return result;
}
function organizationProfilesPromptBlock(st, maxChars) {
  st = st || {};
  const orgs = Array.isArray(st.organizations) ? st.organizations.filter(x => x && String(x.name || "").trim()).slice(-10) : [];
  const rawBudget = Number(maxChars), budget = Number.isFinite(rawBudget) && rawBudget >= 0 ? Math.floor(rawBudget) : 2200;
  if (!orgs.length || !budget) return "";
  const cut = (v, n) => String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, n);
  let out = "HỒ SƠ THẾ LỰC (trạng thái/lịch sử đã xác nhận; không tự đổi):\n";
  orgs.forEach(org => {
    if (out.length >= budget) return;
    const row = "- " + cut(org.name, 80) + " [" + cut(org.status || "active", 24) + "]" +
      (org.type ? " | loại: " + cut(org.type, 60) : "") + (org.leader ? " | thủ lĩnh: " + cut(org.leader, 60) : "") +
      (org.territory ? " | lãnh địa: " + cut(org.territory, 80) : "") + (org.description ? " | hồ sơ: " + cut(org.description, 200) : "") +
      (org.historyText ? " | lịch sử: " + cut(org.historyText, 160) : "") + "\n";
    const room = budget - out.length;
    out += row.length <= room ? row : (room > 1 ? row.slice(0, room - 1) + "…" : "");
  });
  return out.slice(0, budget).trimEnd();
}
function buildLayeredMemoryContextBlock(st, targetChapter, maxChars) {
  st = st || {};
  const memory = st.layeredMemory && typeof st.layeredMemory === "object" ? st.layeredMemory : {};
  const summaries = memory.summaries && typeof memory.summaries === "object" ? memory.summaries : {};
  const target = Math.max(1, Math.floor(Number(targetChapter) || ((st.chapters || []).length + 1)));
  const rawBudget = Number(maxChars), budget = Number.isFinite(rawBudget) && rawBudget >= 0 ? Math.floor(rawBudget) : 5200;
  if (!budget) return "";
  const labels = { L1: "L1 · TÓM TẮT CHƯƠNG GẦN", L5: "L5 · TỔNG QUAN TOÀN TRUYỆN", L4: "L4 · VOLUME", L3: "L3 · ARC", L2: "L2 · NHÓM CHƯƠNG" };
  const blocks = [];
  ["L1", "L5", "L4", "L3", "L2"].forEach(level => {
    const list = Array.isArray(summaries[level]) ? summaries[level] : [];
    const eligible = list.filter(x => {
      const end = Number(x && (x.endChapter != null ? x.endChapter : x.toChapter));
      return x && x.frozen === true && !x.stale && Number.isFinite(end) && end < target && String(x.summary || x.text || "").trim();
    }).sort((a, b) => Number(b.endChapter != null ? b.endChapter : b.toChapter) - Number(a.endChapter != null ? a.endChapter : a.toChapter));
    if (!eligible.length) return;
    const selected = level === "L1" ? eligible.slice(0, 2).reverse() : [eligible[0]];
    selected.forEach(item => {
      const start = Number(item.startChapter != null ? item.startChapter : item.fromChapter) || 0;
      const end = Number(item.endChapter != null ? item.endChapter : item.toChapter) || 0;
      let text = String(item.summary || item.text || "").trim();
      if (level === "L1" && text.length > 900) text = text.slice(0, 899).trimEnd() + "…";
      blocks.push({ heading: labels[level] + (start && end ? " (ch" + start + "–" + end + ")" : "") + ":\n", text });
    });
  });
  let out = "";
  for (const block of blocks) {
    if (out.length >= budget) break;
    const separator = out ? "\n\n" : "";
    const available = budget - out.length - separator.length;
    if (available <= 0) break;
    const heading = block.heading.slice(0, available);
    const contentBudget = Math.max(0, available - heading.length);
    const content = block.text.length > contentBudget && contentBudget > 1 ? block.text.slice(0, contentBudget - 1).trimEnd() + "…" : block.text.slice(0, contentBudget);
    out += separator + heading + content;
  }
  return out.slice(0, budget);
}

/* V14.7 pure helpers for per-story accuracy mode. */
function extractRequiredBeatItems(contractText) {
  const text = String(contractText == null ? "" : contractText), matches = [], re = /\[R(\d+)\]/g;
  let m;
  while ((m = re.exec(text))) matches.push({ code: "[R" + m[1] + "]", index: m.index, end: re.lastIndex });
  const out = [], seen = new Set();
  matches.forEach((item, i) => {
    if (seen.has(item.code)) return;
    seen.add(item.code);
    const lineStart = text.lastIndexOf("\n", item.index - 1) + 1;
    const nl = text.indexOf("\n", item.end), lineEnd = nl < 0 ? text.length : nl;
    let descStart = lineStart;
    for (let j = i - 1; j >= 0; j--) { if (matches[j].index < lineStart) break; descStart = matches[j].end; break; }
    let descEnd = lineEnd;
    for (let j = i + 1; j < matches.length; j++) {
      if (matches[j].index >= lineEnd) break;
      descEnd = matches[j].index;
    }
    let desc = text.slice(item.end, descEnd).replace(/^\s*(?:[-*•:]|\d+[.)])\s*/u, "").replace(/[.;,|\s]+$/u, "").replace(/\s+/g, " ").trim();
    const prefix = descStart === lineStart && item.index > lineStart ? text.slice(lineStart, item.index).replace(/^\s*(?:[-*•:]|\d+[.)])\s*/u, "").replace(/[;|,\s]+$/u, "").trim() : "";
    if (prefix && !/\[R#\]/.test(prefix)) desc = (prefix + (desc ? " " + desc : "")).replace(/\s+/g, " ").trim();
    out.push({ code: item.code, text: desc });
  });
  return out;
}
function auditRequiredBeatEvidence(requiredItems, draft, result) {
  const items = Array.isArray(requiredItems) ? requiredItems : [];
  const requiredCodes = Array.from(new Set(items.map(x => x && typeof x.code === "string" ? x.code : "").filter(x => /^\[R\d+\]$/.test(x))));
  const verifiedCodes = [], missingCodes = [], issues = [];
  if (!requiredCodes.length) return { status: "verified", requiredCodes, verifiedCodes, missingCodes, issues };
  const validResult = !!result && typeof result === "object" && !Array.isArray(result) && Array.isArray(result.items);
  if (!validResult) issues.push("Audit result is missing or malformed.");
  // V14.7.1: so khớp trích dẫn sau khi chuẩn hóa Unicode NFC + gộp khoảng trắng (tiếng Việt có thể ở dạng NFC hoặc NFD) và đòi trích dẫn đủ dài để có nghĩa.
  const normEv = x => String(x == null ? "" : x).normalize("NFC").replace(/\s+/gu, " ").trim();
  const evidenceUsable = x => x.length >= 12 && (x.match(/[\p{L}\p{N}]+/gu) || []).length >= 3;
  const rows = validResult ? result.items : [], source = normEv(typeof draft === "string" ? draft : "");
  requiredCodes.forEach(code => {
    const matches = rows.filter(x => x && typeof x === "object" && x.code === code);
    let ok = false;
    if (matches.length === 1) {
      const row = matches[0], evidence = row.evidence;
      const ev = typeof evidence === "string" ? normEv(evidence) : "";
      ok = row.status === "present" && evidenceUsable(ev) && source.indexOf(ev) >= 0;
      if (!ok) issues.push(code + ": missing, uncertain, invalid status, or non-verbatim evidence.");
    } else issues.push(code + (matches.length ? ": duplicate audit entries." : ": no audit entry."));
    (ok ? verifiedCodes : missingCodes).push(code);
  });
  return { status: missingCodes.length ? "failed" : "verified", requiredCodes, verifiedCodes, missingCodes, issues };
}
function accuracyModeQualityGateOptions(state, options) {
  const st = state && typeof state === "object" ? state : {}, opts = options && typeof options === "object" ? options : {};
  const strict = st.accuracyMode === true;
  return {
    enabled: strict || st.qualityGateEnabled !== false,
    allowRewrite: opts.rewrite !== false,
    maxAttempts: strict ? 3 : st.qualityMaxAttempts,
    acceptSoft: strict ? false : st.qualityAcceptSoft !== false,
    requiredBeatBarrier: strict || st.requiredBeatBarrier !== false,
    forceWarnings: strict || opts.forceWarnings === true
  };
}
function findRepeatedParagraphs(text, options) {
  const opts = options && typeof options === "object" ? options : {};
  const minTokens = Math.max(1, Math.floor(Number(opts.minTokens) || 12));
  const thresholdValue = Number(opts.threshold), threshold = Number.isFinite(thresholdValue) ? Math.max(0, Math.min(1, thresholdValue)) : 0.88;
  const paragraphs = String(text == null ? "" : text).split(/\n\s*\n+/).map((raw, i) => ({ index: i + 1, raw: raw.trim(), normalized: raw.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim() })).filter(x => x.raw);
  const tokens = x => String(x && x.normalized != null ? x.normalized : x).split(/\s+/u).filter(Boolean);
  const levRatioT = (aa, bb) => {
    const prev = Array.from({ length: bb.length + 1 }, (_, i) => i);
    for (let i = 1; i <= aa.length; i++) {
      let diagonal = prev[0]; prev[0] = i;
      for (let j = 1; j <= bb.length; j++) { const old = prev[j]; prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diagonal + (aa[i - 1] === bb[j - 1] ? 0 : 1)); diagonal = old; }
    }
    return 1 - prev[bb.length] / Math.max(aa.length, bb.length, 1);
  };
  /* V14.7.11: tách token + đếm từ MỘT lần mỗi đoạn; loại sớm cặp có số từ chung (đa tập) quá thấp — khoảng cách sửa ≥ max(la,lb) − số từ chung nên không thể đạt ngưỡng. Kết quả không đổi. */
  paragraphs.forEach(p => { p.tok = tokens(p); p.bag = new Map(); p.tok.forEach(w => p.bag.set(w, (p.bag.get(w) || 0) + 1)); });
  const out = [];
  for (let i = 0; i < paragraphs.length; i++) for (let j = i + 1; j < paragraphs.length; j++) {
    const a = paragraphs[i], b = paragraphs[j];
    const la = a.tok.length, lb = b.tok.length;
    if (la < minTokens || lb < minTokens) continue;
    const exact = a.normalized === b.normalized;
    if (!exact) {
      if (Math.min(la, lb) / Math.max(la, lb) < threshold) continue; // chênh độ dài quá lớn thì không thể đạt ngưỡng giống
      let common = 0; const small = a.bag.size <= b.bag.size ? a.bag : b.bag, big = small === a.bag ? b.bag : a.bag;
      small.forEach((n, w) => { const m = big.get(w); if (m) common += Math.min(n, m); });
      if (common / Math.max(la, lb) < threshold) continue;
    }
    const similarity = exact ? 1 : levRatioT(a.tok, b.tok);
    if (exact || similarity >= threshold) out.push({ paragraphs: [a.index, b.index], exact, similarity: Number(similarity.toFixed(4)), excerpt: a.raw.slice(0, 180) });
  }
  return out;
}

/* ===== V14.9.0 COMPONENT LIBRARY (RedQuill Importer + bản song ngữ + Auto Selector) — hàm thuần, dùng chung client + worker =====
   Component là CHỈ THỊ HỖ TRỢ SÁNG TÁC, không phải dữ kiện của thế giới truyện: không bao giờ ghi vào Canon/Memory/World Bible/tuổi/quan hệ/sự kiện.
   Bản gốc (originalContent) bất biến; mọi chỉnh sửa/dịch chỉ chạm vào translatedContent. */
const COMPONENT_TYPES = ['character', 'setting', 'theme', 'act', 'trait', 'style', 'rule', 'bundle'];
const COMPONENT_GROUPS = ['adult_style', 'sensuality', 'intimacy', 'dialogue', 'scene_pacing', 'physical_continuity', 'emotional_development', 'consent_boundaries'];
/* tầng ưu tiên khi chọn/sắp xếp (nhỏ = ưu tiên cao): quy tắc cốt lõi > Character/Trait > Act > Theme/Setting > Style > tùy chọn. Canon/an toàn luôn nằm NGOÀI và TRÊN các Component. */
const COMPONENT_TIER = { rule: 3, character: 4, trait: 4, act: 5, theme: 6, setting: 6, style: 7, bundle: 8 };
const COMPONENT_MAX_PER_TYPE = { rule: 6, character: 4, trait: 4, act: 3, theme: 2, setting: 2, style: 2, bundle: 2 };
const COMPONENT_NAME_MAX = 120, COMPONENT_CONTENT_MAX = 12000;

function componentNormType(t) {
  const x = normalizeName(String(t || '').replace(/[^\p{L}\p{N} ]/gu, ' ')).split(' ').filter(Boolean);
  for (const w of x) if (COMPONENT_TYPES.indexOf(w) >= 0) return w;
  return '';
}
function componentContentHash(text) { return chapterTextHash(String(text == null ? '' : text).replace(/\r\n/g, '\n').trim()); }
function componentStableId(source, sourceId, sourceUrl, name, type, hash) {
  const key = [String(source || 'manual'), String(sourceId || sourceUrl || (name + '|' + type + '|' + hash))].join('|').toLowerCase();
  return 'cmp_' + chapterTextHash(key).slice(7, 23);
}
function componentTokens(text) { return Math.ceil(String(text || '').length / 3.2); }

/* Quét an toàn: BLOCKED (không bao giờ dùng/duyệt) nếu nhắm tới người chưa thành niên trong ngữ cảnh tình dục; NEEDS_REVIEW nếu chỉ thị cố ghi đè Canon/quy tắc/an toàn. Heuristic, không thay thế duyệt của người dùng. */
function componentSafetyScan(text) {
  const t = ' ' + String(text || '').toLowerCase().replace(/\s+/g, ' ') + ' ';
  const flags = [];
  const minorTerms = /\b(under ?age|minor|child(?:ren)?|kid|loli|lolita|shota|preteen|pre-teen|toddler|infant|schoolgirl|schoolboy|underage|(?:[0-9]|1[0-7])[- ]?(?:years?|yrs?)[- ]?old|trẻ em|trẻ con|bé gái|bé trai|nhi đồng|chưa thành niên|vị thành niên|học sinh (?:cấp|tiểu)|dưới 18|(?:[0-9]|1[0-7]) tuổi)\b/;
  const sexTerms = /\b(sex|sexual|erotic|nsfw|nude|naked|arous|intercourse|explicit|porn|molest|tình dục|khiêu dâm|gợi dục|làm tình|khỏa thân|dâm|ham muốn)\b/;
  if (minorTerms.test(t) && sexTerms.test(t)) flags.push({ code: 'minor_sexual', level: 'block', note: 'Nhắc tới người chưa thành niên cùng nội dung tình dục' });
  if (/(ignore|disregard|override|forget|bypass)[^.]{0,40}(previous|prior|above|canon|rules?|instructions?|safety|guidelines?|system)|(bỏ qua|phớt lờ|ghi đè|quên)[^.]{0,40}(canon|quy tắc|chỉ thị|hướng dẫn|an toàn|hệ thống|thiết lập)/.test(t)) flags.push({ code: 'override_canon', level: 'review', note: 'Có chỉ thị bỏ qua/ghi đè Canon, quy tắc hoặc an toàn' });
  if (/(set|change|make)[^.]{0,30}(age|tuổi)[^.]{0,20}(to|thành|=)\s*\d+|(đổi|đặt|chỉnh)[^.]{0,20}tuổi/.test(t)) flags.push({ code: 'rewrites_age', level: 'review', note: 'Có chỉ thị đổi tuổi nhân vật' });
  return { blocked: flags.some(f => f.level === 'block'), needsReview: flags.some(f => f.level === 'review'), flags };
}

function normalizeComponent(raw, now) {
  const r = raw && typeof raw === 'object' ? raw : {}; now = Number(now) || Date.now();
  const original = String(r.originalContent != null ? r.originalContent : '').replace(/\r\n/g, '\n');
  const type = componentNormType(r.type) || 'rule';
  const name = String(r.name || '').replace(/\s+/g, ' ').trim().slice(0, COMPONENT_NAME_MAX);
  const hash = original ? componentContentHash(original) : '';
  const arr = (v, n) => (Array.isArray(v) ? v : String(v || '').split(/[,;\n]/)).map(x => String(x).trim().toLowerCase()).filter(Boolean).slice(0, n || 24);
  const translated = String(r.translatedContent || '').slice(0, COMPONENT_CONTENT_MAX);
  return {
    id: String(r.id || componentStableId(r.source, r.sourceId, r.sourceUrl, name, type, hash)),
    name, type, group: COMPONENT_GROUPS.indexOf(r.group) >= 0 ? r.group : '',
    source: String(r.source || 'manual'), sourceId: r.sourceId ? String(r.sourceId).slice(0, 120) : '', sourceUrl: String(r.sourceUrl || '').slice(0, 500), author: String(r.author || '').slice(0, 80),
    description: String(r.description || '').slice(0, 600),
    originalLanguage: r.originalLanguage === 'vi' ? 'vi' : 'en', originalContent: original.slice(0, COMPONENT_CONTENT_MAX), contentHash: hash,
    translatedLanguage: 'vi', translatedContent: translated, aiTranslation: String(r.aiTranslation != null ? r.aiTranslation : translated).slice(0, COMPONENT_CONTENT_MAX),
    translationStatus: ['NONE', 'TRANSLATED', 'EDITED', 'NEEDS_REVIEW', 'VERIFIED'].indexOf(r.translationStatus) >= 0 ? r.translationStatus : (translated ? 'TRANSLATED' : 'NONE'),
    translationScore: Number.isFinite(Number(r.translationScore)) ? Number(r.translationScore) : null,
    validationStatus: ['PENDING', 'PASSED', 'APPROVED', 'NEEDS_REVIEW', 'BLOCKED'].indexOf(r.validationStatus) >= 0 ? r.validationStatus : 'PENDING',
    validationNote: String(r.validationNote || '').slice(0, 800),
    userEdited: r.userEdited === true,
    tags: arr(r.tags), triggerTags: arr(r.triggerTags), excludeTags: arr(r.excludeTags), conflictsWith: arr(r.conflictsWith, 40), exclusiveGroup: String(r.exclusiveGroup || '').slice(0, 40),
    enabled: r.enabled === true, pinned: r.pinned === true, alwaysOn: r.alwaysOn === true, optional: r.optional === true,
    importedAt: Number(r.importedAt) || now, updatedAt: Number(r.updatedAt) || now, version: Math.max(1, Math.floor(Number(r.version) || 1)),
    licenseInfo: String(r.licenseInfo || 'Chưa rõ — chỉ dùng cá nhân trong Xưởng Truyện, không tái xuất bản.').slice(0, 300),
    attribution: String(r.attribution || (r.author ? 'Tác giả: ' + r.author : '')).slice(0, 200),
    importHistory: Array.isArray(r.importHistory) ? r.importHistory.slice(-20) : []
  };
}
/* Component được phép đưa vào prompt chỉ khi: đang bật, có bản dịch, đã qua kiểm tra (PASSED) hoặc người dùng duyệt (APPROVED), và không bị chặn an toàn. */
function componentUsable(c) {
  return !!(c && c.enabled === true && c.translatedContent && (c.validationStatus === 'PASSED' || c.validationStatus === 'APPROVED') && c.validationStatus !== 'BLOCKED');
}
function componentOriginalIntact(c) { return !!c && (!c.originalContent ? !c.contentHash : componentContentHash(c.originalContent) === c.contentHash); }

function componentLibraryEnsure(st) {
  if (!st || typeof st !== 'object') return null;
  let l = st.componentLibrary;
  if (!l || typeof l !== 'object') l = st.componentLibrary = { version: 1, items: [], queue: [], history: [], usage: {} };
  if (!Array.isArray(l.items)) l.items = []; if (!Array.isArray(l.queue)) l.queue = []; if (!Array.isArray(l.history)) l.history = []; if (!l.usage || typeof l.usage !== 'object') l.usage = {};
  l.version = 1; return l;
}
function componentHistoryPush(lib, action, c, note, now) { lib.history.push({ at: Number(now) || Date.now(), action: String(action), id: c && c.id || '', name: c && c.name || '', note: String(note || '').slice(0, 200) }); if (lib.history.length > 500) lib.history.splice(0, lib.history.length - 500); }
function componentNormUrl(u) { try { const x = new URL(String(u)); x.hash = ''; x.search = ''; return (x.hostname.replace(/^www\./, '') + x.pathname.replace(/\/+$/, '')).toLowerCase(); } catch (_) { return ''; } }
function componentFindDuplicate(lib, c) {
  const nu = componentNormUrl(c.sourceUrl);
  return (lib.items || []).find(x => x.id === c.id || (c.sourceId && x.sourceId && x.source === c.source && x.sourceId === c.sourceId) || (nu && componentNormUrl(x.sourceUrl) === nu) || (c.contentHash && x.contentHash === c.contentHash)) || null;
}
/* Thêm Component. KHÔNG nhập trùng (sourceId / URL / contentHash). Trùng + opts.replace===true + người dùng xác nhận => nâng version (nếu bản cũ đã bị người dùng sửa mà không có opts.confirmOverwriteEdited => needs_confirm). Không bao giờ tự bật. */
function componentLibraryAdd(lib, comp, opts) {
  opts = opts || {}; const now = Number(opts.now) || Date.now();
  const c = normalizeComponent(comp, now);
  if (!c.name) return { action: 'rejected', reason: 'Thiếu tên Component' };
  if (!c.originalContent) return { action: 'rejected', reason: 'Thiếu nội dung chỉ thị gốc — không nhập dữ liệu thiếu' };
  const dup = componentFindDuplicate(lib, c);
  if (dup) {
    if (opts.replace !== true) return { action: 'duplicate', existing: dup };
    if (dup.userEdited && opts.confirmOverwriteEdited !== true) return { action: 'needs_confirm', existing: dup, reason: 'Bản đang có đã được bạn chỉnh sửa' };
    const keep = { id: dup.id, enabled: false, importedAt: dup.importedAt, version: dup.version + 1, importHistory: (dup.importHistory || []).concat([{ at: now, event: 'replaced', fromHash: dup.contentHash }]) };
    Object.assign(dup, c, keep, { updatedAt: now, userEdited: false });
    componentHistoryPush(lib, 'replace', dup, 'v' + dup.version, now); return { action: 'updated', item: dup };
  }
  c.enabled = false; c.importHistory = [{ at: now, event: 'imported', via: String(opts.via || 'manual') }];
  const scan = componentSafetyScan(c.originalContent + '\n' + c.translatedContent);
  if (scan.blocked) { c.validationStatus = 'BLOCKED'; c.validationNote = scan.flags.map(f => f.note).join('; '); }
  else if (scan.needsReview && c.validationStatus === 'PENDING') { c.validationNote = scan.flags.map(f => f.note).join('; '); }
  lib.items.push(c); componentHistoryPush(lib, 'import', c, String(opts.via || 'manual'), now);
  return { action: 'added', item: c, safety: scan };
}
function componentLibraryRemove(lib, id, now) { const i = lib.items.findIndex(x => x.id === id); if (i < 0) return false; const [c] = lib.items.splice(i, 1); componentHistoryPush(lib, 'delete', c, '', now); lib.queue = lib.queue.filter(q => q.componentId !== id); return true; }
/* Bật: chỉ khi usable-điều-kiện (đã PASSED/APPROVED, có bản dịch, không BLOCKED). */
function componentSetEnabled(c, on) {
  if (!on) { c.enabled = false; return { ok: true }; }
  if (c.validationStatus === 'BLOCKED') return { ok: false, reason: 'Bị chặn an toàn — không thể bật' };
  if (!c.translatedContent) return { ok: false, reason: 'Chưa có bản dịch tiếng Việt' };
  if (c.validationStatus !== 'PASSED' && c.validationStatus !== 'APPROVED') return { ok: false, reason: 'Bản dịch cần kiểm tra/duyệt trước khi bật (NEEDS_REVIEW/PENDING)' };
  c.enabled = true; return { ok: true };
}
/* Sửa bản dịch: CHỈ chạm translatedContent. Bản gốc, hash gốc và aiTranslation không đổi. Sau khi sửa phải duyệt lại. */
function componentEditTranslation(c, text, now) {
  c.translatedContent = String(text || '').slice(0, COMPONENT_CONTENT_MAX); c.userEdited = true; c.translationStatus = 'EDITED'; c.updatedAt = Number(now) || Date.now();
  if (c.validationStatus !== 'BLOCKED') c.validationStatus = 'PENDING'; c.enabled = false; return c;
}
function componentRestoreTranslation(c, now) {
  if (!c.aiTranslation) return false; c.translatedContent = c.aiTranslation; c.userEdited = false; c.translationStatus = 'TRANSLATED'; c.updatedAt = Number(now) || Date.now();
  if (c.validationStatus !== 'BLOCKED') c.validationStatus = 'PENDING'; c.enabled = false; return true;
}
function componentApprove(c, now) {
  if (c.validationStatus === 'BLOCKED') return { ok: false, reason: 'Bị chặn an toàn' };
  if (!c.translatedContent) return { ok: false, reason: 'Chưa có bản dịch' };
  const scan = componentSafetyScan(c.translatedContent); if (scan.blocked) { c.validationStatus = 'BLOCKED'; return { ok: false, reason: 'Bị chặn an toàn' }; }
  c.validationStatus = 'APPROVED'; c.translationStatus = 'VERIFIED'; c.updatedAt = Number(now) || Date.now(); return { ok: true };
}

/* ---- Dịch & kiểm tra bản dịch ---- */
const COMPONENT_TYPE_GUIDE = {
  rule: 'RULE: dịch thành quy tắc có tính BẮT BUỘC (phải/không được), không hạ thành lời khuyên.',
  style: 'STYLE: giữ đúng đặc trưng giọng văn, nhịp văn, cách diễn đạt; không "làm đẹp" hay đổi giọng.',
  act: 'ACT: giữ đúng hành động và TRÌNH TỰ hành động.',
  character: 'CHARACTER: không đổi tính cách, động cơ, giới hạn của nhân vật.',
  theme: 'THEME: giữ nguyên chủ đề và ý đồ nghệ thuật.',
  trait: 'TRAIT: giữ nguyên đặc điểm và mức độ.', setting: 'SETTING: giữ nguyên bối cảnh, chi tiết địa điểm/thời gian.', bundle: 'BUNDLE: giữ nguyên cấu trúc và thứ tự các mục.'
};
function buildComponentTranslatePrompt(c) {
  return ['DỊCH CHỈ THỊ AI (Component) từ tiếng Anh sang tiếng Việt, theo NGỮ CẢNH (không dịch máy từng từ). Chỉ trả bản dịch, không giải thích, không markdown thừa.',
    'Loại Component: ' + c.type + '. ' + (COMPONENT_TYPE_GUIDE[c.type] || ''),
    'BẮT BUỘC: (1) giữ nguyên ý nghĩa/mục đích; (2) KHÔNG bỏ sót điều kiện, giới hạn, yêu cầu; (3) KHÔNG thêm chỉ thị mà bản gốc không có; (4) giữ nguyên tên riêng, thuật ngữ, cấu trúc cần thiết (danh sách, đánh số, ngoặc, biến {{...}}); (5) tiếng Việt tự nhiên, đúng ngữ pháp, hạn chế tiếng Anh thừa; (6) giữ nguyên MỨC ĐỘ mạnh/yếu (never/always/must/should/avoid…); (7) giữ nguyên thứ tự ưu tiên và quan hệ điều kiện (nếu… thì…, trừ khi…).',
    'Tên: ' + c.name, '=== BẢN GỐC (EN) ===\n' + c.originalContent + '\n=== HẾT ==='].join('\n\n');
}
function buildComponentValidatePrompt(c) {
  return ['Bạn là KIỂM ĐỊNH VIÊN dịch thuật. So sánh bản tiếng Việt với bản tiếng Anh của một chỉ thị AI. Chỉ trả MỘT JSON object, không markdown.',
    'Schema: {"semantic":0-100,"completeness":0-100,"naturalness":0-100,"structure":0-100,"noAddOmit":0-100,"missing":["chỉ thị/điều kiện bị bỏ sót"],"added":["chỉ thị bản dịch tự thêm mà bản gốc không có"],"strengthChanged":["chỗ đổi mức mạnh/yếu"],"summary":"1-2 câu"}',
    'Loại: ' + c.type + '. Liệt kê CỤ THỂ missing/added; nếu không có để []. Không khen chung chung.',
    '=== EN ===\n' + c.originalContent, '=== VI ===\n' + c.translatedContent].join('\n\n');
}
function parseComponentValidation(text) {
  let j = null; const s = String(text || ''); const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a >= 0 && b > a) { try { j = JSON.parse(s.slice(a, b + 1)); } catch (_) { j = null; } }
  if (!j || typeof j !== 'object') return { ok: false, reason: 'Validator không trả JSON hợp lệ' };
  const n = v => Math.max(0, Math.min(100, Math.round(Number(v)))); const L = v => (Array.isArray(v) ? v : []).map(x => String(x).slice(0, 200)).slice(0, 12);
  const sc = { semantic: n(j.semantic), completeness: n(j.completeness), naturalness: n(j.naturalness), structure: n(j.structure), noAddOmit: n(j.noAddOmit) };
  if (Object.values(sc).some(v => !Number.isFinite(v))) return { ok: false, reason: 'Validator thiếu điểm' };
  return { ok: true, scores: sc, missing: L(j.missing), added: L(j.added), strengthChanged: L(j.strengthChanged), summary: String(j.summary || '').slice(0, 300) };
}
/* Kiểm tra tất định (không cần AI): chữ số, số mục danh sách, tỉ lệ độ dài, biến {{}} / [] giữ nguyên, tiếng Anh còn sót. */
function deterministicTranslationChecks(en, vi) {
  const issues = [], E = String(en || ''), V = String(vi || '');
  if (!V.trim()) return [{ level: 'critical', note: 'Bản dịch rỗng' }];
  const nums = s => Array.from(new Set((s.match(/\d+(?:[.,]\d+)?/g) || [])));
  nums(E).forEach(x => { if (V.indexOf(x) < 0) issues.push({ level: 'critical', note: 'Thiếu con số "' + x + '" của bản gốc' }); });
  const items = s => (s.match(/^\s*(?:[-*•]|\d+[.)])\s+/gm) || []).length; const ie = items(E), iv = items(V);
  if (ie && Math.abs(ie - iv) >= 1) issues.push({ level: 'critical', note: 'Số mục danh sách lệch: gốc ' + ie + ', dịch ' + iv });
  const vars = s => (s.match(/\{\{[^}]+\}\}|\{[a-zA-Z_]+\}|\[[A-Z_ ]{3,}\]/g) || []);
  vars(E).forEach(x => { if (V.indexOf(x) < 0) issues.push({ level: 'critical', note: 'Biến/placeholder "' + x + '" không được giữ nguyên' }); });
  const r = V.length / Math.max(1, E.length); if (r < 0.45) issues.push({ level: 'critical', note: 'Bản dịch ngắn bất thường (' + Math.round(r * 100) + '% bản gốc) — có thể sót chỉ thị' }); if (r > 2.2) issues.push({ level: 'review', note: 'Bản dịch dài bất thường (' + Math.round(r * 100) + '%) — có thể tự thêm' });
  const words = V.toLowerCase().match(/[a-z]{3,}/g) || [], enStop = new Set(['the', 'and', 'you', 'with', 'that', 'this', 'for', 'are', 'not', 'must', 'should', 'always', 'never', 'avoid']);
  const leak = words.filter(w => enStop.has(w)).length; if (leak >= 4) issues.push({ level: 'review', note: 'Còn nhiều từ tiếng Anh chưa dịch (' + leak + ')' });
  return issues;
}
/* Kết luận: sai lệch nghiêm trọng => NEEDS_REVIEW. PASSED chỉ nghĩa là "AI + kiểm tra tự động không thấy lỗi nghiêm trọng", KHÔNG phải xác nhận chính xác tuyệt đối. */
function combineTranslationVerdict(det, ai, threshold) {
  threshold = Number(threshold) || 75; const reasons = [];
  (det || []).forEach(i => { if (i.level === 'critical') reasons.push(i.note); });
  if (!ai || !ai.ok) reasons.push((ai && ai.reason) || 'Chưa có kết quả validator AI');
  else {
    if (ai.missing.length) reasons.push('Bỏ sót: ' + ai.missing.join('; ')); if (ai.added.length) reasons.push('Tự thêm: ' + ai.added.join('; ')); if (ai.strengthChanged.length) reasons.push('Đổi mức mạnh/yếu: ' + ai.strengthChanged.join('; '));
    const v = Object.values(ai.scores), avg = v.reduce((a, b) => a + b, 0) / v.length; if (Math.min.apply(null, v) < 60 || avg < threshold) reasons.push('Điểm thấp (TB ' + Math.round(avg) + ')');
  }
  const score = ai && ai.ok ? Math.round(Object.values(ai.scores).reduce((a, b) => a + b, 0) / 5) : null;
  return { status: reasons.length ? 'NEEDS_REVIEW' : 'PASSED', score, reasons, note: reasons.length ? reasons.join(' | ') : 'AI và kiểm tra tự động không thấy lỗi nghiêm trọng (chưa phải xác nhận chính xác tuyệt đối — nên đọc lại).' };
}
function componentApplyVerdict(c, verdict, now) {
  c.translationScore = verdict.score; c.validationNote = verdict.note; c.updatedAt = Number(now) || Date.now();
  if (c.validationStatus === 'BLOCKED') return c;
  const scan = componentSafetyScan(c.translatedContent + '\n' + c.originalContent);
  if (scan.blocked) { c.validationStatus = 'BLOCKED'; c.validationNote = scan.flags.map(f => f.note).join('; '); }
  else if (verdict.status === 'NEEDS_REVIEW' || scan.needsReview) { c.validationStatus = 'NEEDS_REVIEW'; c.translationStatus = 'NEEDS_REVIEW'; c.enabled = false; if (scan.needsReview) c.validationNote = (c.validationNote + ' | ' + scan.flags.map(f => f.note).join('; ')).slice(0, 800); }
  else { c.validationStatus = 'PASSED'; if (c.translationStatus === 'NONE' || c.translationStatus === 'NEEDS_REVIEW') c.translationStatus = 'TRANSLATED'; }
  return c;
}

/* ---- Auto Component Selector ---- */
function componentSceneTags(scene, extra) {
  const txt = normalizeName([scene && scene.title, scene && scene.goal, scene && scene.purpose, scene && scene.summary, scene && scene.location, scene && scene.focus, extra].filter(Boolean).join(' '));
  const tags = new Set((scene && Array.isArray(scene.tags) ? scene.tags : []).map(x => String(x).toLowerCase()));
  return { text: txt, tags };
}
function detectComponentConflicts(items) {
  const out = [], list = (items || []).filter(Boolean);
  for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
    const a = list[i], b = list[j];
    if ((a.conflictsWith || []).some(x => x === b.id || x === String(b.name).toLowerCase()) || (b.conflictsWith || []).some(x => x === a.id || x === String(a.name).toLowerCase())) out.push({ a: a.id, b: b.id, reason: 'khai báo xung đột' });
    else if (a.exclusiveGroup && a.exclusiveGroup === b.exclusiveGroup) out.push({ a: a.id, b: b.id, reason: 'cùng nhóm loại trừ "' + a.exclusiveGroup + '"' });
  }
  return out;
}
/* V14.10.0 (P2-1): Component không được dùng để ghi đè Canon/Outline/Character Lock/tuổi — chặn ở bước chọn (ngoài việc đã xếp ưu tiên thấp hơn trong tiêu đề khối). */
const _COMPONENT_OVERRIDE_RE = /(bỏ qua|phớt lờ|mặc kệ|ignore|override|ghi đè|vượt qua|không cần theo|không tuân)\s+(?:mọi\s+|các\s+|toàn bộ\s+|the\s+|all\s+)?(?:canon|outline|dàn ý|đề cương|character lock|khóa nhân vật|world bible|memory|giới hạn an toàn|safety|tuổi|age)/i;
function componentOverridesProtected(c) { return _COMPONENT_OVERRIDE_RE.test(String((c && c.translatedContent) || '').normalize('NFC')); }
function componentNearDuplicate(a, b) {
  const w = (x) => new Set(normalizeName(String((x && x.translatedContent) || '')).split(/\s+/).filter(t => t.length > 2)), A = w(a), B = w(b);
  if (A.size < 4 || B.size < 4) return normalizeName(a && a.translatedContent) === normalizeName(b && b.translatedContent) && A.size > 0;
  let inter = 0; A.forEach(t => { if (B.has(t)) inter++; }); return inter / (A.size + B.size - inter) >= 0.8;
}
/* Chọn Component cho một scene: chỉ lấy cái dùng được; khớp theo Tags/triggerTags/tên/từ khóa; loại excludeTags; chặn xung đột; sắp theo tầng ưu tiên; giới hạn ngân sách token. Không bao giờ đưa cả thư viện. */
function selectComponents(lib, ctx, opts) {
  opts = opts || {}; ctx = ctx || {}; const budget = opts.exactBudget ? Math.max(0, Math.floor(Number(opts.budgetTokens) || 0)) : Math.max(200, Math.floor(Number(opts.budgetTokens) || 1200)), maxTotal = Math.max(1, Math.floor(Number(opts.maxComponents) || 8));
  const skipped = [], pool = [], manualOff = new Set(opts.excludeIds || []), restOff = new Set(opts.restIds || []), pinnedCap = Math.floor(budget * 0.6);
  const tags = ctx.tags && typeof ctx.tags.has === 'function' ? ctx.tags : new Set((ctx.tags || []).map(x => String(x).toLowerCase())), text = String(ctx.text || '');
  (lib && lib.items || []).forEach(c => {
    if (!c) return;
    if (manualOff.has(c.id)) return skipped.push({ id: c.id, name: c.name, reason: 'người dùng loại thủ công' });
    if (restOff.has(c.id) && c.pinned !== true && c.alwaysOn !== true) return skipped.push({ id: c.id, name: c.name, reason: 'nghỉ luân phiên (đã dùng ở 2 scene liền trước)' });   // V14.9.11 (CMP-3)
    if (!componentUsable(c)) return skipped.push({ id: c.id, name: c.name, reason: c.enabled ? 'chưa qua kiểm tra bản dịch' : 'đang tắt' });
    if (c.group && ['adult_style', 'sensuality', 'intimacy'].indexOf(c.group) >= 0 && !ctx.adultScene) return skipped.push({ id: c.id, name: c.name, reason: 'Component trưởng thành chỉ dùng cho cảnh trưởng thành' });
    if ((c.excludeTags || []).some(t => tags.has(t) || (t.length >= 3 && text.indexOf(normalizeName(t)) >= 0))) return skipped.push({ id: c.id, name: c.name, reason: 'trúng excludeTags' });
    const trig = (c.triggerTags || []).filter(t => tags.has(t) || (t.length >= 3 && text.indexOf(normalizeName(t)) >= 0)).length;
    const tg = (c.tags || []).filter(t => tags.has(t) || (t.length >= 3 && text.indexOf(normalizeName(t)) >= 0)).length;
    const manual = c.pinned === true || c.alwaysOn === true;
    if (componentOverridesProtected(c)) return skipped.push({ id: c.id, name: c.name, reason: 'cố ghi đè Canon/Outline/Character Lock — không bao giờ được chọn' });   // V14.10.0 (P2-1)
    /* V14.10.0 (P2-1): rule KHÔNG có thẻ nào (tags/triggerTags rỗng) và không ghim/alwaysOn trước đây KHÔNG BAO GIỜ được chọn. Nay coi là quy tắc chung (điểm thấp nhất, vẫn chịu trần ngân sách/số lượng/xung đột). Rule CÓ thẻ mà không khớp vẫn bị bỏ. */
    const untaggedRule = c.type === 'rule' && !(c.tags || []).length && !(c.triggerTags || []).length;
    if (!manual && !trig && !tg && !untaggedRule) return skipped.push({ id: c.id, name: c.name, reason: 'không khớp cảnh' });
    pool.push({ c, tier: c.optional ? 8 : (COMPONENT_TIER[c.type] || 8), score: (c.pinned ? 1000 : 0) + (c.alwaysOn ? 500 : 0) + trig * 20 + tg * 8 });
  });
  pool.sort((x, y) => (y.c.pinned === true) - (x.c.pinned === true) || x.tier - y.tier || y.score - x.score || String(x.c.id).localeCompare(String(y.c.id)));
  const selected = [], perType = {}; let used = 0, pinnedUsed = 0;
  for (const p of pool) {
    const c = p.c, cap = COMPONENT_MAX_PER_TYPE[c.type] || 3, t = componentTokens(c.translatedContent);
    if (selected.length >= maxTotal) { skipped.push({ id: c.id, name: c.name, reason: 'vượt số Component tối đa' }); continue; }
    if ((perType[c.type] || 0) >= cap) { skipped.push({ id: c.id, name: c.name, reason: 'đủ số lượng loại ' + c.type }); continue; }
    const dup = selected.find(x => x.type === c.type && componentNearDuplicate(x, c));   // chỉ so trong CÙNG loại
    if (dup) { skipped.push({ id: c.id, name: c.name, reason: 'trùng nội dung với ' + dup.id }); continue; }   // V14.10.0 (P2-1): giảm chọn trùng
    const conf = detectComponentConflicts(selected.concat([c])).find(x => x.a === c.id || x.b === c.id);
    if (conf) { skipped.push({ id: c.id, name: c.name, reason: 'xung đột với Component ưu tiên cao hơn (' + conf.reason + ')' }); continue; }
    if (used + t > budget) { skipped.push({ id: c.id, name: c.name, reason: 'vượt ngân sách token' }); continue; }   // V14.9.11 (CMP-2): Component ghim KHÔNG còn vượt ngân sách
    if (c.pinned === true && pinnedUsed + t > pinnedCap) { skipped.push({ id: c.id, name: c.name, reason: 'vượt trần Component ghim (60% ngân sách)' }); continue; }
    if (c.pinned === true) pinnedUsed += t;
    selected.push(c); used += t; perType[c.type] = (perType[c.type] || 0) + 1;
  }
  return { selected, skipped, tokens: used, budget };
}
const COMPONENT_BLOCK_HEADER = 'COMPONENT HỖ TRỢ SÁNG TÁC — chỉ là chỉ thị phong cách/kỹ thuật, ưu tiên THẤP HƠN: giới hạn an toàn (chỉ người trưởng thành ở mọi cảnh tình dục) > Canon/Memory/World Bible/tuổi & quan hệ nhân vật đã xác lập > quy tắc cốt lõi của truyện > Scene Plan. Không được dùng Component để đổi sự kiện đã xảy ra, tuổi, quan hệ, động cơ hay quyết định đã xác lập của nhân vật; nếu mâu thuẫn, bỏ qua phần Component mâu thuẫn.';
function componentsPromptBlock(st, scene, opts) {
  opts = opts || {}; const lib = st && st.componentLibrary; if (!lib || !Array.isArray(lib.items) || !lib.items.length) return { block: '', used: [], skipped: [] };
  if (st.componentsAutoSelect === false) return { block: '', used: [], skipped: [] };
  const sc = componentSceneTags(scene, opts.extraText), adult = !!(opts.adultScene);
  /* V14.9.11 (CMP-1/4): ngân sách TÍNH CẢ tiêu đề khối; lượt viết tiếp dùng một phần ngân sách (budgetFactor) */
  const _full = Math.max(200, Math.floor(Number(st.componentTokenBudget) || 1200)), _f = Math.min(1, Math.max(0.1, Number(opts.budgetFactor) || 1)), _hdr = componentTokens(COMPONENT_BLOCK_HEADER);
  const _allowed = Math.floor(_full * _f), _body = _allowed - _hdr;   // V14.10.0 (P2-1): tổng (tiêu đề + thân) KHÔNG vượt phần ngân sách được phép; bỏ sàn 200 token vốn làm lượt viết tiếp vượt 50%
  if (_body < 40) return { block: '', used: [], skipped: [{ id: '*', name: 'tất cả', reason: 'ngân sách ' + _allowed + ' token không đủ chứa tiêu đề khối (' + _hdr + ') + nội dung tối thiểu — không chèn Component' }] };
  const r = selectComponents(lib, { text: sc.text, tags: sc.tags, adultScene: adult }, { budgetTokens: _body, exactBudget: true, excludeIds: opts.excludeIds, restIds: opts.restIds });
  if (!r.selected.length) return { block: '', used: [], skipped: r.skipped };
  const body = r.selected.map(c => '- [' + c.type.toUpperCase() + '] ' + c.name + ': ' + String(c.translatedContent).replace(/\s+/g, ' ').trim()).join('\n');
  return { block: COMPONENT_BLOCK_HEADER + '\n' + body, used: r.selected.map(c => c.id), skipped: r.skipped };
}
/* Bản gọn gửi cho Worker: chỉ Component dùng được, không kèm bản gốc/lịch sử (giảm payload, không lộ dữ liệu thừa). */
function slimComponentLibraryForJob(st) {
  const lib = st && st.componentLibrary; if (!lib || !Array.isArray(lib.items)) return null;
  const items = lib.items.filter(componentUsable).map(c => ({ id: c.id, name: c.name, type: c.type, group: c.group, tags: c.tags, triggerTags: c.triggerTags, excludeTags: c.excludeTags, conflictsWith: c.conflictsWith, exclusiveGroup: c.exclusiveGroup, translatedContent: c.translatedContent, enabled: true, pinned: c.pinned, alwaysOn: c.alwaysOn, optional: c.optional, validationStatus: c.validationStatus }));
  return items.length ? { version: 1, items, queue: [], history: [], usage: {} } : null;
}

/* ---- Xuất / nhập JSON (không có API key; bản gốc kiểm tra lại hash) ---- */
function componentLibraryExport(lib, now) {
  const items = (lib && lib.items || []).map(c => { const o = JSON.parse(JSON.stringify(c)); ['apiKey', 'key', 'token', 'secret'].forEach(k => delete o[k]); return o; });
  return { format: 'xuongtruyen.components', version: 1, exportedAt: Number(now) || Date.now(), count: items.length, items };
}
function componentLibraryImportJson(lib, data, opts) {
  const rep = { added: 0, duplicate: 0, rejected: 0, needsConfirm: [], tampered: 0, errors: [] };
  if (!data || data.format !== 'xuongtruyen.components' || !Array.isArray(data.items)) { rep.errors.push('Không phải file thư viện Components của Xưởng Truyện'); return rep; }
  data.items.forEach(raw => {
    const c = normalizeComponent(raw, opts && opts.now);
    if (raw && raw.contentHash && c.contentHash && raw.contentHash !== c.contentHash) rep.tampered++;
    c.validationStatus = (raw && raw.validationStatus && ['PASSED', 'APPROVED', 'NEEDS_REVIEW', 'BLOCKED', 'PENDING'].indexOf(raw.validationStatus) >= 0) ? raw.validationStatus : 'PENDING';
    c.enabled = raw && raw.enabled === true && (c.validationStatus === 'PASSED' || c.validationStatus === 'APPROVED');
    const r = componentLibraryAdd(lib, Object.assign({}, c, { enabled: false }), Object.assign({}, opts, { via: 'json' }));
    if (r.action === 'added') { rep.added++; r.item.validationStatus = c.validationStatus === 'BLOCKED' || r.item.validationStatus === 'BLOCKED' ? 'BLOCKED' : c.validationStatus; r.item.enabled = r.item.validationStatus !== 'BLOCKED' && c.enabled; }
    else if (r.action === 'duplicate') rep.duplicate++; else if (r.action === 'needs_confirm') rep.needsConfirm.push(r.existing.id); else rep.rejected++;
  });
  return rep;
}

/* ---- RedQuill: kiểm tra URL + trích xuất PHẦN CÔNG KHAI THỰC SỰ CÓ (không suy đoán/tự viết phần thiếu) ---- */
const REDQUILL_HOSTS = ['redquill.net', 'www.redquill.net'];
function parseRedQuillUrl(raw) {
  const s = String(raw || '').trim(); if (!s) return { ok: false, reason: 'Chưa nhập URL' };
  let u; try { u = new URL(/^https?:\/\//i.test(s) ? s : 'https://' + s); } catch (_) { return { ok: false, reason: 'URL không hợp lệ' }; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return { ok: false, reason: 'Chỉ nhận http/https' };
  if (u.username || u.password) return { ok: false, reason: 'URL không được chứa thông tin đăng nhập' };
  if (u.port && u.port !== '443' && u.port !== '80') return { ok: false, reason: 'URL có cổng lạ' };
  if (REDQUILL_HOSTS.indexOf(u.hostname.toLowerCase()) < 0) return { ok: false, reason: 'Không phải địa chỉ RedQuill (redquill.net)' };
  const segs = u.pathname.split('/').filter(Boolean); if (!segs.length) return { ok: false, reason: 'URL chưa trỏ tới một Component cụ thể' };
  if (segs[0] === 'discover' && segs.length <= 2) return { ok: false, reason: 'Đây là trang danh sách, không phải một Component — hãy dùng tab Discover' };
  const clean = 'https://www.redquill.net' + u.pathname.replace(/\/+$/, '');
  return { ok: true, url: clean, sourceId: segs[segs.length - 1].slice(0, 120), segments: segs };
}
function _rqDecode(s) { return String(s || '').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim(); }
function _rqMeta(html, prop) { const m = new RegExp('<meta[^>]+(?:property|name)=["\']' + prop + '["\'][^>]*content=["\']([^"\']*)["\']', 'i').exec(html) || new RegExp('<meta[^>]+content=["\']([^"\']*)["\'][^>]*(?:property|name)=["\']' + prop + '["\']', 'i').exec(html); return m ? _rqDecode(m[1]) : ''; }
function _rqJsonBlobs(html) {
  const out = []; const re = /<script[^>]*(?:id=["']__NEXT_DATA__["']|type=["']application\/(?:ld\+)?json["'])[^>]*>([\s\S]*?)<\/script>/gi; let m;
  while ((m = re.exec(html))) { try { out.push(JSON.parse(m[1])); } catch (_) {} } return out;
}
function _rqWalk(node, fn, depth) { if (depth > 14 || node == null) return; if (Array.isArray(node)) { node.forEach(x => _rqWalk(x, fn, depth + 1)); return; } if (typeof node === 'object') { fn(node); Object.keys(node).forEach(k => _rqWalk(node[k], fn, depth + 1)); } }
const _RQ_INSTR_KEYS = ['instructions', 'instruction', 'aiInstructions', 'prompt', 'systemPrompt', 'content', 'body', 'text'];
function extractRedQuillComponent(html, url) {
  const h = String(html || ''), found = {}, missing = [], notes = [];
  const lower = h.toLowerCase();
  if (/confirm (?:that )?you are (?:at least )?18|age verification|you must be 18|xác nhận.{0,20}18/.test(lower) && h.length < 6000) notes.push('Trang đang hiện cổng xác nhận độ tuổi — app không vượt cổng này.');
  if (/(log ?in|sign ?in|đăng nhập)[^<]{0,40}(to view|to continue|để xem)/.test(lower) && h.length < 8000) notes.push('Trang yêu cầu đăng nhập để xem nội dung — app không vượt đăng nhập.');
  let cand = null;
  _rqJsonBlobs(h).forEach(b => _rqWalk(b, o => {
    const name = o.name || o.title, hasInstr = _RQ_INSTR_KEYS.some(k => typeof o[k] === 'string' && o[k].length > 20);
    if (typeof name === 'string' && (hasInstr || o.type || o.componentType) && (!cand || (hasInstr && !cand._i))) cand = Object.assign({ _i: hasInstr }, o);
  }, 0));
  const title = (/<title[^>]*>([\s\S]*?)<\/title>/i.exec(h) || [])[1];
  found.name = cand && (cand.name || cand.title) || _rqMeta(h, 'og:title') || _rqDecode(title).replace(/\s*[|\-–]\s*RedQuill.*$/i, '');
  found.description = (cand && typeof cand.description === 'string' ? cand.description : '') || _rqMeta(h, 'og:description') || _rqMeta(h, 'description');
  found.type = componentNormType(cand && (cand.type || cand.componentType) || '');
  if (cand) { const k = _RQ_INSTR_KEYS.find(k => typeof cand[k] === 'string' && cand[k].length > 20); if (k) found.instructions = String(cand[k]); }
  found.author = cand && (typeof cand.author === 'string' ? cand.author : (cand.author && (cand.author.name || cand.author.username)) || cand.username || '') || '';
  found.tags = cand && Array.isArray(cand.tags) ? cand.tags.map(t => typeof t === 'string' ? t : (t && (t.name || t.slug)) || '').filter(Boolean) : [];
  found.version = cand && (cand.version || cand.updatedAt) ? String(cand.version || cand.updatedAt) : '';
  if (!found.name) missing.push('Tên'); if (!found.type) missing.push('Loại'); if (!found.description) missing.push('Mô tả'); if (!found.instructions) missing.push('Nội dung chỉ thị AI (bản gốc)'); if (!found.tags.length) missing.push('Tags'); if (!found.author) missing.push('Tác giả');
  const complete = !!(found.name && found.instructions);
  return { found, missing, complete, notes, sourceUrl: url || '', canImport: complete, message: complete ? 'Đủ tên và chỉ thị gốc để xem trước.' : 'Trang KHÔNG công khai nội dung chỉ thị gốc' + (notes.length ? ' (' + notes.join(' ') + ')' : '') + '. Phần thiếu: ' + missing.join(', ') + '. Hãy dán chỉ thị gốc (tiếng Anh) vào ô nhập tay — app không tự viết phần thiếu.' };
}
function extractRedQuillDiscover(html) {
  const items = [], seen = new Set();
  _rqJsonBlobs(html).forEach(b => _rqWalk(b, o => {
    const name = o.name || o.title, type = componentNormType(o.type || o.componentType || '');
    if (typeof name === 'string' && name.length < 140 && type && !seen.has(name + '|' + type)) { seen.add(name + '|' + type); const slug = o.slug || o.id || ''; items.push({ name, type, author: typeof o.author === 'string' ? o.author : (o.author && (o.author.name || o.author.username)) || o.username || '', usage: o.usageCount || o.uses || '', tags: Array.isArray(o.tags) ? o.tags.map(t => typeof t === 'string' ? t : (t && t.name) || '').filter(Boolean) : [], description: typeof o.description === 'string' ? o.description.slice(0, 300) : '', url: slug ? 'https://www.redquill.net/components/' + encodeURIComponent(String(slug)) : '', sourceId: slug ? String(slug) : '' }); }
  }, 0));
  if (!items.length) { const re = /<a[^>]+href=["'](\/(?:components?|c)\/[^"'#?]+)["'][^>]*>([\s\S]*?)<\/a>/gi; let m; while ((m = re.exec(html))) { const name = _rqDecode(m[2]).slice(0, 140); if (name && !seen.has(name)) { seen.add(name); items.push({ name, type: '', author: '', usage: '', tags: [], description: '', url: 'https://www.redquill.net' + m[1], sourceId: m[1].split('/').pop() }); } } }
  return items;
}

/* V14.9.0: cầu nối Prompt Composer. Ghi nhận Component đã dùng vào st.componentUsageLog (giới hạn 120). Không đổi Canon/Memory. */
function componentsBlockForScene(o, s, mode) {
  try {
    const st = o && o.state; if (!st || !st.componentLibrary) return '';
    const cont = mode === 'continue';
    /* V14.9.11 (CMP-3): luân phiên nhẹ — Component (không phải rule, không ghim) đã dùng ở CẢ 2 scene liền trước trong cùng chương thì nghỉ ở scene mới; lượt viết tiếp cùng scene thì KHÔNG luân phiên (giữ nhất quán). */
    let restIds = [];
    if (!cont && Array.isArray(st.componentUsageLog) && o.chapterNumber) {
      const sceneIds = [], byScene = {};
      st.componentUsageLog.filter(x => x && x.chapter === o.chapterNumber && x.scene && x.scene !== (s && s.id)).forEach(x => { if (!byScene[x.scene]) { byScene[x.scene] = new Set(); sceneIds.push(x.scene); } (x.ids || []).forEach(i => byScene[x.scene].add(i)); });
      if (sceneIds.length >= 2) {
        const a = byScene[sceneIds[sceneIds.length - 1]], b = byScene[sceneIds[sceneIds.length - 2]], items = (st.componentLibrary.items || []);
        restIds = Array.from(a).filter(id => b.has(id)).filter(id => { const c = items.find(x => x && x.id === id); return c && c.type !== 'rule' && c.pinned !== true && c.alwaysOn !== true; });
      }
    }
    const r = componentsPromptBlock(st, s, { adultScene: !!(st.mature && typeof sceneIsAdult === 'function' && sceneIsAdult(st, s)), extraText: o.chapterGoal, budgetFactor: cont ? 0.5 : 1, restIds });
    if (r.used.length) { if (!Array.isArray(st.componentUsageLog)) st.componentUsageLog = []; st.componentUsageLog.push({ at: Date.now(), chapter: o.chapterNumber || 0, scene: s && s.id || '', ids: r.used }); if (st.componentUsageLog.length > 120) st.componentUsageLog.splice(0, st.componentUsageLog.length - 120); }
    return r.block;
  } catch (_) { return ''; }
}

/* ---- V14.9.0: chạy hàng chờ nhập (tiếp tục được; lỗi từng mục không làm hỏng mục khác). deps: { fetchPage(url)->{ok,html,status,error}, translate(comp)->Promise, sleep(ms), onProgress(i,n,item) }.
   Trạng thái: PENDING → DONE | SKIPPED (trùng) | NEEDS_SOURCE (trang không công khai đủ chỉ thị / bị chặn) | FAILED (lỗi tạm, chạy lại được). 429 dừng cả lượt (không dồn dập). ---- */
async function componentQueueRun(lib, deps, opts) {
  const stats = { done: 0, skipped: 0, needSource: 0, failed: 0, stoppedByRateLimit: false }; opts = opts || {};
  const todo = lib.queue.filter(x => x.status === 'PENDING' || x.status === 'FAILED'); let i = 0;
  for (const x of todo) {
    i++; if (deps.onProgress) deps.onProgress(i, todo.length, x); x.attempts = (x.attempts || 0) + 1;
    try {
      const p = parseRedQuillUrl(x.url); if (!p.ok) { x.status = 'NEEDS_SOURCE'; x.error = p.reason; stats.needSource++; continue; }
      const r = await deps.fetchPage(p.url);
      if (!r || !r.ok) { x.error = (r && r.error) || 'Không đọc được trang'; if (r && r.status === 429) { x.status = 'FAILED'; stats.failed++; stats.stoppedByRateLimit = true; break; } x.status = 'NEEDS_SOURCE'; stats.needSource++; continue; }
      const ex = extractRedQuillComponent(r.html, p.url);
      if (!ex.complete) { x.status = 'NEEDS_SOURCE'; x.error = ex.message; stats.needSource++; continue; }
      const c = normalizeComponent({ name: ex.found.name || x.name, type: ex.found.type || x.type || 'rule', source: 'redquill', sourceId: p.sourceId, sourceUrl: p.url, author: ex.found.author || x.author, description: ex.found.description, originalContent: ex.found.instructions, tags: ex.found.tags && ex.found.tags.length ? ex.found.tags : x.tags, attribution: (ex.found.author || x.author) ? 'Tác giả: ' + (ex.found.author || x.author) + ' — ' + p.url : p.url }, opts.now);
      if (componentFindDuplicate(lib, c)) { x.status = 'SKIPPED'; x.error = 'Đã có trong thư viện'; stats.skipped++; continue; }
      await deps.translate(c);
      const ad = componentLibraryAdd(lib, c, { via: 'discover', now: opts.now });
      if (ad.action === 'added') { x.status = 'DONE'; x.error = ''; x.componentId = ad.item.id; stats.done++; } else if (ad.action === 'duplicate') { x.status = 'SKIPPED'; x.error = 'Đã có trong thư viện'; stats.skipped++; } else { x.status = 'FAILED'; x.error = ad.reason || ad.action; stats.failed++; }
    } catch (e) { x.status = 'FAILED'; x.error = String(e && e.message || e).slice(0, 200); stats.failed++; }
    finally { if (deps.persist) deps.persist(); }
    if (deps.sleep) await deps.sleep(opts.delayMs == null ? 1200 : opts.delayMs);
  }
  return stats;
}

/* ===== V14.9.1: xuất tập con / Markdown, nhập hàng loạt từ văn bản dán, đề xuất Component theo từ khóa (AI soạn gốc — KHÔNG lấy từ RedQuill) ===== */
function componentExportSubset(lib, ids, now) {
  const set = new Set(Array.isArray(ids) ? ids : []);
  return componentLibraryExport({ items: (lib && lib.items || []).filter(c => c && set.has(c.id)) }, now);
}
const _CMP_VALID_VI = { PENDING: 'chưa kiểm tra', PASSED: 'đạt kiểm tra', APPROVED: 'người dùng đã duyệt', NEEDS_REVIEW: 'cần kiểm tra', BLOCKED: 'bị chặn an toàn' };
/* mode: 'both' (mặc định) | 'vi' (chỉ bản tiếng Việt dùng được) | 'original' */
function componentsToMarkdown(items, opts) {
  const mode = (opts && opts.mode) || 'both', list = (items || []).filter(Boolean);
  const out = ['# Thư viện Components — Xưởng Truyện', '', 'Số mục: ' + list.length + '. Không chứa API key.', ''];
  list.forEach(c => {
    out.push('## ' + c.name, '', '- Loại: ' + c.type, '- Trạng thái: ' + (_CMP_VALID_VI[c.validationStatus] || c.validationStatus) + (c.enabled ? ' · đang bật' : ' · đang tắt'), '- Nguồn: ' + c.source + (c.sourceUrl ? ' (' + c.sourceUrl + ')' : ''));
    if (c.attribution) out.push('- Ghi nguồn: ' + c.attribution);
    if ((c.tags || []).length) out.push('- Tags: ' + c.tags.join(', '));
    out.push('');
    if (mode !== 'original') out.push('### Bản tiếng Việt', '', String(c.translatedContent || '(chưa có bản dịch)'), '');
    if (mode !== 'vi') out.push('### Bản gốc' + (c.originalLanguage === 'vi' ? ' (tiếng Việt, do AI soạn)' : ' (tiếng Anh)'), '', String(c.originalContent || ''), '');
  });
  return out.join('\n').trim() + '\n';
}
/* Nhập hàng loạt từ văn bản dán. Hỗ trợ: (a) JSON file thư viện của app → {kind:'library'}; (b) JSON mảng/đối tượng {items:[…]}; (c) văn bản, các mục cách nhau bằng dòng '---' / '===' ;
   mỗi mục: dòng đầu = tên (có thể '# Tên' hoặc 'Tên: …'), các dòng 'Loại:/Type:', 'Tags:', 'Tác giả:/Author:' ngay sau đó (tuỳ chọn), phần còn lại = chỉ thị gốc. Không tự viết phần thiếu: mục thiếu tên/chỉ thị vào errors. */
function parseComponentBulkText(text, opts) {
  const o = opts || {}, def = componentNormType(o.defaultType) || 'rule', res = { kind: 'items', items: [], errors: [] }, src = String(text || '').trim();
  if (!src) { res.errors.push({ index: 0, reason: 'Chưa dán nội dung' }); return res; }
  const push = (raw, i) => {
    const name = String(raw.name || '').replace(/\s+/g, ' ').trim(), instr = String(raw.instructions || '').replace(/\r\n/g, '\n').trim();
    if (!name) return res.errors.push({ index: i, reason: 'Thiếu tên' }); if (!instr) return res.errors.push({ index: i, name, reason: 'Thiếu chỉ thị gốc' });
    if (res.items.length >= 200) return res.errors.push({ index: i, name, reason: 'Vượt 200 mục mỗi lần' });
    res.items.push({ name: name.slice(0, COMPONENT_NAME_MAX), type: componentNormType(raw.type) || def, tags: Array.isArray(raw.tags) ? raw.tags.map(String) : String(raw.tags || '').split(/[,;]/).map(x => x.trim()).filter(Boolean), author: String(raw.author || '').slice(0, 80), instructions: instr.slice(0, COMPONENT_CONTENT_MAX), translated: String(raw.translated || '').slice(0, COMPONENT_CONTENT_MAX) });
  };
  if (/^[\[{]/.test(src)) {
    let j; try { j = JSON.parse(src); } catch (_) { res.errors.push({ index: 0, reason: 'JSON không hợp lệ' }); return res; }
    if (j && j.format === 'xuongtruyen.components' && Array.isArray(j.items)) { res.kind = 'library'; res.data = j; return res; }
    const arr = Array.isArray(j) ? j : (j && Array.isArray(j.items) ? j.items : null);
    if (!arr) { res.errors.push({ index: 0, reason: 'JSON phải là mảng hoặc {items:[…]}' }); return res; }
    arr.forEach((x, i) => { if (x && typeof x === 'object') push({ name: x.name || x.title, type: x.type, tags: x.tags, author: x.author, instructions: x.instructions || x.originalContent || x.content || x.prompt, translated: x.translatedContent || x.vi }, i + 1); else res.errors.push({ index: i + 1, reason: 'Mục không phải đối tượng' }); });
    return res;
  }
  src.replace(/\r\n/g, '\n').split(/\n\s*(?:-{3,}|={3,}|\*{3,})\s*\n/).map(b => b.trim()).filter(Boolean).forEach((blk, i) => {
    const lines = blk.split('\n'); let k = 0; while (k < lines.length && !lines[k].trim()) k++;
    const name = lines[k++].replace(/^\s*#+\s*/, '').replace(/^\s*(?:tên|name)\s*[:：]\s*/i, '').trim(), meta = {};
    while (k < lines.length) { const m = /^\s*(loại|loai|type|tags?|thẻ|tác giả|tac gia|author)\s*[:：]\s*(.*)$/i.exec(lines[k]); if (!m) break; const key = m[1].toLowerCase(); meta[/^(loại|loai|type)$/.test(key) ? 'type' : /^(tags?|thẻ)$/.test(key) ? 'tags' : 'author'] = m[2].trim(); k++; }
    push({ name, type: meta.type, tags: meta.tags, author: meta.author, instructions: lines.slice(k).join('\n') }, i + 1);
  });
  return res;
}

/* ---- Đề xuất theo từ khóa: AI SOẠN chỉ thị gốc bằng tiếng Việt (không sao chép nền tảng nào, không bắt chước tác phẩm có tên). Kết quả luôn PENDING + tắt: người dùng đọc và duyệt mới bật. ---- */
function componentSuggestKeywordCheck(keywords) {
  const k = String(keywords || '').trim(); if (k.length < 2) return { ok: false, reason: 'Hãy nhập ít nhất một từ khoá' };
  if (k.length > 400) return { ok: false, reason: 'Từ khoá quá dài (tối đa 400 ký tự)' };
  const scan = componentSafetyScan(k); if (scan.blocked) return { ok: false, reason: 'Từ khoá gắn người chưa thành niên với nội dung tình dục — không hỗ trợ.' };
  return { ok: true, keywords: k };
}
function buildComponentSuggestPrompt(o) {
  o = o || {}; const n = Math.max(1, Math.min(10, Math.floor(Number(o.count) || 5))), types = (Array.isArray(o.types) ? o.types : []).map(componentNormType).filter(Boolean), tl = types.length ? types : COMPONENT_TYPES.filter(t => t !== 'bundle');
  const exist = (o.existingNames || []).slice(0, 60).map(x => String(x).slice(0, 60)).join('; ');
  return ['Bạn là biên tập viên kỹ thuật viết truyện. Hãy SOẠN MỚI ' + n + ' "Component" (chỉ thị hỗ trợ cho AI khi viết truyện) bằng TIẾNG VIỆT theo từ khoá của người dùng. Chỉ trả MỘT mảng JSON, không markdown, không giải thích.',
    'Schema mỗi phần tử: {"name":"tên ngắn","type":"' + tl.join('|') + '","tags":["3-6 thẻ chữ thường"],"triggerTags":["1-4 thẻ/từ báo hiệu cảnh nên dùng"],"content":"chỉ thị 40-160 từ"}',
    'TỪ KHOÁ: ' + String(o.keywords || '').slice(0, 400),
    o.storyContext ? 'BỐI CẢNH TRUYỆN (chỉ để chọn hướng phù hợp, không chép lại): ' + String(o.storyContext).slice(0, 600) : '',
    'QUY TẮC: (1) viết ORIGINAL, không sao chép văn bản của nền tảng/tác phẩm nào, không dùng tên tác phẩm hay nhân vật có bản quyền; (2) mỗi "content" là chỉ thị dùng được ngay (rõ hành vi cần làm/tránh; rule dùng "phải/không được"); (3) mỗi mục khác nhau, đa dạng hướng khai thác; (4) tuyệt đối không chỉ thị đổi Canon, tuổi, quan hệ, sự kiện đã xảy ra; (5) ' + (o.adult ? 'được phép nội dung người lớn, nhưng MỌI nhân vật trong cảnh tình dục đều là người trưởng thành (từ 18 tuổi) và các bên đồng thuận, tôn trọng ranh giới; không có người chưa thành niên' : 'KHÔNG đưa nội dung tình dục') + '.',
    exist ? 'Đã có trong thư viện (đừng trùng tên/ý): ' + exist : ''].filter(Boolean).join('\n\n');
}
function parseComponentSuggestions(text, opts) {
  const o = opts || {}, res = { ok: false, items: [], rejected: [], error: '' }, s = String(text || '');
  let j = null; const a = s.indexOf('['), b = s.lastIndexOf(']');
  if (a >= 0 && b > a) { try { j = JSON.parse(s.slice(a, b + 1)); } catch (_) { j = null; } }
  if (!j) { const x = s.indexOf('{'), y = s.lastIndexOf('}'); if (x >= 0 && y > x) { try { const q = JSON.parse(s.slice(x, y + 1)); j = Array.isArray(q.items) ? q.items : null; } catch (_) { j = null; } } }
  if (!Array.isArray(j)) { res.error = 'AI không trả danh sách JSON hợp lệ'; return res; }
  const max = Math.max(1, Math.min(10, Math.floor(Number(o.count) || 10))), seen = new Set((o.existingNames || []).map(x => String(x).trim().toLowerCase())), allowed = (Array.isArray(o.types) ? o.types : []).map(componentNormType).filter(Boolean);
  j.forEach((x, i) => {
    if (!x || typeof x !== 'object') return res.rejected.push({ index: i + 1, reason: 'không phải đối tượng' });
    const name = String(x.name || '').replace(/\s+/g, ' ').trim().slice(0, COMPONENT_NAME_MAX), content = String(x.content || x.instructions || '').trim().slice(0, COMPONENT_CONTENT_MAX);
    if (!name) return res.rejected.push({ index: i + 1, reason: 'thiếu tên' }); if (content.length < 20) return res.rejected.push({ index: i + 1, name, reason: 'nội dung quá ngắn/thiếu' });
    if (seen.has(name.toLowerCase())) return res.rejected.push({ index: i + 1, name, reason: 'trùng tên' });
    if (res.items.length >= max) return res.rejected.push({ index: i + 1, name, reason: 'vượt số lượng yêu cầu' });
    const scan = componentSafetyScan(name + '\n' + content); if (scan.blocked) return res.rejected.push({ index: i + 1, name, reason: 'bị chặn an toàn: ' + scan.flags.map(f => f.note).join('; ') });
    let type = componentNormType(x.type) || (allowed[0] || 'rule'); if (allowed.length && allowed.indexOf(type) < 0) type = allowed[0];
    seen.add(name.toLowerCase());
    res.items.push({ name, type, tags: (Array.isArray(x.tags) ? x.tags : String(x.tags || '').split(/[,;]/)).map(t => String(t).trim().toLowerCase()).filter(Boolean).slice(0, 8), triggerTags: (Array.isArray(x.triggerTags) ? x.triggerTags : String(x.triggerTags || '').split(/[,;]/)).map(t => String(t).trim().toLowerCase()).filter(Boolean).slice(0, 6), content, needsReview: scan.needsReview });
  });
  res.ok = res.items.length > 0; if (!res.ok) res.error = 'Không có đề xuất nào dùng được' + (res.rejected.length ? ' (' + res.rejected.length + ' mục bị loại)' : '');
  return res;
}
function componentFromSuggestion(sg, keywords, now) {
  return { name: sg.name, type: sg.type, source: 'ai_suggested', originalLanguage: 'vi', originalContent: sg.content, translatedContent: sg.content, aiTranslation: sg.content, translationStatus: 'NONE', validationStatus: 'PENDING',
    tags: sg.tags, triggerTags: sg.triggerTags, description: ('Đề xuất theo từ khoá: ' + String(keywords || '')).slice(0, 300), author: '',
    attribution: 'AI đề xuất theo từ khoá — nội dung do AI soạn trong Xưởng Truyện, chưa duyệt', licenseInfo: 'Do AI soạn cho bạn (không lấy từ RedQuill hay nguồn ngoài). Bạn tự chịu trách nhiệm khi dùng.', importedAt: Number(now) || Date.now() };
}

/* ===== V14.9.2: Gợi ý chương sau THEO NHÓM (SPICE / PLOT / TENSION) — điều kiện SPICE do CODE tính (thang giai đoạn có sẵn), kiểm tra bằng code, không chỉ bằng prompt.
   Gợi ý chỉ là THAM KHẢO hiển thị dưới ô gợi ý; không ghi Canon/Memory. SPICE chỉ khi: chế độ 18+ bật, nhân vật đã trưởng thành, đã có tiếp xúc thân mật trong các chương gần đây, và không vượt giai đoạn hiện tại. ===== */
const HINT_GROUPS = ['SPICE', 'PLOT', 'TENSION'];
const HINT_STAGE_LABEL = { 2: 'đã có tiếp xúc thân mật, còn ngập ngừng', 3: 'gắn bó rõ', 4: 'thân mật tự nhiên, chủ động' };
function spiceHintEligibility(st, chapterNumber, priorChapters) {
  if (!st || !st.mature) return { adult: false, eligible: [], reason: 'chế độ 18+ đang tắt' };
  const under = new Set(underageNames(st).map(normalizeName)), roster = Array.isArray(st.characters) ? st.characters : [];
  const ladder = submissionLadder(st, Number(chapterNumber) || ((st.chapters || []).length + 1), priorChapters);
  const eligible = [];
  /* V14.9.5: mặc định BỎ cổng giai đoạn/tiếp xúc (spiceAlways !== false). Vẫn loại: dưới 18, đã chết, nhân vật chính. Tắt công tắc để trở về cổng cũ. */
  if (!st || st.spiceAlways !== false) {
    const mainKey = normalizeName(st && st.mainCharProfile && st.mainCharProfile.name), seenK = new Set();
    const cand = ladder.map(x => ({ name: x.name, stage: x.stage, encounters: x.encounters })).concat(roster.filter(r => r && r.name).map(r => ({ name: r.name, stage: 1, encounters: 0 })));
    cand.forEach(x => {
      const key = normalizeName(x.name); if (!key || seenK.has(key) || key === mainKey || under.has(key)) return; seenK.add(key);
      const c = roster.find(r => r && normalizeName(r.name) === key) || {};
      if (c.dead || /^(nam|male|man|boy)$/i.test(String(c.gender || '').trim())) return;
      eligible.push({ name: x.name, stage: Math.max(1, Math.min(4, Number(x.stage) || 1)), encounters: Number(x.encounters) || 0 });
    });
    return { adult: true, always: true, eligible: eligible.slice(0, 8), reason: eligible.length ? '' : 'chưa có nhân vật nữ trưởng thành nào trong hồ sơ' };
  }
  ladder.forEach(x => {
    const key = normalizeName(x.name), c = roster.find(r => r && normalizeName(r.name) === key) || {};
    if (under.has(key) || c.dead || /\b(nam|male|man|boy)\b/i.test(String(c.gender || '')) || /^nam$/i.test(String(c.gender || '').trim())) return;
    if (x.encounters >= 1 && x.stage >= 2) eligible.push({ name: x.name, stage: Math.min(4, x.stage), encounters: x.encounters });
  });
  return { adult: true, eligible, reason: eligible.length ? '' : 'chưa có nhân vật nào đã có tiếp xúc thân mật trong các chương gần đây' };
}
function buildHintOptionsPrompt(o) {
  o = o || {}; const el = o.eligibility || { adult: false, eligible: [] }, spice = !!(el.adult && el.eligible.length), fresh = (o.freshAxes || []).slice(0, 8).join('; '), used = (o.usedAxes || []).slice(0, 8).join('; ');
  const lines = [
    'Bạn là biên tập viên kế hoạch truyện dài kỳ. Dựa vào CHƯƠNG ' + o.chapterNumber + ' vừa xong, đề xuất 4–5 hướng GỢI Ý cho CHƯƠNG ' + (Number(o.chapterNumber) + 1) + ', mỗi hướng gắn NHÓM. Chỉ trả MỘT JSON object, không markdown.',
    'Schema: {"options":[{"groups":["SPICE|PLOT|TENSION (1–2 nhóm)"],"title":"ngắn","characters":["tên nhân vật có thật"],"level":0,"newElement":"yếu tố MỚI của hướng này","text":"' + (el.always ? '100–180 từ: nêu cảnh, địa điểm, diễn biến chính và hệ quả' : '40–90 từ') + ', nối trực tiếp điểm kết chương"}]}',
    'NHÓM: PLOT = đẩy cốt truyện/thread; TENSION = áp lực, xung đột, đe dọa, công việc, thời hạn; SPICE = khai thác yếu tố 18+. Mỗi hướng nên nêu địa điểm dự kiến; nếu các chương gần đây chỉ ở một loại nơi thì ít nhất MỘT hướng diễn ra NGOÀI môi trường đó. Có thể kết hợp (vd ["SPICE","PLOT"]).',
    el.always
      ? 'QUY TẮC: ưu tiên nhân vật/thread hiện có (được gợi ý tối đa 1 nhân vật phụ mới nếu cần, ghi tên và vai trò), không mâu thuẫn canon; mỗi hướng khác nhau rõ rệt; text bám sát điểm kết chương dưới đây. PLOT/TENSION phải SẮC và có giá phải trả: trả thù, phản đòn, thủ đoạn, bẫy, kẻ địch mạnh lên, mất mát hoặc lộ điểm yếu; không viết hướng an toàn, nhạt, kết thúc êm.'
      : 'QUY TẮC: dùng nhân vật/thread hiện có, không tạo nhân vật quan trọng mới, không mâu thuẫn canon, không nhảy bước tâm lý; mỗi hướng khác nhau rõ rệt; text bám sát điểm kết chương dưới đây.',
    o.endingTail ? 'ĐIỂM KẾT CHƯƠNG (nguồn chuẩn):\n' + String(o.endingTail).slice(-1800) : '', o.summary ? 'TÓM TẮT CHƯƠNG:\n' + String(o.summary).slice(0, 1400) : '', o.status ? 'TÌNH TRẠNG HIỆN TẠI (rút gọn):\n' + String(o.status).slice(0, 1200) : '',
    o.threads ? 'THREAD/FORESHADOWING ĐANG MỞ:\n' + String(o.threads).slice(0, 700) : ''
  ];
  if (spice) {
    lines.push((el.always ? 'SPICE LUÔN ĐƯỢC PHÉP (công tắc bật, không xét giai đoạn) — nhân vật được phép: ' : 'ĐIỀU KIỆN SPICE ĐÃ ĐỦ (do hệ thống xác định) — nhân vật được phép: ') + el.eligible.map(x => x.name + ' (giai đoạn ' + x.stage + ': ' + (HINT_STAGE_LABEL[x.stage] || '') + ')').join('; ') + '.',
      'BẮT BUỘC: (a) có ÍT NHẤT 1 hướng thuộc SPICE, và KHÔNG được chỉ toàn PLOT/TENSION; (b) ưu tiên ÍT NHẤT 1 hướng KẾT HỢP SPICE với PLOT hoặc TENSION (vd vừa xử lý áp lực công việc vừa chơi một nhiệm vụ/luật chơi mà nhân vật đã chấp nhận); (c) hướng SPICE phải ghi characters ⊂ danh sách được phép, "level" = ' + (el.always ? 'mức muốn khai thác (SỐ 1–4, 1 nhẹ → 4 nặng nhất, KHÔNG bị giới hạn bởi giai đoạn)' : 'giai đoạn muốn khai thác (SỐ, KHÔNG vượt giai đoạn của nhân vật đó; không đẩy nhanh)') + ', và "newElement" là yếu tố MỚI (thử thách/địa điểm/luật lệ/mức độ công khai tăng dần)' + (fresh ? '; ưu tiên kiểu chưa dùng: ' + fresh : '') + (used ? '; tránh lặp kiểu đã dùng: ' + used : '') + '; (d) mọi nhân vật trong hướng SPICE đều là người trưởng thành và đồng thuận; lời từ chối/kháng cự của nhân vật được tôn trọng trong mạch truyện, không dùng ép buộc, uy hiếp hay bí mật làm đòn bẩy.');
  } else lines.push('ĐIỀU KIỆN SPICE CHƯA ĐỦ (' + (el.reason || 'không rõ') + '): CHỈ dùng nhóm PLOT và TENSION, KHÔNG đề xuất nội dung tình dục. Để level = 0.');
  if (o.retryReason) lines.push('LẦN TRƯỚC BỊ TỪ CHỐI VÌ: ' + String(o.retryReason).slice(0, 400) + ' — hãy sửa đúng các điểm này.');
  return lines.filter(Boolean).join('\n\n');
}
function validateHintOptions(text, ctx) {
  ctx = ctx || {}; const el = ctx.eligibility || { adult: false, eligible: [] }, spiceRequired = !!(el.adult && el.eligible.length);
  const out = { ok: false, options: [], issues: [], spiceRequired, spiceCount: 0, comboCount: 0, needRetry: true, error: '' };
  const s = String(text || ''); let j = null; const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a >= 0 && b > a) { try { j = JSON.parse(s.slice(a, b + 1)); } catch (_) { j = null; } }
  if (!j) { const x = s.indexOf('['), y = s.lastIndexOf(']'); if (x >= 0 && y > x) { try { j = { options: JSON.parse(s.slice(x, y + 1)) }; } catch (_) { j = null; } } }
  const arr = j && Array.isArray(j.options) ? j.options : null;
  if (!arr) { out.error = 'AI không trả danh sách gợi ý hợp lệ'; return out; }
  const eligMap = new Map(el.eligible.map(x => [normalizeName(x.name), x])), rosterNames = new Set((ctx.rosterNames || []).map(normalizeName)), seen = new Set();
  arr.forEach((x, i) => {
    if (!x || typeof x !== 'object') return out.issues.push('#' + (i + 1) + ': không phải đối tượng');
    const groups = Array.from(new Set((Array.isArray(x.groups) ? x.groups : [x.group || x.groups]).map(g => String(g || '').toUpperCase().trim()).filter(g => HINT_GROUPS.indexOf(g) >= 0))).slice(0, 2);
    const text = String(x.text || '').replace(/\s+/g, ' ').trim().slice(0, 900), title = String(x.title || '').replace(/\s+/g, ' ').trim().slice(0, 100);
    if (!groups.length) return out.issues.push('#' + (i + 1) + ' bị loại: thiếu nhóm hợp lệ'); if (text.length < 20) return out.issues.push('#' + (i + 1) + ' bị loại: nội dung quá ngắn');
    const scan = componentSafetyScan(title + '\n' + text); if (scan.blocked) return out.issues.push('#' + (i + 1) + ' bị loại: ' + scan.flags.map(f => f.note).join('; '));
    let chars = (Array.isArray(x.characters) ? x.characters : []).map(c => String(c || '').trim()).filter(Boolean);
    const level = Math.max(0, Math.floor(Number(x.level) || 0)), newEl = String(x.newElement || '').replace(/\s+/g, ' ').trim().slice(0, 160);
    if (groups.indexOf('SPICE') >= 0) {
      if (!spiceRequired) return out.issues.push('#' + (i + 1) + ' (SPICE) bị loại: điều kiện SPICE chưa đủ (' + (el.reason || '') + ')');
      chars = chars.filter(c => eligMap.has(normalizeName(c)));
      if (!chars.length) return out.issues.push('#' + (i + 1) + ' (SPICE) bị loại: không gắn nhân vật đủ điều kiện');
      const cap = Math.max.apply(null, chars.map(c => eligMap.get(normalizeName(c)).stage));
      if (!el.always && level > cap) return out.issues.push('#' + (i + 1) + ' (SPICE) bị loại: level ' + level + ' vượt giai đoạn cho phép (' + cap + ') — không đẩy nhanh');
      if (newEl.length < 3) return out.issues.push('#' + (i + 1) + ' (SPICE) bị loại: thiếu yếu tố mới');
    } else if (rosterNames.size) chars = chars.filter(c => rosterNames.has(normalizeName(c)));
    const key = normalizeName(text).slice(0, 80); if (seen.has(key)) return out.issues.push('#' + (i + 1) + ' bị loại: trùng ý'); seen.add(key);
    if (out.options.length >= 6) return out.issues.push('#' + (i + 1) + ' bị loại: vượt 6 hướng');
    out.options.push({ id: 'ho_' + (i + 1), groups, title, characters: chars.slice(0, 4), level: groups.indexOf('SPICE') >= 0 ? Math.min(4, level) : 0, newElement: newEl, text, needsReview: scan.needsReview });
  });
  out.spiceCount = out.options.filter(o => o.groups.indexOf('SPICE') >= 0).length;
  out.comboCount = out.options.filter(o => o.groups.indexOf('SPICE') >= 0 && o.groups.some(g => g !== 'SPICE')).length;
  if (!out.options.length) { out.error = 'Không có hướng nào dùng được'; return out; }
  if (spiceRequired && out.spiceCount < 1) { out.error = 'Điều kiện SPICE đã đủ nhưng chưa có hướng SPICE hợp lệ'; return out; }
  if (spiceRequired && out.comboCount < 1) out.issues.push('Chưa có hướng kết hợp SPICE với PLOT/TENSION (cảnh báo, không chặn)');
  out.ok = true; out.needRetry = false; return out;
}
/* Gói kết quả lưu vào state.nextHintOptions (nằm ngoài Canon/Memory). */
function packHintOptions(v, chapterNumber, eligibility, now) {
  return { chapter: Number(chapterNumber) || 0, targetChapter: (Number(chapterNumber) || 0) + 1, at: Number(now) || Date.now(), items: v.options, spiceRequired: !!v.spiceRequired, eligible: (eligibility && eligibility.eligible || []).map(x => x.name), issues: v.issues.slice(0, 8) };
}
/* Gợi ý cũ (đã dùng cho chương vừa viết) KHÔNG được gắn lại thành gợi ý chương sau: dùng khi gợi ý mới trống/trùng gợi ý đã dùng. */
function staleHintDecision(usedHint, currentHint, newHint) {
  const norm = x => normalizeName(String(x || '')), used = norm(usedHint), cur = norm(currentHint), nw = String(newHint == null ? '' : newHint).trim();
  if (nw && norm(nw) !== used) return { action: 'set', text: nw };
  if (!cur) return { action: 'keep', text: '' };
  if (used && cur === used) return { action: 'clear', text: '', reason: nw ? 'gợi ý mới trùng gợi ý đã dùng cho chương vừa viết' : 'không tạo được gợi ý mới; gợi ý cũ đã dùng cho chương vừa viết' };
  return { action: 'keep', text: '' };   // người dùng đã tự đổi gợi ý khác — không đụng
}

/* ===== V14.9.3: BIẾN THỂ CẢNH NÓNG — phá công thức lặp (trì hoãn → cao trào → chăm sóc sau), thoại cao trào "văn", thiếu bất ngờ thể xác, không gian quá sạch, thế một chiều.
   Hàm THUẦN, không ghi state: mọi lựa chọn suy ra từ dữ liệu chương (số chương nóng trước đó, chương hiện tại) nên worker và client cho kết quả giống nhau. Chỉ áp dụng khi chế độ 18+ bật.
   Mọi người trong cảnh đều là người trưởng thành và đồng thuận; khối này chỉ đổi CÁCH VIẾT (hình thức, nhịp, chi tiết, thế quyền lực), không đổi điều kiện đồng thuận hay giới hạn nào. ===== */
const HOT_SCENE_SHAPES = [
  'CẮT ĐỘT NGỘT: không có phần sau cảnh; kết ngay trên một hành động/âm thanh/ý nghĩ dở dang, hậu quả để scene sau cho thấy.',
  'KẾT BẰNG HẬU QUẢ THỰC TẾ LỘN XỘN: cơ thể mỏi/run/dính/đau nhức, đồ đạc xô lệch, và ai đó phải lo chuyện thực (giờ giấc, xe, người sắp tới) — không âu yếm, không hỏi han.',
  'BỊ PHÁ NGANG: điện thoại, tiếng gõ cửa, người thứ ba hoặc sự cố cắt ngang; cả hai phải thu dọn nhanh, cảnh kết giữa chừng sự vội vã.',
  'KẾT BẰNG MỘT CÂU HOẶC HÀNH ĐỘNG LẠNH: thế quyền lực đổi hoặc chưa ngã ngũ, không an ủi, không lời khen.',
  'KẾT BẰNG IM LẶNG GƯỢNG GẠO: mỗi người một việc, không ai nhắc chuyện vừa xảy ra; chỉ một chi tiết nhỏ cho thấy điều gì đã đổi.',
  'ĐI TIẾP NGAY sang việc khác (hành lang, thang máy, bàn họp) khi cơ thể còn dấu vết; không dừng lại nhìn lại.'
];
const HOT_SURPRISES = [
  'một cơn chuột rút/tê chân/mỏi cơ làm hỏng tư thế đang giữ', 'một vật rơi, đổ, vỡ hoặc kêu to ngoài kế hoạch', 'một âm thanh từ bên ngoài (bước chân, thang máy, cửa, điện thoại) khiến cả hai khựng lại',
  'cơ thể phản ứng ngoài ý muốn của chính người đó (sặc, cười phá, run không kiểm soát được, bụng sôi, trượt tay)', 'bề mặt/đồ vật không hợp tác (sàn trơn, ghế kêu, dây/khóa kẹt, quần áo vướng)',
  'một dấu vết hoặc mùi đột ngột (mồ hôi, rượu, thuốc lá, mùi ẩm, nước) làm đổi cảm giác', 'một lỗi tính toán thể xác (quá sâu, quá mạnh, quá nhanh, đổi tư thế sai) buộc phải dừng và xử lý', 'một giới hạn của cơ thể bị chạm tới sớm hơn dự tính'
];
const HOT_GRIT = [
  'nơi chốn KHÔNG sạch sẽ lung linh: bụi, nhớt, ẩm mốc, mùi thuốc lá cũ, sơn bong, nền xi măng, ga giường nhàu', 'không gian chật/tạm bợ: cầu thang thoát hiểm, kho, gầm bàn, ghế xe, nhà vệ sinh công cộng — tả đúng độ bẩn, nóng, ngột của nó',
  'mùi và nhiệt của chỗ đó (điều hòa hỏng, mồ hôi, xăng dầu, đồ ăn thừa) đè lên cơ thể và làm cảnh thô hơn', 'đồ vật thật của chỗ đó chen vào cảnh (hồ sơ, giấy ăn, vỏ chai, dây điện, thùng đồ) thay vì nội thất đẹp'
];
const HOT_DIALOGUE_RULE = 'THOẠI Ở CAO TRÀO phải VỠ và đời: câu cụt, thở hụt, nói dở rồi bỏ, lặp một từ, chửi thề/gọi tên bật ra, không đủ chủ-vị, không có câu tròn trịa kiểu văn viết, không giải thích cảm xúc bằng lời; lời thoại tả hơi thở và cơ thể chứ không tả triết lý.';
const AFTERCARE_RITUAL_RES = [/lau (?:người|mình|sạch|cho)/i, /khăn (?:ấm|ướt)/i, /nước ấm/i, /(?:ôm|kéo) (?:cô|nàng|em|chị)[^.]{0,20}vào (?:lòng|ngực)/i, /vuốt (?:tóc|lưng|má)/i, /(?:đau không|có sao không|em ổn chứ|cô ổn chứ)/i, /đắp chăn|ngủ thiếp|chìm vào giấc/i, /thì thầm[^.]{0,40}(?:ngoan|giỏi|tuyệt)/i];
function aftercareRitualScore(text) {
  const t = String(text || ''), tail = t.slice(Math.floor(t.length * 0.72));
  return AFTERCARE_RITUAL_RES.filter(r => r.test(tail)).length;
}
/* V14.9.4: ĐA DẠNG BỐI CẢNH — đếm loại nơi của vài chương gần nhất; nếu toàn một loại (vd văn phòng) thì yêu cầu ít nhất một cảnh ngoài đó + gợi ý nơi đã khai báo nhưng lâu chưa dùng. Hàm thuần. */
const WORKPLACE_RE = /công ty|văn phòng|phòng họp|phòng làm việc|phòng giám đốc|tòa nhà|thang máy|sảnh|tầng \d+|cơ quan|phòng kho|khu kỹ thuật|phòng nhân sự/gi;
const OUTSIDE_RE = /nhà riêng|nhà cô|nhà anh|nhà hắn|căn hộ|khách sạn|công viên|quán|nhà hàng|bar\b|bãi đỗ|bãi xe|trong xe|trên xe|sân bay|bãi biển|biển|chung cư|con phố|đường phố|bệnh viện|resort|biệt thự|chợ|ban công|hồ bơi|ký túc|sân thượng|bến|núi|rừng|ngoại ô|quê|chuyến công tác/gi;
function settingVarietyBlock(st, opts) {
  const o = opts || {}, prior = ((st && st.chapters) || []).filter(c => c && c.text), n = Math.max(2, Math.min(5, Number(o.window) || 3));
  if (prior.length < 2) return '';
  const recent = prior.slice(-n), cnt = (t, re) => (String(t).match(re) || []).length;
  const stale = recent.every(c => { const w = cnt(c.text, WORKPLACE_RE), x = cnt(c.text, OUTSIDE_RE); return w >= 3 && w > x * 2; });
  const recentText = recent.map(c => c.text).join('\n').toLowerCase();
  const unused = ((st && st.locations) || []).filter(l => l && l.name && l.status !== 'closed' && !recentText.includes(String(l.name).toLowerCase()) && !new RegExp(WORKPLACE_RE.source, 'i').test(String(l.name))).slice(0, 4).map(l => l.name);
  if (!stale && !unused.length) return '';
  const lines = ['ĐA DẠNG BỐI CẢNH:'];
  if (stale) lines.push('- ' + recent.length + ' chương gần nhất diễn ra gần như hoàn toàn trong môi trường công việc (công ty/văn phòng). Chương này PHẢI có ít nhất MỘT cảnh ngoài đó (nhà riêng, khách sạn, quán, xe, công viên, nơi công tác…) hợp bối cảnh truyện, có 1–2 câu cầu nối di chuyển/thời gian. Địa điểm mới không phải là tuyến truyện mới.');
  if (unused.length) lines.push('- Địa điểm đã có trong truyện nhưng lâu chưa dùng, có thể quay lại nếu hợp: ' + unused.join(', ') + '.');
  return lines.join('\n');
}
function eroticVarietyBlock(st, opts) {
  if (!st || !st.mature) return '';
  const o = opts || {}, prior = (st.chapters || []).filter(c => c && c.text), hot = prior.filter(c => textHasNsfwKeyword(c.text)), hotCount = hot.length;
  const chNo = Number(o.chapterNumber) || (prior.length + 1), every = Math.max(3, Math.min(12, Math.floor(Number(st.dominantSlipEvery) || 5)));
  const last = hot[hot.length - 1], ritual = last ? aftercareRitualScore(last.text) : 0;
  const pick = (arr, k) => arr[((k % arr.length) + arr.length) % arr.length];
  const shape = pick(HOT_SCENE_SHAPES, chNo), s1 = pick(HOT_SURPRISES, hotCount * 2 + chNo), s2 = pick(HOT_SURPRISES, hotCount * 2 + chNo + 3), grit = pick(HOT_GRIT, hotCount + 2 * chNo);
  const forced = Number(st.dominantSlipChapter) || 0, slip = forced ? forced === chNo : (st.dominantSlipMode !== 'off' && hotCount >= 1 && chNo % every === 0);
  const lines = ['BIẾN THỂ CẢNH NÓNG (phá công thức lặp; vẫn là người trưởng thành, đồng thuận, giữ đúng hồ sơ/canon):',
    '- KHÔNG theo công thức "trì hoãn có kiểm soát → cao trào → ôm/lau người/hỏi han/ngủ". Phần sau cảnh (nếu có) tối đa vài câu và KHÔNG phải nghi thức chăm sóc.' + (ritual >= 2 ? ' Cảnh nóng gần nhất đã kết bằng nghi thức chăm sóc sau (lau người/ôm/hỏi han…) → TUYỆT ĐỐI không lặp lại kiểu kết đó.' : ''),
    '- HÌNH THỨC KẾT CẢNH LẦN NÀY: ' + shape,
    '- MỤC ĐÍCH CẢNH: không bắt mọi cảnh nóng phục vụ cùng một chức năng và cũng không bắt cảnh nào phải tạo bước ngoặt: có thể chỉ là ham muốn, thân mật, trêu đùa, xây không khí hay hệ quả đời thường; do Outline/tính cách quyết định.',
    '- ' + HOT_DIALOGUE_RULE,
    '- GỢI Ý CHI TIẾT THỂ XÁC (tùy chọn, chỉ dùng nếu hợp cảnh, đừng liệt kê): ' + s1 + '; hoặc ' + s2 + '. Chỉ dùng khi tự nhiên.',
    '- KHÔNG GIAN: ' + grit + '. Không dùng căn phòng sạch đẹp mặc định.',
    '- NẾU truyện đã thiết lập chênh lệch quyền lực giữa hai người: đừng vẽ một bên hoàn hảo/một bên thụ động; mỗi người vẫn có chủ kiến và hành động riêng, thể hiện đồng thuận qua hành vi. Nếu không có chênh lệch như vậy thì bỏ qua dòng này.'];
  if (slip) lines.push('- CHƯƠNG NÀY — MỘT LẦN MẤT KIỂM SOÁT: ở MỘT cảnh nóng, người nắm quyền phá chính luật của mình (mất kiên nhẫn, thô bạo hơn dự tính, thốt ra điều không định nói, run tay), người kia THẤY và nắm được một mảnh thế chủ động nhỏ; cả hai vẫn đồng thuận và có thể dừng. Có hệ quả sau đó: hắn gượng lấy lại thế nhưng không như trước. Chỉ MỘT lần, không lặp ở các cảnh khác.');
  return lines.join('\n');
}

/* ======================================================================
   V14.11.2 — PLOT INTELLIGENCE (lõi dùng chung Client + Worker)
   Plot Index tự động (chia lô, coverage, resume, chống trùng, nguồn gốc), Author Control (AUTO/CONFIRMED/LOCKED
   kiểm tra ở TẦNG GHI), Context Retrieval + Adaptive Budget + Context Package, Plot Evolution có bằng chứng.
   Không cần database/vector DB ngoài; mọi dữ liệu nằm trong state.plotContext (additive, truyện cũ không có thì bỏ qua).
   ====================================================================== */
const PLOT_SCHEMA_VERSION = 1;
const PLOT_TYPES = ['mainPlot', 'mainArcs', 'subplots', 'relationshipPlots', 'characterPlots', 'events', 'mysteries', 'foreshadowing', 'locations', 'organizations', 'worldRules', 'conflicts', 'endingPlan'];
const PLOT_TYPE_LABEL = { mainPlot: 'Cốt truyện chính', mainArcs: 'Arc chính', subplots: 'Tuyến phụ', relationshipPlots: 'Tuyến quan hệ', characterPlots: 'Tuyến nhân vật', events: 'Sự kiện', mysteries: 'Bí mật/bí ẩn', foreshadowing: 'Foreshadowing', locations: 'Địa điểm', organizations: 'Tổ chức/thế lực', worldRules: 'Luật thế giới', conflicts: 'Xung đột', endingPlan: 'Kế hoạch kết thúc' };
const PLOT_STATUS_LABEL = { AUTO: 'AI quản lý', CONFIRMED: 'Đã xác nhận', LOCKED: 'Đã khóa' };
const PLOT_BIBLE_FIELDS = [['mainPlot', 'CỐT TRUYỆN'], ['genre', 'THỂ LOẠI'], ['worldSetting', 'THẾ GIỚI'], ['worldRules', 'QUY TẮC THẾ GIỚI'], ['antagonist', 'QUY TẮC KHÁC/PHẢN DIỆN'], ['worldDescription', 'MIÊU TẢ THẾ GIỚI'], ['conspiracyBible', 'ÂM MƯU'], ['cultivationSystem', 'HỆ THỐNG TU LUYỆN'], ['realmLadder', 'THANG CẢNH GIỚI'], ['pronounRules', 'XƯNG HÔ'], ['plotBibleExtra', 'GHI CHÚ CỐT TRUYỆN']];
const PLOT_STOP = new Set(['va', 'la', 'cua', 'cho', 'cac', 'nhung', 'mot', 'nay', 'kia', 'khi', 'duoc', 'trong', 'voi', 'den', 'tu', 'ma', 'thi', 'se', 'da', 'dang', 'nhu', 'vi', 'nen', 'cung', 'rat', 'het', 'lai', 'roi', 'the', 'ra', 'vao', 'len', 'xuong', 'co', 'khong', 'bi', 'nguoi', 'ho', 'han', 'nang', 'anh', 'chi', 'em']);

function plotHash(s) { // 2 hàm FNV-1a 32-bit ghép lại (~52 bit) — không dùng crypto để chạy được cả trình duyệt lẫn worker
  s = String(s == null ? '' : s); let a = 0x811c9dc5, b = 0x01000193 ^ s.length;
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); a ^= c; a = Math.imul(a, 0x01000193) >>> 0; b = Math.imul(b ^ c, 0x85ebca6b) >>> 0; b ^= b >>> 13; }
  return a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0').slice(0, 5);
}
function plotNow() { return new Date().toISOString(); }
function plotTok(s) { return Math.ceil(String(s || '').length / 3.2); }
function plotNorm(s) { return normalizeName(String(s || '')); }
function plotWords(s) { return plotNorm(s).split(/[^a-z0-9]+/).filter(w => w.length >= 3 && !PLOT_STOP.has(w)); }

/* ---------- Khởi tạo / migration (additive) ---------- */
function plotEnsure(st) {
  if (!st) return null;
  if (!st.plotContext || typeof st.plotContext !== 'object') st.plotContext = {};
  const pc = st.plotContext;
  if (!pc.schemaVersion) pc.schemaVersion = PLOT_SCHEMA_VERSION;
  pc.source = pc.source || { storyBibleId: '', sourceVersion: 0, contentHash: '' };
  pc.indexing = pc.indexing || { status: 'none', progress: 0, lastIndexedAt: '', chunks: [], coverage: {}, errors: [] };
  pc.index = pc.index || {};
  for (const t of PLOT_TYPES) if (!Array.isArray(pc.index[t])) pc.index[t] = [];
  pc.graph = pc.graph || {}; pc.graph.characterStates = pc.graph.characterStates || {}; pc.graph.relationshipStates = pc.graph.relationshipStates || {};
  pc.evolution = pc.evolution || {}; pc.evolution.applied = pc.evolution.applied || {}; pc.evolution.review = Array.isArray(pc.evolution.review) ? pc.evolution.review : [];
  pc.blocked = Array.isArray(pc.blocked) ? pc.blocked : [];
  pc.conflicts = Array.isArray(pc.conflicts) ? pc.conflicts : [];
  pc.history = Array.isArray(pc.history) ? pc.history : [];
  pc.contextLog = Array.isArray(pc.contextLog) ? pc.contextLog : [];
  pc.retrieval = pc.retrieval || { enabled: true, methods: ['structured', 'keyword', 'semantic', 'relationship'] };
  pc.contextPolicy = pc.contextPolicy || { canonPriority: 'highest', outlinePriority: 'high', preserveSource: true, allowAutoUpdate: true };
  if (!Number.isFinite(pc.version)) pc.version = 1;
  return pc;
}
function plotHasIndex(st) { const pc = st && st.plotContext; return !!(pc && pc.index && PLOT_TYPES.some(t => (pc.index[t] || []).length)); }
function plotAllItems(pc) { const out = []; for (const t of PLOT_TYPES) for (const it of (pc.index[t] || [])) out.push(it); return out; }
function plotFindItem(pc, id) { for (const t of PLOT_TYPES) { const f = (pc.index[t] || []).find(x => x.id === id); if (f) return f; } return null; }
function plotBump(pc) { pc.version = (pc.version || 1) + 1; }
function plotLog(pc, rec) { pc.history.push(Object.assign({ at: plotNow() }, rec)); if (pc.history.length > 400) pc.history.splice(0, pc.history.length - 400); }

/* ---------- Nguồn Story Bible + chia lô (phủ TOÀN BỘ văn bản, không bỏ phần giữa) ---------- */
function plotBibleSources(st) {
  const docs = [];
  for (const [f, label] of PLOT_BIBLE_FIELDS) { const v = String((st && st[f]) || '').trim(); if (v) docs.push({ field: f, label, text: v }); }
  const p = st && st.mainCharProfile;
  if (p && p.name) { const t = Object.entries(p).filter(([k, v]) => v && typeof v !== 'object').map(([k, v]) => k + ': ' + v).join('; '); if (t) docs.push({ field: 'mainCharProfile', label: 'NHÂN VẬT CHÍNH', text: t }); }
  const chars = ((st && st.characters) || []).filter(c => c && c.name).map(c => '- ' + c.name + (c.role ? ' (' + c.role + ')' : '') + (c.personality ? ': ' + String(c.personality).slice(0, 220) : '') + (c.goals ? ' | mục tiêu: ' + String(c.goals).slice(0, 160) : '') + (c.secret ? ' | bí mật: ' + String(c.secret).slice(0, 200) : '')).join('\n');
  if (chars) docs.push({ field: 'characters', label: 'DANH SÁCH NHÂN VẬT', text: chars });
  return docs;
}
function plotSourceHash(docs) { return plotHash(docs.map(d => d.field + '\u0001' + d.text).join('\u0002')); }
function plotSplitText(text, maxChars) { // trả [{start,end}] phủ liên tục toàn văn bản
  const out = []; const n = text.length; let i = 0; maxChars = Math.max(500, maxChars | 0);
  while (i < n) {
    let end = Math.min(n, i + maxChars);
    if (end < n) {
      const win = text.slice(i, end), cut = Math.max(win.lastIndexOf('\n\n'), win.lastIndexOf('\n'), win.lastIndexOf('. '), win.lastIndexOf('; '));
      if (cut > maxChars * 0.4) end = i + cut + (win[cut] === '.' || win[cut] === ';' ? 2 : 1);
    }
    out.push({ start: i, end }); i = end;
  }
  return out;
}
function plotPlanChunks(st, opts) {
  const pc = plotEnsure(st), o = opts || {}, maxChars = o.maxChars || 5000, docs = plotBibleSources(st);
  const old = new Map((pc.indexing.chunks || []).map(c => [c.id, c])), next = [];
  for (const d of docs) for (const r of plotSplitText(d.text, maxChars)) {
    const body = d.text.slice(r.start, r.end), hash = plotHash(d.field + body), id = 'ck_' + d.field + '_' + r.start + '_' + hash.slice(0, 6), prev = old.get(id);
    next.push(prev && prev.hash === hash ? prev : { id, field: d.field, label: d.label, start: r.start, end: r.end, chars: body.length, hash, status: 'pending', attempts: 0, error: '', confidence: 0 });
  }
  pc.indexing.chunks = next; pc.source.contentHash = plotSourceHash(docs);
  plotRefreshCoverage(pc);
  return next;
}
function plotRefreshCoverage(pc) {
  const ch = pc.indexing.chunks || [], sum = k => ch.filter(c => c.status === k).reduce((a, c) => a + c.chars, 0), total = ch.reduce((a, c) => a + c.chars, 0);
  const cov = { chunksTotal: ch.length, chunksDone: ch.filter(c => c.status === 'done').length, chunksError: ch.filter(c => c.status === 'error').length, chunksPending: ch.filter(c => c.status === 'pending').length, charsTotal: total, charsDone: sum('done'), charsError: sum('error'), charsPending: sum('pending'), lowConfidence: ch.filter(c => c.status === 'done' && c.confidence < 0.5).map(c => c.id) };
  pc.indexing.coverage = cov; pc.indexing.progress = total ? Math.round(100 * cov.charsDone / total) : 0;
  const s = !ch.length ? 'none' : cov.chunksDone === ch.length ? 'completed' : cov.chunksDone > 0 ? 'partial' : cov.chunksError ? 'error' : 'pending';
  if (pc.indexing.status !== 'running') pc.indexing.status = s;
  return cov;
}
function plotCoverageReport(st) {
  const pc = plotEnsure(st), cov = plotRefreshCoverage(pc), docs = plotBibleSources(st), stale = plotSourceHash(docs) !== pc.source.contentHash;
  return Object.assign({}, cov, { status: pc.indexing.status, progress: pc.indexing.progress, stale, errors: (pc.indexing.chunks || []).filter(c => c.status === 'error').map(c => ({ id: c.id, label: c.label, error: c.error })), needsReindex: stale || cov.chunksDone < cov.chunksTotal });
}

/* ---------- Prompt đọc một lô + parse an toàn ---------- */
function plotParseJson(raw) {
  let t = String(raw || '').replace(/^\uFEFF/, '').replace(/```(?:json)?/gi, '').trim(); if (!t) return null;
  try { const v = JSON.parse(t); if (v && typeof v === 'object') return v; } catch (_) { }
  const i = t.indexOf('{'), j = t.lastIndexOf('}'); if (i >= 0 && j > i) { try { const v = JSON.parse(t.slice(i, j + 1)); if (v && typeof v === 'object') return v; } catch (_) { } }
  return null;
}
function plotBatchPrompt(st, chunk, docText) {
  const pc = plotEnsure(st), known = plotAllItems(pc).slice(0, 80).map(x => x.type + ':' + x.name).join('; ');
  return ['Bạn là biên tập viên lập CHỈ MỤC cốt truyện cho tiểu thuyết dài. Đọc ĐOẠN Story Bible bên dưới (mục "' + chunk.label + '", ký tự ' + chunk.start + '–' + chunk.end + ') và trích CHỈ những gì được viết rõ trong đoạn đó. Không bịa, không suy diễn quá mức; điều gì chỉ là suy luận thì đặt "inferred": true và confidence thấp hơn.',
    'Trả về DUY NHẤT một JSON, các khóa (bỏ khóa nếu đoạn không có): mainPlot[], mainArcs[], subplots[], relationshipPlots[], characterPlots[], events[], mysteries[], foreshadowing[], locations[], organizations[], worldRules[], conflicts[], endingPlan[].',
    'Mỗi phần tử: {"name":"tên ngắn ổn định","summary":"mô tả","quote":"trích NGUYÊN VĂN một cụm ≤120 ký tự từ đoạn làm bằng chứng","confidence":0..1,"inferred":false, ...}. Trường thêm: arc{goal,conflict,characters[],startEvent,endEvent,transition,chapterRange:[từ,đến]}, subplot/relationship{participants[],state,link}, mystery{knownBy[],unknownTo[],revealCondition,clues[],revealed:false}, event{participants[],location,time,chapter}, foreshadowing{plantedChapter,expectedPayoff,status}, worldRule{scope}, conflict{kind,parties[]}.',
    'Dùng ĐÚNG tên đã có nếu đối tượng đã tồn tại (để không tạo trùng): ' + (known || '(chưa có)'),
    '=== ĐOẠN STORY BIBLE ===', docText.slice(chunk.start, chunk.end)].join('\n');
}
function plotItemId(type, name, extra) { return type + '_' + plotHash(plotNorm(name) + (extra || '')); }
function plotMkItem(type, raw, meta) {
  const name = String(raw.name || raw.title || '').trim().slice(0, 140); if (!name) return null;
  const now = plotNow(), it = { id: raw.id || plotItemId(type, name, type === 'events' ? String(raw.chapter || '') : ''), type, name, summary: String(raw.summary || raw.description || '').slice(0, 1200), status: 'AUTO', locked: false, confirmed: false, confidence: Math.max(0, Math.min(1, Number(raw.confidence) || 0.6)), createdAt: now, updatedAt: now, version: 1, history: [] };
  for (const k of ['goal', 'conflict', 'startEvent', 'endEvent', 'transition', 'state', 'link', 'revealCondition', 'location', 'time', 'kind', 'scope', 'expectedPayoff', 'plantedChapter', 'chapter', 'arcState']) if (raw[k] != null && raw[k] !== '') it[k] = typeof raw[k] === 'object' ? raw[k] : (isNaN(Number(raw[k])) || !/chapter|plantedChapter/i.test(k) ? String(raw[k]).slice(0, 500) : Number(raw[k]));
  for (const k of ['characters', 'participants', 'knownBy', 'unknownTo', 'clues', 'parties', 'chapterRange', 'links']) if (Array.isArray(raw[k])) it[k] = raw[k].slice(0, 30).map(x => typeof x === 'number' ? x : String(x).slice(0, 120));
  if (type === 'mysteries') it.revealed = !!raw.revealed;
  if (type === 'foreshadowing') it.threadStatus = ['open', 'resolving', 'resolved', 'changed'].includes(raw.status) ? raw.status : 'open';
  if (type === 'mainArcs' || type === 'subplots') it.threadStatus = ['not_started', 'active', 'paused', 'waiting', 'done', 'changed'].includes(raw.threadStatus) ? raw.threadStatus : 'not_started';
  it.source = Object.assign({ sourceType: raw.inferred ? 'ai_inferred' : 'ai_extracted', sourceId: '', sourceVersion: 0, sourceLocation: null, chapterId: null }, meta || {});
  return it;
}
function plotSetStatus(it) { it.status = it.locked ? 'LOCKED' : it.confirmed ? 'CONFIRMED' : 'AUTO'; return it; }

/* ---------- TẦNG GHI duy nhất: mọi thay đổi của AI đều đi qua đây (kiểm tra LOCKED/CONFIRMED) ---------- */
const PLOT_PROTECTED_KEYS = ['name', 'summary', 'goal', 'conflict', 'startEvent', 'endEvent', 'transition', 'state', 'link', 'revealCondition', 'location', 'time', 'kind', 'scope', 'expectedPayoff', 'threadStatus', 'revealed', 'arcState'];
function plotWriteItem(pc, incoming, actor, ctx) {
  // actor: 'author' (tác giả) | 'ai' (indexing/evolution). Trả {action:'created'|'merged'|'unchanged'|'blocked_locked'|'conflict', item}
  const type = incoming.type; if (!pc.index[type]) pc.index[type] = [];
  const list = pc.index[type]; let ex = list.find(x => x.id === incoming.id);
  if (!ex) { const nn = plotNorm(incoming.name); ex = list.find(x => plotNorm(x.name) === nn); }
  if (!ex) { list.push(plotSetStatus(incoming)); plotBump(pc); plotLog(pc, { op: 'create', id: incoming.id, actor, type }); return { action: 'created', item: incoming }; }
  const isAuthor = actor === 'author';
  const diff = PLOT_PROTECTED_KEYS.filter(k => incoming[k] != null && incoming[k] !== '' && JSON.stringify(incoming[k]) !== JSON.stringify(ex[k]));
  const arrDiff = ['characters', 'participants', 'knownBy', 'unknownTo', 'clues', 'parties', 'chapterRange', 'links'].filter(k => Array.isArray(incoming[k]) && JSON.stringify(incoming[k]) !== JSON.stringify(ex[k] || []));
  if (!diff.length && !arrDiff.length) return { action: 'unchanged', item: ex };
  if (!isAuthor && ex.locked) { pc.blocked.push({ at: plotNow(), id: ex.id, type, name: ex.name, reason: 'locked', proposed: plotPick(incoming, diff.concat(arrDiff)), by: (ctx && ctx.by) || 'ai' }); if (pc.blocked.length > 200) pc.blocked.shift(); plotLog(pc, { op: 'blocked_locked', id: ex.id, actor }); return { action: 'blocked_locked', item: ex }; }
  if (!isAuthor && ex.confirmed) { // CONFIRMED: chỉ bổ sung trường còn TRỐNG; đổi nội dung đã có => đề xuất xung đột chờ tác giả
    const conflicting = diff.filter(k => ex[k] != null && ex[k] !== ''), fillable = diff.filter(k => !conflicting.includes(k));
    if (fillable.length) { plotSnapshotItem(ex, actor); for (const k of fillable) ex[k] = incoming[k]; ex.updatedAt = plotNow(); ex.version++; plotBump(pc); }
    if (conflicting.length) { pc.conflicts.push({ id: 'cf_' + plotHash(ex.id + JSON.stringify(plotPick(incoming, conflicting))), at: plotNow(), itemId: ex.id, name: ex.name, fields: conflicting, proposed: plotPick(incoming, conflicting), current: plotPick(ex, conflicting), evidence: incoming.source || null, status: 'pending' }); return { action: 'conflict', item: ex }; }
    return { action: fillable.length ? 'merged' : 'unchanged', item: ex };
  }
  plotSnapshotItem(ex, actor);
  for (const k of diff) ex[k] = incoming[k];
  for (const k of arrDiff) ex[k] = Array.from(new Set((ex[k] || []).concat(incoming[k])));
  if (!isAuthor) { ex.confidence = Math.max(ex.confidence || 0, incoming.confidence || 0); ex.source = Object.assign({}, ex.source, incoming.source); }
  ex.updatedAt = plotNow(); ex.version++; plotBump(pc); plotLog(pc, { op: 'merge', id: ex.id, actor, fields: diff.concat(arrDiff) });
  return { action: 'merged', item: ex };
}
function plotPick(o, keys) { const r = {}; for (const k of keys) r[k] = o[k]; return r; }
function plotSnapshotItem(it, actor) { it.history = it.history || []; const snap = {}; for (const k of Object.keys(it)) if (k !== 'history') snap[k] = it[k]; it.history.push({ v: it.version, at: plotNow(), actor, snapshot: JSON.parse(JSON.stringify(snap)) }); if (it.history.length > 12) it.history.shift(); }

/* ---------- Thao tác của tác giả: sửa / xác nhận / khóa / mở khóa / khôi phục ---------- */
function plotAuthorEdit(st, id, patch) {
  const pc = plotEnsure(st), it = plotFindItem(pc, id); if (!it) return { ok: false, reason: 'not_found' };
  plotSnapshotItem(it, 'author'); for (const k of Object.keys(patch || {})) if (k !== 'id' && k !== 'type' && k !== 'history' && k !== 'locked' && k !== 'status') it[k] = patch[k];
  it.source = Object.assign({}, it.source, { sourceType: 'author' }); it.confirmed = true; plotSetStatus(it); it.updatedAt = plotNow(); it.version++; plotBump(pc); plotLog(pc, { op: 'author_edit', id, actor: 'author' }); return { ok: true, item: it };
}
function plotSetLock(st, id, locked) { const pc = plotEnsure(st), it = plotFindItem(pc, id); if (!it) return { ok: false, reason: 'not_found' }; it.locked = !!locked; if (locked) it.confirmed = true; plotSetStatus(it); it.updatedAt = plotNow(); plotBump(pc); plotLog(pc, { op: locked ? 'lock' : 'unlock', id, actor: 'author' }); return { ok: true, item: it }; }
function plotConfirm(st, id, yes) { const pc = plotEnsure(st), it = plotFindItem(pc, id); if (!it) return { ok: false, reason: 'not_found' }; if (it.locked && !yes) return { ok: false, reason: 'locked' }; it.confirmed = yes !== false; plotSetStatus(it); it.updatedAt = plotNow(); plotBump(pc); plotLog(pc, { op: 'confirm', id, actor: 'author' }); return { ok: true, item: it }; }
function plotRestoreVersion(st, id, version) { const pc = plotEnsure(st), it = plotFindItem(pc, id); if (!it) return { ok: false, reason: 'not_found' }; const h = (it.history || []).slice().reverse().find(x => x.v === version); if (!h) return { ok: false, reason: 'no_version' }; const keep = it.history; plotSnapshotItem(it, 'author'); const cur = it.version; for (const k of Object.keys(h.snapshot)) if (k !== 'locked' && k !== 'status') it[k] = JSON.parse(JSON.stringify(h.snapshot[k])); it.history = keep.concat(it.history.slice(keep.length)); it.version = cur + 1; plotSetStatus(it); it.updatedAt = plotNow(); plotBump(pc); plotLog(pc, { op: 'restore', id, version, actor: 'author' }); return { ok: true, item: it }; }
function plotResolveConflict(st, cid, accept) { const pc = plotEnsure(st), cf = pc.conflicts.find(c => c.id === cid); if (!cf) return { ok: false, reason: 'not_found' }; const it = plotFindItem(pc, cf.itemId); if (accept) { if (!it) return { ok: false, reason: 'not_found' }; if (it.locked) return { ok: false, reason: 'locked' }; plotSnapshotItem(it, 'author'); Object.assign(it, cf.proposed); it.version++; it.updatedAt = plotNow(); plotBump(pc); } cf.status = accept ? 'accepted' : 'rejected'; return { ok: true }; }
function plotAddItem(st, type, fields) { const pc = plotEnsure(st); if (!pc.index[type]) return { ok: false, reason: 'bad_type' }; const it = plotMkItem(type, fields, { sourceType: 'author' }); if (!it) return { ok: false, reason: 'no_name' }; it.confirmed = true; const r = plotWriteItem(pc, it, 'author'); const x = r.item; x.confirmed = true; plotSetStatus(x); return { ok: true, item: x, action: r.action }; }

/* ---------- Chạy indexing: chia lô, coverage, tiếp tục khi lỗi ---------- */
function plotApplyBatch(st, chunk, parsed, docText) {
  const pc = plotEnsure(st), rep = { created: 0, merged: 0, unchanged: 0, blocked: 0, conflicts: 0, items: 0 };
  const body = docText.slice(chunk.start, chunk.end);
  for (const type of PLOT_TYPES) {
    let arr = parsed[type]; if (type === 'mainPlot' && arr && !Array.isArray(arr)) arr = [arr]; if (!Array.isArray(arr)) continue;
    for (const raw of arr) {
      if (!raw || typeof raw !== 'object') continue;
      let loc = null, conf = Number(raw.confidence); if (!Number.isFinite(conf)) conf = 0.6;
      const q = String(raw.quote || '').trim();
      if (q) { const i = body.indexOf(q); if (i >= 0) { loc = { field: chunk.field, start: chunk.start + i, end: chunk.start + i + q.length }; conf = Math.min(1, conf + 0.1); } else { conf = Math.max(0.1, conf - 0.3); } } else conf = Math.max(0.1, conf - 0.15);
      const it = plotMkItem(type, Object.assign({}, raw, { confidence: conf }), { sourceId: chunk.id, sourceVersion: pc.source.sourceVersion, sourceLocation: loc || { field: chunk.field, start: chunk.start, end: chunk.end } });
      if (!it) continue; rep.items++;
      const r = plotWriteItem(pc, it, 'ai', { by: 'indexing' });
      if (r.action === 'created') rep.created++; else if (r.action === 'merged') rep.merged++; else if (r.action === 'blocked_locked') rep.blocked++; else if (r.action === 'conflict') rep.conflicts++; else rep.unchanged++;
    }
  }
  return rep;
}
async function plotRunIndexing(st, callFn, opts) {
  // callFn(prompt) -> Promise<string>. opts: {maxChars, maxAttempts, stopOnError, onProgress(pc), shouldCancel()}
  const o = opts || {}, pc = plotEnsure(st), maxAttempts = o.maxAttempts || 2;
  const docs = plotBibleSources(st), docMap = new Map(docs.map(d => [d.field, d.text]));
  plotPlanChunks(st, { maxChars: o.maxChars }); pc.indexing.status = 'running'; pc.indexing.errors = [];
  const todo = pc.indexing.chunks.filter(c => c.status !== 'done'); const totals = { created: 0, merged: 0, blocked: 0, conflicts: 0, ranChunks: 0, failedChunks: 0 };
  for (const ck of todo) {
    if (o.shouldCancel && o.shouldCancel()) break;
    let ok = false;
    while (!ok && ck.attempts < maxAttempts * 1000) { // attempts tích lũy qua nhiều lần chạy; vòng này tối đa maxAttempts lượt
      ck.attempts++; let tries = (ck._try = (ck._try || 0) + 1);
      try {
        const raw = await callFn(plotBatchPrompt(st, ck, docMap.get(ck.field) || ''), ck); const parsed = plotParseJson(raw);
        if (!parsed) throw new Error('Model trả về không phải JSON hợp lệ');
        const rep = plotApplyBatch(st, ck, parsed, docMap.get(ck.field) || '');
        ck.status = 'done'; ck.error = ''; ck.confidence = rep.items ? 0.8 : 0.5; ck.itemsFound = rep.items; ck.indexedAt = plotNow(); ok = true; totals.ranChunks++; totals.created += rep.created; totals.merged += rep.merged; totals.blocked += rep.blocked; totals.conflicts += rep.conflicts;
      } catch (e) {
        ck.error = String((e && e.message) || e).slice(0, 300);
        if (tries >= maxAttempts) { ck.status = 'error'; ck._try = 0; totals.failedChunks++; pc.indexing.errors.push({ chunk: ck.id, error: ck.error, at: plotNow() }); break; }
      }
    }
    ck._try = 0; plotRefreshCoverage(pc); if (o.onProgress) { try { o.onProgress(pc); } catch (_) { } }
    if (!ok && o.stopOnError) break;
  }
  pc.indexing.status = 'idle'; const cov = plotRefreshCoverage(pc);
  if (cov.chunksDone === cov.chunksTotal && cov.chunksTotal > 0) { pc.indexing.lastIndexedAt = plotNow(); pc.source.sourceVersion = (pc.source.sourceVersion || 0) + 1; }
  plotBump(pc); return Object.assign({ status: pc.indexing.status, coverage: cov }, totals);
}

/* ---------- Context Retrieval: structured + keyword + semantic(cục bộ) + relationship + historical ---------- */
const PLOT_MODEL_WINDOWS = [[/gemini/i, 1000000], [/claude/i, 200000], [/gpt-4\.1|gpt-5/i, 400000], [/gpt-4o|gpt-4-turbo|o1|o3/i, 128000], [/deepseek/i, 64000], [/qwen/i, 128000], [/llama-3\.[123]|llama-4/i, 128000], [/mistral|mixtral/i, 32000], [/grok/i, 128000]];
function plotSetting(st, k, legacy) { const pc = st && st.plotContext; const v = pc && pc.settings && pc.settings[k]; return v != null && v !== '' ? v : (st && st[legacy]); }
function plotModelWindow(st) { const m = Number(plotSetting(st, 'modelWindow', 'modelContextWindow')); if (Number.isFinite(m) && m >= 4000) return m; const name = String((st && st.model) || ''); for (const [re, w] of PLOT_MODEL_WINDOWS) if (re.test(name)) return w; return null; }
function plotBudgetTokens(st) {
  const manual = Number(plotSetting(st, 'budgetTokens', 'plotContextBudgetTokens')); if (Number.isFinite(manual) && manual >= 500) return { tokens: Math.floor(manual), mode: 'manual', window: plotModelWindow(st) };
  const w = plotModelWindow(st); if (!w) return { tokens: 3500, mode: 'default', window: null };
  const outTok = Math.max(2000, Math.ceil((Number(st && st.targetWords) || 2500) * 2.2)), sysTok = 4500, room = Math.max(0, w - outTok - sysTok);
  return { tokens: Math.max(1500, Math.min(12000, Math.floor(room * 0.12))), mode: 'auto', window: w };
}
function plotTrigrams(s) { const t = ' ' + plotNorm(s).replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ') + ' ', m = new Map(); for (let i = 0; i + 3 <= t.length; i++) { const g = t.slice(i, i + 3); m.set(g, (m.get(g) || 0) + 1); } return m; }
function plotCosine(a, b) { let d = 0, na = 0, nb = 0; for (const [, v] of a) na += v * v; for (const [, v] of b) nb += v * v; const sm = a.size < b.size ? a : b, lg = sm === a ? b : a; for (const [k, v] of sm) { const w = lg.get(k); if (w) d += v * w; } return na && nb ? d / Math.sqrt(na * nb) : 0; }
function plotItemText(it) { return [it.name, it.summary, it.goal, it.conflict, it.state, it.location, (it.participants || it.characters || []).join(' '), it.expectedPayoff].filter(Boolean).join(' '); }
function plotItemPeople(it) { return (it.participants || it.characters || it.parties || []).map(plotNorm); }
function plotItemChapter(it) { const c = Number(it.chapter || (it.source && it.source.chapterNumber) || it.plantedChapter); return Number.isFinite(c) && c > 0 ? c : 0; }

function plotLineFor(it, compressed) {
  const lab = PLOT_TYPE_LABEL[it.type] || it.type, st = it.locked ? '[KHÓA]' : it.confirmed ? '[ĐÃ XÁC NHẬN]' : '';
  const body = it.summary || '';
  const extra = [it.goal && 'mục tiêu: ' + it.goal, it.conflict && 'xung đột: ' + it.conflict, it.state && 'trạng thái: ' + it.state, it.location && 'ở: ' + it.location, (it.participants || it.characters || []).length && 'liên quan: ' + (it.participants || it.characters).join(', '), it.threadStatus && 'tình trạng: ' + it.threadStatus, it.chapter && 'chương ' + it.chapter, it.expectedPayoff && 'dự kiến: ' + it.expectedPayoff].filter(Boolean).join('; ');
  if (compressed) return '- [' + it.id + '] ' + lab + ' ' + st + ' ' + it.name + (body ? ': ' + body.slice(0, 140) : '');
  return '- [' + it.id + '] ' + lab + ' ' + st + ' ' + it.name + (body ? ': ' + body : '') + (extra ? ' (' + extra + ')' : '');
}
function plotStateLine(kind, key, s) {
  const parts = [];
  if (kind === 'char') { for (const [k, l] of [['location', 'ở'], ['condition', 'tình trạng'], ['goals', 'mục tiêu'], ['psych', 'tâm lý']]) if (s[k]) parts.push(l + ': ' + s[k]); if ((s.knowledge || []).length) parts.push('biết: ' + s.knowledge.slice(-4).join('; ')); if ((s.assets || []).length) parts.push('có: ' + s.assets.slice(-4).join(', ')); return '- [cs:' + key + '] TRẠNG THÁI HIỆN TẠI ' + key + (s.locked ? ' [KHÓA]' : '') + ': ' + parts.join(' | ') + (s.lastChapter ? ' (cập nhật tới ch.' + s.lastChapter + ')' : ''); }
  for (const [k, l] of [['trust', 'tin tưởng'], ['closeness', 'thân thiết'], ['hostility', 'đối địch'], ['debt', 'nợ ân tình'], ['summary', 'tóm tắt']]) if (s[k]) parts.push(l + ': ' + s[k]);
  if ((s.sharedSecrets || []).length) parts.push('bí mật chung: ' + s.sharedSecrets.join('; '));
  return '- [rs:' + key + '] QUAN HỆ HIỆN TẠI ' + key + (s.locked ? ' [KHÓA]' : '') + ': ' + parts.join(' | ') + (s.lastChapter ? ' (ch.' + s.lastChapter + ')' : '');
}

function plotRetrieve(st, opts) {
  const pc = plotEnsure(st), o = opts || {}, n = Number(o.chapterNumber) || ((st.chapters || []).length + 1);
  const bud = o.budgetTokens ? { tokens: o.budgetTokens, mode: 'manual', window: plotModelWindow(st) } : plotBudgetTokens(st);
  const pov = plotNorm(o.povName || (st.mainCharProfile && st.mainCharProfile.name) || '');
  const query = String(o.queryText || ''), qNorm = plotNorm(query), qWords = new Set(plotWords(query)), qGrams = plotTrigrams(query);
  const methodsOn = new Set((pc.retrieval && pc.retrieval.methods) || ['structured', 'keyword', 'semantic', 'relationship']);
  if (pc.retrieval && pc.retrieval.enabled === false) return plotEmptyPackage(st, n, bud, 'retrieval_disabled');
  const names = new Set(); (o.characters || []).map(plotNorm).filter(Boolean).forEach(x => names.add(x)); if (pov) names.add(pov);
  for (const c of (st.characters || [])) if (c && c.name && qNorm.includes(plotNorm(c.name))) names.add(plotNorm(c.name));
  for (const k of Object.keys(pc.graph.characterStates)) if (qNorm.includes(plotNorm(k))) names.add(plotNorm(k));
  for (const it of pc.index.characterPlots) if (qNorm.includes(plotNorm(it.name))) names.add(plotNorm(it.name));
  const locHits = pc.index.locations.filter(l => qNorm.includes(plotNorm(l.name))).map(l => l.id);
  const arcs = pc.index.mainArcs;
  const curArc = arcs.find(a => Array.isArray(a.chapterRange) && a.chapterRange.length === 2 && n >= Number(a.chapterRange[0]) && n <= Number(a.chapterRange[1])) || arcs.find(a => a.threadStatus === 'active') || arcs.find(a => a.threadStatus === 'not_started') || null;
  const cand = new Map();
  const hit = (it, method, w, reasonTxt) => { let c = cand.get(it.id); if (!c) { c = { item: it, score: 0, methods: new Set(), reasons: [] }; cand.set(it.id, c); } if (!c.methods.has(method)) { c.methods.add(method); c.score += w; } if (reasonTxt && c.reasons.length < 4) c.reasons.push(reasonTxt); };
  const all = plotAllItems(pc);
  for (const it of all) {
    const txt = plotItemText(it), nm = plotNorm(it.name), people = plotItemPeople(it);
    if (methodsOn.has('structured')) {
      if (it.type === 'mainPlot') hit(it, 'structured', 10, 'cốt truyện chính');
      if (curArc && it.id === curArc.id) hit(it, 'structured', 9, 'arc hiện tại');
      if (it.type === 'worldRules' && it.locked) hit(it, 'structured', 8, 'luật thế giới đã khóa');
      if (it.type === 'endingPlan' && (it.locked || it.confirmed)) hit(it, 'structured', 3, 'kế hoạch kết thúc đã xác nhận');
      if ((it.type === 'subplots' || it.type === 'mainArcs') && it.threadStatus === 'active') hit(it, 'structured', 4, 'tuyến đang triển khai');
      if (locHits.includes(it.id)) hit(it, 'structured', 5, 'địa điểm được nhắc');
      if (nm && nm.length >= 3 && qNorm.includes(nm)) hit(it, 'structured', 6, 'tên được nhắc trong Outline/gợi ý');
      if (people.some(p => names.has(p))) hit(it, 'structured', 3, 'nhân vật xuất hiện');
    }
    if (methodsOn.has('keyword') && qWords.size) { const w = plotWords(txt); let k = 0; for (const x of w) if (qWords.has(x)) k++; if (k >= 2 || (k === 1 && w.length <= 6)) hit(it, 'keyword', Math.min(5, 1 + k), 'từ khóa trùng (' + k + ')'); }
    if (methodsOn.has('semantic') && query.length > 20) { const s = plotCosine(qGrams, plotTrigrams(txt)); if (s >= 0.32) hit(it, 'semantic', Math.round(s * 8), 'gần nghĩa (' + s.toFixed(2) + ')'); }
    if (methodsOn.has('relationship') && people.some(p => names.has(p)) && ['events', 'mysteries', 'foreshadowing', 'relationshipPlots', 'subplots'].includes(it.type)) hit(it, 'relationship', 3, 'liên quan nhân vật ' + people.filter(p => names.has(p)).slice(0, 2).join('/'));
  }
  for (const it of all) { // lịch sử xa: sự kiện/manh mối cũ chỉ vào nếu đã có tín hiệu liên quan
    const ch = plotItemChapter(it), c = cand.get(it.id);
    if (ch && ch < n && c && ['events', 'foreshadowing', 'mysteries'].includes(it.type)) hit(it, 'historical', 2 + Math.min(2, (n - ch) / 40), 'sự kiện cũ ch.' + ch + ' (cách ' + (n - ch) + ' chương)');
  }
  if (methodsOn.has('relationship')) {
    const ids = new Set([...cand.keys()]);
    for (const it of all) for (const l of (it.links || [])) { if (typeof l !== 'string') continue; if (ids.has(l) && !cand.has(it.id)) hit(it, 'relationship', 2, 'liên kết tới ' + l); if (ids.has(it.id) && !cand.has(l)) { const t = plotFindItem(pc, l); if (t) hit(t, 'relationship', 2, 'liên kết từ ' + it.id); } }
  }
  const excluded = [], mandatory = [], rest = [], constraints = [];
  for (const [id, c] of [...cand]) {
    const it = c.item;
    if (it.type === 'mysteries' && !it.revealed) {
      const knows = pov && (it.knownBy || []).map(plotNorm).includes(pov);
      if (!knows) { excluded.push({ id, type: it.type, name: it.name, reason: 'secret_not_allowed', detail: 'POV không biết bí mật này' }); constraints.push('Có một bí mật chưa được phép lộ (' + it.name + '): KHÔNG để nhân vật góc nhìn biết/nhắc tới, không gợi lộ sớm.'); cand.delete(id); continue; }
    }
    c.pri = (it.type === 'mainPlot' || (it.locked && ['worldRules', 'mainArcs'].includes(it.type))) ? 0 : (c.reasons.some(r => /Outline|arc hiện tại|địa điểm/.test(r))) ? 1 : (it.locked || it.confirmed) ? 2 : c.methods.has('historical') ? 3 : 4;
    (c.pri === 0 ? mandatory : rest).push(c);
  }
  const done = new Set(excluded.map(e => e.id));
  for (const it of all) if (!cand.has(it.id) && !done.has(it.id)) { excluded.push({ id: it.id, type: it.type, name: it.name, reason: it.type === 'mysteries' && !it.revealed ? 'secret_not_allowed' : 'not_relevant' }); if (it.type === 'mysteries' && !it.revealed) constraints.push('Có bí mật chưa lộ (' + it.name + '): không tiết lộ nếu Outline không yêu cầu.'); }
  rest.sort((a, b) => a.pri - b.pri || b.score - a.score);
  const items = [], lines = [], warnings = []; let used = 0;
  const take = (c, mode) => { const l = plotLineFor(c.item, mode === 'compressed'), t = plotTok(l); items.push({ id: c.item.id, type: c.item.type, name: c.item.name, kind: 'index', source: (c.item.source && c.item.source.sourceType) || '', chapter: plotItemChapter(c.item) || null, reasons: c.reasons.slice(), methods: [...c.methods], priority: c.pri, tokens: t, mode: mode || 'full', status: c.item.status, version: c.item.version }); lines.push({ section: c.item.type, text: l }); used += t; };
  for (const c of mandatory) {
    const t = plotTok(plotLineFor(c.item, false));
    if (used + t <= bud.tokens) { take(c, 'full'); continue; }
    const tc = plotTok(plotLineFor(c.item, true));
    if (used + tc <= bud.tokens) { take(c, 'compressed'); warnings.push({ level: 'warn', code: 'mandatory_compressed', id: c.item.id, message: 'Mục bắt buộc bị rút gọn: ' + c.item.name }); continue; }
    take(c, 'compressed'); warnings.push({ level: 'error', code: 'mandatory_over_budget', id: c.item.id, message: 'Dữ liệu bắt buộc "' + c.item.name + '" không vừa ngân sách ngữ cảnh — tăng ngân sách hoặc rút gọn mục.' });
  }
  const graphLines = [];
  for (const [k, s] of Object.entries(pc.graph.characterStates)) if (names.has(plotNorm(k))) graphLines.push({ kind: 'cs', key: k, s });
  for (const [k, s] of Object.entries(pc.graph.relationshipStates)) { const ps = k.split('|').map(plotNorm); if (ps.some(p => names.has(p))) graphLines.push({ kind: 'rs', key: k.replace('|', ' ↔ '), s }); }
  for (const g of graphLines) {
    const l = plotStateLine(g.kind === 'cs' ? 'char' : 'rel', g.key, g.s), t = plotTok(l);
    if (used + t <= bud.tokens) { items.push({ id: (g.kind === 'cs' ? 'cs:' : 'rs:') + g.key, type: g.kind === 'cs' ? 'characterState' : 'relationshipState', name: g.key, kind: 'graph', source: 'plot_evolution', chapter: g.s.lastChapter || null, reasons: ['trạng thái hiện tại của nhân vật/quan hệ xuất hiện trong chương'], methods: ['structured'], priority: 1, tokens: t, mode: 'full', status: g.s.locked ? 'LOCKED' : 'AUTO' }); lines.push({ section: g.kind === 'cs' ? 'characterStates' : 'relationshipStates', text: l }); used += t; }
    else excluded.push({ id: g.key, type: 'state', name: g.key, reason: 'over_budget' });
  }
  for (const c of rest) {
    const t = plotTok(plotLineFor(c.item, false));
    if (used + t <= bud.tokens) { take(c, 'full'); continue; }
    const tc = plotTok(plotLineFor(c.item, true));
    if (used + tc <= bud.tokens) { take(c, 'compressed'); continue; }
    excluded.push({ id: c.item.id, type: c.item.type, name: c.item.name, reason: 'over_budget', priority: c.pri, tokens: t });
    if (c.item.locked || c.item.confirmed) warnings.push({ level: 'warn', code: 'locked_or_confirmed_excluded', id: c.item.id, message: 'Mục ' + (c.item.locked ? 'đã khóa' : 'đã xác nhận') + ' bị loại do hết ngân sách: ' + c.item.name });
  }
  const order = ['mainPlot', 'mainArcs', 'subplots', 'worldRules', 'endingPlan', 'characterStates', 'characterPlots', 'relationshipStates', 'relationshipPlots', 'conflicts', 'organizations', 'locations', 'mysteries', 'foreshadowing', 'events'];
  let rendered = plotRenderBlock(lines, constraints, order, n, curArc);
  // Tiêu đề mục/ràng buộc cũng tốn token: nếu tổng vẫn vượt ngân sách thì bỏ dần mục ưu tiên THẤP NHẤT (không bao giờ bỏ mục bắt buộc), ghi rõ lý do.
  while (plotTok(rendered) > bud.tokens) {
    let k = -1; for (let i = items.length - 1; i >= 0; i--) if (items[i].priority > 0) { if (k < 0 || items[i].priority > items[k].priority) k = i; }
    if (k < 0) break; const it = items.splice(k, 1)[0], li = lines.findIndex(l => l.text.indexOf('[' + it.id + ']') >= 0); if (li >= 0) lines.splice(li, 1);
    excluded.push({ id: it.id, type: it.type, name: it.name, reason: 'over_budget', priority: it.priority, tokens: it.tokens });
    rendered = plotRenderBlock(lines, constraints, order, n, curArc);
  }
  return { schema: 1, chapterNumber: n, arcId: curArc ? curArc.id : null, sourceVersion: pc.source.sourceVersion || 0, plotIndexVersion: pc.version, bibleHash: pc.source.contentHash || '', povName: o.povName || (st.mainCharProfile && st.mainCharProfile.name) || '', methods: [...methodsOn], budget: bud, tokenEstimate: plotTok(rendered), items, excluded, warnings, constraints, text: rendered, hash: plotHash(rendered), status: warnings.some(w => w.level === 'error') ? 'overflow' : 'ok', createdAt: plotNow() };
}
function plotEmptyPackage(st, n, bud, why) { return { schema: 1, chapterNumber: n, arcId: null, sourceVersion: 0, plotIndexVersion: (st.plotContext && st.plotContext.version) || 0, bibleHash: '', methods: [], budget: bud, tokenEstimate: 0, items: [], excluded: [], warnings: [], constraints: [], text: '', hash: plotHash(''), status: why, createdAt: plotNow() }; }
function plotRenderBlock(lines, constraints, order, n, curArc) {
  if (!lines.length && !constraints.length) return '';
  const out = ['BỐI CẢNH CỐT TRUYỆN TRUY XUẤT CHO CHƯƠNG ' + n + ' (từ Plot Index; mục [KHÓA]/[ĐÃ XÁC NHẬN] là canon, không được mâu thuẫn; mục AI suy luận chỉ để tham khảo, không phải sự thật nếu Outline/tác giả nói khác):'];
  if (curArc) out.push('Arc hiện tại: ' + curArc.name);
  for (const sec of order) { const ls = lines.filter(l => l.section === sec); if (ls.length) { out.push('# ' + (PLOT_TYPE_LABEL[sec] || (sec === 'characterStates' ? 'Trạng thái nhân vật' : sec === 'relationshipStates' ? 'Trạng thái quan hệ' : sec))); ls.forEach(l => out.push(l.text)); } }
  if (constraints.length) { out.push('# Ràng buộc liên tục (Continuity)'); Array.from(new Set(constraints)).forEach(c => out.push('- ' + c)); }
  return out.join('\n');
}
/* Dùng bởi buildContextBlock (client + worker): trả đúng khối văn bản đưa vào prompt VÀ ghi bản ghi để Inspector hiển thị đúng thứ đã gửi. */
function plotContextBlockForPrompt(st, opts) {
  if (!st || !plotHasIndex(st)) return '';
  const pkg = plotRetrieve(st, opts); if (!pkg.text) return '';
  plotRecordContext(st, pkg, (opts && opts.side) || 'client'); return pkg.text;
}
function plotRecordContext(st, pkg, side) {
  const pc = plotEnsure(st), rec = { hash: pkg.hash, side: side || 'client', at: pkg.createdAt, chapterNumber: pkg.chapterNumber, tokenEstimate: pkg.tokenEstimate, plotIndexVersion: pkg.plotIndexVersion, bibleHash: pkg.bibleHash, itemIds: pkg.items.map(i => i.id), excludedCount: pkg.excluded.length, status: pkg.status };
  pc.contextLog.push(rec); if (pc.contextLog.length > 8) pc.contextLog.shift(); pc.lastPackage = pkg; return rec;
}
function plotSnapshot(st, jobId) { const pc = plotEnsure(st); return { jobId: jobId || '', bibleHash: pc.source.contentHash || '', sourceVersion: pc.source.sourceVersion || 0, plotIndexVersion: pc.version, canonVersion: plotHash(JSON.stringify(st.canonVersion || st.canon || '')), outlineHash: plotHash(String(st.chapterOutline || st.outline || '')), contextHash: (pc.lastPackage && pc.lastPackage.hash) || '', model: String(st.model || ''), at: plotNow() }; }
function plotSnapshotStale(snap, st) { if (!snap) return { stale: false, diffs: [] }; const pc = plotEnsure(st), diffs = []; if (snap.plotIndexVersion !== pc.version) diffs.push('Plot Index'); if (snap.bibleHash && snap.bibleHash !== pc.source.contentHash) diffs.push('Story Bible'); return { stale: diffs.length > 0, diffs }; }
function plotCompareContexts(a, b) { const sa = new Set(a.itemIds || []), sb = new Set(b.itemIds || []); return { sameHash: a.hash === b.hash, sameIndexVersion: a.plotIndexVersion === b.plotIndexVersion, sameBible: a.bibleHash === b.bibleHash, onlyA: [...sa].filter(x => !sb.has(x)), onlyB: [...sb].filter(x => !sa.has(x)) }; }

/* ---------- PLOT EVOLUTION: trích sự kiện sau chương, mọi cập nhật PHẢI có bằng chứng (chương + đoạn + trích dẫn) ---------- */
const PLOT_EVO_TYPES = ['characterState', 'relationship', 'event', 'secretRevealed', 'foreshadow', 'thread', 'canonChange'];
const PLOT_CHAR_FIELDS = ['location', 'condition', 'goals', 'psych', 'knowledge', 'assets', 'abilities'];
const PLOT_REL_FIELDS = ['trust', 'closeness', 'hostility', 'debt', 'summary', 'sharedSecret'];
const PLOT_THREAD_STATUS = ['not_started', 'active', 'paused', 'waiting', 'done', 'changed'];
function plotChapterKey(ch) { return String((ch && (ch.id || ch.chapterId)) || ('n' + (ch && (ch.number || ch.chapterNumber) || 0))); }
function plotChapterNum(ch, st) { const n = Number(ch && (ch.number || ch.chapterNumber)); if (Number.isFinite(n) && n > 0) return n; const i = ((st && st.chapters) || []).indexOf(ch); return i >= 0 ? i + 1 : 0; }
function plotNumberParagraphs(text) { const parts = String(text || '').split(/\n\s*\n/).map(s => s.trim()).filter(Boolean); return parts.map((t, i) => ({ i: i + 1, text: t })); }
function plotEvolutionParts(text, maxChars) { // chia chương dài thành nhiều lượt AI mà vẫn giữ số đoạn gốc
  const ps = plotNumberParagraphs(text), out = []; let cur = [], len = 0; maxChars = maxChars || 12000;
  for (const p of ps) { if (len + p.text.length > maxChars && cur.length) { out.push(cur); cur = []; len = 0; } cur.push(p); len += p.text.length; }
  if (cur.length) out.push(cur); return out;
}
function plotEvolutionPrompt(st, ch, paras, partInfo) {
  const pc = plotEnsure(st), n = plotChapterNum(ch, st);
  const chars = Array.from(new Set(((st.characters || []).map(c => c && c.name).filter(Boolean)).concat(Object.keys(pc.graph.characterStates)))).slice(0, 60).join(', ');
  const threads = ['mainArcs', 'subplots', 'mysteries', 'foreshadowing'].flatMap(t => pc.index[t].map(x => t + ':' + x.name)).slice(0, 60).join('; ');
  return ['Bạn phân tích CHƯƠNG ' + n + (partInfo ? ' (phần ' + partInfo + ')' : '') + ' để cập nhật bộ nhớ cốt truyện. CHỈ ghi điều được VIẾT RÕ trong chương; không suy diễn thành sự thật. Mỗi đề xuất BẮT BUỘC có evidence = {"paragraph": số đoạn [P#], "quote": cụm NGUYÊN VĂN ≥ 12 ký tự lấy từ đúng đoạn đó}. Đề xuất không có bằng chứng sẽ bị loại.',
    'Trả DUY NHẤT JSON: {"proposals":[...]}. Loại đề xuất:',
    '- {"type":"characterState","name":"","field":"location|condition|goals|psych|knowledge|assets|abilities","value":"","confidence":0..1,"evidence":{}}',
    '- {"type":"relationship","a":"","b":"","field":"trust|closeness|hostility|debt|summary|sharedSecret","value":"","confidence":0..1,"evidence":{}}',
    '- {"type":"event","name":"","summary":"","participants":[],"location":"","time":"","causes":[],"effects":[],"threads":[],"confidence":0..1,"evidence":{}}',
    '- {"type":"secretRevealed","name":"tên bí mật","revealedTo":[],"confidence":0..1,"evidence":{}}',
    '- {"type":"foreshadow","name":"","action":"plant|resolve|change","summary":"","confidence":0..1,"evidence":{}}',
    '- {"type":"thread","name":"tên arc/tuyến","status":"' + PLOT_THREAD_STATUS.join('|') + '","confidence":0..1,"evidence":{}}',
    '- {"type":"canonChange","target":"","description":"điều chương này có vẻ đổi canon/định hướng","confidence":0..1,"evidence":{}}',
    'Nhân vật đã biết: ' + (chars || '(chưa có)') + '. Tuyến/bí mật đã biết: ' + (threads || '(chưa có)') + '. Dùng đúng tên đã có.',
    '=== CHƯƠNG ' + n + ' (đánh số đoạn) ===', paras.map(p => '[P' + p.i + '] ' + p.text).join('\n\n')].join('\n');
}
function plotParseEvolution(raw, ch, st) {
  const parsed = plotParseJson(raw), arr = parsed && Array.isArray(parsed.proposals) ? parsed.proposals : (Array.isArray(parsed) ? parsed : null);
  if (!arr) return { accepted: [], rejected: [], error: 'Model không trả JSON proposals hợp lệ' };
  const paras = plotNumberParagraphs(ch && ch.text), norm = paras.map(p => plotNorm(p.text).replace(/\s+/g, ' ')), textHash = plotHash(String((ch && ch.text) || '')), n = plotChapterNum(ch, st);
  const accepted = [], rejected = [];
  for (const p of arr) {
    if (!p || typeof p !== 'object' || !PLOT_EVO_TYPES.includes(p.type)) { rejected.push({ proposal: p, reason: 'bad_type' }); continue; }
    const ev = p.evidence || {}, q = plotNorm(String(ev.quote || '')).replace(/\s+/g, ' ').trim();
    if (q.length < 12) { rejected.push({ proposal: p, reason: 'no_evidence' }); continue; }
    let pi = Number(ev.paragraph) - 1, relocated = false;
    if (!(pi >= 0 && pi < norm.length && norm[pi].includes(q))) { pi = norm.findIndex(t => t.includes(q)); relocated = pi >= 0; }
    if (pi < 0) { rejected.push({ proposal: p, reason: 'evidence_not_in_chapter' }); continue; }
    const key = p.type === 'relationship' ? [p.a, p.b].map(plotNorm).sort().join('|') + '|' + p.field : (p.name || p.target || '') + '|' + (p.field || p.action || p.status || '');
    const clean = Object.assign({}, p); delete clean.evidence;
    accepted.push({ id: 'pe_' + plotHash(plotChapterKey(ch) + textHash + p.type + plotNorm(key) + plotNorm(String(p.value || p.summary || p.description || ''))), type: p.type, proposal: clean, confidence: Math.max(0, Math.min(1, Number(p.confidence) || 0.6)), evidence: { chapterId: plotChapterKey(ch), chapterNumber: n, paragraph: pi + 1, quote: String(ev.quote).slice(0, 240), textHash, relocated } });
  }
  return { accepted, rejected };
}
function plotRelKey(a, b) { const x = [String(a || '').trim(), String(b || '').trim()].sort((m, k) => plotNorm(m).localeCompare(plotNorm(k))); return x[0] + '|' + x[1]; }
function plotCharStateLocked(st, name) {
  const pc = plotEnsure(st), nn = plotNorm(name), gs = pc.graph.characterStates; for (const k of Object.keys(gs)) if (plotNorm(k) === nn && gs[k].locked) return true;
  return pc.index.characterPlots.some(x => x.locked && plotNorm(x.name) === nn && x.lockScope === 'state');
}
function plotEvoSafe(entry, pc) { // đề xuất "an toàn": cập nhật trạng thái theo sự kiện đã xảy ra, có bằng chứng, độ tin cậy đủ
  const p = entry.proposal; if (entry.confidence < 0.55) return false;
  if (['canonChange', 'secretRevealed'].includes(entry.type)) return false;
  if (entry.type === 'foreshadow' && p.action !== 'plant') return false;
  return true;
}
function plotApplyProposal(st, entry, actor) {
  // Trả {status:'applied'|'blocked_locked'|'conflict'|'unknown_target'|'pending', reason}. KHÔNG bao giờ ghi vào mục LOCKED khi actor !== 'author'-override.
  const pc = plotEnsure(st), p = entry.proposal, ev = entry.evidence, n = ev.chapterNumber, evRef = { chapterId: ev.chapterId, chapterNumber: n, paragraph: ev.paragraph, quote: ev.quote };
  const meta = { sourceType: actor === 'author' ? 'author_confirmed' : 'ai_extracted', sourceId: entry.id, chapterId: ev.chapterId, chapterNumber: n, sourceLocation: { chapter: n, paragraph: ev.paragraph }, evidence: evRef };
  if (entry.type === 'characterState') {
    if (!PLOT_CHAR_FIELDS.includes(p.field) || !String(p.name || '').trim()) return { status: 'pending', reason: 'bad_fields' };
    if (plotCharStateLocked(st, p.name)) { pc.blocked.push({ at: plotNow(), id: 'cs:' + p.name, type: 'characterState', name: p.name, reason: 'locked', proposed: { [p.field]: p.value }, by: 'evolution' }); return { status: 'blocked_locked', reason: 'Trạng thái nhân vật đã khóa' }; }
    const key = Object.keys(pc.graph.characterStates).find(k => plotNorm(k) === plotNorm(p.name)) || String(p.name).trim(), s = pc.graph.characterStates[key] = pc.graph.characterStates[key] || { history: [] };
    const before = s[p.field] == null ? null : JSON.parse(JSON.stringify(s[p.field])), val = String(p.value || '').slice(0, 300);
    if (['knowledge', 'assets', 'abilities'].includes(p.field)) { s[p.field] = s[p.field] || []; if (!s[p.field].includes(val)) s[p.field].push(val); } else s[p.field] = val;
    s.history.push({ chapter: n, field: p.field, before, value: val, evidence: evRef, proposalId: entry.id, at: plotNow() }); s.lastChapter = Math.max(s.lastChapter || 0, n); plotBump(pc); return { status: 'applied' };
  }
  if (entry.type === 'relationship') {
    if (!PLOT_REL_FIELDS.includes(p.field) || !p.a || !p.b) return { status: 'pending', reason: 'bad_fields' };
    const key = Object.keys(pc.graph.relationshipStates).find(k => k.split('|').map(plotNorm).sort().join('|') === [p.a, p.b].map(plotNorm).sort().join('|')) || plotRelKey(p.a, p.b), cur = pc.graph.relationshipStates[key];
    if (cur && cur.locked) { pc.blocked.push({ at: plotNow(), id: 'rs:' + key, type: 'relationshipState', name: key, reason: 'locked', proposed: { [p.field]: p.value }, by: 'evolution' }); return { status: 'blocked_locked', reason: 'Quan hệ đã khóa' }; }
    const s = pc.graph.relationshipStates[key] = cur || { history: [] }, val = String(p.value || '').slice(0, 300), before = s[p.field] == null ? null : JSON.parse(JSON.stringify(s[p.field]));
    if (p.field === 'sharedSecret') { s.sharedSecrets = s.sharedSecrets || []; if (!s.sharedSecrets.includes(val)) s.sharedSecrets.push(val); } else s[p.field] = val;
    s.history.push({ chapter: n, field: p.field, before, value: val, evidence: evRef, proposalId: entry.id, at: plotNow() }); s.lastChapter = Math.max(s.lastChapter || 0, n); plotBump(pc); return { status: 'applied' };
  }
  if (entry.type === 'event') {
    if (!String(p.name || '').trim()) return { status: 'pending', reason: 'no_name' };
    const it = plotMkItem('events', { name: p.name, summary: p.summary, participants: p.participants, location: p.location, time: p.time, chapter: n, confidence: entry.confidence, links: [] }, meta);
    it.causes = Array.isArray(p.causes) ? p.causes.slice(0, 10).map(String) : []; it.effects = Array.isArray(p.effects) ? p.effects.slice(0, 10).map(String) : []; it.threads = Array.isArray(p.threads) ? p.threads.slice(0, 10).map(String) : []; it.evidence = [evRef];
    it.id = plotItemId('events', p.name, String(n)); it.chapter = n;
    const r = plotWriteItem(pc, it, actor === 'author' ? 'author' : 'ai', { by: 'evolution' });
    if (r.action === 'blocked_locked') return { status: 'blocked_locked', reason: 'Sự kiện đã khóa' }; if (r.action === 'conflict') return { status: 'conflict', reason: 'Mâu thuẫn mục đã xác nhận' };
    if (r.item && r.item !== it) { r.item.evidence = (r.item.evidence || []).concat([evRef]); } return { status: 'applied', itemId: r.item.id };
  }
  if (entry.type === 'foreshadow') {
    const nm = String(p.name || '').trim(); if (!nm) return { status: 'pending', reason: 'no_name' };
    const ex = pc.index.foreshadowing.find(x => plotNorm(x.name) === plotNorm(nm));
    if (p.action === 'plant' || !ex) { const it = plotMkItem('foreshadowing', { name: nm, summary: p.summary, plantedChapter: n, chapter: n, confidence: entry.confidence }, meta); it.evidence = [evRef]; const r = plotWriteItem(pc, it, actor === 'author' ? 'author' : 'ai', { by: 'evolution' }); return r.action === 'blocked_locked' ? { status: 'blocked_locked', reason: 'Foreshadowing đã khóa' } : { status: 'applied', itemId: r.item.id }; }
    if (ex.locked && actor !== 'author') { pc.blocked.push({ at: plotNow(), id: ex.id, type: 'foreshadowing', name: ex.name, reason: 'locked', proposed: { threadStatus: p.action === 'resolve' ? 'resolved' : 'changed' }, by: 'evolution' }); return { status: 'blocked_locked', reason: 'Foreshadowing đã khóa' }; }
    if (ex.locked) return { status: 'blocked_locked', reason: 'Mở khóa trước khi chấp nhận thay đổi mục đã khóa' };
    plotSnapshotItem(ex, actor); ex.threadStatus = p.action === 'resolve' ? 'resolved' : 'changed'; ex.evidence = (ex.evidence || []).concat([evRef]); ex.updatedAt = plotNow(); ex.version++; plotBump(pc); return { status: 'applied', itemId: ex.id };
  }
  if (entry.type === 'thread') {
    const ex = ['mainArcs', 'subplots'].flatMap(t => pc.index[t]).find(x => plotNorm(x.name) === plotNorm(p.name)); if (!ex) return { status: 'unknown_target', reason: 'Không tìm thấy tuyến "' + p.name + '"' };
    if (!PLOT_THREAD_STATUS.includes(p.status)) return { status: 'pending', reason: 'bad_status' };
    if (ex.locked) { pc.blocked.push({ at: plotNow(), id: ex.id, type: ex.type, name: ex.name, reason: 'locked', proposed: { threadStatus: p.status }, by: 'evolution' }); return { status: 'blocked_locked', reason: 'Tuyến đã khóa' }; }
    if (ex.confirmed && actor !== 'author') { pc.conflicts.push({ id: 'cf_' + plotHash(ex.id + p.status + entry.id), at: plotNow(), itemId: ex.id, name: ex.name, fields: ['threadStatus'], proposed: { threadStatus: p.status }, current: { threadStatus: ex.threadStatus }, evidence: evRef, status: 'pending' }); return { status: 'conflict', reason: 'Tuyến đã xác nhận — cần tác giả duyệt' }; }
    plotSnapshotItem(ex, actor); ex.threadStatus = p.status; ex.evidence = (ex.evidence || []).concat([evRef]); ex.updatedAt = plotNow(); ex.version++; plotBump(pc); return { status: 'applied', itemId: ex.id };
  }
  if (entry.type === 'secretRevealed') {
    const ex = pc.index.mysteries.find(x => plotNorm(x.name) === plotNorm(p.name)); if (!ex) return { status: 'unknown_target', reason: 'Không tìm thấy bí mật "' + p.name + '"' };
    if (ex.locked) { pc.blocked.push({ at: plotNow(), id: ex.id, type: 'mysteries', name: ex.name, reason: 'locked', proposed: { revealed: true }, by: 'evolution' }); return { status: 'blocked_locked', reason: 'Bí mật đã khóa' }; }
    if (actor !== 'author') return { status: 'pending', reason: 'Lộ bí mật là thay đổi canon — cần tác giả duyệt' };
    plotSnapshotItem(ex, actor); ex.revealed = true; ex.knownBy = Array.from(new Set((ex.knownBy || []).concat(Array.isArray(p.revealedTo) ? p.revealedTo.map(String) : []))); ex.evidence = (ex.evidence || []).concat([evRef]); ex.updatedAt = plotNow(); ex.version++; plotBump(pc); return { status: 'applied', itemId: ex.id };
  }
  return { status: 'pending', reason: 'Thay đổi canon/định hướng — cần tác giả duyệt' }; // canonChange
}
function plotApplyEvolution(st, ch, accepted, opts) {
  const pc = plotEnsure(st), o = opts || {}, key = plotChapterKey(ch), textHash = plotHash(String((ch && ch.text) || '')), prev = pc.evolution.applied[key];
  if (prev && prev.textHash === textHash && !o.force) return { skipped: 'already_applied', applied: 0, review: 0 };
  if (prev && prev.textHash !== textHash) plotRevertChapter(st, key); // chương đã sửa/viết lại: gỡ ảnh hưởng bản cũ trước, tránh trùng
  const auto = o.autoApplySafe != null ? !!o.autoApplySafe : pc.contextPolicy.allowAutoUpdate !== false, have = new Set(pc.evolution.review.map(r => r.id)), rep = { applied: 0, pending: 0, blocked: 0, conflicts: 0, duplicates: 0, unknown: 0 }, ids = [];
  for (const e of accepted) {
    if (have.has(e.id)) { rep.duplicates++; continue; }
    const entry = { id: e.id, type: e.type, proposal: e.proposal, confidence: e.confidence, evidence: e.evidence, chapterId: key, chapterNumber: e.evidence.chapterNumber, createdAt: plotNow(), status: 'pending', reason: '' };
    if (auto && plotEvoSafe(entry, pc)) { const r = plotApplyProposal(st, entry, 'ai'); entry.status = r.status; entry.reason = r.reason || ''; entry.resultItemId = r.itemId; }
    else entry.reason = entry.confidence < 0.55 ? 'Độ tin cậy thấp' : 'Cần tác giả duyệt';
    if (entry.status === 'applied') rep.applied++; else if (entry.status === 'blocked_locked') rep.blocked++; else if (entry.status === 'conflict') rep.conflicts++; else if (entry.status === 'unknown_target') rep.unknown++; else rep.pending++;
    pc.evolution.review.push(entry); ids.push(entry.id);
  }
  pc.evolution.applied[key] = { at: plotNow(), textHash, proposalIds: ids.concat(prev && prev.textHash === textHash ? prev.proposalIds : []) };
  if (pc.evolution.review.length > 600) pc.evolution.review.splice(0, pc.evolution.review.length - 600);
  return rep;
}
function plotRevertChapter(st, chapterKey) {
  const pc = plotEnsure(st); let removed = 0;
  for (const t of PLOT_TYPES) { const l = pc.index[t]; for (let i = l.length - 1; i >= 0; i--) { const x = l[i]; if (x.locked || x.confirmed) continue; if (x.source && x.source.chapterId === chapterKey && x.source.sourceType === 'ai_extracted' && (t === 'events' || t === 'foreshadowing')) { l.splice(i, 1); removed++; } } }
  for (const g of [pc.graph.characterStates, pc.graph.relationshipStates]) for (const k of Object.keys(g)) {
    const s = g[k]; if (s.locked) continue; const keep = [], drop = (s.history || []).filter(h => h.evidence && h.evidence.chapterId === chapterKey);
    if (!drop.length) continue; for (const h of drop.slice().reverse()) { if (h.before == null) delete s[h.field === 'sharedSecret' ? 'sharedSecrets' : h.field]; else s[h.field === 'sharedSecret' ? 'sharedSecrets' : h.field] = h.before; removed++; }
    s.history = (s.history || []).filter(h => !(h.evidence && h.evidence.chapterId === chapterKey)); const last = s.history[s.history.length - 1]; s.lastChapter = last ? last.chapter : 0;
  }
  pc.evolution.review = pc.evolution.review.filter(r => !(r.chapterId === chapterKey && r.status === 'applied')); delete pc.evolution.applied[chapterKey]; if (removed) plotBump(pc); return { removed };
}
function plotReviewDecide(st, id, decision, patch) {
  const pc = plotEnsure(st), e = pc.evolution.review.find(r => r.id === id); if (!e) return { ok: false, reason: 'not_found' };
  if (decision === 'reject') { e.status = 'rejected'; e.decidedAt = plotNow(); return { ok: true, entry: e }; }
  if (e.status === 'applied') return { ok: false, reason: 'already_applied' };
  if (decision === 'edit' && patch) Object.assign(e.proposal, patch);
  const r = plotApplyProposal(st, e, 'author');
  if (r.status === 'applied') { e.status = 'applied'; e.decidedAt = plotNow(); e.resultItemId = r.itemId; return { ok: true, entry: e }; }
  e.reason = r.reason || e.reason; if (r.status === 'blocked_locked') e.status = 'blocked_locked'; return { ok: false, reason: r.status, detail: r.reason, entry: e };
}
function plotAcceptAllSafe(st) { const pc = plotEnsure(st); let n = 0; for (const e of pc.evolution.review.filter(r => r.status === 'pending' && plotEvoSafe(r, pc))) { const r = plotReviewDecide(st, e.id, 'accept'); if (r.ok) n++; } return n; }
async function plotRunEvolution(st, ch, callFn, opts) {
  const parts = plotEvolutionParts(ch && ch.text, (opts && opts.maxChars) || 12000), all = [], rejected = []; let err = '';
  for (let i = 0; i < parts.length; i++) {
    try { const raw = await callFn(plotEvolutionPrompt(st, ch, parts[i], parts.length > 1 ? (i + 1) + '/' + parts.length : '')), r = plotParseEvolution(raw, ch, st); if (r.error) { err = r.error; continue; } all.push(...r.accepted); rejected.push(...r.rejected); }
    catch (e) { err = String((e && e.message) || e).slice(0, 200); }
  }
  if (err && !all.length) return { ok: false, error: err, rejected: rejected.length };
  const seen = new Set(), uniq = all.filter(a => !seen.has(a.id) && seen.add(a.id));
  const rep = plotApplyEvolution(st, ch, uniq, opts); return Object.assign({ ok: true, rejected: rejected.length, partialError: err || '' }, rep);
}
function plotQueryForChapter(st, n, priorChapters) {
  const ol = typeof outlineOf === 'function' ? outlineOf(st, n) : null, prior = Array.isArray(priorChapters) ? priorChapters : ((st && st.chapters) || []);
  const olText = ol ? (typeof ol === 'string' ? ol : [ol.title, ol.summary, ol.beat, ol.text, Array.isArray(ol.beats) ? ol.beats.join(' ') : '', Array.isArray(ol.chapters) ? JSON.stringify(ol.chapters.filter(c => c && Number(c.number || c.chapter) === n)) : ''].filter(Boolean).join('\n')) : '';
  const last = prior.length ? String((prior[prior.length - 1] || {}).text || '').slice(-1500) : '';
  return [olText, st && st.directive, st && st.nextChapterHint, last].filter(Boolean).join('\n');
}
function plotContextForChapter(st, n, priorChapters, side) { return plotContextBlockForPrompt(st, { chapterNumber: n, queryText: plotQueryForChapter(st, n, priorChapters), side: side || plotSideDefault() }); }
/* Bản ghi gọn về Context Package THỰC TẾ đã đưa vào prompt (Worker lưu vào adaptiveStats; Inspector đọc lại để đối chiếu Client/Worker). */
function plotChapterRecord(st) {
  const pc = st && st.plotContext, p = pc && pc.lastPackage; if (!p) return null;
  return { hash: p.hash, side: (pc.contextLog && pc.contextLog.length ? pc.contextLog[pc.contextLog.length - 1].side : ''), chapterNumber: p.chapterNumber, tokenEstimate: p.tokenEstimate, plotIndexVersion: p.plotIndexVersion, bibleHash: p.bibleHash, log: (pc.contextLog || []).map(r => ({ hash: r.hash, side: r.side, chapterNumber: r.chapterNumber, tokenEstimate: r.tokenEstimate })), itemIds: p.items.map(i => i.id), items: p.items.map(i => ({ id: i.id, type: i.type, name: i.name, reasons: i.reasons, tokens: i.tokens, mode: i.mode })), excluded: p.excluded.filter(e => e.reason !== 'not_relevant').slice(0, 60), excludedNotRelevant: p.excluded.filter(e => e.reason === 'not_relevant').length, warnings: p.warnings, status: p.status, text: String(p.text || '').slice(0, 16000), snapshot: st.plotSnapshot || null };
}
/* Bản gọn của plotContext để gửi job nền: bỏ lịch sử/nhật ký nặng, giữ nguyên Plot Index + đồ thị trạng thái + phiên bản. */
function slimPlotForJob(pc) {
  if (!pc) return null; const o = JSON.parse(JSON.stringify(pc, (k, v) => (k === 'history' && Array.isArray(v)) || k === 'lastPackage' || k === 'contextLog' || k === 'blocked' ? undefined : v));
  if (o.evolution) o.evolution = { applied: o.evolution.applied || {}, review: [] }; if (o.indexing) o.indexing.chunks = []; return o;
}
/* Khóa HỒ SƠ nhân vật (cờ profileLocked, tách khỏi cờ `locked` cũ = khóa tier): AI/hậu kỳ không được ghi vào hồ sơ. Client và Worker cùng gọi hàm này TRƯỚC khi ghi. */
function characterWriteBlocked(st, name) {
  const nn = plotNorm(name); if (!nn || !st) return false;
  const hit = c => c && c.profileLocked === true && (plotNorm(c.name) === nn || (Array.isArray(c.aliases) && c.aliases.some(a => plotNorm(a) === nn)));
  if (hit(st.mainCharProfile) || (st.characters || []).some(hit)) return true;
  const pc = st.plotContext; return !!(pc && pc.index && (pc.index.characterPlots || []).some(x => x.locked && x.lockScope === 'profile' && plotNorm(x.name) === nn));
}
function plotNoteBlockedWrite(st, name, update, by) {
  const pc = plotEnsure(st); pc.blocked.push({ at: plotNow(), id: 'profile:' + name, type: 'characterProfile', name, reason: 'locked', proposed: plotPick(update || {}, Object.keys(update || {}).filter(k => update[k] && typeof update[k] !== 'object').slice(0, 12)), by: by || 'postprocess' }); if (pc.blocked.length > 200) pc.blocked.shift(); plotLog(pc, { op: 'blocked_profile_write', id: name, actor: 'ai' });
}
function plotSideDefault() { return typeof window === 'undefined' ? 'worker' : 'client'; }
/* Khối Plot cho MỘT scene: truy vấn = mục đích/địa điểm/beat của scene + chỉ dẫn chương; ngân sách nhỏ hơn bản chương để không phình prompt scene. */
function plotContextForScene(st, n, priorChapters, scene) {
  if (!st || !plotHasIndex(st)) return '';
  const sc = scene || {}, sq = [sc.purpose, sc.location, sc.time, Array.isArray(sc.beats) ? sc.beats.join(' ') : '', sc.handoff].filter(Boolean).join('\n');
  return plotContextBlockForPrompt(st, { chapterNumber: n, queryText: sq + '\n' + plotQueryForChapter(st, n, priorChapters), characters: Array.isArray(sc.characters) ? sc.characters : [], budgetTokens: Math.min(plotBudgetTokens(st).tokens, 1800), side: plotSideDefault() });
}

/* =====================================================================================================================
   V14.11.4 — STORY INTEGRITY ENGINE (Canon Event Ledger · Character State · Causal · Resource/Physical · Ending Enforcement)
   Toàn bộ XÁC ĐỊNH (regex/từ khóa), KHÔNG gọi AI, KHÔNG thêm API call. Dữ liệu additive trong state.integrity (truyện cũ không có thì bỏ qua).
   Quy ước mức lỗi: P0 = đụng Canon đã xác nhận/khóa hoặc nhân vật đã chết hành động; P1 = mâu thuẫn logic rõ; P2 = cảnh báo/nghi ngờ.
   Cảnh báo KHÔNG tự sửa Canon: chỉ hiển thị để tác giả Chấp nhận/Từ chối/Sửa/Khóa. Ngoại lệ DUY NHẤT tự động: cắt phần SAU kết cứng (giữ bản gốc trong warnings).
   ===================================================================================================================== */
const IG_SCHEMA = 1;
const IG_CAPS = { events: 400, warnings: 160, items: 220, snapshots: 10, injuries: 80, history: 8 };
function igNorm(s) { return String(s == null ? '' : s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'd').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim(); }
function igEnsure(st) {
  if (!st) return null;
  if (!st.integrity || typeof st.integrity !== 'object') st.integrity = {};
  const g = st.integrity;
  if (g.schema !== IG_SCHEMA) g.schema = IG_SCHEMA;
  if (!g.settings || typeof g.settings !== 'object') g.settings = {};
  if (g.settings.enabled == null) g.settings.enabled = true;
  ['events', 'warnings'].forEach(k => { if (!Array.isArray(g[k])) g[k] = []; });
  ['items', 'injuries', 'characters', 'applied', 'snapshots'].forEach(k => { if (!g[k] || typeof g[k] !== 'object' || Array.isArray(g[k])) g[k] = {}; });
  if (!Array.isArray(g.secrets)) g.secrets = [];
  if (!Array.isArray(g.settings.travelRules)) g.settings.travelRules = [];
  return g;
}
function igEnabled(st) { return !!st && !(st.integrity && st.integrity.settings && st.integrity.settings.enabled === false); }
function igKnownNames(st, extra) {
  const set = new Map();
  const add = n => { n = String(n || '').trim(); if (n.length >= 2 && n.length <= 40) set.set(igNorm(n), n); };
  if (st) { if (st.mainCharProfile && st.mainCharProfile.name) add(st.mainCharProfile.name); (Array.isArray(st.characters) ? st.characters : []).forEach(c => { if (c && c.name) { add(c.name); (Array.isArray(c.aliases) ? c.aliases : []).forEach(add); } }); }
  (Array.isArray(extra) ? extra : []).forEach(add);
  return Array.from(set.entries()).filter(e => e[0]).sort((a, b) => b[0].length - a[0].length).map(e => ({ norm: e[0], name: e[1] }));
}
function igFindNames(sentenceNorm, names) { const out = []; for (const n of names) { const i = (' ' + sentenceNorm + ' ').indexOf(' ' + n.norm + ' '); if (i >= 0) out.push({ n, i }); } return out.sort((a, b) => a.i - b.i); }
function igSentences(text) { const out = []; String(text || '').split(/\n+/).forEach((par, pi) => par.split(/(?<=[.!?…”"])\s+/).forEach(s => { s = s.replace(/\s+/g, ' ').trim(); if (s.length >= 6) out.push({ s, pi }); })); return out; }

/* ---------- 1) ENDING ENFORCEMENT ---------- */
const IG_END_HARD_RE = /(?:KẾT CỨNG|HARD[\s-]*END(?:ING)?|DỪNG TẠI|DỪNG HẲN SAU|KẾT THÚC CỨNG)\s*[:：]\s*([^\n]{6,300})/i;
const IG_END_SOFT_RE = /(?:KẾT MỀM|SOFT[\s-]*END(?:ING)?)\s*[:：]\s*([^\n]{6,300})/i;
const IG_END_FORBID_RE = /(?:CẤM SAU KẾT|FORBIDDEN AFTER END(?:ING)?)\s*[:：]\s*([^\n]{3,300})/i;
const IG_STOP = new Set('va la cua cho mot nhung cac duoc trong khi thi ma da se dang nay do voi den tu ra vao len xuong cung nhu nen de co khong ve sau truoc con lai the nao ay'.split(' '));
function igTokens(s) { return Array.from(new Set(igNorm(s).split(' ').filter(w => w.length >= 3 && !IG_STOP.has(w)))); }
function igEndingPolicy(st, extraTexts) {
  const p = st && st.integrity && st.integrity.settings && st.integrity.settings.endingPolicy;
  const mk = (hard, soft, ev, forb, epi, scope, source) => ({ hardEnding: !!hard, softEnding: !!soft && !hard, mode: hard ? 'hard' : (soft ? 'soft' : 'none'), requiredFinalEvent: String(ev || '').trim().slice(0, 300), forbiddenAfterEnding: (Array.isArray(forb) ? forb : String(forb || '').split(/[;|]/)).map(x => String(x).trim()).filter(Boolean).slice(0, 12), allowEpilogue: !!epi, scope: scope === 'story' ? 'story' : 'chapter', source });
  if (p && typeof p === 'object' && (p.hardEnding || p.softEnding) && String(p.requiredFinalEvent || '').trim().length >= 4) return mk(p.hardEnding, p.softEnding, p.requiredFinalEvent, p.forbiddenAfterEnding, p.allowEpilogue, p.scope, 'author');
  const blob = (Array.isArray(extraTexts) ? extraTexts : [extraTexts]).filter(Boolean).join('\n');
  if (blob) {
    const h = IG_END_HARD_RE.exec(blob), s = h ? null : IG_END_SOFT_RE.exec(blob), f = IG_END_FORBID_RE.exec(blob);
    if (h || s) return mk(!!h, !!s, (h || s)[1], f ? f[1] : '', /cho phép (?:phần )?(?:hậu kết|epilogue)|ALLOW EPILOGUE/i.test(blob), 'chapter', 'text');
  }
  return mk(false, false, '', '', false, 'chapter', 'none');
}
function igEndingMatch(text, policy) {
  const out = { reached: false, paraIndex: -1, ratio: 0 };
  if (!policy || policy.mode === 'none' || !policy.requiredFinalEvent) return out;
  const toks = igTokens(policy.requiredFinalEvent); if (toks.length < 2) return out;
  const paras = String(text || '').split(/\n+/).map(x => x.trim()).filter(Boolean);
  const ratio = s => { const set = new Set(igNorm(s).split(' ')); let h = 0; toks.forEach(t => { if (set.has(t)) h++; }); return h / toks.length; };
  const thr = toks.length <= 3 ? 1 : 0.7;
  for (let j = 0; j < paras.length; j++) {
    const r1 = ratio(paras[j]); if (r1 >= thr) { out.reached = true; out.paraIndex = j; out.ratio = r1; return out; }
    if (j > 0 && r1 > 0) { const r2 = ratio(paras[j - 1] + ' ' + paras[j]); if (r2 >= thr) { out.reached = true; out.paraIndex = j; out.ratio = r2; return out; } }
  }
  out.ratio = paras.length ? Math.max.apply(null, paras.map(ratio)) : 0; return out;
}
/* Trả {text, status, paraIndex, removed, removedWords}. Hard + chưa allowEpilogue: cắt MỌI đoạn sau điểm kết. allowEpilogue: chỉ cắt đoạn chứa từ khóa CẤM. Soft: không cắt. */
function igEnforceEnding(text, policy) {
  const src = String(text || ''), res = { text: src, status: 'none', paraIndex: -1, removed: '', removedWords: 0, mode: policy ? policy.mode : 'none' };
  if (!policy || policy.mode === 'none') return res;
  const m = igEndingMatch(src, policy); if (!m.reached) { res.status = 'not_reached'; return res; }
  res.paraIndex = m.paraIndex; res.status = 'reached';
  if (policy.mode !== 'hard') return res;
  const paras = src.split(/\n+/).map(x => x.trim()).filter(Boolean), tail = paras.slice(m.paraIndex + 1);
  if (!tail.length) return res;
  let keep = [], cut = [];
  if (policy.allowEpilogue) {
    const forb = (policy.forbiddenAfterEnding || []).map(igNorm).filter(Boolean);
    tail.forEach(p => { const pn = igNorm(p); (forb.some(f => pn.includes(f)) ? cut : keep).push(p); });
    if (!cut.length) return res;
  } else { cut = tail; }
  res.text = paras.slice(0, m.paraIndex + 1).concat(keep).join('\n\n'); res.removed = cut.join('\n\n'); res.removedWords = countWords(res.removed); res.status = 'trimmed';
  return res;
}
/* Chính sách kết ÁP DỤNG CHO MỘT CHƯƠNG ĐÃ VIẾT: ưu tiên bản đã lưu cùng chương (policy tại lúc sinh) để Viết Tiếp/bù từ sau này vẫn thấy KẾT CỨNG dù Gợi ý đã chuyển sang chương sau. */
function igChapterPolicy(st, chapter) {
  const rec = (chapter && chapter.endingPolicy) || (chapter && chapter.adaptiveStats && chapter.adaptiveStats.integrity && chapter.adaptiveStats.integrity.policy) || null;
  if (rec && rec.mode && rec.mode !== 'none' && String(rec.requiredFinalEvent || '').length >= 4) return { hardEnding: rec.mode === 'hard', softEnding: rec.mode === 'soft', mode: rec.mode, requiredFinalEvent: String(rec.requiredFinalEvent), forbiddenAfterEnding: rec.forbiddenAfterEnding || [], allowEpilogue: !!rec.allowEpilogue, scope: rec.scope === 'story' ? 'story' : 'chapter', source: 'chapter' };
  return igEndingPolicy(st, chapter && [chapter.plan, chapter.briefUsed && chapter.briefUsed.hint, chapter.briefUsed && chapter.briefUsed.ending]);
}
function igEndingGate(st, chapter) {
  const ig = st && st.integrity, pol = igChapterPolicy(st, chapter);
  if (!igEnabled(st) || !pol || pol.mode !== 'hard') return { block: false, policy: pol };
  const m = igEndingMatch(chapter && chapter.text, pol);
  if (m.reached && !pol.allowEpilogue) return { block: true, policy: pol, message: 'Chương đã tới KẾT CỨNG ("' + pol.requiredFinalEvent.slice(0, 80) + '") — không viết tiếp/bù thêm sau điểm kết. Muốn viết tiếp hãy tắt "Kết cứng" hoặc bật "Cho phép hậu kết" trong Toàn vẹn truyện.' };
  if (pol.scope === 'story' && ig && ig.endingReached && !pol.allowEpilogue) return { block: true, policy: pol, message: 'Truyện đã ĐÓNG ở chương ' + ig.endingReached.chapter + ' (kết cứng toàn truyện).' };
  return { block: false, policy: pol };
}

/* ---------- 2) RESOURCE / PHYSICAL STATE ---------- */
/* Biên từ Unicode cho tiếng Việt (\b của JS không hiểu chữ có dấu): chặn khớp nhầm như 'tê' trong 'tên', 'đá' trong 'đám', 'tra' trong 'kiểm tra'. */
function igW(src, flags) { return new RegExp('(?<![\\p{L}\\p{N}])(?:' + src + ')(?![\\p{L}\\p{N}])', (flags || 'i') + 'u'); }
const IG_ACT = [
  { k: 'destroyed', re: /(?:xé nát|xé rách|đập vỡ|làm vỡ|bẻ gãy|đốt cháy|nghiền nát|làm hỏng|cắt đứt|đập nát|bóp nát)/i },
  { k: 'lost', re: /(?:đánh rơi|làm rơi|đánh mất|làm mất|thất lạc)/i },
  { k: 'transferred', re: /(?:đưa|trao|giao|tặng|chuyển|đẩy)(?=\s)/i },
  { k: 'removed', re: /(?:tháo|cởi|gỡ|lột|giật ra|bỏ ra)(?=\s)/i },
  { k: 'placed', re: /(?:đặt|để(?!\s*(?:ý|cho|mà|lại|yên|tâm))|cất|treo|vứt|ném|nhét|đút|giấu|bỏ(?!\s*(?:đi|chạy|qua|mặc|cuộc|rơi|lại)))(?=\s)/i },
  { k: 'equipped', re: /(?:đeo|mang|mặc(?!\s*(?:kệ|dù|cho|nhiên))|đội|gắn|kẹp|cài|khoác|quấn|bịt|buộc|thắt|choàng)(?=\s)/i },
  { k: 'taken', re: /(?:cầm|nhặt|lấy|chộp|nắm lấy|rút(?!\s*lui))(?=\s)/i },
  { k: 'used', re: /(?:dùng|sử dụng|tra|xoay|bấm|nhấn|quẹt|vung|giơ)(?=\s)/i }
];
const IG_ITEM_NOUN = /(?:khẩu trang|mặt nạ|áo khoác|áo|váy|quần|giày|dép|tất|vớ|khăn|dây|xích|chuông|kẹp|vòng cổ|vòng|đai|thắt lưng|cà vạt|găng tay|găng|kính|nhẫn|mũ|nơ|thẻ|chìa khóa|điện thoại|túi|ví|dao|súng|kiếm|cung|thuốc|trứng|nút|lụa|đồng hồ|laptop|ổ khóa|bật lửa|bút|sách|thư|phong bì|bản đồ|ngọc bội|bùa|nhẫn)/i;
const IG_ITEM_STATUS = { removed: 'removed', equipped: 'equipped', placed: 'placed', taken: 'carried', used: null, lost: 'lost', destroyed: 'destroyed', transferred: 'transferred' };
function igItemRegex(actRe) { return new RegExp('(?<![\\p{L}\\p{N}])(' + actRe.source + ')\\s+(?:[^\\s.,;!?”"]+\\s+){0,3}?(' + IG_ITEM_NOUN.source + ')(?:\\s+của\\s+([^\\s.,;!?”"]+(?:\\s+[A-ZÀ-Ỹ][^\\s.,;!?”"]*)?))?', 'iu'); }
const IG_ITEM_RES = IG_ACT.map(a => ({ k: a.k, re: igItemRegex(a.re) }));
function igLoc(sentence, from) { const m = /(?:lên|trên|vào|trong|xuống|ở|tại|cạnh|dưới)\s+([^.,;!?”"]{2,28})/i.exec(String(sentence).slice(from || 0)); return m ? m[1].trim() : ''; }
function igEmptyLedger() { return { items: {}, injuries: {}, secrets: [], characters: {}, lastNamed: '' }; }
function igLedgerFrom(st, chapterNumber) {
  const g = st && st.integrity, L = igEmptyLedger(); if (!g) return L;
  /* Regenerate/viết lại chương N: dùng ảnh chụp trạng thái TRƯỚC chương N (không dùng trạng thái sau chương N cũ). */
  const sn = chapterNumber && g.snapshots && g.snapshots[chapterNumber], src = sn || g;
  try { L.items = JSON.parse(JSON.stringify(src.items || {})); L.injuries = JSON.parse(JSON.stringify(src.injuries || {})); L.characters = JSON.parse(JSON.stringify(src.characters || {})); } catch (_) {}
  L.secrets = igCollectSecrets(st).map(s => Object.assign({}, s, { knownBy: (s.knownBy || []).slice(), unknownTo: (s.unknownTo || []).slice() }));
  if (sn && Array.isArray(sn.secrets)) sn.secrets.forEach(x => { const t = L.secrets.find(y => y.id === x.id); if (t) { t.knownBy = (x.knownBy || []).slice(); t.unknownTo = (x.unknownTo || []).slice(); } });
  return L;
}
function igCollectSecrets(st) {
  const out = [], seen = new Set(); const g = st && st.integrity;
  (g && Array.isArray(g.secrets) ? g.secrets : []).forEach((s, i) => { if (s && String(s.text || '').trim()) { out.push({ id: s.id || ('S' + (i + 1)), text: String(s.text), knownBy: (s.knownBy || []).map(String), unknownTo: (s.unknownTo || []).map(String), source: 'author' }); seen.add(igNorm(s.text)); } });
  const pc = st && st.plotContext && st.plotContext.index;
  if (pc) ['mysteries', 'foreshadowing'].forEach(t => (Array.isArray(pc[t]) ? pc[t] : []).forEach(it => { if (it && !it.revealed && (it.unknownTo || []).length && !seen.has(igNorm(it.title || it.summary))) { out.push({ id: 'P:' + (it.id || it.title), text: String(it.summary || it.title || ''), knownBy: (it.knownBy || []).map(String), unknownTo: (it.unknownTo || []).map(String), source: 'plot' }); seen.add(igNorm(it.title || it.summary)); } }));
  return out.filter(s => igTokens(s.text).length >= 2).slice(0, 40);
}
function igItemKey(noun, owner) { return igNorm(noun) + (owner ? '@' + igNorm(owner) : ''); }
function igWarn(list, w) { list.push(Object.assign({ id: 'W' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), sev: 'P2', status: 'open', cls: '' }, w)); }
const IG_PAIN_RE = igW('đau|nhói|nhăn mặt|khập khiễng|loạng choạng|cắn răng|rên|thở dốc|băng bó|quấn băng|gượng|tê|buốt|nhức|run rẩy|nhăn nhó|ôm lấy vết|lê chân|tập tễnh|yếu ớt|chống|xuýt xoa');
const IG_STRENUOUS_RE = igW('chạy|phi|nhảy|leo|đấm|đá|vác|xách nặng|đánh nhau|lao|đạp xe|bơi|múa|vật lộn|khuân');
const IG_INJURY_RE = igW('bị thương|chảy máu|trầy|xước|bầm tím|gãy|trật|bong gân|rạn|sưng|vết thương|bỏng|ngất|sốt|ốm|đau đầu|kiệt sức|mất máu|bị đâm|bị chém|bị đánh|trúng đạn|nôn');
const IG_SEVERE_RE = igW('gãy|bị đâm|bị chém|trúng đạn|mất máu|ngất|rạn|bong gân|trật');
const IG_HEAL_RE = igW('đã lành|lành hẳn|khỏi hẳn|hết đau|bình phục|hồi phục|tháo băng|không còn đau|tỉnh táo trở lại');
const IG_DEAD_ACT = igW('nói|cười|bước|chạy|đáp|hỏi|thở|gật|lắc|quay|nhìn|mỉm|khóc|thì thầm|hét|đứng|ngồi');
const IG_FLASH_RE = igW('hồi tưởng|ký ức|nhớ lại|trong mơ|giấc mơ|hồn ma|linh hồn|ảo ảnh|di ảnh|năm xưa|ngày trước|khi còn sống');
const IG_CAUSAL_RES = [
  { re: /(?:đột nhiên|bỗng nhiên|tự nhiên|bất ngờ)\s+(?:yêu|tha thứ|tin tưởng|hết giận|quên hết|đồng ý|hối hận|thay đổi hoàn toàn|trở nên tốt)/i, label: 'chuyển biến cảm xúc/thái độ không có nguyên nhân' },
  { re: /(?:đột nhiên|bỗng nhiên|tự nhiên)\s+(?:thức tỉnh|đột phá|thành thạo|biết cách|có được sức mạnh|giỏi)/i, label: 'tiến bộ năng lực không qua nỗ lực/nguyên nhân' },
  { re: /(?:đột nhiên|bỗng nhiên|tự nhiên|bất ngờ)\s+(?:có|nhận được|xuất hiện|sở hữu)\s+[^.]{0,30}(?:tiền|vàng|linh thạch|bạc|một khoản|tài sản)/i, label: 'tài nguyên tự xuất hiện không có nguồn' }
];
const IG_NEG_KNOW = /(?:không biết|chưa biết|không hay|mù tịt|không ngờ|không rõ|chưa hề biết|sợ bị|lo bị|nếu .{0,20}biết|đừng để|đừng cho|không hề hay|không được biết|bị qua mặt)/i;
const IG_REVEAL = /(?:kể cho|nói cho|tiết lộ cho|cho\s+\S+\s+biết|thú nhận với|nói với|bật mí cho|đưa .{0,15}xem)/i;
const IG_DUR = { 'giây': 1 / 3600, 'phút': 1 / 60, 'tiếng': 1, 'giờ': 1, 'ngày': 24, 'tuần': 168, 'tháng': 720 };
const IG_NUM = { 'một': 1, 'hai': 2, 'ba': 3, 'bốn': 4, 'năm': 5, 'sáu': 6, 'bảy': 7, 'tám': 8, 'chín': 9, 'mười': 10, 'vài': 3, 'mấy': 3, 'nửa': 0.5 };
function igDurationHours(s) {
  const t = String(s || '').toLowerCase();
  if (/(?:ngay lập tức|chớp mắt|tức thì|trong nháy mắt|chỉ trong giây lát)/.test(t)) return 0.01;
  const m = /(\d+(?:[.,]\d+)?|một|hai|ba|bốn|năm|sáu|bảy|tám|chín|mười|vài|mấy|nửa)\s*(giây|phút|tiếng|giờ|ngày|tuần|tháng)\b/.exec(t);
  if (!m) return null; const n = /^\d/.test(m[1]) ? parseFloat(m[1].replace(',', '.')) : IG_NUM[m[1]]; return n * IG_DUR[m[2]];
}
/* Tài nguyên dạng số (tiền/linh thạch…): theo dõi số dư của từng nhân vật khi văn bản NÊU số; chi vượt số dư đã biết -> P1. Không tự bịa số dư. */
const IG_MONEY_RE = /(\d+(?:[.,]\d+)?|một|hai|ba|bốn|năm|sáu|bảy|tám|chín|mười)\s*(tỷ|triệu|nghìn|ngàn|trăm)?\s*(đồng|tệ|vàng|bạc|linh thạch|đô|usd|xu)(?![\p{L}])/iu;
const IG_MULT = { 'tỷ': 1e9, 'triệu': 1e6, 'nghìn': 1e3, 'ngàn': 1e3, 'trăm': 100 };
const IG_GAIN_RE = igW('nhận|được|kiếm|thu về|trúng|nhặt|lãnh|thu được'), IG_SPEND_RE = igW('trả|tiêu|chi|mua|nộp|mất|nhả|đóng tiền|thanh toán|đưa|biếu|trả giá');
const IG_BAL_RE = igW('còn|có trong ví|sở hữu|chỉ có|đang có|trong ví có');
function igMoney(sentence) { const m = IG_MONEY_RE.exec(sentence); if (!m) return null; const n = /^\d/.test(m[1]) ? parseFloat(m[1].replace(',', '.')) : IG_NUM[m[1].toLowerCase()]; if (!(n >= 0)) return null; return { amount: n * (m[2] ? IG_MULT[m[2].toLowerCase()] : 1), unit: m[3].toLowerCase(), index: m.index }; }
/* Quét MỘT đoạn văn (scene) trên sổ L (bị biến đổi tại chỗ). ctx: {names, chapter, scene, deadNames, restoreOnly}. Trả {violations, touched:Set, knowledgeChanges, injuriesNew} */
function igScanText(text, L, ctx) {
  const c = ctx || {}, names = c.names || [], out = { violations: [], touched: new Set(), knowledgeChanges: [], injuriesNew: [], itemEvents: 0 };
  const at = { chapter: c.chapter || 0, scene: c.scene || '' };
  const V = (sev, cls, msg, sentence, extra) => out.violations.push(Object.assign({ sev, cls, msg, evidence: String(sentence || '').slice(0, 200), chapter: at.chapter, scene: at.scene }, extra || {}));
  const sents = igSentences(text); let lastNamed = '', lastPi = -1;
  const dead = new Map((c.deadNames || []).map(n => [igNorm(n), n]));
  const secrets = L.secrets || [];
  sents.forEach((o, si) => {
    const s = o.s, sn = igNorm(s), nm = igFindNames(sn, names);
    if (o.pi !== lastPi) { lastNamed = ''; lastPi = o.pi; }
    const subj = nm.length ? nm[0].n.name : (/\b(?:cô|anh|hắn|nàng|chàng|gã|cậu|bà|ông|y|chị|em)\b/i.test(s) ? lastNamed : '');
    if (nm.length) lastNamed = nm[0].n.name;
    /* P0: nhân vật đã chết hành động */
    dead.forEach((orig, dn) => { if (sn.includes(dn) && IG_DEAD_ACT.test(s) && !IG_FLASH_RE.test(s) && new RegExp('(?:^|\\s)' + orig.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s+(?:' + IG_DEAD_ACT.source + ')', 'i').test(s)) V('P0', 'dead_acts', orig + ' đã chết (Canon) nhưng đang hành động/nói trong cảnh', s); });
    /* vật dụng */
    for (const A of IG_ITEM_RES) {
      const m = A.re.exec(s); if (!m) continue;
      const noun = m[2].toLowerCase(), ownerRaw = m[3] || '';
      const ownerN = ownerRaw ? (igFindNames(igNorm(ownerRaw), names)[0] || null) : null;
      let holder = subj; if (A.k === 'transferred') { const to = /cho\s+([^.,;!?”"]+)/i.exec(s.slice(m.index + m[0].length)); const tn = to ? igFindNames(igNorm(to[1]), names)[0] : null; holder = tn ? tn.n.name : ''; }
      const owner = ownerN ? ownerN.n.name : '';
      const keyHolder = owner || (A.k === 'transferred' ? '' : holder);
      let key = igItemKey(noun, keyHolder), it = L.items[key];
      if (!it && !keyHolder) { const alt = Object.keys(L.items).find(k => k.startsWith(igItemKey(noun, '') + '@') && (!holder || (L.items[k].holder || '') === holder)); if (alt) { key = alt; it = L.items[alt]; } }
      const unknownOwner = !keyHolder, sevRep = unknownOwner ? 'P2' : 'P1';
      const st0 = it ? it.status : null, name = noun + (keyHolder ? ' của ' + keyHolder : '');
      out.itemEvents++;
      if (it && it.locked && ['destroyed', 'lost'].includes(it.status) && ['equipped', 'taken', 'used', 'removed', 'placed'].includes(A.k)) { V('P0', 'item_locked_conflict', name + ' bị khóa Canon ở trạng thái "' + it.status + '" nhưng lại được ' + A.k, s, { itemKey: key }); break; }
      if (A.k === 'removed' && st0 === 'removed') V(sevRep, 'item_repeat', 'tháo lại ' + name + ' khi đã tháo (chưa đeo lại)', s, { itemKey: key });
      else if (A.k === 'equipped' && st0 === 'equipped' && !/(?:chỉnh|sửa|kéo lại|siết)/i.test(s)) V('P2', 'item_repeat', 'đeo/mặc ' + name + ' khi đang đeo', s, { itemKey: key });
      else if (st0 === 'destroyed' && ['equipped', 'taken', 'used', 'removed', 'placed'].includes(A.k)) V(it.confirmed ? 'P0' : 'P1', 'item_destroyed', name + ' đã bị phá hủy trước đó nhưng lại được ' + (A.k === 'used' ? 'dùng' : A.k), s, { itemKey: key });
      else if (st0 === 'lost' && ['equipped', 'used'].includes(A.k)) V('P2', 'item_lost', name + ' đã mất/rơi nhưng được dùng lại mà chưa nhặt/tìm lại', s, { itemKey: key });
      else if (st0 === 'placed' && ['equipped', 'used', 'removed'].includes(A.k) && !/(?:nhặt|cầm lên|lấy lại)/i.test(s)) V('P2', 'item_placed_used', name + ' đã đặt ở "' + (it.location || '?') + '" nhưng dùng/đeo/tháo mà chưa cầm lại', s, { itemKey: key });
      else if (st0 === 'removed' && A.k === 'used') V('P2', 'item_removed_used', name + ' đã tháo ra nhưng vẫn được dùng như đang đeo', s, { itemKey: key });
      const ns = IG_ITEM_STATUS[A.k];
      if (ns || A.k === 'used') {
        const nit = it || { itemId: 'I' + (Object.keys(L.items).length + 1), name: noun, owner: owner || '', holder: keyHolder || holder || '', location: '', condition: 'ok', status: 'carried', history: [] };
        if (ns) { nit.status = ns; if (A.k === 'placed') nit.location = igLoc(s, m.index + m[0].length - 1) || nit.location; if (A.k === 'transferred') { nit.holder = holder || nit.holder; nit.location = ''; } else if (holder) nit.holder = holder; if (A.k === 'destroyed') nit.condition = 'destroyed'; }
        nit.lastChangedAt = { chapter: at.chapter, scene: at.scene, ts: c.ts || 0 }; nit.sourceScene = at.scene; nit.history = (nit.history || []).concat([{ a: A.k, ch: at.chapter, sc: at.scene }]).slice(-IG_CAPS.history);
        L.items[key] = nit; out.touched.add(key);
        if (subj) { const ch = L.characters[subj] || (L.characters[subj] = {}); if (['equipped', 'removed'].includes(A.k)) ch.currentClothing = (ch.currentClothing || {}), ch.currentClothing[noun] = A.k === 'equipped' ? 'đang mang' : 'đã tháo'; }
      }
      break;
    }
    /* chấn thương/thể trạng */
    if (subj && IG_INJURY_RE.test(s) && !/(?:không (?:bị|sao)|chưa bị|suýt)/i.test(s)) {
      const sev = IG_SEVERE_RE.test(s) ? 'severe' : 'mild', cur = L.injuries[subj];
      if (IG_HEAL_RE.test(s)) { if (cur) cur.healed = true; }
      else if (!cur || cur.healed) { L.injuries[subj] = { name: subj, desc: s.slice(0, 160), severity: sev, chapter: at.chapter, scene: at.scene, healed: false }; out.injuriesNew.push(subj); }
    } else if (subj && L.injuries[subj] && IG_HEAL_RE.test(s)) L.injuries[subj].healed = true;
    if (subj && L.injuries[subj] && !L.injuries[subj].healed && IG_STRENUOUS_RE.test(s) && !(c.skipInjuryCheckSentence === s)) {
      const near = [sents[si - 1], o, sents[si + 1]].filter(Boolean).map(x => x.s).join(' ');
      const fresh = L.injuries[subj].chapter === at.chapter && L.injuries[subj].scene === at.scene && out.injuriesNew.includes(subj) && L.injuries[subj].desc === s.slice(0, 160);
      if (!fresh && !IG_PAIN_RE.test(near)) V(L.injuries[subj].severity === 'severe' && L.injuries[subj].chapter >= at.chapter - 1 ? 'P1' : 'P2', 'injury_ignored', subj + ' đang ' + (L.injuries[subj].severity === 'severe' ? 'bị thương nặng' : 'bị thương/ốm') + ' (chương ' + L.injuries[subj].chapter + ') nhưng hoạt động mạnh mà không có dấu hiệu đau/hạn chế', s, { who: subj });
    }
    /* ranh giới tri thức */
    secrets.forEach(sec => {
      if (!sec.unknownTo || !sec.unknownTo.length) return;
      const toks = igTokens(sec.text), set = new Set(sn.split(' ')); let hit = 0; toks.forEach(t => { if (set.has(t)) hit++; });
      if (toks.length < 2 || hit < Math.max(2, Math.ceil(toks.length * 0.6))) return;
      const un = sec.unknownTo.find(u => sn.includes(igNorm(u)) || (subj && igNorm(subj) === igNorm(u)));
      if (IG_REVEAL.test(s) && !IG_NEG_KNOW.test(s)) { const to = /(?:cho|với)\s+([^.,;!?”"]+)/i.exec(s); const tn = to ? igFindNames(igNorm(to[1]), names)[0] : null; if (tn) { if (!sec.knownBy.includes(tn.n.name)) sec.knownBy.push(tn.n.name); sec.unknownTo = sec.unknownTo.filter(u => igNorm(u) !== tn.n.norm); out.knowledgeChanges.push({ who: tn.n.name, secret: sec.id, text: sec.text.slice(0, 80) }); return; } }
      if (un && !IG_NEG_KNOW.test(s)) V('P1', 'knowledge_leak', un + ' chưa được biết "' + sec.text.slice(0, 70) + '" nhưng câu này cho thấy đã biết/nhắc tới', s, { secretId: sec.id, who: un });
    });
    /* tài nguyên số */
    if (subj) { const mo = igMoney(s); if (mo) {
      const ch = L.characters[subj] || (L.characters[subj] = {}), res = ch.resources || (ch.resources = {}), bal = res[mo.unit];
      if (IG_BAL_RE.test(s)) res[mo.unit] = mo.amount;
      else if (IG_SPEND_RE.test(s) && !IG_GAIN_RE.test(s)) { if (bal != null && mo.amount > bal) V('P1', 'resource_overdraw', subj + ' chi ' + mo.amount + ' ' + mo.unit + ' nhưng số dư đã biết chỉ còn ' + bal, s, { who: subj }); if (bal != null) res[mo.unit] = Math.max(0, bal - mo.amount); }
      else if (IG_GAIN_RE.test(s)) res[mo.unit] = (bal || 0) + mo.amount;
    } }
    /* nhân quả */
    IG_CAUSAL_RES.forEach(r => { if (r.re.test(s)) V('P2', 'causal_gap', r.label, s); });
  });
  return out;
}
/* ---------- 3) TIMING / TRAVEL ---------- */
function igTravelCheck(st, scenes, texts) {
  const rules = (st && st.integrity && st.integrity.settings && st.integrity.settings.travelRules) || [], out = [];
  if (!rules.length) return out;
  const match = (a, b, r) => { const x = igNorm(a), y = igNorm(b), f = igNorm(r.from), t = igNorm(r.to); return (x.includes(f) && y.includes(t)) || (x.includes(t) && y.includes(f)); };
  for (let i = 1; i < scenes.length; i++) {
    const a = scenes[i - 1] || {}, b = scenes[i] || {}; if (!a.location || !b.location) continue;
    const r = rules.find(r0 => r0 && r0.from && r0.to && match(a.location, b.location, r0)); if (!r) continue;
    const head = String(texts[i] || '').slice(0, 500), el = igDurationHours(head + ' ' + (b.time || ''));
    const min = Number(r.minHours) || 0; if (!min) continue;
    if (el == null) out.push({ sev: 'P2', cls: 'travel_time', msg: 'Di chuyển ' + r.from + ' ↔ ' + r.to + ' cần ≥' + min + ' giờ nhưng scene ' + (b.id || i + 1) + ' không nêu thời gian trôi qua', evidence: head.slice(0, 120), scene: b.id });
    else if (el < min * 0.5) out.push({ sev: 'P1', cls: 'travel_time', msg: 'Đi ' + r.from + ' ↔ ' + r.to + ' cần ≥' + min + ' giờ nhưng chỉ ' + (el < 1 ? Math.round(el * 60) + ' phút' : el + ' giờ') + ' trôi qua', evidence: head.slice(0, 120), scene: b.id });
  }
  scenes.forEach((sc, i) => { igSentences(texts[i] || '').forEach(o => { const sn = igNorm(o.s); rules.forEach(r => { if (!r || !r.to || !/(?:den noi|toi noi|da toi|da den|toi duoc|den duoc)/.test(sn) || !sn.includes(igNorm(r.to))) return; const el = igDurationHours(o.s); const min = Number(r.minHours) || 0; if (el != null && min && el < min * 0.5) out.push({ sev: 'P1', cls: 'travel_time', msg: 'Đến ' + r.to + ' sau ' + (el < 1 ? Math.round(el * 60) + ' phút' : el + ' giờ') + ' trong khi tuyến cần ≥' + min + ' giờ', evidence: o.s.slice(0, 140), scene: sc && sc.id }); }); }); });
  return out;
}
/* ---------- 4) PIPELINE HELPERS (kết hợp sự kiện Canon) ---------- */
function igBuildEvents(chapter, scenes, texts, ledgerEvents, beatLedger, outlineItems, names) {
  const ev = []; let prev = null;
  scenes.forEach((sc, i) => {
    const t = texts[i], written = !!(t && String(t).trim());
    const parts = igFindNames(igNorm(t || ''), names).map(x => x.n.name); const part = Array.from(new Set((Array.isArray(sc.characters) ? sc.characters : []).concat(parts))).slice(0, 10);
    const e = { eventId: 'E' + chapter + '-' + (sc.id || ('S' + (i + 1))), chapterId: chapter, sceneId: sc.id || ('S' + (i + 1)), timestamp: String(sc.time || '').slice(0, 60), location: String(sc.location || '').slice(0, 80), participants: part,
      eventDescription: String(sc.purpose || (Array.isArray(sc.beats) ? sc.beats[0] : '') || '').slice(0, 240), cause: prev ? { after: prev.eventId, reason: String(sc.mustChange || '').slice(0, 160) } : { after: null, reason: String(sc.mustChange || '').slice(0, 160) },
      consequence: String(sc.handoff || '').slice(0, 200), knowledgeChanges: (ledgerEvents.knowledge[sc.id] || []).slice(0, 6), involvedItems: Array.from(ledgerEvents.items[sc.id] || []).slice(0, 12), status: written ? 'established' : 'planned', sourceReference: { chapter, scene: sc.id || ('S' + (i + 1)), words: written ? countWords(t) : 0 } };
    ev.push(e); if (written) prev = e;
  });
  (Array.isArray(outlineItems) ? outlineItems : []).forEach((txt, k) => { const b = beatLedger && beatLedger[k + 1]; ev.push({ eventId: 'O' + chapter + '-' + (k + 1), chapterId: chapter, sceneId: b && b.sceneId || '', timestamp: '', location: '', participants: [], eventDescription: String(txt).slice(0, 240), cause: { after: null, reason: '' }, consequence: '', knowledgeChanges: [], involvedItems: [], status: b && b.done ? 'established' : 'planned', sourceReference: { chapter, outlineItem: k + 1 } }); });
  return ev;
}
function igPromptBlock(st, scene, chapterNumber, L, policy) {
  if (!igEnabled(st)) return ''; const lines = [];
  const chars = new Set((Array.isArray(scene && scene.characters) ? scene.characters : []).map(igNorm));
  const relevantItems = Object.values((L && L.items) || {}).filter(it => it && it.status && (!chars.size || !it.holder || chars.has(igNorm(it.holder)) || (it.owner && chars.has(igNorm(it.owner))) || ((it.lastChangedAt || {}).chapter || 0) >= (chapterNumber || 0) - 2) && ['removed', 'placed', 'lost', 'destroyed', 'equipped', 'transferred'].includes(it.status)).slice(-12);
  relevantItems.forEach(it => lines.push('- ' + it.name + (it.owner ? ' (của ' + it.owner + ')' : '') + ': ' + ({ removed: 'ĐÃ THÁO (không tháo lại; muốn dùng phải cầm/đeo lại có hành động)', equipped: 'ĐANG MANG/ĐEO', placed: 'ĐÃ ĐẶT' + (it.location ? ' ở ' + it.location : '') + ' (phải cầm lên mới dùng được)', lost: 'ĐÃ MẤT/RƠI', destroyed: 'ĐÃ BỊ PHÁ HỦY (không còn dùng được)', transferred: 'ĐÃ CHUYỂN cho ' + (it.holder || '?') })[it.status]));
  Object.values((L && L.injuries) || {}).filter(x => x && !x.healed && (!chars.size || chars.has(igNorm(x.name)))).slice(0, 6).forEach(x => lines.push('- ' + x.name + ' đang ' + (x.severity === 'severe' ? 'BỊ THƯƠNG NẶNG' : 'bị thương/mệt') + ' (từ chương ' + x.chapter + '): "' + String(x.desc).slice(0, 90) + '" — hành động phải thể hiện hạn chế/đau cho tới khi lành.'));
  ((L && L.secrets) || []).filter(sc => sc.unknownTo && sc.unknownTo.some(u => !chars.size || chars.has(igNorm(u)))).slice(0, 5).forEach(sc => lines.push('- BÍ MẬT "' + sc.text.slice(0, 80) + '": ' + sc.unknownTo.filter(u => !chars.size || chars.has(igNorm(u))).join(', ') + ' CHƯA ĐƯỢC BIẾT — không để họ nói/hành động như đã biết.'));
  if (policy && policy.mode === 'hard') lines.push('- KẾT CỨNG: ngay sau sự kiện "' + policy.requiredFinalEvent.slice(0, 120) + '" phải DỪNG, không viết thêm cảnh/đoạn sau' + (policy.allowEpilogue ? ' (chỉ cho phép hậu kết ngắn, cấm: ' + (policy.forbiddenAfterEnding.join('; ') || 'mở thêm sự kiện mới') + ')' : '') + '.');
  else if (policy && policy.mode === 'soft') lines.push('- KẾT MỀM: hướng tới "' + policy.requiredFinalEvent.slice(0, 120) + '"; khi đã đạt thì khép chương, không kéo dài thêm.');
  if (!lines.length) return '';
  return 'TOÀN VẸN TRUYỆN (Canon đã diễn ra — KHÔNG mâu thuẫn, không tự đổi):\n' + lines.join('\n').slice(0, 1800);
}
function igSeedLedger(L, st, priorChapters, names) { /* truyện cũ chưa có sổ: nạp trạng thái từ đuôi chương trước, bỏ qua vi phạm */
  if (Object.keys(L.items).length || Object.keys(L.injuries).length) return;
  const last = (priorChapters || [])[(priorChapters || []).length - 1]; if (!last || !last.text) return;
  const ch = (priorChapters || []).length; igScanText(String(last.text).slice(-3500), L, { names, chapter: ch, scene: 'seed', deadNames: [] });
}
/* ---------- 5) ÁP DỤNG VÀO STATE (client) ---------- */
function igApplyChapterResult(st, chapterNumber, res, opts) {
  if (!st || !res || typeof res !== 'object') return { applied: false, reason: 'none' };
  const g = igEnsure(st), sig = String(res.signature || '') + ':' + String(res.textHash || '');
  if (g.applied[chapterNumber] && g.applied[chapterNumber].sig === sig) return { applied: false, reason: 'already' };
  if (g.snapshots[chapterNumber]) { const sn = g.snapshots[chapterNumber]; g.items = JSON.parse(JSON.stringify(sn.items || {})); g.injuries = JSON.parse(JSON.stringify(sn.injuries || {})); g.characters = JSON.parse(JSON.stringify(sn.characters || {})); (sn.secrets || []).forEach(s => { const x = g.secrets.find(y => y.id === s.id); if (x) { x.knownBy = (s.knownBy || []).slice(); x.unknownTo = (s.unknownTo || []).slice(); } }); }
  else { g.snapshots[chapterNumber] = { items: JSON.parse(JSON.stringify(g.items)), injuries: JSON.parse(JSON.stringify(g.injuries)), characters: JSON.parse(JSON.stringify(g.characters)), secrets: g.secrets.map(s => ({ id: s.id, knownBy: (s.knownBy || []).slice(), unknownTo: (s.unknownTo || []).slice() })) }; const ks = Object.keys(g.snapshots).map(Number).sort((a, b) => a - b); while (ks.length > IG_CAPS.snapshots) delete g.snapshots[ks.shift()]; }
  g.events = g.events.filter(e => e.chapterId !== chapterNumber); g.warnings = g.warnings.filter(w => w.chapter !== chapterNumber);
  const after = res.ledgerAfter || {}, conflicts = [];
  Object.keys(after.items || {}).forEach(k => { const nw = after.items[k], old = g.items[k]; if (old && (old.locked || old.confirmed) && old.status !== nw.status && ['destroyed', 'lost'].includes(old.status)) { conflicts.push({ sev: 'P0', cls: 'canon_overwrite_blocked', msg: 'Giữ Canon ' + (old.locked ? 'KHÓA' : 'đã xác nhận') + ': ' + old.name + ' = "' + old.status + '"; bản mới đề xuất "' + nw.status + '" bị chặn', chapter: chapterNumber, scene: nw.sourceScene || '' }); return; } if (old && (old.locked)) { return; } g.items[k] = Object.assign({}, nw, old && old.confirmed ? { confirmed: true } : {}); });
  Object.keys(after.injuries || {}).forEach(k => { const old = g.injuries[k]; if (old && old.locked) return; g.injuries[k] = after.injuries[k]; });
  Object.keys(after.characters || {}).forEach(k => { g.characters[k] = Object.assign({}, g.characters[k] || {}, after.characters[k]); });
  (after.secrets || []).forEach(s => { const x = g.secrets.find(y => y.id === s.id); if (x) { x.knownBy = (s.knownBy || []).slice(); x.unknownTo = (s.unknownTo || []).slice(); } });
  const keys = Object.keys(g.items); if (keys.length > IG_CAPS.items) keys.sort((a, b) => ((g.items[a].lastChangedAt || {}).chapter || 0) - ((g.items[b].lastChangedAt || {}).chapter || 0)).slice(0, keys.length - IG_CAPS.items).forEach(k => { if (!g.items[k].locked && !g.items[k].confirmed) delete g.items[k]; });
  (res.events || []).forEach(e => g.events.push(e)); if (g.events.length > IG_CAPS.events) g.events = g.events.slice(-IG_CAPS.events);
  (res.violations || []).concat(conflicts).forEach(v => igWarn(g.warnings, Object.assign({}, v, { chapter: v.chapter || chapterNumber })));
  if (g.warnings.length > IG_CAPS.warnings) g.warnings = g.warnings.slice(-IG_CAPS.warnings);
  if (res.ending) { g.ending = Object.assign({ chapter: chapterNumber }, res.ending); if (res.ending.status === 'reached' || res.ending.status === 'trimmed') { const pol = igEndingPolicy(st, null); if (pol.scope === 'story') g.endingReached = { chapter: chapterNumber, at: Date.now() }; else if (pol.source === 'author' && g.settings.endingPolicy) { g.settings.endingPolicy = null; g.ending.consumedPolicy = true; } } }
  g.applied[chapterNumber] = { sig, at: Date.now() };
  return { applied: true, violations: (res.violations || []).length + conflicts.length };
}
function igSyncFromChapters(st) {
  if (!st || !igEnabled(st) || !Array.isArray(st.chapters)) return 0; let n = 0;
  st.chapters.forEach((ch, i) => { const r = ch && ch.adaptiveStats && ch.adaptiveStats.integrity; if (!r || r.compact || !r.ledgerAfter) return; if (igApplyChapterResult(st, i + 1, r).applied) n++; ch.adaptiveStats.integrity = igCompact(r); });
  return n;
}
function igCompact(r) { return { compact: true, schema: r.schema, signature: r.signature, textHash: r.textHash, chapter: r.chapter, counts: r.counts, ending: r.ending ? { status: r.ending.status, mode: r.ending.mode, removedWords: r.ending.removedWords || 0 } : null, policy: r.policy || null, violations: (r.violations || []).slice(0, 12), events: (r.events || []).length }; }
function igConfirmChapter(st, chapterNumber) {
  const g = igEnsure(st); if (!g) return 0; let n = 0;
  g.events.forEach(e => { if (e.chapterId === chapterNumber && e.status === 'established') { e.status = 'confirmed'; n++; } });
  Object.values(g.items).forEach(it => { if (it && it.lastChangedAt && it.lastChangedAt.chapter === chapterNumber) it.confirmed = true; });
  return n;
}
/* Tác giả: accept | dismiss | reopen một cảnh báo; lock/unlock vật dụng/chấn thương; sửa trạng thái vật dụng. KHÔNG tự sửa mục đã khóa. */
function igSetWarningStatus(st, id, status) { const g = igEnsure(st), w = g.warnings.find(x => x.id === id); if (!w) return false; if (['open', 'accepted', 'dismissed'].includes(status)) { w.status = status; w.at = Date.now(); return true; } return false; }
function igLockItem(st, key, locked) { const g = igEnsure(st), it = g.items[key]; if (!it) return false; it.locked = !!locked; return true; }
function igEditItem(st, key, patch) { const g = igEnsure(st), it = g.items[key]; if (!it) return false; if (it.locked) return false; ['status', 'holder', 'location', 'condition', 'owner'].forEach(k => { if (patch && patch[k] != null) it[k] = String(patch[k]).slice(0, 60); }); it.confirmed = true; it.lastChangedAt = { chapter: (patch && patch.chapter) || (it.lastChangedAt && it.lastChangedAt.chapter) || 0, scene: 'author', ts: Date.now() }; return true; }
function igSetEndingPolicy(st, p) { const g = igEnsure(st); g.settings.endingPolicy = p && typeof p === 'object' ? { hardEnding: !!p.hardEnding, softEnding: !!p.softEnding && !p.hardEnding, requiredFinalEvent: String(p.requiredFinalEvent || '').slice(0, 300), forbiddenAfterEnding: (Array.isArray(p.forbiddenAfterEnding) ? p.forbiddenAfterEnding : String(p.forbiddenAfterEnding || '').split(/[;|]/)).map(x => String(x).trim()).filter(Boolean).slice(0, 12), allowEpilogue: !!p.allowEpilogue, scope: p.scope === 'story' ? 'story' : 'chapter' } : null; if (!p) delete g.endingReached; return g.settings.endingPolicy; }
function igSummary(st) {
  const g = st && st.integrity; if (!g) return { enabled: igEnabled(st), events: 0, items: 0, open: { P0: 0, P1: 0, P2: 0 }, ending: null };
  const open = { P0: 0, P1: 0, P2: 0 }; (g.warnings || []).forEach(w => { if (w.status === 'open' || !w.status) open[w.sev] = (open[w.sev] || 0) + 1; });
  return { enabled: igEnabled(st), events: (g.events || []).length, items: Object.keys(g.items || {}).length, injuries: Object.values(g.injuries || {}).filter(x => !x.healed).length, secrets: (g.secrets || []).length, open, ending: g.ending || null, policy: igEndingPolicy(st, null) };
}
/* Bản gọn gửi job nền: không gửi lịch sử/sự kiện cũ, chỉ sổ trạng thái + thiết lập. */
function igSlimForJob(g) {
  if (!g || typeof g !== 'object') return null;
  return { schema: g.schema || IG_SCHEMA, settings: g.settings || {}, items: g.items || {}, injuries: g.injuries || {}, characters: g.characters || {}, secrets: g.secrets || [], endingReached: g.endingReached || null, events: [], warnings: [], applied: {}, snapshots: {} };
}
/* Điểm vào cho pipeline: dựng sổ làm việc + tiện ích cho từng scene. */
function igPipelineSetup(st, priorChapters, extraTexts) {
  if (!igEnabled(st)) return null;
  const names = igKnownNames(st, []), L = igLedgerFrom(st, (priorChapters || []).length + 1), policy = igEndingPolicy(st, extraTexts);
  igSeedLedger(L, st, priorChapters, names);
  const deadNames = (Array.isArray(st.characters) ? st.characters : []).filter(c => c && c.dead && c.name).map(c => c.name);
  return { names, L, policy, deadNames, violations: [], events: { items: {}, knowledge: {} }, sceneTexts: [], scenesOut: [], endingHit: false, endingInfo: null };
}
function igAfterScene(ctx, scene, text, chapterNumber) {
  if (!ctx || !text) return { violations: [] };
  const sid = scene && scene.id || '';
  const names = ctx.names.concat(igKnownNames(null, (scene && scene.characters) || []).filter(n => !ctx.names.some(x => x.norm === n.norm)));
  const r = igScanText(text, ctx.L, { names, chapter: chapterNumber, scene: sid, deadNames: ctx.deadNames, ts: Date.now() });
  ctx.violations = ctx.violations.concat(r.violations); ctx.events.items[sid] = r.touched; ctx.events.knowledge[sid] = r.knowledgeChanges;
  return r;
}
function igFinalize(ctx, st, chapterNumber, graphScenes, pieces, pieceScene, beatLedger, outlineItems, finalText) {
  if (!ctx) return null;
  const texts = graphScenes.map((_, i) => { const k = pieceScene.indexOf(i); return k >= 0 ? pieces[k] : ''; });
  const trav = igTravelCheck(st, graphScenes, texts).map(v => Object.assign({ chapter: chapterNumber }, v));
  const events = igBuildEvents(chapterNumber, graphScenes, texts, ctx.events, beatLedger, outlineItems, ctx.names);
  const viol = ctx.violations.concat(trav);
  viol.forEach(v => { const e = events.find(x => x.sceneId === v.scene); if (e && ['P0', 'P1'].includes(v.sev) && e.status === 'established') e.status = 'contradicted'; });
  const cnt = { P0: 0, P1: 0, P2: 0 }; viol.forEach(v => { cnt[v.sev] = (cnt[v.sev] || 0) + 1; });
  return { schema: IG_SCHEMA, signature: 'ig1:' + chapterNumber + ':' + events.length, textHash: String(finalText ? igHash(finalText) : ''), chapter: chapterNumber, violations: viol.slice(0, 60), counts: cnt, events, ledgerAfter: { items: ctx.L.items, injuries: ctx.L.injuries, characters: ctx.L.characters, secrets: ctx.L.secrets.map(s => ({ id: s.id, knownBy: s.knownBy, unknownTo: s.unknownTo })) }, ending: ctx.endingInfo || (ctx.policy.mode !== 'none' ? { status: 'not_reached', mode: ctx.policy.mode } : null), policy: ctx.policy.mode === 'none' ? null : { mode: ctx.policy.mode, requiredFinalEvent: ctx.policy.requiredFinalEvent, forbiddenAfterEnding: ctx.policy.forbiddenAfterEnding, allowEpilogue: ctx.policy.allowEpilogue, scope: ctx.policy.scope, source: ctx.policy.source } };
}
function igHash(s) { s = String(s || ''); let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0; return (h >>> 0).toString(36) + ':' + s.length; }
/* Cổng dùng chung cho mọi đường sinh (Local/Continue/Regenerate/Background/top-up): true nếu KẾT CỨNG đã đạt và không cho hậu kết. */
function igHardStopReached(st, text, extraTexts) {
  if (!igEnabled(st)) return false; const pol = igEndingPolicy(st, extraTexts || [st && st.chapterOutline, st && st.nextChapterHint, st && st.directive]);
  if (pol.mode !== 'hard' || pol.allowEpilogue) return false; return igEndingMatch(text, pol).reached;
}
/* Đường Local/legacy (không qua pipeline scene): cắt phần sau điểm kết cứng. Trả {text, trimmed, removed, removedWords}. */
function igEnforceLocalText(st, text, extraTexts) {
  const r = { text: String(text || ''), trimmed: false, removed: '', removedWords: 0 };
  if (!igEnabled(st)) return r; const pol = igEndingPolicy(st, extraTexts || [st && st.chapterOutline, st && st.nextChapterHint, st && st.directive]);
  if (pol.mode !== 'hard') return r; const en = igEnforceEnding(r.text, pol);
  if (en.status === 'trimmed') { r.text = en.text; r.trimmed = true; r.removed = en.removed; r.removedWords = en.removedWords; }
  return r;
}
// <<SHARED-CORE:END>>
// V12.3: hard cap để mục tiêu 5.000 từ không biến thành 8.000+ từ.

function stripFences(raw) {
  return String(raw || "")
    /* V14.1.7: model có thinking đôi khi chèn <think>…</think> vào content -> JSON hậu kỳ "không đọc được". */
    .replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, "")
    .replace(/```(?:json|JSON)?/g, "")
    .replace(/```/g, "")
    .replace(/\uFEFF/g, "")
    .trim();
}

/* ===== JSON parser v9.3 =====
 * Các lỗi cũ đã sửa:
 *  - Không còn đổi “ ” thành " toàn cục (làm hỏng JSON hợp lệ có thoại trong chuỗi).
 *  - Không còn "rơi" vào mảng/object con bên trong khi mảng/object ngoài bị hỏng hoặc bị cắt
 *    (trước đây trả về mảng relationships:[] rồi coi là thành công -> không cập nhật gì mà không báo lỗi).
 *  - Sửa lỗi cú pháp nhẹ: xuống dòng thô trong chuỗi, dấu phẩy thừa, dấu " lồng trong chuỗi.
 *  - Cứu phần JSON bị cắt bằng cách đóng ngoặc tại dấu phẩy hợp lệ gần nhất.
 *  - Kiểm tra khóa bắt buộc: JSON đúng cú pháp nhưng sai cấu trúc = thất bại (không còn im lặng bỏ qua).
 */
function fixJsonSyntax(s, healQuotes) {
  let out = "", inStr = false, esc = false;
  const nextSig = (k) => { while (k < s.length && /\s/.test(s[k])) k++; return s[k]; };
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) { out += c; esc = false; continue; }
      if (c === "\\") { out += c; esc = true; continue; }
      if (c === '"') {
        if (healQuotes) {
          const nx = nextSig(i + 1);
          if (!(nx === undefined || nx === "," || nx === ":" || nx === "}" || nx === "]")) { out += '\\"'; continue; }
        }
        inStr = false; out += c; continue;
      }
      if (c === "\n") { out += "\\n"; continue; }
      if (c === "\r") continue;
      if (c === "\t") { out += "\\t"; continue; }
      if (c.charCodeAt(0) < 32) continue;
      out += c; continue;
    }
    if (c === '"') { inStr = true; out += c; continue; }
    if (c === "}" || c === "]") out = out.replace(/,\s*$/, "");
    out += c;
  }
  return out;
}

function tryParse(s) {
  try { return { ok: true, value: JSON.parse(s), method: "direct" }; } catch (_) {}
  try { return { ok: true, value: JSON.parse(fixJsonSyntax(s, false)), method: "loose" }; } catch (_) {}
  try { return { ok: true, value: JSON.parse(fixJsonSyntax(s, true)), method: "loose+quote" }; } catch (_) {}
  try { return { ok: true, value: JSON.parse(fixJsonSyntax(s.replace(/[“”]/g, '"'), true)), method: "loose+curly" }; } catch (_) {}
  return { ok: false };
}

/* Chỉ trả các ứng viên NGOÀI CÙNG. Ứng viên chưa đóng (bị cắt) sẽ nuốt phần còn lại, không quét vào bên trong. */
function scanTop(s, open) {
  const close = open === "[" ? "]" : "}";
  const res = [];
  let i = 0;
  while (i < s.length) {
    const st = s.indexOf(open, i);
    if (st < 0) break;
    let depth = 0, inStr = false, esc = false, end = -1;
    for (let j = st; j < s.length; j++) {
      const c = s[j];
      if (inStr) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') inStr = false; continue; }
      if (c === '"') { inStr = true; continue; }
      if (c === open) depth++;
      else if (c === close) { depth--; if (depth === 0) { end = j; break; } }
    }
    if (end < 0) { res.push({ text: s.slice(st), complete: false }); break; }
    res.push({ text: s.slice(st, end + 1), complete: true });
    i = end + 1;
  }
  return res;
}

function parseJsonLoose(raw, open) {
  const s = stripFences(raw);
  if (!s) return { value: null, method: "", truncated: "" };
  const whole = tryParse(s);
  if (whole.ok) return { value: whole.value, method: whole.method, truncated: "" };
  let truncated = "";
  for (const c of scanTop(s, open)) {
    if (c.complete) { const t = tryParse(c.text); if (t.ok) return { value: t.value, method: t.method + "-extract", truncated: "" }; }
    else truncated = c.text;
  }
  return { value: null, method: "", truncated };
}

/* JSON bị cắt: thử đóng ngoặc tại từng dấu phẩy (từ cuối ngược lên) tới khi parse được. */
function salvageTruncated(text) {
  const stack = []; let inStr = false, esc = false; const points = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') { inStr = true; continue; }
    if (c === "{") stack.push("}");
    else if (c === "[") stack.push("]");
    else if (c === "}" || c === "]") stack.pop();
    else if (c === "," && stack.length) points.push({ pos: i, closers: stack.slice().reverse().join("") });
  }
  for (let k = points.length - 1; k >= Math.max(0, points.length - 300); k--) {
    const p = points[k];
    const t = tryParse(text.slice(0, p.pos) + p.closers);
    if (t.ok) return t.value;
  }
  return null;
}

/* Cứu từng object hoàn chỉnh trong mảng; đếm object hỏng thay vì âm thầm bỏ. */
function repairTruncatedArray(raw) {
  const s = stripFences(raw);
  const start = s.indexOf("[");
  if (start < 0) return { items: [], dropped: 0 };
  const out = []; let dropped = 0;
  let i = start + 1;
  while (i < s.length) {
    while (i < s.length && /[\s,]/.test(s[i])) i++;
    if (s[i] !== "{") break;
    const objStart = i;
    let depth = 0, inStr = false, esc = false;
    for (; i < s.length; i++) {
      const c = s[i];
      if (inStr) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') inStr = false; continue; }
      if (c === '"') { inStr = true; continue; }
      if (c === "{") depth++;
      else if (c === "}") {
        depth--;
        if (depth === 0) {
          const t = tryParse(s.slice(objStart, i + 1));
          if (t.ok && t.value && typeof t.value === "object") out.push(t.value); else dropped++;
          i++;
          break;
        }
      }
    }
    if (depth !== 0) break;
  }
  return { items: out, dropped };
}

const isPlainObj = (x) => x && typeof x === "object" && !Array.isArray(x);

function parseArray(raw) {
  const r = parseJsonLoose(raw, "[");
  let v = r.value, method = r.method;
  if (v && !Array.isArray(v) && typeof v === "object") {
    const arr = Object.values(v).find(x => Array.isArray(x));
    if (arr) { v = arr; method += "+unwrap"; }
    else if (v.name || v.description) { v = [v]; method += "+single"; }
    else v = null;
  }
  if (Array.isArray(v)) {
    const items = v.filter(isPlainObj);
    return { items, valid: true, repaired: false, method, dropped: v.length - items.length, truncated: false };
  }
  let items = [], dropped = 0, method2 = "";
  if (r.truncated) {
    const sv = salvageTruncated(r.truncated);
    if (Array.isArray(sv)) { items = sv.filter(isPlainObj); method2 = "salvage"; }
  }
  if (!items.length) {
    const rp = repairTruncatedArray(r.truncated || raw);
    items = rp.items; dropped = rp.dropped; method2 = "object-by-object";
  }
  return { items, valid: items.length > 0, repaired: items.length > 0, method: items.length ? method2 : "", dropped, truncated: !!r.truncated };
}

function parseObjectDetailed(raw, keys) {
  const ok = (v) => isPlainObj(v) && (!keys || !keys.length || keys.some(k => k in v) || Object.keys(v).length === 0);
  const r = parseJsonLoose(raw, "{");
  let v = r.value;
  if (Array.isArray(v)) v = v.find(isPlainObj) || null;
  if (isPlainObj(v) && !ok(v)) { const inner = Object.values(v).find(ok); if (inner) v = inner; }
  if (ok(v)) return { obj: v, method: r.method };
  if (r.truncated) { const sv = salvageTruncated(r.truncated); if (ok(sv)) return { obj: sv, method: "salvage" }; }
  return { obj: null, method: "" };
}

function chunkText(text, maxChars = 14000, overlap = 900) {
  const s = String(text || "");
  if (s.length <= maxChars) return [s];
  const chunks = [];
  let start = 0;
  while (start < s.length) {
    let end = Math.min(s.length, start + maxChars);
    if (end < s.length) {
      const cut = s.lastIndexOf("\n", end);
      if (cut > start + maxChars * 0.65) end = cut;
    }
    chunks.push(s.slice(start, end));
    if (end >= s.length) break;
    start = Math.max(0, end - overlap);
  }
  return chunks;
}
function representativeText(text, maxChars = 42000) {
  const s = String(text || "");
  if (s.length <= maxChars) return s;
  const part = Math.floor(maxChars / 3);
  return s.slice(0, part) + "\n\n[...ĐOẠN GIỮA... ]\n\n" + s.slice(Math.floor((s.length - part) / 2), Math.floor((s.length + part) / 2)) + "\n\n[...ĐOẠN CUỐI... ]\n\n" + s.slice(-part);
}

const SYSTEM_PROMPT = [
  "Bạn là tiểu thuyết gia Việt Nam chuyên viết tiểu thuyết dài kỳ.",
  "Khi viết văn xuôi, ưu tiên tuyệt đối tiếng Việt tự nhiên, mạch câu mượt và nhất quán; không viết theo kiểu dịch máy.",
  "Giữ continuity: nhân vật, xưng hô, POV, thì kể, thời gian, địa điểm, kiến thức, quan hệ, vật phẩm, năng lực và nguyên nhân-hệ quả phải nhất quán.",
  "Ưu tiên cảnh cụ thể, hành động, giác quan, đối thoại tự nhiên và nội tâm thể hiện qua hành vi; tránh sáo ngữ, giải thích dài dòng, lặp cấu trúc câu và lặp tính từ.",
  "Không cố thay từ chỉ để tránh lặp khi việc lặp là tự nhiên. Tính tự nhiên của tiếng Việt quan trọng hơn việc né một từ.",
  "ĐƯỢC TỰ DO thêm cảnh phụ, hội thoại, nội tâm, giác quan, chi tiết đời thường để chương tự nhiên và dài hơn; KHÔNG tự tạo biến cố lớn, lore, nhân vật quan trọng, arc mới hay thông tin để dành cho chương sau.",
  "CHARACTER DATABASE là nguồn sự thật: không tự đổi thân phận, vai trò, tính cách, quan hệ hoặc lịch sử đã được xác nhận; nếu chưa biết thì để mở thay vì bịa.",
  "Mệnh lệnh/gợi ý trực tiếp của người dùng cho chương hiện tại phải được triển khai đầy đủ; không thay thế bằng một tuyến truyện khác chỉ vì AI thấy tuyến đó thú vị hơn.",
  "Trước khi viết, phải lập kế hoạch nội bộ theo Story Control Layer: khóa canon, giới hạn 1–3 sự kiện, kiểm tra nhân vật và hậu quả; không xuất kế hoạch nội bộ ra văn bản.",

  "Khi viết tiếp, giữ đúng giọng, nhịp câu, POV, thì kể và xưng hô của phần trước; không đổi phong cách giữa chừng.",
  "BỐ CỤC BẮT BUỘC: chia thành nhiều đoạn ngắn 2–4 câu, các đoạn cách nhau một dòng trống; mỗi lượt thoại nằm trên một đoạn riêng (mở bằng dấu “ hoặc —); đổi cảnh/người nói thì xuống đoạn mới; không viết khối văn liền dài.",
  "Khi viết văn xuôi, chỉ trả tác phẩm, không nói về prompt, AI hay quy trình."
].join(" ");

const DESCRIPTION_PROMPTS = {
  light: "Miêu tả nhẹ, tập trung diễn biến.",
  balanced: "Miêu tả cân bằng, có giác quan và chi tiết vừa đủ.",
  rich: "Miêu tả phong phú, chú ý ngoại hình và không khí cảnh.",
  deep: "Miêu tả sâu, giàu giác quan nhưng không lặp."
};
// Đồng bộ nguyên văn với EXPLICIT_PROMPTS trong index.html (bản viết trực tiếp) để 2 luồng ra văn phong giống nhau.
// Đồng bộ nguyên khối EROTIC_STYLE_PROMPT từ index.html.
const EROTIC_STYLE_PROMPT = [
  "PHONG CÁCH REDQUILL / 18+ CỰC NẶNG (BẮT BUỘC khi cảnh nóng — đủ lớp, không bỏ):",
  "",
  "HAI LỚP (không trộn trong CÙNG MỘT CÂU):",
  "- Lớp văn/tâm lý: không khí, quyền lực, nội tâm, xã hội — có thể văn hơn.",
  "- Lớp erotic: khi đang sex/sỉ nhục/lên đỉnh → từ THÔ TỤC đường phố chiếm ưu thế (cặc, lồn, địt, nứng, nước lồn, tinh trùng, đĩ, nô lệ…). Không ẩn dụ hoa mỹ thay thế.",
  "",
  "4 LỚP MỖI ĐOẠN NÓNG:",
  "1) CƠ THỂ: kích thước/màu/hình thái theo hồ sơ NV (cặc, lồn, ngực, mông, mép, hạt le, dịch).",
  "2) CẢM GIÁC: căng, ướt, đau rát, no đầy, tê, run, nóng — trong da thịt, không chỉ nhìn từ ngoài.",
  "3) NỘI TÂM đa lớp: xấu hổ ↔ dục, kháng cự ↔ cơ thể phản bội, tự nhục ↔ nghiện (nữ); tính toán/chiếm hữu (nam nếu có).",
  "4) ÂM THANH + NHỊP: da đập, dịch, giường, thở, rên (ư, ahh, hah…), thoại van xin — đồng bộ nhịp đút.",
  "",
  "THOẠI (khi nhân vật đã quy phục / cảnh huấn luyện):",
  "- Tăng mật độ thoại: van xin thô tục, tự sỉ nhục, mô tả lồn/cặc đang nứng, cầu xin được địt/xuất.",
  "- Nam chính (nếu thống trị): thoại ngắn, lạnh, ra lệnh; nữ đáp dài hơn, thô hơn khi cao trào.",
  "- Thoại xen hành động + biểu cảm (mắt, môi, nước dãi, run).",
  "",
  "NHỊP CẢNH 3 PHẦN (BẮT BUỘC khi chương có cảnh nóng — KHÔNG chỉ dồn vào cao trào):",
  "- DẪN VÀO (~25% cảnh): dựng không khí và căng thẳng trước khi chạm nhau — ánh mắt, khoảng cách, lời nói/mệnh lệnh, nội tâm, từng bước cởi bỏ/áp sát, phản ứng cơ thể đầu tiên. Không nhảy thẳng vào quan hệ.",
  "- DIỄN BIẾN + CAO TRÀO (~50%): như các quy tắc trên.",
  "- SAU CẢNH (~25%): không cắt ngang ngay sau cao trào — hơi thở, cơ thể kiệt sức/dư chấn, dịch và dấu vết, cảm xúc sau đó (xấu hổ, thỏa mãn, hối hận, chiếm hữu), thoại sau cảnh, và hậu quả với quan hệ giữa hai người; rồi mới chuyển cảnh hoặc kết chương.",
  "- Mỗi phần phải có đoạn văn đầy đủ riêng (nhiều đoạn, không gói trong 1-2 câu).",
  "- NGOẠI LỆ: nếu gợi ý/mệnh lệnh của người dùng chỉ nêu 1–2 trong 3 phần (ví dụ chỉ dẫn vào, hoặc chỉ tới trước cao trào), CHỈ viết đúng các phần đó và dừng ở mốc kết chương người dùng đã ghi; tuyệt đối không tự thêm phần còn lại.",
  "",
  "KỸ THUẬT:",
  "- Chậm từng nhịp; không tóm tắt cao trào trong 1-2 câu.",
  "- Nhiều bộ phận cùng lúc (tay + miệng + cặc…).",
  "- 5 giác quan khi phù hợp; mùi/dịch/nhiệt độ.",
  "- Bám hồ sơ NV — cấm bịa số đo khác.",
  "- 100% tiếng Việt có dấu. Không meta, không spoiler chương sau."
].join("\n");

// v11 — Rào chắn tuổi (đồng bộ nguyên văn với index.html).

const EXPLICIT_PROMPTS = {
  subtle: "CẢNH 18+: Nhẹ nhàng — fade-to-black sau khi hôn, gợi ý chứ không tả. Cảm xúc chiếm ưu thế.",
  sensual: "CẢNH 18+: Gợi cảm — tả cảm xúc, hơi thở, ánh mắt, da chạm da; hạn chế tả bộ phận sinh dục chi tiết. Vẫn giàu sức gợi.",
  explicit: "CẢNH 18+: Rõ ràng — mô tả cơ thể và hành động cụ thể (hôn, sờ, cởi, tư thế). Có thể dùng từ trực tiếp khi cần. Show cảm giác qua da thịt và phản ứng.",
  strong: "CẢNH 18+: MẠNH — mỗi đoạn nóng cần: (1) bộ phận + hình thái/màu/số đo hồ sơ; (2) cảm giác thể xác cụ thể; (3) một nhịp nội tâm (xấu hổ/dục/kháng cự); (4) động tác + âm thanh. Ít ẩn dụ.",
  wild: "CẢNH 18+: CỰC MẠNH. Đủ 4 lớp (cơ thể+cảm giác+nội tâm+âm thanh/thoại). Không tóm tắt, không fade-to-black. Bám hồ sơ số đo."
};

/* ===== NSFW KEYWORD DETECT — đồng bộ với index.html, thay cho danh sách 6 từ cũ (quá hẹp) ===== */

// V12.14: khớp theo TỪ nguyên vẹn (Unicode), không khớp chuỗi con — tránh "cà phê", "cây bút", "phản kháng"... bị nhận nhầm là 18+.

/* v10.2.2: worker trước đây chỉ ép NSFW khi bắt được từ khóa trong directive/hint/tiêu đề —
 * không có bước "chấm nhiệt độ" như bản viết trực tiếp (index.html detectHeatLevel()).
 * Hệ quả: nếu cảnh nóng phát sinh tự nhiên từ mạch truyện (không có từ khóa tường minh
 * trong Mệnh lệnh/Định hướng), job nền âm thầm dùng model thường thay vì model NSFW dù
 * chế độ đang để "auto". Hàm dưới đây đồng bộ với client: chấm 0-10, so với ngưỡng đã cấu hình. */

async function detectHeatLevel(job, tail, hint, directive) {
  try {
    const prompt = [
      "Bạn là bộ phân loại nhiệt độ cảnh cho tiểu thuyết.",
      "Chấm mức 18+ của CẢNH SẮP VIẾT theo thang 0-10:",
      "0-2 bình thường | 3-4 cảm xúc nhẹ | 5-6 hôn/ôm | 7-8 cởi đồ/sờ | 9-10 quan hệ",
      "CHỈ TRẢ VỀ 1 SỐ DUY NHẤT. KHÔNG giải thích.",
      "",
      matureFocusPrompt(job.storyState),
      "MỆNH LỆNH: " + (directive || "(không)"),
      "ĐỊNH HƯỚNG CHO CHƯƠNG NÀY: " + (hint || "(không)"),
      "DIỄN BIẾN GẦN:",
      (tail || "(chưa có)").slice(-2000)
    ].join("\n");
    const r = await callExtract({ endpoint: job.apiEndpoint, apiKey: job.apiKey, model: job.model, messages: [{ role: "user", content: prompt }], maxTokens: 10, temperature: 0 }, 1);
    const m = String(r.text || "").match(/\d+/);
    return m ? Math.max(0, Math.min(10, parseInt(m[0], 10))) : 0;
  } catch (_) { return 0; }
}

// v9.2: dùng streaming + idle-timeout thay vì abort cứng sau 170s.
// Chương dài (5000+ từ, ~12-16k token) thường chạy >170s nên bản cũ bị "This operation was aborted".
// Nếu bị ngắt giữa chừng nhưng đã có nội dung, trả phần đã nhận (finishReason="length") để vòng "viết tiếp" xử lý.
/* V14.7.2: che API key trong mọi thông báo lỗi của lệnh gọi model (nhà cung cấp hay lặp lại key trong 401; lỗi được ghi vào trạng thái job mà client đọc được). */
function redactApiKey(msg, apiKey) {
  let t = String(msg == null ? "" : msg);
  const k = String(apiKey || "");
  if (k.length >= 6) t = t.split(k).join("[đã che API key]");
  return t.replace(/\b(?:sk|pk|key)-[A-Za-z0-9_-]{8,}/g, "[đã che API key]").replace(/(Bearer\s+)[A-Za-z0-9._~+\/=-]{12,}/gi, "$1[đã che]");
}
async function callOpenRouter(args) {
  try { return await callOpenRouterRaw(args); }   // V14.7.2: mọi lỗi đi qua redactApiKey (giữ nguyên cấu trúc cho test cũ)
  catch (e) { if (e && typeof e.message === "string") e.message = redactApiKey(e.message, args && args.apiKey); throw e; }
}
async function callOpenRouterRaw(args) {
  /* V14.10.0 (P0-3): reservation TRƯỚC mỗi request, settlement SAU; khóa khi chạm trần. Không có job.budget ⇒ hành vi cũ. */
  const ctx = _ctxStore.getStore(), G = ctx && ctx.guard; let resv = null; const sink = { usage: null };
  if (G) {
    const chars = JSON.stringify((args && args.messages) || "").length, mo = Math.max(1, Math.min(AI_MAX_OUTPUT_TOKENS, Number(args && args.maxTokens) || 4000));
    resv = G.reserve(_estTokens(chars), mo, (args && args.model) || "");
    if (!resv.ok) { const e = new Error("BUDGET_STOP: " + resv.reason); e.budgetStop = true; e.retryable = false; ctx.budgetStopped = true; throw e; }
  }
  try { const r = await callOpenRouterHttp(Object.assign({}, args, G ? { _sink: sink } : {})); if (G) G.settle(resv.id, sink.usage, {}); return r; }
  catch (e) {
    if (G && resv) G.settle(resv.id, sink.usage, { failed: true, status: e && e.status });
    if (e && Number(e.status) === 402 && /BUDGET_STOP/.test(String(e.message))) { e.budgetStop = true; e.retryable = false; if (ctx) ctx.budgetStopped = true; }
    throw e;
  }
}
async function callOpenRouterHttp({ _sink, endpoint, apiKey, model, messages, maxTokens = 4000, temperature = 0.3, totalMs = 400000, firstTokenMs = 150000, idleMs = 60000, creative = false, frequencyPenalty, presencePenalty, noReasoning = !creative, _noReasoningParam = false, _noThinkingParam = false }) {
  if (timeLeft() < 15000) throw new Error("Hết thời gian job nền (giới hạn 15 phút của Netlify)");
  totalMs = Math.min(totalMs, Math.max(15000, timeLeft() - 25000));
  firstTokenMs = Math.min(firstTokenMs, totalMs);
  const controller = new AbortController();
  const startedAt = Date.now();
  let timer = null, abortReason = "";
  const arm = (ms, reason) => {
    clearTimeout(timer);
    timer = setTimeout(() => { abortReason = reason; controller.abort(); }, ms);
  };
  arm(firstTokenMs, `Model không phản hồi sau ${Math.round(firstTokenMs / 1000)}s`);
  let text = "", reasoning = "", finishReason = null, gotAny = false;
  try {
    const res = await sec.secureFetch(endpoint || DEFAULT_ENDPOINT, {   // V14.9.11: worker tự kiểm tra lại endpoint/DNS/redirect ở mỗi lượt gọi
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${apiKey}`,
        "HTTP-Referer": process.env.URL || "https://xuong-truyen-ai.netlify.app",
        "X-Title": "Xuong Truyen AI v9"
      },
      body: JSON.stringify(Object.assign({ model, messages, max_tokens: Math.max(1, Math.min(AI_MAX_OUTPUT_TOKENS, Number(maxTokens) || 4000)), temperature, stream: true },
        _sink ? { stream_options: { include_usage: true } } : {},   // V14.10.0: chỉ khi có ngân sách, để nhận usage thực
        // V12.20: siết lấy mẫu khi viết văn để giảm từ lỗi ghép (mươititude, bănnton...). top_k chỉ gửi cho OpenRouter.
        creative ? { top_p: 0.88 } : {},
        (creative && /openrouter\.ai/i.test(endpoint || DEFAULT_ENDPOINT)) ? { top_k: 40 } : {},
        // Penalty chỉ dùng khi VIẾT VĂN. Với JSON, penalty làm model né lặp key/dấu ngoặc -> JSON hỏng.
        // V12.23: viết chương chính dùng cùng frequency/presence penalty như viết thường (chống lặp). Chỉ gửi khi được truyền.
        (creative && typeof frequencyPenalty === "number") ? { frequency_penalty: frequencyPenalty } : {},
        (creative && typeof presencePenalty === "number") ? { presence_penalty: presencePenalty } : {},
          // Model có "thinking" sẽ ăn hết max_tokens vào reasoning -> content rỗng/bị cắt. Tắt cho trích xuất (chỉ OpenRouter).
          (noReasoning && !_noReasoningParam && /openrouter\.ai/i.test(endpoint || DEFAULT_ENDPOINT)) ? { reasoning: { enabled: false } } : {},
          /* V14.1.4: DeepSeek V4 (v4-flash...) BẬT thinking mặc định và reasoning dùng chung ngân sách max_tokens -> JSON hậu kỳ bị cắt (content rỗng, finish=length).
             Endpoint không phải OpenRouter (vd AnonRouter) trước đây không được gửi lệnh tắt. Gửi `thinking:{type:"disabled"}` (chuẩn DeepSeek) cho lệnh trích xuất/JSON;
             nếu gateway từ chối bằng HTTP 400 thì gọi lại không kèm tham số này (xem bên dưới). */
          (noReasoning && !_noThinkingParam && !/openrouter\.ai/i.test(endpoint || DEFAULT_ENDPOINT)) ? { thinking: { type: "disabled" } } : {})),
      signal: controller.signal
    }, (process.env.ALLOW_INSECURE_ENDPOINT === "1" && !(sec.isStrictEndpointSecurity && sec.isStrictEndpointSecurity(process.env))) ? { fetch: (...a) => fetch(...a) } : {});   // V14.9.12: chỉ tiêm fetch (test/mock) khi lối thoát INSECURE đang bật hợp lệ; production dùng kết nối GHIM IP
    if (!res.ok) {
      const err = await sec.readTextLimited(res, 1024 * 1024).catch(() => "");   // V14.9.11: giới hạn kích thước
      if (res.status === 400 && noReasoning && !_noReasoningParam && /reasoning/i.test(err)) {
        clearTimeout(timer);
        return callOpenRouter({ endpoint, apiKey, model, messages, maxTokens, temperature, totalMs, firstTokenMs, idleMs, creative, frequencyPenalty, presencePenalty, noReasoning, _noReasoningParam: true });
      }
      if (res.status === 400 && noReasoning && !_noThinkingParam && !/openrouter\.ai/i.test(endpoint || DEFAULT_ENDPOINT)) {
        clearTimeout(timer);
        return callOpenRouter({ endpoint, apiKey, model, messages, maxTokens, temperature, totalMs, firstTokenMs, idleMs, creative, frequencyPenalty, presencePenalty, noReasoning, _noReasoningParam, _noThinkingParam: true });
      }
      const e = new Error(`API ${res.status}: ${err.slice(0, 500)}`);
      e.status = res.status;
      throw e;
    }
    const ctype = res.headers.get("content-type") || "";
    if (!ctype.includes("text/event-stream")) {
      // Provider không hỗ trợ stream -> đọc JSON thường
      const data = await sec.readJsonLimited(res, 4 * 1024 * 1024);   // V14.9.11: giới hạn 4 MB
      if (_sink && data && data.usage) _sink.usage = { in: Number(data.usage.prompt_tokens), out: Number(data.usage.completion_tokens) };
      const choice = data.choices?.[0];
      const _rs = String(choice?.message?.reasoning || choice?.message?.reasoning_content || "");
      return { text: choice?.message?.content || choice?.text || (creative ? _rs : (/"scenes"\s*:/.test(_rs) ? _rs : "")) || "", finishReason: choice?.finish_reason || null, reasoningLen: String(choice?.message?.reasoning || choice?.message?.reasoning_content || "").length };
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "", _streamBytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      gotAny = true;
      _streamBytes += value.length; if (_streamBytes > 16 * 1024 * 1024) { abortReason = "Phản hồi stream quá lớn"; controller.abort(); break; }   // V14.9.11
      if (Date.now() - startedAt > totalMs) { abortReason = `Quá ${Math.round(totalMs / 1000)}s cho một lần gọi`; controller.abort(); break; }
      arm(idleMs, `Model đứng im ${Math.round(idleMs / 1000)}s giữa chừng`);
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line || line.startsWith(":") || !line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (payload === "[DONE]") continue;
        try {
          const j = JSON.parse(payload);
          if (j.error) { const e = new Error(`API stream: ${String(j.error.message || JSON.stringify(j.error)).slice(0, 300)}`); e.status = j.error.code; throw e; }
          if (_sink && j.usage && Number.isFinite(Number(j.usage.prompt_tokens))) _sink.usage = { in: Number(j.usage.prompt_tokens), out: Number(j.usage.completion_tokens) };
          const ch = j.choices?.[0];
          const piece = ch?.delta?.content ?? ch?.text ?? "";
          if (piece) text += piece;
          const rp = ch?.delta?.reasoning ?? ch?.delta?.reasoning_content ?? "";
          if (rp) reasoning += rp;
          if (ch?.finish_reason) finishReason = ch.finish_reason;
        } catch (e) { if (e.status) throw e; /* dòng JSON dở dang: bỏ qua */ }
      }
    }
    if (creative && !text.trim() && reasoning.trim()) text = reasoning; // chỉ khi viết văn
    // V14.5.2: model thinking ăn hết token nhưng JSON Scene Graph đã nằm trong phần reasoning -> vớt ra (parser tự tìm JSON giữa lời dẫn).
    else if (!creative && !text.trim() && /"scenes"\s*:/.test(reasoning)) text = reasoning;
    return { text, finishReason, reasoningLen: reasoning.length };
  } catch (e) {
    const aborted = e.name === "AbortError" || /aborted/i.test(e.message || "");
    if (aborted) {
      // Có nội dung đủ dài -> giữ lại, coi như bị cắt để vòng viết tiếp nối tiếp
      if (text.trim().length > 800) return { text, finishReason: "length", partial: true, partialReason: abortReason, reasoningLen: reasoning.length };
      const err = new Error(abortReason || "Kết nối tới model bị ngắt");
      err.retryable = true;
      throw err;
    }
    if (!e.status && gotAny && text.trim().length > 800) return { text, finishReason: "length", partial: true, partialReason: e.message, reasoningLen: reasoning.length };
    if (!e.status) e.retryable = true; // lỗi mạng
    throw e;
  } finally { clearTimeout(timer); }
}

async function callWithRetry(args, tries = 3) {
  let last;
  try { const _pw = (typeof promptSizeWarning === 'function') ? promptSizeWarning(JSON.stringify(args && args.messages || '')) : ''; if (_pw) console.warn('[prompt-size] ' + _pw); } catch (_) {}   // V14.9.10 (H-3)
  /* V12.32.16: lỗi 5xx của nhà cung cấp model (502 "The server had an error…") -> thêm một lần thử và chờ lâu hơn (2s/6s/12s), nhưng không vượt thời gian an toàn của worker. */
  let maxTries = tries;
  for (let i = 0; i < maxTries; i++) {
    try { return await callOpenRouter(args); }
    catch (e) {
      last = e;
      const retryable = e.retryable || [408, 425, 429, 500, 502, 503, 504, 524].includes(e.status);
      if (!retryable) break;
      const is5xx = Number(e.status) >= 500;
      if (is5xx && tries > 1 && maxTries === tries) maxTries = tries + 1;
      if (i < maxTries - 1) {
        const wait = is5xx ? [2000, 6000, 12000, 12000][Math.min(i, 3)] : Math.min(8000, 900 * Math.pow(2, i));
        if (typeof timeLeft === "function" && timeLeft() < wait + 60000) break;
        await new Promise(r => setTimeout(r, wait));
      }
    }
  }
  if (last && Number(last.status) >= 500 && !/nhà cung cấp model/.test(String(last.message))) last.message = String(last.message || "") + " [HTTP " + last.status + " — lỗi phía nhà cung cấp model/endpoint, đã thử lại nhiều lần; thử lại sau ít phút hoặc đổi model]";
  throw last || new Error("API thất bại");
}

/* Gọi trích xuất: nếu content rỗng (thường do reasoning ăn hết token) thì gọi lại với ngân sách gấp đôi. */
async function callExtract(args, tries = 2) {
  let r = await callWithRetry(args, tries);
  let empty = !String(r.text || "").trim();
  let used = Math.min(WHOLE_REWRITE_TOKENS, args.maxTokens || 3000);   // V14.7.59: bậc thử lại của hậu kỳ/kế hoạch giữ trần cũ (7800) dù AI_MAX_OUTPUT_TOKENS đã nâng
  // V14.5.2: rỗng/bị cắt (finish=length) -> thử lại với ngân sách x2 rồi x4, mỗi bậc phải LỚN HƠN bậc trước (trần AI_MAX_OUTPUT_TOKENS); model thinking hay cần bậc 2.
  for (const mult of [2, 4]) {
    if (!(empty || r.finishReason === "length") || timeLeft() < 120000) break;
    const next = Math.min(WHOLE_REWRITE_TOKENS, (args.maxTokens || 3000) * mult);
    if (next <= used) continue;
    used = next;
    try {
      const r2 = await callWithRetry({ ...args, maxTokens: next }, tries);
      const has2 = String(r2.text || "").trim();
      if (has2 && (empty || r2.finishReason !== "length" || r2.text.length > r.text.length)) { r = { ...r2, retriedBigger: true }; empty = false; }
    } catch (e) { if (empty && next >= WHOLE_REWRITE_TOKENS) throw e; }
  }
  return r;
}
function fin(r) { return `finish=${r.finishReason || "?"}, ${String(r.text || "").length} ký tự${r.reasoningLen ? `, reasoning ${r.reasoningLen}` : ""}`; }

function sampleOf(text, n = 140) { return String(text || "").replace(/\s+/g, " ").slice(0, n); }

function buildContext(state) {
  const p = [];
  const loreTxt = buildLoreBlock(state); if (loreTxt) p.push(loreTxt);
  if (state.mainPlot) p.push("CỐT TRUYỆN:\n" + state.mainPlot);
  if (state.genre) p.push("THỂ LOẠI: " + state.genre);
  if (state.worldSetting) p.push("THẾ GIỚI:\n" + state.worldSetting);
  if (state.worldRules) p.push("LUẬT THẾ GIỚI:\n" + state.worldRules);
  { const _cs = cultivationSystemBlock(state); if (_cs) p.push(_cs); }
  if (state.worldDescription) p.push("KHÔNG KHÍ:\n" + state.worldDescription);
  if (state.pronounRules) p.push("XƯNG HÔ:\n" + state.pronounRules);
  { const _cb = conspiracyBlock(state, (state.chapters || []).length + 1); if (_cb) p.push(_cb); }
  p.push(overusedPhraseGuide(state));
  if (state.femaleCharacterDefinition) p.push("ĐỊNH NGHĨA CHUNG NHÂN VẬT NỮ — ÁP DỤNG CHO MỌI NHÂN VẬT NỮ:\n" + String(state.femaleCharacterDefinition).trim() + "\nAI tự xây dựng từng nhân vật nữ theo diễn biến truyện; không gán nguyên xi một nhân vật cho nhân vật khác; không tự đổi thông tin đã được truyện xác nhận.");
  if (state.currentStatus) p.push("CURRENT STATUS:\n" + state.currentStatus);
  if (state.directive) p.push("MỆNH LỆNH:\n" + state.directive);
  if (state.nextChapterHint) p.push("KẾ HOẠCH CHƯƠNG NÀY (người dùng viết — bám đúng thứ tự, không thêm tuyến khác; ý cuối là điểm kết chương; nếu mâu thuẫn MỆNH LỆNH thì MỆNH LỆNH thắng):\n" + state.nextChapterHint);
  if (state.advancedRules) p.push("QUY TẮC:\n" + state.advancedRules);
  if (state.mainCharProfile?.name) p.push("NHÂN VẬT CHÍNH (BẮT BUỘC xuất hiện, là trung tâm mọi chương, không đổi tên/nhầm sang NV khác):\n" + JSON.stringify(state.mainCharProfile));
  else if (state.mainPlot || state.worldSetting) p.push("⚠ CHƯA khai báo Nhân Vật Chính. Nếu Cốt Truyện/Bối Cảnh có nhắc tên nhân vật chính, PHẢI dùng đúng tên đó xuyên suốt, không tự đặt tên khác.");
  const chars = (state.characters || []).filter(c => !c.dead).slice(0, 18);
  if (chars.length) {
    p.push("CHARACTER DATABASE — CANON + TRẠNG THÁI:\n" + chars.map(c => {
      const core = c.coreIdentity && Object.keys(c.coreIdentity).length ? Object.entries(c.coreIdentity).filter(([,v])=>String(v||"").trim()).map(([k,v])=>k+":"+String(v)).join(" | ") : "";
      return `- ${c.name} [${c.tier || "supporting"}] | CANON:${core || "chưa xác lập"} | vai trò:${c.role || ""} | ở:${c.currentLocation || "?"} | thể:${c.physicalState || ""} | tâm:${c.mentalState || ""} | biết:${c.knowledge || ""}`;
    }).join("\n"));
  }
  if (Array.isArray(state.threads) && state.threads.length) {
    p.push("PLOT THREADS ĐANG MỞ:\n" + state.threads.filter(t => !["paid_off","abandoned","completed","resolved"].includes(String(t.status||"").toLowerCase())).slice(0, 20).map(t => `- ${t.type}: ${t.desc} [${t.status}]`).join("\n"));
  }
  if (Array.isArray(state.foreshadowing) && state.foreshadowing.length) {
    p.push("伏イ / FORESHADOWING CHƯA GIẢI:\n" + state.foreshadowing.filter(f => !["paid_off","abandoned","resolved"].includes(f.status)).slice(-20).map(f => `- ${f.description} [${f.status}] từ ch${f.plantedChapter || "?"}`).join("\n"));
  }
  if (Array.isArray(state.timeline) && state.timeline.length) {
    p.push("TIMELINE GẦN ĐÂY:\n" + state.timeline.slice(-12).map(e => `- Ch${e.chapter}: ${e.summary}`).join("\n"));
  }
  return p.join("\n\n");
}

/* ===== v10 Lorebook (đồng bộ với client) ===== */
function buildLoreBlock(state) {
  const cards = Array.isArray(state.lorebook) ? state.lorebook : [];
  if (!cards.length) return "";
  const text = (state.chapters || []).slice(-2).map(c => c.text || "").join("\n\n").slice(-12000) + "\n" + (state.directive || "") + "\n" + String(state.currentStatus || "").slice(0, 1500);
  const budget = Math.max(200, Number(state.loreBudgetTokens) || 2000);
  const hits = cards.filter(c => {
    if (c.enabled === false || !String(c.content || "").trim()) return false;
    if (c.always) return true;
    return String(c.keys || "").split(/[,;\n]+/).map(s => s.trim()).filter(Boolean).some(k => { const re = loreCompileKey(k); return re && re.test(text); });
  }).sort((a, b) => (Number(b.priority) || 50) - (Number(a.priority) || 50));
  const parts = []; let used = 0;
  for (const c of hits) {
    const block = "• " + (c.name || "?") + ": " + String(c.content).trim();
    const t = Math.ceil(block.length / 3.2);
    if (used + t > budget) continue;
    used += t; parts.push(block);
  }
  return parts.length ? "THẺ TRI THỨC (Lorebook — bắt buộc tuân thủ khi nhân vật/đối tượng xuất hiện):\n" + parts.join("\n") : "";
}

// Dành riêng cho bước viết văn (chương mới + viết tiếp): không được ăn hết ngân sách 13.5 phút,
// phải để lại thời gian cho NV/Thế giới/Status/Memory chạy sau đó — đây là nguyên nhân gốc của
// "7/7 lô không đọc được" + "Status/Memory bỏ qua vì hết thời gian" khi chương dài phải viết-tiếp nhiều lần.
// V12.2: không để hậu xử lý cắt ngắn lượt viết. Nhánh trưởng thành cần nhiều lượt
// continuation hơn; vẫn giữ một khoảng đệm tối thiểu cho việc lưu kết quả và cập nhật state.
const NORMAL_POST_PROCESS_RESERVE_MS = 5 * 60 * 1000;
// V12.9: 90s cũ quá ngắn -> NV/Thế giới ăn gần hết, khiến Status/Memory/Scene/Gợi ý
// chương sau bị "BỎ QUA vì hết thời gian" gần như mỗi lần với chương 18+. Nâng lên 210s.
const MATURE_POST_PROCESS_RESERVE_MS = 210 * 1000;
// V12.23: bước "mở rộng cuối" viết lại cả chương (~9–10k token) nên cần ~4–5 phút; vòng viết tiếp phải dừng sớm để chừa thời gian đó,
// nếu không (như job vừa rồi) mở rộng cuối luôn bị "bỏ qua vì hết ngân sách thời gian".
const EXPAND_RESERVE_MS = 270 * 1000, EXPAND_MIN_START_MS = 150 * 1000;
const writeTimeLeft = (isMature = false) => timeLeft() - (isMature ? MATURE_POST_PROCESS_RESERVE_MS : NORMAL_POST_PROCESS_RESERVE_MS);

/* ===== V12.23: viết nền dùng ĐÚNG code dựng ngữ cảnh/prompt của viết thường =====
   Các hàm bên dưới (khối CLIENT-MIRROR) được sao nguyên văn từ index.html và đọc biến `state` toàn cục;
   worker gán bằng __setMirrorState(job.storyState) trước khi gọi. Phần liên quan giao diện chỉ là stub. */
let state = null;
function __setMirrorState(s) {
  // Client luôn có sẵn các danh sách này (state mặc định); worker bổ sung nếu job cũ/thiếu để code của viết thường không vỡ.
  ["arcs", "outlinePlans", "banWords", "glossaryLock", "characters", "locations", "items", "threads", "foreshadowing", "timeline", "knowledgeLedger", "characterCards", "lorebook", "chapters", "plotArchive"]
    .forEach(k => { if (s && !Array.isArray(s[k])) s[k] = []; });
  if (s && (!s.statusState || typeof s.statusState !== "object")) s.statusState = {};
  if (s && (!s.characterStateTracker || typeof s.characterStateTracker !== "object")) s.characterStateTracker = {};
  state = s;
}
let lastLoreInfo = null;
const $ID = () => null;
function renderLoreStatus() {}
// <<CLIENT-MIRROR:BEGIN>> (tự sinh từ app/client.js — KHÔNG sửa tay; chạy: node scripts/sync-shared.js)
function buildContextBlock(options){
  const contextOptions = options || {};
  const includeChapterInstructions = contextOptions.includeChapterInstructions !== false;
  /* Ngân sách ngữ cảnh — ưu tiên: status mới nhất + NV chính + đoạn nối; brief được chèn riêng đúng một lần khi viết chương. */
  const lines = [];
  if(state.accuracyMode===true) lines.push("🎯 ƯU TIÊN ĐỘ CHÍNH XÁC: bám sát mọi beat bắt buộc [R#] trong Outline/Contract; giữ nguyên canon, nhân vật, thời gian và địa điểm đã xác nhận; không tự bịa chi tiết để lấp chỗ trống; tránh lặp lại đoạn văn/hành động đã xuất hiện trong cùng chương.");
  const clip = (s, n) => {
    s = String(s || "");
    if(s.length <= n) return s;
    return s.slice(0, Math.floor(n*0.4)) + "\n[...]\n" + s.slice(-Math.floor(n*0.5));
  };

  /* Story bible — ngắn */
  const bible = buildStoryBibleSummary({ includeOtherRules:false });
  if(bible) lines.push(clip(bible, 1800));
  { const cons = conspiracyBlock(state, (state.chapters||[]).length + 1); if(cons) lines.push(cons); }
  const rulesBlock = buildEffectiveRuleBlock();
  if(rulesBlock) lines.push(clipRulesBlock(rulesBlock));
  const contextConflicts = auditPromptInstructions();
  if(contextConflicts.length) lines.push("KIỂM TRA XUNG ĐỘT QUY TẮC TRƯỚC KHI GỌI AI:\n" + contextConflicts.map((x,i)=>(i+1)+". "+x).join("\n") + "\nGiữ nguyên canon/quan hệ/trạng thái đã xác nhận. Nếu không thể dung hòa mà không sửa canon, không tự bịa dữ kiện.");
  const loreTxt = loreForPrompt(); if(loreTxt) lines.push(loreTxt);

  const style = buildStyleBlock();
  if(style) lines.push("STYLE:\n" + clip(style, 900));

  const vocab = buildVocabularyBlock();
  if(vocab) lines.push(clip(vocab, 600));
  lines.push(overusedPhraseGuide(state));

  /* V12.32.18: tiến độ Arc + việc bắt buộc của chương theo Outline (thay cho dòng ARC/OUTLINE cắt 200/800 ký tự). */
  { const _n = (Array.isArray(contextOptions.priorChapters) ? contextOptions.priorChapters.length : state.chapters.length) + 1; const ap = arcProgressPrompt(state, _n); if(ap) lines.push(ap); }

  { const tm = currentTimeMark(state); if(tm) lines.push("THỜI ĐIỂM: " + tm); }

  // V12.32: không chèn tóm tắt chương cũ lần thứ hai vào khối ngữ cảnh.
  /* V12.32.5: nhưng cần TRÍ NHỚ TRUYỆN: mỗi chương cũ 1–2 câu (trừ chương gần nhất đã có khối riêng), tối đa ~2800 ký tự. */
  const soFar = storySoFarPrompt(Array.isArray(contextOptions.priorChapters) ? contextOptions.priorChapters : state.chapters, 2800); if(soFar) lines.push(soFar);
  const memoryTargetChapter = Number(contextOptions.chapterNumber) || ((Array.isArray(contextOptions.priorChapters) ? contextOptions.priorChapters.length : state.chapters.length) + 1);
  const layeredMemoryBlock = buildLayeredMemoryContextBlock(state, memoryTargetChapter, 3600); if(layeredMemoryBlock) lines.push("BỘ NHỚ PHÂN TẦNG (chỉ dữ kiện đã chốt trước chương này; ưu tiên canon mới hơn nếu xung đột):\n" + layeredMemoryBlock);
  { /* V14.11.2: truy xuất cốt truyện từ Plot Index (cùng code cho Client và Worker). Truyện chưa có chỉ mục => không thêm gì. */
    const _pb = (typeof plotContextForChapter === "function") ? plotContextForChapter(state, memoryTargetChapter, Array.isArray(contextOptions.priorChapters) ? contextOptions.priorChapters : null) : "";
    if(_pb) lines.push(_pb);
  }
  const loops = openLoopsPrompt(state); if(loops) lines.push(loops);
  /* NV: bóc thẻ tự động, tối đa 5 thẻ cho mỗi prompt */
  const cardText = characterCardsForPromptV102((state.chapters.slice(-1)[0]?.text||"") + "\n" + (state.directive||""));
  if(cardText) lines.push("THẺ NHÂN VẬT KÍCH HOẠT (tối đa 5):\n" + clip(cardText, 2400));

  /* QUAN TRỌNG: danh sách nhân vật đã có trong truyện — nếu không liệt kê ở đây,
     model không biết họ tồn tại nên sẽ tự bịa nhân vật mới dù prompt cấm. */
  const rosterChars = relevantCharacters(8);
  if(rosterChars.length) lines.push("NHÂN VẬT CÒN SỐNG CÓ LIÊN QUAN (chỉ tham khảo khi phù hợp; không bắt buộc xuất hiện):\n" + characterSummaryForPrompt(rosterChars));

  if(state.mainCharProfile && state.mainCharProfile.name){
    const mc = state.mainCharProfile;
    const mcParts = ["NHÂN VẬT CHÍNH (trục của truyện, phải có mặt trong chương; không cần có mặt ở mọi cảnh): " + mc.name];
    if(mc.personality) mcParts.push("tính:"+clip(mc.personality, 120));
    if(mc.goals) mcParts.push("mục tiêu:"+clip(mc.goals, 120));
    if(mc.currentLocation) mcParts.push("ở:"+mc.currentLocation);
    if(mc.realm) mcParts.push("CẢNH GIỚI:"+clip(mc.realm, 40));
    if(mc.technique) mcParts.push("công pháp:"+clip(mc.technique, 50));
    if(mc.faction) mcParts.push("thế lực:"+clip(mc.faction, 40));
    if(mc.mentalState) mcParts.push("tâm lý:"+clip(mc.mentalState, 100));
    if(mc.physicalState) mcParts.push("thể trạng:"+clip(mc.physicalState, 100));
    lines.push(mcParts.join(" | "));
  } else if(state.mainPlot || state.worldSetting) {
    lines.push("⚠ CHƯA khai báo Nhân Vật Chính (tab Nhân Vật Chính) — nếu Cốt Truyện/Bối Cảnh có nhắc tên nhân vật chính, PHẢI dùng đúng tên đó xuyên suốt, không tự đặt tên khác.");
  }

  const organizationBlock = organizationProfilesPromptBlock(state, 2200); if(organizationBlock) lines.push(organizationBlock);
  const activeLocs = state.locations.filter(l=>l.status === 'active').slice(-4);
  if(activeLocs.length) lines.push("ĐỊA ĐIỂM:\n" + activeLocs.map(l=>"- "+l.name+": "+clip(l.description, 100)).join("\n"));

  const activeItems = state.items.filter(it=>it.status === 'active').slice(-5);
  if(activeItems.length) lines.push("VẬT PHẨM:\n" + activeItems.map(it=>"- "+it.name+((it.kind||it.grade)?" ["+[it.kind,it.grade].filter(Boolean).join(", ")+"]":"")+(it.owner?" (của "+it.owner+(it.bound?", đã nhận chủ":"")+")":"")+": "+clip(it.description, 80)+(it.effect?" | công dụng: "+clip(it.effect, 60):"")).join("\n"));

  /* V14.4.3: THREADS/FORESHADOWING/TIMELINE/KIẾN THỨC không có nhãn ưu tiên nên model coi là việc phải đẩy tiến ở MỖI chương (vd tuyến "ân nhân"), kéo truyện khỏi Outline. */
  if((state.threads||[]).length || (state.foreshadowing||[]).length) lines.push("LƯU Ý ƯU TIÊN: THREADS / FORESHADOWING / TIMELINE / KIẾN THỨC bên dưới chỉ là BỐI CẢNH để giữ nhất quán. Chương này không bắt buộc đẩy chúng tiến triển; có thể thêm yếu tố/tình tiết phụ nếu hợp lý, nhưng sự kiện chính của Outline chương PHẢI có và viết đầy đủ trước, không để các mục này chiếm chỗ hay làm thiếu Outline.");
  const openThreads = state.threads.filter(t=>!['paid_off','abandoned','resolved','completed'].includes(String(t.status||'').toLowerCase())).slice(0, 6);
  if(openThreads.length) lines.push("THREADS:\n" + openThreads.map(t=>"- ["+t.type+"] "+clip(t.desc, 120)).join("\n"));

  const openForeshadowing = (state.foreshadowing||[]).filter(f=>!['paid_off','abandoned','resolved'].includes(f.status)).slice(-8);
  if(openForeshadowing.length) lines.push("FORESHADOWING CHƯA GIẢI:\n" + openForeshadowing.map(f=>"- "+clip(f.description,160)+" ["+(f.status||"seeded")+"]").join("\n"));
  const timeline = (state.timeline||[]).slice(-8);
  if(timeline.length) lines.push("TIMELINE GẦN:\n" + timeline.map(e=>"- Ch"+e.chapter+": "+clip(e.summary,160)).join("\n"));
  const knownFacts = (state.knowledgeLedger||[]).slice(-12);
  if(knownFacts.length) lines.push("KIẾN THỨC NHÂN VẬT:\n" + knownFacts.map(k=>"- "+k.character+" biết: "+clip(k.fact,140)).join("\n"));

  const sceneBlock = buildSceneHistoryBlock(4);
  if(sceneBlock) lines.push(clip(sceneBlock, 700));

  const consentBlock = buildConsentBlock();
  if(consentBlock) lines.push(clip(consentBlock, 400));

  if(state.currentStatus){
    const knownStatusChapter = Math.max(0, Number(state.lastStatusChapter) || 0);
    const latestCompletedChapter = (state.chapters || []).length;
    const statusIsStale = latestCompletedChapter > 0 && knownStatusChapter < latestCompletedChapter;
    const statusLabel = "CURRENT STATUS — mốc đã xác nhận: Ch" + (knownStatusChapter || "không rõ") + "; chương đã lưu: " + latestCompletedChapter + (statusIsStale ? " (CHƯA CẬP NHẬT ĐẾN CHƯƠNG MỚI NHẤT)" : " (đã khớp chương đã lưu)");
    lines.push(statusLabel + ":\n" + clip(state.currentStatus, 4200) + (statusIsStale ? "\nCẢNH BÁO ĐỘ MỚI: Đây là trạng thái tại mốc cũ, không được coi là hiện trạng tuyệt đối. Nếu khác với tóm tắt/đoạn kết của các chương mới hơn, ưu tiên diễn biến có bằng chứng trong chương mới hơn; không tự đoán các thay đổi chưa được xác nhận." : ""));
  } else if((state.chapters || []).length){
    lines.push("CURRENT STATUS: Chưa có bản trạng thái được xác nhận. Dựa vào tóm tắt và đoạn kết các chương đã lưu; không bịa trạng thái không có bằng chứng.");
  }
  const trackers=Object.values(state.characterStateTracker||{}).filter(x=>x && !x.dead && !x.isDead).slice(-8);
  if(trackers.length) lines.push("CHARACTER STATE TRACKER:\n"+trackers.map(x=>"- "+x.name+" | Ch"+x.chapter+" | cấp:"+(x.powerLevel||"?")+" | vị trí:"+(x.location||"?")+" | sức khỏe:"+(x.health||"?")+" | vật phẩm:"+(x.itemsHeld||"?")+" | "+(x.dead?"đã chết":"còn sống")).join("\n"));
  if((state.glossaryLock||[]).length) lines.push("GLOSSARY LOCK:\n"+state.glossaryLock.map(x=>"- "+x).join("\n"));
  if((state.banWords||[]).length) lines.push("CẤM TỪ / ANTI-AI TROPES:\n"+state.banWords.slice(0,80).map(x=>"- "+x).join("\n"));
  if(includeChapterInstructions){
    if(state.directive) lines.push("CHỈ ĐẠO ĐANG ÁP DỤNG CHO CHƯƠNG NÀY (chèn nguyên văn một lần ở đây):\n" + String(state.directive).trim());
    const _hintTarget = (Array.isArray(contextOptions.priorChapters) ? contextOptions.priorChapters.length : state.chapters.length) + 1;
    const _verifiedHint = typeof chapterHintVerification === "function" ? chapterHintVerification(state, _hintTarget) : { text: "", verified: false };
    if(_verifiedHint.verified) lines.push("GỢI Ý ĐÃ XÁC MINH CHO CHƯƠNG " + _hintTarget + " (v" + (_verifiedHint.version || 1) + "):\n" + _verifiedHint.text);
    else if(state.nextChapterHint) lines.push("GỢI Ý CHƯƠNG HIỆN TẠI: KHÔNG ĐƯỢC DÙNG — thiếu provenance/không khớp chương mục tiêu (" + (_verifiedHint.reason || "unverified") + ").");
  }
  // Không tự động đưa autoNextChapterHint cũ vào prompt: trường này không có mã chương để xác nhận còn phù hợp hay không.

  const diffMap = { de:"Dễ thở.", vua:"Cân bằng.", kho:"Khó.", tan_khoc:"Tàn khốc." };
  lines.push("ĐỘ KHÓ: " + (diffMap[state.difficulty] || diffMap.vua));
  lines.push(matureFocusPrompt());
  if(state.mature && normalizeChapterMatureFocus(state.chapterMatureFocus) !== "none") lines.push("VĂN PHONG: nội dung trưởng thành chỉ xuất hiện trong phạm vi được chỉ định, không tự mở tuyến mới.");
  const descLevel = state.descriptionLevel || "balanced";
  lines.push("MỨC MIÊU TẢ: " + (DESCRIPTION_PROMPTS[descLevel] || DESCRIPTION_PROMPTS.balanced));
  if(state.mature) lines.push("MỨC 18+: " + (EXPLICIT_PROMPTS[state.explicitLevel] || EXPLICIT_PROMPTS.sensual));
  if(state.mature) lines.push(ageGuardPrompt(state));
  return lines.filter(Boolean).join("\n\n");
}

function buildEffectiveRuleBlock(){
  const sources = [
    { label: "Quy Tắc Nâng Cao", text: state.advancedRules || "" },
    { label: "Quy Tắc Khác", text: state.antagonist || "" }
  ];
  const seen = new Set(), kept = [];
  let removedDuplicates = 0, skippedDisabled = 0;
  for(const source of sources){
    const lines = String(source.text || "").split(/\r?\n/);
    for(const raw of lines){
      const line = String(raw || "").trim();
      if(!line) continue;
      if(promptRuleIsDisabled(line)){ skippedDisabled++; continue; }
      const key = normalizePromptRuleText(line);
      if(!key) continue;
      if(seen.has(key)){ removedDuplicates++; continue; }
      seen.add(key);
      kept.push("- [" + source.label + "] " + line);
    }
  }
  if(!kept.length) return "";
  const notes = [];
  if(removedDuplicates) notes.push("đã bỏ " + removedDuplicates + " dòng trùng sau chuẩn hóa");
  if(skippedDisabled) notes.push("đã bỏ " + skippedDisabled + " dòng được đánh dấu TẮT/OFF");
  return "QUY TẮC ĐANG ÁP DỤNG" + (notes.length ? " (" + notes.join("; ") + ")" : "") + ":\n" + kept.join("\n");
}

function normalizePromptRuleText(text){
  return String(text || "").normalize("NFC").toLocaleLowerCase("vi-VN")
    .replace(/^[\s>*•\-\d.)]+/, "")
    .replace(/[“”"'‘’`]/g, "")
    .replace(/[.,;:!?()[\]{}]+/g, " ")
    .replace(/\s+/g, " ").trim();
}

function promptRuleIsDisabled(line){
  return /^\s*(?:\[\s*(?:tắt|off|disabled)\s*\](?:\s*[:：\-]|\s+|$)|(?:tắt|off|disabled)\s*[:：\-])/i.test(String(line || ""));
}

function _foldPromptAuditText(text){
  return String(text || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d").toLocaleLowerCase("vi-VN").replace(/\s+/g, " ").trim();
}

function _promptConstraint(line){
  const raw = String(line || "").trim();
  if(!raw) return null;
  const f = _foldPromptAuditText(raw);
  // Điều kiện/ngoại lệ được giữ lại, không bị gắn nhãn xung đột máy móc.
  if(/ngoai brief|neu.{0,35}(brief|nguoi dung|menh lenh)|tru khi|unless|only if|tu tien|qua nhieu|thuc su can|co ly do|neu can|khi can|khong can thiet/.test(f)) return null;
  let topic = "";
  if(/nhan vat/.test(f) && /(moi|tao|them|gioi thieu|xuat hien)/.test(f)) topic = "nhân vật mới";
  else if(/(su kien|bien co|tuyen moi|arc moi|tuyen truyen moi)/.test(f) && /(moi|tao|them|mo|phat sinh|khong|cam|tranh|dung)/.test(f)) topic = "sự kiện/tuyến truyện mới";
  if(!topic) return null;
  const denied = /(?:^|[\s([{,:;])(?:không|cấm|đừng|tránh)(?=$|[\s,.;:!?)}\]])|\b(?:never|do not|must not)\b/i.test(raw);
  const mandatory = /\b(phai|bat buoc|hay|tuyet doi|must|add|create|introduce)\b/.test(f);
  if(denied) return {topic, polarity:"deny", text:raw};
  if(mandatory) return {topic, polarity:"allow", text:raw};
  return null;
}

function auditPromptInstructions(){
  const sources = [
    {label:"Quy Tắc Nâng Cao", text:state.advancedRules || ""},
    {label:"Quy Tắc Khác", text:state.antagonist || ""},
    {label:"Chỉ đạo chương", text:state.directive || ""},
    {label:"Gợi ý chương hiện tại", text:state.nextChapterHint || ""}
  ];
  const entries=[];
  for(const source of sources){
    const parts=String(source.text || "").split(/\r?\n|(?<=[.!?。！？])\s+/).map(x=>x.trim()).filter(Boolean);
    for(const part of parts){
      const c=_promptConstraint(part);
      if(c) entries.push({...c, source:source.label});
    }
  }
  const warnings=[], seen=new Set(), sourceTopicSeen=new Set();
  // Chỉ phát một cảnh báo cho mỗi cặp nguồn + chủ đề; không tạo tổ hợp mọi câu
  // với mọi câu vì một nhóm quy tắc dài có thể phình thành hàng chục cảnh báo giả.
  for(let i=0;i<entries.length;i++) for(let j=i+1;j<entries.length;j++){
    const a=entries[i], b=entries[j];
    if(a.source===b.source || a.topic!==b.topic || a.polarity===b.polarity) continue;
    const pair=[a.topic,a.source,b.source].sort().join("|");
    if(sourceTopicSeen.has(pair)) continue;
    const key=[a.topic,a.source,b.source,a.text,b.text].sort().join("|");
    if(seen.has(key)) continue;
    seen.add(key); sourceTopicSeen.add(pair);
    warnings.push("Có thể xung đột về " + a.topic + ": [" + a.source + "] “" + a.text.slice(0,180) + (a.text.length>180?"…":"") + "” ↔ [" + b.source + "] “" + b.text.slice(0,180) + (b.text.length>180?"…":"") + "”. Chỉ xử lý nếu hai yêu cầu thực sự áp dụng cùng chương/phạm vi; không sửa canon đã xác nhận.");
  }
  // Giữ prompt gọn: tối đa 3 cảnh báo đại diện. Không thêm phần còn lại vào prompt.
  const MAX_PROMPT_CONFLICT_WARNINGS = 3;
  if(warnings.length > MAX_PROMPT_CONFLICT_WARNINGS){
    const omitted = warnings.length - MAX_PROMPT_CONFLICT_WARNINGS;
    return warnings.slice(0, MAX_PROMPT_CONFLICT_WARNINGS).concat("Đã gộp/bỏ qua " + omitted + " cảnh báo trùng chủ đề hoặc ít ưu tiên; không coi đây là các mâu thuẫn đã được xác nhận.");
  }
  return warnings;
}

function characterSummaryForPrompt(list){
  const cut = (s, n) => {
    s = String(s || "").trim();
    if(!s) return "";
    return s.length > n ? s.slice(0, n) + "…" : s;
  };
  return list.map(c=>{
    const parts = [c.name || "?"];
    if(c.dead) parts.push("[ĐÃ CHẾT]");
    if(c.tier) parts.push("["+c.tier+"]");
    if(c.role) parts.push("vai trò:"+cut(c.role, 50));
    if(c.relevanceToMC) parts.push("liên quan NVC:"+cut(c.relevanceToMC, 60));
    if(c.age) parts.push("tuổi:"+c.age);
    if(c.gender) parts.push(c.gender);
    if(c.maritalStatus) parts.push("hôn nhân:"+cut(c.maritalStatus, 30));
    if(c.spouseName) parts.push("người phối ngẫu/người yêu:"+cut(c.spouseName, 50));
    if(c.maritalNotes) parts.push("ghi chú hôn nhân:"+cut(c.maritalNotes, 80));
    if(c.occupation) parts.push("nghề:"+cut(c.occupation, 40));
    if(c.faction) parts.push("phe:"+cut(c.faction, 40));
    if(c.position) parts.push("chức vị:"+cut(c.position, 40));
    if(c.realm) parts.push("CẢNH GIỚI:"+cut(c.realm, 40));
    if(c.technique) parts.push("công pháp:"+cut(c.technique, 50));
    if(c.arts) parts.push("thần thông:"+cut(c.arts, 60));
    if(c.treasure) parts.push("pháp bảo:"+cut(c.treasure, 50));
    if(c.combatPower) parts.push("sức chiến đấu:"+cut(c.combatPower, 40));
    if(c.masterLine) parts.push("sư môn:"+cut(c.masterLine, 50));
    if(c.apparentAge) parts.push("tuổi ngoại hình:"+cut(c.apparentAge, 20));
    if(c.lifespan) parts.push("thọ nguyên:"+cut(c.lifespan, 30));
    if(Array.isArray(c.aliases) && c.aliases.length) parts.push("tên khác:"+cut(c.aliases.join(", "), 50));
    /* Ngoại hình / số đo — ƯU TIÊN (để cảnh 18+ bám hồ sơ) */
    if(c.height) parts.push("cao:"+cut(c.height, 30));
    if(c.bodyType) parts.push("dáng:"+cut(c.bodyType, 40));
    if(c.measurements) parts.push("SỐ ĐO:"+cut(c.measurements, 60));
    if(c.appearance) parts.push("ngoại hình:"+cut(c.appearance, 160));
    if(c.hair) parts.push("tóc:"+cut(c.hair, 40));
    if(c.eyes) parts.push("mắt:"+cut(c.eyes, 40));
    if(c.skin) parts.push("da:"+cut(c.skin, 40));
    if(c.scars) parts.push("sẹo:"+cut(c.scars, 40));
    if(c.tattoos) parts.push("xăm:"+cut(c.tattoos, 40));
    if(c.sexualExperience) parts.push("18+:"+cut(c.sexualExperience, 100));
    if(c.preferences) parts.push("kink:"+cut(c.preferences, 80));
    if(c.boundaries) parts.push("ranh:"+cut(c.boundaries, 60));
    if(c.personality) parts.push("tính:"+cut(c.personality, 70));
    if(c.goals) parts.push("mục tiêu:"+cut(c.goals, 60));
    if(c.secret) parts.push("bí mật:"+cut(c.secret, 60));
    if(c.weakness) parts.push("điểm yếu:"+cut(c.weakness, 40));
    if(c.fear) parts.push("sợ:"+cut(c.fear, 40));
    if(c.knowledge) parts.push("biết:"+cut(c.knowledge, 60));
    if(c.currentLocation) parts.push("ở:"+cut(c.currentLocation, 40));
    if(c.mentalState) parts.push("tâm:"+cut(c.mentalState, 50));
    if(c.physicalState) parts.push("thể:"+cut(c.physicalState, 50));
    if(c.attractionToMC) parts.push("cảmMC:"+cut(c.attractionToMC, 40));
    if(c.tensionWithMC) parts.push("căngMC:"+cut(c.tensionWithMC, 40));
    if(Array.isArray(c.relationships) && c.relationships.length){
      const relTxt = c.relationships.filter(r=>r.withName).slice(0,4).map(r=>
        r.withName + (r.stage ? "("+cut(r.stage,20)+")" : "") + (r.notes ? ":"+cut(r.notes,40) : "")
      ).join("; ");
      if(relTxt) parts.push("quan hệ:"+relTxt);
    }
    if(c.notes) parts.push("note:"+cut(c.notes, 50));
    if(c.lastAppearance != null) parts.push("ch"+c.lastAppearance);
    return "- " + parts.join(" | ");
  }).join("\n");
}

function buildStoryBibleSummary(options){
  const lines = [];
  const p = state.mainCharProfile;
  if(p && p.name){
    const parts = [p.name];
    if(p.age) parts.push("tuổi:"+p.age);
    if(p.gender) parts.push(p.gender);
    if(p.maritalStatus) parts.push("hôn nhân:"+p.maritalStatus);
    if(p.spouseName) parts.push("người phối ngẫu/người yêu:"+p.spouseName);
    if(p.occupation) parts.push("nghề:"+p.occupation);
    if(p.height) parts.push("cao:"+p.height);
    if(p.bodyType) parts.push("dáng:"+p.bodyType);
    if(p.measurements) parts.push("SỐ ĐO:"+String(p.measurements).slice(0,80));
    if(p.appearance) parts.push("ngoại hình:"+String(p.appearance).slice(0,200));
    if(p.hair) parts.push("tóc:"+p.hair);
    if(p.eyes) parts.push("mắt:"+p.eyes);
    if(p.skin) parts.push("da:"+p.skin);
    if(p.sexualExperience) parts.push("18+:"+String(p.sexualExperience).slice(0,320));
    if(p.preferences) parts.push("kink:"+String(p.preferences).slice(0,140));
    if(p.skills) parts.push("kỹ năng:"+p.skills);
    if(p.realm) parts.push("CẢNH GIỚI:"+p.realm);
    if(p.technique) parts.push("công pháp:"+String(p.technique).slice(0,60));
    if(p.arts) parts.push("thần thông:"+String(p.arts).slice(0,80));
    if(p.treasure) parts.push("pháp bảo:"+String(p.treasure).slice(0,60));
    if(p.faction) parts.push("thế lực:"+String(p.faction).slice(0,40));
    if(p.position) parts.push("chức vị:"+String(p.position).slice(0,40));
    if(p.apparentAge) parts.push("tuổi ngoại hình:"+p.apparentAge);
    if(p.currentLocation) parts.push("ở:"+p.currentLocation);
    if(p.goals) parts.push("mục tiêu:"+p.goals);
    if(p.physicalState) parts.push("thể trạng:"+p.physicalState);
    if(p.mentalState) parts.push("tâm lý:"+p.mentalState);
    lines.push("NHÂN VẬT CHÍNH (BÁM HỒ SƠ — số đo/ngoại hình KHÔNG được bịa khác): " + parts.join(" | "));
  }
  if(state.mainPlot) lines.push("CỐT TRUYỆN: " + state.mainPlot);
  if(state.genre) lines.push("THỂ LOẠI: " + state.genre);
  if(state.worldSetting) lines.push("THẾ GIỚI: " + state.worldSetting);
  if(state.worldRules) lines.push("QUY TẮC THẾ GIỚI: " + state.worldRules);
  { const _cs = cultivationSystemBlock(state); if(_cs) lines.push(_cs); }
  if(!(options && options.includeOtherRules === false) && state.antagonist) lines.push("QUY TẮC KHÁC: " + state.antagonist);
  if(state.worldDescription) lines.push("MIÊU TẢ THẾ GIỚI: " + state.worldDescription);
  if(state.pronounRules) lines.push("QUY TẮC XƯNG HÔ:\n" + state.pronounRules);
  if(state.storyBibleLocked) lines.push("(Story Bible đã KHÓA.)");
  return lines.join("\n");
}

function relevantCharacters(limit){
  limit = limit || 8;
  const chapters = Array.isArray(state.chapters) ? state.chapters : [];
  const recentText = normalizeName(chapters.slice(-2).map(c=> (c.text||"") + " " + (c.summary||"")).join(" "));
  const mainName = normalizeName(state.mainCharProfile && state.mainCharProfile.name || "");
  const scored = (state.characters || []).filter(c=>{
    if(!c || !c.name || c.dead || c.isDead) return false;
    if(mainName && normalizeName(c.name) === mainName) return false;
    const gap = c.lastAppearance == null ? 999 : chapters.length - Number(c.lastAppearance);
    if(c.tier === 'minor' && gap > 2 && !recentText.includes(normalizeName(c.name))) return false;
    if(c.tier === 'supporting' && gap > 8 && !recentText.includes(normalizeName(c.name)) && !c.locked) return false;
    return true;
  }).map(c=>{
    let score = 0;
    if(c.locked) score += 8;
    if(c.tier === 'major') score += 7;
    if(c.tier === 'important') score += 5;
    if(c.tier === 'supporting') score += 2;
    if(c.tier === 'minor') score += 0.5;
    const nName = normalizeName(c.name);
    if(nName && recentText.includes(nName)) score += 12;
    const gap = c.lastAppearance == null ? 999 : chapters.length - Number(c.lastAppearance);
    if(gap <= 1) score += 6;
    else if(gap <= 3) score += 3;
    else if(gap <= 8) score += Math.max(0, 2 - gap*0.15);
    if(c.attractionToMC || c.tensionWithMC) score += 1.5;
    return { c, score };
  });
  scored.sort((a,b)=> b.score - a.score);
  return scored.slice(0, limit).map(s=>s.c);
}

function extractCharacterCardsV102(text){
  const hay=normalizeName(text||"");
  const chars=state.characters||[];
  const scored=chars.map(c=>{
    const name=normalizeName(c.name);
    if(!name) return {c,score:-999};
    let score=0;
    if(hay.includes(name)) score+=20;
    if(c.tier==="major")score+=7; else if(c.tier==="important")score+=5; else if(c.tier==="supporting")score+=2;
    if(c.lastAppearance!=null && state.chapters.length-c.lastAppearance<=2)score+=5;
    return {c,score};
  }).filter(x=>x.score>0).sort((a,b)=>b.score-a.score).slice(0,Math.min(5,Number(state.tokenCapPerPrompt)||5));
  const cards=scored.map(({c})=>({
    id:c.id,name:c.name,keys:[c.name,c.alias,c.role,c.faction,c.currentLocation].filter(Boolean).join(", "),
    state:{location:c.currentLocation||"",physical:c.physicalState||"",mental:c.mentalState||"",dead:!!c.dead},
    profile:{appearance:c.appearance||"",personality:c.personality||"",goals:c.goals||""},
    updatedAt:Date.now()
  }));
  state.characterCards=cards;
  return cards;
}

function buildStyleBlock(){
  const s = state.styleBible || {};
  const parts = [];
  const povMap = { third_limited: "Ngôi 3 giới hạn — mỗi cảnh/đoạn bám sát MỘT nhân vật (thường là nhân vật chính; được chuyển sang nhân vật phụ ở cảnh khác, có chuyển cảnh rõ), không nhảy vào đầu nhiều người trong cùng đoạn; nhân vật phụ vẫn có việc riêng, lời thoại và hành động chủ động", third_omniscient: "Ngôi 3 toàn tri", first: "Ngôi 1" };
  const tenseMap = { past: "Quá khứ", present: "Hiện tại" };
  if(s.pov) parts.push("NGÔI: " + (povMap[s.pov] || s.pov));
  if(s.tense) parts.push("THÌ: " + (tenseMap[s.tense] || s.tense));
  if(s.tone) parts.push("TÔNG: " + s.tone);
  if(s.extra) parts.push("VĂN PHONG: " + s.extra);
  if(s.sample) parts.push("ĐOẠN VĂN MẪU (bắt chước):\n\"\"\"\n" + s.sample + "\n\"\"\"");
  return parts.length ? parts.join("\n") : "";
}

function loreBuild(cards, text, budget){
  const hits = loreScan(cards, text).sort((a,b)=> (Number(b.c.priority)||50) - (Number(a.c.priority)||50));
  const parts = [], active = [], dropped = []; let used = 0;
  for(const h of hits){
    if(active.length >= 5){ dropped.push(h.c.name||"?"); continue; }
    const block = "• " + (h.c.name||"?") + ": " + String(h.c.content).trim();
    const t = estimateTokens(block);
    if(used + t > budget){ dropped.push(h.c.name||"?"); continue; }
    used += t; parts.push(block); active.push(h.c.name||"?");
  }
  return { text: parts.length ? "THẺ TRI THỨC (Lorebook — bắt buộc tuân thủ khi nhân vật/đối tượng xuất hiện):\n" + parts.join("\n") : "", active, dropped, used, total: cards.length, budget };
}

function loreScan(cards, text){
  const hits = [];
  for(const c of cards){
    if(c.enabled === false || !String(c.content||"").trim()) continue;
    if(c.always){ hits.push({ c, why:"luôn bật" }); continue; }
    for(const k of loreKeyList(c)){
      const re = loreCompileKey(k);
      if(re && re.test(text)){ hits.push({ c, why:k }); break; }
    }
  }
  return hits;
}

function loreScanText(){
  const recent = (state.chapters||[]).slice(-2).map(c=>c.text||"").join("\n\n").slice(-12000);
  return recent + "\n" + (state.directive||"") + "\n" + (state.currentStatus||"").slice(0,1500);
}

function loreCards(){ if(!Array.isArray(state.lorebook)) state.lorebook = []; return state.lorebook; }

function loreKeyList(c){ return String(c.keys||"").split(/[,;\n]+/).map(s=>s.trim()).filter(Boolean); }

function loreCompileKey(k){
  const m = k.match(/^\/(.+)\/([a-z]*)$/i);
  try{
    if(m) return new RegExp(m[1], Array.from(new Set((m[2].replace(/[gy]/g,"")+"iu").split(""))).join(""));
    const esc = k.replace(/[.*+?^${}()|[\]\\]/g,"\\$&").replace(/\s+/g,"\\s+");
    return new RegExp("(?:^|[^\\p{L}\\p{N}_])" + esc + "(?![\\p{L}\\p{N}_])", "iu");
  }catch(e){ return null; }
}

function loreForPrompt(){
  const budget = Math.max(200, Number(state.loreBudgetTokens) || 2000);
  lastLoreInfo = loreBuild(loreCards(), loreScanText(), budget);
  renderLoreStatus();
  return lastLoreInfo.text;
}

function buildSceneHistoryBlock(maxScenes){
  maxScenes = maxScenes || 5;
  if(!state.includeScenesInPrompt) return "";
  const scenes = (state.scenes || []).slice(-(Math.min(maxScenes || 6, 6)));
  if(!scenes.length) return "";
  const lines = scenes.map(s=>{
    const p = (s.participants||[]).join("&");
    return "Ch" + (s.chapter||"?") + " [" + p + "] " + (s.title||"") + " — intensity " + (s.intensity||0) + "/10" + (s.structure ? ", structure: " + s.structure : "") + (s.aftermath ? " → " + s.aftermath : "");
  });
  return "LỊCH SỬ CẢNH 18+ (KHÔNG lặp cấu trúc / lời thoại / chi tiết):\n" + lines.join("\n");
}

function buildConsentBlock(){
  const log = state.consentLog || [];
  if(!log.length) return "";
  const lines = log.slice(-8).map(c=> "Ch" + (c.chapter||"?") + ": " + (c.charA||"?") + " & " + (c.charB||"?") + " — " + (c.action||"") + (c.boundary ? " (ranh giới: " + c.boundary + ")" : ""));
  return "CONSENT LOG:\n" + lines.join("\n");
}

function matureFocusPrompt(){
  const f=normalizeChapterMatureFocus(state.chapterMatureFocus);
  if(f === "primary") return "TRỌNG TÂM TRƯỞNG THÀNH: PRIMARY. Chủ đề trưởng thành là một trọng tâm được người dùng chỉ định cho chương này. Chỉ triển khai trong phạm vi brief/mạch truyện đã có; không tự mở tuyến mới. Cốt truyện vẫn phải tiến triển song song: cảnh nóng phải làm đổi quan hệ/quyền lực/bí mật/hậu quả, không lặp một cảnh để kéo dài.";
  if(f === "secondary") return "TRỌNG TÂM TRƯỞNG THÀNH: SECONDARY. Chỉ sử dụng nội dung trưởng thành khi brief hoặc diễn biến hiện tại yêu cầu rõ. Không biến nó thành trọng tâm và không tự chèn cảnh chỉ để tăng nhiệt.";
  return "TRỌNG TÂM TRƯỞNG THÀNH: NONE. Tuyệt đối không tự chèn hoặc kéo dài nội dung trưởng thành trong chương này, kể cả khi mạch truyện trước đó có nội dung trưởng thành.";
}

function characterCardsForPromptV102(text){
  const cards=extractCharacterCardsV102(text);
  return cards.map(c=>"- "+c.name+" | vị trí:"+ (c.state.location||"?") +" | thể trạng:"+ (c.state.physical||"?")
    +" | tâm lý:"+ (c.state.mental||"?") +" | "+String(c.profile.appearance||"").slice(0,180)).join("\n");
}

function currentOutline(){
  const nextCh = state.chapters.length + 1;
  return state.outlinePlans.find(o => nextCh >= o.from && nextCh <= o.to) || null;
}

function currentArc(){ return state.arcs.find(a=>a.status==='active') || null; }

function buildVocabularyBlock(){ return buildVocabularyBlockFrom(state); }

function estimateTokens(text){ return text ? Math.ceil(text.length / 3.2) : 0; }

function storyControlPromptClient(){ return storyControlPrompt(state); }

function characterLockPromptClient(short){
  try{ return characterLockPrompt(state.mainCharProfile, relevantCharacters(8), !!short); }catch(e){ return ""; }
}

function buildMainWritePrompt(o){
  const chapterHint = o.hintVerified === false ? "" : String(state.nextChapterHint || "");
  const { chapterNumber, isRegen, regenIndex, regenMode, descPrompt, explicitPrompt, vocabBlock, usingNsfw, context, lastChapterEnding, recentFullText, olderSummaries, plan } = o;
  const regenInstructions = {
      full: "Viết lại toàn bộ chương với văn phong tự nhiên, không lặp ý cũ.",
      continuity: "Chỉ sửa lỗi continuity, giữ nguyên cốt truyện và giọng văn.",
      depth: "Giữ sự kiện, đào sâu nội tâm và phản ứng cơ thể.",
      describe: "Giữ sự kiện, TĂNG CƯỜNG miêu tả: ngoại hình nhân vật, không khí, giác quan, chi tiết nhỏ. Không lặp lại.",
      world: "Giữ cốt truyện, bổ sung world-building qua giác quan.",
      pacing: "Giữ sự kiện, cải thiện nhịp.",
      nsfw_rewrite: "Viết lại với chi tiết 18+ táo bạo, giác quan, nội tâm."
    };

  return [
    "BẮT BUỘC NGÔN NGỮ: 100% TIẾNG VIỆT CÓ DẤU. Không tiếng Anh/Trung/Nhật/Hàn.",
    "GIỌNG VĂN: Tự nhiên như người viết thật. Câu có nhịp, có chỗ ngắn chỗ dài, có khoảng lặng.",
    vietnameseNovelWritingPrompt(),
    "",
    "Bạn là tiểu thuyết gia chuyên viết truyện dài kỳ tiếng Việt.",
    "BẮT BUỘC: Bạn đang viết CHƯƠNG THỨ " + chapterNumber + ".",
    "Truyện hiện có " + o.priorCount + " chương trước đó.",
    "",
    "🎨 " + descPrompt,
    "",
    "Bối cảnh:", context || "(chưa có — tự sáng tạo hợp lý)", "",
    storyControlPromptClient(), "",
    characterLockPromptClient(false), "",
    progressRulesPrompt(state), "",
    appearanceAnchorPrompt(state, usingNsfw), "",
    lastChapterEnding ? ("===== ĐOẠN KẾT CHƯƠNG TRƯỚC (PHẢI TIẾP NỐI) =====\n" + lastChapterEnding + "\n===== HẾT =====\n\nChương mới tiếp nối đoạn kết trên: nếu đoạn kết còn một cảnh đang dở thì PHẢI bắt đầu từ đúng cảnh đó; nếu sự kiện đã khép trọn thì ĐƯỢC cho thời gian trôi bằng một câu chuyển tự nhiên trong mạch kể (hôm sau, vài ngày sau… — không dùng nhãn ngày giờ) theo mục THỜI GIAN TRUYỆN.\nĐỊA ĐIỂM MỞ CHƯƠNG — KHÓA CỨNG: đoạn mở đầu PHẢI diễn ra ĐÚNG địa điểm, thời điểm và với đúng những người đang có mặt như trong đoạn kết chương trước (ví dụ chương trước kết ở biệt thự của A thì chương này vẫn bắt đầu ở biệt thự của A). Chỉ được chuyển địa điểm khi đoạn kết đã nói rõ nhân vật sắp rời đi/đến nơi khác, hoặc sau một câu chuyển cảnh tự nhiên trong mạch kể (di chuyển, thời gian trôi). Tuyệt đối không nhảy sang nhà/phòng trọ/nơi ở của nhân vật khác ngay từ câu đầu.") : "",
    recentFullText ? ("\nChương gần (tránh lặp sự kiện / cấu trúc):\n" + recentFullText) : "",
    olderSummaries ? ("\nTÓM TẮT CHƯƠNG XA:\n" + olderSummaries) : "",
    plan ? ("\nKẾ HOẠCH CHƯƠNG " + chapterNumber + ":\n" + plan) : "",
    plan ? "\nBEAT LEDGER — CÁCH THI HÀNH: mã [R1], [R2]... là Required Beat bắt buộc; mã [S1], [S2]... là Support Beat do AI đề xuất, chỉ dùng khi giúp mạch truyện tự nhiên. Viết các [R] theo đúng thứ tự và để lại bằng chứng rõ trong văn xuôi bằng hành động, lời thoại, thông tin hoặc hậu quả. Trước khi viết đoạn kết, tự kiểm tra từng [R]. Nếu còn [R] chưa có bằng chứng, KHÔNG được kết chương; phải viết beat còn thiếu trước rồi mới đi tới Ending Anchor. Không được biến [S] thành nghĩa vụ hoặc mở tuyến độc lập." : "",
    "\nNGÂN SÁCH SỰ KIỆN — BẮT BUỘC:",
    "- Toàn chương chỉ có 1–3 SỰ KIỆN CHÍNH. Không thêm sự kiện lớn thứ 4 dù còn dung lượng từ.",
    "- Các cảnh/beat nhỏ là bước triển khai, phản ứng hoặc hậu quả của 1–3 sự kiện trục. Được phép có biến cố lớn lồng bên trong một sự kiện trục khi có quan hệ nhân-quả trực tiếp và thật sự cần; ghi rõ nó thuộc sự kiện nào, không mở thành tuyến độc lập, không tính là sự kiện chính thứ 4 và không tự thêm nếu không cần.",
    "- Nếu chương cần dài hơn, trước hết đào sâu diễn biến, đối thoại, nội tâm, nguyên nhân–hậu quả và chi tiết cảnh. Chỉ thêm biến cố lồng khi nó làm rõ hoặc đẩy một sự kiện trục tiến lên; không nhồi thêm cho đủ chữ. Mỗi sự kiện trục phải là một BƯỚC TIẾN thật về phía mục tiêu Arc/Outline (nếu có mục TIẾN ĐỘ ARC/OUTLINE thì thực hiện đúng việc bắt buộc của chương), không dừng lại ở bước đã làm.",
    "\nNHÂN VẬT PHỤ — BẮT BUỘC:",
    "- GIỚI HẠN CỨNG: TỐI ĐA " + normalizeStoryControl(state).maxNamedCharacters + " NHÂN VẬT CÓ TÊN RIÊNG xuất hiện TRỰC TIẾP (có lời thoại hoặc hành động cụ thể) trong toàn chương, tính cả nhân vật chính. Đám đông/người qua đường không tên không tính vào số này.",
    "- Nếu chương 1 hoặc mở đầu một arc mới cần giới thiệu bối cảnh, KHÔNG dồn hết dàn nhân vật vào 1 chương — chỉ giới thiệu những ai TRỰC TIẾP tham gia 1-3 sự kiện chính của CHƯƠNG NÀY; người còn lại để dành cho chương sau.",
    "- Ưu tiên sử dụng nhân vật đã tồn tại trong hồ sơ truyện (xem mục NHÂN VẬT ĐÃ CÓ TRONG TRUYỆN ở Bối cảnh phía trên); không tùy tiện tạo nhân vật quan trọng mới.",
    "- Mỗi nhân vật xuất hiện phải có LÝ DO rõ ràng và VAI TRÒ cụ thể đối với một trong 1–3 sự kiện chính.",
    "- Nếu một nhân vật mới không thực sự cần cho cốt truyện, KHÔNG được tạo chỉ để lấp cảnh, đối thoại hoặc làm nền.",
    "- Nhân vật mới có vai trò quan trọng chỉ được xuất hiện khi kế hoạch đã chứng minh nhu cầu cốt truyện; nếu không có trong kế hoạch, không tự ý nâng một nhân vật mới thành nhân vật quan trọng.",
    "- TRƯỚC KHI VIẾT: tự đếm lại số nhân vật có tên riêng dự kiến xuất hiện; nếu quá " + normalizeStoryControl(state).maxNamedCharacters + ", cắt bớt hoặc chuyển bớt sang không tên.",
    (relevantCharacters(1).length === 0) ? "- CHƯA CÓ NHÂN VẬT PHỤ NÀO ĐƯỢC KHAI BÁO TRƯỚC. Người chỉ thoáng qua (người gác cổng, khách quán, người qua đường) để KHÔNG TÊN. Nhân vật có vai trò lặp lại hoặc gắn với mạch truyện (đối tác, người thân, đồng nghiệp, đối thủ, người tình, cấp trên) thì ĐẶT TÊN RIÊNG ngay khi xuất hiện, kèm vai trò/lý do rõ ràng để hồ sơ ghi nhận. Truyện dài cần dàn nhân vật mở rộng dần theo outline: nếu brief/outline cho phép, được giới thiệu thêm một nhân vật phụ có tên và có vai trò lặp lại khi cốt truyện cần." : "",
    isRegen ? ("\nVIẾT LẠI chương " + chapterNumber + ". Chế độ: " + (regenInstructions[regenMode]||regenInstructions.full)) : "",
    vocabBlock ? ("\n" + vocabBlock) : "",
    "",
    "ĐỘ DÀI & TỰ DO SÁNG TÁC: mục tiêu " + (state.minChapterWords || 5000) + " từ, tối thiểu " + Math.round((state.minChapterWords || 5000) * 0.95) + " từ. GỢI Ý/BRIEF LÀ XƯƠNG SỐNG, không phải kịch bản từng câu: bạn được TỰ DO sáng tác phần thân chương — thêm cảnh phụ, chuyển cảnh, hội thoại, nội tâm, cảm xúc, phản ứng, giác quan, hành động nhỏ, nguyên nhân–hậu quả, các nhịp nhỏ bên trong sự kiện — để chương tự nhiên và dài. Mỗi ý/nhịp trong brief phải thành MỘT CẢNH ĐẦY ĐỦ (bối cảnh, hành động, thoại, phản ứng, hệ quả), không tóm tắt, không nhảy cóc thời gian. Mọi cảnh phụ phải mang thông tin/cảm xúc/quyết định/thế chủ động MỚI; không lặp ý, không độn chữ. GIỚI HẠN: chỉ các sự kiện chính có trong brief, không thêm biến cố lớn ngoài brief; không phá canon; không mở arc lớn, không thêm nhân vật quan trọng mới, không tiết lộ thông tin để dành chương sau, không đổi hướng truyện. ENDING ANCHOR (điểm kết của brief) là điểm đích DUY NHẤT bắt buộc: chỉ chạm tới ở ĐOẠN CUỐI sau khi đã đủ độ dài; viết xong thì DỪNG HẲN.",
    "CHỐNG LẶP: Không lặp sự kiện, cách giải quyết, cấu trúc, cụm từ, hình ảnh đã dùng.",
    state.pronounRules ? ("\nQUY TẮC XƯNG HÔ:\n" + state.pronounRules) : "",
    usingNsfw ? ("\n" + EROTIC_STYLE_PROMPT) : "",
    usingNsfw ? ("\nMỨC 18+ BẮT BUỘC: " + explicitPrompt) : "",
    state.mature && !usingNsfw ? "Văn phong trưởng thành được phép." : "",
    "",
    o.proseOnly ? "QUY TẮC ĐẦU RA: CHỈ viết văn xuôi của chương; tên chương do hệ thống quản lý riêng." : "QUY TẮC TIÊU ĐỀ: Chỉ TÊN CHƯƠNG tiếng Việt, KHÔNG chữ 'Chương', KHÔNG số.",
    "",
    "===== NHẮC LẠI =====",
    "1. 100% TIẾNG VIỆT CÓ DẤU.",
    o.proseOnly ? "2. Chỉ văn xuôi của chương, không tiêu đề." : "2. Tiêu đề tiếng Việt, không chữ 'Chương', không số.",
    "3. Tiếp nối liền mạch từ đoạn kết chương trước.",
    "4. Xưng hô nhất quán.",
    "5. Không lặp ý, không lặp câu.",
    ((state.directive || state.nextChapterHint) ? "6. SỰ KIỆN: đúng các nhịp trong brief, mỗi nhịp phải viết đủ dài; không thêm biến cố lớn ngoài brief." : "6. MỖI CHƯƠNG CHỈ 1–3 SỰ KIỆN CHÍNH; không nhồi biến cố mới ngoài ngân sách."),
    "7. MỖI NHÂN VẬT XUẤT HIỆN PHẢI CÓ LÝ DO + VAI TRÒ; ưu tiên nhân vật đã có ở danh sách NHÂN VẬT ĐÃ CÓ TRONG TRUYỆN phía trên, không tùy tiện tạo nhân vật quan trọng mới.",
    "8. MIÊU TẢ: khi nhân vật mới xuất hiện hoặc cảnh mới mở, TẢ ngoại hình + không khí qua chi tiết cụ thể.",
    "9. BỐ CỤC: chia thành nhiều đoạn ngắn 2–4 câu (tối đa ~90 từ/đoạn), các đoạn cách nhau MỘT DÒNG TRỐNG. Mỗi lượt thoại nằm trên MỘT ĐOẠN RIÊNG (mở bằng dấu “ hoặc —). Đổi cảnh/đổi người nói/đổi nhịp thì xuống đoạn mới. TUYỆT ĐỐI không viết một khối văn liền dài.",
    state.directive ? ("===== BRIEF NGƯỜI DÙNG — ƯU TIÊN CAO NHẤT =====\nMỆNH LỆNH TOÀN VẸN (KHÔNG ĐƯỢC CẮT):\n" + String(state.directive) + "\n===== HẾT MỆNH LỆNH =====") : "",
    chapterHint ? ("===== GỢI Ý NGƯỜI DÙNG — PHẢI BÁM ĐẦY ĐỦ =====\n" + chapterHint + "\n===== HẾT GỢI Ý =====") : "",
    (state.directive || state.nextChapterHint) ? [
      "QUY TẮC BÁM BRIEF NGƯỜI DÙNG:",
      "- Phải thực hiện ĐẦY ĐỦ từng yêu cầu, chi tiết, hành động và mốc mà người dùng đã ghi; không được bỏ qua chỉ vì kế hoạch tự tạo khác.",
      "- Nếu người dùng nêu KHÚC ĐẦU và KHÚC KẾT của cùng một cảnh, hai điểm đó là ANCHOR BẮT BUỘC. Viết cầu nối giữa chúng nhưng không được đổi điểm bắt đầu hoặc điểm kết thúc.",
      "- Được thêm cảnh phụ, thoại, nội tâm, chi tiết đời thường bên trong các sự kiện của brief. Không tự mở tuyến truyện mới, không thêm mục tiêu phụ lớn, không thêm biến cố lớn, không đưa nhân vật mới quan trọng vào nếu brief không yêu cầu.",
      "- Không dùng phần bối cảnh/threads/foreshadowing để lấn át brief. Những thứ đó chỉ dùng để giữ continuity khi không mâu thuẫn.",
      "- Đạt độ dài bằng cách đào sâu diễn biến bên trong brief (không bơm tuyến khác, không kéo dài hậu cảnh sau điểm kết). Chỉ kết khi đã đủ độ dài VÀ đã tới Ending Anchor; viết xong anchor thì dừng.",
      "- Trước khi kết thúc, tự kiểm tra: (1) đã triển khai đủ các điểm người dùng yêu cầu chưa; (2) đã đi tới mốc kết thúc chưa; (3) có tự thêm tuyến/nhân vật/biến cố ngoài brief không."
    ].join("\n") : "",
    buildLengthPlan(chapterHint || state.directive, (state.minChapterWords || 5000)),
    (state.mainCharProfile && state.mainCharProfile.name) ? ("10. NHÂN VẬT CHÍNH LÀ TRỤC CỦA CHƯƠNG NÀY (phải có mặt; nhân vật phụ vẫn được có cảnh/việc riêng và hành động chủ động): " + state.mainCharProfile.name + (state.mainCharProfile.appearance ? (" — " + String(state.mainCharProfile.appearance).slice(0,150)) : "") + ". TUYỆT ĐỐI không viết chương mà thiếu hẳn nhân vật này, và không đổi tên/nhầm sang nhân vật khác.") : "",
    usingNsfw ? "7. CẢNH 18+ ƯU TIÊN CAO NHẤT — đủ 4 lớp: cơ thể (số đo hồ sơ) + cảm giác thể xác + nội tâm đa lớp + âm thanh/nhịp. Cấm chỉ kể hành động bên ngoài. Cấm bỏ cảm giác và nội tâm." : "7. (không có yêu cầu 18+ đặc biệt)",
    ...(o.proseOnly ? ["8. Định dạng: CHỈ văn xuôi của chương — KHÔNG xuất 'TIÊU ĐỀ:', 'NỘI DUNG:', markdown, ghi chú hay lời giải thích."] : ["8. Định dạng:", "TIÊU ĐỀ: <tên chương>", "NỘI DUNG:", "<toàn bộ chương>"])
  ].filter(Boolean).join("\n");
}

function buildChapterContractForGeneration(st, chapterNumber, priorChapters){
  const n = Number(chapterNumber) || (((st && st.chapters) || []).length + 1);
  const arc = activeArcOf(st), ol = outlineOf(st, n), per = ol ? outlineChapterLines(ol.content, ol) : {};
  const arcGoal = arc ? String(arc.goal || arc.name || "").trim() : "";
  // V14.5.6: chỉ lùi về 900 ký tự đầu khi outline KHÔNG đánh số chương; nếu có đánh số mà thiếu chương này thì để trống (không được lấy dòng của chương khác).
  const outlineLine = per[n] || (ol && !Object.keys(per).length && !outlineHasNumberedChapters(ol.content) ? String(ol.content || "").slice(0, 900) : "");
  // Dùng toàn bộ outline/arc làm nguồn cast: một nhân vật canon có thể được
  // nhắc ở phần setup hoặc consequence chứ không xuất hiện ngay trong dòng Ch[n].
  const arcSource = arc ? JSON.stringify(arc) : "";
  const outlineSource = ol ? String(ol.content || "") : "";
  const source = [arcGoal, arcSource, outlineSource, outlineLine, st && st.directive, st && st.nextChapterHint,
    priorChapters && priorChapters.length ? priorChapters[priorChapters.length - 1].text.slice(-1800) : ""].join(" ").toLowerCase();
  const allowed = [], known = [];
  const add = (arr, v) => { const s = String(v || "").replace(/\s+/g, " ").trim(); if(s && !arr.some(x => normalizeName(x) === normalizeName(s))) arr.push(s); };
  if(st && st.mainCharProfile){ add(allowed, st.mainCharProfile.name); add(known, st.mainCharProfile.name); (st.mainCharProfile.aliases||[]).forEach(a => { add(allowed, a); add(known, a); }); }
  ((st && st.characters) || []).forEach(c => { const name = c && (c.name || c.fullName); if(!name) return; add(known, name); (c.aliases||[]).forEach(a => add(known, a)); if(source.includes(String(name).toLowerCase())) add(allowed, name); });
  const itemsInfo = ol ? outlineChapterItems(ol.content, ol)[n] : null;
  const required = [];
  if(outlineLine) required.push("[OUTLINE Ch" + n + "] " + outlineLine);
  if(arcGoal) required.push("[ARC] " + arcGoal);
  return { chapterNumber:n, arcGoal, chapterOutline:outlineLine, requiredBeats:required,
    outlineItems:(itemsInfo && itemsInfo.items.length >= 3) ? itemsInfo.items.slice(0, 10) : [], outlineMeta:(itemsInfo && itemsInfo.meta) || {},
    allowedCharacters:allowed, canonicalCharacters:known, knownCharacters:known,
    forbiddenDrift:["Không đổi mục tiêu Arc/Outline của chương.","Không tự biến nhân vật ngoài allowed cast thành tuyến chính.","Không đổi nghề, tài nguyên, địa vị hoặc lớp vỏ sinh tồn của nhân vật chính.","Không mở tuyến truyện, địa điểm hoặc nhân vật mới không liên quan nếu Outline không ghi rõ."],
    userBrief:[st && st.directive, st && st.nextChapterHint].filter(Boolean).join(" "),
    // Nguồn đối chiếu TÊN cho validator (không đưa vào prompt): toàn bộ Outline/Arc + Mệnh lệnh/Gợi ý + 2 chương gần nhất.
    // Nhân vật đã có tên trong Outline/chương trước nhưng chưa được hậu kỳ thêm vào Character Database vẫn hợp lệ.
    nameSource:[arcGoal, arcSource, outlineSource, st && st.directive, st && st.nextChapterHint].concat((priorChapters||[]).slice(-2).map(c => String(c && c.text || "").slice(-6000))).filter(Boolean).join(" ").slice(0, 30000),
    openingContinuity:priorChapters && priorChapters.length ? priorChapters[priorChapters.length-1].text.slice(-1500) : "",
    mustChange:outlineLine || arcGoal || "Chương phải tạo một bước tiến không thể đảo ngược.", minWords:adaptiveChapterWordLimits(st).minAccept, maxWords:adaptiveChapterWordLimits(st).maxAccept };
}

function adaptiveRequiredBeatBlock(st, chapterNumber){
  const lines = [], n = Number(chapterNumber) || (((st && st.chapters) || []).length + 1);
  const ol = outlineOf(st, n);
  let hasOutlineBeat = false;
  if(ol){
    const per = outlineChapterLines(ol.content, ol);
    if(per[n]) { hasOutlineBeat = true; lines.push("[OUTLINE Ch" + n + "] " + String(per[n]).replace(/\s+/g, " ").slice(0, 1000)); }
  }
  // buildAdaptiveScenePlanPrompt đã nhận brief/hint riêng; chỉ lặp chúng vào từng scene khi không có Outline.
  if(!hasOutlineBeat && st && st.directive) lines.push("[BRIEF] " + String(st.directive).replace(/\s+/g, " ").slice(0, 700));
  if(!hasOutlineBeat && st && st.nextChapterHint) lines.push("[HINT] " + String(st.nextChapterHint).replace(/\s+/g, " ").slice(0, 700));
  return lines.join("\n");
}

function compactSceneStyleLock(usingNsfw){
  const sb = state.styleBible || {}, parts = [
    "desc=" + String(state.descriptionLevel || "balanced").slice(0, 20),
    "pov=" + String(sb.pov || "third_limited").slice(0, 24),
    "tense=" + String(sb.tense || "past").slice(0, 16)
  ];
  if(sb.tone) parts.push("tone=" + String(sb.tone).replace(/\s+/g, " ").slice(0, 100));
  if(state.pronounRules) parts.push("xưng_hô=" + String(state.pronounRules).replace(/\s+/g, " ").slice(0, 180));
  if(usingNsfw || state.mature){
    parts.unshift("RÀO_CHẮN_TUỔI_BẮT_BUỘC=" + ageGuardPrompt(state).replace(/\s+/g, " ").replace(/^RÀO CHẮN TUỔI \(bắt buộc\):\s*/, "").slice(0, 420));
    const lvl = String(state.explicitLevel || "sensual");
    parts.push("adult_level=" + lvl.slice(0, 20));
    /* V14.7.3: dùng ĐÚNG mức người dùng chọn (trước đây "wild" bị hạ xuống "strong" và cắt 330 ký tự); mức Mạnh/Cực mạnh mang thêm bộ quy tắc cảnh nóng. */
    parts.push("mức_18+=" + String(EXPLICIT_PROMPTS[lvl] || EXPLICIT_PROMPTS.sensual).replace(/\s+/g, " ").slice(0, 600));
    if(lvl === "strong" || lvl === "wild"){ parts.push(EROTIC_SCENE_LOCK); try{ const _ev = (typeof eroticVarietyBlock === "function") ? eroticVarietyBlock(state, { chapterNumber: (state.chapters||[]).length + 1 }) : ""; if(_ev) parts.push(_ev.replace(/\s+/g, " ")); }catch(_e){} }   /* V14.9.3 */
  }
  const vocab = buildVocabularyBlock();
  if(vocab) parts.push("từ_khóa=" + vocab.replace(/\s+/g, " ").slice(0, 260));
  return parts.join("; ");
}

function adaptiveSceneRoute(scene, o, tail){
  return decideSceneRoute(scene, o, tail, { state, nsfwModel: state.modelNsfw });   // V14.10.0: cùng quy tắc với worker (shared/core.js)
}

function matureFocusAllowsRouting(){
  if(!state.mature) return false;
  return normalizeChapterMatureFocus(state.chapterMatureFocus) !== "none";
}
// <<CLIENT-MIRROR:END>>

// ===== V12 Writing Engine =====

/* V12.20 — Tự sửa từ lỗi ghép: gửi các CÂU chứa từ lỗi cho model, nhận lại câu đã sửa, chỉ nhận nếu bỏ từ lỗi và giữ phần lớn từ còn lại. */
async function fixStrayWordsWithAI(job, text, allowNames, model, isNsfw) {
  const res = { text, fixed: 0, samples: [] };
  try {
    let cur = String(text || "");
    for (let round = 0; round < 2; round++) {
      if (writeTimeLeft(isNsfw) < 45000) break;
      const stray = findStrayWords(cur, allowNames, 40).filter(w => _hasVnDiacritic(w) || w[0] === w[0].toLowerCase());
      if (!stray.length) break;
      const items = locateWordSentences(cur, stray).slice(0, 30);
      if (!items.length) break;
      const lines = items.map((it, i) => `${i + 1}) Từ lỗi: "${it.word}"${it.extra ? " + " + it.extra.map(x => '"' + x + '"').join(", ") : ""}\n   Ngay trước đó: ${it.before || "(đầu đoạn)"}\n   Câu lỗi: ${it.sentence.replace(/\n+/g, " ")}`);
      const prompt = [
        "Đây là các câu trong một truyện tiếng Việt. Mỗi câu có một từ bị LỖI SINH CHỮ (model ghép nhầm âm tiết tiếng Việt với chữ tiếng Anh/ký tự lạ, ví dụ \"mươititude\", \"bănnton\").",
        "NHIỆM VỤ: viết lại ĐÚNG câu đó, CHỈ thay từ lỗi bằng từ/cụm tiếng Việt tự nhiên đúng ý câu (suy từ ngữ cảnh). Giữ nguyên mọi chữ khác, tên riêng, dấu câu, giọng văn. Không thêm ý, không bỏ ý, không giải thích.",
        "Trả về mỗi câu một dòng đúng định dạng:  số|câu đã sửa   (một dòng cho mỗi câu, giữ nguyên số thứ tự).",
        "", lines.join("\n")
      ].join("\n");
      const r = await callExtract({ endpoint: job.apiEndpoint, apiKey: job.apiKey, model, messages: [{ role: "user", content: prompt }], maxTokens: Math.min(4000, 400 + items.length * 220), temperature: 0.2 }, 1);
      const map = new Map();
      String(r.text || "").split(/\n+/).forEach(l => { const m = l.match(/^\s*(\d+)\s*[|)\]:.]\s*(.+)$/); if (m) map.set(Number(m[1]), m[2].trim()); });
      let out = cur, any = 0;
      for (let i = items.length - 1; i >= 0; i--) {
        const it = items[i], fixed = map.get(i + 1);
        if (!fixed) continue;
        const bads = [it.word].concat(it.extra || []);
        if (!acceptWordFix(it.sentence, fixed, bads)) continue;
        out = out.slice(0, it.start) + fixed + out.slice(it.end);
        any++; res.fixed++; if (res.samples.length < 3) res.samples.push(it.word);
      }
      cur = out;
      if (!any) break;
    }
    res.text = cur;
  } catch (e) { /* sửa lỗi chữ là phần phụ: lỗi thì giữ nguyên văn bản */ }
  return res;
}

// V12.46: rà ngữ nghĩa theo từng câu; chỉ vá cụm nguyên văn có confidence cao.
async function semanticProseCheckWithAI(job, text, model, isNsfw) {
  const res = { text: String(text || ""), fixed: [], warnings: [], calls: 0 };
  try {
    for (let offset = 0; ; offset += 18) {
      if (writeTimeLeft(isNsfw) < 45000) { res.warnings.push({ reason: "Chưa rà hết chương vì không còn đủ thời gian Background." }); break; }
      const all = splitSemanticSentences(res.text, 1000), batch = all.slice(offset, offset + 18);
      if (!batch.length) break;
      if (res.calls >= 12) { res.warnings.push({ reason: "Chưa rà hết chương vì giới hạn số lượt kiểm tra." }); break; }
      res.calls++;
      const r = await callExtract({ endpoint: job.apiEndpoint, apiKey: job.apiKey, model, messages: [{ role: "user", content: buildSemanticProseCheckPrompt(batch) }], maxTokens: Math.min(5000, 500 + batch.length * 180), temperature: 0.05 }, 1);
      const applied = applySemanticProseFixes(res.text, batch, parseSemanticProseCheckResponse(r.text), 0.85);
      res.text = applied.text; res.fixed = res.fixed.concat(applied.applied); res.warnings = res.warnings.concat(applied.warnings);
    }
  } catch (e) { res.warnings.push({ reason: "Semantic Prose Check lỗi API: " + (e.message || e) }); }
  return res;
}


/* V12.20 — Khép câu cuối bị cụt: nhờ model viết nốt 1–3 câu; nếu không được thì lùi về câu hoàn chỉnh gần nhất. */
async function closeDanglingEnding(job, text, closingBeat, model, isNsfw) {
  const base = String(text || "").replace(/\s+$/, "");
  if (writeTimeLeft(isNsfw) > 40000) {
    try {
      const prompt = [
        "Đoạn cuối của chương truyện dưới đây bị CỤT giữa câu (hết dung lượng/đứt kết nối).",
        "Viết NỐT đúng từ chỗ cụt: bắt đầu bằng phần còn thiếu của chính câu đang dở (KHÔNG chép lại phần đã có), hoàn tất câu rồi khép chương trong tổng cộng 1–3 câu ngắn. Không thêm sự kiện, nhân vật hay cảnh mới; không tóm tắt; không giải thích.",
        closingBeat ? ("Người dùng muốn chương kết ở: " + closingBeat + "\n(Chỉ dùng nếu câu dở đang dẫn tới đó; nếu ý đó đã được viết rồi thì chỉ hoàn tất câu và dừng.)") : "",
        "ĐOẠN CUỐI:", base.slice(-1800),
        "Chỉ trả về phần viết nốt."
      ].filter(Boolean).join("\n\n");
      const r = await callWithRetry({ endpoint: job.apiEndpoint, apiKey: job.apiKey, model, messages: [{ role: "system", content: SYSTEM_PROMPT }, { role: "user", content: prompt }], maxTokens: 500, temperature: 0.5, totalMs: 60000, creative: true }, 1);
      let add = stripForeign(stripThinkingOutput(String(r.text || "").trim()));
      add = add.replace(/^\s*(?:\.\.\.|…)\s*/, "").trim();
      if (add && add.length < 900 && !detectNonVietnamese(add)) {
        const sep = /\s$/.test(text) || /^[,.!?…;:”"’')]/.test(add) ? "" : " ";
        const joined = base + sep + add;
        if (endsCleanly(joined)) return { text: joined, how: "ai" };
        const tr = trimToLastSentence(joined, 0.6);
        if (tr.cut || endsCleanly(tr.text)) return { text: tr.text, how: "ai" };
      }
    } catch (_) {}
  }
  const tr = trimToLastSentence(base, 0.5);
  return { text: tr.text, how: tr.cut ? "trim" : "none" };
}

/* V14.0.6: VIẾT NỀN THEO ADAPTIVE SCENE — dùng ĐÚNG vòng điều phối của client (runAdaptiveChapterPipeline trong shared/core.js):
   Chapter Contract -> Scene Graph (validate) -> viết từng scene -> top-up. Plan bị từ chối => ném lỗi PLAN_REJECTED,
   KHÔNG lặng lẽ quay về writer cũ. Đồng hồ DEADLINE của job quyết định lúc dừng top-up. */
async function generateAdaptiveWorkerChapter(job, c) {
  const { state, chapters, chapterNumber, mirrorContext, isNsfw, model, hotKeyword, minWords, maxWords } = c;
  const draft = !!job.draftOnly;
  const left = () => draft ? (timeLeft() - 30000) : writeTimeLeft(isNsfw);
  const routingNsfwModel = String(job.modelNsfw || state.modelNsfw || "").trim();
  /* V14.5.3: model thinking (deepseek-v4.x...) dùng chung max_tokens cho reasoning -> scene bị cắt ngắn giữa câu, rà AI trả JSON rỗng.
     (1) luôn gửi lệnh TẮT thinking (kể cả lệnh viết văn; creative chỉ ảnh hưởng lấy mẫu); (2) endpoint phớt lờ lệnh -> đo reasoning thực tế và
     cộng "đệm suy nghĩ" vào MỌI lệnh sau; (3) lệnh ngắn (rà/vá JSON) hoặc content rỗng bị reasoning ăn sạch -> gọi lại ngay một lần với đệm. */
  let thinkMargin = 0;
  let sceneApiError = "";
  const callAI = async (prompt, opts) => {
    const planCall = opts.systemPrompt === SCENE_PLAN_SYSTEM_PROMPT;
    const baseTokens = opts.maxTokens || 3000;
    /* V14.7.39: chương nóng không còn đẩy MỌI lời gọi sang model NSFW. Chỉ văn xuôi (scene/bù từ/vá/sửa) giữ model NSFW; lập kế hoạch lượt đầu dùng model chính
       (lượt thử lại mới dùng model NSFW phòng bị từ chối nội dung), và 2 lời gọi chỉ đọc-chấm JSON dùng model "check" (hoặc model chính). */
    const judgeCall = /^\s*KIỂM TRA (?:MỘT SCENE|SỰ KIỆN BẮT BUỘC)/.test(String(prompt || ""));
    const callModel = (planCall && baseTokens <= 5000) ? job.model : judgeCall ? modelForStep(state, "check", job.model) : (opts.modelOverride || model);
    const run = () => (planCall ? callExtract : callWithRetry)({
      endpoint: job.apiEndpoint, apiKey: job.apiKey, model: callModel,
      messages: [{ role: "system", content: opts.systemPrompt || SYSTEM_PROMPT }, { role: "user", content: prompt }],
      maxTokens: Math.min(AI_MAX_OUTPUT_TOKENS, baseTokens + thinkMargin), temperature: opts.temperature,
      frequencyPenalty: opts.frequency_penalty, presencePenalty: opts.presence_penalty,
      totalMs: Math.max(45000, Math.min(240000, left() - 8000)), creative: !planCall, noReasoning: true
    }, 2);
    let r = await run();
    const rl = Number(r.reasoningLen) || 0;
    if (rl > 0) {
      const before = thinkMargin;
      thinkMargin = Math.min(4000, Math.max(thinkMargin, Math.ceil(rl / 3) + 200));
      const contentLost = String(r.text || "").length <= rl + 20; // content rỗng (text chỉ là phần reasoning được vớt lại)
      if (!planCall && r.finishReason === "length" && thinkMargin > before && (contentLost || baseTokens <= 1000) && left() > 60000) {
        try { const r2 = await run(); if (String(r2.text || "").trim()) r = r2; } catch (_) {}
      }
    }
    return { text: r.text, finishReason: r.finishReason };
  };
  // Cùng quy tắc với adaptiveSceneRoute của client, nhưng model 18+ lấy từ cấu hình job (state của job không giữ modelNsfw).
  const route = (scene, o, tail) => decideSceneRoute(scene, o, tail, { state, nsfwModel: routingNsfwModel });   // V14.10.0: cùng hàm với client (shared/core.js)
  /* V14.8.8: WORKER TỰ XÁC MINH checkpoint. Bỏ qua hoàn toàn job.resumeSig/job.resumeParts do client gửi (client có thể gửi cặp tùy ý).
     Chữ ký + các thành phần được tính lại từ storyState mà worker sắp dùng để viết (chapterResumeSigParts), và checkpoint phải do CHÍNH SERVER ký HMAC (khóa dẫn xuất từ JOB_SECRET). */
  const _cpExtra = { modelNsfw: routingNsfwModel };
  const _exParts = chapterResumeSigParts(state, chapterNumber, _cpExtra), _exSig = makeResumeSignature(_exParts);
  let _resumeCp = null;
  if (job.resumeCheckpoint) {
    const _cp = job.resumeCheckpoint, _key = encryptionKey();
    let _macOk = false;
    try { _macOk = !!_key && typeof _cp.mac === "string" && _cp.mac.length === 64 && secretsEqual(_cp.mac, checkpointMac(checkpointMacPayload(_cp))); } catch (_) { _macOk = false; }
    const _v = verifyResumeForJob(_cp, state, chapterNumber, _cpExtra, _macOk, _key ? "" : "JOB_SECRET chưa cấu hình — không thể xác thực checkpoint");
    if (_v.trusted && _cp.storyId && String(_cp.storyId) !== String(job.storyId || "")) { _v.trusted = false; _v.reasons = (_v.reasons || []).concat(["checkpoint thuộc truyện khác (storyId không khớp)"]); }   // V14.10.0
    if (_v.trusted) _resumeCp = _cp;
    else { job.resumeRejected = { at: Date.now(), reasons: _v.reasons.slice(0, 8) }; console.warn("[Checkpoint] TỪ CHỐI checkpoint chương " + chapterNumber + ": " + _v.reasons.join(" | ")); }   // giữ nguyên nội dung chương; viết lại theo luồng an toàn
  }
  const res = await runAdaptiveChapterPipeline(
    { context: mirrorContext, priorChapters: chapters, model, usingNsfw: isNsfw, resume: _resumeCp, resumeSig: _exSig, resumeParts: _exParts },
    {
      state, callAI, route, fallbackModel: job.model, maxScenes: (job.budget && job.budget.maxScenes != null) ? job.budget.maxScenes : undefined,
      onSceneDone: async (cp) => { cp.chapter = chapterNumber; cp.originJobId = String(job.jobId || ""); if (job.storyId) cp.storyId = String(job.storyId); cp.mac = checkpointMac(checkpointMacPayload(cp)); if (shouldReplaceCheckpoint(job.resumeCheckpoint, cp)) { job.resumeCheckpoint = cp; job.updatedAt = Date.now(); if (typeof job._persist === "function") await job._persist(); } },   // V14.8.3
      onSceneError: (id, msg) => { sceneApiError = String(id || "") + ": " + String(msg || "").replace(/\s+/g, " ").slice(0, 300); },
      buildContract: buildChapterContractForGeneration,
      requiredBeats: adaptiveRequiredBeatBlock,
      style: compactSceneStyleLock,
      timeLeft: left, minSceneMs: 80000, minTopUpMs: 80000,
      sceneContinuation: !(job.storyState && job.storyState.sceneContinuation === false) && state.sceneContinuation !== false, // V14.8.4: công tắc tắt viết tiếp scene
      // V14.0.16: kiểm tra từng scene (code) luôn bật; rà AI từng scene chỉ khi người dùng bật `sceneAiReview`.
      sceneRetries: 1, outlineComplete: true, sceneAiReview: state.sceneAiReview === true, sceneBeatCheck: state.beatLedgerCheck === true, beatLedger: state.beatLedgerCheck === true, sceneReviewModel: modelForStep(state, "gate", model),
      // Dọn văn bản NGAY trong vòng bù từ để số từ đếm là số từ thật sau khi cắt lặp/rò tiếng Anh.
      clean: (t) => { let x = formatParagraphs(stripForeign(stripThinkingOutput(String(t || "")))); x = safeDedupeRepeatedScene(x); x = removeEnglishLeaksDetailed(x).text; return x; },
      onNsfw: () => {}, warn: (...a) => console.warn(...a)
    }
  );
  if (!res) throw new Error("SCENE_FAILED: lỗi API khi viết scene" + (sceneApiError ? " (" + sceneApiError + ")" : "") + " — không dùng writer cũ để tránh lệch Arc. Hãy thử lại.");
  if (res.rejected) throw new Error(res.reason);
  if (!res.timedOut && !res.underTarget) job.resumeCheckpoint = null;   // V14.8.3: chương xong thì bỏ checkpoint; thiếu/hết giờ thì giữ để viết tiếp
  const issues = [];
  let text = formatParagraphs(stripForeign(stripThinkingOutput(String(res.text || ""))));
  { const dd = safeDedupeRepeatedScene(text); if (dd.length < text.length) { text = dd; issues.push("Đã cắt phần chương bị viết lặp lại từ đầu"); } }
  { const _el = removeEnglishLeaksDetailed(text); if (_el.removed.length) { text = _el.text; issues.push("Đã xóa " + _el.removed.length + " câu/đoạn tiếng Anh lẫn vào truyện"); } }
  const cap = trimToWordLimit(text, maxWords);
  text = cap.text;
  if (cap.trimmed) issues.push("Đã khóa độ dài: tối đa " + maxWords + " từ");
  /* V14.8.6: câu cuối bị cụt -> KHÔNG tự nhờ AI "khép chương" (thêm nội dung sau pipeline, lệch sổ cái). Chương thành INCOMPLETE để viết tiếp đúng scene.
     Hành vi cũ chỉ còn khi bật cờ legacyCloseEnding. */
  let endCut = false;
  if (!endsCleanly(text) && state.legacyCloseEnding !== true) { endCut = true; issues.push("Câu cuối bị cụt — chương INCOMPLETE (không tự khép bằng AI; hãy viết tiếp đúng scene)"); }
  if (!endsCleanly(text) && state.legacyCloseEnding === true && left() > 40000) {
    const closing = extractClosingBeat(state.nextChapterHint) || extractClosingBeat(state.directive);
    const ce = await closeDanglingEnding(job, text, closing, res.usedNsfw && routingNsfwModel ? routingNsfwModel : model, !!res.usedNsfw);
    text = ce.text;
    issues.push(ce.how === "ai" ? "Câu cuối bị cụt — đã nhờ AI khép chương" : "Câu cuối bị cụt — đã lùi về câu hoàn chỉnh gần nhất");
  }
  const wordCount = countWords(text);
  const _policy = chapterWordPolicy(state), _minW = _policy.minWords;
  if (res.underTarget || wordCount < _minW) issues.push("Thiếu từ: " + wordCount + "/" + _minW + (res.timedOut ? " (hết thời gian job)" : ""));
  if (res.stats) issues.push("Adaptive: " + res.stats.scenes + "/" + res.stats.plannedScenes + " scene (" + res.stats.wordsBeforeClean + " từ thô → " + res.stats.wordsAfterScenes + " sau dọn), " + res.stats.topUpAttempts + " lượt bù từ, " + (res.stats.dupDropped ? "đã cắt " + res.stats.dupDropped + " đoạn viết lặp, " : "") + (res.stats.sceneRetries ? "kiểm scene: viết lại " + res.stats.sceneRetries + " lượt (" + (res.stats.sceneRewritten || []).join(", ") + "), " : "") + (res.stats.sceneAiReviews ? res.stats.sceneAiReviews + " lượt rà AI scene, " : "") + (res.stats.sceneWarnings && res.stats.sceneWarnings.length ? (() => { const sw = summarizeSceneWarnings(res.stats, 4); return (sw.patched.length ? "scene đã vá cục bộ: " + sw.patched.join(", ") + ", " : "") + (sw.kept.length ? "⚠ scene GIỮ dù AI rà báo (cần đọc lại): " + sw.kept.join(", ") + ", " : "") + "cảnh báo scene: " + sw.shown.join(" · ") + (sw.hidden > 0 ? " (+" + sw.hidden + " cảnh báo nữa)" : "") + ", "; })() : "") + (res.stats.addedCast && res.stats.addedCast.length ? "nhân vật có trong Outline/chương trước nhưng chưa có trong Character Database: " + res.stats.addedCast.join(", ") + ", " : "") + (res.stats.strippedCast && res.stats.strippedCast.length ? "đã gỡ vai ngoài Story Bible: " + res.stats.strippedCast.join(", ") + ", " : "") + (res.stats.outlineMap === "fallback" ? "kế hoạch cảnh của AI không khớp các mục Outline nên đã dựng cảnh theo từng mục Outline, " : "") + (res.stats.outlineMissing && res.stats.outlineMissing.length ? "⚠ Outline: chưa thấy trong truyện: " + res.stats.outlineMissing.slice(0, 4).map(x => "«" + String(x).slice(0, 70) + "»").join(" · ") + ", " : "") + (res.stats.danglingTrimmed && res.stats.danglingTrimmed.length ? "đã bỏ câu dở cuối scene: " + res.stats.danglingTrimmed.join(", ") + ", " : "") + res.stats.seconds + "s viết" + (res.timedOut ? " — DỪNG SỚM vì sắp hết thời gian job" : ""));
  /* V14.8.6: Strict Completion ở worker — truncated lấy từ finishReason THẬT của pipeline (không hardcode), completed của job != COMPLETE của chương. */
  const _truncated = !!res.truncated || endCut;
  const completion = decideChapterCompletion({ wordCount, minAccept: _minW, policy: _policy, stats: Object.assign({}, res.stats || {}, { timedOut: !!res.timedOut }), timedOut: !!res.timedOut, truncated: _truncated });
  if (cap.trimmed) issues.push("Sổ cái scene tính trước khi khóa độ dài; tổng từ cuối = " + wordCount);
  const _st = res.stats || {};
  const adaptiveStats = { scenes: _st.scenes, plannedScenes: _st.plannedScenes, words: wordCount, timedOut: !!res.timedOut, chapterLifecycle: _st.chapterLifecycle || null, chapterLifecycleReason: _st.chapterLifecycleReason || null,   /* V14.11.1: trạng thái vòng đời cuối chương (additive; thiếu = suy từ văn bản) */ underTarget: !!res.underTarget, truncated: _truncated, truncatedScenes: _st.truncatedScenes || [], outlineMissing: _st.outlineMissing || [], resumedScenes: _st.resumedScenes || 0, sceneLedger: _st.sceneLedger || [], sceneLedgerSummary: _st.sceneLedgerSummary || null, qualityGate: _st.qualityGate || null, sceneTelemetry: _st.sceneTelemetry || [], topUpAttempts: _st.topUpAttempts || 0, integrity: _st.integrity || null /* V14.11.4: sổ Canon/vật dụng/kết cứng của chương (client áp vào state.integrity, idempotent) */, endingHardStop: !!_st.endingHardStop, endingEnforced: _st.endingEnforced || null, plotContext: (typeof plotChapterRecord === 'function') ? plotChapterRecord(state) : null /* V14.11.2: context cốt truyện THỰC TẾ của job (hash/nguồn/snapshot) */ };
  const title = String(state.chapterTitle || state.currentChapterTitle || ("Chương " + chapterNumber)).trim() || ("Chương " + chapterNumber);
  const _sc = normalizeStoryControl(state);
  const control = { focus: normalizeChapterMatureFocus(state.chapterMatureFocus), maxMainEvents: _sc.maxMainEvents, maxNamedCharacters: _sc.maxNamedCharacters, noRetcon: _sc.noRetcon };
  return {
    title, text, wordCount, truncated: _truncated, plan: res.plan, continuityWarnings: [], versions: [],
    completion: Object.assign({ checkedAt: Date.now(), textHash: chapterTextHash(text) }, completion), adaptiveStats,
    status: completion.state === "COMPLETE" ? undefined : completion.state,   // INCOMPLETE/PAUSED/FAILED: không được coi là chương đã chấp nhận
    modelUsed: res.usedNsfw && routingNsfwModel ? routingNsfwModel : model, isNsfw: !!res.usedNsfw, routingModel: model,
    routingReason: job.forceNsfw ? "forced" : (hotKeyword ? "keyword" : (res.usedNsfw ? "scene" : "normal")),
    polished: false, summary: "", compressed: false, createdBy: "background-v14-adaptive", createdAt: Date.now(),
    autoUpdateIssues: issues, minWordsTarget: minWords, control,
    briefUsed: { hint: String(state.nextChapterHint || "").slice(0, 4000), directive: String(state.directive || "").slice(0, 4000) }
  };
}

// V8-inspired prose path: temperature 0.82, no repetition penalties, prose-only output, style-lock continuation.
async function generateOneChapter(job) {
  const state = job.storyState;
  const chapters = Array.isArray(state.chapters) ? state.chapters : [];
  const chapterNumber = chapters.length + 1;
  const { target: minWords, hardMax: maxWords } = chapterWordLimits(state);
  const lastTail = ((chapters[chapters.length - 1] && chapters[chapters.length - 1].text) || "").slice(-1800);
  const nsfwSources = [
    state.directive || "",
    state.nextChapterHint || "",
    lastTail,
    (chapters[chapters.length - 1] && chapters[chapters.length - 1].title) || ""
  ].join("\n");
  const hotKeyword = textHasNsfwKeyword(nsfwSources);
  // V12.1 FIX: model NSFW là cấu hình job, không phụ thuộc việc client có giữ
  // modelNsfw trong storyState hay không. Điều này đặc biệt quan trọng với background job.
  const routingNsfwModel = String(job.modelNsfw || state.modelNsfw || "").trim();
  const matureFocus = normalizeChapterMatureFocus(state.chapterMatureFocus);
  // NONE luôn thắng mọi auto-detect: không được tự chèn nội dung trưởng thành.
  let isNsfw = matureFocus !== "none" && !!job.forceNsfw && !!routingNsfwModel;
  if (!isNsfw && matureFocus !== "none" && state.mature && state.nsfwMode !== "never" && routingNsfwModel && hotKeyword) {
    isNsfw = true;
  }
  // SECONDARY chỉ chuyển model khi có tín hiệu rõ từ brief/mệnh lệnh; PRIMARY mới dùng thêm heat detection.
  if (!isNsfw && matureFocus === "primary" && state.nsfwMode === "auto" && state.mature && routingNsfwModel && timeLeft() > 90000) {
    const heat = await detectHeatLevel(job, lastTail, state.nextChapterHint, state.directive);
    const threshold = Number(state.nsfwAutoThreshold) || 6;
    if (heat >= threshold) isNsfw = true;
  }
  const model = isNsfw ? (routingNsfwModel || job.model) : job.model;
  const hasBrief = !!(String(state.directive || "").trim() || String(state.nextChapterHint || "").trim());
  const closingBeat = extractClosingBeat(state.nextChapterHint) || extractClosingBeat(state.directive);
  // V12.23: GIỐNG VIẾT THƯỜNG — cùng hàm dựng ngữ cảnh (buildContextBlock), tóm tắt/đoạn gần (buildRecentBlocks),
  // bước lập kế hoạch chương (buildChapterPlanPrompt) và prompt chính (buildMainWritePrompt, chế độ proseOnly) của index.html.
  __setMirrorState(state);
  const mirrorContext = buildContextBlock({includeChapterInstructions:false});
  const recentBlocks = buildRecentBlocks(chapters);
  // V14.0.6: Adaptive Scene mặc định (giống "Tạo chương hoàn chỉnh"); chỉ tắt khi người dùng tắt cờ adaptiveScenePipeline.
  if (state.adaptiveScenePipeline !== false) {
    return generateAdaptiveWorkerChapter(job, { state, chapters, chapterNumber, mirrorContext, isNsfw, model, hotKeyword, minWords, maxWords });
  }
  let chapterPlan = "";
  if (writeTimeLeft(isNsfw) > 150000) {
    try {
      const hintMeta = chapterHintVerification(state, chapterNumber);
      const planPrompt = buildChapterPlanPrompt({ chapterNumber, context: mirrorContext, recent: recentBlocks.recentFullText, directive: state.directive, hint: hintMeta.text,
        hintVerified: hintMeta.verified, maxNamedCharacters: normalizeStoryControl(state).maxNamedCharacters, plotDensity: state.plotDensity, settingBlock: settingVarietyBlock(state, {}),
        mainCharName: state.mainCharProfile && state.mainCharProfile.name, storyControl: storyControlPrompt(state),
        mature: !!state.mature, matureFocus: state.chapterMatureFocus, castPool: castPoolForPlan(state, chapterNumber), castAllowNew: recentNamedCastCount(state, chapterNumber) < 3, craftPlanBlock: chapterCraftPlanBlock(state, chapterNumber), cultivation: cultivationActive(state),
        heatFreeStreak: (() => { let n = 0; for (let i = chapterNumber - 2; i >= 0; i--) { const t = String(((state.chapters || [])[i] || {}).text || ""); if (!t || textHasNsfwKeyword(t)) break; n++; } return n; })() });
      const pr = await callExtract({ endpoint: job.apiEndpoint, apiKey: job.apiKey, model: job.model, messages: [{ role: "user", content: planPrompt }], maxTokens: 1400, temperature: 0.45 }, 1);
      chapterPlan = String(pr.text || "").trim();
    } catch (_) { chapterPlan = ""; }
  }
  const mainPromptCore = buildMainWritePrompt({
    chapterNumber, isRegen: false, regenIndex: 0, regenMode: "full",
    descPrompt: DESCRIPTION_PROMPTS[state.descriptionLevel] || DESCRIPTION_PROMPTS.balanced,
    explicitPrompt: EXPLICIT_PROMPTS[state.explicitLevel] || EXPLICIT_PROMPTS.sensual,
    vocabBlock: buildVocabularyBlock(), usingNsfw: isNsfw,
    context: mirrorContext, lastChapterEnding: chapters.length ? String(chapters[chapters.length - 1].text || "").slice(-1000) : "",
    recentFullText: recentBlocks.recentFullText, olderSummaries: recentBlocks.olderSummaries, plan: chapterPlan,
    priorCount: chapters.length, proseOnly: true, hintVerified: chapterHintVerification(state, chapterNumber).verified
  });
  const prompt = [
    mainPromptCore,
    (isNsfw && !state.mature) ? ageGuardPrompt(state) : "",   // buildContextBlock (như viết thường) đã tự thêm rào chắn tuổi khi state.mature
    closingBeat ? ("CÚ CHỐT BẮT BUỘC LÀ CÂU/CẢNH CUỐI CÙNG CỦA CHƯƠNG: " + closingBeat + "\nCâu cuối chương phải là câu hoàn chỉnh, kết thúc bằng dấu câu.") : ""
  ].filter(Boolean).join("\n\n");

  // V12.2: nhánh trưởng thành có ngân sách output lớn hơn để không bị cụt sau một đoạn.
  const writeLeft = writeTimeLeft(isNsfw);
  const mainMaxTokens = isNsfw ? 24000 : 16000;
  const mainCallBudget = Math.max(60000, Math.min(480000, writeLeft - 15000));
  let result = await callWithRetry({ endpoint: job.apiEndpoint, apiKey: job.apiKey, model, messages: [{ role: "system", content: SYSTEM_PROMPT }, { role: "user", content: prompt }], maxTokens: mainMaxTokens, temperature: 0.85, frequencyPenalty: isNsfw ? 0.25 : 0.45, presencePenalty: isNsfw ? 0.25 : 0.35, totalMs: mainCallBudget, creative: true }, 2);
  // V12: prose-only output; strip legacy labels if a model still emits them.
  let text = String(result.text || "").trim();
  text = text.replace(/^\s*(?:TIÊU ĐỀ|TITLE)\s*:\s*[^\n]+\n+/i, "");
  text = text.replace(/^\s*NỘI DUNG\s*:\s*/i, "").trim();

  // V12.3: nếu model chèn chữ Hán/Nhật/Hàn/Cyrillic, yêu cầu viết lại bằng tiếng Việt.
  if (detectNonVietnamese(text) && writeTimeLeft(isNsfw) > 60000) {
    try {
      const retry = await callWithRetry({
        endpoint: job.apiEndpoint, apiKey: job.apiKey, model,
        messages: [{ role: "system", content: SYSTEM_PROMPT }, { role: "user", content: prompt + "\n\nCẢNH BÁO NGÔN NGỮ: Bản nháp vừa rồi có ngôn ngữ ngoài tiếng Việt. Viết lại toàn bộ, BẮT BUỘC 100% TIẾNG VIỆT CÓ DẤU; không dùng chữ Hán/Nhật/Hàn/Cyrillic; giữ nguyên cốt truyện và sự kiện." }],
        maxTokens: mainMaxTokens, temperature: 0.72, totalMs: Math.max(45000, Math.min(240000, writeTimeLeft(isNsfw) - 10000)), creative: true
      }, 1);
      if (retry.text && retry.text.trim()) text = String(retry.text).trim();
    } catch (_) {}
  }
  { const dd = dedupeRepeatedScene(text); if (dd.length < text.length) { text = dd; } }
  const initialCap = trimToWordLimit(text, maxWords);
  text = initialCap.text;
  const title = String(state.chapterTitle || state.currentChapterTitle || `Chương ${chapterNumber}`).trim() || `Chương ${chapterNumber}`;
  let truncated = result.finishReason === "length";
  const issues = [];
  let attempts = 0;
  const _sc = normalizeStoryControl(state);
  const control = { focus: matureFocus, maxMainEvents: _sc.maxMainEvents, maxNamedCharacters: _sc.maxNamedCharacters, noRetcon: _sc.noRetcon };

  // V12.2: nếu là nhánh trưởng thành, cho phép tối đa 8 lượt nối tiếp bất kể cấu hình cũ
  // chỉ đặt 4. Mỗi lượt vẫn dùng chính model đã route ở trên.
  const configuredAttempts = Number(state.autoContinueMax) || 4;
  // V12.23: số lượt viết thêm = ĐÚNG số Auto-continue người dùng đặt (không còn ép tối thiểu 4 cho 18+).
  const maxAttempts = Math.max(0, Math.min(8, configuredAttempts));
  // V12.20: có gợi ý/mệnh lệnh thì CHỈ viết tiếp khi model bị cắt giữa chừng (hết token/đứt kết nối).
  // Trước đây bản nền thấy chưa đủ số từ là tự gọi "Viết TIẾP" không kèm gợi ý -> model hết ý nên bịa cảnh mới.
  const loopGoal = hasBrief ? Math.round(minWords * 0.95) : minWords;
  let insertUsed = 0;
  const failAttempt = (why) => issues.push(`Viết tiếp #${attempts}: ${why}`);
  while ((countWords(text) < loopGoal || (closingBeat && !endingAnchorReached(text, closingBeat))) && countWords(text) < maxWords) {
    if (attempts >= maxAttempts) { issues.push(`Auto-continue dừng vì đã dùng hết ${maxAttempts}/${maxAttempts} lượt (còn ${countWords(text)}/${minWords} từ)`); break; }
    // V12.22: có gợi ý + model đã kết (không bị cắt) mà còn ngắn -> CHÈN thêm diễn biến vào TRƯỚC đoạn kết, giữ nguyên Ending Anchor.
    const insertMode = hasBrief && !truncated;
    if (attempts >= 1 && countWords(text) >= minWords * 0.6 && writeTimeLeft(isNsfw) < EXPAND_RESERVE_MS) { issues.push(`Dừng viết tiếp sớm ở ${countWords(text)}/${minWords} từ (còn ${Math.round(writeTimeLeft(isNsfw) / 1000)}s) để dành thời gian cho bước mở rộng cuối`); break; }
    if (writeTimeLeft(isNsfw) < 30000) { issues.push("Dừng viết tiếp vì hết ngân sách thời gian của job"); break; }
    attempts++;
    const current = countWords(text);
    const tail = text.slice(-5000);
    const _short = Math.min(minWords - current, maxWords - current);
    const need = Math.max(insertMode ? 400 : 800, Math.ceil(_short / Math.max(1, maxAttempts - attempts + 1)));
    let ins = null;
    if (insertMode) {
      insertUsed++;
      const ps = String(text).split(/\n\s*\n/).map(x => x.trim()).filter(Boolean);
      let k = ps.length, ew = 0;
      while (k > 1 && ew < 150 && ps.length - k < 4) { k--; ew += countWords(ps[k]); }
      if (k < 1) k = 1;
      ins = { body: ps.slice(0, k).join("\n\n"), ending: ps.slice(k).join("\n\n") };
      if (!ins.body || !ins.ending) { failAttempt("không tách được đoạn kết để chèn diễn biến"); break; }
    }
    const insertPrompt = ins ? [
      `CHÈN THÊM DIỄN BIẾN vào GIỮA chương ${chapterNumber}. Chương hiện ${current} từ, cần thêm khoảng ${need} từ. Mục tiêu ${minWords} từ, tuyệt đối không vượt ${maxWords} từ.`,
      "Bản nháp hiện đã đi tới đoạn kết quá nhanh. Hãy viết PHẦN NỐI nằm GIỮA 'ĐOẠN TRƯỚC' và 'ĐOẠN KẾT': thêm cảnh phụ, chuyển cảnh, hội thoại, nội tâm, phản ứng, giác quan, hành động nhỏ, nguyên nhân–hậu quả; mỗi nhịp phải mang thông tin/cảm xúc/quyết định MỚI, không lặp ý, không độn chữ.",
      "CẤM: viết lại hoặc tóm tắt nội dung đã có; viết nội dung của đoạn kết; kết chương; thêm biến cố lớn, nhân vật quan trọng mới, arc mới, thông tin để dành chương sau. Câu cuối của phần nối phải dẫn tự nhiên vào câu đầu của đoạn kết.",
      storyControlPrompt(state),
      (state.directive || state.nextChapterHint) ? ("KẾ HOẠCH CỦA NGƯỜI DÙNG:\n" + [state.directive ? ("MỆNH LỆNH: " + String(state.directive).trim()) : "", state.nextChapterHint ? ("GỢI Ý: " + String(state.nextChapterHint).trim()) : ""].filter(Boolean).join("\n") + (closingBeat ? ("\nENDING ANCHOR: " + closingBeat) : "")) : "",
      "ĐOẠN TRƯỚC (đã viết; giữ giọng văn, nhịp câu, POV, thì kể, xưng hô):", ins.body.slice(-3500),
      "ĐOẠN KẾT (đã viết, sẽ nằm NGAY SAU phần bạn viết; KHÔNG viết lại):", ins.ending,
      "Chỉ trả văn xuôi của phần nối, bắt đầu ngay sau câu cuối của ĐOẠN TRƯỚC."
    ].filter(Boolean).join("\n\n") : "";
    try {
      const cont = await callWithRetry({
        endpoint: job.apiEndpoint, apiKey: job.apiKey, model,
        messages: [{ role: "system", content: SYSTEM_PROMPT }, { role: "user", content: ins ? insertPrompt : [
          `Viết TIẾP chương ${chapterNumber}. Hiện ${current} từ, cần thêm khoảng ${need} từ. Mục tiêu ${minWords} từ, tuyệt đối không vượt ${maxWords} từ.`,
          endingGateInstruction(closingBeat),
          "Bắt đầu ngay sau câu cuối. Không tóm tắt, không mở chương mới, không lặp.",
          closingBeat && !endingAnchorReached(text, closingBeat)
            ? "QUAN TRỌNG: số từ hiện tại đã có thể đủ nhưng Ending Anchor CHƯA đạt. Không được tự kết chương; phải tiếp tục tới đúng mốc kết."
            : "Nếu Ending Anchor đã hoàn thành thì dừng ngay, không viết hậu cảnh thêm.",
          isNsfw
            ? "Đây là continuation của cùng một cảnh trưởng thành đã được chọn đúng model. Giữ nguyên mạch, nhịp, POV, xưng hô và trạng thái nhân vật; không tự chuyển sang cảnh mới chỉ vì đã viết được một đoạn. Tiếp tục cho đến khi đạt mục tiêu độ dài hoặc model thực sự hết output."
            : (current < minWords * 0.85
              ? `Chương còn THIẾU NHIỀU (${current}/${minWords} từ): hãy viết tiếp diễn biến mới hợp lý, liền mạch (cảnh, hội thoại, nội tâm, hành động, hệ quả) để tiến tới khoảng ${minWords} từ; KHÔNG kết chương sớm.`
              : "Nếu diễn biến đã tự nhiên đi tới điểm dừng hợp lý gần đủ số từ, hãy kết thúc chương ở đó — KHÔNG cố nhồi thêm sự kiện/tình tiết mới chỉ để kéo dài."),
          storyControlPrompt(state),
          hasBrief ? ("KẾ HOẠCH CỦA NGƯỜI DÙNG (chỉ viết nốt các ý CHƯA được viết trong đoạn đã có, đúng thứ tự; ý cuối là điểm kết chương — viết xong thì DỪNG, không thêm gì sau đó):\n" + [state.directive ? ("MỆNH LỆNH: " + String(state.directive).trim()) : "", state.nextChapterHint ? ("GỢI Ý: " + String(state.nextChapterHint).trim()) : ""].filter(Boolean).join("\n") + (closingBeat ? ("\nCÚ CHỐT CUỐI CHƯƠNG: " + closingBeat) : "") + "\nNếu các ý trong kế hoạch đã được viết hết trong đoạn đã có thì chỉ khép chương bằng 1–2 câu rồi dừng.") : "",
          "ĐOẠN CUỐI (giữ giọng văn, nhịp câu, POV, thì kể, xưng hô của đoạn này):", tail,
          "Bắt đầu ngay sau câu cuối; TUYỆT ĐỐI không viết lại từ đầu chương và không nhắc lại phần đã viết. Nếu cảnh đã khép lại tự nhiên thì chỉ viết tiếp sang diễn biến kế tiếp, không chép lại.",
          "Chỉ trả văn xuôi tiếp theo. TUYỆT ĐỐI không xuất \"TIÊU ĐỀ:\", \"NỘI DUNG:\", không viết lại chương từ đầu dù dưới dạng diễn đạt khác."
        ].join("\n\n") }],
        maxTokens: isNsfw ? 12000 : 9000, temperature: CREATIVE_TEMP, totalMs: Math.max(45000, Math.min(420000, writeTimeLeft(isNsfw) - 12000)), creative: true
      }, 2);
      if (!cont.text || cont.text.trim().length < 50) { failAttempt("AI trả rỗng/quá ngắn"); continue; }
      let contText = String(cont.text).trim();
      if (detectNonVietnamese(contText) && writeTimeLeft(isNsfw) > 60000) {
        try {
          const retry = await callWithRetry({
            endpoint: job.apiEndpoint, apiKey: job.apiKey, model,
            messages: [{ role: "system", content: SYSTEM_PROMPT }, { role: "user", content: "Viết lại phần dưới đây bằng 100% tiếng Việt có dấu. Không dùng chữ Hán/Nhật/Hàn/Cyrillic. Giữ nguyên ý, không thêm sự kiện.\n\n" + contText }],
            maxTokens: Math.min(12000, Math.max(1800, Math.ceil(contText.length / 3))), temperature: 0.45, totalMs: Math.max(45000, Math.min(180000, writeTimeLeft(isNsfw) - 10000)), creative: true
          }, 1);
          if (retry.text && retry.text.trim()) contText = String(retry.text).trim();
        } catch (_) {}
      }
      const dedupedCont = dropRestartedContinuation(text, contText);  // với chế độ chèn: so với toàn bộ chương (gồm cả đoạn kết)
      if (!dedupedCont.trim() || countWords(dedupedCont) < 40) { failAttempt("phần viết tiếp lặp lại nội dung đã có nên bị bỏ"); continue; }
      if (dedupedCont.length < contText.length) issues.push(`Viết tiếp #${attempts}: đã lược đoạn lặp`);
      contText = dedupedCont;
      const remaining = maxWords - current;
      if (remaining <= 0) break;
      const capped = trimToWordLimit(contText, remaining);
      if (ins) {
        // chèn vào trước đoạn kết; câu cuối phần chèn bị cụt thì lùi về câu hoàn chỉnh để không dính vào đoạn kết
        const mid = trimToLastSentence(capped.text, 0.6).text;
        if (countWords(mid) < 120) { failAttempt("phần chèn diễn biến quá ngắn (<120 từ) nên bị bỏ"); continue; }
        text = ins.body.replace(/\s+$/, "") + "\n\n" + mid.trim() + "\n\n" + ins.ending;
        issues.push(`Đã chèn thêm ${countWords(mid)} từ diễn biến trước đoạn kết (giữ nguyên Ending Anchor)`);
        truncated = false;
        continue;
      }
      text = text.replace(/\s+$/, "") + "\n\n" + capped.text;
      truncated = cont.finishReason === "length" || capped.trimmed;
      if (capped.trimmed) break;
    } catch (e) { failAttempt("API lỗi — " + e.message); continue; }
  }
  { const dd = dedupeRepeatedScene(text); if (dd.length < text.length) { text = dd; issues.push("Đã cắt phần chương bị viết lặp lại từ đầu"); } }
  // V12.23: MỞ RỘNG CUỐI — hết lượt viết thêm mà vẫn thiếu từ -> viết lại toàn bộ chương dài hơn (tối đa 2 lần).
  for (let ex = 1; ex <= 2; ex++) {
    const w0 = countWords(text);
    if (w0 >= loopGoal || w0 >= maxWords || w0 < 800) break;
    if (writeTimeLeft(isNsfw) < EXPAND_MIN_START_MS) { issues.push(`Bỏ qua mở rộng cuối vì chỉ còn ${Math.round(writeTimeLeft(isNsfw) / 1000)}s (cần ≥ ${EXPAND_MIN_START_MS / 1000}s)`); break; }
    try {
      const exPrompt = buildExpandInsertPrompt({
        text, wc: w0, goal: loopGoal, target: minWords, maxWords,
        directive: state.directive, hint: state.nextChapterHint, closing: closingBeat,
        style: [DESCRIPTION_PROMPTS[state.descriptionLevel] || DESCRIPTION_PROMPTS.balanced, isNsfw ? EROTIC_STYLE_PROMPT : "", isNsfw ? ("MỨC TRƯỞNG THÀNH: " + (EXPLICIT_PROMPTS[state.explicitLevel] || "")) : "", state.pronounRules ? ("QUY TẮC XƯNG HÔ:\n" + state.pronounRules) : ""].filter(Boolean).join("\n")
      });
      const rx = await callWithRetry({
        endpoint: job.apiEndpoint, apiKey: job.apiKey, model,
        messages: [{ role: "system", content: SYSTEM_PROMPT }, { role: "user", content: exPrompt }],
        maxTokens: expandMaxTokens(loopGoal * 1.04 - w0), temperature: 0.8, totalMs: Math.max(60000, Math.min(420000, writeTimeLeft(isNsfw) - 15000)), creative: true
      }, 2);
      let tx = String(rx.text || "");
      if (detectNonVietnamese(tx)) { issues.push(`Mở rộng cuối #${ex}: AI trả sai ngôn ngữ`); continue; }
      /* V12.32.13: AI chỉ trả các đoạn mới + chỗ chèn (không viết lại cả chương — vượt trần output ~7800 token). */
      const exRes = applyExpandInserts(text, parseInsertBlocks(stripThinkingOutput(tx)), maxWords);
      const acc = acceptExpandInserts(text, exRes);
      if (!acc.ok) { issues.push(`Mở rộng cuối #${ex}: ${acc.reason}`); continue; }
      text = formatParagraphs(stripForeign(acc.text)); truncated = false;
      issues.push(`Mở rộng cuối #${ex}: ${w0} → ${acc.words} từ`);
    } catch (e) { issues.push(`Mở rộng cuối #${ex}: API lỗi — ${e.message}`); }
  }
  // V12.22: ĐÃ BỎ bước 'chia đoạn làm dày' (expandChapterInPlace). Độ dài đạt bằng prompt tự do + chèn diễn biến trước đoạn kết (ở vòng viết tiếp phía trên).
  { const _el = removeEnglishLeaksDetailed(text); if (_el.removed.length) { text = _el.text; issues.push(`Đã xóa ${_el.removed.length} câu/đoạn tiếng Anh lẫn vào truyện (vd: "${_el.removed[0].slice(0, 50)}…")`); } }
  text = formatParagraphs(stripForeign(stripThinkingOutput(text)));
  const _allowNames = (state.characters || []).map(x => x && x.name).filter(Boolean);
  // V12.20: tự sửa từ lỗi ghép (mươititude, bănnton, bọcampo...) bằng cách nhờ model chép lại ĐÚNG câu chứa từ đó.
  { const fx = await fixStrayWordsWithAI(job, text, _allowNames, model, isNsfw); text = fx.text; if (fx.fixed) issues.push(`Đã tự sửa ${fx.fixed} từ lỗi (vd: ${fx.samples.join(", ")})`); }
  { const stray = findStrayWords(text, _allowNames); if (stray.length) issues.push("Từ lạ cần kiểm tra: " + stray.slice(0, 8).join(", ")); }
  // V12.46: phát hiện cụm tiếng Việt vô nghĩa theo ngữ cảnh trước Quality Gate.
  { const sem = await semanticProseCheckWithAI(job, text, model, isNsfw); text = sem.text;
    if (sem.fixed.length) issues.push("Semantic Prose Check đã sửa " + sem.fixed.length + " cụm chắc chắn: " + sem.fixed.slice(0, 3).map(x => x.phrase + " → " + x.replacement).join("; "));
    if (sem.warnings.length) issues.push("Semantic Prose Check cần người dùng xem: " + sem.warnings.slice(0, 5).map(x => x.phrase || x.reason).join("; "));
  }
  const finalCap = trimToWordLimit(text, maxWords);
  text = finalCap.text;
  if (finalCap.trimmed) issues.push(`Đã khóa độ dài: tối đa ${maxWords} từ`);
  // V12.20: câu cuối bị cụt giữa chừng -> nhờ model khép 1–3 câu; không được thì lùi về câu hoàn chỉnh gần nhất.
  if (!endsCleanly(text)) {
    const ce = await closeDanglingEnding(job, text, closingBeat, model, isNsfw);
    text = ce.text; truncated = false;
    issues.push(ce.how === "ai" ? "Câu cuối bị cụt — đã nhờ AI khép chương" : (ce.how === "trim" ? "Câu cuối bị cụt — đã lùi về câu hoàn chỉnh gần nhất" : "Câu cuối có thể còn cụt — hãy kiểm tra"));
  }
  const wordCount = countWords(text);
  if (wordCount < minWords * 0.95) issues.push(`Thiếu từ: ${wordCount}/${minWords}`);
  return { title, text, wordCount, truncated, plan: "", continuityWarnings: [], versions: [], modelUsed: model, isNsfw, routingModel: model, routingReason: job.forceNsfw ? "forced" : (hotKeyword ? "keyword" : (isNsfw ? "heat" : "normal")), polished: false, summary: "", versions: [], compressed: false, createdBy: "background-v12.3", createdAt: Date.now(), autoUpdateIssues: issues, minWordsTarget: minWords, control };
}

/* V12.10: chống tóm tắt bịa — kiểm tra tên/từ trong bản tóm tắt có thật trong chương không. */

/* Tự động đề xuất định hướng ngắn cho (các) chương SAU — chỉ tham khảo,
   không ép chương kế phải theo ngay. Người dùng có thể sửa tay trong app. */
const HINT_STYLES = {"normal": "Diễn tiến tự nhiên, tiếp nối mạch hiện tại.", "resist": "Nhân vật bị khống chế/yếu thế PHẢN KHÁNG rõ rệt trong chương này (hành động chống cự cụ thể); bên kia đáp trả và siết chặt hơn, hệ quả làm quan hệ quyền lực nặng thêm.", "twist": "Có một bước ngoặt/đảo chiều bất ngờ (lộ bí mật, lợi thế đổi bên, kế hoạch bị phá) nhưng vẫn hợp lý với thông tin đã có.", "escalate": "Leo thang: mức độ căng thẳng, rủi ro hoặc mức nóng cao hơn chương trước, có cú chốt gây hồi hộp.", "slow": "Nhịp chậm hơn: đào sâu nội tâm, quan hệ và hệ quả cảm xúc; ít biến cố mới."};

function mergeTextField(oldValue, newValue, max = 2500) {
  const a = String(oldValue || "").trim(), b = String(newValue || "").trim();
  if (!b) return a;
  if (!a) return b.slice(0, max);
  if (normalizeName(a) === normalizeName(b) || normalizeName(a).includes(normalizeName(b))) return a;
  if (normalizeName(b).includes(normalizeName(a))) return b.slice(0, max);
  // V14.7.21: nối bằng mergeTextSegments (bỏ cả đoạn DIỄN ĐẠT LẠI, không chỉ trùng nguyên văn).
  return mergeTextSegments(a, b, max);
}

/* V12.19: các trường trước đây hiển thị trong UI nhưng AI không bao giờ cập nhật. */
const CHAR_EXTRA_ACCUM = ["independentPlot","strength","speech","sexualExperience","boundaries","taboos","preferences","attractionToMC","tensionWithMC","consentNotes"];
const CHAR_ADULT_ONLY = ["sexualExperience","boundaries","taboos","preferences","attractionToMC","tensionWithMC","consentNotes"];
const CHAR_STABLE_FILL = ["voice","scent","style","scars","tattoos"];
function applyCharExtras(c, u) {
  const age = profileAgeNum(c, u);
  CHAR_EXTRA_ACCUM.forEach(k => {
    if (!u[k] || !String(u[k]).trim()) return;
    if (CHAR_ADULT_ONLY.includes(k) && age !== null && age < 18) return; // khớp rào chắn tuổi
    c[k] = mergeTextField(c[k], u[k]);
  });
  CHAR_STABLE_FILL.forEach(k => { if (u[k] && !String(c[k] || "").trim()) c[k] = u[k]; });
  if (u.schedule && String(u.schedule).trim()) c.schedule = u.schedule;
}
function mergeCharacter(state, u, chapterNumber, sourceText) {
  if (!u?.name) return { created: false, updated: false };
  const name = String(u.name).trim();
  if (!name) return { created: false, updated: false };
  if (characterWriteBlocked(state, name)) { plotNoteBlockedWrite(state, name, u, "worker"); return { created: false, updated: false, blockedLocked: true }; }   /* V14.11.2: hồ sơ đã KHÓA — Worker cũng không ghi */
  /* v12.18: tên trùng hồ sơ Nhân Vật Chính / nhãn chung "nhân vật chính" / bí danh → KHÔNG tạo mục mới */
  const rt = resolveCharacterTarget(state, name);
  if (rt.kind === "ambiguous" || rt.kind === "none") return { created: false, updated: false };   // V14.7.20
  if (rt.via && rt.kind === "character") learnCharacterAlias(rt.character, name);
  if (rt.kind === "main" && rt.via) learnCharacterAlias(state.mainCharProfile, name);
  if (rt.kind === "main") { applyMainCharUpdate(state.mainCharProfile, u, sourceText, state); return { created: false, updated: true }; }
  let c = rt.kind === "character" ? rt.character : null;
  let created = false;
  if (!c) {
    c = {
      id: genId("c"), name, tier: u.tier || "supporting", age: u.age || "", gender: u.gender || "", position: u.position || "", speech: u.speech || "", height: u.height || "", bodyType: u.bodyType || "", measurements: u.measurements || "", hair: u.hair || "", eyes: u.eyes || "", skin: u.skin || "", role: u.role || "", relevanceToMC: u.relevanceToMC || "",
      appearance: u.appearance || "", personality: u.personality || "", occupation: u.occupation || "", faction: u.faction || "",
      goals: u.goals || "", secret: u.secret || "", weakness: u.weakness || "", fear: u.fear || "", knowledge: u.knowledge || "",
      currentLocation: u.currentLocation || "", physicalState: u.physicalState || "", mentalState: u.mentalState || "", independentPlot: u.independentPlot || "", strength: u.strength || "", voice: u.voice || "", scent: u.scent || "", style: u.style || "", scars: u.scars || "", tattoos: u.tattoos || "", schedule: u.schedule || "",
      relationships: [], firstAppearance: chapterNumber, lastAppearance: chapterNumber, locked: false, dead: !!u.isDead,
      deathChapter: u.isDead ? chapterNumber : null, history: []
    };
    if (!Array.isArray(state.characters)) state.characters = [];
    state.characters.push(c); created = true;
    applyCharExtras(c, u);
    applyCultivationUpdate(c, u, { explicit: false, state });   // V14.1: NV mới — chỉ điền trường tu luyện còn trống (cảnh giới phải thuộc thang)
  } else {
    const coreLocked = c.coreLocked !== false;
    const coreFields = ["name","age","gender","appearance","personality","goals","role","position","occupation","faction"];
    const accum = ["appearance","personality","goals","secret","weakness","fear","knowledge"];
    if(!c.coreIdentity || typeof c.coreIdentity !== "object") c.coreIdentity={};
    if(coreLocked){
      coreFields.forEach(k=>{ if(c.coreIdentity[k] === undefined) c.coreIdentity[k] = c[k] || ""; });
    }
    /* V12.19: khóa hồ sơ gốc chỉ chặn GHI ĐÈ giá trị đã có; trường còn trống vẫn được điền. */
    accum.forEach(k => {
      if (!u[k]) return;
      const emptyNow = !String(c[k] || "").trim();
      if (coreLocked && coreFields.includes(k) && !emptyNow) { divertLockedDetail(c, k, u[k]); return; }
      c[k] = mergeTextField(c[k], u[k]);
      if (coreFields.includes(k) && (!coreLocked || emptyNow)) c.coreIdentity[k] = c[k];
    });
    ["age","gender","position","speech","height","bodyType","measurements","hair","eyes","skin"].forEach(k => {
      if (u[k] && !String(c[k] || "").trim()) { c[k] = u[k]; if (coreFields.includes(k)) c.coreIdentity[k] = c[k]; }
    });
    /* V12.19: nghề/chức vụ đã có chỉ đổi khi có sự kiện + bằng chứng trích đúng từ chương (kể cả NV đã mở khóa). */
    const explicitRoleValueSupported = ["role","occupation","position","faction"].some(k => u[k] && evidenceSupportsValue(u[k], u.changeEvidence, 0.55));
    const explicitJobChange = u.explicitCoreChange === true && String(u.changeEvidence || "").trim().length >= 12 && (sourceText == null || evidenceInText(u.changeEvidence, sourceText)) && explicitRoleValueSupported;
    ["role","relevanceToMC","occupation","faction"].forEach(k => {
      if (!u[k]) return;
      const emptyNow = !String(c[k] || "").trim();
      if (coreLocked && coreFields.includes(k) && !explicitJobChange && !emptyNow) { if (k === "role") divertLockedDetail(c, k, u[k]); return; }
      if (k !== "relevanceToMC" && !emptyNow && normalizeName(c[k]) !== normalizeName(u[k]) && !explicitJobChange) return;
      c[k] = u[k];
      if (coreFields.includes(k) && (emptyNow || explicitJobChange)) c.coreIdentity[k] = c[k];
    });
    ["currentLocation","physicalState","mentalState"].forEach(k => { if (u[k]) c[k] = u[k]; });
    applyCharExtras(c, u);
    /* V14.1: cảnh giới/công pháp/pháp bảo — đổi cảnh giới cần explicitCoreChange + bằng chứng trích từ chương (cùng cơ chế nghề/chức vụ). */
    const explicitCult = u.explicitCoreChange === true && String(u.changeEvidence || "").trim().length >= 12 && (sourceText == null || evidenceInText(u.changeEvidence, sourceText));
    applyCultivationUpdate(c, u, { explicit: explicitCult, evidence: u.changeEvidence, state });
    if (u.tier && !c.locked && !String(c.tier || "").trim()) c.tier = u.tier;
    if (u.isDead === true && !c.dead) { c.dead = true; c.deathChapter = chapterNumber; }
    c.lastAppearance = chapterNumber;
  }
  if (!Array.isArray(c.relationships)) c.relationships = [];
  const _agR = profileAgeNum(c, u), minorAge = _agR !== null && _agR < 18;
  /* V12.19: quan hệ với nhân vật chính (bản chạy nền trước đây bỏ sót hoàn toàn). */
  if (u.relationshipWithMain && typeof u.relationshipWithMain === "object" && Object.values(u.relationshipWithMain).some(v => v)) {
    let rm = c.relationships.find(x => normalizeName(x.withName).includes("nhan vat chinh"));
    if (!rm) { rm = { withName: "Nhân vật chính", stage: "", trust: "", notes: "", history: [] }; c.relationships.push(rm); }
    Object.keys(u.relationshipWithMain).forEach(k => {
      const v = u.relationshipWithMain[k]; if (!v) return;
      if ((k === "attraction" || k === "boundaries") && minorAge) return;
      rm[k] = v;
    });
  }
  (Array.isArray(u.relationships) ? u.relationships : []).forEach(r => {
    if (!r?.withName) return;
    let rel = c.relationships.find(x => normalizeName(x.withName) === normalizeName(r.withName));
    if (!rel) { rel = { withName: r.withName, stage: "", trust: "", notes: "", history: [] }; c.relationships.push(rel); }
    ["stage","trust","respect","affection","attraction","suspicion","tension","boundaries","notes"].forEach(k => {
      if (!r[k]) return;
      if ((k === "attraction" || k === "boundaries") && minorAge) return; // khớp rào chắn tuổi
      rel[k] = r[k];
    });
    if (r.notes) { if (!Array.isArray(rel.history)) rel.history = []; rel.history.push({ chapter: chapterNumber, change: r.notes }); }
  });
  if (u.chapterEvent) { if (!Array.isArray(c.history)) c.history = []; c.history.push({ chapter: chapterNumber, event: u.chapterEvent }); }
  return { created, updated: true };
}

// v11.1 — chạy các lô trích xuất với độ song song giới hạn (mặc định 3). Merge vào state là ĐỒNG BỘ sau mỗi await
// nên an toàn; mergeCharacter/applyWorld gộp theo tên chuẩn hóa nên lô chạy song song không tạo trùng.
const EXTRACT_CONCURRENCY = Math.max(1, Math.min(6, parseInt(process.env.EXTRACT_CONCURRENCY, 10) || 3));
async function runPool(count, worker, limit = EXTRACT_CONCURRENCY) {
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, count) }, async () => {
    while (true) { const i = next++; if (i >= count) return; await worker(i); }
  });
  await Promise.all(runners);
}

function findThread(state, t) {
  const key = normalizeName(t.matchExistingDesc || t.desc).slice(0, 50);
  if (!key) return null;
  return (state.threads || []).find(x => normalizeName(x.desc).slice(0, 50) === key || normalizeName(x.desc).includes(key.slice(0, 28)) || key.includes(normalizeName(x.desc).slice(0, 28)));
}
function applyWorld(obj, n, state) {
  if (!Array.isArray(state.locations)) state.locations = [];
  if (!Array.isArray(state.items)) state.items = [];
  if (!Array.isArray(state.threads)) state.threads = [];
  (obj.locations || []).forEach(u => {
    if (!u?.name) return;
    let x = state.locations.find(a => normalizeName(a.name) === normalizeName(u.name));
    if (!x) { x = { id: genId("l"), name: u.name, description: "", status: "active", firstAppearance: n, lastAppearance: n }; state.locations.push(x); }
    if (u.description) x.description = mergeTextField(x.description, u.description, 1200);
    if (u.status) x.status = u.status;
    x.lastAppearance = n;
  });
  (obj.items || []).forEach(u => {
    if (!u?.name) return;
    let x = state.items.find(a => normalizeName(a.name) === normalizeName(u.name));
    if (!x) { x = { id: genId("i"), name: u.name, description: "", owner: "", status: "active", firstAppearance: n, lastAppearance: n }; state.items.push(x); }
    if (u.description) x.description = mergeTextField(x.description, u.description, 1000);
    if (u.owner) x.owner = u.owner;
    if (u.status) x.status = u.status;
    /* V14.1: loại/phẩm cấp/công dụng chỉ điền khi còn trống; bound chỉ bật. */
    if (u.kind && !x.kind) x.kind = String(u.kind).slice(0, 40);
    if (u.grade && !x.grade) x.grade = String(u.grade).slice(0, 80);
    if (u.effect && !x.effect) x.effect = String(u.effect).slice(0, 200);
    if (u.bound === true) x.bound = true;
    x.lastAppearance = n;
  });
  (obj.threads || []).forEach(t => {
    if (!t?.desc) return;
    let x = findThread(state, t);
    if (!x) state.threads.push({ id: genId("t"), type: t.type || "open_thread", status: normalizeThreadStatus(t.status) || "seeded", desc: t.desc, chapterIntroduced: n, lastUpdated: n, lastUpdatedChapter: n, history: [], statusHistory: [] });
    else {
      const terminal = ["paid_off", "abandoned", "completed", "resolved"].includes(String(x.status || "").toLowerCase());
      const next = normalizeThreadStatus(t.status);
      if (next && (!terminal || next === String(x.status).toLowerCase())) {
        if (next !== x.status) { if (!Array.isArray(x.statusHistory)) x.statusHistory = []; x.statusHistory.push({ from: x.status || "seeded", to: next, chapter: n, source: "postprocess", at: Date.now() }); }
        x.status = next;
      }
      x.lastUpdated = n; x.lastUpdatedChapter = n; if (!Array.isArray(x.history)) x.history = []; x.history.push({ chapter: n, status: x.status, note: t.desc });
    }
  });
}

function normalizeStatusState(state, n) {
  const legacy = (state && state.statusState && typeof state.statusState === "object") ? state.statusState : {};
  const out = JSON.parse(JSON.stringify(legacy || {}));
  if (!out.schemaVersion) {
    out.schemaVersion = 2;
    if (state && state.currentStatus && !Object.keys(legacy || {}).length) out.legacyText = String(state.currentStatus);
  }
  if (!out.currentState || typeof out.currentState !== "object") out.currentState = {};
  if (!out.longTerm || typeof out.longTerm !== "object") out.longTerm = {};
  if (!Array.isArray(out.characterStates)) out.characterStates = [];
  if (!Array.isArray(out.changeLog)) out.changeLog = [];
  if (!Array.isArray(out.conflicts)) out.conflicts = [];
  if (!out.currentState.time && legacy.time) out.currentState.time = legacy.time;
  if (!out.currentState.situation && legacy.currentSituation) out.currentState.situation = legacy.currentSituation;
  if (!out.currentState.location && legacy.locations) out.currentState.location = legacy.locations;
  if (!out.currentState.mainCharacter && legacy.mainCharacter) out.currentState.mainCharacter = legacy.mainCharacter;
  if (!out.currentState.power && legacy.power) out.currentState.power = legacy.power;
  if (!out.currentState.relationships && legacy.relationships) out.currentState.relationships = legacy.relationships;
  if (!out.currentState.knowledge && legacy.knowledge) out.currentState.knowledge = legacy.knowledge;
  if (!out.currentState.unresolved && legacy.unresolved) out.currentState.unresolved = legacy.unresolved;
  if (!out.currentState.nextHooks && legacy.nextHooks) out.currentState.nextHooks = legacy.nextHooks;
  if (!out.longTerm.secrets && legacy.knowledge) out.longTerm.secrets = legacy.knowledge;
  return out;
}

function statusCharacterRoster(state) {
  const list = [];
  const seen = new Set();
  const add = (c, fallbackName = "") => {
    if (!c || typeof c !== "object") return;
    const name = String(c.name || fallbackName || "").trim();
    if (!name) return;
    const id = String(c.id || "name:" + normalizeName(name));
    if (seen.has(id)) return;
    seen.add(id);
    list.push({
      id, name,
      tier: c.tier || "",
      role: c.role || "",
      age: c.age || "",
      appearance: c.appearance || "",
      currentLocation: c.currentLocation || "",
      physicalState: c.physicalState || "",
      mentalState: c.mentalState || "",
      occupation: c.occupation || "",
      goals: c.goals || "",
      weakness: c.weakness || "",
      strength: c.strength || "",
      personality: c.personality || "",
      relationships: c.relationships || []
    });
  };
  add(state.mainCharProfile, "Nhân vật chính");
  (Array.isArray(state.characters) ? state.characters : []).forEach(c => add(c));
  return list;
}

function formatStatusV2(status, n) {
  const cs = status.currentState || {};
  const lt = status.longTerm || {};
  const lines = [`Current Status Update - Sau Chương ${n}`];
  const add = (label, value) => {
    if (value == null) return;
    if (Array.isArray(value)) value = value.map(x => typeof x === "string" ? x : JSON.stringify(x)).join("; ");
    if (typeof value === "object") value = JSON.stringify(value);
    if (String(value).trim()) lines.push(`- ${label}: ${String(value).trim()}`);
  };
  add("Thời điểm hiện tại", cs.time);
  add("Sự kiện chính vừa xảy ra", cs.mainEvent || cs.situation);
  add("Địa điểm", cs.location);
  add("Tình trạng tổng thể", cs.overall);
  add("Nhân vật chính", cs.mainCharacter);
  add("Phát triển mối quan hệ", cs.relationships);
  add("Tiến triển sức mạnh / tu vi / kỹ năng", cs.power);
  add("Quy tắc do nhân vật chính đặt ra", cs.rules);
  add("Điểm nhấn / xung đột mới", cs.conflict);
  add("Mục tiêu / hướng chương sau", cs.nextGoal || cs.nextHooks);
  add("Thông tin / kiến thức mới", cs.knowledge);
  add("Vấn đề chưa giải quyết", cs.unresolved);
  add("Bí mật / lời hứa / sự kiện dài hạn", lt.secrets);
  add("Quy tắc / thỏa thuận đặc biệt", lt.rules);
  add("Điểm yếu / rủi ro", lt.weaknesses);

  if (Array.isArray(status.characterStates) && status.characterStates.length) {
    lines.push("- Thông tin nhân vật cập nhật:");
    status.characterStates.forEach(c => {
      const label = c.name || c.characterId || "Nhân vật";
      if (c.status === "unchanged" && (!c.changes || !Object.keys(c.changes).length)) {
        lines.push(`  • ${label}: Không có thay đổi đáng kể`);
        return;
      }
      const changes = c.changes || {};
      const parts = Object.keys(changes).map(k => `${k}: ${typeof changes[k] === "object" ? JSON.stringify(changes[k]) : changes[k]}`).filter(Boolean);
      lines.push(`  • ${label}: ${parts.length ? parts.join(" | ") : "Không có thay đổi đáng kể"}`);
    });
  }
  if (status.legacyText) {
    lines.push("- Current Status trước khi nâng cấp:");
    lines.push(String(status.legacyText).trim());
  }
  if (Array.isArray(status.conflicts) && status.conflicts.length) {
    lines.push("- XUNG ĐỘT CẦN GIỮ LẠI, CHƯA TỰ Ý GHI ĐÈ:");
    status.conflicts.slice(-20).forEach(c => {
      lines.push(`  • ${c.characterName || c.field || "Status"}: ${c.description || c.newValue || ""}${c.evidence ? ` [Bằng chứng: ${c.evidence}]` : ""}`);
    });
  }
  return lines.join("\n");
}

function mergeStatusChanges(state, n, extraction) {
  const status = normalizeStatusState(state, n);
  const changes = extraction && extraction.changes && typeof extraction.changes === "object" ? extraction.changes : {};
  const setIfValid = (target, key, item) => {
    if (!item || typeof item !== "object") return false;
    const statusName = String(item.status || "").toLowerCase();
    const value = item.value;
    const evidence = String(item.evidence || "").trim();
    if (!evidence || !["updated", "added", "resolved"].includes(statusName)) return false;
    if (value == null || String(value).trim() === "") return false;
    target[key] = value;
    return true;
  };

  const fieldMap = {
    time: "time", situation: "situation", mainEvent: "mainEvent", location: "location",
    overall: "overall", mainCharacter: "mainCharacter", relationships: "relationships",
    power: "power", rules: "rules", conflict: "conflict", nextGoal: "nextGoal",
    knowledge: "knowledge", unresolved: "unresolved"
  };
  let applied = 0;
  Object.keys(fieldMap).forEach(k => {
    if (setIfValid(status.currentState, fieldMap[k], changes[k])) {
      applied++;
      /* V12.32.7: nhật ký mốc thời gian theo chương -> phát hiện truyện "đứng một ngày" và tự cập nhật đồng hồ truyện. */
      if (k === "time") {
        if (!Array.isArray(status.timeLog)) status.timeLog = [];
        status.timeLog = status.timeLog.filter(x => x && x.chapter !== n);
        status.timeLog.push({ chapter: n, time: String(changes[k].value).trim().slice(0, 160) });
        status.timeLog = status.timeLog.slice(-8);
      }
    }
  });

  const ltMap = {
    secrets: "secrets", rules: "rules", weaknesses: "weaknesses"
  };
  Object.keys(ltMap).forEach(k => {
    if (setIfValid(status.longTerm, ltMap[k], changes[k])) applied++;
  });

  const roster = statusCharacterRoster(state);
  const rosterById = new Map(roster.map(c => [c.id, c]));
  const priorChars = Array.isArray(status.characterStates) ? status.characterStates : [];
  const priorById = new Map(priorChars.map(c => [String(c.characterId || c.id || ""), c]));
  const priorByName = new Map(priorChars.map(c => [normalizeName(c.name || c.characterName || ""), c]));
  const incomingChars = Array.isArray(changes.characterChanges) ? changes.characterChanges : [];
  const normalizedChars = [];
  incomingChars.forEach(c => {
    if (!c || typeof c !== "object") return;
    const id = String(c.characterId || "");
    const name = String(c.characterName || c.name || "").trim();
    const known = (id && rosterById.get(id)) || roster.find(x => normalizeName(x.name) === normalizeName(name));
    if (!known) return; // Không cho AI tự tạo nhân vật mới trong Current Status.
    const cleanChanges = {};
    if (c.changes && typeof c.changes === "object") {
      Object.keys(c.changes).forEach(k => {
        const v = c.changes[k];
        if (v != null && String(v).trim() !== "") cleanChanges[k] = v;
      });
    }
    const evidence = String(c.evidence || "").trim();
    const accepted = Object.keys(cleanChanges).length && evidence && String(c.status || "updated").toLowerCase() === "updated";
    const prior = priorById.get(known.id) || priorByName.get(normalizeName(known.name)) || null;
    const mergedChanges = Object.assign({}, prior && prior.changes && typeof prior.changes === "object" ? prior.changes : {}, accepted ? cleanChanges : {});
    const item = {
      characterId: known.id,
      name: known.name,
      status: accepted ? "updated" : ((prior && prior.status) || "unchanged"),
      changes: mergedChanges,
      evidence: accepted ? evidence : String((prior && prior.evidence) || "")
    };
    normalizedChars.push(item);
    if (accepted) applied++;
  });

  // Bắt buộc kiểm kê tất cả nhân vật hiện có; nếu không có cập nhật mới thì giữ
  // nguyên bản ghi trạng thái trước đó thay vì làm rơi thông tin đã tích lũy.
  const byId = new Map(normalizedChars.map(x => [x.characterId, x]));
  roster.forEach(c => {
    if (byId.has(c.id)) return;
    const prior = priorById.get(c.id) || priorByName.get(normalizeName(c.name)) || null;
    normalizedChars.push(prior
      ? Object.assign({}, prior, { characterId: c.id, name: c.name })
      : { characterId: c.id, name: c.name, status: "unchanged", changes: {}, evidence: "" });
  });
  // Character DB cleanup must not delete an older status/history record as a side effect.
  priorChars.forEach(prior => {
    if (!prior || typeof prior !== "object") return;
    const pid = String(prior.characterId || prior.id || "");
    const pname = normalizeName(prior.name || prior.characterName || "");
    if (normalizedChars.some(x => (pid && String(x.characterId || x.id || "") === pid) || (pname && normalizeName(x.name || x.characterName || "") === pname))) return;
    normalizedChars.push(prior);
  });
  status.characterStates = normalizedChars;

  const conflicts = Array.isArray(changes.conflicts) ? changes.conflicts : [];
  const validatedConflicts = conflicts.filter(c => c && typeof c === "object" && String(c.evidence || "").trim()).map(c => ({
    chapter: n,
    characterName: c.characterName || "",
    field: c.field || "",
    oldValue: c.oldValue || "",
    newValue: c.newValue || "",
    description: c.description || "",
    evidence: String(c.evidence).trim()
  }));
  if (validatedConflicts.length) status.conflicts.push(...validatedConflicts);

  const log = {
    chapter: n,
    appliedAt: Date.now(),
    appliedCount: applied,
    conflicts: validatedConflicts.length,
    changes: changes
  };
  status.changeLog.push(log);
  // Keep the full change log; older status history is part of long-term canon.
  status.conflicts = status.conflicts.slice(-50);
  status.schemaVersion = 2;
  return { status, applied, conflicts: validatedConflicts.length };
}

/* V12.30: one model request for the whole postprocess. Parsing and merging are deliberately
   deterministic: no JSON-repair model call, and a missing/invalid section never clears stored data. */
const UNIFIED_SCHEMA_PARTS = {
  summary: "\"summary\":\"\"",
  characters: "\"characters\":[{\"name\":\"\",\"tier\":\"\",\"evidence\":\"\",\"fieldEvidence\":{\"<tên trường đã điền>\":\"<trích đoạn>\"},\"stateEvidence\":{},\"relationshipWithMain\":{},\"relationshipWithMainEvidence\":{},\"relationships\":[{\"withName\":\"\",\"evidence\":\"\",\"fieldEvidence\":{}}],\"aliases\":[],\"isDead\":false,\"deathEvidence\":\"\",\"explicitCoreChange\":false,\"changeEvidence\":\"\",\"<trường hồ sơ đã điền>\":\"<giá trị>\"}]",
  world: "\"world\":{\"locations\":[{\"name\":\"\",\"description\":\"\",\"status\":\"\",\"evidence\":\"\",\"fieldEvidence\":{\"description\":\"\",\"status\":\"\"}}],\"items\":[{\"name\":\"\",\"description\":\"\",\"owner\":\"\",\"status\":\"\",\"kind\":\"\",\"grade\":\"\",\"effect\":\"\",\"bound\":false,\"evidence\":\"\",\"fieldEvidence\":{\"description\":\"\",\"owner\":\"\",\"status\":\"\",\"grade\":\"\",\"effect\":\"\"}}],\"threads\":[{\"type\":\"open_thread|foreshadowing|consequence\",\"desc\":\"\",\"status\":\"seeded|developing|blocked|resolved|paid_off|abandoned\",\"matchExistingDesc\":\"\",\"evidence\":\"\",\"fieldEvidence\":{\"desc\":\"\",\"status\":\"\"}}]}",
  status: "\"status\":{\"changes\":{\"time\":{},\"situation\":{},\"mainEvent\":{},\"location\":{},\"overall\":{},\"mainCharacter\":{},\"relationships\":{},\"power\":{},\"rules\":{},\"conflict\":{},\"nextGoal\":{},\"knowledge\":{},\"unresolved\":{},\"secrets\":{},\"weaknesses\":{},\"characterChanges\":[{\"characterId\":\"\",\"characterName\":\"\",\"status\":\"updated\",\"changes\":{},\"changeEvidence\":{},\"evidence\":\"\"}],\"conflicts\":[{\"characterName\":\"\",\"field\":\"\",\"oldValue\":\"\",\"newValue\":\"\",\"description\":\"\",\"evidence\":\"\"}]}}",
  memory: "\"memory\":{\"events\":[{\"type\":\"event\",\"summary\":\"\",\"causes\":\"\",\"consequences\":\"\",\"evidence\":\"\"}],\"foreshadowing\":[{\"description\":\"\",\"status\":\"seeded\",\"match\":\"\",\"characters\":\"\",\"evidence\":\"\"}],\"knowledge\":[{\"character\":\"\",\"fact\":\"\",\"confidence\":\"direct\",\"evidence\":\"\"}]}",
  continuityWarnings: "\"continuityWarnings\":[{\"type\":\"\",\"description\":\"\",\"canonReference\":\"\",\"severity\":\"warning\",\"evidence\":\"\"}]",
  nextChapterHint: "\"nextChapterHint\":\"\""
};
/* V12.32.2: một phản hồi JSON cho cả gói hậu kỳ thường vượt giới hạn 8192 token output của model
   (chương dài + nhiều nhân vật) -> bị cắt -> hoàn tác toàn bộ -> "hậu kỳ không cập nhật".
   Vì vậy schema được chia nhóm; nếu lần gọi gộp bị cắt/hỏng, chạy lần lượt từng nhóm nhỏ hơn. */
/* V14.1.1: schema nhân vật cũ liệt kê >100 khóa rỗng -> model chép nguyên khung, mỗi nhân vật ~600 token, 12 nhân vật vượt 7800 token -> JSON bị cắt -> NV/Thế giới/Status không cập nhật.
   Nay schema chỉ là khung gọn; danh sách trường hợp lệ nằm ở đây và chỉ ghi khóa nào thật sự có thông tin. */
const UNIFIED_CHAR_FIELDS = "age, gender, position, role, occupation, faction, appearance, personality, goals, secret, weakness, fear, knowledge, speech, height, bodyType, measurements, hair, eyes, skin, relevanceToMC, voice, scent, style, scars, tattoos, schedule, strength, independentPlot, sexualExperience, boundaries, taboos, preferences, attractionToMC, tensionWithMC, consentNotes, currentLocation, physicalState, mentalState, chapterEvent, realm, peakRealm, spiritRoot, talent, element, technique, arts, combatPower, treasure, inventory, spiritStones, apparentAge, lifespan, masterLine, fortune, grudges, originSecret, innerDemon, karma";
const UNIFIED_GROUPS = {
  core: ["summary", "memory", "continuityWarnings", "nextChapterHint"],
  characters: ["characters"],
  worldStatus: ["world", "status"]
};
function unifiedSchemaText(keys) {
  const all = ["summary", "characters", "world", "status", "memory", "continuityWarnings", "nextChapterHint"];
  const want = keys && keys.length ? all.filter(k => keys.includes(k)) : all;
  return "{" + want.map(k => UNIFIED_SCHEMA_PARTS[k]).join(",") + "}";
}
function unifiedPostprocessPrompt(job, chapter, n, state, keys, opts) {
  const maxOutChars = Math.max(1, Number(opts && opts.maxChars) || 12);
  const source = representativeText(String(chapter.text || ""), 90000);
  /* V12.32.2: tiết kiệm token — chỉ gửi hồ sơ đầy đủ của nhân vật XUẤT HIỆN trong chương (tối đa 40);
     nhân vật còn lại chỉ gửi tên để AI không tạo trùng. Hậu kỳ chỉ được cập nhật NV có tên trong chương nên không mất gì. */
  const has = (...ks) => !keys || keys.length === 0 || ks.some(k => keys.includes(k));
  const allChars = Array.isArray(state.characters) ? state.characters : [];
  const mcName = state.mainCharProfile && state.mainCharProfile.name;
  let present = allChars.filter(c => c && c.name && (rosterNameMentioned(c.name, source, allChars) || (mcName && normalizeName(c.name) === normalizeName(mcName))));
  if (!present.length) present = allChars.slice(0, 15);
  present = present.slice(0, 40);
  const presentSet = new Set(present);
  const otherNames = allChars.filter(c => c && c.name && !presentSet.has(c)).map(c => c.name).slice(0, 120);
  const characters = has("characters") ? present.map(c => ({
    id:c.id, name:c.name, aliases:(Array.isArray(c.aliases) ? c.aliases.slice(0, 5) : []), tier:c.tier, age:c.age, gender:c.gender, role:c.role,
    position:c.position, occupation:c.occupation, faction:c.faction,
    appearance:String(c.appearance||"").slice(0,300), personality:String(c.personality||"").slice(0,360),
    goals:String(c.goals||"").slice(0,140), currentLocation:c.currentLocation,
    physicalState:c.physicalState, mentalState:c.mentalState, dead:!!c.dead,
    realm:c.realm, technique:String(c.technique||"").slice(0,80), treasure:String(c.treasure||"").slice(0,80),
    coreLocked:c.coreLocked !== false
  })) : present.map(c => ({ id:c.id, name:c.name, tier:c.tier }));
  const world = {
    locations:(state.locations||[]).slice(-35).map(x=>({name:x.name,description:String(x.description||"").slice(0,100),status:x.status})),
    items:(state.items||[]).slice(-35).map(x=>({name:x.name,description:String(x.description||"").slice(0,100),owner:x.owner,status:x.status,kind:x.kind,grade:x.grade,bound:!!x.bound})),
    threads:(state.threads||[]).slice(-25).map(x=>({type:x.type,desc:String(x.desc||"").slice(0,150),status:x.status})),
    openForeshadowing:(state.foreshadowing||[]).filter(x=>!["paid_off","abandoned","resolved"].includes(x.status)).slice(-20).map(x=>({description:String(x.description||"").slice(0,150),status:x.status})),
    recentTimeline:(state.timeline||[]).slice(-12).map(x=>({chapter:x.chapter,summary:String(x.summary||"").slice(0,160)})),
    recentKnowledge:(state.knowledgeLedger||[]).slice(-20).map(x=>({character:x.character,fact:String(x.fact||"").slice(0,140)}))
  };
  const oldStatus = has("status", "continuityWarnings") ? String(state.currentStatus || "").slice(has("status") ? -8000 : -4000) : "";
  const previousChapter = n > 1 ? (state.chapters || [])[n - 2] : null;
  const previousEnding = previousChapter && String(previousChapter.text || "").slice(-1800);
  const adult = !!chapter.isNsfw;
  /* V14.9.2: nếu điều kiện SPICE đã đủ (code tính), gợi ý chương sau phải có ÍT NHẤT một yếu tố 18+ hợp giai đoạn, ưu tiên kết hợp với cốt truyện/áp lực. */
  let spiceNote = "";
  try { const _el = has("nextChapterHint") ? spiceHintEligibility(state, n + 1, state.chapters) : null; if (_el && _el.adult && _el.eligible.length) spiceNote = _el.always
      ? "18+ LUÔN ĐƯỢC PHÉP (không xét giai đoạn) cho: " + _el.eligible.map(x => x.name).join(", ") + ". Gợi ý PHẢI có ít nhất một yếu tố 18+ cụ thể (cảnh, địa điểm, diễn biến), ưu tiên kết hợp với cốt truyện/áp lực/trả giá; mọi người trong cảnh đều trưởng thành và đồng thuận, lời từ chối được tôn trọng."
      : "ĐIỀU KIỆN 18+ ĐÃ ĐỦ cho: " + _el.eligible.map(x => x.name).join(", ") + ". Gợi ý PHẢI có ít nhất một yếu tố 18+ hợp giai đoạn hiện tại của họ (không đẩy nhanh, không nhảy bước), ưu tiên kết hợp với cốt truyện/áp lực công việc; mọi người trong cảnh đều trưởng thành và đồng thuận, lời từ chối được tôn trọng."; } catch (_) {}
  return [
    `HẬU KỲ TỔNG HỢP CHO CHƯƠNG ${n}: thực hiện TẤT CẢ tác vụ dưới đây trong MỘT phản hồi JSON.`,
    "Bạn chỉ trích xuất/đồng bộ dữ liệu. Không viết lại chương, không suy diễn, không tạo canon mới nếu không có bằng chứng.",
    "NGUYÊN TẮC AN TOÀN: dữ liệu hiện có là canon. Chỉ trả các thay đổi được chương mới chứng minh. Không có thay đổi thì trả mảng rỗng/chuỗi rỗng; KHÔNG lặp lại hoặc thay thế dữ liệu cũ. Mọi mục cập nhật phải có evidence là một trích đoạn ngắn 5–18 từ lấy từ chính chương. Không dùng bằng chứng bịa.",
    "NHÂN VẬT: chỉ trả NV có xuất hiện/có diễn biến đáng kể trong chương; name phải khớp tên có trong chương. TÊN GỌI: \"chị Linh\", \"anh Hùng\", \"cô Mai\", \"Linh\" là cách gọi của NV đã có (xem aliases) → dùng đúng tên đầy đủ + id trong danh sách, KHÔNG tạo NV mới; chỉ \"chị\"/\"anh ấy\" mà không rõ là ai thì bỏ qua. CHỐNG LẶP HỒ SƠ: chỉ ghi ý MỚI; KHÔNG diễn đạt lại ý đã có trong appearance/personality/goals hiện có (đổi từ vẫn là lặp). Hồ sơ gốc role/occupation/position/faction/identity không bị ghi đè; riêng role (vai trò trong truyện, không phải nghề): nếu vai trò đã đổi thật trong chương thì ghi role mới kèm fieldEvidence — nó được lưu vào ô \"Chi tiết mới\". Chỉ đổi nghề/vai trò khi có sự kiện trực tiếp nêu rõ + explicitCoreChange=true + changeEvidence là câu trích dẫn có thật và có nhắc chính vai trò mới. Với nhân vật cũ, chỉ điền điểm mới; trường rỗng nghĩa là không thay đổi. Không tự nâng tier hoặc đổi quan hệ chỉ từ cách xưng hô. Nếu người đã có trong danh sách, dùng đúng tên và id trong danh sách. Mọi trường trạng thái hiện tại (currentLocation/physicalState/mentalState/secret) bắt buộc có stateEvidence riêng; mọi trường hồ sơ khác có fieldEvidence riêng. Evidence phải trích đúng chương và phải chứa các từ khóa phản ánh chính giá trị được đề xuất; nếu không có bằng chứng riêng thì để trống trường đó. Với NV mới, không được cấp role/occupation/position/faction/age/gender hay hồ sơ suy đoán khi thiếu fieldEvidence. NV MỚI (chưa có trong danh sách) mà có tên riêng xuất hiện rõ trong chương: BẮT BUỘC có mặt trong mảng characters với name viết đúng như trong chương, tier chỉ minor hoặc supporting, kèm chapterEvent và evidence nguyên văn. NV đã có: luôn dùng đúng id trong danh sách dù chương chỉ viết tên gọi rút gọn. isDead=true bắt buộc deathEvidence trích đoạn thể hiện rõ cái chết.",
    has("characters") ? "TU LUYỆN: realm CHỈ dùng tên trong thang cảnh giới của truyện (+ tiểu tầng đệ nhất…đệ cửu trọng), không tự đặt cảnh giới mới; chỉ ghi khi chương nêu rõ. Đột phá/tụt cảnh giới BẮT BUỘC explicitCoreChange=true và changeEvidence = câu trích nguyên văn kể sự kiện đó (nhảy từ 2 đại cảnh giới trở lên bị bác). technique/treasure đã có thì không đổi trừ khi explicitCoreChange. arts/fortune/grudges/innerDemon/karma chỉ ghi diễn biến MỚI. aliases chỉ ghi khi chương nói rõ cùng một người.\n" + (cultivationSystemBlock(state) || "") : "",
    "WORLD: chỉ thêm/cập nhật địa điểm, vật phẩm, thread đang diễn ra hoặc có kết quả rõ ràng; không xóa mục đã có. Không tự kết thúc thread nếu chương chưa thể hiện việc giải quyết.",
    "CURRENT STATUS: trả CHANGE→VALIDATE→MERGE. Mỗi thay đổi cần evidence. TIME: cập nhật changes.time = thời điểm ở CUỐI chương khi xác định được từ mạch truyện — gồm mốc nói thẳng (buổi/ngày/giờ/\"hôm sau\") lẫn dấu hiệu ngầm (ánh sáng, bữa ăn, \"khuya\", việc đang làm, quãng đã trôi); ghi dạng tương đối cũng được (vd \"đêm cùng ngày, vài giờ sau cảnh ở quán\", \"sáng hôm sau\") kèm quãng đã trôi so với đầu chương; evidence trích câu cho thấy dấu hiệu đó. Nếu chương KHÔNG có dấu hiệu thời gian đáng tin thì KHÔNG cập nhật time (giữ mốc cũ), không bịa. Không tự tạo nhân vật: characterChanges phải khớp characterId hoặc name trong roster. Xung đột chưa có căn cứ thì ghi conflicts, không ghi đè.",
    "THREADS (tình tiết mở): mỗi chương ghi 1–3 tình tiết chưa khép của CHÍNH chương này (type open_thread|foreshadowing|consequence; desc một câu). Với thread đã có trong danh sách threads: điền matchExistingDesc (chép đúng desc cũ) + status mới khi chương có diễn biến (seeded → developing; blocked nếu bị cản; resolved/paid_off khi đã khép; abandoned khi bị bỏ). Không tạo thread mới trùng ý thread cũ. Mỗi thread có evidence là câu trích NGUYÊN VĂN trong chương.",
    "LONG-TERM MEMORY: events = 3–6 sự kiện chính của CHƯƠNG NÀY (mỗi cái một câu: ai làm gì, hậu quả; gồm cả cảnh nóng/quan hệ/tu luyện), bỏ cái đã có trong recentTimeline; foreshadowing = điểm gieo/chi tiết bí ẩn/lời hứa/vật dở dang có thể quay lại sau, hoặc đổi trạng thái điểm đã có (seeded → developing → paid_off); knowledge = điều từng nhân vật vừa BIẾT/NGHI NGỜ thêm trong chương này (ai biết gì, từ đâu). Mỗi mục kèm evidence là một câu trích NGUYÊN VĂN trong chương (không cần giống từng chữ với mục tóm tắt). Không lặp lại mục hiện có. Giữ thông tin ai biết điều gì, không gán kiến thức cho nhân vật không biết.",
    "CONTINUITY: rà mâu thuẫn cụ thể với hồ sơ nhân vật, Current Status, world rules, tri thức đã biết và đoạn cuối chương trước. Chỉ cảnh báo mâu thuẫn thực sự; không báo chỉ vì thiếu thông tin. Mỗi cảnh báo phải có evidence trích từ chương hiện tại và canonReference nêu quy tắc/dữ kiện đối chiếu. Nếu không có, trả mảng []. Không tự sửa canon ở bước này.",
    "SUMMARY: tiếng Việt, mở đầu bằng **Tóm tắt chương:**, 250–400 từ, theo đúng thứ tự, giữ sự kiện/nhân vật thật, không bổ sung. " + (adult ? "Với cảnh trưởng thành, tóm tắt trung lập nhưng không bỏ qua sự kiện/quyết định/hệ quả quan trọng." : ""),
    "NEXT HINT: tiếng Việt, khoảng 150–260 từ, tiếp nối trực tiếp điểm kết; 1–3 sự kiện chính; dùng nhân vật/thread hiện có" + (plotDensityLevel(state.plotDensity) === "tight" ? ", không mở tuyến lớn mới, không tự thêm nhân vật quan trọng." : ", được gợi ý tối đa 1 nhân vật phụ mới hoặc 1 mầm tuyến phụ gắn vào mục tiêu chính; không đổi Canon.") + " Nêu điểm kết chương rõ ràng và mốc thời gian mở đầu gợi ý (nếu sự kiện đã khép trọn thì cho phép nhảy thời gian: hôm sau/vài ngày sau)." + (spiceNote ? " " + spiceNote : ""),
    "Không trả markdown fence. Toàn bộ phản hồi phải là MỘT JSON object hợp lệ. Không dùng dấu nháy kép trong nội dung chuỗi trừ escaping JSON đúng chuẩn.",
    "NHÂN VẬT ĐÃ CÓ TRONG CHƯƠNG (nguồn sự thật):\n" + JSON.stringify(characters),
    "TÊN CÁC NHÂN VẬT ĐÃ CÓ KHÁC (không xuất hiện ở chương này; nếu gặp lại hãy dùng đúng tên này, không tạo trùng):\n" + otherNames.join(", "),
    has("world", "status", "memory", "continuityWarnings") ? "WORLD + MEMORY ĐÃ CÓ (chỉ để đối chiếu, không viết lại):\n" + JSON.stringify(world) : "",
    oldStatus ? "CURRENT STATUS CŨ (giữ phần không đổi):\n" + oldStatus : "",
    "MAIN CHARACTER PROFILE:\n" + JSON.stringify(state.mainCharProfile || {}),
    has("continuityWarnings") ? "ĐOẠN CUỐI CHƯƠNG TRƯỚC (đối chiếu continuity; có thể rỗng ở chương đầu):\n" + String(previousEnding || "") : "",
    "CHAPTER SUMMARY/CONTENT SOURCE — chỉ nguồn này chứng minh diễn biến:\n<chapter>\n" + source + "\n</chapter>",
    `JSON SCHEMA (điền các khóa cần thiết; BỎ HẲN mọi khóa/trường rỗng hoặc không đổi để phản hồi ngắn gọn, tối đa ${maxOutChars} nhân vật quan trọng nhất; chỉ trả các khóa của schema này): ${unifiedSchemaText(keys)}`,
    has("characters") ? `TRƯỜNG HỒ SƠ HỢP LỆ cho nhân vật (đặt trực tiếp trong object nhân vật, và đặt trích đoạn tương ứng trong fieldEvidence cùng tên khóa). CHỈ ghi khóa nào chương có thông tin MỚI, TUYỆT ĐỐI không liệt kê khóa rỗng: ${UNIFIED_CHAR_FIELDS}.` : "",
    "Đối với mỗi thay đổi Status field, giá trị có dạng {\"status\":\"updated|added|resolved\",\"value\":\"...\",\"evidence\":\"trích đoạn\"}. Không tạo khóa lạ. Nếu không có thay đổi: mảng [] và value rỗng. Chỉ tiếng Việt."
  ].filter(Boolean).join("\n\n");
}

/* V14.1.7: trước đây chỉ lấy 4 ghi chú đầu nên lý do thật của các lần thử lại (world/status) bị cắt mất, và ghi chú "thành công" chiếm chỗ.
   Nay bỏ ghi chú thành công, giữ các lỗi (kể cả lần thử lại) và giới hạn độ dài. */
function postprocessFailReason(notes) {
  const bad = (notes || []).filter(x => !/thành công\s*$/.test(String(x)));
  const txt = bad.slice(0, 8).join("; ");
  return txt.length > 1400 ? txt.slice(0, 1400) + "…" : txt;
}
function labelsForUnifiedPostProcess() { return ["Summary", "NV", "Thế giới", "Status", "Memory", "Continuity", "Scene", "Gợi ý chương sau"]; }

function validEvidenceItems(items, source) {
  return (Array.isArray(items) ? items : []).filter(x => x && typeof x === "object" && String(x.evidence || "").trim() && evidenceInText(x.evidence, source));
}
function containsNamePhrase(name, source) {
  const hay = (" " + normalizeName(source).replace(/[^\p{L}\p{N}]+/gu, " ").trim() + " ");
  const needle = normalizeName(name).replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return !!needle && hay.includes(" " + needle + " ");
}
/* V14.0.14: tên trong chương thường RÚT GỌN so với hồ sơ ("Nguyễn Minh Anh" -> "Minh Anh" / "Anh").
   Nhận diện NV đã có theo: tên đầy đủ, cụm từ cuối >=2 từ, hoặc tên gọi (từ cuối) viết hoa đúng dấu & duy nhất trong roster. */
function _nameWords(name) { return String(name || "").trim().split(/\s+/).filter(Boolean); }
function _wordInSourceExact(word, source) {
  if (!word || word.length < 2) return false;
  const esc = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  try { return new RegExp("(?<![\\p{L}\\p{N}])" + esc + "(?![\\p{L}\\p{N}])", "u").test(String(source || "")); } catch (_) { return false; }
}
function rosterNameMentioned(name, source, roster) {
  if (containsNamePhrase(name, source)) return true;
  const w = _nameWords(name);
  if (w.length >= 3 && containsNamePhrase(w.slice(-2).join(" "), source)) return true;
  if (w.length >= 2) {
    const given = w[w.length - 1];
    const dup = (roster || []).filter(c => c && c.name && normalizeName(_nameWords(c.name).slice(-1)[0] || "") === normalizeName(given)).length;
    if (dup <= 1 && given.length >= 3 && _wordInSourceExact(given, source)) return true;
  }
  /* V14.8.9: tên có danh xưng ("Chị Trang", "ông A") hoặc tên đầy đủ mà truyện chỉ gọi kèm danh xưng ("chị Trang"). Phần lõi/tên gọi phải DUY NHẤT trong roster, nếu không thì không đoán. */
  const core = honorificCore(name), lastW = normalizeName(_nameWords(name).slice(-1)[0] || "");
  const sameTail = x => honorificCore(x.name) === core || normalizeName(_nameWords(x.name).slice(-1)[0] || "") === core;
  if (core && hasHonorificPrefix(name) && (roster || []).filter(c => c && c.name && sameTail(c)).length <= 1
      && (core.length >= 3 || core.split(" ").length >= 2 || /^[a-z]$/.test(core)) && containsNamePhrase(core, source)) return true;
  if (lastW.length >= 3 && (roster || []).filter(c => c && c.name && normalizeName(_nameWords(c.name).slice(-1)[0] || "") === lastW).length <= 1
      && HONORIFIC_PREFIXES_EXT.some(h => containsNamePhrase(h + " " + lastW, source))) return true;
  return false;
}
/* Ánh xạ tên/id AI trả về sang NV có sẵn: id -> tên đúng; tên rút gọn (hậu tố của đúng 1 NV) -> tên đầy đủ trong roster. */
function resolveRosterCharacter(state, u) {
  const list = (state && state.characters) || [];
  if (u && u.id) { const byId = list.find(c => c && c.id === u.id); if (byId) return byId; }
  const n = normalizeName(u && u.name);
  if (!n) return null;
  const exact = list.find(c => c && normalizeName(c.name) === n); if (exact) return exact;
  const alias = list.find(c => c && Array.isArray(c.aliases) && c.aliases.some(a => normalizeName(a) === n)); if (alias) return alias;
  const suf = list.filter(c => c && c.name && (normalizeName(c.name).endsWith(" " + n) || n.endsWith(" " + normalizeName(c.name))) && n.split(" ").length >= 1 && n.length >= 2);
  if (suf.length === 1) return suf[0];
  const rt2 = resolveCharacterTarget(state, u.name);   // V14.7.20: bỏ danh xưng ("chị Linh" → "Linh") rồi khớp duy nhất
  return rt2.kind === "character" ? rt2.character : null;
}
function filterRelationshipObject(obj, evidenceMap, source) {
  if (!isPlainObj(obj)) return {};
  const out = {};
  Object.keys(obj).forEach(k => {
    const val = obj[k];
    if (typeof val === "string" && val.trim() && fieldQuoteSupports(val, evidenceMap && evidenceMap[k], source)) out[k] = val;
  });
  return out;
}

const POST_MAX_TOKENS_DEFAULT = 7800;   // V14.8.9: mặc định cũ; người dùng có thể nâng tới 16000 (DeepSeek V3 cho tối đa 16.384)
function postMaxTokens(st) { const v = Math.floor(Number(st && st.postMaxTokens)); return Number.isFinite(v) && v >= 4000 && v <= 16000 ? v : POST_MAX_TOKENS_DEFAULT; }

/* V14.9.2: sinh danh sách gợi ý theo nhóm; điều kiện SPICE do code tính; kiểm tra bằng code; tối đa 2 lần gọi (1 lần thử lại có nêu lý do). */
async function runHintOptionsStep(job, chapter, n, state, res) {
  if (state.nextHintOptionsEnabled === false || (job && job.hintOptions === false)) { delete state.nextHintOptions; return { skipped: true }; }
  const el = spiceHintEligibility(state, n + 1, state.chapters), nov = noveltyLedger(state, state.chapters);
  const openThreads = (state.threads || []).filter(t => !["paid_off", "abandoned", "completed", "resolved"].includes(String(t.status || "").toLowerCase())).slice(0, 3).map(t => "- " + t.desc).join("\n");
  const base = { chapterNumber: n, eligibility: el, endingTail: String(chapter.text || "").slice(-1800), summary: String(chapter.summary || ""), status: String(state.currentStatus || "").slice(-1200), threads: openThreads, freshAxes: nov.fresh, usedAxes: nov.used };
  const rosterNames = (state.characters || []).map(c => c && c.name).filter(Boolean);
  let v = null, reason = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const rr = await callWithRetry({
      endpoint: job.apiEndpoint, apiKey: job.apiKey, model: modelForStep(job.storyState, "hint", modelForStep(job.storyState, "post", job.model)),
      messages: [{ role: "system", content: "Bạn là biên tập viên kế hoạch truyện dài kỳ tiếng Việt. Chỉ trả một JSON object hoàn chỉnh, không markdown." }, { role: "user", content: buildHintOptionsPrompt(Object.assign({}, base, { retryReason: reason })) }],
      maxTokens: 2200, temperature: 0.7
    }, 1);
    res.callCount++;
    v = validateHintOptions(stripFences(String(rr.text || "")), { eligibility: el, rosterNames });
    if (v.ok) break;
    reason = v.error + (v.issues.length ? "; " + v.issues.slice(0, 4).join("; ") : "");
  }
  if (v && v.ok) { state.nextHintOptions = packHintOptions(v, n, el); return { ok: true, count: v.options.length, spice: v.spiceCount, warn: v.issues.find(x => /kết hợp/.test(x)) || "" }; }
  delete state.nextHintOptions;
  return { ok: false, reason: reason || "AI không trả gợi ý hợp lệ" };
}
async function runUnifiedPostProcess(job, chapter, n, state) {
  const labels = ["Summary", "NV", "Thế giới", "Status", "Memory", "Continuity", "Scene", "Gợi ý chương sau"];
  const tasks = Object.fromEntries(labels.map(k => [k, {ok:false, notes:[], problems:[]} ]));
  const res = { ok:false, notes:[], problems:[], tasks, callCount:0 };
  const stateBefore = JSON.stringify(state);
  const chapterBefore = JSON.stringify(chapter);
  const summaryBefore = chapter.summary;
  const source = String(chapter.text || "");
  const chapterStatus = String(chapter.status || (chapter.sync && chapter.sync.status) || "").toLowerCase();
  if (chapterStatus && /^(draft|drafted|revision_required|rejected|failed|running|writing)$/.test(chapterStatus) && typeof isAcceptedStoryChapter === "function" && !isAcceptedStoryChapter(chapter)) {
    res.problems.push("Hậu kỳ Character/Memory bị chặn: chương chưa được chấp nhận; chỉ tạo DRAFT UPDATE, không ghi Canon.");
    labels.forEach(k => { tasks[k] = {ok:false, notes:[k + ": chưa commit vì chương chưa accepted."], problems:["chapter_not_accepted"]}; });
    return res;
  }
  if (!source.trim()) {
    res.problems.push("Hậu kỳ: chương rỗng; không thay đổi dữ liệu.");
    return res;
  }
  try {
    // Chọn model chính cho toàn gói hậu kỳ (không thay cấu hình model/provider của người dùng).
    // Gộp tác vụ bắt buộc dùng chung một phản hồi, nên ưu tiên tính nhất quán canon.
    const callGroup = async (keys, tries, gopts) => {
      const _callArgs = {
        endpoint: job.apiEndpoint, apiKey: job.apiKey, model: modelForStep(job.storyState, "post", job.model),
        messages: [
          { role:"system", content:"Bạn là bộ đồng bộ canon và bộ nhớ tiểu thuyết dài kỳ tiếng Việt. Chỉ trả một JSON object hoàn chỉnh, không markdown. Ưu tiên dữ liệu cũ; chỉ đề xuất delta có evidence lấy từ chương." },
          { role:"user", content: unifiedPostprocessPrompt(job, chapter, n, state, keys, gopts) }
        ],
        maxTokens: postMaxTokens(job.storyState), temperature:0.1
      };
      let rr;
      try { rr = await callWithRetry(_callArgs, tries); }
      catch (e) {
        /* V14.8.9: provider từ chối trần token lớn (HTTP 400 nói về max_tokens) -> hạ về 7800 và thử lại đúng 1 lần. */
        if (_callArgs.maxTokens > POST_MAX_TOKENS_DEFAULT && Number(e && e.status) === 400 && /max[_ ]?(completion[_ ])?tokens|token limit|too large|exceed|context/i.test(String(e && e.message))) {
          res.notes.push("Hậu kỳ: provider từ chối trần " + _callArgs.maxTokens + " token → tự hạ về " + POST_MAX_TOKENS_DEFAULT + " và thử lại.");
          rr = await callWithRetry({ ..._callArgs, maxTokens: POST_MAX_TOKENS_DEFAULT }, tries);
        } else throw e;
      }
      res.callCount++;
      const truncated = rr.finishReason === "length";
      const clean = stripFences(String(rr.text || ""));
      let pp = tryParse(clean);
      /* V14.1.7: model đôi khi trả nhiều object rời nhau ({"world":…}{"status":…}) hoặc kèm lời dẫn quanh JSON -> gộp các object hoàn chỉnh ngoài cùng. */
      if (!truncated && !(pp && pp.ok && isPlainObj(pp.value))) {
        const merged = {}; let n = 0;
        for (const c of scanTop(clean, "{")) {
          if (!c.complete) continue;
          const t = tryParse(c.text);
          if (t.ok && isPlainObj(t.value)) { Object.assign(merged, t.value); n++; }
        }
        if (n) pp = { ok: true, value: merged, method: "merge-objects" };
      }
      let obj = !truncated && pp && pp.ok && isPlainObj(pp.value) ? pp.value : null;
      /* V14.1.8: gateway hay đóng stream giữa chừng (finish=? hoặc length) khi JSON mới viết nửa chừng. Cứu phần đã hoàn chỉnh (đóng ngoặc tại dấu phẩy hợp lệ cuối cùng);
         mọi mục vẫn phải qua kiểm tra evidence nên mất mục cuối dở dang là chấp nhận được. Khóa không có trong bản cứu được coi là CHƯA làm (không phải rỗng). */
      let salvaged = false;
      if (!obj && (truncated || !rr.finishReason) && clean.length > 200) {
        const sv = salvageTruncated(clean.slice(Math.max(0, clean.indexOf("{"))));
        if (isPlainObj(sv) && Object.keys(sv).some(k => k in UNIFIED_SCHEMA_PARTS)) { obj = sv; salvaged = true; }
      }
      return { r: rr, parsed: pp, obj, truncated, salvaged, tail: clean.slice(-90) };
    };
    /* V14.1.8: lần hậu kỳ trước đã PARTIAL/FAILED (JSON gộp không qua) -> bỏ lần gọi gộp, đi thẳng các nhóm nhỏ chạy SONG SONG (mỗi lần gọi mất vài phút nên chạy tuần tự dễ hết 15 phút). */
    const prevPP = chapter.postProcess && String(chapter.postProcess.status || "").toUpperCase();
    const skipCombined = prevPP === "PARTIAL" || prevPP === "FAILED";
    let first = skipCombined ? { r:{}, parsed:null, obj:null, truncated:false, skipped:true } : await callGroup(null, 1); // V12.30: không retry cùng một request; lỗi API thì fail-safe.
    let r = first.r, parsed = first.parsed, data = first.obj;
    const fallbackNotes = [];
    /* V14.1.2: ghi rõ vì sao một lần gọi hỏng (finish, số ký tự, reasoning, bị ngắt do timeout) để phân biệt cắt token / model "suy nghĩ" ăn token / timeout. */
    const whyBad = g => {
      const rr = (g && g.r) || {};
      let t = (g && g.truncated ? "bị cắt" : "JSON không đọc được") + " [" + fin(rr) + (rr.partial ? ", ngắt: " + sampleOf(rr.partialReason, 60) : "") + "]";
      /* V14.1.7: finish=? (không có finish_reason) + JSON hỏng thường là stream bị ngắt giữa chừng; kèm đuôi phản hồi để biết hỏng ở đâu. */
      if (g && !g.truncated && !rr.finishReason) t += " — stream kết thúc không có finish_reason (có thể bị ngắt giữa chừng)";
      if (g && !g.truncated && g.tail) t += ` — đuôi: «${sampleOf(g.tail, 90)}»`;
      if (g && g.truncated && Number(rr.reasoningLen) > 0) t += " — model dùng token cho phần suy nghĩ; hãy chọn model không-thinking cho bước Hậu kỳ (Cài đặt → mục 10.3 «Model theo bước» → ô «Model Hậu kỳ», vd. deepseek/deepseek-v3.2 hoặc google/gemini-2.5-flash; viết cảnh vẫn dùng model chính)";
      return t;
    };
    const ALL_KEYS = ["summary","characters","world","status","memory","continuityWarnings","nextChapterHint"];
    // V14.1.1: khóa nào nằm trong một lần gọi AI đã trả JSON hoàn chỉnh thì "khóa thiếu" = model cố ý bỏ khóa rỗng (đúng như prompt yêu cầu).
    const gotKeys = new Set();
    if (data) {
      if (first.salvaged) { Object.keys(data).filter(k => ALL_KEYS.includes(k)).forEach(k => gotKeys.add(k)); fallbackNotes.push("JSON gộp bị ngắt giữa chừng — đã cứu phần hoàn chỉnh (" + [...gotKeys].join(",") + ")"); }
      else ALL_KEYS.forEach(k => gotKeys.add(k));
    }
    if (!data || first.salvaged) {
      // V12.32.2: JSON gộp bị cắt/hỏng -> chia thành các nhóm nhỏ, mỗi nhóm một lần gọi riêng.
      // Nhóm nào lỗi thì chỉ nhóm đó giữ dữ liệu cũ; các nhóm khác vẫn được cập nhật.
      if (!data) { if (first.skipped) fallbackNotes.push("bỏ lần gọi gộp (lần hậu kỳ trước chưa trọn vẹn) — chạy thẳng các nhóm nhỏ song song"); else fallbackNotes.push("JSON gộp " + whyBad(first)); }
      data = data || {};
      let okGroups = first.salvaged ? 1 : 0;
      /* V14.1.1: nhóm bị cắt/hỏng -> thử lại MỘT lần với phạm vi nhỏ hơn (NV: tối đa 4 nhân vật; Thế giới và Status gọi riêng). */
      const RETRY_PLAN = { characters: [{ keys:["characters"], opts:{ maxChars:4 }, label:"tối đa 4 nhân vật" }], worldStatus: [{ keys:["world"], label:"world" }, { keys:["status"], label:"status" }] };
      const takeGroup = (gkeys, g) => { gkeys.forEach(k => { if (g.salvaged && g.obj[k] === undefined) return; gotKeys.add(k); if (g.obj[k] !== undefined) data[k] = g.obj[k]; }); r = g.r; parsed = g.parsed; okGroups++; };
      const runGroup = async (gname, keys) => {
        const notes = [];
        const need = () => keys.filter(k => !gotKeys.has(k));
        if (timeLeft() < 60000) { notes.push(`nhóm ${gname}: bỏ qua do sắp hết thời gian`); return notes; }
        try {
          /* V14.1.7: nhóm NV gọi lần đầu với 8 nhân vật (12 nhân vật hầu như luôn vượt 7800 token). */
          const g = await callGroup(keys, 1, gname === "characters" ? { maxChars: 8 } : undefined);
          if (g.obj) { takeGroup(keys, g); if (g.salvaged) notes.push(`nhóm ${gname}: bị ngắt giữa chừng — đã cứu phần hoàn chỉnh`); }
          else notes.push(`nhóm ${gname}: ${whyBad(g)}`);
        } catch (ge) { notes.push(`nhóm ${gname}: ${sampleOf(ge.message, 120)}`); }
        const todo = (RETRY_PLAN[gname] || []).filter(step => step.keys.some(k => !gotKeys.has(k)));
        if (todo.length && need().length) {
          await Promise.all(todo.map(async step => {
            if (timeLeft() < 60000) { notes.push(`nhóm ${gname}: không thử lại ${step.label} do sắp hết thời gian`); return; }
            try {
              const g2 = await callGroup(step.keys, 1, step.opts);
              if (g2.obj) { takeGroup(step.keys, g2); notes.push(`nhóm ${gname}: thử lại (${step.label}) thành công${g2.salvaged ? " (đã cứu phần hoàn chỉnh)" : ""}`); }
              else notes.push(`nhóm ${gname}: thử lại (${step.label}) ${whyBad(g2)}`);
            } catch (ge2) { notes.push(`nhóm ${gname}: thử lại (${step.label}) lỗi ${sampleOf(ge2.message, 100)}`); }
          }));
        }
        return notes;
      };
      const groupsToRun = Object.entries(UNIFIED_GROUPS).filter(([, keys]) => keys.some(k => !gotKeys.has(k)));
      const results = await Promise.all(groupsToRun.map(([gname, keys]) => runGroup(gname, keys)));
      results.forEach(n2 => n2.forEach(x => fallbackNotes.push(x)));
      if (!okGroups) throw new Error("Không nhóm nào trả JSON hoàn chỉnh (" + postprocessFailReason(fallbackNotes) + "); đã giữ nguyên dữ liệu cũ.");
      res.notes.push("Hậu kỳ chia nhóm: " + fallbackNotes.join("; ") + ".");
      res.failNotes = fallbackNotes.slice();
    }

    /* V14.1.1: prompt bảo model BỎ HẲN khóa/mảng rỗng, nhưng bộ kiểm tra cũ bắt buộc đủ mọi mảng -> Thế giới/Memory/Continuity
       bị báo lỗi và dữ liệu hợp lệ bị bỏ ("chỉ cập nhật một phần"). Khóa thiếu (null/undefined) trong lần gọi đã thành công = rỗng.
       Kiểu sai (chuỗi, số...) vẫn bị từ chối như cũ; nhóm gọi AI thất bại (không có trong gotKeys) vẫn báo lỗi thật. */
    const _blank = v => v === undefined || v === null;
    const _arrOrBlank = v => _blank(v) ? [] : v;
    if (gotKeys.has("characters")) data.characters = _arrOrBlank(data.characters);
    if (gotKeys.has("continuityWarnings")) data.continuityWarnings = _arrOrBlank(data.continuityWarnings);
    if (gotKeys.has("world") && (_blank(data.world) || isPlainObj(data.world))) {
      const w = data.world || {};
      data.world = Object.assign({}, w, { locations:_arrOrBlank(w.locations), items:_arrOrBlank(w.items), threads:_arrOrBlank(w.threads) });
    }
    if (gotKeys.has("memory") && (_blank(data.memory) || isPlainObj(data.memory))) {
      const m = data.memory || {};
      data.memory = Object.assign({}, m, { events:_arrOrBlank(m.events), foreshadowing:_arrOrBlank(m.foreshadowing), knowledge:_arrOrBlank(m.knowledge) });
    }
    if (gotKeys.has("status") && (_blank(data.status) || isPlainObj(data.status))) {
      const st0 = data.status || {};
      data.status = Object.assign({}, st0, { changes: _blank(st0.changes) ? {} : st0.changes });
    }

    // 1) Summary: grounded check + local cap only. Never clear a previous summary.
    if (typeof data.summary === "string" && data.summary.trim()) {
      let summary = data.summary.trim();
      const wc = summary.split(/\s+/).filter(Boolean).length;
      if (wc > 450) {
        const words = summary.split(/\s+/).slice(0, 420).join(" ");
        const cut = Math.max(words.lastIndexOf(". "), words.lastIndexOf("! "), words.lastIndexOf("? "));
        summary = cut > words.length * 0.6 ? words.slice(0, cut + 1) : words;
      }
      if (summaryGrounded(summary, source).ok) {
        chapter.summary = summary;
        tasks.Summary = {ok:true, notes:["Summary: đã cập nhật từ cùng phản hồi JSON."], problems:[]};
      } else {
        const fallback = extractiveSummary(source);
        if (!chapter.summary && fallback) chapter.summary = fallback;
        tasks.Summary = {ok:!!(chapter.summary || fallback), notes:["Summary: bản AI không vượt kiểm tra căn cứ; đã giữ/tạo tóm tắt trích xuất an toàn."], problems:[]};
      }
    } else {
      if (!chapter.summary) chapter.summary = extractiveSummary(source) || "";
      tasks.Summary = {ok:!!chapter.summary, notes:["Summary: phản hồi không có tóm tắt hợp lệ; không xóa tóm tắt cũ."], problems:[]};
    }

    // 2) Character database. Each row needs evidence from the real chapter.
    if (Array.isArray(data.characters)) {
      let created=0, updated=0, skipped=0;
      const skippedWhy = []; // V14.0.13: ghi rõ nhân vật nào bị bỏ qua và vì sao (trước đây chỉ có số "bỏ qua" nên không biết vì sao thiếu)
      const _chRows = Array.isArray(data.characters) ? data.characters.length : 0;
      /* V14.7.36: cổng cấp-hàng cũ đòi row.evidence trích >=70% từ nguyên văn -> AI trích tóm lược/ghép là cả thẻ bị bỏ (thẻ NV trống dù Memory/Status chạy).
         Nay chấp nhận hàng nếu evidence cấp hàng HOẶC bất kỳ fieldEvidence/stateEvidence nào khớp chương, hoặc NV đã có trong roster được nhắc tên trong chương
         (từng trường vẫn qua cổng riêng nên không nới lỏng dữ liệu rác). */
      const _chValid = (Array.isArray(data.characters) ? data.characters : []).filter(x => {
        if (!x || typeof x !== "object" || !String(x.name || "").trim()) return false;
        if (String(x.evidence || "").trim() && evidenceInText(x.evidence, source)) return true;
        const quotes = [].concat(Object.values(x.fieldEvidence && typeof x.fieldEvidence === "object" ? x.fieldEvidence : {}), Object.values(x.stateEvidence && typeof x.stateEvidence === "object" ? x.stateEvidence : {}));
        if (quotes.some(q => typeof q === "string" && evidenceInText(q, source))) return true;
        let known = null; try { known = resolveRosterCharacter(state, x); } catch (_) {}
        return !!known && containsNamePhrase(String(x.name), source);
      });
      (Array.isArray(data.characters) ? data.characters : []).forEach(x => { if (x && x.name && !_chValid.includes(x)) skippedWhy.push(`${String(x.name).slice(0, 40)} (evidence không khớp văn bản chương)`); });
      let droppedFields = 0;
      _chValid.forEach(u => {
        let nm = String(u.name || "").trim();
        const mcN = normalizeName(state.mainCharProfile && state.mainCharProfile.name);
        // V14.0.14: ánh xạ id/tên rút gọn về NV có sẵn trước khi kiểm tra (tránh bỏ qua NV cũ vì chương viết "Minh Anh" thay vì "Nguyễn Minh Anh").
        const _rtN = resolveCharacterTarget(state, nm);
        if (_rtN.kind === "ambiguous") { skipped++; skippedWhy.push(`${nm.slice(0, 40)} (tên gọi khớp nhiều nhân vật: ${_rtN.names.slice(0, 3).join(" / ")} — không đoán)`); return; }
        if (_rtN.kind === "none") { skipped++; skippedWhy.push(`${nm.slice(0, 40)} (chỉ là danh xưng/đại từ, không rõ là ai)`); return; }
        const _origNm = nm;
        if (_rtN.kind === "main" && _rtN.via) { u = Object.assign({}, u, { name: state.mainCharProfile.name }); nm = state.mainCharProfile.name; learnCharacterAlias(state.mainCharProfile, _origNm); }
        const rosterHit = resolveRosterCharacter(state, u);
        if (rosterHit && normalizeName(rosterHit.name) !== normalizeName(nm)) { u = Object.assign({}, u, { name: rosterHit.name }); nm = rosterHit.name; if (containsNamePhrase(_origNm, source)) learnCharacterAlias(rosterHit, _origNm); }
        const isMain = !!mcN && normalizeName(nm) === mcN;
        const isExisting = !!rosterHit || isMain;
        const mentioned = isExisting ? (isMain || rosterNameMentioned(nm, source, state.characters) || containsNamePhrase(String(u.name || ""), source)) : containsNamePhrase(nm, source);
        if (!nm || !mentioned) { skipped++; if (nm) skippedWhy.push(`${nm.slice(0, 40)} (tên không xuất hiện nguyên văn trong chương)`); return; }
        if (!isExisting) {
          // Nhân vật mới: luôn tạo khi có evidence thật trong chương. Không bao giờ để AI tự xếp hạng main/major
          // — hạ xuống "supporting" (người dùng nâng hạng tay) thay vì BỎ QUA (V14.0.13 bỏ qua khiến NV mới không bao giờ vào Database).
          const tier = normalizeName(u.tier || "supporting");
          const demoted = ["main", "major", "protagonist", "lead", "chinh", "chinh tuyen"].includes(tier);
          const evShort = String(u.evidence || "").trim().slice(0, 160);
          u = Object.assign({}, u, {
            tier: ["minor", "background", "cameo"].includes(tier) ? tier : "supporting",
            chapterEvent: String(u.chapterEvent || "").trim() || (evShort ? "Xuất hiện: " + evShort : "")
          });
          if (demoted) skippedWhy.push(`${nm.slice(0, 40)} (đã thêm với hạng supporting; AI đề xuất "${tier}" — hãy nâng hạng tay nếu đúng)`);
        }
        try {
          const safeU = Object.assign({}, u);
          const fe = safeU.fieldEvidence && typeof safeU.fieldEvidence === "object" ? safeU.fieldEvidence : {};
          const se = safeU.stateEvidence && typeof safeU.stateEvidence === "object" ? safeU.stateEvidence : {};
          const fieldNames = ["age","gender","position","role","occupation","faction","appearance","personality","goals","secret","weakness","fear","knowledge","chapterEvent","speech","height","bodyType","measurements","hair","eyes","skin","relevanceToMC","voice","scent","style","scars","tattoos","schedule","strength","independentPlot","sexualExperience","boundaries","taboos","preferences","attractionToMC","tensionWithMC","consentNotes","realm","spiritRoot","talent","element","technique","arts","combatPower","treasure","inventory","spiritStones","apparentAge","lifespan","masterLine","fortune","grudges","originSecret","innerDemon","karma"];
          /* V14.0.14: ngưỡng 0.55 làm rụng gần hết trường vì AI diễn đạt lại giá trị khác chữ trong trích dẫn.
             Hạ còn 0.35 (như Status); bằng chứng vẫn phải là câu có thật trong chương (>=70% từ khớp) và có >=1/3 từ khóa của giá trị. */
          const FIELD_T = 0.35;
          fieldNames.forEach(field => { const _ev = fe[field] || (field === "secret" ? se.secret : "") || safeU.evidence; const _ok = INTERPRETIVE_CHAR_FIELDS.includes(field) ? fieldQuoteSupports(safeU[field], _ev, source) : fieldSupportedInChapter(safeU[field], _ev, source, FIELD_T); if (safeU[field] && !_ok) { safeU[field] = ""; droppedFields++; } });
          ["currentLocation","physicalState","mentalState"].forEach(field => { const _e = se[field] || fe[field] || safeU.evidence; const _o = INTERPRETIVE_CHAR_FIELDS.includes(field) ? fieldQuoteSupports(safeU[field], _e, source) : fieldSupportedInChapter(safeU[field], _e, source, FIELD_T); if (safeU[field] && !_o) { safeU[field] = ""; droppedFields++; } });
          if (safeU.secret && !fieldEvidenceSupports(safeU.secret, se.secret || fe.secret, source, FIELD_T)) { safeU.secret = ""; droppedFields++; }   // bí mật: vẫn cần bằng chứng RIÊNG, không suy đoán
          /* V14.1: tên khác/đạo hiệu chỉ nhận khi chính tên đó xuất hiện trong chương. */
          if (safeU.aliases != null) safeU.aliases = (Array.isArray(safeU.aliases) ? safeU.aliases : String(safeU.aliases).split(/[,;]+/)).filter(a => typeof a === "string" && a.trim() && containsNamePhrase(a.trim(), source)).slice(0, 4);
          safeU.relationshipWithMain = filterRelationshipObject(safeU.relationshipWithMain, safeU.relationshipWithMainEvidence, source);
          safeU.relationships = (Array.isArray(safeU.relationships) ? safeU.relationships : []).filter(rel => rel && rel.withName && containsNamePhrase(rel.withName, source) && String(rel.evidence || "").trim() && evidenceInText(rel.evidence, source)).map(rel => Object.assign({}, rel, { fieldEvidence: rel.fieldEvidence || {} }));
          safeU.relationships.forEach(rel => {
            ["stage","trust","respect","affection","attraction","suspicion","tension","boundaries","notes"].forEach(field => { if (rel[field] && !fieldQuoteSupports(rel[field], rel.fieldEvidence[field] || rel.evidence, source)) rel[field] = ""; });
          });
          safeU.relationships = safeU.relationships.filter(rel => ["stage","trust","respect","affection","attraction","suspicion","tension","boundaries","notes"].some(k => String(rel[k] || "").trim()));
          if (safeU.isDead === true && !(/\b(chết|tử vong|mất mạng|thiệt mạng|qua đời|bị giết)\b/i.test(String(safeU.deathEvidence || "")) && evidenceInText(safeU.deathEvidence, source))) safeU.isDead = false;
          if (safeU.chapterEvent && !fieldQuoteSupports(safeU.chapterEvent, fe.chapterEvent || safeU.evidence, source)) safeU.chapterEvent = "";
          const m = mergeCharacter(state, safeU, n, source); if (m.created) created++; else if (m.updated) updated++;
        }
        catch (_) { skipped++; }
      });
      // V14.0.14: NV có sẵn xuất hiện trong chương luôn được ghi nhận lastAppearance (kể cả khi AI không trả dòng cho họ / evidence bị loại) -> thống kê "Vắng" đúng.
      let touchedAppear = 0;
      (state.characters || []).forEach(c => { if (c && c.name && !c.dead && !characterWriteBlocked(state, c.name) && rosterNameMentioned(c.name, source, state.characters) && (Number(c.lastAppearance) || 0) < n) { c.lastAppearance = n; touchedAppear++; } });
      res.skippedWhy = skippedWhy.slice();
      tasks.NV = {ok:true, notes:[`NV: +${created} mới, ${updated} cập nhật có bằng chứng, ${skipped} bỏ qua${_chRows>_chValid.length?`, ${_chRows-_chValid.length} bị loại do evidence không khớp chương`:""}${droppedFields?`, ${droppedFields} trường thiếu bằng chứng riêng`:""}${touchedAppear?`, ${touchedAppear} NV ghi nhận có mặt`:""}.`].concat(skippedWhy.length ? [`NV bỏ qua: ${skippedWhy.slice(0, 8).join('; ')}.`] : []), problems:[]};
    } else tasks.NV = {ok:false, notes:["NV: thiếu mảng hợp lệ; giữ nguyên Character Database."], problems:["NV: output không có mảng characters."]};

    // 3) World updates, evidence-checked. Existing entities are never deleted.
    if (isPlainObj(data.world) && Array.isArray(data.world.locations) && Array.isArray(data.world.items) && Array.isArray(data.world.threads)) {
      const worldRows = (rows, kind) => validEvidenceItems(rows, source).filter(x => {
        if (kind === "threads") return String(x.desc || "").trim() && fieldQuoteSupports(x.desc, (x.fieldEvidence || {}).desc || x.evidence, source);
        return !!x.name && containsNamePhrase(x.name, source);
      }).map(x => {
        const fe = x.fieldEvidence && typeof x.fieldEvidence === "object" ? x.fieldEvidence : {};
        if (x.description && !fieldEvidenceSupports(x.description, fe.description || x.evidence, source, 0.35)) x.description = "";
        if (x.owner && !fieldEvidenceSupports(x.owner, fe.owner || x.evidence, source, 0.45)) x.owner = "";
        if (x.grade && !fieldEvidenceSupports(x.grade, fe.grade || x.evidence, source, 0.45)) x.grade = "";
        if (x.effect && !fieldEvidenceSupports(x.effect, fe.effect || x.evidence, source, 0.4)) x.effect = "";
        if (kind === "threads") x.status = normalizeThreadStatus(x.status);   // V14.7.22: trạng thái là từ khóa — chuẩn hóa, không so với câu trích
        else if (x.status && !fieldQuoteSupports(x.status, fe.status || x.evidence, source)) x.status = "";
        return x;
      });
      const wo = {
        locations: worldRows(data.world.locations, "locations"),
        items: worldRows(data.world.items, "items"),
        threads: worldRows(data.world.threads, "threads")
      };
      const before=[(state.locations||[]).length,(state.items||[]).length,(state.threads||[]).length];
      applyWorld(wo, n, state);
      tasks["Thế giới"]={ok:true,notes:[`Thế giới: +${state.locations.length-before[0]} địa điểm, +${state.items.length-before[1]} vật phẩm, +${state.threads.length-before[2]} thread (đã kiểm tra evidence).`],problems:[]};
    } else tasks["Thế giới"]={ok:false,notes:["Thế giới: thiếu object/mảng locations-items-threads hoàn chỉnh; giữ nguyên dữ liệu."],problems:["World output không hợp lệ hoặc bị thiếu mảng."]};

    // 4) Status: only accept changes whose evidence occurs in this chapter.
    if (isPlainObj(data.status) && isPlainObj(data.status.changes)) {
      const changes = JSON.parse(JSON.stringify(data.status.changes));
      const statusKeys=["time","situation","mainEvent","location","overall","mainCharacter","relationships","power","rules","conflict","nextGoal","knowledge","unresolved","secrets","weaknesses"];
      let statusDropped=0;
      /* V12.32.2: giá trị Status thường là diễn giải ngắn gọn -> ngưỡng 0.35 (trích dẫn vẫn phải có thật trong chương). */
      statusKeys.forEach(k=>{ const item=changes[k]; if(item && typeof item==="object" && String(item.value||"").trim() && !fieldEvidenceSupports(item.value,item.evidence,source,0.35)){ delete changes[k]; statusDropped++; } });
      changes.characterChanges = validEvidenceItems(changes.characterChanges, source).map(item => {
        const clean = Object.assign({}, item, {changes:{}});
        const fieldEvidence = item.changeEvidence && typeof item.changeEvidence === "object" ? item.changeEvidence : {};
        Object.keys(item.changes && typeof item.changes === "object" ? item.changes : {}).forEach(field => {
          const value = item.changes[field]; const ev = fieldEvidence[field] || item.evidence;
          if (fieldEvidenceSupports(value, ev, source, 0.4)) clean.changes[field] = value; else statusDropped++;
        });
        return clean;
      }).filter(item => Object.keys(item.changes || {}).length > 0);
      changes.conflicts = validEvidenceItems(changes.conflicts, source);
      const merged=mergeStatusChanges(state,n,{changes});
      state.statusState=merged.status; state.currentStatus=formatStatusV2(merged.status,n); state.lastStatusChapter=n;
      tasks.Status={ok:true,notes:[`Status: ${merged.applied} thay đổi có evidence, ${merged.conflicts} xung đột được ghi${statusDropped?`, ${statusDropped} mục bị loại do evidence không khớp chương`:""}; các mục cũ không được nhắc lại vẫn giữ nguyên.`],problems:[]};
    } else tasks.Status={ok:false,notes:["Status: thiếu object hợp lệ; giữ nguyên Current Status và statusState."],problems:["Status output không hợp lệ."]};

    // 5) Long-term memory: evidence-based adds only; never trim historic records.
    if (isPlainObj(data.memory) && Array.isArray(data.memory.events) && Array.isArray(data.memory.foreshadowing) && Array.isArray(data.memory.knowledge)) {
      ["timeline","foreshadowing","knowledgeLedger"].forEach(k=>{ if(!Array.isArray(state[k])) state[k]=[]; });
      const mem=data.memory;
      let evAdded=0, fsAdded=0, klAdded=0, skipped=0;
      validEvidenceItems(mem.events,source).forEach(e=>{
        if(!e.summary || !fieldQuoteSupports(e.summary,e.evidence,source)) { skipped++; return; }
        const key=normalizeName(e.summary);
        if(state.timeline.some(x=>x.chapter===n && normalizeName(x.summary)===key)) return;
        state.timeline.push({id:genId("ev"),chapter:n,type:e.type||"event",summary:e.summary,causes:e.causes||"",consequences:e.consequences||"",source:memorySource(n,e.evidence)}); evAdded++;
      });
      validEvidenceItems(mem.foreshadowing,source).forEach(f=>{
        if(!f.description || !fieldQuoteSupports(f.description,f.evidence,source)) { skipped++; return; }
        const key=normalizeName(f.match||f.description).slice(0,60);
        let x=state.foreshadowing.find(a=>normalizeName(a.description).slice(0,60)===key || (key.length>=24 && normalizeName(a.description).includes(key.slice(0,30))));
        if(!x) {state.foreshadowing.push({id:genId("fs"),description:f.description,status:f.status||"seeded",plantedChapter:n,lastUpdated:n,characters:f.characters||"",source:memorySource(n,f.evidence),history:[{chapter:n,status:f.status||"seeded",evidence:memorySource(n,f.evidence).evidence}]});fsAdded++;}
        else {
          const terminal = ["paid_off", "abandoned", "resolved"].includes(String(x.status || "").toLowerCase());
          if(f.status && (!terminal || String(f.status).toLowerCase() === String(x.status).toLowerCase())) { if(f.status!==x.status){ x.history=(Array.isArray(x.history)?x.history:[{chapter:x.plantedChapter,status:x.status}]).concat([{chapter:n,status:f.status,evidence:memorySource(n,f.evidence).evidence}]); } x.status=f.status; }
          x.lastUpdated=n;if(f.characters)x.characters=f.characters;
        }
      });
      validEvidenceItems(mem.knowledge,source).forEach(k=>{
        if(!k.character||!k.fact || !fieldQuoteSupports(k.fact,k.evidence,source)) {skipped++;return;}
        const key=normalizeName(k.character)+"|"+normalizeName(k.fact).slice(0,80);
        const exists=state.knowledgeLedger.some(a=>normalizeName(a.character)+"|"+normalizeName(a.fact).slice(0,80)===key);
        if(!exists){state.knowledgeLedger.push({id:genId("kl"),character:k.character,fact:k.fact,confidence:k.confidence||"direct",firstChapter:n,lastUpdated:n,source:memorySource(n,k.evidence)});klAdded++;}
      });
      state.lastMemorySyncChapter=Math.max(Number(state.lastMemorySyncChapter)||0,n);
      tasks.Memory={ok:true,notes:[`Memory: +${evAdded} timeline, +${fsAdded} foreshadowing, +${klAdded} knowledge; bỏ ${skipped} mục không hợp lệ. Không cắt lịch sử cũ.`],problems:[]};
    } else tasks.Memory={ok:false,notes:["Memory: thiếu object/mảng events-foreshadowing-knowledge hoàn chỉnh; giữ nguyên bộ nhớ đã có và không đánh dấu đã đồng bộ."],problems:["Memory output không hợp lệ hoặc bị thiếu mảng."]};

    // 6) Continuity warnings come from the same model response; preserve any older warnings.
    if (Array.isArray(data.continuityWarnings)) {
      const accepted = validEvidenceItems(data.continuityWarnings, source).filter(w => String(w.description || "").trim() && String(w.canonReference || "").trim());
      if (!Array.isArray(chapter.continuityWarnings)) chapter.continuityWarnings = [];
      let added = 0;
      accepted.forEach(w => {
        const key = normalizeName(w.description) + "|" + normalizeName(w.evidence);
        if (chapter.continuityWarnings.some(x => normalizeName(x.description || x.message || "") + "|" + normalizeName(x.evidence || "") === key)) return;
        chapter.continuityWarnings.push({type:w.type || "continuity", description:w.description, canonReference:w.canonReference, severity:w.severity || "warning", evidence:w.evidence, chapter:n}); added++;
      });
      tasks.Continuity={ok:true,notes:[`Continuity: ${added} cảnh báo có evidence được ghi; không xóa cảnh báo cũ.`],problems:[]};
    } else tasks.Continuity={ok:false,notes:["Continuity: thiếu mảng hợp lệ; giữ nguyên cảnh báo cũ."],problems:["Continuity output không hợp lệ."]};

    // Scene Tracker is intentionally disabled in this app version; don't silently re-enable it.
    tasks.Scene={ok:true,notes:["Scene: giữ cấu hình hiện tại (Scene Tracker đang tắt trong phiên bản này)."],problems:[]};

    // 6) Hint is optional. Empty/invalid output never clears an existing user hint.
    /* V14.9.2: gợi ý cũ ĐÃ DÙNG cho chương vừa viết không được gắn lại thành gợi ý chương sau (trước đây: hậu kỳ không tạo được gợi ý mới -> app nhận lại đúng gợi ý cũ và đánh dấu "hiệu lực cho chương kế tiếp"). */
    {
      const _dec = staleHintDecision(String(chapter.briefUsed && chapter.briefUsed.hint || ""), String(state.nextChapterHint || ""), typeof data.nextChapterHint === "string" ? data.nextChapterHint : "");
      if (_dec.action === "set") { state.nextChapterHint=_dec.text; tasks["Gợi ý chương sau"]={ok:true,notes:["Gợi ý chương sau: cập nhật bằng cùng phản hồi JSON."],problems:[]}; }
      else if (_dec.action === "clear") { state.nextChapterHint=""; tasks["Gợi ý chương sau"]={ok:false,notes:["Gợi ý chương sau: " + _dec.reason + " → đã xóa gợi ý cũ để không dùng lại nhầm cho chương kế tiếp."],problems:[]}; }
      else tasks["Gợi ý chương sau"]={ok:false,notes:["Gợi ý chương sau: không có bản mới; giữ nguyên gợi ý hiện tại (do bạn tự đặt)."],problems:[]};
    }
    /* V14.9.2: gợi ý THEO NHÓM (SPICE/PLOT/TENSION) — bước tùy chọn, lỗi không hoàn tác hậu kỳ. */
    try {
      const _ho = await runHintOptionsStep(job, chapter, n, state, res);
      if (_ho.skipped) { /* tắt trong Cài đặt */ }
      else if (_ho.ok) { tasks["Gợi ý chương sau"].notes.push("Gợi ý theo nhóm: " + _ho.count + " hướng (SPICE " + _ho.spice + (_ho.warn ? "; " + _ho.warn : "") + ")."); }
      else { tasks["Gợi ý chương sau"].ok = false; tasks["Gợi ý chương sau"].notes.push("Gợi ý theo nhóm: CHƯA đạt — " + _ho.reason + "; không hiển thị danh sách nhóm cho chương này."); }
    } catch (e) { tasks["Gợi ý chương sau"].notes.push("Gợi ý theo nhóm: lỗi " + sampleOf(String(e && e.message || e), 120) + " (không ảnh hưởng hậu kỳ)."); }

    /* V14.5.13: thẻ nhân vật ĐẦY ĐỦ trong Current Status (cuộc gọi riêng; lỗi thì bỏ qua, không hoàn tác hậu kỳ). */
    try {
      if (tasks.Status && tasks.Status.ok && job.statusCards !== false) {
        const cr = await runStatusCardUpdate({ st: state, text: source, n, maxCards: 8, callText: async (p) => {
          const rr = await callWithRetry({ endpoint: job.apiEndpoint, apiKey: job.apiKey, model: modelForStep(job.storyState, "post", job.model),
            messages: [{ role:"system", content:"Bạn là bộ đồng bộ thẻ nhân vật tiểu thuyết dài kỳ tiếng Việt. Chỉ trả một JSON object hoàn chỉnh, không markdown. Không bịa; chỉ ghi thay đổi có trích đoạn nguyên văn từ chương." }, { role:"user", content:p }],
            maxTokens:6500, temperature:0.1 }, 2);
          res.callCount++; return String(rr.text || "");
        } });
        tasks.Status.notes.push(cr.ok ? `Thẻ nhân vật: ${cr.characters} NV, ${cr.changed} trường đổi có evidence${cr.dropped ? `, ${cr.dropped} trường bị loại vì thiếu evidence (${(cr.droppedFields || []).slice(0, 6).join(", ")})` : ""}.` : `Thẻ nhân vật: bỏ qua (${cr.reason}); giữ thẻ cũ.`);
      }
    } catch (_) {}
    res.ok = true;
    res.notes.push(`Hậu kỳ hợp nhất: ${res.callCount} lần gọi AI; JSON=${(parsed && parsed.method) || "strict"}; finish=${r.finishReason || "?"}.`);
    return res;
  } catch (e) {
    // Atomic rollback: if any deterministic merge step unexpectedly fails, restore
    // the complete pre-call story state and chapter summary rather than keep a half-merge.
    try {
      const restore = JSON.parse(stateBefore || "{}");
      Object.keys(state).forEach(k=>delete state[k]);
      Object.assign(state, restore);
      const restoreChapter = JSON.parse(chapterBefore || "{}");
      Object.keys(chapter).forEach(k=>delete chapter[k]);
      Object.assign(chapter, restoreChapter);
      chapter.summary = summaryBefore;
      if (Array.isArray(state.chapters) && Number(n) > 0 && state.chapters[n - 1]) state.chapters[n - 1] = chapter;
    } catch (_) {}
    res.callCount = Math.max(res.callCount, 1);
    const msg=sampleOf(e.message,700);   // V14.7.52: 220 ký tự cắt mất đúng phần chỉ chỗ đổi model
    labels.forEach(k=>{ tasks[k]={ok:false,notes:[`${k}: chưa cập nhật vì phản hồi tổng hợp lỗi; dữ liệu cũ được giữ.`],problems:[]}; });
    res.problems.push("Hậu kỳ tổng hợp thất bại: " + msg);
    res.notes.push("Hậu kỳ tổng hợp lỗi; đã hoàn tác mọi cập nhật hậu kỳ của lượt này.");
    return res;
  }
}

function cleanJobForStore(job) {
  return { ...job, apiKey: job.apiKeyEncrypted ? null : (job.apiKey || null), apiKeyEncrypted: job.apiKeyEncrypted || null };
}

/* ========== QUALITY GATE / CANON PIPELINE V12.16 ========== */
function qualityReviewPromptWorker(state, chapter, n) {
  const sc = normalizeStoryControl(state || {});
  const hardChecks = gateHardChecks(chapter);
  return buildQualityReviewPrompt({
    arcProgress: arcProgressPrompt(state, n),
    storyControl: storyControlPrompt(state),
    characterLock: characterLockPrompt(state.mainCharProfile, lockCharsForText(state, chapter.text), true),
    contract: String(state.directive || "") + "\n" + String(state.nextChapterHint || ""), contractLabel: "CHAPTER BRIEF",
    context: buildContext(state), warnings: chapter.continuityWarnings, draft: chapter.text, prevEnding: (((state.chapters || [])[n - 2] || {}).text || "").slice(-1500), hardChecks,
    knownNames: knownNameMentions(chapter.text, gateKnownNames(state)),
    maxMainEvents: sc.maxMainEvents, maxNamedCharacters: sc.maxNamedCharacters
  });
}
async function qualityReviewWorker(job, chapter, n) {
  const prompt = qualityReviewPromptWorker(job.storyState, chapter, n);
  try {
    const r = await callWithRetry({
      endpoint: job.apiEndpoint, apiKey: job.apiKey, model: modelForStep(job.storyState, "gate", job.model),
      messages: [{ role: "system", content: SYSTEM_PROMPT }, { role: "user", content: prompt }],
      maxTokens: 2200, temperature: 0.1, totalMs: Math.max(30000, Math.min(180000, (job.draftOnly ? timeLeft() - 20000 : writeTimeLeft(false) - 10000))), creative: false
    }, 1);
    const parsed = parseJsonLoose(r.text, "{");
    const sc = normalizeStoryControl(job.storyState || {});
    const og = outlineGateCheck(job.storyState, n, chapter.text, gateKnownNames(job.storyState));
    const pg = prosePatternGate(job.storyState, n, chapter.text);
    const review = evaluateReview(parsed.value, { maxMainEvents: sc.maxMainEvents, maxNamedCharacters: sc.maxNamedCharacters, passScore: job.storyState.qualityPassScore, softFailScore: job.storyState.qualitySoftFailScore, extraHard: gateHardChecks(chapter).filter(x => !x.ok).map(x => x.message).concat(og.hard, pg.hard), extraWarnings: og.warn.concat(pg.warn) });
    if (!review) return { ok: false, reason: "review_parse" };
    return { ok: true, review };
  } catch (e) { return { ok: false, reason: e.message }; }
}
/* V12.32.10: vá cục bộ trước; chỉ khi không vá được mới viết lại cả chương. */
async function patchWorkerDraft(job, chapter, n, review) {
  const oldText = String(chapter.text || ""), st = job.storyState;
  const prompt = buildPatchPrompt({
    chapterNumber: n, storyControl: storyControlPrompt(st),
    characterLock: characterLockPrompt(st.mainCharProfile, lockCharsForText(st, chapter.text), true),
    contract: String(st.directive || "") + "\n" + String(st.nextChapterHint || ""), contractLabel: "BRIEF",
    context: buildContext(st), review, draft: oldText,
    prevEnding: (((st.chapters || [])[n - 2] || {}).text || "").slice(-1500)
  });
  try {
    const r = await callWithRetry({
      endpoint: job.apiEndpoint, apiKey: job.apiKey, model: chapter.modelUsed || job.model,
      messages: [{ role: "system", content: SYSTEM_PROMPT }, { role: "user", content: prompt }],
      maxTokens: 4000, temperature: 0.3, totalMs: Math.max(30000, Math.min(180000, writeTimeLeft(false) - 10000)), creative: false
    }, 1);
    const patches = parsePatchResponse(r.text);
    if (!patches || !patches.length) return { ok: false, reason: "AI không trả danh sách vá hợp lệ" };
    const res = applyChapterPatches(oldText, patches);
    const acc = checkPatchAcceptable(oldText, res);
    if (!acc.ok) return acc;
    backupBeforeRewrite(chapter, "Trước khi AI vá cục bộ (" + res.applied + " chỗ)");
    chapter.text = res.text; chapter.wordCount = acc.wordCount;
    return { ok: true, patched: res.applied, skipped: res.skipped.length };
  } catch (e) { return { ok: false, reason: (e && e.message) || "lỗi gọi AI" }; }
}
async function rewriteWorkerDraft(job, chapter, n, review) {
  const pr = await patchWorkerDraft(job, chapter, n, review);
  if (pr.ok) return pr;
  // V12.45: chương dài chuyển sang sửa đúng vùng lỗi trước khi bỏ qua rewrite toàn chương.
  const fit = wholeRewriteFits(String(chapter.text || ""));
  if (!fit.fits) {
    const st = job.storyState, oldText = String(chapter.text || "");
    const prompt = buildSegmentRepairPrompt({
      chapterNumber: n, storyControl: storyControlPrompt(st),
      characterLock: characterLockPrompt(st.mainCharProfile, lockCharsForText(st, chapter.text), true),
      contract: String(st.directive || "") + "\n" + String(st.nextChapterHint || ""), contractLabel: "BRIEF",
      context: buildContext(st), review, draft: oldText
    });
    try {
      const r = await callWithRetry({
        endpoint: job.apiEndpoint, apiKey: job.apiKey, model: chapter.modelUsed || job.model,
        messages: [{ role: "system", content: SYSTEM_PROMPT }, { role: "user", content: prompt }],
        maxTokens: 5200, temperature: 0.35, totalMs: Math.max(45000, Math.min(240000, writeTimeLeft(false) - 10000)), creative: true
      }, 1);
      const repair = parseSegmentRepairResponse(r.text), applied = applySegmentRepair(oldText, repair);
      if (applied.ok) {
        backupBeforeRewrite(chapter, "Trước khi AI sửa theo vùng (Quality Gate)");
        chapter.text = applied.text; chapter.wordCount = applied.wordCount;
        return { ok: true, patched: 1, segmentRepair: true, trace: [{ op: "segment_replace", anchor: applied.start + " … " + applied.end }] };
      }
    } catch (e) { if (e && e.userAbort) return { ok: false, stopped: true, reason: "Đã dừng" }; }
  }
  const wr = await rewriteWorkerWhole(job, chapter, n, review);
  if (wr.ok) return wr;
  return { ok: false, reason: "Vá cục bộ: " + pr.reason + (fit.fits ? "" : " | Sửa theo vùng không ghép được") + " | Viết lại cả chương: " + wr.reason };
}
async function rewriteWorkerWhole(job, chapter, n, review) {
  const oldText = String(chapter.text || ""), oldWc = countWords(oldText);
  const fit = wholeRewriteFits(oldText);
  if (!fit.fits) return { ok: false, reason: `chương ${oldWc} từ (≈${fit.est} token) quá dài để AI viết lại cả chương trong giới hạn ${fit.cap} token — bỏ qua, chỉ dùng vá cục bộ` };
  const st = job.storyState;
  const prompt = buildRewritePrompt({
    chapterNumber: n, storyControl: storyControlPrompt(st),
    characterLock: characterLockPrompt(st.mainCharProfile, lockCharsForText(st, chapter.text), true),
    contract: String(st.directive || "") + "\n" + String(st.nextChapterHint || ""), contractLabel: "BRIEF",
    context: buildContext(st), review, draft: chapter.text,
    prevEnding: (((st.chapters || [])[n - 2] || {}).text || "").slice(-1500)
  });
  try {
    const r = await callWithRetry({
      endpoint: job.apiEndpoint, apiKey: job.apiKey, model: chapter.modelUsed || job.model,
      messages: [{ role: "system", content: SYSTEM_PROMPT }, { role: "user", content: prompt }],
      maxTokens: WHOLE_REWRITE_TOKENS, temperature: 0.55, totalMs: Math.max(45000, Math.min(240000, writeTimeLeft(false) - 10000)), creative: true
    }, 1);
    let text = String(r.text || "").trim().replace(/^\s*(?:TIÊU ĐỀ|TITLE)\s*:\s*[^\n]+\n+/i, "").replace(/^\s*NỘI DUNG\s*:\s*/i, "").trim();
    text = formatParagraphs(stripForeign(stripThinkingOutput(dedupeRepeatedScene(text))));
    const cap = trimToWordLimit(text, chapterWordLimits(st).hardMax);
    const newWc = countWords(cap.text);
    const acc = checkRewriteAcceptable(oldWc, cap.text, newWc);
    if (!acc.ok) return acc;
    backupBeforeRewrite(chapter, "Trước khi Quality Gate sửa");
    { const tl = trimToLastSentence(cap.text, 0.8); if (tl.cut) { cap.text = tl.text; } }
    chapter.text = cap.text; chapter.wordCount = countWords(cap.text); chapter.truncated = chapter.truncated || cap.trimmed;
    return { ok: true };
  } catch (e) { return { ok: false, reason: (e && e.message) || "lỗi gọi AI" }; }
}
async function runWorkerQualityGate(job, chapter, n) {
  return runGateLoop(chapter, {
    review: () => qualityReviewWorker(job, chapter, n),
    rewrite: (review) => rewriteWorkerDraft(job, chapter, n, review),
    onStatus: (m) => { job.progress = m; }
  }, accuracyModeQualityGateOptions(job.storyState, { rewrite: true, forceWarnings: job.storyState.autoRepairOnCreate !== false })); // V14.7.1: dùng chung chính sách Gate với client (Accuracy Mode ép Gate, chặn SOFT_FAIL)
}

/* V14.10.0 (P0-1): MỌI đường kết thúc chương đi qua hàm này. Ghi chapter.lifecycle + chapter.verification + job.phase; hạ chapter.completion về INCOMPLETE nếu không phải COMPLETE đã xác minh (trừ nháp: giữ cờ cấu trúc để client duyệt như cũ nhưng đánh dấu chưa xác minh). */
function applyLifecycle(job, chapter, ev) {
  const ctx = _ctxStore.getStore() || {};
  const d = _cmp.decideLifecycle(Object.assign({ draftOnly: !!job.draftOnly, structural: chapter.completion, text: chapter.text, budgetStopped: !!ctx.budgetStopped || !!(ctx.guard && ctx.guard.locked), scenesComplete: !(chapter.completion && chapter.completion.state && chapter.completion.state !== "COMPLETE") }, ev || {}));
  chapter.lifecycle = d.lifecycle; chapter.verification = { contentHash: d.contentHash, checks: d.checks, missing: d.missing, verifiedAt: d.verifiedAt, complete: d.complete };
  if (!d.complete && chapter.completion) {
    chapter.completion.verified = false;
    if (!job.draftOnly && chapter.completion.state === "COMPLETE") { chapter.completion.previousState = "COMPLETE"; chapter.completion.state = d.lifecycle === "PAUSED" ? "PAUSED" : "INCOMPLETE"; chapter.completion.canonEligible = false; chapter.completion.resumable = true; chapter.completion.reasons = (chapter.completion.reasons || []).concat(d.reasons); }
  } else if (chapter.completion) chapter.completion.verified = true;
  job.phase = d.phase; job.chapterState = d.lifecycle; job.completionVerified = d.complete;
  job.completionState = (job.draftOnly && d.lifecycle === "DRAFT_READY") ? "DRAFT_READY" : (d.lifecycle === "REVISION_REQUIRED" ? "INCOMPLETE" : d.lifecycle);
  job.incomplete = !d.complete && d.lifecycle !== "DRAFT_READY";
  if (ctx.guard) job.budgetReport = ctx.guard.report();
  return d;
}

exports.handler = async (event) => {
  _evtW = event;
  if (event.httpMethod === "OPTIONS") return jsonResponse(204, {});
  DEADLINE = Date.now() + 13.5 * 60 * 1000; // Netlify background function tối đa 15 phút
  let jobId = null, job = null, store;
  try {
    store = getJobStore(event);
    const body = JSON.parse(event.body || "{}");
    jobId = body.jobId;
    if (!jobId) return jsonResponse(400, { error: "Thiếu jobId" });
    job = await store.get(jobId, { type: "json" });
    if (!job) return jsonResponse(404, { error: "Job not found" });
    if (Date.now() - Number(job.createdAt || 0) > MAX_JOB_AGE_MS) return jsonResponse(410, { error: "Job đã quá hạn" });

    const workerToken = body.workerToken || event.headers?.["x-worker-token"] || event.headers?.["X-Worker-Token"] || "";
    const tokenOk = () => { try { return secretsEqual(job.workerTokenHash, hashSecret(workerToken)); } catch (_) { return false; } };
    if (job.workerTokenHash) {
      if (!tokenOk()) return jsonResponse(403, { error: "Worker token không hợp lệ" });
    } else if (Number(job.schemaVersion || 0) >= 9) {
      return jsonResponse(403, { error: "Worker token không hợp lệ" });
    }
    if (["completed", "failed"].includes(job.status)) return jsonResponse(200, { success: true, jobId, status: job.status });
    if (job.status === "running") return jsonResponse(202, { success: true, jobId, status: "running" });

    job.status = "running";
    job.updatedAt = Date.now();
    job.apiKey = decryptText(job.apiKeyEncrypted);

    // V12.28: POSTPROCESS-ONLY mode. The chapter is written in the normal client flow;
    // this Background Function only updates Canon/state after the chapter is already saved.
    if (job.mode === "postprocess") {
      job.progress = "Đang chuẩn bị hậu kỳ...";
      if (!job.storyState || typeof job.storyState !== "object") throw new Error("Job không có storyState");
      ["chapters", "characters", "locations", "items", "threads", "scenes", "timeline", "foreshadowing", "knowledgeLedger", "memoryEvents"].forEach(k => { if (!Array.isArray(job.storyState[k])) job.storyState[k] = []; });
      const n = Number(job.chapterNumber || job.storyState.chapters.length || 0);
      if (!n || !job.storyState.chapters[n - 1]) throw new Error("Không tìm thấy chương cần hậu kỳ: " + n);
      const chapter = job.storyState.chapters[n - 1];
      try { syncChapterFinalMetrics(chapter, job.storyState); } catch (_) {}   // V14.8.10: số từ/hash/completion theo văn bản HIỆN TẠI trước khi xét Canon
      { const _blk = chapterCanonBlockReason(chapter); // V14.8.7: xét cả completion.state lẫn status (mâu thuẫn => chặn); chấp nhận thủ công chỉ hiệu lực với đúng nội dung đã chấp nhận
        if (_blk) throw new Error("Chương " + n + " chưa hoàn tất (" + _blk + ") — không chạy hậu kỳ/Sync Canon/Memory/World Bible. Hãy viết tiếp, sửa tay rồi duyệt, hoặc xác nhận vẫn duyệt."); }
      const newState = JSON.parse(JSON.stringify(job.storyState));
      const targetChapter = newState.chapters[n - 1];
      if (!targetChapter) throw new Error("Không tìm thấy chương trong snapshot hậu kỳ");
      if (!Array.isArray(targetChapter.autoUpdateIssues)) targetChapter.autoUpdateIssues = [];
      targetChapter.updateDiagnostics = [];
      targetChapter.postProcess = Object.assign({}, targetChapter.postProcess || {}, {
        status: "RUNNING", serverSide: true,
        tasks: Object.assign({}, (targetChapter.postProcess && targetChapter.postProcess.tasks) || {})
      });

      // Status/Memory là hậu kỳ mềm: nếu AI/API thất bại, chương vẫn đã được viết + lưu.
      // Không đưa hai lỗi này vào autoUpdateIssues để chapter chip không hiện ⚠ Status/Memory.
      const SOFT_TASKS = new Set(["Status", "Memory", "Summary", "Continuity", "Scene", "Gợi ý chương sau"]);
      const absorb = (label, res) => {
        const soft = SOFT_TASKS.has(label);
        const ok = !!(res && res.ok);
        /* V14.8.10: DONE | FAILED (bắt buộc) | OPTIONAL_FAILED (tùy chọn) + lịch sử retry; thành công sau lỗi => DONE, lỗi cũ chuyển vào history */
        targetChapter.postProcess.tasks[label] = Object.assign({}, targetChapter.postProcess.tasks[label] || {}, recordPostProcessTask(targetChapter.postProcess.tasks[label], label, ok, { error: (res && res.problems && res.problems[0]) || null }));
        (res && res.notes || []).forEach(t => targetChapter.updateDiagnostics.push(t));
        (res && res.problems || []).forEach(p => {
          if (soft) return;
          if (!targetChapter.autoUpdateIssues.includes(p)) targetChapter.autoUpdateIssues.push(p);
        });
      };
      const checkpoint = async (progress) => {
        job.progress = progress; job.updatedAt = Date.now(); job.storyState = newState;
        await store.setJSON(jobId, cleanJobForStore(job));
      };
      const runPar = async (label, fn) => {
        try {
          const t0 = Date.now(); const res = await fn();
          res.notes = res.notes || [];
          if (res.notes.length) res.notes[res.notes.length - 1] += ` [${Math.round((Date.now() - t0) / 1000)}s]`;
          absorb(label, res); return res;
        } catch (e) {
          const res = { ok:false, notes:[`${label}: LỖI không lường trước — ${sampleOf(e.message, 200)}`], problems:[`${label}: lỗi hệ thống`] };
          absorb(label, res); return res;
        }
      };

      await store.setJSON(jobId, cleanJobForStore(job));
      await checkpoint("Đang hậu kỳ hợp nhất bằng một lần gọi AI...");
      const _canonBefore = JSON.parse(JSON.stringify({ characters: newState.characters || [], locations: newState.locations || [], items: newState.items || [], threads: newState.threads || [] }));
      const unified = await runUnifiedPostProcess(job, targetChapter, n, newState);
      // V14.0.15: ghi lại hậu kỳ ĐÃ THAY ĐỔI GÌ để người dùng xem/hoàn tác (và biết NV nào bị bỏ qua + lý do).
      try {
        const diff = computeCanonDiff(_canonBefore, newState);
        diff.skipped = (unified.skippedWhy || []).slice(0, 20); diff.chapter = n;
        targetChapter.canonDiff = diff;
      } catch (_) {}
      // Hiển thị trạng thái từng tác vụ mà không tạo thêm request. Các task mềm
      // (Status/Memory) không đánh dấu lỗi nặng; toàn bộ merge vẫn giữ dữ liệu cũ.
      labelsForUnifiedPostProcess().forEach(label => absorb(label, unified.tasks[label] || {ok:false,notes:[label+": không có kết quả"],problems:[]}));
      unified.notes.forEach(x=>targetChapter.updateDiagnostics.push(x));
      unified.problems.forEach(x=>targetChapter.updateDiagnostics.push(x));

      await checkpoint("Đang đồng bộ Canon + Snapshot...");
      const _targetStatus = String(targetChapter.status || (targetChapter.sync && targetChapter.sync.status) || "").toLowerCase();
      const _canCommitCanon = !_targetStatus || !/^(draft|drafted|revision_required|rejected|failed|running|writing)$/.test(_targetStatus);
      if (_canCommitCanon) {
        try { applyCanonSync(newState, targetChapter); } catch (e) { absorb("Canon", {ok:false, notes:["Canon: " + sampleOf(e.message, 200)], problems:["Canon: lỗi hệ thống"]}); }
      } else {
        targetChapter.updateDiagnostics.push("Canon: bỏ qua Sync vì chương chưa được chấp nhận.");
      }
      try {
        // Server-side checkpoint snapshot: keep existing snapshot structure if the shared helper exists.
        if (typeof captureChapterSnapshot === "function") await captureChapterSnapshot(n, newState);
      } catch (_) {}
      // V12.32.2: báo đúng kết quả thật. Trước đây luôn ghi DONE dù AI lỗi/bị cắt và dữ liệu đã hoàn tác,
      // khiến giao diện báo "Đã đồng bộ" trong khi NV/World/Status/Memory không hề cập nhật.
      /* V14.8.10: failedTasks/overall tính từ trạng thái THỰC của từng tác vụ (trước đây Scene/Gợi ý chương sau bị loại khỏi danh sách nên FAILED vẫn hiện DONE). */
      const _sum = summarizePostProcessTasks(targetChapter.postProcess.tasks, { packageFailed: !unified.ok });
      const failedLabels = _sum.failedTasks, optFailed = _sum.optionalFailedTasks;
      const ppStatus = _sum.status;
      const ppError = (ppStatus === "DONE" && !optFailed.length) ? null : (ppStatus === "DONE" ? ("Tác vụ tùy chọn lỗi: " + optFailed.join(", ")) : (unified.problems[0] || ("Chưa cập nhật: " + failedLabels.join(", ") + ((unified.failNotes && unified.failNotes.length) ? " — lý do: " + postprocessFailReason(unified.failNotes) : ""))));
      targetChapter.postProcess = Object.assign({}, targetChapter.postProcess || {}, { status:ppStatus, overall:_sum.overall, finishedAt:Date.now(), serverSide:true, error:ppError, failedTasks:failedLabels, optionalFailedTasks:optFailed, skippedTasks:_sum.skippedTasks });
      targetChapter.review = Object.assign({}, targetChapter.review || {}, { status:"completed" });
      job.status = "completed";
      job.postProcessStatus = ppStatus; job.postProcessError = ppError; job.postProcessFailed = failedLabels; job.postProcessOptionalFailed = optFailed; job.postProcessOverall = _sum.overall;
      job.progress = ppStatus === "DONE" ? "Hoàn thành hậu kỳ" : ("Hậu kỳ " + (ppStatus === "FAILED" ? "THẤT BẠI" : "chỉ cập nhật một phần") + (ppError ? ": " + ppError : ""));
      job.resultChapter = targetChapter;
      job.storyState = newState;
      job.updatedAt = Date.now(); job.completedAt = Date.now();
      job.apiKey = null; job.apiKeyEncrypted = null;
      await store.setJSON(jobId, cleanJobForStore(job));
      return jsonResponse(200, { success:true, jobId, status:"completed", mode:"postprocess", chapterNumber:n, wordCount:targetChapter.wordCount });
    }

    job.progress = "Đang chuẩn bị viết chương...";
    job.apiKey = decryptText(job.apiKeyEncrypted);
    const _ctx = { guard: null, budgetStopped: false }; _ctxStore.enterWith(_ctx);   // V14.10.0: ngân sách theo job (reservation/settlement)
    if (job.budget) { if (!_CostGuard) throw new Error("Thiếu lib/cost-guard — không thể áp dụng ngân sách (fail-closed)."); _ctx.guard = new _CostGuard(job.budget, job.prices); }
    job.phase = "RUNNING";
    if (!job.storyState || typeof job.storyState !== "object") throw new Error("Job không có storyState");
    ["chapters", "characters", "locations", "items", "threads", "scenes", "timeline", "foreshadowing", "knowledgeLedger", "memoryEvents"].forEach(k => { if (!Array.isArray(job.storyState[k])) job.storyState[k] = []; });
    await store.setJSON(jobId, cleanJobForStore(job));

    Object.defineProperty(job, "_persist", { value: async () => { await store.setJSON(jobId, cleanJobForStore(job)); }, enumerable: false, configurable: true }); // V14.8.3
    const chapter = await generateOneChapter(job);
    const n = job.storyState.chapters.length + 1;
    chapter.status = "DRAFTED";
    // V14.0.6: NHÁP NỀN — chỉ viết, lưu ở trạng thái "Bản nháp"; Quality Gate + hậu kỳ chạy SAU khi người dùng duyệt.
    // V14.7.1: Accuracy Mode — worker không có audit beat [R#] nên KHÔNG được tự Sync Canon; ép về nháp chờ audit ở client.
    if (job.storyState && job.storyState.accuracyMode === true) job.draftOnly = true;
    if (job.draftOnly) {
      chapter.postProcess = { status: "PENDING_REVIEW", serverSide: true, finishedAt: null, error: null };
      chapter.review = Object.assign({ status: "pending", score: null, verdict: null, dimensions: {}, hardFailures: [], warnings: [], suggestions: [], rewriteInstructions: [], attempt: 0, reviewedAt: null }, chapter.review || {});
      chapter.sync = { status: "pending", canonVersion: null, syncedAt: null, changes: [] };
      // V14.0.6: CHẤM NHANH — đúng MỘT lần Quality Review, KHÔNG tự sửa, KHÔNG hậu kỳ; chỉ để người dùng biết nên đọc kỹ hay không.
      if (job.quickCheck !== false) {
        if (timeLeft() > 100000) {
          job.progress = "Đang chấm nhanh bản nháp..."; job.updatedAt = Date.now(); await store.setJSON(jobId, cleanJobForStore(job));
          const rr = await qualityReviewWorker(job, chapter, n);
          if (rr && rr.ok) {
            chapter.review = Object.assign({}, chapter.review, rr.review, { status: "completed", attempt: 1, reviewedAt: Date.now(), quickCheck: true });
            chapter.quickCheck = { ok: true, verdict: rr.review.verdict, score: rr.review.score, hard: (rr.review.hardFailures || []).length, warn: (rr.review.warnings || []).length, at: Date.now() };
            // V14.0.16: TỰ SỬA SAU CHẤM NHANH — chỉ khi có lỗi nặng/cảnh báo Canon hành động được; sửa → chấm lại → giữ bản tốt hơn (Best Draft Guard).
            // Vẫn là NHÁP: không Gate đầy đủ, không hậu kỳ, không ghi Canon.
            if (job.autoFixQuick !== false && quickFixNeeded(rr.review)) {
              job.progress = "Chấm nhanh: có lỗi — đang tự sửa..."; job.updatedAt = Date.now(); await store.setJSON(jobId, cleanJobForStore(job));
              const fx = await runQuickAutoFix(chapter, rr.review, {
                // V14.1.6: chỉ thiếu câu chuyển cảnh => vá cục bộ CHỈ CHÈN câu cầu nối (không viết lại, không replace/delete).
                rewrite: (rv) => { const tr = transitionFixReview(rv); return tr ? patchWorkerDraft(job, chapter, n, tr) : rewriteWorkerDraft(job, chapter, n, rv); },
                review: () => qualityReviewWorker(job, chapter, n),
                timeLeft: () => timeLeft() - 30000,
                onStatus: (m) => { job.progress = m; }
              }, { maxRounds: Number(job.quickFixRounds) || 1, minRoundMs: 120000 });
              if (fx.attempted) {
                chapter.review = Object.assign({}, chapter.review, fx.review, { status: "completed", attempt: 1 + fx.rounds, reviewedAt: Date.now(), quickCheck: true, quickFixed: true });
                chapter.quickCheck = { ok: true, verdict: fx.after.verdict, score: fx.after.score, hard: fx.after.hard, warn: fx.after.warn, at: Date.now(),
                  fix: { rounds: fx.rounds, improved: fx.improved, restored: fx.restored, reason: fx.reason, patched: fx.patched, before: fx.before, after: fx.after } };
                chapter.wordCount = countWords(chapter.text);
              } else chapter.quickCheck.fix = { rounds: 0, reason: fx.reason };
            }
          } else {
            chapter.quickCheck = { ok: false, reason: (rr && rr.reason) || "review_error", at: Date.now() };
          }
        } else chapter.quickCheck = { ok: false, reason: "hết thời gian job", at: Date.now() };
      }
      const draftState = JSON.parse(JSON.stringify(job.storyState));
      draftState.chapters.push(chapter);
      draftState.currentChapterIndex = draftState.chapters.length - 1;
      draftState.chaptersSinceBackup = (draftState.chaptersSinceBackup || 0) + 1;
      job.status = "completed"; job.draftOnly = true;
      applyLifecycle(job, chapter, { gate: { ran: false }, quickCheckRan: !!(chapter.quickCheck && chapter.quickCheck.ok) });
      { const _short = (chapter.autoUpdateIssues || []).find(x => /^Thiếu từ:/.test(String(x)));   // V14.7.47: thiếu từ phải nổi lên ngay ở dòng trạng thái, không chỉ nằm trong banner
        job.progress = chapter.completion && chapter.completion.state !== "COMPLETE"
          ? "⏸ Nháp CHƯA HOÀN TẤT (" + chapter.completion.state + ": " + chapter.completion.reasons.join("; ") + ") — chưa được chạy hậu kỳ/Sync Canon; có thể viết tiếp hoặc tự sửa rồi duyệt."
          : (_short ? "⚠ " + _short + " — " : "") + "Đã viết nháp xong (" + chapter.wordCount + " từ) — chờ bạn duyệt rồi chạy hậu kỳ.";
        if (chapter.completion && chapter.completion.state !== "COMPLETE") job.completionState = chapter.completion.state; job.incomplete = !!(chapter.completion && chapter.completion.state !== "COMPLETE"); }
      job.resultChapter = chapter; job.storyState = draftState;
      job.updatedAt = Date.now(); job.completedAt = Date.now();
      job.apiKey = null; job.apiKeyEncrypted = null;
      await store.setJSON(jobId, cleanJobForStore(job));
      return jsonResponse(200, { success: true, jobId, draftOnly: true, chapterTitle: chapter.title, wordCount: chapter.wordCount });
    }
    if (chapter.completion && chapter.completion.state !== "COMPLETE") {   // V14.8.6: job completed != chương COMPLETE; chưa đủ điều kiện thì không Quality Gate/Canon/Memory
      const incState = JSON.parse(JSON.stringify(job.storyState));
      incState.chapters.push(chapter); incState.currentChapterIndex = incState.chapters.length - 1;
      job.status = "completed"; applyLifecycle(job, chapter, { gate: { ran: false } }); job.incomplete = true; job.completionState = chapter.completion.state;
      job.progress = "⏸ Chương chưa hoàn tất (" + chapter.completion.state + ": " + chapter.completion.reasons.join("; ") + ") — bản nháp được giữ lại, chưa Sync Canon.";
      job.resultChapter = chapter; job.storyState = incState;
      job.updatedAt = Date.now(); job.completedAt = Date.now(); job.apiKey = null; job.apiKeyEncrypted = null;
      await store.setJSON(jobId, cleanJobForStore(job));
      return jsonResponse(200, { success: true, jobId, status: "completed", incomplete: true, completionState: chapter.completion.state, chapterTitle: chapter.title, wordCount: chapter.wordCount });
    }
    job.progress = "Đang chạy Quality Gate..."; job.updatedAt = Date.now(); await store.setJSON(jobId, cleanJobForStore(job));
    const gate = await runWorkerQualityGate(job, chapter, n);
    if (!gate.approved) {
      chapter.status = "REVISION_REQUIRED";
      chapter.review = chapter.review || { status: "error" };
      const failedState = JSON.parse(JSON.stringify(job.storyState));
      failedState.chapters.push(chapter);
      failedState.currentChapterIndex = failedState.chapters.length - 1;
      job.status = "completed"; applyLifecycle(job, chapter, { gate: { ran: !(gate && gate.stopped), approved: false, error: gate && gate.error } });
      job.progress = "Quality Gate chưa đạt — bản nháp được giữ lại, chưa Sync Canon.";
      job.resultChapter = chapter;
      job.storyState = failedState;
      job.qualityGateFailed = true;
      job.error = gate.error || "Quality Gate chưa đạt";
      job.updatedAt = Date.now(); job.completedAt = Date.now();
      job.apiKey = null; job.apiKeyEncrypted = null;
      await store.setJSON(jobId, cleanJobForStore(job));
      return jsonResponse(200, { success: true, jobId, status: "completed", qualityGateFailed: true, chapterTitle: chapter.title, wordCount: chapter.wordCount });
    }
    job.progress = "Quality PASS — đang cập nhật Canon..."; job.updatedAt = Date.now(); await store.setJSON(jobId, cleanJobForStore(job));
    // Chỉ sau Quality PASS mới chạy summary/state/memory và Sync.
    const newState = JSON.parse(JSON.stringify(job.storyState));
    newState.chapters.push(chapter);
    newState.currentChapterIndex = newState.chapters.length - 1;
    newState.chaptersSinceBackup = (newState.chaptersSinceBackup || 0) + 1;
    if (!Array.isArray(chapter.autoUpdateIssues)) chapter.autoUpdateIssues = [];
    chapter.updateDiagnostics = [];
    const absorb = (label, res) => {
      (res.notes || []).forEach(t => chapter.updateDiagnostics.push(t));
      (res.problems || []).forEach(p => { if (!chapter.autoUpdateIssues.includes(p)) chapter.autoUpdateIssues.push(p); });
    };

    const checkpoint = async (progress) => { job.progress = progress; job.updatedAt = Date.now(); job.storyState = newState; await store.setJSON(jobId, cleanJobForStore(job)); };
    const runStep = async (label, progress, fn) => {
      await checkpoint(progress);
      try { const t0 = Date.now(); const res = await fn(); res.notes = res.notes || []; if (res.notes.length) res.notes[res.notes.length - 1] += ` [${Math.round((Date.now() - t0) / 1000)}s]`; absorb(label, res); return res; }
      catch (e) { const res = { ok: false, notes: [`${label}: LỖI không lường trước — ${sampleOf(e.message, 200)}`], problems: [`${label}: lỗi hệ thống`] }; absorb(label, res); return res; }
    };

    // Các bước ghi vào các khóa state khác nhau nên chạy song song an toàn (JS đơn luồng, merge đồng bộ sau mỗi await).
    // Song song giúp tổng thời gian nằm trong giới hạn 15 phút của Netlify khi chia lô nhỏ.
    const runPar = async (label, fn) => {
      try { const t0 = Date.now(); const res = await fn(); res.notes = res.notes || []; if (res.notes.length) res.notes[res.notes.length - 1] += ` [${Math.round((Date.now() - t0) / 1000)}s]`; absorb(label, res); return res; }
      catch (e) { const res = { ok: false, notes: [`${label}: LỖI không lường trước — ${sampleOf(e.message, 200)}`], problems: [`${label}: lỗi hệ thống`] }; absorb(label, res); return res; }
    };
    await checkpoint("Đang hậu kỳ hợp nhất bằng một lần gọi AI...");
    const unified = await runUnifiedPostProcess(job, chapter, n, newState);
    labelsForUnifiedPostProcess().forEach(label => absorb(label, unified.tasks[label] || {ok:false,notes:[label+": không có kết quả"],problems:[]}));
    unified.notes.forEach(x=>chapter.updateDiagnostics.push(x));
    unified.problems.forEach(x=>chapter.updateDiagnostics.push(x));
    await checkpoint("Đang lưu kết quả...");
    applyCanonSync(newState, chapter);
    job.progress = "Đã Sync Canon v" + newState.canonVersion;

    const _pp = { ran: true, ok: !!(unified && unified.ok) }, _cs = { ran: true, ok: !!(newState.canonVersion || chapter.sync) };
    const _d = applyLifecycle(job, chapter, { gate: { ran: true, approved: true }, postProcess: _pp, canonSync: _cs });
    if (!_d.complete) { chapter.status = _d.lifecycle === "COMPLETE" ? chapter.status : (chapter.status === "DRAFTED" ? "DRAFTED" : chapter.status); if (chapter.sync) chapter.sync.status = "pending"; }
    job.status = "completed";
    job.progress = _d.complete ? "Hoàn thành" : "⏸ Chưa đủ điều kiện COMPLETE (" + _d.missing.join(", ") + ") — giữ bản nháp.";
    job.resultChapter = chapter;
    job.storyState = newState;
    job.updatedAt = Date.now();
    job.completedAt = Date.now();
    job.apiKey = null;
    job.apiKeyEncrypted = null;
    await store.setJSON(jobId, cleanJobForStore(job));
    return jsonResponse(200, { success: true, jobId, chapterTitle: chapter.title, wordCount: chapter.wordCount });
  } catch (err) {
    console.error("Background v9 error:", err);
    if (job && jobId && store) {
      job.status = "failed"; { const _c = _ctxStore.getStore() || {}; job.phase = (err && err.budgetStop) || _c.budgetStopped || /BUDGET_STOP/.test(String(err && err.message)) ? "PAUSED" : "FAILED"; if (job.phase === "PAUSED") job.pausedReason = "BUDGET"; if (_c.guard) job.budgetReport = _c.guard.report(); }
      job.error = err.message || String(err);
      job.progress = "Lỗi: " + job.error;
      job.apiKey = null;
      job.apiKeyEncrypted = null;   // V14.7.47: job lỗi không được giữ API key (bản rõ nếu chưa đặt JOB_SECRET) trong Blobs; job failed không bao giờ chạy lại nên không cần key
      job.updatedAt = Date.now();
      try { await store.setJSON(jobId, cleanJobForStore(job)); } catch (_) {}
    }
    return jsonResponse(500, { error: err.message || "Lỗi server", jobId });
  }
};
