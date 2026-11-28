const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

if (!process.versions.electron) {
  const {test} = require('node:test');
  const {spawnSync} = require('node:child_process');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(),'kewu-worker-results-'));
  const resultPath = path.join(directory,'results.json');
  try {
    const processResult = spawnSync(require('electron'),[__filename,resultPath],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},encoding:'utf8',timeout:60000});
    assert.equal(processResult.status,0,processResult.error?.message || processResult.stderr);
    for (const report of JSON.parse(fs.readFileSync(resultPath,'utf8'))) test(report.name,() => assert.equal(report.error,undefined,report.error));
  } finally { fs.rmSync(directory,{recursive:true,force:true}); }
} else {
  const {createSqliteStateStore} = require('./sqlite-state-store.cjs');
  const {createReportWorkerClient} = require('./report-worker-client.cjs');
  void (async () => {
    const reports = [];
    const directory = fs.mkdtempSync(path.join(os.tmpdir(),'kewu-worker-db-'));
    const sections = ['preferences','profiles','sessions','processTimeline','inputActivityTimeline'];
    let store;
    let client;
    const run = async (name,scenario) => {
      try { await scenario(); reports.push({name}); }
      catch (error) { reports.push({name,error:error.stack || String(error)}); }
    };
    try {
      store = createSqliteStateStore(directory,sections);
      const start = new Date(2025,0,1).getTime();
      const session = (id,key,from,to,seconds,continuityId) => ({id,classificationKey:key,displayName:key,objectType:'AppWindow',processName:'test.exe',categoryAtThatTime:'学习',
        startAt:new Date(start+from*1000).toISOString(),endAt:new Date(start+to*1000).toISOString(),durationSeconds:seconds,continuityId});
      store.writeState({sessions:[session('first','A',0,10,10,'before-B'),session('second','A',20,30,10,'after-B')]});
      for (let index=0;index<1000;index+=1) store.upsertCollectionItem('todos',{id:`todo-${index}`,title:`Task ${index}`,taskType:'一次性',createdAt:new Date(start).toISOString()});
      client = createReportWorkerClient(directory,sections);
      const snapshot = {profiles:[],preferences:{recordWindowThresholdSeconds:60},powerEvents:[],processTags:[],processTagAssignments:[],currentProcessKeys:[],currentProcessRuntimeStats:[]};
      await run('Electron reporting worker reads SQL pages and observes live committed collection writes',async () => {
        const page = await client.query('collection',{collection:'todos',page:2,pageSize:20},{});
        assert.equal(page.total,1000); assert.equal(page.items.length,20); assert.equal(page.items[0].id,'todo-20');
        store.upsertCollectionItem('todos',{id:'new-after-worker-start',title:'Visible new record',taskType:'一次性',createdAt:new Date(start).toISOString()});
        const after = await client.query('collection',{collection:'todos',page:1,pageSize:20,search:'Visible'},{});
        assert.equal(after.total,1);
      });
      await run('Electron reporting worker uses canonical SQL focus totals and bounded streaming analytics',async () => {
        const totals = await client.query('focusTotals',{startMs:start,endMs:start+86400000},{});
        assert.equal(totals.totals[0].seconds,20);
        let mainTurnCompleted = false;
        setImmediate(() => { mainTurnCompleted = true; });
        const analytics = await client.query('analytics',{startDate:'2025-01-01',endDate:'2050-12-31'},snapshot);
        assert.equal(mainTurnCompleted,true);
        assert.equal(analytics.focus.metrics.longestContinuousFocusSeconds,10);
        assert.ok(analytics.focus.hourly.category.data.length<=2048);
        const monitoring = await client.query('monitoring',{scope:'history',page:1,pageSize:20},snapshot);
        assert.equal(monitoring.historyRows[0].focusTime,20);
        assert.equal(monitoring.historyRows[0].longestContinuousFocus,10);
      });
      await run('closing a reporting worker rejects outstanding reads so old database results cannot leak',async () => {
        const pending = client.query('collection',{collection:'todos',page:1,pageSize:20},{});
        const rejected = assert.rejects(pending,/database_changed/);
        await client.close();
        await rejected;
      });
    } catch (error) { reports.push({name:'reporting worker initialization',error:error.stack || String(error)}); }
    finally {
      await client?.close(); store?.close();
      fs.rmSync(directory,{recursive:true,force:true});
      fs.writeFileSync(process.argv[2],JSON.stringify(reports));
    }
  })();
}
