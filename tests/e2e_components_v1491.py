"""E2E V14.9.1: xuất / nhập khi AI lỗi / dán nhiều mục / đề xuất theo từ khoá — viewport iPhone, AI + RedQuill là MOCK. Chạy: python3 tests/e2e_components_v1491.py"""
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
EN = "Write in short sentences. Never use more than 3 adjectives per paragraph."
VI = "Viết bằng câu ngắn. Không bao giờ dùng quá 3 tính từ mỗi đoạn."
VALID = json.dumps({"semantic": 92, "completeness": 90, "naturalness": 88, "structure": 95, "noAddOmit": 93, "missing": [], "added": [], "strengthChanged": [], "summary": "ok"})
SUG = json.dumps([
    {"name": "Nhịp chậm", "type": "style", "tags": ["nhịp", "chậm"], "triggerTags": ["cảnh lặng"], "content": "Kéo dài khoảnh khắc bằng chi tiết giác quan, mỗi đoạn một nhịp thở, tránh nhảy cảnh đột ngột."},
    {"name": "Đối thoại bóng gió", "type": "act", "tags": ["ẩn ý"], "triggerTags": ["đối thoại"], "content": "Nhân vật nói vòng, để ẩn ý nằm dưới câu chữ, không giải thích động cơ trực tiếp."},
    {"name": "Ghi chú tắt đèn", "type": "rule", "tags": ["cảnh đêm"], "triggerTags": [], "content": "Mọi cảnh đêm phải nêu nguồn sáng còn lại trong phòng và giữ nhất quán qua các đoạn."}])
mode = {"fail402": False, "calls": 0, "sug_calls": 0}
def ai(route):
    body = route.request.post_data or ""; mode["calls"] += 1
    if mode["fail402"]:
        return route.fulfill(status=402, content_type="application/json", body=json.dumps({"error": {"message": "Insufficient credits"}}))
    if "SOẠN MỚI" in body: mode["sug_calls"] += 1; text = SUG
    elif "KIỂM ĐỊNH VIÊN" in body: text = VALID
    else: text = VI
    route.fulfill(status=200, content_type="application/json", body=json.dumps({"choices": [{"message": {"content": text}, "finish_reason": "stop"}], "usage": {"prompt_tokens": 10, "completion_tokens": 10}}))
