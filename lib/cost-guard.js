/* V14.10.0 — CostGuard dùng chung (worker + Live Test): RESERVATION / SETTLEMENT, an toàn khi chạy đồng thời.
   - reserve(): giữ chỗ TRƯỚC mỗi request (ước lượng input + trần output). Tổng "đã dùng" = request đã settle (usage THỰC nếu có, nếu thiếu → ước lượng bảo thủ) + mọi reservation đang bay.
   - settle(): thay reservation bằng usage thực (nếu provider trả); thiếu usage → giữ ước lượng bảo thủ và đánh dấu ESTIMATED; request lỗi không rõ kết cục (timeout/5xx/mạng) vẫn bị tính (có thể đã phát sinh phí); bị từ chối rõ ràng 4xx → không tính.
   - Khóa: chạm trần bất kỳ → locked=true, MỌI reserve sau đó bị từ chối (kể cả request nhỏ hơn). JS đơn luồng + reserve đồng bộ ⇒ không có race giữa kiểm tra và giữ chỗ.
   TRUNG THỰC: đây là kiểm soát NỘI BỘ dựa trên ước lượng (ký tự/3.2) và usage provider báo; KHÔNG phải hard spending limit của nhà cung cấp. Hãy đặt hạn mức chi tiêu ngay trên tài khoản API. */
