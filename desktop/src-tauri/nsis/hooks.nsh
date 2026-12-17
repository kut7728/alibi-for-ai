; Windows NSIS hooks for Alibai Desktop.
;
; On final user uninstall ($UpdateMode <> 1), invoke the installed desktop binary
; in headless cleanup mode before Section Uninstall removes it, reusing Rust's
; exact app-owned CLI shim and HKCU PATH ownership cleanup logic.
;
; - Runs independently of $DeleteAppDataCheckboxState so keeping application data
;   never leaves behind a broken alibai.cmd shim or stale user PATH entry.
; - Skipped when $UpdateMode = 1 (tauri-plugin-updater /UPDATE flow). Same-version
;   reinstall and "do not uninstall" upgrade do not execute Section Uninstall.
!macro NSIS_HOOK_PREUNINSTALL
  ${If} $UpdateMode <> 1
    ${If} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
      DetailPrint "Cleaning up app-managed Alibai CLI command..."
      ClearErrors
      ExecWait '"$INSTDIR\${MAINBINARYNAME}.exe" --uninstall-cli-cleanup' $0
      ClearErrors
    ${EndIf}
  ${EndIf}
!macroend
