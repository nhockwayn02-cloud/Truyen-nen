/* V14.11.4 — Toàn vẹn truyện (Story Integrity): giao diện. Mọi thao tác gọi lõi dùng chung ig* (SHARED-CORE); không tự sửa Canon đã khóa. */
(function () {
  "use strict";
  const X = window.__XTA__; if (!X || !X.ig) { console.warn("[integrity-ui] thiếu __XTA__.ig"); return; }
  const { state, persist, escapeHtml, setStatus } = X, G = X.ig, esc = escapeHtml, $ = id => document.getElementById(id);
  const UI = { tab: "overview", open: null };
  const GROUP = { item_repeat: "Tài nguyên/Vật dụng", item_destroyed: "Tài nguyên/Vật dụng", item_lost: "Tài nguyên/Vật dụng", item_placed_used: "Tài nguyên/Vật dụng", item_removed_used: "Tài nguyên/Vật dụng", item_locked_conflict: "Canon", injury_ignored: "Nhân vật/Thể trạng", knowledge_leak: "Nhân vật/Tri thức", causal_gap: "Nhân quả", travel_time: "Liên tục/Thời gian", dead_acts: "Canon", canon_overwrite_blocked: "Canon" };
  const STATUS_VI = { carried: "đang cầm", equipped: "đang mang/đeo", placed: "đã đặt", removed: "đã tháo", stored: "cất", transferred: "đã chuyển", damaged: "hỏng", lost: "mất/rơi", destroyed: "phá hủy" };
  const safe = fn => { try { return fn(); } catch (e) { console.warn("[integrity-ui]", e && e.message); return ""; } };
  const g = () => state.integrity || null;
  function counts() { const s = G.igSummary(state); return s; }
  function head() {
    const s = counts(), o = s.open || { P0: 0, P1: 0, P2: 0 }, g0 = g(), w = (g0 && g0.warnings) || [];
    const by = k => w.filter(x => (x.status || "open") === "open" && (GROUP[x.cls] || "").indexOf(k) === 0).length;
    const endTxt = s.policy && s.policy.mode !== "none" ? (s.policy.mode === "hard" ? "KẾT CỨNG" : "KẾT MỀM") + " — " + (s.ending ? { reached: "đã đạt", trimmed: "đã đạt, đã cắt phần sau", not_reached: "chưa đạt" }[s.ending.status] || s.ending.status : "chưa có dữ liệu") : "Không đặt";
    const tabs = [["overview", "Tổng quan"], ["warnings", "Cảnh báo (" + (o.P0 + o.P1 + o.P2) + ")"], ["resource", "Vật dụng & thể trạng"], ["canon", "Sự kiện Canon"], ["ending", "Kết chương"], ["rules", "Quy tắc tác giả"]];
    return '<div class="pc-status"><label><input type="checkbox" id="igEnable"' + (s.enabled ? " checked" : "") + '> Bật kiểm tra toàn vẹn (không gọi thêm AI)</label></div>'
      + '<div class="pc-small">Canon: <b>' + by("Canon") + '</b> · Nhân vật: <b>' + by("Nhân vật") + '</b> · Nhân quả: <b>' + by("Nhân quả") + '</b> · Tài nguyên: <b>' + by("Tài nguyên") + '</b> · Thời gian: <b>' + by("Liên tục") + '</b> · Kết: <b>' + esc(endTxt) + '</b></div>'
      + '<div class="pc-tabs">' + tabs.map(t => '<button class="pc-tab' + (UI.tab === t[0] ? " on" : "") + '" data-ig="tab" data-v="' + t[0] + '">' + esc(t[1]) + '</button>').join("") + '</div>';
  }
  function viewOverview() {
    const s = counts(), o = s.open || {};
    return '<div class="pc-card"><b>Trạng thái</b><div class="pc-small">Sự kiện Canon: ' + s.events + ' · Vật dụng theo dõi: ' + s.items + ' · Thương tích đang còn: ' + (s.injuries || 0) + ' · Bí mật theo dõi: ' + (s.secrets || 0) + '</div>'
      + '<div class="pc-small">Cảnh báo đang mở — P0: <b>' + (o.P0 || 0) + '</b> · P1: <b>' + (o.P1 || 0) + '</b> · P2: <b>' + (o.P2 || 0) + '</b></div></div>'
      + '<div class="pc-small pc-dim">P0 = đụng Canon đã khóa/xác nhận hoặc nhân vật đã chết hành động · P1 = mâu thuẫn logic rõ · P2 = nghi ngờ. Kiểm tra bằng từ khóa/luật xác định nên có thể sót hoặc báo nhầm — bạn luôn có quyền Từ chối cảnh báo. Hệ thống KHÔNG tự sửa Canon.</div>';
  }
  function viewWarnings() {
    const w = ((g() && g().warnings) || []).slice().reverse(); if (!w.length) return '<div class="empty-note">Chưa có cảnh báo.</div>';
    return w.slice(0, 80).map(x => '<div class="pc-card"><div class="pc-card-h"><b>' + esc(x.sev) + '</b> · ' + esc(GROUP[x.cls] || x.cls) + ' <span class="pc-type">ch.' + esc(x.chapter || "?") + (x.scene ? " · " + esc(x.scene) : "") + ' · ' + esc({ open: "đang mở", accepted: "đã chấp nhận", dismissed: "đã từ chối" }[x.status || "open"]) + '</span></div>'
      + '<div class="pc-sum">' + esc(x.msg) + '</div>' + (x.evidence ? '<div class="pc-small pc-dim">Câu gây lỗi: “' + esc(x.evidence) + '”</div>' : "")
      + ((x.itemKey && g().items[x.itemKey]) ? '<div class="pc-small">Trạng thái hiện tại của vật: ' + esc(STATUS_VI[g().items[x.itemKey].status] || g().items[x.itemKey].status) + '</div>' : "")
      + '<div class="pc-row"><button class="btn" data-ig="w-accept" data-id="' + esc(x.id) + '">✔ Chấp nhận (ghi nhận lỗi)</button><button class="btn" data-ig="w-dismiss" data-id="' + esc(x.id) + '">✖ Từ chối (báo nhầm)</button><button class="btn" data-ig="w-open" data-id="' + esc(x.id) + '">↩ Mở lại</button></div></div>').join("");
  }
  function viewResource() {
    const g0 = g() || { items: {}, injuries: {} }, items = Object.keys(g0.items || {}).map(k => [k, g0.items[k]]);
    const opts = cur => Object.keys(STATUS_VI).map(k => '<option value="' + k + '"' + (cur === k ? " selected" : "") + '>' + esc(STATUS_VI[k]) + '</option>').join("");
    const rows = items.map(([k, it]) => '<tr><td>' + esc(it.name) + (it.owner ? '<br><span class="pc-small">của ' + esc(it.owner) + '</span>' : "") + '</td><td><select data-ig-st="' + esc(k) + '"' + (it.locked ? " disabled" : "") + '>' + opts(it.status) + '</select></td><td>' + esc(it.holder || "—") + (it.location ? '<br><span class="pc-small">' + esc(it.location) + '</span>' : "") + '</td><td class="pc-small">ch.' + esc((it.lastChangedAt || {}).chapter || "?") + ' ' + esc((it.lastChangedAt || {}).scene || "") + (it.confirmed ? " ✔" : "") + '</td><td><button class="btn" data-ig="i-lock" data-id="' + esc(k) + '">' + (it.locked ? "🔓" : "🔒") + '</button></td></tr>').join("");
    const inj = Object.values(g0.injuries || {}).map(x => '<div class="pc-small">' + (x.healed ? "✅ đã lành" : (x.severity === "severe" ? "🩸 nặng" : "🤕 nhẹ")) + ' — <b>' + esc(x.name) + '</b> (ch.' + esc(x.chapter) + '): ' + esc(x.desc) + ' <button class="btn" data-ig="inj-heal" data-id="' + esc(x.name) + '">' + (x.healed ? "Đánh dấu chưa lành" : "Đánh dấu đã lành") + '</button></div>').join("");
    return '<b>Vật dụng/trang phục</b>' + (rows ? '<div class="pc-tw"><table class="pc-t"><tr><th>Vật</th><th>Trạng thái</th><th>Ở ai/đâu</th><th>Đổi lúc</th><th>Khóa</th></tr>' + rows + '</table></div>' : '<div class="empty-note">Chưa theo dõi vật dụng nào.</div>') + '<b>Thể trạng</b>' + (inj || '<div class="empty-note">Không có thương tích/ốm đang theo dõi.</div>');
  }
  function viewCanon() {
    const ev = ((g() && g().events) || []).slice(-60).reverse(); if (!ev.length) return '<div class="empty-note">Chưa có sự kiện Canon. Sự kiện được ghi sau mỗi chương sinh ra.</div>';
    const L = { planned: "dự kiến (CHƯA là Canon)", established: "đã diễn ra", confirmed: "đã xác nhận", contradicted: "mâu thuẫn", superseded: "bị thay thế" };
    return '<div class="pc-tw"><table class="pc-t"><tr><th>Sự kiện</th><th>Nơi · người</th><th>Mô tả/Hệ quả</th><th>Trạng thái</th></tr>' + ev.map(e => '<tr><td class="pc-small">' + esc(e.eventId) + '</td><td class="pc-small">' + esc(e.location || "—") + ' · ' + esc((e.participants || []).join(", ")) + '</td><td class="pc-small">' + esc(e.eventDescription || "") + (e.consequence ? '<br>→ ' + esc(e.consequence) : "") + '</td><td class="pc-small">' + esc(L[e.status] || e.status) + '</td></tr>').join("") + '</table></div>';
  }
  function viewEnding() {
    const p = (g() && g().settings && g().settings.endingPolicy) || {}, en = (g() && g().ending) || null;
    return '<div class="pc-small">Đặt điểm kết cho chương sắp viết. <b>Kết cứng</b>: dừng NGAY sau sự kiện cuối (không cảnh/đoạn sau, không bù từ, không Viết Tiếp). <b>Kết mềm</b>: chỉ báo đã đạt/chưa. Cũng có thể ghi trong ô Gợi ý/Mệnh lệnh một dòng: <code>KẾT CỨNG: &lt;sự kiện cuối&gt;</code>.</div>'
      + '<label class="pc-small">Sự kiện cuối bắt buộc (requiredFinalEvent)</label><input id="igEv" class="pc-in" value="' + esc(p.requiredFinalEvent || "") + '">'
      + '<label class="pc-small">Cấm xuất hiện sau điểm kết (ngăn bằng dấu ;)</label><input id="igForb" class="pc-in" value="' + esc((p.forbiddenAfterEnding || []).join("; ")) + '">'
      + '<label class="pc-small">Chế độ</label><select id="igMode" class="pc-in"><option value="none">Không đặt</option><option value="soft"' + (p.softEnding ? " selected" : "") + '>Kết mềm</option><option value="hard"' + (p.hardEnding ? " selected" : "") + '>Kết cứng</option></select>'
      + '<label class="pc-small"><input type="checkbox" id="igEpi"' + (p.allowEpilogue ? " checked" : "") + '> Cho phép hậu kết ngắn (chỉ cắt phần bị cấm)</label>'
      + '<label class="pc-small"><input type="checkbox" id="igStory"' + (p.scope === "story" ? " checked" : "") + '> Áp dụng cho CẢ TRUYỆN (sau khi đạt, khóa viết tiếp)</label>'
      + '<div class="pc-row"><button class="btn" data-ig="end-save">💾 Lưu điểm kết</button><button class="btn" data-ig="end-clear">🗑 Bỏ điểm kết</button></div>'
      + (en ? '<div class="pc-card"><b>Kết quả chương ' + esc(en.chapter || "?") + ':</b> ' + esc({ reached: "đã đạt", trimmed: "đã đạt — đã cắt " + (en.removedWords || 0) + " từ sau điểm kết", not_reached: "CHƯA đạt" }[en.status] || en.status) + (en.removedTail ? '<details><summary class="pc-small">Xem phần đã cắt (có thể khôi phục thủ công)</summary><div class="pc-small">' + esc(en.removedTail) + '</div></details>' : "") + '</div>' : "");
  }
  function viewRules() {
    const g0 = g() || {}, sec = (g0.secrets || []).filter(s => s.source !== "plot"), tr = (g0.settings && g0.settings.travelRules) || [];
    return '<b>Bí mật / ranh giới tri thức</b><div class="pc-small">Mỗi dòng: <code>nội dung bí mật | người biết, … | người CHƯA biết, …</code></div>'
      + '<textarea id="igSec" class="pc-ta" rows="4">' + esc(sec.map(s => [s.text, (s.knownBy || []).join(", "), (s.unknownTo || []).join(", ")].join(" | ")).join("\n")) + '</textarea>'
      + '<b>Thời gian di chuyển tối thiểu</b><div class="pc-small">Mỗi dòng: <code>Nơi A | Nơi B | số giờ tối thiểu</code></div>'
      + '<textarea id="igTr" class="pc-ta" rows="3">' + esc(tr.map(r => [r.from, r.to, r.minHours].join(" | ")).join("\n")) + '</textarea>'
      + '<div class="pc-row"><button class="btn" data-ig="rules-save">💾 Lưu quy tắc</button></div>';
  }
  function render() {
    const root = $("integrityCenter"); if (!root) return;
    const v = { overview: viewOverview, warnings: viewWarnings, resource: viewResource, canon: viewCanon, ending: viewEnding, rules: viewRules }[UI.tab] || viewOverview;
    root.innerHTML = safe(head) + '<div class="pc-body">' + safe(v) + '</div>';
  }
  function onClick(ev) {
    const b = ev.target.closest("[data-ig]"); if (!b) return; const a = b.dataset.ig, id = b.dataset.id, done = m => { persist(); render(); if (m) setStatus(m, false); };
    if (a === "tab") { UI.tab = b.dataset.v; return render(); }
    if (a === "w-accept") { G.igSetWarningStatus(state, id, "accepted"); return done("Đã ghi nhận cảnh báo (không tự sửa Canon)."); }
    if (a === "w-dismiss") { G.igSetWarningStatus(state, id, "dismissed"); return done("Đã từ chối cảnh báo."); }
    if (a === "w-open") { G.igSetWarningStatus(state, id, "open"); return done(); }
    if (a === "i-lock") { const it = state.integrity.items[id]; G.igLockItem(state, id, !(it && it.locked)); return done(it && it.locked ? "Đã mở khóa vật dụng." : "Đã khóa Canon vật dụng — AI/đồng bộ không ghi đè."); }
    if (a === "inj-heal") { const x = state.integrity.injuries[id]; if (x && !x.locked) x.healed = !x.healed; return done(); }
    if (a === "end-save") { const m = ($("igMode") || {}).value; if (m === "none") { G.igSetEndingPolicy(state, null); return done("Đã bỏ điểm kết."); } const ev = (($("igEv") || {}).value || "").trim(); if (ev.length < 4) return setStatus("Nhập sự kiện cuối (ít nhất vài từ).", false); G.igSetEndingPolicy(state, { hardEnding: m === "hard", softEnding: m === "soft", requiredFinalEvent: ev, forbiddenAfterEnding: ($("igForb") || {}).value || "", allowEpilogue: !!($("igEpi") || {}).checked, scope: ($("igStory") || {}).checked ? "story" : "chapter" }); return done("Đã lưu điểm kết (" + (m === "hard" ? "cứng" : "mềm") + ")."); }
    if (a === "end-clear") { G.igSetEndingPolicy(state, null); return done("Đã bỏ điểm kết."); }
    if (a === "rules-save") {
      const ig = G.igEnsure(state);
      ig.secrets = ig.secrets.filter(s => s.source === "plot").concat((($("igSec") || {}).value || "").split("\n").map(l => l.split("|").map(x => x.trim())).filter(p => p[0]).map((p, i) => ({ id: "A" + (i + 1), text: p[0], knownBy: (p[1] || "").split(",").map(x => x.trim()).filter(Boolean), unknownTo: (p[2] || "").split(",").map(x => x.trim()).filter(Boolean), source: "author" })));
      ig.settings.travelRules = (($("igTr") || {}).value || "").split("\n").map(l => l.split("|").map(x => x.trim())).filter(p => p[0] && p[1] && Number(p[2]) > 0).map(p => ({ from: p[0], to: p[1], minHours: Number(p[2]) }));
      return done("Đã lưu quy tắc bí mật/di chuyển.");
    }
  }
  function onChange(ev) {
    const t = ev.target;
    if (t.id === "igEnable") { const ig = G.igEnsure(state); ig.settings.enabled = !!t.checked; persist(); return render(); }
    if (t.dataset && t.dataset.igSt) { const r = G.igEditItem(state, t.dataset.igSt, { status: t.value }); persist(); render(); setStatus(r ? "Đã sửa trạng thái vật dụng (đã xác nhận bởi tác giả)." : "Vật dụng đang khóa.", false); }
  }
  function init() { const root = $("integrityCenter"); if (!root) return; root.addEventListener("click", onClick); root.addEventListener("change", onChange); render(); }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init); else init();
  if (window.__XTA_HOOKS__) window.__XTA_HOOKS__.on("all", () => safe(render));
  window.__integrityUI = { render, UI };
})();
