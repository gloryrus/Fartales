; Preserve portable user data while an installer updates application files.
!macro NSIS_HOOK_PREINSTALL
  RMDir /r "$TEMP\FartalesData.update"
  IfFileExists "$INSTDIR\FartalesData\*.*" 0 fartales_no_update_data
    CreateDirectory "$TEMP\FartalesData.update"
    nsExec::ExecToLog '"$COMSPEC" /C xcopy "$INSTDIR\FartalesData" "$TEMP\FartalesData.update\" /E /I /H /Y'
  fartales_no_update_data:
!macroend

!macro NSIS_HOOK_POSTINSTALL
  IfFileExists "$TEMP\FartalesData.update\*.*" 0 fartales_no_restore_data
    CreateDirectory "$INSTDIR\FartalesData"
    nsExec::ExecToLog '"$COMSPEC" /C xcopy "$TEMP\FartalesData.update" "$INSTDIR\FartalesData\" /E /I /H /Y'
    RMDir /r "$TEMP\FartalesData.update"
  fartales_no_restore_data:
!macroend

; Custom NSIS hooks for Fartales.
; User data is preserved by default. Deletion only happens after an explicit
; answer in the uninstaller.

!macro NSIS_HOOK_PREUNINSTALL
  MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON1 \
    "Сохранить заметки, вложения и настройки Fartales?$\r$\n$\r$\nНажмите «Да», чтобы оставить данные для будущей установки.$\r$\nНажмите «Нет», чтобы удалить все данные из стандартного хранилища." \
    IDYES fartales_keep_user_data IDNO fartales_delete_user_data

  fartales_delete_user_data:
    RMDir /r "$APPDATA\fartales"
    RMDir /r "$APPDATA\com.fartales"
    RMDir /r "$INSTDIR\FartalesData"
    Goto fartales_uninstall_data_done

  fartales_keep_user_data:
    DetailPrint "Данные Fartales сохранены."

  fartales_uninstall_data_done:
!macroend
