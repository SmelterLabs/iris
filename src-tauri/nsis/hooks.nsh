; Iris registers its name and icon for Windows notifications when it runs (src/toasts.rs).
; Take that back when Iris is removed, and keep it when it is only updated.
!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
    DeleteRegKey HKCU "Software\Classes\AppUserModelId\${BUNDLEID}"
    Delete "$LOCALAPPDATA\${BUNDLEID}\notification-icon.png"
  ${EndIf}
!macroend
