; Saydra Link NSIS 升级安装目录保持脚本
; 首次安装（或用户自定义 D 盘目录）后持久化 InstallDir 到 HKCU\Software\SaydraLink；
; 后续静默更新（/S）或覆盖安装时优先还原原安装目录，确保始终保留现有 D 盘位置。

!macro customInit
  ReadRegStr $0 HKCU "Software\SaydraLink" "InstallDir"
  StrCmp $0 "" +2 0
    StrCpy $INSTDIR $0
!macroend

!macro customInstall
  WriteRegStr HKCU "Software\SaydraLink" "InstallDir" "$INSTDIR"
!macroend

!macro customUnInstall
  DeleteRegKey HKCU "Software\SaydraLink"
!macroend
