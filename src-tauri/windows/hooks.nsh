; NSIS installer/uninstaller hooks for PrivateVoice.
; Gives users control over what data to keep during uninstall.
;
; Directory layout under %APPDATA%\com.privatevoice.desktop\:
;   python_env\          Runtime, venv, models, caches (re-downloadable)
;   library\             User-saved voices and metadata (irreplaceable)
;
; %LOCALAPPDATA%\com.privatevoice.desktop\ holds the WebView profile/cache.
;
; Upgrades: when an older PrivateVoice is installed, Tauri's installer runs the
; OLD uninstaller first ("Uninstall before installing"), passing `_?=<install
; dir>` and, only for updater-driven updates, `/UPDATE`. That run must never
; ask about, or delete, the library or the models. See _PV_DETECT_UPGRADE.
; (Uninstallers shipped with 1.0.4 and earlier do not have this check; users
; upgrading from them should answer "Yes" to keep the library and "No" to
; removing models, or pick "Do not uninstall" on the installer's first page.)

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
;   1 = remove the runtime and models (python_env) and the WebView cache
;   2 = remove everything, including the voice library
Var PVRemoveMode

; Sets PVRemoveMode to 0 and jumps to `skip_label` when this uninstaller is
; running as part of an upgrade rather than a real uninstall.
;
; - $UpdateMode = 1: Tauri passed /UPDATE (updater-driven update).
; - $EXEDIR == $INSTDIR: the installer ran us in place with `_?=<dir>`.
;   A user-started uninstall (Apps & features, Start menu, uninstall.exe)
;   never runs in place: NSIS first copies the uninstaller to %TEMP% and
;   re-runs it from there, so $EXEDIR is the temp folder.
!macro _PV_DETECT_UPGRADE skip_label
  StrCpy $PVRemoveMode 0
  ${If} $UpdateMode = 1
    Goto ${skip_label}
  ${EndIf}
  ${If} $EXEDIR == $INSTDIR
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
  ${If} $PVRemoveMode <> 0
    ; The speech engine or a setup step may still be running from python_env
    ; (for example after a crash of 1.0.4, which did not tie it to the app).
    ; Stop anything whose executable lives under our app data folder, so its
    ; files are not locked during deletion.
    nsExec::Exec `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$$d = Join-Path $$env:APPDATA 'com.privatevoice.desktop\'; Get-Process -ErrorAction SilentlyContinue | Where-Object { $$_.Path -and $$_.Path.StartsWith($$d, [System.StringComparison]::OrdinalIgnoreCase) } | Stop-Process -Force -ErrorAction SilentlyContinue"`
    Pop $0
  ${EndIf}

  ${If} $PVRemoveMode = 2
    RMDir /r "$APPDATA\com.privatevoice.desktop"
    RMDir /r "$LOCALAPPDATA\com.privatevoice.desktop"
  ${ElseIf} $PVRemoveMode = 1
    ; Delete runtime/models but preserve library/
    RMDir /r "$APPDATA\com.privatevoice.desktop\python_env"
    ; Clean up WebView cache (not user data)
    RMDir /r "$LOCALAPPDATA\com.privatevoice.desktop"
  ${EndIf}

  ; Remove empty parent directories left behind. RMDir (without /r) only
  ; removes a directory if it is already empty, so this never deletes a
  ; remaining library/.
  RMDir "$APPDATA\com.privatevoice.desktop"
  RMDir "$LOCALAPPDATA\com.privatevoice.desktop"
!macroend
