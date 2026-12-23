# CHANGELOG V14.11.2

## V14.11.2 — Professional Full Plot Intelligence
- **Plot Index tự động**: đọc TOÀN BỘ Story Bible theo lô (coverage 100%, chia chunk liên tục, tiếp tục khi lỗi, không báo "hoàn tất" giả); ID ổn định, dedupe, nguồn gốc (sourceType/sourceId/vị trí/độ tin cậy). Mới: `state.plotContext` (additive).
- **Kiểm soát tác giả**: AUTO / CONFIRMED / LOCKED (sửa, lưu, khóa/mở, lịch sử, khôi phục). Khóa được chặn ở tầng xử lý: `plotWriteItem`, `characterWriteBlocked` ở Client `mergeCharacterUpdate`, Worker `mergeCharacter`, `applyCharacterFill`, vòng `lastAppearance`.
- **Context Retrieval**: structured + keyword + semantic cục bộ (trigram, không embedding) + relationship + historical; ngân sách token thích ứng; không âm thầm bỏ dữ liệu LOCKED; chặn lộ bí mật chưa được phép.
- **AI Context Inspector**: hiển thị đúng gói context đã đưa vào prompt (hash, nguồn + lý do, nguồn bị loại, so sánh Client↔Worker).
- **Plot Evolution có bằng chứng**: mỗi đề xuất kèm chương + đoạn + trích dẫn; đề xuất thiếu/giả bằng chứng bị loại; idempotent; đổi Canon và tiết lộ bí mật luôn cần tác giả duyệt.
- **Client/Worker parity**: snapshot job (phiên bản + context hash), scene prompt nhận khối Plot, Worker ghi `adaptiveStats.plotContext`.
- **Creative Freedom**: bỏ luật cứng "mỗi chương phải có thay đổi/cao trào"; stagnation/arcStall chỉ là cảnh báo mềm; Retcon/knowledge/nhân vật quan trọng trái phép vẫn HARD.
- **UI**: Plot Control Center (`app/plot-ui.js`) tương thích iPhone.
- Test mới: plot_core (21), worker_plot, plot_ui_browser (16), creative_freedom (6). Test cũ điều chỉnh có lý do: v14_7_31, v14_7_41, v14_9_3, v12_32_5, v12_32_18 (xem TEST_REPORT).
- Không đổi: sàn 2000 từ cảnh nóng, Hot Finish 4000 token, khóa tuổi 18+, Memory L0–L5, định dạng lưu trữ (chỉ thêm).

