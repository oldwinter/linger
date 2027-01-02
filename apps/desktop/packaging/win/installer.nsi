; Per-user installer for Linger on Windows. package.py passes VERSION,
; NUMERIC_VERSION (VERSION without a prerelease suffix, for the X.X.X.X field),
; STAGE (the app folder) and OUTPUT. No administrator rights are needed. There is
; no folder page: the uninstaller removes all of the folder. An install goes where
; the last one went, else to the default folder, unless /D= names another.
Unicode true
!include "MUI2.nsh"
!include "FileFunc.nsh"

Name "LingerX"
Caption "$(SETUP_CAPTION)"
BrandingText "LingerX ${VERSION}"
OutFile "${OUTPUT}"
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\LingerX"
!define APP_DIR_NAME "app-${VERSION}"
!define CURRENT_POINTER "$INSTDIR\current.json"
InstallDir "$LOCALAPPDATA\Programs\LingerX"
InstallDirRegKey HKCU "${UNINSTALL_KEY}" "InstallLocation"
!define APP_ID "dev.oldwinter.lingerx.desktop"
!define RUN_KEY "Software\Microsoft\Windows\CurrentVersion\Run"
RequestExecutionLevel user
; The application tree is pre-compressed with multi-threaded solid Zstandard
; (--long=27) by package.py into payload.tar.zst and embedded verbatim via
; `SetCompress off` (which requires non-solid NSIS compression). NSIS compresses
; only the bootstrapper, bundled node.exe (which carries native libzstd to
; unpack payload.tar.zst with SHA-256 verification), and helper scripts.
SetCompressor lzma
SetDatablockOptimize on

VIProductVersion "${NUMERIC_VERSION}.0"
VIAddVersionKey "ProductName" "LingerX"
VIAddVersionKey "FileDescription" "LingerX Setup"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "CompanyName" "LingerX"
VIAddVersionKey "LegalCopyright" "Based on Linger · © 2026 SIMPLEX AI TECHNOLOGIES PTE. LTD."

