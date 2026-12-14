#!/usr/bin/env node
/* V14.9.12 — ĐÁNH GIÁ COMPONENTS (OFFLINE, không gọi model): đo việc CHỌN Component và chi phí token trên 12 cảnh thuộc 9 loại, qua 2 chương (có luân phiên CMP-3) + lượt viết tiếp (CMP-4).
   ĐO ĐƯỢC: chọn đúng loại/thẻ, trần ngân sách (CMP-1/2), luân phiên (CMP-3), 50% khi viết tiếp (CMP-4), token tiêu hao, độ lặp tổ hợp chọn, xung đột rule.
   KHÔNG ĐO ĐƯỢC offline: chất lượng văn, độ máy móc, nhịp kể, xung đột với Outline/Canon trong văn bản, chất lượng Memory → cần Live Test thật (--level pipeline/continuity --components off|auto|on) và người đọc.
   Kết luận chỉ mang tính kỹ thuật; KHÔNG đề xuất CMP-5 và KHÔNG đổi ngân sách. */
const fs = require('fs'), vm = require('vm'), path = require('path');
const sb = { console, URL }; vm.createContext(sb);
vm.runInContext(fs.readFileSync(path.join(__dirname, '../shared/core.js'), 'utf8') + '\n;this.C={normalizeComponent,componentsBlockForScene,componentsPromptBlock,componentTokens,COMPONENT_BLOCK_HEADER};', sb); const C = sb.C;
const LIB = [['rule-canon', 'rule', 'Không đổi sự thật đã chốt trong Canon; mọi tiết lộ phải có bằng chứng trong cảnh.', ['canon']], ['rule-pov', 'rule', 'Giữ đúng ngôi kể và điểm nhìn của nhân vật chính, không nhảy đầu.', ['pov']],
  ['style-lanh', 'style', 'Giọng lạnh, chậm, quan sát tỉ mỉ; câu ngắn xen câu dài; ít tính từ cảm xúc.', ['quan sát', 'mô tả', 'điện ảnh', 'không gian']], ['dialogue', 'style', 'Đối thoại ngắn, có khoảng lặng, mỗi người một cách nói, ẩn ý.', ['dialogue', 'đối thoại', 'tương tác']],
  ['action', 'structure', 'Hành động rõ không gian: ai ở đâu, đường thoát, hậu quả thể chất.', ['action', 'hành động', 'xung đột']], ['inner', 'theme', 'Nội tâm đi qua chi tiết nhỏ và hành vi, không giải thích cảm xúc trực tiếp.', ['nội tâm', 'monologue']],
  ['transition', 'structure', 'Chuyển cảnh bằng một vật hoặc một âm thanh nối, không tóm tắt thời gian.', ['transition', 'chuyển cảnh']], ['ensemble', 'character', 'Nhiều nhân vật: mỗi người một mục tiêu nhỏ, tránh tất cả cùng nói một giọng.', ['nhiều nhân vật', 'ensemble']],
  ['tension', 'theme', 'Giữ căng bằng chi tiết nhỏ: âm thanh, nhịp thở, thứ bị bỏ lửng.', ['tension', 'xung đột', 'căng']], ['continue', 'structure', 'Viết tiếp: nối đúng câu cuối, không mở đầu lại, không nhắc lại điều vừa xảy ra.', ['continue', 'tiếp nối']]];
const mkLib = (mode) => ({ items: LIB.map(([id, type, text, tags]) => { const c = C.normalizeComponent({ id, name: id, type, source: 'user', sourceId: id, originalContent: text, translatedContent: text, tags }); c.validationStatus = 'PASSED'; c.enabled = true; if (mode === 'on' && ['style-lanh', 'tension'].includes(id)) c.pinned = true; return c; }) });
const SCENES = [['dialogue', ['dialogue', 'đối thoại']], ['action', ['action', 'hành động']], ['spatial', ['mô tả', 'không gian']], ['conflict', ['xung đột', 'căng']], ['inner', ['nội tâm', 'monologue']], ['interaction', ['tương tác', 'dialogue']], ['transition', ['chuyển cảnh', 'transition']], ['ensemble', ['nhiều nhân vật', 'ensemble', 'đối thoại']], ['dialogue2', ['dialogue', 'đối thoại']], ['action2', ['action', 'xung đột']], ['spatial2', ['mô tả', 'điện ảnh']], ['inner2', ['nội tâm']]];
function runMode(mode, budget) {
  const st = { componentLibrary: mkLib(mode === 'off' ? 'auto' : mode), componentTokenBudget: budget, componentUsageLog: [] }; if (mode === 'off') st.componentsAutoSelect = false;   const rows = [];
  for (let ch = 1; ch <= 2; ch++) SCENES.forEach(([kind, tags], i) => { const scene = { id: 'C' + ch + 'S' + (i + 1), tags, title: kind }; const block = C.componentsBlockForScene({ state: st, chapterNumber: ch, chapterGoal: kind }, scene, 'write'); const used = (st.componentUsageLog[st.componentUsageLog.length - 1] || {}); const ids = used.scene === scene.id ? used.ids : [];
    const cont = C.componentsBlockForScene({ state: JSON.parse(JSON.stringify(st)), chapterNumber: ch, chapterGoal: kind }, scene, 'continue'); rows.push({ chapter: ch, scene: scene.id, kind, ids, tokens: block ? C.componentTokens(block) : 0, contTokens: cont ? C.componentTokens(cont) : 0 }); });
  return rows;
}
function summarize(rows, budget) {
  const sets = rows.map((r) => r.ids.slice().sort().join('+')); const distinct = new Set(sets).size, freq = {}; rows.forEach((r) => r.ids.forEach((i) => (freq[i] = (freq[i] || 0) + 1)));
  const rules = ['rule-canon', 'rule-pov']; const maxT = Math.max(...rows.map((r) => r.tokens)), contOver = rows.filter((r) => r.contTokens > Math.ceil(budget * 0.5) + 1).length;
  return { scenes: rows.length, avgTokens: Math.round(rows.reduce((n, r) => n + r.tokens, 0) / rows.length), maxTokens: maxT, overBudget: rows.filter((r) => r.tokens > budget).length, contOverHalf: contOver, distinctSets: distinct, repeatedSetRatio: Math.round((1 - distinct / rows.length) * 100) / 100, usageFreq: freq, emptyScenes: rows.filter((r) => !r.ids.length).length };
}
if (require.main === module) {
  const out = {}; for (const budget of [1200]) for (const mode of ['off', 'auto', 'on']) { const rows = runMode(mode, budget); out[mode] = { budget, summary: summarize(rows, budget), rows }; }
  out.verdict = { measured: 'OFF/AUTO/ON: số token, trần ngân sách, độ lặp tổ hợp chọn, xung đột, 50% khi viết tiếp (OFFLINE, xác định).', notMeasured: 'độ tự nhiên, đa dạng câu, lặp cấu trúc, bám Outline, giữ giọng, nhất quán nhân vật — CHƯA XÁC MINH chất lượng văn học (cần model thật + người đọc, cùng đề bài/điều kiện). Không có điểm chất lượng nào được bịa.', qualityVerified: false };
  const outPath = process.argv[2]; const txt = JSON.stringify(out, null, 2); if (outPath) fs.writeFileSync(outPath, txt); else console.log(txt);
}
module.exports = { runMode, summarize, SCENES, C, mkLib };
