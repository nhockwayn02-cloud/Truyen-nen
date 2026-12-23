# BACKWARD COMPATIBILITY V14.11.2
- Chỉ THÊM trường `plotContext` (buildChapterData/hydrateFromRecord); bản ghi V14.11.1 không có trường này hydrate bình thường (test 6b), Story Bible giữ nguyên.
- Truyện cũ không có plotContext: không có khối Plot, `adaptiveStats.plotContext=null` (test worker).
- Backup/Checkpoint mang plotContext additive (test 6c). Storage key, Memory L0–L5, Character DB, schema cũ không đổi. Cờ mới `profileLocked` là trường thêm.
- Kiểm bằng mock/fixture; chưa thử trên dữ liệu người dùng thật.