const estTokens = (chars) => Math.ceil(Number(chars || 0) / 3.2);
const validPrice = (p) => Number.isFinite(p) && p >= 0;
const num = (x) => { const n = Number(x); return Number.isFinite(n) && n >= 0 && x !== "" && x != null && x !== true ? n : null; };
const round = (x) => Math.round(x * 1e6) / 1e6;
class CostGuard {
  constructor(limits, prices) {
    const L = limits || {}; this.limits = { maxUsd: num(L.maxUsd), maxRequests: num(L.maxRequests), maxInputTokens: num(L.maxInputTokens), maxOutputTokens: num(L.maxOutputTokens), maxChapters: num(L.maxChapters), maxScenes: num(L.maxScenes) };
    const P = prices || {}; this.priceIn = Number(P.perMIn); this.priceOut = Number(P.perMOut); this.priceKnown = validPrice(this.priceIn) && validPrice(this.priceOut);
    this.settled = { requests: 0, in: 0, out: 0, usd: 0, actIn: 0, actOut: 0, actUsd: 0, usageMissing: 0, estimatedOnly: 0 }; this.open = new Map(); this.seq = 0; this.log = []; this.stopped = null; this.locked = false;
  }
  _usd(i, o) { return this.priceKnown ? (i * this.priceIn + o * this.priceOut) / 1e6 : null; }
  _totals() { let r = this.settled.requests, i = this.settled.in, o = this.settled.out, u = this.settled.usd; for (const x of this.open.values()) { r++; i += x.estIn; o += x.maxOut; if (this.priceKnown) u += this._usd(x.estIn, x.maxOut); } return { r, i, o, u }; }
  _why(estIn, maxOut) {
    const L = this.limits, t = this._totals(); const eo = Math.max(0, Number(maxOut) || 0), ei = Math.max(0, Number(estIn) || 0);
    if (this.locked) return "ngân sách đã bị khóa (" + (this.stopped && this.stopped.reason) + ")";
    if (L.maxRequests != null && t.r + 1 > L.maxRequests) return "vượt --max-requests (" + L.maxRequests + ")";
    if (L.maxInputTokens != null && t.i + ei > L.maxInputTokens) return "vượt --max-input-tokens (" + L.maxInputTokens + ")";
    if (L.maxOutputTokens != null && t.o + eo > L.maxOutputTokens) return "vượt --max-output-tokens (" + L.maxOutputTokens + ")";
    if (L.maxUsd != null) { if (!this.priceKnown) return "--max-usd được đặt nhưng không có giá hợp lệ → không thể bảo đảm ngân sách"; if (t.u + this._usd(ei, eo) > L.maxUsd + 1e-12) return "vượt --max-usd (" + L.maxUsd + ")"; }
    return null;
  }
  /* Giữ chỗ. Trả {ok, id} hoặc {ok:false, reason}. Từ chối ⇒ khóa vĩnh viễn. */
  reserve(estIn, maxOut, tag) {
    const why = this._why(estIn, maxOut);
    if (why) { if (!this.locked) { this.locked = true; this.stopped = { tag: tag || "", reason: why }; } return { ok: false, reason: why, locked: true }; }
    const id = ++this.seq; this.open.set(id, { estIn: Math.max(0, Number(estIn) || 0), maxOut: Math.max(0, Number(maxOut) || 0), tag: tag || "" }); return { ok: true, id };
  }
  /* Chốt: usage {in,out} | null; opts.failed + opts.status. */
  settle(id, usage, opts) {
    const r = this.open.get(id); if (!r) return; this.open.delete(id); opts = opts || {}; const s = this.settled;
    const hasU = usage && Number.isFinite(usage.in) && Number.isFinite(usage.out);
    if (opts.failed && !hasU && Number.isFinite(opts.status) && opts.status >= 400 && opts.status < 500 && opts.status !== 408 && opts.status !== 429 === true) { this.log.push({ tag: r.tag, estIn: r.estIn, charged: false, status: opts.status }); return; }   // bị từ chối rõ ràng, chưa sinh phí
    s.requests++;
    if (hasU) { s.in += usage.in; s.out += usage.out; s.actIn += usage.in; s.actOut += usage.out; if (this.priceKnown) { const u = this._usd(usage.in, usage.out); s.usd += u; s.actUsd += u; } }
    else { s.in += r.estIn; s.out += r.maxOut; if (this.priceKnown) s.usd += this._usd(r.estIn, r.maxOut); s.usageMissing++; s.estimatedOnly++; }
    this.log.push({ tag: r.tag, estIn: r.estIn, maxOut: r.maxOut, usage: hasU ? usage : null, failed: !!opts.failed });
    /* Sau khi có số thực, nếu đã vượt trần thì khóa luôn (không đợi request kế tiếp). */
    const L = this.limits, t = this._totals(); if (!this.locked && ((L.maxUsd != null && this.priceKnown && t.u > L.maxUsd + 1e-12) || (L.maxInputTokens != null && t.i > L.maxInputTokens) || (L.maxOutputTokens != null && t.o > L.maxOutputTokens) || (L.maxRequests != null && t.r >= L.maxRequests && false))) { this.locked = true; this.stopped = { tag: r.tag, reason: "đã chạm trần sau khi chốt usage" }; }
  }
  /* Tương thích V14.9.12 */
  check(estIn, maxOut, tag) { const why = this._why(estIn, maxOut); if (why) { if (!this.locked) { this.locked = true; this.stopped = { tag: tag || "", reason: why }; } return { ok: false, reason: why }; } return { ok: true, estUsd: this._usd(estIn, maxOut) }; }
  record(estIn, maxOut, usage, tag) { const r = this.reserve(estIn, maxOut, tag); if (r.ok) this.settle(r.id, usage); else { /* ghi nhận kể cả khi vượt: request đã được gửi bởi bên gọi */ this.open.set(-1, { estIn, maxOut, tag }); this.settle(-1, usage); } }
  chapterAllowed(n) { return this.limits.maxChapters == null || n <= this.limits.maxChapters; }
  sceneAllowed(n) { return this.limits.maxScenes == null || n <= this.limits.maxScenes; }
  report() {
    const s = this.settled, t = this._totals(), done = s.requests > 0, allU = done && s.usageMissing === 0;
    const costState = !this.priceKnown ? "UNKNOWN (không có giá hợp lệ)" : !done ? "NONE (chưa gọi)" : allU ? "ACTUAL (theo usage provider trả)" : "ESTIMATED (provider thiếu usage ở " + s.usageMissing + "/" + s.requests + " request; dùng ước lượng bảo thủ cho phần thiếu)";
    const errPct = allU && (s.actIn + s.actOut) > 0 ? Math.round(((this.log.reduce((n, x) => n + (x.estIn || 0) + (x.maxOut || 0), 0)) - (s.actIn + s.actOut)) / (s.actIn + s.actOut) * 1000) / 10 : null;
    return { requests: s.requests, openReservations: this.open.size, settledInputTokens: s.in, settledOutputTokens: s.out, actualInputTokens: allU ? s.actIn : null, actualOutputTokens: allU ? s.actOut : null, usdCommittedConservative: this.priceKnown ? round(s.usd) : null, actualUsd: allU && this.priceKnown ? round(s.actUsd) : null, usdWithOpenReservations: this.priceKnown ? round(t.u) : null, costState, estimateVsActualErrorPct: errPct, errorNote: errPct == null ? "không tính được sai số (thiếu usage thực)" : "ước lượng (input + trần output) so với thực tế: " + errPct + "%", locked: this.locked, stopped: this.stopped, limits: this.limits, usageMissingRequests: s.usageMissing, disclaimer: "Kiểm soát nội bộ dựa trên ước lượng; KHÔNG thay cho hạn mức chi tiêu cứng của nhà cung cấp API." };
  }
}
module.exports = { CostGuard, estTokens };
