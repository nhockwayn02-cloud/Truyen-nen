/* V14.11.2 — Plot Control Center + AI Context Inspector (giao diện). Mọi thao tác gọi thẳng lõi dùng chung (plot* trong SHARED-CORE):
   khóa/mở khóa/sửa đều đi qua plotSetLock/plotAuthorEdit/plotWriteItem — nút KHÓA không chỉ là biểu tượng. */
(function () {
  "use strict";
  const X = window.__XTA__; if (!X) { console.warn("[plot-ui] thiếu __XTA__"); return; }
  const { state, persist, escapeHtml, setStatus, callAI } = X; const esc = escapeHtml;
  const { characterWriteBlocked, plotAcceptAllSafe, plotAddItem, plotAllItems, plotApplyBatch, plotApplyEvolution, plotApplyProposal, plotAuthorEdit, plotBatchPrompt, plotBibleSources, plotBudgetTokens, plotBump, plotChapterKey, plotChapterNum, plotChapterRecord, plotCharStateLocked, plotCompareContexts, plotConfirm, plotContextBlockForPrompt, plotContextForChapter, plotCosine, plotCoverageReport, plotDensityBlock, plotDensityLevel, plotEmptyPackage, plotEnsure, plotEvoSafe, plotEvolutionParts, plotEvolutionPrompt, plotFindItem, plotHasIndex, plotHash, plotItemChapter, plotItemId, plotItemPeople, plotItemText, plotLineFor, plotLog, plotMkItem, plotModelWindow, plotNorm, plotNoteBlockedWrite, plotNow, plotNumberParagraphs, plotParseEvolution, plotParseJson, plotPick, plotPlanChunks, plotQueryForChapter, plotRecordContext, plotRefreshCoverage, plotRelKey, plotRenderBlock, plotResolveConflict, plotRestoreVersion, plotRetrieve, plotRevertChapter, plotReviewDecide, plotRunEvolution, plotRunIndexing, plotSetLock, plotSetStatus, plotSetting, plotSnapshot, plotSnapshotItem, plotSnapshotStale, plotSourceHash, plotSplitText, plotStateLine, plotTermHits, plotTok, plotTrigrams, plotWords, plotWriteItem, slimPlotForJob, PLOT_TYPES, PLOT_TYPE_LABEL, PLOT_STATUS_LABEL } = X.core;
  const $ = id => document.getElementById(id);
  const UI = { tab: "index", filter: "", type: "", running: false, cancel: false, openHist: null, editing: null, inspector: { n: 0, query: "", mode: "last" }, evoChapter: "" };
  const LABEL = PLOT_STATUS_LABEL;
  const safe = fn => { try { return fn(); } catch (e) { console.warn("[plot-ui]", e && e.message); } };
  const askAI = async (prompt) => { const r = await callAI(prompt, { temperature: 0.2, maxTokens: 4000, systemPrompt: "Bạn là biên tập viên cốt truyện. Chỉ trả JSON hợp lệ theo yêu cầu, không giải thích." }); return typeof r === "string" ? r : String((r && r.text) || ""); };
  const badge = it => '<span class="pc-badge pc-' + esc(it.status || "AUTO") + '">' + (it.locked ? "🔒 " : it.confirmed ? "✔ " : "🤖 ") + esc(LABEL[it.status || "AUTO"]) + "</span>";

  /* ---------- Hậu xử lý chương: được runCanonPostProcess gọi (đường chung cho viết thường và viết nền) ---------- */
  window.plotEvolveAfterCanon = async function (ch, cn) {
    if (!ch || !plotHasIndex(state) || (state.plotContext.settings && state.plotContext.settings.autoEvolve === false)) return null;
    const c = Object.assign({}, ch, { number: cn || ch.number });
    const r = await plotRunEvolution(state, c, askAI); persist(); safe(render);
    if (r && r.ok && !r.skipped) setStatus("Plot Evolution ch." + cn + ": áp dụng " + r.applied + ", chờ duyệt " + r.pending + ", bị khóa " + r.blocked + (r.rejected ? ", loại " + r.rejected + " đề xuất thiếu bằng chứng" : "") + ".", false);
    return r;
  };

  async function runIndexing(force) {
    if (UI.running) return; UI.running = true; UI.cancel = false; render();
    try {
      if (force) { const pc = plotEnsure(state); (pc.indexing.chunks || []).forEach(c => { c.status = "pending"; }); }
      const r = await plotRunIndexing(state, async (prompt) => askAI(prompt), { maxChars: 5000, maxAttempts: 2, shouldCancel: () => UI.cancel, onProgress: () => { persist(); safe(render); } });
      persist(); const cov = plotCoverageReport(state);
      setStatus(cov.chunksDone === cov.chunksTotal ? "Đã lập chỉ mục đủ " + cov.chunksTotal + " lô." : "Chưa đủ: " + cov.chunksDone + "/" + cov.chunksTotal + " lô (" + cov.chunksError + " lỗi) — bấm Tiếp tục để chạy lại lô còn thiếu.", false);
    } catch (e) { setStatus("Lập chỉ mục lỗi: " + (e && e.message), false); }
    UI.running = false; render();
  }

  /* ---------- Render ---------- */
  function head() {
    const pc = plotEnsure(state), cov = plotCoverageReport(state), st = UI.running ? "running" : cov.status;
    const L = { none: "Chưa phân tích", pending: "Chưa phân tích", running: "Đang phân tích", partial: "Đã phân tích một phần", completed: cov.stale ? "Cần phân tích lại" : "Hoàn thành", error: "Có lỗi", idle: "Chưa phân tích" };
    const tabs = [["index", "Chỉ mục"], ["graph", "Nhân vật/Quan hệ"], ["timeline", "Timeline"], ["review", "Duyệt cập nhật" + (pc.evolution.review.filter(r => r.status === "pending").length ? " (" + pc.evolution.review.filter(r => r.status === "pending").length + ")" : "")], ["inspector", "AI Context Inspector"], ["settings", "Cài đặt"]];
    return '<div class="pc-status"><b>Indexing:</b> ' + esc(L[st] || st) + ' · ' + cov.progress + '% (' + cov.chunksDone + '/' + cov.chunksTotal + ' lô, ' + cov.charsDone + '/' + cov.charsTotal + ' ký tự)' + (cov.chunksError ? ' · <span class="pc-err">' + cov.chunksError + ' lô lỗi</span>' : '') + (cov.stale ? ' · <span class="pc-err">Story Bible đã đổi</span>' : '') + '</div>'
      + '<div class="pc-bar"><i style="width:' + cov.progress + '%"></i></div>'
      + '<div class="pc-row"><button class="btn" data-pc="index-run"' + (UI.running ? " disabled" : "") + '>' + (cov.chunksDone && cov.chunksDone < cov.chunksTotal || cov.chunksError ? "▶ Tiếp tục lập chỉ mục" : "🧠 Lập chỉ mục tự động") + '</button><button class="btn btn-outline-red" data-pc="index-redo"' + (UI.running ? " disabled" : "") + '>↻ Phân tích lại (giữ dữ liệu cũ/đã khóa)</button>' + (UI.running ? '<button class="btn" data-pc="index-cancel">⏹ Dừng</button>' : "") + '</div>'
      + (cov.errors.length ? '<div class="pc-err pc-small">' + cov.errors.slice(0, 3).map(e => esc(e.label) + ": " + esc(e.error)).join("<br>") + '</div>' : "")
      + '<div class="pc-tabs">' + tabs.map(t => '<button class="pc-tab' + (UI.tab === t[0] ? " on" : "") + '" data-pc="tab" data-v="' + t[0] + '">' + esc(t[1]) + '</button>').join("") + '</div>';
  }
  function itemCard(it) {
    const ed = UI.editing === it.id;
    const meta = [it.goal && "Mục tiêu: " + it.goal, it.conflict && "Xung đột: " + it.conflict, it.state && "Trạng thái: " + it.state, it.threadStatus && "Tình trạng: " + it.threadStatus, (it.participants || it.characters || []).length && "Liên quan: " + (it.participants || it.characters).join(", "), it.chapter && "Chương " + it.chapter, it.chapterRange && "Chương " + it.chapterRange.join("–"), it.revealed != null && it.type === "mysteries" && (it.revealed ? "Đã lộ" : "Chưa lộ"), (it.knownBy || []).length && "Người biết: " + it.knownBy.join(", ")].filter(Boolean).join(" · ");
    const src = it.source ? "Nguồn: " + (it.source.sourceType || "") + (it.source.chapterNumber ? " · ch." + it.source.chapterNumber : "") + (it.source.sourceLocation && it.source.sourceLocation.start != null ? " · ký tự " + it.source.sourceLocation.start : "") + " · tin cậy " + Math.round((it.confidence || 0) * 100) + "%" : "";
    return '<div class="pc-card" data-id="' + esc(it.id) + '"><div class="pc-card-h"><b>' + esc(it.name) + '</b> ' + badge(it) + '<span class="pc-type">' + esc(PLOT_TYPE_LABEL[it.type] || it.type) + '</span></div>'
      + (ed ? '<textarea class="pc-ta" data-pc-field="summary">' + esc(it.summary || "") + '</textarea>' : '<div class="pc-sum">' + esc(it.summary || "—") + '</div>')
      + (meta ? '<div class="pc-small">' + esc(meta) + '</div>' : '') + '<div class="pc-small pc-dim">' + esc(src) + ' · v' + (it.version || 1) + '</div>'
      + '<div class="pc-row">' + (ed ? '<button class="btn" data-pc="save" data-id="' + esc(it.id) + '">💾 Lưu</button><button class="btn" data-pc="cancel-edit">Hủy</button>' : '<button class="btn" data-pc="edit" data-id="' + esc(it.id) + '"' + '>✏ Sửa</button>')
      + '<button class="btn" data-pc="confirm" data-id="' + esc(it.id) + '">' + (it.confirmed && !it.locked ? "↩ Bỏ xác nhận" : "✔ Xác nhận") + '</button><button class="btn" data-pc="lock" data-id="' + esc(it.id) + '">' + (it.locked ? "🔓 Mở khóa" : "🔒 Khóa") + '</button><button class="btn" data-pc="hist" data-id="' + esc(it.id) + '">🕘 Lịch sử</button></div>'
      + (UI.openHist === it.id ? '<div class="pc-hist">' + ((it.history || []).length ? (it.history || []).slice().reverse().map(h => '<div class="pc-small">v' + h.v + ' · ' + esc(h.at.slice(0, 16).replace("T", " ")) + ' · ' + esc(h.actor) + ' — ' + esc(String((h.snapshot && h.snapshot.summary) || "").slice(0, 120)) + ' <button class="btn" data-pc="restore" data-id="' + esc(it.id) + '" data-v="' + h.v + '">Khôi phục</button></div>').join("") : '<div class="pc-small">Chưa có phiên bản cũ.</div>') + '</div>' : "") + '</div>';
  }
  function viewIndex() {
    const pc = plotEnsure(state), q = plotNorm(UI.filter); let items = plotAllItems(pc).filter(it => it.type !== "events" || true);
    if (UI.type) items = items.filter(it => it.type === UI.type); if (q) items = items.filter(it => plotNorm(plotItemText(it)).includes(q));
    const opts = '<option value="">Tất cả loại (' + plotAllItems(pc).length + ')</option>' + PLOT_TYPES.map(t => '<option value="' + t + '"' + (UI.type === t ? " selected" : "") + '>' + esc(PLOT_TYPE_LABEL[t]) + ' (' + pc.index[t].length + ')</option>').join("");
    return '<div class="pc-row"><select id="pcType" class="pc-in">' + opts + '</select><input id="pcFilter" class="pc-in" placeholder="Tìm trong chỉ mục…" value="' + esc(UI.filter) + '"></div>'
      + (items.length ? items.slice(0, 60).map(itemCard).join("") + (items.length > 60 ? '<div class="pc-small">Còn ' + (items.length - 60) + ' mục — dùng ô tìm kiếm/bộ lọc.</div>' : "") : '<div class="empty-note">Chưa có mục nào. Bấm "Lập chỉ mục tự động" (đọc TOÀN BỘ Story Bible theo từng lô) hoặc thêm thủ công.</div>')
      + '<details class="pc-add"><summary>➕ Thêm mục thủ công</summary><select id="pcAddType" class="pc-in">' + PLOT_TYPES.map(t => '<option value="' + t + '">' + esc(PLOT_TYPE_LABEL[t]) + '</option>').join("") + '</select><input id="pcAddName" class="pc-in" placeholder="Tên"><textarea id="pcAddSum" class="pc-ta" placeholder="Mô tả"></textarea><button class="btn" data-pc="add">Thêm (đã xác nhận)</button></details>';
  }
  function viewGraph() {
    const pc = plotEnsure(state), cs = Object.entries(pc.graph.characterStates), rs = Object.entries(pc.graph.relationshipStates);
    const hist = s => (s.history || []).slice(-5).reverse().map(h => '<div class="pc-small pc-dim">ch.' + h.chapter + " · " + esc(h.field) + " → " + esc(String(h.value)) + (h.evidence ? ' · đoạn ' + h.evidence.paragraph + ': “' + esc(String(h.evidence.quote).slice(0, 80)) + '”' : "") + "</div>").join("");
    const card = (kind, k, s) => '<div class="pc-card"><div class="pc-card-h"><b>' + esc(k.replace("|", " ↔ ")) + '</b> <span class="pc-badge pc-' + (s.locked ? "LOCKED" : "AUTO") + '">' + (s.locked ? "🔒 Đã khóa" : "🤖 AI quản lý") + '</span></div>' + '<div class="pc-small">' + esc(Object.entries(s).filter(([a, b]) => !["history", "locked", "lastChapter"].includes(a) && b && (typeof b !== "object" || b.length)).map(([a, b]) => a + ": " + (Array.isArray(b) ? b.join("; ") : b)).join(" | ")) + '</div>' + hist(s) + '<div class="pc-row"><button class="btn" data-pc="glock" data-kind="' + kind + '" data-k="' + esc(k) + '">' + (s.locked ? "🔓 Mở khóa" : "🔒 Khóa") + '</button></div></div>';
    const people = [state.mainCharProfile && state.mainCharProfile.name ? state.mainCharProfile : null].concat(state.characters || []).filter(c => c && c.name);
    const prof = people.length ? '<b>Khóa hồ sơ nhân vật (AI/hậu kỳ không được ghi)</b>' + people.slice(0, 80).map(c => '<div class="pc-row"><span class="pc-small" style="flex:1">' + esc(c.name) + (c.profileLocked ? ' 🔒' : '') + '</span><button class="btn" data-pc="plock" data-name="' + esc(c.name) + '">' + (c.profileLocked ? '🔓 Mở khóa' : '🔒 Khóa hồ sơ') + '</button></div>').join('') : '';
    return prof + ((cs.length || rs.length) ? '<b>Trạng thái nhân vật</b>' + cs.map(([k, s]) => card("cs", k, s)).join("") + '<b>Quan hệ</b>' + rs.map(([k, s]) => card("rs", k, s)).join("") : '<div class="empty-note">Chưa có trạng thái. Đồ thị được cập nhật sau mỗi chương (Plot Evolution) — mỗi thay đổi đều kèm chương + đoạn + trích dẫn.</div>');
  }
  function viewTimeline() {
    const pc = plotEnsure(state), q = plotNorm(UI.filter); let ev = pc.index.events.slice().sort((a, b) => (Number(a.chapter) || 0) - (Number(b.chapter) || 0)); if (q) ev = ev.filter(e => plotNorm(plotItemText(e)).includes(q));
    return '<div class="pc-row"><input id="pcFilter" class="pc-in" placeholder="Lọc theo nhân vật/địa điểm/từ khóa…" value="' + esc(UI.filter) + '"></div>' + (ev.length ? ev.slice(0, 80).map(e => '<div class="pc-card"><div class="pc-card-h"><b>Ch.' + (e.chapter || "?") + " · " + esc(e.name) + '</b> ' + badge(e) + '</div><div class="pc-sum">' + esc(e.summary || "") + '</div><div class="pc-small">' + esc([(e.participants || []).join(", "), e.location, e.time].filter(Boolean).join(" · ")) + (((e.causes || []).length) ? " · Nguyên nhân: " + esc(e.causes.join("; ")) : "") + (((e.effects || []).length) ? " · Kết quả: " + esc(e.effects.join("; ")) : "") + '</div>' + (e.evidence && e.evidence[0] ? '<div class="pc-small pc-dim">Bằng chứng: ch.' + e.evidence[0].chapterNumber + ", đoạn " + e.evidence[0].paragraph + ": “" + esc(e.evidence[0].quote) + '”</div>' : "") + '<div class="pc-row"><button class="btn" data-pc="lock" data-id="' + esc(e.id) + '">' + (e.locked ? "🔓 Mở khóa" : "🔒 Khóa") + '</button></div></div>').join("") : '<div class="empty-note">Chưa có sự kiện.</div>');
  }
  function viewReview() {
    const pc = plotEnsure(state), rv = pc.evolution.review.slice().reverse().slice(0, 80), pend = pc.evolution.review.filter(r => r.status === "pending").length;
    const chOpts = (state.chapters || []).map((c, i) => '<option value="' + (i + 1) + '"' + (String(UI.evoChapter) === String(i + 1) ? " selected" : "") + '>Chương ' + (i + 1) + '</option>').join("");
    const sLabel = { pending: "Chờ duyệt", applied: "Đã áp dụng", rejected: "Đã từ chối", blocked_locked: "Bị khóa — không ghi", conflict: "Xung đột", unknown_target: "Không rõ đích" };
    return '<div class="pc-row"><select id="pcEvoCh" class="pc-in">' + chOpts + '</select><button class="btn" data-pc="evo-run"' + (UI.running ? " disabled" : "") + '>🔎 Phân tích chương</button><button class="btn" data-pc="accept-safe">✔ Chấp nhận tất cả an toàn</button></div>'
      + '<div class="pc-small">Chờ duyệt: ' + pend + '. Mọi đề xuất đều có chương + đoạn + trích dẫn; đề xuất không có bằng chứng bị loại ngay.</div>'
      + (pc.conflicts.filter(c => c.status === "pending").length ? '<b>Xung đột với dữ liệu đã xác nhận</b>' + pc.conflicts.filter(c => c.status === "pending").map(c => '<div class="pc-card"><b>' + esc(c.name) + '</b><div class="pc-small">Hiện tại: ' + esc(JSON.stringify(c.current)) + '<br>AI đề xuất: ' + esc(JSON.stringify(c.proposed)) + '</div><div class="pc-row"><button class="btn" data-pc="cf-yes" data-id="' + esc(c.id) + '">Chấp nhận đề xuất</button><button class="btn" data-pc="cf-no" data-id="' + esc(c.id) + '">Giữ bản hiện tại</button></div></div>').join("") : "")
      + (pc.blocked.length ? '<details><summary>🔒 ' + pc.blocked.length + ' thay đổi AI bị chặn vì dữ liệu đã khóa</summary>' + pc.blocked.slice(-20).reverse().map(b => '<div class="pc-small">' + esc(b.name) + " ← " + esc(JSON.stringify(b.proposed)).slice(0, 160) + "</div>").join("") + "</details>" : "")
      + (rv.length ? rv.map(r => '<div class="pc-card"><div class="pc-card-h"><b>' + esc(r.type) + '</b> <span class="pc-badge pc-' + (r.status === "applied" ? "CONFIRMED" : r.status === "pending" ? "AUTO" : "LOCKED") + '">' + esc(sLabel[r.status] || r.status) + '</span> <span class="pc-small">tin cậy ' + Math.round(r.confidence * 100) + '%</span></div><div class="pc-sum">' + esc(summ(r.proposal)) + '</div><div class="pc-small pc-dim">Chương ' + r.evidence.chapterNumber + ", đoạn " + r.evidence.paragraph + ': “' + esc(r.evidence.quote) + '”' + (r.reason ? " · " + esc(r.reason) : "") + '</div>' + (r.status === "pending" || r.status === "blocked_locked" || r.status === "unknown_target" ? '<div class="pc-row"><button class="btn" data-pc="rv-yes" data-id="' + esc(r.id) + '">Chấp nhận</button><button class="btn" data-pc="rv-no" data-id="' + esc(r.id) + '">Từ chối</button></div>' : "") + '</div>').join("") : '<div class="empty-note">Chưa có đề xuất. Chạy "Phân tích chương" hoặc để tự động chạy khi Sync Canon.</div>');
  }
  const summ = p => p.type === "characterState" ? p.name + " · " + p.field + " = " + p.value : p.type === "relationship" ? p.a + " ↔ " + p.b + " · " + p.field + " = " + p.value : p.type === "event" ? "Sự kiện: " + p.name + " — " + (p.summary || "") : p.type === "secretRevealed" ? "Lộ bí mật: " + p.name : p.type === "foreshadow" ? "Foreshadowing (" + p.action + "): " + p.name : p.type === "thread" ? "Tuyến " + p.name + " → " + p.status : "Đổi canon/định hướng: " + (p.target || "") + " — " + (p.description || "");
  function viewInspector() {
    const pc = plotEnsure(state), n = UI.inspector.n || (state.chapters || []).length + 1;
    let pkg = null, mode = UI.inspector.mode, src = "";
    if (mode === "preview") { pkg = plotRetrieve(state, { chapterNumber: n, queryText: UI.inspector.query || plotQueryForChapter(state, n) }); src = "XEM TRƯỚC (tính ngay bằng đúng hàm truy xuất sẽ dùng khi viết — chưa gửi model)"; }
    else if (pc.lastPackage) { pkg = pc.lastPackage; src = "LẦN GỬI GẦN NHẤT thực tế trên trình duyệt này (khối đã được chèn vào prompt, ch." + pkg.chapterNumber + ")"; }
    const wk = (state.chapters || []).map((c, i) => ({ i: i + 1, r: c && c.adaptiveStats && c.adaptiveStats.plotContext })).filter(x => x.r);
    const wkSel = wk.map(x => '<option value="' + x.i + '"' + (String(UI.inspector.wk) === String(x.i) ? " selected" : "") + '>Chương ' + x.i + ' (Worker) · ' + esc(x.r.hash) + '</option>').join("");
    const wrec = UI.inspector.wk ? (wk.find(x => String(x.i) === String(UI.inspector.wk)) || {}).r : null;
    let cmp = "";
    if (wrec && pkg) { const c = plotCompareContexts({ hash: pkg.hash, plotIndexVersion: pkg.plotIndexVersion, bibleHash: pkg.bibleHash, itemIds: pkg.items.map(i => i.id) }, wrec); cmp = '<div class="pc-card"><b>So sánh Client ↔ Worker</b><div class="pc-small">Hash Client: ' + esc(pkg.hash) + " · Worker: " + esc(wrec.hash) + " → " + (c.sameHash ? "<b>GIỐNG</b>" : "<b>KHÁC</b>") + "<br>Plot Index v" + pkg.plotIndexVersion + " / v" + wrec.plotIndexVersion + " · Story Bible hash " + (c.sameBible ? "giống" : "khác") + (c.onlyA.length ? "<br>Chỉ Client: " + esc(c.onlyA.join(", ")) : "") + (c.onlyB.length ? "<br>Chỉ Worker: " + esc(c.onlyB.join(", ")) : "") + "</div></div>"; }
    const body = pkg ? '<div class="pc-small"><b>' + esc(src) + '</b></div><div class="pc-small">Chương ' + pkg.chapterNumber + " · Arc: " + esc(pkg.arcId || "—") + " · POV: " + esc(pkg.povName || "—") + " · Plot Index v" + pkg.plotIndexVersion + " · Context hash <code>" + esc(pkg.hash) + "</code> · ~" + pkg.tokenEstimate + "/" + pkg.budget.tokens + " token (" + esc(pkg.budget.mode) + (pkg.budget.window ? ", cửa sổ model " + pkg.budget.window : "") + ")</div>"
      + (pkg.warnings.length ? pkg.warnings.map(w => '<div class="pc-err pc-small">⚠ ' + esc(w.message) + "</div>").join("") : "")
      + "<b>Nguồn đã đưa vào prompt (" + pkg.items.length + ")</b><div class=\"pc-tw\"><table class=\"pc-t\"><tr><th>Tên</th><th>Loại</th><th>ID</th><th>Nguồn</th><th>Ch.</th><th>Lý do</th><th>Ưu tiên</th><th>Token</th></tr>" + pkg.items.map(i => "<tr><td>" + esc(i.name) + "</td><td>" + esc(i.type) + (i.mode === "compressed" ? " (rút gọn)" : "") + "</td><td>" + esc(i.id) + "</td><td>" + esc(i.source || "") + "</td><td>" + (i.chapter || "") + "</td><td>" + esc((i.reasons || []).join("; ")) + "</td><td>" + i.priority + "</td><td>" + i.tokens + "</td></tr>").join("") + "</table></div>"
      + "<b>Bị loại (" + pkg.excluded.length + ")</b><div class=\"pc-tw\"><table class=\"pc-t\"><tr><th>Tên</th><th>Loại</th><th>Lý do</th></tr>" + pkg.excluded.slice(0, 120).map(e => "<tr><td>" + esc(e.name) + "</td><td>" + esc(e.type) + "</td><td>" + esc({ not_relevant: "không liên quan", over_budget: "vượt ngân sách", secret_not_allowed: "bí mật chưa được phép lộ cho POV", duplicate: "trùng lặp", low_confidence: "độ tin cậy thấp" }[e.reason] || e.reason) + "</td></tr>").join("") + "</table></div>"
      + "<b>Prompt Context Preview (đúng văn bản gửi model)</b><pre class=\"pc-pre\">" + esc(pkg.text || "(trống — chưa có chỉ mục phù hợp)") + "</pre>" : '<div class="empty-note">Chưa có lần gửi nào ghi nhận. Bấm "Xem trước" hoặc viết một chương.</div>';
    return '<div class="pc-row"><input id="pcInsN" class="pc-in" type="number" min="1" placeholder="Chương" value="' + (UI.inspector.n || "") + '"><button class="btn" data-pc="ins-preview">👁 Xem trước chương này</button><button class="btn" data-pc="ins-last">📤 Lần gửi gần nhất</button></div><div class="pc-row"><select id="pcInsWk" class="pc-in"><option value="">So sánh với Worker…</option>' + wkSel + "</select></div>" + cmp + body;
  }
  function viewSettings() {
    const pc = plotEnsure(state), s = pc.settings || {}, bud = plotBudgetTokens(state);
    return '<div class="pc-small">Ngân sách ngữ cảnh cốt truyện hiện tại: ~' + bud.tokens + " token (" + esc(bud.mode) + (bud.window ? ", cửa sổ model " + bud.window : ", chưa biết cửa sổ model") + ').</div>'
      + '<label class="pc-small">Ngân sách thủ công (token, để trống = tự động)</label><input id="pcBud" class="pc-in" type="number" min="500" value="' + esc(s.budgetTokens || "") + '">'
      + '<label class="pc-small">Cửa sổ ngữ cảnh model (token, để trống = tự nhận diện theo tên model)</label><input id="pcWin" class="pc-in" type="number" min="4000" value="' + esc(s.modelWindow || "") + '">'
      + '<label class="pc-small"><input id="pcAuto" type="checkbox"' + (s.autoEvolve === false ? "" : " checked") + '> Tự phân tích chương sau Sync Canon (Plot Evolution)</label>'
      + '<label class="pc-small"><input id="pcRetr" type="checkbox"' + (pc.retrieval.enabled === false ? "" : " checked") + '> Bật truy xuất cốt truyện vào prompt</label><button class="btn" data-pc="save-settings">💾 Lưu cài đặt</button>';
  }
  function render() {
    const root = $("plotCenter"); if (!root) return;
    const v = { index: viewIndex, graph: viewGraph, timeline: viewTimeline, review: viewReview, inspector: viewInspector, settings: viewSettings }[UI.tab] || viewIndex;
    const keep = document.activeElement && document.activeElement.id, pos = document.activeElement && document.activeElement.selectionStart;
    root.innerHTML = head() + '<div class="pc-body">' + v() + "</div>";
    if (keep) { const el = $(keep); if (el && el.focus) { el.focus(); try { if (pos != null) el.setSelectionRange(pos, pos); } catch (_) { } } }
  }
  function onClick(ev) {
    const b = ev.target.closest("[data-pc]"); if (!b) return; const a = b.dataset.pc, id = b.dataset.id, pc = plotEnsure(state);
    const done = (m) => { persist(); render(); if (m) setStatus(m, false); };
    if (a === "tab") { UI.tab = b.dataset.v; UI.filter = ""; return render(); }
    if (a === "index-run") return runIndexing(false); if (a === "index-redo") return runIndexing(true); if (a === "index-cancel") { UI.cancel = true; return; }
    if (a === "edit") { UI.editing = id; return render(); } if (a === "cancel-edit") { UI.editing = null; return render(); }
    if (a === "save") { const ta = document.querySelector('.pc-card[data-id="' + id + '"] [data-pc-field="summary"]'); const r = plotAuthorEdit(state, id, { summary: ta ? ta.value : "" }); UI.editing = null; return done(r.ok ? "Đã lưu và đánh dấu Đã xác nhận." : "Không lưu được."); }
    if (a === "confirm") { const it = plotFindItem(pc, id); const r = plotConfirm(state, id, !(it && it.confirmed && !it.locked)); return done(r.ok ? "Đã cập nhật xác nhận." : r.reason === "locked" ? "Mục đang khóa — mở khóa trước." : "Lỗi."); }
    if (a === "lock") { const it = plotFindItem(pc, id); const r = plotSetLock(state, id, !(it && it.locked)); return done(r.ok ? (r.item.locked ? "Đã khóa: AI không thể sửa/xóa/ghi đè mục này." : "Đã mở khóa (về trạng thái Đã xác nhận).") : "Lỗi."); }
    if (a === "hist") { UI.openHist = UI.openHist === id ? null : id; return render(); }
    if (a === "restore") { const r = plotRestoreVersion(state, id, Number(b.dataset.v)); return done(r.ok ? "Đã khôi phục phiên bản." : "Không khôi phục được."); }
    if (a === "add") { const name = ($("pcAddName") || {}).value, sum = ($("pcAddSum") || {}).value, type = ($("pcAddType") || {}).value; if (!name || !name.trim()) return setStatus("Nhập tên mục.", false); const r = plotAddItem(state, type, { name, summary: sum }); return done(r.ok ? "Đã thêm." : "Lỗi."); }
    if (a === "glock") { const g = b.dataset.kind === "cs" ? pc.graph.characterStates : pc.graph.relationshipStates, s = g[b.dataset.k]; if (s) { s.locked = !s.locked; plotBump(pc); } return done(s && s.locked ? "Đã khóa trạng thái." : "Đã mở khóa."); }
    if (a === "plock") { const nn = plotNorm(b.dataset.name), c = [state.mainCharProfile].concat(state.characters || []).find(x => x && plotNorm(x.name) === nn); if (c) { c.profileLocked = !c.profileLocked; } return done(c && c.profileLocked ? "Đã khóa hồ sơ: Client và Worker đều không ghi vào hồ sơ này." : "Đã mở khóa hồ sơ."); }
    if (a === "rv-yes") { const r = plotReviewDecide(state, id, "accept"); return done(r.ok ? "Đã áp dụng." : (r.detail || r.reason || "Không áp dụng được") + (r.reason === "blocked_locked" ? " — hãy mở khóa mục đích trước." : "")); }
    if (a === "rv-no") { plotReviewDecide(state, id, "reject"); return done("Đã từ chối đề xuất."); }
    if (a === "cf-yes" || a === "cf-no") { const r = plotResolveConflict(state, id, a === "cf-yes"); return done(r.ok ? "Đã xử lý xung đột." : "Mục đang khóa — mở khóa trước."); }
    if (a === "accept-safe") { const n = plotAcceptAllSafe(state); return done("Đã chấp nhận " + n + " đề xuất an toàn."); }
    if (a === "evo-run") { const n = Number(($("pcEvoCh") || {}).value) || (state.chapters || []).length; const ch = state.chapters[n - 1]; if (!ch) return setStatus("Chưa có chương.", false); UI.evoChapter = n; UI.running = true; render(); plotEvolveAfterCanon(ch, n).catch(e => setStatus("Plot Evolution lỗi: " + (e && e.message), false)).finally(() => { UI.running = false; persist(); render(); }); return; }
    if (a === "ins-preview") { UI.inspector.n = Number(($("pcInsN") || {}).value) || 0; UI.inspector.mode = "preview"; return render(); } if (a === "ins-last") { UI.inspector.mode = "last"; return render(); }
    if (a === "save-settings") { pc.settings = { budgetTokens: Number(($("pcBud") || {}).value) || "", modelWindow: Number(($("pcWin") || {}).value) || "", autoEvolve: !!($("pcAuto") || {}).checked }; pc.retrieval.enabled = !!($("pcRetr") || {}).checked; plotBump(pc); return done("Đã lưu cài đặt."); }
  }
  function onInput(ev) { const t = ev.target; if (t.id === "pcFilter") { UI.filter = t.value; render(); } else if (t.id === "pcType") { UI.type = t.value; render(); } else if (t.id === "pcInsWk") { UI.inspector.wk = t.value; render(); } }
  function init() { const root = $("plotCenter"); if (!root) return; root.addEventListener("click", onClick); root.addEventListener("input", onInput); root.addEventListener("change", onInput); render(); }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init); else init();
  if (window.__XTA_HOOKS__) { window.__XTA_HOOKS__.on("all", () => safe(render)); }
  window.__plotUI = { render, UI, runIndexing };
})();
