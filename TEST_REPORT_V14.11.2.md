# TEST REPORT V14.11.2
**Phạm vi: toàn bộ kiểm thử là mock/fixture/tĩnh. KHÔNG có model thật, KHÔNG Safari iPhone thật, KHÔNG Netlify thật, KHÔNG DNS thật.** E2E dùng Chromium (Playwright) giả lập iPhone 13 với endpoint mock.

## Kết quả `node tests/run-all.js` (đầy đủ)
PASS 224 · FAIL 0 · SKIP 0 · BLOCKED 0 · TIMEOUT 0 (426.7s). Nhóm: Unit 133, E2E 18, Memory/Canon 36, Worker 16, Security 8, CostGuard 5, Integration 4, Model Routing 4.
(V14.11.1: 220 → V14.11.2: 224 = +4 suite mới.)

## Suite mới
- plot_core: 21 PASS (indexing nhiều lô/coverage/resume/không báo hoàn tất giả, khóa, retrieval 17/23/42→50, bí mật, ngân sách, evolution có bằng chứng, idempotent, revert).
- worker_plot: PASS (prompt job thật chứa khối Plot, snapshot cô lập, hash Client=Worker, khóa hồ sơ ở Worker, truyện cũ không có plotContext).
- plot_ui_browser: 16 PASS (iPhone giả lập, không tràn ngang, nút ≥36px, khóa qua UI, reload, migration, backup).
- creative_freedom: 6 PASS.

## Assertion test cũ đã điều chỉnh (không xóa, có lý do)
| Suite | Lý do |
|---|---|
| v14_7_31_novel_craft (2) | "THAY ĐỔI QUAN HỆ" không còn bắt buộc → kiểm "không bắt buộc" |
| v14_7_41_calibration | Sổ leo thang đổi thành "SỔ THAM KHẢO ĐA DẠNG", bỏ "phải thêm ÍT NHẤT" |
| v14_9_3_hot_variety_appearance | "BẤT NGỜ THỂ XÁC"→"GỢI Ý CHI TIẾT THỂ XÁC"; chênh lệch quyền lực chỉ khi truyện đã thiết lập |
| v12_32_5_progress_memory | stagnation thành cảnh báo mềm, không HARD_FAIL |
| v12_32_18_arc_outline | arcStall thành cảnh báo mềm |
Các assertion V14.11.1 đã điều chỉnh trước đó giữ nguyên như báo cáo V14.11.1.

## Không kiểm chứng được
Chất lượng index/evolution với model thật; Safari iPhone thật; Netlify thật; DNS rebinding.
