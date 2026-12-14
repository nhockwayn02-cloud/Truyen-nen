# NÂNG CẤP V14.9.12 → V14.10.0

1. **Sao lưu:** trong app bấm *Xuất JSON/Backup* cho từng truyện; ghi lại deploy Netlify hiện tại (để rollback).
2. **Tải lên:** thay `app/`, `index.html`, `netlify/functions/`, `lib/` (có file mới `completion.js`, `cors.js`, `cost-guard.js`), `netlify.toml`, rồi deploy. Cần `npm install` (chỉ `@netlify/blobs`).
3. **Biến môi trường:** xem bảng trong `DEPLOY.md`. Tối thiểu production: `JOB_SECRET`, `APP_PASSCODE`, `ALLOWED_ORIGIN` (một hoặc nhiều origin cách nhau dấu phẩy), `ALLOWED_API_HOSTS`, `REQUIRE_HARDENED_SECURITY=1`. Không đặt `ALLOW_INSECURE_ENDPOINT` trên production.
4. **Làm mới trình duyệt** (tham số `?v=14.10.0` đã đổi) để nạp `client.js` mới. Dữ liệu truyện, storage key, định dạng backup/checkpoint không đổi (checkpoint cũ vẫn xác thực; checkpoint mới có thêm `storyId`).
5. **Hành vi mới cần biết:** chương nền chỉ hiện "Đã hoàn thành" khi đã xác minh Gate + hậu kỳ + Canon; chế độ nháp hiện "Đã có bản nháp"; hết ngân sách ⇒ tạm dừng và có thể Resume; nhập JSON lỗi schema bị chặn trước khi ghi.
6. **Kiểm tra sau deploy:** mở `/.netlify/functions/security-status`; viết thử một chương ngắn ở chế độ nháp rồi một chương nền.
7. **Rollback:** Netlify → Deploys → *Publish deploy* bản V14.9.12. Dữ liệu ở trình duyệt không bị ảnh hưởng. Các biến môi trường mới có thể để nguyên (không có tác dụng ở bản cũ).
8. **Chạy test cục bộ:** `npm test` (toàn bộ), `npm run test:unit` (bỏ E2E, ghi SKIP), `npm run test:strict` (E2E bắt buộc; thiếu môi trường ⇒ BLOCKED, exit≠0). E2E cần `npm run e2e:setup` (pip playwright + Chromium).
