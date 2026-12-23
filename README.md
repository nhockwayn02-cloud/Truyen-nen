# Xưởng Truyện AI

Ứng dụng viết truyện tiểu thuyết bằng AI, chạy trên trình duyệt (dùng tốt trên iPhone), kèm worker nền trên Netlify.
**Bản hiện tại: V14.11.2 Professional – Full Plot Intelligence (V14.11.2).** Nền: Contract-First Complete Chapter Pipeline + bộ nhớ L0–L5 + Accuracy Mode. Nâng cấp từ V14.9.12: xem [`UPGRADE_V14.11.1.md`](UPGRADE_V14.11.1.md), [`CHANGELOG_V14.11.1.md`](CHANGELOG_V14.11.1.md), [`AUDIT_V14.11.1.md`](AUDIT_V14.11.1.md). Hướng dẫn triển khai: [`DEPLOY.md`](DEPLOY.md). Lịch sử thay đổi đầy đủ: [`CHANGELOG.md`](CHANGELOG.md).

V14.6 bổ sung bộ nhớ truyện dài **L0–L5** (đóng băng L1–L4, gộp 4/20/60 chương, L5 có lịch sử), hồ sơ thế lực, theo dõi tình tiết/thời gian và giới hạn chữ min/max. V14.7 thêm **Chế độ Ưu tiên độ chính xác** (mặc định tắt, theo từng truyện): ép Quality Gate, audit từng beat `[R#]` bằng trích dẫn nguyên văn, quét đoạn lặp và chặn Sync/Publish đến khi đạt. V14.7.5 tách client khỏi `index.html` sang `app/client.js` và sửa các lỗi nêu trong CHANGELOG.

V12.34 bổ sung sửa beat mục tiêu: khi thiếu một sự kiện bắt buộc, AI có thể chèn cảnh ngay trước đoạn kết mà không cần viết lại toàn bộ chương dài.

V12.35 bổ sung Beat Ledger: kế hoạch đánh mã từng beat, AI phải viết đủ bằng chứng cho từng beat, sau đó Quality Gate kiểm tra từng beat trước khi chấp nhận chương.

V12.36 bổ sung Best Draft Guard: nếu một vòng tự sửa làm điểm giảm, app tự khôi phục bản có chất lượng tốt hơn thay vì giữ bản sửa cuối.

V12.37 bổ sung Gender Anatomy Lock: truyền giới tính từng nhân vật vào hồ sơ khóa và chặn lỗi gán nhầm đặc điểm sinh học giữa nhân vật nam/nữ.

V12.38 bổ sung Tình trạng hôn nhân và người phối ngẫu/người yêu cho nhân vật chính và NPC; dữ liệu được truyền vào prompt và khóa khỏi thay đổi tùy tiện.

V12.39 bổ sung Canon Barrier: chương SOFT_FAIL không còn tự động trở thành nền sự thật cho chương sau nếu chưa được người dùng duyệt; Beat Ledger cũng phân biệt beat bắt buộc `[R]` với beat hỗ trợ `[S]` do AI đề xuất.

V12.40 giữ tối đa 3 sự kiện trục chính nhưng cho phép biến cố lớn lồng bên trong một sự kiện khi có quan hệ nhân-quả trực tiếp và thật sự cần; AI không được tự thêm biến cố chỉ để kéo dài chương.

V12.41 bổ sung AutoFix Retry cho Required Beat bị thiếu và Patch Trace để hiển thị AI đã sửa ở đâu, bao nhiêu thao tác, hoặc vì sao patch không ghép được.

V12.42 bảo vệ Chapter Plan khỏi phản hồi bị cắt: ô hiển thị có thanh cuộn, còn AI sẽ tự retry nếu kế hoạch bị dừng do giới hạn token.

V12.43 bổ sung Required Beat Barrier. Khi bật, chương còn thiếu `[R]` sẽ không được Manual Override, Sync Canon hoặc xuất bản TXT/MD/DOC. Đây là khóa mặc định để lỗi Outline không trở thành Canon.

V12.44 sửa luồng E2E và Background Postprocess: cảnh báo server được hiển thị đúng, lỗi mã truy cập có thông báo thân thiện, payload slim và snapshot được kiểm tra đúng theo luồng hiện hành.

