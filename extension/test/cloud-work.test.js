import test from 'node:test';
import assert from 'node:assert/strict';
import { CloudWork } from '../engine/cloud-work.js';

function context() {
  const profile={enabled:true,generation:'one',pair:{},rev:6};
  const calls=[];
  const cloud={io:{load:async()=>profile}, handle:async msg=>{calls.push(msg);return {rev:7};}};
  let now=10000, job, wake;
  const storage={load:async()=>structuredClone(job),save:async v=>{job=structuredClone(v);},arm:async v=>{wake=v;}};
  const create=()=>new CloudWork(cloud,storage,()=>now,()=>0.5);
  const q=create();
  return {q,create,cloud,profile,calls,get job(){return job;},get wake(){return wake;},
    now:()=>now,advance:ms=>{now+=ms;},run:async (queue=q)=>{now=wake??now;return queue.flush();}};
}
test('no work during 24h idle; local edits coalesce and survive a worker restart',async()=>{
  const f=context();
  await f.q.restore();
  f.advance(86400000);
  assert.equal(f.wake,undefined);
  assert.equal(f.calls.length,0);
  const start=f.now();
  for(let i=0;i<1000;i++) { await f.q.signal('local');f.advance(9); }
  assert.equal(f.wake,start+10000);
  const again=f.create();
  await again.restore();
  await f.run(again);
  assert.deepEqual(f.calls,[{action:'tick',generation:'one',localOnly:true}]);
  assert.equal(f.job,null);
  assert.equal(f.wake,null);
});
test('disabled, first merge, expired and wrong-profile hints cannot schedule sync',async()=>{
  const f=context();
  await f.q.signal('remote',{rev:5});
  await f.q.signal('remote',{rev:7,generation:'old'});
  assert.equal(f.wake,undefined);
  for(const p of [{pair:null},{enabled:false},{access:{active:false}}]){
    Object.assign(f.profile,{pair:{},enabled:true},p);
    await f.q.signal('local');
    assert.equal(f.wake,undefined);
  }
  f.profile.access.active=true;
  await f.q.signal('local');
  f.profile.generation='changed';
  await f.run();
  assert.equal(f.calls.length,0);
  assert.equal(f.job,null);
});
test('an in-flight upload does not erase an arriving remote change or concurrent local edit',async()=>{
  const f=context();
  await f.q.signal('local');
  f.cloud.handle=async()=>{await f.q.signal('remote',{rev:9});return {rev:8};};
  await f.run();
  assert.ok(f.job.remote);
  f.cloud.handle=async()=>{await f.q.signal('local');return {rev:9};};
  await f.run();
  assert.equal(f.job.remote,false);
  f.cloud.handle=async msg=>{assert.equal(msg.localOnly,true);return {skipped:true};};
  await f.run();
  assert.equal(f.wake,null);
});
test('preview and busy protect user decisions; cancel releases held work',async()=>{
  const f=context();
  f.cloud.preview={until:f.now()+300000};
  f.cloud.handle=async()=>undefined;
  await f.q.signal('remote');
  await f.run();
  assert.equal(f.wake,f.cloud.preview.until);
  delete f.cloud.preview;
  await f.q.signal('release');
  assert.equal(f.wake,f.now());
  f.cloud.handle=async()=>({rev:8});
  await f.run();
  assert.equal(f.wake,null);
});
test('network retries have a limit; wait for a real event after exhaustion',async()=>{
  const f=context();
  f.cloud.handle=async()=>{throw Object.assign(new Error('network'),{code:'network'});};
  await f.q.signal('local');
  for(const wait of [60000,300000,900000,null]){
    await assert.rejects(f.run());
    assert.equal(f.wake,wait===null?null:f.now()+wait);
  }
  assert.ok(f.job);
  await f.q.restore();
  assert.equal(f.wake,null);
  await f.q.signal('recovery');
  assert.ok(f.wake);
  await f.q.reset();
  assert.equal(f.wake,null);
});
test('retry-after respected; a second stale write, quota, safety errors stop',async()=>{
  const f=context();
  for(const code of ['slowDown','stale','unsafePlan','quotaExceeded','badKey','expired']){
    await f.q.signal('remote');
    f.cloud.handle=async()=>{throw Object.assign(new Error(code),{code,retryAfter:180000});};
    await assert.rejects(f.run());
    if(code==='slowDown')assert.equal(f.wake,f.now()+180000);
    else {
      if(code==='stale') {assert.ok(f.wake);await assert.rejects(f.run());}
      assert.equal(f.wake,null);
    }
  }
});
test('busy recovery has one safety wake and resumes only after a real release',async()=>{
  const f=context();
  f.cloud.handle=async()=>{throw Object.assign(new Error('busy'),{code:'busy'});};
  await f.q.signal('local');
  await assert.rejects(f.run());
  assert.equal(f.wake,f.now()+30000);
  await assert.rejects(f.run());
  assert.equal(f.wake,null);
  await f.create().restore();
  assert.equal(f.wake,null);
  await f.q.signal('release');
  assert.equal(f.wake,f.now());
  f.cloud.handle=async()=>({rev:7});
  await f.run();
  assert.equal(f.job,null);
});
