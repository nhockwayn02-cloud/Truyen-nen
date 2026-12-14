/* V14.9.1 — Thư viện Components + RedQuill Importer (client). Dùng các hàm thuần trong SHARED-CORE qua cầu __XTA__.core.
   Component chỉ là CHỈ THỊ hỗ trợ; module này không bao giờ ghi vào Canon/Memory/World Bible. Thư viện nằm ở state.componentLibrary (toàn cục, không chứa API key). */
(function () {
  "use strict";
  const X = window.__XTA__; if (!X || !X.core || !X.core.componentLibraryEnsure) { console.warn("[components] thiếu cầu __XTA__ — bỏ qua"); return; }
  const { state, persist, escapeHtml, setStatus, callAI, showConfirm, getAppPasscode } = X, K = X.core, esc = s => escapeHtml(String(s == null ? "" : s));
  const TYPE_VI = { character: "Nhân vật", setting: "Bối cảnh", theme: "Chủ đề", act: "Hành động", trait: "Đặc điểm", style: "Văn phong", rule: "Quy tắc", bundle: "Gói" };
  const VAL_VI = { PENDING: "⏳ chưa kiểm tra", PASSED: "✅ đạt kiểm tra", APPROVED: "✅ bạn đã duyệt", NEEDS_REVIEW: "⚠ cần kiểm tra", BLOCKED: "⛔ bị chặn an toàn" };
  const lib = () => K.componentLibraryEnsure(state);
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  let ui = null;   // {box, tab, detailId, ...}

  /* ===== V14.9.1: lỗi AI dễ hiểu + xuất file chắc chắn trên iPhone (tải / chia sẻ / sao chép / xem văn bản) ===== */
  function aiErr(e) {
    const m = String(e && e.message || e || ""), st = e && e.status;
    if (st === 402 || /\b402\b|insufficient|credit|payment/i.test(m)) return "AI báo HẾT CREDIT/chưa thanh toán (402). Nhập vẫn lưu được bằng nút “Lưu ngay, dịch sau”.";
    if (st === 429 || /\b429\b|rate.?limit/i.test(m)) return "AI đang giới hạn tốc độ (429) — đợi một lúc rồi thử lại.";
    if (st === 401 || st === 403 || /api key|unauthor/i.test(m)) return "API key/quyền truy cập model có vấn đề (" + (st || "401/403") + ") — kiểm tra mục API.";
    if (/Chưa (?:có API key|cấu hình endpoint|nhập model)/.test(m)) return m;
    return "Lỗi AI: " + m.slice(0, 160);
  }
  const fatalAi = e => { const st = e && e.status; return st === 401 || st === 402 || st === 403 || st === 429 || /Chưa (?:có API key|cấu hình endpoint|nhập model)/.test(String(e && e.message)); };
  function downloadFile(name, text, mime) {
    try { const url = URL.createObjectURL(new Blob([text], { type: mime })), a = document.createElement("a"); a.href = url; a.download = name; a.style.display = "none"; document.body.appendChild(a); a.click(); setTimeout(() => { a.remove(); URL.revokeObjectURL(url); }, 4000); return true; } catch (_) { return false; }
  }
  async function shareFile(name, text, mime) {
    try {
      const f = typeof File === "function" ? new File([text], name, { type: mime }) : null;
      if (f && navigator.canShare && navigator.canShare({ files: [f] })) { await navigator.share({ files: [f], title: name }); return true; }
      if (navigator.share) { await navigator.share({ title: name, text }); return true; }
    } catch (e) { if (e && e.name === "AbortError") return true; }
    return false;
  }
  async function copyText(text, ta) {
    try { await navigator.clipboard.writeText(text); return true; } catch (_) {}
    try { ta.focus(); ta.select(); ta.setSelectionRange(0, text.length); return !!document.execCommand("copy"); } catch (_) { return false; }
  }
  /* Hộp xuất: chọn định dạng, xem nội dung, tải/chia sẻ/sao chép. items = các Component cần xuất. */
  function exportPanel(items, label) {
    if (!items.length) return setStatus("⚠ Không có Component nào để xuất.", false);
    const ov = document.createElement("div"); ov.className = "modal-overlay"; ov.style.zIndex = "10050"; ov.setAttribute("data-cmp-export", "1");
    const bx = document.createElement("div"); bx.className = "modal-box"; bx.style.maxWidth = "640px"; bx.style.width = "100%"; ov.appendChild(bx); document.body.appendChild(ov);
    const L = lib(), stamp = new Date().toISOString().slice(0, 10);
    const FORMATS = { json: { name: "JSON (nhập lại được vào app)", ext: "json", mime: "application/json", make: () => JSON.stringify(items.length === L.items.length ? K.componentLibraryExport(L) : K.componentExportSubset(L, items.map(c => c.id)), null, 1) },
      md: { name: "Markdown song ngữ (đọc/in)", ext: "md", mime: "text/markdown", make: () => K.componentsToMarkdown(items, { mode: "both" }) },
      vi: { name: "Chỉ bản tiếng Việt (dán vào nơi khác)", ext: "txt", mime: "text/plain", make: () => K.componentsToMarkdown(items, { mode: "vi" }) } };
    let fmt = "json";
    bx.innerHTML = '<button type="button" class="modal-close" id="exClose" aria-label="Đóng">×</button><h3 class="modal-title">⬇ Xuất ' + items.length + " Component" + (label ? " — " + esc(label) : "") + '</h3>'
      + '<div class="field"><label>Định dạng</label><select id="exFmt">' + Object.keys(FORMATS).map(k => '<option value="' + k + '">' + FORMATS[k].name + "</option>").join("") + "</select></div>"
      + '<div style="display:flex;gap:6px;flex-wrap:wrap;margin:6px 0;"><button class="btn btn-purple btn-sm" id="exDl">⬇ Tải file</button><button class="btn btn-ghost btn-sm" id="exShare">📤 Chia sẻ / Lưu vào Tệp</button><button class="btn btn-ghost btn-sm" id="exCopy">📋 Sao chép</button></div>'
      + '<div id="exMsg" class="hint"></div><textarea id="exText" readonly rows="12" style="width:100%;font-size:11.5px;"></textarea>'
      + '<div class="hint">File không chứa API key. Nếu nút tải không chạy trên iPhone, dùng “Chia sẻ / Lưu vào Tệp” hoặc “Sao chép”, hoặc chạm vào khung văn bản để chọn tất cả.</div>';
    const $e = q => bx.querySelector(q), msg = t => { $e("#exMsg").textContent = t; };
    const refresh = () => { try { $e("#exText").value = FORMATS[fmt].make(); } catch (e) { $e("#exText").value = ""; msg("⚠ Không tạo được nội dung: " + (e && e.message)); } };
    const fname = () => "xuong-truyen-components-" + stamp + "." + FORMATS[fmt].ext;
    refresh();
    $e("#exFmt").onchange = e => { fmt = e.target.value; refresh(); msg(""); };
    $e("#exClose").onclick = () => ov.remove(); ov.onclick = e => { if (e.target === ov) ov.remove(); };
    $e("#exText").onclick = e => { e.target.select(); };
    $e("#exDl").onclick = () => msg(downloadFile(fname(), $e("#exText").value, FORMATS[fmt].mime) ? "✓ Đã gửi lệnh tải “" + fname() + "”. Nếu không thấy file, dùng Chia sẻ hoặc Sao chép." : "⚠ Trình duyệt chặn tải file — dùng Chia sẻ hoặc Sao chép.");
    $e("#exShare").onclick = async () => msg((await shareFile(fname(), $e("#exText").value, FORMATS[fmt].mime)) ? "✓ Đã mở bảng chia sẻ." : "⚠ Thiết bị không hỗ trợ chia sẻ — dùng Tải file hoặc Sao chép.");
    $e("#exCopy").onclick = async () => msg((await copyText($e("#exText").value, $e("#exText"))) ? "✓ Đã sao chép " + $e("#exText").value.length + " ký tự." : "⚠ Không sao chép tự động được — chạm vào khung văn bản, chọn tất cả rồi sao chép.");
    return ov;
  }
  /* Thêm một Component đã chuẩn hoá vào thư viện, xử lý trùng/ghi đè bằng xác nhận. Trả về kết quả của componentLibraryAdd (hoặc null nếu người dùng hủy). */
  async function commitComponent(c, via) {
    const L = lib(); let r = K.componentLibraryAdd(L, c, { via });
    if (r.action === "duplicate") { if (!await showConfirm("Component này đã có trong thư viện (“" + r.existing.name + "”). Thay bằng bản mới? (Giữ nguyên nếu bạn bấm Hủy)")) { setStatus("Đã giữ bản cũ.", false); return null; } r = K.componentLibraryAdd(L, c, { replace: true }); }
    if (r.action === "needs_confirm") { if (!await showConfirm("Bản đang có đã được bạn chỉnh sửa. Ghi đè bằng bản mới?")) return null; r = K.componentLibraryAdd(L, c, { replace: true, confirmOverwriteEdited: true }); }
    return r;
  }

  /* ===== Gọi server lấy trang công khai ===== */
  async function rqFetch(payload) {
    const headers = { "Content-Type": "application/json" }; const pc = getAppPasscode && getAppPasscode(); if (pc) headers["X-App-Passcode"] = pc;
    let res; try { res = await fetch("/.netlify/functions/redquill-fetch", { method: "POST", headers, body: JSON.stringify(payload) }); } catch (e) { return { ok: false, error: "Không gọi được server Netlify (mạng/chưa deploy hàm redquill-fetch)." }; }
    let j = null; try { j = await res.json(); } catch (_) {}
    if (res.status === 401) return { ok: false, error: "Sai hoặc thiếu Mã truy cập server (mục 🔒)." };
    return j || { ok: false, error: "Phản hồi không hợp lệ (" + res.status + ")" };
  }

  /* ===== Dịch + kiểm tra (2 lệnh AI riêng) ===== */
  async function translateAndValidate(c, onStep) {
    if (onStep) onStep("Đang dịch…");
    const tr = await callAI(K.buildComponentTranslatePrompt(c), { maxTokens: 3500, temperature: 0.2 });
    const vi = String(tr && tr.text || "").trim(); if (!vi) throw new Error("AI không trả bản dịch");
    c.translatedContent = vi; c.aiTranslation = vi; c.translationStatus = "TRANSLATED"; c.userEdited = false;
    return validateOnly(c, onStep);
  }
  async function validateOnly(c, onStep) {
    if (onStep) onStep("Đang kiểm tra bản dịch (validator riêng)…");
    const det = K.deterministicTranslationChecks(c.originalContent, c.translatedContent); let ai;
    try { const vr = await callAI(K.buildComponentValidatePrompt(c), { maxTokens: 1200, temperature: 0 }); ai = K.parseComponentValidation(vr && vr.text); }
    catch (e) { ai = { ok: false, reason: "Validator AI lỗi: " + (e && e.message) }; }
    const verdict = K.combineTranslationVerdict(det, ai); K.componentApplyVerdict(c, verdict); return verdict;
  }

  /* ===== Giao diện ===== */
  function open() {
    if (ui) return;
    const overlay = document.createElement("div"); overlay.className = "modal-overlay";
    const box = document.createElement("div"); box.className = "modal-box"; box.style.maxWidth = "720px"; box.style.width = "100%";
    overlay.appendChild(box); document.body.appendChild(overlay);
    ui = { overlay, box, tab: "url", detailId: null, draft: null, disc: null, busy: false, sel: new Set(), sug: null };
    overlay.onclick = e => { if (e.target === overlay) close(); };
    draw();
  }
  function close() { if (ui) { ui.overlay.remove(); ui = null; } }
  const tabs = [["url", "Nhập bằng URL / tay"], ["paste", "Dán nhiều mục"], ["suggest", "💡 Đề xuất theo từ khoá"], ["discover", "Discover"], ["items", "Đã nhập"], ["review", "Cần kiểm tra"], ["history", "Lịch sử"], ["settings", "Cài đặt/Sao lưu"]];
  function draw() {
    if (!ui) return; const L = lib(), box = ui.box;
    const nReview = L.items.filter(c => c.validationStatus === "NEEDS_REVIEW" || c.validationStatus === "PENDING").length;
    let h = '<button type="button" class="modal-close" id="cmpClose" aria-label="Đóng">×</button><h3 class="modal-title">📚 Thư viện Components</h3>';
    h += '<div class="hint" style="margin-bottom:6px;">Component chỉ là chỉ thị hỗ trợ — KHÔNG ghi đè Canon/Memory/tuổi/sự kiện. Bản gốc tiếng Anh luôn giữ nguyên.</div>';
    h += '<div style="display:flex;gap:4px;flex-wrap:wrap;margin-bottom:10px;">' + tabs.map(t => '<button class="btn btn-sm ' + (ui.tab === t[0] ? "btn-purple" : "btn-ghost") + '" data-cmp-tab="' + t[0] + '">' + t[1] + (t[0] === "review" && nReview ? " (" + nReview + ")" : "") + (t[0] === "items" ? " (" + L.items.length + ")" : "") + "</button>").join("") + "</div>";
    h += '<div style="margin-bottom:8px;"><button class="btn btn-purple btn-sm" id="cmpExportAll">⬇ Xuất tất cả (' + L.items.length + ')</button></div><div id="cmpBody"></div>'; box.innerHTML = h;
    box.querySelector("#cmpExportAll").onclick = () => exportPanel(lib().items.slice(), "toàn bộ thư viện");
    box.querySelector("#cmpClose").onclick = close;
    box.querySelectorAll("[data-cmp-tab]").forEach(b => b.onclick = () => { ui.tab = b.getAttribute("data-cmp-tab"); ui.detailId = null; draw(); });
    const body = box.querySelector("#cmpBody");
    if (ui.detailId) return drawDetail(body);
    ({ url: drawUrl, paste: drawPaste, suggest: drawSuggest, discover: drawDiscover, items: () => drawList(body, L.items, "Chưa có Component nào."), review: () => drawList(body, L.items.filter(c => c.validationStatus === "NEEDS_REVIEW" || c.validationStatus === "PENDING"), "Không có mục nào cần kiểm tra. 👍"), history: drawHistory, settings: drawSettings })[ui.tab](body);
  }
  const typeOptions = sel => K.COMPONENT_TYPES.map(t => '<option value="' + t + '"' + (sel === t ? " selected" : "") + ">" + TYPE_VI[t] + " (" + t + ")</option>").join("");

  /* --- Tab: Nhập bằng URL / nhập tay --- */
  function drawUrl(body) {
    const d = ui.draft || {};
    body.innerHTML = '<div class="field"><label>URL Component RedQuill (tuỳ chọn)</label><input id="cmpUrl" type="url" placeholder="https://www.redquill.net/..." value="' + esc(d.url || "") + '"/><button class="btn btn-sm btn-purple" id="cmpFetch" style="margin-top:6px;">🔎 Lấy phần công khai</button></div>'
      + '<div id="cmpFetchMsg" class="hint"></div>'
      + '<div class="field"><label>Tên</label><input id="cmpName" value="' + esc(d.name || "") + '"/></div>'
      + '<div class="field"><label>Loại</label><select id="cmpType">' + typeOptions(d.type || "rule") + "</select></div>"
      + '<div class="field"><label>Tags (cách nhau bằng dấu phẩy)</label><input id="cmpTags" value="' + esc((d.tags || []).join(", ")) + '"/></div>'
      + '<div class="field"><label>Tác giả (nếu có)</label><input id="cmpAuthor" value="' + esc(d.author || "") + '"/></div>'
      + '<div class="field"><label>Chỉ thị GỐC tiếng Anh (' + (d.instrFromPage ? "lấy từ trang" : "dán thủ công — app không tự viết phần thiếu") + ')</label><textarea id="cmpInstr" rows="8" placeholder="Dán nguyên văn chỉ thị gốc của Component...">' + esc(d.instructions || "") + "</textarea></div>"
      + '<div class="field"><label>Bản dịch tiếng Việt của bạn (tuỳ chọn — tự dán nếu không muốn dùng AI dịch)</label><textarea id="cmpVi" rows="5" placeholder="Có thể bỏ trống">' + esc(d.vi || "") + "</textarea></div>"
      + '<button class="btn btn-purple" id="cmpTranslate">🌐 Dịch & kiểm tra bằng AI</button> <button class="btn btn-ghost" id="cmpSaveNow">💾 Lưu ngay, dịch sau</button> <button class="btn btn-ghost" id="cmpSaveVi">💾 Lưu với bản dịch của tôi</button> <span id="cmpStep" class="hint"></span><div class="hint">Lưu ngay không cần AI: Component được lưu TẮT, bản gốc giữ nguyên; dịch/duyệt sau ở tab “Cần kiểm tra”.</div><div id="cmpPreview"></div>';
    const readDraft = () => ({ url: body.querySelector("#cmpUrl").value.trim(), name: body.querySelector("#cmpName").value.trim(), type: body.querySelector("#cmpType").value, tags: body.querySelector("#cmpTags").value.split(","), author: body.querySelector("#cmpAuthor").value.trim(), instructions: body.querySelector("#cmpInstr").value, instrFromPage: d.instrFromPage && body.querySelector("#cmpInstr").value === d.instructions, description: d.description || "", version: d.version || "", vi: body.querySelector("#cmpVi").value });
    body.querySelector("#cmpFetch").onclick = async () => {
      const msg = body.querySelector("#cmpFetchMsg"), p = K.parseRedQuillUrl(body.querySelector("#cmpUrl").value);
      if (!p.ok) { msg.textContent = "⚠ " + p.reason; return; }
      msg.textContent = "Đang đọc trang công khai…"; const r = await rqFetch({ url: p.url });
      if (!r.ok) { msg.textContent = "⚠ " + (r.error || "Không đọc được trang") + " Bạn vẫn có thể dán chỉ thị gốc thủ công bên dưới."; ui.draft = Object.assign(readDraft(), { url: p.url }); return; }
      const ex = K.extractRedQuillComponent(r.html, p.url);
      ui.draft = { url: p.url, name: ex.found.name || "", type: ex.found.type || "rule", tags: ex.found.tags || [], author: ex.found.author || "", instructions: ex.found.instructions || "", instrFromPage: !!ex.found.instructions, description: ex.found.description || "", version: ex.found.version || "" };
      drawUrl(body); body.querySelector("#cmpFetchMsg").textContent = (ex.complete ? "✓ " : "⚠ ") + ex.message;
    };
    body.querySelector("#cmpTranslate").onclick = async () => {
      if (ui.busy) return; const dd = readDraft(); ui.draft = dd;
      const p = dd.url ? K.parseRedQuillUrl(dd.url) : { ok: true };
      if (dd.url && !p.ok) return setStatus("⚠ " + p.reason, false);
      if (!dd.name.trim() || !dd.instructions.trim()) return setStatus("⚠ Cần Tên và chỉ thị gốc (không nhập dữ liệu thiếu).", false);
      const c = K.normalizeComponent({ name: dd.name, type: dd.type, source: dd.url ? "redquill" : "manual", sourceId: p.sourceId || "", sourceUrl: p.url || "", author: dd.author, description: dd.description, originalContent: dd.instructions, tags: dd.tags, version: 1,
        attribution: dd.author ? "Tác giả: " + dd.author + (p.url ? " — " + p.url : "") : (p.url || "") });
      ui.busy = true; const stepEl = body.querySelector("#cmpStep");
      try { const v = await translateAndValidate(c, t => { stepEl.textContent = t; }); ui.preview = { c, v, instrFromPage: !!dd.instrFromPage }; stepEl.textContent = ""; drawPreview(body); }
      catch (e) { stepEl.textContent = "⚠ " + aiErr(e) + " (nội dung bạn nhập vẫn còn nguyên)"; } finally { ui.busy = false; }
    };
    const draftToComponent = (dd, withVi) => {
      const p = dd.url ? K.parseRedQuillUrl(dd.url) : { ok: true };
      if (dd.url && !p.ok) return { err: p.reason };
      if (!dd.name.trim() || !dd.instructions.trim()) return { err: "Cần Tên và chỉ thị gốc (không nhập dữ liệu thiếu)." };
      if (withVi && !String(dd.vi || "").trim()) return { err: "Chưa có bản dịch tiếng Việt của bạn để lưu." };
      const c = K.normalizeComponent({ name: dd.name, type: dd.type, source: dd.url ? "redquill" : "manual", sourceId: p.sourceId || "", sourceUrl: p.url || "", author: dd.author, description: dd.description, originalContent: dd.instructions, tags: dd.tags, version: 1,
        attribution: dd.author ? "Tác giả: " + dd.author + (p.url ? " — " + p.url : "") : (p.url || ""),
        translatedContent: withVi ? dd.vi : "", aiTranslation: "", translationStatus: withVi ? "EDITED" : "NONE", userEdited: !!withVi, validationStatus: "PENDING" });
      if (withVi) { const det = K.deterministicTranslationChecks(c.originalContent, c.translatedContent).map(i => i.note); c.validationNote = (det.length ? "Kiểm tra tự động: " + det.join("; ") + ". " : "Kiểm tra tự động không thấy lỗi. ") + "Chưa qua validator AI — hãy đọc và bấm “Tôi đã đọc & duyệt”."; }
      else c.validationNote = "Chưa dịch — dịch bằng AI hoặc tự dán bản dịch rồi duyệt trước khi bật.";
      return { c };
    };
    const saveDirect = async withVi => {
      if (ui.busy) return setStatus("⏳ Đang xử lý việc trước (dịch/kiểm tra) — đợi vài giây rồi bấm lại.", false); const dd = readDraft(); ui.draft = dd; const r0 = draftToComponent(dd, withVi); if (r0.err) return setStatus("⚠ " + r0.err, false);
      ui.busy = true; try {
        const r = await commitComponent(r0.c, r0.c.source === "redquill" ? "url" : "manual"); if (!r) return;
        if (r.action === "rejected") return setStatus("⚠ " + r.reason, false);
        persist(); ui.preview = null; ui.draft = null; ui.tab = "review"; setStatus("✓ Đã lưu “" + r0.c.name + "” (" + (withVi ? "kèm bản dịch của bạn" : "chưa dịch") + ", đang TẮT). Xem ở tab “Cần kiểm tra”.", false); draw();
      } finally { ui.busy = false; }
    };
    body.querySelector("#cmpSaveNow").onclick = () => saveDirect(false); body.querySelector("#cmpSaveVi").onclick = () => saveDirect(true);
    if (ui.preview) drawPreview(body);
  }
  function drawPreview(body) {
    const { c, v } = ui.preview, box = body.querySelector("#cmpPreview"), scan = K.componentSafetyScan(c.originalContent);
    box.innerHTML = '<hr><h4>Xem trước — chưa nhập</h4><div class="hint">' + VAL_VI[c.validationStatus] + (c.translationScore != null ? " · AI chấm " + c.translationScore + "/100 (chỉ để tham khảo)" : "") + "<br>" + esc(v.note) + "</div>"
      + (scan.flags.length ? '<div class="hint" style="color:#e6b34a">⚠ ' + esc(scan.flags.map(f => f.note).join("; ")) + "</div>" : "")
      + '<div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-top:6px;"><div><b>EN (gốc)</b><pre style="white-space:pre-wrap;font-size:11.5px;max-height:240px;overflow:auto;">' + esc(c.originalContent) + '</pre></div><div><b>VI</b><pre style="white-space:pre-wrap;font-size:11.5px;max-height:240px;overflow:auto;">' + esc(c.translatedContent) + "</pre></div></div>"
      + '<button class="btn btn-purple" id="cmpConfirm">✅ Nhập vào thư viện (tắt mặc định)</button> <button class="btn btn-ghost" id="cmpDiscard">Bỏ</button>';
    box.querySelector("#cmpDiscard").onclick = () => { ui.preview = null; box.innerHTML = ""; };
    box.querySelector("#cmpConfirm").onclick = async () => {
      const r = await commitComponent(c, c.source === "redquill" ? "url" : "manual"); if (!r) return;
      if (r.action === "rejected") return setStatus("⚠ " + r.reason, false);
      persist(); ui.preview = null; ui.draft = null; ui.tab = c.validationStatus === "PASSED" ? "items" : "review"; setStatus("✓ Đã nhập “" + c.name + "” (" + VAL_VI[c.validationStatus] + "). Component mới luôn TẮT cho tới khi bạn bật.", false); draw();
    };
  }

  /* --- Tab: Discover + hàng chờ nhập (tiếp tục được) --- */
  function drawDiscover(body) {
    const L = lib(), q = L.queue, d = ui.disc || (ui.disc = { items: [], search: "", type: "", tag: "", sel: new Set(), loaded: false, msg: "" });
    const shown = d.items.filter(i => (!d.search || i.name.toLowerCase().includes(d.search.toLowerCase())) && (!d.type || i.type === d.type) && (!d.tag || (i.tags || []).some(t => t.toLowerCase().includes(d.tag.toLowerCase()))));
    const st = { done: q.filter(x => x.status === "DONE").length, fail: q.filter(x => x.status === "FAILED").length, need: q.filter(x => x.status === "NEEDS_SOURCE").length, pend: q.filter(x => x.status === "PENDING").length };
    body.innerHTML = '<div class="hint">RedQuill không có API công khai. App chỉ đọc trang Discover công khai; nếu trang không công khai chỉ thị gốc, mục đó sẽ ở trạng thái “Cần nguồn” và bạn dán chỉ thị thủ công. Không vượt đăng nhập/xác nhận tuổi/giới hạn truy cập.</div>'
      + '<button class="btn btn-sm btn-purple" id="dcLoad">🔄 Tải danh sách Discover</button> <span class="hint">' + esc(d.msg) + "</span>"
      + (d.loaded ? '<div style="display:flex;gap:4px;flex-wrap:wrap;margin:8px 0;"><input id="dcQ" placeholder="Tìm theo tên" value="' + esc(d.search) + '" style="flex:2;min-width:120px"/><select id="dcType"><option value="">Mọi loại</option>' + typeOptions(d.type) + '</select><input id="dcTag" placeholder="Tag" value="' + esc(d.tag) + '" style="flex:1;min-width:80px"/></div>' : "")
      + shown.slice(0, 200).map((i, n) => '<label class="char-card" style="display:flex;gap:8px;align-items:flex-start;"><input type="checkbox" data-dc="' + n + '" ' + (d.sel.has(i.sourceId || i.name) ? "checked" : "") + '/><span><b>' + esc(i.name) + "</b> · " + esc(TYPE_VI[i.type] || i.type || "?") + (i.author ? " · " + esc(i.author) : "") + (i.usage ? " · " + esc(i.usage) + " lượt" : "") + (i.description ? '<div class="hint">' + esc(i.description) + "</div>" : "") + '<div class="hint">' + (i.url ? "Có link" : "Chưa có link công khai tới Component") + "</div></span></label>").join("")
      + (d.loaded ? '<button class="btn btn-purple btn-sm" id="dcQueue" style="margin-top:6px;">➕ Thêm mục đã chọn vào hàng chờ (' + d.sel.size + ")</button>" : "")
      + '<hr><h4>Hàng chờ nhập</h4><div class="hint">Thành công ' + st.done + " · Lỗi " + st.fail + " · Cần nguồn " + st.need + " · Chờ " + st.pend + "</div>"
      + q.slice(-60).map(x => '<div class="char-card"><b>' + esc(x.name) + "</b> · " + esc(x.status) + (x.error ? '<div class="hint">' + esc(x.error) + "</div>" : "") + (x.status === "NEEDS_SOURCE" ? ' <button class="btn btn-ghost btn-sm" data-qmanual="' + esc(x.id) + '">✍ Nhập tay</button>' : "") + "</div>").join("")
      + '<div style="margin-top:6px;"><button class="btn btn-purple btn-sm" id="dcRun">▶ Chạy / Tiếp tục hàng chờ</button> <button class="btn btn-ghost btn-sm" id="dcClear">Xóa mục đã xong</button> <span id="dcProg" class="hint"></span></div>';
    body.querySelector("#dcLoad").onclick = async () => { d.msg = "Đang tải…"; drawDiscover(body); const r = await rqFetch({ kind: "discover" }); if (!r.ok) { d.msg = "⚠ " + r.error; d.loaded = false; return drawDiscover(body); } d.items = K.extractRedQuillDiscover(r.html); d.loaded = true; d.msg = d.items.length ? "Đọc được " + d.items.length + " mục." : "Trang không có dữ liệu danh sách đọc được (có thể do render bằng JavaScript hoặc cổng tuổi). Hãy dùng tab Nhập bằng URL / nhập tay."; drawDiscover(body); };
    const q1 = body.querySelector("#dcQ"); if (q1) { q1.onchange = () => { d.search = q1.value; drawDiscover(body); }; body.querySelector("#dcType").onchange = e => { d.type = e.target.value; drawDiscover(body); }; body.querySelector("#dcTag").onchange = e => { d.tag = e.target.value; drawDiscover(body); }; }
    body.querySelectorAll("[data-dc]").forEach(cb => cb.onchange = () => { const it = shown[Number(cb.getAttribute("data-dc"))]; const k = it.sourceId || it.name; cb.checked ? d.sel.add(k) : d.sel.delete(k); });
    const qb = body.querySelector("#dcQueue"); if (qb) qb.onclick = () => { let n = 0; d.items.forEach(i => { const k = i.sourceId || i.name; if (!d.sel.has(k)) return; if (q.some(x => x.key === k)) return; q.push({ id: "q_" + Date.now().toString(36) + n++, key: k, name: i.name, type: i.type, author: i.author, tags: i.tags, url: i.url, status: i.url ? "PENDING" : "NEEDS_SOURCE", error: i.url ? "" : "Discover không công khai link/nội dung — cần nhập tay", attempts: 0 }); }); d.sel.clear(); persist(); drawDiscover(body); };
    body.querySelectorAll("[data-qmanual]").forEach(b => b.onclick = () => { const x = q.find(y => y.id === b.getAttribute("data-qmanual")); ui.draft = { url: x.url || "", name: x.name, type: x.type || "rule", tags: x.tags || [], author: x.author || "", instructions: "" }; ui.tab = "url"; draw(); });
    body.querySelector("#dcClear").onclick = () => { L.queue = L.queue.filter(x => x.status !== "DONE"); persist(); drawDiscover(body); };
    body.querySelector("#dcRun").onclick = async () => {
      if (ui.busy) return; ui.busy = true; const prog = body.querySelector("#dcProg");
      try {
        const st2 = await K.componentQueueRun(L, { fetchPage: u => rqFetch({ url: u }), translate: c => translateAndValidate(c), sleep, persist, onProgress: (i, n, x) => { prog.textContent = "(" + i + "/" + n + ") " + x.name; } });
        setStatus("Hàng chờ: thành công " + st2.done + ", trùng " + st2.skipped + ", cần nguồn " + st2.needSource + ", lỗi " + st2.failed + (st2.stoppedByRateLimit ? " — RedQuill giới hạn tốc độ, đã dừng; bấm Tiếp tục sau." : ""), false);
      } finally { ui.busy = false; if (ui) drawDiscover(body); }
    };
  }

  /* --- Tab: Dán nhiều mục (văn bản / JSON / chọn file) — không cần AI, không cần RedQuill --- */
  function drawPaste(body) {
    const pz = ui.paste || (ui.paste = { text: "", parsed: null });
    body.innerHTML = '<div class="hint">Dán nhiều Component một lần. Các mục cách nhau bằng dòng <code>---</code>. Mỗi mục: dòng đầu là TÊN, (tuỳ chọn) các dòng <code>Loại:</code> <code>Tags:</code> <code>Tác giả:</code>, phần còn lại là chỉ thị gốc. Cũng dán được JSON (mảng, hoặc file xuất từ app này). Nhập xong các mục ở trạng thái TẮT, chưa dịch — dịch/duyệt sau.</div>'
      + '<div class="field"><label>Loại mặc định (khi mục không ghi Loại)</label><select id="psType">' + typeOptions(pz.type || "rule") + '</select></div>'
      + '<div class="field"><label>Nội dung dán</label><textarea id="psText" rows="12" placeholder="# Tên Component 1\nLoại: style\nTags: nhịp văn, câu ngắn\nChỉ thị gốc...\n---\n# Tên Component 2\n...">' + esc(pz.text) + '</textarea><label class="btn btn-ghost btn-sm" style="display:inline-block;margin-top:4px;">📂 Chọn file .txt/.md/.json<input type="file" id="psFile" accept=".txt,.md,.json,text/plain,application/json" style="display:none"/></label></div>'
      + '<button class="btn btn-purple" id="psParse">🔎 Phân tích</button><div id="psOut"></div>';
    const $p = q => body.querySelector(q);
    $p("#psFile").onchange = async e => { const f = e.target.files[0]; if (f) { pz.text = await f.text(); drawPaste(body); } };
    const out = $p("#psOut");
    const showParsed = () => {
      const r = pz.parsed; if (!r) return;
      if (r.kind === "library") { out.innerHTML = '<hr><div class="hint">Đây là file thư viện của Xưởng Truyện: ' + r.data.items.length + ' mục.</div><button class="btn btn-purple" id="psLib">✅ Nhập file thư viện</button>'; $p("#psLib").onclick = () => { const rep = K.componentLibraryImportJson(lib(), r.data); persist(); pz.parsed = null; ui.tab = "items"; setStatus("Nhập thư viện: +" + rep.added + " mới, " + rep.duplicate + " trùng bỏ qua, " + rep.needsConfirm.length + " cần xác nhận, " + rep.tampered + " hash gốc lệch (đã tính lại).", false); draw(); }; return; }
      out.innerHTML = '<hr><b>Đọc được ' + r.items.length + " mục</b>" + (r.errors.length ? '<div class="hint" style="color:#e6b34a">⚠ ' + r.errors.length + " mục lỗi (không nhập): " + esc(r.errors.slice(0, 8).map(x => "#" + x.index + (x.name ? " " + x.name : "") + ": " + x.reason).join("; ")) + "</div>" : "")
        + r.items.slice(0, 40).map(x => '<div class="hint">• ' + esc(x.name) + " · " + esc(TYPE_VI[x.type] || x.type) + (x.tags.length ? " · " + esc(x.tags.join(", ")) : "") + "</div>").join("")
        + (r.items.length ? '<button class="btn btn-purple" id="psGo">✅ Nhập ' + r.items.length + " mục (tắt, chưa dịch)</button>" : "");
      const go = $p("#psGo"); if (go) go.onclick = async () => {
        if (ui.busy) return setStatus("⏳ Đang xử lý việc trước (dịch/kiểm tra) — đợi vài giây rồi bấm lại.", false); ui.busy = true; let add = 0, dup = 0, rej = 0;
        try {
          for (const x of r.items) {
            const withVi = !!x.translated, c = K.normalizeComponent({ name: x.name, type: x.type, source: "manual", author: x.author, originalContent: x.instructions, tags: x.tags, translatedContent: x.translated || "", aiTranslation: "", translationStatus: withVi ? "EDITED" : "NONE", userEdited: withVi, validationStatus: "PENDING", attribution: x.author ? "Tác giả: " + x.author : "", validationNote: withVi ? "Bản dịch do bạn cung cấp — hãy đọc và duyệt." : "Chưa dịch — dịch bằng AI hoặc tự dán bản dịch rồi duyệt trước khi bật." });
            const a = K.componentLibraryAdd(lib(), c, { via: "paste" }); if (a.action === "added") add++; else if (a.action === "duplicate") dup++; else rej++;
          }
        } finally { ui.busy = false; }
        persist(); pz.parsed = null; pz.text = ""; ui.tab = "review"; setStatus("Dán nhiều mục: +" + add + " mới, " + dup + " trùng bỏ qua, " + rej + " bị từ chối. Xem tab “Cần kiểm tra”.", false); draw();
      };
    };
    $p("#psParse").onclick = () => { pz.text = $p("#psText").value; pz.type = $p("#psType").value; pz.parsed = K.parseComponentBulkText(pz.text, { defaultType: pz.type }); if (!pz.parsed.items.length && pz.parsed.kind !== "library" && pz.parsed.errors.length && !pz.text.trim()) { out.innerHTML = '<div class="hint">⚠ ' + esc(pz.parsed.errors[0].reason) + "</div>"; return; } showParsed(); };
    showParsed();
  }

  /* --- Tab: Đề xuất theo từ khoá — AI SOẠN MỚI chỉ thị (tiếng Việt), không lấy từ RedQuill; luôn TẮT + chờ bạn duyệt --- */
  function drawSuggest(body) {
    const sg = ui.sug || (ui.sug = { kw: "", type: "", count: 5, adult: !!state.mature, ctx: true, items: [], sel: new Set(), msg: "", rejected: 0 });
    body.innerHTML = '<div class="hint">Nhập một hoặc vài từ khoá (ví dụ: <i>nhịp chậm, căng thẳng cảm xúc, đối thoại bóng gió</i>). AI sẽ SOẠN MỚI các Component theo hướng đó — nội dung do AI viết, không sao chép RedQuill hay nguồn nào. Để trống từ khoá để AI đề xuất theo thể loại/cốt truyện hiện tại.</div>'
      + '<div class="field"><label>Từ khoá / hướng mong muốn</label><textarea id="sgKw" rows="2" placeholder="vd: văn phong gợi cảm tiết chế, đối thoại ngắn, nhịp chậm">' + esc(sg.kw) + "</textarea></div>"
      + '<div class="field"><label>Loại Component</label><select id="sgType"><option value="">Đa dạng các loại</option>' + typeOptions(sg.type) + '</select></div>'
      + '<div class="field"><label>Số lượng (1–10)</label><input id="sgCount" type="number" min="1" max="10" value="' + esc(sg.count) + '"/></div>'
      + '<div class="field"><label><input type="checkbox" id="sgAdult"' + (sg.adult ? " checked" : "") + '/> Cho cảnh 18+ (chỉ nhân vật trưởng thành, đồng thuận)</label><label><input type="checkbox" id="sgCtx"' + (sg.ctx ? " checked" : "") + '/> Tham khảo thể loại/cốt truyện hiện tại</label></div>'
      + '<button class="btn btn-purple" id="sgGo">💡 Đề xuất</button> <span class="hint" id="sgMsg">' + esc(sg.msg) + "</span>"
      + (sg.items.length ? '<hr><b>' + sg.items.length + ' đề xuất</b>' + (sg.rejected ? ' <span class="hint">(' + sg.rejected + " mục bị loại: trùng/thiếu/an toàn)</span>" : "")
        + sg.items.map((x, n) => '<label class="char-card" style="display:flex;gap:8px;align-items:flex-start;"><input type="checkbox" data-sg="' + n + '"' + (sg.sel.has(n) ? " checked" : "") + '/><span><b>' + esc(x.name) + "</b> · " + esc(TYPE_VI[x.type] || x.type) + (x.tags.length ? " · " + esc(x.tags.join(", ")) : "") + (x.needsReview ? ' <span style="color:#e6b34a">⚠ cần xem kỹ</span>' : "") + '<div class="hint" style="white-space:pre-wrap">' + esc(x.content) + "</div></span></label>").join("")
        + '<button class="btn btn-purple" id="sgAdd">➕ Thêm mục đã chọn vào thư viện (tắt, cần duyệt)</button> <button class="btn btn-ghost" id="sgMore">🔁 Đề xuất thêm</button>' : "");
    const $s = q => body.querySelector(q);
    const read = () => { sg.kw = $s("#sgKw").value; sg.type = $s("#sgType").value; sg.count = Math.max(1, Math.min(10, parseInt($s("#sgCount").value, 10) || 5)); sg.adult = $s("#sgAdult").checked; sg.ctx = $s("#sgCtx").checked; };
    const run = async append => {
      if (ui.busy) return setStatus("⏳ Đang xử lý việc trước — đợi vài giây rồi bấm lại.", false); read();
      const ctxTxt = sg.ctx ? [state.storyName ? "Tên truyện: " + state.storyName : "", state.genre ? "Thể loại: " + state.genre : "", state.mainPlot ? "Cốt truyện: " + String(state.mainPlot).slice(0, 400) : ""].filter(Boolean).join(". ") : "";
      let kw = sg.kw.trim(); if (!kw) { if (!ctxTxt) { sg.msg = "⚠ Hãy nhập từ khoá, hoặc bật “Tham khảo thể loại/cốt truyện” (khi truyện đã có thông tin)."; return drawSuggest(body); } kw = "(không có từ khoá — hãy đề xuất hướng phù hợp thể loại và cốt truyện hiện tại)"; }
      const chk = K.componentSuggestKeywordCheck(kw); if (!chk.ok) { sg.msg = "⚠ " + chk.reason; return drawSuggest(body); }
      ui.busy = true; sg.msg = "Đang nhờ AI soạn…"; $s("#sgMsg").textContent = sg.msg;
      try {
        const names = lib().items.map(c => c.name).concat(append ? sg.items.map(x => x.name) : []);
        const types = sg.type ? [sg.type] : [];
        const r = await callAI(K.buildComponentSuggestPrompt({ keywords: kw, types, count: sg.count, adult: sg.adult, storyContext: ctxTxt, existingNames: names }), { maxTokens: 3800, temperature: 0.8 });
        const pr = K.parseComponentSuggestions(r && r.text, { count: sg.count, types, existingNames: names });
        if (!pr.ok) { sg.msg = "⚠ " + pr.error + " — thử lại hoặc đổi từ khoá."; }
        else { sg.items = (append ? sg.items : []).concat(pr.items); sg.rejected = pr.rejected.length; sg.sel = new Set(sg.items.map((_, i) => i)); sg.msg = "✓ Đã nhận " + pr.items.length + " đề xuất — đọc kỹ rồi chọn mục muốn thêm."; sg.kwUsed = kw; }
      } catch (e) { sg.msg = "⚠ " + aiErr(e); } finally { ui.busy = false; }
      if (ui) drawSuggest(body);
    };
    $s("#sgGo").onclick = () => run(false); const more = $s("#sgMore"); if (more) more.onclick = () => run(true);
    body.querySelectorAll("[data-sg]").forEach(cb => cb.onchange = () => { const n = Number(cb.getAttribute("data-sg")); cb.checked ? sg.sel.add(n) : sg.sel.delete(n); });
    const add = $s("#sgAdd"); if (add) add.onclick = () => {
      let a = 0, dup = 0, rej = 0; const kept = [];
      sg.items.forEach((x, n) => { if (!sg.sel.has(n)) { kept.push(x); return; } const r = K.componentLibraryAdd(lib(), K.componentFromSuggestion(x, sg.kwUsed || sg.kw), { via: "suggest" }); if (r.action === "added") a++; else if (r.action === "duplicate") dup++; else rej++; });
      persist(); sg.items = kept; sg.sel = new Set(kept.map((_, i) => i)); if (a) ui.tab = "review"; setStatus("Đề xuất: đã thêm " + a + " (tắt, chờ bạn duyệt), trùng " + dup + ", từ chối " + rej + ".", false); draw();
    };
  }

  /* --- Danh sách + chi tiết --- */
  function drawList(body, items, emptyMsg) {
    if (!items.length) { body.innerHTML = '<div class="empty-note">' + esc(emptyMsg) + "</div>"; return; }
    const untranslated = items.filter(c => !c.translatedContent && c.originalLanguage !== "vi" && c.validationStatus !== "BLOCKED");
    const nSel = items.filter(c => ui.sel.has(c.id)).length;
    body.innerHTML = '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px;"><button class="btn btn-ghost btn-sm" id="lsAll">☑ Chọn tất cả</button><button class="btn btn-ghost btn-sm" id="lsNone">☐ Bỏ chọn</button><button class="btn btn-purple btn-sm" id="lsExport">⬇ Xuất mục đã chọn (' + nSel + ")</button>"
      + (untranslated.length ? '<button class="btn btn-ghost btn-sm" id="lsTr">🌐 Dịch ' + untranslated.length + " mục chưa dịch</button>" : "") + '</div><div id="lsMsg" class="hint"></div>'
      + items.map(c => '<div class="char-card" data-open="' + esc(c.id) + '"><div class="char-card-top"><label data-stop="1" style="display:flex;gap:6px;align-items:center;"><input type="checkbox" data-sel="' + esc(c.id) + '"' + (ui.sel.has(c.id) ? " checked" : "") + '/><span class="name">' + esc(c.name) + '</span></label><span class="tier-badge tier-supporting">' + esc(TYPE_VI[c.type] || c.type) + "</span></div>"
        + '<div class="hint">' + (c.enabled ? "🟢 đang bật" : "⚪ tắt") + " · " + VAL_VI[c.validationStatus] + " · dịch: " + esc(c.translationStatus) + " · nguồn: " + esc(c.source) + (c.tags.length ? " · " + esc(c.tags.join(", ")) : "") + "</div></div>").join("");
    body.querySelectorAll("[data-stop]").forEach(el => el.onclick = e => e.stopPropagation());
    body.querySelectorAll("[data-sel]").forEach(cb => cb.onchange = () => { const id = cb.getAttribute("data-sel"); cb.checked ? ui.sel.add(id) : ui.sel.delete(id); const b = body.querySelector("#lsExport"); if (b) b.textContent = "⬇ Xuất mục đã chọn (" + items.filter(c => ui.sel.has(c.id)).length + ")"; });
    body.querySelector("#lsAll").onclick = () => { items.forEach(c => ui.sel.add(c.id)); drawList(body, items, emptyMsg); };
    body.querySelector("#lsNone").onclick = () => { items.forEach(c => ui.sel.delete(c.id)); drawList(body, items, emptyMsg); };
    body.querySelector("#lsExport").onclick = () => { const pick = items.filter(c => ui.sel.has(c.id)); if (!pick.length) return setStatus("⚠ Chưa chọn Component nào — tích ô vuông trước tên, hoặc bấm “Chọn tất cả”.", false); exportPanel(pick, "mục đã chọn"); };
    const trb = body.querySelector("#lsTr"); if (trb) trb.onclick = () => translatePending(untranslated, body.querySelector("#lsMsg"), () => draw());
    body.querySelectorAll("[data-open]").forEach(el => el.onclick = () => { ui.detailId = el.getAttribute("data-open"); draw(); });
  }
  /* Dịch lần lượt các mục chưa dịch; dừng ngay khi gặp lỗi chung (hết credit/429/key) để khỏi đốt lượt; lỗi riêng từng mục thì bỏ qua mục đó. */
  async function translatePending(list, msgEl, after) {
    if (ui.busy) return; ui.busy = true; let ok = 0, fail = 0, stop = "";
    try {
      for (let i = 0; i < list.length; i++) {
        const c = list[i]; msgEl.textContent = "Đang dịch (" + (i + 1) + "/" + list.length + "): " + c.name + "…";
        try { await translateAndValidate(c); c.enabled = false; K.componentHistoryPush(lib(), "translate", c, "dịch hàng loạt"); ok++; persist(); }
        catch (e) { fail++; if (fatalAi(e)) { stop = aiErr(e); break; } }
        if (i < list.length - 1) await sleep(600);
      }
    } finally { ui.busy = false; }
    setStatus("Dịch xong " + ok + ", lỗi " + fail + (stop ? " — dừng: " + stop : ""), false); if (after) after();
  }
  function drawDetail(body) {
    const L = lib(), c = L.items.find(x => x.id === ui.detailId); if (!c) { ui.detailId = null; return draw(); }
    const intact = K.componentOriginalIntact(c), viOrig = c.originalLanguage === "vi", pre = 'style="white-space:pre-wrap;font-size:11.5px;max-height:260px;overflow:auto;margin:0;"';
    body.innerHTML = '<button class="btn btn-ghost btn-sm" id="dtBack">← Danh sách</button><h4 style="margin:8px 0 2px;">' + esc(c.name) + "</h4>"
      + '<div class="hint">' + esc(TYPE_VI[c.type] || c.type) + " · " + VAL_VI[c.validationStatus] + (c.translationScore != null ? " · AI chấm " + c.translationScore + "/100 (tham khảo)" : "") + " · v" + c.version + " · " + esc(c.attribution || "không rõ tác giả") + (c.sourceUrl ? " · " + esc(c.sourceUrl) : "") + "<br>Quyền sử dụng: " + esc(c.licenseInfo) + "</div>"
      + (c.validationNote ? '<div class="hint" style="color:#e6b34a">' + esc(c.validationNote) + "</div>" : "") + (intact ? "" : '<div class="hint" style="color:#e66">⚠ Bản gốc không khớp hash — dữ liệu có thể đã bị sửa ngoài app.</div>')
      + '<div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-top:8px;"><div><b>' + (viOrig ? "VI — bản gốc do AI soạn" : "EN — bản gốc") + ' (chỉ đọc)</b><pre ' + pre + ">" + esc(c.originalContent) + '</pre></div><div><b>VI — ' + (viOrig ? "bản dùng khi viết" : "bản dịch") + ' (sửa được)</b><textarea id="dtVi" rows="10" style="width:100%;font-size:11.5px;">' + esc(c.translatedContent) + "</textarea></div></div>"
      + '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px;"><button class="btn btn-purple btn-sm" id="dtSave">💾 Lưu bản dịch đã sửa</button><button class="btn btn-ghost btn-sm" id="dtRestore">↶ Khôi phục bản dịch AI</button>' + (viOrig ? "" : '<button class="btn btn-ghost btn-sm" id="dtRetr">🔁 ' + (c.translatedContent ? "Dịch lại" : "Dịch") + ' bằng AI</button><button class="btn btn-ghost btn-sm" id="dtVal">🔍 Kiểm tra lại</button>') + '<button class="btn btn-ghost btn-sm" id="dtApprove">✅ Tôi đã đọc & duyệt</button><button class="btn btn-ghost btn-sm" id="dtExport">⬇ Xuất Component này</button></div>'
      + '<div class="field" style="margin-top:8px;"><label><input type="checkbox" id="dtEnable"' + (c.enabled ? " checked" : "") + "/> Bật (đưa vào Auto Selector)</label><label><input type=\"checkbox\" id=\"dtPin\"" + (c.pinned ? " checked" : "") + "/> Ghim (luôn đưa vào cảnh phù hợp loại)</label><label><input type=\"checkbox\" id=\"dtOpt\"" + (c.optional ? " checked" : "") + "/> Tùy chọn (ưu tiên thấp nhất)</label></div>"
      + '<div class="field"><label>Tags</label><input id="dtTags" value="' + esc(c.tags.join(", ")) + '"/><label>Trigger tags (cảnh có các tag/từ này thì chọn)</label><input id="dtTrig" value="' + esc(c.triggerTags.join(", ")) + '"/><label>Exclude tags (có các tag/từ này thì KHÔNG chọn)</label><input id="dtExc" value="' + esc(c.excludeTags.join(", ")) + '"/><label>Xung đột với (id hoặc tên, cách nhau dấu phẩy)</label><input id="dtConf" value="' + esc(c.conflictsWith.join(", ")) + '"/><button class="btn btn-ghost btn-sm" id="dtMeta" style="margin-top:4px;">Lưu thẻ</button></div>'
      + '<button class="btn btn-amber btn-sm" id="dtDel">🗑 Xóa Component này</button> <span id="dtStep" class="hint"></span>';
    const $q = s => body.querySelector(s), done = (msg) => { persist(); if (msg) setStatus(msg, false); draw(); };
    $q("#dtBack").onclick = () => { ui.detailId = null; draw(); };
    $q("#dtSave").onclick = () => { K.componentEditTranslation(c, $q("#dtVi").value); L.history && K.componentHistoryPush(L, "edit", c, "sửa bản dịch"); done("✓ Đã lưu bản dịch (bản gốc không đổi). Cần duyệt lại trước khi bật."); };
    $q("#dtExport").onclick = () => exportPanel([c], c.name);
    $q("#dtRestore").onclick = () => { done(K.componentRestoreTranslation(c) ? "↶ Đã khôi phục bản dịch AI." : "Không có bản dịch AI để khôi phục."); };
    const rt = $q("#dtRetr"); if (rt) rt.onclick = async () => { if (ui.busy) return; ui.busy = true; try { if (c.userEdited && c.translatedContent && !await showConfirm("Dịch lại sẽ thay bản bạn đã sửa. Tiếp tục?")) return; await translateAndValidate(c, t => { $q("#dtStep").textContent = t; }); c.enabled = false; K.componentHistoryPush(L, "retranslate", c, ""); done("✓ Đã dịch lại (bản gốc không đổi)."); } catch (e) { $q("#dtStep").textContent = "⚠ " + aiErr(e); } finally { ui.busy = false; } };
    const vb = $q("#dtVal"); if (vb) vb.onclick = async () => { if (ui.busy) return; ui.busy = true; try { await validateOnly(c, t => { $q("#dtStep").textContent = t; }); done("✓ Đã kiểm tra lại."); } catch (e) { $q("#dtStep").textContent = "⚠ " + aiErr(e); } finally { ui.busy = false; } };
    $q("#dtApprove").onclick = () => { const r = K.componentApprove(c); r.ok ? (K.componentHistoryPush(L, "approve", c, "người dùng duyệt"), done("✅ Đã duyệt (trách nhiệm của bạn — AI chấm không phải bảo đảm).")) : setStatus("⚠ " + r.reason, false); };
    $q("#dtEnable").onchange = e => { const r = K.componentSetEnabled(c, e.target.checked); if (!r.ok) { e.target.checked = false; return setStatus("⚠ " + r.reason, false); } done(); };
    $q("#dtPin").onchange = e => { c.pinned = e.target.checked; done(); }; $q("#dtOpt").onchange = e => { c.optional = e.target.checked; done(); };
    $q("#dtMeta").onclick = () => { const l = id => $q(id).value.split(",").map(x => x.trim().toLowerCase()).filter(Boolean); c.tags = l("#dtTags"); c.triggerTags = l("#dtTrig"); c.excludeTags = l("#dtExc"); c.conflictsWith = l("#dtConf"); done("✓ Đã lưu thẻ."); };
    $q("#dtDel").onclick = async () => { if (!await showConfirm("Xóa “" + c.name + "”? Không ảnh hưởng Component khác.")) return; K.componentLibraryRemove(L, c.id); ui.detailId = null; done("🗑 Đã xóa."); };
  }
  function drawHistory(body) { const h = lib().history.slice(-120).reverse(); body.innerHTML = h.length ? h.map(x => '<div class="hint">' + new Date(x.at).toLocaleString() + " · " + esc(x.action) + " · " + esc(x.name) + (x.note ? " · " + esc(x.note) : "") + "</div>").join("") : '<div class="empty-note">Chưa có lịch sử.</div>'; }
  function drawSettings(body) {
    const L = lib(), conf = K.detectComponentConflicts(L.items.filter(K.componentUsable));
    body.innerHTML = '<div class="field"><label><input type="checkbox" id="stAuto"' + (state.componentsAutoSelect !== false ? " checked" : "") + '/> Auto Component Selector (chọn Component phù hợp cho từng cảnh)</label></div>'
      + '<div class="field"><label>Ngân sách token cho Component mỗi cảnh</label><input id="stBudget" type="number" min="200" max="6000" step="100" placeholder="1200" value="' + esc(state.componentTokenBudget || "") + '"/></div>'
      + (conf.length ? '<div class="hint" style="color:#e6b34a">⚠ Có ' + conf.length + " cặp Component đang bật xung đột nhau — Selector sẽ giữ cái ưu tiên cao hơn.</div>" : "")
      + '<button class="btn btn-purple btn-sm" id="stExport">⬇ Xuất thư viện JSON</button> <label class="btn btn-ghost btn-sm" style="display:inline-block">⬆ Nhập JSON<input type="file" id="stImport" accept="application/json,.json" style="display:none"/></label><div id="stMsg" class="hint"></div>'
      + '<div class="hint">File xuất KHÔNG chứa API key. Thư viện lưu nội bộ, dùng được khi RedQuill không truy cập được.</div>';
    body.querySelector("#stAuto").onchange = e => { state.componentsAutoSelect = e.target.checked; persist(); };
    body.querySelector("#stBudget").onchange = e => { const v = parseInt(e.target.value, 10); state.componentTokenBudget = Number.isFinite(v) ? Math.max(200, Math.min(6000, v)) : null; e.target.value = state.componentTokenBudget || ""; persist(); };
    body.querySelector("#stExport").onclick = () => exportPanel(L.items.slice(), "toàn bộ thư viện");
    body.querySelector("#stImport").onchange = async e => { const f = e.target.files[0]; if (!f) return; let j; try { j = JSON.parse(await f.text()); } catch (_) { return (body.querySelector("#stMsg").textContent = "⚠ File JSON không hợp lệ"); } const rep = K.componentLibraryImportJson(L, j); persist(); body.querySelector("#stMsg").textContent = rep.errors.length ? "⚠ " + rep.errors.join("; ") : "Nhập: +" + rep.added + " mới, " + rep.duplicate + " trùng bỏ qua, " + rep.needsConfirm.length + " cần xác nhận, " + rep.tampered + " hash gốc lệch (đã tính lại)."; };
  }

  const btn = document.getElementById("componentLibraryBtn"); if (btn) btn.addEventListener("click", open);
  window.__XTA_COMPONENTS__ = { open, close, translateAndValidate };
})();
