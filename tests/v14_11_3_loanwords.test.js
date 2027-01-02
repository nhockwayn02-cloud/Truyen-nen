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
t('từ Anh ngắn vô nghĩa (wet, she, was) bị gắn cờ; từ Việt tương tự không',()=>{assert.ok(f('Nàng mặc áo wet bóng loáng.').includes('wet'));assert.ok(f('she was here').length>=2);assert.strictEqual(f('Thế rồi nàng đi, anh ở lại; bà và chú nói chuyện.').length,0)});
console.log('v14_11_3 loanwords: '+p+' PASS (mock)');

// ---- V14.11.3: scene mở chương không được kể lại chương trước ----
{
  const core=fs.readFileSync(__dirname+'/../shared/core.js','utf8'), cl=fs.readFileSync(__dirname+'/../app/client.js','utf8'), wk=fs.readFileSync(__dirname+'/../netlify/functions/write-chapter-background.js','utf8');
  const c2={console,Date,Math,JSON};vm.createContext(c2);
  vm.runInContext(core+"\n;this.__o={sceneParaphraseOverlap};",c2);
  const mk=(tag,n)=>Array.from({length:n},(_,k)=>['t'+tag+k+'a','t'+tag+k+'b','t'+tag+k+'c','t'+tag+k+'d','t'+tag+k+'e','t'+tag+k+'f','t'+tag+k+'g','t'+tag+k+'h'].join(' ')+'.').join('\n\n');
  t('guard LẶP CHƯƠNG TRƯỚC có ở core, client và worker (đồng bộ)',()=>{[core,cl,wk].forEach(s=>assert.ok(s.includes('LẶP CHƯƠNG TRƯỚC')))});
  t('scene mở chương phát lại chương trước bị phát hiện; scene mới thì không',()=>{
    const prior=mk('x',10);
    const replay=prior.split('\n\n').slice(0,6).map(p=>p.split(' ').slice(0,6).join(' ')+' moi.').join('\n\n');
    const r=c2.__o.sceneParaphraseOverlap(prior,replay);assert.ok(r.hit>=3&&r.hit/r.total>=0.3,JSON.stringify(r));
    const fresh=c2.__o.sceneParaphraseOverlap(prior,mk('y',6));assert.ok(!(fresh.hit>=3&&fresh.hit/Math.max(1,fresh.total)>=0.3));
  });
  t('neo mở chương xác định có ở core/client/worker',()=>{[core,cl,wk].forEach(x=>assert.ok(x.includes('MỞ ĐÚNG TẠI ĐIỂM KẾT CHƯƠNG TRƯỚC')))});
  t('chương ngay trước CHƯA Sync (DRAFTED) vẫn là nguồn nối mạch, không lùi về chương cũ hơn',()=>{
    const c3={console};c3.globalThis=c3;vm.createContext(c3);vm.runInContext(core+"\n;globalThis.__r={buildRecentBlocks};",c3);
    const ch=(n,st)=>({number:n,status:st,text:'Doan '+n+' '+'x '.repeat(30)+' KET_'+n,summary:'tt'+n});
    const a=c3.__r.buildRecentBlocks([ch(3,'SYNCED'),ch(4,'SYNCED'),ch(5,'DRAFTED')]).recentFullText;
    assert.ok(a.includes('KET_5')&&!a.includes('KET_4')&&/chưa Sync Canon/.test(a));
    const b=c3.__r.buildRecentBlocks([ch(3,'SYNCED'),ch(4,'SYNCED')]).recentFullText; assert.ok(b.includes('KET_4'));
  });
  t('sổ vật dụng: scene sau thấy món đã tháo ở scene xa hơn; truyện không có vật dụng thì không thêm khối',()=>{
    const c4={console};c4.globalThis=c4;vm.createContext(c4);vm.runInContext(core+"\n;globalThis.__i={itemStateDigest,itemStateBlock};",c4);
    const d=c4.__i.itemStateDigest(['Hắn tháo khẩu trang cho cô ta, đặt xuống mép bàn. Trời mưa nặng hạt.','Họ nói chuyện rất lâu bên cửa sổ tối.','Nàng cười.']);
    assert.ok(d.length===1&&/khẩu trang/.test(d[0]));
    assert.ok(/KHÔNG làm lại cùng hành động/.test(c4.__i.itemStateBlock({itemDigest:d})));
    assert.strictEqual(c4.__i.itemStateBlock({itemDigest:c4.__i.itemStateDigest(['Trời mưa. Họ đi dạo.'])}),'');
    assert.ok(/itemStateDigest\(i === 0/.test(core)&&cl.includes('itemStateBlock(o)')&&wk.includes('itemStateBlock(o)'));
  });
  console.log('v14_11_3 chapter-open guard: ok (mock)');
}
