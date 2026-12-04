// V14.8.3: cấp worker — job lỗi giữa chừng giữ checkpoint; job mới nhận checkpoint thì KHÔNG lập plan lại và KHÔNG viết lại scene đã xong.
const assert = require('assert'), fs = require('fs'), path = require('path');
const h = require('./qa/worker_harness.js'); const root = path.join(__dirname, '..');
let pass = 0; async function t(n, f) { try { await f(); pass++; console.log('PASS', n); } catch (e) { console.error('FAIL', n, '-', e.message); process.exitCode = 1; } }
(async () => {
  h.planScenes = 3; h.sceneWords = 1500; let saved = null;
  await t('job lỗi API ở scene 3 -> job failed nhưng GIỮ checkpoint 2 scene đã xong', async () => {
    h.reset(); h.setScript(rec => (rec.kind === 'scene' && rec.n >= 2 ? { status: 500, message: 'provider down' } : null));
    const j = await h.runJob('r1', { resumeCheckpoint: null, status: 'queued' });
    assert.strictEqual(j.status, 'failed', 'status=' + j.status + ' err=' + j.error);
    assert.ok(j.resumeCheckpoint && j.resumeCheckpoint.scenes.length === 2, JSON.stringify(j.resumeCheckpoint && j.resumeCheckpoint.scenes.length));
    assert.ok(j.resumeCheckpoint.scenes.every((s, k) => s.index === k && h.wc(s.text) > 500)); saved = JSON.parse(JSON.stringify(j.resumeCheckpoint));
  });
  await t('job mới nhận checkpoint: không lập plan lại, chỉ viết scene 3, giữ nguyên chữ scene 1-2, xong thì bỏ checkpoint', async () => {
    assert.ok(saved, 'cần checkpoint từ ca trước'); h.reset(); h.setScript(null);
    const j = await h.runJob('r2', { resumeCheckpoint: saved, status: 'queued', error: null });
    const planCalls = h.calls.filter(c => c.kind === 'plan').length, sceneCalls = h.calls.filter(c => c.kind === 'scene').length;
    assert.strictEqual(j.status, 'completed', 'status=' + j.status + ' err=' + j.error);
    assert.strictEqual(planCalls, 0, 'plan gọi ' + planCalls); assert.ok(sceneCalls >= 1 && sceneCalls <= 2, 'scene gọi ' + sceneCalls + ' (chỉ scene 3, tối đa +1 retry)');
    const txt = j.resultChapter.text; saved.scenes.forEach(s => assert.ok(txt.includes(s.text.slice(0, 100)), 'scene ' + s.index + ' phải giữ nguyên'));
    assert.strictEqual(j.resultChapter.wordCount > 3000, true); assert.ok(!j.resumeCheckpoint || j.resumeCheckpoint.scenes.length >= 2);
  });
  await t('checkpoint của chương/Outline khác bị bỏ (sig lệch) -> chạy đầy đủ, có lập plan', async () => {
    h.reset(); h.setScript(null);
    const j = await h.runJob('r3', { resumeCheckpoint: Object.assign({}, saved, { sig: 'cp_khac' }), status: 'queued', error: null });
    assert.strictEqual(j.status, 'completed', j.error); assert.ok(h.calls.filter(c => c.kind === 'plan').length >= 1);
  });
  await t('create-job nhận resumeCheckpoint (có giới hạn kích thước) và job-status chỉ trả khi job đã dừng/hết hạn', () => {
    const cj = fs.readFileSync(path.join(root, 'netlify/functions/create-job.js'), 'utf8'), js = fs.readFileSync(path.join(root, 'netlify/functions/job-status.js'), 'utf8');
    assert.ok(/resumeCheckpoint:[^\n]*2000000/.test(cj)); assert.ok(/resumeCheckpoint:\(job\.resumeCheckpoint[^\n]*240000/.test(js));
  });
  await t('client: lưu checkpoint theo scene, hỏi khôi phục, xóa khi COMPLETE, có try/catch với localStorage', () => {
    const c = fs.readFileSync(path.join(root, 'app/client.js'), 'utf8');
    ['onSceneDone: cp => { xtaCpSave(cp); }', 'xtaCpAskResume(', 'xtaCpClear();   /* V14.8.3: chương COMPLETE'].forEach(k => assert.ok(c.includes(k), k));
    assert.ok(/function xtaCpRead\(\)\{ try\{/.test(c) && /function xtaCpSave\(cp\)\{\s*try\{/.test(c));
  });
  console.log(pass + ' PASS');
})();
