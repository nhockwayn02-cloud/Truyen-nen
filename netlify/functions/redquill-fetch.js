/* V14.9.0 — Lấy trang CÔNG KHAI của redquill.net cho Component Importer.
   Nguyên tắc: chỉ redquill.net (https), không đăng nhập, không vượt cổng tuổi/CAPTCHA/giới hạn truy cập. Gặp 401/403/429/cổng chặn => trả nguyên trạng để app báo rõ,
   KHÔNG thử cách khác. Việc trích xuất nội dung do client làm bằng các hàm thuần trong shared/core.js (có test). Không lưu gì trên server. */
const sec = require("../../lib/security");
const ALLOWED = ["redquill.net", "www.redquill.net"];
const MAX_BYTES = 1_500_000, TIMEOUT_MS = 9000;
let _cors; try { _cors = require("../../lib/cors"); } catch (_) { _cors = { headers: () => ({ "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type, Authorization" }) }; }   // V14.10.0: không có helper ⇒ KHÔNG gửi Allow-Origin (fail-closed)
let _evt = null;
const cors = () => _cors.headers(_evt, "POST, OPTIONS");
const json = (statusCode, obj) => ({ statusCode, headers: Object.assign({ "Content-Type": "application/json" }, cors()), body: JSON.stringify(obj) });

function checkTarget(raw) {
  let u; try { u = new URL(String(raw || "")); } catch (_) { return { ok: false, error: "URL không hợp lệ" }; }
  if (u.protocol !== "https:") return { ok: false, error: "Chỉ nhận https" };
  if (u.username || u.password || (u.port && u.port !== "443")) return { ok: false, error: "URL không hợp lệ" };
  if (ALLOWED.indexOf(u.hostname.toLowerCase()) < 0) return { ok: false, error: "Chỉ cho phép redquill.net" };
  return { ok: true, url: u.toString() };
}
async function fetchPublic(url, fetchImpl) {
  let cur = url;
  for (let hop = 0; hop < 3; hop++) {
    const t = checkTarget(cur); if (!t.ok) return { ok: false, status: 0, error: t.error };
    const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    let res;
    try { res = await fetchImpl(t.url, { redirect: "manual", signal: ctl.signal, headers: { "User-Agent": "XuongTruyen-ComponentImporter/1.0 (+personal use; respects access limits)", "Accept": "text/html,application/json;q=0.9" } }); }
    catch (e) { return { ok: false, status: 0, error: e && e.name === "AbortError" ? "Hết thời gian chờ RedQuill" : "Không kết nối được RedQuill" }; }
    finally { clearTimeout(timer); }
    if (res.status >= 300 && res.status < 400) { const loc = res.headers.get("location"); if (!loc) return { ok: false, status: res.status, error: "Chuyển hướng không hợp lệ" }; try { cur = new URL(loc, t.url).toString(); } catch (_) { return { ok: false, status: res.status, error: "Chuyển hướng không hợp lệ" }; } continue; }
    if (res.status === 401 || res.status === 403) return { ok: false, status: res.status, error: "RedQuill từ chối truy cập (" + res.status + ") — cần đăng nhập/xác nhận mà app không được vượt qua. Hãy dán nội dung thủ công." };
    if (res.status === 429) return { ok: false, status: 429, error: "RedQuill giới hạn tốc độ (429) — hãy thử lại sau, app không thử lại dồn dập." };
    if (res.status === 404) return { ok: false, status: 404, error: "Không tìm thấy trang (404)" };
    if (!res.ok) return { ok: false, status: res.status, error: "RedQuill trả lỗi " + res.status };
    const buf = Buffer.from(await res.arrayBuffer()); if (buf.length > MAX_BYTES) return { ok: false, status: 413, error: "Trang quá lớn" };
    return { ok: true, status: res.status, html: buf.toString("utf8"), url: t.url };
  }
  return { ok: false, status: 0, error: "Quá nhiều lần chuyển hướng" };
}
exports.checkTarget = checkTarget; exports.fetchPublic = fetchPublic;
exports.handler = async (event, ctx, fetchImpl) => {
  _evt = event;
  if (event.httpMethod === "OPTIONS") return json(204, {});
  if (event.httpMethod !== "POST") return json(405, { error: "Method not allowed" });
  let body; try { body = JSON.parse(event.body || "{}"); } catch (_) { return json(400, { error: "JSON không hợp lệ" }); }
  const pass = sec.checkPasscode(event, body); if (!pass.ok) return json(401, { error: "Sai hoặc thiếu mã truy cập (APP_PASSCODE).", needPasscode: true });
  const url = body.kind === "discover" ? "https://www.redquill.net/discover/components" : body.url;
  const r = await fetchPublic(url, fetchImpl || fetch);
  return json(200, r.ok ? { ok: true, status: r.status, url: r.url, html: r.html } : { ok: false, status: r.status, error: r.error });
};
