// Tiện ích bảo mật dùng chung cho create-job / job-status (esbuild sẽ bundle khi deploy).
const crypto = require("crypto");

const sha = (v) => crypto.createHash("sha256").update(String(v == null ? "" : v)).digest();
function timingEqual(a, b) { return crypto.timingSafeEqual(sha(a), sha(b)); } // so sánh băm 32 byte -> luôn cùng độ dài

// ---- Khóa truy cập (tuỳ chọn): đặt biến môi trường APP_PASSCODE trên Netlify ----
function checkPasscode(event, body, env = process.env) {
  const need = env.APP_PASSCODE;
  if (!need) return { ok: true, enforced: false };
  const h = (event && event.headers) || {};
  const given = h["x-app-passcode"] || h["X-App-Passcode"] || (body && body.passcode) || "";
  return { ok: timingEqual(given, need), enforced: true };
}

// ---- Kiểm tra endpoint API: chặn SSRF, chỉ https, có thể giới hạn theo ALLOWED_API_HOSTS ----
/* V14.9.11 (SEC-4/5): chuẩn hoá hostname + parse địa chỉ IP thật (IPv4/IPv6) thay vì so khớp chuỗi. */
function normalizeHostname(h) {
  return String(h == null ? "" : h).trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
}
function parseIPv4(s) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s); if (!m) return null;
  const o = m.slice(1).map(Number); return o.some((x) => x > 255) ? null : o;
}
function privateIPv4(o) {
  const [a, b, c] = o;
  return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 0 && c === 0) || (a === 192 && b === 0 && c === 2) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19))
    || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113) || a >= 224;
}
/* Trả về mảng 8 nhóm 16-bit hoặc null nếu không phải IPv6 hợp lệ. Hỗ trợ "::", dạng khai triển, IPv4 nhúng ở cuối. */
function parseIPv6(s) {
  s = String(s).split("%")[0]; if (!s.includes(":")) return null;
  let tail = [];
  const m4 = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (m4) { const o = parseIPv4(m4[1]); if (!o) return null; tail = [(o[0] << 8) | o[1], (o[2] << 8) | o[3]]; s = s.slice(0, s.length - m4[1].length) + "0:0"; }
  const parts = s.split("::"); if (parts.length > 2) return null;
  const toGroups = (x) => (x === "" ? [] : x.split(":"));
  const head = toGroups(parts[0]), rest = parts.length === 2 ? toGroups(parts[1]) : [];
  if (parts.length === 1 && head.length !== 8) return null;
  if (parts.length === 2 && head.length + rest.length > 7) return null;
  const all = parts.length === 2 ? head.concat(Array(8 - head.length - rest.length).fill("0"), rest) : head;
  const g = all.map((x) => (/^[0-9a-f]{1,4}$/.test(x) ? parseInt(x, 16) : NaN)); if (g.length !== 8 || g.some(Number.isNaN)) return null;
  if (tail.length) { g[6] = tail[0]; g[7] = tail[1]; }
  return g;
}
function privateIPv6(g) {
  const v4 = (x, y) => [x >> 8, x & 255, y >> 8, y & 255];
  if (g.every((x) => x === 0)) return true;                                           // ::
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true;                  // ::1
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return privateIPv4(v4(g[6], g[7])) || true; // ::ffff:a.b.c.d (mapped) — chặn hẳn, giữ hành vi cũ
  if (g.slice(0, 6).every((x) => x === 0)) return true;                                // ::a.b.c.d (IPv4-compatible, lỗi thời)
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) return privateIPv4(v4(g[6], g[7])); // NAT64 64:ff9b::/96
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1) return true;                     // 64:ff9b:1::/48 (dùng cục bộ)
  if (g[0] === 0x2002) return privateIPv4(v4(g[1], g[2]));                             // 6to4: IPv4 nhúng ở nhóm 1–2
  if (g[0] === 0x2001 && g[1] === 0) return true;                                      // Teredo
  if (g[0] === 0x2001 && g[1] === 0xdb8) return true;                                  // tài liệu
  if (g[0] === 0x100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;           // 100::/64 discard
  if ((g[0] & 0xfe00) === 0xfc00) return true;                                         // ULA fc00::/7
  if ((g[0] & 0xffc0) === 0xfe80) return true;                                         // link-local fe80::/10
  if ((g[0] & 0xffc0) === 0xfec0) return true;                                         // site-local fec0::/10
  if ((g[0] & 0xff00) === 0xff00) return true;                                         // multicast
  return false;
}
/* Địa chỉ IP (chuỗi) có thuộc dải nội bộ/đặc biệt không. Chuỗi không phải IP -> false (dùng isPrivateHost cho hostname). */
function isPrivateAddress(addr) {
  const h = normalizeHostname(addr);
  const o = parseIPv4(h); if (o) return privateIPv4(o);
  const g = parseIPv6(h); if (g) return privateIPv6(g);
  return false;
}
function isPrivateHost(h) {
  h = normalizeHostname(h);
  if (!h || h === "localhost" || /\.(localhost|local|internal|lan|home\.arpa)$/.test(h)) return true;
  if (parseIPv4(h) || h.includes(":")) return h.includes(":") && !parseIPv6(h) ? true : isPrivateAddress(h);   // IPv6 không parse được -> coi là nội bộ (an toàn)
  return false;
}
function validateEndpoint(raw, env = process.env) {
  let u;
  try { u = new URL(String(raw || "")); } catch (_) { return { ok: false, error: "Endpoint API không hợp lệ." }; }
  const allowInsecure = env.ALLOW_INSECURE_ENDPOINT === "1" && !isStrictEndpointSecurity(env);   // V14.9.12: strict → bỏ qua lối thoát
  if (u.protocol !== "https:" && !(allowInsecure && u.protocol === "http:")) return { ok: false, error: "Endpoint API phải dùng https." };
  if (u.username || u.password) return { ok: false, error: "Endpoint API không được chứa user/password." };
  if (!allowInsecure && isPrivateHost(u.hostname)) return { ok: false, error: "Endpoint API trỏ tới địa chỉ nội bộ — bị chặn." };
  const ports = String(env.ALLOWED_API_PORTS || "").split(",").map((x) => x.trim()).filter(Boolean);
  if (ports.length) { const pt = u.port || (u.protocol === "https:" ? "443" : "80"); if (!ports.includes(pt)) return { ok: false, error: "Cổng endpoint API không nằm trong danh sách được phép (ALLOWED_API_PORTS)." }; }
  const list = String(env.ALLOWED_API_HOSTS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (list.length) {
    const host = normalizeHostname(u.hostname);
    if (!list.some((a) => host === a || host.endsWith("." + a))) return { ok: false, error: "Endpoint API không nằm trong danh sách được phép (ALLOWED_API_HOSTS)." };
  }
  return { ok: true, url: u.toString() };
}

// ---- Dọn job cũ: jobId = "job_<base36 timestamp>_<hex>" nên tuổi job đọc được ngay từ key ----
function jobAgeMs(jobId, now = Date.now()) {
  const m = /^job_([0-9a-z]+)_/.exec(String(jobId || ""));
  if (!m) return null;
  const ts = parseInt(m[1], 36);
  return Number.isFinite(ts) ? now - ts : null;
}
function jobTtlMs(env = process.env) {
  const h = Number(env.JOB_TTL_HOURS);
  return Math.max(1, Number.isFinite(h) && h > 0 ? h : 48) * 3600 * 1000;
}
async function purgeOldJobs(store, { ttlMs = jobTtlMs(), now = Date.now(), max = 50 } = {}) {
  let deleted = 0;
  try {
    const listing = await store.list();
    const blobs = (listing && listing.blobs) || [];
    for (const b of blobs) {
      if (deleted >= max) break;
      const age = jobAgeMs(b.key, now);
      if (age !== null && age > ttlMs) { try { await store.delete(b.key); deleted++; } catch (_) {} }
    }
  } catch (_) { /* dọn dẹp là best-effort, không được làm hỏng luồng chính */ }
  return deleted;
}

// ---- Cảnh báo cấu hình để hiện cho người dùng ----
function securityWarnings(env = process.env) {
  const w = [];
  if (!(env.JOB_SECRET || env.NETLIFY_JOB_SECRET || env.NETLIFY_API_TOKEN)) w.push("Chưa đặt JOB_SECRET trên Netlify: API key đang lưu KHÔNG mã hóa trong Blobs cho tới khi job xong.");
  if (!env.APP_PASSCODE) w.push("Chưa đặt APP_PASSCODE trên Netlify: bất kỳ ai biết địa chỉ site đều có thể tạo job (tốn tài nguyên của bạn).");
  return w;
}

/* V14.9.12: ALLOWED_ORIGIN hợp lệ = danh sách origin https:// (hoặc http://localhost) phân tách bằng dấu phẩy, không '*', không đường dẫn. */
function originValid(v) {
  const list = String(v || "").split(",").map((x) => x.trim()).filter(Boolean); if (!list.length) return false;
  return list.every((o) => { try { const u = new URL(o); return (u.protocol === "https:" || (u.protocol === "http:" && /^(localhost|127\.0\.0\.1)$/.test(u.hostname))) && u.origin === o.replace(/\/$/, "") && !u.username; } catch (_) { return false; } });
}
function securityAudit(env = process.env) {
  const hasSecret = !!(env.JOB_SECRET || env.NETLIFY_JOB_SECRET || env.NETLIFY_API_TOKEN);
  const hasPasscode = !!env.APP_PASSCODE;
  const hasOrigin = !!env.ALLOWED_ORIGIN;
  const hasHosts = !!String(env.ALLOWED_API_HOSTS || "").trim();
  return {
    hardened: env.REQUIRE_HARDENED_SECURITY === "1",
    checks: [
      { id: "JOB_SECRET", label: "JOB_SECRET (mã hóa API key)", ok: hasSecret },
      { id: "APP_PASSCODE", label: "APP_PASSCODE (chặn tạo job trái phép)", ok: hasPasscode },
      { id: "ALLOWED_ORIGIN", label: "ALLOWED_ORIGIN (giới hạn CORS)", ok: hasOrigin && originValid(env.ALLOWED_ORIGIN) },
      { id: "ALLOWED_API_HOSTS", label: "ALLOWED_API_HOSTS (giới hạn nhà cung cấp API)", ok: hasHosts }
    ]
  };
}

/* Chế độ nghiêm ngặt: DNS không xác minh được -> TỪ CHỐI (fail-closed). Bật bằng STRICT_ENDPOINT_SECURITY=1 hoặc REQUIRE_HARDENED_SECURITY=1. */
function isStrictEndpointSecurity(env = process.env) { return env.STRICT_ENDPOINT_SECURITY === "1" || env.REQUIRE_HARDENED_SECURITY === "1"; }
/* V14.9.11: kiểm tra mọi địa chỉ DNS trả về. strict=true: lỗi/timeout/rỗng -> chặn. Mặc định: giữ fail-open (không làm hỏng endpoint hợp lệ khi DNS chập chờn). */
async function checkResolvedPublic(hostname, lookupFn, timeoutMs, opts) {
  const strict = !!(opts && opts.strict), h = normalizeHostname(hostname);
  if (!h) return { ok: false, error: "Endpoint API không hợp lệ." };
  if (parseIPv4(h) || parseIPv6(h)) return isPrivateAddress(h) ? { ok: false, error: "Endpoint API trỏ tới địa chỉ nội bộ — bị chặn." } : { ok: true, skipped: true };
  const unresolved = { ok: false, strictBlocked: true, error: "Không xác minh được DNS của endpoint API (chế độ bảo mật nghiêm ngặt) — từ chối kết nối." };
  try {
    const lk = lookupFn || ((x) => require("dns").promises.lookup(x, { all: true }));
    let timer; const rows = await Promise.race([Promise.resolve(lk(h)), new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("dns-timeout")), timeoutMs || 2000); })]); clearTimeout(timer);
    const list = (Array.isArray(rows) ? rows : [rows]).filter((r) => r && r.address);
    if (!list.length) return strict ? unresolved : { ok: true, unverified: true };
    if (list.length > 32) return { ok: false, error: "DNS trả về quá nhiều địa chỉ — từ chối." };
    if (list.some((r) => isPrivateAddress(r.address) || !(parseIPv4(normalizeHostname(r.address)) || parseIPv6(normalizeHostname(r.address))))) return { ok: false, error: "Endpoint API phân giải tới địa chỉ nội bộ — bị chặn." };
    return { ok: true, addresses: list.map((r) => r.address) };
  } catch (_) { return strict ? unresolved : { ok: true, unverified: true }; }
}