V12.45 bổ sung **Targeted Segment Repair**: khi bấm **AI tự sửa** trên chương dài, nếu vá câu neo không ghép được thì app tự xác định một vùng nhỏ chứa lỗi và chỉ viết lại vùng đó, thay vì cố viết lại toàn bộ chương vượt giới hạn token.

V12.46 bổ sung **Semantic Prose Check**: rà từng câu để tìm cụm tiếng Việt vô nghĩa theo ngữ cảnh. App chỉ tự thay cụm khi AI xác nhận chắc chắn và trả đúng cụm nguyên văn; trường hợp chưa chắc chỉ hiện cảnh báo để người dùng quyết định.

V12.46.1 sửa luồng **AI tự sửa**: cảnh báo Canon/continuity/Beat có hướng xử lý không còn bị bỏ qua chỉ vì điểm tổng vẫn là `PASS`; app sẽ gửi chúng vào patch hoặc Targeted Segment Repair rồi chấm lại.

V12.47 đổi luồng chính thành **Tạo Chương Hoàn Chỉnh**. Khi bật công tắc mặc định, app tự chạy Semantic Prose Check → Quality Gate → sửa cục bộ/Targeted Segment Repair → chấm lại; chỉ chương vượt Gate mới được Sync vào Canon. Công tắc này được lưu theo truyện và có thể tắt trong phần Công Cụ Sáng Tác.

V14.0.16 bổ sung **kiểm tra từng scene** (lỗi nặng → viết lại đúng scene đó, không ghép scene sai vào chương; rà AI từng scene là tùy chọn) và **tự sửa sau chấm nhanh** cho bản nháp nền (sửa → chấm lại → giữ bản tốt hơn; vẫn chưa hậu kỳ/Canon).

V14.3.0: rà AI từng scene nay tự **vá cục bộ** (chèn vài câu) khi lỗi là thiếu chi tiết/chuyển cảnh, và luôn báo rõ scene nào bị giữ dù AI chê (xem CHANGELOG).

V14.0.17–V14.0.20 bổ sung provenance cho gợi ý chương sau, lọc chapter/memory theo accepted canon, bảo vệ Character Database khỏi cập nhật từ chương draft, và một Vietnamese-native prose contract dùng chung cho viết thường, worker nền và adaptive scene (POV, xưng hô, thoại, nhịp câu và bố cục đoạn đọc trên điện thoại).

V12.47.1 đồng bộ parity với Background Worker: worker cũng ép xử lý cảnh báo Canon/continuity/Beat khi chế độ tự sửa được bật, thay vì chỉ làm vậy ở client.

V13.2 bổ sung **Adaptive Scene Top-up**: nếu các scene ban đầu ngắn hơn 4.500 từ, app viết bổ sung tối đa 3 lượt bằng đoạn đuôi và state delta compact; Quality Gate coi chương dưới 4.500 từ là Hard Fail.

V13.3 sửa luồng **Viết lại**: chương viết lại cũng bắt buộc đi qua Adaptive Scene và Top-up, không còn quay về pipeline cũ có thể kết thúc ở khoảng 1.000 từ.

V13.4 thêm hàng rào Top-up cuối cho cả fallback khi Scene Graph lỗi, tránh lưu trực tiếp chương ngắn 1.000–2.000 từ.

V13.5 áp dụng Hard minimum 4.500 từ ngay cả với Story Record cũ đang lưu pipeline Adaptive tắt.

V12.33 bổ sung age gate 18+, kiểm tra cấu hình bảo mật deployment, hardened background mode (`REQUIRE_HARDENED_SECURITY=1`), Chế độ đơn giản/Chuyên gia, wizard bắt đầu truyện và thanh tiến trình viết.

## Cấu trúc
| Thành phần | Vai trò |
|---|---|
| `index.html` | Toàn bộ giao diện + logic phía trình duyệt (1 file). Có khối `SHARED-CORE` tự sinh. |
| `netlify/functions/create-job.js`, `job-status.js` | Tạo job viết nền / hỏi trạng thái job. |
| `netlify/functions/write-chapter-background.js` | Worker nền: viết chương, Quality Gate, hậu kỳ. Cũng có khối `SHARED-CORE`. |
| `shared/core.js` | Nguồn duy nhất cho logic dùng chung (Quality Gate, vá cục bộ, chèn đoạn, canon…). |
| `lib/security.js` | Mã truy cập, mã hóa API key, chặn endpoint nội bộ. |
| `tests/` | Test đơn vị/tích hợp (Node) và E2E trình duyệt (Playwright, tùy chọn). |
| `docs/` | `ARCHITECTURE.md` (Memory Engine, lớp dữ liệu, backup, iPhone — README cũ) và `PROMPT_V12.22.md`. |

