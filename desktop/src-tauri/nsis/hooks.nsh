; Windows NSIS hooks for Alibai Desktop.
;
; On final user uninstall ($UpdateMode <> 1), first run Tauri's built-in
; CheckIfAppIsRunning check so that canceling the close-app prompt or failing to
; stop a running app aborts cleanly BEFORE any CLI shim, receipt, or PATH entry
; is touched. Once the app is confirmed closed (and before Section Uninstall
; deletes $INSTDIR\${MAINBINARYNAME}.exe), invoke the installed desktop binary
; in headless cleanup mode to reuse Rust's exact app-owned CLI & HKCU PATH
; ownership cleanup logic.
;
; - Runs independently of $DeleteAppDataCheckboxState so keeping application data
;   never leaves behind a broken alibai.cmd shim or stale user PATH entry.
; - Skipped when $UpdateMode = 1 (tauri-plugin-updater /UPDATE flow). Same-version
;   reinstall and "do not uninstall" upgrade do not execute Section Uninstall.
; - Because CheckIfAppIsRunning closes the app and ExecWait finishes before
;   returning, Section Uninstall's subsequent CheckIfAppIsRunning sees no running
;   process and does not double-prompt.
!macro NSIS_HOOK_PREUNINSTALL
  ${If} $UpdateMode <> 1
    ${If} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
      !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
      DetailPrint "Cleaning up app-managed Alibai CLI command..."
      ClearErrors
      ExecWait '"$INSTDIR\${MAINBINARYNAME}.exe" --uninstall-cli-cleanup' $0
      ClearErrors
    ${EndIf}
  ${EndIf}
!macroend
