import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import worker from '../worker/index.js';

// Use the real API and an isolated database; every external request is mocked.
const db=new DatabaseSync(':memory:');
const env={TEST_DB:async(query,args=[])=>{
 const statement=db.prepare(query);
 if(/^SELECT/i.test(query.trim()))return {rows:statement.all(...args),changes:0};
 return {rows:[],changes:Number(statement.run(...args).changes)};
}};
let cookie;
async function request(path,body){
 const response=await worker.fetch(new Request('https://elio.test'+path,{
  method:'POST',headers:{Origin:'https://elio.test','Content-Type':'application/json',Cookie:cookie||''},body:JSON.stringify(body)
 }),env);
 return {status:response.status,data:await response.json(),cookie:response.headers.get('Set-Cookie')?.split(';')[0]};
}
const transcriptHost='api.freetranscriptapi.com';
const watchPage=id=>'var ytInitialPlayerResponse = '+JSON.stringify({videoDetails:{videoId:id},captions:{playerCaptionsTracklistRenderer:{captionTracks:[{languageCode:'de',baseUrl:'https://www.youtube.com/api/timedtext?v='+id}]}}});
async function withTransport(transport,run){const original=globalThis.fetch;globalThis.fetch=transport;try{await run();}finally{globalThis.fetch=original;}}

