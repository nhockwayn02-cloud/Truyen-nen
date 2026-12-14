# Cấu hình bảo mật trên Netlify (hiện hành từ V14.0.20; kế thừa V12.33)

Vào **Site configuration → Environment variables** rồi thêm các biến sau, sau đó **Deploy lại**.

| Biến | Bắt buộc? | Ý nghĩa |
|---|---|---|
| `JOB_SECRET` | **Nên có** | Chuỗi bí mật dài (≥ 32 ký tự ngẫu nhiên). Dùng để mã hóa API key khi lưu tạm trong Blobs. Thiếu biến này, key lưu dạng chữ thường cho tới khi job xong. |
| `APP_PASSCODE` | **Nên có** | Mật khẩu của riêng bạn. Khi đặt, `create-job` từ chối mọi yêu cầu không có mã. Nhập mã ở ô **🔒 Mã truy cập server** (cột thiết lập); mã chỉ lưu trên thiết bị, không nằm trong truyện/backup. |
| `ALLOWED_API_HOSTS` | Tuỳ chọn | Danh sách tên miền API được phép, cách nhau bằng dấu phẩy. Ví dụ: `openrouter.ai,api.deepseek.com`. Bỏ trống = chấp nhận mọi https công khai. |
| `ALLOWED_ORIGIN` | Tuỳ chọn | Địa chỉ site của bạn (vd `https://truyen-cua-toi.netlify.app`) để trình duyệt của trang lạ không gọi được API. |
| `JOB_TTL_HOURS` | Tuỳ chọn | Số giờ giữ job trong Blobs trước khi tự xoá (mặc định 48). |
| `REQUIRE_HARDENED_SECURITY` | **Khuyến nghị đặt `1`** | Khi bật, background job bị từ chối nếu thiếu `JOB_SECRET` hoặc `APP_PASSCODE`. |

Sau khi đặt các biến, bấm **Kiểm tra cấu hình** trong thẻ Bảo mật deployment của ứng dụng. Mức khuyến nghị là có đủ cả bốn biến: `JOB_SECRET`, `APP_PASSCODE`, `ALLOWED_ORIGIN` và `ALLOWED_API_HOSTS`. Endpoint `/.netlify/functions/security-status` chỉ trả trạng thái thiếu/đủ, không trả giá trị bí mật.

Luôn được áp dụng (không cần cấu hình):
- Endpoint API phải là **https** và bị chặn nếu trỏ tới địa chỉ nội bộ (localhost, 10.x, 192.168.x, 169.254.x...).
- Sau khi app đã hợp nhất chương nền thành công, job (gồm cả nội dung truyện) được **xoá ngay** khỏi server.
- Job quá hạn được dọn tự động mỗi lần tạo job mới.
- API key bị xoá khỏi job ngay khi job kết thúc và không bao giờ được trả về qua `job-status`.
- Khi `REQUIRE_HARDENED_SECURITY=1`, API key không được lưu dạng rõ và endpoint background không mở cho người không có passcode.

## Phát triển
- `npm test` — chạy toàn bộ test (e2e cần `pip install playwright && playwright install chromium`).
- Các hàm dùng chung giữa giao diện và worker nằm ở `shared/core.js`. Sửa ở đó rồi chạy `npm run sync`; **không sửa tay** khối `SHARED-CORE` trong `index.html` hoặc `write-chapter-background.js` (test sẽ báo lệch).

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
