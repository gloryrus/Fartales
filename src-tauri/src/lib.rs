use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Manager, PhysicalPosition, PhysicalSize,
};
use tauri_plugin_fs::FsExt;

fn reveal_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

#[tauri::command]
fn show_main_window(app: tauri::AppHandle) {
    reveal_main_window(&app);
}

fn conceal_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.hide();
    }
}

fn toggle_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        if window.is_visible().unwrap_or(false) {
            let _ = window.hide();
        } else {
            reveal_main_window(app);
        }
    }
}

#[tauri::command]
fn hide_main_window(app: tauri::AppHandle) {
    conceal_main_window(&app);
}

#[tauri::command]
fn show_notification_window(app: tauri::AppHandle, height: f64) -> Result<(), String> {
    let main = app
        .get_webview_window("main")
        .ok_or_else(|| "Главное окно не найдено".to_string())?;
    let notification = app
        .get_webview_window("notification")
        .ok_or_else(|| "Окно уведомлений не найдено".to_string())?;
    let monitor = main
        .current_monitor()
        .map_err(|error| error.to_string())?
        .or_else(|| app.primary_monitor().ok().flatten())
        .ok_or_else(|| "Монитор не найден".to_string())?;

    let scale = monitor.scale_factor();
    let width_px = (360.0 * scale).round().max(1.0) as u32;
    let height_px = (height.clamp(150.0, 560.0) * scale).round().max(1.0) as u32;
    let margin_px = (18.0 * scale).round() as i32;
    // Дополнительный нижний отступ оставляет окно выше панели задач Windows.
    let bottom_px = (58.0 * scale).round() as i32;
    let monitor_pos = monitor.position();
    let monitor_size = monitor.size();
    // Окно уведомлений располагается у правого края выбранного монитора.
    let x = monitor_pos.x
        + monitor_size.width as i32
        - width_px as i32
        - margin_px;
    let y = monitor_pos.y
        + monitor_size.height as i32
        - height_px as i32
        - bottom_px;

    notification
        .set_size(PhysicalSize::new(width_px, height_px))
        .map_err(|error| error.to_string())?;
    notification
        .set_position(PhysicalPosition::new(x, y))
        .map_err(|error| error.to_string())?;
    notification
        .set_always_on_top(true)
        .map_err(|error| error.to_string())?;
    notification.show().map_err(|error| error.to_string())?;
    Ok(())
}

#[tauri::command]
fn hide_notification_window(app: tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("notification") {
        let _ = window.hide();
    }
}

