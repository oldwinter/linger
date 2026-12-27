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

; A running LingerX or bundled Computer helper holds its files open. Probe
; helpers non-destructively (append-mode open fails on running images without
; deleting them) before deleting LingerX.exe, so canceling never breaks an
; existing install and LingerX.exe stays available for fallback --stop.
!define CUA_DRIVER_EXE "$INSTDIR\resources\cli\computer-tools\cua\cua-driver.exe"
!define COMPUTER_DAEMON_EXE "$INSTDIR\resources\computer\linger-computer-daemon.exe"
!macro CLOSE_LINGER UN
Function ${UN}CloseLinger
  retry:
  ClearErrors
  IfFileExists "${CUA_DRIVER_EXE}" 0 +4
  FileOpen $3 "${CUA_DRIVER_EXE}" a
  IfErrors locked
  FileClose $3
  IfFileExists "${COMPUTER_DAEMON_EXE}" 0 +4
  FileOpen $3 "${COMPUTER_DAEMON_EXE}" a
  IfErrors locked
  FileClose $3
  IfFileExists "$INSTDIR\LingerX.exe" 0 done
  Delete "$INSTDIR\LingerX.exe"
  IfErrors 0 done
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
  IfFileExists "${CUA_DRIVER_EXE}" 0 +4
  FileOpen $3 "${CUA_DRIVER_EXE}" a
  IfErrors wait_locked
  FileClose $3
  IfFileExists "${COMPUTER_DAEMON_EXE}" 0 +4
  FileOpen $3 "${COMPUTER_DAEMON_EXE}" a
  IfErrors wait_locked
  FileClose $3
  Delete "$INSTDIR\LingerX.exe"
  IfErrors 0 done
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
  InitPluginsDir
  File "/oname=$PLUGINSDIR\stop.mjs" "${STAGE}\resources\app\dist\installer\installer.js"
  ; The temporary script reads distribution.json beside itself. Use the
  ; installed release's pins, since those are the tools it started.
  IfFileExists "$INSTDIR\resources\app\dist\installer\distribution.json" 0 +2
  CopyFiles /SILENT "$INSTDIR\resources\app\dist\installer\distribution.json" "$PLUGINSDIR"
  StrCpy $R0 "$PLUGINSDIR\stop.mjs"
  Call StopLinger
  done:
FunctionEnd

; Writes a cmd.exe CLI wrapper to an open file handle, streaming the install
; directory with every "%" doubled to "%%" in <=128 UTF-16 code-unit chunks
; (up to 129 when keeping a trailing UTF-16 surrogate pair together) so neither
; NSIS_MAX_STRLEN (1024 chars) nor NSIS 3.09's 1024-byte ANSI/DBCS FileWrite
; buffer can truncate paths. Sets the NSIS error flag if any FileWrite fails.
; Usage:
;   Push $0          ; open file handle
;   Push "$INSTDIR"  ; install directory to escape
;   Call WriteCliCmdWrapper
Function WriteCliCmdWrapper
  Exch $1
  Exch
  Exch $0
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  Push $7
  Push $8
  ClearErrors
  FileWrite $0 '@echo off$\r$\n"'
  IfErrors write_error
  StrLen $2 $1
  StrCpy $3 0
  StrCpy $5 0
  loop:
  IntCmp $3 $2 flush_tail 0 flush_tail
  StrCpy $4 $1 1 $3
  StrCmpS $4 "%" 0 check_chunk
  IntOp $6 $3 - $5
  IntCmp $6 0 write_percent write_percent 0
  StrCpy $4 $1 $6 $5
  ClearErrors
  FileWrite $0 "$4"
  IfErrors write_error
  write_percent:
  ClearErrors
  FileWrite $0 "%%"
  IfErrors write_error
  IntOp $5 $3 + 1
  Goto next_char
  check_chunk:
  IntOp $6 $3 - $5
  IntCmp $6 127 check_surrogate next_char flush_chunk
  check_surrogate:
  System::Call '*(&w2 r4) p.r7'
  IntCmp $7 0 flush_chunk
  System::Call '*$7(&i2 .r8)'
  System::Free $7
  IntOp $8 $8 & 64512
  IntCmp $8 55296 next_char flush_chunk flush_chunk
  flush_chunk:
  IntOp $6 $6 + 1
  StrCpy $4 $1 $6 $5
  ClearErrors
  FileWrite $0 "$4"
  IfErrors write_error
  IntOp $5 $3 + 1
  next_char:
  IntOp $3 $3 + 1
  Goto loop
  flush_tail:
  IntOp $6 $2 - $5
  IntCmp $6 0 write_footer write_footer 0
  StrCpy $4 $1 $6 $5
  ClearErrors
  FileWrite $0 "$4"
  IfErrors write_error
  write_footer:
  ClearErrors
  FileWrite $0 '\resources\computer\linger-computer-daemon.exe" cli %*$\r$\n'
  IfErrors write_error
  Pop $8
  Pop $7
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $0
  Pop $1
  ClearErrors
  Return
  write_error:
  Pop $8
  Pop $7
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $0
  Pop $1
  SetErrors
FunctionEnd

