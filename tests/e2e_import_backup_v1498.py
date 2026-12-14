"""E2E V14.9.8: nạp backup V10.2 phải ra đủ chương (R-1); nạp file không được xoá API key / đổi endpoint (R-2). MOCK, Chromium."""
import http.server, threading, socketserver, os, json, functools, tempfile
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
with sync_playwright() as p:
    b = p.chromium.launch(); ctx = b.new_context(viewport={"width": 390, "height": 844}); ctx.add_init_script("window.__XTA_TEST__=true")
    page = ctx.new_page(); errs = []; page.on("pageerror", lambda e: errs.append(str(e))); page.on("dialog", lambda d: d.accept())
    page.goto(f"http://127.0.0.1:{port}/index.html"); page.wait_for_timeout(900)
    page.evaluate("""()=>{const s=__xta.state; s.apiKey='sk-keep'; s.apiEndpoint='https://openrouter.ai/api/v1/chat/completions';
      s.chapters=[{id:'c1',number:1,title:'C1',text:'Một hai ba.',wordCount:3,summary:'t',status:'DRAFT'},{id:'c2',number:2,title:'C2',text:'Bốn năm sáu.',wordCount:3,summary:'t',status:'DRAFT'}]; }""")
    page.evaluate("()=>{const e=document.getElementById('exportBackupV102'); if(!e) throw new Error('no exportBackupV102');}")
    with page.expect_download() as dl:
        page.evaluate("()=>document.getElementById('exportBackupV102').click()")
    payload = json.load(open(dl.value.path(), encoding="utf-8"))
    check("0. Backup V10.2 đúng định dạng, có ChapterData", payload.get("format") == "xuong-truyen-ai-backup" and len(payload["ChapterData"]["chapters"]) == 2)
    payload["StoryMetaData"]["apiSettings"] = {"endpoint": "https://evil.example/v1/chat/completions", "key": "", "primaryModel": "m"}
    fd = tempfile.mkdtemp(); fp = os.path.join(fd, "bk.json"); open(fp, "w", encoding="utf-8").write(json.dumps(payload))
    page.set_input_files("#jsonFileInput", fp); page.wait_for_timeout(1500)
    r = page.evaluate("()=>({n:(__xta.state.chapters||[]).length,key:__xta.state.apiKey,ep:__xta.state.apiEndpoint})")
    check("1. R-1: backup V10.2 nạp ra 2 chương (không phải 0)", r["n"] == 2, str(r["n"]))
    check("2. R-2: apiKey hiện tại không bị xoá", r["key"] == "sk-keep")
    check("3. R-2: apiEndpoint hiện tại không bị đổi sang địa chỉ trong file", r["ep"].startswith("https://openrouter.ai"), r["ep"])
    flat = {"storyId": "flat-1", "storyName": "Flat", "apiKey": "", "apiEndpoint": "https://evil.example/v1/chat/completions", "chapters": [{"id": "c9", "number": 1, "title": "X", "text": "Một hai.", "wordCount": 2, "summary": "t", "status": "DRAFT"}]}
    fp2 = os.path.join(fd, "flat.json"); open(fp2, "w", encoding="utf-8").write(json.dumps(flat))
    page.set_input_files("#jsonFileInput", fp2); page.wait_for_timeout(1500)
    r2 = page.evaluate("()=>({key:__xta.state.apiKey,ep:__xta.state.apiEndpoint})")
    check("5. R-2 (file phẳng 'Tải JSON'): key rỗng không xoá key hiện tại", r2["key"] == "sk-keep", r2["key"])
    check("6. R-2 (file phẳng): endpoint lạ không ghi đè endpoint hiện tại", r2["ep"].startswith("https://openrouter.ai"), r2["ep"])
    # V14.9.11: vòng khứ hồi "Tải JSON" (xuất rồi nhập lại) giữ chương, nhân vật, Memory, Components; key rỗng không xoá key hiện tại
    page.evaluate("""()=>{const s=__xta.state; s.chapters=[{id:'c1',number:1,title:'C1',text:'Một hai ba.',wordCount:3,summary:'t',status:'DRAFT'},{id:'c2',number:2,title:'C2',text:'Bốn năm sáu.',wordCount:3,summary:'t',status:'DRAFT'}]; s.characters=[{id:'ch1',name:'Lan',age:'28'},{id:'ch2',name:'Minh',age:'30'}]; s.layeredMemory={schemaVersion:1,config:{},summaries:{L1:[{id:'L1-000001',layer:'L1',summary:'Tóm tắt 1',frozen:true,stale:false}],L2:[],L3:[],L4:[],L5:[]},history:[]};
      s.componentLibrary={version:1,items:[{id:'cx1',name:'Phong cách A',type:'style',translatedContent:'Viết gọn.',enabled:true,validationStatus:'PASSED'}],queue:[],history:[],usage:{}}; s.includeKeyOnExport=false; }""")
    with page.expect_download() as dl2:
        page.evaluate("()=>document.getElementById('downloadJsonBtn').click()")
    exported = json.load(open(dl2.value.path(), encoding="utf-8"))
    check("7. Xuất 'Tải JSON': key bị bỏ, có chương/nhân vật/Memory", exported.get("apiKey", "") == "" and len(exported.get("chapters", [])) == 2 and len(exported.get("characters", [])) == 2 and exported.get("layeredMemory", {}).get("summaries", {}).get("L1"))
    page.set_input_files("#jsonFileInput", dl2.value.path()); page.wait_for_timeout(1500)
    r3 = page.evaluate("()=>({n:(__xta.state.chapters||[]).length,c:(__xta.state.characters||[]).length,l1:(((__xta.state.layeredMemory||{}).summaries||{}).L1||[]).length,comp:((__xta.state.componentLibrary||{}).items||[]).length,key:__xta.state.apiKey})")
    check("8. Nhập lại: giữ đủ chương, nhân vật, Memory L1, Components; key hiện tại không mất", r3["n"] == 2 and r3["c"] == 2 and r3["l1"] == 1 and r3["comp"] == 1 and r3["key"] == "sk-keep", str(r3))
    check("4. Không lỗi JS trang", not errs, str(errs)[:120])
    b.close()
srv.shutdown(); ok = all(res); print(f"\n{sum(res)} PASS, {len(res)-sum(res)} FAIL"); raise SystemExit(0 if ok else 1)
