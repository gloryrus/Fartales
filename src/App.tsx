import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { open, save } from "@tauri-apps/plugin-dialog";
import {
  copyFile,
  exists,
  mkdir,
  readFile,
  readTextFile,
  remove,
  stat,
  writeFile,
  writeTextFile,
} from "@tauri-apps/plugin-fs";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { appDataDir, basename, dirname, extname, join } from "@tauri-apps/api/path";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { LogicalSize } from "@tauri-apps/api/dpi";
import "@google/model-viewer";
import "./App.css";
import type { NotificationPayload } from "./NotificationWindow";

const ModelViewer = "model-viewer" as any;

const IMAGE_EXTS = ["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg"];
const VIDEO_EXTS = ["mp4", "webm", "mov"];
const MODEL_EXTS = ["glb", "gltf"];
const AUDIO_EXTS = ["mp3", "wav", "ogg", "m4a", "flac", "aac"];

type MediaKind = "image" | "video" | "model" | "audio";

function kindForPath(p: string): MediaKind | null {
  const ext = p.split(".").pop()?.toLowerCase() ?? "";
  if (IMAGE_EXTS.includes(ext)) return "image";
  if (VIDEO_EXTS.includes(ext)) return "video";
  if (MODEL_EXTS.includes(ext)) return "model";
  if (AUDIO_EXTS.includes(ext)) return "audio";
  return null;
}

// ---- шифрование (AES-GCM 256 + PBKDF2) ----
const ENC_PREFIX = "FARTALES-ENC-v1:";
const PBKDF2_ITERATIONS = 600_000;
const MAX_IMPORT_BYTES = 512 * 1024 * 1024;
const MAX_ATTACHMENT_BYTES = 128 * 1024 * 1024;
const MAX_TOTAL_ATTACHMENT_BYTES = 256 * 1024 * 1024;
const MAX_BUNDLE_ATTACHMENTS = 2_000;
const MAX_IMPORTED_NOTES = 10_000;
const MAX_BLOCKS_PER_NOTE = 2_000;
const MAX_ITEMS_PER_BLOCK = 10_000;
// нулевой пробел (U+200B) — невидимый «якорь» курсора. Создаём его через
// fromCharCode, чтобы исходный код не зависел от невидимых символов
// (Notion вырезает U+200B из блоков кода).
const ZWSP = String.fromCharCode(0x200B);
const ZWSP_RE = new RegExp(ZWSP, "g");
// заметки ВСЕГДА зашифрованы; без пароля используется ключ по умолчанию
const DEFAULT_KEY = "fartales::default-local-key::v1";
const NOTES_STORAGE_FILE = "notes.fartales-data";
const REMINDERS_STORAGE_FILE = "reminders.fartales-data";

let internalStorageRootPromise: Promise<string> | null = null;

function internalStorageRoot(): Promise<string> {
  if (!internalStorageRootPromise) {
    internalStorageRootPromise = (async () => {
      let root: string;
      try {
        root = await invoke<string>("portable_storage_root");
      } catch {
        const oldAppRoot = await appDataDir();
        root = await join(await dirname(oldAppRoot), "fartales");
      }
      await invoke("allow_storage_path", { path: root });
      await mkdir(root, { recursive: true });
      return root;
    })();
  }
  return internalStorageRootPromise;
}

async function activeStorageRoot(): Promise<string> {
  const selected = localStorage.getItem("storagePath");
  if (selected) {
    await invoke("allow_storage_path", { path: selected });
    return selected;
  }
  return internalStorageRoot();
}

function hasPasswordFlag(): boolean {
  return (
    localStorage.getItem("passwordEnabled") === "1" ||
    localStorage.getItem("encryptionEnabled") === "1"
  );
}

// ─── Состояние сеанса: открытые вкладки, вторая панель, размер окна ───
const SESSION_KEY = "sessionState";

type SessionState = {
  openTabs: string[];
  activeId: string | null;
  secondaryId: string | null;
  view: ViewTab;
  window: { width: number; height: number; maximized: boolean } | null;
};

const EMPTY_SESSION: SessionState = {
  openTabs: [],
  activeId: null,
  secondaryId: null,
  view: "editor",
  window: null,
};

function readSessionState(): SessionState {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return EMPTY_SESSION;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return EMPTY_SESSION;
    const data = parsed as Record<string, unknown>;
    const openTabs = Array.isArray(data.openTabs)
      ? Array.from(
          new Set(
            data.openTabs.filter(
              (item): item is string => typeof item === "string" && !!item
            )
          )
        ).slice(0, 60)
      : [];
    const asId = (value: unknown) =>
      typeof value === "string" && openTabs.includes(value) ? value : null;
    const view =
      data.view === "tree" || data.view === "calendar" || data.view === "editor"
        ? (data.view as ViewTab)
        : "editor";
    let windowState: SessionState["window"] = null;
    const rawWindow = data.window;
    if (rawWindow && typeof rawWindow === "object") {
      const w = Number((rawWindow as Record<string, unknown>).width);
      const h = Number((rawWindow as Record<string, unknown>).height);
      if (Number.isFinite(w) && Number.isFinite(h) && w >= 640 && h >= 480)
        windowState = {
          width: Math.min(Math.round(w), 12000),
          height: Math.min(Math.round(h), 12000),
          maximized:
            (rawWindow as Record<string, unknown>).maximized === true,
        };
      else if ((rawWindow as Record<string, unknown>).maximized === true)
        windowState = { width: 1100, height: 700, maximized: true };
    }
    return {
      openTabs,
      activeId: asId(data.activeId),
      secondaryId: asId(data.secondaryId),
      view,
      window: windowState,
    };
  } catch {
    return EMPTY_SESSION;
  }
}

function writeSessionState(patch: Partial<SessionState>) {
  const next = { ...readSessionState(), ...patch };
  try {
    localStorage.setItem(SESSION_KEY, JSON.stringify(next));
  } catch {
    // переполненное хранилище не должно ломать работу приложения
  }
}

const INITIAL_SESSION = readSessionState();

function bufToB64(buf: ArrayBufferLike): string {
  const bytes = new Uint8Array(buf);
  let s = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize)
    s += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  return btoa(s);
}

function b64ToBytes(b64: string): Uint8Array {
  const s = atob(b64);
  const bytes = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
  return bytes;
}

async function deriveKey(
  password: string,
  salt: BufferSource,
  iterations: number
): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveKey"]
  );
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

function isEncrypted(text: string): boolean {
  return text.startsWith(ENC_PREFIX);
}

async function encryptString(plain: string, password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(
    password,
    salt as BufferSource,
    PBKDF2_ITERATIONS
  );
  const cipher = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: iv as BufferSource },
    key,
    new TextEncoder().encode(plain)
  );
  const payload = {
    salt: bufToB64(salt.buffer),
    iv: bufToB64(iv.buffer),
    iterations: PBKDF2_ITERATIONS,
    data: bufToB64(cipher),
  };
  return ENC_PREFIX + JSON.stringify(payload);
}

async function decryptString(text: string, password: string): Promise<string> {
  if (!isEncrypted(text) || text.length > MAX_IMPORT_BYTES * 2)
    throw new Error("Некорректный или слишком большой зашифрованный файл");
  const payload = JSON.parse(text.slice(ENC_PREFIX.length));
  if (
    typeof payload?.salt !== "string" ||
    typeof payload?.iv !== "string" ||
    typeof payload?.data !== "string"
  )
    throw new Error("Некорректный формат шифрования");
  const salt = b64ToBytes(payload.salt);
  const iv = b64ToBytes(payload.iv);
  const data = b64ToBytes(payload.data);
  if (salt.length !== 16 || iv.length !== 12)
    throw new Error("Некорректные параметры шифрования");
  const iterations = Number(payload.iterations ?? 250_000);
  if (!Number.isInteger(iterations) || iterations < 100_000 || iterations > 2_000_000)
    throw new Error("Некорректное число итераций");
  const key = await deriveKey(password, salt as BufferSource, iterations);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: iv as BufferSource }, key, data as BufferSource);
  return new TextDecoder().decode(plain);
}

type CanvasKind = MediaKind | "note";

type CanvasItem = {
  id: string;
  kind: CanvasKind;
  path?: string;
  name?: string;
  managed?: boolean;
  text?: string;
  title?: string;
  x: number;
  y: number;
  width: number;
  height?: number;
};

type TodoItem = {
  id: string;
  text: string;
  checked: boolean;
  calendarId?: string;
};

type TextLine = {
  id: string;
  text: string;
  calendarId?: string;
  checked?: boolean;
  bullet?: boolean;
};

type Block =
  | { id: string; type: "text"; lines: TextLine[]; todos?: TodoItem[]; tailLines?: TextLine[] }
  | { id: string; type: "todo"; items: TodoItem[] }
  | { id: string; type: "canvas"; items: CanvasItem[]; h: number };

type Note = {
  id: string;
  title: string;
  parentId: string | null;
  blocks: Block[];
  locked?: boolean;
};

type Reminder = {
  id: string;
  noteId: string;
  blockId?: string;
  lineId?: string;
  itemId?: string;
  kind: "text" | "todo";
  text: string;
  year: number;
  month: number;
  day: number;
  hour?: number | null;
  minute?: number | null;
  createdAt?: number;
  manualOrder?: number;
  repeatDays?: number;
  completedOccurrences?: string[];
  done?: boolean;
};

type NotificationAction = {
  action: "dismiss" | "open" | "done";
  id: string;
};

type TransferNote = {
  id: string;
  title: string;
  parentId: string | null;
};

type TransferDialog =
  | {
      mode: "export";
      notes: TransferNote[];
      selected: string[];
    }
  | {
      mode: "import-bundle";
      notes: TransferNote[];
      selected: string[];
      raw: string;
      password: string;
    }
  | {
      mode: "import-plain";
      notes: TransferNote[];
      selected: string[];
      plain: string;
    };

// короткое название месяца для метки на абзаце
const MONTHS_SHORT = [
  "янв", "фев", "мар", "апр", "май", "июн",
  "июл", "авг", "сен", "окт", "ноя", "дек",
];
function pad2(value: number): string {
  return String(Math.trunc(value)).padStart(2, "0");
}

function occurrenceDateKey(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, "0")}-${pad2(month + 1)}-${pad2(day)}`;
}

function parseOccurrenceDateKey(
  value: string
): { year: number; month: number; day: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month ||
    date.getUTCDate() !== day
  )
    return null;
  return { year, month, day };
}

function fmtChipDate(
  month: number,
  day: number,
  hour?: number | null,
  minute?: number | null
): string {
  const base = `${day} ${MONTHS_SHORT[month] ?? ""}`;
  if (typeof hour === "number" && typeof minute === "number")
    return `${base} ${pad2(hour)}:${pad2(minute)}`;
  return base;
}

function fmtReminderTime(
  hour?: number | null,
  minute?: number | null
): string | null {
  if (typeof hour === "number" && typeof minute === "number")
    return `${pad2(hour)}:${pad2(minute)}`;
  return null;
}

function fmtRepeatShort(repeatDays?: number): string {
  if (!Number.isInteger(repeatDays) || (repeatDays ?? 0) <= 0) return "";
  return repeatDays === 1 ? " · ↻ ежедневно" : ` · ↻ ${repeatDays} дн.`;
}

// Момент срабатывания напоминания со временем.
function reminderTimestamp(r: {
  year: number
  month: number
  day: number
  hour?: number | null
  minute?: number | null
}): number | null {
  if (typeof r.hour !== "number" || typeof r.minute !== "number") return null;
  return new Date(r.year, r.month, r.day, r.hour, r.minute, 0, 0).getTime();
}

type Theme = "light" | "dark" | "system";
type ViewTab = "editor" | "tree" | "calendar";

type EditorApi = {
  markHistoryBoundary: () => void;
  updateTitle: (noteId: string, v: string) => void;
  updateTextLines: (noteId: string, blockId: string, lines: TextLine[]) => void;
  updateTailLines: (noteId: string, blockId: string, lines: TextLine[]) => void;
  updateTodoText: (
    noteId: string,
    blockId: string,
    itemId: string,
    v: string
  ) => void;
  toggleTodo: (noteId: string, blockId: string, itemId: string) => void;
  addTodoItem: (
    noteId: string,
    blockId: string,
    afterItemId: string | null
  ) => void;
  removeTodoItem: (noteId: string, blockId: string, itemId: string) => void;
  addMediaAfter: (noteId: string, afterId: string | null) => void;
  addFilesToBlock: (noteId: string, blockId: string) => void;
  addFileObjectsToBlock: (
    noteId: string,
    blockId: string,
    files: File[]
  ) => Promise<void>;
  addNoteToBlock: (noteId: string, blockId: string) => void;
  updateCanvasNoteText: (
    noteId: string,
    blockId: string,
    itemId: string,
    v: string
  ) => void;
  updateCanvasNoteTitle: (
    noteId: string,
    blockId: string,
    itemId: string,
    v: string
  ) => void;
  removeItem: (noteId: string, blockId: string, itemId: string) => void;
  startMoveItem: (
    noteId: string,
    blockId: string,
    itemId: string,
    e: React.MouseEvent
  ) => void;
  startResizeItem: (
    noteId: string,
    blockId: string,
    itemId: string,
    corner: "nw" | "ne" | "sw" | "se",
    e: React.MouseEvent
  ) => void;
  startResizeCanvas: (
    noteId: string,
    blockId: string,
    e: React.MouseEvent
  ) => void;
  resetCanvasLayout: (noteId: string, blockId: string) => void;
  toggleNoteLock: (noteId: string) => void;
  addTextAfter: (noteId: string, afterId: string | null) => void;
  addTodoAfter: (noteId: string, afterId: string | null) => void;
  addBlockLine: (
    noteId: string,
    blockId: string,
    kind: "list" | "calendar" | "bullet"
  ) => void;
  deleteBlock: (noteId: string, blockId: string) => void;
  moveBlock: (noteId: string, blockId: string, dir: -1 | 1) => void;
  moveBlockTo: (noteId: string, blockId: string, toIndex: number) => void;
  openNoteLink: (noteId: string) => void;
  sendTextToCalendar: (noteId: string, blockId: string, lineId: string) => void;
  sendTodoToCalendar: (noteId: string, blockId: string, itemId: string) => void;
  cloneTextCalendar: (
    sourceId: string,
    noteId: string,
    blockId: string,
    lineId: string,
    text: string,
    checked?: boolean
  ) => string;
  setReminderDate: (
    id: string,
    year: number,
    month: number,
    day: number,
    hour: number | null,
    minute: number | null,
    repeatDays?: number
  ) => void;
};

function normalizeBlock(b: any): Block {
  if (!b || typeof b !== "object")
    return {
      id: crypto.randomUUID(),
      type: "text",
      lines: [{ id: crypto.randomUUID(), text: "" }],
    };
  const blockId = typeof b.id === "string" ? b.id : crypto.randomUUID();
  const asText = (value: unknown) =>
    typeof value === "string" ? value.replace(/\t/g, "   ") : "";
  const asId = (value: unknown) =>
    typeof value === "string" ? value : crypto.randomUUID();
  const finite = (value: unknown, fallback: number) =>
    typeof value === "number" && Number.isFinite(value) ? value : fallback;
  if (b.type === "todo") {
    if (Array.isArray(b.items))
      return {
        id: blockId,
        type: "todo",
        items: b.items.slice(0, MAX_ITEMS_PER_BLOCK).map((it: any) => ({
          id: asId(it?.id),
          text: asText(it?.text),
          checked: !!it.checked,
          calendarId: typeof it?.calendarId === "string" ? it.calendarId : undefined,
        })),
      };
    return {
      id: blockId,
      type: "todo",
      items: [
        { id: crypto.randomUUID(), text: asText(b.text), checked: !!b.checked },
      ],
    };
  }
  if (b.type === "canvas")
    return {
      id: blockId,
      type: "canvas",
      items: (Array.isArray(b.items) ? b.items : []).slice(0, MAX_ITEMS_PER_BLOCK).map((it: any, i: number) => ({
        id: asId(it?.id),
        kind: (["image", "video", "model", "audio", "note"].includes(it?.kind)
          ? it.kind
          : "note") as CanvasKind,
        path: typeof it?.path === "string" ? it.path : undefined,
        name: typeof it?.name === "string" ? it.name : undefined,
        managed: !!it.managed,
        text: asText(it?.text),
        title: asText(it?.title),
        x: finite(it?.x, 16 + i * 24),
        y: finite(it?.y, 16 + i * 24),
        width: Math.max(40, finite(it?.width, 320)),
        height: typeof it?.height === "number" && Number.isFinite(it.height) ? Math.max(40, it.height) : undefined,
      })),
      h: Math.max(120, finite(b.h, 340)),
    };
  if (b.type === "image")
    return {
      id: blockId,
      type: "canvas",
      items: (Array.isArray(b.items) ? b.items : []).slice(0, MAX_ITEMS_PER_BLOCK).map((it: any, i: number) => ({
        id: asId(it?.id),
        kind: "image" as MediaKind,
        path: typeof it?.path === "string" ? it.path : undefined,
        name: typeof it?.name === "string" ? it.name : undefined,
        managed: !!it.managed,
        x: finite(it?.x, 16 + i * 24),
        y: finite(it?.y, 16 + i * 24),
        width: Math.max(40, finite(it?.width, 320)),
      })),
      h: Math.max(120, finite(b.h, 340)),
    };
  if (b.type === "media")
    return {
      id: blockId,
      type: "canvas",
      items: [
        {
          id: crypto.randomUUID(),
          kind: (b.mediaType === "image" ? "image" : b.mediaType) as MediaKind,
          path: typeof b.path === "string" ? b.path : undefined,
          name: typeof b.name === "string" ? b.name : undefined,
          managed: !!b.managed,
          x: finite(b.x, 16),
          y: finite(b.y, 16),
          width: Math.max(40, finite(b.width, 320)),
        },
      ],
      h: Math.max(120, finite(b.h, 340)),
    };
  if (Array.isArray(b.lines)) {
    const baseLines: TextLine[] = b.lines
      .slice(0, MAX_ITEMS_PER_BLOCK)
      .map((l: any) => {
        const bullet = l?.bullet === true;
        return {
          id: asId(l?.id),
          text: l.noteLinkId
            ? "" + asText(l.noteLinkId) + "" + asText(l.text)
            : asText(l?.text),
          calendarId:
            !bullet && typeof l?.calendarId === "string"
              ? l.calendarId
              : undefined,
          checked:
            !bullet && typeof l?.checked === "boolean"
              ? l.checked
              : undefined,
          bullet,
        };
      });
    // старый формат: список (todos) и текст под ним (tailLines) переносим
    // в обычные строки — чекбокс теперь это свойство строки
    const todoLines: TextLine[] = Array.isArray(b.todos)
      ? b.todos.slice(0, MAX_ITEMS_PER_BLOCK).map((it: any) => ({
          id: asId(it?.id),
          text: asText(it?.text),
          calendarId: typeof it?.calendarId === "string" ? it.calendarId : undefined,
          checked: !!it.checked,
        }))
      : [];
    const tailLines: TextLine[] = Array.isArray(b.tailLines)
      ? b.tailLines.slice(0, MAX_ITEMS_PER_BLOCK).map((l: any) => ({
          id: asId(l?.id),
          text: l.noteLinkId
            ? "" + asText(l.noteLinkId) + "" + asText(l.text)
            : asText(l?.text),
          calendarId: typeof l?.calendarId === "string" ? l.calendarId : undefined,
        }))
      : [];
    const allLines = [...baseLines, ...todoLines, ...tailLines];
    return {
      id: blockId,
      type: "text",
      lines: allLines.length
        ? allLines
        : [{ id: crypto.randomUUID(), text: "" }],
    };
  }
  const parts = String(b.text ?? "").split("\n");
  const lines: TextLine[] = parts.map((t: string, i: number) => ({
    id: crypto.randomUUID(),
    text: t,
    calendarId: i === 0 ? b.calendarId : undefined,
  }));
  return {
    id: b.id ?? crypto.randomUUID(),
    type: "text",
    lines: lines.length ? lines : [{ id: crypto.randomUUID(), text: "" }],
  };
}

type StoredAttachment = {
  path: string;
  name: string;
  managed: true;
};

async function attachmentHash(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy.buffer);
  return Array.from(new Uint8Array(digest), (value) =>
    value.toString(16).padStart(2, "0")
  ).join("");
}

async function storeAttachmentBytes(
  bytes: Uint8Array,
  originalName: string
): Promise<StoredAttachment> {
  if (bytes.byteLength > MAX_ATTACHMENT_BYTES)
    throw new Error(`Файл «${originalName}» больше 128 МБ`);
  const root = await activeStorageRoot();
  const attachmentsDir = await join(root, "attachments");
  await mkdir(attachmentsDir, { recursive: true });
  const extension = (await extname(originalName)).toLowerCase();
  const hash = await attachmentHash(bytes);
  const destination = await join(
    attachmentsDir,
    hash + (extension ? `.${extension}` : "")
  );
  if (!(await exists(destination))) await writeFile(destination, bytes);
  return { path: destination, name: originalName, managed: true };
}

// Вложения хранятся в каталоге данных Fartales, поэтому удаление или
// перемещение исходного файла больше не ломает заметку.
async function storeAttachment(sourcePath: string): Promise<StoredAttachment> {
  const name = await basename(sourcePath);
  return storeAttachmentBytes(await readFile(sourcePath), name);
}

function clipboardFileName(file: File, index: number): string | null {
  if (file.name && kindForPath(file.name)) return file.name;
  const extensionByMime: Record<string, string> = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/gif": "gif",
    "image/webp": "webp",
    "image/bmp": "bmp",
    "image/svg+xml": "svg",
    "video/mp4": "mp4",
    "video/webm": "webm",
    "audio/mpeg": "mp3",
    "audio/wav": "wav",
    "audio/ogg": "ogg",
    "model/gltf-binary": "glb",
    "model/gltf+json": "gltf",
  };
  const extension = extensionByMime[file.type.toLowerCase()];
  return extension ? `clipboard-${Date.now()}-${index + 1}.${extension}` : null;
}

async function storeBrowserFile(file: File, index: number): Promise<StoredAttachment> {
  if (file.size > MAX_ATTACHMENT_BYTES)
    throw new Error(`Файл «${file.name || "из буфера"}» больше 128 МБ`);
  const name = clipboardFileName(file, index);
  if (!name) throw new Error("Неподдерживаемый тип файла");
  return storeAttachmentBytes(
    new Uint8Array(await file.arrayBuffer()),
    name
  );
}

async function isAttachmentStoragePath(path: string): Promise<boolean> {
  const root = await activeStorageRoot();
  const attachmentsDir = await join(root, "attachments");
  return (
    path.startsWith(attachmentsDir + "/") ||
    path.startsWith(attachmentsDir + "\\")
  );
}

// Старые заметки содержали только ссылки на внешние файлы. При первой
// успешной загрузке переносим доступные файлы во внутреннее хранилище.
async function manageLinkedAttachments(notes: Note[]): Promise<Note[]> {
  let changed = false;
  const obsoleteManagedPaths = new Set<string>();
  const result: Note[] = [];
  for (const note of notes) {
    let noteChanged = false;
    const blocks: Block[] = [];
    for (const block of note.blocks) {
      if (block.type !== "canvas") {
        blocks.push(block);
        continue;
      }
      let blockChanged = false;
      const items: CanvasItem[] = [];
      for (const item of block.items) {
        if (item.kind === "note" || !item.path) {
          items.push(item);
          continue;
        }
        try {
          const stored = await storeAttachment(item.path);
          if (item.managed) {
            items.push({ ...item, path: stored.path, managed: true });
            if (stored.path !== item.path) {
              obsoleteManagedPaths.add(item.path);
              blockChanged = true;
            }
          } else {
            items.push({ ...item, ...stored });
            blockChanged = true;
          }
        } catch (error) {
          // Если старый исходник уже удалён или недоступен, сохраняем ссылку:
          // пользователь всё ещё сможет восстановить файл вручную.
          console.warn("Не удалось перенести старое вложение:", item.path, error);
          items.push({ ...item, managed: false });
        }
      }
      if (blockChanged) {
        blocks.push({ ...block, items });
        noteChanged = true;
      } else {
        blocks.push(block);
      }
    }
    if (noteChanged) {
      result.push({ ...note, blocks });
      changed = true;
    } else {
      result.push(note);
    }
  }
  if (obsoleteManagedPaths.size > 0)
    await Promise.allSettled(
      [...obsoleteManagedPaths].map((path) => remove(path))
    );
  return changed ? result : notes;
}

// объединяем подряд идущие текстовые блоки в один (на случай старых данных,
// где абзацы с календарём были вынесены в отдельные блоки)
function mergeTextBlocks(blocks: Block[]): Block[] {
  const out: Block[] = [];
  for (const b of blocks) {
    const last = out[out.length - 1];
    if (b.type === "text" && last && last.type === "text") {
      out[out.length - 1] = { ...last, lines: [...last.lines, ...b.lines] };
    } else {
      out.push(b);
    }
  }
  return out;
}

function migrateNote(raw: any): Note {
  if (!raw || typeof raw !== "object") raw = {};
  let blocks: Block[];
  if (Array.isArray(raw.blocks)) {
    blocks = raw.blocks.slice(0, MAX_BLOCKS_PER_NOTE).map(normalizeBlock);
  } else {
    blocks = [normalizeBlock({
      type: "text",
      text: typeof raw.body === "string" ? raw.body : "",
    })];
    for (const a of Array.isArray(raw.attachments)
      ? raw.attachments.slice(0, MAX_ITEMS_PER_BLOCK)
      : []) {
      blocks.push(
        normalizeBlock({
          id: a.id ?? crypto.randomUUID(),
          type: "media",
          mediaType: a.type,
          path: a.path,
        })
      );
    }
  }
  blocks = mergeTextBlocks(blocks);
  return {
    id: typeof raw.id === "string" ? raw.id : crypto.randomUUID(),
    title:
      typeof raw.title === "string"
        ? raw.title.slice(0, 50)
        : "Без названия",
    parentId: typeof raw.parentId === "string" ? raw.parentId : null,
    blocks,
    locked: !!raw.locked,
  };
}

function sanitizeNoteHierarchy(source: Note[]): Note[] {
  const seenIds = new Set<string>();
  const notes = source
    .filter((note) => {
      if (seenIds.has(note.id)) return false;
      seenIds.add(note.id);
      return true;
    })
    .map((note) => ({ ...note }));
  const byId = new Map(notes.map((note) => [note.id, note]));
  for (const note of notes) {
    if (!note.parentId || note.parentId === note.id || !byId.has(note.parentId)) {
      note.parentId = null;
      continue;
    }
    const visited = new Set([note.id]);
    let parentId: string | null = note.parentId;
    while (parentId) {
      if (visited.has(parentId)) {
        note.parentId = null;
        break;
      }
      visited.add(parentId);
      parentId = byId.get(parentId)?.parentId ?? null;
    }
  }
  return notes;
}

function sanitizeReminder(raw: any, noteIds: Set<string>): Reminder | null {
  if (!raw || typeof raw !== "object") return null;
  if (typeof raw.id !== "string" || typeof raw.noteId !== "string") return null;
  if (!noteIds.has(raw.noteId)) return null;
  const year = Number(raw.year);
  const month = Number(raw.month);
  const day = Number(raw.day);
  if (
    !Number.isInteger(year) || year < 1900 || year > 9999 ||
    !Number.isInteger(month) || month < 0 || month > 11 ||
    !Number.isInteger(day) || day < 1 || day > 31
  ) return null;
  const completedOccurrences: string[] = Array.isArray(raw.completedOccurrences)
    ? Array.from(
        new Set<string>(
          raw.completedOccurrences.filter(
            (value: unknown): value is string =>
              typeof value === "string" && parseOccurrenceDateKey(value) !== null
          )
        )
      ).slice(0, 50_000)
    : [];
  return {
    id: raw.id,
    noteId: raw.noteId,
    blockId: typeof raw.blockId === "string" ? raw.blockId : undefined,
    lineId: typeof raw.lineId === "string" ? raw.lineId : undefined,
    itemId: typeof raw.itemId === "string" ? raw.itemId : undefined,
    kind: raw.kind === "todo" ? "todo" : "text",
    text: typeof raw.text === "string" ? raw.text : "",
    year,
    month,
    day,
    hour: Number.isInteger(raw.hour) && raw.hour >= 0 && raw.hour <= 23 ? raw.hour : null,
    minute: Number.isInteger(raw.minute) && raw.minute >= 0 && raw.minute <= 59 ? raw.minute : null,
    createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : undefined,
    manualOrder: Number.isFinite(raw.manualOrder) ? raw.manualOrder : undefined,
    repeatDays: Number.isInteger(raw.repeatDays) && raw.repeatDays > 0 && raw.repeatDays <= 3650 ? raw.repeatDays : undefined,
    completedOccurrences:
      completedOccurrences.length > 0 ? completedOccurrences : undefined,
    done: !!raw.done,
  };
}

function useAutoGrow(value: string) {
  const ref = useRef<HTMLTextAreaElement>(null);
  function resize() {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = el.scrollHeight + "px";
  }
  useEffect(resize, [value]);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => resize());
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return ref;
}

const CAL_CMD = /\/[cсCС]l/i;
// Настоящий символ табуляции в Chromium/WebView иногда рисует две каретки
// на краях своей ширины. Три пробела дают предсказуемый отступ без
// визуального дублирования курсора.
const TEXT_INDENT = "   ";
const INLINE_TAB_ANCHOR = "\u2060";

function leadingIndentLength(text: string): number {
  return (text.match(/^ */) || [""])[0].length;
}

function snapIndentStart(text: string, offset: number): number {
  if (offset < 0 || offset >= text.length || text[offset] !== " ")
    return offset;
  let runStart = offset;
  let runEnd = offset + 1;
  while (runStart > 0 && text[runStart - 1] === " ") runStart--;
  while (runEnd < text.length && text[runEnd] === " ") runEnd++;
  if (runEnd - runStart < TEXT_INDENT.length) return offset;
  let snapped =
    runStart +
    Math.floor((offset - runStart) / TEXT_INDENT.length) *
      TEXT_INDENT.length;
  if (snapped === runStart && text[runStart - 1] === INLINE_TAB_ANCHOR)
    snapped--;
  return snapped;
}

function snapIndentEnd(text: string, offset: number): number {
  if (offset <= 0 || offset > text.length || text[offset - 1] !== " ")
    return offset;
  let runStart = offset - 1;
  let runEnd = offset;
  while (runStart > 0 && text[runStart - 1] === " ") runStart--;
  while (runEnd < text.length && text[runEnd] === " ") runEnd++;
  if (runEnd - runStart < TEXT_INDENT.length) return offset;
  return Math.min(
    runEnd,
    runStart +
      Math.ceil((offset - runStart) / TEXT_INDENT.length) *
        TEXT_INDENT.length
  );
}

function isLogicalTab(text: string, start: number, end: number): boolean {
  return (
    text.slice(start, end).replace(INLINE_TAB_ANCHOR, "") === TEXT_INDENT
  );
}

function stripInitialLogicalTabs(text: string): string {
  let result = text;
  let changed = true;
  while (changed) {
    changed = false;
    for (const token of [
      INLINE_TAB_ANCHOR + TEXT_INDENT,
      TEXT_INDENT,
      "\t",
    ]) {
      if (result.startsWith(token)) {
        result = result.slice(token.length);
        changed = true;
        break;
      }
    }
  }
  return result;
}

function expandIndentSelection(
  lines: TextLine[],
  selection: { sp: number; so: number; ep: number; eo: number }
) {
  return {
    ...selection,
    so: snapIndentStart(lines[selection.sp]?.text ?? "", selection.so),
    eo: snapIndentEnd(lines[selection.ep]?.text ?? "", selection.eo),
  };
}

// Tab в обычных полях ввода (input/textarea): вставляет таб в позицию
// курсора или заменяет выделенный текст; Shift+Tab убирает отступ.
// Фокус не перескакивает на следующее поле.
function tabFieldKeyDown(
  e: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>,
  onChange: (v: string) => void
) {
  if (
    (e.key === "ArrowLeft" || e.key === "ArrowRight") &&
    e.shiftKey &&
    !e.ctrlKey &&
    !e.metaKey &&
    !e.altKey
  ) {
    const el = e.currentTarget;
    const value = el.value;
    const start = el.selectionStart ?? 0;
    const end = el.selectionEnd ?? start;
    if (start === end) {
      if (
        e.key === "ArrowLeft" &&
        start > 0 &&
        start <= leadingIndentLength(value)
      ) {
        const target = snapIndentStart(value, start - 1);
        e.preventDefault();
        el.setSelectionRange(target, start, "backward");
        return;
      }
      if (
        e.key === "ArrowRight" &&
        start < leadingIndentLength(value)
      ) {
        const target = snapIndentEnd(value, start + 1);
        e.preventDefault();
        el.setSelectionRange(start, target, "forward");
        return;
      }
    }
  }
  if (
    (e.key === "ArrowLeft" || e.key === "ArrowRight") &&
    !e.shiftKey &&
    !e.ctrlKey &&
    !e.metaKey &&
    !e.altKey
  ) {
    const el = e.currentTarget;
    const value = el.value;
    const start = el.selectionStart ?? 0;
    const end = el.selectionEnd ?? start;
    if (start === end) {
      const next =
        e.key === "ArrowLeft"
          ? value.slice(Math.max(0, start - TEXT_INDENT.length), start) ===
            TEXT_INDENT
            ? start - TEXT_INDENT.length
            : null
          : value.slice(start, start + TEXT_INDENT.length) === TEXT_INDENT
            ? start + TEXT_INDENT.length
            : null;
      if (next !== null) {
        e.preventDefault();
        el.setSelectionRange(next, next);
        return;
      }
    }
  }
  if (
    (e.key === "Backspace" || e.key === "Delete") &&
    !e.ctrlKey &&
    !e.metaKey &&
    !e.altKey
  ) {
    const el = e.currentTarget;
    const value = el.value;
    const start = el.selectionStart ?? 0;
    const end = el.selectionEnd ?? start;
    let removeStart = start;
    let removeEnd = end;
    if (start !== end) {
      removeStart = snapIndentStart(value, start);
      removeEnd = snapIndentEnd(value, end);
    } else if (e.key === "Backspace" && start > 0) {
      removeStart = snapIndentStart(value, start - 1);
    } else if (e.key === "Delete") {
      removeEnd = snapIndentEnd(value, end + 1);
    }
    if (removeStart !== start || removeEnd !== end) {
      e.preventDefault();
      const nextValue = value.slice(0, removeStart) + value.slice(removeEnd);
      el.value = nextValue;
      el.setSelectionRange(removeStart, removeStart);
      onChange(nextValue);
      requestAnimationFrame(() => {
        if (document.activeElement === el)
          el.setSelectionRange(removeStart, removeStart);
      });
      return;
    }
  }
  if (e.key !== "Tab") return;
  e.preventDefault();
  const el = e.currentTarget;
  const value = el.value;
  const start = el.selectionStart ?? value.length;
  const end = el.selectionEnd ?? start;
  let newValue: string;
  let caret: number;
  if (e.shiftKey) {
    const head = value.slice(0, start);
    let rm = 0;
    if (head.endsWith("\t")) rm = 1;
    else {
      const m = head.match(/ {1,3}$/);
      if (m) rm = m[0].length;
    }
    if (rm === 0) return;
    newValue = head.slice(0, head.length - rm) + value.slice(start);
    caret = start - rm;
  } else {
    newValue = value.slice(0, start) + TEXT_INDENT + value.slice(end);
    caret = start + TEXT_INDENT.length;
  }
  el.value = newValue;
  el.setSelectionRange(caret, caret);
  onChange(newValue);
  // поле управляемое (React): после перерисовки курсор может
  // слететь в конец — возвращаем его на место в следующем кадре
  requestAnimationFrame(() => {
    if (document.activeElement === el) {
      try {
        el.setSelectionRange(caret, caret);
      } catch {}
    }
  });
}

const DATE_PICKER_MONTHS = [
  "Январь", "Февраль", "Март", "Апрель", "Май", "Июнь",
  "Июль", "Август", "Сентябрь", "Октябрь", "Ноябрь", "Декабрь",
];
const DATE_PICKER_WEEKDAYS = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];
let closeActiveDatePicker: (() => void) | null = null;

function openAppDatePicker(
  anchor: HTMLElement,
  initial: {
    year: number;
    month: number;
    day: number;
    hour?: number | null;
    minute?: number | null;
    repeatDays?: number;
  },
  onSelect: (
    year: number,
    month: number,
    day: number,
    hour: number | null,
    minute: number | null,
    repeatDays?: number
  ) => void
) {
  closeActiveDatePicker?.();

  let year = initial.year;
  let month = initial.month;
  // Выбранная дата хранится отдельно от просматриваемого месяца. Выбор дня
  // больше не закрывает окно и применяется только кнопкой «Готово».
  let selectedYear = initial.year;
  let selectedMonth = initial.month;
  let selectedDay = initial.day;
  const popover = document.createElement("div");
  popover.className = "date-picker-popover";
  popover.setAttribute("role", "dialog");
  popover.setAttribute("aria-label", "Выбор даты");

  const header = document.createElement("div");
  header.className = "date-picker-header";
  const prev = document.createElement("button");
  prev.type = "button";
  prev.className = "date-picker-nav";
  prev.textContent = "‹";
  prev.title = "Предыдущий месяц";
  const title = document.createElement("div");
  title.className = "date-picker-title";
  const next = document.createElement("button");
  next.type = "button";
  next.className = "date-picker-nav";
  next.textContent = "›";
  next.title = "Следующий месяц";
  header.append(prev, title, next);

  const weekdays = document.createElement("div");
  weekdays.className = "date-picker-weekdays";
  DATE_PICKER_WEEKDAYS.forEach((name) => {
    const cell = document.createElement("span");
    cell.textContent = name;
    weekdays.appendChild(cell);
  });

  const days = document.createElement("div");
  days.className = "date-picker-days";

  const footer = document.createElement("div");
  footer.className = "date-picker-footer";
  // Строка со временем: если галочка снята, напоминание на весь день.
  const timeRow = document.createElement("div");
  timeRow.className = "date-picker-time";
  const timeLabel = document.createElement("label");
  timeLabel.className = "date-picker-time-label";
  const timeToggle = document.createElement("input");
  timeToggle.type = "checkbox";
  timeToggle.className = "app-check-input";
  const timeMark = document.createElement("span");
  timeMark.className = "app-check-box";
  const timeText = document.createElement("span");
  timeText.textContent = "Время";
  timeLabel.append(timeToggle, timeMark, timeText);
  const timeInput = document.createElement("input");
  // Обычное текстовое поле вместо системного input[type=time]: так выделение
  // часов/минут использует те же цвета, что и выделение текста в приложении.
  timeInput.type = "text";
  timeInput.inputMode = "numeric";
  timeInput.maxLength = 5;
  timeInput.placeholder = "09:00";
  timeInput.className = "date-picker-time-input";
  const hasInitialTime =
    typeof initial.hour === "number" && typeof initial.minute === "number";
  timeToggle.checked = hasInitialTime;
  timeInput.value = `${pad2(initial.hour ?? 9)}:${pad2(initial.minute ?? 0)}`;
  timeInput.disabled = !hasInitialTime;
  timeToggle.addEventListener("change", () => {
    timeInput.disabled = !timeToggle.checked;
    if (timeToggle.checked) timeInput.focus();
  });
  timeInput.addEventListener("input", () => {
    let value = timeInput.value.replace(/[^0-9:]/g, "").slice(0, 5);
    if (value.length === 2 && !value.includes(":")) value += ":";
    timeInput.value = value;
  });
  const readTime = (): [number | null, number | null] => {
    if (!timeToggle.checked) return [null, null];
    const match = /^(\d{1,2}):(\d{1,2})$/.exec(timeInput.value.trim());
    if (!match) return [9, 0];
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    return [
      Math.max(0, Math.min(23, Math.trunc(hour))),
      Math.max(0, Math.min(59, Math.trunc(minute))),
    ];
  };
  timeRow.append(timeLabel, timeInput);
  const repeatRow = document.createElement("div");
  repeatRow.className = "date-picker-repeat";
  const repeatToggleLabel = document.createElement("label");
  repeatToggleLabel.className = "date-picker-repeat-toggle";
  const repeatToggle = document.createElement("input");
  repeatToggle.type = "checkbox";
  repeatToggle.className = "app-check-input";
  const repeatMark = document.createElement("span");
  repeatMark.className = "app-check-box";
  const repeatText = document.createElement("span");
  repeatText.textContent = "Повторять каждые";
  repeatToggleLabel.append(repeatToggle, repeatMark, repeatText);
  const repeatControls = document.createElement("div");
  repeatControls.className = "date-picker-repeat-controls";
  const repeatInput = document.createElement("input");
  repeatInput.type = "number";
  repeatInput.inputMode = "numeric";
  repeatInput.min = "1";
  repeatInput.max = "3650";
  repeatInput.step = "1";
  repeatInput.className = "date-picker-repeat-input";
  const initialRepeatDays =
    Number.isInteger(initial.repeatDays) && (initial.repeatDays ?? 0) > 0
      ? Math.min(3650, initial.repeatDays as number)
      : 1;
  repeatToggle.checked = Number.isInteger(initial.repeatDays) && (initial.repeatDays ?? 0) > 0;
  repeatInput.value = String(initialRepeatDays);
  repeatInput.disabled = !repeatToggle.checked;
  repeatToggle.addEventListener("change", () => {
    repeatInput.disabled = !repeatToggle.checked;
    if (repeatToggle.checked) {
      repeatInput.focus();
    }
  });
  const repeatUnit = document.createElement("span");
  repeatUnit.className = "date-picker-repeat-unit";
  repeatUnit.textContent = "дн.";
  repeatControls.append(repeatInput, repeatUnit);
  repeatRow.append(repeatToggleLabel, repeatControls);
  const applyButton = document.createElement("button");
  applyButton.type = "button";
  applyButton.className = "date-picker-apply attach-btn";
  applyButton.textContent = "Готово";
  footer.append(applyButton);

  popover.append(header, weekdays, days, timeRow, repeatRow, footer);
  document.body.appendChild(popover);

  let closed = false;
  let outsideTimer: number | null = null;
  const close = () => {
    if (closed) return;
    closed = true;
    if (outsideTimer !== null) window.clearTimeout(outsideTimer);
    document.removeEventListener("pointerdown", onOutside, true);
    document.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("resize", close);
    window.removeEventListener("blur", close);
    popover.remove();
    if (closeActiveDatePicker === close) closeActiveDatePicker = null;
  };
  const onOutside = (event: PointerEvent) => {
    const target = event.target as Node | null;
    if (target && !popover.contains(target) && !anchor.contains(target)) close();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") close();
  };
  closeActiveDatePicker = close;

  const position = () => {
    const a = anchor.getBoundingClientRect();
    const p = popover.getBoundingClientRect();
    const gap = 6;
    let left = a.left;
    let top = a.bottom + gap;
    if (top + p.height > window.innerHeight - 8) top = a.top - p.height - gap;
    left = Math.max(8, Math.min(left, window.innerWidth - p.width - 8));
    top = Math.max(8, Math.min(top, window.innerHeight - p.height - 8));
    popover.style.left = `${Math.round(left)}px`;
    popover.style.top = `${Math.round(top)}px`;
  };

  const render = () => {
    title.textContent = `${DATE_PICKER_MONTHS[month]} ${year}`;
    days.replaceChildren();
    const firstWeekday = (new Date(year, month, 1).getDay() + 6) % 7;
    const start = new Date(year, month, 1 - firstWeekday);
    const now = new Date();

    for (let i = 0; i < 42; i++) {
      const date = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
      const y = date.getFullYear();
      const m = date.getMonth();
      const d = date.getDate();
      const button = document.createElement("button");
      button.type = "button";
      button.className = "date-picker-day";
      if (m !== month) button.classList.add("outside");
      if (y === selectedYear && m === selectedMonth && d === selectedDay)
        button.classList.add("selected");
      if (y === now.getFullYear() && m === now.getMonth() && d === now.getDate())
        button.classList.add("today");
      button.textContent = String(d);
      button.addEventListener("click", (event) => {
        event.stopPropagation();
        selectedYear = y;
        selectedMonth = m;
        selectedDay = d;
        // День из соседнего месяца сразу открывает соответствующий месяц,
        // но само окно остаётся на месте.
        year = y;
        month = m;
        render();
      });
      days.appendChild(button);
    }
    requestAnimationFrame(position);
  };

  const shiftMonth = (delta: number) => {
    const total = year * 12 + month + delta;
    const nextYear = Math.floor(total / 12);
    if (nextYear < 1900 || nextYear > 2200) return;
    year = nextYear;
    month = total - nextYear * 12;
    render();
  };

  prev.addEventListener("click", (event) => {
    event.stopPropagation();
    shiftMonth(-1);
  });
  next.addEventListener("click", (event) => {
    event.stopPropagation();
    shiftMonth(1);
  });
  let lastWheelAt = 0;
  const onWheelMonth = (event: WheelEvent) => {
    if (closed) return;
    const amount = Math.abs(event.deltaY) >= Math.abs(event.deltaX)
      ? event.deltaY
      : event.deltaX;
    if (!amount) return;
    event.preventDefault();
    event.stopPropagation();
    const now = Date.now();
    if (now - lastWheelAt < 90) return;
    lastWheelAt = now;
    // Колесо вниз листает на следующий месяц, вверх — на предыдущий.
    shiftMonth(amount > 0 ? 1 : -1);
  };
  popover.addEventListener("wheel", onWheelMonth, { passive: false });
  // Применяем на pointerdown, а не на click: это надёжно срабатывает до
  // возможной потери фокуса WebView после редактирования поля времени.
  const applySelection = () => {
    const [pickedHour, pickedMinute] = readTime();
    const repeatDays = repeatToggle.checked
      ? Math.max(1, Math.min(3650, Math.trunc(Number(repeatInput.value) || 1)))
      : undefined;
    onSelect(
      selectedYear,
      selectedMonth,
      selectedDay,
      pickedHour,
      pickedMinute,
      repeatDays
    );
    close();
  };
  applyButton.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    event.stopPropagation();
    applySelection();
  });
  timeInput.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    applySelection();
  });
  repeatInput.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    applySelection();
  });
  popover.addEventListener("pointerdown", (event) => event.stopPropagation());

  render();
  outsideTimer = window.setTimeout(() => {
    outsideTimer = null;
    if (!closed) document.addEventListener("pointerdown", onOutside, true);
  }, 0);
  document.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("resize", close);
  window.addEventListener("blur", close);
}

function CalChip(props: {
  reminderId: string;
  year: number;
  month: number;
  day: number;
  hour?: number | null;
  minute?: number | null;
  repeatDays?: number;
  hints: boolean;
  onChangeDate: (
    id: string,
    y: number,
    m: number,
    d: number,
    hour: number | null,
    minute: number | null,
    repeatDays?: number
  ) => void;
}) {
  return (
    <button
      type="button"
      className="cal-chip"
      title={props.hints ? "Нажми, чтобы изменить дату или время" : undefined}
      onClick={(event) => {
        event.stopPropagation();
        openAppDatePicker(
          event.currentTarget,
          {
            year: props.year,
            month: props.month,
            day: props.day,
            hour: props.hour ?? null,
            minute: props.minute ?? null,
            repeatDays: props.repeatDays,
          },
          (year, month, day, hour, minute, repeatDays) =>
            props.onChangeDate(props.reminderId, year, month, day, hour, minute, repeatDays)
        );
      }}
    >
      📅 {fmtChipDate(props.month, props.day, props.hour, props.minute)}
      {fmtRepeatShort(props.repeatDays)}
    </button>
  );
}

function UnifiedCheckbox(props: {
  checked: boolean;
  onChange: () => void;
  className?: string;
  ariaLabel?: string;
  disabled?: boolean;
  title?: string;
}) {
  return (
    <label
      className={
        "app-check-wrap" +
        (props.className ? ` ${props.className}` : "") +
        (props.disabled ? " aggregate-only" : "")
      }
      title={props.title}
      onMouseDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
    >
      <input
        className="app-check-input"
        type="checkbox"
        checked={props.checked}
        disabled={props.disabled}
        aria-label={props.ariaLabel}
        onChange={props.onChange}
      />
      <span className="app-check-box" aria-hidden="true" />
    </label>
  );
}

// читаем позицию курсора как { абзац, смещение в тексте абзаца }
function readCaret(
  root: HTMLElement
): { para: number; offset: number } | null {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  const paras = Array.from(root.querySelectorAll<HTMLElement>(".text-para"));
  for (let i = 0; i < paras.length; i++) {
    const span = paras[i].querySelector<HTMLElement>(".text-para-txt");
    if (
      span &&
      (span === range.endContainer || span.contains(range.endContainer))
    ) {
      const pre = range.cloneRange();
      pre.selectNodeContents(span);
      pre.setEnd(range.endContainer, range.endOffset);
      return {
        para: i,
        offset: pre.toString().replace(ZWSP_RE, "").length,
      };
    }
    if (paras[i].contains(range.endContainer)) return { para: i, offset: 0 };
  }
  return null;
}

// устанавливаем одну границу диапазона (начало или конец) в нужном абзаце на
// нужном смещении, учитывая атомарные чипы-ссылки (их длина в смещениях
// равна длине их токена)
function editableOffsetUnits(root: Node): Node[] {
  const units: Node[] = [];
  const visit = (parent: Node) => {
    for (const child of Array.from(parent.childNodes)) {
      if (child.nodeName === "BR") continue;
      if (child.nodeType === Node.TEXT_NODE) {
        units.push(child);
        continue;
      }
      if (
        child instanceof HTMLElement &&
        child.contentEditable === "false"
      ) {
        units.push(child);
        continue;
      }
      visit(child);
    }
  };
  visit(root);
  return units;
}

function firstEditableText(node: Node | null): Text | null {
  if (!node) return null;
  if (node.nodeType === Node.TEXT_NODE) return node as Text;
  if (node instanceof HTMLElement && node.contentEditable === "false")
    return null;
  for (const child of Array.from(node.childNodes)) {
    const found = firstEditableText(child);
    if (found) return found;
  }
  return null;
}

function setRangeBoundary(
  range: Range,
  span: HTMLElement,
  offset: number,
  isStart: boolean
) {
  const first = span.firstChild;
  if (!first || (first.nodeName === "BR" && !first.nextSibling)) {
    if (isStart) range.setStart(span, 0);
    else range.setEnd(span, 0);
    return;
  }
  let remaining = Math.max(0, offset);
  const units = editableOffsetUnits(span);
  for (let unitIndex = 0; unitIndex < units.length; unitIndex++) {
    const child = units[unitIndex];
    if (child.nodeType === Node.TEXT_NODE) {
      const raw = child.textContent ?? "";
      // длина без нулевых пробелов-«якорей» (): они не входят в модель
      let effLen = 0;
      for (let k = 0; k < raw.length; k++)
        if (raw[k] !== ZWSP) effLen++;
      if (remaining <= effLen) {
        // если курсор попадает ровно на конец этого текста, а сразу за ним идёт
        // атомарный значок (чекбокс/календарь), то это граница «у значка»: на
        // строке-пункте текст живёт СПРАВА от значка, поэтому пропускаем этот
        // текстовый узел и даём значку обработаться на следующей итерации —
        // курсор встанет справа от значка (в текст/якорь за ним), а не слева.
        if (remaining === effLen) {
          const sib = units[unitIndex + 1] ?? null;
          const nextIsBoxChip =
            !!sib &&
            sib.nodeType === Node.ELEMENT_NODE &&
            ((sib as HTMLElement).classList.contains("todo-check-inline") ||
              (sib as HTMLElement).classList.contains("cal-chip-inline"));
          if (nextIsBoxChip) {
            remaining -= effLen;
            continue;
          }
        }
        let domOffset = 0;
        let eff = 0;
        while (domOffset < raw.length && eff < remaining) {
          if (raw[domOffset] !== ZWSP) eff++;
          domOffset++;
        }
        // пропускаем сами , чтобы курсор встал в видимую точку
        while (domOffset < raw.length && raw[domOffset] === ZWSP)
          domOffset++;
        if (isStart) range.setStart(child, domOffset);
        else range.setEnd(child, domOffset);
        return;
      }
      remaining -= effLen;
    } else {
      const len = (child.textContent ?? "").length;
      // пустые значки-кнопки (чекбокс/календарь) пропускаем, чтобы курсор
      // встал в соседний текстовый узел, а не на границу элемента — иначе
      // в этом WebView курсор не виден и прыгает на первую строку
      if (len === 0) continue;
      if (remaining < len) {
        // курсор ПЕРЕД чипом: если слева есть текстовый узел (в т.ч. с
        // нулевым пробелом-«якорем»), ставим курсор в него — иначе на
        // границе двух нередактируемых чипов курсор в этом WebView не виден
        const prev = units[unitIndex - 1] ?? null;
        if (prev && prev.nodeType === Node.TEXT_NODE) {
          const praw = prev.textContent ?? "";
          if (isStart) range.setStart(prev, praw.length);
          else range.setEnd(prev, praw.length);
        } else if (isStart) range.setStartBefore(child);
        else range.setEndBefore(child);
        return;
      }
      if (remaining === len) {
        // курсор ПОСЛЕ чипа: предпочитаем соседний текстовый узел справа,
        // пропуская нулевые пробелы-«якоря», чтобы курсор был виден
        const next = units[unitIndex + 1] ?? null;
        if (next && next.nodeType === Node.TEXT_NODE) {
          const nraw = next.textContent ?? "";
          let d = 0;
          while (d < nraw.length && nraw[d] === ZWSP) d++;
          if (isStart) range.setStart(next, d);
          else range.setEnd(next, d);
        } else if (isStart) range.setStartAfter(child);
        else range.setEndAfter(child);
        return;
      }
      remaining -= len;
    }
  }
  if (isStart) range.setStart(span, span.childNodes.length);
  else range.setEnd(span, span.childNodes.length);
}

// ставим курсор в нужный абзац на нужное смещение
function placeCaret(root: HTMLElement, para: number, offset: number) {
  const paras = Array.from(root.querySelectorAll<HTMLElement>(".text-para"));
  const target = paras[Math.max(0, Math.min(para, paras.length - 1))];
  if (!target) return;
  const span = target.querySelector<HTMLElement>(".text-para-txt");
  if (!span) return;
  const sel = window.getSelection();
  const range = document.createRange();
  const markers = Array.from(span.children).filter((child) =>
    child.classList.contains("bullet-inline") ||
    child.classList.contains("todo-check-inline") ||
    child.classList.contains("cal-chip-inline")
  ) as HTMLElement[];
  if (markers.length > 0) {
    const firstMarker = markers[0];
    const lastMarker = markers[markers.length - 1];
    let leadingLength = 0;
    for (const node of Array.from(span.childNodes)) {
      if (node === firstMarker) break;
      if (node.nodeType === Node.TEXT_NODE)
        leadingLength += (node.textContent ?? "").replace(ZWSP_RE, "").length;
    }
    // Начало текста строки со значками всегда находится справа от ПОСЛЕДНЕГО
    // значка. Для пары «чекбокс + календарь» нельзя останавливаться между ними:
    // WebView там не рисует курсор.
    if (offset === leadingLength) {
      const next = lastMarker.nextSibling;
      const nextText = firstEditableText(next);
      if (nextText) {
        const raw = nextText.textContent ?? "";
        let domOffset = 0;
        while (domOffset < raw.length && raw[domOffset] === ZWSP) domOffset++;
        range.setStart(nextText, domOffset);
      } else {
        range.setStartAfter(lastMarker);
      }
      range.collapse(true);
      sel?.removeAllRanges();
      sel?.addRange(range);
      return;
    }
  }
  setRangeBoundary(range, span, offset, true);
  range.collapse(true);
  sel?.removeAllRanges();
  sel?.addRange(range);
}

// ставим курсор ЛЕВЕЕ первого значка (чекбокс/календарь) — в текстовый
// «якорь» перед ним, чтобы курсор был виден и с левой стороны значка
function placeCaretLeftOfChip(root: HTMLElement, para: number) {
  const paras = Array.from(root.querySelectorAll<HTMLElement>(".text-para"));
  const span = paras[para]?.querySelector<HTMLElement>(".text-para-txt");
  if (!span) return;
  let chip: ChildNode | null = null;
  for (const ch of Array.from(span.childNodes)) {
    if (
      ch.nodeType === Node.ELEMENT_NODE &&
      ((ch as HTMLElement).classList.contains("todo-check-inline") ||
        (ch as HTMLElement).classList.contains("cal-chip-inline") ||
        (ch as HTMLElement).classList.contains("bullet-inline"))
    ) {
      chip = ch;
      break;
    }
  }
  if (!chip) return;
  const prev = chip.previousSibling;
  const sel = window.getSelection();
  const range = document.createRange();
  if (prev && prev.nodeType === Node.TEXT_NODE) {
    range.setStart(prev, (prev.textContent ?? "").length);
  } else {
    range.setStartBefore(chip);
  }
  range.collapse(true);
  sel?.removeAllRanges();
  sel?.addRange(range);
}

// текущий курсор стоит ЛЕВЕЕ значка (чекбокса/календаря) в своём абзаце?
function caretBeforeChip(root: HTMLElement): boolean {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) return false;
  const r = sel.getRangeAt(0);
  const spans = Array.from(
    root.querySelectorAll<HTMLElement>(".text-para-txt")
  );
  for (const span of spans) {
    if (!span.contains(r.startContainer)) continue;
    let chip: ChildNode | null = null;
    for (const ch of Array.from(span.childNodes)) {
      if (
        ch.nodeType === Node.ELEMENT_NODE &&
        ((ch as HTMLElement).classList.contains("todo-check-inline") ||
          (ch as HTMLElement).classList.contains("cal-chip-inline") ||
          (ch as HTMLElement).classList.contains("bullet-inline"))
      ) {
        chip = ch;
        break;
      }
    }
    if (!chip) return false;
    const chipRange = document.createRange();
    chipRange.selectNode(chip);
    // курсор начинается на границе значка или раньше — значит слева от него
    return r.compareBoundaryPoints(Range.START_TO_START, chipRange) <= 0;
  }
  return false;
}

// восстанавливаем выделение (диапазон) после пересборки DOM
function placeRange(
  root: HTMLElement,
  s: { sp: number; so: number; ep: number; eo: number }
) {
  const paras = Array.from(root.querySelectorAll<HTMLElement>(".text-para"));
  const clamp = (p: number) => Math.max(0, Math.min(p, paras.length - 1));
  const startSpan =
    paras[clamp(s.sp)]?.querySelector<HTMLElement>(".text-para-txt");
  const endSpan =
    paras[clamp(s.ep)]?.querySelector<HTMLElement>(".text-para-txt");
  if (!startSpan || !endSpan) return;
  const range = document.createRange();
  setRangeBoundary(range, startSpan, s.so, true);
  setRangeBoundary(range, endSpan, s.eo, false);
  const sel = window.getSelection();
  sel?.removeAllRanges();
  sel?.addRange(range);
}

// сопоставляем точку DOM (узел + смещение) с моделью { абзац, смещение }
function pointToModel(
  root: HTMLElement,
  container: Node,
  domOffset: number
): { para: number; offset: number } | null {
  const paras = Array.from(root.querySelectorAll<HTMLElement>(".text-para"));
  for (let i = 0; i < paras.length; i++) {
    const span = paras[i].querySelector<HTMLElement>(".text-para-txt");
    if (span && (span === container || span.contains(container))) {
      const range = document.createRange();
      range.selectNodeContents(span);
      range.setEnd(container, domOffset);
      return {
        para: i,
        offset: range.toString().replace(ZWSP_RE, "").length,
      };
    }
    if (paras[i].contains(container)) return { para: i, offset: 0 };
  }
  return null;
}

// читаем выделение как диапазон { начало, конец } в модели абзацев
function readSelectionRange(
  root: HTMLElement
): { sp: number; so: number; ep: number; eo: number } | null {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (range.collapsed) return null;
  const a = pointToModel(root, range.startContainer, range.startOffset);
  const b = pointToModel(root, range.endContainer, range.endOffset);
  if (!a || !b) return null;
  if (a.para > b.para || (a.para === b.para && a.offset > b.offset))
    return { sp: b.para, so: b.offset, ep: a.para, eo: a.offset };
  return { sp: a.para, so: a.offset, ep: b.para, eo: b.offset };
}

// точка вставки под курсором мыши
function caretPointFromEvent(
  e: React.DragEvent
): { container: Node; offset: number } | null {
  const x = e.clientX;
  const y = e.clientY;
  const doc = document as any;
  if (doc.caretRangeFromPoint) {
    const r = doc.caretRangeFromPoint(x, y) as Range | null;
    if (r) return { container: r.startContainer, offset: r.startOffset };
  }
  if (doc.caretPositionFromPoint) {
    const p = doc.caretPositionFromPoint(x, y);
    if (p) return { container: p.offsetNode, offset: p.offset };
  }
  return null;
}

type DragFrag = {
  text: string;
  calId?: string;
  checked?: boolean;
  bullet?: boolean;
  // При копировании календарной строки заранее создаём новый lineId,
  // чтобы клонированное напоминание ссылалось именно на вставленную строку.
  newLineId?: string;
};

// Встроенная ссылка на заметку хранится прямо в тексте строки как токен
// <id>. В DOM это атомарный чип (contentEditable=false), поэтому
// для кода ссылка ведёт себя как один «символ-объект»: её можно поставить в
// середину текста, выделять и переносить как обычное слово.
const LINK_OPEN = "";
const LINK_TOKEN_RE = /([^]*)/g;
function makeLinkToken(id: string): string {
  return "" + id + "";
}
function linkIdsInText(text: string): string[] {
  const ids: string[] = [];
  LINK_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = LINK_TOKEN_RE.exec(text))) ids.push(m[1]);
  return ids;
}
// длина токена-ссылки, начинающегося РОВНО на позиции pos в тексте (иначе 0)
function linkTokenStartingAt(text: string, pos: number): number {
  LINK_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = LINK_TOKEN_RE.exec(text))) {
    if (m.index === pos) return m[0].length;
    if (m.index > pos) break;
  }
  return 0;
}
// длина токена-ссылки, заканчивающегося РОВНО на позиции pos в тексте (иначе 0)
function linkTokenEndingAt(text: string, pos: number): number {
  LINK_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = LINK_TOKEN_RE.exec(text))) {
    if (m.index + m[0].length === pos) return m[0].length;
  }
  return 0;
}
function stripLinkTokens(text: string, titleById: Map<string, string>): string {
  return text.replace(LINK_TOKEN_RE, (_m, id) => "🔗 " + (titleById.get(id) || "Заметка"));
}

function plainTextFromFrags(
  frags: DragFrag[],
  titleById: Map<string, string>
): string {
  return frags
    .map((frag) =>
      (frag.bullet ? "• " : "") + stripLinkTokens(frag.text, titleById)
    )
    .join("\n");
}

// общий буфер перетаскивания строк между текстовыми блоками (один JS-контекст)
let dragPayload: DragFrag[] | null = null;

// последняя известная позиция курсора в текстовом блоке (для кнопки «+»):
// какой блок и в какой строке был курсор
let activeTextCaret: { blockId: string; line: number } | null = null;
let activeTextSelection: { blockId: string; start: number; end: number } | null = null;
// строка, в которую нужно вернуть курсор после добавления чекбокса/календаря
// через кнопку «+» (иначе при пересборке DOM курсор теряется/перескакивает)
let pendingTextCaret: { blockId: string; lineId: string } | null = null;

// заметка, которую тащат из дерева слева, чтобы вставить ссылку в текст
let draggedNoteLink: { id: string; title: string } | null = null;

// буфер копирования строк (Ctrl+C / контекстное меню), чтобы при вставке
// сохранялись метки календаря и ссылки на заметки
let clipFrags: { text: string; frags: DragFrag[] } | null = null;

// какие строки выделены целиком — те переносят свой календарь
function fragsFromSelection(
  lines: TextLine[],
  sel: { sp: number; so: number; ep: number; eo: number }
): DragFrag[] {
  const { sp, so, ep, eo } = sel;
  if (sp === ep) {
    const l = lines[sp];
    const whole = so === 0 && eo === l.text.length;
    return [
      {
        text: l.text.slice(so, eo),
        calId: whole ? l.calendarId : undefined,
        checked: whole ? l.checked : undefined,
        bullet: whole ? l.bullet : undefined,
      },
    ];
  }
  const out: DragFrag[] = [];
  const first = lines[sp];
  out.push({
    text: first.text.slice(so),
    calId: so === 0 ? first.calendarId : undefined,
    checked: so === 0 ? first.checked : undefined,
    bullet: so === 0 ? first.bullet : undefined,
  });
  for (let i = sp + 1; i < ep; i++)
    out.push({
      text: lines[i].text,
      calId: lines[i].calendarId,
      checked: lines[i].checked,
      bullet: lines[i].bullet,
    });
  const last = lines[ep];
  out.push({
    text: last.text.slice(0, eo),
    calId: eo === last.text.length ? last.calendarId : undefined,
    checked: eo === last.text.length ? last.checked : undefined,
    bullet: eo === last.text.length ? last.bullet : undefined,
  });
  return out;
}

// удаляем выделение из строк; календарь полностью выделенной строки уезжает с ней
function removeRange(
  lines: TextLine[],
  sel: { sp: number; so: number; ep: number; eo: number }
): { lines: TextLine[]; gapPara: number; gapOffset: number } {
  const { sp, so, ep, eo } = sel;
  const head = lines[sp].text.slice(0, so);
  const tail = lines[ep].text.slice(eo);
  const headTraveled = so === 0 && (sp < ep || eo === lines[sp].text.length);
  const merged: TextLine = {
    id: lines[sp].id,
    text: head + tail,
    calendarId: headTraveled ? undefined : lines[sp].calendarId,
    checked: headTraveled ? undefined : lines[sp].checked,
    bullet: headTraveled ? undefined : lines[sp].bullet,
  };
  const newLines = [...lines.slice(0, sp), merged, ...lines.slice(ep + 1)];
  return { lines: newLines, gapPara: sp, gapOffset: head.length };
}

// пересчитываем точку сброса после удаления исходного диапазона
function adjustDropWithin(
  sel: { sp: number; so: number; ep: number; eo: number },
  dp: number,
  doff: number,
  gapOffset: number
): { para: number; offset: number } {
  const { sp, so, ep, eo } = sel;
  if (dp < sp) return { para: dp, offset: doff };
  if (dp > ep) return { para: dp - (ep - sp), offset: doff };
  if (dp === sp && doff <= so) return { para: sp, offset: doff };
  if (dp === ep && doff >= eo)
    return { para: sp, offset: gapOffset + (doff - eo) };
  return { para: sp, offset: gapOffset };
}

// вставляем фрагменты (с их календарями) в точку сброса, разбивая абзац
function insertFrags(
  lines: TextLine[],
  dp: number,
  doff: number,
  frags: DragFrag[]
): { lines: TextLine[]; caret: { para: number; offset: number } } {
  const target = lines[dp];
  const before = target.text.slice(0, doff);
  const after = target.text.slice(doff);
  const dropCal = target.calendarId;
  const dropChecked = target.checked;
  const dropBullet = target.bullet;
  const pieces: TextLine[] = [];
  const f0 = frags[0];
  // Отдельной строкой делаем только фрагмент с датой/чекбоксом — это свойства
  // строки. Ссылки на заметки встроены в текст и переносятся как обычные символы.
  const f0Boxed = !!f0.calId || f0.checked !== undefined || !!f0.bullet;
  if (f0Boxed) {
    if (before !== "" || dropCal || dropChecked !== undefined || dropBullet)
      pieces.push({
        id: crypto.randomUUID(),
        text: before,
        calendarId: dropCal,
        checked: dropChecked,
        bullet: dropBullet,
      });
    pieces.push({
      id: f0.newLineId ?? crypto.randomUUID(),
      text: f0.text,
      calendarId: f0.calId,
      checked: f0.checked,
      bullet: f0.bullet,
    });
  } else {
    pieces.push({
      id: crypto.randomUUID(),
      text: before + f0.text,
      calendarId: dropCal,
      checked: dropChecked,
      bullet: dropBullet,
    });
  }
  for (let i = 1; i < frags.length; i++)
    pieces.push({
      id: frags[i].newLineId ?? crypto.randomUUID(),
      text: frags[i].text,
      calendarId: frags[i].calId,
      checked: frags[i].checked,
      bullet: frags[i].bullet,
    });
  const lastPieceIdx = pieces.length - 1;
  const caretOffset = pieces[lastPieceIdx].text.length;
  const lastBoxed =
    !!pieces[lastPieceIdx].calendarId ||
    pieces[lastPieceIdx].checked !== undefined;
  const lastBullet = !!pieces[lastPieceIdx].bullet;
  if (lastBoxed || lastBullet) {
    if (after !== "")
      pieces.push({
        id: crypto.randomUUID(),
        text: after,
        calendarId: undefined,
        checked: undefined,
      });
  } else {
    pieces[lastPieceIdx].text += after;
  }
  const newLines = [...lines.slice(0, dp), ...pieces, ...lines.slice(dp + 1)];
  return {
    lines: newLines,
    caret: { para: dp + lastPieceIdx, offset: caretOffset },
  };
}

// при переносе целой строки (списка/календаря) removeRange оставляет на месте
// источника пустую строку-остаток — здесь убираем её, чтобы не появлялась
// лишняя строка
function dropEmptyPlaceholder(
  lines: TextLine[],
  placeholderId: string,
  caret: { para: number; offset: number } | null
): { lines: TextLine[]; caret: { para: number; offset: number } | null } {
  if (lines.length <= 1) return { lines, caret };
  const idx = lines.findIndex((l) => l.id === placeholderId);
  if (idx === -1) return { lines, caret };
  const ph = lines[idx];
  if (ph.text !== "" || ph.calendarId || ph.checked !== undefined || ph.bullet)
    return { lines, caret };
  const newLines = lines.filter((_, i) => i !== idx);
  let newCaret = caret;
  if (caret && caret.para > idx)
    newCaret = { para: caret.para - 1, offset: caret.offset };
  else if (caret && caret.para === idx)
    newCaret = { para: Math.max(0, idx - 1), offset: 0 };
  return { lines: newLines, caret: newCaret };
}

// собираем текст каждого абзаца из DOM (без текста кнопки-календаря)
function readParaTexts(root: HTMLElement): string[] {
  return Array.from(root.querySelectorAll<HTMLElement>(".text-para")).map(
    (p) => {
      const clone = p.cloneNode(true) as HTMLElement;
      clone
        .querySelectorAll(".cal-chip-inline, .todo-check-inline")
        .forEach((n) => n.remove());
      // убираем нулевые пробелы-«якоря» — в модели их нет
      return (clone.textContent ?? "").replace(ZWSP_RE, "");
    }
  );
}

// императивно (пере)собираем абзацы редактора
function renderParas(
  root: HTMLElement,
  lines: TextLine[],
  calById: Map<string, Reminder>,
  onChangeDate: (
    id: string,
    y: number,
    m: number,
    d: number,
    hour: number | null,
    minute: number | null,
    repeatDays?: number
  ) => void,
  onOpenNote: (noteId: string) => void,
  noteTitleById: Map<string, string>,
  onToggleCheck: (lineId: string) => void
) {
  root.innerHTML = "";
  for (const l of lines) {
    const r = l.calendarId ? calById.get(l.calendarId) : undefined;
    const isTodo = l.checked !== undefined;
    const isBullet = !!l.bullet;
    const para = document.createElement("div");
    para.className =
      "text-para" +
      (r ? " has-cal" : "") +
      (r?.done ? " done" : "") +
      (isTodo ? " is-todo" : "") +
      (isBullet ? " is-bullet" : "") +
      (isTodo && l.checked ? " checked" : "");
    para.dataset.id = l.id;

    const span = document.createElement("span");
    span.className = "text-para-txt";

    // ведущие пробелы/табы рисуем ДО значков, чтобы их можно было ставить перед ними
    const wsLen = (l.text.match(/^[ \t]*/) || [""])[0].length;
    if (wsLen > 0)
      span.appendChild(document.createTextNode(l.text.slice(0, wsLen)));

    // если перед значком нет обычного текста (нет ведущего отступа), ставим
    // нулевой пробел-«якорь» СЛЕВА от значка — иначе в этом WebView курсор
    // слева от чекбокса/календаря не отрисовывается
    if ((isTodo || !!r || isBullet) && wsLen === 0)
      span.appendChild(document.createTextNode(ZWSP));

    if (isBullet) {
      const marker = document.createElement("span");
      marker.className = "bullet-inline";
      marker.contentEditable = "false";
      span.appendChild(marker);
    }

    // чекбокс — атомарный встроенный значок (пустой текст, рисуется через CSS)
    if (isTodo) {
      const cb = document.createElement("span");
      const aggregateOnly = !!r && isRecurringReminder(r);
      cb.className =
        "todo-check-inline app-check-box inline-check" +
        (l.checked ? " checked" : "") +
        (aggregateOnly ? " aggregate-only" : "");
      cb.contentEditable = "false";
      cb.title = aggregateOnly
        ? "Итог серии: заверши отдельные повторы в календаре"
        : l.checked
        ? "Снять отметку"
        : "Отметить выполненным";
      if (aggregateOnly) cb.setAttribute("aria-disabled", "true");
      const lineId = l.id;
      cb.addEventListener("mousedown", (e) => e.stopPropagation());
      cb.addEventListener("click", (e) => {
        e.stopPropagation();
        e.preventDefault();
        if (aggregateOnly) return;
        onToggleCheck(lineId);
      });
      span.appendChild(cb);
    }

    // календарь — атомарный встроенный значок (текст через CSS ::before)
    if (r) {
      const chip = document.createElement("span");
      chip.className = "cal-chip-inline";
      chip.contentEditable = "false";
      chip.dataset.label =
        "📅 " +
        fmtChipDate(r.month, r.day, r.hour, r.minute) +
        fmtRepeatShort(r.repeatDays);
      chip.title = r.repeatDays
        ? `Повтор каждые ${r.repeatDays} дн. Нажми, чтобы изменить.`
        : "Нажми, чтобы изменить дату или время";
      chip.addEventListener("mousedown", (e) => {
        e.stopPropagation();
        e.preventDefault();
      });
      chip.addEventListener("click", (e) => {
        e.stopPropagation();
        e.preventDefault();
        openAppDatePicker(
          chip,
          {
            year: r.year,
            month: r.month,
            day: r.day,
            hour: r.hour ?? null,
            minute: r.minute ?? null,
            repeatDays: r.repeatDays,
          },
          (year, month, day, hour, minute, repeatDays) =>
            onChangeDate(r.id, year, month, day, hour, minute, repeatDays)
        );
      });
      span.appendChild(chip);
    }

    // остальной текст со встроенными ссылкам�� на заметки
    const rest = l.text.slice(wsLen);
    if (rest === "") {
      // пустая строка со значком (чекбокс/календарь): ставим нулевой
      // пробел-«якорь» ПОСЛЕ значка, чтобы курсор встал внутрь текстового
      // узла сразу за ним. Между contentEditable=false значком и <br> курсор
      // в этом WebView не отрисовывается и прыгает на первую строку.
      if (isTodo || !!r || isBullet)
        span.appendChild(document.createTextNode(ZWSP));
      else if (wsLen === 0)
        span.appendChild(document.createElement("br"));
    } else {
      // Видимый текст находится в отдельной оболочке ПОСЛЕ всех значков.
      // Благодаря этому зачёркивание применяется только к тексту справа,
      // не затрагивая ведущие Tab/пробелы, чекбокс и календарь.
      const textHost = document.createElement("span");
      textHost.className = "text-para-tail";
      let last = 0;
      LINK_TOKEN_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = LINK_TOKEN_RE.exec(rest))) {
        if (m.index > last)
          textHost.appendChild(
            document.createTextNode(rest.slice(last, m.index))
          );
        const linkId = m[1];
        const chip = document.createElement("span");
        chip.className = "note-link-inline";
        chip.contentEditable = "false";
        // сам токен-символ прячем во вложенный span с font-size:0, чтобы у
        // чипа был обычный размер шрифта — иначе курсор сразу после
        // ссылки становится невидимым
        const tok = document.createElement("span");
        tok.className = "note-link-token";
        tok.textContent = m[0];
        chip.appendChild(tok);
        chip.dataset.title = noteTitleById.get(linkId) || "Заметка";
        chip.title = "Открыть заметку";
        chip.addEventListener("mousedown", (e) => e.stopPropagation());
        chip.addEventListener("click", (e) => {
          e.stopPropagation();
          e.preventDefault();
          onOpenNote(linkId);
        });
        // нулевой пробел-«якорь» перед ссылкой даёт курсору видимую позицию
        // Слева от чипа: ставим его, когда перед ссылкой нет обычного текста
        // (начало строки, значок календаря/чекбокса или другая ссылка),
        // иначе между двумя нередактируемыми чипами курсор в этом WebView
        // не отрисовывается
        const prevNode = textHost.lastChild;
        if (prevNode && prevNode.nodeType === Node.ELEMENT_NODE)
          textHost.appendChild(document.createTextNode(ZWSP));
        textHost.appendChild(chip);
        last = m.index + m[0].length;
      }
      if (last < rest.length)
        textHost.appendChild(document.createTextNode(rest.slice(last)));
      // если строка заканчивается чипом-ссылкой (после неё нет обычного
      // текста), добавляем невидимый якорь справа от ссылки
      const tail = textHost.lastChild;
      if (
        tail &&
        tail.nodeType === Node.ELEMENT_NODE &&
        (tail as HTMLElement).classList.contains("note-link-inline")
      ) {
        textHost.appendChild(document.createTextNode(ZWSP));
      }
      span.appendChild(textHost);
    }
    para.appendChild(span);
    root.appendChild(para);
  }
}

// висячий отступ для строк-пунктов (чекбокс/календарь): перенесённый текст
// выравниваем под началом текста первой строки — после ведущего отступа и
// значков, — как просил пользователь. Меряем реальное положение значков и
// задаём span padding-left + отрицательный text-indent (классический hanging).
// Измеряет ширину самого длинного слова в тексте строки (без самих значков).
let wordMeasureCanvas: HTMLCanvasElement | null = null;
function longestWordWidth(span: HTMLElement): number {
  let plain = "";
  for (const node of Array.from(span.childNodes)) {
    if (node.nodeType === Node.TEXT_NODE) plain += node.textContent ?? "";
  }
  const words = plain
    .split(ZWSP)
    .join("")
    .split(INLINE_TAB_ANCHOR)
    .join("")
    .split(/\s+/)
    .filter(Boolean);
  if (!words.length) return 0;
  if (!wordMeasureCanvas) wordMeasureCanvas = document.createElement("canvas");
  const ctx = wordMeasureCanvas.getContext("2d");
  if (!ctx) return 0;
  const style = window.getComputedStyle(span);
  ctx.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  let longest = 0;
  for (const word of words) {
    const width = ctx.measureText(word).width;
    if (width > longest) longest = width;
  }
  return longest;
}

function layoutBoxIndents(root: HTMLElement) {
  const paras = Array.from(
    root.querySelectorAll<HTMLElement>(
      ".text-para.is-todo, .text-para.has-cal, .text-para.is-bullet"
    )
  );
  for (const para of paras) {
    const span = para.querySelector<HTMLElement>(".text-para-txt");
    if (!span) continue;
    span.style.paddingLeft = "";
    span.style.textIndent = "";
    const chips = Array.from(
      span.querySelectorAll<HTMLElement>(
        ".todo-check-inline, .cal-chip-inline, .bullet-inline"
      )
    );
    if (!chips.length) continue;
    const spanLeft = span.getBoundingClientRect().left;
    let maxRight = spanLeft;
    for (const ch of chips) {
      const right = ch.getBoundingClientRect().right;
      if (right > maxRight) maxRight = right;
    }
    // +6px — тот же margin-right, что у значков, чтобы текст переносов встал
    // ровно под началом текста первой строки
    const hang = Math.round(maxRight - spanLeft + 6);
    if (hang > 0) {
      span.style.paddingLeft = hang + "px";
      span.style.textIndent = -hang + "px";
    }
    // Слово длиннее свободного места разрывается сразу справа от значка,
    // а не уезжает целиком на следующую строку.
    const avail = span.clientWidth - Math.max(0, hang) - 1;
    if (avail > 0 && longestWordWidth(span) > avail)
      span.classList.add("break-any");
    else span.classList.remove("break-any");
  }
}

function TextBlock(props: {
  blockId: string;
  noteId: string;
  lines: TextLine[];
  calById: Map<string, Reminder>;
  onChange: (lines: TextLine[]) => void;
  onFocus: () => void;
  onCalendarLine: (lineId: string) => void;
  onCloneCalendar: (
    sourceId: string,
    lineId: string,
    text: string,
    checked?: boolean
  ) => string;
  onChangeDate: (
    id: string,
    y: number,
    m: number,
    d: number,
    hour: number | null,
    minute: number | null,
    repeatDays?: number
  ) => void;
  onOpenNote: (noteId: string) => void;
  noteTitleById: Map<string, string>;
  onHistoryBoundary: () => void;
}) {
  const editorRef = useRef<HTMLDivElement>(null);
  // куда поставить курсор после пересборки DOM
  const caretRef = useRef<{ para: number; offset: number } | null>(null);
  // Таймер безопасного возврата видимости курсора после того, как мы его
  // спрятали на время вертикального перехода стрелкой (см. handleKeyDown).
  const caretHideTimerRef = useRef<number | null>(null);
  // когда нужно поставить курсор СЛЕВА от значка после перерисовки
  const placeCaretLeftRef = useRef<number | null>(null);
  // какое выделение восстановить после пересборки DOM (например, после Tab)
  const selRestoreRef = useRef<{
    sp: number;
    so: number;
    ep: number;
    eo: number;
  } | null>(null);
  // последняя отрисованная структура (чтобы не трогать DOM при простом наборе)
  const sigRef = useRef<string>("");
  // последний отрисованный текст строк (для синхронизации неактивных копий блока)
  const textSigRef = useRef<string>("");
  // принудительная пересборка DOM (например, после вставки текста)
  const forceRenderRef = useRef(false);
  // Источник перетаскивания (выделенный диапазон внутри редактора)
  const dragSelRef = useRef<{
    sp: number;
    so: number;
    ep: number;
    eo: number;
  } | null>(null);
  const propsRef = useRef(props);
  propsRef.current = props;

  // плейсхолдер «Пиши здесь...» показываем только для пустой строки без
  // значка календаря/чекбокса — иначе он накладывается на значок
  const only = props.lines.length === 1 ? props.lines[0] : null;
  const isEmpty =
    !!only &&
    only.text === "" &&
    only.checked === undefined &&
    !only.bullet &&
    !only.calendarId;

  // пересобираем строки из текста абзацев, сохраняя id и привязку к календарю
  function reconcile(newTexts: string[]): TextLine[] {
    const oldLines = props.lines;
    let start = 0;
    while (
      start < oldLines.length &&
      start < newTexts.length &&
      oldLines[start].text === newTexts[start]
    )
      start++;
    let endOld = oldLines.length - 1;
    let endNew = newTexts.length - 1;
    while (
      endOld >= start &&
      endNew >= start &&
      oldLines[endOld].text === newTexts[endNew]
    ) {
      endOld--;
      endNew--;
    }
    const result: TextLine[] = [];
    for (let i = 0; i < start; i++) result.push(oldLines[i]);
    const midOld = oldLines.slice(start, endOld + 1);
    for (let i = start; i <= endNew; i++) {
      const reuse = midOld[i - start];
      result.push(
        reuse
          ? { ...reuse, text: newTexts[i] }
          : { id: crypto.randomUUID(), text: newTexts[i] }
      );
    }
    for (let i = endOld + 1; i < oldLines.length; i++) result.push(oldLines[i]);
    return result.length ? result : [{ id: crypto.randomUUID(), text: "" }];
  }

  function commit(
    newTexts: string[],
    caret: { para: number; offset: number } | null
  ) {
    const lines = reconcile(newTexts);
    caretRef.current = caret;
    props.onChange(lines);
  }

  // как commit, но строки уже готовы (с id и календарями) — без reconcile
  function commitLines(
    newLines: TextLine[],
    caret: { para: number; offset: number } | null
  ) {
    const base = newLines.length
      ? newLines
      : [{ id: crypto.randomUUID(), text: "" }];
    caretRef.current = caret;
    props.onChange(base);
  }

  // переключить чекбокс строки-пункта
  function toggleCheck(lineId: string) {
    const cur = propsRef.current;
    forceRenderRef.current = true;
    commitLines(
      cur.lines.map((l) =>
        l.id === lineId ? { ...l, checked: !l.checked } : l
      ),
      null
    );
  }

  // висячий отступ строк-пунктов пересчитываем при изменении ширины редактора
  useEffect(() => {
    const root = editorRef.current;
    if (!root) return;
    const ro = new ResizeObserver(() => layoutBoxIndents(root));
    ro.observe(root);
    return () => ro.disconnect();
  }, []);

  // (пере)собираем DOM только при изменении структуры, а не при наборе текста
  useLayoutEffect(() => {
    const root = editorRef.current;
    if (!root) return;
    const cur = propsRef.current;
    const signature = cur.lines
      .map((l) => {
        const r = l.calendarId ? cur.calById.get(l.calendarId) : undefined;
        const linkTitles = linkIdsInText(l.text)
          .map((id) => cur.noteTitleById.get(id) ?? "")
          .join(",");
        return (
          l.id +
          ":" +
          (r
            ? `${r.year}-${r.month}-${r.day}-${r.hour ?? ""}-${
                r.minute ?? ""
              }-${r.done ? 1 : 0}`
            : "") +
          (linkTitles ? ":L:" + linkTitles : "") +
          (l.checked === undefined ? "" : ":C:" + (l.checked ? 1 : 0)) +
          (l.bullet ? ":B:1" : "")
        );
      })
      .join("|");
    // подпись по тексту строк: если копия блока не в фокусе (вторая панель),
    // пересобираем её DOM при изменении текста, чтобы панели были синхронны
    const textSig = cur.lines.map((l) => l.text).join("");
    const isFocused = root.contains(document.activeElement);
    const needRender =
      sigRef.current !== signature ||
      root.childNodes.length === 0 ||
      forceRenderRef.current ||
      (!isFocused && textSigRef.current !== textSig);
    if (needRender) {
      sigRef.current = signature;
      textSigRef.current = textSig;
      forceRenderRef.current = false;
      renderParas(
        root,
        cur.lines,
        cur.calById,
        cur.onChangeDate,
        cur.onOpenNote,
        cur.noteTitleById,
        toggleCheck
      );
      layoutBoxIndents(root);
      const caret = caretRef.current;
      const selR = selRestoreRef.current;
      const leftPara = placeCaretLeftRef.current;
      const active = document.activeElement;
      if (selR && active && root.contains(active)) {
        placeRange(root, selR);
      } else if (leftPara !== null && active && root.contains(active)) {
        placeCaretLeftOfChip(root, leftPara);
      } else if (caret && active && root.contains(active)) {
        placeCaret(root, caret.para, caret.offset);
      }
    }
    // курсор в только что добавленную через «+» строку (чекбокс/календарь).
    // ВАЖНО: focus() у contentEditable в этом WebView сбрасывает выделение
    // на начало (часто асинхронно), поэтому фокус ставим РОВНО ОДИН РАЗ и
    // только если редактор не в фокусе. А сам курсор ставим несколько раз
    // БЕЗ повторного focus(): сразу, в следующем кадре и макрозадачей —
    // поздние вызовы срабатывают уже после сброса от focus() и потому решающие.
    // «память» о строке очищаем только когда нашли её в этом блоке.
    if (pendingTextCaret && pendingTextCaret.blockId === cur.blockId) {
      const tIdx = cur.lines.findIndex(
        (l) => l.id === pendingTextCaret!.lineId
      );
      if (tIdx >= 0) {
        const off = cur.lines[tIdx].text.length;
        pendingTextCaret = null;
        const place = () => {
          const r2 = editorRef.current;
          if (!r2 || !r2.isConnected) return;
          // фокус возвращаем только если редактор его потерял — повторный
          // focus() у contentEditable в этом WebView сбрасывает курсор на
          // начало, поэтому лишний раз его не дёргаем
          if (!r2.contains(document.activeElement)) r2.focus();
          placeCaret(r2, tIdx, off);
        };
        place();
        requestAnimationFrame(place);
        setTimeout(place, 0);
      }
    }
    caretRef.current = null;
    selRestoreRef.current = null;
    placeCaretLeftRef.current = null;
  });

  // подсветка выделения для атомарных чипов (ссылка/календарь/чекбокс):
  // нативное ::selection не красит псевдо-контент (::before), поэтому метим
  // класс сами по диапазону выделения
  useEffect(() => {
    const root = editorRef.current;
    if (!root) return;
    const onSelChange = () => {
      // курсор на строке со значком не должен стоять ДО ведущих табов (у
      // самого левого края из-за висячего отступа) — это выглядит как лишний
      // курсор. Переносим его в чистую позицию сразу слева от значка.
      const selC = window.getSelection();
      if (
        selC &&
        selC.rangeCount > 0 &&
        selC.isCollapsed &&
        root.contains(document.activeElement)
      ) {
        const c = readCaret(root);
        if (c) {
          const l = propsRef.current.lines[c.para];
          const boxed = !!l && (l.checked !== undefined || !!l.calendarId || !!l.bullet);
          const lw = ((l?.text ?? "").match(/^[ \t]*/) || [""])[0].length;
          if (boxed && lw > 0 && c.offset < lw && caretBeforeChip(root)) {
            placeCaretLeftOfChip(root, c.para);
          }
        }
      }
      // Возвращаем видимость курсора после нормализации: до этого момента он
      // мог быть спрятан на время вертикального перехода стрелкой.
      if (root.style.caretColor) {
        root.style.caretColor = "";
        if (caretHideTimerRef.current) {
          window.clearTimeout(caretHideTimerRef.current);
          caretHideTimerRef.current = null;
        }
      }
      const sel = window.getSelection();
      let range: Range | null = null;
      if (sel && sel.rangeCount > 0 && !sel.isCollapsed) {
        const r = sel.getRangeAt(0);
        if (root.contains(r.startContainer) || root.contains(r.endContainer))
          range = r;
      }
      // Нередактируемые значки образуют одну атомарную группу: каретка
      // не должна останавливаться между чекбоксом, календарём и маркером.
      const collapsed = window.getSelection();
      if (collapsed?.isCollapsed && collapsed.rangeCount) {
        const caretRange = collapsed.getRangeAt(0);
        const host = caretRange.startContainer;
        if (host instanceof Element) {
          const offset = caretRange.startOffset;
          const before = host.childNodes[offset - 1];
          const after = host.childNodes[offset];
          const isMarker = (node: Node | undefined) =>
            node instanceof Element && node.matches(".todo-check-inline, .cal-chip-inline, .bullet-inline");
          if (isMarker(before) && isMarker(after)) {
            const normalized = document.createRange();
            normalized.setStartAfter(after!);
            normalized.collapse(true);
            collapsed.removeAllRanges();
            collapsed.addRange(normalized);
          }
        }
      }
      // запоминаем позицию курсора в этом блоке для кнопки «+»
      if (root.contains(document.activeElement)) {
        const c = readCaret(root);
        if (c)
          activeTextCaret = {
            blockId: propsRef.current.blockId,
            line: c.para,
          };
        const selectedLines = readSelectionRange(root);
        activeTextSelection = selectedLines
          ? { blockId: propsRef.current.blockId, start: selectedLines.sp, end: selectedLines.ep }
          : null;
      }
      root
        .querySelectorAll<HTMLElement>(
          ".note-link-inline, .cal-chip-inline, .todo-check-inline, .bullet-inline"
        )
        .forEach((chip) => {
          chip.classList.toggle(
            "chip-sel",
            !!range && range.intersectsNode(chip)
          );
        });
    };
    document.addEventListener("selectionchange", onSelChange);
    return () => document.removeEventListener("selectionchange", onSelChange);
  }, []);

  function handleBeforeInput(e: React.FormEvent<HTMLDivElement>) {
    const root = editorRef.current;
    if (!root) return;
    const native = e.nativeEvent as InputEvent;

    // Paste/Drop обрабатываются отдельными обработчиками, а IME-композицию
    // нельзя прерывать preventDefault — иначе ломается ввод сложных символов.
    if (
      native.inputType !== "insertText" ||
      native.isComposing ||
      native.data === null
    )
      return;

    // В пустой строке со значком календаря, чекбоксом или пунктом модельная
    // позиция слева и справа совпадает. Обычный пробел браузер принимает за
    // ведущий отступ и переносит перед значком, после чего нормализация его
    // удаляет. Невидимый якорь явно закрепляет первый пробел справа.
    if (native.data === " ") {
      const caret = readCaret(root);
      const line = caret ? propsRef.current.lines[caret.para] : undefined;
      const boxed =
        !!line &&
        (line.checked !== undefined || !!line.calendarId || !!line.bullet);
      if (caret && line && boxed && !caretBeforeChip(root)) {
        const leading = (line.text.match(/^[ \t]*/) || [""])[0].length;
        if (caret.offset === leading) {
          e.preventDefault();
          const hasAnchor = line.text[caret.offset] === INLINE_TAB_ANCHOR;
          const inserted = hasAnchor ? " " : INLINE_TAB_ANCHOR + " ";
          const insertAt = caret.offset + (hasAnchor ? 1 : 0);
          const nextText =
            line.text.slice(0, insertAt) + inserted + line.text.slice(insertAt);
          forceRenderRef.current = true;
          commitLines(
            propsRef.current.lines.map((item, index) =>
              index === caret.para ? { ...item, text: nextText } : item
            ),
            { para: caret.para, offset: insertAt + inserted.length }
          );
          return;
        }
      }
    }

    const selection = readSelectionRange(root);
    if (!selection) return;

    // У contentEditable в WebView выделенный диапазон иногда не удаляется
    // перед insertText. Заменяем его в модели сами атомарно.
    e.preventDefault();
    const removed = removeRange(propsRef.current.lines, selection);
    const target = removed.lines[removed.gapPara];
    const before = target.text.slice(0, removed.gapOffset);
    const after = target.text.slice(removed.gapOffset);
    const inserted = native.data;
    forceRenderRef.current = true;
    commitLines(
      removed.lines.map((line, index) =>
        index === removed.gapPara
          ? { ...line, text: before + inserted + after }
          : line
      ),
      {
        para: removed.gapPara,
        offset: removed.gapOffset + inserted.length,
      }
    );
  }

  function handleInput(e: React.FormEvent<HTMLDivElement>) {
    const inputType = (e.nativeEvent as InputEvent).inputType;
    if (inputType === "deleteByDrag" || inputType === "insertFromDrop") {
      // изменения от перетаскивания обрабатываются в onDrop / onDragEnd
      return;
    }
    const root = editorRef.current;
    if (!root) return;
    // убираем лишние <br> в непустых абзацах
    root.querySelectorAll<HTMLElement>(".text-para-txt").forEach((span) => {
      if ((span.textContent ?? "").length > 0)
        span.querySelectorAll("br").forEach((br) => {
          // «якорь» после ссылки в конце строки не трогаем — он держит курсор
          if (!br.classList.contains("caret-anchor")) br.remove();
        });
    });
    const caret = readCaret(root);
    // На строках со значками браузер иногда вставляет на��ранный текст перед
    // contentEditable=false чекбоксом/календарём. В модели это выглядит как
    // удаление отступа/перенос текста в начало строки. Если такое случилось,
    // возвращаем ведущие табы/пробелы на место и переносим новый текст с
    // курсором вправо — после значка.
    if (caret) {
      const currentLines = propsRef.current.lines;
      const oldLine = currentLines[caret.para];
      if (oldLine && (oldLine.calendarId || oldLine.checked !== undefined || oldLine.bullet)) {
        forceRenderRef.current = true;
        const nextTexts = readParaTexts(root);
        const nextText = nextTexts[caret.para] ?? "";
        const oldIndent = (oldLine.text.match(/^[ \t]*/) || [""])[0];
        const nextIndent = (nextText.match(/^[ \t]*/) || [""])[0];
        if (nextIndent !== oldIndent) {
          // браузер вставил набранный/вставленный текст СЛЕВА от значка, из-за
          // чего ведущий отступ «уехал». Возвращаем исходный отступ на место —
          // количество табов не сбрасывается.
          const at = oldIndent ? nextText.indexOf(oldIndent) : -1;
          let inserted: string;
          let content: string;
          if (oldIndent && at >= 0) {
            inserted = nextText.slice(0, at);
            content = inserted + nextText.slice(at + oldIndent.length);
          } else {
            inserted = "";
            content = nextText.slice(nextIndent.length);
          }
          nextTexts[caret.para] = oldIndent + content;
          commit(nextTexts, {
            para: caret.para,
            offset: oldIndent.length + inserted.length,
          });
          return;
        }
        commit(nextTexts, caret);
        return;
      }
    }
    commit(readParaTexts(root), caret);
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    const root = editorRef.current;
    if (!root) return;
    const caret = readCaret(root);
    if (!caret) return;
    const idx = caret.para;
    const line = props.lines[idx];
    const texts = props.lines.map((l) => l.text);

    if (
      (e.key === "ArrowLeft" || e.key === "ArrowRight") &&
      e.shiftKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey
    ) {
      const cur = texts[idx] ?? "";
      if (e.key === "ArrowLeft" && caret.offset > 0) {
        const start = snapIndentStart(cur, caret.offset - 1);
        const end = snapIndentEnd(cur, caret.offset);
        if (isLogicalTab(cur, start, end)) {
          e.preventDefault();
          placeRange(root, { sp: idx, so: start, ep: idx, eo: end });
          return;
        }
      }
      if (e.key === "ArrowRight") {
        let start = snapIndentStart(cur, caret.offset);
        let end = snapIndentEnd(cur, caret.offset + 1);
        if (cur.startsWith(INLINE_TAB_ANCHOR + TEXT_INDENT, caret.offset)) {
          start = caret.offset;
          end = caret.offset + INLINE_TAB_ANCHOR.length + TEXT_INDENT.length;
        }
        if (isLogicalTab(cur, start, end)) {
          e.preventDefault();
          placeRange(root, { sp: idx, so: start, ep: idx, eo: end });
          return;
        }
      }
    }

    // одиночный шаг курсора через встроенную ссылку: чип ссылки —
    // contentEditable=false, и в этом WebView курсор делает у его края лишнюю
    // остановку. Перехватываем стрелки и перепрыгиваем ссылку целиком за раз.
    if (
      (e.key === "ArrowRight" || e.key === "ArrowLeft") &&
      !e.shiftKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey
    ) {
      const cur = texts[idx] ?? "";
      if (e.key === "ArrowRight") {
        const leadWs = (cur.match(/^[ \t]*/) || [""])[0].length;
        const hasMarker =
          !!line &&
          (line.checked !== undefined || !!line.calendarId || !!line.bullet);
        // На пустой строке левая и правая позиции имеют одинаковое смещение
        // в модели. Поэтому сначала проверяем реальную DOM-сторону значка и
        // только затем решаем, переходить ли на следующую строку.
        if (
          caret.offset <= leadWs &&
          hasMarker &&
          caretBeforeChip(root)
        ) {
          e.preventDefault();
          placeCaret(root, idx, leadWs);
          return;
        }
        // Переход с конца предыдущей строки в строку со значком делаем сами:
        // первый Right показывает курсор СЛЕВА от маркера, второй — справа.
        if (caret.offset === cur.length && idx + 1 < props.lines.length) {
          const nextLine = props.lines[idx + 1];
          const nextHasMarker =
            nextLine.checked !== undefined ||
            !!nextLine.calendarId ||
            !!nextLine.bullet;
          if (nextHasMarker) {
            e.preventDefault();
            placeCaretLeftOfChip(root, idx + 1);
            return;
          }
        }
        // если курсор стоит ЛЕВЕЕ значка календаря/чекбокса (нестандартное
        // место), первый Right ставит его сразу ЗА значками (перед текстом
        // или ссылкой), а не перепрыгивает ссылку целиком
        const len = linkTokenStartingAt(cur, caret.offset);
        if (len > 0) {
          e.preventDefault();
          placeCaret(root, idx, caret.offset + len);
          return;
        }
        // если native ArrowRight приведёт к переходу на следующую
        // строку со значком и ведущими табами — курсор мигнёт у левого
        // края до нормализации в selectionchange. Прячем его на время перехода.
        if (caret.offset === cur.length && idx + 1 < props.lines.length) {
          const nextL = props.lines[idx + 1];
          const nextBoxed =
            !!nextL && (nextL.checked !== undefined || !!nextL.calendarId || !!nextL.bullet);
          const nextLw = ((nextL?.text ?? "").match(/^[ \t]*/) || [""])[0]
            .length;
          if (nextBoxed && nextLw > 0) {
            const rr = editorRef.current;
            if (rr) {
              rr.style.caretColor = "transparent";
              window.clearTimeout(caretHideTimerRef.current ?? 0);
              caretHideTimerRef.current = window.setTimeout(() => {
                const r2 = editorRef.current;
                if (r2) r2.style.caretColor = "";
              }, 200);
            }
          }
        }
      } else {
        const len = linkTokenEndingAt(cur, caret.offset);
        if (len > 0) {
          e.preventDefault();
          placeCaret(root, idx, caret.offset - len);
          return;
        }
        // строки со значком (чекбокс/календарь): курсор виден с ОБЕИХ сторон.
        // Если он справа от значка (канонич. позиция в начале текста) — Left
        // уводит его ВЛЕВО от значка (в «якорь» перед значком — он виден).
        // Если он уже слева — уходим в конец предыдущей строки; на первой
        // строке слева от значка дальше идти некуда — остаёмся.
        const leadWs = (cur.match(/^[ \t]*/) || [""])[0].length;
        const lead =
          !!line && (line.checked !== undefined || !!line.calendarId || !!line.bullet);
        if (lead && caret.offset <= leadWs) {
          e.preventDefault();
          if (!caretBeforeChip(root)) {
            placeCaretLeftOfChip(root, idx);
          } else if (idx > 0) {
            placeCaret(root, idx - 1, (texts[idx - 1] ?? "").length);
          }
          return;
        }
      }

      // Три пробела, созданные Tab, навигационно ведут себя как один символ:
      // одно нажатие стрелки проходит весь отступ целиком.
      if (e.key === "ArrowLeft" && caret.offset > 0) {
        const start = snapIndentStart(cur, caret.offset - 1);
        const end = snapIndentEnd(cur, caret.offset);
        if (isLogicalTab(cur, start, end)) {
          e.preventDefault();
          placeCaret(root, idx, start);
          return;
        }
      }
      if (e.key === "ArrowRight") {
        let start = snapIndentStart(cur, caret.offset);
        let end = snapIndentEnd(cur, caret.offset + 1);
        if (cur.startsWith(INLINE_TAB_ANCHOR + TEXT_INDENT, caret.offset)) {
          start = caret.offset;
          end = caret.offset + INLINE_TAB_ANCHOR.length + TEXT_INDENT.length;
        }
        if (isLogicalTab(cur, start, end)) {
          e.preventDefault();
          placeCaret(root, idx, end);
          return;
        }
      }
    }

    // после вертикального перехода (стрелки вверх/вниз) браузер может
    // поставить курсор у самого левого края строки со значком — ДО ведущих
    // табов, из-за отрицательного text-indent он мигает как лишний курсор
    // «с краю» до нормализации в selectionchange. Прячем сам курсор на время
    // перехода — normalization в onSelChange потом снова его покажет уже в
    // корректной позиции. Safety-таймер вернёт курсор, если selectionchange
    // не сработает (курсор не двинулся).
    if (
      (e.key === "ArrowUp" || e.key === "ArrowDown") &&
      !e.shiftKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey
    ) {
      const rr = editorRef.current;
      if (rr) {
        rr.style.caretColor = "transparent";
        window.clearTimeout(caretHideTimerRef.current ?? 0);
        caretHideTimerRef.current = window.setTimeout(() => {
          const r2 = editorRef.current;
          if (r2) r2.style.caretColor = "";
        }, 200);
      }
      // не return — стрелка должна об��аботаться нативно
    }

    // Пробел СЛЕВА от значка (в зоне ведущих табов боксовой строки)
    // не вставляется — там могут быть только табы (отступ).
    if (
      e.key === " " &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey
    ) {
      const boxed =
        !!line && (line.checked !== undefined || !!line.calendarId || !!line.bullet);
      if (boxed && caretBeforeChip(root)) {
        e.preventDefault();
        return;
      }
    }

    if (e.key === "Tab") {
      e.preventDefault();
      const sel = readSelectionRange(root);
      if (sel) {
        const { sp, ep } = sel;
        if (!e.shiftKey && sp === ep) {
          // выделена часть одной строки — удаляем выделенное и ставим таб на это место
          const removed = removeRange(props.lines, sel);
          const gapText = removed.lines[removed.gapPara].text;
          const newText =
            gapText.slice(0, removed.gapOffset) +
            TEXT_INDENT +
            gapText.slice(removed.gapOffset);
          const newLines = removed.lines.map((l, i) =>
            i === removed.gapPara ? { ...l, text: newText } : l
          );
          forceRenderRef.current = true;
          commitLines(newLines, {
            para: removed.gapPara,
            offset: removed.gapOffset + TEXT_INDENT.length,
          });
          return;
        }
        // выделение нескольких строк — таб в начало каждой, выделение остаётся
        if (e.shiftKey) {
          let firstRm = 0;
          let lastRm = 0;
          const newLines = props.lines.map((l, i) => {
            if (i < sp || i > ep) return l;
            let rm = 0;
            if (l.text.startsWith("\t")) rm = 1;
            else {
              const mm = l.text.match(/^ {1,3}/);
              if (mm) rm = mm[0].length;
            }
            if (i === sp) firstRm = rm;
            if (i === ep) lastRm = rm;
            return rm ? { ...l, text: l.text.slice(rm) } : l;
          });
          forceRenderRef.current = true;
          selRestoreRef.current = {
            sp,
            so: Math.max(0, sel.so - firstRm),
            ep,
            eo: Math.max(0, sel.eo - lastRm),
          };
          commitLines(newLines, null);
          return;
        }
        const newLines = props.lines.map((l, i) =>
          i >= sp && i <= ep ? { ...l, text: TEXT_INDENT + l.text } : l
        );
        forceRenderRef.current = true;
        selRestoreRef.current = {
          sp,
          so: sel.so + TEXT_INDENT.length,
          ep,
          eo: sel.eo + TEXT_INDENT.length,
        };
        commitLines(newLines, null);
        return;
      }
      if (e.shiftKey) {
        // Shift+Tab без выделения — убрать отступ перед курсором
        const curText = texts[idx] ?? "";
        const head = curText.slice(0, caret.offset);
        let removeLen = 0;
        if (head.endsWith("\t")) removeLen = 1;
        else {
          const m = head.match(/ {1,3}$/);
          if (m) removeLen = m[0].length;
        }
        if (removeLen === 0) return;
        const newText =
          head.slice(0, head.length - removeLen) + curText.slice(caret.offset);
        forceRenderRef.current = true;
        commitLines(
          props.lines.map((l, i) => (i === idx ? { ...l, text: newText } : l)),
          { para: idx, offset: caret.offset - removeLen }
        );
        return;
      }
      // нет выделения — вставляем таб прямо в позицию курсора
      const curText = texts[idx] ?? "";
      const boxed =
        !!line && (line.checked !== undefined || !!line.calendarId || !!line.bullet);
      // курсор был СЛЕВА от значка — держим его слева и после добавления таба,
      // иначе он «улетает» вправо от чекбокса/календаря
      const leftOfChip = boxed && caretBeforeChip(root);
      const leadWsCur = (curText.match(/^[ \t]*/) || [""])[0].length;
      // Tab СПРАВА от значка на самой границе (offset === leadWs) — если
      // просто вставить "\t", регэксп leading whitespace подхватит его как
      // отступ и значок сдвинется вправо. Ставим перед табом невидимый якорь
      // — WORD JOINER (U+2060), на котором регэксп обрывается, и таб
      // оказывается в тексте СПРАВА от значка (он не двигается).
      if (boxed && !leftOfChip && caret.offset === leadWsCur) {
        let newText: string;
        if (curText[caret.offset] === "\u2060") {
          // якорь уже есть — вставляем таб ПОСЛЕ него
          newText =
            curText.slice(0, caret.offset + 1) +
            TEXT_INDENT +
            curText.slice(caret.offset + 1);
        } else {
          newText =
            curText.slice(0, caret.offset) +
            "\u2060" + TEXT_INDENT +
            curText.slice(caret.offset);
        }
        forceRenderRef.current = true;
        commitLines(
          props.lines.map((l, i) =>
            i === idx ? { ...l, text: newText } : l
          ),
          { para: idx, offset: caret.offset + 1 + TEXT_INDENT.length }
        );
        return;
      }
      const newText =
        curText.slice(0, caret.offset) +
        TEXT_INDENT +
        curText.slice(caret.offset);
      forceRenderRef.current = true;
      if (leftOfChip) placeCaretLeftRef.current = idx;
      commitLines(
        props.lines.map((l, i) => (i === idx ? { ...l, text: newText } : l)),
        leftOfChip
          ? null
          : { para: idx, offset: caret.offset + TEXT_INDENT.length }
      );
      return;
    }

    if (e.key === "Enter") {
      e.preventDefault();
      props.onHistoryBoundary();
      if (line && !line.bullet && CAL_CMD.test(line.text)) {
        props.onCalendarLine(line.id);
        return;
      }

      // Enter при активном выделении сначала заменяет выделенный диапазон
      // переносом строки, а не добавляет перенос возле одного из его краёв.
      const selected = readSelectionRange(root);
      if (selected) {
        const removed = removeRange(props.lines, selected);
        const target = removed.lines[removed.gapPara];
        const before = target.text.slice(0, removed.gapOffset);
        const after = target.text.slice(removed.gapOffset);
        const markerLine = !!target.bullet || target.checked !== undefined;
        const indent = markerLine
          ? (target.text.match(/^ */) || [""])[0]
          : "";
        const inheritIndent =
          markerLine && removed.gapOffset >= indent.length;
        const first: TextLine = { ...target, text: before };
        const second: TextLine = {
          id: crypto.randomUUID(),
          text: inheritIndent ? indent + after : after.replace(/^ +/, ""),
          bullet: target.bullet,
          checked: target.checked !== undefined ? false : undefined,
        };
        forceRenderRef.current = true;
        commitLines(
          [
            ...removed.lines.slice(0, removed.gapPara),
            first,
            second,
            ...removed.lines.slice(removed.gapPara + 1),
          ],
          {
            para: removed.gapPara + 1,
            offset: inheritIndent ? indent.length : 0,
          }
        );
        return;
      }

      const curText = texts[idx] ?? "";
      const before = curText.slice(0, caret.offset);
      const after = curText.slice(caret.offset);
      if (line?.bullet || line?.checked !== undefined) {
        const indent = (curText.match(/^ */) || [""])[0];
        const inheritIndent = caret.offset >= indent.length;
        forceRenderRef.current = true;
        commitLines(
          [
            ...props.lines.slice(0, idx),
            { ...line, text: before },
            {
              id: crypto.randomUUID(),
              text: inheritIndent ? indent + after : after,
              bullet: line.bullet,
              checked: line.checked !== undefined ? false : undefined,
            },
            ...props.lines.slice(idx + 1),
          ],
          { para: idx + 1, offset: inheritIndent ? indent.length : 0 }
        );
        return;
      }
      // Обычный абзац не наследует визуальный отступ предыдущей строки.
      // Отступ переносится только у пункта или элемента списка выше.
      forceRenderRef.current = true;
      commitLines(
        [
          ...props.lines.slice(0, idx),
          { ...line, text: before },
          { id: crypto.randomUUID(), text: after.replace(/^ +/, "") },
          ...props.lines.slice(idx + 1),
        ],
        { para: idx + 1, offset: 0 }
      );
      return;
    }

    // Ctrl+A + Delete/Backspace: если есть выделение — удаляем диапазон сами
    // через removeRange. Иначе атомарные чипы (чекбокс/календарь,
    // contentEditable=false) браузер не удаляет и они остаются «висеть»
    if (e.key === "Backspace" || e.key === "Delete") {
      const selR = readSelectionRange(root);
      if (selR) {
        e.preventDefault();
        props.onHistoryBoundary();
        const expanded = expandIndentSelection(props.lines, selR);
        const removed = removeRange(props.lines, expanded);
        forceRenderRef.current = true;
        commitLines(removed.lines, {
          para: removed.gapPara,
          offset: removed.gapOffset,
        });
        return;
      }
    }

    // Справа от маркера Backspace удаляет сам маркер и один соседний Tab.
    // Слева этот блок не срабатывает: там ниже удаляется только Tab.
    if (e.key === "Backspace" && line) {
      const cur = texts[idx] ?? "";
      const leadWs = leadingIndentLength(cur);
      const boxed =
        line.checked !== undefined || !!line.calendarId || !!line.bullet;
      if (
        boxed &&
        caret.offset === leadWs &&
        !caretBeforeChip(root)
      ) {
        e.preventDefault();
        props.onHistoryBoundary();
        let removeStart = leadWs;
        let removeEnd = leadWs;
        if (leadWs > 0) {
          const candidateStart = snapIndentStart(cur, leadWs - 1);
          if (isLogicalTab(cur, candidateStart, leadWs))
            removeStart = candidateStart;
        } else if (
          cur.startsWith(INLINE_TAB_ANCHOR + TEXT_INDENT)
        ) {
          removeEnd = INLINE_TAB_ANCHOR.length + TEXT_INDENT.length;
        }
        const newText = cur.slice(0, removeStart) + cur.slice(removeEnd);
        forceRenderRef.current = true;
        commitLines(
          props.lines.map((item, lineIndex) =>
            lineIndex === idx
              ? {
                  ...item,
                  text: newText,
                  bullet: undefined,
                  checked: undefined,
                  calendarId: undefined,
                }
              : item
          ),
          { para: idx, offset: removeStart }
        );
        return;
      }
    }

    // Любой отступ, созданный Tab, удаляется как один неделимый элемент —
    // в начале строки, перед текстом и справа от встроенного объекта.
    if (e.key === "Backspace" && caret.offset > 0) {
      const cur = texts[idx] ?? "";
      const boxed =
        !!line && (line.checked !== undefined || !!line.calendarId || !!line.bullet);
      const removeStart = snapIndentStart(cur, caret.offset - 1);
      const removeEnd = snapIndentEnd(cur, caret.offset);
      if (isLogicalTab(cur, removeStart, removeEnd)) {
        e.preventDefault();
        const newText = cur.slice(0, removeStart) + cur.slice(removeEnd);
        forceRenderRef.current = true;
        const keepLeftOfMarker = boxed && caretBeforeChip(root);
        if (keepLeftOfMarker) placeCaretLeftRef.current = idx;
        commitLines(
          props.lines.map((l, i) => (i === idx ? { ...l, text: newText } : l)),
          keepLeftOfMarker ? null : { para: idx, offset: removeStart }
        );
        return;
      }
    }

    // ссылка-чип нередактируемая: нативный Backspace перед ней в этом WebView
    // срабатывает ненадёжно (иногда удаляет соседний пробел-«якорь», а не
    // саму ссылку). Удаляем токен ссылки целиком из модели сами.
    if (e.key === "Backspace" && caret.offset > 0) {
      const cur = texts[idx] ?? "";
      const len = linkTokenEndingAt(cur, caret.offset);
      if (len > 0) {
        e.preventDefault();
        const newText =
          cur.slice(0, caret.offset - len) + cur.slice(caret.offset);
        forceRenderRef.current = true;
        commitLines(
          props.lines.map((l, i) => (i === idx ? { ...l, text: newText } : l)),
          { para: idx, offset: caret.offset - len }
        );
        return;
      }
    }

    if (e.key === "Backspace" && caret.offset === 0) {
      const boxed =
        !!line && (line.checked !== undefined || !!line.calendarId || !!line.bullet);
      if (boxed && caretBeforeChip(root)) {
        // Слева от чекбокса, календаря или пункта Backspace либо убирает
        // пустую строку выше (строка с объектом поднимается), либо — если
        // выше есть текст — удаляет сам объект со строки с курсором.
        e.preventDefault();
        const prevLine = idx > 0 ? props.lines[idx - 1] : null;
        const prevPlain =
          !!prevLine &&
          prevLine.checked === undefined &&
          !prevLine.calendarId &&
          !prevLine.bullet;
        const prevEmpty =
          prevPlain &&
          (texts[idx - 1] ?? "")
            .split(ZWSP)
            .join("")
            .split(INLINE_TAB_ANCHOR)
            .join("")
            .trim() === "";
        props.onHistoryBoundary();
        forceRenderRef.current = true;
        if (prevEmpty) {
          placeCaretLeftRef.current = idx - 1;
          commitLines(
            [...props.lines.slice(0, idx - 1), ...props.lines.slice(idx)],
            null
          );
          return;
        }
        const cur = texts[idx] ?? "";
        const stripped = cur.startsWith(INLINE_TAB_ANCHOR)
          ? cur.slice(INLINE_TAB_ANCHOR.length)
          : cur;
        commitLines(
          props.lines.map((item, lineIndex) =>
            lineIndex === idx
              ? {
                  ...item,
                  text: stripped,
                  bullet: undefined,
                  checked: undefined,
                  calendarId: undefined,
                }
              : item
          ),
          { para: idx, offset: 0 }
        );
        return;
      }
      if (idx > 0) {
        e.preventDefault();
        const prevLen = texts[idx - 1].length;
        const merged = texts[idx - 1] + texts[idx];
        const newTexts = [
          ...texts.slice(0, idx - 1),
          merged,
          ...texts.slice(idx + 1),
        ];
        commit(newTexts, { para: idx - 1, offset: prevLen });
        return;
      }
      if (line && line.calendarId) {
        // первая строка с меткой — не даём браузеру удалить кнопку
        e.preventDefault();
        return;
      }
    }

    if (e.key === "Delete") {
      const curText = texts[idx] ?? "";
      let removeStart = snapIndentStart(curText, caret.offset);
      let removeEnd = snapIndentEnd(curText, caret.offset + 1);
      if (
        curText.startsWith(
          INLINE_TAB_ANCHOR + TEXT_INDENT,
          caret.offset
        )
      ) {
        removeStart = caret.offset;
        removeEnd =
          caret.offset + INLINE_TAB_ANCHOR.length + TEXT_INDENT.length;
      }
      if (isLogicalTab(curText, removeStart, removeEnd)) {
        e.preventDefault();
        const newText =
          curText.slice(0, removeStart) + curText.slice(removeEnd);
        forceRenderRef.current = true;
        commitLines(
          props.lines.map((item, lineIndex) =>
            lineIndex === idx ? { ...item, text: newText } : item
          ),
          { para: idx, offset: removeStart }
        );
        return;
      }
      // встроенную ссылку Delete удаляет целиком вперёд, а не по частям
      const linkLen = linkTokenStartingAt(curText, caret.offset);
      if (linkLen > 0) {
        e.preventDefault();
        const newText =
          curText.slice(0, caret.offset) +
          curText.slice(caret.offset + linkLen);
        forceRenderRef.current = true;
        commitLines(
          props.lines.map((l, i) => (i === idx ? { ...l, text: newText } : l)),
          { para: idx, offset: caret.offset }
        );
        return;
      }
      if (caret.offset === curText.length && idx < texts.length - 1) {
        e.preventDefault();
        const merged = curText + texts[idx + 1];
        const newTexts = [
          ...texts.slice(0, idx),
          merged,
          ...texts.slice(idx + 2),
        ];
        commit(newTexts, { para: idx, offset: curText.length });
        return;
      }
    }
  }

  function handleCopy(e: React.ClipboardEvent<HTMLDivElement>) {
    const root = editorRef.current;
    if (!root) return;
    const rawSelection = readSelectionRange(root);
    if (!rawSelection) return;
    const sel = expandIndentSelection(props.lines, rawSelection);
    const frags = fragsFromSelection(props.lines, sel);
    // всегда копируем сами: чекбоксы (contentEditable=false) ломают
    // штатное копирование браузера и часть текста теряется
    e.preventDefault();
    const rawText = frags.map((f) => f.text).join("\n");
    const plain = plainTextFromFrags(frags, props.noteTitleById);
    e.clipboardData.setData("text/plain", plain);
    // метки/ссылки/чекбоксы сохраняем для вставки внутри приложения
    clipFrags =
      frags.some((f) => f.calId || f.checked !== undefined || f.bullet) || rawText !== plain
        ? { text: plain, frags }
        : null;
  }

  function handleCut(e: React.ClipboardEvent<HTMLDivElement>) {
    const root = editorRef.current;
    if (!root) return;
    const rawSelection = readSelectionRange(root);
    if (!rawSelection) return;
    const sel = expandIndentSelection(props.lines, rawSelection);
    const frags = fragsFromSelection(props.lines, sel);
    // всегда вырезаем сами — чекбоксы ломают штатное вырезание браузера
    e.preventDefault();
    const rawText = frags.map((f) => f.text).join("\n");
    const plain = plainTextFromFrags(frags, props.noteTitleById);
    e.clipboardData.setData("text/plain", plain);
    clipFrags =
      frags.some((f) => f.calId || f.checked !== undefined || f.bullet) || rawText !== plain
        ? { text: plain, frags }
        : null;
    const removed = removeRange(props.lines, sel);
    props.onHistoryBoundary();
    forceRenderRef.current = true;
    commitLines(removed.lines, {
      para: removed.gapPara,
      offset: removed.gapOffset,
    });
  }

  function handlePaste(e: React.ClipboardEvent<HTMLDivElement>) {
    const root = editorRef.current;
    if (!root) return;
    e.preventDefault();

    const caret = readCaret(root);
    if (!caret) return;
    props.onHistoryBoundary();

    // Если есть выделение, сначала удаляем его и вставляем строго в
    // образовавшийся разрыв. Раньше вставка использовала только caret и
    // поэтому добавляла текст вместо замены выделенного.
    const selection = readSelectionRange(root);
    let baseLines = props.lines;
    let insertPara = caret.para;
    let insertOffset = caret.offset;
    if (selection) {
      const expanded = expandIndentSelection(baseLines, selection);
      const removed = removeRange(baseLines, expanded);
      baseLines = removed.lines;
      insertPara = removed.gapPara;
      insertOffset = removed.gapOffset;
    }

    forceRenderRef.current = true;
    const text = e.clipboardData.getData("text/plain");
    let rawFragments: DragFrag[];
    if (clipFrags && clipFrags.text === text) {
      rawFragments = clipFrags.frags;
    } else {
      const html = e.clipboardData.getData("text/html");
      const listItems: string[] = [];
      if (html) {
        const doc = new DOMParser().parseFromString(html, "text/html");
        for (const item of Array.from(doc.querySelectorAll("li"))) {
          const clone = item.cloneNode(true) as HTMLElement;
          clone.querySelectorAll("ul, ol").forEach((nested) => nested.remove());
          const value = (clone.textContent ?? "").trim();
          if (value) listItems.push(value);
        }
      }
      if (listItems.length) {
        rawFragments = listItems.map((part) => ({ text: part, bullet: true }));
      } else {
        const parts = text.split(/\r?\n/);
        const marker = /^(\s*)(?:[-*•‣◦▪▫–—]|\d+[.)])\s+(.+)$/;
        const matches = parts.map((part) => part.match(marker));
        const listLike = matches.filter(Boolean).length;
        const convert = listLike >= 2 || (parts.length === 1 && listLike === 1);
        rawFragments = parts.map((part, index) =>
          convert && matches[index]
            ? {
                text: matches[index]![1] + matches[index]![2],
                bullet: true,
              }
            : { text: part }
        );
      }
    }

    // Копия календарной строки должна получить самостоятельное событие.
    // Для каждого календарного фрагмента создаём новый lineId и новый
    // reminder id; обычное drag&drop сюда не попадает и сохраняет исходный id.
    const fragments = rawFragments.map((fragment) => {
      if (!fragment.calId) return fragment;
      const newLineId = crypto.randomUUID();
      const newCalendarId = props.onCloneCalendar(
        fragment.calId,
        newLineId,
        fragment.text,
        fragment.checked
      );
      return { ...fragment, calId: newCalendarId, newLineId };
    });
    const inserted = insertFrags(
      baseLines,
      insertPara,
      insertOffset,
      fragments.length ? fragments : [{ text: "" }]
    );
    commitLines(inserted.lines, inserted.caret);
  }

  function handleDragStart(e: React.DragEvent<HTMLDivElement>) {
    const root = editorRef.current;
    if (!root) {
      e.preventDefault();
      return;
    }
    const sel = readSelectionRange(root);
    if (!sel) {
      e.preventDefault();
      return;
    }
    const frags = fragsFromSelection(props.lines, sel);
    dragPayload = frags;
    dragSelRef.current = sel;
    e.dataTransfer.setData(
      "text/plain",
      stripLinkTokens(frags.map((f) => f.text).join("\n"), props.noteTitleById)
    );
    e.dataTransfer.effectAllowed = "move";
  }

  function handleDragOver(e: React.DragEvent<HTMLDivElement>) {
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
  }

  function handleDrop(e: React.DragEvent<HTMLDivElement>) {
    const root = editorRef.current;
    if (!root) return;
    e.preventDefault();
    const point = caretPointFromEvent(e);
    const drop = point
      ? pointToModel(root, point.container, point.offset)
      : readCaret(root);
    if (!drop) {
      dragSelRef.current = null;
      dragPayload = null;
      return;
    }
    props.onHistoryBoundary();
    if (draggedNoteLink) {
      const link = draggedNoteLink;
      draggedNoteLink = null;
      dragPayload = null;
      dragSelRef.current = null;
      // нельзя вставить ссылку заметки на саму себя
      if (link.id === props.noteId) return;
      forceRenderRef.current = true;
      const lines = props.lines;
      const target = lines[drop.para];
      const before = target.text.slice(0, drop.offset);
      const after = target.text.slice(drop.offset);
      // вставляем ссылку прямо в текст строки (хоть в середину) как один объект
      const token = makeLinkToken(link.id);
      const newText = before + token + after;
      const newLines: TextLine[] = lines.map((l, i) =>
        i === drop.para ? { ...l, text: newText } : l
      );
      commitLines(newLines, {
        para: drop.para,
        offset: before.length + token.length,
      });
      return;
    }
    const frags: DragFrag[] =
      dragPayload && dragPayload.length
        ? dragPayload
        : e.dataTransfer
            .getData("text/plain")
            .split(/\r?\n/)
            .map((t) => ({ text: t }));
    const sameBlock = dragSelRef.current;
    if (sameBlock && dragPayload) {
      // перемещение внутри одного блока: удаляем источник и вставляем
      const removed = removeRange(props.lines, sameBlock);
      const placeholderId = removed.lines[removed.gapPara].id;
      const adj = adjustDropWithin(
        sameBlock,
        drop.para,
        drop.offset,
        removed.gapOffset
      );
      const ins = insertFrags(removed.lines, adj.para, adj.offset, frags);
      // если перенесли целую строку — убираем пустой остаток на её месте
      const cleaned = dropEmptyPlaceholder(ins.lines, placeholderId, ins.caret);
      dragSelRef.current = null;
      dragPayload = null;
      forceRenderRef.current = true;
      commitLines(cleaned.lines, cleaned.caret);
    } else {
      // из другого блока/извне: только вставляем (источник удалит себя сам)
      const ins = insertFrags(props.lines, drop.para, drop.offset, frags);
      dragPayload = null;
      forceRenderRef.current = true;
      commitLines(ins.lines, ins.caret);
    }
  }

  function handleDragEnd(e: React.DragEvent<HTMLDivElement>) {
    const sel = dragSelRef.current;
    dragSelRef.current = null;
    // наш onDrop уже обработал перенос внутри блока — курсор не трогаем
    if (!sel) {
      dragPayload = null;
      return;
    }
    const root = editorRef.current;
    if (root) {
      const cur = propsRef.current;
      if (e.dataTransfer.dropEffect === "move") {
        // строки перенесены в другой блок/элемент — удаляем их из источника
        const removed = removeRange(cur.lines, sel);
        const placeholderId = removed.lines[removed.gapPara].id;
        const cleaned = dropEmptyPlaceholder(removed.lines, placeholderId, {
          para: removed.gapPara,
          offset: removed.gapOffset,
        });
        forceRenderRef.current = true;
        commitLines(cleaned.lines, cleaned.caret);
      } else {
        // перетаскивание отменено или копирование — восстанавливаем DOM
        renderParas(
          root,
          cur.lines,
          cur.calById,
          cur.onChangeDate,
          cur.onOpenNote,
          cur.noteTitleById,
          toggleCheck
        );
        sigRef.current = "";
      }
    }
    dragPayload = null;
  }

  // при потере фокуса забываем позицию курсора этого блока
  function handleBlur() {
    if (
      activeTextCaret &&
      activeTextCaret.blockId === propsRef.current.blockId
    )
      activeTextCaret = null;
  }

  return (
    <div className="text-block-wrap">
      <div
        className="text-block"
        ref={editorRef}
        contentEditable
        suppressContentEditableWarning
        onFocus={props.onFocus}
        onBlur={handleBlur}
        onBeforeInput={handleBeforeInput}
        onInput={handleInput}
        onKeyDown={handleKeyDown}
        onPaste={handlePaste}
        onCopy={handleCopy}
        onCut={handleCut}
        onDragStart={handleDragStart}
        onDragOver={handleDragOver}
        onDrop={handleDrop}
        onDragEnd={handleDragEnd}
      />
      {isEmpty && <div className="text-ph">Пиши здесь...</div>}
    </div>
  );
}

function TodoInput(props: {
  value: string;
  checked: boolean;
  onChange: (v: string) => void;
  onFocus: () => void;
  onEnter?: () => void;
  onRemove?: () => void;
  onCalendarCommand?: () => void;
}) {
  const ref = useAutoGrow(props.value);
  return (
    <textarea
      ref={ref}
      rows={1}
      className={"todo-input" + (props.checked ? " done" : "")}
      value={props.value}
      placeholder="Задача..."
      onFocus={props.onFocus}
      onChange={(e) => props.onChange(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          if (CAL_CMD.test(props.value)) props.onCalendarCommand?.();
          else props.onEnter?.();
        } else if (e.key === "Backspace" && props.value === "") {
          e.preventDefault();
          props.onRemove?.();
        }
      }}
    />
  );
}

type BlockDragState = {
  id: string;
  from: number;
  dy: number;
  gap: number;
  lineY: number;
};

// ---- редактор одной заметки ----
function NoteEditor(props: {
  note: Note;
  api: EditorApi;
  hints: boolean;
  locked: boolean;
  dragItemId: string | null;
  reminders: Reminder[];
  noteTitles: Map<string, string>;
}) {
  const { note, api, hints, locked, dragItemId, reminders, noteTitles } =
    props;
  const id = note.id;
  const tip = (t: string) => (hints ? t : undefined);
  const [focusedBlockId, setFocusedBlockId] = useState<string | null>(null);
  const [fileDropBlockId, setFileDropBlockId] = useState<string | null>(null);
  // какой блок показывает меню «добавить» (плюсик рядом с крестиком)
  const [addMenuFor, setAddMenuFor] = useState<string | null>(null);
  const calById = useMemo(() => {
    const m = new Map<string, Reminder>();
    for (const r of reminders) m.set(r.id, r);
    return m;
  }, [reminders]);

  const blocksWrapRef = useRef<HTMLDivElement>(null);
  const blockElsRef = useRef<Map<string, HTMLElement>>(new Map());
  const [blockDrag, setBlockDrag] = useState<BlockDragState | null>(null);
  const blockDragRef = useRef<BlockDragState | null>(null);
  blockDragRef.current = blockDrag;

  function onBlockHandleDown(
    e: React.MouseEvent,
    blockId: string,
    index: number
  ) {
    e.preventDefault();
    const wrap = blocksWrapRef.current;
    if (!wrap) return;
    const wrapTop = wrap.getBoundingClientRect().top;
    const rects = note.blocks.map((b) => {
      const el = blockElsRef.current.get(b.id);
      return el ? el.getBoundingClientRect() : null;
    });
    const startY = e.clientY;

    function gapFor(pointerY: number): number {
      for (let i = 0; i < rects.length; i++) {
        const r = rects[i];
        if (!r) continue;
        if (pointerY < r.top + r.height / 2) return i;
      }
      return rects.length;
    }
    function lineFor(gap: number): number {
      if (rects.length === 0) return 0;
      if (gap <= 0) return (rects[0]?.top ?? wrapTop) - wrapTop - 3;
      if (gap >= rects.length) {
        const last = rects[rects.length - 1];
        return (last ? last.bottom : wrapTop) - wrapTop + 1;
      }
      const prev = rects[gap - 1];
      const cur = rects[gap];
      const y = prev && cur ? (prev.bottom + cur.top) / 2 : cur ? cur.top : 0;
      return y - wrapTop - 1;
    }

    setBlockDrag({
      id: blockId,
      from: index,
      dy: 0,
      gap: index,
      lineY: lineFor(index),
    });
    document.body.style.userSelect = "none";

    function move(ev: MouseEvent) {
      const dy = ev.clientY - startY;
      const gap = gapFor(ev.clientY);
      setBlockDrag({ id: blockId, from: index, dy, gap, lineY: lineFor(gap) });
    }
    function up() {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      document.body.style.userSelect = "";
      const cur = blockDragRef.current;
      setBlockDrag(null);
      if (cur && cur.gap !== cur.from && cur.gap !== cur.from + 1)
        api.moveBlockTo(id, blockId, cur.gap);
    }
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  }

  const showDropLine =
    !!blockDrag &&
    blockDrag.gap !== blockDrag.from &&
    blockDrag.gap !== blockDrag.from + 1;
  const dropLineStyle = blockDrag ? { top: blockDrag.lineY } : undefined;

  return (
    <>
      <div className="title-row">
        <input
          className="title-input"
          value={note.title}
          onChange={(e) => api.updateTitle(id, e.target.value)}
          onKeyDown={(e) => tabFieldKeyDown(e, (v) => api.updateTitle(id, v))}
        />
        <button
          className={"note-lock-btn" + (locked ? " active" : "")}
          title={tip(
            locked ? "Разблокировать удаление" : "Заблокировать удаление"
          )}
          onClick={() => api.toggleNoteLock(id)}
        >
          {locked ? "🔒" : "🔓"}
        </button>
      </div>
      <div className="editor-toolbar">
        <button
          className="attach-btn"
          onClick={() => api.addMediaAfter(id, focusedBlockId)}
        >
          📎 Файлы
        </button>
        <button
          className="attach-btn"
          onClick={() => api.addTextAfter(id, focusedBlockId)}
        >
          ＋ Текст
        </button>
      </div>

      <div className="blocks" ref={blocksWrapRef}>
        {showDropLine && (
          <div className="block-drop-line" style={dropLineStyle} />
        )}
        {note.blocks.map((b, i) => {
          const dragging = blockDrag?.id === b.id;
          const blockStyle = dragging
            ? {
                transform: `translateY(${blockDrag!.dy}px)`,
                position: "relative" as const,
                zIndex: 20,
              }
            : undefined;
          return (
          <div
            className={"block" + (dragging ? " dragging" : "")}
            key={b.id}
            style={blockStyle}
            ref={(el) => {
              if (el) blockElsRef.current.set(b.id, el);
              else blockElsRef.current.delete(b.id);
            }}
          >
            <div
              className="block-handle"
              title={tip("Перетащи, чтобы переместить блок")}
              onMouseDown={(e) => onBlockHandleDown(e, b.id, i)}
            >
              ⠿
            </div>
            <div
              className={
                "block-controls" + (addMenuFor === b.id ? " show" : "")
              }
            >
              {b.type === "text" && (
                <div className="block-add-wrap">
                  <button
                    title={tip("Добавить в блок")}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      const blockEl = blockElsRef.current.get(b.id);
                      const editable = blockEl?.querySelector(
                        ".block-body .text-block"
                      ) as HTMLElement | null;
                      const c = editable ? readCaret(editable) : null;
                      activeTextCaret = c
                        ? { blockId: b.id, line: c.para }
                        : null;
                    }}
                    onClick={() =>
                      setAddMenuFor(addMenuFor === b.id ? null : b.id)
                    }
                  >
                    ＋
                  </button>
                  {addMenuFor === b.id && (
                    <>
                      <div
                        className="block-add-overlay"
                        onClick={() => setAddMenuFor(null)}
                      />
                      <div className="block-add-menu">
                        <button
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => {
                            api.addBlockLine(id, b.id, "list");
                            setAddMenuFor(null);
                          }}
                        >
                          ☑ Список
                        </button>
                        <button
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => {
                            api.addBlockLine(id, b.id, "calendar");
                            setAddMenuFor(null);
                          }}
                        >
                          📅 Календарь
                        </button>
                        <button
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => {
                            api.addBlockLine(id, b.id, "bullet");
                            setAddMenuFor(null);
                          }}
                        >
                          • Пункт
                        </button>
                      </div>
                    </>
                  )}
                </div>
              )}
              {b.type === "canvas" && (
                <button
                  title={tip("Добавить файл в блок")}
                  onClick={() => api.addFilesToBlock(id, b.id)}
                >
                  📎
                </button>
              )}
              {b.type === "canvas" && (
                <button
                  title={tip("Добавить заметку в блок")}
                  onClick={() => api.addNoteToBlock(id, b.id)}
                >
                  📝
                </button>
              )}
              {b.type === "canvas" && (
                <button
                  title={tip("Сбросить расположение файлов")}
                  onClick={() => api.resetCanvasLayout(id, b.id)}
                >
                  ⟲
                </button>
              )}
              {!locked && (
                <button title={tip("Удалить блок")} onClick={() => api.deleteBlock(id, b.id)}>
                  ✕
                </button>
              )}
            </div>

            <div className="block-body">
              {b.type === "text" ? (
                <>
                  <TextBlock
                    blockId={b.id}
                    noteId={id}
                    lines={b.lines}
                    calById={calById}
                    onChange={(lines) => api.updateTextLines(id, b.id, lines)}
                    onFocus={() => setFocusedBlockId(b.id)}
                    onCalendarLine={(lineId) =>
                      api.sendTextToCalendar(id, b.id, lineId)
                    }
                    onCloneCalendar={(sourceId, lineId, text, checked) =>
                      api.cloneTextCalendar(sourceId, id, b.id, lineId, text, checked)
                    }
                    onChangeDate={api.setReminderDate}
                    onOpenNote={api.openNoteLink}
                    noteTitleById={noteTitles}
                    onHistoryBoundary={api.markHistoryBoundary}
                  />
                  {b.todos && (
                    <div className="todo-list block-inner-list">
                      {b.todos.map((it, ti) => {
                        const linkedTodo = it.calendarId
                          ? calById.get(it.calendarId)
                          : undefined;
                        const todoChip = linkedTodo ? (
                          <CalChip
                            reminderId={linkedTodo.id}
                            year={linkedTodo.year}
                            month={linkedTodo.month}
                            day={linkedTodo.day}
                            hour={linkedTodo.hour ?? null}
                            minute={linkedTodo.minute ?? null}
                            repeatDays={linkedTodo.repeatDays}
                            hints={hints}
                            onChangeDate={api.setReminderDate}
                          />
                        ) : undefined;
                        return (
                          <div
                            className={"todo-row" + (todoChip ? " has-cal" : "")}
                            key={it.id}
                          >
                            {todoChip}
                            <UnifiedCheckbox
                              className="todo-check-control"
                              checked={it.checked}
                              ariaLabel="Отметить пункт"
                              disabled={
                                !!linkedTodo && isRecurringReminder(linkedTodo)
                              }
                              title={
                                linkedTodo && isRecurringReminder(linkedTodo)
                                  ? "Итог серии: заверши отдельные повторы в календаре"
                                  : undefined
                              }
                              onChange={() => api.toggleTodo(id, b.id, it.id)}
                            />
                            <TodoInput
                              value={it.text}
                              checked={it.checked}
                              onFocus={() => setFocusedBlockId(b.id)}
                              onChange={(v) =>
                                api.updateTodoText(id, b.id, it.id, v)
                              }
                              onEnter={() => {
                                if (ti === (b.todos?.length ?? 0) - 1) {
                                  const host = document.querySelector(
                                    '[data-tail="' + b.id + '"] [contenteditable]'
                                  ) as HTMLElement | null;
                                  if (host) {
                                    host.focus();
                                    const sel = window.getSelection();
                                    const r = document.createRange();
                                    r.selectNodeContents(host);
                                    r.collapse(true);
                                    sel?.removeAllRanges();
                                    sel?.addRange(r);
                                  }
                                } else {
                                  api.addTodoItem(id, b.id, it.id);
                                }
                              }}
                              onRemove={() =>
                                api.removeTodoItem(id, b.id, it.id)
                              }
                              onCalendarCommand={() =>
                                api.sendTodoToCalendar(id, b.id, it.id)
                              }
                            />
                            {!locked && (
                              <button
                                className="todo-del"
                                title={tip("Удалить пункт")}
                                onMouseDown={(e) => e.stopPropagation()}
                                onClick={() =>
                                  api.removeTodoItem(id, b.id, it.id)
                                }
                              >
                                ✕
                              </button>
                            )}
                          </div>
                        );
                      })}
                      <button
                        className="add-todo"
                        onClick={() => api.addTodoItem(id, b.id, null)}
                      >
                        ＋ пункт
                      </button>
                      <div className="block-tail-text" data-tail={b.id}>
                        <TextBlock
                          blockId={b.id + "-tail"}
                          noteId={id}
                          lines={
                            b.tailLines && b.tailLines.length
                              ? b.tailLines
                              : [{ id: b.id + "-tail", text: "" }]
                          }
                          calById={calById}
                          onChange={(lines) =>
                            api.updateTailLines(id, b.id, lines)
                          }
                          onFocus={() => setFocusedBlockId(b.id)}
                          onCalendarLine={() => {}}
                          onCloneCalendar={(sourceId, lineId, text, checked) =>
                            api.cloneTextCalendar(sourceId, id, b.id, lineId, text, checked)
                          }
                          onChangeDate={api.setReminderDate}
                          onOpenNote={api.openNoteLink}
                          noteTitleById={noteTitles}
                          onHistoryBoundary={api.markHistoryBoundary}
                        />
                      </div>
                    </div>
                  )}
                </>
              ) : b.type === "todo" ? (
                <div className="todo-list">
                  {b.items.map((it) => {
                    const linkedTodo = it.calendarId
                      ? calById.get(it.calendarId)
                      : undefined;
                    const todoChip = linkedTodo ? (
                      <CalChip
                        reminderId={linkedTodo.id}
                        year={linkedTodo.year}
                        month={linkedTodo.month}
                        day={linkedTodo.day}
                        hour={linkedTodo.hour ?? null}
                        minute={linkedTodo.minute ?? null}
                        repeatDays={linkedTodo.repeatDays}
                        hints={hints}
                        onChangeDate={api.setReminderDate}
                      />
                    ) : undefined;
                    return (
                      <div
                        className={"todo-row" + (todoChip ? " has-cal" : "")}
                        key={it.id}
                      >
                        {todoChip}
                        <UnifiedCheckbox
                          className="todo-check-control"
                          checked={it.checked}
                          ariaLabel="Отметить пункт"
                          disabled={
                            !!linkedTodo && isRecurringReminder(linkedTodo)
                          }
                          title={
                            linkedTodo && isRecurringReminder(linkedTodo)
                              ? "Итог серии: заверши отдельные повторы в календаре"
                              : undefined
                          }
                          onChange={() => api.toggleTodo(id, b.id, it.id)}
                        />
                        <TodoInput
                          value={it.text}
                          checked={it.checked}
                          onFocus={() => setFocusedBlockId(b.id)}
                          onChange={(v) =>
                            api.updateTodoText(id, b.id, it.id, v)
                          }
                          onEnter={() => api.addTodoItem(id, b.id, it.id)}
                          onRemove={() => api.removeTodoItem(id, b.id, it.id)}
                          onCalendarCommand={() =>
                            api.sendTodoToCalendar(id, b.id, it.id)
                          }
                        />
                        {!locked && b.items.length > 1 && (
                          <button
                            className="todo-del"
                            title={tip("Удалить пункт")}
                            onMouseDown={(e) => e.stopPropagation()}
                            onClick={() => api.removeTodoItem(id, b.id, it.id)}
                          >
                            ✕
                          </button>
                        )}
                      </div>
                    );
                  })}
                  <button
                    className="add-todo"
                    onClick={() => api.addTodoItem(id, b.id, null)}
                  >
                    ＋ пункт
                  </button>
                </div>
              ) : (
                (() => {
                  const canvasStyle = { height: b.h };
                  const emptyHintStyle: React.CSSProperties = {
                    position: "absolute",
                    inset: 0,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    color: "var(--muted)",
                    fontSize: 14,
                    textAlign: "center",
                    padding: 16,
                    pointerEvents: "none",
                  };
                  return (
                    <div
                      className={
                        "canvas" +
                        (dragItemId ? " busy" : "") +
                        (fileDropBlockId === b.id ? " file-drop-active" : "")
                      }
                      style={canvasStyle}
                      tabIndex={0}
                      title={tip("Перетащит�� файлы сюда или вставьте через Ctrl+V")}
                      onPaste={(e) => {
                        const files = Array.from(e.clipboardData.items)
                          .filter((item) => item.kind === "file")
                          .map((item) => item.getAsFile())
                          .filter((file): file is File => file !== null);
                        if (!files.length) return;
                        e.preventDefault();
                        api.markHistoryBoundary();
                        void api.addFileObjectsToBlock(id, b.id, files);
                      }}
                      onDragEnter={(e) => {
                        if (!e.dataTransfer.types.includes("Files")) return;
                        e.preventDefault();
                        setFileDropBlockId(b.id);
                      }}
                      onDragOver={(e) => {
                        if (!e.dataTransfer.types.includes("Files")) return;
                        e.preventDefault();
                        e.dataTransfer.dropEffect = "copy";
                        setFileDropBlockId(b.id);
                      }}
                      onDragLeave={(e) => {
                        const next = e.relatedTarget;
                        if (!(next instanceof Node) || !e.currentTarget.contains(next))
                          setFileDropBlockId(null);
                      }}
                      onDrop={(e) => {
                        const files = Array.from(e.dataTransfer.files);
                        if (!files.length) return;
                        e.preventDefault();
                        e.stopPropagation();
                        setFileDropBlockId(null);
                        api.markHistoryBoundary();
                        void api.addFileObjectsToBlock(id, b.id, files);
                      }}
                    >
                      {b.items.length === 0 && (
                        <div style={emptyHintStyle}>
                          Нажмите 📎, перетащите файлы сюда или вставьте через Ctrl+V
                        </div>
                      )}
                      {fileDropBlockId === b.id && (
                        <div className="canvas-file-drop-hint">Отпустите, чтобы добавить файлы</div>
                      )}
                      {b.items.map((it) => {
                        const wrapStyle = {
                          left: `min(${it.x}px, calc(100% - 32px))`,
                          top: it.y,
                          width: it.width,
                        };
                        const bodyDrag =
                          it.kind === "image" || it.kind === "model";
                        const noteBoxStyle = it.height
                          ? { height: it.height }
                          : undefined;
                        return (
                          <div
                            className={
                              "img-wrap" +
                              (dragItemId === it.id ? " dragging" : "")
                            }
                            key={it.id}
                            style={wrapStyle}
                            onMouseDown={
                              bodyDrag
                                ? (e) => api.startMoveItem(id, b.id, it.id, e)
                                : undefined
                            }
                          >
                            {it.kind === "image" && (
                              <img
                                src={convertFileSrc(it.path!)}
                                alt=""
                                draggable={false}
                              />
                            )}
                            {it.kind === "video" && (
                              <>
                                <video src={convertFileSrc(it.path!)} controls />
                                <div
                                  className="media-drag"
                                  onMouseDown={(e) =>
                                    api.startMoveItem(id, b.id, it.id, e)
                                  }
                                />
                              </>
                            )}
                            {it.kind === "model" && (
                              <ModelViewer
                                src={convertFileSrc(it.path!)}
                                camera-controls
                                auto-rotate
                                shadow-intensity="1"
                              />
                            )}
                            {it.kind === "audio" && (
                              <div
                                className="audio-box"
                                onMouseDown={(e) =>
                                  api.startMoveItem(id, b.id, it.id, e)
                                }
                              >
                                <div
                                  className="audio-drag"
                                  title={tip("Перетащи, чтобы переместить")}
                                />
                                <audio
                                  src={convertFileSrc(it.path!)}
                                  controls
                                  onMouseDown={(e) => e.stopPropagation()}
                                />
                                {locked ? (
                                  <div
                                    className="audio-drag"
                                    title={tip("Перетащи, чтобы переместить")}
                                  />
                                ) : (
                                  <button
                                    className="audio-del"
                                    title={tip("Удалить")}
                                    onMouseDown={(e) => e.stopPropagation()}
                                    onClick={() => api.removeItem(id, b.id, it.id)}
                                  >
                                    ✕
                                  </button>
                                )}
                              </div>
                            )}
                            {it.kind === "note" && (
                              <div
                                className="note-box"
                                style={noteBoxStyle}
                                onMouseDown={(e) =>
                                  api.startMoveItem(id, b.id, it.id, e)
                                }
                              >
                                <input
                                  className="note-heading"
                                  value={it.title ?? ""}
                                  placeholder="Подзаголовок"
                                  maxLength={40}
                                  onMouseDown={(e) => e.stopPropagation()}
                                  onChange={(e) =>
                                    api.updateCanvasNoteTitle(
                                      id,
                                      b.id,
                                      it.id,
                                      e.target.value
                                    )
                                  }
                                  onKeyDown={(e) =>
                                    tabFieldKeyDown(e, (v) =>
                                      api.updateCanvasNoteTitle(id, b.id, it.id, v)
                                    )
                                  }
                                />
                                <textarea
                                  className="note-text"
                                  value={it.text ?? ""}
                                  placeholder="Текст заметки..."
                                  onMouseDown={(e) => e.stopPropagation()}
                                  onChange={(e) =>
                                    api.updateCanvasNoteText(
                                      id,
                                      b.id,
                                      it.id,
                                      e.target.value
                                    )
                                  }
                                  onKeyDown={(e) =>
                                    tabFieldKeyDown(e, (v) =>
                                      api.updateCanvasNoteText(id, b.id, it.id, v)
                                    )
                                  }
                                />
                              </div>
                            )}
                            {it.kind !== "audio" && !locked && (
                              <button
                                className="img-del"
                                title={tip("Удалить")}
                                onMouseDown={(e) => e.stopPropagation()}
                                onClick={() => api.removeItem(id, b.id, it.id)}
                              >
                                ✕
                              </button>
                            )}
                            {(["nw", "ne", "sw", "se"] as const).map((c) => (
                              <div
                                key={c}
                                className={"img-resize img-resize-" + c}
                                title={tip("Потяни, чтобы изменить размер")}
                                onMouseDown={(e) =>
                                  api.startResizeItem(id, b.id, it.id, c, e)
                                }
                              />
                            ))}
                          </div>
                        );
                      })}
                      <div
                        className="canvas-resize"
                        title={tip("Высота области")}
                        onMouseDown={(e) => api.startResizeCanvas(id, b.id, e)}
                      />
                    </div>
                  );
                })()
              )}
            </div>
          </div>
          );
        })}
      </div>
    </>
  );
}

// ---- дерево заметок ----
function TreeView(props: {
  notes: Note[];
  activeId: string | null;
  onOpen: (id: string) => void;
}) {
  const { notes, activeId, onOpen } = props;
  const containerRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 600, h: 500 });
  const [tf, setTf] = useState({ x: 0, y: 0, k: 1 });
  const tfRef = useRef(tf);
  tfRef.current = tf;

  const layout = useMemo(() => {
    const childrenMap: Record<string, Note[]> = {};
    for (const n of notes) (childrenMap[n.parentId ?? "root"] ??= []).push(n);
    const pos = new Map<string, { x: number; y: number }>();
    let cursor = 0;
    const gapX = 150,
      gapY = 92;
    function walk(node: Note, depth: number): number {
      const kids = childrenMap[node.id] ?? [];
      let x: number;
      if (kids.length === 0) {
        x = cursor * gapX;
        cursor++;
      } else {
        const xs = kids.map((k) => walk(k, depth + 1));
        x = (xs[0] + xs[xs.length - 1]) / 2;
      }
      pos.set(node.id, { x, y: depth * gapY });
      return x;
    }
    (childrenMap["root"] ?? []).forEach((r) => walk(r, 0));
    let minX = Infinity,
      maxX = -Infinity,
      maxY = 0;
    pos.forEach((p) => {
      minX = Math.min(minX, p.x);
      maxX = Math.max(maxX, p.x);
      maxY = Math.max(maxY, p.y);
    });
    if (!isFinite(minX)) {
      minX = 0;
      maxX = 0;
    }
    return { pos, minX, treeW: maxX - minX, treeH: maxY };
  }, [notes]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const apply = () =>
      setSize({ w: el.clientWidth || 600, h: el.clientHeight || 500 });
    apply();
    const ro = new ResizeObserver(apply);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    function onWheel(e: WheelEvent) {
      e.preventDefault();
      const rect = el!.getBoundingClientRect();
      const mx = e.clientX - rect.left,
        my = e.clientY - rect.top;
      const cur = tfRef.current;
      const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
      const k = Math.min(2.5, Math.max(0.25, cur.k * factor));
      const gx = (mx - cur.x) / cur.k,
        gy = (my - cur.y) / cur.k;
      setTf({ x: mx - gx * k, y: my - gy * k, k });
    }
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  function onBackgroundDown(e: React.MouseEvent) {
    const startX = e.clientX,
      startY = e.clientY;
    const start = tfRef.current;
    containerRef.current?.classList.add("grabbing");
    function move(ev: MouseEvent) {
      setTf({
        x: start.x + (ev.clientX - startX),
        y: start.y + (ev.clientY - startY),
        k: start.k,
      });
    }
    function up() {
      containerRef.current?.classList.remove("grabbing");
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    }
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  }

  const NW = 132,
    NH = 34;
  const shiftX = size.w / 2 - layout.treeW / 2 - layout.minX;
  const shiftY = 46;
  const fx = (id: string) => {
    const p = layout.pos.get(id)!;
    return { x: p.x + shiftX, y: p.y + shiftY };
  };
  const transform = `translate(${tf.x} ${tf.y}) scale(${tf.k})`;

  return (
    <div className="graph-wrap" ref={containerRef}>
      <svg className="graph-svg" onMouseDown={onBackgroundDown}>
        <g transform={transform}>
          {notes
            .filter((n) => n.parentId && layout.pos.has(n.parentId))
            .map((n) => {
              const a = fx(n.parentId as string);
              const b = fx(n.id);
              const sy = a.y + NH / 2,
                ey = b.y - NH / 2;
              const my = (sy + ey) / 2;
              const d = `M ${a.x} ${sy} C ${a.x} ${my}, ${b.x} ${my}, ${b.x} ${ey}`;
              return <path key={n.id} className="edge" d={d} />;
            })}
          {notes.map((n) => {
            const p = fx(n.id);
            const label = n.title || "Без названия";
            const short = label.length > 17 ? label.slice(0, 16) + "…" : label;
            const isActive = n.id === activeId;
            return (
              <g
                key={n.id}
                className="tree-node-g"
                onMouseDown={(e) => e.stopPropagation()}
                onClick={() => onOpen(n.id)}
              >
                <rect
                  className={"node-box" + (isActive ? " active" : "")}
                  x={p.x - NW / 2}
                  y={p.y - NH / 2}
                  width={NW}
                  height={NH}
                  rx={9}
                />
                <text
                  className={"node-text" + (isActive ? " active" : "")}
                  x={p.x}
                  y={p.y + 5}
                  textAnchor="middle"
                >
                  {short}
                </text>
              </g>
            );
          })}
        </g>
      </svg>
    </div>
  );
}

type CalReminder = {
  id: string;
  noteId: string;
  text: string;
  year: number;
  month: number;
  day: number;
  hour?: number | null;
  minute?: number | null;
  createdAt?: number;
  manualOrder?: number;
  repeatDays?: number;
  completedOccurrences?: string[];
  kind: "text" | "todo";
  done: boolean;
};

const CALENDAR_DAY_MS = 24 * 60 * 60 * 1000;

function calendarDayNumber(year: number, month: number, day: number): number {
  return Math.floor(Date.UTC(year, month, day) / CALENDAR_DAY_MS);
}

function isRecurringReminder(reminder: {
  repeatDays?: number;
}): boolean {
  return Number.isInteger(reminder.repeatDays) && (reminder.repeatDays ?? 0) > 0;
}

function occurrenceIsCompleted(
  reminder: { completedOccurrences?: string[] },
  year: number,
  month: number,
  day: number
): boolean {
  return !!reminder.completedOccurrences?.includes(
    occurrenceDateKey(year, month, day)
  );
}

// Серия без даты окончания считается завершённой в заметке, когда закрыты
// все её повторы с даты начала по сегодняшний день. В день следующего повтора
// итоговый чекбокс снова станет активным, пока новый экземпляр не завершён.
function allDueRecurringOccurrencesCompleted(
  reminder: {
    year: number;
    month: number;
    day: number;
    repeatDays?: number;
    completedOccurrences?: string[];
  },
  today = new Date()
): boolean {
  if (!isRecurringReminder(reminder)) return false;
  const repeatDays = reminder.repeatDays as number;
  const lastDueDifference =
    calendarDayNumber(today.getFullYear(), today.getMonth(), today.getDate()) -
    calendarDayNumber(reminder.year, reminder.month, reminder.day);
  if (lastDueDifference < 0) return false;

  const dueCount = Math.floor(lastDueDifference / repeatDays) + 1;
  const completed = new Set(reminder.completedOccurrences ?? []);
  let completedDueCount = 0;
  for (const key of completed) {
    const date = parseOccurrenceDateKey(key);
    if (!date) continue;
    const difference =
      calendarDayNumber(date.year, date.month, date.day) -
      calendarDayNumber(reminder.year, reminder.month, reminder.day);
    if (
      difference >= 0 &&
      difference <= lastDueDifference &&
      difference % repeatDays === 0
    )
      completedDueCount += 1;
  }
  return completedDueCount >= dueCount;
}

function reminderOccursOnDate(
  reminder: CalReminder,
  year: number,
  month: number,
  day: number
): boolean {
  const difference =
    calendarDayNumber(year, month, day) -
    calendarDayNumber(reminder.year, reminder.month, reminder.day);
  if (difference < 0) return false;
  if (difference === 0) return true;
  const repeatDays = reminder.repeatDays;
  return (
    Number.isInteger(repeatDays) &&
    (repeatDays ?? 0) > 0 &&
    difference % (repeatDays as number) === 0
  );
}

function calendarItemsForDate(
  reminders: CalReminder[],
  year: number,
  month: number,
  day: number
): CalReminder[] {
  return reminders
    .filter((reminder) => reminderOccursOnDate(reminder, year, month, day))
    .map((reminder) => {
      const occurrence =
        reminder.year === year && reminder.month === month && reminder.day === day
          ? reminder
          : { ...reminder, year, month, day, manualOrder: undefined };
      return isRecurringReminder(reminder)
        ? {
            ...occurrence,
            done: occurrenceIsCompleted(reminder, year, month, day),
          }
        : occurrence;
    });
}

function calendarOccurrenceKey(reminder: CalReminder): string {
  return `${reminder.id}:${reminder.year}-${reminder.month}-${reminder.day}`;
}

function latestDueOccurrence(
  reminder: CalReminder,
  nowMs: number
): CalReminder | null {
  if (typeof reminder.hour !== "number" || typeof reminder.minute !== "number")
    return null;

  const repeatDays =
    Number.isInteger(reminder.repeatDays) && (reminder.repeatDays ?? 0) > 0
      ? (reminder.repeatDays as number)
      : null;
  let occurrenceIndex = 0;
  if (repeatDays) {
    const now = new Date(nowMs);
    const difference =
      calendarDayNumber(now.getFullYear(), now.getMonth(), now.getDate()) -
      calendarDayNumber(reminder.year, reminder.month, reminder.day);
    if (difference < 0) return null;
    occurrenceIndex = Math.floor(difference / repeatDays);
  }

  const occurrenceDate = new Date(
    reminder.year,
    reminder.month,
    reminder.day + occurrenceIndex * (repeatDays ?? 0),
    reminder.hour,
    reminder.minute,
    0,
    0
  );
  if (occurrenceDate.getTime() > nowMs) {
    if (!repeatDays || occurrenceIndex === 0) return null;
    occurrenceDate.setDate(occurrenceDate.getDate() - repeatDays);
  }

  const occurrence = {
    ...reminder,
    year: occurrenceDate.getFullYear(),
    month: occurrenceDate.getMonth(),
    day: occurrenceDate.getDate(),
  };
  return repeatDays
    ? {
        ...occurrence,
        done: occurrenceIsCompleted(
          reminder,
          occurrence.year,
          occurrence.month,
          occurrence.day
        ),
      }
    : occurrence;
}

function orderCalendarDayItems<
  T extends {
    hour?: number | null;
    minute?: number | null;
    createdAt?: number;
    manualOrder?: number;
  }
>(items: T[]): T[] {
  const indexed = items.map((item, index) => ({ item, index }));
  const manual = indexed.some(({ item }) => Number.isFinite(item.manualOrder));
  indexed.sort((a, b) => {
    if (manual) {
      const ao = Number.isFinite(a.item.manualOrder)
        ? (a.item.manualOrder as number)
        : Number.POSITIVE_INFINITY;
      const bo = Number.isFinite(b.item.manualOrder)
        ? (b.item.manualOrder as number)
        : Number.POSITIVE_INFINITY;
      if (ao !== bo) return ao - bo;
      const aCreated = a.item.createdAt ?? a.index;
      const bCreated = b.item.createdAt ?? b.index;
      return aCreated - bCreated || a.index - b.index;
    }
    const aHasTime =
      typeof a.item.hour === "number" && typeof a.item.minute === "number";
    const bHasTime =
      typeof b.item.hour === "number" && typeof b.item.minute === "number";
    if (aHasTime !== bHasTime) return aHasTime ? -1 : 1;
    if (aHasTime && bHasTime) {
      const aMinutes = (a.item.hour as number) * 60 + (a.item.minute as number);
      const bMinutes = (b.item.hour as number) * 60 + (b.item.minute as number);
      if (aMinutes !== bMinutes) return aMinutes - bMinutes;
    }
    const aCreated = a.item.createdAt ?? a.index;
    const bCreated = b.item.createdAt ?? b.index;
    return aCreated - bCreated || a.index - b.index;
  });
  return indexed.map(({ item }) => item);
}

function CalendarView(props: {
  reminders: CalReminder[];
  hints: boolean;
  onOpen: (noteId: string) => void;
  onToggle: (
    id: string,
    year: number,
    month: number,
    day: number
  ) => void;
  onDelete: (id: string) => void;
  noteTitles: Map<string, string>;
  onChangeDate: (
    id: string,
    y: number,
    m: number,
    d: number,
    hour: number | null,
    minute: number | null,
    repeatDays?: number
  ) => void;
  onPlace: (
    reminderId: string,
    year: number,
    month: number,
    day: number,
    targetId: string | null,
    position: "before" | "after"
  ) => void;
}) {
  const {
    reminders,
    hints,
    onOpen,
    onToggle,
    onDelete,
    onPlace,
    noteTitles,
    onChangeDate,
  } = props;
  // Открытый конкретный день — отдельный подробный вид.
  const [openDay, setOpenDay] = useState<{
    year: number;
    month: number;
    day: number;
  } | null>(null);
  const tip = (text: string) => (hints ? text : undefined);
  const now = new Date();
  // Состояние и refs нужны вместе: WebView иногда не вызывает drop, но всегда
  // завершает нативное перетаскивание событием dragend.
  const [dragRid, setDragRid] = useState<string | null>(null);
  const [dropDateKey, setDropDateKey] = useState<string | null>(null);
  const calendarRef = useRef<HTMLDivElement>(null);
  const dragRidRef = useRef<string | null>(null);
  const dropDateRef = useRef<{
    key: string;
    year: number;
    month: number;
    day: number;
  } | null>(null);
  const lastWheelShiftRef = useRef(0);
  const suppressReminderClickRef = useRef(false);
  const [dropOrderHint, setDropOrderHint] = useState<{
    dateKey: string;
    targetId: string | null;
    position: "before" | "after";
  } | null>(null);
  const dropOrderHintRef = useRef<{
    dateKey: string;
    targetId: string | null;
    position: "before" | "after";
  } | null>(null);
  const [dragPreview, setDragPreview] = useState<{
    x: number;
    y: number;
    text: string;
    done: boolean;
  } | null>(null);
  const [dayDragId, setDayDragId] = useState<string | null>(null);
  const [dayDropHint, setDayDropHint] = useState<{
    targetId: string;
    position: "before" | "after";
  } | null>(null);
  const dayDropHintRef = useRef<{
    targetId: string;
    position: "before" | "after";
  } | null>(null);
  const [cursor, setCursor] = useState({
    year: now.getFullYear(),
    month: now.getMonth(),
  });

  const monthNames = [
    "Январь", "Февраль", "Март", "Апрель", "Май", "Июнь",
    "Июль", "Август", "Сентябрь", "Октябрь", "Ноябрь", "Декабрь",
  ];
  const weekDays = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];

  const firstWeekday = (new Date(cursor.year, cursor.month, 1).getDay() + 6) % 7;
  const daysInMonth = new Date(cursor.year, cursor.month + 1, 0).getDate();
  const daysInPrev = new Date(cursor.year, cursor.month, 0).getDate();

  const monthAt = (delta: number) => {
    const total = cursor.year * 12 + cursor.month + delta;
    return {
      year: Math.floor(total / 12),
      month: ((total % 12) + 12) % 12,
    };
  };
  const prevMonth = monthAt(-1);
  const nextMonth = monthAt(1);
  const cells: {
    day: number;
    current: boolean;
    key: string;
    year: number;
    month: number;
  }[] = [];
  for (let i = firstWeekday - 1; i >= 0; i--)
    cells.push({ day: daysInPrev - i, current: false, key: "p" + i, ...prevMonth });
  for (let d = 1; d <= daysInMonth; d++)
    cells.push({ day: d, current: true, key: "c" + d, year: cursor.year, month: cursor.month });
  let tail = 1;
  while (cells.length % 7 !== 0)
    cells.push({ day: tail, current: false, key: "n" + tail++, ...nextMonth });

  function shift(delta: number) {
    dropDateRef.current = null;
    dropOrderHintRef.current = null;
    setDropDateKey(null);
    setDropOrderHint(null);
    setCursor((c) => {
      const total = c.year * 12 + c.month + delta;
      return { year: Math.floor(total / 12), month: ((total % 12) + 12) % 12 };
    });
  }
  function goToday() {
    const t = new Date();
    dropDateRef.current = null;
    dropOrderHintRef.current = null;
    setDropDateKey(null);
    setDropOrderHint(null);
    setCursor({ year: t.getFullYear(), month: t.getMonth() });
  }

  useEffect(() => {
    const shiftFromInput = (delta: number) => {
      dropDateRef.current = null;
      dropOrderHintRef.current = null;
      setDropDateKey(null);
      setDropOrderHint(null);
      setCursor((current) => {
        const total = current.year * 12 + current.month + delta;
        return {
          year: Math.floor(total / 12),
          month: ((total % 12) + 12) % 12,
        };
      });
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (
        target?.closest(
          "input, textarea, [contenteditable='true'], .date-picker-popover"
        )
      )
        return;
      event.preventDefault();
      shiftFromInput(event.key === "ArrowRight" ? 1 : -1);
    };
    const onWheel = (event: WheelEvent) => {
      const calendar = calendarRef.current;
      const insidePicker =
        event.target instanceof HTMLElement &&
        !!event.target.closest(".date-picker-popover");
      // Колесо внутри всплывающего календаря заметки листает его собственные
      // месяцы и не должно двигать месяц вкладки календаря.
      if (insidePicker) return;
      const overCalendar =
        !!calendar && event.target instanceof Node && calendar.contains(event.target);
      if (!overCalendar && !dragRidRef.current) return;
      const wheelTarget =
        event.target instanceof HTMLElement ? event.target : null;
      const eventList = wheelTarget?.closest<HTMLElement>(".cal-events");
      // Если внутри дня есть собственная прокрутка, колесо принадлежит ей и
      // не должно переключать месяц — в том числе во время переноса.
      if (eventList && eventList.scrollHeight > eventList.clientHeight + 1)
        return;
      const delta =
        Math.abs(event.deltaY) >= Math.abs(event.deltaX)
          ? event.deltaY
          : event.deltaX;
      if (Math.abs(delta) < 2) return;
      event.preventDefault();
      const nowMs = Date.now();
      if (nowMs - lastWheelShiftRef.current < 260) return;
      lastWheelShiftRef.current = nowMs;
      // Колесо вниз листает вправо (вперёд), вверх — влево (назад).
      shiftFromInput(delta > 0 ? 1 : -1);
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("wheel", onWheel, { capture: true, passive: false });
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("wheel", onWheel, true);
    };
  }, []);

  function startCalendarMouseDrag(
    event: React.MouseEvent<HTMLDivElement>,
    reminderId: string
  ) {
    if (event.button !== 0) return;
    if ((event.target as HTMLElement).closest("input, button")) return;
    const startX = event.clientX;
    const startY = event.clientY;
    const sourceReminder = reminders.find((item) => item.id === reminderId);
    let active = false;

    const targetAt = (x: number, y: number) => {
      const element = document.elementFromPoint(x, y) as HTMLElement | null;
      const cell = element?.closest<HTMLElement>(".cal-cell");
      if (!cell) return null;
      const year = Number(cell.dataset.calYear);
      const month = Number(cell.dataset.calMonth);
      const day = Number(cell.dataset.calDay);
      if (![year, month, day].every(Number.isInteger)) return null;
      return {
        key: cell.dataset.calKey || `${year}-${month}-${day}`,
        year,
        month,
        day,
      };
    };

    const cleanup = () => {
      window.removeEventListener("mousemove", onMoveMouse, true);
      window.removeEventListener("mouseup", onUpMouse, true);
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
      dragRidRef.current = null;
      dropDateRef.current = null;
      dropOrderHintRef.current = null;
      setDragRid(null);
      setDropDateKey(null);
      setDropOrderHint(null);
      setDragPreview(null);
      window.setTimeout(() => {
        suppressReminderClickRef.current = false;
      }, 0);
    };

    const onMoveMouse = (mouseEvent: MouseEvent) => {
      if (
        !active &&
        Math.hypot(mouseEvent.clientX - startX, mouseEvent.clientY - startY) < 5
      )
        return;
      if (!active) {
        active = true;
        suppressReminderClickRef.current = true;
        dragRidRef.current = reminderId;
        setDragRid(reminderId);
        document.body.style.userSelect = "none";
        document.body.style.cursor = "grabbing";
      }

      setDragPreview({
        x: mouseEvent.clientX,
        y: mouseEvent.clientY,
        text: sourceReminder?.text || "Напоминание",
        done: !!sourceReminder?.done,
      });

      const pointed = document.elementFromPoint(
        mouseEvent.clientX,
        mouseEvent.clientY
      ) as HTMLElement | null;

      const target = targetAt(mouseEvent.clientX, mouseEvent.clientY);
      if (target) {
        dropDateRef.current = target;
        setDropDateKey(target.key);
        const cell = pointed?.closest<HTMLElement>(".cal-cell");
        const candidates = cell
          ? Array.from(cell.querySelectorAll<HTMLElement>(".cal-event")).filter(
              (item) => item.dataset.reminderId !== reminderId
            )
          : [];
        let targetId: string | null = null;
        let position: "before" | "after" = "after";
        for (const candidate of candidates) {
          const rect = candidate.getBoundingClientRect();
          if (mouseEvent.clientY < rect.top + rect.height / 2) {
            targetId = candidate.dataset.reminderId || null;
            position = "before";
            break;
          }
        }
        if (!targetId && candidates.length > 0) {
          targetId = candidates[candidates.length - 1].dataset.reminderId || null;
          position = "after";
        }
        const orderHint = {
          dateKey: target.key,
          targetId,
          position,
        };
        dropOrderHintRef.current = orderHint;
        setDropOrderHint(orderHint);
      } else {
        dropDateRef.current = null;
        dropOrderHintRef.current = null;
        setDropDateKey(null);
        setDropOrderHint(null);
      }
      mouseEvent.preventDefault();
    };

    const onUpMouse = (mouseEvent: MouseEvent) => {
      if (active) {
        // После прокрутки списка под неподвижным курсором пересчитываем
        // позицию ещё раз прямо перед отпусканием.
        onMoveMouse(mouseEvent);
        const target =
          targetAt(mouseEvent.clientX, mouseEvent.clientY) || dropDateRef.current;
        const orderHint = dropOrderHintRef.current;
        if (target) {
          const matchingHint =
            orderHint && orderHint.dateKey === target.key ? orderHint : null;
          onPlace(
            reminderId,
            target.year,
            target.month,
            target.day,
            matchingHint?.targetId ?? null,
            matchingHint?.position ?? "after"
          );
        }
        mouseEvent.preventDefault();
      }
      cleanup();
    };

    window.addEventListener("mousemove", onMoveMouse, true);
    window.addEventListener("mouseup", onUpMouse, true);
  }

  function startDayItemDrag(
    event: React.MouseEvent<HTMLElement>,
    reminderId: string
  ) {
    if (event.button !== 0 || !openDay) return;
    event.preventDefault();
    event.stopPropagation();
    const startX = event.clientX;
    const startY = event.clientY;
    let active = false;

    const cleanup = () => {
      window.removeEventListener("mousemove", onMove, true);
      window.removeEventListener("mouseup", onUp, true);
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
      dayDropHintRef.current = null;
      setDayDragId(null);
      setDayDropHint(null);
    };

    const onMove = (mouseEvent: MouseEvent) => {
      if (
        !active &&
        Math.hypot(mouseEvent.clientX - startX, mouseEvent.clientY - startY) < 4
      )
        return;
      if (!active) {
        active = true;
        setDayDragId(reminderId);
        document.body.style.userSelect = "none";
        document.body.style.cursor = "grabbing";
      }
      const pointed = document.elementFromPoint(
        mouseEvent.clientX,
        mouseEvent.clientY
      ) as HTMLElement | null;
      const list = pointed?.closest<HTMLElement>(".cal-day-list");
      if (!list) {
        dayDropHintRef.current = null;
        setDayDropHint(null);
        return;
      }
      const candidates = Array.from(
        list.querySelectorAll<HTMLElement>(".cal-day-item")
      ).filter((item) => item.dataset.reminderId !== reminderId);
      let targetId: string | null = null;
      let position: "before" | "after" = "after";
      for (const candidate of candidates) {
        const rect = candidate.getBoundingClientRect();
        if (mouseEvent.clientY < rect.top + rect.height / 2) {
          targetId = candidate.dataset.reminderId || null;
          position = "before";
          break;
        }
      }
      if (!targetId && candidates.length > 0) {
        targetId = candidates[candidates.length - 1].dataset.reminderId || null;
        position = "after";
      }
      const hint = targetId ? { targetId, position } : null;
      dayDropHintRef.current = hint;
      setDayDropHint(hint);
      mouseEvent.preventDefault();
    };

    const onUp = (mouseEvent: MouseEvent) => {
      const hint = dayDropHintRef.current;
      if (active && hint) {
        onPlace(
          reminderId,
          openDay.year,
          openDay.month,
          openDay.day,
          hint.targetId,
          hint.position
        );
        mouseEvent.preventDefault();
      }
      cleanup();
    };

    window.addEventListener("mousemove", onMove, true);
    window.addEventListener("mouseup", onUp, true);
  }

  const isToday = (day: number, current: boolean) =>
    current &&
    day === now.getDate() &&
    cursor.month === now.getMonth() &&
    cursor.year === now.getFullYear();

  // Подробный вид одного дня: открывается кликом по пустому месту дня.
  if (openDay) {
    const dayItems = orderCalendarDayItems(
      calendarItemsForDate(
        reminders,
        openDay.year,
        openDay.month,
        openDay.day
      )
    );
    return (
      <div className="calendar cal-day-view">
        <div className="cal-header">
          <button
            type="button"
            className="cal-day-back attach-btn"
            title={tip("Вернуться к месяцу")}
            onClick={() => setOpenDay(null)}
          >
            ‹ Назад
          </button>
          <div className="cal-title">
            {openDay.day} {monthNames[openDay.month]} {openDay.year}
          </div>
          <div className="cal-day-count">
            {dayItems.length
              ? `Напоминаний: ${dayItems.length}`
              : "Пусто"}
          </div>
        </div>
        <div className="cal-day-list">
          {dayItems.length === 0 && (
            <div className="empty">На этот день напоминаний нет</div>
          )}
          {dayItems.map((r) => {
            const time = fmtReminderTime(r.hour, r.minute);
            return (
              <div
                key={calendarOccurrenceKey(r)}
                data-reminder-id={r.id}
                className={
                  "cal-day-item" +
                  (r.done ? " done" : "") +
                  (dayDragId === r.id ? " day-dragging" : "") +
                  (dayDropHint?.targetId === r.id
                    ? dayDropHint.position === "before"
                      ? " day-drop-before"
                      : " day-drop-after"
                    : "")
                }
              >
                <div
                  className="cal-day-drag-handle"
                  title={tip(r.repeatDays ? "Перетащить серию напоминаний" : "Перетащить напоминание")}
                  onMouseDown={(event) => startDayItemDrag(event, r.id)}
                >
                  ⠿
                </div>
                <input
                  type="checkbox"
                  className="cal-event-check cal-day-check"
                  checked={r.done}
                  aria-label="Отметить напоминание"
                  onChange={() => onToggle(r.id, r.year, r.month, r.day)}
                />
                <button
                  type="button"
                  className="cal-day-time calendar-chip-style"
                  title={tip("Изменить дату или время")}
                  onClick={(event) =>
                    openAppDatePicker(
                      event.currentTarget,
                      {
                        year: r.year,
                        month: r.month,
                        day: r.day,
                        hour: r.hour ?? null,
                        minute: r.minute ?? null,
                        repeatDays: r.repeatDays,
                      },
                      (year, month, day, hour, minute, repeatDays) =>
                        onChangeDate(
                          r.id,
                          year,
                          month,
                          day,
                          hour,
                          minute,
                          repeatDays
                        )
                    )
                  }
                >
                  {time ?? "Весь день"}
                </button>
                <div className="cal-day-body">
                  <div className="cal-day-text">
                    {r.repeatDays ? "↻ " : ""}
                    {r.text || "Напоминание"}
                    {fmtRepeatShort(r.repeatDays)}
                  </div>
                  <button
                    type="button"
                    className="cal-day-note attach-btn"
                    title={tip("Открыть заметку")}
                    onClick={() => onOpen(r.noteId)}
                  >
                    {(noteTitles.get(r.noteId) || "Без названия") +
                      (r.kind === "todo" ? " · пункт списка" : " · строка")}
                  </button>
                </div>
                <button
                  className="cal-event-del"
                  title={tip(r.repeatDays ? "Удалить всю серию" : "Удалить напоминание")}
                  onClick={() => onDelete(r.id)}
                >
                  ✕
                </button>
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  return (
    <div
      ref={calendarRef}
      className="calendar"
      tabIndex={0}
      title={tip("Стрелки ← → или колесо мыши — сменить месяц")}
    >
      <div className="cal-header">
        <div className="cal-title">
          {monthNames[cursor.month]} {cursor.year}
        </div>
        <div className="cal-nav">
          <button
            title={tip("Предыдущий месяц")}
            onClick={() => {
              if (!dragRidRef.current && !suppressReminderClickRef.current)
                shift(-1);
            }}
          >
            ‹
          </button>
          <button
            className="cal-today"
            onClick={() => {
              if (!dragRidRef.current && !suppressReminderClickRef.current)
                goToday();
            }}
          >
            Сегодня
          </button>
          <button
            title={tip("Следующий месяц")}
            onClick={() => {
              if (!dragRidRef.current && !suppressReminderClickRef.current)
                shift(1);
            }}
          >
            ›
          </button>
        </div>
      </div>
      <div className="cal-grid cal-weekdays">
        {weekDays.map((w) => (
          <div className="cal-weekday" key={w}>
            {w}
          </div>
        ))}
      </div>
      <div className="cal-grid cal-days">
        {cells.map((c) => {
          const dayReminders = orderCalendarDayItems(
            calendarItemsForDate(reminders, c.year, c.month, c.day)
          );
          return (
            <div
              key={c.key}
              data-cal-year={c.year}
              data-cal-month={c.month}
              data-cal-day={c.day}
              data-cal-key={c.key}
              title={tip("Нажми на день, чтобы открыть его подробно")}
              onClick={(event) => {
                // клик именно по дню, а не по пометке в нём
                if (dragRidRef.current || suppressReminderClickRef.current) return;
                const target =
                  event.target instanceof HTMLElement ? event.target : null;
                if (target?.closest(".cal-event, .cal-drop-slot")) return;
                setOpenDay({ year: c.year, month: c.month, day: c.day });
              }}
              className={
                "cal-cell" +
                (c.current ? "" : " muted") +
                (isToday(c.day, c.current) ? " today" : "") +
                (dropDateKey === c.key ? " drop-target" : "")
              }
            >
              <span className="cal-daynum">{c.day}</span>
              {(dayReminders.length > 0 ||
                (dropOrderHint?.dateKey === c.key &&
                  dropOrderHint.targetId === null)) && (
                <div className="cal-events">
                  {dayReminders.map((r) => {
                    const showBefore =
                      dropOrderHint?.dateKey === c.key &&
                      dropOrderHint.targetId === r.id &&
                      dropOrderHint.position === "before";
                    const showAfter =
                      dropOrderHint?.dateKey === c.key &&
                      dropOrderHint.targetId === r.id &&
                      dropOrderHint.position === "after";
                    return (
                    <Fragment key={calendarOccurrenceKey(r)}>
                      {showBefore && (
                        <div className="cal-drop-slot">Переместить сюда</div>
                      )}
                      <div
                      className={
                        "cal-event" +
                        (r.done ? " done" : "") +
                        (dragRid === r.id ? " dragging" : "")
                      }
                      data-reminder-id={r.id}
                      title={
                        (r.text || "Напоминание") +
                        (r.repeatDays
                          ? ` — повтор каждые ${r.repeatDays} дн.`
                          : "")
                      }
                      draggable={false}
                      onMouseDown={(e) => startCalendarMouseDrag(e, r.id)}
                    >
                      <input
                        type="checkbox"
                        className="cal-event-check"
                        checked={r.done}
                        aria-label="Отметить напоминание"
                        onClick={(e) => e.stopPropagation()}
                        onMouseDown={(e) => e.stopPropagation()}
                        onChange={() => onToggle(r.id, r.year, r.month, r.day)}
                      />
                      <span
                        className="cal-event-text"
                        onClick={(e) => {
                          if (suppressReminderClickRef.current) {
                            e.preventDefault();
                            e.stopPropagation();
                            return;
                          }
                          e.stopPropagation();
                          onOpen(r.noteId);
                        }}
                      >
                        {r.repeatDays ? "↻ " : ""}
                        {fmtReminderTime(r.hour, r.minute)
                          ? `${fmtReminderTime(r.hour, r.minute)} ${
                              r.text || "Напоминание"
                            }`
                          : r.text || "Напоминание"}
                      </span>
                      <button
                        className="cal-event-del"
                        title={tip(r.repeatDays ? "Удалить всю серию" : "Удалить напоминание")}
                        onClick={(e) => {
                          e.stopPropagation();
                          onDelete(r.id);
                        }}
                      >
                        ✕
                      </button>
                      </div>
                      {showAfter && (
                        <div className="cal-drop-slot">Переместить сюда</div>
                      )}
                    </Fragment>
                    );
                  })}
                  {dropOrderHint?.dateKey === c.key &&
                    dropOrderHint.targetId === null && (
                      <div className="cal-drop-slot">Переместить сюда</div>
                    )}
                </div>
              )}
            </div>
          );
        })}
      </div>
      {dragPreview && (
        <div
          className={"cal-drag-preview" + (dragPreview.done ? " done" : "")}
          style={{ left: dragPreview.x + 16, top: dragPreview.y + 14 }}
        >
          <span className="cal-drag-preview-text">{dragPreview.text}</span>
        </div>
      )}
    </div>
  );
}

function App() {
  const [notes, setNotes] = useState<Note[]>([]);
  const [activeId, setActiveId] = useState<string | null>(
    INITIAL_SESSION.activeId
  );
  const [secondaryId, setSecondaryId] = useState<string | null>(
    INITIAL_SESSION.secondaryId
  );
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [theme, setTheme] = useState<Theme>("system");
  const maxBtnRef = useRef<HTMLButtonElement>(null);
  const [windowMaximized, setWindowMaximized] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [startupEnabled, setStartupEnabled] = useState(false);
  const [startupBusy, setStartupBusy] = useState(false);
  const [view, setView] = useState<ViewTab>(INITIAL_SESSION.view);
  const [openTabs, setOpenTabs] = useState<string[]>(INITIAL_SESSION.openTabs);
  // вкладки из прошлого сеанса сверяем с загруженными заметками один раз
  const sessionTabsCheckedRef = useRef(false);
  const [passwordEnabled, setPasswordEnabled] = useState(() =>
    hasPasswordFlag()
  );
  const [password, setPassword] = useState<string | null>(null);
  const [locked, setLocked] = useState(() => hasPasswordFlag());
  const [unlockInput, setUnlockInput] = useState("");
  const [unlockError, setUnlockError] = useState<string | null>(null);
  const [newPassword, setNewPassword] = useState("");
  // импорт зашифрованного файла — запрос пароля именно этого файла
  const [importRaw, setImportRaw] = useState<string | null>(null);
  const [importPwd, setImportPwd] = useState("");
  const [importError, setImportError] = useState<string | null>(null);
  const [transferDialog, setTransferDialog] = useState<TransferDialog | null>(
    null
  );
  const [storagePath, setStoragePath] = useState<string | null>(
    () => localStorage.getItem("storagePath")
  );
  const [internalStoragePath, setInternalStoragePath] = useState<string | null>(
    null
  );
  const [sidebarWidth, setSidebarWidth] = useState(() => {
    const s = localStorage.getItem("sidebarWidth");
    return s ? Number(s) : 270;
  });
  const [splitRatio, setSplitRatio] = useState(() => {
    const s = localStorage.getItem("splitRatio");
    return s ? Number(s) : 0.5;
  });

  const [dragId, setDragId] = useState<string | null>(null);
  const [tabFx, setTabFx] = useState<Record<string, number>>({});
  const [tabAnim, setTabAnim] = useState(false);
  const [showTabArrows, setShowTabArrows] = useState(false);
  const [winW, setWinW] = useState(() => window.innerWidth);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [ctxMenu, setCtxMenu] = useState<{
    x: number;
    y: number;
    type: "text" | "note";
    noteId?: string;
  } | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [hintsEnabled, setHintsEnabled] = useState(
    () => localStorage.getItem("hintsEnabled") !== "0"
  );
  const [dragItemId, setDragItemId] = useState<string | null>(null);
  const [reminders, setReminders] = useState<Reminder[]>([]);
  const [todayKey, setTodayKey] = useState(() => {
    const now = new Date();
    return occurrenceDateKey(now.getFullYear(), now.getMonth(), now.getDate());
  });
  // счётчик откатов: меняется при отмене/повторе, чтобы пересобрать редактор
  const [restoreTick, setRestoreTick] = useState(0);
  // поиск заметок по названию в левой панели
  const [search, setSearch] = useState("");
  const [draggingNoteId, setDraggingNoteId] = useState<string | null>(null);
  const [dropHint, setDropHint] = useState<{
    id: string;
    pos: "before" | "after" | "inside";
  } | null>(null);
  const draggingNoteRef = useRef<string | null>(null);

  const scrollRef = useRef<HTMLDivElement>(null);
  const panesRef = useRef<HTMLDivElement>(null);
  const tabsRef = useRef<HTMLDivElement>(null);
  const dragRectsRef = useRef<
    { id: string; left: number; right: number; center: number }[]
  >([]);
  const draggedRef = useRef(false);
  const loadedRef = useRef(false);
  const notesSaveVersionRef = useRef(0);
  const remindersSaveVersionRef = useRef(0);
  const notesSaveChainRef = useRef<Promise<void>>(Promise.resolve());
  const remindersSaveChainRef = useRef<Promise<void>>(Promise.resolve());
  const notesRef = useRef<Note[]>(notes);
  notesRef.current = notes;
  const attachmentDeletionTimersRef = useRef<Map<string, number>>(new Map());
  const pendingAttachmentDeletionsRef = useRef<Map<string, number>>(
    (() => {
      try {
        const saved = JSON.parse(
          localStorage.getItem("pendingAttachmentDeletions") ?? "[]"
        );
        return new Map(
          Array.isArray(saved)
            ? saved.filter(
                (entry): entry is [string, number] =>
                  Array.isArray(entry) &&
                  typeof entry[0] === "string" &&
                  typeof entry[1] === "number"
              )
            : []
        );
      } catch {
        return new Map<string, number>();
      }
    })()
  );
  const deletionQueueStartedRef = useRef(false);

  // В полночь появляется новый экземпляр повторения. Обновляем дневной ключ,
  // чтобы календарь и итоговый чекбокс в заметке пересчитались без перезапуска.
  useEffect(() => {
    const refreshToday = () => {
      const now = new Date();
      setTodayKey(
        occurrenceDateKey(now.getFullYear(), now.getMonth(), now.getDate())
      );
    };
    const timer = window.setInterval(refreshToday, 60_000);
    window.addEventListener("focus", refreshToday);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refreshToday);
    };
  }, []);

  // Чекбокс связанной строки/задачи — итог серии, а не отдельного дня.
  // Для бесконечной серии учитываются все наступившие повторы до сегодня.
  useEffect(() => {
    if (!loadedRef.current) return;
    const aggregateByReminder = new Map<string, boolean>();
    for (const reminder of reminders)
      if (isRecurringReminder(reminder))
        aggregateByReminder.set(
          reminder.id,
          allDueRecurringOccurrencesCompleted(reminder)
        );
    if (aggregateByReminder.size === 0) return;

    setNotes((currentNotes) => {
      let changed = false;
      const nextNotes = currentNotes.map((note) => {
        let noteChanged = false;
        const blocks = note.blocks.map((block) => {
          if (block.type === "text") {
            let blockChanged = false;
            const lines = block.lines.map((line) => {
              const aggregate = line.calendarId
                ? aggregateByReminder.get(line.calendarId)
                : undefined;
              if (
                aggregate === undefined ||
                line.checked === undefined ||
                line.checked === aggregate
              )
                return line;
              blockChanged = true;
              return { ...line, checked: aggregate };
            });
            const todos = block.todos?.map((item) => {
              const aggregate = item.calendarId
                ? aggregateByReminder.get(item.calendarId)
                : undefined;
              if (aggregate === undefined || item.checked === aggregate)
                return item;
              blockChanged = true;
              return { ...item, checked: aggregate };
            });
            if (!blockChanged) return block;
            noteChanged = true;
            return { ...block, lines, todos };
          }
          if (block.type === "todo") {
            let blockChanged = false;
            const items = block.items.map((item) => {
              const aggregate = item.calendarId
                ? aggregateByReminder.get(item.calendarId)
                : undefined;
              if (aggregate === undefined || item.checked === aggregate)
                return item;
              blockChanged = true;
              return { ...item, checked: aggregate };
            });
            if (!blockChanged) return block;
            noteChanged = true;
            return { ...block, items };
          }
          return block;
        });
        if (!noteChanged) return note;
        changed = true;
        return { ...note, blocks };
      });
      return changed ? nextNotes : currentNotes;
    });
  }, [reminders, todayKey]);

  // ---- история изменений: отмена (Ctrl+Z) и повтор (Ctrl+Y) ----
  type HistorySnap = {
    notes: Note[];
    reminders: Reminder[];
  };
  const undoStackRef = useRef<HistorySnap[]>([]);
  const redoStackRef = useRef<HistorySnap[]>([]);
  const presentRef = useRef<HistorySnap | null>(null);
  const isRestoringRef = useRef(false);
  const lastPushTimeRef = useRef(0);
  const historyBurstStartRef = useRef(0);
  const lastHistoryChangeRef = useRef<string | null>(null);
  const forceHistoryBoundaryRef = useRef(false);
  function markHistoryBoundary() {
    forceHistoryBoundaryRef.current = true;
    lastHistoryChangeRef.current = null;
  }

  function managedAttachmentPaths(sourceNotes: Note[]): Set<string> {
    const paths = new Set<string>();
    for (const note of sourceNotes)
      for (const block of note.blocks)
        if (block.type === "canvas")
          for (const item of block.items)
            if (item.kind !== "note" && item.managed && item.path)
              paths.add(item.path);
    return paths;
  }

  function persistAttachmentDeletionQueue() {
    localStorage.setItem(
      "pendingAttachmentDeletions",
      JSON.stringify([...pendingAttachmentDeletionsRef.current])
    );
  }

  function cancelAttachmentDeletion(path: string) {
    const timer = attachmentDeletionTimersRef.current.get(path);
    if (timer !== undefined) window.clearTimeout(timer);
    attachmentDeletionTimersRef.current.delete(path);
    if (pendingAttachmentDeletionsRef.current.delete(path))
      persistAttachmentDeletionQueue();
  }

  async function finishAttachmentDeletion(path: string) {
    // Ctrl+Z или повторная вставка могли вернуть файл в заметку.
    if (managedAttachmentPaths(notesRef.current).has(path)) {
      cancelAttachmentDeletion(path);
      return;
    }
    if (!(await isAttachmentStoragePath(path))) {
      cancelAttachmentDeletion(path);
      return;
    }
    try {
      await remove(path);
      const referencesPath = (snap: HistorySnap) =>
        managedAttachmentPaths(snap.notes).has(path);
      undoStackRef.current = undoStackRef.current.filter(
        (snap) => !referencesPath(snap)
      );
      redoStackRef.current = redoStackRef.current.filter(
        (snap) => !referencesPath(snap)
      );
      cancelAttachmentDeletion(path);
    } catch (error) {
      try {
        if (!(await exists(path))) {
          cancelAttachmentDeletion(path);
          return;
        }
      } catch {}
      // Временная блокировка файла проигрывателем не должна отменять очистку.
      console.warn("Не удалось удалить вложение, повтор через минуту:", error);
      const retryAt = Date.now() + 60_000;
      pendingAttachmentDeletionsRef.current.set(path, retryAt);
      persistAttachmentDeletionQueue();
      armAttachmentDeletion(path, retryAt);
    }
  }

  function armAttachmentDeletion(path: string, deleteAt: number) {
    const oldTimer = attachmentDeletionTimersRef.current.get(path);
    if (oldTimer !== undefined) window.clearTimeout(oldTimer);
    const delay = Math.max(0, deleteAt - Date.now());
    const timer = window.setTimeout(() => {
      attachmentDeletionTimersRef.current.delete(path);
      void finishAttachmentDeletion(path);
    }, delay);
    attachmentDeletionTimersRef.current.set(path, timer);
  }

  function scheduleAttachmentDeletion(paths: Iterable<string>) {
    const deleteAt = Date.now() + 5 * 60_000;
    for (const path of new Set(paths)) {
      pendingAttachmentDeletionsRef.current.set(path, deleteAt);
      armAttachmentDeletion(path, deleteAt);
    }
    persistAttachmentDeletionQueue();
  }

  // Возвращённые через Ctrl+Z вложения снимаются с удаления. Сохранённая
  // очередь запускается только после загрузки заметок и пароля.
  useEffect(() => {
    if (!loadedRef.current) return;
    const referenced = managedAttachmentPaths(notes);
    for (const path of referenced) cancelAttachmentDeletion(path);
    if (!deletionQueueStartedRef.current) {
      deletionQueueStartedRef.current = true;
      for (const [path, deleteAt] of pendingAttachmentDeletionsRef.current)
        if (!referenced.has(path)) armAttachmentDeletion(path, deleteAt);
    }
  }, [notes]);

  useEffect(
    () => () => {
      for (const timer of attachmentDeletionTimersRef.current.values())
        window.clearTimeout(timer);
    },
    []
  );

  // Рабочие данные хранятся либо в выбранной пользователем папке, либо во
  // внутреннем хранилище приложения до первого выбора папки.
  async function readNotesRaw(): Promise<string | null> {
    const root = await activeStorageRoot();
    const path = await join(root, NOTES_STORAGE_FILE);
    if (await exists(path)) return readTextFile(path);
    return localStorage.getItem("notes");
  }

  async function readRemindersRaw(): Promise<string | null> {
    const root = await activeStorageRoot();
    const path = await join(root, REMINDERS_STORAGE_FILE);
    if (await exists(path)) return readTextFile(path);
    return localStorage.getItem("reminders");
  }

  // эффективный ключ: пароль пользователя либо встроенный ключ по умолчанию
  function effectivePassword(): string {
    return passwordEnabled && password ? password : DEFAULT_KEY;
  }

  // загрузка с учётом шифрования; false — нужен/неверен пароль
  async function loadNotesWith(pwd: string | null): Promise<boolean> {
    const key = pwd ?? DEFAULT_KEY;
    let loadedNotes: Note[] = [];
    let loadedReminders: Reminder[] = [];
    const raw = await readNotesRaw();
    if (raw) {
      let text = raw;
      if (isEncrypted(raw)) {
        try {
          text = await decryptString(raw, key);
        } catch {
          return false;
        }
      }
      try {
        const parsed = JSON.parse(text);
        if (!Array.isArray(parsed) || parsed.length > MAX_IMPORTED_NOTES)
          throw new Error("Превышен лимит ��оличества заметок");
        const migrated = sanitizeNoteHierarchy(parsed.map(migrateNote));
        loadedNotes = await manageLinkedAttachments(migrated);
      } catch (error) {
        console.error("Повреждён файл заметок:", error);
        alert("Не удалось прочитать заметки. Исходные данные не перезаписаны.");
        return false;
      }
    }
    const rawR = await readRemindersRaw();
    if (rawR) {
      let txt = rawR;
      if (isEncrypted(rawR)) {
        try {
          txt = await decryptString(rawR, key);
        } catch {
          txt = "";
        }
      }
      try {
        const parsed = JSON.parse(txt);
        if (!Array.isArray(parsed) || parsed.length > MAX_IMPORTED_NOTES * 10)
          throw new Error("Превышен лимит количества напоминаний");
        const noteIds = new Set(loadedNotes.map((note) => note.id));
        const seenReminderIds = new Set<string>();
        loadedReminders = parsed
          .map((reminder: any) => sanitizeReminder(reminder, noteIds))
          .filter((reminder): reminder is Reminder => {
            if (!reminder || seenReminderIds.has(reminder.id)) return false;
            seenReminderIds.add(reminder.id);
            return true;
          });
      } catch (error) {
        console.error("Повреждены напоминания:", error);
        alert("Не удалось прочитать напоминания. Исходные данные не перезаписаны.");
        return false;
      }
    }
    undoStackRef.current = [];
    redoStackRef.current = [];
    presentRef.current = {
      notes: loadedNotes,
      reminders: loadedReminders,
    };
    // Не записываем саму загрузку как пользовательское изменение.
    isRestoringRef.current = true;
    lastPushTimeRef.current = 0;
    historyBurstStartRef.current = 0;
    lastHistoryChangeRef.current = null;
    forceHistoryBoundaryRef.current = false;
    loadedRef.current = true;
    notesRef.current = loadedNotes;
    setNotes(loadedNotes);
    setReminders(loadedReminders);
    return true;
  }

  async function unlock() {
    const pwd = unlockInput;
    const check = localStorage.getItem("encCheck");
    if (check) {
      try {
        const v = await decryptString(check, pwd);
        if (v !== "FARTALES_OK") {
          setUnlockError("Неверный пароль");
          return;
        }
      } catch {
        setUnlockError("Неверный пароль");
        return;
      }
    }
    const ok = await loadNotesWith(pwd);
    if (!ok) {
      setUnlockError("Неверный пароль");
      return;
    }
    setPassword(pwd);
    setUnlockError(null);
    setUnlockInput("");
    setLocked(false);
  }

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      localStorage.removeItem("notesPath");
      try {
        const root = await activeStorageRoot();
        const settingsPath = await join(root, "settings.fartales.json");
        if (await exists(settingsPath)) {
          const saved = JSON.parse(await readTextFile(settingsPath));
          if (["light", "dark", "system"].includes(saved?.theme)) {
            localStorage.setItem("theme", saved.theme);
            setTheme(saved.theme as Theme);
          }
          if (typeof saved?.hintsEnabled === "boolean") setHintsEnabled(saved.hintsEnabled);
          if (Number.isFinite(saved?.sidebarWidth)) setSidebarWidth(Math.min(520, Math.max(170, saved.sidebarWidth)));
          if (Number.isFinite(saved?.splitRatio)) setSplitRatio(Math.min(.75, Math.max(.25, saved.splitRatio)));
          if (saved?.passwordEnabled === true) localStorage.setItem("passwordEnabled", "1");
          if (typeof saved?.encCheck === "string") localStorage.setItem("encCheck", saved.encCheck);
          if (saved?.session && typeof saved.session === "object") {
            localStorage.setItem(SESSION_KEY, JSON.stringify(saved.session));
            const session = readSessionState();
            setOpenTabs(session.openTabs);
            setActiveId(session.activeId);
            setSecondaryId(session.secondaryId);
            setView(session.view);
          }
        }
      } catch (error) {
        console.warn("Не удалось восстановить настройки из файла:", error);
      }
      if (cancelled) return;
      const savedTheme = localStorage.getItem("theme");
      if (["light", "dark", "system"].includes(savedTheme ?? "")) setTheme(savedTheme as Theme);
      if (hasPasswordFlag()) {
        setPasswordEnabled(true);
        setLocked(true);
        return;
      }
      await loadNotesWith(null);
    })();
    return () => { cancelled = true; };
  }, []);

  // сохранение заметок (с задержкой, чтобы не шифровать на каждое нажатие клавиши)
  useEffect(() => {
    if (!loadedRef.current) return;
    const version = ++notesSaveVersionRef.current;
    const snapshot = notes;
    const timer = setTimeout(() => {
      notesSaveChainRef.current = notesSaveChainRef.current.then(async () => {
        try {
          const payload = await encryptString(
            JSON.stringify(snapshot, null, 2),
            effectivePassword()
          );
          if (version !== notesSaveVersionRef.current) return;
          const root = await activeStorageRoot();
          await writeTextFile(await join(root, NOTES_STORAGE_FILE), payload);
          localStorage.removeItem("notes");
        } catch (e) {
          console.error("Не удалось сохранить заметки:", e);
        }
      });
    }, 500);
    return () => clearTimeout(timer);
  }, [notes, storagePath, passwordEnabled, password]);

  // сохранение напоминаний календаря
  useEffect(() => {
    if (!loadedRef.current) return;
    const version = ++remindersSaveVersionRef.current;
    const snapshot = reminders;
    const timer = setTimeout(() => {
      remindersSaveChainRef.current = remindersSaveChainRef.current.then(async () => {
        try {
          const payload = await encryptString(
            JSON.stringify(snapshot),
            effectivePassword()
          );
          if (version !== remindersSaveVersionRef.current) return;
          const root = await activeStorageRoot();
          await writeTextFile(await join(root, REMINDERS_STORAGE_FILE), payload);
          localStorage.removeItem("reminders");
        } catch (e) {
          console.error("Не удалось сохранить напоминания:", e);
        }
      });
    }, 500);
    return () => clearTimeout(timer);
  }, [reminders, storagePath, passwordEnabled, password]);

  // снимок текущего состояния (заметки + календарь + вкладки)
  function snapNow(): HistorySnap {
    return {
      notes,
      reminders,
    };
  }

  // Определяет именно непрерывный набор текста. Структурные операции
  // (удаление, перенос, чекбокс, календарь и т. п.) всегда остаются
  // отдельными шагами, даже если сделаны быстро одна за другой.
  function textEditKey(before: HistorySnap, after: HistorySnap): string | null {
    if (before.reminders !== after.reminders) return null;
    if (before.notes.length !== after.notes.length) return null;

    const changed: number[] = [];
    for (let i = 0; i < before.notes.length; i++) {
      if (before.notes[i] !== after.notes[i]) changed.push(i);
    }
    if (changed.length !== 1) return null;

    const oldNote = before.notes[changed[0]];
    const newNote = after.notes[changed[0]];
    if (
      oldNote.id !== newNote.id ||
      oldNote.parentId !== newNote.parentId ||
      oldNote.locked !== newNote.locked
    )
      return null;

    if (oldNote.blocks === newNote.blocks && oldNote.title !== newNote.title)
      return `title:${oldNote.id}`;
    if (oldNote.title !== newNote.title) return null;
    if (oldNote.blocks.length !== newNote.blocks.length) return null;

    const changedBlocks: number[] = [];
    for (let i = 0; i < oldNote.blocks.length; i++) {
      if (oldNote.blocks[i] !== newNote.blocks[i]) changedBlocks.push(i);
    }
    if (changedBlocks.length !== 1) return null;

    const oldBlock = oldNote.blocks[changedBlocks[0]];
    const newBlock = newNote.blocks[changedBlocks[0]];
    if (oldBlock.id !== newBlock.id || oldBlock.type !== newBlock.type) return null;

    if (oldBlock.type === "text" && newBlock.type === "text") {
      const lineGroup =
        oldBlock.lines !== newBlock.lines
          ? [oldBlock.lines, newBlock.lines, "lines"] as const
          : oldBlock.tailLines !== newBlock.tailLines &&
              oldBlock.tailLines &&
              newBlock.tailLines
            ? [oldBlock.tailLines, newBlock.tailLines, "tail"] as const
            : null;
      if (!lineGroup) return null;
      const [oldLines, newLines, part] = lineGroup;
      if (oldLines.length !== newLines.length) return null;
      let textChanged = false;
      for (let i = 0; i < oldLines.length; i++) {
        const a = oldLines[i];
        const b = newLines[i];
        if (
          a.id !== b.id ||
          a.calendarId !== b.calendarId ||
          a.checked !== b.checked ||
          a.bullet !== b.bullet
        )
          return null;
        if (a.text !== b.text) textChanged = true;
      }
      return textChanged ? `text:${oldNote.id}:${oldBlock.id}:${part}` : null;
    }

    if (oldBlock.type === "todo" && newBlock.type === "todo") {
      if (oldBlock.items.length !== newBlock.items.length) return null;
      let textChanged = false;
      for (let i = 0; i < oldBlock.items.length; i++) {
        const a = oldBlock.items[i];
        const b = newBlock.items[i];
        if (
          a.id !== b.id ||
          a.checked !== b.checked ||
          a.calendarId !== b.calendarId
        )
          return null;
        if (a.text !== b.text) textChanged = true;
      }
      return textChanged ? `todo:${oldNote.id}:${oldBlock.id}` : null;
    }

    return null;
  }

  // Запись истории: обычный набор объединяется в короткие серии, а пауза,
  // переход в другое поле или структурная операция начинает новый шаг.
  useLayoutEffect(() => {
    if (!loadedRef.current) return;
    if (isRestoringRef.current) {
      isRestoringRef.current = false;
      presentRef.current = snapNow();
      return;
    }
    const now = Date.now();
    const base = presentRef.current;
    if (base) {
      const changeKey = textEditKey(base, snapNow());
      const forcedBoundary = forceHistoryBoundaryRef.current;
      const coalesce =
        !forcedBoundary &&
        changeKey !== null &&
        changeKey === lastHistoryChangeRef.current &&
        now - lastPushTimeRef.current < 1200 &&
        now - historyBurstStartRef.current < 5000 &&
        undoStackRef.current.length > 0;
      if (!coalesce) {
        undoStackRef.current.push(base);
        if (undoStackRef.current.length > 200) undoStackRef.current.shift();
        historyBurstStartRef.current = now;
      }
      redoStackRef.current = [];
      lastPushTimeRef.current = now;
      lastHistoryChangeRef.current = forcedBoundary ? null : changeKey;
    }
    forceHistoryBoundaryRef.current = false;
    presentRef.current = snapNow();
  }, [notes, reminders]);

  // отменить последнее изменение
  function undo() {
    const prev = undoStackRef.current.pop();
    if (!prev) return;
    if (presentRef.current) redoStackRef.current.push(presentRef.current);
    isRestoringRef.current = true;
    presentRef.current = prev;
    setNotes(prev.notes);
    setReminders(prev.reminders);
    setRestoreTick((t) => t + 1);
    lastHistoryChangeRef.current = null;
  }

  // вернуть отменённое изменение
  function redo() {
    const next = redoStackRef.current.pop();
    if (!next) return;
    if (presentRef.current) undoStackRef.current.push(presentRef.current);
    isRestoringRef.current = true;
    presentRef.current = next;
    setNotes(next.notes);
    setReminders(next.reminders);
    setRestoreTick((t) => t + 1);
    lastHistoryChangeRef.current = null;
  }

  // горячие клавиши: Ctrl+Z — отмена, Ctrl+Y / Ctrl+Shift+Z — повтор
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (!(e.ctrlKey || e.metaKey)) return;
      const key = e.key.toLowerCase();
      // e.key зависит от раскладки: на русской клавиатуре физические
      // Ctrl+Z/Ctrl+Y приходят как «я»/«н». e.code остаётся KeyZ/KeyY.
      const isZ = key === "z" || e.code === "KeyZ";
      const isY = key === "y" || e.code === "KeyY";
      if (!isZ && !isY) return;

      const target = e.target instanceof HTMLElement ? e.target : null;
      const appEditor = target?.closest(
        ".text-block, .title-input, .todo-input"
      );
      const nativeEditor = target?.closest(
        'input, textarea, [contenteditable="true"]'
      );
      // В поиске, паролях, настройках и прочих служебных полях оставляем
      // привычную нативную отмену конкретного поля.
      if (nativeEditor && !appEditor) return;

      if (isZ && !e.shiftKey) {
        e.preventDefault();
        undo();
      } else if (isY || (isZ && e.shiftKey)) {
        e.preventDefault();
        redo();
      }
    }
    // Capture-фаза нужна для contentEditable: после Enter WebView иногда
    // успевает передать Ctrl+Z встроенной истории DOM раньше обработчика React.
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  // Вставка/вырезание и удаление выделения должны быть самостоятельными
  // шагами истории во всех полях редактора, а не только в contentEditable.
  useEffect(() => {
    const isEditorTarget = (target: EventTarget | null) =>
      target instanceof HTMLElement &&
      !!target.closest(
        ".text-block, .title-input, .todo-input, .note-heading, .note-text"
      );
    const onClipboardEdit = (event: Event) => {
      if (isEditorTarget(event.target)) markHistoryBoundary();
    };
    const onDeleteSelection = (event: KeyboardEvent) => {
      if (
        (event.key !== "Backspace" && event.key !== "Delete") ||
        !isEditorTarget(event.target)
      )
        return;
      const target = event.target;
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
        if (
          target.selectionStart !== null &&
          target.selectionEnd !== null &&
          target.selectionStart !== target.selectionEnd
        )
          markHistoryBoundary();
      } else if (!window.getSelection()?.isCollapsed) {
        markHistoryBoundary();
      }
    };
    document.addEventListener("paste", onClipboardEdit, true);
    document.addEventListener("cut", onClipboardEdit, true);
    document.addEventListener("drop", onClipboardEdit, true);
    document.addEventListener("keydown", onDeleteSelection, true);
    return () => {
      document.removeEventListener("paste", onClipboardEdit, true);
      document.removeEventListener("cut", onClipboardEdit, true);
      document.removeEventListener("drop", onClipboardEdit, true);
      document.removeEventListener("keydown", onDeleteSelection, true);
    };
  }, []);

  // если абзац/пункт удалили из заметок — убираем напоминание из календаря
  useEffect(() => {
    if (!loadedRef.current) return;
    setReminders((prev) => {
      const alive = new Set<string>();
      for (const n of notes)
        for (const b of n.blocks) {
          if (b.type === "text") {
            for (const l of b.lines) if (l.calendarId) alive.add(l.calendarId);
            if (b.todos)
              for (const it of b.todos)
                if (it.calendarId) alive.add(it.calendarId);
          } else if (b.type === "todo") {
            for (const it of b.items)
              if (it.calendarId) alive.add(it.calendarId);
          }
        }
      const next = prev.filter((r) => alive.has(r.id));
      return next.length === prev.length ? prev : next;
    });
  }, [notes]);

  // если заметку удалили — убираем ссылки на неё из текста других заметок
  useEffect(() => {
    if (!loadedRef.current) return;
    const existing = new Set(notes.map((n) => n.id));
    let anyChange = false;
    const next = notes.map((n) => {
      let noteChanged = false;
      const blocks = n.blocks.map((b) => {
        if (b.type !== "text") return b;
        let blockChanged = false;
        const lines = b.lines.map((l) => {
          if (l.text.indexOf(LINK_OPEN) === -1) return l;
          const cleaned = l.text.replace(LINK_TOKEN_RE, (mm, id) =>
            existing.has(id) ? mm : ""
          );
          if (cleaned === l.text) return l;
          blockChanged = true;
          return { ...l, text: cleaned };
        });
        if (!blockChanged) return b;
        noteChanged = true;
        return { ...b, lines };
      });
      if (!noteChanged) return n;
      anyChange = true;
      return { ...n, blocks };
    });
    if (anyChange) setNotes(next);
  }, [notes]);

  useEffect(() => {
    localStorage.setItem("sidebarWidth", String(sidebarWidth));
  }, [sidebarWidth]);

  // ─── восстановление и сохранение состояния сеанса ───
  useEffect(() => {
    writeSessionState({ openTabs, activeId, secondaryId, view });
  }, [openTabs, activeId, secondaryId, view]);

  // Заметки расшифровываются после запуска (и после разблокировки), поэтому
  // вкладки прошлого сеанса проверяем только когда данные уже доступны.
  useEffect(() => {
    if (locked || sessionTabsCheckedRef.current || notes.length === 0) return;
    sessionTabsCheckedRef.current = true;
    const existing = new Set(notes.map((item) => item.id));
    setOpenTabs((prev) => {
      const kept = prev.filter((id) => existing.has(id));
      return kept.length === prev.length ? prev : kept;
    });
    setActiveId((prev) => (prev && existing.has(prev) ? prev : null));
    setSecondaryId((prev) => (prev && existing.has(prev) ? prev : null));
  }, [locked, notes]);

  // Размер окна и развёрнутое состояние восстанавливаются один раз при запуске.
  useEffect(() => {
    const saved = INITIAL_SESSION.window;
    if (!saved) return;
    let cancelled = false;
    (async () => {
      try {
        const appWindow = getCurrentWindow();
        if (saved.maximized) {
          await appWindow.maximize();
          return;
        }
        if (cancelled) return;
        await appWindow.setSize(new LogicalSize(saved.width, saved.height));
      } catch {
        // недоступный менеджер окон не должен мешать запуску
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // У frameless-окна развёрнутая Windows-рамка выходит за рабочую область.
  // Класс компенсирует невидимую resize-рамку, чтобы кнопки title-bar всегда
  // оставались полностью внутри экрана.
  useEffect(() => {
    let disposed = false;
    const syncMaximized = () => {
      void getCurrentWindow()
        .isMaximized()
        .then((maximized) => {
          if (!disposed) setWindowMaximized(maximized);
        })
        .catch(() => {
          if (!disposed) setWindowMaximized(false);
        });
    };
    syncMaximized();
    window.addEventListener("resize", syncMaximized);
    return () => {
      disposed = true;
      window.removeEventListener("resize", syncMaximized);
    };
  }, []);

  // Размер сохраняем при изменении и перед закрытием, чтобы не терять
  // последние границы окна даже при быстром выходе.
  useEffect(() => {
    let timer = 0;
    const persist = async () => {
      let maximized = false;
      try {
        maximized = await getCurrentWindow().isMaximized();
      } catch {
        maximized = false;
      }
      writeSessionState({
        window: {
          width: maximized
            ? INITIAL_SESSION.window?.width ?? window.innerWidth
            : window.innerWidth,
          height: maximized
            ? INITIAL_SESSION.window?.height ?? window.innerHeight
            : window.innerHeight,
          maximized,
        },
      });
    };
    const onResize = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void persist(), 220);
    };
    window.addEventListener("resize", onResize);
    window.addEventListener("beforeunload", () => void persist());
    void persist();
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("resize", onResize);
    };
  }, []);

  useEffect(() => {
    localStorage.setItem("splitRatio", String(splitRatio));
  }, [splitRatio]);

  useEffect(() => {
    localStorage.setItem("hintsEnabled", hintsEnabled ? "1" : "0");
  }, [hintsEnabled]);

  useEffect(() => {
    const onResize = () => setWinW(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // своё контекстное меню вместо стандартного меню браузера
  useEffect(() => {
    function onCtx(e: MouseEvent) {
      e.preventDefault();
      const target = e.target as HTMLElement;
      const row = target.closest<HTMLElement>(".note-row");
      if (row && row.dataset.noteId) {
        setCtxMenu({
          x: e.clientX,
          y: e.clientY,
          type: "note",
          noteId: row.dataset.noteId,
        });
        return;
      }
      if (target.closest("textarea, input")) {
        setCtxMenu({ x: e.clientX, y: e.clientY, type: "text" });
        return;
      }
      setCtxMenu(null);
    }
    document.addEventListener("contextmenu", onCtx);
    return () => document.removeEventListener("contextmenu", onCtx);
  }, []);

  useEffect(() => {
    const el = tabsRef.current;
    if (!el) return;
    const check = () => setShowTabArrows(el.scrollWidth > el.clientWidth + 1);
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [openTabs]);

  useEffect(() => {
    if (storagePath) localStorage.setItem("storagePath", storagePath);
    else localStorage.removeItem("storagePath");
  }, [storagePath]);

  useEffect(() => {
    let disposed = false;
    void internalStorageRoot()
      .then((path) => {
        if (!disposed) setInternalStoragePath(path);
      })
      .catch((error) => console.error("Не удалось получить внутренний путь:", error));
    return () => {
      disposed = true;
    };
  }, []);

  useEffect(() => {
    let disposed = false;
    void invoke<boolean>("startup_is_enabled")
      .then((enabled) => {
        if (!disposed) setStartupEnabled(enabled);
      })
      .catch(() => {
        if (!disposed) setStartupEnabled(false);
      });
    return () => {
      disposed = true;
    };
  }, [settingsOpen]);

  async function toggleStartup() {
    if (startupBusy) return;
    const next = !startupEnabled;
    setStartupBusy(true);
    try {
      await invoke("set_startup_enabled", { enabled: next });
      setStartupEnabled(await invoke<boolean>("startup_is_enabled"));
    } catch (error) {
      console.error("Не удалось изменить автозапуск:", error);
      alert("Не удалось изменить автозапуск.");
    } finally {
      setStartupBusy(false);
    }
  }

  // Резервная копия настроек лежит рядом с заметками. WebView localStorage
  // остаётся быстрым источником, а файл переживает переустановку оболочки.
  useEffect(() => {
    if (!loadedRef.current) return;
    const timer = window.setTimeout(() => {
      void activeStorageRoot().then(async (root) => {
        await writeTextFile(await join(root, "settings.fartales.json"), JSON.stringify({
          theme, hintsEnabled, sidebarWidth, splitRatio, session: readSessionState(),
          passwordEnabled, encCheck: localStorage.getItem("encCheck")
        }, null, 2));
      }).catch((error) => console.error("Не удалось сохранить настройки:", error));
    }, 250);
    return () => window.clearTimeout(timer);
  }, [theme, hintsEnabled, sidebarWidth, splitRatio, openTabs, activeId, secondaryId, view, storagePath]);

  useEffect(() => {
    localStorage.setItem("theme", theme);
    const resolved =
      theme === "system"
        ? window.matchMedia("(prefers-color-scheme: dark)").matches
          ? "dark"
          : "light"
        : theme;
    document.documentElement.setAttribute("data-theme", resolved);
  }, [theme]);

  // Передаём нативному Win32 wndproc физические координаты HTML-кнопки.
  // В этой зоне WM_NCHITTEST возвращает HTMAXBUTTON, поэтому Windows 11
  // показывает именно встроенный системный Snap Layouts flyout.
  useEffect(() => {
    const sendMaxButtonRect = () => {
      const button = maxBtnRef.current;
      if (!button) return;
      const rect = button.getBoundingClientRect();
      const scale = window.devicePixelRatio || 1;
      invoke("set_max_button_rect", {
        x: Math.round(rect.left * scale),
        y: Math.round(rect.top * scale),
        w: Math.round(rect.width * scale),
        h: Math.round(rect.height * scale),
      }).catch(() => {});
    };

    sendMaxButtonRect();
    const observer = new ResizeObserver(sendMaxButtonRect);
    if (maxBtnRef.current) observer.observe(maxBtnRef.current);
    window.addEventListener("resize", sendMaxButtonRect);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", sendMaxButtonRect);
    };
  }, []);

  // прокручиваем дерево слева к активной заметке
  useEffect(() => {
    if (!activeId) return;
    const el = scrollRef.current?.querySelector(
      `[data-note-id="${activeId}"]`
    ) as HTMLElement | null;
    if (el) el.scrollIntoView({ block: "nearest" });
  }, [activeId, expanded]);

  // прокручиваем панель вкладок сверху к активной вкладке
  useEffect(() => {
    if (!activeId) return;
    const container = tabsRef.current;
    if (!container) return;
    const tab = container.querySelector(
      `.note-tab[data-id="${activeId}"]`
    ) as HTMLElement | null;
    if (!tab) return;
    const cRect = container.getBoundingClientRect();
    const tRect = tab.getBoundingClientRect();
    if (tRect.left < cRect.left) {
      container.scrollBy({ left: tRect.left - cRect.left - 8, behavior: "smooth" });
    } else if (tRect.right > cRect.right) {
      container.scrollBy({ left: tRect.right - cRect.right + 8, behavior: "smooth" });
    }
  }, [activeId, openTabs]);

  const activeNote = notes.find((n) => n.id === activeId) ?? null;
  const secondaryNote = notes.find((n) => n.id === secondaryId) ?? null;

  const childrenMap = useMemo(() => {
    const map: Record<string, Note[]> = {};
    for (const n of notes) {
      const key = n.parentId ?? "root";
      (map[key] ??= []).push(n);
    }
    return map;
  }, [notes]);

  // карта id -> актуальное название заметки (для живых ссылок)
  const noteTitleById = useMemo(() => {
    const m = new Map<string, string>();
    for (const n of notes) m.set(n.id, n.title);
    return m;
  }, [notes]);

  // напоминания для календаря с актуальным состоянием «выполнено»
  const calReminders = useMemo<CalReminder[]>(() => {
    return reminders.map((r) => {
      const kind = r.kind ?? "text";
      const recurring = isRecurringReminder(r);
      let done = recurring
        ? allDueRecurringOccurrencesCompleted(r)
        : !!r.done;
      let text = r.text;
      const note = notes.find((n) => n.id === r.noteId);
      if (kind === "todo") {
        let found: TodoItem | undefined;
        for (const b of note?.blocks ?? []) {
          if (b.type === "todo") {
            const it = b.items.find((i) => i.calendarId === r.id);
            if (it) found = it;
          } else if (b.type === "text" && b.todos) {
            const it = b.todos.find((i) => i.calendarId === r.id);
            if (it) found = it;
          }
        }
        if (found) {
          if (!recurring) done = found.checked;
          text = found.text;
        }
      } else {
        let foundLine: TextLine | undefined;
        for (const b of note?.blocks ?? []) {
          if (b.type === "text") {
            const l = b.lines.find((x) => x.calendarId === r.id);
            if (l) foundLine = l;
          }
        }
        if (foundLine) {
          text = foundLine.text;
          // строка-чекбокс: «выполнено» берём из самой галочки
          if (!recurring && foundLine.checked !== undefined)
            done = foundLine.checked;
        }
      }
      return {
        id: r.id,
        noteId: r.noteId,
        text: stripInitialLogicalTabs(text),
        year: r.year,
        month: r.month,
        day: r.day,
        hour: r.hour ?? null,
        minute: r.minute ?? null,
        createdAt: r.createdAt,
        manualOrder: r.manualOrder,
        repeatDays: r.repeatDays,
        completedOccurrences: r.completedOccurrences,
        kind,
        done,
      };
    });
  }, [reminders, notes, todayKey]);

  // ---- вкладки ----
  function scrollTabs(dir: -1 | 1) {
    tabsRef.current?.scrollBy({ left: dir * 220, behavior: "smooth" });
  }

  // ---- свои уведомления по времени напоминаний ----
  const [alerts, setAlerts] = useState<CalReminder[]>([]);
  const [notificationReadyTick, setNotificationReadyTick] = useState(0);
  const firedAlertsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    const check = () => {
      const nowMs = Date.now();
      const due: CalReminder[] = [];
      for (const baseReminder of calReminders) {
        const occurrence = latestDueOccurrence(baseReminder, nowMs);
        if (!occurrence || occurrence.done) continue;
        const at = reminderTimestamp(occurrence);
        if (at === null) continue;
        const key = `${baseReminder.id}:${at}`;
        if (firedAlertsRef.current.has(key)) continue;
        // совсем старые напоминания не всплывают при запуске
        if (nowMs - at > 24 * 60 * 60 * 1000) {
          firedAlertsRef.current.add(key);
          continue;
        }
        firedAlertsRef.current.add(key);
        due.push(occurrence);
      }
      if (!due.length) return;
      setAlerts((prev) => [
        ...prev.filter((item) => !due.some((d) => d.id === item.id)),
        ...due,
      ]);
    };
    check();
    const timer = window.setInterval(check, 20000);
    return () => window.clearInterval(timer);
  }, [calReminders]);

  function dismissAlert(id: string) {
    setAlerts((prev) => prev.filter((item) => item.id !== id));
  }

  // Передаём уведомления в отдельное прозрачное окно вне границ приложения.
  // Rust размещает его слева снизу на мониторе главного окна (в том числе
  // когда главное окно уже скрыто в трей).
  useEffect(() => {
    const payload: NotificationPayload[] = alerts.map((r) => ({
      id: r.id,
      noteId: r.noteId,
      text: r.text || "Напоминание",
      noteTitle: noteTitleById.get(r.noteId) || "Без названия",
      date: fmtChipDate(r.month, r.day),
      time: fmtReminderTime(r.hour, r.minute) ?? "Сейчас",
    }));
    const syncWindow = async () => {
      await emit("notification:update", payload);
      if (payload.length === 0) {
        await invoke("hide_notification_window");
        return;
      }
      const height = Math.min(560, Math.max(150, payload.length * 152 + 18));
      await invoke("show_notification_window", { height });
    };
    void syncWindow().catch(() => {});
  }, [alerts, noteTitleById, notificationReadyTick]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listen("notification:ready", () => {
      if (!disposed) setNotificationReadyTick((value) => value + 1);
    }).then((stop) => {
      if (disposed) stop();
      else unlisten = stop;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listen<NotificationAction>("notification:action", (event) => {
      const { action, id } = event.payload;
      if (action === "dismiss") {
        dismissAlert(id);
        return;
      }
      const reminder = reminders.find((item) => item.id === id);
      if (action === "open") {
        dismissAlert(id);
        if (reminder) {
          openNote(reminder.noteId);
          void invoke("show_main_window");
        }
        return;
      }
      if (action === "done") {
        const alert = alerts.find((item) => item.id === id);
        toggleReminderDone(
          id,
          alert?.year,
          alert?.month,
          alert?.day
        );
        dismissAlert(id);
      }
    }).then((stop) => {
      if (disposed) stop();
      else unlisten = stop;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [reminders, notes, alerts]);

  function swapTabs(a: string, b: string) {
    setOpenTabs((prev) => {
      const next = [...prev];
      const ia = next.indexOf(a);
      const ib = next.indexOf(b);
      if (ia < 0 || ib < 0) return prev;
      [next[ia], next[ib]] = [next[ib], next[ia]];
      return next;
    });
  }

  function onTabMouseDown(e: React.MouseEvent, id: string) {
    if ((e.target as HTMLElement).closest("button")) return;
    e.preventDefault();
    const container = tabsRef.current;
    if (!container) return;

    const els = Array.from(
      container.querySelectorAll<HTMLElement>(".note-tab")
    );
    dragRectsRef.current = els.map((el) => {
      const r = el.getBoundingClientRect();
      return {
        id: el.dataset.id || "",
        left: r.left,
        right: r.right,
        center: r.left + r.width / 2,
      };
    });

    const startX = e.clientX;
    let started = false;

    function move(ev: MouseEvent) {
      const dx = ev.clientX - startX;
      if (!started && Math.abs(dx) > 4) {
        started = true;
        document.body.style.userSelect = "none";
        setTabAnim(false);
        setDragId(id);
      }
      if (started) setTabFx({ [id]: dx });
    }

    function up(ev: MouseEvent) {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      document.body.style.userSelect = "";
      if (!started) return;

      window.getSelection()?.removeAllRanges();
      draggedRef.current = true;
      const rects = dragRectsRef.current;
      const me = rects.find((r) => r.id === id);
      const target = rects.find(
        (r) => r.id !== id && ev.clientX >= r.left && ev.clientX <= r.right
      );

      setTabAnim(true);
      if (target && me) {
        setTabFx({
          [id]: target.center - me.center,
          [target.id]: me.center - target.center,
        });
        window.setTimeout(() => {
          swapTabs(id, target.id);
          setDragId(null);
          setTabFx({});
          setTabAnim(false);
        }, 200);
      } else {
        setTabFx({ [id]: 0 });
        window.setTimeout(() => {
          setDragId(null);
          setTabFx({});
          setTabAnim(false);
        }, 200);
      }
    }

    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  }

  function openNote(id: string) {
    setOpenTabs((prev) => (prev.includes(id) ? prev : [...prev, id]));
    setActiveId(id);
    setView("editor");
    // раскрываем всех родителей, чтобы заметка была видна в дереве слева
    setExpanded((prev) => {
      const next = { ...prev };
      const guard = new Set<string>();
      let cur = notes.find((n) => n.id === id)?.parentId ?? null;
      while (cur && !guard.has(cur)) {
        guard.add(cur);
        next[cur] = true;
        cur = notes.find((n) => n.id === cur)?.parentId ?? null;
      }
      return next;
    });
    if (window.innerWidth < 720) setSidebarOpen(false);
  }

  function openInSplit(id: string) {
    setOpenTabs((prev) => (prev.includes(id) ? prev : [...prev, id]));
    setSecondaryId(id);
    setView("editor");
  }

  function closeSplit() {
    setSecondaryId(null);
  }

  function closeTab(id: string, e?: React.MouseEvent) {
    e?.stopPropagation();
    const idx = openTabs.indexOf(id);
    const next = openTabs.filter((t) => t !== id);
    setOpenTabs(next);
    if (secondaryId === id) setSecondaryId(null);
    if (activeId === id) setActiveId(next[idx] ?? next[idx - 1] ?? null);
  }

  function createNote(parentId: string | null) {
    const note: Note = {
      id: crypto.randomUUID(),
      title: "Новая заметка",
      parentId,
      blocks: [{ id: crypto.randomUUID(), type: "text", lines: [{ id: crypto.randomUUID(), text: "" }] }],
    };
    setNotes((prev) => [...prev, note]);
    setOpenTabs((prev) => [...prev, note.id]);
    setActiveId(note.id);
    setView("editor");
    if (parentId) setExpanded((e) => ({ ...e, [parentId]: true }));
  }

  function collectDescendants(id: string): string[] {
    const kids = childrenMap[id] ?? [];
    return kids.flatMap((k) => [k.id, ...collectDescendants(k.id)]);
  }

  function moveNote(
    dragId: string,
    targetId: string,
    pos: "before" | "after" | "inside"
  ) {
    if (dragId === targetId) return;
    // нельзя перенести заметку в саму себя или в своего потомка
    if (collectDescendants(dragId).includes(targetId)) return;
    setNotes((prev) => {
      const dragNote = prev.find((n) => n.id === dragId);
      const target = prev.find((n) => n.id === targetId);
      if (!dragNote || !target) return prev;
      const newParentId = pos === "inside" ? targetId : target.parentId;
      const without = prev.filter((n) => n.id !== dragId);
      const moved = { ...dragNote, parentId: newParentId };
      const tIdx = without.findIndex((n) => n.id === targetId);
      const insertAt = pos === "before" ? tIdx : tIdx + 1;
      without.splice(insertAt, 0, moved);
      return without;
    });
    if (pos === "inside") setExpanded((e) => ({ ...e, [targetId]: true }));
  }

  function deleteNote(id: string) {
    const target = notes.find((n) => n.id === id);
    if (target?.locked) return;
    const toRemove = new Set([id, ...collectDescendants(id)]);
    markHistoryBoundary();
    scheduleAttachmentDeletion(
      managedAttachmentPaths(notes.filter((n) => toRemove.has(n.id)))
    );
    const remaining = openTabs.filter((t) => !toRemove.has(t));
    setNotes((prev) => prev.filter((n) => !toRemove.has(n.id)));
    setReminders((prev) => prev.filter((r) => !toRemove.has(r.noteId)));
    setOpenTabs(remaining);
    if (secondaryId && toRemove.has(secondaryId)) setSecondaryId(null);
    if (activeId && toRemove.has(activeId)) setActiveId(remaining[0] ?? null);
  }

  function toggleReminderDone(
    id: string,
    occurrenceYear?: number,
    occurrenceMonth?: number,
    occurrenceDay?: number
  ) {
    const r = reminders.find((x) => x.id === id);
    if (!r) return;

    if (isRecurringReminder(r)) {
      let year = occurrenceYear;
      let month = occurrenceMonth;
      let day = occurrenceDay;
      if (
        !Number.isInteger(year) ||
        !Number.isInteger(month) ||
        !Number.isInteger(day)
      ) {
        const calendarReminder = calReminders.find((item) => item.id === id);
        const due = calendarReminder
          ? latestDueOccurrence(calendarReminder, Date.now())
          : null;
        year = due?.year ?? r.year;
        month = due?.month ?? r.month;
        day = due?.day ?? r.day;
      }
      const occurrenceKey = occurrenceDateKey(
        year as number,
        month as number,
        day as number
      );
      markHistoryBoundary();
      setReminders((prev) =>
        prev.map((item) => {
          if (item.id !== id) return item;
          const completed = new Set(item.completedOccurrences ?? []);
          if (completed.has(occurrenceKey)) completed.delete(occurrenceKey);
          else completed.add(occurrenceKey);
          const completedOccurrences = [...completed].sort();
          const updated: Reminder = {
            ...item,
            completedOccurrences:
              completedOccurrences.length > 0
                ? completedOccurrences
                : undefined,
          };
          return {
            ...updated,
            done: allDueRecurringOccurrencesCompleted(updated),
          };
        })
      );
      return;
    }

    if ((r.kind ?? "text") === "todo") {
      if (r.blockId && r.itemId) toggleTodo(r.noteId, r.blockId, r.itemId);
      return;
    }
    // ищем строку с этой меткой среди заметок
    let checkLine: TextLine | undefined;
    const note = notes.find((n) => n.id === r.noteId);
    for (const b of note?.blocks ?? []) {
      if (b.type === "text") {
        const l = b.lines.find((x) => x.calendarId === id);
        if (l) checkLine = l;
      }
    }
    if (checkLine && checkLine.checked !== undefined) {
      // У строки один общий статус для чекбокса, календаря и текста.
      const nextDone = !checkLine.checked;
      setNotes((prev) =>
        prev.map((n) =>
          n.id !== r.noteId
            ? n
            : {
                ...n,
                blocks: n.blocks.map((b) =>
                  b.type === "text"
                    ? {
                        ...b,
                        lines: b.lines.map((l) =>
                          l.calendarId === id
                            ? { ...l, checked: nextDone }
                            : l
                        ),
                      }
                    : b
                ),
              }
        )
      );
      setReminders((prev) =>
        prev.map((item) =>
          item.id === id ? { ...item, done: nextDone } : item
        )
      );
    } else {
      setReminders((prev) =>
        prev.map((x) => (x.id === id ? { ...x, done: !x.done } : x))
      );
    }
  }

  function removeReminder(id: string) {
    setReminders((prev) => prev.filter((r) => r.id !== id));
    // снимаем пометку со строки/чекбокса
    setNotes((prev) =>
      prev.map((n) => ({
        ...n,
        blocks: n.blocks.map((b) => {
          if (b.type === "text") {
            const kept: TextLine[] = [];
            for (const l of b.lines) {
              if (l.calendarId === id) {
                // строка-чекбокс с этой меткой удаляется целиком,
                // обычная строка лишь теряет метку календаря
                if (l.checked !== undefined) continue;
                kept.push({ ...l, calendarId: undefined });
              } else {
                kept.push(l);
              }
            }
            return {
              ...b,
              lines: kept.length
                ? kept
                : [{ id: crypto.randomUUID(), text: "" }],
            };
          }
          if (b.type === "todo")
            return {
              ...b,
              items: b.items.map((it) =>
                it.calendarId === id ? { ...it, calendarId: undefined } : it
              ),
            };
          return b;
        }),
      }))
    );
  }

  function placeReminder(
    reminderId: string,
    year: number,
    month: number,
    day: number,
    targetId: string | null,
    position: "before" | "after"
  ) {
    markHistoryBoundary();
    setReminders((prev) => {
      const sourceIndex = prev.findIndex((item) => item.id === reminderId);
      if (sourceIndex < 0 || targetId === reminderId) return prev;
      const source = prev[sourceIndex];
      const sameDate =
        source.year === year && source.month === month && source.day === day;
      if (sameDate && targetId === null) return prev;

      const withoutSource = prev.filter((item) => item.id !== reminderId);
      const destination = orderCalendarDayItems(
        withoutSource.filter(
          (item) =>
            item.year === year && item.month === month && item.day === day
        )
      );
      const destinationWasManual = destination.some((item) =>
        Number.isFinite(item.manualOrder)
      );
      const moved: Reminder = {
        ...source,
        year,
        month,
        day,
        completedOccurrences: sameDate
          ? source.completedOccurrences
          : undefined,
        done: sameDate ? source.done : false,
        manualOrder: sameDate ? source.manualOrder : undefined,
      };
      let destinationInsert = destination.length;
      if (targetId) {
        const targetIndex = destination.findIndex((item) => item.id === targetId);
        if (targetIndex >= 0)
          destinationInsert =
            targetIndex + (position === "after" ? 1 : 0);
      }
      const orderedDestination = [...destination];
      orderedDestination.splice(destinationInsert, 0, moved);
      const makeManual = targetId !== null || destinationWasManual;
      const finalizedDestination = makeManual
        ? orderedDestination.map((item, index) => ({
            ...item,
            manualOrder: index,
          }))
        : orderedDestination.map((item) => ({
            ...item,
            manualOrder: undefined,
          }));

      const affectedIds = new Set([
        reminderId,
        ...destination.map((item) => item.id),
      ]);
      const firstAffected = prev.findIndex((item) => affectedIds.has(item.id));
      const next = prev.filter((item) => !affectedIds.has(item.id));
      const insertAt = prev
        .slice(0, Math.max(0, firstAffected))
        .filter((item) => !affectedIds.has(item.id)).length;
      next.splice(insertAt, 0, ...finalizedDestination);
      return next;
    });
  }

  function toggleExpand(id: string) {
    setExpanded((e) => ({ ...e, [id]: !e[id] }));
  }

  // ---- контекстное меню ----
  function ctxCopy() {
    document.execCommand("copy");
    setCtxMenu(null);
  }
  function ctxCut() {
    document.execCommand("cut");
    setCtxMenu(null);
  }
  async function ctxPaste() {
    try {
      const text = await navigator.clipboard.readText();
      document.execCommand("insertText", false, text);
    } catch (e) {
      console.error("Не удалось вставить из буфера:", e);
    }
    setCtxMenu(null);
  }
  function startRename(noteId: string) {
    const n = notes.find((x) => x.id === noteId);
    setRenameValue(n?.title ?? "");
    setRenamingId(noteId);
    setCtxMenu(null);
  }
  function commitRename() {
    if (renamingId) updateTitle(renamingId, renameValue);
    setRenamingId(null);
  }
  function askDeleteNote(noteId: string) {
    setConfirmDeleteId(noteId);
    setCtxMenu(null);
  }

  // ---- сайдбар ----
  function onSidebarMouseDown(e: React.MouseEvent) {
    const el = scrollRef.current;
    if (!el) return;
    // не запускаем «протяжку» прокрутки, если тянут заметку (drag&drop):
    // нативное перетаскивание не присылает mouseup, и обработчик
    // оставался висеть — панель бесконечно скроллилась за курсором
    if ((e.target as HTMLElement).closest(".note-row")) return;
    const startY = e.clientY;
    const startScroll = el.scrollTop;
    el.classList.add("grabbing");
    function cleanup() {
      el!.classList.remove("grabbing");
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      window.removeEventListener("dragstart", cancel);
    }
    function move(ev: MouseEvent) {
      el!.scrollTop = startScroll - (ev.clientY - startY);
    }
    function up() {
      cleanup();
    }
    function cancel() {
      cleanup();
    }
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
    window.addEventListener("dragstart", cancel);
  }

  function onResizeDown(e: React.MouseEvent) {
    e.preventDefault();
    const startX = e.clientX;
    const startW = sidebarWidth;
    function move(ev: MouseEvent) {
      const w = Math.min(520, Math.max(170, startW + (ev.clientX - startX)));
      setSidebarWidth(w);
    }
    function up() {
      document.body.style.cursor = "";
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    }
    document.body.style.cursor = "col-resize";
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  }

  // ---- ресайз сплита ----
  function onSplitResizeDown(e: React.MouseEvent) {
    e.preventDefault();
    const el = panesRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    function move(ev: MouseEvent) {
      const r = (ev.clientX - rect.left) / rect.width;
      setSplitRatio(Math.min(0.75, Math.max(0.25, r)));
    }
    function up() {
      document.body.style.cursor = "";
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    }
    document.body.style.cursor = "col-resize";
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  }

  // ---- рабочее хранилище заметок и вложений ----
  async function chooseStorageLocation() {
    const selected = await open({ directory: true, multiple: false });
    if (typeof selected !== "string") return;
    const previousStoragePath = localStorage.getItem("storagePath");
    const copiedPaths: string[] = [];
    try {
      await invoke("allow_storage_path", { path: selected });
      await mkdir(selected, { recursive: true });
      const attachmentsDir = await join(selected, "attachments");
      await mkdir(attachmentsDir, { recursive: true });

      const portable = structuredClone(notes) as Note[];
      const bySource = new Map<string, string>();
      const oldManagedPaths = new Set<string>();
      for (const note of portable) {
        for (const block of note.blocks) {
          if (block.type !== "canvas") continue;
          for (const item of block.items) {
            if (item.kind === "note" || !item.path || !item.managed) continue;
            const source = item.path;
            if (
              source.startsWith(attachmentsDir + "/") ||
              source.startsWith(attachmentsDir + "\\")
            )
              continue;
            oldManagedPaths.add(source);
            let destination = bySource.get(source);
            if (!destination) {
              const extension = await extname(item.name ?? source);
              destination = await join(
                attachmentsDir,
                crypto.randomUUID() + (extension ? `.${extension}` : "")
              );
              await copyFile(source, destination);
              copiedPaths.push(destination);
              bySource.set(source, destination);
            }
            item.path = destination;
          }
        }
      }

      const key = effectivePassword();
      await writeTextFile(
        await join(selected, NOTES_STORAGE_FILE),
        await encryptString(JSON.stringify(portable, null, 2), key)
      );
      await writeTextFile(
        await join(selected, REMINDERS_STORAGE_FILE),
        await encryptString(JSON.stringify(reminders), key)
      );

      localStorage.setItem("storagePath", selected);
      localStorage.removeItem("notes");
      localStorage.removeItem("reminders");
      setStoragePath(selected);
      notesRef.current = portable;
      presentRef.current = { notes: portable, reminders };
      undoStackRef.current = [];
      redoStackRef.current = [];
      isRestoringRef.current = true;
      setNotes(portable);
      await Promise.allSettled(
        [...oldManagedPaths].map((path) => remove(path))
      );
      if (previousStoragePath && previousStoragePath !== selected) {
        await invoke("allow_storage_path", { path: previousStoragePath });
        await Promise.allSettled([
          remove(await join(previousStoragePath, NOTES_STORAGE_FILE)),
          remove(await join(previousStoragePath, REMINDERS_STORAGE_FILE)),
        ]);
      }
      alert("Рабочее хранилище перенесено в выбранную папку.");
    } catch (error) {
      await Promise.allSettled(copiedPaths.map((path) => remove(path)));
      console.error("Не удалось сменить хранилище:", error);
      alert("Не удалось перенести заметки и файлы в выбранную папку.");
    }
  }

  async function exportEncryptedBundle(selectedNoteIds: ReadonlySet<string>) {
    if (!passwordEnabled || !password) {
      alert("Перед экспортом с файлами включите пароль. Архив без пользовательского пароля небезопасен.");
      return;
    }
    if (selectedNoteIds.size === 0) {
      alert("Выберите хотя бы одну заметку для экспорта.");
      return;
    }
    const path = await save({
      defaultPath: "Fartales-backup.fartales",
      filters: [{ name: "Архив Fartales", extensions: ["fartales"] }],
    });
    if (!path) return;
    try {
      const key = effectivePassword();
      const portable = (structuredClone(notes) as Note[])
        .filter((note) => selectedNoteIds.has(note.id))
        .map((note) => ({
          ...note,
          parentId:
            note.parentId && selectedNoteIds.has(note.parentId)
              ? note.parentId
              : null,
        }));
      const portableReminders = reminders.filter((reminder) =>
        selectedNoteIds.has(reminder.noteId)
      );
      const attachments: Array<{
        id: string;
        name: string;
        payload: string;
      }> = [];
      const byPath = new Map<string, string>();
      let totalAttachmentBytes = 0;

      for (const note of portable) {
        for (const block of note.blocks) {
          if (block.type !== "canvas") continue;
          for (const item of block.items) {
            if (item.kind === "note" || !item.path) continue;
            const sourcePath = item.path;
            let id = byPath.get(sourcePath);
            if (!id) {
              if (attachments.length >= MAX_BUNDLE_ATTACHMENTS)
                throw new Error("Слишком много вложений для одного архива");
              id = crypto.randomUUID();
              byPath.set(sourcePath, id);
              const info = await stat(sourcePath);
              if (info.size > MAX_ATTACHMENT_BYTES)
                throw new Error(
                  `Вложение «${item.name ?? sourcePath}» больше 128 МБ`
                );
              totalAttachmentBytes += info.size;
              if (totalAttachmentBytes > MAX_TOTAL_ATTACHMENT_BYTES)
                throw new Error("Общий размер вложений архива больше 256 МБ");
              const bytes = await readFile(sourcePath);
              attachments.push({
                id,
                name: item.name ?? (await basename(sourcePath)),
                payload: await encryptString(bufToB64(bytes.buffer), key),
              });
            }
            item.path = `bundle://${id}`;
            item.managed = true;
          }
        }
      }

      const bundle = {
        format: "FARTALES-BUNDLE-v1",
        createdAt: new Date().toISOString(),
        notes: await encryptString(JSON.stringify(portable), key),
        reminders: await encryptString(JSON.stringify(portableReminders), key),
        attachments,
      };
      await writeTextFile(path, JSON.stringify(bundle));
      alert(`Экспорт завершён. Вложений: ${attachments.length}.`);
    } catch (error) {
      console.error("Не удалось экспортировать архив:", error);
      alert("Не удалось создать зашифрованный архив Fartales.");
    }
  }

  async function applyImported(text: string): Promise<boolean> {
    let parsed: any;
    try {
      parsed = JSON.parse(text);
    } catch {
      alert("Не удалось прочитать файл.");
      return false;
    }
    if (!Array.isArray(parsed) || parsed.length > MAX_IMPORTED_NOTES) {
      alert("Этот файл не похож на заметки.");
      return false;
    }
    const existingIds = new Set(notesRef.current.map((n) => n.id));
    const seen = new Set<string>();
    const imported = (await manageLinkedAttachments(parsed.map(migrateNote))).filter(
      (note) => {
        if (!note.id || seen.has(note.id) || existingIds.has(note.id)) return false;
        seen.add(note.id);
        return true;
      }
    );
    if (!imported.length) {
      alert("В архиве нет новых заметок для импорта.");
      return false;
    }
    markHistoryBoundary();
    setNotes((prev) => {
      return sanitizeNoteHierarchy([...prev, ...imported]);
    });
    return true;
  }

  async function importEncryptedBundle(
    raw: string,
    pwd: string,
    selectedSourceIds?: ReadonlySet<string>
  ): Promise<void> {
    const bundle = JSON.parse(raw);
    if (bundle?.format !== "FARTALES-BUNDLE-v1")
      throw new Error("Неверный формат архива");

    let importedRaw = JSON.parse(await decryptString(bundle.notes, pwd));
    if (!Array.isArray(importedRaw) || importedRaw.length > MAX_IMPORTED_NOTES)
      throw new Error("Повреждены заметки или превышен лимит");
    if (selectedSourceIds)
      importedRaw = importedRaw.filter(
        (note: any) =>
          typeof note?.id === "string" && selectedSourceIds.has(note.id)
      );
    let importedReminders: any[] = [];
    if (bundle.reminders) {
      const decodedReminders = JSON.parse(
        await decryptString(bundle.reminders, pwd)
      );
      if (!Array.isArray(decodedReminders))
        throw new Error("Повреждён список напоминаний");
      importedReminders = decodedReminders.slice(0, MAX_IMPORTED_NOTES * 10);
    }

    // Архив часто импортируют обратно в ту же установку для проверки или
    // восстановления. В таком случае id заметок уже заняты. Раньше они все
    // отбрасывались, после чего окно ошибочно сообщало о неверном пароле.
    // Создаём независимые id и со��раняем иерархию, ссылки и календарные метки.
    const existingIds = new Set(notesRef.current.map((note) => note.id));
    const reservedNoteIds = new Set(existingIds);
    const sourceNoteIds = new Set<string>();
    const noteIdMap = new Map<string, string>();
    importedRaw = importedRaw.filter((note: any) => {
      if (typeof note?.id !== "string" || sourceNoteIds.has(note.id))
        return false;
      sourceNoteIds.add(note.id);
      let nextId = note.id;
      if (reservedNoteIds.has(nextId)) nextId = crypto.randomUUID();
      while (reservedNoteIds.has(nextId)) nextId = crypto.randomUUID();
      reservedNoteIds.add(nextId);
      noteIdMap.set(note.id, nextId);
      return true;
    });
    if (!importedRaw.length) throw new Error("Нет новых заметок для импорта");

    const existingReminderIds = new Set(reminders.map((item) => item.id));
    const reservedReminderIds = new Set(existingReminderIds);
    const reminderIdMap = new Map<string, string>();
    const remappedReminders: any[] = [];
    for (const rawReminder of importedReminders) {
      if (
        typeof rawReminder?.id !== "string" ||
        typeof rawReminder?.noteId !== "string" ||
        !noteIdMap.has(rawReminder.noteId) ||
        reminderIdMap.has(rawReminder.id)
      )
        continue;
      let nextId = rawReminder.id;
      if (
        reservedReminderIds.has(nextId) ||
        noteIdMap.get(rawReminder.noteId) !== rawReminder.noteId
      )
        nextId = crypto.randomUUID();
      while (reservedReminderIds.has(nextId)) nextId = crypto.randomUUID();
      reservedReminderIds.add(nextId);
      reminderIdMap.set(rawReminder.id, nextId);
      remappedReminders.push({
        ...rawReminder,
        id: nextId,
        noteId: noteIdMap.get(rawReminder.noteId),
      });
    }
    importedReminders = remappedReminders;

    const remapTextLinks = (value: unknown) =>
      typeof value === "string"
        ? value.replace(LINK_TOKEN_RE, (token, linkedId) => {
            const mapped = noteIdMap.get(linkedId);
            return mapped ? makeLinkToken(mapped) : token;
          })
        : value;
    const remapLine = (line: any) => ({
      ...line,
      text: remapTextLinks(line?.text),
      calendarId:
        typeof line?.calendarId === "string"
          ? reminderIdMap.get(line.calendarId) ?? line.calendarId
          : line?.calendarId,
    });
    importedRaw = importedRaw.map((note: any) => ({
      ...note,
      id: noteIdMap.get(note.id),
      parentId:
        typeof note.parentId === "string"
          ? noteIdMap.get(note.parentId) ?? null
          : null,
      blocks: Array.isArray(note.blocks)
        ? note.blocks.map((block: any) => {
            if (block.type === "text")
              return {
                ...block,
                lines: Array.isArray(block.lines)
                  ? block.lines.map(remapLine)
                  : block.lines,
                todos: Array.isArray(block.todos)
                  ? block.todos.map(remapLine)
                  : block.todos,
                tailLines: Array.isArray(block.tailLines)
                  ? block.tailLines.map(remapLine)
                  : block.tailLines,
              };
            if (block.type === "todo")
              return {
                ...block,
                items: Array.isArray(block.items)
                  ? block.items.map(remapLine)
                  : block.items,
              };
            if (block.type === "canvas")
              return {
                ...block,
                items: Array.isArray(block.items)
                  ? block.items.map((item: any) => ({
                      ...item,
                      text: remapTextLinks(item.text),
                      title: remapTextLinks(item.title),
                    }))
                  : block.items,
              };
            return block;
          })
        : note.blocks,
    }));

    const bundleAttachments = Array.isArray(bundle.attachments)
      ? bundle.attachments
      : [];
    if (bundleAttachments.length > MAX_BUNDLE_ATTACHMENTS)
      throw new Error("Слишком много вложений в архиве");
    const neededIds = new Set<string>();
    for (const note of importedRaw)
      for (const block of note.blocks ?? [])
        if (block.type === "canvas")
          for (const item of block.items ?? [])
            if (typeof item.path === "string" && item.path.startsWith("bundle://"))
              neededIds.add(item.path.slice("bundle://".length));

    const root = await activeStorageRoot();
    const attachmentsDir = await join(root, "attachments");
    await mkdir(attachmentsDir, { recursive: true });
    const restored = new Map<string, StoredAttachment>();
    const archiveAttachmentIds = new Set<string>();
    const writtenPaths: string[] = [];
    try {
      for (const attachment of bundleAttachments) {
        const attachmentId = String(attachment?.id ?? "");
        if (!neededIds.has(attachmentId)) continue;
        if (archiveAttachmentIds.has(attachmentId))
          throw new Error("В архиве повторяется идентификатор вложения");
        archiveAttachmentIds.add(attachmentId);
        if (
          typeof attachment?.payload !== "string" ||
          attachment.payload.length > MAX_ATTACHMENT_BYTES * 2
        )
          throw new Error("Повреждено или слишком велико вложение");
        const extension = await extname(String(attachment.name ?? ""));
        const storedName =
          crypto.randomUUID() + (extension ? `.${extension}` : "");
        const destination = await join(attachmentsDir, storedName);
        const plainB64 = await decryptString(attachment.payload, pwd);
        const bytes = b64ToBytes(plainB64);
        if (bytes.length > MAX_ATTACHMENT_BYTES)
          throw new Error("Вложение больше 128 МБ");
        await writeFile(destination, bytes);
        writtenPaths.push(destination);
        restored.set(`bundle://${attachment.id}`, {
          path: destination,
          name: String(attachment.name ?? "Вложение"),
          managed: true,
        });
      }

      for (const neededId of neededIds)
        if (!restored.has(`bundle://${neededId}`))
          throw new Error("В архиве отсутствует вложение");
    } catch (error) {
      await Promise.allSettled(writtenPaths.map((path) => remove(path)));
      throw error;
    }

    for (const note of importedRaw) {
      for (const block of note.blocks ?? []) {
        if (block.type !== "canvas") continue;
        for (const item of block.items ?? []) {
          const replacement = restored.get(item.path);
          if (replacement) Object.assign(item, replacement);
        }
      }
    }
    const applied = await applyImported(JSON.stringify(importedRaw));
    if (!applied) {
      await Promise.allSettled(writtenPaths.map((path) => remove(path)));
      return;
    }

    if (importedReminders.length > 0)
      setReminders((current) => {
        const ids = new Set(current.map((r) => r.id));
        const noteIds = new Set<string>(
          importedRaw.map((note: any) => String(note.id))
        );
        const added: Reminder[] = [];
        for (const rawReminder of importedReminders) {
          const reminder = sanitizeReminder(rawReminder, noteIds);
          if (!reminder || ids.has(reminder.id)) continue;
          ids.add(reminder.id);
          added.push(reminder);
        }
        return [...current, ...added];
      });
  }

  function transferNotesFrom(rawNotes: any[]): TransferNote[] {
    const seen = new Set<string>();
    const result: TransferNote[] = [];
    for (const note of rawNotes.slice(0, MAX_IMPORTED_NOTES)) {
      if (typeof note?.id !== "string" || seen.has(note.id)) continue;
      seen.add(note.id);
      result.push({
        id: note.id,
        title:
          typeof note.title === "string" && note.title.trim()
            ? note.title.trim()
            : "Без названия",
        parentId: typeof note.parentId === "string" ? note.parentId : null,
      });
    }
    return result;
  }

  function beginExportSelection() {
    if (!passwordEnabled || !password) {
      alert("Перед экспортом с файлами включите пароль.");
      return;
    }
    const preview = notes.map((note) => ({
      id: note.id,
      title: note.title || "Без названия",
      parentId: note.parentId,
    }));
    if (!preview.length) {
      alert("Нет заметок для экспорта.");
      return;
    }
    setTransferDialog({
      mode: "export",
      notes: preview,
      selected: preview.map((note) => note.id),
    });
  }

  async function prepareBundleImport(raw: string, pwd: string) {
    const bundle = JSON.parse(raw);
    if (bundle?.format !== "FARTALES-BUNDLE-v1")
      throw new Error("Неверный формат архива");
    const rawNotes = JSON.parse(await decryptString(bundle.notes, pwd));
    if (!Array.isArray(rawNotes) || rawNotes.length > MAX_IMPORTED_NOTES)
      throw new Error("Повреждены заметки или превышен лимит");
    const preview = transferNotesFrom(rawNotes);
    if (!preview.length) throw new Error("В архиве нет заметок");
    setTransferDialog({
      mode: "import-bundle",
      notes: preview,
      selected: preview.map((note) => note.id),
      raw,
      password: pwd,
    });
  }

  function preparePlainImport(plain: string) {
    const rawNotes = JSON.parse(plain);
    if (!Array.isArray(rawNotes) || rawNotes.length > MAX_IMPORTED_NOTES)
      throw new Error("Этот файл не похож на заметки");
    const preview = transferNotesFrom(rawNotes);
    if (!preview.length) throw new Error("В файле нет заметок");
    setTransferDialog({
      mode: "import-plain",
      notes: preview,
      selected: preview.map((note) => note.id),
      plain,
    });
  }

  async function confirmTransferSelection() {
    const dialog = transferDialog;
    if (!dialog) return;
    const selectedIds = new Set(dialog.selected);
    if (selectedIds.size === 0) {
      alert("Выберите хотя бы одну заметку.");
      return;
    }
    try {
      if (dialog.mode === "export") {
        await exportEncryptedBundle(selectedIds);
      } else if (dialog.mode === "import-bundle") {
        await importEncryptedBundle(
          dialog.raw,
          dialog.password,
          selectedIds
        );
      } else {
        const rawNotes = JSON.parse(dialog.plain);
        const selected = rawNotes.filter(
          (note: any) =>
            typeof note?.id === "string" && selectedIds.has(note.id)
        );
        await applyImported(JSON.stringify(selected));
      }
      setTransferDialog(null);
    } catch (error) {
      console.error("Не удалось выполнить перенос заметок:", error);
      alert(
        error instanceof Error
          ? error.message
          : "Не удалось выполнить импорт или экспорт."
      );
    }
  }

  function toggleTransferNote(id: string) {
    setTransferDialog((current) => {
      if (!current) return current;
      const selected = new Set(current.selected);
      if (selected.has(id)) selected.delete(id);
      else selected.add(id);
      return { ...current, selected: [...selected] };
    });
  }

  function transferNoteDepth(note: TransferNote, all: TransferNote[]) {
    const byId = new Map(all.map((item) => [item.id, item]));
    const seen = new Set<string>();
    let parentId = note.parentId;
    let depth = 0;
    while (parentId && byId.has(parentId) && !seen.has(parentId) && depth < 10) {
      seen.add(parentId);
      depth++;
      parentId = byId.get(parentId)?.parentId ?? null;
    }
    return depth;
  }

  async function importNotes() {
    const selected = await open({
      multiple: false,
      filters: [
        { name: "Заметки Fartales", extensions: ["fartales", "json"] },
      ],
    });
    if (typeof selected !== "string") return;
    try {
      const info = await stat(selected);
      if (info.size > MAX_IMPORT_BYTES) {
        alert("Файл импорта больше 512 МБ.");
        return;
      }
      const raw = await readTextFile(selected);
      try {
        const parsed = JSON.parse(raw);
        if (parsed?.format === "FARTALES-BUNDLE-v1") {
          try {
            await prepareBundleImport(raw, effectivePassword());
          } catch {
            setImportRaw(raw);
            setImportPwd("");
            setImportError(null);
          }
          return;
        }
      } catch {}
      if (isEncrypted(raw)) {
        // файл без пароля зашифрован ключом по умолчанию — пробуем его
        try {
          const text = await decryptString(raw, DEFAULT_KEY);
          preparePlainImport(text);
          return;
        } catch {
          // не подошёл — значит файл защищён паролем, спрашиваем его
        }
        setImportRaw(raw);
        setImportPwd("");
        setImportError(null);
        return;
      }
      preparePlainImport(raw);
    } catch (e) {
      console.error(e);
      alert("Не удалось прочитать файл.");
    }
  }

  async function confirmImport() {
    if (!importRaw) return;
    const filePassword = importPwd.trim();
    try {
      const parsed = JSON.parse(importRaw);
      if (parsed?.format === "FARTALES-BUNDLE-v1") {
        await prepareBundleImport(importRaw, filePassword);
        setImportRaw(null);
        setImportPwd("");
        setImportError(null);
        return;
      }
    } catch (error) {
      if (importRaw.trimStart().startsWith("{")) {
        const message = error instanceof Error ? error.message : "";
        const safeImportError = /^(Нет новых|Поврежд|Слишком|В архиве|Некоррект)/.test(
          message
        );
        setImportError(
          safeImportError
            ? message
            : "Неверный пароль или повреждённый архив"
        );
        return;
      }
    }
    let text: string;
    try {
      text = await decryptString(importRaw, filePassword);
    } catch {
      setImportError("Неверный пароль для этого файла");
      return;
    }
    setImportRaw(null);
    setImportPwd("");
    setImportError(null);
    try {
      preparePlainImport(text);
    } catch (error) {
      alert(error instanceof Error ? error.message : "Не удалось прочитать файл.");
    }
  }

  // ---- защита паролем (шифрование всегда включено) ----
  async function writeWorkingPayloads(
    notesPayload: string,
    remindersPayload: string
  ) {
    if (storagePath) {
      await invoke("allow_storage_path", { path: storagePath });
      await writeTextFile(
        await join(storagePath, NOTES_STORAGE_FILE),
        notesPayload
      );
      await writeTextFile(
        await join(storagePath, REMINDERS_STORAGE_FILE),
        remindersPayload
      );
    } else {
      localStorage.setItem("notes", notesPayload);
      localStorage.setItem("reminders", remindersPayload);
    }
  }

  async function enablePassword() {
    const pwd = newPassword.trim();
    if (pwd.length < 4) {
      alert("Пароль слишком короткий (минимум 4 символа).");
      return;
    }
    try {
      const check = await encryptString("FARTALES_OK", pwd);
      // Сначала надёжно перешифровываем данные, и только затем включаем флаг.
      // Иначе сбой между этими действиями блокировал бы заметки навсегда.
      notesSaveVersionRef.current++;
      remindersSaveVersionRef.current++;
      await Promise.all([
        notesSaveChainRef.current,
        remindersSaveChainRef.current,
      ]);
      const notesPayload = await encryptString(JSON.stringify(notes, null, 2), pwd);
      const remindersPayload = await encryptString(JSON.stringify(reminders), pwd);
      await writeWorkingPayloads(notesPayload, remindersPayload);
      localStorage.setItem("encCheck", check);
      localStorage.setItem("passwordEnabled", "1");
      localStorage.removeItem("encryptionEnabled");
      setPassword(pwd);
      setPasswordEnabled(true);
      setNewPassword("");
      alert(
        "Защита паролем включена. При следующем запуске нужно будет ввести этот пароль."
      );
    } catch (e) {
      console.error(e);
      alert("Не удалось включить защиту паролем.");
    }
  }

  async function disablePassword() {
    try {
      notesSaveVersionRef.current++;
      remindersSaveVersionRef.current++;
      await Promise.all([
        notesSaveChainRef.current,
        remindersSaveChainRef.current,
      ]);
      const notesPayload = await encryptString(
        JSON.stringify(notes, null, 2),
        DEFAULT_KEY
      );
      const remindersPayload = await encryptString(
        JSON.stringify(reminders),
        DEFAULT_KEY
      );
      await writeWorkingPayloads(notesPayload, remindersPayload);
      localStorage.removeItem("encCheck");
      localStorage.setItem("passwordEnabled", "0");
      localStorage.removeItem("encryptionEnabled");
      setPasswordEnabled(false);
      setPassword(null);
    } catch (error) {
      console.error("Не удалось отключить пароль:", error);
      alert("Не удалось безопасно перешифровать данные. Пароль оставлен включённым.");
    }
  }

  // ---- мутации блоков ----
  // обновить одну заметку по id
  function updateNote(noteId: string, fn: (n: Note) => Note) {
    setNotes((prev) => prev.map((n) => (n.id === noteId ? fn(n) : n)));
  }

  // обновить блоки одной заметки
  function updateBlocks(noteId: string, fn: (blocks: Block[]) => Block[]) {
    updateNote(noteId, (n) => ({ ...n, blocks: fn(n.blocks) }));
  }

  function updateTitle(noteId: string, value: string) {
    // ограничение названия (под)заметки — 50 символов; считаем ВСЕ символы
    // (пробелы/табы), чтобы лимит нельзя было обойти вставкой или отступами
    const limited = value.length > 50 ? value.slice(0, 50) : value;
    updateNote(noteId, (n) => ({ ...n, title: limited }));
  }

  function updateTextLines(
    noteId: string,
    blockId: string,
    lines: TextLine[]
  ) {
    const reminderById = new Map(reminders.map((item) => [item.id, item]));
    const normalizedLines = lines.map((line) => {
      if (!line.calendarId || line.checked === undefined) return line;
      const reminder = reminderById.get(line.calendarId);
      if (!reminder || !isRecurringReminder(reminder)) return line;
      const aggregate = allDueRecurringOccurrencesCompleted(reminder);
      return line.checked === aggregate
        ? line
        : { ...line, checked: aggregate };
    });
    const doneByReminder = new Map<string, boolean>();
    for (const line of normalizedLines)
      if (line.calendarId && line.checked !== undefined)
        doneByReminder.set(line.calendarId, line.checked);
    if (doneByReminder.size > 0)
      setReminders((prev) => {
        let changed = false;
        const next = prev.map((reminder) => {
          const done = doneByReminder.get(reminder.id);
          if (
            done === undefined ||
            isRecurringReminder(reminder) ||
            reminder.done === done
          )
            return reminder;
          changed = true;
          return { ...reminder, done };
        });
        return changed ? next : prev;
      });
    updateBlocks(noteId, (blocks) =>
      blocks.map((b) =>
        b.id === blockId && b.type === "text"
          ? { ...b, lines: normalizedLines }
          : b
      )
    );
  }

  // текст под списком внутри того же текстового блока
  function updateTailLines(
    noteId: string,
    blockId: string,
    lines: TextLine[]
  ) {
    updateBlocks(noteId, (blocks) =>
      blocks.map((b) =>
        b.id === blockId && b.type === "text" ? { ...b, tailLines: lines } : b
      )
    );
  }

  function updateTodoText(
    noteId: string,
    blockId: string,
    itemId: string,
    text: string
  ) {
    updateBlocks(noteId, (blocks) =>
      blocks.map((b) => {
        if (b.id !== blockId) return b;
        if (b.type === "todo")
          return {
            ...b,
            items: b.items.map((it) =>
              it.id === itemId ? { ...it, text } : it
            ),
          };
        if (b.type === "text" && b.todos)
          return {
            ...b,
            todos: b.todos.map((it) =>
              it.id === itemId ? { ...it, text } : it
            ),
          };
        return b;
      })
    );
  }

  function toggleTodo(noteId: string, blockId: string, itemId: string) {
    const block = notes
      .find((note) => note.id === noteId)
      ?.blocks.find((item) => item.id === blockId);
    const todo =
      block?.type === "todo"
        ? block.items.find((item) => item.id === itemId)
        : block?.type === "text"
        ? block.todos?.find((item) => item.id === itemId)
        : undefined;
    const linkedReminder = todo?.calendarId
      ? reminders.find((item) => item.id === todo.calendarId)
      : undefined;
    // У повторяющейся задачи этот чекбокс является итогом серии и меняется
    // только после завершения отдельных дат в календаре.
    if (linkedReminder && isRecurringReminder(linkedReminder)) return;

    updateBlocks(noteId, (blocks) =>
      blocks.map((b) => {
        if (b.id !== blockId) return b;
        if (b.type === "todo")
          return {
            ...b,
            items: b.items.map((it) =>
              it.id === itemId ? { ...it, checked: !it.checked } : it
            ),
          };
        if (b.type === "text" && b.todos)
          return {
            ...b,
            todos: b.todos.map((it) =>
              it.id === itemId ? { ...it, checked: !it.checked } : it
            ),
          };
        return b;
      })
    );
  }

  function addTodoItem(
    noteId: string,
    blockId: string,
    afterItemId: string | null
  ) {
    updateBlocks(noteId, (blocks) =>
      blocks.map((b) => {
        if (b.id !== blockId) return b;
        if (b.type === "todo") {
          const items = [...b.items];
          const idx = afterItemId
            ? items.findIndex((it) => it.id === afterItemId)
            : items.length - 1;
          const indent =
            idx >= 0 ? (items[idx].text.match(/^ */) || [""])[0] : "";
          const newItem = {
            id: crypto.randomUUID(),
            text: indent,
            checked: false,
          };
          items.splice(idx + 1, 0, newItem);
          return { ...b, items };
        }
        if (b.type === "text" && b.todos) {
          const items = [...b.todos];
          const idx = afterItemId
            ? items.findIndex((it) => it.id === afterItemId)
            : items.length - 1;
          const indent =
            idx >= 0 ? (items[idx].text.match(/^ */) || [""])[0] : "";
          const newItem = {
            id: crypto.randomUUID(),
            text: indent,
            checked: false,
          };
          items.splice(idx + 1, 0, newItem);
          return { ...b, todos: items };
        }
        return b;
      })
    );
  }

  function removeTodoItem(noteId: string, blockId: string, itemId: string) {
    if (notes.find((n) => n.id === noteId)?.locked) return;
    updateBlocks(noteId, (prevBlocks) => {
      let blocks = prevBlocks.map((b) => {
        if (b.id !== blockId) return b;
        if (b.type === "todo")
          return { ...b, items: b.items.filter((it) => it.id !== itemId) };
        if (b.type === "text" && b.todos) {
          const todos = b.todos.filter((it) => it.id !== itemId);
          return { ...b, todos: todos.length ? todos : undefined };
        }
        return b;
      });
      blocks = blocks.filter(
        (b) => !(b.type === "todo" && b.items.length === 0)
      );
      if (blocks.length === 0)
        blocks = [{ id: crypto.randomUUID(), type: "text", lines: [{ id: crypto.randomUUID(), text: "" }] }];
      return blocks;
    });
  }

  function insertBlocksAfter(
    noteId: string,
    afterId: string | null,
    newBlocks: Block[]
  ) {
    markHistoryBoundary();
    updateBlocks(noteId, (prevBlocks) => {
      const blocks = [...prevBlocks];
      const idx = afterId
        ? blocks.findIndex((b) => b.id === afterId)
        : blocks.length - 1;
      blocks.splice(idx + 1, 0, ...newBlocks);
      return blocks;
    });
  }

  function makeCanvasItem(
    attachment: StoredAttachment,
    index: number
  ): CanvasItem | null {
    const kind = kindForPath(attachment.path);
    if (!kind) return null;
    return {
      id: crypto.randomUUID(),
      kind,
      ...attachment,
      x: 16 + index * 24,
      y: 16 + index * 24,
      width: kind === "audio" ? 280 : kind === "image" ? 320 : 360,
    };
  }

  // выбор медиафайлов через системный диалог
  async function pickMediaFiles(): Promise<string[]> {
    const selected = await open({
      multiple: true,
      filters: [
        {
          name: "Медиа",
          extensions: [
            ...IMAGE_EXTS,
            ...VIDEO_EXTS,
            ...MODEL_EXTS,
            ...AUDIO_EXTS,
          ],
        },
      ],
    });
    return Array.isArray(selected)
      ? selected
      : typeof selected === "string"
      ? [selected]
      : [];
  }

  function addMediaAfter(noteId: string, afterId: string | null) {
    // создаём пустой блок для файлов; окно выбора файла НЕ открываем
    // сразу — файлы добавляются кнопкой 📎 внутри самого блока
    const newBlocks: Block[] = [
      { id: crypto.randomUUID(), type: "canvas", items: [], h: 340 },
      { id: crypto.randomUUID(), type: "text", lines: [{ id: crypto.randomUUID(), text: "" }] },
    ];
    insertBlocksAfter(noteId, afterId, newBlocks);
  }

  async function addFilesToBlock(noteId: string, blockId: string) {
    const paths = await pickMediaFiles();
    if (!paths.length) return;
    const targetExists = notesRef.current.some(
      (note) =>
        note.id === noteId &&
        note.blocks.some((block) => block.id === blockId && block.type === "canvas")
    );
    if (!targetExists) return;
    const stored: StoredAttachment[] = [];
    for (const path of paths) {
      try {
        stored.push(await storeAttachment(path));
      } catch (error) {
        console.error("Не удалось скопировать вложение:", path, error);
      }
    }
    if (!stored.length) {
      alert("Не удалось скопировать выбранные файлы в хранилище Fartales.");
      return;
    }
    const targetStillExists = notesRef.current.some(
      (note) =>
        note.id === noteId &&
        note.blocks.some((block) => block.id === blockId && block.type === "canvas")
    );
    if (!targetStillExists) {
      scheduleAttachmentDeletion(stored.map((attachment) => attachment.path));
      return;
    }
    markHistoryBoundary();
    updateBlocks(noteId, (blocks) =>
      blocks.map((b) => {
        if (b.type !== "canvas" || b.id !== blockId) return b;
        const add: CanvasItem[] = [];
        for (const attachment of stored) {
          const it = makeCanvasItem(attachment, b.items.length + add.length);
          if (it) add.push(it);
        }
        return { ...b, items: [...b.items, ...add] };
      })
    );
  }

  async function addFileObjectsToBlock(
    noteId: string,
    blockId: string,
    files: File[]
  ): Promise<void> {
    if (!files.length) return;
    const targetExists = notesRef.current.some(
      (note) =>
        note.id === noteId &&
        note.blocks.some((block) => block.id === blockId && block.type === "canvas")
    );
    if (!targetExists) return;

    const stored: StoredAttachment[] = [];
    const rejected: string[] = [];
    for (let index = 0; index < files.length; index++) {
      try {
        stored.push(await storeBrowserFile(files[index], index));
      } catch (error) {
        rejected.push(files[index].name || `Файл ${index + 1}`);
        console.error("Не удалось добавить файл из буфера или перетаскивания:", error);
      }
    }
    if (!stored.length) {
      alert("Не удалось добавить файлы. Поддерживаются изображения, видео, аудио и 3D-модели до 128 МБ.");
      return;
    }

    const targetStillExists = notesRef.current.some(
      (note) =>
        note.id === noteId &&
        note.blocks.some((block) => block.id === blockId && block.type === "canvas")
    );
    if (!targetStillExists) {
      scheduleAttachmentDeletion(stored.map((attachment) => attachment.path));
      return;
    }

    markHistoryBoundary();
    updateBlocks(noteId, (blocks) =>
      blocks.map((block) => {
        if (block.type !== "canvas" || block.id !== blockId) return block;
        const added = stored
          .map((attachment, index) =>
            makeCanvasItem(attachment, block.items.length + index)
          )
          .filter((item): item is CanvasItem => item !== null);
        return { ...block, items: [...block.items, ...added] };
      })
    );
    if (rejected.length)
      alert(`Некоторые файлы не добавлены: ${rejected.join(", ")}`);
  }

  function addNoteToBlock(noteId: string, blockId: string) {
    markHistoryBoundary();
    updateBlocks(noteId, (blocks) =>
      blocks.map((b) => {
        if (b.type !== "canvas" || b.id !== blockId) return b;
        const item: CanvasItem = {
          id: crypto.randomUUID(),
          kind: "note",
          text: "",
          x: 16 + b.items.length * 24,
          y: 16 + b.items.length * 24,
          width: 240,
        };
        return { ...b, items: [...b.items, item] };
      })
    );
  }

  function updateCanvasNoteText(
    noteId: string,
    blockId: string,
    itemId: string,
    text: string
  ) {
    updateBlocks(noteId, (blocks) =>
      blocks.map((b) =>
        b.type === "canvas" && b.id === blockId
          ? {
              ...b,
              items: b.items.map((it) =>
                it.id === itemId ? { ...it, text } : it
              ),
            }
          : b
      )
    );
  }

  function updateCanvasNoteTitle(
    noteId: string,
    blockId: string,
    itemId: string,
    title: string
  ) {
    updateBlocks(noteId, (blocks) =>
      blocks.map((b) =>
        b.type === "canvas" && b.id === blockId
          ? {
              ...b,
              items: b.items.map((it) =>
                it.id === itemId ? { ...it, title } : it
              ),
            }
          : b
      )
    );
  }

  function removeItem(noteId: string, blockId: string, itemId: string) {
    if (notes.find((n) => n.id === noteId)?.locked) return;
    const block = notes
      .find((n) => n.id === noteId)
      ?.blocks.find((b) => b.id === blockId);
    const removedItem =
      block?.type === "canvas"
        ? block.items.find((item) => item.id === itemId)
        : undefined;
    if (removedItem?.managed && removedItem.path)
      scheduleAttachmentDeletion([removedItem.path]);
    markHistoryBoundary();
    updateBlocks(noteId, (blocks) =>
      blocks.flatMap((b) => {
        if (b.type === "canvas" && b.id === blockId) {
          const items = b.items.filter((it) => it.id !== itemId);
          return items.length ? [{ ...b, items }] : [];
        }
        return [b];
      })
    );
  }

  function resetCanvasLayout(noteId: string, blockId: string) {
    updateBlocks(noteId, (blocks) =>
      blocks.map((b) =>
        b.type === "canvas" && b.id === blockId
          ? {
              ...b,
              items: b.items.map((it, i) => ({
                ...it,
                x: 16 + i * 24,
                y: 16 + i * 24,
                width:
                  it.kind === "audio"
                    ? 280
                    : it.kind === "image"
                    ? 320
                    : it.kind === "note"
                    ? 240
                    : 360,
                height: undefined,
              })),
            }
          : b
      )
    );
  }

  function startMoveItem(
    noteId: string,
    blockId: string,
    itemId: string,
    e: React.MouseEvent
  ) {
    const note = notes.find((n) => n.id === noteId);
    const blk = note?.blocks.find((b) => b.id === blockId);
    const it =
      blk && blk.type === "canvas"
        ? blk.items.find((i) => i.id === itemId)
        : null;
    if (!it) return;
    const startX = e.clientX;
    const startY = e.clientY;
    const targetEl = e.currentTarget as HTMLElement;
    const wrapEl = targetEl.closest(".img-wrap") as HTMLElement | null;
    const canvasEl = targetEl.closest(".canvas") as HTMLElement | null;
    const sx = wrapEl ? wrapEl.offsetLeft : it.x;
    const sy = wrapEl ? wrapEl.offsetTop : it.y;
    const margin = 32;
    const maxX = canvasEl
      ? Math.max(0, canvasEl.clientWidth - margin)
      : Infinity;
    const maxY = canvasEl
      ? Math.max(0, canvasEl.clientHeight - margin)
      : Infinity;
    let started = false;
    let shield: HTMLDivElement | null = null;

    // поднять элемент наверх (рисуется последним)
    updateBlocks(noteId, (blocks) =>
      blocks.map((b) => {
        if (b.type !== "canvas" || b.id !== blockId) return b;
        const me = b.items.find((i) => i.id === itemId);
        if (!me) return b;
        return {
          ...b,
          items: [...b.items.filter((i) => i.id !== itemId), me],
        };
      })
    );

    function move(ev: MouseEvent) {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (!started && Math.hypot(dx, dy) > 3) {
        started = true;
        document.body.style.userSelect = "none";
        setDragItemId(itemId);
        shield = document.createElement("div");
        shield.className = "drag-shield";
        shield.style.cursor = "move";
        document.body.appendChild(shield);
      }
      if (!started) return;
      const nx = Math.min(maxX, Math.max(0, sx + dx));
      const ny = Math.min(maxY, Math.max(0, sy + dy));
      updateBlocks(noteId, (blocks) =>
        blocks.map((b) =>
          b.type === "canvas" && b.id === blockId
            ? {
                ...b,
                items: b.items.map((i) =>
                  i.id === itemId ? { ...i, x: nx, y: ny } : i
                ),
              }
            : b
        )
      );
    }
    function up() {
      document.body.style.userSelect = "";
      setDragItemId(null);
      if (shield) {
        shield.remove();
        shield = null;
      }
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    }
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  }

  function startResizeCanvas(
    noteId: string,
    blockId: string,
    e: React.MouseEvent
  ) {
    e.preventDefault();
    e.stopPropagation();
    const note = notes.find((n) => n.id === noteId);
    const blk = note?.blocks.find((b) => b.id === blockId);
    const startH = blk && blk.type === "canvas" ? blk.h : 300;
    const startY = e.clientY;
    function move(ev: MouseEvent) {
      const h = Math.max(120, startH + (ev.clientY - startY));
      updateBlocks(noteId, (blocks) =>
        blocks.map((b) =>
          b.type === "canvas" && b.id === blockId ? { ...b, h } : b
        )
      );
    }
    function up() {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    }
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  }

  function startResizeItem(
    noteId: string,
    blockId: string,
    itemId: string,
    corner: "nw" | "ne" | "sw" | "se",
    e: React.MouseEvent
  ) {
    e.preventDefault();
    e.stopPropagation();
    const note = notes.find((n) => n.id === noteId);
    const blk = note?.blocks.find((b) => b.id === blockId);
    const it =
      blk && blk.type === "canvas"
        ? blk.items.find((i) => i.id === itemId)
        : null;
    if (!it) return;
    const wrap = (e.currentTarget as HTMLElement).closest(
      ".img-wrap"
    ) as HTMLElement | null;
    const sx = wrap ? wrap.offsetLeft : it.x;
    const sy = wrap ? wrap.offsetTop : it.y;
    const sw = it.width;
    const fixedHeight = it.kind === "model" || it.kind === "audio";
    const freeResize = it.kind === "note";
    const sh = wrap ? wrap.offsetHeight : sw;
    const aspect = sh / sw;
    const startX = e.clientX;
    const startY = e.clientY;
    const east = corner === "se" || corner === "ne";
    const north = corner === "nw" || corner === "ne";
    const minW = it.kind === "image" ? 60 : 120;
    const minH = 110;
    let started = false;
    let shield: HTMLDivElement | null = null;
    const resizeCursor =
      corner === "nw" || corner === "se" ? "nwse-resize" : "nesw-resize";

    function move(ev: MouseEvent) {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (!started && Math.hypot(dx, dy) > 3) {
        started = true;
        document.body.style.userSelect = "none";
        setDragItemId(itemId);
        shield = document.createElement("div");
        shield.className = "drag-shield";
        shield.style.cursor = resizeCursor;
        document.body.appendChild(shield);
      }
      if (!started) return;
      let nw = east ? sw + dx : sw - dx;
      nw = Math.max(minW, Math.min(1400, nw));
      const delta = nw - sw;
      let nx = sx;
      let ny = sy;
      if (!east) nx = Math.max(0, sx - delta);

      if (freeResize) {
        let nh = north ? sh - dy : sh + dy;
        nh = Math.max(minH, Math.min(1400, nh));
        if (north) ny = Math.max(0, sy + (sh - nh));
        updateBlocks(noteId, (blocks) =>
          blocks.map((b) =>
            b.type === "canvas" && b.id === blockId
              ? {
                  ...b,
                  items: b.items.map((i) =>
                    i.id === itemId
                      ? { ...i, width: nw, height: nh, x: nx, y: ny }
                      : i
                  ),
                }
              : b
          )
        );
        return;
      }

      if (north && !fixedHeight) ny = Math.max(0, sy + sh - nw * aspect);
      updateBlocks(noteId, (blocks) =>
        blocks.map((b) =>
          b.type === "canvas" && b.id === blockId
            ? {
                ...b,
                items: b.items.map((i) =>
                  i.id === itemId
                    ? { ...i, width: nw, x: nx, y: ny }
                    : i
                ),
              }
            : b
        )
      );
    }
    function up() {
      document.body.style.userSelect = "";
      setDragItemId(null);
      if (shield) {
        shield.remove();
        shield = null;
      }
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    }
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  }

  function addTextAfter(noteId: string, afterId: string | null) {
    insertBlocksAfter(noteId, afterId, [
      { id: crypto.randomUUID(), type: "text", lines: [{ id: crypto.randomUUID(), text: "" }] },
    ]);
  }

  function addTodoAfter(noteId: string, afterId: string | null) {
    insertBlocksAfter(noteId, afterId, [
      {
        id: crypto.randomUUID(),
        type: "todo",
        items: [{ id: crypto.randomUUID(), text: "", checked: false }],
      },
    ]);
  }

  // добавить список или календарь в текстовый блок с учётом курсора:
  // нет курсора в блоке → новая строка в конце;
  // обычная строка с текстом → ставим значок в эту же строку;
  // строка только с одним значком → можно добавить второй значок в эту же строку;
  // если нужный значок уже есть (или уже есть оба) → новая строка ниже
  function addBlockLine(
    noteId: string,
    blockId: string,
    kind: "list" | "calendar" | "bullet"
  ) {
    const note = notes.find((n) => n.id === noteId);
    const b = note?.blocks.find((x) => x.id === blockId);
    if (!b || b.type !== "text") return;

    // Если выделено несколько абзацев, применяем выбранный тип ко всем сразу.
    const selected = activeTextSelection?.blockId === blockId
      ? activeTextSelection
      : null;
    if (selected && selected.end > selected.start) {
      const first = Math.max(0, selected.start);
      const last = Math.min(b.lines.length - 1, selected.end);
      const targetIds = new Set(b.lines.slice(first, last + 1).map((line) => line.id));
      if (kind === "calendar") {
        const now = new Date();
        const created: Reminder[] = [];
        const calendarByLine = new Map<string, string>();
        for (const line of b.lines.slice(first, last + 1)) {
          if (line.calendarId) continue;
          const id = crypto.randomUUID();
          calendarByLine.set(line.id, id);
          created.push({
            id, noteId, blockId, lineId: line.id, kind: "text",
            text: stripInitialLogicalTabs(line.text).trim() || "Напоминание",
            year: now.getFullYear(), month: now.getMonth(), day: now.getDate(),
            createdAt: Date.now() + created.length, done: line.checked ?? false,
          });
        }
        if (!created.length) return;
        updateBlocks(noteId, (blocks) => blocks.map((block) =>
          block.id === blockId && block.type === "text"
            ? { ...block, lines: block.lines.map((line) =>
                calendarByLine.has(line.id)
                  ? { ...line, calendarId: calendarByLine.get(line.id) }
                  : line) }
            : block));
        setReminders((prev) => [...prev, ...created]);
        return;
      }
      const reminderDoneById = new Map(reminders.map((item) => [item.id, !!item.done]));
      const newLines = b.lines.map((line) => {
        if (!targetIds.has(line.id)) return line;
        if (kind === "list") return {
          ...line,
          bullet: undefined,
          checked: line.checked ?? (line.calendarId ? reminderDoneById.get(line.calendarId) ?? false : false),
        };
        return { ...line, bullet: true, checked: undefined, calendarId: undefined };
      });
      if (kind === "bullet") {
        const removedIds = new Set(b.lines.slice(first, last + 1).flatMap((line) => line.calendarId ? [line.calendarId] : []));
        if (removedIds.size) setReminders((prev) => prev.filter((item) => !removedIds.has(item.id)));
      }
      updateBlocks(noteId, (blocks) => blocks.map((block) =>
        block.id === blockId && block.type === "text" ? { ...block, lines: newLines } : block));
      return;
    }

    // где находится курсор в этом блоке (если он тут вообще есть)
    const caretLine =
      activeTextCaret && activeTextCaret.blockId === blockId
        ? activeTextCaret.line
        : null;

    let targetId: string;
    let lines: TextLine[];
    if (caretLine == null) {
      // Курсора нет: сначала используем уже существующую пустую строку в
      // конце блока. Иначе между предыдущим содержимым и новым объектом
      // визуально оставалась лишняя пустая строка.
      const lastLine = b.lines[b.lines.length - 1];
      const reusableLastLine =
        !!lastLine &&
        lastLine.text.trim() === "" &&
        lastLine.checked === undefined &&
        !lastLine.calendarId &&
        !lastLine.bullet;
      if (reusableLastLine) {
        targetId = lastLine.id;
        lines = b.lines.map((line) =>
          line.id === lastLine.id ? { ...line, text: "" } : line
        );
      } else {
        targetId = crypto.randomUUID();
        lines = [...b.lines, { id: targetId, text: "" }];
      }
    } else {
      const idx = Math.max(0, Math.min(caretLine, b.lines.length - 1));
      const cur = b.lines[idx];
      const hasTodo = cur.checked !== undefined;
      const hasCalendar = !!cur.calendarId;
      const hasBullet = !!cur.bullet;
      const wantsTodo = kind === "list";
      const wantsCalendar = kind === "calendar";
      const wantsBullet = kind === "bullet";
      const alreadyHasRequested =
        (wantsTodo && hasTodo) ||
        (wantsCalendar && hasCalendar) ||
        (wantsBullet && hasBullet);
      const incompatible =
        (hasBullet && (wantsTodo || wantsCalendar)) ||
        (wantsBullet && (hasTodo || hasCalendar));
      const canUseCurrentLine =
        !alreadyHasRequested && !incompatible && !(hasTodo && hasCalendar);
      if (canUseCurrentLine) {
        // Пустая строка, строка с обычным текстом или строка только с другим
        // значком — ставим новый чекбокс/календарь прямо сюда.
        targetId = cur.id;
        lines = [...b.lines];
        if (hasTodo || hasCalendar || hasBullet) {
          // При добавлении другого типа объекта на уже размеченную строку
          // прежний уровень вложенности не переносим.
          lines[idx] = {
            ...cur,
            text: stripInitialLogicalTabs(cur.text),
          };
        }
      } else {
        // Такой значок на строке уже есть (или стоят оба) — создаём строку ниже.
        // Ручное создание нового объекта всегда начинается с нулевого уровня;
        // наследование отступа остаётся только у Enter внутри списка/пунктов.
        targetId = crypto.randomUUID();
        lines = [
          ...b.lines.slice(0, idx + 1),
          { id: targetId, text: "" },
          ...b.lines.slice(idx + 1),
        ];
      }
    }

    // запоминаем строку, чтобы после пересборки DOM вернуть в неё курсор
    pendingTextCaret = { blockId, lineId: targetId };
    if (kind === "bullet") {
      const newLines = lines.map((l) =>
        l.id === targetId
          ? { ...l, bullet: true, checked: undefined, calendarId: undefined }
          : l
      );
      updateBlocks(noteId, (blocks) =>
        blocks.map((x) =>
          x.id === blockId && x.type === "text" ? { ...x, lines: newLines } : x
        )
      );
      return;
    }
    if (kind === "list") {
      const reminderDoneById = new Map(
        reminders.map((reminder) => [reminder.id, !!reminder.done])
      );
      const newLines = lines.map((l) =>
        l.id === targetId
          ? {
              ...l,
              checked:
                l.checked ??
                (l.calendarId
                  ? reminderDoneById.get(l.calendarId) ?? false
                  : false),
            }
          : l
      );
      updateBlocks(noteId, (blocks) =>
        blocks.map((x) =>
          x.id === blockId && x.type === "text" ? { ...x, lines: newLines } : x
        )
      );
      return;
    }

    // календарь: помечаем строку и заводим напоминание
    const rid = crypto.randomUUID();
    const targetLine = lines.find((l) => l.id === targetId);
    const clean = (targetLine?.text ?? "").trim();
    const newLines = lines.map((l) =>
      l.id === targetId ? { ...l, calendarId: rid } : l
    );
    updateBlocks(noteId, (blocks) =>
      blocks.map((x) =>
        x.id === blockId && x.type === "text" ? { ...x, lines: newLines } : x
      )
    );
    const now = new Date();
    setReminders((prev) => [
      ...prev,
      {
        id: rid,
        noteId,
        blockId,
        lineId: targetId,
        kind: "text",
        text: clean || "Напоминание",
        year: now.getFullYear(),
        month: now.getMonth(),
        day: now.getDate(),
        createdAt: Date.now(),
        done: targetLine?.checked ?? false,
      },
    ]);
  }

  function deleteBlock(noteId: string, blockId: string) {
    if (notes.find((n) => n.id === noteId)?.locked) return;
    const block = notes
      .find((n) => n.id === noteId)
      ?.blocks.find((b) => b.id === blockId);
    if (block?.type === "canvas")
      scheduleAttachmentDeletion(
        block.items.flatMap((item) =>
          item.managed && item.path ? [item.path] : []
        )
      );
    markHistoryBoundary();
    updateBlocks(noteId, (prevBlocks) => {
      let blocks = prevBlocks.filter((b) => b.id !== blockId);
      if (blocks.length === 0)
        blocks = [{ id: crypto.randomUUID(), type: "text", lines: [{ id: crypto.randomUUID(), text: "" }] }];
      return blocks;
    });
  }

  function moveBlock(noteId: string, blockId: string, dir: -1 | 1) {
    updateBlocks(noteId, (prevBlocks) => {
      const blocks = [...prevBlocks];
      const i = blocks.findIndex((b) => b.id === blockId);
      const j = i + dir;
      if (i < 0 || j < 0 || j >= blocks.length) return prevBlocks;
      [blocks[i], blocks[j]] = [blocks[j], blocks[i]];
      return blocks;
    });
  }

  function moveBlockTo(noteId: string, blockId: string, toIndex: number) {
    updateBlocks(noteId, (prevBlocks) => {
      const from = prevBlocks.findIndex((b) => b.id === blockId);
      if (from < 0) return prevBlocks;
      const blocks = [...prevBlocks];
      const [moved] = blocks.splice(from, 1);
      let to = toIndex;
      if (from < toIndex) to -= 1;
      to = Math.max(0, Math.min(to, blocks.length));
      blocks.splice(to, 0, moved);
      return blocks;
    });
  }

  function toggleNoteLock(noteId: string) {
    updateNote(noteId, (n) => ({ ...n, locked: !n.locked }));
  }

  // отправляет абзац (строку с /cl) текстового блока в календарь
  function sendTextToCalendar(noteId: string, blockId: string, lineId: string) {
    const note = notes.find((n) => n.id === noteId);
    const b = note?.blocks.find((x) => x.id === blockId);
    if (!b || b.type !== "text") return;
    const line = b.lines.find((l) => l.id === lineId);
    if (!line || line.bullet) return;
    const clean = line.text.replace(/\s*\/[cсCС]l\s*/i, " ").trim();
    const rid = crypto.randomUUID();
    updateBlocks(noteId, (blocks) =>
      blocks.map((x) =>
        x.id === blockId && x.type === "text"
          ? {
              ...x,
              lines: x.lines.map((l) =>
                l.id === lineId
                  ? { ...l, text: clean, calendarId: rid }
                  : l
              ),
            }
          : x
      )
    );
    const now = new Date();
    setReminders((prev) => [
      ...prev,
      {
        id: rid,
        noteId,
        blockId,
        lineId,
        kind: "text",
        text: clean || "Напоминание",
        year: now.getFullYear(),
        month: now.getMonth(),
        day: now.getDate(),
        createdAt: Date.now(),
        done: false,
      },
    ]);
  }

  // отправляет пункт списка (с /cl) в календарь
  function sendTodoToCalendar(noteId: string, blockId: string, itemId: string) {
    const note = notes.find((n) => n.id === noteId);
    const b = note?.blocks.find((x) => x.id === blockId);
    const itemsOf = b
      ? b.type === "todo"
        ? b.items
        : b.type === "text"
        ? b.todos ?? []
        : []
      : [];
    const it = itemsOf.find((i) => i.id === itemId) ?? null;
    if (!it) return;
    const clean = it.text.replace(/\s*\/[cсCС]l\s*/i, " ").trim();
    const rid = crypto.randomUUID();
    updateBlocks(noteId, (blocks) =>
      blocks.map((x) => {
        if (x.id !== blockId) return x;
        if (x.type === "todo")
          return {
            ...x,
            items: x.items.map((i) =>
              i.id === itemId ? { ...i, text: clean, calendarId: rid } : i
            ),
          };
        if (x.type === "text" && x.todos)
          return {
            ...x,
            todos: x.todos.map((i) =>
              i.id === itemId ? { ...i, text: clean, calendarId: rid } : i
            ),
          };
        return x;
      })
    );
    const now = new Date();
    setReminders((prev) => [
      ...prev,
      {
        id: rid,
        noteId,
        blockId,
        itemId,
        kind: "todo",
        text: clean || "Напоминание",
        year: now.getFullYear(),
        month: now.getMonth(),
        day: now.getDate(),
        createdAt: Date.now(),
        done: it.checked,
      },
    ]);
  }

  // Создать независимую копию календарного события при вставке скопированной
  // строки. Дата и время переносятся, но id события и id строки всегда новые.
  function cloneTextCalendar(
    sourceId: string,
    noteId: string,
    blockId: string,
    lineId: string,
    text: string,
    checked?: boolean
  ): string {
    const newId = crypto.randomUUID();
    setReminders((prev) => {
      const source = prev.find((reminder) => reminder.id === sourceId);
      const now = new Date();
      const cloned: Reminder = {
        id: newId,
        noteId,
        blockId,
        lineId,
        kind: "text",
        text: text.trim() || source?.text || "Напоминание",
        year: source?.year ?? now.getFullYear(),
        month: source?.month ?? now.getMonth(),
        day: source?.day ?? now.getDate(),
        hour: source?.hour ?? null,
        minute: source?.minute ?? null,
        repeatDays: source?.repeatDays,
        createdAt: Date.now(),
        done: checked ?? source?.done ?? false,
      };
      return [...prev, cloned];
    });
    return newId;
  }

  // изменить дату напоминания (с метки на абзаце/пункте)
  function setReminderDate(
    id: string,
    year: number,
    month: number,
    day: number,
    hour: number | null = null,
    minute: number | null = null,
    repeatDays?: number
  ) {
    setReminders((prev) =>
      prev.map((r) =>
        r.id === id
          ? (() => {
              const scheduleChanged =
                r.year !== year ||
                r.month !== month ||
                r.day !== day ||
                r.repeatDays !== repeatDays;
              return {
                ...r,
                year,
                month,
                day,
                hour,
                minute,
                repeatDays,
                completedOccurrences: scheduleChanged
                  ? undefined
                  : r.completedOccurrences,
                done: scheduleChanged ? false : r.done,
                // При переносе в другой день ручной индекс сбрасывается.
                // Если новый день уже перемешан, undefined ставит элемент в конец.
                manualOrder:
                  r.year === year && r.month === month && r.day === day
                    ? r.manualOrder
                    : undefined,
              };
            })()
          : r
      )
    );
  }

  const editorApi: EditorApi = {
    markHistoryBoundary,
    updateTitle,
    updateTextLines,
    updateTodoText,
    toggleTodo,
    addTodoItem,
    removeTodoItem,
    addMediaAfter,
    addFilesToBlock,
    addFileObjectsToBlock,
    addNoteToBlock,
    updateCanvasNoteText,
    updateCanvasNoteTitle,
    removeItem,
    startMoveItem,
    startResizeItem,
    startResizeCanvas,
    resetCanvasLayout,
    toggleNoteLock,
    addTextAfter,
    addTodoAfter,
    addBlockLine,
    updateTailLines,
    deleteBlock,
    moveBlock,
    moveBlockTo,
    sendTextToCalendar,
    sendTodoToCalendar,
    cloneTextCalendar,
    setReminderDate,
    openNoteLink: openNote,
  };

  function onNoteDragStart(e: React.DragEvent, noteId: string) {
    draggingNoteRef.current = noteId;
    setDraggingNoteId(noteId);
    const n = notes.find((x) => x.id === noteId);
    draggedNoteLink = { id: noteId, title: n?.title ?? "" };
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", n?.title || "Заметка");
  }

  function dropPosFor(e: React.DragEvent): "before" | "after" | "inside" {
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const y = e.clientY - rect.top;
    if (y < rect.height * 0.28) return "before";
    if (y > rect.height * 0.72) return "after";
    return "inside";
  }

  function onNoteDragOver(e: React.DragEvent, noteId: string) {
    const dragId = draggingNoteRef.current;
    if (!dragId) return;
    if (dragId === noteId || collectDescendants(dragId).includes(noteId)) {
      e.dataTransfer.dropEffect = "none";
      return;
    }
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const pos = dropPosFor(e);
    setDropHint((cur) =>
      cur && cur.id === noteId && cur.pos === pos ? cur : { id: noteId, pos }
    );
  }

  function onNoteDragLeave(e: React.DragEvent, noteId: string) {
    const related = e.relatedTarget as Node | null;
    if (related && (e.currentTarget as HTMLElement).contains(related)) return;
    setDropHint((cur) => (cur && cur.id === noteId ? null : cur));
  }

  function onNoteDrop(e: React.DragEvent, noteId: string) {
    e.preventDefault();
    const dragId = draggingNoteRef.current;
    const pos = dropPosFor(e);
    draggingNoteRef.current = null;
    setDraggingNoteId(null);
    setDropHint(null);
    draggedNoteLink = null;
    if (dragId) moveNote(dragId, noteId, pos);
  }

  function onNoteDragEnd() {
    draggingNoteRef.current = null;
    setDraggingNoteId(null);
    setDropHint(null);
    draggedNoteLink = null;
  }

  // плоский список результатов поиска по названию (без создания подзаметок)
  function renderSearchResults() {
    const q = search.trim().toLowerCase();
    const matches = notes.filter((n) =>
      (n.title || "").toLowerCase().includes(q)
    );
    if (matches.length === 0)
      return <div className="search-empty">Ничего не найдено</div>;
    return (
      <ul className="note-list">
        {matches.map((n) => (
          <li key={n.id}>
            <div
              className={
                "note-row" +
                (view === "editor" && n.id === activeId ? " active" : "") +
                (draggingNoteId === n.id ? " dragging" : "")
              }
              data-note-id={n.id}
              draggable={renamingId !== n.id}
              onClick={() => openNote(n.id)}
              onDragStart={(e) => onNoteDragStart(e, n.id)}
              onDragEnd={onNoteDragEnd}
            >
              {renamingId === n.id ? (
                <input
                  className="rename-input"
                  autoFocus
                  value={renameValue}
                  onClick={(e) => e.stopPropagation()}
                  onMouseDown={(e) => e.stopPropagation()}
                  onChange={(e) => setRenameValue(e.target.value)}
                  onBlur={commitRename}
                  onKeyDown={(e) => {
                    if (e.key === "Tab") tabFieldKeyDown(e, setRenameValue);
                    else if (e.key === "Enter") commitRename();
                    else if (e.key === "Escape") setRenamingId(null);
                  }}
                />
              ) : (
                <span className="note-title">{n.title || "Без названия"}</span>
              )}
            </div>
          </li>
        ))}
      </ul>
    );
  }

  function renderTree(parentKey: string, depth: number) {
    const items = childrenMap[parentKey] ?? [];
    return (
      <ul className="note-list">
        {items.map((n) => {
          const kids = childrenMap[n.id] ?? [];
          const isOpen = expanded[n.id];
          const rowStyle = { paddingLeft: Math.min(depth, 12) * 4 + 6 };
          return (
            <li key={n.id}>
              <div
                className={
                  "note-row" +
                  (view === "editor" && n.id === activeId ? " active" : "") +
                  (draggingNoteId === n.id ? " dragging" : "") +
                  (dropHint && dropHint.id === n.id
                    ? " drop-" + dropHint.pos
                    : "")
                }
                style={rowStyle}
                data-note-id={n.id}
                draggable={renamingId !== n.id}
                onClick={() => openNote(n.id)}
                onDragStart={(e) => onNoteDragStart(e, n.id)}
                onDragOver={(e) => onNoteDragOver(e, n.id)}
                onDragLeave={(e) => onNoteDragLeave(e, n.id)}
                onDrop={(e) => onNoteDrop(e, n.id)}
                onDragEnd={onNoteDragEnd}
              >
                <span
                  className="caret"
                  onClick={(e) => {
                    e.stopPropagation();
                    toggleExpand(n.id);
                  }}
                >
                  {kids.length ? (isOpen ? "▾" : "▸") : ""}
                </span>
                {renamingId === n.id ? (
                  <input
                    className="rename-input"
                    autoFocus
                    value={renameValue}
                    onClick={(e) => e.stopPropagation()}
                    onMouseDown={(e) => e.stopPropagation()}
                    onChange={(e) => setRenameValue(e.target.value)}
                    onBlur={commitRename}
                    onKeyDown={(e) => {
                      if (e.key === "Tab") tabFieldKeyDown(e, setRenameValue);
                      else if (e.key === "Enter") commitRename();
                      else if (e.key === "Escape") setRenamingId(null);
                    }}
                  />
                ) : (
                  <span className="note-title">
                    {n.title || "Без названия"}
                  </span>
                )}
                <span className="row-actions">
                  <button
                    title={tip("Добавить подзаметку")}
                    onClick={(e) => {
                      e.stopPropagation();
                      createNote(n.id);
                    }}
                  >
                    ＋
                  </button>
                </span>
              </div>
              {kids.length > 0 && isOpen && renderTree(n.id, depth + 1)}
            </li>
          );
        })}
      </ul>
    );
  }

  const narrow = winW < 720;
  const showSidebar = !narrow || sidebarOpen;
  const sidebarClass = "sidebar" + (narrow ? " floating" : "");
  const sidebarStyle = { width: sidebarWidth };
  const ctxStyle = ctxMenu ? { left: ctxMenu.x, top: ctxMenu.y } : undefined;
  const leftPaneStyle = secondaryNote
    ? { flexBasis: `${splitRatio * 100}%`, flexGrow: 0, flexShrink: 0, minWidth: 0 }
    : undefined;
  const tip = (t: string) => (hintsEnabled ? t : undefined);

  if (locked) {
    return (
      <div
        className={"app lock-app" + (windowMaximized ? " window-maximized" : "")}
      >
        <div className="resize-handle resize-n" onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); void getCurrentWindow().startResizeDragging("North"); }} />
        <div className="resize-handle resize-s" onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); void getCurrentWindow().startResizeDragging("South"); }} />
        <div className="resize-handle resize-w" onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); void getCurrentWindow().startResizeDragging("West"); }} />
        <div className="resize-handle resize-e" onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); void getCurrentWindow().startResizeDragging("East"); }} />
        <div className="resize-handle resize-nw" onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); void getCurrentWindow().startResizeDragging("NorthWest"); }} />
        <div className="resize-handle resize-ne" onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); void getCurrentWindow().startResizeDragging("NorthEast"); }} />
        <div className="resize-handle resize-sw" onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); void getCurrentWindow().startResizeDragging("SouthWest"); }} />
        <div className="resize-handle resize-se" onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); void getCurrentWindow().startResizeDragging("SouthEast"); }} />
        <div className="title-bar">
          <div className="title-bar-drag" data-tauri-drag-region>
            <span className="title-bar-title" data-tauri-drag-region>Fartales</span>
          </div>
          <div className="title-bar-controls">
            <button className="tb-btn tb-min" onClick={() => getCurrentWindow().minimize()} title={tip("Свернуть")}>─</button>
            <button ref={maxBtnRef} className="tb-btn tb-max" onClick={() => getCurrentWindow().toggleMaximize()} title={tip("Развернуть")}>▢</button>
            <button className="tb-btn tb-close" onClick={() => void invoke("hide_main_window")} title={tip("Скрыть в трей")}>✕</button>
          </div>
        </div>
        <div className="lock-screen">
          <div className="lock-box">
            <div className="lock-icon" aria-hidden="true">🔒</div>
            <h2>Заметки защищены</h2>
            <p>Введите пароль, чтобы открыть</p>
            <input
              className="pwd-input lock-password-input"
              type="password"
              autoFocus
              placeholder="Пароль"
              value={unlockInput}
              onChange={(e) => {
                setUnlockInput(e.target.value);
                setUnlockError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") unlock();
              }}
            />
            {unlockError && <div className="lock-error">{unlockError}</div>}
            <button className="unlock-btn" onClick={() => unlock()}>
              Открыть заметки
            </button>
          </div>
        </div>
      </div>
    );
  }

  // широкая панель — все кнопки в один ряд; узкая — в два ряда
  const navWide = sidebarWidth >= 340;
  const newNoteBtn = (
    <button className="new-btn" onClick={() => createNote(null)}>
      + Заметка
    </button>
  );
  const treeNavBtn = (
    <button
      className={"nav-btn" + (view === "tree" ? " active" : "")}
      aria-label="Дерево"
      onClick={() => setView(view === "tree" ? "editor" : "tree")}
    >
      <span className="nav-icon" aria-hidden="true">🌳</span>
      <span className="nav-label">Дерево</span>
    </button>
  );
  const calNavBtn = (
    <button
      className={"nav-btn" + (view === "calendar" ? " active" : "")}
      aria-label="Календарь"
      onClick={() => setView(view === "calendar" ? "editor" : "calendar")}
    >
      <span className="nav-icon" aria-hidden="true">📅</span>
      <span className="nav-label">Календарь</span>
    </button>
  );
  const settingsNavBtn = (
    <button
      className="icon-btn"
      title={tip("Настройки")}
      onClick={() => setSettingsOpen(true)}
    >
      ⚙
    </button>
  );

  return (
    <div className={"app" + (windowMaximized ? " window-maximized" : "")}>
      <div className="resize-handle resize-n" onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); void getCurrentWindow().startResizeDragging("North"); }} />
      <div className="resize-handle resize-s" onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); void getCurrentWindow().startResizeDragging("South"); }} />
      <div className="resize-handle resize-w" onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); void getCurrentWindow().startResizeDragging("West"); }} />
      <div className="resize-handle resize-e" onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); void getCurrentWindow().startResizeDragging("East"); }} />
      <div className="resize-handle resize-nw" onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); void getCurrentWindow().startResizeDragging("NorthWest"); }} />
      <div className="resize-handle resize-ne" onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); void getCurrentWindow().startResizeDragging("NorthEast"); }} />
      <div className="resize-handle resize-sw" onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); void getCurrentWindow().startResizeDragging("SouthWest"); }} />
      <div className="resize-handle resize-se" onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); void getCurrentWindow().startResizeDragging("SouthEast"); }} />
      <div className="title-bar">
        <div className="title-bar-drag" data-tauri-drag-region>
          <span className="title-bar-title" data-tauri-drag-region>Fartales</span>
        </div>
        <div className="title-bar-controls">
          <button className="tb-btn tb-min" onClick={() => getCurrentWindow().minimize()} title={tip("Свернуть")}>─</button>
          <button ref={maxBtnRef} className="tb-btn tb-max" onClick={() => getCurrentWindow().toggleMaximize()} title={tip("Развернуть")}>▢</button>
          <button className="tb-btn tb-close" onClick={() => void invoke("hide_main_window")} title={tip("Скрыть в трей")}>✕</button>
        </div>
      </div>
      <div className="app-body">
      {showSidebar && (
      <aside className={sidebarClass} style={sidebarStyle}>
        {navWide ? (
          <div className="sidebar-nav">
            {newNoteBtn}
            {treeNavBtn}
            {calNavBtn}
            {settingsNavBtn}
          </div>
        ) : (
          <div className="sidebar-nav stacked">
            <div className="nav-line">
              {newNoteBtn}
              {settingsNavBtn}
            </div>
            <div className="nav-line">
              {treeNavBtn}
              {calNavBtn}
            </div>
          </div>
        )}
        <div className="search-row">
          <input
            className="search-input"
            placeholder="Поиск заметок..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          {search && (
            <button
              className="search-clear"
              title={tip("Очистить поиск")}
              onClick={() => setSearch("")}
            >
              ✕
            </button>
          )}
        </div>
        <div className="tree-scroll" ref={scrollRef} onMouseDown={onSidebarMouseDown}>
          {search.trim() ? renderSearchResults() : renderTree("root", 0)}
        </div>
        <div className="sidebar-resizer" onMouseDown={onResizeDown} />
      </aside>
      )}
      {narrow && sidebarOpen && (
        <div
          className="sidebar-backdrop"
          onClick={() => setSidebarOpen(false)}
        />
      )}

      <main className="editor">
        {narrow && (
          <div className="mobile-bar">
            <button
              className="sidebar-toggle"
              title={tip("Меню")}
              onClick={() => setSidebarOpen((v) => !v)}
            >
              ☰
            </button>
          </div>
        )}
        {openTabs.length > 0 && (
          <div className="note-tabs-bar">
            {showTabArrows && (
              <button
                className="tab-scroll-btn"
                onClick={() => scrollTabs(-1)}
                title={tip("Прокрутить влево")}
              >
                ‹
              </button>
            )}
            <div className="note-tabs" ref={tabsRef}>
              {openTabs.map((id) => {
                const n = notes.find((x) => x.id === id);
                if (!n) return null;
                const isActive = view === "editor" && id === activeId;
                const isSecondary = view === "editor" && id === secondaryId;
                const tabStyle = {
                  transform: `translateX(${tabFx[id] ?? 0}px)`,
                  transition: tabAnim ? "transform 0.2s ease" : "none",
                  zIndex: dragId === id ? 5 : 1,
                };
                return (
                  <div
                    key={id}
                    data-id={id}
                    className={
                      "note-tab" +
                      (isActive ? " active" : "") +
                      (isSecondary ? " secondary" : "") +
                      (dragId === id ? " dragging" : "")
                    }
                    style={tabStyle}
                    onMouseDown={(e) => onTabMouseDown(e, id)}
                    onClick={() => {
                      if (draggedRef.current) {
                        draggedRef.current = false;
                        return;
                      }
                      setActiveId(id);
                      setView("editor");
                    }}
                  >
                    <span className="note-tab-title">
                      {n.title || "Без названия"}
                    </span>
                    <button
                      className="note-tab-split"
                      title={tip("Открыть во второй панели")}
                      onClick={(e) => {
                        e.stopPropagation();
                        openInSplit(id);
                      }}
                    >
                      ⧉
                    </button>
                    <button
                      className="note-tab-close"
                      title={tip("Закрыть вкладку")}
                      onClick={(e) => closeTab(id, e)}
                    >
                      ✕
                    </button>
                  </div>
                );
              })}
            </div>
            {showTabArrows && (
              <button
                className="tab-scroll-btn"
                onClick={() => scrollTabs(1)}
                title={tip("Прокрутить вправо")}
              >
                ›
              </button>
            )}
          </div>
        )}

        <div className="editor-content">
          {view === "editor" ? (
            activeNote ? (
              <div className="panes" ref={panesRef}>
                <div className="pane" style={leftPaneStyle}>
                  <NoteEditor
                    key={activeNote.id + ":" + restoreTick}
                    note={activeNote}
                    api={editorApi}
                    hints={hintsEnabled}
                    locked={!!activeNote.locked}
                    dragItemId={dragItemId}
                    reminders={reminders}
                    noteTitles={noteTitleById}
                  />
                </div>
                {secondaryNote && (
                  <>
                    <div className="pane-resizer" onMouseDown={onSplitResizeDown} />
                    <div className="pane">
                      <div className="pane-head">
                        <button onClick={closeSplit} title={tip("Закрыть вторую панель")}>
                          ✕ Закрыть сплит
                        </button>
                      </div>
                      <NoteEditor
                        key={secondaryNote.id + ":" + restoreTick}
                        note={secondaryNote}
                        api={editorApi}
                        hints={hintsEnabled}
                        locked={!!secondaryNote.locked}
                        dragItemId={dragItemId}
                        reminders={reminders}
                        noteTitles={noteTitleById}
                      />
                    </div>
                  </>
                )}
              </div>
            ) : (
              <div className="empty">Выбери заметку слева или создай новую</div>
            )
          ) : view === "tree" ? (
            <div className="tree-view">
              <div className="tree-count">Всего веток: {notes.length}</div>
              {notes.length ? (
                <TreeView notes={notes} activeId={null} onOpen={openNote} />
              ) : (
                <div className="empty">Заметок пока нет</div>
              )}
            </div>
          ) : (
            <CalendarView
              reminders={calReminders}
              hints={hintsEnabled}
              onOpen={openNote}
              onToggle={toggleReminderDone}
              onDelete={removeReminder}
              noteTitles={noteTitleById}
              onChangeDate={setReminderDate}
              onPlace={placeReminder}
            />
          )}
        </div>
      </main>

      {settingsOpen && (
        <div className="modal-overlay" onClick={() => setSettingsOpen(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2>Настройки</h2>
              <button className="icon-btn" onClick={() => setSettingsOpen(false)}>
                ✕
              </button>
            </div>
            <div className="setting-row">
              <label>Тема оформления</label>
              <div className="theme-options">
                {(["light", "dark", "system"] as Theme[]).map((t) => (
                  <button
                    key={t}
                    className={"theme-btn" + (theme === t ? " active" : "")}
                    onClick={() => setTheme(t)}
                  >
                    {t === "light"
                      ? "☀ Светлая"
                      : t === "dark"
                      ? "🌙 Тёмная"
                      : "🖥 Системная"}
                  </button>
                ))}
              </div>
            </div>
            <div className="setting-row">
              <label>Подсказки при наведении</label>
              <div className="theme-options">
                <button
                  className={"theme-btn" + (hintsEnabled ? " active" : "")}
                  onClick={() => setHintsEnabled(true)}
                >
                  Вкл
                </button>
                <button
                  className={"theme-btn" + (!hintsEnabled ? " active" : "")}
                  onClick={() => setHintsEnabled(false)}
                >
                  Выкл
                </button>
              </div>
            </div>
            <div className="setting-row">
              <label>Запуск вместе с Windows</label>
              <div className="path-display">
                Автозапуск отображается в разделе «Автозагрузка приложений» Диспетчера задач и может быть отключён там или здесь.
              </div>
              <div className="theme-options">
                <button
                  className={"theme-btn" + (startupEnabled ? " active" : "")}
                  disabled={startupBusy}
                  onClick={() => void toggleStartup()}
                >
                  {startupBusy ? "Подождите…" : startupEnabled ? "Включён" : "Выключен"}
                </button>
              </div>
            </div>
            <div className="setting-row">
              <label>Рабочее хранилище</label>
              <div className="storage-location-kind">
                {storagePath
                  ? "Выбранная папка для заметок и вложений"
                  : "Папка FartalesData рядом с приложением"}
              </div>
              <div className="path-display">
                {storagePath ?? internalStoragePath ?? "Определение пути…"}
              </div>
              <div className="storage-files-hint">
                <b>{NOTES_STORAGE_FILE}</b> — заметки ·{" "}
                <b>{REMINDERS_STORAGE_FILE}</b> — напоминания ·{" "}
                <b>attachments</b> — вложения
              </div>
              <div className="settings-buttons">
                <button className="settings-action" onClick={chooseStorageLocation}>
                  📁 Выбрать папку хранения
                </button>
                <button className="settings-action" onClick={importNotes}>
                  📥 Импортировать выбранные заметки
                </button>
                <button className="settings-action" onClick={beginExportSelection}>
                  🔐 Экспортировать выбранные заметки
                </button>
              </div>
            </div>
            <div className="setting-row">
              <label>Защита паролем</label>
              {passwordEnabled ? (
                <>
                  <div className="settings-buttons">
                    <button
                      className="settings-action"
                      onClick={disablePassword}
                    >
                      🔓 Отключить пароль
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <div className="path-display">
                    Без пароля локальные данные защищены только базовым ключом
                    приложения. Для настоящей защиты и экспорта с файлами
                    включите собственный пароль. Если забыть его, восстановить
                    заметки будет невозможно.
                  </div>
                  <input
                    className="pwd-input"
                    type="password"
                    placeholder="Придумайте пароль"
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                  />
                  <div className="settings-buttons">
                    <button
                      className="settings-action"
                      onClick={enablePassword}
                    >
                      🔒 Включить пароль
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {transferDialog && (
        <div className="modal-overlay" onClick={() => setTransferDialog(null)}>
          <div
            className="modal transfer-modal"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <h2>
                {transferDialog.mode === "export"
                  ? "Выбор заметок для экспорта"
                  : "Выбор заметок для импорта"}
              </h2>
              <button
                className="icon-btn"
                onClick={() => setTransferDialog(null)}
              >
                ✕
              </button>
            </div>
            <div className="transfer-actions">
              <button
                className="theme-btn"
                onClick={() =>
                  setTransferDialog((current) =>
                    current
                      ? {
                          ...current,
                          selected: current.notes.map((note) => note.id),
                        }
                      : current
                  )
                }
              >
                Выбрать все
              </button>
              <button
                className="theme-btn"
                onClick={() =>
                  setTransferDialog((current) =>
                    current ? { ...current, selected: [] } : current
                  )
                }
              >
                Снять выбор
              </button>
            </div>
            <div className="transfer-list">
              {transferDialog.notes.map((note) => (
                <div
                  className="transfer-note"
                  key={note.id}
                  onClick={() => toggleTransferNote(note.id)}
                  style={{
                    paddingLeft:
                      10 + transferNoteDepth(note, transferDialog.notes) * 16,
                  }}
                >
                  <UnifiedCheckbox
                    checked={transferDialog.selected.includes(note.id)}
                    ariaLabel={`Выбрать заметку ${note.title}`}
                    onChange={() => toggleTransferNote(note.id)}
                  />
                  <span className="transfer-note-title">{note.title}</span>
                </div>
              ))}
            </div>
            <div className="transfer-footer">
              <span>
                Выбрано: {transferDialog.selected.length} из {transferDialog.notes.length}
              </span>
              <div className="transfer-footer-buttons">
                <button
                  className="theme-btn"
                  onClick={() => setTransferDialog(null)}
                >
                  Отмена
                </button>
                <button
                  className="settings-action transfer-confirm"
                  onClick={() => void confirmTransferSelection()}
                >
                  {transferDialog.mode === "export" ? "Экспортировать" : "Импортировать"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {importRaw && (
        <div className="modal-overlay" onClick={() => setImportRaw(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2>Пароль файла</h2>
              <button className="icon-btn" onClick={() => setImportRaw(null)}>
                ✕
              </button>
            </div>
            <div className="setting-row">
              <div className="path-display">
                Этот файл зашифрован. Введите пароль, которым он защищён
                (любой, не обязательно совпадает с вашим).
              </div>
              <input
                className="pwd-input"
                type="password"
                autoFocus
                placeholder="Пароль файла"
                value={importPwd}
                onChange={(e) => {
                  setImportPwd(e.target.value);
                  setImportError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") confirmImport();
                }}
              />
              {importError && <div className="lock-error">{importError}</div>}
              <div className="settings-buttons">
                <button
                  className="settings-action"
                  onClick={() => confirmImport()}
                >
                  📥 Расшифровать и импортировать
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
      {ctxMenu && (
        <div
          className="ctx-overlay"
          onMouseDown={() => setCtxMenu(null)}
          onContextMenu={(e) => {
            e.preventDefault();
            setCtxMenu(null);
          }}
        >
          <div
            className="ctx-menu"
            style={ctxStyle}
            onMouseDown={(e) => e.stopPropagation()}
          >
            {ctxMenu.type === "text" ? (
              <>
                <button
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={ctxCopy}
                >
                  Копировать
                </button>
                <button
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={ctxCut}
                >
                  Вырезать
                </button>
                <button
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={ctxPaste}
                >
                  Вставить
                </button>
              </>
            ) : (
              <>
                <button
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => startRename(ctxMenu.noteId!)}
                >
                  Переименовать
                </button>
                <button
                  className="ctx-danger"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => askDeleteNote(ctxMenu.noteId!)}
                >
                  Удалить
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {confirmDeleteId && (
        <div
          className="modal-overlay"
          onClick={() => setConfirmDeleteId(null)}
        >
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2>Удалить заметку?</h2>
              <button
                className="icon-btn"
                onClick={() => setConfirmDeleteId(null)}
              >
                ✕
              </button>
            </div>
            <div className="setting-row">
              <div className="path-display">
                Заметка и все вложенные в неё подзаметки будут удалены без
                возможности восстановления.
              </div>
              <div className="confirm-buttons">
                <button
                  className="settings-action"
                  onClick={() => setConfirmDeleteId(null)}
                >
                  Отмена
                </button>
                <button
                  className="danger-btn"
                  onClick={() => {
                    deleteNote(confirmDeleteId!);
                    setConfirmDeleteId(null);
                  }}
                >
                  Удалить
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
      </div>
    </div>
  );
}

export default App;
