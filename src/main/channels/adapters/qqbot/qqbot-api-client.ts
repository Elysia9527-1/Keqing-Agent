// QQ 官方机器人（QQ 开放平台 API v2）REST 客户端。
//
// 职责：
//   1) access_token 生命周期管理（getAppAccessToken + 过期前刷新 + 并发去重）
//   2) 被动回复消息发送（/v2/users/{openid}/messages 与 /v2/groups/{group_openid}/messages）
//   3) 网关地址查询（GET /gateway）
//
// 协议要点（官方文档 bot.q.qq.com/wiki api-v2）：
//   - token 端点：POST https://bots.qq.com/app/getAppAccessToken {appId, clientSecret}
//     → {access_token, expires_in}（秒，一般 7200）。无需 Basic Auth。
//   - 业务 API base：https://api.sgroup.qq.com，鉴权头 `Authorization: QQBot <token>`。
//   - 2025-04-21 后官方不再提供主动推送，所有发送都必须携带 msg_id（被动回复）。
import * as fs from "node:fs";

export interface QqBotTokenProviderConfig {
  appId: string;
  clientSecret: string;
}

/** 可注入的 fetch（测试用）。签名与全局 fetch 一致。 */
export type QqBotFetch = (url: string, init?: RequestInit) => Promise<Response>;

const TOKEN_URL = "https://bots.qq.com/app/getAppAccessToken";
const API_BASE = "https://api.sgroup.qq.com";
/** token 过期前 5 分钟刷新，避免边界抖动 */
const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;

export interface QqBotSendTarget {
  /** private: 用户 openid；group: 群 openid */
  openid: string;
  chatType: "private" | "group";
}

export interface QqBotSendOptions {
  /** 被动回复必须携带的入站消息 id */
  msgId: string;
  /** 同一 msg_id 的第几次回复（1 起，单聊上限 4 / 群上限 5） */
  msgSeq: number;
}

export class QqBotApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: unknown,
  ) {
    super(message);
    this.name = "QqBotApiError";
  }
}

export class QqBotApiClient {
  private token: string = "";
  private tokenExpiresAt = 0;
  private tokenPromise: Promise<string> | null = null;

  constructor(
    private readonly config: QqBotTokenProviderConfig,
    private readonly fetchFn: QqBotFetch = (url, init) => fetch(url, init),
  ) {}

  /** 拿一个有效 token（过期前 5 分钟自动刷新；并发调用共享同一次刷新）。 */
  async getAccessToken(): Promise<string> {
    const now = Date.now();
    if (this.token && now < this.tokenExpiresAt - TOKEN_REFRESH_MARGIN_MS) {
      return this.token;
    }
    if (!this.tokenPromise) {
      this.tokenPromise = this.refreshToken().finally(() => {
        this.tokenPromise = null;
      });
    }
    return this.tokenPromise;
  }