test('timestamped service, direct fallback, cache, malformed data and quota stay isolated',async t=>{
 const login=await request('/api/auth/register',{email:'transcripts@example.test',password:'Transcript-Test-493!'});
 assert.equal(login.status,200);cookie=login.cookie;
 await t.test('German timestamps via service fallback are preserved and cached',async()=>{
  const id='service0001';let calls=0;
  await withTransport(async(url,options)=>{
   const u=new URL(url);
   if(u.hostname==='www.youtube.com')return new Response('blocked',{status:403});
   calls++;assert.equal(u.hostname,transcriptHost);assert.equal(u.searchParams.get('lang'),'de');assert.equal(u.searchParams.get('video_url'),id);assert.equal(options.redirect,'manual');
   return Response.json({language:'de',transcript:[{start:44,duration:2,text:'Guten Morgen!'}]});
  },async()=>{
   for(let i=0;i<2;i++){const result=await request('/api/listening/captions',{id});assert.equal(result.status,200);assert.equal(result.data.via,'freetranscriptapi');assert.deepEqual(result.data.cues,[{start:44,end:46,text:'Guten Morgen!'}]);}
   assert.equal(calls,1);
  });
 });
 await t.test('long captions keep every cue and never fall back to Python',async()=>{
  const transcript=Array.from({length:2900},(_,i)=>({start:i*2,duration:2,text:'Satz '+i}));
  await withTransport(async url=>{if(new URL(url).hostname==='www.youtube.com')return new Response('blocked',{status:403});assert.equal(new URL(url).hostname,transcriptHost);return Response.json({language:'de',transcript});},async()=>{
   const result=await request('/api/listening/captions',{id:'longvideo01'});assert.equal(result.data.available,true);assert.equal(result.data.cues.length,2900);assert.equal(result.data.cues.at(-1).text,'Satz 2899');
  });
 });
 await t.test('direct original CC wins; malformed service data never replaces it',async()=>{
  const failures=[
   ()=>Response.json({language:'en',transcript:[{start:0,duration:1,text:'Hello'}]}),
   ()=>Response.json({language:'de',transcript:[{start:0,duration:-1,text:'Hallo'}]}),
   ()=>new Response('x'.repeat(3000001)),
   ()=>new Response(null,{status:503}),
   ()=>{throw Error('service offline');}
  ];
  for(let i=0;i<failures.length;i++){
   const id='fallback00'+i,hosts=[];
   await withTransport(async url=>{
    const u=new URL(url);hosts.push(u.hostname);
    if(u.hostname===transcriptHost)return failures[i]();
    assert.equal(u.hostname,'www.youtube.com');
    return u.pathname==='/watch'?new Response(watchPage(id)):Response.json({events:[{tStartMs:44000,dDurationMs:2000,segs:[{utf8:'Hallo!'}]}]});
   },async()=>{const result=await request('/api/listening/captions',{id});assert.equal(result.status,200);assert.equal(result.data.available,true);assert.equal(result.data.via,undefined);assert.deepEqual(result.data.cues,[{start:44,end:46,text:'Hallo!'}]);assert.deepEqual(hosts,['www.youtube.com','www.youtube.com']);});
  }
 });
 await t.test('direct CC continues without touching the optional service',async()=>{
  let serviceCalls=0;
  await withTransport(async url=>{
   const u=new URL(url);
   if(u.hostname===transcriptHost){serviceCalls++;return new Response(null,{status:429,headers:{'Retry-After':'60'}});}
   assert.equal(u.hostname,'www.youtube.com');
   return u.pathname==='/watch'?new Response(watchPage(u.searchParams.get('v'))):Response.json({events:[{tStartMs:1000,dDurationMs:2000,segs:[{utf8:'Hallo!'}]}]});
  },async()=>{for(const id of ['quotatest01','quotatest02']){const result=await request('/api/listening/captions',{id});assert.equal(result.data.available,true);}assert.equal(serviceCalls,0);});
 });

 await t.test('every caption language: default picks original, language param picks exact track, tlang excluded',async()=>{
  const id='multilang01';
  const page='var ytInitialPlayerResponse = '+JSON.stringify({videoDetails:{videoId:id},captions:{playerCaptionsTracklistRenderer:{captionTracks:[
   {languageCode:'zh-Hans',kind:'asr',name:{simpleText:'Chinese (Simplified)'},baseUrl:'https://www.youtube.com/api/timedtext?v='+id+'&lang=zh-Hans&kind=asr'},
   {languageCode:'en',name:{simpleText:'English'},baseUrl:'https://www.youtube.com/api/timedtext?v='+id+'&lang=en'},
   {languageCode:'th',name:{simpleText:'Thai'},baseUrl:'https://www.youtube.com/api/timedtext?v='+id+'&lang=th'},
   {languageCode:'ru',baseUrl:'https://www.youtube.com/api/timedtext?v='+id+'&lang=ru&tlang=ru'},
   {languageCode:'ko',name:{simpleText:'Korean'},baseUrl:'https://www.youtube.com/api/timedtext?v='+id+'&lang=ko'}
  ]}}});
  const texts={'zh-Hans':'你好世界','en':'Hello world','th':'สวัสดีครับ','ko':'안녕하세요'};
  await withTransport(async url=>{
   const u=new URL(url);assert.equal(u.hostname,'www.youtube.com');
   if(u.pathname==='/watch')return new Response(page);
   const lang=u.searchParams.get('lang');
   return Response.json({events:[{tStartMs:1000,dDurationMs:2000,segs:[{utf8:texts[lang]||'?'}]}]});
  },async()=>{
   const def=await request('/api/listening/captions',{id});
   assert.equal(def.data.available,true);
   assert.equal(def.data.language,'en'); // manual original-ish before ASR when no de manual... en is first manual
   assert.deepEqual(def.data.tracks.map(t=>t.languageCode),['zh-Hans','en','th','ko']);
   for(const lang of ['th','ko','zh-Hans']){
    const r=await request('/api/listening/captions',{id,language:lang});
    assert.equal(r.data.language,lang);assert.equal(r.data.cues[0].text,texts[lang]);
   }
   const missing=await request('/api/listening/captions',{id,language:'ja'});
   assert.equal(missing.data.available,false);assert.ok(missing.data.tracks.length>=4);
  });
 });
 await t.test('reports provider global cap, shared IP limit and credits separately from Python failure',async()=>{
  db.prepare('UPDATE app_sessions SET expires=?').run(Date.now()+365*86400000);
  const realNow=Date.now;let clock=realNow()+2*86400000;Date.now=()=>clock;
  env.TRANSCRIPT_NATIVE_FETCH=async()=>Response.json({available:false,code:'CAPTIONS_RATE_LIMIT',reason:'Python: YouTube HTTP 429',retryable:true});
  try{
   for(const [status,code,expected] of [[429,'anonymous_daily_cap_exceeded','dùng chung toàn dịch vụ'],[429,'rate_limit_exceeded','IP máy chủ dùng chung'],[402,'insufficient_credits','không tự cấp lại mỗi ngày'],[401,'unauthorized','API key'],[404,'video_not_found','chưa có bản chép lời']]){
    clock+=2*86400000;
    await withTransport(async url=>new URL(url).hostname==='www.youtube.com'?new Response('blocked',{status:403}):Response.json({error:{code,message:'untrusted provider detail'}},{status}),async()=>{
     const result=await request('/api/listening/captions',{id:'failure0001'});
     assert.equal(result.data.available,false);assert.equal(result.data.code,'CAPTIONS_SERVICE_'+status);
     assert.ok(result.data.reason.includes(expected));assert.ok(result.data.reason.includes('Python: YouTube HTTP 429'));
     assert.ok(!result.data.reason.includes('untrusted provider detail'));
    });
   }
  }finally{Date.now=realNow;delete env.TRANSCRIPT_NATIVE_FETCH;}
 });
 db.close();
});
