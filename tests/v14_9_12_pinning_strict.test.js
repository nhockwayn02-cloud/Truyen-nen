// V14.9.12 — Security V2: kết nối GHIM IP (stdlib https + lookup đã xác minh) + ma trận chế độ nghiêm ngặt. Mock/cục bộ: cert do openssl tạo tại chỗ, KHÔNG gọi mạng ngoài.
const sec = require("../lib/security"), https = require("https"), http = require("http"), fs = require("fs"), os = require("os"), path = require("path"), cp = require("child_process"), assert = require("assert");
let pass = 0, fail = 0, blocked = 0; const T = [];
const t = (n, f) => T.push([n, f]);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xpin_"));
function mkCert(host, name) {
  const k = path.join(dir, name + ".key"), c = path.join(dir, name + ".crt"), cnf = path.join(dir, name + ".cnf");
  fs.writeFileSync(cnf, `[req]\ndistinguished_name=d\nx509_extensions=v\nprompt=no\n[d]\nCN=${host}\n[v]\nsubjectAltName=DNS:${host}\nbasicConstraints=CA:TRUE\n`);
  cp.execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", k, "-out", c, "-days", "2", "-config", cnf], { stdio: "ignore" });
  return { key: fs.readFileSync(k), cert: fs.readFileSync(c) };
}
const listen = (srv) => new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv.address().port)));
const baseEnv = { ALLOWED_API_HOSTS: "rebind.test", REQUIRE_HARDENED_SECURITY: "", STRICT_ENDPOINT_SECURITY: "" };

