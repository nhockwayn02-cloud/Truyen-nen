'use strict';
/* V14.11.0 — Parity Client/Worker cho Natural Scene Engine + Scene Lifecycle (kiểm tĩnh trên mã + chạy sync --check). */
const assert = require('assert'), fs = require('fs'), path = require('path'), cp = require('child_process');
const R = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const core = R('shared/core.js'), client = R('app/client.js'), worker = R('netlify/functions/write-chapter-background.js');
let n = 0; const t = (name, f) => { f(); n++; console.log('PASS ' + name); };
t('sync --check OK (client + worker khớp shared/core.js)', () => { const r = cp.spawnSync(process.execPath, [path.join(__dirname, '../scripts/sync-shared.js'), '--check'], { encoding: 'utf8' }); assert.strictEqual(r.status, 0, r.stdout + r.stderr); });
const pieces = ['function classifySceneLifecycle(', 'const SCENE_LIFECYCLE = ', 'const NATURAL_SCENE_ENGINE_BLOCK = ', 'const UNFINISHED_PREV_SCENE_RULE = ', 'const HOT_SCENE_FINISH_RULE = ', 'function hotContinueIntent(', "lcPre.state === 'INTERRUPTED'", 'const lcFin = classifySceneLifecycle(', 'lifecycleCarriesOver(', 'function sceneFlowIntent(', 'function chapterEndsUnfinished(', 'const CONTINUITY_GUARD_RULE = ', 'const CHARACTER_EMBODIMENT_GUIDANCE = ', "function submissionLadderBlock(st, chapterNumber, priorChapters) { return ''; }"];
pieces.forEach(p => t('cả client và worker có: ' + p.slice(0, 48), () => { assert.ok(core.includes(p), 'core'); assert.ok(client.includes(p), 'client'); assert.ok(worker.includes(p), 'worker'); }));
t('đoạn bộ phân loại vòng đời giống hệt giữa core, client, worker', () => {
  const grab = s => { const i = s.indexOf('function classifySceneLifecycle('); return s.slice(i, s.indexOf('\n}\n', i) + 3); };
  assert.strictEqual(grab(client), grab(core)); assert.strictEqual(grab(worker), grab(core));
});
t('prompt scene (một hàm dùng chung) chèn khối Natural Scene Engine trước khối văn phong; luật nối dùng chung', () => {
  const i = core.indexOf('NATURAL_SCENE_ENGINE_BLOCK,\n    vietnameseNovelWritingPrompt(),'); assert.ok(i > 0);
  assert.ok(/o\.prevUnfinished \? \(o\.isOpeningScene \? UNFINISHED_SCENE_RULE : UNFINISHED_PREV_SCENE_RULE\)/.test(core));
});
t('không còn bản prompt cảnh nóng cũ ghi đè: luật khép trọn chỉ nằm ở HOT_SCENE_FINISH_RULE (lượt phục hồi)', () => {
  const uses = (core.match(/HOT_SCENE_FINISH_RULE/g) || []).length; assert.strictEqual(uses, 2, 'định nghĩa + dùng ở buildHotFinishPrompt, thực tế ' + uses);
  assert.ok(!/HOT_SCENE_COMPLETION_RULE\s*=\s*'[^']*PHẢI ĐI TRỌN MỘT VÒNG/.test(core));
});
t('khóa cấu hình hiện có còn nguyên (nsfwMode/spiceAlways/hotSceneLength, 2000 từ, Hot Finish 4000)', () => {
  ['hotSceneLength', 'spiceAlways', 'nsfwMode'].forEach(k => assert.ok(client.includes(k) || core.includes(k), k));
  assert.ok(core.includes('sc.targetWords = Math.max(Number(sc.targetWords) || 0, 2000);')); assert.ok(/maxTokens: 4000, temperature: 0\.7/.test(core));
});
console.log('v14_11_0 parity: ' + n + ' PASS (tĩnh/cục bộ)');
