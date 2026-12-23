import {test,before} from 'node:test';import assert from 'node:assert/strict';import {DatabaseSync} from 'node:sqlite';import {createHash} from 'node:crypto';import worker from '../worker/index.js';
const db=new DatabaseSync(':memory:');
const TOKEN='a'.repeat(64);
const env={ADMIN_EMAILS:'owner@example.com',ADMIN_INITIAL_PASSWORD:'Test-pass-493!',AI_ENCRYPTION_KEY:'test-secret-long-value',
  WINNER_QUEUE_HASH:createHash('sha256').update(TOKEN).digest('hex'),
  TEST_DB:async(q,args=[])=>{const stmt=db.prepare(q);if(/^SELECT/i.test(q.trim()))return {rows:stmt.all(...args),changes:0};const result=stmt.run(...args);return {rows:[],changes:Number(result.changes)};}};
async function call(path,method='GET',data=null,cookie='',headers={}){
  const req=new Request('https://elio.test'+path,{method,headers:{Origin:'https://elio.test',Cookie:cookie,...headers,...(data?{'Content-Type':'application/json'}:{})},body:data?JSON.stringify(data):undefined});
  const r=await worker.fetch(req,env);return {status:r.status,body:await r.json(),cookie:r.headers.get('Set-Cookie')?.split(';')[0]};}
const winner={Authorization:'Bearer '+TOKEN};
let user;
before(async()=>{
  user=await call('/api/auth/register','POST',{email:'listener@example.com',password:'Listener-493!'});
  const mine={videos:[{id:'v-nocc',kind:'video',youtubeId:'rKhZjWs8MYQ',title:'German Podcast',cues:[]},
                      {id:'v-cc',kind:'video',youtubeId:'abcdefghijk',title:'Has CC',cues:[{start:0,end:2,text:'Hallo.'}],transcriptSource:'youtube'}],
              collections:[],progress:{},prefs:{},dictionary:{},cards:[]};
  assert.equal((await call('/api/state','PUT',{name:'listeningV2',value:mine,version:0},user.cookie)).status,200);
});
test('transcribe request requires login, dedupes, and reports status',async()=>{
  assert.equal((await call('/api/listening/transcribe-request','POST',{youtubeId:'rKhZjWs8MYQ'})).status,401);
  const first=await call('/api/listening/transcribe-request','POST',{youtubeId:'rKhZjWs8MYQ',videoId:'v-nocc',title:'German Podcast'},user.cookie);
  assert.equal(first.status,200);assert.equal(first.body.request.status,'pending');
  const again=await call('/api/listening/transcribe-request','POST',{youtubeId:'rKhZjWs8MYQ',videoId:'v-nocc',title:'German Podcast'},user.cookie);
  assert.equal(again.body.request.id,first.body.request.id);
  const status=await call('/api/listening/transcribe-request?youtubeId=rKhZjWs8MYQ','GET',null,user.cookie);
  assert.equal(status.body.request.status,'pending');
  assert.equal((await call('/api/listening/transcribe-request','POST',{youtubeId:'bad'},user.cookie)).status,400);
});
test('winner queue endpoints reject bad token and list pending',async()=>{
  assert.equal((await call('/api/winner/transcribe-queue')).status,401);
  assert.equal((await call('/api/winner/transcribe-queue','GET',null,'',{Authorization:'Bearer '+'b'.repeat(64)})).status,401);
  const q=await call('/api/winner/transcribe-queue','GET',null,'',winner);
  assert.equal(q.status,200);assert.equal(q.body.items.length,1);
  assert.equal(q.body.items[0].youtubeId,'rKhZjWs8MYQ');
});
test('winner progress updates percent/stage and user status exposes them',async()=>{
  assert.equal((await call('/api/winner/transcribe-progress','POST',{youtubeId:'rKhZjWs8MYQ',stage:'transcribing',progress:42})).status,401);
  const r=await call('/api/winner/transcribe-progress','POST',{youtubeId:'rKhZjWs8MYQ',stage:'transcribing',progress:42},'',winner);
  assert.equal(r.status,200);assert.equal(r.body.progress,42);assert.equal(r.body.stage,'transcribing');
  const status=await call('/api/listening/transcribe-request?youtubeId=rKhZjWs8MYQ','GET',null,user.cookie);
  assert.equal(status.body.request.status,'pending');
  assert.equal(status.body.request.progress,42);
  assert.equal(status.body.request.stage,'transcribing');
  assert.equal(typeof status.body.request.requestedAt,'number');
  assert.equal(typeof status.body.request.updatedAt,'number');
  const clamped=await call('/api/winner/transcribe-progress','POST',{youtubeId:'rKhZjWs8MYQ',stage:'bogus',progress:250},'',winner);
  assert.equal(clamped.body.progress,100);assert.equal(clamped.body.stage,'transcribing');
});
test('winner submit pushes cues into library, marks done, never overwrites youtube cues',async()=>{
  const cues=[{start:0.02,end:3.1,text:'- Anna, könntest du mir bitte kurz helfen?'},{start:3.6,end:9,text:'Ich versuche gerade etwas zu bestellen.'}];
  const r=await call('/api/winner/transcribe-submit','POST',{youtubeId:'rKhZjWs8MYQ',cues},'',winner);
  assert.equal(r.status,200);assert.equal(r.body.results[0].applied,true);
  const state=await call('/api/state?keys=listeningV2','GET',null,user.cookie);
  const video=state.body.records.listeningV2.value.videos.find(v=>v.id==='v-nocc');
  assert.equal(video.cues.length,2);
  assert.equal(video.cues[0].text,'Anna, könntest du mir bitte kurz helfen?');
  assert.equal(video.transcriptSource,'winner');
  const status=await call('/api/listening/transcribe-request?youtubeId=rKhZjWs8MYQ','GET',null,user.cookie);
  assert.equal(status.body.request.status,'done');assert.equal(status.body.request.progress,100);assert.equal(status.body.request.stage,'done');
  // Existing YouTube cues are preserved even if a submit arrives for that video.
  await call('/api/listening/transcribe-request','POST',{youtubeId:'abcdefghijk',videoId:'v-cc',title:'Has CC'},user.cookie);
  const r2=await call('/api/winner/transcribe-submit','POST',{youtubeId:'abcdefghijk',cues},'',winner);
  assert.equal(r2.body.results[0].applied,false);
  assert.equal(r2.body.results[0].reason,'already-has-cues');
  const state2=await call('/api/state?keys=listeningV2','GET',null,user.cookie);
  assert.equal(state2.body.records.listeningV2.value.videos.find(v=>v.id==='v-cc').cues[0].text,'Hallo.');
});
