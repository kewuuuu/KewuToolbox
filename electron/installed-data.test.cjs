const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {test}=require('node:test');
const {spawnSync}=require('node:child_process');
const {isInstalledDirectory,getInstalledPaths,needsInstalledMigration,migrateInstalledData}=require('./installed-data.cjs');
if (process.platform === 'win32') {
  const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'kewu-installed-data-results-'));
  try {
  const resultPath=path.join(temporary,'results.json');
  const result=spawnSync('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',path.join(__dirname,'..','scripts','test-installed-data.ps1'),'-ResultPath',resultPath],{encoding:'utf8',timeout:60000,windowsHide:true});
  assert.equal(result.status,0,result.stderr || result.error?.message);
  for (const report of JSON.parse(fs.readFileSync(resultPath,'utf8'))) test(report.name,()=>assert.equal(report.error,undefined,report.error));
  } finally {
    assert.equal(path.dirname(path.resolve(temporary)),path.resolve(os.tmpdir()));
    fs.rmSync(temporary,{recursive:true,force:true});
  }
} else {
  test('Windows installation data migration fixtures',{skip:'Windows PowerShell is required'},()=>{});
}

test('legacy NSIS portable wrappers are identified as installed and completed migration is a fast no-op',()=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'kewu-installed-paths-'));
  try {
    const app=path.join(directory,'installation');fs.mkdirSync(app);fs.writeFileSync(path.join(app,'Uninstall KewuToolbox.exe'),'inert sentinel');
    assert.equal(isInstalledDirectory(app),true);
    const paths=getInstalledPaths(app,path.join(directory,'LocalAppData'));
    assert.equal(paths.data,path.join(directory,'LocalAppData','KewuToolbox','data'));
    fs.mkdirSync(paths.data,{recursive:true});fs.writeFileSync(path.join(paths.root,'data-migration-complete.json'),JSON.stringify({sources:[app]}));
    fs.mkdirSync(path.join(app,'data'));assert.equal(needsInstalledMigration(app,paths),false);
    fs.writeFileSync(paths.pending,JSON.stringify({status:'failed'}));assert.equal(needsInstalledMigration(app,paths),true);
  }finally{
    assert.equal(path.dirname(path.resolve(directory)),path.resolve(os.tmpdir()));
    fs.rmSync(directory,{recursive:true,force:true});
  }
});
test('runtime migration errors reject startup rather than authorizing an empty fallback database',async()=>{
  await assert.rejects(migrateInstalledData({directory:'legacy',paths:{root:'stable',pending:'recovery.json'},script:'fixture',execFile:(_file,_args,_options,callback)=>callback(new Error('failure'),'','backup failed')}),/did not open an empty database/);
});
