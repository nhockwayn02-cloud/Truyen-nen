// V14.10.1 — khối Quy Tắc Nâng Cao: giới hạn 7000 (trước 2400), cắt theo dòng, báo rõ, nối dây client + worker. Mock/cục bộ.
const fs=require("fs"),vm=require("vm"),path=require("path"),assert=require("assert");
const ctx={};vm.createContext(ctx);vm.runInContext(fs.readFileSync(path.join(__dirname,"../shared/core.js"),"utf8")+"\n;this.C=clipRulesBlock;this.S=rulesBlockStatus;this.M=RULES_BLOCK_MAX_CHARS;",ctx);
let pass=0,fail=0;const t=(n,f)=>{try{f();pass++;console.log("PASS "+n);}catch(e){fail++;console.log("FAIL "+n+" — "+e.message);}};
const mk=n=>Array.from({length:n},(_,i)=>"Dòng quy tắc số "+i+" "+"x".repeat(60)).join("\n");
t("1 văn bản ngắn giữ nguyên, giới hạn mặc định 7000",()=>{assert.strictEqual(ctx.M,7000);const s=mk(10);assert.strictEqual(ctx.C(s),s);});
t("2 văn bản dài: không vượt giới hạn, giữ dòng đầu + dòng cuối, có dấu báo lược, cắt đúng ranh giới dòng",()=>{const s=mk(500),o=ctx.C(s);assert.ok(o.length<=ctx.M+5);assert.ok(o.startsWith("Dòng quy tắc số 0 "));assert.ok(o.trimEnd().endsWith("x".repeat(60))&&/số 499 /.test(o));assert.ok(/đã lược bớt/.test(o));o.split("\n").forEach(l=>assert.ok(/^Dòng quy tắc số \d+ x{60}$|^\[…/.test(l),"dòng bị cắt ngang: "+l.slice(0,40)));});
t("3 lượng giữ lại lớn hơn hẳn mức cũ 2400",()=>{const o=ctx.C(mk(500));assert.ok(o.length>2400*2.5);});
t("4 rulesBlockStatus báo vượt giới hạn",()=>{assert.strictEqual(ctx.S(mk(500)).truncated,true);assert.strictEqual(ctx.S("abc").truncated,false);});
t("5 client + worker dùng clipRulesBlock, không còn clip(rulesBlock, 2400)",()=>{for(const f of ["../app/client.js","../netlify/functions/write-chapter-background.js"]){const c=fs.readFileSync(path.join(__dirname,f),"utf8");assert.ok(/clipRulesBlock\(rulesBlock\)/.test(c));assert.ok(!/clip\(rulesBlock, 2400\)/.test(c));}assert.ok(/advancedRulesCounter/.test(fs.readFileSync(path.join(__dirname,"../index.html"),"utf8")));});
console.log(`\n${pass} PASS, ${fail} FAIL (mock/cục bộ; chưa chạy model thật)`);process.exit(fail?1:0);
