import { app, BrowserWindow, ipcMain, screen } from "electron";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { IPC } from "../../shared/ipc-channels";
import { isDev } from "../env";
import { getCurrentAppIconPath } from "../windows/window-state";

/**
 * QQ 音乐迷你播放器窗口。
 *
 * 数据来源：qq-music MCP 播放时写下的状态文件（%APPDATA%/Keqing/music/qq-player.json）。
 * 控制方式：
 *   - 下一首 / 上一首 / 停止 → 写信号文件，MCP 的连播线程轮询消费；
 *   - 暂停 / 继续 → mpv 的 JSON IPC 命名管道（见 vendor/qq-music-mcp/player.py）。
 *
 * 只要 MCP 开始播放（状态文件出现），窗口就自动弹出。用户手动关掉后，
 * 本轮播放不再打扰；下一次新的播放会话会重新弹。
 */

const STATE_FILE_NAME = "qq-player.json";
const SESSION_FILE_NAME = "qq-last-session.json";
const LYRIC_FILE_NAME = "qq-lyric.json";
const SIGNAL_SKIP = "qq-skip.signal";
const SIGNAL_PREV = "qq-prev.signal";
const SIGNAL_STOP = "qq-stop.signal";
const SIGNAL_JUMP = "qq-jump.signal";
const SIGNAL_RESUME = "qq-resume.signal";
const SIGNAL_AUTOPLAY = "qq-autoplay.signal";
const SIGNAL_LOOP = "qq-loop.signal";
/** 超过这个时间的会话不再自动续上（7 天） */
const SESSION_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;
/** 打开播放器时自动播放的歌单（放松（2））；留空则改回「接着上次听」 */
const AUTO_PLAYLIST_DISSTID = "8559048431";
const MPV_IPC_PIPE = "\\\\.\\pipe\\keqing-qq-mpv";

export interface QQPlayerTrackInfo {
  name: string;
  singer: string;
  album: string;
  /** 秒，0 表示未知 */
  duration: number;
  songmid: string;
}

export interface QQPlayerQueueInfo {
  name?: string;
  index?: number;
  total?: number;
  /** none / list / one */
  loop?: string;
  done?: boolean;
  skipped?: string[];
  tracks?: QQPlayerTrackInfo[];
}

export interface QQPlayerViewState {
  /** 有正在播放的曲目 */
  active: boolean;
  finished: boolean;
  name: string;
  singer: string;
  album: string;
  songmid: string;
  /** 秒 */
  elapsed: number;
  /** 秒，0 表示未知 */
  duration: number;
  paused: boolean;
  /** 当前曲目的 LRC 原文；没有歌词时为空串 */
  lyric?: string;
  queue?: QQPlayerQueueInfo;
}

/** 可恢复会话：上次听到哪首、第几秒（播放器窗口打开时据此续上）。 */
export interface QQPlayerSession {
  /** unix 秒 */
  savedAt: number;
  /** 上次听到第几秒 */
  position: number;
  songmid: string;
  name: string;
  singer: string;
  album: string;
  duration: number;
  queue?: QQPlayerQueueInfo;
}

const EMPTY_STATE: QQPlayerViewState = {
  active: false,
  finished: false,
  name: "",
  singer: "",
  album: "",
  songmid: "",
  elapsed: 0,
  duration: 0,
  paused: false,
};

let playerWindow: BrowserWindow | null = null;
let stateTimer: NodeJS.Timeout | null = null;
let autoOpenWatcher: fs.FSWatcher | null = null;
let autoOpenPoll: NodeJS.Timeout | null = null;
let sessionTimer: NodeJS.Timeout | null = null;
let userClosedThisSession = false;
let broadcastSeq = 0;
/** 上次写入进度快照的时间（unix 秒），用于节流 */
let lastSessionSaveAt = 0;
/** 主动停止后的一小段时间内不再写快照，避免把「已停」状态又存回去 */
let sessionMutedUntil = 0;

function musicDir(): string {
  return path.join(app.getPath("userData"), "music");
}

