; NSIS installer/uninstaller hooks for PrivateVoice.
; Gives users control over what data to keep during uninstall.
;
; Data lives in two places (<id> = com.privatevoice.desktop):
;   %APPDATA%\<id>\library\         User-saved voices and metadata (irreplaceable)
;   %APPDATA%\<id>\python_env\      Runtime, venv, models, caches of installs
;                                    set up before 1.0.5 (kept in place)
;   %LOCALAPPDATA%\<id>\python_env\ Runtime, venv, models, caches of installs
;                                    set up with 1.0.5 or later
;   %LOCALAPPDATA%\<id>\             also the WebView profile/cache
; (see src-tauri/src/env_manager/paths.rs). Every rule below covers both
; python_env locations.
;
; Upgrades: when an older PrivateVoice is installed, Tauri's installer runs the
; OLD uninstaller first ("Uninstall before installing"), passing `_?=<install
; dir>` and, only for updater-driven updates, `/UPDATE`. That run must never
; ask about, or delete, the library or the models. See _PV_DETECT_UPGRADE.
; (Uninstallers shipped with 1.0.4 and earlier do not have this check; users
; upgrading from them should answer "Yes" to keep the library and "No" to
; removing models, or pick "Do not uninstall" on the installer's first page.)
;
; Tauri's own "Delete the application data" checkbox: Tauri's uninstall
; section deletes %APPDATA%\<id> and %LOCALAPPDATA%\<id> when it is ticked,
; after PREUNINSTALL and before POSTUNINSTALL. Our prompts ask the specific
; questions after it, so an answer that keeps data wins: PREUNINSTALL clears
; the checkbox state whenever something is to be kept, and POSTUNINSTALL does
; the registry cleanup that Tauri skips because of that.

; ---------------------------------------------------------------------------
; Finish page: add a GitHub link below the "Run" and "Desktop shortcut"
; checkboxes.  Defined at top level (outside macros) so the !define is
; processed before Tauri's !insertmacro MUI_PAGE_FINISH.
; ---------------------------------------------------------------------------
!define MUI_FINISHPAGE_LINK "Visit PrivateVoice on GitHub"
!define MUI_FINISHPAGE_LINK_LOCATION "https://github.com/jmoore2333/PrivateVoice"
!define MUI_FINISHPAGE_LINK_COLOR "4078c0"

; What the user chose in PREUNINSTALL, acted on in POSTUNINSTALL:
;   0 = keep everything (also: upgrade, or silent uninstall)
;   1 = remove the runtime and models (both python_env folders) and the
;       WebView cache; keep the library
;   2 = remove everything, including the voice library
Var PVRemoveMode
; 1 when the user ticked Tauri's "Delete the application data" checkbox but
; chose to keep something, so Tauri's own deletion was suppressed.
Var PVAppDataBox

; Sets PVRemoveMode to 0 and jumps to `skip_label` when this uninstaller is
; running as part of an upgrade rather than a real uninstall.
;
; - $UpdateMode = 1: Tauri passed /UPDATE (updater-driven update).
; - $EXEDIR == $INSTDIR: the installer ran us in place with `_?=<dir>`.
;   A user-started uninstall (Apps & features, Start menu, uninstall.exe)
;   never runs in place: NSIS first copies the uninstaller to %TEMP% and
;   re-runs it from there, so $EXEDIR is the temp folder.
;
; An upgrade also never lets Tauri's checkbox delete anything (the confirm
; page is skipped there anyway; this is a guard).
!macro _PV_DETECT_UPGRADE skip_label
  StrCpy $PVRemoveMode 0
  StrCpy $PVAppDataBox 0
  ${If} $UpdateMode = 1
    StrCpy $DeleteAppDataCheckboxState 0
    Goto ${skip_label}
  ${EndIf}
  ${If} $EXEDIR == $INSTDIR
    StrCpy $DeleteAppDataCheckboxState 0
    Goto ${skip_label}
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro _PV_DETECT_UPGRADE _pv_pre_done

  ; --- Prompt 1: Voice library (irreplaceable user content) ----------------
  ; Silent uninstall (/S) keeps the library.
  MessageBox MB_YESNO|MB_ICONQUESTION \
    "Do you want to keep your saved voice library?$\n$\n\
     This includes any voices you have generated and saved.$\n\
     These files cannot be recovered after deletion." \
    /SD IDYES IDYES _pv_keep_library

  ; User chose "No": remove everything after the app has been closed.
  StrCpy $PVRemoveMode 2
  Goto _pv_pre_done

