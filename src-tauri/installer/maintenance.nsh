!define PANOON_MAINTENANCE_BINARY "${__FILEDIR__}\..\binaries\panoon-maintenance.exe"
!define MUI_CUSTOMFUNCTION_GUIINIT PanoonPrepareExistingInstallation

Var PanoonMaintenanceActive
Var PanoonMaintenanceDirectory

!macro PANOON_PREPARE_MAINTENANCE
  InitPluginsDir
  File /oname=$PLUGINSDIR\panoon-maintenance.exe "${PANOON_MAINTENANCE_BINARY}"
  nsExec::ExecToLog '"$PLUGINSDIR\panoon-maintenance.exe" --install-dir "$INSTDIR" prepare'
  Pop $0
  ${If} $0 != 0
    Abort "PanoOn could not stop the processes using the installation directory."
  ${EndIf}
  StrCpy $PanoonMaintenanceActive 1
  StrCpy $PanoonMaintenanceDirectory $INSTDIR
!macroend

!macro PANOON_FINISH_MAINTENANCE
  ${If} $PanoonMaintenanceActive == 1
    nsExec::ExecToLog '"$PLUGINSDIR\panoon-maintenance.exe" --install-dir "$PanoonMaintenanceDirectory" finish'
    Pop $0
    ${If} $0 != 0
      Abort "PanoOn could not restore permission to start after installation maintenance."
    ${EndIf}
    StrCpy $PanoonMaintenanceActive 0
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro PANOON_FINISH_MAINTENANCE
  !insertmacro PANOON_PREPARE_MAINTENANCE
!macroend

!macro NSIS_HOOK_POSTINSTALL
  !insertmacro PANOON_FINISH_MAINTENANCE
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro PANOON_PREPARE_MAINTENANCE
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  !insertmacro PANOON_FINISH_MAINTENANCE
  RMDir "$INSTDIR"
!macroend

Function PanoonPrepareExistingInstallation
  IfFileExists "$INSTDIR\panoon.exe" 0 done
  !insertmacro PANOON_PREPARE_MAINTENANCE
  done:
FunctionEnd

Function .onGUIEnd
  !insertmacro PANOON_FINISH_MAINTENANCE
FunctionEnd

Function un.onGUIEnd
  !insertmacro PANOON_FINISH_MAINTENANCE
FunctionEnd

Function .onInstFailed
  !insertmacro PANOON_FINISH_MAINTENANCE
FunctionEnd

Function un.onUninstFailed
  !insertmacro PANOON_FINISH_MAINTENANCE
FunctionEnd
