# TEST REPORT V14.11.1 — toàn bộ là mock/cục bộ/fixture (KHÔNG model thật, KHÔNG Safari iPhone thật, KHÔNG Netlify thật). Số liệu lấy từ lần chạy cuối trên mã đóng gói.

| Test | Kết quả | Ghi chú |
|---|---|---|
| Syntax (`node --check` core, worker, client) | PASS | không lỗi cú pháp |
| Sync (`node scripts/sync-shared.js --check`) | PASS | client + worker khớp `shared/core.js` |
| Unit (`node tests/run-all.js --skip-e2e` = `npm run test:unit`/`npm test`) | PASS — 203 PASS · 0 FAIL · 17 SKIP · 0 BLOCKED · 0 TIMEOUT | 17 SKIP = 17 suite E2E bị bỏ CÓ CHỦ ĐÍCH bằng `--skip-e2e` (12 Python + 5 suite E2E dựa trên JS/Playwright); SKIP không tính PASS |
| E2E (`--only-e2e`, Playwright + Chromium có sẵn trong môi trường này) | PASS — 17/17 suite E2E thật PASS | môi trường: python 3.13, playwright (node 1.63 + python) và chromium đều có; viewport iPhone là giả lập, không phải Safari thật |
| Toàn bộ (`node tests/run-all.js` = `npm run test:all`) | PASS — **220/220**, 0 FAIL, 0 TIMEOUT, 0 SKIP, 0 BLOCKED | 396 giây; trước đó V14.11.0 là 218 suite (thêm 2) |
| Scene Lifecycle (hot, V14.11.0) | PASS — 11 | `v14_11_0_scene_lifecycle` |
| Scene Lifecycle non-hot + Plan/Writer/Embodiment (V14.11.1) | PASS — 19 (14 ca bắt buộc + 5 ca A–E) | `v14_11_1_scene_lifecycle_nonhot` |
| Client/Worker parity | PASS — 19 | `v14_11_0_client_worker_parity` (mở rộng V14.11.1) + sync check |
| Test runner (phân loại/skip/TIMEOUT/dependency) | PASS — 7 | `v14_11_1_runner_classification`; `v14_9_12_runner_v2` cũng PASS |
| Regression (các suite còn lại) | PASS | gồm Hot Finish, Continuation, Worker Resume, Prompt Optimizer, Character Lock, Canon, Memory, Background/Local, Continue, Regenerate |
| ZIP integrity | xem mục cuối | |
| Build / Lint | N/A | dự án không có script build/lint |

## Ba tình huống rủi ro cao
Dừng chủ ý cuối chương, nối sang chương mới, timeout Worker + resume: PASS (V14.11.0 test 1a–3c vẫn PASS; V14.11.1 test 3, 9, 11 mở rộng cho cảnh KHÔNG nóng, kể cả chương sau nối từ `adaptiveStats.chapterLifecycle` đã lưu và resume giữ lifecycle từ checkpoint).

## Kiểm chứng test có tác dụng (mutation)
Phá thử `sceneFlowIntent` (luôn trả 'none') → test 1, 2, 3, 4, 9, 11 FAIL; ở V14.11.0 phá gating/nối scene → test 1b, 2b FAIL. Đã khôi phục và sync lại OK.

## Test cũ được điều chỉnh (có lý do, không xóa test)
v14_9_12 (timeout nay là trạng thái TIMEOUT), v14_7_40 (thang khuất phục trả rỗng), v14_7_17 (plan không còn cung cố định), v14_10_4 & v14_9_4 (guard có điều kiện thay "TUYỆT ĐỐI"; gating `flowIntent`; `chapterEndsUnfinished`), v14_7_15 & v14_9_3 (bỏ ép "mỗi scene thêm chi tiết thân thể mới"), v14_11_0 parity (danh sách hàm). Test mới tự gắn `// @suite unit` vì chứa chuỗi fixture `require('playwright')`.

## Chưa thể xác minh (BLOCKED/không thực hiện)
- Chất lượng sinh văn bằng model API thật và so sánh V14.11.0 vs V14.11.1: chưa chạy (không có key; gọi model tốn phí cần bạn cho phép). Test A–F là fixture/prompt-structure.
- Lỗi "npm test timeout ở V14.8.6 Worker Reliability" trên máy bạn: không tái hiện được (suite này ~11 giây ở đây).
- Safari iPhone thật, Netlify thật, DNS thật, đo hiệu năng thật.
