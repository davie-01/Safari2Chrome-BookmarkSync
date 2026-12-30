import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { BrowserChannel } from '../browser-channel.js';

const ticket='z'.repeat(43), origin='https://bookmarksync.test';
function fixture(t) {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:100000});
  const f={profile:{enabled:true,pair:{},generation:'a',origin,rev:1},
    online:true,allowed:true,direct:true,requests:[],streams:[],saves:[],states:[],ready:[],signals:[],errors:[]};
  const cloud={io:{load:async()=>f.profile,request:async(p,path,data,known,signal)=>{
    assert.equal(path,'socket-ticket');
    assert.deepEqual(data,{});
    f.requests.push(signal);
    if(f.respond)return f.respond();
    return {ticket};
  }}};
  const work={signal:async(...args)=>{f.signals.push(args);}};
  const io={origin,enabled:()=>f.direct,permitted:async()=>f.allowed,online:()=>f.online,
    load:async()=>f.saved,save:async v=>{f.saves.push(v);f.saved=v;},
    ready:async(...args)=>{f.ready.push(args);},changed:()=>{f.states.push(f.ch.state);},
    failed:e=>f.errors.push(e),
    open:url=>{
      assert.equal(url,'wss://bookmarksync.test/v1/socket');
      const s={frames:[],send:data=>s.frames.push(data),close:()=>{s.closed=true;},
        rx:data=>s.onmessage({data}),frame:(type,rev)=>s.rx(JSON.stringify({type,rev}))};
      f.streams.push(s);
      return s;
    }};
  f.create=()=>new BrowserChannel(cloud,work,io);
  f.ch=f.create();
  f.connect=async(reason='worker')=>{f.ch.resume(reason);await setImmediate();};
  f.tick=async ms=>{t.mock.timers.tick(ms);await setImmediate();};
  f.open=async(rev=1)=>{
    await f.connect();
    const socket=f.streams.at(-1);
    socket.onopen();
    socket.frame('ready',rev);
    await setImmediate();
    return socket;
  };
  t.after(()=>assert.deepEqual(f.errors,[]));
  return f;
}

test('24 hours of server beats send no browser messages, requests, storage writes, UI events or sync work',async t=>{
  const f=fixture(t),s=await f.open();
  for(let i=0;i<4320;i++){
    t.mock.timers.tick(20000);
    s.rx('.');
  }
  await setImmediate();
  assert.deepEqual(s.frames,[ticket]);
  assert.equal(f.requests.length,1);
  assert.equal(f.streams.length,1);
  assert.deepEqual(f.saves,[null]);
  assert.deepEqual(f.states,['connecting','connected']);
  assert.deepEqual(f.signals,[]);
  assert.deepEqual(f.ready,[[1,'a']]);
  assert.equal(s.closed,undefined);
});

test('ready reconciles once, newer versions trigger once and callbacks cannot cross logins',async t=>{
  const f=fixture(t),s=await f.open(7);
  for(const n of [7,6,8,8,9])s.frame('change',n);
  assert.deepEqual(f.ready,[[7,'a']]);
  assert.deepEqual(f.signals,[8,9].map(rev=>['remote',{rev,generation:'a'}]));
  await f.ch.stop();
  f.profile.generation='b';
  const next=await f.open();
  s.onclose();
  s.frame('change',50);
  s.onerror();
  assert.equal(s.closed,true);
  assert.equal(next.closed,undefined);
  assert.equal(f.ch.state,'connected');
  assert.equal(f.signals.length,2);
  assert.deepEqual(f.ready.at(-1),[1,'b']);
});

test('native, disabled, unpaired, expired and foreign profiles never request a ticket',async t=>{
  const f=fixture(t);
  f.direct=false;
  await f.connect();
  f.direct=true;
  for(const p of [null,{enabled:false},{pair:null},{access:{active:false}},{origin:'https://another.test'}]){
    const previous=f.profile;
    f.profile=p?{...previous,...p}:null;
    await f.connect();
    f.profile=previous;
  }
  f.allowed=false;
  await f.connect();
  assert.equal(f.ch.state,'denied');
  assert.equal(f.requests.length,0);
  assert.equal(f.streams.length,0);
});

test('turning off during ticket exchange aborts it and no delayed result can reopen the channel',async t=>{
  const f=fixture(t);
  let resolve;
  f.respond=()=>new Promise(r=>{resolve=r;});
  await f.connect();
  await f.connect('focus');
  assert.equal(f.requests.length,1);
  await f.ch.stop();
  assert.ok(f.requests[0].aborted);
  resolve({ticket});
  await f.tick(120000);
  assert.equal(f.streams.length,0);
  assert.equal(f.ch.state,'off');
  assert.deepEqual(f.saves,[null]);
});

test('wake replaces a stale connection even if a frame was buffered during sleep',async t=>{
  const f=fixture(t),s=await f.open();
  t.mock.timers.setTime(Date.now()+900000);
  s.frame('change',2);
  await setImmediate();
  assert.equal(s.closed,true);
  assert.equal(f.streams.length,2);
  const replacement=f.streams.at(-1);
  replacement.onopen();
  replacement.frame('ready',4);
  assert.deepEqual(f.ready,[[1,'a'],[4,'a']]);
  assert.deepEqual(f.signals,[]);
});

