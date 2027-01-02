# AUDIT V14.11.4 — Story Integrity

## 1. Bản đồ kiến trúc & điểm tích hợp (Phase 1–2)
| Đường sinh | Điểm tích hợp | Cách bảo vệ |
|---|---|---|
| Local (adaptive), Regenerate, Background | `runAdaptiveChapterPipeline` (`shared/core.js`, mã DÙNG CHUNG client+worker) | `igPipelineSetup` → `igPromptBlock` vào prompt từng scene → `igAfterScene` hậu kiểm → hard-stop ở đầu vòng lặp scene, chặn hot-finish/continuation/salvage/beat-repair/legacy top-up → `igEnforceEnding` toàn văn → `igFinalize` |
| Local legacy (adaptive tắt/fallback) | `generateChapter` (client) | `igEnforceLocalText` sau `formatParagraphs`; bỏ bù từ khi `igHardStopReached`; `topUpShortDraftText`, `autoContinueUntilDone`, "mở rộng cuối" có cổng |
| Continue (➕ Viết Tiếp) | handler `continueChapterBtn` | `igEndingGate(state, chapter)` dùng chính sách LƯU THEO CHƯƠNG |
| Background | Worker dùng cùng lõi; `adaptiveStats.integrity` trả về | Client `igSyncFromChapters` áp vào `state.integrity` (idempotent) khi gộp chương từ job |
| Sync Canon | `runCanonPostProcess` | `igConfirmChapter`: established → confirmed |

Rủi ro đã xác định & cách xử lý: (1) hard-stop làm chương "thiếu từ/thiếu scene → INCOMPLETE" → `decideChapterCompletion` bỏ qua các lý do đó khi `endingHardStop`; (2) Gợi ý chuyển sang chương sau làm mất chính sách → chính sách lưu theo chương; (3) phình dữ liệu → trần mảng, sổ chương tự thu gọn, job chỉ gửi bản gọn; (4) test cũ bám chuỗi mã (`v13_adaptive_scene`) → giữ nguyên câu lệnh gốc, bọc cổng bên trong.

## 2. File/hàm đã sửa
- `shared/core.js` (+ đồng bộ `app/client.js`, worker): khối `ig*` (igEnsure, igEndingPolicy/Match/Enforce/Gate/ChapterPolicy, igScanText, igTravelCheck, igBuildEvents, igPromptBlock, igPipelineSetup/AfterScene/Finalize, igApplyChapterResult, igSyncFromChapters, igConfirmChapter, igCompact, igSlimForJob, igHardStopReached, igEnforceLocalText…); sửa `runAdaptiveChapterPipeline`, `decideChapterCompletion`.
- `app/client.js` (ngoài khối chung): `buildChapterData`, `hydrateFromRecord`, 2 chỗ `storyBlob`, `generateChapter` (3 điểm commit + chapterObj.endingPolicy + local enforce), `topUpShortDraftText`, `autoContinueUntilDone`, handler Viết Tiếp, `runCanonPostProcess`, `mergeBackgroundChapter`, `window.__XTA__.ig`.
- `netlify/functions/write-chapter-background.js`: literal `adaptiveStats` (+integrity, endingHardStop, endingEnforced).
- Mới: `app/integrity-ui.js`, mục "0.16 Toàn vẹn truyện" trong `index.html`; version → 14.11.4.

## 3. Đã làm / chưa làm so với master prompt
| Yêu cầu | Tình trạng |
|---|---|
| Canon Event Ledger + trạng thái planned/established/confirmed/contradicted | **Có** (superseded: có trong enum/UI, chưa có luồng tự đặt) |
| Continuity Validation trước/sau scene | **Có** ở mức prompt + hậu kiểm từ khóa; chưa có kiểm "một người ở hai nơi cùng lúc" (P0) |
| Tự yêu cầu AI sửa khi mâu thuẫn | **Không** (cố ý): chỉ cảnh báo + tác giả quyết định, để không tăng API call và không tự đổi Canon |
| Character State: currentClothing, thương tích, tri thức (bí mật), tài nguyên số | **Có một phần** |
| Character State Transition (trước/kích hoạt/nguyên nhân/sau/mức độ), quan hệ đổi dần, tính cách ổn định | **CHƯA LÀM** (chỉ bắt chuyển biến "đột nhiên…" bằng từ khóa) |
| Causal chain đầy đủ, kiểm động cơ/năng lực/thời gian | **Một phần**: liên kết cause→sự kiện trước, 3 luật vô căn cứ, luật di chuyển |
| Resource: vật dụng, thể trạng (thương tích/bệnh), tiền/linh thạch | **Có**; năng lượng/nguyên liệu/mệt mỏi sau chiến đấu **chưa** |
| Ending Enforcement soft/hard/required/forbidden/allowEpilogue, Hard Stop mọi đường | **Có**, đã test cả 4 đường |
| UI Story Integrity, chấp nhận/từ chối/sửa/khóa | **Có** (xem trước/sau: chỉ hiển thị trạng thái hiện tại + câu gây lỗi) |
| Writing Quality Control (mục VIII) | Giữ các cổng chất lượng hiện có; **không thêm** kiểm mới |

## 4. Lỗi còn tồn tại / giới hạn (trung thực)
- Toàn bộ kiểm tra là **từ khóa/luật tiếng Việt** → có thể sót và báo nhầm; tác giả có nút Từ chối. Tên chủ thể bằng đại từ chỉ phân giải trong cùng đoạn.
- Danh từ vật dụng là danh sách hữu hạn (`IG_ITEM_NOUN`); vật lạ không được theo dõi.
- Kết cứng so khớp bằng độ phủ từ khóa của `requiredFinalEvent` (≥70%, 1–2 đoạn liền); câu kết diễn đạt rất khác có thể không khớp → trạng thái "chưa đạt" (an toàn: không cắt).
- Ảnh chụp sổ chỉ 10 chương gần nhất.
- P0 còn tồn tại chưa xử lý trong mã: **không** phát hiện.
- Chưa kiểm chứng: model thật, Safari iPhone thật, Netlify thật, DNS; mọi test là mock/tĩnh/Chromium giả lập.
