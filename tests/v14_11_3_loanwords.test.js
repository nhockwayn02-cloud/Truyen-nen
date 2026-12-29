// @suite unit
const fs=require('fs'),vm=require('vm'),assert=require('assert');
const ctx={console};ctx.globalThis=ctx;vm.createContext(ctx);
vm.runInContext(fs.readFileSync(__dirname+'/../shared/core.js','utf8')+"\n;globalThis.__x={findStrayWords};",ctx);
const f=(s)=>ctx.__x.findStrayWords(s,[]);
let p=0;const t=(n,fn)=>{fn();console.log('PASS',n);p++};
t('từ vay mượn có nghĩa không bị gắn cờ',()=>{assert.strictEqual(f('Nàng ăn socola, miếng silicon, mở nắp cabo xe, bôi vaseline, mặc latex, uống whisky, ngồi sofa, cầm remote.').length,0)});
t('rò tiếng Anh thật vẫn bị bắt',()=>{assert.ok(f('Hắn nhìn nàng và said something strange.').length>0);assert.ok(f('de một người').includes('de'))});
t('tiếng động/cảm thán (kể cả kéo dài chữ) không bị gắn cờ',()=>{assert.strictEqual(f('lengkeng, ùmm, ưmmm, à aaa, hừmmm, ôiii, rèèèè, bốpp, hahh, grừ, ughh, hức, ực').length,0)});
t('rò tiếng Anh thật vẫn bị bắt (sau mở rộng)',()=>{const r=f('Hắn nói however and suddenly because nothing.');assert.ok(r.length>=3)});
console.log('v14_11_3 loanwords: '+p+' PASS (mock)');
