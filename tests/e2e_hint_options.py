"""E2E V14.9.2: danh sách gợi ý chương sau theo nhóm + nhận từ job nền + nút tạo lại (iPhone viewport, AI giả lập). Chạy: python3 tests/e2e_hint_options.py"""
import http.server, threading, socketserver, os, json, functools
from playwright.sync_api import sync_playwright
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
class Q(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
socketserver.TCPServer.allow_reuse_address = True
srv = socketserver.TCPServer(("127.0.0.1", 0), functools.partial(Q, directory=ROOT)); port = srv.server_address[1]
threading.Thread(target=srv.serve_forever, daemon=True).start()
results = []
def check(n, c, extra=""):
    results.append(bool(c)); print(("PASS " if c else "FAIL ") + n + (f"  [{extra}]" if extra else ""))
OPTS = json.dumps({"options": [
    {"groups": ["PLOT"], "title": "Điều tra sổ sách", "characters": [], "text": "Nhân vật chính lần theo sổ sách của công ty để tìm nguồn tiền bị rút trộm và phát hiện một cái tên cũ."},
    {"groups": ["TENSION"], "title": "Hạn chót bị đẩy sớm", "characters": [], "text": "Hạn nộp báo cáo bị đẩy lên sớm một ngày, cả phòng căng thẳng và có người bị gọi lên giải trình."}]})
calls = {"opt": 0, "hint": 0, "bodies": []}
def ai(route):
    body = route.request.post_data or ""
    if "đề xuất 4–5 hướng GỢI Ý" in body: calls["opt"] += 1; calls["bodies"].append(body); text = OPTS
    else: calls["hint"] += 1; text = "**Gợi ý ngắn Chương 2:** Nhân vật chính tiếp tục điều tra, phát hiện manh mối đầu tiên về nguồn tiền."
    route.fulfill(status=200, content_type="application/json", body=json.dumps({"choices": [{"message": {"content": text}, "finish_reason": "stop"}], "usage": {"prompt_tokens": 10, "completion_tokens": 10}}))
with sync_playwright() as p:
    b = p.chromium.launch(); ctx = b.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2, is_mobile=True, has_touch=True)
    ctx.add_init_script("window.__XTA_TEST__=true")
    page = ctx.new_page(); errs = []
    page.on("pageerror", lambda e: errs.append(str(e))); page.on("dialog", lambda d: d.accept())
    page.route("**/chat/completions**", ai)
    page.goto(f"http://127.0.0.1:{port}/index.html"); page.wait_for_timeout(900)
    page.evaluate("""()=>{const s=__xta.state; s.apiKey='sk-test'; s.apiEndpoint='https://openrouter.ai/api/v1/chat/completions'; s.model='test-model';
      s.chapters=[{id:'c1',number:1,title:'Chương 1',text:'Mở đầu. '.repeat(120)+'Nhân vật chính khóa cửa phòng làm việc.',wordCount:360,summary:'tóm tắt',status:'SYNCED'}];}""")
    check("1. Có công tắc 'Gợi ý chương sau theo nhóm' và hộp hiển thị", page.locator("#nextHintOptionsChk").count() == 1 and page.locator("#nextHintOptionsBox").count() == 1)
    page.evaluate("""()=>{const s=__xta.state; s.nextHintOptions={chapter:1,targetChapter:2,at:1,items:[
      {id:'a',groups:['PLOT'],title:'Hướng A',characters:['Lan'],level:0,newElement:'',text:'Nội dung hướng A đủ dài để hiển thị trong giao diện.'},
      {id:'b',groups:['SPICE','PLOT'],title:'Hướng B',characters:['Lan'],level:2,newElement:'luật mới',text:'Nội dung hướng B kết hợp nhóm, có yếu tố mới.'}],spiceRequired:true,eligible:['Lan'],issues:['Chưa có hướng kết hợp (cảnh báo)']};
      document.getElementById('nextChapterHint').value='';}""")
    page.evaluate("()=>document.getElementById('nextChapterHint').dispatchEvent(new Event('input'))")
    page.evaluate("()=>{ const f = window.__XTA__ && 0; }")
    # render qua renderAll (hook công khai của test)
    page.evaluate("()=>{ __xta.renderNextHintOptions(); }")
    html = page.inner_html("#nextHintOptionsBox")
    check("2. Hiển thị đủ 2 hướng kèm nhóm, nhân vật, yếu tố mới và cảnh báo", html.count("data-hopt=") == 2 and "SPICE" in html and "PLOT" in html and "luật mới" in html and "Chưa có hướng kết hợp" in html, html[:120])
    ov = page.evaluate("()=>({sw:document.getElementById('nextHintOptionsBox').scrollWidth,cw:document.getElementById('nextHintOptionsBox').clientWidth,dw:document.documentElement.scrollWidth,iw:innerWidth})")
    check("3. Trang không tràn ngang trên iPhone 390px (hộp nằm trong phần đang gập nên chỉ kiểm tra toàn trang)", ov["dw"] <= ov["iw"] + 1 and ov["sw"] <= ov["cw"] + 1, str(ov))
    page.evaluate("()=>document.querySelector('[data-hopt=\"1\"]').click()"); page.wait_for_timeout(200)
    st = page.evaluate("()=>({v:document.getElementById('nextChapterHint').value, s:__xta.state.nextChapterHint, m:__xta.state.nextChapterHintMeta})")
    check("4. 'Dùng làm gợi ý' điền vào ô + state, gắn đúng chương mục tiêu 2, trạng thái active", "hướng B" in st["v"] and st["s"] == st["v"] and st["m"]["targetChapter"] == 2 and st["m"]["status"] == "active", str(st["m"]))
    page.evaluate("()=>document.querySelector('[data-hopt-add=\"0\"]').click()"); page.wait_for_timeout(200)
    v = page.evaluate("()=>document.getElementById('nextChapterHint').value")
    check("5. 'Thêm vào cuối gợi ý' nối thêm, không xóa nội dung đang có", "hướng B" in v and "hướng A" in v, v[:80])
    page.evaluate("()=>{__xta.state.nextHintOptions.targetChapter=5; __xta.renderNextHintOptions();}")
    check("6. Danh sách của chương khác (cũ) không hiển thị", page.inner_html("#nextHintOptionsBox") == "")
    page.evaluate("()=>{__xta.state.nextHintOptions.targetChapter=2; __xta.renderNextHintOptions();}")
    page.evaluate("()=>{const c=document.getElementById('nextHintOptionsChk'); c.checked=false; c.dispatchEvent(new Event('change'));}"); page.wait_for_timeout(150)
    check("7. Tắt công tắc: ẩn danh sách và xóa dữ liệu nhóm", page.inner_html("#nextHintOptionsBox") == "" and page.evaluate("()=>__xta.state.nextHintOptions") is None and page.evaluate("()=>__xta.state.nextHintOptionsEnabled") is False)
    # nút tạo lại gợi ý (đường client)
    page.evaluate("()=>{const c=document.getElementById('nextHintOptionsChk'); c.checked=true; c.dispatchEvent(new Event('change'));}")
    calls["opt"] = 0; calls["hint"] = 0
    page.evaluate("()=>document.getElementById('regenHintBtn').click()"); page.wait_for_function("()=>__xta.state.nextHintOptions && __xta.state.nextHintOptions.items.length>0", timeout=10000)
    o = page.evaluate("()=>__xta.state.nextHintOptions")
    check("8. Nút 🔄 tạo lại gợi ý: gọi thêm đúng 1 lệnh nhóm, lưu danh sách cho chương 2", calls["opt"] == 1 and o["targetChapter"] == 2 and len(o["items"]) == 2, str({"opt": calls["opt"], "hint": calls["hint"]}))
    check("9. 18+ tắt/chưa đủ điều kiện → prompt chỉ PLOT/TENSION, không yêu cầu SPICE", "CHỈ dùng nhóm PLOT và TENSION" in calls["bodies"][0] and "ÍT NHẤT 1 hướng thuộc SPICE" not in calls["bodies"][0])
    check("10. Danh sách hiện ra dưới ô gợi ý sau khi tạo", page.locator("[data-hopt]").count() == 2)
    # nhận từ job nền
    page.evaluate("""()=>{const s=__xta.state; s.nextHintOptions=null; s.nextChapterHint=''; document.getElementById('nextChapterHint').value='';}""")
    page.evaluate("""async()=>{const s=__xta.state; const inc=JSON.parse(JSON.stringify({chapters:s.chapters})); inc.nextChapterHint='GỢI Ý TỪ JOB NỀN'; inc.nextHintOptions={chapter:1,targetChapter:2,at:2,items:[{id:'z',groups:['TENSION'],title:'Từ job',characters:[],level:0,newElement:'',text:'Hướng nhận từ job nền đủ dài để hiển thị.'}],spiceRequired:false,eligible:[],issues:[]};
      await __xta.mergeBackgroundChapter({storyState:inc,baseChapterCount:1},{storyId:s.storyId,baseChapterCount:1,briefUsed:'',briefAtStart:''});}""")
    page.wait_for_timeout(300)
    r = page.evaluate("()=>({h:__xta.state.nextChapterHint,o:__xta.state.nextHintOptions&&__xta.state.nextHintOptions.items.length,box:document.getElementById('nextHintOptionsBox').innerHTML.includes('Từ job')})")
    check("11. Job nền hoàn tất: nhận gợi ý + danh sách nhóm và hiển thị", r["h"] == "GỢI Ý TỪ JOB NỀN" and r["o"] == 1 and r["box"], str(r))
    page.evaluate("""async()=>{const s=__xta.state; const inc=JSON.parse(JSON.stringify({chapters:s.chapters})); inc.nextChapterHint='';
      await __xta.mergeBackgroundChapter({storyState:inc,baseChapterCount:1},{storyId:s.storyId,baseChapterCount:1,briefUsed:'',briefAtStart:'GỢI Ý TỪ JOB NỀN'});}""")
    page.wait_for_timeout(300)
    r = page.evaluate("()=>({h:__xta.state.nextChapterHint,o:__xta.state.nextHintOptions,v:document.getElementById('nextChapterHint').value})")
    check("12. Job nền báo gợi ý rỗng (đã xóa gợi ý cũ): ô gợi ý được xóa, danh sách cũ cũng xóa", r["h"] == "" and r["o"] is None and r["v"] == "", str(r))
    check("13. Không lỗi JS", not errs, "; ".join(errs)[:200])
    b.close()
print(f"\n{sum(results)}/{len(results)} PASS")
raise SystemExit(0 if all(results) else 1)