## Kiến trúc hiện hành V14.11.2

```text
index.html (khung) + app/client.js (client runtime)
  ├─ Chapter Contract → Scene Graph → scene tuần tự → Adaptive Top-up
  ├─ Telemetry từng scene: input/output ước tính, lượt thử, vá, cảnh báo, thời lượng
  ├─ Scene/Quality/Canon barriers → Draft hoặc Sync Canon
  └─ create-job → job-status → merge an toàn trên thiết bị

shared/core.js
  └─ nguồn dùng chung cho prompt, validator, Quality Gate, memory và Canon

write-chapter-background.js
  ├─ dùng cùng runAdaptiveChapterPipeline với client
  ├─ hỗ trợ draft mode, quick-fix và Quality Gate
  └─ accepted-only postprocess → Character/World/Memory → Canon Sync
```

**Chapter Contract** khóa Arc/Outline, required beats, allowed cast, forbidden drift, opening continuity, ending anchor, must-change và ngân sách từ. Scene Graph được validate trước khi viết; plan không hợp lệ trả `PLAN_REJECTED` thay vì fallback âm thầm. Các chapter draft, failed hoặc revision-required không được trở thành accepted canon; memory gần đây ưu tiên chapter đã accepted/synced. `docs/ARCHITECTURE.md` là tài liệu lịch sử V9–V12, không phải đặc tả hiện hành.

## Triển khai (GitHub + Netlify)
1. Đưa repo lên GitHub, nối với Netlify (hoặc kéo thả thư mục). `netlify.toml` đã cấu hình sẵn.
2. Đặt biến môi trường theo [`SECURITY_SETUP.md`](SECURITY_SETUP.md): `APP_PASSCODE`, `JOB_SECRET`, `ALLOWED_ORIGIN` (nên có cả ba).
3. Chế độ viết nền cần gói Netlify hỗ trợ Background Functions.
4. `netlify.toml` chặn truy cập công khai vào `tests/`, `netlify/`, `shared/`, `lib/`, `scripts/`, `docs/` và các file cấu hình/tài liệu gốc. Sau khi deploy, thử mở `/tests/core.test.js` — phải ra 404.

## Luồng viết một chương
1. **Viết** theo từng đoạn (thời gian chảy tự nhiên theo mạch kể, không nhãn ngày giờ đầu/cuối chương), tự nối tiếp tới khi đủ số từ và tới điểm kết (Ending Anchor).
2. **Mở rộng cuối** nếu còn thiếu từ: AI chỉ viết các đoạn mới + chỗ chèn, app ghép vào (không viết lại cả chương).
3. **Quality Gate:** chấm → vá cục bộ → chấm lại, tối đa 5 vòng. Chỉ còn cảnh báo nhẹ (không có lỗi nặng) thì duyệt kèm cảnh báo.
4. **Hậu kỳ gộp:** một phản hồi JSON cho tóm tắt, nhân vật, thế giới, status, gợi ý chương sau; rồi **Sync Canon**.

Chương "🟠 Cần sửa": bấm **🛠 AI tự sửa** (tự vá rồi chấm lại), hoặc sửa tay theo khung Quality rồi **🔍 Duyệt lại**. Bản cũ luôn được lưu trong lịch sử phiên bản.

## Giới hạn cần biết
- Mỗi lần gọi AI trả tối đa ~7800 token (`AI_MAX_OUTPUT_TOKENS`). Chương dài không thể "viết lại toàn bộ" trong một lần, nên mọi bước sửa/mở rộng đều làm theo từng đoạn.
- Chất lượng chấm của AI không cố định giữa các lần; lỗi nặng mới làm chương trượt, cảnh báo thì không.

## Phát triển
- `npm run sync` — chép `shared/core.js` vào khối `SHARED-CORE` của `index.html` và worker. **Không sửa tay khối này.**
- `npm test` — chạy toàn bộ test. E2E cần `pip install playwright && playwright install chromium`.
- Thêm tính năng mới: sửa `shared/core.js` (nếu dùng chung) → `npm run sync` → thêm test trong `tests/` → ghi vào `CHANGELOG.md`.
