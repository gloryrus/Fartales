import { useEffect, useState } from "react";
import { emit, listen } from "@tauri-apps/api/event";
import "./App.css";

export type NotificationPayload = {
  id: string;
  noteId: string;
  text: string;
  noteTitle: string;
  date: string;
  time: string;
};

type NotificationAction = {
  action: "dismiss" | "open" | "done";
  id: string;
};

function applySavedTheme() {
  const saved = localStorage.getItem("theme");
  const theme =
    saved === "light" || saved === "dark"
      ? saved
      : window.matchMedia("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light";
  document.documentElement.dataset.theme = theme;
}

export default function NotificationWindow() {
  const [items, setItems] = useState<NotificationPayload[]>([]);

  useEffect(() => {
    document.documentElement.classList.add("notification-document");
    applySavedTheme();
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const onTheme = () => applySavedTheme();
    media.addEventListener("change", onTheme);
    window.addEventListener("storage", onTheme);
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listen<NotificationPayload[]>("notification:update", (event) => {
      if (!disposed) setItems(event.payload);
    }).then((stop) => {
      if (disposed) stop();
      else {
        unlisten = stop;
        void emit("notification:ready");
      }
    });
    return () => {
      disposed = true;
      unlisten?.();
      media.removeEventListener("change", onTheme);
      window.removeEventListener("storage", onTheme);
      document.documentElement.classList.remove("notification-document");
    };
  }, []);

  const send = (action: NotificationAction["action"], id: string) => {
    // Убираем карточку сразу, не ожидая межоконного события.
    setItems((current) => current.filter((item) => item.id !== id));
    void emit<NotificationAction>("notification:action", { action, id });
  };

  return (
    <div className="notification-window">
      <div className="notif-stack screen-notif-stack">
        {items.map((item) => (
          <div className="notif-card" key={item.id}>
            <div className="notif-head">
              <span className="notif-time">{item.time}</span>
              <span className="notif-date">{item.date}</span>
              <button
                className="icon-btn notif-close"
                title="Закрыть уведомление"
                onClick={() => send("dismiss", item.id)}
              >
                ✕
              </button>
            </div>
            <div className="notif-text">{item.text || "Напоминание"}</div>
            <div className="notif-note">{item.noteTitle || "Без названия"}</div>
            <div className="notif-actions">
              <button
                className="settings-action"
                onClick={() => send("open", item.id)}
              >
                Открыть
              </button>
              <button
                className="settings-action"
                onClick={() => send("done", item.id)}
              >
                Готово
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
