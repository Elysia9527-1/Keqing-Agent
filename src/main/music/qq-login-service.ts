import { BrowserWindow, session } from "electron";
import * as fs from "node:fs/promises";
import * as path from "node:path";

export interface QQMusicLoginStatus {
  /** 是否已持有可用的 QQ 音乐登录 cookie。 */
  signedIn: boolean;
  /** 登录账号 UIN（数字，未登录时为空字符串）。 */
  uin: string;
  /** cookie 文件最后写入时间（毫秒时间戳）。 */
  updatedAt: number | null;
  /** 当前是否有一个扫码登录窗口处于打开状态。 */
  loginInProgress: boolean;
}

const LOGIN_PARTITION = "persist:qqmusic-login";
const LOGIN_URL = "https://y.qq.com/portal/login.html";
const COOKIE_FILE_NAME = "qq-cookie.txt";
const POLL_INTERVAL_MS = 1000;
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;

type StatusListener = (status: QQMusicLoginStatus) => void;

/**
 * QQ 音乐扫码登录服务。
 *
 * 网易云走的是官方 OpenAPI 的二维码流程；QQ 音乐没有可直接调用的开放平台
 * 二维码接口，因此这里用 Electron 自己的 BrowserWindow 打开 QQ 音乐登录页，
 * 用户在窗口里扫码，登录成功后从该 session 取出 qm_keyst 等 cookie 落盘。
 * 落盘位置与 qq-music MCP server 读取的位置一致，两边的登录态天然共享。
 */
export class QQMusicLoginService {
  private loginWindow: BrowserWindow | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private deadlineTimer: NodeJS.Timeout | null = null;
  private readonly listeners = new Set<StatusListener>();

  constructor(private readonly cookieDir: string) {}

  get cookieFilePath(): string {
    return path.join(this.cookieDir, COOKIE_FILE_NAME);
  }

  onStatusChanged(listener: StatusListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async getStatus(): Promise<QQMusicLoginStatus> {
    const base = {
      loginInProgress: Boolean(this.loginWindow && !this.loginWindow.isDestroyed()),
    };
    try {
      const stat = await fs.stat(this.cookieFilePath);
      const raw = await fs.readFile(this.cookieFilePath, "utf8");
      const uin = extractUin(raw);
      const signedIn = raw.includes("qm_keyst=") || raw.includes("qqmusic_key=");
      return { signedIn, uin, updatedAt: stat.mtimeMs, ...base };
    } catch {
      return { signedIn: false, uin: "", updatedAt: null, ...base };
    }
  }

  /**
   * 打开登录窗口。窗口里加载的是 QQ 音乐官方登录页，用户用手机 QQ / 微信扫码。
   * 登录成功（出现 qm_keyst cookie）后自动落盘并关闭窗口。
   */
  async beginLogin(parent?: BrowserWindow | null): Promise<QQMusicLoginStatus> {
    if (this.loginWindow && !this.loginWindow.isDestroyed()) {
      this.loginWindow.focus();
      return this.getStatus();
    }

    await fs.mkdir(this.cookieDir, { recursive: true });

    const loginWindow = new BrowserWindow({
      width: 460,
      height: 720,
      parent: parent ?? undefined,
      modal: false,
      show: true,
      autoHideMenuBar: true,
      title: "QQ 音乐登录",
      backgroundColor: "#ffffff",
      webPreferences: {
        partition: LOGIN_PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    this.loginWindow = loginWindow;

    const cleanup = () => {
      this.stopPolling();
      if (this.loginWindow === loginWindow) this.loginWindow = null;
      if (!loginWindow.isDestroyed()) loginWindow.close();
      this.emitStatus();
    };

    loginWindow.on("closed", () => {
      this.stopPolling();
      if (this.loginWindow === loginWindow) this.loginWindow = null;
      this.emitStatus();
    });

    loginWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));

    try {
      await loginWindow.loadURL(LOGIN_URL);
    } catch {
      // 页面加载失败时保留窗口，让用户看到错误并手动重试。
    }

    const ses = session.fromPartition(LOGIN_PARTITION);
    this.pollTimer = setInterval(() => {
      void this.checkLoginCookies(ses, cleanup);
    }, POLL_INTERVAL_MS);

    this.deadlineTimer = setTimeout(() => {
      if (this.loginWindow === loginWindow) cleanup();
    }, LOGIN_TIMEOUT_MS);

    this.emitStatus();
    return this.getStatus();
  }

  async cancelLogin(): Promise<void> {
    this.stopPolling();
    if (this.loginWindow && !this.loginWindow.isDestroyed()) {
      this.loginWindow.close();
    }
    this.loginWindow = null;
    this.emitStatus();
  }

  /** 退出登录：删除本地 cookie，下次播放需要重新扫码。 */
  async logout(): Promise<void> {
    await this.cancelLogin();
    try {
      await fs.rm(this.cookieFilePath, { force: true });
    } catch {
      // 文件不存在时无需处理
    }
    this.emitStatus();
  }

  private async checkLoginCookies(
    ses: Electron.Session,
    onAuthenticated: () => void,
  ): Promise<void> {
    try {
      const cookies = await ses.cookies.get({});
      const scoped = cookies.filter((cookie) => {
        const domain = cookie.domain ?? "";
        return domain.includes("qq.com") || domain.includes("qqmusic");
      });
      const key = scoped.find(
        (cookie) => cookie.name === "qm_keyst" || cookie.name === "qqmusic_key",
      );
      if (!key || !key.value) return;

      const header = scoped
        .filter((cookie) => Boolean(cookie.name) && Boolean(cookie.value))
        .map((cookie) => `${cookie.name}=${cookie.value}`)
        .join("; ");

      await fs.mkdir(this.cookieDir, { recursive: true });
      await fs.writeFile(this.cookieFilePath, header, "utf8");
      onAuthenticated();
    } catch {
      // 轮询期间的偶发失败不打断登录流程，下一轮继续尝试。
    }
  }

  private stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.deadlineTimer) {
      clearTimeout(this.deadlineTimer);
      this.deadlineTimer = null;
    }
  }

  private emitStatus(): void {
    void this.getStatus().then((status) => {
      for (const listener of this.listeners) {
        try {
          listener(status);
        } catch {
          // 单个监听器异常不影响其他窗口
        }
      }
    });
  }
}

function extractUin(cookieHeader: string): string {
  // 常见形式：uin=o123456789; 或 p_uin=o123456789;
  const match = cookieHeader.match(/(?:^|;\s*)(?:p_)?uin=o?(\d+)/);
  return match?.[1] ?? "";
}
