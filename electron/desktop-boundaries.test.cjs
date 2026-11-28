const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {createDirectoryLockManager} = require('./directory-instance-lock.cjs');
const {readPairing,authorizeBridgeRequest,savePreferredPort} = require('./plugin-pairing.cjs');
const {createReportModel} = require('./report-model.cjs');

test('directory leases exclude another writer, permit other directories, and safely reclaim dead owners', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(),'kewu-directory-lock-'));
  const alive = new Set([111,222]);
  const first = createDirectoryLockManager({pid:111,isProcessAlive:pid => alive.has(pid)});
  const second = createDirectoryLockManager({pid:222,isProcessAlive:pid => alive.has(pid)});
  try {
    const old = first.acquire(path.join(directory,'one'));
    assert.throws(() => second.acquire(path.join(directory,'one')),error => error.code === 'DATA_DIRECTORY_LOCKED');
    const parallel = second.acquire(path.join(directory,'two'));
    assert.ok(parallel);
    alive.delete(111);
    const replacement = second.acquire(path.join(directory,'one'));
    old.release();
    assert.equal(JSON.parse(fs.readFileSync(path.join(directory,'one','.kewu-instance.lock'),'utf8')).pid,222);
    replacement.release();
    assert.equal(fs.existsSync(path.join(directory,'one','.kewu-instance.lock')),false);
  } finally { first.releaseAll(); second.releaseAll(); fs.rmSync(directory,{recursive:true,force:true}); }
});

test('pairing tokens persist and rotate while requests require trusted origins, loopback host, and a token', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(),'kewu-pairing-'));
  try {
    const pairing = readPairing(directory);
    assert.match(pairing.token,/^[a-f0-9]{64}$/);
    assert.equal(readPairing(directory).token,pairing.token);
    savePreferredPort(directory,17322);
    assert.equal(readPairing(directory).preferredPort,17322);
    const request = {method:'POST',headers:{host:'127.0.0.1:17322',origin:'chrome-extension://browser-installation',authorization:`Bearer ${pairing.token}`}};
    assert.equal(authorizeBridgeRequest(request,pairing,17322).ok,true);
    assert.equal(authorizeBridgeRequest({...request,headers:{...request.headers,authorization:''}},pairing,17322).status,401);
    assert.equal(authorizeBridgeRequest({...request,headers:{...request.headers,origin:'https://website.invalid'}},pairing,17322).status,403);
    assert.equal(authorizeBridgeRequest({...request,headers:{...request.headers,host:'rebinding.invalid:17322'}},pairing,17322).status,403);
    assert.equal(authorizeBridgeRequest({...request,headers:{...request.headers,origin:undefined}},pairing,17322).ok,true);
    const rotated = readPairing(directory,true);
    assert.notEqual(rotated.token,pairing.token);
    assert.equal(authorizeBridgeRequest(request,rotated,17322).status,401);
  } finally { fs.rmSync(directory,{recursive:true,force:true}); }
});

function reportStore(sessions) {
  return {
    readFocusDailyCache:() => [],readInputDailySummary:() => [],
    iterateFocusSessionsInRange:function* () { yield* sessions; },
    readFocusSessionsInRange:() => { throw new Error('raw history must not be materialized'); },
  };
}
const origin = Date.parse('2025-01-01T00:00:00Z');
const session = (id,key,start,end,seconds,continuityId) => ({id,classificationKey:key,displayName:key,objectType:'AppWindow',
  processName:'test.exe',categoryAtThatTime:'学习',startAt:new Date(origin+start*1000).toISOString(),endAt:new Date(origin+end*1000).toISOString(),durationSeconds:seconds,continuityId});
const state = {profiles:[],preferences:{recordWindowThresholdSeconds:60},powerEvents:[]};

test('streaming analytics excludes unknown gaps from valid time and respects real focus continuity markers', () => {
  const same = createReportModel(state,reportStore([session('a1','A',0,10,10,'same'),session('a2','A',20,30,10,'same')]))
    .analytics({startDate:'2025-01-01',endDate:'2025-01-02'});
  assert.equal(same.focus.metrics.longestContinuousFocusSeconds,30);
  assert.equal(same.focus.timelineItems[0].durationSeconds,20);
  const different = createReportModel(state,reportStore([session('a1','A',0,10,10,'before-B'),session('a2','A',20,30,10,'after-B')]))
    .analytics({startDate:'2025-01-01',endDate:'2025-01-02'});
  assert.equal(different.focus.metrics.longestContinuousFocusSeconds,10);
  assert.equal(different.focus.timelineItems.length,2);
  const foreign = createReportModel(state,reportStore([session('a1','A',0,10,10),session('b','B',10,12,2),session('a2','A',12,20,8)]))
    .analytics({startDate:'2025-01-01',endDate:'2025-01-02'});
  assert.equal(foreign.focus.metrics.longestContinuousFocusSeconds,10);
  const overlap = createReportModel(state,reportStore([session('outer','A',0,10,10),session('nested-B','B',2,3,1),session('tail','A',9,15,6)]))
    .analytics({startDate:'2025-01-01',endDate:'2025-01-02'});
  assert.equal(overlap.focus.metrics.longestContinuousFocusSeconds,15);
  assert.equal(overlap.focus.timelineItems.find(item => item.label === 'A').durationSeconds,15);
});

test('away periods that begin before the requested range are clipped and listed separately', () => {
  const start=new Date(2025,0,1).getTime();
  const result = createReportModel({...state,powerEvents:[{id:'away',eventType:'锁屏离开',occurredAt:new Date(start-3600000).toISOString(),endAt:new Date(start+3600000).toISOString(),durationSeconds:7200}]},reportStore([]))
    .analytics({startDate:'2025-01-01',endDate:'2025-01-01'});
  assert.equal(result.focus.timelineItems.length,1);
  const item = result.focus.timelineItems[0];
  assert.equal(item.type,'power');
  assert.ok(item.startMs>=result.range.startMs);
  assert.ok(item.endMs<=result.range.endMs);
  assert.equal(item.durationSeconds,3600);
});

test('long range analytics streams one hundred thousand sessions into bounded chart and timeline output', () => {
  let read = 0;
  const store = reportStore([]);
  store.iterateFocusSessionsInRange = function* () {
    for (let index=0;index<100000;index+=1) { read += 1; yield session(`s${index}`,`app${index%10}`,index*3600,index*3600+20,20); }
  };
  const result = createReportModel(state,store).analytics({startDate:'2025-01-01',endDate:'2050-12-31',timelineLimit:120});
  assert.equal(read,100000);
  assert.ok(result.focus.hourly.category.data.length<=2048);
  assert.ok(result.focus.hourly.category.bucketSeconds>3600);
  assert.ok(result.focus.timelineItems.length<=120);
  assert.equal(result.focus.metrics.longestContinuousFocusSeconds,20);
});
