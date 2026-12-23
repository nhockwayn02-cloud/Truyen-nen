# TEST REPORT V14.11.0 (toàn bộ là mock/cục bộ — KHÔNG gọi model thật, không Safari iPhone thật, không Netlify thật)

| Lệnh | Kết quả |
|---|---|
| `node scripts/sync-shared.js --check` | OK (client, worker khớp `shared/core.js`) |
| `node tests/run-all.js` (gồm E2E Playwright mock, viewport iPhone giả lập) | **218/218 suite PASS · FAIL 0 · SKIP 0 · BLOCKED 0** |
| `node tests/v14_11_0_scene_lifecycle.test.js` | 11 PASS, 0 FAIL |
| `node tests/v14_11_0_client_worker_parity.test.js` | 14 PASS |
| `node --check shared/core.js` | OK |
| Build / Lint | Dự án không có bước build/lint riêng (không script `build`/`lint` trong package.json) → N/A, không tính PASS |

Phạm vi so với V14.10.4: 216 → 218 suite (thêm 2). Không xóa test cũ.

## Ba tình huống trọng tâm
| Tình huống | Test | Kết quả |
|---|---|---|
| Cảnh chủ động dừng ở cuối chương | 1a (Outline ghi "còn tiếp"), 1b (không ghi gì, dừng sạch), 1d (bị cắt nhưng tác giả ghi còn tiếp) | PASS: 0 lượt Hot Finish, chương hoàn tất, không bịa cao trào, đoạn dừng giữ nguyên |
| Cảnh bị cắt thật | 1c (`finish_reason=length`) | PASS: đúng 1 lượt phục hồi |
| Cảnh tiếp sang chương mới / scene kế | 2a (chương mới), 2b (scene kế cùng chương), 2c (cảnh đã khép không bị nối) | PASS: scene mở đầu nhận luật nối, cấm tóm tắt lại; không luật khép trọn; cảnh đã khép không bị viết tiếp |
| Timeout Background Worker | 3a (API 504 giữa scene), 3b (resume), 3c (hết giờ job → PAUSED + resume) | PASS: giữ checkpoint kèm lifecycle, resume không lập plan lại, không lặp scene, không dựng kết giả |

Kiểm chứng test không "vô tác dụng": phá thử code (gỡ điều kiện `INTERRUPTED`, gỡ cờ nối scene kế) → test 1b và 2b FAIL như kỳ vọng; đã khôi phục và sync lại OK.

## Test cũ được điều chỉnh (có lý do)
- `v14_7_53`: Hot Finish nay chỉ chạy khi cảnh bị cắt thật → ca "mở" dùng `finish_reason=length`; thêm ca dừng sạch (0 lượt ép). Không xóa assertion về luật khép trọn ở lượt phục hồi.
- `v14_7_16`: bỏ kiểm tỷ lệ nội tâm 1/4–1/3 (master prompt: không ép tỷ lệ); thêm kiểm "không còn tỷ lệ".
- `v14_7_17`: bỏ kiểm cung kháng cự→phản bội→điểm gãy (thay bằng gợi ý đồng thuận, nguyên tắc 12); giữ kiểm trì hoãn/pacing.
- `v14_10_4`: điều kiện gating mới (`lcPre`).

## Chưa thực hiện được
- Phần VIII (chấm 8 tiêu chí V14.10.4 vs V14.11.0 bằng model API thật): **chưa chạy**, không có API key trong môi trường này. Không có điểm số nào được ghi.
- Safari iPhone thật, Netlify thật, DNS rebinding, đo tốc độ khởi động/bộ nhớ thật: chưa kiểm.