/* V14.9.12 (SEC-PIN): fetch GHIM IP ở tầng kết nối. Dùng https.request của Node (không thêm dependency) với `lookup` tùy biến chỉ trả về các IP ĐÃ được xác minh là công khai,
   nên socket KHÔNG tự phân giải DNS lại (đóng cửa sổ TOCTOU/DNS-rebinding giữa lúc kiểm và lúc nối). Host header + SNI vẫn là hostname gốc; chứng chỉ TLS được xác minh theo hostname
   (mặc định rejectUnauthorized=true, không bao giờ tắt). Redirect do secureFetch xử lý (manual) — hàm này không tự theo redirect. Trả về Response chuẩn (stream).
   Giới hạn: chưa kiểm chứng trên runtime Netlify thật; chỉ hỗ trợ https; Accept-Encoding mặc định identity (vẫn giải nén gzip/deflate/br nếu máy chủ tự gửi). */
function pinnedFetch(url, init, opts) {
  opts = opts || {}; init = init || {};
  const https = require("https"), zlib = require("zlib"), { Readable } = require("stream");
  const u = new URL(String(url)); const addrs = (opts.addresses || []).slice();
  return new Promise((resolve, reject) => {
    if (u.protocol !== "https:") { const e = new Error("pinnedFetch chỉ hỗ trợ https."); e.endpointBlocked = true; return reject(e); }
    if (!addrs.length) { const e = new Error("Không có IP đã xác minh để kết nối."); e.endpointBlocked = true; return reject(e); }
    if (init.signal && init.signal.aborted) { const e = new Error("This operation was aborted"); e.name = "AbortError"; return reject(e); }
    const hdr = {}; const h0 = init.headers; if (h0) { if (typeof h0.forEach === "function" && !Array.isArray(h0)) h0.forEach((v, k) => { hdr[k] = v; }); else Object.assign(hdr, h0); }
    if (!Object.keys(hdr).some((k) => k.toLowerCase() === "accept-encoding")) hdr["Accept-Encoding"] = "identity";
    const body = init.body == null ? null : (typeof init.body === "string" || Buffer.isBuffer(init.body) || init.body instanceof Uint8Array ? init.body : String(init.body));
    if (body != null && !Object.keys(hdr).some((k) => k.toLowerCase() === "content-length")) hdr["Content-Length"] = Buffer.byteLength(body);
    let rr = 0; /* lookup chỉ trả IP đã xác minh (cả dạng all:true và đơn) */
    const lookup = (hostname, options, cb) => {
      if (typeof options === "function") { cb = options; options = {}; }
      const list = addrs.map((a) => ({ address: a, family: a.indexOf(":") >= 0 ? 6 : 4 }));
      if (opts.onLookup) { try { opts.onLookup(hostname, list); } catch (_) {} }
      if (options && options.all) return cb(null, list);
      const pick = list[rr++ % list.length]; cb(null, pick.address, pick.family);
    };
    const reqOpts = Object.assign({ method: init.method || "GET", host: u.hostname.replace(/^\[|\]$/g, ""), servername: /^[\d.]+$/.test(u.hostname) || u.hostname.indexOf(":") >= 0 ? undefined : u.hostname, port: u.port || 443, path: u.pathname + u.search, headers: hdr, lookup, agent: false, rejectUnauthorized: true }, opts.tlsOptions || {});
    if (opts.tlsOptions && opts.tlsOptions.rejectUnauthorized === false && !opts.allowUnsafeTlsForTest) delete reqOpts.rejectUnauthorized;
    const req = https.request(reqOpts, (res) => {
      let stream = res; const enc = String(res.headers["content-encoding"] || "").toLowerCase();
      if (enc === "gzip") stream = res.pipe(zlib.createGunzip()); else if (enc === "deflate") stream = res.pipe(zlib.createInflate()); else if (enc === "br") stream = res.pipe(zlib.createBrotliDecompress());
      const headers = new Headers(); for (const [k, v] of Object.entries(res.headers)) { if (enc && /^(content-encoding|content-length)$/i.test(k)) continue; if (Array.isArray(v)) v.forEach((x) => headers.append(k, x)); else headers.set(k, v); }
      const nullBody = [101, 204, 205, 304].includes(res.statusCode) || req.method === "HEAD";
      if (nullBody) res.resume();
      const r = new Response(nullBody ? null : Readable.toWeb(stream), { status: res.statusCode, statusText: res.statusMessage || "", headers });
      resolve(r);
    });
    const onAbort = () => { const e = new Error("This operation was aborted"); e.name = "AbortError"; req.destroy(e); };
    if (init.signal) init.signal.addEventListener("abort", onAbort, { once: true });
    req.on("error", (e) => reject(e));
    if (body != null) req.write(body); req.end();
  });
}

