!include LogicLib.nsh

Var KewuInstallerPid
Var KewuDataExitCode

!macro KewuRunDataProtection ACTION
  InitPluginsDir
  File /oname=$PLUGINSDIR\kewu-install-data.ps1 "${PROJECT_DIR}\build\nsis\kewu-install-data.ps1"
  System::Call 'kernel32::GetCurrentProcessId() i.r0'
  StrCpy $KewuInstallerPid $0
  nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\kewu-install-data.ps1" -Action "${ACTION}" -InstallDirectory "$INSTDIR" -StateRoot "$LOCALAPPDATA\KewuToolbox" -AppGuid "${APP_GUID}" -CallerProcessId "$KewuInstallerPid" -InstallerExecutable "$EXEPATH"'
  Pop $KewuDataExitCode
!macroend

!macro KewuRequireDataSuccess
  ${If} $KewuDataExitCode != 0
    MessageBox MB_OK|MB_ICONSTOP "KewuToolbox data protection could not complete. No running application was forcibly closed. Installation has stopped.$\r$\n$\r$\nOriginal files and verified backups are retained. Details:$\r$\n$LOCALAPPDATA\KewuToolbox\migration-error.txt$\r$\n$LOCALAPPDATA\KewuToolbox\pending-migration.json"
    Abort
  ${EndIf}
!macroend

!macro customInit
  ; This runs for GUI, silent and UAC-inner initialization. Legacy locations
  ; come from both registry hives/views, not the not-yet-final directory page.
  !insertmacro KewuRunDataProtection Prepare
  !insertmacro KewuRequireDataSuccess
!macroend

!macro customCheckAppRunning
  ; Replace builder's force-kill policy. The old uninstaller will only be
  ; reached after customInit verified and backed up its registered directories.
  !insertmacro KewuRunDataProtection Check
  !insertmacro KewuRequireDataSuccess
!macroend

!macro customInstall
  !insertmacro KewuRunDataProtection Complete
  !insertmacro KewuRequireDataSuccess
!macroend

!macro customRemoveFiles
  ; Keep the entire directory: it can contain arbitrary user-selected databases
  ; and files. Registry entries/shortcuts are removed by the standard template.
  ; Runtime data and migration backups live outside this directory as well.
  Delete "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
  Delete "$INSTDIR\${UNINSTALL_FILENAME}"
  DetailPrint "Application binaries removed; user files and remaining directory retained for data safety."
!macroend

!ifndef BUILD_UNINSTALLER
Function .onGUIEnd
  !insertmacro KewuRunDataProtection Cancel
FunctionEnd
!endif
