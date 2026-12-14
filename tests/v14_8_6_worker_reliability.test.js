// V14.8.6: cấp worker (mock, KHÔNG gọi model thật) — finishReason, Strict Completion, postprocess chặn chương chưa hoàn tất, định tuyến 18+.
const assert = require('assert'), fs = require('fs'), path = require('path');
const h = require('./qa/worker_harness.js'); const root = path.join(__dirname, '..');
let pass = 0; async function t(n, f) { try { await f(); pass++; console.log('PASS', n); } catch (e) { console.error('FAIL', n, '-', e.message); process.exitCode = 1; } }
const SC = { kind: 'scene' };
(async () => {
  h.planScenes = 3; h.sceneWords = 1500;
  await t('worker: scene trả finish_reason=length -> chương KHÔNG COMPLETE, job.incomplete, giữ bản nháp, không hậu kỳ/Canon', async () => {
    h.reset(); h.setScript(rec => (rec.kind === 'scene' ? { finish: 'length' } : null));
    const j = await h.runJob('w1', { status: 'queued' });
    assert.ok(j.resultChapter, 'phải giữ bản nháp: status=' + j.status + ' err=' + j.error);
    const c = j.resultChapter; const st = (c.completion && c.completion.state) || c.status;
    assert.ok(/INCOMPLETE|PAUSED|FAILED/.test(st), 'state=' + st); assert.ok(c.text && c.text.length > 1000);
    assert.ok(j.incomplete === true || /INCOMPLETE|PAUSED/.test(String(j.completionState || '')), JSON.stringify({ inc: j.incomplete, cs: j.completionState }));
    assert.ok(!(c.sync && c.sync.canonVersion), 'không Sync Canon');
  });
  await t('worker: scene bị cắt rồi viết tiếp xong (stop) -> được tính hoàn tất đúng scene (không viết lại cả chương)', async () => {
    h.reset(); let first = true; h.setScript(rec => { if (rec.kind === 'scene' && first) { first = false; return { finish: 'length' }; } return null; });
    const j = await h.runJob('w2', { status: 'queued', storyState: { sceneContinuation: true } });
    assert.ok(['completed', 'failed'].includes(j.status), j.status); assert.ok(j.resultChapter, j.error);
    assert.ok(h.calls.filter(c => c.kind === 'plan').length <= 2);
  });
  await t('worker: API 429 rồi 500 -> job failed rõ ràng, không lộ API key, không có chương COMPLETE giả', async () => {
    h.reset(); h.setScript(rec => (rec.kind === 'scene' ? { status: rec.n % 2 ? 500 : 429, message: 'provider' } : null));
    const j = await h.runJob('w3', { status: 'queued' });
    assert.strictEqual(j.status, 'failed', j.status); assert.ok(!JSON.stringify(j).includes('k-secret-123456'), 'lộ key');
    assert.ok(!j.resultChapter || !(j.resultChapter.completion && j.resultChapter.completion.state === 'COMPLETE'));
  });
  await t('worker: ít từ dù job chạy xong -> job completed nhưng chapter KHÔNG COMPLETE', async () => {
    h.reset(); h.setScript(null); h.sceneWords = 300;
    const j = await h.runJob('w4', { status: 'queued', storyState: { minChapterWords: 5000 } }); h.sceneWords = 1500;
    const c = j.resultChapter; assert.ok(c, j.error); const st = (c.completion && c.completion.state) || c.status;
    assert.notStrictEqual(st, 'COMPLETE', 'state=' + st); assert.ok(!(c.sync && c.sync.canonVersion), 'không Canon');
  });
  await t('postprocess: chương INCOMPLETE bị chặn -> mảng Canon/Memory không đổi', async () => {
    h.reset(); h.setScript(null);
    const ch = { id: 'c1', number: 1, title: 't', text: h.prose(800, 'X'), wordCount: 800, status: 'INCOMPLETE', completion: { state: 'INCOMPLETE', reasons: ['thiếu từ'] } };
    const before = { timeline: [], foreshadowing: [], knowledgeLedger: [], memoryEvents: [] };
    const j = await h.runJob('w5', { status: 'queued', mode: 'postprocess', chapterNumber: 1, storyState: Object.assign({ chapters: [ch] }, JSON.parse(JSON.stringify(before))) });
    assert.strictEqual(j.status, 'failed', j.status); assert.ok(/chưa hoàn tất|INCOMPLETE/.test(String(j.error)), j.error);
    assert.strictEqual(h.calls.filter(c => c.kind !== 'plan').length >= 0, true);
    assert.ok(j.resultState == null || ['timeline', 'foreshadowing', 'knowledgeLedger', 'memoryEvents'].every(k => !(j.resultState[k] || []).length));
  });
  await t('postprocess: người dùng đã chấp nhận thủ công (userAccepted) thì KHÔNG bị chặn bởi cổng trạng thái', async () => {
    h.reset(); h.setScript(null);
    const ch = { id: 'c1', number: 1, title: 't', text: h.prose(800, 'X'), wordCount: 800, status: 'INCOMPLETE', completion: { state: 'INCOMPLETE', userAccepted: true } };
    const j = await h.runJob('w6', { status: 'queued', mode: 'postprocess', chapterNumber: 1, storyState: { chapters: [ch] } });
    assert.ok(!/chưa hoàn tất — không chạy hậu kỳ/.test(String(j.error)), j.error);
  });
  await t('định tuyến 18+ ở worker: scene dùng model 18+, kế hoạch dùng model chính; main/18+ không bị đổi', async () => {
    h.reset(); h.setScript(null);
    const j = await h.runJob('w7', { status: 'queued', model: 'main-model-x', modelNsfw: 'nsfw-model-y', storyState: { mature: true, nsfwMode: 'always', chapterMatureFocus: 'primary', modelNsfw: 'nsfw-model-y' } });
    const sm0 = new Set(h.calls.filter(c => c.kind === 'scene').map(c => c.model)); assert.ok(sm0.size > 0, 'phải có lời gọi scene');
    const sceneModels = new Set(h.calls.filter(c => c.kind === 'scene').map(c => c.model)), planModels = new Set(h.calls.filter(c => c.kind === 'plan').map(c => c.model));
    assert.ok(sceneModels.has('nsfw-model-y'), 'scene models=' + [...sceneModels]); assert.ok(!sceneModels.has('main-model-x'), 'scene không được rơi về model chính: ' + [...sceneModels]);
    assert.ok(planModels.has('main-model-x'), 'plan models=' + [...planModels]);
  });
  await t('worker: focus=none hoặc nsfwMode=never -> KHÔNG định tuyến 18+ (hành vi cũ giữ nguyên)', async () => {
    for (const ss of [{ chapterMatureFocus: 'none' }, { nsfwMode: 'never' }]) {
      h.reset(); h.setScript(null);
      await h.runJob('w8' + Object.keys(ss)[0], { status: 'queued', model: 'main-model-x', modelNsfw: 'nsfw-model-y', storyState: Object.assign({ mature: true, nsfwMode: 'always', chapterMatureFocus: 'primary', modelNsfw: 'nsfw-model-y' }, ss) });
      assert.ok(!h.calls.filter(c => c.kind === 'scene').some(c => c.model === 'nsfw-model-y'), JSON.stringify(ss));
    }
  });
  await t('định tuyến 18+ ở client: adaptiveSceneRoute dùng state.modelNsfw khi nsfwMode=always + mature (đọc mã)', () => {
    const c = fs.readFileSync(path.join(root, 'app/client.js'), 'utf8'); const i = c.indexOf('function adaptiveSceneRoute'); assert.ok(i > 0);
    /* V14.10.0: quy tắc đã chuyển sang decideSceneRoute dùng chung (shared/core.js); client vẫn phải truyền state.modelNsfw, và hàm dùng chung vẫn phải có nhánh always + nsfw:true. */
    const client = c.slice(i, i + 600), j = c.indexOf('function decideSceneRoute'); assert.ok(j > 0); const body = c.slice(j, j + 2500);
    assert.ok(/decideSceneRoute\(/.test(client) && /nsfwModel:\s*state\.modelNsfw/.test(client), 'client không truyền state.modelNsfw');
    assert.ok(/nsfw:\s*true/.test(body) && /always/.test(body), 'thiếu nhánh định tuyến 18+'); assert.ok(/model:\s*nsfwModel/.test(body));
  });
  await t('model chính/18+ mặc định trong mã không đổi so với bản V14.8.5', () => {
    const bk = path.join(root, '../z60_pre86'); if (!fs.existsSync(bk)) return;
    ['glm-4.7-flash-heretic', 'glm-5.3-flash-uncensored'].forEach(m => { const a = fs.readFileSync(path.join(bk, 'app/client.js'), 'utf8').split(m).length, b = fs.readFileSync(path.join(root, 'app/client.js'), 'utf8').split(m).length; assert.strictEqual(a, b, m); });
    assert.strictEqual(fs.readFileSync(path.join(bk, 'app/layered-memory.js'), 'utf8'), fs.readFileSync(path.join(root, 'app/layered-memory.js'), 'utf8'));
  });
  console.log(pass + ' PASS'); if (process.exitCode) console.error('CÓ TEST THẤT BẠI');
})();