!define MUI_ICON "${STAGE}\resources\linger.ico"
!define MUI_UNICON "${STAGE}\resources\linger.ico"
!define MUI_WELCOMEFINISHPAGE_BITMAP "linger-nsis-sidebar-164x314.bmp"
!define MUI_WELCOMEFINISHPAGE_BITMAP_STRETCH "AspectFitHeight"
!define MUI_HEADERIMAGE
!define MUI_HEADERIMAGE_RIGHT
!define MUI_HEADERIMAGE_BITMAP "linger-nsis-header-150x57.bmp"
!define MUI_HEADERIMAGE_BITMAP_STRETCH "AspectFitHeight"
; The app's self-update runs this setup with /update /relaunch after it quit
; (updater.ts): the progress page alone, which closes when done (the finish
; page's MUI sets SetAutoClose true), then LingerX starts. Unlike /S, the
; questions below stay visible. /S still installs without any window.
Var Updating
Var Relaunch
; Set when an update's fast-path wait expires or the user clicks Retry: forces
; the full --stop even during /update.
Var ForceFullStop
; Set once the install starts replacing files: the earlier app can no longer
; start after a failure.
Var Replacing
; Detected in .onInit from existing binaries and Uninstall DisplayVersion:
; "fresh", "upgrade", or "reinstall".
Var InstallMode
Var InstalledVersion

!define MUI_WELCOMEPAGE_TITLE ""
!define MUI_WELCOMEPAGE_TEXT ""
!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipWhenUpdating
!define MUI_PAGE_CUSTOMFUNCTION_SHOW ShowWelcome
!insertmacro MUI_PAGE_WELCOME
!define MUI_PAGE_CUSTOMFUNCTION_SHOW ShowProgress
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_TITLE ""
!define MUI_FINISHPAGE_TEXT "$(FINISH_TEXT)"
!define MUI_FINISHPAGE_RUN "$INSTDIR\LingerX.exe"
!define MUI_FINISHPAGE_RUN_TEXT "$(FINISH_RUN_TEXT)"
!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipWhenUpdating
!define MUI_PAGE_CUSTOMFUNCTION_SHOW ShowFinish
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "SimpChinese"

LangString SETUP_CAPTION ${LANG_ENGLISH} "LingerX ${VERSION} Setup"
LangString WELCOME_TITLE_FRESH ${LANG_ENGLISH} "Install LingerX ${VERSION}"
LangString WELCOME_TEXT_FRESH ${LANG_ENGLISH} "LingerX will be installed for your user account. No administrator rights required.$\r$\n$\r$\nInstall location:$\r$\n$INSTDIR$\r$\n$\r$\nClick Install to continue, or Cancel to exit."
LangString WELCOME_BTN_FRESH ${LANG_ENGLISH} "&Install"
LangString WELCOME_TITLE_UPGRADE ${LANG_ENGLISH} "Update LingerX to ${VERSION}"
LangString WELCOME_TEXT_UPGRADE ${LANG_ENGLISH} "LingerX $InstalledVersion is already installed. Continuing will close the running app and update it while keeping all local chats, files, and settings.$\r$\n$\r$\nInstall location:$\r$\n$INSTDIR$\r$\n$\r$\nClick Update to continue, or Cancel to exit."
LangString WELCOME_TEXT_UPGRADE_UNKNOWN ${LANG_ENGLISH} "An existing installation of LingerX was detected. Continuing will close the running app and update it while keeping all local chats, files, and settings.$\r$\n$\r$\nInstall location:$\r$\n$INSTDIR$\r$\n$\r$\nClick Update to continue, or Cancel to exit."
LangString WELCOME_BTN_UPGRADE ${LANG_ENGLISH} "&Update"
LangString WELCOME_TITLE_REINSTALL ${LANG_ENGLISH} "Reinstall LingerX ${VERSION}"
LangString WELCOME_TEXT_REINSTALL ${LANG_ENGLISH} "LingerX ${VERSION} is already installed. Continuing will close the running app and reinstall program files while keeping all local chats, files, and settings.$\r$\n$\r$\nInstall location:$\r$\n$INSTDIR$\r$\n$\r$\nClick Reinstall to continue, or Cancel to exit."
LangString WELCOME_BTN_REINSTALL ${LANG_ENGLISH} "&Reinstall"
LangString PROGRESS_TITLE_FRESH ${LANG_ENGLISH} "Installing LingerX"
LangString PROGRESS_SUB_FRESH ${LANG_ENGLISH} "Please wait while LingerX ${VERSION} is being installed..."
LangString PROGRESS_TITLE_UPDATING ${LANG_ENGLISH} "Updating LingerX"
LangString PROGRESS_SUB_UPDATING ${LANG_ENGLISH} "Updating LingerX to ${VERSION}..."
LangString PROGRESS_SUB_UPGRADING ${LANG_ENGLISH} "Please wait while LingerX updates to ${VERSION}..."
LangString PROGRESS_TITLE_REINSTALL ${LANG_ENGLISH} "Reinstalling LingerX"
LangString PROGRESS_SUB_REINSTALL ${LANG_ENGLISH} "Please wait while LingerX ${VERSION} is being reinstalled..."
LangString FINISH_TITLE_FRESH ${LANG_ENGLISH} "LingerX ${VERSION} is installed"
LangString FINISH_TITLE_UPGRADE ${LANG_ENGLISH} "LingerX updated to ${VERSION}"
LangString FINISH_TITLE_REINSTALL ${LANG_ENGLISH} "LingerX ${VERSION} is reinstalled"
LangString FINISH_TEXT ${LANG_ENGLISH} "LingerX is ready on your computer. Click Finish to close Setup."
LangString FINISH_RUN_TEXT ${LANG_ENGLISH} "Launch LingerX"
!include "win-installer-zh-CN.nsh"

Function .onInit
  ${GetParameters} $0
  ClearErrors
  ${GetOptions} $0 "/update" $1
  IfErrors +2
  StrCpy $Updating 1
  ClearErrors
  ${GetOptions} $0 "/relaunch" $1
  IfErrors +2
  StrCpy $Relaunch 1

  StrCpy $InstallMode "fresh"
  StrCpy $InstalledVersion ""
  IfFileExists "$INSTDIR\LingerX.exe" detect_current
  Goto init_done

  detect_current:
  ClearErrors
  ReadRegStr $0 HKCU "${UNINSTALL_KEY}" "InstallLocation"
  IfErrors mark_upgrade_unknown
  StrCmp $0 "$INSTDIR" 0 mark_upgrade_unknown
  ClearErrors
  ReadRegStr $InstalledVersion HKCU "${UNINSTALL_KEY}" "DisplayVersion"
  IfErrors mark_upgrade_unknown
  StrCmp $InstalledVersion "" mark_upgrade_unknown
  StrCmp $InstalledVersion "${VERSION}" mark_reinstall
  StrCpy $InstallMode "upgrade"
  Goto init_done

  mark_reinstall:
  StrCpy $InstallMode "reinstall"
  Goto init_done

  mark_upgrade_unknown:
  StrCpy $InstalledVersion ""
  StrCpy $InstallMode "upgrade"

  init_done:
FunctionEnd

Function ShowWelcome
  GetDlgItem $0 $HWNDPARENT 1
  StrCmp $InstallMode "reinstall" mode_reinstall
  StrCmp $InstallMode "upgrade" mode_upgrade

  SendMessage $mui.WelcomePage.Title ${WM_SETTEXT} 0 "STR:$(WELCOME_TITLE_FRESH)"
  SendMessage $mui.WelcomePage.Text ${WM_SETTEXT} 0 "STR:$(WELCOME_TEXT_FRESH)"
  SendMessage $0 ${WM_SETTEXT} 0 "STR:$(WELCOME_BTN_FRESH)"
  Goto done

  mode_upgrade:
  SendMessage $mui.WelcomePage.Title ${WM_SETTEXT} 0 "STR:$(WELCOME_TITLE_UPGRADE)"
  SendMessage $0 ${WM_SETTEXT} 0 "STR:$(WELCOME_BTN_UPGRADE)"
  StrCmp $InstalledVersion "" upgrade_unknown
  SendMessage $mui.WelcomePage.Text ${WM_SETTEXT} 0 "STR:$(WELCOME_TEXT_UPGRADE)"
  Goto done

  upgrade_unknown:
  SendMessage $mui.WelcomePage.Text ${WM_SETTEXT} 0 "STR:$(WELCOME_TEXT_UPGRADE_UNKNOWN)"
  Goto done

  mode_reinstall:
  SendMessage $mui.WelcomePage.Title ${WM_SETTEXT} 0 "STR:$(WELCOME_TITLE_REINSTALL)"
  SendMessage $mui.WelcomePage.Text ${WM_SETTEXT} 0 "STR:$(WELCOME_TEXT_REINSTALL)"
  SendMessage $0 ${WM_SETTEXT} 0 "STR:$(WELCOME_BTN_REINSTALL)"

  done:
FunctionEnd

Function ShowProgress
  StrCmp $Updating 1 0 check_mode
  !insertmacro MUI_HEADER_TEXT "$(PROGRESS_TITLE_UPDATING)" "$(PROGRESS_SUB_UPDATING)"
  Goto done

  check_mode:
  StrCmp $InstallMode "reinstall" mode_reinstall
  StrCmp $InstallMode "upgrade" mode_upgrade
  !insertmacro MUI_HEADER_TEXT "$(PROGRESS_TITLE_FRESH)" "$(PROGRESS_SUB_FRESH)"
  Goto done

  mode_upgrade:
  !insertmacro MUI_HEADER_TEXT "$(PROGRESS_TITLE_UPDATING)" "$(PROGRESS_SUB_UPGRADING)"
  Goto done

  mode_reinstall:
  !insertmacro MUI_HEADER_TEXT "$(PROGRESS_TITLE_REINSTALL)" "$(PROGRESS_SUB_REINSTALL)"

  done:
FunctionEnd

Function ShowFinish
  StrCmp $InstallMode "reinstall" mode_reinstall
  StrCmp $InstallMode "upgrade" mode_upgrade
  SendMessage $mui.FinishPage.Title ${WM_SETTEXT} 0 "STR:$(FINISH_TITLE_FRESH)"
  Goto done

  mode_upgrade:
  SendMessage $mui.FinishPage.Title ${WM_SETTEXT} 0 "STR:$(FINISH_TITLE_UPGRADE)"
  Goto done

  mode_reinstall:
  SendMessage $mui.FinishPage.Title ${WM_SETTEXT} 0 "STR:$(FINISH_TITLE_REINSTALL)"
  done:
FunctionEnd

Function SkipWhenUpdating
  StrCmp $Updating 1 0 +2
  Abort
FunctionEnd

!include "versioned-layout.nsh"

!macro CLOSE_LINGER UN
Function ${UN}CloseLinger
  retry:
  ClearErrors
  Call ${UN}ProbeAppLocks
  Pop $3
  StrCmp $3 "1" locked
  ClearErrors
  IfFileExists "$INSTDIR\LingerX.exe" 0 done
!if "${UN}" == ""
  ; Probe outer LingerX.exe non-destructively during install/upgrade so the
  ; prior binary stays intact for rollback until the new payload is extracted.
  FileOpen $3 "$INSTDIR\LingerX.exe" a
  IfErrors locked
  FileClose $3
  Goto done
!else
  Delete "$INSTDIR\LingerX.exe"
  IfErrors 0 done
!endif
  locked:
  MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "LingerX is running. Quit it from its icon in the notification area, then select Retry." IDRETRY again
  Abort
  again:
!if "${UN}" == ""
  StrCpy $ForceFullStop 1
!endif
  Call ${UN}StopLinger
  Goto retry
  done:
FunctionEnd
!macroend
!insertmacro CLOSE_LINGER ""
!insertmacro CLOSE_LINGER "un."

; Uninstalling, and manual installs over an earlier release, stop what LingerX
; runs so nothing keeps running or holds a file: a running LingerX quits
; (index.ts), then an installer script, run by the app's own Node, stops the
; installation manager and the services of the local installation (TeamHub,
; web, node-services, LiveKit, PostgreSQL). Self-updates (/update) skip that
; initial --stop after --quit so warm external-Node services stay up for the
; new version's in-place resume; if LingerX.exe is still locked after waiting
; (such as upgrading from an earlier release whose services ran on LingerX.exe),
; StopLinger falls back once to --stop before CloseLinger prompts, and Retry
; always forces --stop. The script ends on its own after a time limit. An
; install goes on whatever it reports, and LingerX starts the services again.
; An uninstall that cannot stop them asks to retry; cancelled (or silent), it
; fails with exit code 1 and removes nothing, so it can be run again. Data
; stays either way.
!define INSTALLER_SCRIPT "$INSTDIR\resources\app\dist\installer\installer.js"
!define STOP_MARKER "$INSTDIR\resources\stops-services"
; $R0 is the installer script that stops the services.
!macro STOP_LINGER UN
Function ${UN}StopLinger
!if "${UN}" == ""
  StrCpy $2 0
!endif
  IfFileExists "$INSTDIR\LingerX.exe" 0 done
  IfFileExists "${STOP_MARKER}" 0 stop
  ; Without a running LingerX this exits at once. `--keep-services` keeps
  ; `/update` services warm and avoids racing setup/uninstaller `--stop`;
  ; earlier releases without `--keep-services` still match `--quit`.
  ExecWait '"$INSTDIR\LingerX.exe" --quit --keep-services'
!if "${UN}" == ""
  StrCmp $Updating 1 0 stop
  StrCmp $ForceFullStop 1 stop 0
  StrCpy $2 1
  DetailPrint "Waiting for LingerX to close before updating..."
  Goto wait_start
!endif
  stop:
  IfFileExists "$R0" 0 stopped
  DetailPrint "Stopping LingerX on this computer..."
  System::Call 'Kernel32::SetEnvironmentVariable(t "ELECTRON_RUN_AS_NODE", t "1")'
  nsExec::ExecToLog '"$INSTDIR\LingerX.exe" "$R0" --instance desktop --stop'
  Pop $0
  System::Call 'Kernel32::SetEnvironmentVariable(t "ELECTRON_RUN_AS_NODE", n)'
  StrCmp $0 "0" stopped
  DetailPrint "Some of LingerX's services may still be running."
!if "${UN}" == "un."
  MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "LingerX couldn't stop all of its services. Close LingerX and try again." /SD IDCANCEL IDRETRY stop
  SetErrorLevel 1
  Abort
!endif
  stopped:
  ; Only a release that was asked to quit is waited for; a running earlier
  ; one never exits on its own and CloseLinger asks at once.
  IfFileExists "${STOP_MARKER}" 0 done
!if "${UN}" == ""
  wait_start:
!endif
  ; The app takes a moment to quit; CloseLinger asks after that. Probe bundled
  ; helpers non-destructively first so Linger.exe and helpers stay intact if
  ; fallback --stop runs or the user cancels.
  StrCpy $1 0
  wait:
  ClearErrors
  Call ${UN}ProbeAppLocks
  Pop $3
  StrCmp $3 "1" wait_locked
  ClearErrors
!if "${UN}" == ""
  IfFileExists "$INSTDIR\LingerX.exe" 0 done
  FileOpen $3 "$INSTDIR\LingerX.exe" a
  IfErrors wait_locked
  FileClose $3
  Goto done
!else
  Delete "$INSTDIR\LingerX.exe"
  IfErrors 0 done
!endif
  wait_locked:
  IntOp $1 $1 + 1
!if "${UN}" == ""
  IntCmp $1 20 wait_expired
!else
  IntCmp $1 20 done
!endif
  Sleep 500
  Goto wait
!if "${UN}" == ""
  wait_expired:
  ; Self-update skipped the full stop so warm services stay up; if
  ; LingerX.exe is still locked (for example upgrading from an earlier
  ; release whose services ran on LingerX.exe), fall back once to the full
  ; stop before CloseLinger prompts the user.
  StrCmp $2 1 0 done
  StrCpy $2 0
  StrCpy $ForceFullStop 1
  DetailPrint "LingerX is still in use; stopping local services before updating..."
  Goto stop
!endif
  done:
FunctionEnd
!macroend
!insertmacro STOP_LINGER ""
!insertmacro STOP_LINGER "un."

; An earlier release's services are stopped by this release's script, run
; by that release's LingerX.exe.
Function StopEarlierLinger
  IfFileExists "$INSTDIR\LingerX.exe" 0 done
  Call ResolveActiveVersionDir
  InitPluginsDir
  File "/oname=$PLUGINSDIR\stop.mjs" "${STAGE}\resources\app\dist\installer\installer.js"
  ; The temporary script reads distribution.json beside itself. Use the
  ; installed release's pins, since those are the tools it started.
  IfFileExists "$ActiveVersionDir\resources\app\dist\installer\distribution.json" 0 check_flat_dist
  CopyFiles /SILENT "$ActiveVersionDir\resources\app\dist\installer\distribution.json" "$PLUGINSDIR"
  Goto run_stop
  check_flat_dist:
  IfFileExists "$INSTDIR\resources\app\dist\installer\distribution.json" 0 +2
  CopyFiles /SILENT "$INSTDIR\resources\app\dist\installer\distribution.json" "$PLUGINSDIR"
  run_stop:
  StrCpy $R0 "$PLUGINSDIR\stop.mjs"
  Call StopLinger
  done:
FunctionEnd

; Writes a pure 7-bit ASCII, encoding-independent cmd.exe CLI wrapper to an
; open file handle. `setlocal DisableDelayedExpansion` prevents !VAR!
; expansion in both the resolved install path (%~dp0) and caller arguments
; (%*) under cmd.exe /v:on or parent batch scripts with EnableDelayedExpansion.
; Resolving `bin\linger-cli.exe` relative to `%~dp0` (which shares winupdate's
; exact JSON parser, descending SemVer ordering, and Windows reparse-point
; containment with the outer thin launcher `LingerX.exe`, with safe fallback to
; legacy flat `..\resources\computer\linger-computer-daemon.exe`) avoids
; embedding ANSI-encoded $INSTDIR bytes (which break under UTF-8 chcp 65001 on
; CJK/non-ASCII install paths), avoids %VAR% expansion on literal "%" characters,
; avoids ERRORLEVEL environment shadowing (`goto :eof`), and avoids
; NSIS_MAX_STRLEN path truncation. Sets the NSIS error flag if any FileWrite fails.
; Usage:
;   Push $0  ; open file handle
;   Call WriteCliCmdWrapper
Function WriteCliCmdWrapper
  Exch $0
  ClearErrors
  FileWrite $0 "@echo off$\r$\n"
  IfErrors write_error
  FileWrite $0 "setlocal DisableDelayedExpansion$\r$\n"
  IfErrors write_error
  FileWrite $0 'if exist "%~dp0linger-cli.exe" goto :linger_cli_shim$\r$\n'
  IfErrors write_error
  FileWrite $0 '"%~dp0..\resources\computer\linger-computer-daemon.exe" cli %*$\r$\n'
  IfErrors write_error
  FileWrite $0 "goto :eof$\r$\n"
  IfErrors write_error
  FileWrite $0 ":linger_cli_shim$\r$\n"
  IfErrors write_error
  FileWrite $0 '"%~dp0linger-cli.exe" %*$\r$\n'
  IfErrors write_error
  Pop $0
  ClearErrors
  Return
  write_error:
  Pop $0
  SetErrors
FunctionEnd

Section "LingerX"
  AddSize ${PAYLOAD_UNPACKED_KB}
  SetOutPath "$INSTDIR"
  Call StopEarlierLinger
  Call CloseLinger
  ; Allocate an unused versioned app-<version> folder so open handles inside
  ; older versions or a preexisting same-version active directory never block
  ; upgrades and the live installation stays intact if payload extraction fails.
  Call ChooseInstallVersionDir
  IfErrors 0 version_dir_ready
  Abort "Failed to allocate a clean LingerX version directory."
  version_dir_ready:
  ; Extract the bundled Node.js runtime (with native libzstd) to its final
  ; destination inside $TargetVersionDir, then stream-extract the pre-compressed
  ; solid .tar.zst payload into $TargetVersionDir.
  SetOutPath "$TargetVersionDir\resources\runtime\bin"
  File "${STAGE}\resources\runtime\bin\node.exe"
  InitPluginsDir
  File "/oname=$PLUGINSDIR\extract-payload.mjs" "extract-payload.mjs"
  SetCompress off
  File "/oname=$PLUGINSDIR\payload.tar.zst" "payload.tar.zst"
  SetCompress auto
  DetailPrint "Extracting LingerX application files..."
  System::Call 'Kernel32::SetEnvironmentVariable(t "LINGERX_PAYLOAD_FILE", t "$PLUGINSDIR\payload.tar.zst")'
  System::Call 'Kernel32::SetEnvironmentVariable(t "LINGERX_EXTRACT_DEST", t "$TargetVersionDir")'
  System::Call 'Kernel32::SetEnvironmentVariable(t "LINGERX_PAYLOAD_SHA256", t "${PAYLOAD_SHA256}")'
  nsExec::ExecToLog '"$TargetVersionDir\resources\runtime\bin\node.exe" "$PLUGINSDIR\extract-payload.mjs"'
  Pop $0
  System::Call 'Kernel32::SetEnvironmentVariable(t "LINGERX_PAYLOAD_FILE", n)'
  System::Call 'Kernel32::SetEnvironmentVariable(t "LINGERX_EXTRACT_DEST", n)'
  System::Call 'Kernel32::SetEnvironmentVariable(t "LINGERX_PAYLOAD_SHA256", n)'
  Delete "$PLUGINSDIR\payload.tar.zst"
  StrCmp $0 "0" verify_extracted_payload
  DetailPrint "Failed to extract LingerX payload (exit code $0)."
  RMDir /r "$TargetVersionDir"
  SetErrorLevel 1
  Abort
  verify_extracted_payload:
  IfFileExists "$TargetVersionDir\LingerX.exe" 0 extracted_payload_incomplete
  IfFileExists "$TargetVersionDir\resources\launcher\LingerX.exe" 0 extracted_payload_incomplete
  IfFileExists "$TargetVersionDir\resources\launcher\linger-cli.exe" payload_extracted
  extracted_payload_incomplete:
  DetailPrint "Extracted LingerX payload is incomplete."
  RMDir /r "$TargetVersionDir"
  SetErrorLevel 1
  Abort
  payload_extracted:
  ; Preserve any existing outer LingerX.exe before placing the thin launcher
  ; and pointing current.json at $TargetAppDirName. Never overwrite an
  ; existing genuine flat-app backup (.LingerX-legacy-exe-*) during a repeat
  ; or repair setup before verified startup; store transient displaced thin
  ; launchers under .LingerX-old-launcher-nsis.exe instead so rollback
  ; fallback always reaches the genuine flat app and never self-loops.
  ; Legacy flat runtime files are NEVER deleted by setup before
  ; $TargetVersionDir\LingerX.exe verifies healthy startup; post-boot GC
  ; sweeps only explicitly allowlisted files afterward.
  StrCpy $Replacing 1
  SetOutPath "$INSTDIR"
  StrCpy $R1 "0"
  StrCpy $R4 ""
  IfFileExists "$INSTDIR\LingerX.exe" 0 copy_thin_launcher
  IfFileExists "$INSTDIR\.LingerX-legacy-exe-*" use_old_launcher_backup
  IfFileExists "${CURRENT_POINTER}" use_old_launcher_backup
  StrCpy $R4 "$INSTDIR\.LingerX-legacy-exe-nsis.exe"
  Goto displace_outer_exe
  use_old_launcher_backup:
  StrCpy $R4 "$INSTDIR\.LingerX-old-launcher-nsis.exe"
  ClearErrors
  Delete "$R4"
  IfFileExists "$R4" launcher_displace_failed
  displace_outer_exe:
  ClearErrors
  Rename "$INSTDIR\LingerX.exe" "$R4"
  IfErrors launcher_displace_failed
  StrCpy $R1 "1"
  Goto copy_thin_launcher
  launcher_displace_failed:
  RMDir /r "$TargetVersionDir"
  StrCpy $Replacing 0
  Abort "Failed to preserve previous LingerX executable."
  copy_thin_launcher:
  ClearErrors
  CopyFiles /SILENT /FILESONLY "$TargetVersionDir\resources\launcher\LingerX.exe" "$INSTDIR\LingerX.exe"
  IfErrors launcher_copy_failed
  IfFileExists "$INSTDIR\LingerX.exe" launcher_copy_ok
  launcher_copy_failed:
  StrCpy $R5 "1"
  StrCmp $R1 "1" 0 launcher_copy_abort
  ClearErrors
  Rename "$R4" "$INSTDIR\LingerX.exe"
  IfErrors +2
  StrCpy $R5 "0"
  launcher_copy_abort:
  RMDir /r "$TargetVersionDir"
  StrCmp $R5 "0" 0 +2
  StrCpy $Replacing 0
  Abort "Failed to install LingerX launcher."
  launcher_copy_ok:
  StrCpy $R2 "0"
  IfFileExists "${CURRENT_POINTER}" 0 write_current_pointer
  ClearErrors
  Delete "$INSTDIR\.current.json.bak"
  IfFileExists "$INSTDIR\.current.json.bak" pointer_write_failed
  ClearErrors
  Rename "${CURRENT_POINTER}" "$INSTDIR\.current.json.bak"
  IfErrors pointer_write_failed
  StrCpy $R2 "1"
  write_current_pointer:
  ClearErrors
  FileOpen $0 "${CURRENT_POINTER}" w
  IfErrors pointer_write_failed
  FileWrite $0 '{"schema":1,"version":"${VERSION}","dir":"$TargetAppDirName"}$\n'
  FileClose $0
  IfErrors pointer_write_failed
  IfFileExists "${CURRENT_POINTER}" pointer_write_ok
  pointer_write_failed:
  StrCpy $R5 "0"
  Delete "${CURRENT_POINTER}"
  StrCmp $R2 "1" 0 pointer_restore_launcher
  ClearErrors
  Rename "$INSTDIR\.current.json.bak" "${CURRENT_POINTER}"
  IfErrors 0 pointer_restore_launcher
  StrCpy $R5 "1"
  pointer_restore_launcher:
  StrCmp $R1 "1" 0 pointer_write_abort
  Delete "$INSTDIR\LingerX.exe"
  ClearErrors
  Rename "$R4" "$INSTDIR\LingerX.exe"
  IfErrors 0 pointer_write_abort
  StrCpy $R5 "1"
  pointer_write_abort:
  RMDir /r "$TargetVersionDir"
  StrCmp $R5 "0" 0 +2
  StrCpy $Replacing 0
  Abort "Failed to write LingerX version pointer."
  pointer_write_ok:
  StrCmp $R2 "1" 0 pointer_backup_done
  Delete "$INSTDIR\.current.json.bak"
  pointer_backup_done:
  ClearErrors
  ; Preserve root compatibility markers for legacy uninstallers and --quit
  ; probing without overwriting an existing flat installer.js before post-boot
  ; startup verification completes.
  CreateDirectory "$INSTDIR\resources"
  IfFileExists "${STOP_MARKER}" stop_marker_done
  FileOpen $0 "${STOP_MARKER}" w
  FileClose $0
  stop_marker_done:
  IfFileExists "${INSTALLER_SCRIPT}" compat_stub_done
  CreateDirectory "$INSTDIR\resources\app\dist\installer"
  FileOpen $0 "${INSTALLER_SCRIPT}" w
  FileWrite $0 '// Forwarded by LingerX thin launcher to active app-<version>.$\n'
  FileClose $0
  compat_stub_done:
  ClearErrors
  WriteUninstaller "$INSTDIR\Uninstall LingerX.exe"
  ; The app writes its notification id into this shortcut (index.ts).
  CreateShortcut "$SMPROGRAMS\LingerX.lnk" "$INSTDIR\LingerX.exe"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "LingerX"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "Publisher" "LingerX"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\LingerX.exe"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\Uninstall LingerX.exe"'
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoRepair" 1
  ; Register dual lingerx:// (primary) and linger:// (alias) URI handlers.
  WriteRegStr HKCU "Software\Classes\lingerx" "" "URL:LingerX Protocol"
  WriteRegStr HKCU "Software\Classes\lingerx" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\lingerx\DefaultIcon" "" "$INSTDIR\LingerX.exe,0"
  WriteRegStr HKCU "Software\Classes\lingerx\shell\open\command" "" '"$INSTDIR\LingerX.exe" -- "%1"'
  WriteRegStr HKCU "Software\Classes\linger" "" "URL:Linger Protocol"
  WriteRegStr HKCU "Software\Classes\linger" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\linger\DefaultIcon" "" "$INSTDIR\LingerX.exe,0"
  WriteRegStr HKCU "Software\Classes\linger\shell\open\command" "" '"$INSTDIR\LingerX.exe" -- "%1"'
  ; Install lightweight pure-ASCII CLI wrappers + console CLI shim after
  ; verifying $INSTDIR, $INSTDIR\bin, and each target file are NOT Windows
  ; reparse points (junctions/symlinks); remove any partial wrapper if an I/O
  ; error occurs. Because current.json and outer LingerX.exe are already
  ; committed above, any failure here is logged as a non-fatal warning (leaving
  ; NSIS errors cleared and skipping the HKCU PATH append) so Desktop can
  ; reconcile bin\ on the next healthy startup instead of triggering
  ; .onInstFailed.
  StrCpy $1 0
  Push "$INSTDIR"
  Call CheckPathNotReparse
  IfErrors cli_bin_unsafe
  Push "$INSTDIR\bin"
  Call CheckPathNotReparse
  IfErrors cli_bin_unsafe
  ClearErrors
  CreateDirectory "$INSTDIR\bin"
  IfErrors cli_bin_create_failed
  Push "$INSTDIR\bin"
  Call CheckPathNotReparse
  IfErrors cli_bin_unsafe
  Push "$INSTDIR\bin\linger-cli.exe"
  Call CheckPathNotReparse
  IfErrors cli_shim_failed
  ClearErrors
  CopyFiles /SILENT /FILESONLY "$TargetVersionDir\resources\launcher\linger-cli.exe" "$INSTDIR\bin\linger-cli.exe"
  IfErrors cli_shim_failed
  IfFileExists "$INSTDIR\bin\linger-cli.exe" linger_cmd_start
  cli_shim_failed:
  DetailPrint "Warning: Failed to install CLI shim $INSTDIR\bin\linger-cli.exe."
  StrCpy $1 1
  Goto cli_wrappers_done

  linger_cmd_start:
  Push "$INSTDIR\bin\linger.cmd"
  Call CheckPathNotReparse
  IfErrors linger_cmd_failed
  ClearErrors
  FileOpen $0 "$INSTDIR\bin\linger.cmd" w
  IfErrors linger_cmd_failed
  Push $0
  Call WriteCliCmdWrapper
  IfErrors 0 linger_cmd_ok
  FileClose $0
  Delete "$INSTDIR\bin\linger.cmd"
  Goto linger_cmd_failed
  linger_cmd_ok:
  FileClose $0
  Goto lingerx_cmd_start
  linger_cmd_failed:
  DetailPrint "Warning: Failed to write CLI wrapper $INSTDIR\bin\linger.cmd."
  StrCpy $1 1

  lingerx_cmd_start:
  Push "$INSTDIR\bin\lingerx.cmd"
  Call CheckPathNotReparse
  IfErrors lingerx_cmd_failed
  ClearErrors
  FileOpen $0 "$INSTDIR\bin\lingerx.cmd" w
  IfErrors lingerx_cmd_failed
  Push $0
  Call WriteCliCmdWrapper
  IfErrors 0 lingerx_cmd_ok
  FileClose $0
  Delete "$INSTDIR\bin\lingerx.cmd"
  Goto lingerx_cmd_failed
  lingerx_cmd_ok:
  FileClose $0
  Goto cli_wrappers_done
  lingerx_cmd_failed:
  DetailPrint "Warning: Failed to write CLI wrapper $INSTDIR\bin\lingerx.cmd."
  StrCpy $1 1
  Goto cli_wrappers_done

  cli_bin_create_failed:
  DetailPrint "Warning: Failed to create CLI directory $INSTDIR\bin."
  StrCpy $1 1
  Goto cli_wrappers_done

  cli_bin_unsafe:
  DetailPrint "Warning: Refusing to write CLI wrappers through reparse point under $INSTDIR\bin."
  StrCpy $1 1

  cli_wrappers_done:
  ClearErrors
  StrCmp $1 "0" 0 cli_path_skip
  ; Idempotently append $INSTDIR\bin to HKCU\Environment\Path as REG_EXPAND_SZ
  ; without expanding %VAR% tokens or truncating PATH values longer than 1024 bytes.
  System::Call 'Kernel32::SetEnvironmentVariable(t "LINGERX_BIN_DIR", t "$INSTDIR\bin")'
  nsExec::Exec `powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -Command "$$k = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment'); if ($$k) { $$raw = [string]$$k.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); $$bin = $$env:LINGERX_BIN_DIR.Trim(); $$target = $$bin.TrimEnd('\','/').ToLowerInvariant(); $$parts = @($$raw.Split(';') | Where-Object { $$_ -ne '' }); $$exists = $$false; foreach ($$p in $$parts) { if ($$p.Trim().TrimEnd('\','/').ToLowerInvariant() -eq $$target) { $$exists = $$true; break } }; if (-not $$exists -and $$bin -ne '') { $$next = (@($$parts + $$bin)) -join ';'; $$k.SetValue('Path', $$next, [Microsoft.Win32.RegistryValueKind]::ExpandString) }; $$k.Close() }"`
  Pop $0
  System::Call 'Kernel32::SetEnvironmentVariable(t "LINGERX_BIN_DIR", n)'
  System::Call 'User32::SendMessageTimeoutW(p 0xffff, i 0x001A, p 0, t "Environment", i 0x0002, i 5000, *p 0)'
  Goto cli_path_done

  cli_path_skip:
  DetailPrint "Warning: LingerX desktop installation succeeded, but CLI setup in $INSTDIR\bin was incomplete; skipping user PATH update and deferring CLI wrapper reconciliation to next healthy startup."

  cli_path_done:
  ClearErrors
SectionEnd

; Neither a silent install nor an update shows the finish page to start
; LingerX from.
Function .onInstSuccess
  StrCmp $Relaunch 1 0 done
  Exec '"$INSTDIR\LingerX.exe"'
  done:
FunctionEnd

; Runs after Cancel on a question, or Abort on a file that could not be
; written, once the person closes the window. An update that stopped before
; replacing files starts the earlier app again, which offers the update again;
; otherwise only this setup can bring LingerX back.
Function .onInstFailed
  StrCmp $Updating 1 0 done
  StrCmp $Replacing 1 rerun
  IfFileExists "$INSTDIR\LingerX.exe" 0 rerun
  MessageBox MB_OK|MB_ICONEXCLAMATION "LingerX was not updated. It will start again and offer the update again." /SD IDOK
  StrCmp $Relaunch 1 0 done
  Exec '"$INSTDIR\LingerX.exe"'
  Goto done
  rerun:
  MessageBox MB_OK|MB_ICONEXCLAMATION "LingerX was not updated and cannot start until it is. Run this setup again to finish the update:$\r$\n$EXEPATH" /SD IDOK
  done:
FunctionEnd

Section "Uninstall"
  ; Settings, sign-in and logs stay in %APPDATA%\LingerX, and the local
  ; installation (%USERPROFILE%\.lingerx) with its data.
  StrCpy $R0 "${INSTALLER_SCRIPT}"
  Call un.StopLinger
  Call un.CloseLinger
  Delete "$SMPROGRAMS\LingerX.lnk"
  RMDir /r "$INSTDIR"
  DeleteRegKey HKCU "${UNINSTALL_KEY}"
  DeleteRegKey HKCU "Software\Classes\lingerx"
  DeleteRegKey HKCU "Software\Classes\linger"
  ; "Open at login", named after the app id (index.ts).
  DeleteRegValue HKCU "${RUN_KEY}" "${APP_ID}"
  ; Safely remove $INSTDIR\bin from HKCU\Environment\Path without truncating or expanding %VAR%.
  System::Call 'Kernel32::SetEnvironmentVariable(t "LINGERX_BIN_DIR", t "$INSTDIR\bin")'
  nsExec::Exec `powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -Command "$$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $$true); if ($$k) { $$raw = [string]$$k.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); $$target = $$env:LINGERX_BIN_DIR.Trim().TrimEnd('\','/').ToLowerInvariant(); $$kept = @($$raw.Split(';') | Where-Object { $$_ -ne '' -and $$_.Trim().TrimEnd('\','/').ToLowerInvariant() -ne $$target }); $$next = $$kept -join ';'; if ($$next -ne $$raw) { $$k.SetValue('Path', $$next, [Microsoft.Win32.RegistryValueKind]::ExpandString) }; $$k.Close() }"`
  Pop $0
  System::Call 'Kernel32::SetEnvironmentVariable(t "LINGERX_BIN_DIR", n)'
  System::Call 'User32::SendMessageTimeoutW(p 0xffff, i 0x001A, p 0, t "Environment", i 0x0002, i 5000, *p 0)'
SectionEnd
