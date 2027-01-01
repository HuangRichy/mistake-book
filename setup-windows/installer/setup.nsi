; NSIS Installer Script for MistakeBook Setup (Native WinUI 3, unpackaged self-contained x64)
; Produces: MistakeBook-Setup-v<VERSION>-Windows-x64-setup.exe

!ifndef VERSION
  !define VERSION "0.4.2-beta.2"
!endif

!ifndef PUBLISH_DIR
  !define PUBLISH_DIR "..\bin\x64\Release\net8.0-windows10.0.19041.0\win-x64\publish"
!endif

!ifndef OUT_FILE
  !define OUT_FILE "MistakeBook-Setup-v${VERSION}-Windows-x64-setup.exe"
!endif

Unicode true
!include "MUI2.nsh"

Name "错题本安装助手 · MistakeBook Setup v${VERSION}"
OutFile "${OUT_FILE}"
InstallDir "$LOCALAPPDATA\Programs\MistakeBook Setup"
InstallDirRegKey HKCU "Software\HuangRichy\MistakeBookSetup" "InstallDir"
RequestExecutionLevel user
SetCompressor /SOLID lzma

!define APP_SUBDIR_NAME "MistakeBook Setup"
!define UNINSTALL_MANIFEST "installed-files.txt"

!define MUI_ICON "..\Assets\app.ico"
!define MUI_UNICON "..\Assets\app.ico"
!define MUI_ABORTWARNING

!insertmacro MUI_PAGE_WELCOME
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE VerifyDedicatedInstallDir
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\MistakeBookSetup.exe"
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "English"

; Ensures $INSTDIR always targets a dedicated "\MistakeBook Setup" subfolder.
Function EnsureDedicatedSubdir
  StrCmp $INSTDIR "" 0 trim_slash
    StrCpy $INSTDIR "$LOCALAPPDATA\Programs\${APP_SUBDIR_NAME}"
    Goto done

  trim_slash:
    StrCpy $R1 $INSTDIR 1 -1
    StrCmp $R1 "\" 0 check_suffix
    StrCpy $INSTDIR $INSTDIR -1
    StrCmp $INSTDIR "" 0 trim_slash
      StrCpy $INSTDIR "$LOCALAPPDATA\Programs\${APP_SUBDIR_NAME}"
      Goto done

  check_suffix:
    StrLen $R2 "\${APP_SUBDIR_NAME}"
    StrLen $R3 $INSTDIR
    IntCmp $R3 $R2 append_subdir append_subdir compare_suffix

  compare_suffix:
    StrCpy $R4 $INSTDIR "" -$R2
    StrCmp $R4 "\${APP_SUBDIR_NAME}" done append_subdir

  append_subdir:
    StrCpy $INSTDIR "$INSTDIR\${APP_SUBDIR_NAME}"

  done:
FunctionEnd

Function .onInit
  Call EnsureDedicatedSubdir
FunctionEnd

Function VerifyDedicatedInstallDir
  Call EnsureDedicatedSubdir
FunctionEnd