// Windows 11 Snap Layouts для кастомного HTML title-bar.
#[cfg(target_os = "windows")]
mod win_snap {
    use std::sync::Mutex;
    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
    use windows::Win32::Graphics::Dwm::{DwmDefWindowProc, DwmExtendFrameIntoClientArea};
    use windows::Win32::Graphics::Gdi::ScreenToClient;
    use windows::Win32::UI::Controls::MARGINS;
    use windows::Win32::UI::HiDpi::GetDpiForWindow;
    use windows::Win32::UI::Shell::{DefSubclassProc, SetWindowSubclass};
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        TrackMouseEvent, TME_HOVER, TME_LEAVE, TME_NONCLIENT, TRACKMOUSEEVENT,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        GetClientRect, GetWindowLongW, IsZoomed, SetWindowLongW, SetWindowPos, ShowWindow,
        GWL_STYLE, HTBOTTOM, HTBOTTOMLEFT, HTBOTTOMRIGHT, HTLEFT, HTMAXBUTTON, HTRIGHT, HTTOP,
        HTTOPLEFT, HTTOPRIGHT, SW_MAXIMIZE, SW_RESTORE, SWP_FRAMECHANGED, SWP_NOACTIVATE,
        SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, WM_NCCALCSIZE, WM_NCHITTEST, WM_NCLBUTTONDOWN,
        WM_NCLBUTTONUP, WM_NCMOUSEMOVE, WS_CAPTION, WS_MAXIMIZEBOX, WS_MINIMIZEBOX,
        WS_SYSMENU, WS_THICKFRAME,
    };

    static MAX_RECT: Mutex<Option<RECT>> = Mutex::new(None);
    const SNAP_SUBCLASS_ID: usize = 0xFA_47_A1_E5;

    pub fn set_rect(x: i32, y: i32, w: i32, h: i32) {
        if let Ok(mut rect) = MAX_RECT.lock() {
            *rect = Some(RECT {
                left: x,
                top: y,
                right: x + w,
                bottom: y + h,
            });
        }
    }

    unsafe fn point_is_over_max_button(hwnd: HWND, pt: POINT) -> bool {
        // Основная зона, измеренная непосредственно из HTML-кнопки.
        if let Ok(rect_guard) = MAX_RECT.lock() {
            if let Some(rect) = *rect_guard {
                if pt.x >= rect.left
                    && pt.x < rect.right
                    && pt.y >= rect.top
                    && pt.y < rect.bottom
                {
                    return true;
                }
            }
        }

        // Резервная нативная зона: кнопки имеют ширину 46 CSS px, title-bar — 32 px.
        // Это позволяет HTMAXBUTTON работать даже если frontend-команда ещё не пришла.
        let mut client = RECT::default();
        if GetClientRect(hwnd, &mut client).is_ok() {
            let scale = GetDpiForWindow(hwnd).max(96) as f32 / 96.0;
            let button_width = (46.0 * scale).round() as i32;
            let title_height = (32.0 * scale).round() as i32;
            let left = client.right - button_width * 2;
            let right = client.right - button_width;
            return pt.x >= left && pt.x < right && pt.y >= 0 && pt.y < title_height;
        }

        false
    }

    unsafe fn resize_hit_test(hwnd: HWND, pt: POINT) -> Option<isize> {
        // WM_NCCALCSIZE убирает нативную рамку, поэтому возвращаем Windows
        // resize-коды вручную для четырёх сторон и четырёх углов.
        if IsZoomed(hwnd).as_bool() {
            return None;
        }
        let mut client = RECT::default();
        if GetClientRect(hwnd, &mut client).is_err() {
            return None;
        }
        let scale = GetDpiForWindow(hwnd).max(96) as f32 / 96.0;
        let border = (7.0 * scale).round() as i32;
        let left = pt.x >= client.left && pt.x < client.left + border;
        let right = pt.x < client.right && pt.x >= client.right - border;
        let top = pt.y >= client.top && pt.y < client.top + border;
        let bottom = pt.y < client.bottom && pt.y >= client.bottom - border;

        if top && left {
            Some(HTTOPLEFT as isize)
        } else if top && right {
            Some(HTTOPRIGHT as isize)
        } else if bottom && left {
            Some(HTBOTTOMLEFT as isize)
        } else if bottom && right {
            Some(HTBOTTOMRIGHT as isize)
        } else if left {
            Some(HTLEFT as isize)
        } else if right {
            Some(HTRIGHT as isize)
        } else if top {
            Some(HTTOP as isize)
        } else if bottom {
            Some(HTBOTTOM as isize)
        } else {
            None
        }
    }

    unsafe extern "system" fn subclass_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        _subclass_id: usize,
        _ref_data: usize,
    ) -> LRESULT {
        // Сохраняем WS_CAPTION для системной семантики, но не рисуем нативный title-bar.
        if msg == WM_NCCALCSIZE && wparam.0 != 0 {
            return LRESULT(0);
        }

        // Это главный сигнал Windows 11: под курсором настоящая maximize-кнопка.
        if msg == WM_NCHITTEST {
            let packed = lparam.0 as u32;
            let mut pt = POINT {
                x: (packed & 0xFFFF) as i16 as i32,
                y: ((packed >> 16) & 0xFFFF) as i16 as i32,
            };
            let _ = ScreenToClient(hwnd, &mut pt);
            if let Some(hit) = resize_hit_test(hwnd, pt) {
                return LRESULT(hit);
            }
            if point_is_over_max_button(hwnd, pt) {
                return LRESULT(HTMAXBUTTON as isize);
            }
            return DefSubclassProc(hwnd, msg, wparam, lparam);
        }

        // Клик обрабатываем ДО DwmDefWindowProc. DWM может пометить сообщение
        // обработанным, не выполнив maximize для кастомной HTML-кнопки.
        if msg == WM_NCLBUTTONDOWN && wparam.0 == HTMAXBUTTON as usize {
            return LRESULT(0);
        }
        if msg == WM_NCLBUTTONUP && wparam.0 == HTMAXBUTTON as usize {
            if IsZoomed(hwnd).as_bool() {
                let _ = ShowWindow(hwnd, SW_RESTORE);
            } else {
                let _ = ShowWindow(hwnd, SW_MAXIMIZE);
            }
            return LRESULT(0);
        }

        // DWM показывает штатный Snap Layouts после NC-hover над HTMAXBUTTON.
        if msg == WM_NCMOUSEMOVE {
            let mut tracking = TRACKMOUSEEVENT {
                cbSize: std::mem::size_of::<TRACKMOUSEEVENT>() as u32,
                dwFlags: TME_LEAVE | TME_NONCLIENT | TME_HOVER,
                hwndTrack: hwnd,
                dwHoverTime: u32::MAX,
            };
            let _ = TrackMouseEvent(&mut tracking);

            // DWM рисует системный flyout, а DefSubclassProc продолжает штатную
            // обработку caption/maximize области. Для hover нужны обе цепочки.
            let mut dwm_result = LRESULT(0);
            let _ = DwmDefWindowProc(hwnd, msg, wparam, lparam, &mut dwm_result);
            return DefSubclassProc(hwnd, msg, wparam, lparam);
        }

        let mut dwm_result = LRESULT(0);
        if DwmDefWindowProc(hwnd, msg, wparam, lparam, &mut dwm_result).as_bool() {
            return dwm_result;
        }

        DefSubclassProc(hwnd, msg, wparam, lparam)
    }

    pub fn install(hwnd_raw: isize) {
        unsafe {
            let hwnd = HWND(hwnd_raw as *mut _);

            // SetWindowSubclass не заменяет wndproc Tauri/WebView и не теряется,
            // когда внутренний обработчик окна обновляется.
            if !SetWindowSubclass(hwnd, Some(subclass_proc), SNAP_SUBCLASS_ID, 0).as_bool() {
                return;
            }

            // Windows 11 требует caption/maximize/resizable style-биты для Snap Layouts.
            let old_style = GetWindowLongW(hwnd, GWL_STYLE) as u32;
            let required_style = WS_CAPTION.0
                | WS_THICKFRAME.0
                | WS_MAXIMIZEBOX.0
                | WS_MINIMIZEBOX.0
                | WS_SYSMENU.0;
            let _ = SetWindowLongW(hwnd, GWL_STYLE, (old_style | required_style) as i32);

            let margins = MARGINS {
                cxLeftWidth: 0,
                cxRightWidth: 0,
                cyTopHeight: 1,
                cyBottomHeight: 0,
            };
            let _ = DwmExtendFrameIntoClientArea(hwnd, &margins);

            let _ = SetWindowPos(
                hwnd,
                HWND::default(),
                0,
                0,
                0,
                0,
                SWP_FRAMECHANGED | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
            );
        }
    }
}

