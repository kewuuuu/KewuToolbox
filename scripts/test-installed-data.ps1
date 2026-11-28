param([string]$ResultPath)
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot '..\build\nsis\kewu-install-data.ps1')
$fixtureRoot=Join-Path ([IO.Path]::GetTempPath()) ('kewu-install-fixtures-'+[Guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($fixtureRoot) | Out-Null
$reports=New-Object 'Collections.Generic.List[object]'
function Assert-Kewu($Condition,[string]$Message) { if (-not $Condition) { throw $Message } }
function Put-Fixture([string]$Path,[string]$Value) { [IO.Directory]::CreateDirectory((Split-Path -Parent $Path)) | Out-Null;[IO.File]::WriteAllText($Path,$Value,[Text.UTF8Encoding]::new($false)) }
function Remove-Fixture([string]$Path) {
  if (-not (Test-KewuInside $Path $fixtureRoot)) { throw 'Fixture cleanup escaped its temporary root.' }
  if (Test-Path -LiteralPath $Path) { Remove-Item -LiteralPath $Path -Recurse -Force }
}
function Make-Legacy([string]$Directory,[string]$Default='storage') {
  Put-Fixture (Join-Path $Directory ('data\'+$Default+'\kewu-toolbox.sqlite')) 'closed sqlite fixture'
  Put-Fixture (Join-Path $Directory ('data\'+$Default+'\kewu-toolbox.sqlite-wal')) 'closed WAL fixture'
  Put-Fixture (Join-Path $Directory 'data\clipboard-images\image.png') 'image fixture'
  Put-Fixture (Join-Path $Directory 'resources\app.asar') 'application fixture'
  Put-Fixture (Join-Path $Directory 'KewuToolbox.exe') 'inert executable fixture'
}
function Run-Fixture([string]$Name,[scriptblock]$Body) {
  $case=Join-Path $fixtureRoot ([Guid]::NewGuid().ToString('N'))
  [IO.Directory]::CreateDirectory($case) | Out-Null
  try { & $Body $case; $reports.Add([pscustomobject]@{name=$Name}) }
  catch { $reports.Add([pscustomobject]@{name=$Name;error=$_.Exception.ToString()+' '+$_.ScriptStackTrace}) }
}
$quiet={@()}
try {
  Run-Fixture 'new installer backs up the registered old location before uninstall even when the selected target differs' {
    param($case)
    $old=Join-Path $case 'old installation';$target=Join-Path $case 'new installation';$root=Join-Path $case 'local\KewuToolbox'
    Make-Legacy $old
    Write-KewuJson (Join-Path $old 'data\storage-config.json') ([pscustomobject]@{dataDirectoryPath=(Join-Path $old 'data\storage')})
    $prepared=Invoke-KewuDataProtection Prepare $target $root @($old) -ProcessQuery $quiet -WaitMilliseconds 0
    Assert-Kewu ($prepared.status -eq 'prepared') 'Preparation did not commit its manifest'
    Assert-Kewu ([IO.File]::Exists((Join-Path $prepared.entries[0].backupData 'storage\kewu-toolbox.sqlite-wal'))) 'WAL backup missing'
    Assert-Kewu (-not [IO.File]::Exists((Join-Path $old 'KewuToolbox.exe'))) 'Old executable was not quarantined'
    Remove-Fixture $old
    [IO.Directory]::CreateDirectory($target) | Out-Null
    $completed=Invoke-KewuDataProtection Complete $target $root @($old) -ProcessQuery $quiet -WaitMilliseconds 0
    Assert-Kewu ($completed.status -eq 'complete') 'Completion did not commit'
    Assert-Kewu ([IO.File]::ReadAllText((Join-Path $root 'data\storage\kewu-toolbox.sqlite')) -eq 'closed sqlite fixture') 'Database was not restored'
    Assert-Kewu ([IO.File]::Exists((Join-Path $root 'data\clipboard-images\image.png'))) 'Clipboard image missing'
    $configuration=Read-KewuJson (Join-Path $root 'data\storage-config.json')
    Assert-Kewu ($configuration.dataDirectoryPath -eq (Join-Path $root 'data\storage')) 'Absolute legacy configuration was not relocated'
  }
  Run-Fixture 'custom state under the removed installation tree is separately restored while external custom state is left alone' {
    param($case)
    foreach ($external in @($false,$true)) {
      $old=Join-Path $case ('old-'+$external);$root=Join-Path $case ('stable-'+$external)
      Make-Legacy $old
      $custom=if ($external) {Join-Path $case 'external-state'} else {Join-Path $old 'my-state'}
      Put-Fixture (Join-Path $custom 'kewu-toolbox.sqlite') 'custom database'
      Write-KewuJson (Join-Path $old 'data\storage-config.json') ([pscustomobject]@{dataDirectoryPath=$custom})
      $prepared=Invoke-KewuDataProtection Prepare $old $root @($old) -ProcessQuery $quiet -WaitMilliseconds 0
      Remove-Fixture $old
      Invoke-KewuDataProtection Complete $old $root @($old) -ProcessQuery $quiet -WaitMilliseconds 0 | Out-Null
      $configuration=Read-KewuJson (Join-Path $root 'data\storage-config.json')
      if ($external) { Assert-Kewu ($configuration.dataDirectoryPath -eq $custom) 'External pointer changed';Assert-Kewu ([IO.File]::ReadAllText((Join-Path $custom 'kewu-toolbox.sqlite')) -eq 'custom database') 'External database changed' }
      else { Assert-Kewu ($configuration.dataDirectoryPath -eq (Join-Path $root 'data\custom-state')) 'Internal custom pointer missing';Assert-Kewu ([IO.File]::Exists((Join-Path $root 'data\custom-state\kewu-toolbox.sqlite'))) 'Internal custom data missing' }
    }
  }
  Run-Fixture 'runtime migration is idempotent and never overwrites newer stable data with a stale source' {
    param($case)
    $old=Join-Path $case 'legacy';$root=Join-Path $case 'stable';Make-Legacy $old
    Invoke-KewuDataProtection Runtime $old $root @() -ProcessQuery $quiet -WaitMilliseconds 0 | Out-Null
    Put-Fixture (Join-Path $root 'data\storage\kewu-toolbox.sqlite') 'newer stable record'
    Invoke-KewuDataProtection Runtime $old $root @() -ProcessQuery $quiet -WaitMilliseconds 0 | Out-Null
    Assert-Kewu ([IO.File]::ReadAllText((Join-Path $root 'data\storage\kewu-toolbox.sqlite')) -eq 'newer stable record') 'Stale source overwrote current data'
    Assert-Kewu ([IO.File]::Exists((Join-Path $old 'KewuToolbox.exe'))) 'Runtime migration quarantined its own executable'
  }
  Run-Fixture 'legacy JSON-only storage is selected and blank current configuration never falls back to stale legacy custom state' {
    param($case)
    $old=Join-Path $case 'legacy';$root=Join-Path $case 'stable'
    Put-Fixture (Join-Path $old 'data\storage\app-state.json') '{"todos":[{"id":"legacy"}]}'
    Write-KewuJson (Join-Path $old 'data\storage-config.json') ([pscustomobject]@{dataDirectoryPath=' ';stateFilePath=(Join-Path $old 'other-state')})
    Invoke-KewuDataProtection Runtime $old $root @() -ProcessQuery $quiet -WaitMilliseconds 0 | Out-Null
    $configuration=Read-KewuJson (Join-Path $root 'data\storage-config.json')
    Assert-Kewu ($configuration.dataDirectoryPath -eq (Join-Path $root 'data\storage')) 'JSON-only legacy default was ignored'
    Assert-Kewu ([IO.File]::Exists((Join-Path $root 'data\storage\app-state.json'))) 'Legacy JSON missing'
  }
  Run-Fixture 'live application or locked SQLite aborts before destructive work and without force termination' {
    param($case)
    $old=Join-Path $case 'legacy';$root=Join-Path $case 'stable';Make-Legacy $old
    $query={@([pscustomobject]@{ProcessId=777;ParentProcessId=0;ExecutablePath=(Join-Path $old 'KewuToolbox.exe');Name='KewuToolbox.exe'})}.GetNewClosure()
    $failed=$false;try { Invoke-KewuDataProtection Prepare $old $root @() -ProcessQuery $query -WaitMilliseconds 0 | Out-Null } catch { $failed=$true }
    Assert-Kewu $failed 'Running app was not rejected'
    $stream=[IO.File]::Open((Join-Path $old 'data\storage\kewu-toolbox.sqlite'),[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)
    try { $failed=$false;try { Invoke-KewuDataProtection Prepare $old $root @() -ProcessQuery $quiet -WaitMilliseconds 0 | Out-Null } catch { $failed=$true };Assert-Kewu $failed 'Live SQLite handle was not rejected' }
    finally { $stream.Dispose() }
    Assert-Kewu ([IO.File]::Exists((Join-Path $old 'KewuToolbox.exe'))) 'Executable was removed after a rejected preparation'
  }
  Run-Fixture 'conflicts retain both databases and a verified recovery backup' {
    param($case)
    $old=Join-Path $case 'legacy';$root=Join-Path $case 'stable';Make-Legacy $old
    Put-Fixture (Join-Path $root 'data\state-data\kewu-toolbox.sqlite') 'unrelated stable database'
    $failed=$false;try { Invoke-KewuDataProtection Prepare $old $root @() -ProcessQuery $quiet -WaitMilliseconds 0 | Out-Null } catch { $failed=$true }
    Assert-Kewu $failed 'Conflicting datasets were silently merged'
    Assert-Kewu ([IO.File]::ReadAllText((Join-Path $root 'data\state-data\kewu-toolbox.sqlite')) -eq 'unrelated stable database') 'Stable database changed'
    $manifest=Read-KewuJson (Join-Path $root 'pending-migration.json')
    Assert-Kewu ([IO.File]::Exists((Join-Path $manifest.entries[0].backupData 'storage\kewu-toolbox.sqlite'))) 'Conflict backup missing'
    Assert-Kewu ([IO.File]::Exists((Join-Path $old 'KewuToolbox.exe'))) 'Cancelled source executable was not restored'
  }
  Run-Fixture 'cancelling before old uninstall restores the source executable and retains its backup' {
    param($case)
    $old=Join-Path $case 'legacy';$root=Join-Path $case 'stable';Make-Legacy $old
    $prepared=Invoke-KewuDataProtection Prepare $old $root @() -ProcessQuery $quiet -WaitMilliseconds 0
    Invoke-KewuDataProtection Cancel $old $root @() -ProcessQuery $quiet -WaitMilliseconds 0 | Out-Null
    Assert-Kewu ([IO.File]::Exists((Join-Path $old 'KewuToolbox.exe'))) 'Cancel did not restore source executable'
    Assert-Kewu ([IO.File]::Exists($prepared.quarantined[0].backup)) 'Cancel removed recovery copy'
  }
  Run-Fixture 'overlapping destinations and junctions abort without following or deleting external data' {
    param($case)
    $old=Join-Path $case 'legacy';Make-Legacy $old
    $failed=$false;try { Invoke-KewuDataProtection Runtime $old (Join-Path $old 'inside-state') @() -ProcessQuery $quiet -WaitMilliseconds 0 | Out-Null } catch { $failed=$true }
    Assert-Kewu $failed 'Overlapping state root was accepted'
    $external=Join-Path $case 'external';Put-Fixture (Join-Path $external 'keep.txt') 'keep'
    $junction=Join-Path $case 'linked-stable';New-Item -ItemType Junction -Path $junction -Target $external | Out-Null
    $failed=$false;try { Invoke-KewuDataProtection Runtime $old $junction @() -ProcessQuery $quiet -WaitMilliseconds 0 | Out-Null } catch { $failed=$true }
    Assert-Kewu $failed 'Reparse destination root was accepted'
    Assert-Kewu ([IO.File]::ReadAllText((Join-Path $external 'keep.txt')) -eq 'keep') 'External data changed'
  }
  Run-Fixture 'runtime permits only its own process descendants and rejects sibling instances' {
    param($case)
    $old=Join-Path $case 'legacy';$root=Join-Path $case 'stable';Make-Legacy $old
    $query={@([pscustomobject]@{ProcessId=100;ParentProcessId=50;ExecutablePath=(Join-Path $old 'KewuToolbox.exe')},[pscustomobject]@{ProcessId=101;ParentProcessId=100;ExecutablePath=(Join-Path $old 'KewuToolbox.exe')})}.GetNewClosure()
    Invoke-KewuDataProtection Runtime $old $root @() -CallingProcessId 100 -ProcessQuery $query -WaitMilliseconds 0 | Out-Null
    $query={@([pscustomobject]@{ProcessId=100;ParentProcessId=50;ExecutablePath=(Join-Path $old 'KewuToolbox.exe')},[pscustomobject]@{ProcessId=102;ParentProcessId=50;ExecutablePath=(Join-Path $old 'KewuToolbox.exe')})}.GetNewClosure()
    $failed=$false;try { Invoke-KewuDataProtection Runtime $old $root @() -CallingProcessId 100 -ProcessQuery $query -WaitMilliseconds 0 | Out-Null } catch { $failed=$true }
    Assert-Kewu $failed 'Sibling instance was trusted as a runtime child'
  }
} finally {
  try { Write-KewuJson $ResultPath $reports.ToArray() }
  finally { Remove-Fixture $fixtureRoot }
}