with sync_playwright() as p:
    b = p.chromium.launch(); ctx = b.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2, is_mobile=True, has_touch=True, accept_downloads=True)
    ctx.add_init_script("window.__XTA_TEST__=true")
    page = ctx.new_page(); errs = []
    page.on("pageerror", lambda e: errs.append(str(e))); page.on("dialog", lambda d: d.accept())
    page.route("**/chat/completions**", ai)
    page.goto(f"http://127.0.0.1:{port}/index.html"); page.wait_for_timeout(900)
    page.evaluate("()=>{const s=__xta.state; s.apiKey='sk-test-secret-key-123456'; s.apiEndpoint='https://openrouter.ai/api/v1/chat/completions'; s.model='test-model';}")
    page.evaluate("()=>document.getElementById('componentLibraryBtn').click()"); page.wait_for_timeout(300)
    items = lambda: page.evaluate("()=>__xta.state.componentLibrary.items")
    check("1. Có 8 tab và nút ⬇ Xuất tất cả hiện ở mọi tab", page.locator("[data-cmp-tab]").count() == 8 and all(
        (page.click(f"[data-cmp-tab={t}]"), page.locator("#cmpExportAll").count() == 1)[1] for t in ["url", "paste", "suggest", "discover", "items", "review", "history", "settings"]))
    page.click("[data-cmp-tab=url]"); page.wait_for_timeout(100)
    # --- Nhập khi AI hết credit
    mode["fail402"] = True
    page.fill("#cmpName", "Lean Prose"); page.select_option("#cmpType", "style"); page.fill("#cmpInstr", EN)
    page.click("#cmpTranslate"); page.wait_for_timeout(1200)
    st = page.inner_text("#cmpStep")
    check("2. AI lỗi 402 → thông báo HẾT CREDIT dễ hiểu, nội dung đã nhập còn nguyên", "HẾT CREDIT" in st and page.input_value("#cmpInstr") == EN and page.input_value("#cmpName") == "Lean Prose", st)
    page.click("#cmpSaveNow"); page.wait_for_timeout(300)
    it = items()
    check("3. 'Lưu ngay, dịch sau' vẫn nhập được khi AI hỏng: TẮT, chưa dịch, bản gốc nguyên", len(it) == 1 and it[0]["enabled"] is False and it[0]["translatedContent"] == "" and it[0]["originalContent"] == EN and it[0]["validationStatus"] == "PENDING")
    check("4. Sau khi lưu chuyển sang tab Cần kiểm tra và hiện mục", page.locator("[data-open]").count() == 1)
    # --- Tự dán bản dịch
    page.click("[data-cmp-tab=url]"); page.wait_for_timeout(100)
    page.fill("#cmpName", "Tự dịch"); page.select_option("#cmpType", "rule"); page.fill("#cmpInstr", "Never reveal the culprit before chapter 10."); page.fill("#cmpVi", "Không bao giờ tiết lộ hung thủ trước chương 10.")
    page.click("#cmpSaveVi"); page.wait_for_timeout(300)
    it = items(); c2 = [x for x in it if x["name"] == "Tự dịch"][0]
    check("5. Lưu với bản dịch của tôi: EDITED, chờ duyệt, TẮT", c2["translationStatus"] == "EDITED" and c2["validationStatus"] == "PENDING" and c2["enabled"] is False and "Không bao giờ tiết lộ" in c2["translatedContent"])
    # --- Dịch hàng loạt: dừng khi 402
    page.click("[data-cmp-tab=review]"); page.wait_for_timeout(150)
    check("6. Có nút 'Dịch N mục chưa dịch'", page.locator("#lsTr").count() == 1 and "Dịch 1 mục" in page.inner_text("#lsTr"))
    mode["calls"] = 0; page.click("#lsTr"); page.wait_for_timeout(1500)
    check("7. Dịch hàng loạt gặp 402 → dừng ngay, không đốt thêm lượt, dữ liệu không mất", mode["calls"] == 1 and len(items()) == 2 and [x for x in items() if x["name"] == "Lean Prose"][0]["translatedContent"] == "", str(mode["calls"]))
    mode["fail402"] = False; page.click("[data-cmp-tab=review]"); page.wait_for_timeout(100)
    page.click("#lsTr"); page.wait_for_selector("#lsTr", state="detached", timeout=10000)
    lp = [x for x in items() if x["name"] == "Lean Prose"][0]
    check("8. AI hết lỗi → dịch lại các mục chưa dịch thành công (PASSED, bản gốc nguyên)", lp["translatedContent"].startswith("Viết bằng câu ngắn") and lp["validationStatus"] == "PASSED" and lp["originalContent"] == EN and lp["enabled"] is False, lp["validationStatus"])
    # --- Dán nhiều mục
    page.click("[data-cmp-tab=paste]"); page.wait_for_timeout(100)
    txt = "# Mục A\nLoại: act\nTags: x, y\nDo action A slowly.\n---\n# Mục B\nNever do B.\n---\n# Mục rỗng\n---\n# Lean again\n" + EN
    page.fill("#psText", txt); page.click("#psParse"); page.wait_for_timeout(200)
    po = page.inner_text("#psOut")
    check("9. Phân tích dán: đọc 4 mục hợp lệ... (mục rỗng bị báo lỗi, không bịa)", "Đọc được 3 mục" in po and "Thiếu chỉ thị" in po, po[:160])
    page.click("#psGo"); page.wait_for_timeout(300)
    names = [x["name"] for x in items()]
    check("10. Nhập 3 mục: A, B, và 'Lean again' (trùng nội dung với Lean Prose → bị bỏ qua đúng chỗ)", "Mục A" in names and "Mục B" in names and "Lean again" not in names and len(names) == 4, str(names))
    # --- Xuất
    page.click("[data-cmp-tab=items]"); page.wait_for_timeout(150)
    page.click('[data-sel]:nth-of-type(1) >> nth=0'); page.click('[data-sel] >> nth=1'); page.wait_for_timeout(100)
    check("11. Chọn 2 mục → nút hiện 'Xuất mục đã chọn (2)'", "(2)" in page.inner_text("#lsExport"), page.inner_text("#lsExport"))
    page.click("#lsExport"); page.wait_for_selector("#exText", timeout=3000)
    ex = json.loads(page.input_value("#exText"))
    check("12. Hộp xuất: JSON đúng 2 mục, định dạng thư viện, KHÔNG có API key", ex["format"] == "xuongtruyen.components" and ex["count"] == 2 and "sk-test-secret" not in page.input_value("#exText"))
    with page.expect_download(timeout=5000) as dl: page.click("#exDl")
    d = dl.value; path = d.path(); body = open(path, encoding="utf8").read()
    check("13. Nút Tải file tạo ra file thật .json, nội dung hợp lệ", d.suggested_filename.endswith(".json") and json.loads(body)["count"] == 2, d.suggested_filename)
    page.select_option("#exFmt", "md"); page.wait_for_timeout(100)
    check("14. Chọn Markdown: có phần bản tiếng Việt/bản gốc", "### Bản gốc" in page.input_value("#exText") and "## " in page.input_value("#exText"))
    page.select_option("#exFmt", "vi"); page.wait_for_timeout(100)
    check("15. Chọn chỉ-tiếng-Việt: không có phần bản gốc", "### Bản gốc" not in page.input_value("#exText"))
    page.click("#exShare"); page.wait_for_timeout(200); page.click("#exCopy"); page.wait_for_timeout(300)
    check("16. Chia sẻ/Sao chép luôn báo kết quả (không im lặng); thiết bị không hỗ trợ thì có hướng dẫn thay thế", len(page.inner_text("#exMsg")) > 5, page.inner_text("#exMsg"))
    ov = page.evaluate("()=>{const b=[...document.querySelectorAll('.modal-box')].pop();return {sw:b.scrollWidth,cw:b.clientWidth,dw:document.documentElement.scrollWidth,iw:innerWidth}}")
    check("17. Hộp xuất không tràn ngang trên iPhone 390px", ov["sw"] <= ov["cw"] + 1 and ov["dw"] <= ov["iw"] + 1, str(ov))
    page.click("#exClose"); page.wait_for_timeout(100)
    check("18. Đóng hộp xuất không đóng thư viện", page.locator("[data-cmp-export]").count() == 0 and page.locator("#cmpExportAll").count() == 1)
    page.click("#cmpExportAll"); page.wait_for_selector("#exText"); allx = json.loads(page.input_value("#exText")); page.click("#exClose")
    check("19. Xuất tất cả = toàn bộ thư viện (4 mục)", allx["count"] == 4, str(allx["count"]))
    lean = page.evaluate("()=>__xta.state.componentLibrary.items.find(x=>x.name==='Lean Prose').id")
    page.click("[data-cmp-tab=items]"); page.click(f'[data-open="{lean}"]'); page.wait_for_selector("#dtExport"); page.click("#dtExport"); page.wait_for_selector("#exText")
    one = json.loads(page.input_value("#exText")); page.click("#exClose")
    check("20. Xuất từng Component từ trang chi tiết", one["count"] == 1 and one["items"][0]["name"] == "Lean Prose")
    # nhập lại file vừa xuất (vòng khứ hồi) qua tab Dán nhiều mục
    page.evaluate("()=>{const L=__xta.state.componentLibrary; L.items.length=0;}")
    page.click("[data-cmp-tab=paste]"); page.fill("#psText", json.dumps(allx)); page.click("#psParse"); page.wait_for_selector("#psLib"); page.click("#psLib"); page.wait_for_timeout(300)
    back = items()
    check("21. Nhập lại file JSON vừa xuất (khứ hồi) qua tab Dán nhiều mục: đủ 4 mục, bản gốc nguyên", len(back) == 4 and all(x["originalContent"] for x in back) and [x for x in back if x["name"] == "Lean Prose"][0]["originalContent"] == EN, str(len(back)))
    # --- Đề xuất theo từ khoá
    page.evaluate("()=>{const L=__xta.state.componentLibrary; L.items.length=0; __xta.state.storyName=''; __xta.state.genre=''; __xta.state.mainPlot='';}")
    page.click("[data-cmp-tab=suggest]"); page.wait_for_timeout(150)
    page.uncheck("#sgCtx"); page.fill("#sgKw", ""); page.click("#sgGo"); page.wait_for_timeout(200)
    check("22. Không từ khoá và không tham khảo truyện → nhắc nhập, KHÔNG gọi AI", "nhập từ khoá" in page.inner_text("#cmpBody") and mode["sug_calls"] == 0)
    page.fill("#sgKw", "học sinh 15 tuổi, tình dục"); page.click("#sgGo"); page.wait_for_timeout(200)
    check("23. Từ khoá gắn trẻ vị thành niên với tình dục bị chặn, KHÔNG gọi AI", "không hỗ trợ" in page.inner_text("#cmpBody") and mode["sug_calls"] == 0)
    page.fill("#sgKw", "nhịp chậm, đối thoại bóng gió, cảnh đêm"); page.fill("#sgCount", "5"); page.click("#sgGo"); page.wait_for_selector("[data-sg]", timeout=8000)
    check("24. Có từ khoá → AI soạn 3 đề xuất, hiện đủ nội dung để đọc, CHƯA thêm vào thư viện", page.locator("[data-sg]").count() == 3 and mode["sug_calls"] == 1 and len(items()) == 0 and "Kéo dài khoảnh khắc" in page.inner_text("#cmpBody"))
    ov = page.evaluate("()=>{const b=document.querySelector('.modal-box');return {sw:b.scrollWidth,cw:b.clientWidth}}")
    check("25. Tab đề xuất không tràn ngang", ov["sw"] <= ov["cw"] + 1, str(ov))
    page.uncheck('[data-sg="2"]'); page.click("#sgAdd"); page.wait_for_timeout(300)
    it = items()
    check("26. Thêm 2 mục đã chọn: nguồn ai_suggested, gốc tiếng Việt, PENDING, TẮT", len(it) == 2 and all(x["source"] == "ai_suggested" and x["originalLanguage"] == "vi" and x["validationStatus"] == "PENDING" and x["enabled"] is False for x in it))
    page.click(f'[data-open="{it[0]["id"]}"]'); page.wait_for_selector("#dtEnable")
    page.click("#dtEnable"); page.wait_for_timeout(150)
    check("27. Chưa duyệt thì KHÔNG bật được; trang chi tiết không có nút dịch AI", items()[0]["enabled"] is False and page.locator("#dtRetr").count() == 0 and "do AI soạn" in page.inner_text("#cmpBody"))
    page.click("#dtApprove"); page.wait_for_timeout(200); page.click("#dtEnable"); page.wait_for_timeout(200)
    check("28. Bạn duyệt rồi mới bật được", items()[0]["validationStatus"] == "APPROVED" and items()[0]["enabled"] is True)
    # đề xuất khi AI lỗi: không mất gì, báo rõ
    mode["fail402"] = True; page.click("[data-cmp-tab=suggest]"); page.wait_for_timeout(100); page.fill("#sgKw", "văn phong lạnh"); page.click("#sgGo"); page.wait_for_timeout(1200)
    check("29. Đề xuất khi AI hết credit → báo rõ, thư viện không đổi", "HẾT CREDIT" in page.inner_text("#cmpBody") and len(items()) == 2)
    mode["fail402"] = False
    check("30. Không lỗi JS", not errs, "; ".join(errs)[:200])
    b.close()
print(f"\n{sum(results)}/{len(results)} PASS")
raise SystemExit(0 if all(results) else 1)
