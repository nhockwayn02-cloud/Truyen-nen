"""E2E thư viện Components trên viewport iPhone (Chromium giả lập, AI + RedQuill là MOCK) — chạy: python3 tests/e2e_components.py"""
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
EN = "Write in short sentences. Never use more than 3 adjectives per paragraph.\n- Keep dialogue tags simple.\n- Use at most 2 metaphors per scene."
VI = "Viết bằng câu ngắn. Không bao giờ dùng quá 3 tính từ mỗi đoạn.\n- Giữ lời dẫn thoại đơn giản.\n- Dùng tối đa 2 ẩn dụ mỗi cảnh."
VALID = json.dumps({"semantic": 92, "completeness": 90, "naturalness": 88, "structure": 95, "noAddOmit": 93, "missing": [], "added": [], "strengthChanged": [], "summary": "ok"})
def ai(route):
    body = route.request.post_data or ""
    text = VALID if "KIỂM ĐỊNH VIÊN" in body else VI
    route.fulfill(status=200, content_type="application/json", body=json.dumps({"choices": [{"message": {"content": text}, "finish_reason": "stop"}], "usage": {"prompt_tokens": 10, "completion_tokens": 10}}))
def rq(route):
    route.fulfill(status=200, content_type="application/json", body=json.dumps({"ok": False, "status": 403, "error": "RedQuill từ chối truy cập (403) — mock"}))
with sync_playwright() as p:
    b = p.chromium.launch(); ctx = b.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2, is_mobile=True, has_touch=True)
    ctx.add_init_script("window.__XTA_TEST__=true")
    page = ctx.new_page(); errs = []
    page.on("pageerror", lambda e: errs.append(str(e))); page.on("dialog", lambda d: d.accept())
    page.route("**/chat/completions**", ai); page.route("**/.netlify/functions/redquill-fetch", rq)
    page.goto(f"http://127.0.0.1:{port}/index.html"); page.wait_for_timeout(900)
    page.evaluate("()=>{const s=__xta.state; s.apiKey='sk-test'; s.apiEndpoint='https://openrouter.ai/api/v1/chat/completions'; s.model='test-model';}")
    check("1. Nút Thư viện Components có trong giao diện", page.locator("#componentLibraryBtn").count() == 1)
    page.evaluate("()=>document.getElementById('componentLibraryBtn').click()"); page.wait_for_timeout(300)
    box = page.locator(".modal-box")
    check("2. Mở được modal + đủ 8 tab (V14.9.1 thêm Dán nhiều mục, Đề xuất theo từ khoá)", box.count() == 1 and page.locator("[data-cmp-tab]").count() == 8)
    ov = page.evaluate("()=>{const b=document.querySelector('.modal-box');return {sw:b.scrollWidth,cw:b.clientWidth,dw:document.documentElement.scrollWidth,iw:innerWidth}}")
    check("3. Không tràn ngang trên iPhone 390px", ov["sw"] <= ov["cw"] + 1 and ov["dw"] <= ov["iw"] + 1, str(ov))
    page.fill("#cmpUrl", "https://evil.com/x"); page.click("#cmpFetch"); page.wait_for_timeout(200)
    check("4. URL lạ bị từ chối với thông báo", "Không phải địa chỉ RedQuill" in page.inner_text("#cmpFetchMsg"))
    page.fill("#cmpUrl", "https://www.redquill.net/components/lean-prose"); page.click("#cmpFetch"); page.wait_for_timeout(400)
    check("5. Server 403 → báo rõ, cho nhập tay (không dữ liệu giả)", "từ chối truy cập" in page.inner_text("#cmpFetchMsg") and page.input_value("#cmpInstr") == "")
    page.fill("#cmpName", "Lean Prose"); page.select_option("#cmpType", "style"); page.fill("#cmpInstr", EN)
    page.click("#cmpTranslate"); page.wait_for_selector("#cmpConfirm", timeout=8000)
    pv = page.inner_text("#cmpPreview")
    check("6. Xem trước song ngữ EN|VI, trạng thái đạt, CHƯA nhập", "EN (gốc)" in pv and "Viết bằng câu ngắn" in pv and page.evaluate("()=>__xta.state.componentLibrary.items.length") == 0)
    page.click("#cmpConfirm"); page.wait_for_timeout(300)
    it = page.evaluate("()=>__xta.state.componentLibrary.items[0]")
    check("7. Nhập vào thư viện: mặc định TẮT, bản gốc giữ nguyên, nguồn RedQuill", it["enabled"] is False and it["originalContent"] == EN and it["source"] == "redquill" and it["validationStatus"] == "PASSED", it["validationStatus"])
    page.click("[data-open]"); page.wait_for_timeout(200)
    check("8. Trang chi tiết có vùng EN (chỉ đọc) và VI (sửa được)", page.locator("#dtVi").count() == 1 and "EN — bản gốc" in page.inner_text(".modal-box"))
    page.fill("#dtVi", "Bản tôi sửa"); page.click("#dtSave"); page.wait_for_timeout(200)
    it = page.evaluate("()=>__xta.state.componentLibrary.items[0]")
    check("9. Sửa bản dịch KHÔNG đổi bản gốc; sửa xong phải duyệt lại", it["originalContent"] == EN and it["translatedContent"] == "Bản tôi sửa" and it["validationStatus"] == "PENDING" and it["enabled"] is False)
    page.click("#dtEnable"); page.wait_for_timeout(150)
    check("10. Chưa duyệt thì KHÔNG bật được", page.evaluate("()=>__xta.state.componentLibrary.items[0].enabled") is False)
    page.click("#dtRestore"); page.wait_for_timeout(200); page.click("#dtVal"); page.wait_for_timeout(1500)
    page.click("#dtEnable"); page.wait_for_timeout(200)
    it = page.evaluate("()=>__xta.state.componentLibrary.items[0]")
    check("11. Khôi phục + kiểm tra lại → bật được", it["translatedContent"].startswith("Viết bằng câu ngắn") and it["enabled"] is True, str(it["validationStatus"]))
    sel = page.evaluate("()=>{const L=__xta.state.componentLibrary; return {n:L.items.length}}")
    page.click("[data-cmp-tab=settings]"); page.wait_for_timeout(200)
    check("12. Tab Cài đặt/Sao lưu có xuất/nhập JSON + Auto Selector", page.locator("#stExport").count() == 1 and page.locator("#stImport").count() == 1 and page.locator("#stAuto").count() == 1)
    page.click("[data-cmp-tab=history]"); page.wait_for_timeout(100)
    check("13. Tab Lịch sử ghi nhận thao tác", "import" in page.inner_text("#cmpBody"))
    page.click("[data-cmp-tab=discover]"); page.wait_for_timeout(100); page.click("#dcLoad"); page.wait_for_timeout(500)
    check("14. Discover bị 403 → báo rõ, không giả danh sách", "từ chối truy cập" in page.inner_text("#cmpBody"))
    ov = page.evaluate("()=>{const b=document.querySelector('.modal-box');return {sw:b.scrollWidth,cw:b.clientWidth}}")
    check("15. Vẫn không tràn ngang ở tab Discover", ov["sw"] <= ov["cw"] + 1, str(ov))
    check("16. Không lỗi JS", not errs, "; ".join(errs)[:200])
    b.close()
print(f"\n{sum(results)}/{len(results)} PASS")
raise SystemExit(0 if all(results) else 1)