test('offline avoids HTTP, reconnects on restoration and stops immediately on logout',async t=>{
  const f=fixture(t),s=await f.open();
  f.online=false;
  f.ch.disconnected();
  await setImmediate();
  assert.ok(s.closed);
  assert.equal(f.ch.state,'offline');
  await f.tick(f.saved.due-Date.now());
  assert.equal(f.requests.length,1);
  f.online=true;
  await f.connect('online');
  assert.equal(f.requests.length,2);
  const next=f.streams.at(-1);
  next.onclose();
  await f.ch.stop();
  await f.tick(86400000);
  assert.equal(f.requests.length,2);
  assert.equal(f.saved,null);
});

test('silence schedules one reconnect, handles duplicate errors and clears backoff on the next beat',async t=>{
  const f=fixture(t),s=await f.open();
  await f.tick(26999);
  assert.equal(f.saved,null);
  await f.tick(1);
  assert.ok(s.closed);
  s.onclose();
  s.onerror();
  assert.equal(f.saves.length,2);
  assert.equal(f.saved.failures,1);
  assert.ok(f.saved.due-Date.now()>=1700 && f.saved.due-Date.now()<=2300);
  await f.tick(f.saved.due-Date.now());
  const next=f.streams.at(-1);
  assert.equal(f.streams.length,2);
  next.onopen();
  next.frame('ready',2);
  await f.tick(20000);
  next.rx('.');
  await f.tick(27000);
  assert.equal(f.saved.failures,1);
  await f.ch.stop();
});

test('reject malformed and oversized data, early beats and a missing handshake',async t=>{
  const f=fixture(t);
  for(const data of ['.', '{', 'x'.repeat(129), new ArrayBuffer(3),
      '{"type":"change","rev":7}','{"type":"ready","rev":0}',null]){
    await f.connect();
    const s=f.streams.at(-1);
    s.onopen();
    if(data===null)await f.tick(10000);
    else s.rx(data);
    assert.equal(s.closed,true);
    assert.equal(f.ch.state,'waiting');
    assert.deepEqual(f.ready,[]);
    assert.deepEqual(f.signals,[]);
    await f.ch.stop();
  }
});

test('unavailable service and expired access do not cause a reconnect loop',async t=>{
  const f=fixture(t);
  for(const code of ['expired','subscriptionRequired','notificationsDisabled','badOrigin','notFound','initializeRequired']){
    f.respond=()=>{throw {code};};
    await f.connect('manual');
    assert.equal(f.ch.state,'unavailable');
    assert.ok(!f.saved?.due);
    await f.tick(3600000);
  }
  assert.equal(f.requests.length,6);
  assert.deepEqual(f.signals,Array(2).fill(['recovery',{generation:'a'}]));
});

test('persistent backoff survives a worker restart and honors server cooldowns',async t=>{
  const f=fixture(t);
  f.respond=()=>{throw {code:'slowDown',retryAfter:120000};};
  await f.connect();
  assert.equal(f.saved.due,Date.now()+120000);
  f.ch=f.create();
  for(const reason of ['worker','focus','startup','manual','online','alarm'])await f.connect(reason);
  assert.equal(f.requests.length,1);
  await f.tick(120000);
  f.respond=()=>{throw new Error('network');};
  await f.connect('alarm');
  assert.equal(f.saved.failures,2);
  while(f.saved.due){
    const due=f.saved.due;
    await f.tick(due-Date.now());
    if(f.saved.due===due)await f.connect('alarm');
    assert.ok(f.requests.length<=8);
  }
  assert.equal(f.requests.length,8);
  assert.equal(f.ch.state,'unavailable');
  f.ch=f.create();
  await f.connect('worker');
  await f.tick(86400000);
  assert.equal(f.requests.length,8);
  await f.connect('focus');
  assert.equal(f.requests.length,9);
});

test('cold worker does not lose the first focus while recovering from an exhausted connection',async t=>{
  const f=fixture(t);
  f.saved={generation:'a',due:null,failures:7,offline:false,notBefore:Date.now()};
  f.ch.resume('worker');
  f.ch.resume('focus');
  await setImmediate();
  assert.equal(f.requests.length,1);
  assert.equal(f.streams.length,1);
  await f.ch.stop();
});

test('a disabled server or profile does not start a fresh request for every focus',async t=>{
  const f=fixture(t);
  f.respond=()=>{throw {code:'notificationsDisabled'};};
  await f.connect();
  for(let i=0;i<10;i++)await f.connect('focus');
  assert.equal(f.requests.length,1);
  f.ch=f.create();
  await f.connect('focus');
  assert.equal(f.requests.length,1);
  f.respond=undefined;
  await f.connect('manual');
  assert.equal(f.requests.length,2);
  await f.ch.stop();
  f.profile.enabled=false;
  await f.connect('worker');
  for(let i=0;i<10;i++)await f.connect('focus');
  assert.equal(f.requests.length,2);
});
