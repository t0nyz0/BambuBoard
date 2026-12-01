const {test}=require('node:test');
const {deepEqual,equal,rejects,ok}=require('node:assert/strict');
const f=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {createNoteStore}=require('../src/lib/noteStore');
async function use(t) {
 const dir=await f.mkdtemp(path.join(os.tmpdir(),'bambuboard-notestore-fixture-'));
 t.after(()=>f.rm(dir,{recursive:true,force:true}));
 return {dir,store:createNoteStore(dir),file:path.join(dir,'note.json')};
}
test('empty library and legacy content read without migration', async t=>{
 const {file,store}=await use(t);
 deepEqual(await store.read(),{text:'',manual:false,updatedAt:null});
 await f.writeFile(file,JSON.stringify({content:'legacy',manual:true,updatedAt:10}));
 deepEqual(await store.read(),{text:'legacy',manual:true,updatedAt:10});
});
test('manual edit cannot be displaced by queued automatic refresh',async t=>{
 const {store,file,dir}=await use(t);
 const results=await Promise.all([store.autoUpdate('from earlier poll'),store.write('manual'),store.autoUpdate('from later poll')]);
 deepEqual(results,[true,true,false]);
 equal((await store.read()).text,'manual');
 equal((await f.stat(file)).mode&0o777,0o600);
 deepEqual(await f.readdir(dir),['note.json']);
});
test('unchanged automatic content does not rewrite',async t=>{
 const {store,file}=await use(t);
 await f.writeFile(file,JSON.stringify({text:'same',manual:false,updatedAt:10}));
 equal(await store.autoUpdate('same'),true);
 equal((await store.read()).updatedAt,10);
});
test('an automatic update recovers from malformed old content',async t=>{
 const {store,file}=await use(t);
 await f.writeFile(file,'{"broken":');
 await rejects(store.read(),SyntaxError);
 equal(await store.autoUpdate('recovered'),true);
 equal((await store.read()).text,'recovered');
});
test('a failed write does not poison the queue',async t=>{
 const {dir}=await use(t);
 const missing=path.join(dir,'later');
 const store=createNoteStore(missing);
 await rejects(store.write('missing directory'),{code:'ENOENT'});
 await f.mkdir(missing);
 ok(await store.write('now writable'));
 await store.stop();
 equal((await store.read()).text,'now writable');
});
