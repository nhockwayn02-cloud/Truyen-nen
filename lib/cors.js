/* V14.10.0 (P1-2) — CORS dùng chung. ALLOWED_ORIGIN là DANH SÁCH origin cách nhau bằng dấu phẩy; chỉ trả về ĐÚNG MỘT origin khớp với header Origin của request.
   - Chưa cấu hình ALLOWED_ORIGIN: giữ hành vi cũ "*" (securityAudit cảnh báo) — KHÔNG dùng "*" khi đã có allow-list.
   - Có allow-list mà Origin không khớp: KHÔNG gửi Access-Control-Allow-Origin (trình duyệt chặn). Gọi server-to-server (không có Origin) vẫn chạy bình thường.
   - Luôn Vary: Origin khi có allow-list. CORS KHÔNG phải xác thực: quyền truy cập vẫn do APP_PASSCODE / token job quyết định. */
const ALLOW_HEADERS = "Content-Type, Authorization, X-App-Passcode, X-Body-Encoding, X-Worker-Token";
const parseOrigins = (v) => String(v || "").split(",").map((x) => x.trim().replace(/\/$/, "")).filter(Boolean);
function pickOrigin(event, env) {
  const list = parseOrigins((env || process.env).ALLOWED_ORIGIN); if (!list.length) return { origin: "*", list };
  const h = (event && event.headers) || {}; const o = String(h.origin || h.Origin || "").trim().replace(/\/$/, "");
  if (!o && list.length === 1) return { origin: list[0], list };   // tương thích V14.9.12: không có Origin + đúng 1 origin cấu hình
  return { origin: o && list.includes(o) ? o : null, list };
}
function headers(event, methods, env) {
  const { origin, list } = pickOrigin(event, env), h = { "Access-Control-Allow-Methods": methods || "GET, POST, OPTIONS", "Access-Control-Allow-Headers": ALLOW_HEADERS };
  if (origin) h["Access-Control-Allow-Origin"] = origin; if (list.length) h["Vary"] = "Origin"; if (list.length && origin) h["Access-Control-Max-Age"] = "600";
  return h;
}
module.exports = { headers, pickOrigin, parseOrigins, ALLOW_HEADERS };
