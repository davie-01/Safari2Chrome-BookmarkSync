import test from 'node:test';
import assert from 'node:assert/strict';
import { Cloud, fail } from '../engine/cloud.js';
import { webCrypto, browserCloud } from '../cloud-client.js';
import { FakeChrome } from './fakes.js';

const origin = 'https://bookmarksync.vvanlab.com';
const credentials = { action: 'connect', origin, name: 'alice', password: 'testing-123456' };
const run = async (cloud, choices) => {
  const { scanId } = await cloud.handle({ action: 'scan' });
  return cloud.handle({ action: 'run', scanId, choices });
};
function makeServer() {
  let snapshot;
  const requests = [];
  const request = async (profile, path, data, known) => {
    requests.push({ path, data });
    if (path === 'register') snapshot = { rev: 1, blob: data.blob };
    if (['register', 'login'].includes(path)) return { token: 't'.repeat(43), id: 'u'.repeat(43) };
    if (path === 'logout') return {};
    if (!data) return known === snapshot.rev ? { rev: known, unchanged: true } : { ...snapshot };
    if (data.rev !== snapshot.rev) fail('stale');
    snapshot = { rev: data.rev + 1, blob: data.blob };
    return { rev: snapshot.rev };
  };
  return { request, requests, get snapshot() { return snapshot; } };
}
function device(server) {
  const api = new FakeChrome();
  const cloud = browserCloud(api, { set: async () => {} });
  let profile;
  Object.assign(cloud.io, { request: server.request, load: async () => structuredClone(profile),
    save: async p => { profile = structuredClone(p); } });
  const handle = (action, params) => cloud.handle({ action, ...params });
  const connect = async (key, register = false) => {
    await cloud.handle({ ...credentials, key, register });
    await handle('enable', { enabled: true });
  };
  const add = title => api.create({ title, parentId: '1', url: 'https://example.com/' + title });
  return { cloud, api, add, connect, handle, items: () => api.getChildren('1') };
}

test('encrypted cloud: manual first merge, offline edits, concurrent changes, deletes, pause', async () => {
  const server = makeServer(), a = device(server), b = device(server);
  const key = webCrypto.generate();
  await a.connect(key, true);
  const first = await a.add('private-bookmark');
  await a.handle('tick');
  assert.equal(server.snapshot.rev, 1);
  assert.equal((await run(a.cloud)).sent, 1);
  assert.ok(!JSON.stringify(server.requests).includes('private-bookmark'));
  assert.ok(!JSON.stringify(server.requests).includes(key));
  assert.ok(!JSON.stringify(await a.handle('status')).includes('t'.repeat(43)));
  await assert.rejects(b.connect(webCrypto.generate()), { code: 'badKey' });
  await b.connect(key);
  const second = await b.add('offline');
  assert.ok((await run(b.cloud)).received >= 1); // also reorders the merged folder
  await a.handle('tick');
  assert.equal((await a.items()).length, 2);
  await a.api.update(first.id, { title: 'A' });
  const copy = (await b.items()).find(n => n.id !== second.id);
  await b.api.update(copy.id, { title: 'B' });
  const preview = await b.handle('scan');
  await a.handle('tick');
  await assert.rejects(b.handle('run', preview), { code: 'stale' });
  assert.equal((await b.handle('tick')).pending, 1);
  const conflict = (await b.handle('scan')).items.find(x => x.type === 'conflict');
  assert.ok(conflict);
  assert.equal(conflict.duplicateTitle, false); // two edits of a previously agreed title
  await run(b.cloud, { [conflict.id]: 'useC' });
  await a.handle('tick');
  assert.equal((await a.api.get(first.id))[0].title, 'B');
  await b.api.remove(second.id);
  assert.equal((await b.handle('tick')).pending, 1);
  const deletion = (await b.handle('scan')).items.find(x => x.type === 'delete');
  await run(b.cloud, { [deletion.id]: 'apply' });
  await a.handle('tick');
  assert.equal((await a.items()).length, 2);
  const local = (await a.handle('scan')).items.find(x => x.type === 'delete');
  await run(a.cloud, { [local.id]: 'apply' });
  assert.equal((await a.items()).length, 1);
  await a.handle('enable', { enabled: false });
  const total = server.requests.length;
  await a.handle('tick');
  await assert.rejects(a.handle('scan'), { code: 'disabled' });
  assert.equal(server.requests.length, total);
  await a.handle('logout');
  assert.deepEqual(await a.handle('status'), { linked: false });
});