function stateFilePath(): string {
  return path.join(musicDir(), STATE_FILE_NAME);
}

function ensureMusicDir(): void {
  try {
    fs.mkdirSync(musicDir(), { recursive: true });
  } catch {
    // 目录创建失败时后续读写会自然报错，这里不额外打断流程
  }
}

function pidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

interface RawPlayerState {
  pid?: number;
  songmid?: string;
  name?: string;
  singer?: string;
  album?: string;
  duration?: number;
  started_at?: number;
  finished?: boolean;
  last?: string;
  queue?: QQPlayerQueueInfo;
}

function readRawState(): RawPlayerState | null {
  try {
    const text = fs.readFileSync(stateFilePath(), "utf8");
    const parsed = JSON.parse(text) as RawPlayerState;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function sessionFilePath(): string {
  return path.join(musicDir(), SESSION_FILE_NAME);
}

interface RawLyricState {
  songmid?: string;
  lrc?: string;
}

/** 读取当前曲目的歌词：undefined 表示还没取到，空串表示确实没有歌词。 */
function readLyricFor(songmid: string): string | undefined {
  if (!songmid) return undefined;
  try {
    const text = fs.readFileSync(path.join(musicDir(), LYRIC_FILE_NAME), "utf8");
    const parsed = JSON.parse(text) as RawLyricState;
    if (!parsed || parsed.songmid !== songmid) return undefined;
    return String(parsed.lrc ?? "");
  } catch {
    return undefined;
  }
}

/** 读取上次的进度快照；不存在或损坏时返回 null。 */
function readSession(): QQPlayerSession | null {
  try {
    const text = fs.readFileSync(sessionFilePath(), "utf8");
    const parsed = JSON.parse(text) as QQPlayerSession;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/** 原子写入进度快照，避免留下半截 JSON。 */
function writeSession(session: QQPlayerSession): void {
  ensureMusicDir();
  const tmp = `${sessionFilePath()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(session), "utf8");
    fs.renameSync(tmp, sessionFilePath());
  } catch {
    // 快照写失败不影响播放本身
  }
}

function clearSession(): void {
  try {
    fs.rmSync(sessionFilePath(), { force: true });
  } catch {
    // ignore
  }
}

function writeSignal(name: string, payload?: string): void {
  ensureMusicDir();
  try {
    fs.writeFileSync(path.join(musicDir(), name), payload ?? String(Date.now()), "utf8");
  } catch {
    // 写失败时控制按钮会表现为无响应，交由下次轮询重试
  }
}

/**
 * 通过 mpv 的 JSON IPC 管道批量发命令，返回每条命令的响应。
 * 复用同一条连接（mpv 的 IPC server 对并发连接并不总是友好）。
 * 管道不可用（mpv 未启动 / 尚未建好）时返回空数组。
 */
function mpvBatch(commands: unknown[][], timeoutMs = 700): Promise<Array<{ ok: boolean; data?: unknown }>> {
  return new Promise((resolve) => {
    const results: Array<{ ok: boolean; data?: unknown }> = [];
    let settled = false;
    let buffer = "";
    const socket = net.connect(MPV_IPC_PIPE);
    const finish = () => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(results);
    };

    socket.setTimeout(timeoutMs, finish);
    socket.on("connect", () => {
      commands.forEach((command, index) => {
        socket.write(`${JSON.stringify({ command, request_id: index + 1 })}\n`);
      });
    });
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (!line) continue;
        try {
          const message = JSON.parse(line) as { error?: string; data?: unknown };
          results.push({ ok: message.error === "success", data: message.data });
        } catch {
          // 忽略非 JSON 行
        }
      }
      if (results.length >= commands.length) finish();
    });
    socket.on("error", finish);
  });
}

/** 读取 mpv 的真实播放进度与暂停状态；失败时回落到状态文件时间戳。 */
async function enrichFromMpv(state: RawPlayerState): Promise<{ elapsed: number; duration: number; paused: boolean }> {
  const fallbackElapsed = Math.max(0, Math.floor(Date.now() / 1000 - Number(state.started_at ?? Date.now() / 1000)));
  const fallbackDuration = Number(state.duration ?? 0);

  const responses = await mpvBatch([
    ["get_property", "time-pos"],
    ["get_property", "pause"],
  ]);
  const [posRes, pauseRes] = responses;
  if (!posRes?.ok) {
    return { elapsed: fallbackElapsed, duration: fallbackDuration, paused: false };
  }

  const elapsed = Math.max(0, Math.round(Number(posRes.data ?? fallbackElapsed)));
  return {
    elapsed,
    duration: fallbackDuration,
    paused: Boolean(pauseRes?.ok ? pauseRes.data : false),
  };
}

/** 组装给渲染层的状态。 */
export async function readQQPlayerState(): Promise<QQPlayerViewState> {
  const raw = readRawState();
  if (!raw) return { ...EMPTY_STATE };

  if (raw.finished) {
    return {
      ...EMPTY_STATE,
      finished: true,
      name: String(raw.last ?? ""),
      queue: raw.queue,
    };
  }

  const pid = Number(raw.pid ?? 0);
  if (!pidAlive(pid)) return { ...EMPTY_STATE, queue: raw.queue };

  const timing = await enrichFromMpv(raw);
  return {
    active: true,
    finished: false,
    name: String(raw.name ?? ""),
    singer: String(raw.singer ?? ""),
    album: String(raw.album ?? ""),
    songmid: String(raw.songmid ?? ""),
    elapsed: timing.elapsed,
    duration: timing.duration,
    paused: timing.paused,
    lyric: readLyricFor(String(raw.songmid ?? "")),
    queue: raw.queue,
  };
}

/**
 * 把当前曲目和真实进度写成可恢复快照。
 * 由 5 秒心跳调用：mpv 还活着时才能读到 time-pos。
 */
async function persistCurrentSession(force = false): Promise<void> {
  if (Date.now() < sessionMutedUntil) return;

  const now = Math.floor(Date.now() / 1000);
  if (!force && now - lastSessionSaveAt < 4) return;

  const state = await readQQPlayerState();

  if (!state.active) {
    // mpv 已经退出：上次存档贴着结尾，说明是自然播完，别再续上
    const saved = readSession();
    if (saved && Number(saved.duration) > 0 && Number(saved.position) >= Number(saved.duration) - 5) {
      clearSession();
    }
    return;
  }

  if (!state.songmid && !state.name) return;

  lastSessionSaveAt = now;
  const queue = state.queue
    ? {
        name: state.queue.name,
        index: state.queue.index,
        total: state.queue.total,
        loop: state.queue.loop,
        tracks: state.queue.tracks,
      }
    : undefined;

  writeSession({
    savedAt: now,
    position: Math.max(0, Math.floor(state.elapsed)),
    songmid: state.songmid,
    name: state.name,
    singer: state.singer,
    album: state.album,
    duration: Math.max(0, Math.floor(state.duration)),
    queue,
  });
}

/**
 * 打开播放器时的起播策略：
 * - 已经在播：不打断；
 * - 配了默认歌单：每次从第一首开始播它（不沿用上次进度）；
 * - 否则：接着上次的曲目和进度。
 */
async function maybeStartOnOpen(): Promise<void> {
  const state = await readQQPlayerState();
  if (state.active) return;

  if (AUTO_PLAYLIST_DISSTID) {
    writeSignal(SIGNAL_AUTOPLAY, AUTO_PLAYLIST_DISSTID);
    return;
  }

  if (state.finished) return;

  const session = readSession();
  if (!session) return;

  const now = Math.floor(Date.now() / 1000);
  if (now - Number(session.savedAt || 0) > SESSION_MAX_AGE_SECONDS) {
    clearSession();
    return;
  }

  if (!session.songmid && !(session.queue?.tracks?.length ?? 0)) return;

  writeSignal(
    SIGNAL_RESUME,
    String(Math.max(0, Math.floor(Number(session.position) || 0))),
  );
}

/** 控制播放：next / prev / stop / toggle / cycleLoop / playIndex:<n>（点列表切到指定曲目）。 */
export async function performQQPlayerAction(
  action: string,
): Promise<{ ok: boolean; paused?: boolean; loop?: string }> {
  const jump = /^playIndex:(\d+)$/.exec(action);
  if (jump) {
    writeSignal(SIGNAL_JUMP, jump[1]);
    return { ok: true };
  }

  switch (action) {
    case "next":
      writeSignal(SIGNAL_SKIP);
      return { ok: true };
    case "prev":
      writeSignal(SIGNAL_PREV);
      return { ok: true };
    case "stop": {
      // 主动停止：丢掉可恢复会话，并暂时停写快照
      clearSession();
      sessionMutedUntil = Date.now() + 8000;
      const raw = readRawState();
      const pid = Number(raw?.pid ?? 0);
      // 先让连播线程自己收尾（它会清状态文件）；单曲播放没有线程消费信号，
      // 所以稍后再兜底结束进程，避免直接把 mpv 杀掉后队列误以为「这首播完了」。
      writeSignal(SIGNAL_STOP);
      await new Promise((resolve) => setTimeout(resolve, 900));
      if (pidAlive(pid)) {
        try {
          process.kill(pid);
        } catch {
          // 进程可能刚好退出
        }
      }
      return { ok: true };
    }
    case "toggle": {
      const [current] = await mpvBatch([["get_property", "pause"]]);
      if (!current?.ok) return { ok: false };
      const next = !Boolean(current.data);
      const [applied] = await mpvBatch([["set_property", "pause", next]]);
      return { ok: Boolean(applied?.ok), paused: next };
    }
    case "cycleLoop": {
      // 顺序 → 列表循环 → 单曲循环 → 顺序
      const order = ["none", "list", "one"];
      const state = await readQQPlayerState();
      const raw: unknown = state.queue?.loop;
      // 兼容旧状态文件里的 true/false
      const current =
        raw === "list" || raw === "one" ? raw : raw ? "list" : "none";
      const next = order[(order.indexOf(current) + 1) % order.length];
      writeSignal(SIGNAL_LOOP, next);
      return { ok: true, loop: next };
    }
    default:
      return { ok: false };
  }
}

function broadcastState(): void {
  if (!playerWindow || playerWindow.isDestroyed()) return;
  const seq = ++broadcastSeq;
  void readQQPlayerState().then((state) => {
    if (seq !== broadcastSeq) return;
    if (!playerWindow || playerWindow.isDestroyed()) return;
    playerWindow.webContents.send(IPC.QQ_PLAYER_STATE_CHANGED, state);
  });
}

function startStateTimer(): void {
  if (stateTimer) return;
  stateTimer = setInterval(broadcastState, 1000);
}

function stopStateTimer(): void {
  if (!stateTimer) return;
  clearInterval(stateTimer);
  stateTimer = null;
}

/** 打开（或聚焦）QQ 音乐播放器窗口。 */
export function createQQMusicPlayerWindow(options: { silent?: boolean } = {}): void {
  if (playerWindow && !playerWindow.isDestroyed()) {
    if (options.silent) {
      playerWindow.showInactive();
    } else {
      playerWindow.show();
      playerWindow.focus();
    }
    broadcastState();
    void maybeStartOnOpen();
    return;
  }

  const width = 380;
  const height = 520;
  const { workArea } = screen.getPrimaryDisplay();
  const x = Math.round(workArea.x + workArea.width - width - 32);
  const y = Math.round(workArea.y + workArea.height - height - 48);

  const window = new BrowserWindow({
    x,
    y,
    width,
    height,
    minWidth: width,
    minHeight: height,
    title: "Keqing · QQ 音乐",
    icon: getCurrentAppIconPath(),
    backgroundColor: "#00000000",
    autoHideMenuBar: true,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    webPreferences: {
      preload: path.join(app.getAppPath(), "dist", "preload", "preload", "index.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  playerWindow = window;

  if (isDev) {
    void window
      .loadURL("http://localhost:5173/qq-player/")
      .catch((error) => console.error("[QQPlayerWindow] loadURL failed:", error));
  } else {
    void window
      .loadFile(path.join(app.getAppPath(), "dist", "renderer", "qq-player", "index.html"))
      .catch((error) => console.error("[QQPlayerWindow] loadFile failed:", error));
  }

  window.once("ready-to-show", () => {
    if (!window.isDestroyed()) {
      if (options.silent) window.showInactive();
      else window.show();
    }
    broadcastState();
    // 窗口刚打开：若没有在播，就接着上次的曲目和进度继续
    void maybeStartOnOpen();
  });

  window.on("closed", () => {
    if (playerWindow === window) {
      playerWindow = null;
      userClosedThisSession = true;
      stopStateTimer();
    }
  });

  startStateTimer();
}

/**
 * 监听 MCP 写下的播放状态文件：一旦开始播放就自动弹出播放器。
 * 返回清理函数，供应用退出时释放 watcher。
 */
export function startQQPlayerAutoOpen(): () => void {
  ensureMusicDir();

  let lastKey = "";

  const tick = () => {
    const raw = readRawState();

    // 播放会话结束（状态文件被删 / 播完）→ 下一次播放允许重新自动弹出
    if (!raw || raw.finished) {
      userClosedThisSession = false;
      lastKey = "";
      return;
    }

    const pid = Number(raw.pid ?? 0);
    if (!pidAlive(pid)) return;

    const key = `${raw.songmid ?? ""}|${raw.name ?? ""}|${pid}`;
    if (key !== lastKey) {
      lastKey = key;
      if (!userClosedThisSession) {
        createQQMusicPlayerWindow({ silent: true });
      }
    }
  };

  try {
    autoOpenWatcher = fs.watch(musicDir(), (_event, filename) => {
      if (!filename || filename.toString() !== STATE_FILE_NAME) return;
      tick();
    });
    autoOpenWatcher.on("error", () => {
      // 目录被删等情况下退回轮询，不打断播放
    });
  } catch {
    // fs.watch 不可用时只依赖轮询
  }

  // 兜底轮询：Windows 上 fs.watch 偶尔丢事件，2 秒一次足够及时
  autoOpenPoll = setInterval(tick, 2000);
  tick();

  // 每 5 秒把真实进度存一份，关掉播放器或应用后还能接着听
  sessionTimer = setInterval(() => void persistCurrentSession(), 5000);
  void persistCurrentSession();

  return () => {
    if (autoOpenWatcher) {
      try {
        autoOpenWatcher.close();
      } catch {
        // ignore
      }
      autoOpenWatcher = null;
    }
    if (autoOpenPoll) {
      clearInterval(autoOpenPoll);
      autoOpenPoll = null;
    }
    if (sessionTimer) {
      clearInterval(sessionTimer);
      sessionTimer = null;
    }
    stopStateTimer();
  };
}

/** 注册播放器窗口 IPC，返回注销函数。 */
export function registerQQPlayerIpc(): () => void {
  const channels = [IPC.QQ_PLAYER_GET_STATE, IPC.QQ_PLAYER_ACTION, IPC.QQ_PLAYER_OPEN];

  ipcMain.handle(IPC.QQ_PLAYER_GET_STATE, async () => readQQPlayerState());
  ipcMain.handle(IPC.QQ_PLAYER_ACTION, async (_event, action: string) =>
    performQQPlayerAction(String(action ?? "")),
  );
  ipcMain.handle(IPC.QQ_PLAYER_OPEN, async () => {
    createQQMusicPlayerWindow();
    return true;
  });

  const onMinimize = () => playerWindow?.minimize();
  const onClose = () => playerWindow?.close();
  ipcMain.on(IPC.QQ_PLAYER_MINIMIZE, onMinimize);
  ipcMain.on(IPC.QQ_PLAYER_CLOSE, onClose);

  return () => {
    for (const channel of channels) {
      ipcMain.removeHandler(channel);
    }
    ipcMain.removeListener(IPC.QQ_PLAYER_MINIMIZE, onMinimize);
    ipcMain.removeListener(IPC.QQ_PLAYER_CLOSE, onClose);
  };
}