(async () => {
  let haveSsl = true; try { cp.execFileSync("openssl", ["version"], { stdio: "ignore" }); } catch (_) { haveSsl = false; }
  const out = (n, st, msg) => { console.log(`${st} ${n}${msg ? " — " + msg : ""}`); if (st === "PASS") pass++; else if (st === "FAIL") fail++; else blocked++; };
  const run = async (n, f, needSsl) => { if (needSsl && !haveSsl) return out(n, "BLOCKED", "thiếu openssl"); try { await f(); out(n, "PASS"); } catch (e) { out(n, "FAIL", e.message); } };

  const good = haveSsl ? mkCert("rebind.test", "good") : null, other = haveSsl ? mkCert("evil.test", "other") : null;
  let seen = [], port, server;
  if (haveSsl) { server = https.createServer({ key: good.key, cert: good.cert }, (req, res) => { seen.push({ host: req.headers.host, sni: req.socket.servername, url: req.url }); res.end(JSON.stringify({ ok: 1, body: "x" })); }); port = await listen(server); }

  await run("1 pinnedFetch nối thẳng IP đã xác minh, KHÔNG tự phân giải DNS (rebind.test không tồn tại), Host+SNI đúng hostname, cert xác minh theo hostname", async () => {
    seen = []; const lookups = [];
    const r = await sec.pinnedFetch(`https://rebind.test:${port}/v1/x?a=1`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }, { addresses: ["127.0.0.1"], tlsOptions: { ca: good.cert }, onLookup: (h, l) => lookups.push([h, l.map((x) => x.address)]) });
    assert.strictEqual(r.status, 200); assert.deepStrictEqual(await r.json(), { ok: 1, body: "x" });
    assert.strictEqual(seen.length, 1); assert.strictEqual(seen[0].host, `rebind.test:${port}`); assert.strictEqual(seen[0].sni, "rebind.test"); assert.strictEqual(seen[0].url, "/v1/x?a=1");
    assert.ok(lookups.length >= 1 && lookups.every((l) => l[1].length === 1 && l[1][0] === "127.0.0.1"), "lookup chỉ được trả IP đã xác minh");
  }, true);
  await run("2 chứng chỉ sai hostname bị TỪ CHỐI (không tắt rejectUnauthorized), server không nhận request", async () => {
    const srv2 = https.createServer({ key: other.key, cert: other.cert }, (q, s) => { seen.push("bad"); s.end("x"); }); const p2 = await listen(srv2); seen = [];
    await assert.rejects(() => sec.pinnedFetch(`https://rebind.test:${p2}/`, {}, { addresses: ["127.0.0.1"], tlsOptions: { ca: other.cert } }), /altnames|hostname|certificate/i);
    assert.strictEqual(seen.length, 0); srv2.close();
  }, true);
  await run("3 CA không tin cậy (cert tự ký, không cấu hình ca) bị từ chối", async () => {
    await assert.rejects(() => sec.pinnedFetch(`https://rebind.test:${port}/`, {}, { addresses: ["127.0.0.1"] }), /self.signed|unable to verify|certificate/i);
  }, true);
  await run("4 không thể tắt xác minh TLS qua tlsOptions (rejectUnauthorized:false bị gỡ)", async () => {
    await assert.rejects(() => sec.pinnedFetch(`https://rebind.test:${port}/`, {}, { addresses: ["127.0.0.1"], tlsOptions: { rejectUnauthorized: false } }), /self.signed|unable to verify|certificate/i);
  }, true);
  await run("5 DNS rebinding: lookup trả IP công khai lần 1 rồi IP nội bộ lần 2 → chỉ gọi lookup 1 lần, kết nối dùng IP đã xác minh, không có request nào tới 127.0.0.1", async () => {
    let n = 0; seen = []; const lk = async () => (++n === 1 ? [{ address: "8.8.8.8", family: 4 }] : [{ address: "127.0.0.1", family: 4 }]);
    const ac = new AbortController(); setTimeout(() => ac.abort(), 700); const looked = [];
    try { await sec.secureFetch(`https://rebind.test:${port}/`, { signal: ac.signal }, { env: baseEnv, lookup: lk, onLookup: (h, l) => looked.push(l.map((x) => x.address)) }); } catch (_) {}
    assert.strictEqual(n, 1, "chỉ xác minh DNS 1 lần/hop"); assert.strictEqual(seen.length, 0, "không được chạm 127.0.0.1"); assert.ok(looked.every((a) => a.length === 1 && a[0] === "8.8.8.8"), JSON.stringify(looked));
  }, true);
  await run("6 secureFetch: DNS đa IP có một IP nội bộ → chặn, không có request", async () => {
    seen = []; await assert.rejects(() => sec.secureFetch(`https://rebind.test:${port}/`, {}, { env: baseEnv, lookup: async () => [{ address: "8.8.8.8" }, { address: "10.0.0.5" }] }), (e) => e.endpointBlocked); assert.strictEqual(seen.length, 0);
  }, true);
  await run("7 IPv4/IPv6 private, IPv4-mapped, localhost bị chặn trước khi nối", async () => {
    for (const h of ["10.1.2.3", "192.168.0.1", "172.16.0.9", "169.254.169.254", "[::1]", "[::ffff:127.0.0.1]", "[fd00::1]", "[fe80::1]", "localhost", "localhost.", "foo.localhost", "[::ffff:a00:1]"]) {
      let called = 0; await assert.rejects(() => sec.secureFetch(`https://${h}/`, {}, { env: {}, lookup: async () => { called++; return [{ address: "8.8.8.8" }]; } }), (e) => e.endpointBlocked, h); assert.strictEqual(called, 0, h);
    }
  });
  await run("8 cổng không nằm trong ALLOWED_API_PORTS và host ngoài allow-list bị chặn, không có request", async () => {
    seen = []; await assert.rejects(() => sec.secureFetch(`https://rebind.test:${port || 8443}/`, {}, { env: Object.assign({}, baseEnv, { ALLOWED_API_PORTS: "443" }), lookup: async () => [{ address: "8.8.8.8" }] }), /ALLOWED_API_PORTS/);
    await assert.rejects(() => sec.secureFetch(`https://other.example/`, {}, { env: baseEnv, lookup: async () => [{ address: "8.8.8.8" }] }), /ALLOWED_API_HOSTS/); assert.strictEqual(seen.length, 0);
  }, false);

  /* Redirect / thân lớn / timeout trên server HTTP cục bộ (qua fetch tiêm, ALLOW_INSECURE chỉ trong test) */
  let hits = { a: 0, b: 0, big: 0 }; const hs = http.createServer((q, s) => {
    if (q.url === "/loop") { hits.a++; s.writeHead(302, { location: "/loop" }); return s.end(); }
    if (q.url === "/down") { hits.a++; s.writeHead(302, { location: "https://127.0.0.1:1/" }); return s.end(); }
    if (q.url === "/cross") { hits.a++; s.writeHead(302, { location: "http://localhost:" + hp2 + "/steal" }); return s.end(); }
    if (q.url === "/big") { hits.big++; s.writeHead(200, { "content-length": 9e6 }); return s.write(Buffer.alloc(1e6)); }
    if (q.url === "/slow") { return; } s.end("ok");
  }); const hp = await listen(hs); let hp2; const hs2 = http.createServer((q, s) => { hits.b++; s.end("evil"); }); hp2 = await listen(hs2);
  const insecure = { ALLOW_INSECURE_ENDPOINT: "1" };
  await run("9 redirect loop → dừng sau ≤3 hop; redirect cross-origin → bị chặn, origin thứ hai KHÔNG nhận request", async () => {
    hits = { a: 0, b: 0, big: 0 }; await assert.rejects(() => sec.secureFetch(`http://127.0.0.1:${hp}/loop`, {}, { env: insecure }), /quá 3 lần/); assert.strictEqual(hits.a, 4);
    await assert.rejects(() => sec.secureFetch(`http://127.0.0.1:${hp}/cross`, {}, { env: insecure }), /origin khác/); assert.strictEqual(hits.b, 0);
  });
  await run("10 redirect HTTPS→HTTP / sang origin khác bị chặn; ở strict, ALLOW_INSECURE bị BỎ QUA (http bị từ chối, 0 request)", async () => {
    hits = { a: 0, b: 0, big: 0 }; await assert.rejects(() => sec.secureFetch(`http://127.0.0.1:${hp}/down`, {}, { env: insecure }), /origin khác|https/);
    await assert.rejects(() => sec.secureFetch(`http://127.0.0.1:${hp}/x`, {}, { env: Object.assign({ STRICT_ENDPOINT_SECURITY: "1" }, insecure) }), (e) => e.endpointBlocked); assert.strictEqual(hits.a, 1, "chỉ request /down ở case đầu, strict không gửi gì");
  });
  await run("11 thân phản hồi quá lớn bị cắt bởi readTextLimited; timeout/abort giải quyết (không treo)", async () => {
    const r = await sec.secureFetch(`http://127.0.0.1:${hp}/big`, {}, { env: insecure });
    await assert.rejects(() => sec.readTextLimited(r, 2e6), (e) => e.tooLarge);
    const ac = new AbortController(); setTimeout(() => ac.abort(), 300); const t0 = Date.now();
    await assert.rejects(() => sec.secureFetch(`http://127.0.0.1:${hp}/slow`, { signal: ac.signal }, { env: insecure })); assert.ok(Date.now() - t0 < 3000);
  });
  await run("12 pinnedFetch: AbortSignal huỷ kết nối đang treo", async () => {
    const hang = https.createServer({ key: good.key, cert: good.cert }, () => {}); const p3 = await listen(hang); const ac = new AbortController(); setTimeout(() => ac.abort(), 300);
    await assert.rejects(() => sec.pinnedFetch(`https://rebind.test:${p3}/`, { signal: ac.signal }, { addresses: ["127.0.0.1"], tlsOptions: { ca: good.cert } }), (e) => e.name === "AbortError" || /abort/i.test(e.message)); hang.closeAllConnections && hang.closeAllConnections(); hang.close();
  }, true);

  /* Ma trận chế độ nghiêm ngặt */
  const strictOK = { REQUIRE_HARDENED_SECURITY: "1", JOB_SECRET: "s", APP_PASSCODE: "p", ALLOWED_ORIGIN: "https://site.example", ALLOWED_API_HOSTS: "api.example", ALLOWED_API_PORTS: "443" };
  await run("13 strict: cấu hình đủ → securityAudit toàn ok; thiếu JOB_SECRET / APP_PASSCODE / ALLOWED_API_HOSTS / ALLOWED_ORIGIN sai → mục tương ứng not ok", async () => {
    const ok = (e) => Object.fromEntries(sec.securityAudit(e).checks.map((c) => [c.id, c.ok]));
    assert.ok(Object.values(ok(strictOK)).every(Boolean));
    assert.strictEqual(ok(Object.assign({}, strictOK, { JOB_SECRET: "" })).JOB_SECRET, false); assert.strictEqual(ok(Object.assign({}, strictOK, { APP_PASSCODE: "" })).APP_PASSCODE, false);
    assert.strictEqual(ok(Object.assign({}, strictOK, { ALLOWED_API_HOSTS: "" })).ALLOWED_API_HOSTS, false);
    for (const bad of ["*", "site.example", "https://site.example/path", "ftp://x", "https://u:p@site.example"]) assert.strictEqual(ok(Object.assign({}, strictOK, { ALLOWED_ORIGIN: bad })).ALLOWED_ORIGIN, false, bad);
    assert.strictEqual(sec.originValid("https://a.example, http://localhost:5173"), true);
  });
  await run("14 strict: ALLOWED_API_PORTS sai (không chứa cổng 443) → chặn; DNS trả IP nội bộ → chặn; DNS timeout/rỗng → chặn (fail-closed); không request nào", async () => {
    const e = Object.assign({}, strictOK, { ALLOWED_API_HOSTS: "api.example" }); let reqs = 0; const f = async () => { reqs++; return new Response("x"); };
    await assert.rejects(() => sec.secureFetch("https://api.example/", {}, { env: Object.assign({}, e, { ALLOWED_API_PORTS: "8443" }), fetch: f, lookup: async () => [{ address: "8.8.8.8" }] }), /ALLOWED_API_PORTS/);
    await assert.rejects(() => sec.secureFetch("https://api.example/", {}, { env: e, fetch: f, lookup: async () => [{ address: "10.0.0.1" }] }), /nội bộ/);
    await assert.rejects(() => sec.secureFetch("https://api.example/", {}, { env: e, fetch: f, dnsTimeoutMs: 100, lookup: () => new Promise(() => {}) }), /DNS/);
    await assert.rejects(() => sec.secureFetch("https://api.example/", {}, { env: e, fetch: f, lookup: async () => [] }), /DNS/);
    assert.strictEqual(reqs, 0);
  });
  await run("15 strict: redirect vượt giới hạn / sang origin khác bị chặn (fetch tiêm có 1 lần gọi duy nhất ở case cross-origin)", async () => {
    let n = 0; const loop = async () => { n++; return new Response(null, { status: 302, headers: { location: "https://api.example/again" } }); };
    await assert.rejects(() => sec.secureFetch("https://api.example/", {}, { env: strictOK, fetch: loop, lookup: async () => [{ address: "8.8.8.8" }] }), /quá 3 lần/); assert.strictEqual(n, 4);
    n = 0; const cross = async () => { n++; return new Response(null, { status: 302, headers: { location: "https://evil.example/" } }); };
    await assert.rejects(() => sec.secureFetch("https://api.example/", {}, { env: strictOK, fetch: cross, lookup: async () => [{ address: "8.8.8.8" }] }), /origin khác|ALLOWED_API_HOSTS/); assert.strictEqual(n, 1);
  });
  await run("16 GIỚI HẠN còn lại (chứng minh bằng test): khi DNS không xác minh được ở chế độ KHÔNG strict, secureFetch không có IP để ghim → dùng fetch thường (fail-open, unverified); strict thì chặn", async () => {
    let n = 0; const f = async () => { n++; return new Response("x"); };
    const r = await sec.secureFetch("https://api.example/", {}, { env: { ALLOWED_API_HOSTS: "api.example" }, fetch: f, lookup: async () => { throw new Error("servfail"); } }); assert.strictEqual(n, 1); assert.strictEqual(await r.text(), "x");
    await assert.rejects(() => sec.secureFetch("https://api.example/", {}, { env: Object.assign({ ALLOWED_API_HOSTS: "api.example" }, { STRICT_ENDPOINT_SECURITY: "1" }), fetch: f, lookup: async () => { throw new Error("servfail"); } }), /DNS/); assert.strictEqual(n, 1);
  });
  await run("17 production không tiêm fetch: worker chỉ truyền fetch khi ALLOW_INSECURE_ENDPOINT=1 hợp lệ (kiểm mã nguồn)", async () => {
    const src = fs.readFileSync(path.join(__dirname, "../netlify/functions/write-chapter-background.js"), "utf8"); assert.ok(/ALLOW_INSECURE_ENDPOINT === "1" && !\(sec\.isStrictEndpointSecurity/.test(src) && /\? \{ fetch: \(\.\.\.a\) => fetch\(\.\.\.a\) \} : \{\}\)/.test(src));
  });
  server && server.close(); hs.close(); hs2.close(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  console.log(`\n${pass} PASS, ${fail} FAIL, ${blocked} BLOCKED (mock/cục bộ; ghim IP CHƯA kiểm chứng trên runtime Netlify thật)`); process.exit(fail ? 1 : 0);
})();
