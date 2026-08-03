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
    Goto fartales_uninstall_data_done

  fartales_keep_user_data:
    DetailPrint "Данные Fartales сохранены."

  fartales_uninstall_data_done:
!macroend
