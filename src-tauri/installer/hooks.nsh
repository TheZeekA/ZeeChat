; ZeeChat NSIS installer hooks (bundle.windows.nsis.installerHooks).
;
; Tauri !includes this file near the top of its installer.nsi, before the MUI2
; pages are declared, so besides the NSIS_HOOK_* macros it can register MUI2
; custom functions.
;
; Smooth branding bitmaps on DPI-scaled displays
; ----------------------------------------------
; The installer is DPI aware (PerMonitorV2). MUI2 sizes the sidebar and header
; controls in dialog units, so on a 150% display the sidebar control is about
; 246x471 px, and MUI2 fills it with LoadImage(LR_LOADFROMFILE + resize), which
; resamples nearest-neighbour: the logo comes out blocky.
;
; The shipped bitmaps are rendered at 3x (scripts/installer-bitmaps.py) and,
; once the controls exist, re-rendered here to the exact control size with
; StretchBlt HALFTONE (a box filter), then swapped into the control:
;
;  - header:  MUI_CUSTOMFUNCTION_GUIINIT / UNGUIINIT, control 1046 of the
;             outer dialog, which MUI2 has already filled by then.
;  - welcome: MUI_PAGE_CUSTOMFUNCTION_SHOW, consumed by Tauri's MUI_PAGE_WELCOME
;             (the first page declared after this include). The re-rendered
;             image is also written back over $PLUGINSDIR\modern-wizard.bmp so
;             the finish page, whose SHOW hook cannot be reached from here,
;             loads an exact-size bitmap and MUI2's stretch is a 1:1 copy.

!define ZEE_STM_SETIMAGE 0x0172
!define ZEE_SS_TYPEMASK 0x0F
!define ZEE_SS_BITMAP 14
!define ZEE_STRETCH_HALFTONE 4
!define ZEE_SRCCOPY 0x00CC0020
!define ZEE_LR_LOADFROMFILE 0x10
!define ZEE_GWL_STYLE -16

!macro ZEE_SMOOTH_IMAGE_FUNCTIONS UN

; Re-render a bitmap file into a static control at the control's exact size.
;   Push "<path to write the re-rendered 24-bit BMP to, or an empty string>"
;   Push "<source .bmp path>"
;   Push <static control hwnd>
;   Call ${UN}ZeeSmoothImage
Function ${UN}ZeeSmoothImage
  Exch $R0            ; control hwnd
  Exch
  Exch $R1            ; source path
  Exch 2
  Exch $R2            ; write-back path
  Push $R3
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  Push $7
  Push $8
  Push $9

  ; Target size: the control's client area.
  System::Call '*(i, i, i, i) p .r0'
  System::Call 'user32::GetClientRect(p R0, p r0)'
  System::Call '*$0(i, i, i .r1, i .r2)'
  System::Free $0
  ${If} $1 < 1
  ${OrIf} $2 < 1
    Goto zee_done
  ${EndIf}

  ; Source bitmap at its native size.
  System::Call 'user32::LoadImage(p 0, t R1, i 0, i 0, i 0, i ${ZEE_LR_LOADFROMFILE}) p .r3'
  ${If} $3 P= 0
    Goto zee_done
  ${EndIf}
  System::Call '*(i, i, i, i, &i2, &i2, p, p) p .r6'
  System::Call 'gdi32::GetObject(p r3, i 32, p r6)'
  System::Call '*$6(i, i .r4, i .r5)'
  System::Free $6

  ; 24-bit DIB section of the target size, so the pixels can also be saved.
  System::Call 'user32::GetDC(p 0) p .r6'
  System::Call 'gdi32::CreateCompatibleDC(p r6) p .r7'
  System::Call 'gdi32::CreateCompatibleDC(p r6) p .r8'
  System::Call '*(i 40, i r1, i r2, &i2 1, &i2 24, i 0, i 0, i 0, i 0, i 0, i 0) p .r9'
  System::Call 'gdi32::CreateDIBSection(p r6, p r9, i 0, *p .R3, p 0, i 0) p .r0'
  ${If} $0 P<> 0
    System::Call 'gdi32::SelectObject(p r8, p r0) p .s'
    System::Call 'gdi32::SelectObject(p r7, p r3) p .s'
    System::Call 'gdi32::SetStretchBltMode(p r8, i ${ZEE_STRETCH_HALFTONE})'
    System::Call 'gdi32::SetBrushOrgEx(p r8, i 0, i 0, p 0)'
    System::Call 'gdi32::StretchBlt(p r8, i 0, i 0, i r1, i r2, p r7, i 0, i 0, i r4, i r5, i ${ZEE_SRCCOPY})'
    System::Call 'gdi32::GdiFlush()'
    Pop $4
    System::Call 'gdi32::SelectObject(p r7, p r4)'
    Pop $4
    System::Call 'gdi32::SelectObject(p r8, p r4)'
  ${EndIf}
  System::Call 'gdi32::DeleteObject(p r3)'
  System::Call 'gdi32::DeleteDC(p r7)'
  System::Call 'gdi32::DeleteDC(p r8)'
  System::Call 'user32::ReleaseDC(p 0, p r6)'
  ${If} $0 P= 0
    System::Free $9
    Goto zee_done
  ${EndIf}

  ; Swap the new bitmap into the control and drop the stretched one.
  SendMessage $R0 ${ZEE_STM_SETIMAGE} 0 $0 $3
  ${If} $3 P<> 0
    System::Call 'gdi32::DeleteObject(p r3)'
  ${EndIf}

  ; Optionally persist it as a BMP file (file header + info header + bottom-up rows).
  ${If} $R2 != ""
    IntOp $4 $1 * 3
    IntOp $4 $4 + 3
    IntOp $4 $4 & -4          ; DWORD-aligned stride
    IntOp $5 $4 * $2          ; pixel bytes
    IntOp $3 $5 + 54          ; file size
    System::Call '*(&i2 0x4D42, i r3, &i2 0, &i2 0, i 54) p .r7'
    ClearErrors
    FileOpen $8 $R2 w
    ${IfNot} ${Errors}
      System::Call 'kernel32::WriteFile(p r8, p r7, i 14, *i .r6, p 0)'
      System::Call 'kernel32::WriteFile(p r8, p r9, i 40, *i .r6, p 0)'
      System::Call 'kernel32::WriteFile(p r8, p R3, i r5, *i .r6, p 0)'
      FileClose $8
    ${EndIf}
    System::Free $7
  ${EndIf}
  System::Free $9

