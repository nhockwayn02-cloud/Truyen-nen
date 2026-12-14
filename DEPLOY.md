# Hướng dẫn deploy Xưởng Truyện AI (GitHub + Netlify)

## 0. Trước khi làm
- Cần tài khoản GitHub, Netlify và API key OpenRouter.
- **Background Functions cần gói Netlify trả phí.** Gói free vẫn dùng được app, nhưng nút "viết nền" có thể không chạy. Khi đó viết trực tiếp trên trình duyệt (giữ màn hình sáng).
- Gốc repo phải chứa `index.html`, `netlify.toml`, thư mục `app/` (chứa `client.js`, nếu thiếu app sẽ trắng trang) và thư mục `netlify/`. Zip tải từ GitHub có thêm thư mục bọc ngoài `Truyen-nen-main/`: hãy upload **nội dung bên trong**, đừng upload thư mục bọc.

## 1. Đưa code lên GitHub
1. Tạo repo mới (nên để **Private**, vì truyện 18+).
2. Upload toàn bộ nội dung đã giải nén vào gốc repo.
3. Gói zip này **không kèm** thư mục `.github`. Nếu repo của bạn đã có workflow `.github/workflows/unzip.yml` (tự giải nén file `.zip` ở gốc repo, chỉ cần khi upload zip qua iPhone) thì cứ giữ nguyên, đừng xóa. Nếu chưa có, hãy giải nén zip trên máy rồi upload nội dung bên trong.

## 2. Nối Netlify
1. Netlify → Add new site → Import from Git → chọn repo.
2. Build command để trống, Publish directory là `.` (đã có trong `netlify.toml`).
3. Bấm Deploy.

## 3. Đặt biến môi trường (bắt buộc cho bảo mật)
Site configuration → Environment variables, thêm:

| Biến | Giá trị |
|---|---|
| `JOB_SECRET` | chuỗi ngẫu nhiên ≥ 32 ký tự (tạo bằng `openssl rand -hex 32`) |
| `APP_PASSCODE` | mật khẩu riêng của bạn |
| `ALLOWED_ORIGIN` | địa chỉ site, ví dụ `https://ten-site.netlify.app` (không dấu `/` cuối) |
| `ALLOWED_API_HOSTS` | `openrouter.ai` |
| `REQUIRE_HARDENED_SECURITY` | `1` |

Sau đó bấm **Trigger deploy → Deploy site** để biến có hiệu lực.

## 4. Kiểm tra sau deploy
1. Mở `https://ten-site.netlify.app/tests/core.test.js`: phải ra **404**.
2. Trong app, thẻ Bảo mật deployment → **Kiểm tra cấu hình**: cả 4 mục phải xanh.
3. Nhập mã truy cập vào ô "Mã truy cập server", nhập API key OpenRouter và chọn model.
4. Viết thử một chương ngắn trước khi dùng thật.

## 5. Chọn model cho truyện 18+
- Nhiều model từ chối hoặc viết rất nhạt khi gặp nội dung người lớn. Hãy thử vài model trên OpenRouter bằng một cảnh ngắn rồi chọn model phù hợp.
- Đọc điều khoản của model/nhà cung cấp về nội dung người lớn trước khi dùng.
- Luôn giữ nhân vật từ đủ 18 tuổi. App có rào chắn, đừng tắt.

## 6. Sao lưu
- Truyện lưu trong trình duyệt (IndexedDB). Hãy dùng chức năng Backup/xuất file định kỳ, nhất là trước khi xóa dữ liệu trình duyệt hoặc đổi máy.

## Biến môi trường — bảng thống nhất (V14.10.0)

