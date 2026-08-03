import React from "react";
import ReactDOM from "react-dom/client";
import { isTauri } from "@tauri-apps/api/core";
import App from "./App";
import NotificationWindow from "./NotificationWindow";

const root = ReactDOM.createRoot(document.getElementById("root") as HTMLElement);

// Frontend нужен Vite во время разработки, но само приложение не должно
// работать как обычный сайт при открытии dev-адреса в браузере.
root.render(
  isTauri() ? (
    <React.StrictMode>
      {new URLSearchParams(window.location.search).get("notification") === "1" ? (
        <NotificationWindow />
      ) : (
        <App />
      )}
    </React.StrictMode>
  ) : (
    <main style={{ padding: 24, fontFamily: "system-ui, sans-serif" }}>
      Это приложение можно запустить только через Fartales.
    </main>
  )
);
