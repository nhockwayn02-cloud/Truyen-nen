// V14.9.9 (C-1): Component phải xuất hiện cả trong prompt viết tiếp / Hot Finish / top-up (không chỉ prompt viết scene). MOCK: thư viện tự dựng, không gọi model.
const fs = require('fs'), vm = require('vm'), path = require('path'), assert = require('assert');
const R = p => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const sb = { console, URL }; vm.createContext(sb);
vm.runInContext(R('shared/core.js') + '\n;this.__c={normalizeComponent,buildSceneContinuationPrompt,buildHotFinishPrompt,buildAdaptiveSceneTopUpPrompt,buildAdaptiveSceneWritePrompt,buildSalvageContinuePrompt};', sb);
const C = sb.__c;
let pass = 0, fail = 0; const t = (n, f) => { try { f(); pass++; console.log('  ok  ' + n); } catch (e) { fail++; console.log('  FAIL ' + n + '\n     ' + e.message); } };
const comp = name => { const c = C.normalizeComponent({ id: 'id_' + name, name, type: 'rule', source: 'user', sourceId: name, originalContent: 'Orig ' + name, translatedContent: 'Chỉ thị ' + name + ' cho cảnh.', tags: ['rain'], triggerTags: [] }); c.validationStatus = 'PASSED'; c.enabled = true; return c; };
const mkState = () => ({ componentLibrary: { items: [comp('mưa')] } });
const scene = { id: 'S1', title: 'rain', tags: ['rain'], targetWords: 800, purpose: 'p' };
const MARK = /COMPONENT HỖ TRỢ SÁNG TÁC/, ITEM = /Chỉ thị mưa/;
t('1 Viết tiếp: có Component khi caller truyền state', () => { const p = C.buildSceneContinuationPrompt({ scene, state: mkState(), chapterNumber: 2, text: 'Mưa rơi.', currentWords: 2, remaining: 300 }); assert.ok(MARK.test(p) && ITEM.test(p)); });
t('2 Hot Finish: có Component khi truyền state', () => { const p = C.buildHotFinishPrompt({ text: 'Mưa rơi.', scene, state: mkState(), chapterNumber: 2 }); assert.ok(MARK.test(p) && ITEM.test(p)); });
t('3 Top-up: có Component khi truyền state + scene', () => { const p = C.buildAdaptiveSceneTopUpPrompt({ state: mkState(), scene, chapterNumber: 2, currentWords: 1500, needWords: 600, previousTail: 'x' }); assert.ok(MARK.test(p) && ITEM.test(p)); });
t('4 Tương thích ngược: không state / không scene / thư viện rỗng → prompt như cũ, không lỗi', () => {
  assert.ok(!MARK.test(C.buildSceneContinuationPrompt({ scene, text: 'a', currentWords: 1, remaining: 300 })));
  assert.ok(!MARK.test(C.buildHotFinishPrompt({ text: 'a', scene })));
  assert.ok(!MARK.test(C.buildAdaptiveSceneTopUpPrompt({ state: mkState(), currentWords: 1500, needWords: 600 })));
  assert.ok(!MARK.test(C.buildSceneContinuationPrompt({ scene, state: { componentLibrary: { items: [] } }, text: 'a', currentWords: 1, remaining: 300 })));
  assert.ok(!MARK.test(C.buildSceneContinuationPrompt({ scene, state: { componentLibrary: { items: [{ junk: 1 }, null] } }, text: 'a', currentWords: 1, remaining: 300 })));
});
t('5 Component tắt / componentsAutoSelect=false không vào prompt viết tiếp', () => { const st = mkState(); st.componentsAutoSelect = false; assert.ok(!MARK.test(C.buildSceneContinuationPrompt({ scene, state: st, text: 'a', currentWords: 1, remaining: 300 }))); const st2 = mkState(); st2.componentLibrary.items[0].enabled = false; assert.ok(!MARK.test(C.buildHotFinishPrompt({ text: 'a', scene, state: st2 }))); });
t('6 Prompt salvage (khôi phục lỗi sinh văn) KHÔNG chèn Component (giữ nguyên, ngắn gọn)', () => { assert.ok(!MARK.test(C.buildSalvageContinuePrompt({ text: 'a', scene, remaining: 200, state: mkState() }))); });
t('7 Component nằm TRƯỚC đoạn văn HIỆN CÓ (không bị đoạn dài đẩy mất) và header nêu ưu tiên thấp hơn Canon', () => { const p = C.buildSceneContinuationPrompt({ scene, state: mkState(), text: 'x '.repeat(900), currentWords: 900, remaining: 300 }); assert.ok(p.indexOf('COMPONENT HỖ TRỢ') < p.lastIndexOf('HIỆN CÓ (') && /ưu tiên THẤP HƠN/.test(p)); });
t('8 Caller client + worker truyền state vào cả 3 prompt', () => { for (const f of ['app/client.js', 'netlify/functions/write-chapter-background.js']) { const s = R(f); assert.ok(/buildHotFinishPrompt\(\{ text: accepted, scene, state: st, chapterNumber \}\)/.test(s), f); assert.ok(/buildSceneContinuationPrompt\(\{ scene, state: st, chapterNumber, text: accepted,/.test(s), f); assert.ok(/buildAdaptiveSceneTopUpPrompt\(\{\s*state: st, chapterNumber, scene: graph\.scenes\[graph\.scenes\.length - 1\]/.test(s), f); } });
console.log('\n' + pass + ' PASS, ' + fail + ' FAIL'); process.exit(fail ? 1 : 0);
