const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');
let currentSid;
function getCurrentSid() {
  if (!currentSid) {
    const output=childProcess.execFileSync('whoami.exe',['/user','/fo','csv','/nh'],{windowsHide:true,encoding:'utf8',timeout:10000});
    currentSid=output.match(/S-\d+(?:-\d+)+/)?.[0];
    if (!currentSid) throw new Error('Cannot verify the owner of retained installation data.');
  }
  return currentSid;
}

function isInstalledDirectory(directory, io = fs) {
  return io.existsSync(path.join(directory,'Uninstall KewuToolbox.exe')) || io.existsSync(path.join(directory,'.kewu-installed.json'));
}
function getInstalledPaths(directory, localAppData, io = fs, getOwnerSid=getCurrentSid) {
  if (!localAppData) throw new Error('LOCALAPPDATA is unavailable; refusing to open a new empty database.');
  const ownRoot = path.join(localAppData,'KewuToolbox');
  const ownMarker = path.join(ownRoot,'data-migration-complete.json');
  let root = ownRoot;
  const installationMarker = path.join(directory,'.kewu-installed.json');
  if (!io.existsSync(ownMarker) && io.existsSync(installationMarker)) {
    const marker = JSON.parse(io.readFileSync(installationMarker,'utf8').replace(/^\uFEFF/,''));
    if (marker.ownerSid && marker.ownerSid !== getOwnerSid()) {
      throw new Error(`This installation retained data for another Windows account; refusing to open an empty or another user's database. Recovery: ${marker.backupRoot || marker.stateRoot}`);
    }
    if (!marker.ownerSid && marker.stateRoot && path.resolve(marker.stateRoot).toLowerCase() !== path.resolve(ownRoot).toLowerCase()) {
      throw new Error('The retained data owner could not be verified. Recover the installation data before starting.');
    }
    if (marker.stateRoot) root = path.resolve(marker.stateRoot);
  }
  return {root,data:path.join(root,'data'),runtime:path.join(root,'runtime'),pending:path.join(root,'pending-migration.json')};
}
function needsInstalledMigration(directory, paths, io = fs) {
  if (io.existsSync(paths.pending)) {
    const pending = JSON.parse(io.readFileSync(paths.pending,'utf8').replace(/^\uFEFF/,''));
    if (pending.status !== 'complete') return true;
  }
  const markerPath = path.join(paths.root,'data-migration-complete.json');
  if (!io.existsSync(markerPath)) return true;
  const marker = JSON.parse(io.readFileSync(markerPath,'utf8').replace(/^\uFEFF/,''));
  if (!io.existsSync(path.join(directory,'data'))) return false;
  return !(marker.sources || []).some(source => path.resolve(source).toLowerCase() === path.resolve(directory).toLowerCase());
}
function migrateInstalledData({directory,paths,script,callerPid=process.pid,execFile=childProcess.execFile}) {
  return new Promise((resolve,reject) => {
    execFile('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',script,
      '-Action','Runtime','-InstallDirectory',directory,'-StateRoot',paths.root,'-CallerProcessId',String(callerPid)],
    {windowsHide:true,timeout:30*60*1000,maxBuffer:1024*1024,encoding:'utf8'},(error,stdout,stderr) => {
      if (error) reject(new Error(`Data migration failed; the application did not open an empty database. ${stderr || error.message}\nRecovery: ${paths.pending}`));
      else resolve();
    });
  });
}
module.exports = {isInstalledDirectory,getInstalledPaths,needsInstalledMigration,migrateInstalledData};