| Biến | Mức | Ý nghĩa / hành vi khi thiếu |
|---|---|---|
| `JOB_SECRET` | **Bắt buộc** (production) | Khóa mã hóa API key trong job và khóa HMAC ký checkpoint. Thiếu: worker không giải mã được key / không xác thực được checkpoint (checkpoint bị từ chối → viết lại chương). Với `REQUIRE_HARDENED_SECURITY=1`, `create-job` trả 503. |
| `APP_PASSCODE` | **Bắt buộc** nếu site công khai | Mã truy cập (header `X-App-Passcode`) cho `create-job`. Thiếu: ai biết URL đều tạo được job (app chỉ cảnh báo). Với hardened: 503. |
| `ALLOWED_ORIGIN` | Khuyến nghị | Danh sách origin cách nhau bằng dấu phẩy (vd `https://a.example,https://b.example`). Hàm chỉ trả ĐÚNG MỘT origin khớp `Origin` của request + `Vary: Origin`; origin lạ ⇒ không có `Access-Control-Allow-Origin`. Không đặt ⇒ `*` (chỉ nên dùng khi thử). CORS không phải xác thực. |
| `ALLOWED_API_HOSTS` | Khuyến nghị | Allow-list host của endpoint AI (vd `openrouter.ai`). Host ngoài danh sách bị từ chối. |
| `ALLOWED_API_PORTS` | Tùy chọn | Allow-list cổng endpoint (mặc định chỉ chặn theo giao thức). |
| `STRICT_ENDPOINT_SECURITY` | Khuyến nghị production | `1` = FAIL-CLOSED: DNS không xác minh được / không có IP công khai đã ghim ⇒ từ chối; không bao giờ rơi về `fetch` thường; `ENDPOINT_PIN_IP=0` và `ALLOW_INSECURE_ENDPOINT=1` bị vô hiệu. |
| `REQUIRE_HARDENED_SECURITY` | Khuyến nghị production | `1` = bật strict ở trên + bắt buộc có `JOB_SECRET`/`APP_PASSCODE` + `job-status` từ chối token qua query string (400). |
| `ENDPOINT_PIN_IP` | Mặc định bật | Kết nối tới IP đã xác minh công khai (chống DNS rebinding). `0` chỉ để gỡ lỗi ngoài strict. |
| `ALLOW_INSECURE_ENDPOINT` | **Chỉ test/local** | `1` cho phép endpoint giả (`http://mock`) trong test. KHÔNG đặt trên Netlify production; bị bỏ qua khi strict. |
| `REJECT_QUERY_TOKEN` | Tùy chọn | `1` = `job-status` từ chối `?token=` (chỉ nhận `Authorization: Bearer`). Lộ trình: bản sau V14.10.0 sẽ bỏ hẳn nhánh query. |

**Token job:** app V14.10.0 gửi token theo dõi qua `Authorization: Bearer <token>` (poll, ack, phục hồi); không còn `token=` trong URL. Nhánh query chỉ còn để tương thích client cũ.

**Thiết lập production tối thiểu:** `JOB_SECRET` (chuỗi ngẫu nhiên ≥32 ký tự), `APP_PASSCODE`, `ALLOWED_ORIGIN`, `ALLOWED_API_HOSTS`, `REQUIRE_HARDENED_SECURITY=1`. Kiểm tra bằng `/.netlify/functions/security-status`.

**Rollback khi triển khai lỗi:** Netlify → Deploys → chọn bản V14.9.12 → *Publish deploy*. Dữ liệu truyện nằm ở trình duyệt (IndexedDB) nên không bị ảnh hưởng; bản chụp `<id>::prev` (nếu có) giữ trạng thái trước lần ghi đè giảm dữ liệu. Biến môi trường mới đều tương thích ngược (bỏ đặt = hành vi V14.9.12).

**Ngân sách:** `job.budget` (`maxUsd`, `maxRequests`, `maxInputTokens`, `maxOutputTokens`, `maxScenes`, `maxChapters`) + `job.prices` được CostGuard áp dụng TRƯỚC mỗi request. Đây là kiểm soát nội bộ dựa trên ước lượng/usage; KHÔNG thay cho hạn mức chi tiêu cứng của nhà cung cấp API — hãy đặt thêm hạn mức tại nhà cung cấp.
