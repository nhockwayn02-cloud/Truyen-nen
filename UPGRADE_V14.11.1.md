# UPGRADE V14.11.1

1. **Backup**: dùng Backup/Export dữ liệu truyện trong app (không chia sẻ file xuất — có thể chứa API key). Giữ nguyên thư mục triển khai V14.11.0.
2. **Thay thế phiên bản**: upload đè `app/`, `netlify/functions/`, `lib/`, `netlify.toml`, `index.html` từ `Xuong-Truyen-V14.11.1-Professional.zip`. Không đổi định dạng lưu trữ, không dependency chạy production mới (Playwright chỉ là `devDependencies` cho test).
3. **Giữ dữ liệu/cấu hình**: truyện, API key, model, endpoint nằm trong trình duyệt/IndexedDB nên không mất; không cần nhập lại. Hard-refresh một lần để nhận `client.js?v=14.11.1` (tránh Client cũ + Worker mới).
4. **Deploy**: Netlify theo cấu trúc hiện tại (GitHub → Netlify, `netlify.toml` giữ nguyên).
5. **Kiểm sau deploy**: (a) viết thử 1 chương ngắn bằng nút Local; (b) 1 chương nền; (c) thử Continue/Regenerate; (d) mở một dự án V14.11.0/cũ, xác nhận chương cũ đọc bình thường (trường mới chỉ thêm).
6. **Rollback**: Netlify → Deploys → Publish deploy bản V14.11.0, hoặc upload lại bộ file V14.11.0. Dữ liệu tương thích hai chiều (trường `lifecycleReason`/`chapterLifecycle*` bị bản cũ bỏ qua).
7. **Chạy test ở máy bạn**: `npm test` (= unit, không cần trình duyệt); `npm run test:e2e` cần `npm install && npx playwright install chromium` (JS) và `python3 -m pip install -r requirements-e2e.txt && python3 -m playwright install chromium` (Python); `npm run test:all` chạy tất cả; E2E thiếu môi trường được ghi SKIP/BLOCKED, không tính PASS; suite chạy quá hạn ghi TIMEOUT (`--timeout=<giây>`).
8. **Lưu ý dùng**: muốn một cảnh (kể cả đối thoại/điều tra) kéo sang scene/chương sau, ghi rõ trong Outline/Kế hoạch ("chưa kết thúc, nối tiếp chương sau", "chưa có kết luận", "giai đoạn 2/3"); muốn chuyển cảnh, ghi "kết thúc cuộc đối thoại, chuyển sang <địa điểm>".