#[cfg(target_os = "windows")]
#[tauri::command]
fn set_max_button_rect(x: i32, y: i32, w: i32, h: i32) {
    win_snap::set_rect(x, y, w, h);
}

#[cfg(not(target_os = "windows"))]
#[tauri::command]
fn set_max_button_rect(_x: i32, _y: i32, _w: i32, _h: i32) {}

#[tauri::command]
fn allow_storage_path(app: tauri::AppHandle, path: String) -> Result<(), String> {
    app.fs_scope()
        .allow_directory(&path, true)
        .map_err(|error| error.to_string())?;
    app.asset_protocol_scope()
        .allow_directory(&path, true)
        .map_err(|error| error.to_string())?;
    Ok(())
}

#[cfg(target_os = "windows")]
const STARTUP_RUN_KEY: &str =
    r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
#[cfg(target_os = "windows")]
const STARTUP_APPROVED_KEY: &str =
    r"HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";
#[cfg(target_os = "windows")]
const STARTUP_VALUE_NAME: &str = "Fartales";

#[cfg(target_os = "windows")]
fn reg_command() -> std::process::Command {
    use std::os::windows::process::CommandExt;

    let mut command = std::process::Command::new("reg.exe");
    // Не показываем консольное окно при работе из GUI-приложения.
    command.creation_flags(0x0800_0000);
    command
}