test('tamper, revision rollback, stale preview and CAS failure never apply a remote write', async () => {
  const server = makeServer(), a = device(server), b = device(server);
  const key = webCrypto.generate();
  await a.connect(key, true);
  await a.add('one');
  await run(a.cloud);
  await b.connect(key);
  const preview = await b.handle('scan');
  await b.add('two');
  await assert.rejects(b.handle('run', preview), { code: 'stale' });
  const valid = server.snapshot.blob;
  server.snapshot.blob = valid.slice(0, -8) + 'XXXXXXXX';
  await assert.rejects(b.handle('scan'), { code: 'badKey' });
  server.snapshot.blob = valid;
  server.snapshot.rev--;
  await assert.rejects(b.handle('scan'), { code: 'rollback' });
  server.snapshot.rev++;
  b.cloud.io.request = async (...args) => {
    if (args[1] === 'snapshot' && args[2]) fail('stale');
    return server.request(...args);
  };
  await assert.rejects(run(b.cloud), { code: 'stale' });
  assert.deepEqual((await b.items()).map(x => x.title), ['two']);
});

test('cloud lock releases on failure and blocks a concurrent local writer', async () => {
  const lock = { running: true };
  const c = new Cloud({ lock, load: async () => { assert.equal(lock.running, true); fail('offline'); } });
  await assert.rejects(c.handle({ action: 'tick' }), { code: 'busy' });
  lock.running = false;
  await assert.rejects(c.handle({ action: 'tick' }), { code: 'offline' });
  assert.equal(lock.running, false);
});

test('MV3 worker restart preserves a preview, cancellation invalidates it', async () => {
  const server = makeServer(), a = device(server);
  let preview;
  a.cloud.io.savePreview = async p => { preview = structuredClone(p); };
  a.cloud.io.loadPreview = async () => structuredClone(preview);
  await a.connect(webCrypto.generate(), true);
  await a.add('first');
  const { scanId } = await a.handle('scan');
  const restarted = new Cloud(a.cloud.io);
  assert.equal((await restarted.handle({ action: 'run', scanId })).sent, 1);
  const next = await restarted.handle({ action: 'scan' });
  await restarted.handle({ action: 'cancel', scanId: next.scanId });
  await assert.rejects(restarted.handle({ action: 'run', scanId: next.scanId }), { code: 'stale' });
});

async function pairedEmptyDevices(){
  const server=makeServer(),a=device(server),b=device(server);
  const key=webCrypto.generate();
  await a.connect(key,true);
  await b.connect(key);
  await run(a.cloud);
  await run(b.cloud);
  return {a,b,server};
}
const bookmark=(d,title,url,parentId='1')=>d.api.create({parentId,title,url});
const titles=async d=>(await d.items()).map(n=>n.title).sort();

// Hold the first PUT until the other endpoint also attempts to save the
// exact same base revision. Force both possible winners in separate runs.
async function raceOnVersion(first,second,server) {
  let entered,release;
  const waiting=new Promise(r=>{entered=r;});
  const done=new Promise(r=>{release=r;});
  first.cloud.io.request=async(p,path,data,known)=>{
    if(path!=='snapshot'||!data)return server.request(p,path,data,known);
    await waiting;
    try{return await server.request(p,path,data,known);} finally{release();}
  };
  second.cloud.io.request=async(p,path,data,known)=>{
    if(path==='snapshot'&&data){entered();await done;}
    return server.request(p,path,data,known);
  };
  const [ok,stale]=await Promise.allSettled([first.handle('tick'),second.handle('tick')]);
  assert.equal(ok.status,'fulfilled');
  assert.equal(stale.reason?.code,'stale');
  for(const d of [first,second])d.cloud.io.request=server.request;
  return second.handle('tick');
}
for(const order of ['A','B']) {
  test('encrypted cloud: identical simultaneous adds converge in one commit, winner '+order,async()=>{
    const {a,b,server}=await pairedEmptyDevices();
    const [first,second]=order==='A'?[a,b]:[b,a];
    const idA=await bookmark(a,'Library','https://Example.ORG:443');
    const idB=await bookmark(b,'Library','https://example.org/');
    const r=await raceOnVersion(first,second,server);
    assert.equal(r.pending,0);
    assert.equal(r.sent,0);
    assert.equal(r.received,0);
    assert.equal(server.snapshot.rev,2);
    for(const [d,item] of [[a,idA],[b,idB]]){
      assert.deepEqual((await d.items()).map(n=>n.id),[item.id]);
      assert.equal((await d.handle('tick')).pending,0);
    }
    assert.equal(server.snapshot.rev,2);
    // Future edits must update the original peer node, proving the ID mapping was saved.
    await a.api.update(idA.id,{title:'Renamed'});
    await a.handle('tick');
    await b.handle('tick');
    assert.deepEqual(await titles(b),['Renamed']);
    assert.equal((await b.items())[0].id,idB.id);
    assert.equal(server.snapshot.rev,3);
  });
  for(const choice of ['useS','useC'])test('encrypted cloud: same URL, different new names wait for explicit '+choice+', winner '+order,async()=>{
    const {a,b,server}=await pairedEmptyDevices();
    const [first,second]=order==='A'?[a,b]:[b,a];
    const url='https://example.org/saved?item=1#main';
    await bookmark(first,'Remote title',url);
    await bookmark(second,'Local title',url);
    assert.equal((await raceOnVersion(first,second,server)).pending,1);
    assert.equal(server.snapshot.rev,2);
    await run(second.cloud);
    assert.deepEqual(await titles(first),['Remote title']);
    assert.deepEqual(await titles(second),['Local title']);
    assert.equal(server.snapshot.rev,2);
    const restart=new Cloud(second.cloud.io);
    const scan=await restart.handle({action:'scan'});
    assert.equal(scan.items.length,1);
    const [item]=scan.items;
    assert.equal(item.type,'conflict');
    assert.equal(item.duplicateTitle,true);
    assert.deepEqual(item.fields,['title']);
    assert.equal(item.default,'ignore');
    assert.equal((await restart.handle({action:'run',scanId:scan.scanId,choices:{[item.id]:choice}})).pending,0);
    const expected=choice==='useS'?'Remote title':'Local title';
    for(const d of [first,second]){
      await d.handle('tick');
      assert.deepEqual(await titles(d),[expected]);
    }
    assert.equal(server.snapshot.rev,choice==='useS'?2:3);
    assert.ok(!JSON.stringify(server.requests).includes('Local title'));
    assert.ok(!JSON.stringify(server.requests).includes('Remote title'));
    assert.ok(!JSON.stringify(server.requests).includes(url));
  });
}

