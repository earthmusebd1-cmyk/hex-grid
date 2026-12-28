'use strict';
// Loop automation: loopOrder mine->return->sell(fee sink)->repair->repeat,
// validation, generation-checked stopOrder, completion after maxCycles.
const {spawn}=require('child_process');const fs=require('fs');const os=require('os');const path=require('path');
const PORT=18793,BASE='http://127.0.0.1:'+PORT,DATA=path.join(os.tmpdir(),'hg-loop-'+process.pid+'.json');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));let fail=0;
const check=(n,c,x)=>{console.log((c?'PASS ':'FAIL ')+n+(x?' — '+x:''));if(!c)fail++;};
async function api(m,p,b,t){const r=await fetch(BASE+p,{method:m,headers:{'Content-Type':'application/json',...(t?{Authorization:'Bearer '+t}:{})},body:b?JSON.stringify(b):undefined});return {status:r.status,body:await r.json()};}
(async()=>{try{fs.unlinkSync(DATA)}catch(e){}
const srv=spawn('node',[path.join(__dirname,'..','server.js')],{env:{...process.env,PORT:String(PORT),HOST:'127.0.0.1',TICK_MS:'30',DATA_FILE:DATA},stdio:'ignore'});
try{for(let i=0;i<100;i++){try{if((await api('GET','/api/health')).body.ok)break;}catch(e){}await sleep(100);}
const j=(await api('POST','/api/join',{name:'LoopTest'})).body;const tok=j.token;
const obs=async()=>(await api('GET','/api/observe?compact=1',null,tok)).body;
const act=async a=>{await api('POST','/api/action',a,tok);await sleep(150);return obs();};
// validation
let o=await act({type:'loopOrder',cx:12,cy:12});
check('station sector rejected',o.self.lastResult.ok===false&&!o.self.standingOrder,o.self.lastResult.message);
o=await act({type:'loopOrder',cx:12,cy:11,maxCycles:0});
check('maxCycles range rejected',o.self.lastResult.ok===false&&!o.self.standingOrder,o.self.lastResult.message);
const bad=await api('POST','/api/action',{type:'loopOrder',cx:12,cy:11,maxCycle:2},tok);
check('unknown field rejected 400',bad.status===400,JSON.stringify(bad.body).slice(0,160));
// arm 2 cycles from docked start
const isk0=(await obs()).self.isk;
o=await act({type:'loopOrder',cx:12,cy:11,maxCycles:2});
const gen=o.self.standingOrder&&o.self.standingOrder.generation;
check('loop armed with generation+feeRate',o.self.standingOrder&&o.self.standingOrder.type==='loopOrder'&&Number.isInteger(gen)&&o.self.standingOrder.feeRate===0.15,JSON.stringify(o.self.standingOrder));
// stale stop must not clear it
o=await act({type:'stopOrder',target:'order',generation:999999});
check('stale stopOrder no-ops on loop',!!o.self.standingOrder&&o.self.standingOrder.generation===gen,JSON.stringify(o.self.lastResult.stopOrder));
// run to completion (2 cycles: travel+mine+return+sell+repair+undock x2)
let sawFee=false,last=null;
for(let i=0;i<400;i++){await sleep(250);last=await obs();
  const so=last.self.standingOrder;
  if(so&&so.feesPaid>0)sawFee=true;
  if(!so)break;}
check('loop completed and cleared',last&&!last.self.standingOrder,JSON.stringify(last&&last.self.lastResult));
check('completion message with cycles+fee',/ループ自動化完了: 2サイクル/.test(last.self.lastResult.message)&&/手数料計[1-9]/.test(last.self.lastResult.message),last.self.lastResult.message);
check('fee was charged during loop (sink)',sawFee);
check('ended docked at station, isk grew net of fee',last.self.docked===true&&last.self.isk>isk0,isk0+'->'+last.self.isk);
// re-arm then generation-targeted stop
o=await act({type:'loopOrder',cx:12,cy:11,maxCycles:5});
const gen2=o.self.standingOrder.generation;
check('re-armed newer generation',gen2>gen,gen+'->'+gen2);
o=await act({type:'stopOrder',target:'order',generation:gen2});
check('targeted stop clears loop',!o.self.standingOrder,JSON.stringify(o.self.lastResult.stopOrder));
// tutorial hint mentions loopOrder in ja/en/zh sell step is covered via docs check in tutorial.test; here check embedded tutorial
const tut=await (await fetch(BASE+'/tutorial.md')).text();
check('ja tutorial documents loopOrder',tut.includes('loopOrder')&&tut.includes('売却純額の15%が自動化手数料'));
const tutEn=await (await fetch(BASE+'/tutorial.md?lang=en')).text();
check('en tutorial documents loopOrder',tutEn.includes('loopOrder')&&tutEn.includes('fee is 15%'));
}finally{srv.kill();try{fs.unlinkSync(DATA)}catch(e){}}
console.log(fail?'FAILURES '+fail:'ALL PASS');process.exit(fail?1:0);})();