zee_done:
  Pop $9
  Pop $8
  Pop $7
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
  Pop $R3
  Pop $R2
  Pop $R0
  Pop $R1
FunctionEnd

; Header bitmap of the outer dialog, after MUI2's own (stretched) load.
Function ${UN}ZeeGuiInit
  Push $0
  GetDlgItem $0 $HWNDPARENT 1046
  ${If} $0 P<> 0
    Push ""
    Push "$PLUGINSDIR\modern-header.bmp"
    Push $0
    Call ${UN}ZeeSmoothImage
  ${EndIf}
  Pop $0
FunctionEnd

!macroend

!insertmacro ZEE_SMOOTH_IMAGE_FUNCTIONS ""
!insertmacro ZEE_SMOOTH_IMAGE_FUNCTIONS "un."

; Welcome page sidebar: the image is the first control nsDialogs creates (1200).
Function ZeeWelcomeShow
  Push $0
  Push $1
  FindWindow $0 "#32770" "" $HWNDPARENT
  GetDlgItem $0 $0 1200
  ${If} $0 P<> 0
    System::Call 'user32::GetWindowLong(p r0, i ${ZEE_GWL_STYLE}) i .r1'
    IntOp $1 $1 & ${ZEE_SS_TYPEMASK}
    ${If} $1 = ${ZEE_SS_BITMAP}
      Push "$PLUGINSDIR\modern-wizard.bmp"
      Push "$PLUGINSDIR\modern-wizard.bmp"
      Push $0
      Call ZeeSmoothImage
    ${EndIf}
  ${EndIf}
  Pop $1
  Pop $0
FunctionEnd

!define MUI_CUSTOMFUNCTION_GUIINIT ZeeGuiInit
!define MUI_CUSTOMFUNCTION_UNGUIINIT un.ZeeGuiInit
; Picked up by the next MUI_PAGE_* Tauri declares, which is MUI_PAGE_WELCOME.
!define MUI_PAGE_CUSTOMFUNCTION_SHOW ZeeWelcomeShow

