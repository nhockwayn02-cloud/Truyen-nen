# MIGRATION NOTES — V14.11.3 → V14.11.4

**Bản chất:** thay đổi *additive*. Không đổi schema cũ, khóa lưu trữ, định dạng Checkpoint/Backup, Character DB, Memory L0–L5.

| Hạng mục | Thay đổi |
|---|---|
| Dữ liệu truyện | Thêm trường tùy chọn `state.integrity` (schema 1). Truyện cũ **không có** trường này vẫn chạy như V14.11.3; trường chỉ được tạo khi sinh chương đầu tiên sau nâng cấp hoặc khi tác giả đặt quy tắc. |
| Chương | Thêm tùy chọn `chapter.endingPolicy`, `chapter.adaptiveStats.integrity` (tự thu gọn sau khi áp vào sổ). Chương cũ không có vẫn hợp lệ. |
| Lưu/nạp | `buildChapterData` / `hydrateFromRecord` mang thêm `integrity` (thiếu → bỏ qua). Đã test sao lưu/nạp lại và bản ghi thiếu `integrity` (trình duyệt thật). |
| Job nền | `storyBlob.integrity` (bản gọn, không gửi lịch sử). Worker cũ bỏ qua khóa lạ; Worker mới với job cũ không có khóa chạy bình thường. |
| Backup trước migration | **Không có bước migration phá hủy** nên không cần ghi đè dữ liệu cũ. Vẫn nên dùng "Sao lưu" sẵn có trước khi nâng cấp. Không tự xóa dữ liệu không tương thích. |
| Quay lui | Xóa `state.integrity` (hoặc tắt công tắc "Bật kiểm tra toàn vẹn") đưa hành vi về V14.11.3. Bản V14.11.3 đọc dữ liệu mới bình thường (bỏ qua trường lạ). |
| Regenerate | Mỗi chương áp vào sổ có ảnh chụp trạng thái TRƯỚC chương (giữ 10 chương gần nhất, idempotent theo chữ ký). Viết lại chương N dùng ảnh chụp trước N. Ngoài 10 chương gần nhất: dùng trạng thái hiện tại (giới hạn đã biết). |

**Upload lên Netlify:** `app/`, `netlify/functions/`, `lib/`, `netlify.toml`, `index.html` (có file mới `app/integrity-ui.js`). Sau đó làm mới cứng trình duyệt (iPhone: xóa dữ liệu website hoặc mở tab riêng tư một lần).