  private async refreshToken(): Promise<string> {
    const res = await this.fetchFn(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        appId: this.config.appId,
        clientSecret: this.config.clientSecret,
      }),
    });
    if (!res.ok) {
      throw new QqBotApiError(`获取 access_token 失败 (HTTP ${res.status})`, res.status);
    }
    const data = (await res.json()) as { access_token?: string; expires_in?: string | number };
    if (!data.access_token) throw new QqBotApiError("access_token 响应缺少 access_token", 200);
    const expiresInSec = Number(data.expires_in ?? 7200);
    this.token = data.access_token;
    this.tokenExpiresAt = Date.now() + (Number.isFinite(expiresInSec) ? expiresInSec : 7200) * 1000;
    return this.token;
  }

  /** 查询 WebSocket 网关地址。 */
  async getGatewayUrl(): Promise<string> {
    const data = await this.request<{ url?: string }>("/gateway");
    if (!data.url) throw new QqBotApiError("gateway 响应缺少 url", 200);
    return data.url;
  }

  /**
   * 被动回复一条文本消息。
   * msg_type 0 = 文本。
   */
  async sendText(target: QqBotSendTarget, content: string, options: QqBotSendOptions): Promise<void> {
    await this.request(this.messagePath(target), {
      method: "POST",
      body: JSON.stringify({
        msg_type: 0,
        content,
        msg_id: options.msgId,
        msg_seq: options.msgSeq,
      }),
    });
  }

  /**
   * 上传本地文件到富媒体接口，返回可直接用于发消息的 file_info。
   *
   * 协议要点（官方富媒体接口是 JSON，不是 form-data）：
   *   - file_data 传 base64 字符串（本地文件用这条）；
   *   - 或只传 url，让平台侧去拉取公网文件；
   *   - 用 multipart/form-data 提交时服务端按 JSON 解析、找不到 file_data/url，
   *     会直接返回 HTTP 400 / code 40093006。
   *
   * file_type：1 图片 / 2 视频 / 3 语音（silk） / 4 文件。
   * 语音软限制 20MB（超限平台会降级为文件），硬限制 200MB。
   * srv_send_msg=false：只上传不发送，发送留给 sendMedia，才能受本端 seq 计数控制。
   */
  async uploadMedia(target: QqBotSendTarget, filePath: string, fileType: 1 | 2 | 3 | 4): Promise<string> {
    const buffer = fs.readFileSync(filePath);
    return this.postMediaFile(target, fileType, { file_data: buffer.toString("base64") });
  }

  /** 上传一份公网可访问的媒体（平台侧拉取），适合只有直链、本地没有副本的情况。 */
  async uploadMediaByUrl(target: QqBotSendTarget, url: string, fileType: 1 | 2 | 3 | 4): Promise<string> {
    return this.postMediaFile(target, fileType, { url });
  }

  private async postMediaFile(
    target: QqBotSendTarget,
    fileType: 1 | 2 | 3 | 4,
    payload: { file_data?: string; url?: string },
  ): Promise<string> {
    const token = await this.getAccessToken();
    const uploadPath = target.chatType === "group"
      ? `/v2/groups/${encodeURIComponent(target.openid)}/files`
      : `/v2/users/${encodeURIComponent(target.openid)}/files`;
    const res = await this.fetchFn(`${API_BASE}${uploadPath}`, {
      method: "POST",
      headers: {
        Authorization: `QQBot ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        file_type: fileType,
        srv_send_msg: false,
        ...payload,
      }),
    });
    if (!res.ok) {
      let detail = "";
      try {
        const body = (await res.json()) as { code?: unknown; message?: unknown };
        detail = body.message ? ` ${String(body.message)} (code ${String(body.code)})` : "";
      } catch {
        // 非 JSON 错误体，忽略
      }
      throw new QqBotApiError(`QQ Bot 富媒体上传失败 (HTTP ${res.status})${detail}`, res.status);
    }
    const data = (await res.json()) as { file_info?: string };
    if (!data.file_info) throw new QqBotApiError("富媒体上传响应缺少 file_info", 200);
    return data.file_info;
  }

  /** 用已上传的 file_info 被动回复一条媒体消息（msg_type 7）。 */
  async sendMedia(target: QqBotSendTarget, fileInfo: string, options: QqBotSendOptions): Promise<void> {
    await this.request(this.messagePath(target), {
      method: "POST",
      body: JSON.stringify({
        msg_type: 7,
        media: { file_info: fileInfo },
        msg_id: options.msgId,
        msg_seq: options.msgSeq,
      }),
    });
  }

  private messagePath(target: QqBotSendTarget): string {
    return target.chatType === "group"
      ? `/v2/groups/${encodeURIComponent(target.openid)}/messages`
      : `/v2/users/${encodeURIComponent(target.openid)}/messages`;
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const token = await this.getAccessToken();
    const res = await this.fetchFn(`${API_BASE}${path}`, {
      ...init,
      headers: {
        "Content-Type": "application/json",
        Authorization: `QQBot ${token}`,
        ...(init?.headers ?? {}),
      },
    });
    if (!res.ok) {
      let detail = "";
      try {
        const body = (await res.json()) as { code?: unknown; message?: unknown };
        detail = body.message ? ` ${String(body.message)} (code ${String(body.code)})` : "";
      } catch {
        // 非 JSON 错误体，忽略
      }
      throw new QqBotApiError(`QQ Bot API ${path} 失败 (HTTP ${res.status})${detail}`, res.status);
    }
    // 204 / 空 body 场景
    const text = await res.text();
    return (text ? JSON.parse(text) : {}) as T;
  }
}