/* V14.9.11 (SEC-1/2/6): fetch an toàn cho worker. Kiểm tra lại endpoint + DNS ở MỖI lượt gọi; redirect thủ công (tối đa 3), kiểm lại từng hop,
   KHÔNG gửi Authorization/body sang origin khác (cross-origin redirect bị từ chối). deps.fetch / deps.lookup để test. Hạn chế: không pin IP lúc kết nối (xem SECURITY_AUDIT). */
async function secureFetch(url, init, opts) {
  opts = opts || {}; const env = opts.env || process.env, f = opts.fetch || fetch, maxHops = opts.maxRedirects == null ? 3 : opts.maxRedirects;
  const strict = isStrictEndpointSecurity(env);
  /* V14.9.12: ở chế độ nghiêm ngặt, ALLOW_INSECURE_ENDPOINT bị BỎ QUA (không bao giờ bật ở production). */
  const allowInsecure = env.ALLOW_INSECURE_ENDPOINT === "1" && !strict;
  /* Ghim IP khi: không insecure, không bị tiêm fetch giả (test), và chưa tắt bằng ENDPOINT_PIN_IP=0. */
  const pin = !allowInsecure && !opts.fetch && (env.ENDPOINT_PIN_IP !== "0" || strict);   // V14.10.0: strict không cho tắt ghim IP bằng ENDPOINT_PIN_IP=0
  let cur = String(url), origin0 = null;
  for (let hop = 0; hop <= maxHops; hop++) {
    const v = validateEndpoint(cur, env); if (!v.ok) { const e = new Error(v.error); e.endpointBlocked = true; throw e; }
    const u = new URL(v.url); if (origin0 === null) origin0 = u.origin;
    if (u.origin !== origin0) { const e = new Error("Endpoint API chuyển hướng sang origin khác — bị chặn."); e.endpointBlocked = true; throw e; }
    let verified = null;
    if (!allowInsecure) { const d = await checkResolvedPublic(u.hostname, opts.lookup, opts.dnsTimeoutMs, { strict }); if (!d.ok) { const e = new Error(d.error); e.endpointBlocked = true; throw e; } verified = d; }
    let res;
    if (pin) {
      /* hostname là IP literal đã được validate công khai → addresses = [chính nó]; ngược lại dùng các IP DNS đã xác minh. Không có IP xác minh (DNS lỗi, chế độ không strict) → không thể ghim: dùng fetch thường (ghi nhận giới hạn). */
      const ips = verified && verified.addresses ? verified.addresses : (verified && verified.skipped ? [normalizeHostname(u.hostname)] : null);
      if (!ips && strict) { const e = new Error("Không có IP đã xác minh để ghim kết nối (chế độ nghiêm ngặt) — từ chối, không dùng fetch dự phòng."); e.endpointBlocked = true; throw e; }   // V14.10.0: strict không bao giờ rơi về fetch thường
      res = ips ? await pinnedFetch(v.url, init, { addresses: ips, tlsOptions: opts.tlsOptions, onLookup: opts.onLookup }) : await f(v.url, Object.assign({}, init, { redirect: "manual" }));
    } else res = await f(v.url, Object.assign({}, init, { redirect: "manual" }));
    if (res.status >= 300 && res.status < 400 && res.headers && res.headers.get && res.headers.get("location")) {
      try { await (res.body && res.body.cancel ? res.body.cancel() : null); } catch (_) {}
      let next; try { next = new URL(res.headers.get("location"), v.url).toString(); } catch (_) { const e = new Error("Redirect không hợp lệ."); e.endpointBlocked = true; throw e; }
      cur = next; continue;
    }
    return res;
  }
  const e = new Error("Endpoint API chuyển hướng quá " + maxHops + " lần — bị chặn."); e.endpointBlocked = true; throw e;
}
/* Đọc thân phản hồi có giới hạn kích thước (SEC-6). */
async function readTextLimited(res, maxBytes) {
  const lim = maxBytes || 4 * 1024 * 1024, cl = Number(res.headers && res.headers.get && res.headers.get("content-length"));
  if (cl > lim) { const e = new Error("Phản hồi API quá lớn (" + cl + " byte)."); e.tooLarge = true; throw e; }
  const reader = res.body && res.body.getReader ? res.body.getReader() : null;
  if (!reader) { const t = await res.text(); if (t.length > lim) { const e = new Error("Phản hồi API quá lớn."); e.tooLarge = true; throw e; } return t; }
  const dec = new TextDecoder(); let out = "", n = 0;
  for (;;) { const { done, value } = await reader.read(); if (done) break; n += value.length; if (n > lim) { try { await reader.cancel(); } catch (_) {} const e = new Error("Phản hồi API quá lớn."); e.tooLarge = true; throw e; } out += dec.decode(value, { stream: true }); }
  return out + dec.decode();
}

/* Đọc JSON có giới hạn kích thước. Response thật (có body stream) -> đọc giới hạn rồi parse; đối tượng giả (không có body) -> res.json() như cũ. */
async function readJsonLimited(res, maxBytes) {
  if (res && res.body && typeof res.body.getReader === "function") return JSON.parse(await readTextLimited(res, maxBytes));
  return res.json();
}

module.exports = { originValid, pinnedFetch, readJsonLimited, normalizeHostname, isPrivateAddress, isStrictEndpointSecurity, secureFetch, readTextLimited, checkResolvedPublic, timingEqual, checkPasscode, isPrivateHost, validateEndpoint, jobAgeMs, jobTtlMs, purgeOldJobs, securityWarnings, securityAudit };