#[cfg(target_os = "windows")]
fn registry_value_exists(key: &str, value_name: &str) -> Result<bool, String> {
    let output = reg_command()
        .args(["query", key, "/v", value_name])
        .output()
        .map_err(|error| error.to_string())?;
    Ok(output.status.success())
}

#[cfg(target_os = "windows")]
fn startup_disabled_in_task_manager() -> Result<bool, String> {
    let output = reg_command()
        .args(["query", STARTUP_APPROVED_KEY, "/v", STARTUP_VALUE_NAME])
        .output()
        .map_err(|error| error.to_string())?;
    if !output.status.success() {
        return Ok(false);
    }

    let text = String::from_utf8_lossy(&output.stdout);
    let state = text
        .lines()
        .find(|line| line.split_whitespace().next() == Some(STARTUP_VALUE_NAME))
        .and_then(|line| line.split_whitespace().last())
        .unwrap_or("")
        .to_ascii_uppercase();
    // 03 — отключено пользователем, 07 — отключено политикой Windows.
    Ok(state.starts_with("03") || state.starts_with("07"))
}

#[cfg(target_os = "windows")]
fn clear_startup_approval() {
    let _ = reg_command()
        .args([
            "delete",
            STARTUP_APPROVED_KEY,
            "/v",
            STARTUP_VALUE_NAME,
            "/f",
        ])
        .output();
}

#[cfg(target_os = "windows")]
#[tauri::command]
fn startup_is_enabled() -> Result<bool, String> {
    if !registry_value_exists(STARTUP_RUN_KEY, STARTUP_VALUE_NAME)? {
        return Ok(false);
    }
    Ok(!startup_disabled_in_task_manager()?)
}

#[cfg(not(target_os = "windows"))]
#[tauri::command]
fn startup_is_enabled() -> Result<bool, String> {
    Ok(false)
}

#[cfg(target_os = "windows")]
#[tauri::command]
fn set_startup_enabled(enabled: bool) -> Result<(), String> {
    if enabled {
        let executable = std::env::current_exe().map_err(|error| error.to_string())?;
        let command_line = format!("\"{}\" --startup", executable.display());
        let output = reg_command()
            .arg("add")
            .arg(STARTUP_RUN_KEY)
            .arg("/v")
            .arg(STARTUP_VALUE_NAME)
            .arg("/t")
            .arg("REG_SZ")
            .arg("/d")
            .arg(command_line)
            .arg("/f")
            .output()
            .map_err(|error| error.to_string())?;
        if !output.status.success() {
            return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
        }
        // Если пользователь раньше отключил запись в Диспетчере задач,
        // удаляем флаг StartupApproved, чтобы кнопка приложения включала её снова.
        clear_startup_approval();
    } else {
        if registry_value_exists(STARTUP_RUN_KEY, STARTUP_VALUE_NAME)? {
            let output = reg_command()
                .args([
                    "delete",
                    STARTUP_RUN_KEY,
                    "/v",
                    STARTUP_VALUE_NAME,
                    "/f",
                ])
                .output()
                .map_err(|error| error.to_string())?;
            if !output.status.success() {
                return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
            }
        }
        clear_startup_approval();
    }
    Ok(())
}