test('encrypted cloud: identical URLs in different folders and distinct query or fragment remain independent',async()=>{
  const {a,b,server}=await pairedEmptyDevices();
  const base='https://example.org/path';
  await bookmark(a,'Site',base);
  await bookmark(b,'Site',base,'2');
  await bookmark(a,'Site',base+'?q=1');
  await bookmark(b,'Site',base+'?q=2');
  await bookmark(b,'Site',base+'#top');
  await a.handle('tick');
  await b.handle('tick');
  await a.handle('tick');
  for(const d of [a,b]){
    assert.deepEqual((await d.items()).map(n=>n.url).sort(),[base,base+'#top',base+'?q=1',base+'?q=2'].sort());
    assert.deepEqual((await d.api.getChildren('2')).map(n=>n.url),[base]);
  }
  assert.equal(server.snapshot.rev,3);
});

test('encrypted cloud: existing copies are preserved, exact matches take priority over title conflicts',async()=>{
  const {a,b}=await pairedEmptyDevices();
  const url='https://example.org/aliases';
  await bookmark(a,'Existing',url);
  await bookmark(a,'Existing',url);
  await a.handle('tick');
  await b.handle('tick');
  await bookmark(a,'Newest A',url);
  await bookmark(a,'Same',url);
  await bookmark(b,'Same',url);
  await bookmark(b,'Newest B',url);
  await a.handle('tick');
  const preview=await b.handle('scan');
  assert.equal(preview.stats.matchedBookmarks,1);
  const conflict=preview.items.find(i=>i.duplicateTitle);
  assert.equal(conflict.s.title,'Newest A');
  assert.equal(conflict.c.title,'Newest B');
  await b.handle('run',{scanId:preview.scanId,choices:{[conflict.id]:'useC'}});
  await a.handle('tick');
  for(const d of [a,b])assert.deepEqual(await titles(d),['Existing','Existing','Newest B','Same']);
});

for (const manyOn of ['A', 'B']) {
  test('encrypted cloud: an ambiguous set of new aliases stays distinct, two on '+manyOn, async () => {
    const {a, b, server} = await pairedEmptyDevices();
    const [many, one] = manyOn === 'A' ? [a, b] : [b, a];
    const url = 'https://example.org/independent-aliases';
    await bookmark(many, 'Alpha', url);
    await bookmark(many, 'Bravo', url);
    await bookmark(one, 'Charlie', url);
    await a.handle('tick');
    const preview = await b.handle('scan');
    assert.ok(!preview.items.some(item => item.duplicateTitle));
    await b.handle('run', {scanId: preview.scanId});
    const committed = server.snapshot.rev;
    for (const d of [a, b, a]) {
      assert.equal((await d.handle('tick')).pending, 0);
      assert.deepEqual(await titles(d), ['Alpha', 'Bravo', 'Charlie']);
    }
    assert.equal(server.snapshot.rev, committed);
  });
}

test('encrypted cloud: a blank title is a real choice and stays blank after merge', async () => {
  const {a,b} = await pairedEmptyDevices();
  const url = 'https://example.org/icon-only';
  await bookmark(a, '工作邮箱', url);
  await bookmark(b, '', url);
  await a.handle('tick');
  assert.equal((await b.handle('tick')).pending, 1);
  const {items: [item], scanId} = await b.handle('scan');
  assert.equal(item.duplicateTitle, true);
  assert.equal(item.c.title, '');
  await b.handle('run', {scanId, choices:{[item.id]:'useC'}});
  for (const d of [a,b]) {
    assert.equal((await d.handle('tick')).pending, 0);
    assert.deepEqual(await titles(d), ['']);
  }
});
