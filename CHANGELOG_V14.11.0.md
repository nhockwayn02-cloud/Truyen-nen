# CHANGELOG V14.11.0 — Natural Scene Engine (Hybrid)

- **Scene Lifecycle** (`classifySceneLifecycle`, `SCENE_LIFECYCLE`): phân biệt Generation Completion với Narrative Completion — ACTIVE/PAUSED/CONTINUABLE/COMPLETED/INTERRUPTED. Chỉ INTERRUPTED (token cắt, timeout, lỗi API, suy biến, đuôi cụt, rỗng) mới cần phục hồi. Lưu `lifecycle` vào state từng scene (checkpoint, additive), telemetry scene và `stats.chapterLifecycle`.
- **Hot Finish** chỉ chạy khi scene INTERRUPTED + cảnh nóng chưa cao trào + tác giả không ghi "còn tiếp". Không còn chạy chỉ vì `hotActOpen()` true hay vì "không phải scene cuối" (thay điều kiện của V14.10.4).
- Scene kế trong cùng chương nhận `UNFINISHED_PREV_SCENE_RULE` khi scene trước CONTINUABLE/PAUSED; scene đầu chương mới vẫn nhận `UNFINISHED_SCENE_RULE` (V14.10.4).
- **Natural Scene Engine**: khối `NATURAL_SCENE_ENGINE_BLOCK` (4 mức ưu tiên + nguyên tắc viết tự nhiên) chèn một nguồn duy nhất vào prompt scene cho cả Client và Worker.
- `EROTIC_ACTION_CRAFT` / `EROTIC_INNER_CRAFT` / `EROTIC_ARC_PACING_CRAFT` chuyển từ luật cứng sang gợi ý tay nghề tùy ngữ cảnh: bỏ ép đủ 5 lớp mỗi hành động, ép tỷ lệ nội tâm 1/4–1/3, ép nội tâm hai phía, cung cảm xúc cố định. Cung "kháng cự → cơ thể phản bội → điểm gãy → day dứt" được thay bằng gợi ý trong khung đồng thuận (phản ứng cơ thể không thay cho đồng thuận).
- Test điều chỉnh (có lý do, không xóa): v14_7_53 (Hot Finish chỉ khi cảnh bị cắt thật; thêm ca dừng sạch → 0 lượt ép), v14_7_16 (bỏ kiểm tỷ lệ 1/4–1/3), v14_7_17 (kiểm gợi ý + đồng thuận thay cung cố định), v14_10_4 (điều kiện gating mới).
- Mới: `v14_11_0_scene_lifecycle.test.js` (11 PASS), `v14_11_0_client_worker_parity.test.js` (14 PASS).
- Không đổi: sàn 2000 từ cảnh nóng (theo từng chương), Hot Finish 4000 token, khóa tuổi 18+, Memory L0–L5, Strict Completion, định dạng Checkpoint/Backup (chỉ thêm trường), storage keys.


## File đã thay đổi
- `shared/core.js` (nguồn chuẩn) → đồng bộ sang `app/client.js` và khối `SHARED-CORE` của `netlify/functions/write-chapter-background.js` bằng `scripts/sync-shared.js`.
- `tests/`: thêm `v14_11_0_scene_lifecycle.test.js`, `v14_11_0_client_worker_parity.test.js`; sửa có lý do `v14_7_53`, `v14_7_16`, `v14_7_17`, `v14_10_4`; đăng ký trong `tests/run-all.js`.
- `package.json`, `index.html`, `README.md`, `CHANGELOG.md`: nâng nhãn phiên bản.

## Logic cũ được giữ / thay thế
- Giữ: Hot Finish (làm cơ chế phục hồi), `HOT_SCENE_FINISH_RULE` (= luật khép trọn cũ, chỉ dùng ở lượt phục hồi), salvage khi model sụp, Scene Continuation, checkpoint HMAC + resume, sàn 2000 từ, Hot Finish 4000 token.
- Thay: điều kiện kích hoạt Hot Finish (từ "hotActOpen và không phải scene cuối" sang "INTERRUPTED"); ba khối tay nghề 18+ (từ luật cứng sang gợi ý).

## Cần chú ý khi nâng cấp
- Không đổi định dạng lưu trữ. `lifecycle` chỉ là trường thêm trong state scene/telemetry; bản cũ đọc bỏ qua được.
- Cảnh nóng dừng sạch giữa hành vi sẽ KHÔNG còn bị tự viết thêm cao trào. Muốn chắc chắn có cao trào, ghi "kết bằng cao trào" trong Outline/Kế hoạch.