#[cfg(not(target_os = "windows"))]
#[tauri::command]
fn set_startup_enabled(_enabled: bool) -> Result<(), String> {
    Err("Автозапуск поддерживается только в Windows".to_string())
}

#[cfg(target_os = "windows")]
fn ensure_single_instance() -> bool {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{GetLastError, ERROR_ALREADY_EXISTS};
    use windows::Win32::System::Threading::CreateMutexW;
    use windows::Win32::UI::WindowsAndMessaging::{FindWindowW, SetForegroundWindow, ShowWindow, SW_RESTORE};
    let mutex_name: Vec<u16> = "Local\\Fartales.SingleInstance.v1\0".encode_utf16().collect();
    unsafe {
        let handle = CreateMutexW(None, true, PCWSTR(mutex_name.as_ptr()));
        if handle.is_err() { return true; }
        if GetLastError() == ERROR_ALREADY_EXISTS {
            let title: Vec<u16> = "Fartales\0".encode_utf16().collect();
            if let Ok(window) = FindWindowW(PCWSTR::null(), PCWSTR(title.as_ptr())) {
                if !window.is_invalid() {
                    let _ = ShowWindow(window, SW_RESTORE);
                    let _ = SetForegroundWindow(window);
                }
            }
            return false;
        }
        // Mutex должен жить до завершения процесса.
        std::mem::forget(handle);
        true
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "windows")]
    if !ensure_single_instance() {
        return;
    }

    let launched_from_startup =
        std::env::args_os().any(|arg| arg == std::ffi::OsStr::new("--startup"));

    tauri::Builder::default()
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(move |app| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_resizable(true);
                let _ = window.set_maximizable(true);
                let _ = window.set_minimizable(true);

                // Закрытие окна и Alt+F4 скрывают приложение в трей. Полный
                // выход доступен из меню значка в трее.
                let close_window = window.clone();
                window.on_window_event(move |event| {
                    if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                        api.prevent_close();
                        let _ = close_window.hide();
                    }
                });

                #[cfg(target_os = "windows")]
                if let Ok(hwnd) = window.hwnd() {
                    win_snap::install(hwnd.0 as isize);
                }

                // Автозагрузка запускает приложение сразу в трей, обычный
                // ручной запуск по-прежнему показывает главное окно.
                if launched_from_startup {
                    let _ = window.hide();
                }
            }

            let open_item = MenuItem::with_id(
                app,
                "open",
                "Открыть Fartales",
                true,
                None::<&str>,
            )?;
            let hide_item = MenuItem::with_id(
                app,
                "hide",
                "Скрыть Fartales",
                true,
                None::<&str>,
            )?;
            let quit_item = MenuItem::with_id(
                app,
                "quit",
                "Выйти",
                true,
                None::<&str>,
            )?;
            let tray_menu = Menu::with_items(app, &[&open_item, &hide_item, &quit_item])?;
            TrayIconBuilder::new()
                .icon(
                    app.default_window_icon()
                        .expect("Иконка приложения не найдена")
                        .clone(),
                )
                .tooltip("Fartales")
                .menu(&tray_menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => reveal_main_window(app),
                    "hide" => conceal_main_window(app),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        toggle_main_window(tray.app_handle());
                    }
                })
                .build(app)?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            set_max_button_rect,
            allow_storage_path,
            show_main_window,
            hide_main_window,
            show_notification_window,
            hide_notification_window,
            startup_is_enabled,
            set_startup_enabled
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