Section "LingerX"
  AddSize ${PAYLOAD_UNPACKED_KB}
  SetOutPath "$INSTDIR"
  Call StopEarlierLinger
  Call CloseLinger
  ; An update replaces the whole app folder.
  StrCpy $Replacing 1
  RMDir /r "$INSTDIR\resources"
  ; Extract the bundled Node.js runtime (with native libzstd) to its final
  ; destination, then stream-extract the pre-compressed solid .tar.zst payload.
  SetOutPath "$INSTDIR\resources\runtime\bin"
  File "${STAGE}\resources\runtime\bin\node.exe"
  InitPluginsDir
  File "/oname=$PLUGINSDIR\extract-payload.mjs" "extract-payload.mjs"
  SetCompress off
  File "/oname=$PLUGINSDIR\payload.tar.zst" "payload.tar.zst"
  SetCompress auto
  DetailPrint "Extracting LingerX application files..."
  System::Call 'Kernel32::SetEnvironmentVariable(t "LINGERX_PAYLOAD_FILE", t "$PLUGINSDIR\payload.tar.zst")'
  System::Call 'Kernel32::SetEnvironmentVariable(t "LINGERX_EXTRACT_DEST", t "$INSTDIR")'
  System::Call 'Kernel32::SetEnvironmentVariable(t "LINGERX_PAYLOAD_SHA256", t "${PAYLOAD_SHA256}")'
  nsExec::ExecToLog '"$INSTDIR\resources\runtime\bin\node.exe" "$PLUGINSDIR\extract-payload.mjs"'
  Pop $0
  System::Call 'Kernel32::SetEnvironmentVariable(t "LINGERX_PAYLOAD_FILE", n)'
  System::Call 'Kernel32::SetEnvironmentVariable(t "LINGERX_EXTRACT_DEST", n)'
  System::Call 'Kernel32::SetEnvironmentVariable(t "LINGERX_PAYLOAD_SHA256", n)'
  Delete "$PLUGINSDIR\payload.tar.zst"
  StrCmp $0 "0" payload_extracted
  DetailPrint "Failed to extract LingerX payload (exit code $0)."
  SetErrorLevel 1
  Abort
  payload_extracted:
  SetOutPath "$INSTDIR"
  FileOpen $0 "${STOP_MARKER}" w
  FileClose $0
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
  ; Install lightweight CLI wrappers forwarding to linger-computer-daemon.exe multi-call CLI.
  ; Stream $INSTDIR in <=128-unit chunks with "%" doubled to "%%" so cmd.exe does not
  ; expand %VAR% or strip lone "%" and NSIS_MAX_STRLEN / 1024-byte ANSI FileWrite buffers
  ; cannot truncate paths; remove any partial wrapper if an I/O error occurs.
  CreateDirectory "$INSTDIR\bin"
  StrCpy $1 0
  ClearErrors
  FileOpen $0 "$INSTDIR\bin\linger.cmd" w
  IfErrors linger_cmd_failed
  Push $0
  Push "$INSTDIR"
  Call WriteCliCmdWrapper
  IfErrors 0 linger_cmd_ok
  FileClose $0
  Delete "$INSTDIR\bin\linger.cmd"
  Goto linger_cmd_failed
  linger_cmd_ok:
  FileClose $0
  Goto lingerx_cmd_start
  linger_cmd_failed:
  DetailPrint "Failed to write CLI wrapper $INSTDIR\bin\linger.cmd."
  StrCpy $1 1

  lingerx_cmd_start:
  ClearErrors
  FileOpen $0 "$INSTDIR\bin\lingerx.cmd" w
  IfErrors lingerx_cmd_failed
  Push $0
  Push "$INSTDIR"
  Call WriteCliCmdWrapper
  IfErrors 0 lingerx_cmd_ok
  FileClose $0
  Delete "$INSTDIR\bin\lingerx.cmd"
  Goto lingerx_cmd_failed
  lingerx_cmd_ok:
  FileClose $0
  Goto cli_wrappers_done
  lingerx_cmd_failed:
  DetailPrint "Failed to write CLI wrapper $INSTDIR\bin\lingerx.cmd."
  StrCpy $1 1

  cli_wrappers_done:
  ClearErrors
  StrCmp $1 "0" +2
  SetErrors
  ; Idempotently append $INSTDIR\bin to HKCU\Environment\Path as REG_EXPAND_SZ
  ; without expanding %VAR% tokens or truncating PATH values longer than 1024 bytes.
  System::Call 'Kernel32::SetEnvironmentVariable(t "LINGERX_BIN_DIR", t "$INSTDIR\bin")'
  nsExec::Exec `powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -Command "$$k = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment'); if ($$k) { $$raw = [string]$$k.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); $$bin = $$env:LINGERX_BIN_DIR.Trim(); $$target = $$bin.TrimEnd('\','/').ToLowerInvariant(); $$parts = @($$raw.Split(';') | Where-Object { $$_ -ne '' }); $$exists = $$false; foreach ($$p in $$parts) { if ($$p.Trim().TrimEnd('\','/').ToLowerInvariant() -eq $$target) { $$exists = $$true; break } }; if (-not $$exists -and $$bin -ne '') { $$next = (@($$parts + $$bin)) -join ';'; $$k.SetValue('Path', $$next, [Microsoft.Win32.RegistryValueKind]::ExpandString) }; $$k.Close() }"`
  Pop $0
  System::Call 'Kernel32::SetEnvironmentVariable(t "LINGERX_BIN_DIR", n)'
  System::Call 'User32::SendMessageTimeoutW(p 0xffff, i 0x001A, p 0, t "Environment", i 0x0002, i 5000, *p 0)'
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
