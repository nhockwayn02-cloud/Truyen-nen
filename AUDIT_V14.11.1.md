# AUDIT V14.11.1 (đối chiếu trực tiếp mã nguồn V14.11.0; bản gốc lưu ở `z.bak-14.11.0`)

## Vấn đề phát hiện → file/hàm sửa → cách sửa
| # | Vấn đề (xác minh trong code) | Vị trí | Cách sửa |
|---|---|---|---|
| P0-1 | Suite JS nạp `require('playwright')` (v14_7_46/47/50) bị xếp "node"; `--skip-e2e` chỉ bỏ suite chạy bằng `python3`; `package.json` không khai báo Playwright | `tests/lib/runner.js`, `tests/run-all.js`, `package.json` | `classifySuite()` phân loại theo nội dung + thẻ `@suite`; dò Playwright (node) riêng; JS e2e thiếu môi trường → SKIP/BLOCKED; `devDependencies.playwright`; scripts `test/test:unit/test:e2e/test:all`; `--only-e2e`, `--plan` |
| P0-2 | Timeout chỉ là FAIL kèm reason, không phân biệt | `tests/lib/runner.js` | Trạng thái `TIMEOUT` riêng, đếm riêng, exit≠0, runner vẫn chạy suite độc lập kế tiếp (đã có kill cả cây tiến trình từ V14.9.12) |
| P0-3 | Luật bắt buộc "mỗi lượt/scene/chương phải có thay đổi mới", "TUYỆT ĐỐI không nhảy giờ/đổi địa điểm" còn trong `HOT_SCENE_COMPLETION_RULE`, `HOT_SCENE_FINISH_RULE`, `UNFINISHED_SCENE_RULE`, `UNFINISHED_PREV_SCENE_RULE`, `vietnameseNovelWritingPrompt`, prompt lập kế hoạch scene | `shared/core.js` (đồng bộ sang client/worker) | Bỏ ép thay đổi; thêm `CONTINUITY_GUARD_RULE` có điều kiện; luật nối cấm mở lại/lặp/kết giả nhưng không ép biến chuyển mới |
| P1-1 | `SCENE_ADULT_BODY_ANCHOR` ép "MỌI người tham gia đều phải có thân thể cụ thể", dữ kiện "phải ra chữ", cấm "to lớn", ép "mỗi scene thêm 1–2 chi tiết mới" | `shared/core.js` | `CHARACTER_EMBODIMENT_GUIDANCE` (alias tên cũ): gợi ý + GIỮ HỒ SƠ + CHỐNG LẶP + ĐỒNG THUẬN; bỏ các điều ép |
| P1-2 | Plan Engine áp cung kháng cự→phản bội→điểm gãy→day dứt (`matureScenePlanBlock`, `buildChapterPlanPrompt`); `submissionLadderBlock` đưa "thang khuất phục" vào cả plan lẫn scene prompt; nhãn gợi ý "còn kháng cự/phản kháng" | `shared/core.js` | Thay bằng dòng nhịp quan hệ do Outline/tính cách quyết định + đồng thuận; `submissionLadderBlock()` giữ tên, trả rỗng; nhãn trung tính |
| P1-3 | `classifySceneLifecycle` chỉ biết hotActOpen + một regex "còn tiếp" cảnh nóng; scene không nóng luôn COMPLETED; chương sau chỉ nối theo văn bản | `shared/core.js`, worker `adaptiveStats` | `sceneFlowIntent`, đa tín hiệu, `lifecycleReason`, `lifecycleCarriesOver`, `chapterEndsUnfinished`, `adaptiveStats.chapterLifecycle(+Reason)` |

## Giữ nguyên từ V14.11.0
`NATURAL_SCENE_ENGINE_BLOCK`; `EROTIC_ACTION/INNER/ARC_PACING_CRAFT` (không đổi nội dung ở bản này); 5 trạng thái lifecycle; Hot Finish gating (chỉ INTERRUPTED + chưa cao trào + tác giả không ghi "còn tiếp"); checkpoint HMAC + resume (chỉ thêm trường); parity Client/Worker qua `shared/core.js`; Memory/Canon/Timeline; sàn 2000 từ; Hot Finish 4000 token; định dạng lưu trữ.

## Kiến trúc: không đổi. Thêm trường additive `lifecycleReason`, `adaptiveStats.chapterLifecycle`, `chapterLifecycleReason` (thiếu = suy từ văn bản, bản cũ đọc bỏ qua được).

## Khác biệt Client/Worker (môi trường thực thi)
Logic prompt/lifecycle dùng chung 100% (khối `SHARED-CORE`). Chỉ khác: Worker điền `adaptiveStats` bằng danh sách trường tường minh (đã thêm 2 trường), Client lưu nguyên `adaptive.stats`. Worker không có UI.

## Rủi ro còn lại / hạn chế (trung thực)
- **Chưa kiểm bằng model thật** (không có API key/không được phép gọi): mọi test là mock, fixture hoặc kiểm cấu trúc prompt. Không kết luận được chất lượng văn, và cũng chưa biết model có tuân luật mềm tốt hơn luật cứng hay không.
- Không tái hiện được lỗi "npm test timeout ở V14.8.6 Worker Reliability" trong môi trường này: suite đó chạy ~11 giây. Chưa rõ nguyên nhân trên máy bạn; runner nay có TIMEOUT riêng, `--timeout=<giây>` và vẫn chạy tiếp suite khác. Nếu còn treo, gửi `tests/reports/*.json` để xác định.
- Không có `package-lock.json` trong dự án nên không tạo lockfile; Playwright (node) cần `npm install` + `npx playwright install chromium` ở máy bạn (đã ghi trong `e2e:setup`).
- Nhận diện ý đồ tác giả bằng regex tiếng Việt (`SCENE_CONTINUE_INTENT_RE`, `SCENE_TRANSITION_INTENT_RE`): chỉ bắt các cụm phổ biến; Outline diễn đạt khác sẽ thành `none`.
- Dòng "KHÁNG CỰ CỦA CHƯƠNG" (`scope.notes`, `m.resistance`) chỉ lặp lại trường Outline do chính tác giả nhập; không bị sửa (không phải cấu trúc do Plan Engine áp). Prompt cảnh nóng còn một câu CẤM công thức "nhục nhã nhưng cơ thể phản bội" (chỉ là lời cấm, giữ lại).
- Hạn chế an toàn: mình không viết hay tối ưu nội dung ép buộc/không đồng thuận. Việc gỡ khuôn đó khỏi Plan Engine là có chủ đích, đúng nguyên tắc đồng thuận trong prompt của bạn. Nếu truyện của bạn cần xung đột quyền lực, Outline vẫn là nguồn chính và Plan Engine không còn áp cung mặc định nào.
- Cảnh nóng dừng chưa cao trào + Outline im lặng vẫn có thể dừng ở scene cuối (đúng ý "tự nhiên"; chương sau tự nối).
- Prompt scene nóng dài hơn V14.11.0 ~ +340 ký tự ở `HOT_SCENE_COMPLETION_RULE` (guard có điều kiện nêu rõ) nhưng khối embodiment ngắn hơn; số lần gọi API không đổi.
