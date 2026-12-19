// V14.10.3 — Prompt lập kế hoạch: địa điểm người dùng nêu (Outline/Mệnh lệnh/Gợi ý) phải thắng Arc + đoạn kết chương trước. Mock/cục bộ.
const fs=require("fs"),vm=require("vm"),path=require("path"),assert=require("assert");
const read=f=>fs.readFileSync(path.join(__dirname,f),"utf8");
const core=read("../shared/core.js");const c={};vm.createContext(c);vm.runInContext(core+"\n;this.B=buildAdaptiveScenePlanPrompt;this.R=PLAN_LOCATION_RULE;",c);
let pass=0,fail=0;const t=(n,f)=>{try{f();pass++;console.log("PASS "+n);}catch(e){fail++;console.log("FAIL "+n+" — "+e.message);}};
const base={state:{chapters:[]},context:"ctx",recent:"…phòng lưu trữ, tắt đèn bàn.",hint:"Chiều tối Vân Hà mời Bùi Lạc về nhà cô; cảnh 2 và 3 ở nhà cô.",directive:"d",arcProgress:"Arc: trả thù trong công ty",requiredBeats:"[ARC] trả thù trong công ty"};
t("1 prompt có QUY TẮC ĐỊA ĐIỂM, nêu 4 ý (thắng Arc/đoạn kết trước, cầu nối, không lặp mặc định, địa điểm người dùng hợp lệ)",()=>{const p=c.B(base);assert.ok(/QUY TẮC ĐỊA ĐIỂM/.test(p));assert.ok(/KHÔNG khóa địa điểm/.test(p));assert.ok(/cầu nối ngắn/.test(p));assert.ok(/không mặc định lặp địa điểm chương trước/.test(p));assert.ok(/không phải "tuyến\/địa điểm mới không liên quan"/.test(p));});
t("2 nhãn Gợi ý cho biết địa điểm trong Gợi ý là bắt buộc khi Outline không ghi nơi khác",()=>{const p=c.B(base);assert.ok(/ĐỊA ĐIỂM\/bối cảnh nêu ở đây là BẮT BUỘC khi Outline không ghi địa điểm khác/.test(p));assert.ok(p.includes(base.hint));});
t("3 nhãn Arc lock chỉ khóa sự kiện/hướng đi, không khóa địa điểm",()=>{assert.ok(/KHÔNG khóa địa điểm — địa điểm theo QUY TẮC ĐỊA ĐIỂM/.test(c.B(base)));});
t("4 luật SỰ KIỆN vẫn giữ: Outline > Mệnh lệnh > Gợi ý, hợp đồng bất biến, forbiddenDrift mặc định không bị đổi",()=>{const p=c.B(base);assert.ok(/THỨ TỰ ƯU TIÊN KHI MÂU THUẪN: \(1\) Outline/.test(p));assert.ok(/THẤP HƠN Outline về SỰ KIỆN/.test(p));assert.ok(/Không mở tuyến truyện, địa điểm hoặc nhân vật mới không liên quan nếu Outline không ghi rõ/.test(read("../app/client.js")));});
t("5 không có hint thì không in nhãn Gợi ý, vẫn có quy tắc địa điểm",()=>{const p=c.B(Object.assign({},base,{hint:""}));assert.ok(!/Gợi ý chương sau \(do người dùng viết/.test(p));assert.ok(/QUY TẮC ĐỊA ĐIỂM/.test(p));});
t("6 mirror client + worker có quy tắc",()=>{for(const f of ["../app/client.js","../netlify/functions/write-chapter-background.js"]){const s=read(f);assert.ok(/PLAN_LOCATION_RULE/.test(s)&&/QUY TẮC ĐỊA ĐIỂM \(khi lập/.test(s));}});
console.log(`\n${pass} PASS, ${fail} FAIL (mock/cục bộ; chưa chạy model thật)`);process.exit(fail?1:0);
