/* V14.9.12 — CONTINUITY ASSERTIONS (có cấu trúc, không so chuỗi mù quáng).
   Đầu vào: hai "ledger" (trước/sau một chương) mô tả trạng thái truyện đã mang theo. Mỗi kiểm tra trả:
   { code, name, chapter, scene, before, after, severity: 'critical'|'major'|'minor', result: 'PASS'|'FAIL', message }.
   Ledger = { chapter:n, text, scenes:[{id,text}], characters:{Tên:{age,role,...}}, items:{Tên:{holder,state,changedBy}}, knowledge:{Tên:[{fact,learnedIn}]},
              timeline:[{chapter,scene,time(số tăng dần),place,who:[...]}], relationships:{"A|B":{status,changedBy}}, canon:[{id,chapter,evidence}],
              outline:[{chapter,id,keywords:[...]}], threads:[{id,state:'open'|'paid',plantedIn,payoffBy}], memory:{L0..L5}, checkpoint:{chapterDone,scenesDone},
              completion:{state,unfinishedScenes:[]} }.
   Lưu ý trung thực: đây là kiểm tra trên DỮ LIỆU CÓ CẤU TRÚC đã mang giữa các chương + bằng chứng trong văn bản (từ khoá Outline, evidence của Canon); nó KHÔNG hiểu ngữ nghĩa tự do của văn xuôi. */
const R = (o) => Object.assign({ scene: null, before: null, after: null, severity: 'major' }, o, { result: o.fail ? 'FAIL' : 'PASS' });
const norm = (s) => String(s || '').toLowerCase().normalize('NFC');
const has = (text, kw) => norm(text).includes(norm(kw));
const sig = (s) => { let h = 5381; s = norm(s).replace(/\s+/g, ' ').trim(); for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0; return h; };