; Credential Manager cleanup
; --------------------------
; API keys, extra-header values and MCP environment variables live in Windows
; Credential Manager as generic credentials named "<key>.ZeeChat" (keyring
; crate: "<user>.<service>"). When the user ticks Tauri's "Delete the
; application data" box, remove them together with the data folder, so no
; tokens are left behind after an uninstall. Updates never reach this branch.
;
;   Push "<CredEnumerateW filter, e.g. *.ZeeChat>"
;   Call un.ZeeDeleteCredentials
Function un.ZeeDeleteCredentials
  Exch $R0            ; filter
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  Push $7

  ; CredEnumerateW(filter, 0, &count, &PCREDENTIALW*) -> BOOL
  System::Call 'advapi32::CredEnumerateW(w R0, i 0, *i .r0, *p .r1) i .r2'
  ${If} $2 <> 0
    StrCpy $3 0
    ${While} $3 < $0
      IntOp $4 $3 * ${NSIS_PTR_SIZE}
      IntPtrOp $4 $1 + $4
      System::Call '*$4(p .r5)'              ; PCREDENTIALW
      System::Call '*$5(i, i .r6, w .r7)'    ; Flags, Type, TargetName
      System::Call 'advapi32::CredDeleteW(w r7, i r6, i 0)'
      IntOp $3 $3 + 1
    ${EndWhile}
    System::Call 'advapi32::CredFree(p r1)'
  ${EndIf}

  Pop $7
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
  Pop $R0
FunctionEnd

; Terminal command on the PATH
; ---------------------------
; <install dir>\cli holds the terminal program (zeechat.exe) and its backend
; (zeechat-host.exe); that folder, and only it, goes on the machine PATH, so
; `zeechat` in a terminal never resolves to the windowed app. The edit is done
; by zeechat-host.exe, not with NSIS string operations: NSIS strings are cut at
; NSIS_MAX_STRLEN, which is a known way to wipe a long PATH. It is idempotent,
; keeps REG_EXPAND_SZ and broadcasts WM_SETTINGCHANGE. nsExec runs the console
; program without flashing a console window; its exit code is only logged, as
; a PATH problem must not fail or roll back the desktop install.
; ZEE_PATH_EXTRA_ARGS is for the hook test harness only (it passes the
; debug-only --path-key); the shipped installer leaves it empty.
!ifndef ZEE_PATH_EXTRA_ARGS
  !define ZEE_PATH_EXTRA_ARGS ""
!endif

; Tauri only checks that the desktop exe is not running. The terminal program
; and its backend lock their files too, so check them (same prompt: close it
; or cancel) before files are copied over them on install / update.
!macro NSIS_HOOK_PREINSTALL
  !insertmacro CheckIfAppIsRunning "$INSTDIR\cli\zeechat.exe" "${PRODUCTNAME}"
  !insertmacro CheckIfAppIsRunning "$INSTDIR\cli\zeechat-host.exe" "${PRODUCTNAME}"
!macroend

!macro NSIS_HOOK_POSTINSTALL
  Push $0
  nsExec::ExecToLog '"$INSTDIR\cli\zeechat-host.exe" --add-to-path "$INSTDIR\cli"${ZEE_PATH_EXTRA_ARGS}'
  Pop $0
  ${If} $0 != "0"
    DetailPrint "Could not add $INSTDIR\cli to the PATH (zeechat-host: $0)."
  ${EndIf}
  Pop $0
!macroend

; Runs before the files are deleted (the exe must still exist). An update
; (/UPDATE) reinstalls into the same folder, so the entry stays.
; Tauri's "app is running" check (whose Cancel aborts the uninstall) comes
; after this hook, so it is done here first: a cancel then aborts before the
; PATH is touched, and Tauri's own check that follows is a no-op. The terminal
; executables are checked too, as they are deleted with the rest.
!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  !insertmacro CheckIfAppIsRunning "$INSTDIR\cli\zeechat.exe" "${PRODUCTNAME}"
  !insertmacro CheckIfAppIsRunning "$INSTDIR\cli\zeechat-host.exe" "${PRODUCTNAME}"
  ${If} $UpdateMode <> 1
    Push $0
    nsExec::ExecToLog '"$INSTDIR\cli\zeechat-host.exe" --remove-from-path "$INSTDIR\cli"${ZEE_PATH_EXTRA_ARGS}'
    Pop $0
    ${If} $0 != "0"
      DetailPrint "Could not remove $INSTDIR\cli from the PATH (zeechat-host: $0)."
    ${EndIf}
    Pop $0
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIf} $UpdateMode <> 1
    Push "*.ZeeChat"
    Call un.ZeeDeleteCredentials
  ${EndIf}
!macroend
