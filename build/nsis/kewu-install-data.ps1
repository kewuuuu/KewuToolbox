param(
  [ValidateSet('Prepare','Complete','Cancel','Runtime','Check')][string]$Action = 'Check',
  [string]$InstallDirectory,
  [string]$StateRoot = (Join-Path $env:LOCALAPPDATA 'KewuToolbox'),
  [string]$AppGuid = 'b058d126-9047-5972-a5e7-b3b2feb53a19',
  [int]$CallerProcessId = 0,
  [string]$InstallerExecutable = ''
)
$ErrorActionPreference = 'Stop'

function Get-KewuFullPath([string]$Value) {
  $full=[IO.Path]::GetFullPath($Value)
  if ($full -eq [IO.Path]::GetPathRoot($full)) { return $full }
  return $full.TrimEnd([IO.Path]::DirectorySeparatorChar, [IO.Path]::AltDirectorySeparatorChar)
}
function Test-KewuParentChain([string]$Directory) {
  $cursor=Get-KewuFullPath $Directory
  while ($cursor) {
    if ([IO.Directory]::Exists($cursor)) {
      $entry=Get-Item -LiteralPath $cursor -Force
      if (($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw "Reparse parent is not a safe migration location: $cursor" }
    }
    $parent=[IO.Directory]::GetParent($cursor)
    if (-not $parent) { break };$cursor=$parent.FullName
  }
}
function Test-KewuInside([string]$Candidate, [string]$Root) {
  $candidatePath = Get-KewuFullPath $Candidate
  $rootPath = Get-KewuFullPath $Root
  return $candidatePath.Equals($rootPath,[StringComparison]::OrdinalIgnoreCase) -or $candidatePath.StartsWith($rootPath + [IO.Path]::DirectorySeparatorChar,[StringComparison]::OrdinalIgnoreCase)
}
function Write-KewuJson([string]$Path, $Value) {
  $parent = Split-Path -Parent $Path
  [IO.Directory]::CreateDirectory($parent) | Out-Null
  $temporary = $Path + '.' + [Guid]::NewGuid().ToString('N') + '.tmp'
  try {
    [IO.File]::WriteAllText($temporary,($Value | ConvertTo-Json -Depth 16),[Text.UTF8Encoding]::new($false))
    if ([IO.File]::Exists($Path)) { [IO.File]::Replace($temporary,$Path,[NullString]::Value) }
    else { [IO.File]::Move($temporary,$Path) }
  } finally { if ([IO.File]::Exists($temporary)) { [IO.File]::Delete($temporary) } }
}
function Read-KewuJson([string]$Path) {
  if (-not [IO.File]::Exists($Path)) { return $null }
  return ([IO.File]::ReadAllText($Path) | ConvertFrom-Json)
}
function Get-KewuLegacyDirectories([string]$Guid) {
  $result = New-Object 'Collections.Generic.List[string]'
  foreach ($hive in @([Microsoft.Win32.RegistryHive]::CurrentUser,[Microsoft.Win32.RegistryHive]::LocalMachine)) {
    foreach ($view in @([Microsoft.Win32.RegistryView]::Registry64,[Microsoft.Win32.RegistryView]::Registry32)) {
      $base = $null; $key = $null; $arp = $null
      try {
        $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive,$view)
        $key = $base.OpenSubKey('Software\' + $Guid)
        $location = if ($key) { [string]$key.GetValue('InstallLocation','') } else { '' }
        if (-not $location) {
          $arp = $base.OpenSubKey('Software\Microsoft\Windows\CurrentVersion\Uninstall\' + $Guid)
          $command = if ($arp) { [string]$arp.GetValue('UninstallString','') } else { '' }
          if ($command -match '^\s*"([^"]+)"') { $location = Split-Path -Parent $matches[1] }
          elseif ($command -match '^\s*(.+?\.exe)(?:\s|$)') { $location = Split-Path -Parent $matches[1] }
        }
        if ($location -and [IO.Directory]::Exists($location)) { $result.Add((Get-KewuFullPath $location)) }
      } finally {
        if ($arp) { $arp.Dispose() }; if ($key) { $key.Dispose() }; if ($base) { $base.Dispose() }
      }
    }
  }
  return @($result | Select-Object -Unique)
}
function Get-KewuProcesses { return @(Get-CimInstance Win32_Process -ErrorAction Stop) }
function Wait-KewuClosed([string[]]$Directories,[int[]]$AllowedIds,[scriptblock]$ProcessQuery,[int]$WaitMilliseconds = 10000) {
  $deadline = [DateTime]::UtcNow.AddMilliseconds($WaitMilliseconds)
  do {
    $busy = @()
    foreach ($candidate in @(& $ProcessQuery)) {
      if ($AllowedIds -contains [int]$candidate.ProcessId) { continue }
      if ($candidate.ExecutablePath) {
        foreach ($directory in $Directories) {
          if (Test-KewuInside $candidate.ExecutablePath $directory) { $busy += $candidate; break }
        }
      } elseif ($candidate.Name -eq 'KewuToolbox.exe') { $busy += $candidate }
    }
    if ($busy.Count -eq 0) { return }
    if ([DateTime]::UtcNow -ge $deadline) { throw 'Please close KewuToolbox before continuing. No process was forcibly terminated.' }
    Start-Sleep -Milliseconds 200
  } while ($true)
}
function Test-KewuTree([string]$Directory) {
  if (-not [IO.Directory]::Exists($Directory)) { return }
  foreach ($entry in @(Get-Item -LiteralPath $Directory) + @(Get-ChildItem -LiteralPath $Directory -Recurse -Force)) {
    if (($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw "Reparse point requires manual recovery; original data was not removed: $($entry.FullName)" }
    if (-not $entry.PSIsContainer -and ($entry.Name -match '(?i)\.(sqlite|db)(-wal|-shm)?$')) {
      $stream = $null
      try { $stream = [IO.File]::Open($entry.FullName,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::None) }
      finally { if ($stream) { $stream.Dispose() } }
    }
  }
}
function Get-KewuFileHash([string]$Path) {
  $algorithm = [Security.Cryptography.SHA256]::Create()
  $stream = $null
  try {
    $stream = [IO.File]::OpenRead($Path)
    return [BitConverter]::ToString($algorithm.ComputeHash($stream)).Replace('-','')
  } finally {
    if ($stream) { $stream.Dispose() }
    $algorithm.Dispose()
  }
}
function Copy-KewuTree([string]$Source,[string]$Destination) {
  Test-KewuTree $Source
  [IO.Directory]::CreateDirectory($Destination) | Out-Null
  foreach ($entry in Get-ChildItem -LiteralPath $Source -Force) {
    $target = Join-Path $Destination $entry.Name
    if (-not (Test-KewuInside $target $Destination)) { throw 'Unsafe backup path' }
    if ($entry.PSIsContainer) { Copy-KewuTree $entry.FullName $target }
    else {
      [IO.File]::Copy($entry.FullName,$target,$false)
      if ((Get-KewuFileHash $entry.FullName) -ne (Get-KewuFileHash $target)) { throw "Backup verification failed: $($entry.FullName)" }
    }
  }
}
function Get-KewuConfiguredDirectory($Configuration,[string]$BaseDirectory) {
  if (-not $Configuration) { return $null }
  $raw = if ($Configuration.PSObject.Properties['dataDirectoryPath'] -and $null -ne $Configuration.dataDirectoryPath) { $Configuration.dataDirectoryPath } else { $Configuration.stateFilePath }
  if ($raw -isnot [string]) { return $null }
  $value=$raw.Trim()
  if (-not $value) { return $null }
  if (-not [IO.Path]::IsPathRooted($value)) { $value = Join-Path $BaseDirectory $value }
  if ([IO.Path]::GetExtension($value) -match '^\.(json|sqlite|sqlite3|db)$') { $value = Split-Path -Parent $value }
  return (Get-KewuFullPath $value)
}
function Set-KewuConfiguredDirectory($Configuration,[string]$Directory) {
  if (-not $Configuration) { $Configuration = [pscustomobject]@{} }
  $Configuration | Add-Member -NotePropertyName dataDirectoryPath -NotePropertyValue $Directory -Force
  if ($Configuration.PSObject.Properties['stateFilePath']) { $Configuration.stateFilePath = $Directory }
  return $Configuration
}
function Save-KewuManifest($Manifest,[string]$Root) {
  Write-KewuJson (Join-Path $Root 'pending-migration.json') $Manifest
  if ($Manifest.backupRoot) { Write-KewuJson (Join-Path $Manifest.backupRoot 'manifest.json') $Manifest }
}
function Publish-KewuDirectory([string]$Backup,[string]$Destination,[string]$AllowedRoot) {
  if (-not (Test-KewuInside $Destination $AllowedRoot)) { throw 'Unsafe restore destination' }
  Test-KewuParentChain $Destination
  if ([IO.Directory]::Exists($Destination)) { throw "Destination already exists; backup retained: $Destination" }
  $stage = $Destination + '.stage-' + [Guid]::NewGuid().ToString('N')
  Copy-KewuTree $Backup $stage
  [IO.Directory]::Move($stage,$Destination)
}
function Invoke-KewuDataProtection {
  param([string]$Mode,[string]$Target,[string]$Root,[string[]]$LegacyDirectories,[int]$CallingProcessId=0,[string]$SetupExecutable='',
    [scriptblock]$ProcessQuery={ Get-KewuProcesses },[int]$WaitMilliseconds=10000)
  $rootPath = Get-KewuFullPath $Root
  $runtimeMode=$Mode -eq 'Runtime'
  $dataPath = Join-Path $rootPath 'data'
  Test-KewuParentChain $dataPath
  $pendingPath = Join-Path $rootPath 'pending-migration.json'
  $markerPath = Join-Path $rootPath 'data-migration-complete.json'
  $targetPath = if ($Target) { Get-KewuFullPath $Target } else { '' }
  $directories = @(@($LegacyDirectories) + @($targetPath) | Where-Object { $_ } | ForEach-Object { Get-KewuFullPath $_ } | Select-Object -Unique)
  Test-KewuParentChain $rootPath
  foreach ($directory in $directories) {
    Test-KewuParentChain $directory
    if ((Test-KewuInside $rootPath $directory) -or (Test-KewuInside $directory $rootPath)) { throw 'The installation directory and retained data root must be separate.' }
    if ($directory -eq [IO.Path]::GetPathRoot($directory).TrimEnd('\','/')) { throw 'A drive root cannot be an installation directory.' }
  }
  [IO.Directory]::CreateDirectory($rootPath) | Out-Null
  $mutex = $null
  try {
    $mutex = [IO.File]::Open((Join-Path $rootPath 'migration.lock'),[IO.FileMode]::OpenOrCreate,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)
    $manifest = Read-KewuJson $pendingPath
    $marker = Read-KewuJson $markerPath
    if ($Mode -eq 'Cancel') {
      if (-not $manifest -or $manifest.status -eq 'complete') { return $manifest }
      $otherSetup = @(& $ProcessQuery | Where-Object { $_.ProcessId -ne $CallingProcessId -and $_.ExecutablePath -and $manifest.installerExecutable -and $_.ExecutablePath.Equals($manifest.installerExecutable,[StringComparison]::OrdinalIgnoreCase) })
      if ($otherSetup.Count -eq 0) {
        foreach ($quarantine in @($manifest.quarantined)) {
          if ([IO.File]::Exists($quarantine.backup) -and -not [IO.File]::Exists($quarantine.original) -and [IO.Directory]::Exists((Join-Path (Split-Path -Parent $quarantine.original) 'resources'))) {
            [IO.File]::Copy($quarantine.backup,$quarantine.original,$false)
          }
        }
        $manifest.status = 'cancelled'; Save-KewuManifest $manifest $rootPath
      }
      return $manifest
    }
    $allowed = @($PID,$CallingProcessId)
    if ($Mode -eq 'Runtime') {
      $processes = @(& $ProcessQuery)
      $ancestor = $CallingProcessId
      for ($index=0;$index -lt 16 -and $ancestor -gt 0;$index++) {
        $allowed += $ancestor
        $parent = $processes | Where-Object { $_.ProcessId -eq $ancestor } | Select-Object -First 1
        if (-not $parent) { break }; $ancestor = [int]$parent.ParentProcessId
      }
      # Electron starts GPU/utility children before BrowserWindow creation.
      # Only descendants of this new browser process are trusted, never all
      # descendants of Explorer/the portable-launcher ancestors.
      $descendants=@($CallingProcessId)
      do {
        $added=$false
        foreach ($candidate in $processes) {
          if ($descendants -contains [int]$candidate.ParentProcessId -and $descendants -notcontains [int]$candidate.ProcessId) {
            $descendants+=[int]$candidate.ProcessId;$added=$true
          }
        }
      } while ($added)
      $allowed+= $descendants
    }
    Wait-KewuClosed $directories $allowed $ProcessQuery $WaitMilliseconds
    if ($Mode -eq 'Check') { return $null }
    if ($Mode -eq 'Runtime' -and $manifest -and $manifest.status -eq 'prepared') {
      $activeSetup = @(& $ProcessQuery | Where-Object { $manifest.installerPids -contains [int]$_.ProcessId })
      if ($activeSetup.Count -gt 0) { throw 'An installer migration is still active. Do not open an empty database.' }
      $Mode = 'Complete'
    }
    if ($Mode -eq 'Prepare' -or $Mode -eq 'Runtime') {
      if ($manifest -and $manifest.status -eq 'prepared' -and $Mode -eq 'Prepare') {
        $manifest.installerPids = @(@($manifest.installerPids) + $CallingProcessId | Select-Object -Unique)
        Save-KewuManifest $manifest $rootPath; return $manifest
      }
      $backupPath = Join-Path (Join-Path $rootPath 'migration-backups') ([DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss') + '-' + [Guid]::NewGuid().ToString('N'))
      [IO.Directory]::CreateDirectory($backupPath) | Out-Null
      $entries = New-Object 'Collections.Generic.List[object]'
      $quarantined = New-Object 'Collections.Generic.List[object]'
      $manifest = [pscustomobject]@{version=1;status='preparing';backupRoot=$backupPath;createdAt=[DateTime]::UtcNow.ToString('o');
        installerExecutable=$SetupExecutable;installerPids=@($CallingProcessId);entries=@();quarantined=@();stableCustom=@();error=''}
      Save-KewuManifest $manifest $rootPath
      try {
        foreach ($directory in $directories) {
          $source = Join-Path $directory 'data'
          $configuration = Read-KewuJson (Join-Path $source 'storage-config.json')
          if (-not $configuration) { $configuration = Read-KewuJson (Join-Path $directory 'storage-config.json') }
          $configured = Get-KewuConfiguredDirectory $configuration $directory
          if (-not [IO.Directory]::Exists($source) -and -not $configuration) { continue }
          $entryPath = Join-Path $backupPath ('source-' + $entries.Count)
          [IO.Directory]::CreateDirectory($entryPath) | Out-Null
          Test-KewuTree $source
          if ($configured -and (Test-KewuInside $configured $directory)) { Test-KewuTree $configured }
          if ($Mode -ne 'Runtime') {
            $executable = Join-Path $directory 'KewuToolbox.exe'
            if ([IO.File]::Exists($executable)) {
              $savedExecutable = Join-Path $entryPath 'KewuToolbox.exe.before-update'
              [IO.File]::Move($executable,$savedExecutable)
              $quarantined.Add([pscustomobject]@{original=$executable;backup=$savedExecutable})
              $manifest.quarantined = $quarantined.ToArray(); Save-KewuManifest $manifest $rootPath
            }
          }
          if ([IO.Directory]::Exists($source)) { Copy-KewuTree $source (Join-Path $entryPath 'data') }
          else { [IO.Directory]::CreateDirectory((Join-Path $entryPath 'data')) | Out-Null }
          if ($configuration -and -not [IO.File]::Exists((Join-Path $entryPath 'data\storage-config.json'))) { Write-KewuJson (Join-Path $entryPath 'data\storage-config.json') $configuration }
          $custom = ''
          if ($configured -and (Test-KewuInside $configured $directory) -and -not (Test-KewuInside $configured $source)) {
            if (-not [IO.Directory]::Exists($configured)) { throw "Configured database is missing: $configured" }
            $custom = Join-Path $entryPath 'custom-state'; Copy-KewuTree $configured $custom
          }
          $known = $marker -and @($marker.sources) -contains $directory
          $entries.Add([pscustomobject]@{sourceDirectory=$directory;sourceData=$source;backupData=(Join-Path $entryPath 'data');configuredDirectory=$configured;customBackup=$custom;alreadyMigrated=[bool]$known;publishedData=''})
          $manifest.entries = $entries.ToArray(); Save-KewuManifest $manifest $rootPath
        }
        # A current stable configuration may have been changed back into the
        # installation tree. Protect that custom database before old uninstall.
        $stableConfiguration = Read-KewuJson (Join-Path $dataPath 'storage-config.json')
        $stableConfigured = Get-KewuConfiguredDirectory $stableConfiguration $targetPath
        foreach ($directory in $directories) {
          if ($stableConfigured -and (Test-KewuInside $stableConfigured $directory)) {
            Test-KewuTree $stableConfigured
            $customBackup = Join-Path $backupPath 'stable-custom-state'; Copy-KewuTree $stableConfigured $customBackup
            $manifest.stableCustom = @([pscustomobject]@{original=$stableConfigured;backup=$customBackup})
            Save-KewuManifest $manifest $rootPath; break
          }
        }
        $unmigrated = @($entries | Where-Object { -not $_.alreadyMigrated })
        if ([IO.Directory]::Exists($dataPath) -and $unmigrated.Count -gt 0) { throw "Existing stable data conflicts with incoming legacy data. Backups retained at $backupPath" }
        $manifest.status='prepared'; Save-KewuManifest $manifest $rootPath
      } catch {
        $manifest.status='failed';$manifest.error=$_.Exception.Message;Save-KewuManifest $manifest $rootPath
        foreach ($quarantine in $quarantined.ToArray()) { if (-not [IO.File]::Exists($quarantine.original) -and [IO.File]::Exists($quarantine.backup)) { [IO.File]::Copy($quarantine.backup,$quarantine.original,$false) } }
        throw
      }
      if ($Mode -eq 'Prepare') { return $manifest }
    }
    if (-not $manifest) { throw 'No verified migration manifest was found.' }
    if ($manifest.status -eq 'complete') { return $manifest }
    if ($manifest.status -ne 'prepared') { throw "Migration is not prepared. Backup retained at $($manifest.backupRoot)" }
    $entries = @($manifest.entries)
    $primary = $entries | Where-Object { -not $_.alreadyMigrated -and $_.sourceDirectory -eq $targetPath } | Select-Object -First 1
    if (-not $primary) { $primary = $entries | Where-Object { -not $_.alreadyMigrated } | Select-Object -First 1 }
    foreach ($entry in $entries) {
      if ($entry.alreadyMigrated) { continue }
      $destination = if ($entry -eq $primary) { $dataPath } else { Join-Path (Join-Path $rootPath 'recovered') ([IO.Path]::GetFileName($manifest.backupRoot) + '-' + [IO.Path]::GetFileName((Split-Path -Parent $entry.backupData))) }
      if (-not $entry.publishedData) {
        Publish-KewuDirectory $entry.backupData $destination $rootPath
        $entry.publishedData=$destination;Save-KewuManifest $manifest $rootPath
      }
      $configurationPath=Join-Path $destination 'storage-config.json'
      $configuration=Read-KewuJson $configurationPath
      if ($entry.customBackup) {
        $customDestination=Join-Path $destination 'custom-state'
        if (-not [IO.Directory]::Exists($customDestination)) { Publish-KewuDirectory $entry.customBackup $customDestination $rootPath }
        $configuration=Set-KewuConfiguredDirectory $configuration $customDestination
      } elseif ($entry.configuredDirectory -and (Test-KewuInside $entry.configuredDirectory $entry.sourceData)) {
        $relative=$entry.configuredDirectory.Substring($entry.sourceData.Length).TrimStart('\','/')
        $configuration=Set-KewuConfiguredDirectory $configuration (Join-Path $destination $relative)
      } elseif (-not $entry.configuredDirectory) {
        $defaultCandidates=@()
        foreach ($legacyDefault in @('state-data','storage')) {
          $candidate=Join-Path $destination $legacyDefault
          $knownFiles=@('kewu-toolbox.sqlite','app-state.json','state-meta.json',
            'profiles.json','sessions.json','window-stats.json','process-timeline.json',
            'input-activity-stats.json','input-activity-timeline.json','current-process-keys.json',
            'process-tags.json','process-tag-assignments.json','process-tag-stats.json','sound-files.json',
            'preferences.json','subjects.json','queue.json','pomodoro-settings.json','stopwatch-records.json',
            'countdown-tasks.json','todos.json','archives.json','power-events.json','plugin-connections.json',
            'current-focused-window.json','window-hidden-to-tray.json','display-mode.json','ui-state.json',
            'runtime-state.json','diagnostic-logs.json')
          if (@($knownFiles | Where-Object { [IO.File]::Exists((Join-Path $candidate $_)) }).Count -gt 0) { $defaultCandidates+=$candidate }
        }
        if ($defaultCandidates.Count -gt 1) { throw "Multiple legacy data directories require explicit recovery: $($manifest.backupRoot)" }
        if ($defaultCandidates.Count -eq 1) { $configuration=Set-KewuConfiguredDirectory $configuration $defaultCandidates[0] }
      }
      if ($configuration) { Write-KewuJson $configurationPath $configuration }
    }
    foreach ($custom in @($manifest.stableCustom)) {
      $destination=Join-Path (Join-Path $rootPath 'recovered') ('custom-' + [IO.Path]::GetFileName($manifest.backupRoot))
      if (-not [IO.Directory]::Exists($destination)) { Publish-KewuDirectory $custom.backup $destination $rootPath }
      $configuration=Read-KewuJson (Join-Path $dataPath 'storage-config.json')
      Write-KewuJson (Join-Path $dataPath 'storage-config.json') (Set-KewuConfiguredDirectory $configuration $destination)
    }
    $sources=@(@($marker.sources) + @($entries | ForEach-Object { $_.sourceDirectory }) | Where-Object { $_ } | Select-Object -Unique)
    Write-KewuJson $markerPath ([pscustomobject]@{version=1;sources=$sources;completedAt=[DateTime]::UtcNow.ToString('o');backupRoot=$manifest.backupRoot})
    if ($targetPath -and [IO.Directory]::Exists($targetPath)) {
      $installedMarker=[pscustomobject]@{version=1;stateRoot=$rootPath;backupRoot=$manifest.backupRoot;ownerSid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value}
      try { Write-KewuJson (Join-Path $targetPath '.kewu-installed.json') $installedMarker }
      catch { if (-not $runtimeMode) { throw } }
    }
    $manifest.status='complete';Save-KewuManifest $manifest $rootPath
    return $manifest
  } finally { if ($mutex) { $mutex.Dispose() } }
}

if ($MyInvocation.InvocationName -ne '.') {
  try {
    $legacy=@(Get-KewuLegacyDirectories $AppGuid)
    Invoke-KewuDataProtection -Mode $Action -Target $InstallDirectory -Root $StateRoot -LegacyDirectories $legacy -CallingProcessId $CallerProcessId -SetupExecutable $InstallerExecutable | Out-Null
    exit 0
  } catch {
    $message=$_.Exception.Message + "`r`nRecovery information: " + (Join-Path $StateRoot 'pending-migration.json')
    [Console]::Error.WriteLine($message)
    try { [IO.Directory]::CreateDirectory($StateRoot) | Out-Null;[IO.File]::WriteAllText((Join-Path $StateRoot 'migration-error.txt'),$message,[Text.UTF8Encoding]::new($false)) } catch { }
    exit 1
  }
}
