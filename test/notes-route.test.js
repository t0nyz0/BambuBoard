const {test}=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const os=require('node:os');
const fs=require('node:fs/promises');
const net=require('node:net');
const {once}=require('node:events');
const {spawn}=require('node:child_process');
const {setTimeout:delay}=require('node:timers/promises');
async function fixture(t, connection, manual) {
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'bb-fixture-notes-route-'));
 t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const print={_bb_job_id:'built-in',gcode_state:'RUNNING',gcode_file:'/usr/etc/print/auto_cali_for_user_param.gcode',subtask_name:'auto_cali_for_user_param.gcode',layer_num:0,stg_cur:25,mc_percent:16};
 await fs.writeFile(path.join(dir,'data.json'),JSON.stringify({print,_bb_received_at:Date.now()}));
 const original={text:'Retained note',manual};
 await fs.writeFile(path.join(dir,'note.json'),JSON.stringify(original));
 const s=net.createServer().listen(0,'127.0.0.1');await once(s,'listening');const {port}=s.address();await new Promise(r=>s.close(r));
 const env = {...process.env};
 for (const k of Object.keys(env)) if (k.startsWith('BAMBUBOARD_')) delete env[k];
 Object.assign(env,{PORT:String(port),BAMBUBOARD_DATA_DIR:dir,BB_NOTES_TEST_CONNECTION:connection});
 const child=spawn(process.execPath,['--require',path.resolve(__dirname,'fixtures/mock-notes-printer.cjs'),path.resolve(__dirname,'../src/server.js')],{env,stdio:['ignore','ignore','ignore']});
 const closed=once(child,'close');
 t.after(async()=>{child.kill('SIGTERM');await closed;});
 let res;
 for(let i=0;i<50;i++){
   try{res=await fetch('http://127.0.0.1:'+port+'/note');break;}catch{await delay(40);}
 }
 assert.ok(res?.ok,'fixture server must respond');
 return {body:await res.json(),stored:JSON.parse(await fs.readFile(path.join(dir,'note.json'),'utf8')),original};
}
for (const [connection,manual,expected] of [['online',false,'Calibrating'],['offline',false,'Retained note'],['online',true,'Retained note']]){
 test(connection+' / manual='+manual,async t=>{
  const x=await fixture(t,connection,manual);
  assert.deepEqual(x.body,{content:expected});
  assert.deepEqual(x.stored,x.original);
 });
}