_pv_keep_library:
  ; Keeping the library overrides Tauri's "Delete the application data"
  ; checkbox, which would otherwise delete it (and the models) wholesale.
  StrCpy $PVAppDataBox $DeleteAppDataCheckboxState
  StrCpy $DeleteAppDataCheckboxState 0

  ; --- Prompt 2: Models and runtime (re-downloadable) ----------------------
  ; Default button and silent answer are both "No": pressing Enter keeps the
  ; models, which can take many gigabytes and a long time to download again.
  MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 \
    "Also remove the downloaded AI models and the Python runtime?$\n$\n\
     They often take 10 GB or more of disk space, and would be downloaded$\n\
     again (several gigabytes) if you install PrivateVoice later.$\n$\n\
     If you are upgrading or reinstalling PrivateVoice, choose No." \
    /SD IDNO IDNO _pv_pre_done

  StrCpy $PVRemoveMode 1

_pv_pre_done:
!macroend

; Runs after Tauri's CheckIfAppIsRunning has closed PrivateVoice.exe, so the
; app is no longer writing to these folders.
!macro NSIS_HOOK_POSTUNINSTALL
  ; Both data folders are per-user.
  SetShellVarContext current

  ${If} $PVAppDataBox = 1
    ; Tauri's checkbox cleanup was suppressed to keep data; still remove the
    ; registry entries it would have removed (install location, language).
    DeleteRegKey SHCTX "${MANUPRODUCTKEY}"
    DeleteRegKey /ifempty SHCTX "${MANUKEY}"
    DeleteRegValue HKCU "${MANUPRODUCTKEY}" "Installer Language"
    DeleteRegKey /ifempty HKCU "${MANUPRODUCTKEY}"
    DeleteRegKey /ifempty HKCU "${MANUKEY}"
  ${EndIf}

  ${If} $PVRemoveMode <> 0
    ; The speech engine or a setup step may still be running from a
    ; python_env folder (for example after a crash of 1.0.4, which did not
    ; tie it to the app). Stop anything whose executable lives under either
    ; data folder, so its files are not locked during deletion. WebView2
    ; processes run from Program Files and are not matched.
    nsExec::Exec `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$$dirs = @((Join-Path $$env:APPDATA 'com.privatevoice.desktop\'), (Join-Path $$env:LOCALAPPDATA 'com.privatevoice.desktop\')); Get-Process -ErrorAction SilentlyContinue | Where-Object { $$p = $$_.Path; $$p -and @($$dirs | Where-Object { $$p.StartsWith($$_, [System.StringComparison]::OrdinalIgnoreCase) }).Count -gt 0 } | Stop-Process -Force -ErrorAction SilentlyContinue"`
    Pop $0
  ${EndIf}

  ${If} $PVRemoveMode = 2
    RMDir /r "$APPDATA\com.privatevoice.desktop"
    RMDir /r "$LOCALAPPDATA\com.privatevoice.desktop"
  ${ElseIf} $PVRemoveMode = 1
    ; Delete the runtime and models in both locations, but keep library\.
    RMDir /r "$APPDATA\com.privatevoice.desktop\python_env"
    RMDir /r "$LOCALAPPDATA\com.privatevoice.desktop\python_env"
    ; The rest of the local folder is the WebView cache (not user data).
    RMDir /r "$LOCALAPPDATA\com.privatevoice.desktop"
  ${EndIf}

  ; Remove empty parent directories left behind. RMDir (without /r) only
  ; removes a directory if it is already empty, so this never deletes a
  ; remaining library/ or python_env/.
  RMDir "$APPDATA\com.privatevoice.desktop"
  RMDir "$LOCALAPPDATA\com.privatevoice.desktop"
!macroend
