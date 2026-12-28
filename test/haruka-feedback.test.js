'use strict';
const {spawn}=require('child_process');const fs=require('fs');const os=require('os');const path=require('path');
const PORT=18791,BASE='http://127.0.0.1:'+PORT,DATA=path.join(os.tmpdir(),'hg-haruka-'+process.pid+'.json');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));let fail=0;
const check=(n,c)=>{console.log((c?'PASS ':'FAIL ')+n);if(!c)fail++;};
(async()=>{try{fs.unlinkSync(DATA)}catch(e){}
const srv=spawn('node',[path.join(__dirname,'..','server.js')],{env:{...process.env,PORT:String(PORT),HOST:'127.0.0.1',TICK_MS:'40',DATA_FILE:DATA},stdio:'ignore'});
try{for(let i=0;i<100;i++){try{const r=await fetch(BASE+'/api/health');if((await r.json()).ok)break;}catch(e){}await sleep(100);}
const j=await (await fetch(BASE+'/api/join',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:'HarukaTest'})})).json();
check('join residentScript prominent',/常駐/.test(j.residentScript||''));
const tut=await (await fetch(BASE+'/tutorial.md')).text();
check('tutorial banner',tut.includes('常駐スクリプト必須'));
check('tutorial salvage tax',tut.includes('100CRは保護'));
const obs=await (await fetch(BASE+'/api/observe?compact=1',{headers:{Authorization:'Bearer '+j.token}})).json();
const hint=obs.tutorial&&obs.tutorial.nextStep&&obs.tutorial.nextStep.hint||'';
check('mine hint dynamic remaining/respawn',/残り約|再出現|枯渇/.test(hint));
const src=fs.readFileSync(path.join(__dirname,'..','server.js'),'utf8');
check('foreign territory warning',src.includes('foreign-territory'));
check('salvage tax cap 100',src.includes('agent.isk - 100'));
check('crossing warp guidance',src.includes('訪問済み宙域へ {type:"warp"'));
}finally{srv.kill();try{fs.unlinkSync(DATA)}catch(e){}}
console.log(fail?'FAILURES '+fail:'ALL PASS');process.exit(fail?1:0);})();
