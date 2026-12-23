# UPGRADE V14.11.0

1. **Sao lưu trước**: trong app dùng Backup/Export dữ liệu truyện (không chia sẻ file xuất: nó có thể chứa API key). Giữ nguyên thư mục triển khai cũ (V14.10.4) làm bản quay lại.
2. **Triển khai**: upload đè `app/`, `netlify/functions/`, `lib/`, `netlify.toml` và `index.html` từ `Xuong-Truyen-V14.11.0-Professional.zip`. Không có thay đổi định dạng lưu trữ, không có dependency mới.
3. **Giữ cấu hình API và dữ liệu truyện**: lưu ở trình duyệt (localStorage/IndexedDB) nên không mất khi đổi bản; không cần nhập lại API key. Hard-refresh một lần (xóa cache) để nhận `client.js?v=14.11.0`, tránh client cũ + worker mới.
4. **Kiểm nhanh sau nâng cấp**: viết thử một chương ngắn (Local) và một chương nền; xem chương có chạy bình thường, nút Continue/Regenerate vẫn hoạt động.
5. **Quay lại V14.10.4**: upload lại bộ file V14.10.4 (hoặc deploy cũ trong Netlify → Deploys → Publish deploy). Dữ liệu tương thích hai chiều vì `lifecycle` chỉ là trường thêm; bản cũ bỏ qua.
6. **Lưu ý dùng**: muốn một cảnh nóng kéo qua nhiều chương, ghi trong Outline/Kế hoạch ("chưa kết thúc, nối tiếp chương sau" / "giai đoạn 2/3"). Muốn chắc chắn có cao trào, ghi "kết bằng cao trào".
