const path = require('node:path');
const {Worker} = require('node:worker_threads');

function createReportWorkerClient(directory, sectionKeys) {
  const worker = new Worker(path.join(__dirname, 'report-worker.cjs'), {workerData:{directory, sectionKeys}});
  let nextId = 0;
  let closed = false;
  const pending = new Map();
  const rejectAll = error => {
    closed = true;
    for (const item of pending.values()) { clearTimeout(item.timer); item.reject(error); }
    pending.clear();
  };
  worker.on('message', response => {
    const item = pending.get(response.id);
    if (!item) return;
    pending.delete(response.id);
    clearTimeout(item.timer);
    if (response.error) item.reject(Object.assign(new Error(response.error.message), {code:response.error.code}));
    else item.resolve(response.result);
    if (!pending.size) worker.unref();
  });
  worker.on('error', rejectAll);
  worker.on('exit', code => rejectAll(new Error(`reporting worker exited (${code})`)));
  worker.unref();
  return {
    directory,
    get closed() { return closed; },
    query(method, payload, state) {
      if (closed) return Promise.reject(new Error('reporting worker closed'));
      const id = ++nextId;
      worker.ref();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          rejectAll(new Error('report query timeout'));
          void worker.terminate();
        }, 120000);
        pending.set(id, {resolve,reject,timer});
        worker.postMessage({id,method,payload,state});
      });
    },
    close() {
      if (closed) return Promise.resolve();
      rejectAll(new Error('database_changed'));
      return worker.terminate();
    },
  };
}

module.exports = {createReportWorkerClient};
