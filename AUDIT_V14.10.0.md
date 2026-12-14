# AUDIT V14.10.0 — Professional · Reliability Edition

**Phạm vi kiểm chứng: MOCK/CỤC BỘ.** Môi trường: Linux x64, Node v22.23.5, Python 3.13 + Playwright + Chromium (cục bộ). Lệnh: `node tests/run-all.js` (cùng `node scripts/sync-shared.js --check`).

## Kết quả hồi quy đầy đủ (lần chạy cuối)
212 suite: **PASS 212 · FAIL 0 · SKIP 0 · BLOCKED 0** (358 s). Theo nhóm: Unit 128, Memory/Canon 36, Worker 14, E2E 14, Security 8, CostGuard 5, Model Routing 4, Integration 3 (nhóm do runner phân loại theo tên suite; chỉ để thống kê). Lần chạy giữa chừng có 4 rồi 2 FAIL; đã sửa mã (không hạ assertion) hoặc điều chỉnh assertion cấu trúc có công bố trong CHANGELOG_V14.10.0.md.

## Phát hiện thật đã xác minh trong mã V14.9.12 và đã sửa
1. Gate trượt vẫn để `completion.state=COMPLETE`; draft ghi `completionState: COMPLETE` không review; check bị chặn ngân sách vẫn COMPLETE.
2. Checkpoint của truyện khác được chấp nhận (nay gắn `storyId`).
3. `maxScenes` không có hiệu lực trong pipeline; CostGuard kiểm theo tổng ước tính, không reservation.
4. Hai bản chép riêng của quy tắc định tuyến 18+ (client/worker); AUTO nhận nhầm từ nghĩa thường ("cao trào", "bị đâm", "kích thích").
5. `ALLOWED_ORIGIN` nhiều giá trị bị trả nguyên chuỗi; strict vẫn cho tắt ghim IP bằng `ENDPOINT_PIN_IP=0`.
6. Components: viết tiếp có thể vượt 50% do sàn 200 token + tiêu đề; rule không thẻ không bao giờ được chọn.

## Chưa xác minh (NOT VERIFIED) — KHÔNG được xem là PASS
- Model thật (GLM/DeepSeek), chất lượng văn học, hiệu quả Components so với OFF.
- Netlify thật (runtime, Blobs, giới hạn 15 phút), DNS rebinding trên mạng thật, ghim IP trên runtime Netlify.
- Safari iPhone thật; hiển thị trạng thái mới trên thiết bị thật.
- Chi phí thật: mọi con số chi phí trong test là từ mock; CostGuard chỉ là kiểm soát nội bộ, không phải hạn mức cứng của nhà cung cấp.
- Hiệu năng/payload: chỉ đo bằng mock; chưa đo truyện hàng trăm chương thật.
- IndexedDB snapshot `<id>::prev`: logic thuần được test; hành vi trên trình duyệt thật chưa có E2E riêng.

## Giới hạn / nợ kỹ thuật
- `app/client.js` (~15k dòng), `shared/core.js`, worker (~9.7k dòng) vẫn lớn: **không tách module** trong đợt này (rủi ro lệch mirror/thứ tự load cao hơn lợi ích); đề xuất tách Model Router/Cost Guard/Checkpoint từng bước sau, mỗi bước có hồi quy.
- Nhánh `?token=` của job-status còn để tương thích; kế hoạch bỏ ở bản sau (hiện bị từ chối khi hardened/`REJECT_QUERY_TOKEN=1`).
- Phát hiện mâu thuẫn Outline↔Canon↔chương và kiểm tra "nhân vật ở nơi không thể có mặt" vẫn dựa trên kiểm tra sẵn có (`scripts/lib/continuity.js`, Gate); chưa thêm bộ phát hiện mới ngoài thứ tự timeline và nguồn gốc Memory.
- Mục Memory cũ (trước V14.10.0) hiển thị `legacy-unverified`, không tự nâng thành confirmed.
- Xung đột Components chỉ phát hiện theo khai báo/nhóm loại trừ/trùng nội dung; không suy luận mâu thuẫn ngữ nghĩa.
- Nội dung 18+: giữ nguyên age gate (mọi nhân vật ≥18) và giới hạn an toàn; không thay đổi.
