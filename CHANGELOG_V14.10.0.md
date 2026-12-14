# CHANGELOG V14.10.0 — Professional · Reliability Edition (từ V14.9.12)

Mọi kiểm chứng dưới đây là **mock/cục bộ** (worker thật + Mock AI, Node 22, Playwright/Chromium cục bộ). KHÔNG có model thật, Netlify thật, DNS thật, Safari iPhone thật.

## P0
- **COMPLETE giả (P0-1):** `lib/completion.js` (invariant: COMPLETE = mọi check bắt buộc đạt trên đúng băm nội dung hiện tại), `applyLifecycle` trong worker; trạng thái QUEUED/RUNNING/DRAFT_READY/PAUSED/INCOMPLETE/FAILED/COMPLETED tách khỏi `job.status`. Sửa các đường: Gate trượt vẫn COMPLETE, draft ghi COMPLETE khi chưa duyệt, check bị chặn ngân sách vẫn COMPLETE.
- **Full Pipeline (P0-2):** `scripts/lib/mock-model.js` (provider có kịch bản, 3 chương), `live-test-v2 --mode full` không `draftOnly`, Memory/Canon do logic thật của worker.
- **CostGuard (P0-3):** `lib/cost-guard.js` reservation/settlement, đồng thời an toàn, khóa vĩnh viễn, request lỗi vẫn tính, ưu tiên usage thực, `maxScenes` cắt kế hoạch thật.
- **Checkpoint/Resume (P0-4):** checkpoint gắn `storyId` (tương thích MAC cũ); từ chối sai chữ ký/job khác/truyện khác/đổi chế độ viết.
- **Bảo vệ dữ liệu (P0-5):** `validateStoryImport`, `snapshotReason` (+ bản chụp `<id>::prev`), `migrateWithBackup`.

## P1
- Token job qua `Authorization: Bearer` (client + `job-status`); `REJECT_QUERY_TOKEN`.
- `lib/cors.js` dùng chung cho 5 function (multi-origin, Vary, preflight).
- Strict fail-closed: không fallback `fetch`, `ENDPOINT_PIN_IP=0` vô hiệu khi strict.
- Định tuyến model: `decideSceneRoute` dùng chung client↔worker; AUTO phân loại từ khóa mạnh/nhập nhằng + ngữ cảnh; log model + lý do từng scene (`adaptiveStats.sceneTelemetry`); thiếu model 18+ ⇒ dùng model chính, ghi rõ.
- Runner: nhóm Unit/Integration/E2E/Security/Worker/Memory-Canon/Model Routing/CostGuard, `--skip-e2e` (SKIP có chủ đích), `requirements-e2e.txt`, scripts npm.
- Tài liệu: bảng biến môi trường thống nhất (DEPLOY, SECURITY_SETUP, docs/V14.10.0-GUIDE, README).

## P2
- Components: tổng (tiêu đề+thân) không vượt ngân sách (bỏ sàn 200), rule không thẻ được chọn như quy tắc chung, chống trùng cùng loại, chặn chỉ thị ghi đè Canon/Outline/Character Lock, benchmark OFF/AUTO/ON (không điểm chất lượng).
- Memory: `source{chapter,evidence,certainty}`, `history` của foreshadowing, `traceMemoryItem`, `checkTimelineOrder`.
- UI: `lifecycleSummary` (đang viết / bản nháp / hoàn thành đã xác minh / chưa đủ điều kiện / tạm dừng / thất bại, model, request, token, chi phí, checkpoint).

## Test mới
`v14_10_0_p0_reliability` (18), `v14_10_0_security_cors` (9), `v14_10_0_routing` (9), `v14_10_0_data_protection` (7), `v14_10_0_components` (7), `v14_10_0_memory_provenance` (5), `v14_10_0_ui_status` (3).

## Assertion/fixture đã đổi (công khai)
- `v14_9_12_live_test_v2`: CLI chạy `--mode draft`; tên trường `usdCommittedConservative`; test 6 theo usage thực. Chương draft nay báo `DRAFT_READY`.
- `v12_32_14_repo_hygiene`: CORS chấp nhận `lib/cors` thay vì chuỗi `Allow-Origin` trực tiếp.
