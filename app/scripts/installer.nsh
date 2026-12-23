; The ARM64 installer holds no x64 program. Run on an x64 PC it would install nothing, over an install that works,
; so it stops before touching anything. The x64 installer is left as it is: it also runs on ARM64.
!macro customInit
  !ifdef APP_ARM64
    !ifndef APP_64
      ${IfNot} ${IsNativeARM64}
        MessageBox MB_OK|MB_ICONSTOP "This installer is for PCs with an ARM64 processor. Download the x64 installer instead." /SD IDOK
        SetErrorLevel 1
        Quit
      ${EndIf}
    !endif
  !endif
!macroend
