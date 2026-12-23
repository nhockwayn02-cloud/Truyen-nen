# AUDIT V14.11.2 (mock/tĩnh)
## 4 yêu cầu trọng tâm
1. **Indexing đọc toàn bộ Bible**: `plotPlanChunks` phủ liên tục 100% văn bản, mỗi lô gọi AI riêng, lỗi → trạng thái error + retry, resume chỉ lô chưa xong, "completed" chỉ khi mọi lô done; hash phát hiện stale. Test A1–A10 + E2E. ĐẠT (mock).
2. **Inspector phản ánh prompt thật**: test khẳng định `buildContextBlock` chứa đúng `lastPackage.text`; Worker lưu `adaptiveStats.plotContext` (hash == hash(text), scene prompt chứa text). ĐẠT (mock).
3. **Khóa ở tầng xử lý**: `plotWriteItem`, `characterWriteBlocked` (Client merge, Worker `mergeCharacter`, `applyCharacterFill`, `lastAppearance`). Re-index không đổi mục khóa. ĐẠT.
4. **Evolution có bằng chứng**: mỗi đề xuất có chương + số đoạn + trích dẫn ≥12 ký tự phải nằm trong chương; giả/thiếu bị loại; đổi Canon/lộ bí mật cần duyệt. ĐẠT.
## Giới hạn / ghi chú kiến trúc
- Semantic = trigram cosine cục bộ, không phải embedding.
- Plot Evolution chạy ở Client sau Sync Canon (cả chương viết trực tiếp lẫn nền); Worker không tự chạy evolution.
- Scene continuation / Hot Finish / salvage chưa nhận khối Plot (chỉ plan + scene-write).
- Chưa có view so sánh phiên bản Story Bible riêng; có lịch sử theo từng mục. `plotAcceptAllSafe`, `plotRestoreVersion` mới test nhẹ.
- Từ chối thiết kế cấu trúc cưỡng ép/ép buộc tình dục; giữ khóa 18+ và đồng thuận.