; Post-order recursive directory scan writing relative F:<file> and D:<dir> lines.
; Caller must open $R9 for UTF-16LE writing and push the initial relative prefix ("" or "sub\").
Function WriteManifestRecursive
  Exch $R2
  Push $R0
  Push $R1
  Push $R3

  FindFirst $R0 $R1 "$INSTDIR\$R2*.*"
  loop:
    StrCmp $R1 "" done_loop
    StrCmp $R1 "." next_item
    StrCmp $R1 ".." next_item
    StrCmp $R2 "" 0 build_rel
      StrCmp $R1 "${UNINSTALL_MANIFEST}" next_item
      StrCmp $R1 "Uninstall.exe" next_item

  build_rel:
    StrCpy $R3 "$R2$R1"
    IfFileExists "$INSTDIR\$R3\*.*" is_dir is_file

  is_dir:
    Push "$R3\"
    Call WriteManifestRecursive
    FileWriteUTF16LE $R9 "D:$R3$\r$\n"
    Goto next_item

  is_file:
    FileWriteUTF16LE $R9 "F:$R3$\r$\n"

  next_item:
    FindNext $R0 $R1
    Goto loop

  done_loop:
    FindClose $R0
    Pop $R3
    Pop $R1
    Pop $R0
    Pop $R2
FunctionEnd

Section "Install"
  Call EnsureDedicatedSubdir
  SetOutPath "$INSTDIR"
  File /r "${PUBLISH_DIR}\*.*"

  WriteUninstaller "$INSTDIR\Uninstall.exe"

  ; Record every installed file and subdirectory in post-order for safe uninstall.
  ClearErrors
  FileOpen $R9 "$INSTDIR\${UNINSTALL_MANIFEST}" w
  IfErrors manifest_skip
    Push ""
    Call WriteManifestRecursive
    FileClose $R9
  manifest_skip:

  CreateDirectory "$SMPROGRAMS\MistakeBook Setup"
  CreateShortcut "$SMPROGRAMS\MistakeBook Setup\错题本安装助手.lnk" "$INSTDIR\MistakeBookSetup.exe" "" "$INSTDIR\Assets\app.ico"
  CreateShortcut "$DESKTOP\错题本安装助手.lnk" "$INSTDIR\MistakeBookSetup.exe" "" "$INSTDIR\Assets\app.ico"

  WriteRegStr HKCU "Software\HuangRichy\MistakeBookSetup" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\MistakeBookSetup" "DisplayName" "错题本安装助手 · MistakeBook Setup"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\MistakeBookSetup" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\MistakeBookSetup" "Publisher" "HuangRichy"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\MistakeBookSetup" "DisplayIcon" "$INSTDIR\Assets\app.ico"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\MistakeBookSetup" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\MistakeBookSetup" "NoModify" 1
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\MistakeBookSetup" "NoRepair" 1
SectionEnd

; Verifies $INSTDIR ends with "\MistakeBook Setup" and sets $R5 to "1" (safe) or "0" (unsafe).
Function un.CheckDedicatedSubdir
  Push $R1
  Push $R2
  Push $R3
  Push $R4
  StrCpy $R5 "0"
  StrCpy $R1 $INSTDIR

  trim_slash:
    StrCmp $R1 "" done
    StrCpy $R2 $R1 1 -1
    StrCmp $R2 "\" 0 check_len
    StrCpy $R1 $R1 -1
    Goto trim_slash

  check_len:
    StrLen $R2 "\${APP_SUBDIR_NAME}"
    StrLen $R3 $R1
    IntCmp $R3 $R2 done done compare_suffix

  compare_suffix:
    StrCpy $R4 $R1 "" -$R2
    StrCmp $R4 "\${APP_SUBDIR_NAME}" 0 done
    StrCpy $R5 "1"

  done:
    Pop $R4
    Pop $R3
    Pop $R2
    Pop $R1
FunctionEnd

; Strips trailing CR/LF characters from $R2.
Function un.TrimCRLF
  Push $R3
  trim_loop:
    StrCmp $R2 "" trim_done
    StrCpy $R3 $R2 1 -1
    StrCmp $R3 "$\r" strip_last
    StrCmp $R3 "$\n" strip_last
    Goto trim_done
  strip_last:
    StrCpy $R2 $R2 -1
    Goto trim_loop
  trim_done:
    Pop $R3
FunctionEnd

; Validates relative path $R4 (no drive colon, leading slash, or ".." traversal).
; Sets $R5 to "1" (safe) or "0" (unsafe).
Function un.IsSafeRelPath
  Push $R6
  Push $R7
  Push $R8
  StrCpy $R5 "0"
  StrCmp $R4 "" done
  StrCpy $R6 $R4 1 0
  StrCmp $R6 "\" done
  StrCmp $R6 "/" done

  StrLen $R8 $R4
  StrCpy $R6 0
  scan_loop:
    IntCmp $R6 $R8 mark_safe 0 mark_safe
    StrCpy $R7 $R4 1 $R6
    StrCmp $R7 ":" done
    StrCpy $R7 $R4 2 $R6
    StrCmp $R7 ".." done
    IntOp $R6 $R6 + 1
    Goto scan_loop

  mark_safe:
    StrCpy $R5 "1"

  done:
    Pop $R8
    Pop $R7
    Pop $R6
FunctionEnd

Section "Uninstall"
  Call un.CheckDedicatedSubdir
  StrCmp $R5 "1" check_marker
    MessageBox MB_ICONSTOP|MB_OK "Uninstall aborted: install directory is not a dedicated '${APP_SUBDIR_NAME}' folder."
    Abort

  check_marker:
  IfFileExists "$INSTDIR\MistakeBookSetup.exe" do_uninstall
    MessageBox MB_ICONSTOP|MB_OK "Uninstall aborted: MistakeBookSetup.exe was not found in $INSTDIR."
    Abort

  do_uninstall:
  Delete "$DESKTOP\错题本安装助手.lnk"
  Delete "$SMPROGRAMS\MistakeBook Setup\错题本安装助手.lnk"
  RMDir "$SMPROGRAMS\MistakeBook Setup"

  IfFileExists "$INSTDIR\${UNINSTALL_MANIFEST}" 0 missing_manifest
  ClearErrors
  FileOpen $R9 "$INSTDIR\${UNINSTALL_MANIFEST}" r
  IfErrors missing_manifest
    read_loop:
      ClearErrors
      FileReadUTF16LE $R9 $R2
      IfErrors read_done
      Call un.TrimCRLF
      StrCmp $R2 "" read_loop
      StrCpy $R3 $R2 2 0
      StrCpy $R4 $R2 "" 2
      Call un.IsSafeRelPath
      StrCmp $R5 "1" 0 read_loop
      StrCmp $R3 "F:" do_del_file
      StrCmp $R3 "D:" do_rm_dir
      Goto read_loop

    do_del_file:
      Delete "$INSTDIR\$R4"
      Goto read_loop

    do_rm_dir:
      RMDir "$INSTDIR\$R4"
      Goto read_loop

    read_done:
      FileClose $R9
      Goto cleanup_root

  missing_manifest:
    MessageBox MB_ICONEXCLAMATION|MB_OK "Uninstall manifest (${UNINSTALL_MANIFEST}) not found. Only core installer artifacts will be removed."

  cleanup_root:
  Delete "$INSTDIR\${UNINSTALL_MANIFEST}"
  Delete "$INSTDIR\Uninstall.exe"
  ; Non-recursive RMDir ensures unrelated user files are never wiped.
  RMDir "$INSTDIR"

  DeleteRegKey HKCU "Software\HuangRichy\MistakeBookSetup"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\MistakeBookSetup"
SectionEnd
