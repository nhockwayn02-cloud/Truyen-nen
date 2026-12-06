/* V14.9.0 — Thư viện Components + RedQuill Importer (client). Dùng các hàm thuần trong SHARED-CORE qua cầu __XTA__.core.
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
    ui = { overlay, box, tab: "url", detailId: null, draft: null, disc: null, busy: false };
    overlay.onclick = e => { if (e.target === overlay) close(); };
    draw();
  }
  function close() { if (ui) { ui.overlay.remove(); ui = null; } }
  const tabs = [["url", "Nhập bằng URL"], ["discover", "Discover"], ["items", "Đã nhập"], ["review", "Cần kiểm tra"], ["history", "Lịch sử"], ["settings", "Cài đặt/Sao lưu"]];
  function draw() {
    if (!ui) return; const L = lib(), box = ui.box;
    const nReview = L.items.filter(c => c.validationStatus === "NEEDS_REVIEW" || c.validationStatus === "PENDING").length;
    let h = '<div class="modal-close" id="cmpClose">×</div><h3 class="modal-title">📚 Thư viện Components</h3>';
    h += '<div class="hint" style="margin-bottom:6px;">Component chỉ là chỉ thị hỗ trợ — KHÔNG ghi đè Canon/Memory/tuổi/sự kiện. Bản gốc tiếng Anh luôn giữ nguyên.</div>';
    h += '<div style="display:flex;gap:4px;flex-wrap:wrap;margin-bottom:10px;">' + tabs.map(t => '<button class="btn btn-sm ' + (ui.tab === t[0] ? "btn-purple" : "btn-ghost") + '" data-cmp-tab="' + t[0] + '">' + t[1] + (t[0] === "review" && nReview ? " (" + nReview + ")" : "") + (t[0] === "items" ? " (" + L.items.length + ")" : "") + "</button>").join("") + "</div>";
    h += '<div id="cmpBody"></div>'; box.innerHTML = h;
    box.querySelector("#cmpClose").onclick = close;
    box.querySelectorAll("[data-cmp-tab]").forEach(b => b.onclick = () => { ui.tab = b.getAttribute("data-cmp-tab"); ui.detailId = null; draw(); });
    const body = box.querySelector("#cmpBody");
    if (ui.detailId) return drawDetail(body);
    ({ url: drawUrl, discover: drawDiscover, items: () => drawList(body, L.items, "Chưa có Component nào."), review: () => drawList(body, L.items.filter(c => c.validationStatus === "NEEDS_REVIEW" || c.validationStatus === "PENDING"), "Không có mục nào cần kiểm tra. 👍"), history: drawHistory, settings: drawSettings })[ui.tab](body);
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
      + '<button class="btn btn-purple" id="cmpTranslate">🌐 Dịch & kiểm tra</button> <span id="cmpStep" class="hint"></span><div id="cmpPreview"></div>';
    const readDraft = () => ({ url: body.querySelector("#cmpUrl").value.trim(), name: body.querySelector("#cmpName").value.trim(), type: body.querySelector("#cmpType").value, tags: body.querySelector("#cmpTags").value.split(","), author: body.querySelector("#cmpAuthor").value.trim(), instructions: body.querySelector("#cmpInstr").value, instrFromPage: d.instrFromPage && body.querySelector("#cmpInstr").value === d.instructions, description: d.description || "", version: d.version || "" });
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
      catch (e) { stepEl.textContent = "⚠ " + (e && e.message); } finally { ui.busy = false; }
    };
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
      const L = lib(); let r = K.componentLibraryAdd(L, c, { via: c.source === "redquill" ? "url" : "manual" });
      if (r.action === "duplicate") { if (!await showConfirm("Component này đã có trong thư viện (“" + r.existing.name + "”). Thay bằng bản mới? (Giữ nguyên nếu bạn bấm Hủy)")) return setStatus("Đã giữ bản cũ.", false); r = K.componentLibraryAdd(L, c, { replace: true }); }
      if (r.action === "needs_confirm") { if (!await showConfirm("Bản đang có đã được bạn chỉnh sửa. Ghi đè bằng bản mới?")) return; r = K.componentLibraryAdd(L, c, { replace: true, confirmOverwriteEdited: true }); }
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

  /* --- Danh sách + chi tiết --- */
  function drawList(body, items, emptyMsg) {
    if (!items.length) { body.innerHTML = '<div class="empty-note">' + emptyMsg + "</div>"; return; }
    body.innerHTML = items.map(c => '<div class="char-card" data-open="' + esc(c.id) + '"><div class="char-card-top"><span class="name">' + esc(c.name) + '</span><span class="tier-badge tier-supporting">' + esc(TYPE_VI[c.type] || c.type) + "</span></div>"
      + '<div class="hint">' + (c.enabled ? "🟢 đang bật" : "⚪ tắt") + " · " + VAL_VI[c.validationStatus] + " · dịch: " + esc(c.translationStatus) + " · nguồn: " + esc(c.source) + (c.tags.length ? " · " + esc(c.tags.join(", ")) : "") + "</div></div>").join("");
    body.querySelectorAll("[data-open]").forEach(el => el.onclick = () => { ui.detailId = el.getAttribute("data-open"); draw(); });
  }
  function drawDetail(body) {
    const L = lib(), c = L.items.find(x => x.id === ui.detailId); if (!c) { ui.detailId = null; return draw(); }
    const intact = K.componentOriginalIntact(c), pre = 'style="white-space:pre-wrap;font-size:11.5px;max-height:260px;overflow:auto;margin:0;"';
    body.innerHTML = '<button class="btn btn-ghost btn-sm" id="dtBack">← Danh sách</button><h4 style="margin:8px 0 2px;">' + esc(c.name) + "</h4>"
      + '<div class="hint">' + esc(TYPE_VI[c.type] || c.type) + " · " + VAL_VI[c.validationStatus] + (c.translationScore != null ? " · AI chấm " + c.translationScore + "/100 (tham khảo)" : "") + " · v" + c.version + " · " + esc(c.attribution || "không rõ tác giả") + (c.sourceUrl ? " · " + esc(c.sourceUrl) : "") + "<br>Quyền sử dụng: " + esc(c.licenseInfo) + "</div>"
      + (c.validationNote ? '<div class="hint" style="color:#e6b34a">' + esc(c.validationNote) + "</div>" : "") + (intact ? "" : '<div class="hint" style="color:#e66">⚠ Bản gốc không khớp hash — dữ liệu có thể đã bị sửa ngoài app.</div>')
      + '<div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-top:8px;"><div><b>EN — bản gốc (chỉ đọc)</b><pre ' + pre + ">" + esc(c.originalContent) + '</pre></div><div><b>VI — bản dịch (sửa được)</b><textarea id="dtVi" rows="10" style="width:100%;font-size:11.5px;">' + esc(c.translatedContent) + "</textarea></div></div>"
      + '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px;"><button class="btn btn-purple btn-sm" id="dtSave">💾 Lưu bản dịch đã sửa</button><button class="btn btn-ghost btn-sm" id="dtRestore">↶ Khôi phục bản dịch AI</button><button class="btn btn-ghost btn-sm" id="dtRetr">🔁 Dịch lại bằng AI</button><button class="btn btn-ghost btn-sm" id="dtVal">🔍 Kiểm tra lại</button><button class="btn btn-ghost btn-sm" id="dtApprove">✅ Tôi đã đọc & duyệt</button></div>'
      + '<div class="field" style="margin-top:8px;"><label><input type="checkbox" id="dtEnable"' + (c.enabled ? " checked" : "") + "/> Bật (đưa vào Auto Selector)</label><label><input type=\"checkbox\" id=\"dtPin\"" + (c.pinned ? " checked" : "") + "/> Ghim (luôn đưa vào cảnh phù hợp loại)</label><label><input type=\"checkbox\" id=\"dtOpt\"" + (c.optional ? " checked" : "") + "/> Tùy chọn (ưu tiên thấp nhất)</label></div>"
      + '<div class="field"><label>Tags</label><input id="dtTags" value="' + esc(c.tags.join(", ")) + '"/><label>Trigger tags (cảnh có các tag/từ này thì chọn)</label><input id="dtTrig" value="' + esc(c.triggerTags.join(", ")) + '"/><label>Exclude tags (có các tag/từ này thì KHÔNG chọn)</label><input id="dtExc" value="' + esc(c.excludeTags.join(", ")) + '"/><label>Xung đột với (id hoặc tên, cách nhau dấu phẩy)</label><input id="dtConf" value="' + esc(c.conflictsWith.join(", ")) + '"/><button class="btn btn-ghost btn-sm" id="dtMeta" style="margin-top:4px;">Lưu thẻ</button></div>'
      + '<button class="btn btn-amber btn-sm" id="dtDel">🗑 Xóa Component này</button> <span id="dtStep" class="hint"></span>';
    const $q = s => body.querySelector(s), done = (msg) => { persist(); if (msg) setStatus(msg, false); draw(); };
    $q("#dtBack").onclick = () => { ui.detailId = null; draw(); };
    $q("#dtSave").onclick = () => { K.componentEditTranslation(c, $q("#dtVi").value); L.history && K.componentHistoryPush(L, "edit", c, "sửa bản dịch"); done("✓ Đã lưu bản dịch (bản gốc không đổi). Cần duyệt lại trước khi bật."); };
    $q("#dtRestore").onclick = () => { done(K.componentRestoreTranslation(c) ? "↶ Đã khôi phục bản dịch AI." : "Không có bản dịch AI để khôi phục."); };
    $q("#dtRetr").onclick = async () => { if (ui.busy) return; ui.busy = true; try { if (c.userEdited && !await showConfirm("Dịch lại sẽ thay bản bạn đã sửa. Tiếp tục?")) return; await translateAndValidate(c, t => { $q("#dtStep").textContent = t; }); c.enabled = false; K.componentHistoryPush(L, "retranslate", c, ""); done("✓ Đã dịch lại (bản gốc không đổi)."); } catch (e) { $q("#dtStep").textContent = "⚠ " + (e && e.message); } finally { ui.busy = false; } };
    $q("#dtVal").onclick = async () => { if (ui.busy) return; ui.busy = true; try { await validateOnly(c, t => { $q("#dtStep").textContent = t; }); done("✓ Đã kiểm tra lại."); } catch (e) { $q("#dtStep").textContent = "⚠ " + (e && e.message); } finally { ui.busy = false; } };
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
    body.querySelector("#stExport").onclick = () => { const blob = new Blob([JSON.stringify(K.componentLibraryExport(L), null, 1)], { type: "application/json" }), a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = "xuong-truyen-components.json"; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000); };
    body.querySelector("#stImport").onchange = async e => { const f = e.target.files[0]; if (!f) return; let j; try { j = JSON.parse(await f.text()); } catch (_) { return (body.querySelector("#stMsg").textContent = "⚠ File JSON không hợp lệ"); } const rep = K.componentLibraryImportJson(L, j); persist(); body.querySelector("#stMsg").textContent = rep.errors.length ? "⚠ " + rep.errors.join("; ") : "Nhập: +" + rep.added + " mới, " + rep.duplicate + " trùng bỏ qua, " + rep.needsConfirm.length + " cần xác nhận, " + rep.tampered + " hash gốc lệch (đã tính lại)."; };
  }

  const btn = document.getElementById("componentLibraryBtn"); if (btn) btn.addEventListener("click", open);
  window.__XTA_COMPONENTS__ = { open, close, translateAndValidate };
})();
