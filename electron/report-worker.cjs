const {parentPort, workerData} = require('node:worker_threads');
const {createSqliteStateStore} = require('./sqlite-state-store.cjs');
const {createReportModel} = require('./report-model.cjs');
const store = createSqliteStateStore(workerData.directory, workerData.sectionKeys);

parentPort.on('message', ({id,method,payload = {},state}) => {
  try {
    const model = createReportModel(state,store);
    let result;
    switch (method) {
      case 'analytics': result = model.analytics(payload); break;
      case 'monitoring': result = model.monitoring(payload); break;
      case 'activity': result = model.activity(payload); break;
      case 'dateKeys': result = model.dateKeys(); break;
      case 'focusTotals': result = {ok:true,totals:store.readFocusTotalsInRange(payload.startMs,payload.endMs)}; break;
      case 'collection': result = {ok:true,...store.queryCollection(payload.collection,payload)}; break;
      case 'archiveGroups': result = {ok:true,...store.queryArchiveGroups(payload)}; break;
      case 'status': result = store.getStatus(payload); break;
      case 'rebuild': result = {ok:true,...store.rebuildDailyCaches(),monitoringSummaryCache:store.rebuildMonitoringSummaryCache(payload.mergeGapSeconds)}; break;
      default: throw new Error('unknown_report_query');
    }
    parentPort.postMessage({id,result});
  } catch (error) {
    parentPort.postMessage({id,error:{message:error.message,code:error.code}});
  }
});
