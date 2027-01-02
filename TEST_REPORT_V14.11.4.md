# TEST REPORT V14.11.4 — (mock / tĩnh / Chromium giả lập; KHÔNG dùng model thật, Safari iPhone thật, Netlify thật, DNS thật)

## Tổng
- `node tests/run-all.js --skip-e2e`: **210 PASS · 0 FAIL · 19 SKIP · 0 BLOCKED · 0 TIMEOUT** (229 suite). SKIP = E2E Python/trình duyệt bị `--skip-e2e`.
- Chạy riêng trình duyệt Chromium (iPhone giả lập): `v14_11_4_integrity_ui_browser` **15 PASS**; `v14_11_2_plot_ui_browser` **16 PASS** (hồi quy).
- `sync-shared --check` OK; `node --check` OK (core, client, worker, integrity-ui).

## Test mới
| Suite | Kết quả | Nội dung |
|---|---|---|
| v14_11_4_integrity | 29 PASS | A Ending (parse, cắt, soft, epilogue, gate Continue/Top-up, chính sách theo chương, dùng một lần) · B Vật dụng · C Thương tích · D Tri thức · E Di chuyển · F Nhân quả/tài nguyên số · G Người chết · H Event Ledger, áp dụng/idempotent/regenerate/khóa/confirm/migration/prompt · I Pipeline (hard stop, Regenerate, soft, không thêm API call, snapshot) · J tích hợp client/worker |
| v14_11_4_adversarial | 5/5 PASS | 5 tình huống có đầu vào / mong đợi / thực tế (xem bên dưới) |
| v14_11_4_worker_integrity | 3 PASS | Background (worker thật + mock model): kết cứng 1/3 scene, không thêm API call, nhận sổ Canon |
| v14_11_4_integrity_ui_browser | 15 PASS | UI thật: từ chối/chấp nhận, khóa, sửa tay, điểm kết, quy tắc, reload IndexedDB, migration bản ghi cũ, không tràn ngang |

## Tình huống truyện mô phỏng (thực tế)
1. **Bí mật** — Hà biết/Lan chưa biết, scene 2 Lan nói ra → prompt có ràng buộc; hậu kiểm: 1 × P1 knowledge_leak ở S2. PASS
2. **Thương tích** — ch1 Lan gãy chân; ch2 (a) chạy bình thường → P1; (b) chạy nhưng chịu đau → 0 cảnh báo; prompt ch2 có ràng buộc. PASS
3. **Vật dụng trên bàn** — ch1 đặt chìa khóa lên bàn; ch2 xoay chìa khóa không cầm lên → P2; prompt ghi "ĐÃ ĐẶT". PASS
4. **Di chuyển** — luật Hà Nội↔Sài Gòn ≥20h: "Mười phút sau" → P1 ở S2; "Hai ngày sau" → 0. PASS
5. **Kết cứng mọi đường** — pipeline (Local/Regenerate) ×2 dừng ở scene 2, không continuation/top-up, cắt phần sau; gate Continue = chặn (dù Gợi ý đã sang chương sau); gate Top-up = chặn; Local-legacy cắt. Background: worker thật dừng sau 1/3 scene (W1). PASS

## Test cũ đã điều chỉnh
Không sửa/xóa/nới assertion cũ. Hai test cũ bám chuỗi mã nên mã mới được viết để giữ nguyên chuỗi đó (`v13_adaptive_scene`, `v14_5_15_scene_telemetry`); `v12_32_14` đòi CHANGELOG/README ghi V14.11.4 → đã ghi.

## BLOCKED / chưa kiểm chứng / chưa làm
- **BLOCKED**: hành vi model thật (model có tôn trọng khối "TOÀN VẸN TRUYỆN" không), Safari iPhone thật, Netlify/Blobs thật, DNS.
- **Chưa làm** (xem AUDIT): Character State Transition đầy đủ, quan hệ đổi dần/tính cách ổn định, "một người ở hai nơi cùng lúc", năng lượng/mệt mỏi, Test B (Character) chỉ phủ phần trạng thái lưu/nạp, không phủ tính cách/quan hệ.
- Độ chính xác (sót/báo nhầm) của luật từ khóa chưa đo trên truyện thật.
