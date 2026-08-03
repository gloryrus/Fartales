# Полупрозрачная («стеклянная») тема — включение реальной прозрачности

В этом архиве лежит только фронтенд (Vite + React). CSS уже готов к прозрачности:
в теме «🫧 Полупрозрачная» фон окна прозрачный, а панели — полупрозрачное матовое стекло.

Но CSS **не может** сделать само окно прозрачным — это делается на уровне Tauri (Rust).
Без шагов ниже окно останется на непрозрачном фоне, и стекла видно не будет.

Применяется в папке `src-tauri` (её нет в архиве, она у тебя в проекте).

## 1. tauri.conf.json — включить прозрачное окно

В `src-tauri/tauri.conf.json` в описании окна (`app.windows[0]`) добавь `"transparent": true`
и (для Windows) эффект акрила/mica:

```json
{
  "app": {
    "windows": [
      {
        "title": "Fartales",
        "width": 1024,
        "height": 640,
        "transparent": true,
        "decorations": true,
        "windowEffects": {
          "effects": ["acrylic", "mica", "blur"],
          "state": "active"
        }
      }
    ]
  }
}
```

- `"effects"` перечислены по приоритету: Windows 11 возьмёт `acrylic`/`mica`, старее — `blur`; macOS игнорирует лишнее.
- Если строка окна называется иначе — правь именно своё окно, ключ тот же.

### macOS
Для macOS вместо `acrylic` используется системный vibrancy. Можно оставить
`"effects": ["sidebar"]` или `["underWindowBackground"]` — подбери на вкус.

## 2. Windows: transparent требует macOSPrivateApi=false и корректного билда

На Windows прозрачность через `windowEffects` работает из коробки в Tauri v2.
Если эффект не применяется, поставь плагин vibrancy в Rust:

`src-tauri/Cargo.toml`:
```toml
[dependencies]
window-vibrancy = "0.5"
```

`src-tauri/src/lib.rs` (или `main.rs`) в `setup`:
```rust
use tauri::Manager;
#[cfg(target_os = "windows")]
use window_vibrancy::apply_acrylic;
#[cfg(target_os = "macos")]
use window_vibrancy::{apply_vibrancy, NSVisualEffectMaterial};

tauri::Builder::default()
    .setup(|app| {
        let window = app.get_webview_window("main").unwrap();
        #[cfg(target_os = "windows")]
        apply_acrylic(&window, Some((18, 18, 30, 125))).ok();
        #[cfg(target_os = "macos")]
        apply_vibrancy(&window, NSVisualEffectMaterial::HudWindow, None, None).ok();
        Ok(())
    })
    // ... остальной билдер
```

Последнее число в `apply_acrylic` (125) — прозрачность тонировки: меньше = прозрачнее.

## 3. Готово

После пересборки (`npm run tauri dev` / `build`) выбери в настройках тему
«🫧 Полупрозрачная» — за окном будет виден рабочий стол с размытием, а панели
останутся матовым стеклом.

Если хочешь ещё прозрачнее — уменьши альфу у `--bg` / `--editor-bg`
в блоке `[data-theme="glass"]` в `src/App.css`.