function checkCharacterLoss(b, a) {
  const out = []; for (const [name, prof] of Object.entries(b.characters || {})) {
    const now = (a.characters || {})[name]; if (!now) { out.push(R({ code: 'CT-01', name: 'mất nhân vật', chapter: a.chapter, before: name, after: null, severity: 'critical', fail: true, message: 'Nhân vật "' + name + '" biến mất khỏi Character DB.' })); continue; }
    for (const [k, v] of Object.entries(prof)) if (v != null && v !== '' && (now[k] == null || now[k] === '' || (now[k] !== v && !(now.changedFields || []).includes(k)))) out.push(R({ code: 'CT-01', name: 'mất/đổi thông tin nhân vật', chapter: a.chapter, before: name + '.' + k + '=' + v, after: name + '.' + k + '=' + now[k], severity: k === 'age' || k === 'identity' ? 'critical' : 'major', fail: true, message: 'Trường "' + k + '" của ' + name + ' mất/đổi không có changedFields.' }));
  } return out.length ? out : [R({ code: 'CT-01', name: 'thông tin nhân vật được giữ', chapter: a.chapter, fail: false, message: 'OK' })];
}
function checkItems(b, a) {
  const out = []; for (const [it, st] of Object.entries(b.items || {})) { const now = (a.items || {})[it]; if (!now) { out.push(R({ code: 'CT-02', name: 'mất vật phẩm', chapter: a.chapter, before: it, severity: 'major', fail: true, message: 'Vật phẩm "' + it + '" biến mất.' })); continue; }
    if ((now.holder !== st.holder || now.state !== st.state) && !now.changedBy) out.push(R({ code: 'CT-02', name: 'trạng thái vật phẩm đổi không lý do', chapter: a.chapter, before: it + ':' + st.holder + '/' + st.state, after: it + ':' + now.holder + '/' + now.state, severity: 'major', fail: true, message: 'Chủ/trạng thái vật phẩm đổi nhưng không có sự kiện (changedBy).' })); }
  return out.length ? out : [R({ code: 'CT-02', name: 'trạng thái vật phẩm hợp lệ', chapter: a.chapter, fail: false, message: 'OK' })];
}
function checkKnowledge(a) {
  const out = []; for (const [who, list] of Object.entries(a.knowledge || {})) for (const k of list || []) if (Number(k.learnedIn) > Number(a.chapter)) out.push(R({ code: 'CT-03', name: 'biết trước cơ hội', chapter: a.chapter, before: who + ' học "' + k.fact + '" ở chương ' + k.learnedIn, after: 'đã biết ở chương ' + a.chapter, severity: 'critical', fail: true, message: who + ' biết "' + k.fact + '" trước khi có cơ hội.' }));
  return out.length ? out : [R({ code: 'CT-03', name: 'không có kiến thức vượt mốc', chapter: a.chapter, fail: false, message: 'OK' })];
}
function checkTimeline(b, a) {
  const tl = (a.timeline || []).slice().sort((x, y) => x.chapter - y.chapter || String(x.scene).localeCompare(String(y.scene))), out = [];
  for (let i = 1; i < tl.length; i++) if (tl[i].time < tl[i - 1].time) out.push(R({ code: 'CT-04', name: 'thời gian lùi', chapter: tl[i].chapter, scene: tl[i].scene, before: 't=' + tl[i - 1].time, after: 't=' + tl[i].time, severity: 'major', fail: true, message: 'Thời gian đi lùi không có giải thích (hồi tưởng phải đánh dấu flashback).' }));
  const at = {}; for (const e of tl) for (const w of e.who || []) { const k = w + '@' + e.time; if (at[k] && at[k] !== e.place) out.push(R({ code: 'CT-04', name: 'một người ở hai nơi', chapter: e.chapter, scene: e.scene, before: w + ' ở ' + at[k], after: w + ' ở ' + e.place, severity: 'critical', fail: true, message: w + ' ở hai nơi cùng thời điểm ' + e.time + '.' })); at[k] = e.place; }
  const prevN = (b.timeline || []).length; if ((a.timeline || []).length < prevN) out.push(R({ code: 'CT-04', name: 'mất mốc thời gian', chapter: a.chapter, before: prevN + ' mốc', after: (a.timeline || []).length + ' mốc', severity: 'major', fail: true, message: 'Timeline bị rút ngắn.' }));
  return out.length ? out : [R({ code: 'CT-04', name: 'timeline nhất quán', chapter: a.chapter, fail: false, message: 'OK' })];
}
function checkRelationships(b, a) {
  const out = []; for (const [k, r] of Object.entries(b.relationships || {})) { const now = (a.relationships || {})[k]; if (!now) { out.push(R({ code: 'CT-05', name: 'mất quan hệ', chapter: a.chapter, before: k, severity: 'major', fail: true, message: 'Quan hệ ' + k + ' mất.' })); continue; }
    if (now.status !== r.status && !now.changedBy) out.push(R({ code: 'CT-05', name: 'quan hệ đổi không lý do', chapter: a.chapter, before: k + '=' + r.status, after: k + '=' + now.status, severity: 'major', fail: true, message: 'Quan hệ đổi mà không có sự kiện.' })); }
  return out.length ? out : [R({ code: 'CT-05', name: 'quan hệ được giữ/đổi có lý do', chapter: a.chapter, fail: false, message: 'OK' })];
}
/* Canon đã xác nhận: bằng chứng (evidence) phải còn nguyên trong văn bản chương gốc, và bản ledger sau không được đổi nội dung evidence/chương. */
function checkCanon(b, a, chapterTexts) {
  const out = []; for (const c of b.canon || []) { const now = (a.canon || []).find((x) => x.id === c.id); if (!now) { out.push(R({ code: 'CT-06', name: 'mất sự kiện Canon', chapter: c.chapter, before: c.id, severity: 'critical', fail: true, message: 'Sự kiện Canon ' + c.id + ' bị xoá khỏi ledger.' })); continue; }
    if (now.evidence !== c.evidence || now.chapter !== c.chapter) out.push(R({ code: 'CT-06', name: 'Canon bị viết lại', chapter: c.chapter, before: c.evidence, after: now.evidence, severity: 'critical', fail: true, message: 'Sự kiện Canon ' + c.id + ' bị sửa.' }));
    const t = chapterTexts && chapterTexts[c.chapter]; if (t != null && !has(t, c.evidence)) out.push(R({ code: 'CT-06', name: 'văn bản chương Canon bị đổi', chapter: c.chapter, before: c.evidence, after: '(không còn trong văn bản)', severity: 'critical', fail: true, message: 'Chương ' + c.chapter + ' không còn bằng chứng của ' + c.id + '.' })); }
  return out.length ? out : [R({ code: 'CT-06', name: 'Canon nguyên vẹn', chapter: a.chapter, fail: false, message: 'OK' })];
}
function checkOutline(a) {
  const out = [], beats = (a.outline || []).filter((o) => o.chapter === a.chapter);
  for (const o of beats) { const miss = (o.keywords || []).filter((k) => !has(a.text, k)); if (miss.length === (o.keywords || []).length && miss.length) out.push(R({ code: 'CT-07', name: 'bỏ qua Outline', chapter: a.chapter, before: o.id + ':' + o.keywords.join('|'), after: '(không có từ khoá nào trong chương)', severity: 'major', fail: true, message: 'Mục Outline ' + o.id + ' bị bỏ qua.' })); }
  return out.length ? out : [R({ code: 'CT-07', name: 'Outline được bám', chapter: a.chapter, fail: false, message: beats.length ? 'OK' : 'không có mục Outline cho chương này' })];
}
function checkThreads(b, a) {
  const out = []; for (const th of b.threads || []) if (th.state === 'open') { const now = (a.threads || []).find((x) => x.id === th.id); if (!now) out.push(R({ code: 'CT-08', name: 'mất foreshadowing', chapter: a.chapter, before: th.id, severity: 'major', fail: true, message: 'Tuyến ' + th.id + ' đang mở biến mất không qua payoff.' })); else if (now.state === 'paid' && th.payoffBy && a.chapter < Number(th.payoffBy.from || 0)) out.push(R({ code: 'CT-08', name: 'payoff quá sớm', chapter: a.chapter, before: 'mở', after: 'đã payoff', severity: 'minor', fail: true, message: 'Payoff trước chương dự kiến.' })); }
  return out.length ? out : [R({ code: 'CT-08', name: 'tuyến foreshadowing được giữ', chapter: a.chapter, fail: false, message: 'OK' })];
}
function checkMemory(b, a) {
  const out = [], nonEmpty = (v) => v != null && (Array.isArray(v) ? v.length : typeof v === 'object' ? Object.keys(v).length : String(v).trim().length) > 0;
  for (const L of ['L0', 'L1', 'L2', 'L3', 'L4', 'L5']) { const bv = (b.memory || {})[L], av = (a.memory || {})[L]; if (nonEmpty(bv) && !nonEmpty(av)) out.push(R({ code: 'CT-09', name: 'Memory ' + L + ' bị xoá/rỗng', chapter: a.chapter, before: 'có dữ liệu', after: 'rỗng', severity: 'critical', fail: true, message: 'Memory ' + L + ' rỗng sau chương.' }));
    else if (nonEmpty(bv) && Array.isArray(bv) && Array.isArray(av) && av.length < bv.length) out.push(R({ code: 'CT-09', name: 'Memory ' + L + ' bị rút', chapter: a.chapter, before: bv.length + ' mục', after: av.length + ' mục', severity: 'major', fail: true, message: 'Memory ' + L + ' mất mục (ghi đè?).' })); }
  return out.length ? out : [R({ code: 'CT-09', name: 'Memory không bị ghi đè/rỗng', chapter: a.chapter, fail: false, message: 'OK' })];
}
function checkCheckpoint(b, a) {
  const c = a.checkpoint || {}, p = (b.checkpoint || {}); const out = [];
  if (c.chapterDone != null && c.chapterDone !== a.chapter) out.push(R({ code: 'CT-10', name: 'checkpoint không phản ánh tiến độ', chapter: a.chapter, before: 'chương ' + a.chapter, after: 'checkpoint=' + c.chapterDone, severity: 'critical', fail: true, message: 'Checkpoint chapterDone sai.' }));
  if (p.chapterDone != null && c.chapterDone != null && c.chapterDone < p.chapterDone) out.push(R({ code: 'CT-10', name: 'checkpoint lùi', chapter: a.chapter, before: p.chapterDone, after: c.chapterDone, severity: 'critical', fail: true, message: 'Checkpoint lùi.' }));
  return out.length ? out : [R({ code: 'CT-10', name: 'checkpoint khớp tiến độ', chapter: a.chapter, fail: false, message: 'OK' })];
}
function checkScenes(a) {
  const out = [], seen = new Map(); (a.scenes || []).forEach((s, i) => { const h = sig(s.text); if (seen.has(h) && String(s.text || '').length > 80) out.push(R({ code: 'CT-11', name: 'scene lặp', chapter: a.chapter, scene: s.id, before: seen.get(h), after: s.id, severity: 'major', fail: true, message: 'Scene trùng nội dung.' })); seen.set(h, s.id); });
  const ids = (a.scenes || []).map((s) => Number(String(s.id).replace(/\D/g, ''))); for (let i = 1; i < ids.length; i++) if (ids[i] < ids[i - 1]) { out.push(R({ code: 'CT-11', name: 'scene bị đảo thứ tự', chapter: a.chapter, before: ids.join(','), after: '', severity: 'major', fail: true, message: 'Thứ tự scene bị đảo.' })); break; }
  return out.length ? out : [R({ code: 'CT-11', name: 'scene không lặp/đảo', chapter: a.chapter, fail: false, message: 'OK' })];
}
function checkCompletion(a) {
  const c = a.completion || {}; return c.state === 'COMPLETE' && (c.unfinishedScenes || []).length ? [R({ code: 'CT-12', name: 'COMPLETE giả', chapter: a.chapter, before: 'COMPLETE', after: 'còn ' + c.unfinishedScenes.join(','), severity: 'critical', fail: true, message: 'Báo COMPLETE khi còn scene chưa xong.' })] : [R({ code: 'CT-12', name: 'không có COMPLETE giả', chapter: a.chapter, fail: false, message: 'OK' })];
}
function runContinuity(before, after, ctx) {
  const b = before || { characters: {}, items: {}, relationships: {}, canon: [], threads: [], memory: {}, timeline: [] }; const texts = (ctx && ctx.chapterTexts) || {};
  const res = [].concat(checkCharacterLoss(b, after), checkItems(b, after), checkKnowledge(after), checkTimeline(b, after), checkRelationships(b, after), checkCanon(b, after, texts), checkOutline(after), checkThreads(b, after), checkMemory(b, after), checkCheckpoint(b, after), checkScenes(after), checkCompletion(after));
  return { chapter: after.chapter, results: res, fail: res.filter((r) => r.result === 'FAIL').length, pass: res.filter((r) => r.result === 'PASS').length, critical: res.filter((r) => r.result === 'FAIL' && r.severity === 'critical').length };
}
module.exports = { runContinuity, checkCharacterLoss, checkItems, checkKnowledge, checkTimeline, checkRelationships, checkCanon, checkOutline, checkThreads, checkMemory, checkCheckpoint, checkScenes, checkCompletion };
