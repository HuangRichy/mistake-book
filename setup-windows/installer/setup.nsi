; NSIS Installer Script for MistakeBook Setup (Native WinUI 3, unpackaged self-contained x64)
; Produces: MistakeBook-Setup-v<VERSION>-Windows-x64-setup.exe

!ifndef VERSION
  !define VERSION "0.4.2-beta.1"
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

!define MUI_ICON "..\Assets\app.ico"
!define MUI_UNICON "..\Assets\app.ico"
!define MUI_ABORTWARNING

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\MistakeBookSetup.exe"
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "English"

Section "Install"
  SetOutPath "$INSTDIR"
  File /r "${PUBLISH_DIR}\*.*"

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

  WriteUninstaller "$INSTDIR\Uninstall.exe"
SectionEnd

Section "Uninstall"
  Delete "$DESKTOP\错题本安装助手.lnk"
  Delete "$SMPROGRAMS\MistakeBook Setup\错题本安装助手.lnk"
  RMDir "$SMPROGRAMS\MistakeBook Setup"
  RMDir /r "$INSTDIR"
  DeleteRegKey HKCU "Software\HuangRichy\MistakeBookSetup"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\MistakeBookSetup"
SectionEnd
