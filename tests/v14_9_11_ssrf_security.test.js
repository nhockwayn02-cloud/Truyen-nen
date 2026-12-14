// V14.9.11 Security A/B/C: SSRF, DNS strict, redirect, worker tự xác minh. DNS là hàm GIẢ; có thêm máy chủ HTTP cục bộ thật cho redirect/Authorization.
// GIỚI HẠN (đã ghi trong SECURITY_AUDIT): chưa pin IP lúc kết nối nên mock DNS KHÔNG chứng minh chống DNS-rebinding ở tầng kết nối thật.
const fs = require('fs'), path = require('path'), assert = require('assert'), http = require('http');
const sec = require('../lib/security.js'); const R = p => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
let pass = 0, fail = 0; const q = []; const t = (n, f) => q.push([n, f]);
const PUB = async () => [{ address: '104.18.0.1' }];
t('1 Địa chỉ nội bộ/đặc biệt IPv4+IPv6 đều bị nhận diện (≥40 ca)', () => {
  const bad = ['127.0.0.1','127.1.2.3','10.0.0.1','172.16.0.1','172.31.255.255','192.168.1.1','169.254.169.254','100.64.0.1','0.0.0.0','198.18.0.1','198.19.255.255','192.0.0.1','192.0.2.5','198.51.100.1','203.0.113.9','224.0.0.1','255.255.255.255',
    '::','::1','0:0:0:0:0:0:0:1','::127.0.0.1','::ffff:127.0.0.1','::ffff:7f00:1','::ffff:10.0.0.1','64:ff9b::7f00:1','64:ff9b::a00:1','64:ff9b:1::1','2002:7f00:1::','2002:a00:1::','2001:db8::1','2001:0:4136:e378:8000:63bf:3fff:fdd2','fc00::1','fd12:3456::1','fe80::1','febf::1','fec0::1','ff02::1','100::1','[::1]','localhost','localhost.','LOCALHOST','foo.localhost','svc.internal','printer.local','x.lan','router.home.arpa','metadata.google.internal'];
  bad.forEach(a => assert.ok(sec.isPrivateHost(a), 'phải chặn ' + a)); assert.ok(bad.length >= 40);
});
t('2 Địa chỉ công khai không bị chặn nhầm', () => { ['8.8.8.8','1.1.1.1','104.18.0.1','172.32.0.1','100.63.255.255','2606:4700::1','64:ff9b::808:808','2002:808:808::','api.openai.com','openrouter.ai'].forEach(a => assert.ok(!sec.isPrivateHost(a), 'không được chặn ' + a)); });
t('3 validateEndpoint: localhost. / dạng số / IPv6 / http / user:pass / allow-list / cổng', () => {
  ['https://localhost./v1','https://LOCALHOST/v1','https://2130706433/','https://0x7f.1/','https://127.1/','https://[::1]/','https://[::ffff:7f00:1]/','https://[0:0:0:0:0:0:0:1]/','https://10.1.1.1/','http://api.openai.com/','https://u:p@api.openai.com/','ftp://api.openai.com/','not a url'].forEach(u => assert.strictEqual(sec.validateEndpoint(u, {}).ok, false, u));
  assert.strictEqual(sec.validateEndpoint('https://api.openai.com/v1', {}).ok, true);
  assert.strictEqual(sec.validateEndpoint('https://api.openai.com:8443/v1', {}).ok, true, 'mặc định không giới hạn cổng');
  assert.strictEqual(sec.validateEndpoint('https://api.openai.com:8443/v1', { ALLOWED_API_PORTS: '443' }).ok, false);
  assert.strictEqual(sec.validateEndpoint('https://api.openai.com/v1', { ALLOWED_API_PORTS: '443' }).ok, true);
  assert.strictEqual(sec.validateEndpoint('https://api.openai.com.evil.test/v1', { ALLOWED_API_HOSTS: 'api.openai.com' }).ok, false, 'hostname giả mạo');
  assert.strictEqual(sec.validateEndpoint('https://api.openai.com./v1', { ALLOWED_API_HOSTS: 'api.openai.com' }).ok, true, 'dấu chấm cuối được chuẩn hoá');
});
t('4 DNS nhiều IP có 1 IP nội bộ → chặn; DNS rỗng/lỗi/timeout: mặc định cho qua (unverified), STRICT → từ chối', async () => {
  assert.strictEqual((await sec.checkResolvedPublic('x.example', async () => [{ address: '8.8.8.8' }, { address: '::ffff:10.0.0.1' }])).ok, false);
  for (const lk of [async () => [], async () => { throw new Error('ENOTFOUND'); }, () => new Promise(() => {}), async () => [{ address: 'garbage' }]]) {
    const d = await sec.checkResolvedPublic('x.example', lk, 120); const s = await sec.checkResolvedPublic('x.example', lk, 120, { strict: true });
    assert.strictEqual(s.ok, false, 'strict phải từ chối'); if (lk.toString().indexOf('garbage') < 0) { assert.strictEqual(d.ok, true); assert.ok(d.unverified); } else assert.strictEqual(d.ok, false);
  }
  assert.ok(/nghiêm ngặt/.test((await sec.checkResolvedPublic('x.example', async () => [], 100, { strict: true })).error));
  assert.strictEqual((await sec.checkResolvedPublic('x.example', async () => Array.from({ length: 40 }, () => ({ address: '8.8.8.8' })))).ok, false, 'quá nhiều bản ghi');
});
t('5 Biến môi trường bật strict; IP literal không cần DNS', async () => {
  assert.ok(sec.isStrictEndpointSecurity({ STRICT_ENDPOINT_SECURITY: '1' }) && sec.isStrictEndpointSecurity({ REQUIRE_HARDENED_SECURITY: '1' }) && !sec.isStrictEndpointSecurity({}));
  assert.strictEqual((await sec.checkResolvedPublic('8.8.8.8', async () => { throw new Error('no'); }, 50, { strict: true })).ok, true);
  assert.strictEqual((await sec.checkResolvedPublic('::1', PUB)).ok, false);
});
const ok200 = () => new Response('{"choices":[]}', { status: 200 });
t('6 DNS rebinding mô phỏng: công khai lúc tạo job, nội bộ lúc worker gọi → worker CHẶN (không còn tin kết quả cũ)', async () => {
  let n = 0; const lookup = async () => (++n === 1 ? [{ address: '104.18.0.1' }] : [{ address: '127.0.0.1' }]); const calls = [];
  assert.strictEqual((await sec.checkResolvedPublic('rebind.example', lookup)).ok, true);   // lúc tạo job
  await assert.rejects(() => sec.secureFetch('https://rebind.example/v1', {}, { lookup, fetch: async (...a) => { calls.push(a); return ok200(); }, env: {} }), e => e.endpointBlocked);
  assert.strictEqual(calls.length, 0, 'không được gọi mạng');
});
t('7 secureFetch: endpoint nội bộ/hostname xấu bị chặn TRƯỚC khi gọi mạng', async () => {
  const calls = []; const f = async (...a) => { calls.push(a); return ok200(); };
  for (const u of ['https://localhost./v1', 'https://127.0.0.1/v1', 'https://[::1]/v1', 'http://api.openai.com/v1', 'https://10.0.0.5/v1', 'https://x.example/v1']) await assert.rejects(() => sec.secureFetch(u, {}, { lookup: u.includes('x.example') ? async () => [{ address: '192.168.0.9' }] : PUB, fetch: f, env: {} }), e => e.endpointBlocked, u);
  assert.strictEqual(calls.length, 0);
});
t('8 Redirect sang localhost / private IP / host khác: bị chặn, KHÔNG gọi lần hai, không gửi Authorization', async () => {
  for (const loc of ['https://127.0.0.1/internal', 'https://localhost/x', 'https://[::1]/x', 'http://10.0.0.1/x', 'https://169.254.169.254/latest/meta-data', 'https://other.example/v1']) {
    const calls = []; const f = async (u, init) => { calls.push({ u, auth: (init.headers || {}).Authorization }); return new Response(null, { status: 302, headers: { location: loc } }); };
    await assert.rejects(() => sec.secureFetch('https://api.openai.com/v1', { headers: { Authorization: 'Bearer SECRET' }, method: 'POST', body: '{}' }, { lookup: PUB, fetch: f, env: {} }), e => e.endpointBlocked, loc);
    assert.strictEqual(calls.length, 1, 'chỉ 1 lần gọi: ' + loc); assert.ok(calls.every(c => c.u.startsWith('https://api.openai.com')));
  }
});
t('9 Redirect cùng origin: theo tối đa 3 lần rồi chặn; luôn redirect=manual; Authorization giữ trong cùng origin', async () => {
  let n = 0; const seen = []; const f = async (u, init) => { n++; seen.push(init.redirect + '|' + (init.headers || {}).Authorization); return new Response(null, { status: 307, headers: { location: '/v' + n } }); };
  await assert.rejects(() => sec.secureFetch('https://api.openai.com/v1', { headers: { Authorization: 'Bearer K' } }, { lookup: PUB, fetch: f, env: {} }), e => /quá 3 lần/.test(e.message)); assert.strictEqual(n, 4); assert.ok(seen.every(x => x === 'manual|Bearer K'));
  let m = 0; const ok = await sec.secureFetch('https://api.openai.com/v1', {}, { lookup: PUB, fetch: async () => (++m < 3 ? new Response(null, { status: 302, headers: { location: '/next' } }) : ok200()), env: {} }); assert.strictEqual(ok.status, 200);
});
t('10 Máy chủ HTTP cục bộ THẬT: redirect chéo origin không bao giờ kết nối tới đích; Authorization không tới đích', async () => {
  let hitsB = 0, authB = null; const B = http.createServer((rq, rs) => { hitsB++; authB = rq.headers.authorization; rs.end('{}'); });
  await new Promise(r => B.listen(0, '127.0.0.1', r)); const portB = B.address().port;
  const A = http.createServer((rq, rs) => { rs.writeHead(302, { Location: 'http://127.0.0.1:' + portB + '/internal' }); rs.end(); }); await new Promise(r => A.listen(0, '127.0.0.1', r));
  try { await assert.rejects(() => sec.secureFetch('http://127.0.0.1:' + A.address().port + '/v1', { method: 'POST', headers: { Authorization: 'Bearer SECRET' }, body: '{}' }, { env: { ALLOW_INSECURE_ENDPOINT: '1' } }), e => e.endpointBlocked && !/SECRET/.test(e.message)); }
  finally { A.close(); B.close(); }
  assert.strictEqual(hitsB, 0, 'đích nội bộ không nhận kết nối'); assert.strictEqual(authB, null);
});
t('11 readTextLimited: chặn Content-Length lớn, chặn stream vượt trần, đọc bình thường', async () => {
  await assert.rejects(() => sec.readTextLimited(new Response('x', { headers: { 'content-length': '999999999' } }), 1000), e => e.tooLarge);
  await assert.rejects(() => sec.readTextLimited(new Response('y'.repeat(5000)), 1000), e => e.tooLarge);
  assert.strictEqual(await sec.readTextLimited(new Response('Tiếng Việt có dấu ✓'), 1000), 'Tiếng Việt có dấu ✓');
});
t('11b readJsonLimited: Response thật bị giới hạn; đối tượng giả dùng res.json()', async () => { await assert.rejects(() => sec.readJsonLimited(new Response('{"a":"'+'x'.repeat(5000)+'"}'), 1000), e => e.tooLarge); assert.deepStrictEqual(await sec.readJsonLimited(new Response('{"a":1}'), 1000), { a: 1 }); assert.deepStrictEqual(await sec.readJsonLimited({ json: async () => ({ b: 2 }) }, 10), { b: 2 }); });
t('12 Worker + create-job dùng cùng lib: worker gọi secureFetch (không còn fetch trần tới endpoint), giới hạn kích thước, create-job truyền strict', async () => {
  const w = R('netlify/functions/write-chapter-background.js'), c = R('netlify/functions/create-job.js');
  assert.ok(/await sec\.secureFetch\(endpoint \|\| DEFAULT_ENDPOINT/.test(w)); assert.ok(!/await fetch\(endpoint/.test(w)); assert.ok(/sec\.readJsonLimited\(res, 4 \* 1024 \* 1024\)/.test(w)); assert.ok(/_streamBytes > 16 \* 1024 \* 1024/.test(w));
  assert.ok(/isStrictEndpointSecurity\(process\.env\)/.test(c)); assert.ok(/require\("\.\.\/\.\.\/lib\/security"\)/.test(c) && /require\("\.\.\/\.\.\/lib\/security"\)/.test(w) && /fail-closed/.test(w));
});
t('13 Lỗi chặn endpoint không rò API key/endpoint đầy đủ và không bị retry', async () => {
  const e = await sec.secureFetch('https://127.0.0.1/v1?key=SECRET', { headers: { Authorization: 'Bearer SECRET' } }, { env: {} }).catch(x => x); assert.ok(e.endpointBlocked && !/SECRET/.test(e.message) && e.status === undefined && !e.retryable);
});
(async () => { for (const [n, f] of q) { try { await f(); pass++; console.log('  ok  ' + n); } catch (e) { fail++; console.log('  FAIL ' + n + '\n     ' + (e && e.message)); } } console.log('\n' + pass + ' PASS, ' + fail + ' FAIL'); process.exit(fail ? 1 : 0); })();
