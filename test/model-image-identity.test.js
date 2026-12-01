const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const code=fs.readFileSync('public/widgets/model-image/model-script.js','utf8');
const flush=()=>new Promise(setImmediate);
function widget(){
  const dom={hidden:true,url:null,setAttribute(k,v){if(k==='src')this.url=v},removeAttribute(k){if(k==='src')this.url=null}};
  const requests=[];
  let poll, opts, now=1000;
  vm.runInNewContext(code,{
    document:{getElementById:()=>dom},
    BBTelemetry:{poll(a,b){poll=a;opts=b}},
    BBGcodeJob:{describe:p=>p},
    fetch:(_url,options)=>new Promise(resolve=>requests.push({options,reply(body){resolve({ok:true,json:async()=>body})}})),
    Date:{now:()=>now}, AbortController, AbortSignal
  });
  return {dom,requests,poll,down:()=>opts.onUnavailable(),advance:n=>{now+=n}};
}
const fixture=(key,name='Fixture print')=>({key,name,available:true});
test('ignores cover from unrelated cloud job',async()=>{
 const w=widget();w.poll(fixture('one'));
 w.requests[0].reply({imageUrl:'/foreign.png',modelTitle:'different'});await flush();
 assert.equal(w.dom.hidden,true);
 w.advance(5000);w.poll(fixture('one'));
 w.requests[1].reply({imageUrl:'/correct.png',modelTitle:'Fixture print'});await flush();
 assert.equal(w.dom.url,'/correct.png');
});
test('late cloud response from a retired printer job cannot replace current cover',async()=>{
 const w=widget();w.poll(fixture('one'));w.poll(fixture('two','Other print'));
 assert.equal(w.requests[0].options.signal.aborted,true);
 w.requests[1].reply({imageUrl:'/new.png',modelTitle:'Other print'});await flush();
 w.requests[0].reply({imageUrl:'/old.png',modelTitle:'Fixture print'});await flush();
 assert.equal(w.dom.url,'/new.png');
 w.down();assert.equal(w.dom.url,null);
});
test('same-title repeat waits for newer proof rather than showing the old cached image',async()=>{
 const w=widget();w.poll(fixture('one'));
 w.requests[0].reply({imageUrl:'/cover.png',modelTitle:'Fixture print'});await flush();
 w.poll(fixture('two'));w.requests[1].reply({imageUrl:'/cover.png',modelTitle:'Fixture print',imageAgeMs:1000});await flush();
 assert.equal(w.dom.hidden,true);
 w.advance(5000);w.poll(fixture('two'));
 w.requests[2].reply({imageUrl:'/cover.png',modelTitle:'Fixture print',imageAgeMs:50});await flush();
 assert.equal(w.dom.url,'/cover.png');
});
