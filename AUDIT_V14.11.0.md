# AUDIT V14.11.0 (khảo sát trên mã V14.10.4; bản gốc lưu ở `z.bak-14.10.4`)

Phạm vi: đọc trực tiếp `shared/core.js`, `app/client.js`, `netlify/functions/write-chapter-background.js`, `tests/`, script sync. Tên hàm/số dòng được tìm lại bằng grep, không dựa tài liệu cũ.

| Thành phần | Hiện trạng (V14.10.4) | Vấn đề | Giải pháp V14.11.0 |
|---|---|---|---|
| `HOT_SCENE_COMPLETION_RULE` | Dùng trong prompt scene nóng, prompt salvage-continue, prompt Hot Finish. | Một hằng dùng cho cả viết thường lẫn phục hồi → luật mềm V14.10.4 lẫn vào lượt "ép khép". | Giữ luật mềm cho viết scene/salvage; luật khép trọn tách thành `HOT_SCENE_FINISH_RULE`, chỉ dùng trong `buildHotFinishPrompt`. |
| `hotActOpen()` | Quyết định kích hoạt Hot Finish (kèm "không phải scene cuối"). | Cảnh dừng sạch/chủ ý bị coi là lỗi; scene giữa chương bị ép cao trào. | Chỉ là một tín hiệu; Hot Finish cần `INTERRUPTED` + `hotActOpen` + không có ý "còn tiếp". Còn dùng để nhận cảnh dở ở chương sau. |
| Hot Finish (core, vòng scene) | Chạy ngay sau salvage, trước continuation. | Đánh đồng "model kết thúc lượt" với "cảnh kết thúc". | Gating bằng `classifySceneLifecycle` (`lcPre`). |
| `endsMidScene()` | Nhận chương trước dừng giữa cảnh theo đuôi câu cụt. | Bỏ sót dừng sạch giữa hành vi. | V14.10.4 thêm `hotActOpen`; V14.11.0 giữ. |
| `prevUnfinished` | Chỉ scene đầu chương. | Scene kế trong chương không biết scene trước còn dở → dễ nhảy giờ. | Scene i>0 nhận cờ từ `lifecycle` scene trước (CONTINUABLE/PAUSED) + `UNFINISHED_PREV_SCENE_RULE`. |
| Scene Lifecycle | Không có. | Không phân biệt PAUSED/CONTINUABLE/INTERRUPTED. | `classifySceneLifecycle`, `SCENE_LIFECYCLE`; ghi vào state scene, telemetry, `stats.chapterLifecycle`. |
| `EROTIC_ACTION_CRAFT` | "Mỗi hành động tả đủ 5 thứ". | Ép khuôn; sinh văn công thức. | Gợi ý tùy ngữ cảnh. |
| `EROTIC_INNER_CRAFT` | Ép nội tâm mỗi đoạn dài, hai phía, tỷ lệ 1/4–1/3. | Ép tỷ lệ/cân bằng. | Gợi ý; bỏ tỷ lệ; giữ "không cắt cảnh". |
| `EROTIC_ARC_PACING_CRAFT` | Cung cố định kháng cự → cơ thể phản bội → điểm gãy → day dứt. | Cung cứng; dùng phản ứng cơ thể thay đồng thuận (trái nguyên tắc 12 của master prompt). | Thay bằng gợi ý cảm xúc linh hoạt + đồng thuận qua hành vi. |
| `SCENE_ADULT_BODY_ANCHOR` | Gắn các khối trên + neo cơ thể 18+. | Mang theo luật cứng. | Không đổi cấu trúc; nội dung kế thừa bản mềm. Neo cơ thể giữ nguyên. |
| CLIENT-MIRROR / Worker | Client và Worker cùng nhận khối từ `shared/core.js` qua sync. | Rủi ro lệch nếu sửa tay. | Đã sửa chỉ ở core + sync; test parity mới. |
| Resume / checkpoint | HMAC, chữ ký chương/Outline, khôi phục scene đã xong. | Không có lifecycle. | Thêm `state.lifecycle` (additive); logic resume giữ nguyên. |

## Điều kiện kết thúc cảnh ngoài ý muốn (trước khi sửa)
1. Hot Finish: `hotActOpen` + scene không cuối (V14.10.4) hoặc không có ý đồ tác giả (V14.7.53).
2. Salvage-continue sau khi model suy biến (giữ, vì là lỗi thật).
3. `HOT_SCENE_COMPLETION_RULE` bản cũ trong prompt viết scene (đã mềm hóa từ V14.10.4).
4. Giới hạn từ chương (max 3600) + Mệnh lệnh "kết sau cao trào" do người dùng đặt (không phải lỗi code).

## Vấn đề còn tồn tại / rủi ro
- **Chưa kiểm bằng model thật**: không có API key trong môi trường này → phần 8 (so sánh văn V14.10.4 vs V14.11.0, chấm 8 tiêu chí) CHƯA thực hiện. Không có điểm số nào được bịa.
- **Chưa kiểm** Safari iPhone, Netlify thật, E2E trình duyệt, đo hiệu năng thật. Chỉ đo gián tiếp: khối tay nghề + luật cảnh nóng +157 ký tự (4.772 → 4.929, ~+3%); số lần gọi API không tăng.
- `submissionLadderBlock` ("thang khuất phục") và các dòng "kháng cự/ép buộc/quyền lực" trong prompt lập kế hoạch (`buildChapterPlanPrompt`, ~dòng 1889/1970) **không bị sửa và không được mở rộng**. Chúng còn mâu thuẫn với nguyên tắc đồng thuận của master prompt; tôi không chỉnh hay tối ưu hướng nội dung ép buộc, nên khuyến nghị gỡ hoặc viết lại theo hướng đồng thuận ở bản sau nếu bạn muốn.
- Khi Outline im lặng, cảnh nóng ở scene cuối có thể dừng chưa cao trào (đúng ý "tự nhiên"); chương sau nối qua `hotActOpen`. Nhận diện "còn tiếp" bằng regex tiếng Việt (`HOT_CONTINUE_INTENT_RE`) — chỉ bắt cụm phổ biến, không hiểu mọi cách diễn đạt.
- Phục hồi cảnh bị cắt vẫn kéo tới cao trào (Hot Finish) khi tác giả không ghi gì; đây là mặc định, không phải bắt buộc văn chương.
