"""E2E V14.9.3: cài đặt toàn cục postMaxTokens / nextHintOptionsEnabled PHẢI tới worker nền (body create-job; V14.9.4 thêm plotDensity/hotSceneLength). AI/mạng giả lập. Chạy: python3 tests/e2e_worker_payload_v1493.py"""
import gzip, http.server, threading, socketserver, os, json, functools
from playwright.sync_api import sync_playwright
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
class Q(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
socketserver.TCPServer.allow_reuse_address = True
srv = socketserver.TCPServer(("127.0.0.1", 0), functools.partial(Q, directory=ROOT)); port = srv.server_address[1]
threading.Thread(target=srv.serve_forever, daemon=True).start()
res = []
def check(n, c, extra=""):
    res.append(bool(c)); print(("PASS " if c else "FAIL ") + n + (f"  [{extra}]" if extra else ""))
cap = {"body": None, "n": 0}
def job(route):
    cap["n"] += 1
    try:
        raw = route.request.post_data_buffer or b""
        cap["body"] = (gzip.decompress(raw) if raw[:2] == b"\x1f\x8b" else raw).decode("utf-8", "replace")
    except Exception as e:
        cap["body"] = "ERR " + str(e)
    route.fulfill(status=500, content_type="application/json", body="{}")
with sync_playwright() as p:
    b = p.chromium.launch(); ctx = b.new_context(viewport={"width": 390, "height": 844})
    ctx.add_init_script("window.__XTA_TEST__=true")
    page = ctx.new_page(); errs = []
    page.on("pageerror", lambda e: errs.append(str(e))); page.on("dialog", lambda d: d.accept())
    page.route("**/.netlify/functions/**", job)
    page.goto(f"http://127.0.0.1:{port}/index.html"); page.wait_for_timeout(900)
    r = page.evaluate("""async()=>{const s=__xta.state; s.apiKey='sk-test'; s.apiEndpoint='https://openrouter.ai/api/v1/chat/completions'; s.model='m';
      s.postMaxTokens=7777; s.nextHintOptionsEnabled=false; s.plotDensity='dense'; s.hotSceneLength='xlong'; s.spiceAlways=false;
      const ch={id:'c1',number:1,title:'C1',text:'Nội dung. '.repeat(200),wordCount:400,summary:'t',status:'DRAFT'}; s.chapters=[ch];
      try{ await __xta.startBackgroundPostProcess(ch,1,ch.text,null); return 'ok'; }catch(e){ return 'ERR '+e.message; } }""")
    body = cap["body"] or ""
    check("1. Gọi được tới create-job (có body)", cap["n"] >= 1 and len(body) > 0, str(r)[:120])
    check("2. postMaxTokens=7777 có trong payload", '"postMaxTokens":7777' in body.replace(" ", ""))
    check("3. nextHintOptionsEnabled=false có trong payload", '"nextHintOptionsEnabled":false' in body.replace(" ", ""))
    check("3b. V14.9.4: plotDensity=dense và hotSceneLength=xlong có trong payload", '"plotDensity":"dense"' in body.replace(" ", "") and '"hotSceneLength":"xlong"' in body.replace(" ", ""))
    check("3c. V14.9.5: spiceAlways=false có trong payload", '"spiceAlways":false' in body.replace(" ", ""))
    check("4. Không lộ API key giả trong log lỗi trang", not any("sk-test" in e for e in errs))
    try: b.close()
    except Exception: pass
print(f"{sum(res)}/{len(res)} PASS"); raise SystemExit(0 if all(res) else 1)
