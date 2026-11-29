// ── 工具：send_chat_audio ────────────────────────────────────
// 把一段音频发进「当前渠道会话」（QQ 群 / QQ 私聊）。
//
// 背景：渠道 Agent 的返回值只有 { text, sticker }，模型无法用普通回复附带音频。
// 本工具把音频文件写入 outbound-media-queue，dispatcher 在本轮发送前取走并
// 追加成 OutgoingPart，由适配器按自身能力转成平台消息。
//
// 典型链路：
//   qq_music_search → qq_music_song_url → send_chat_audio(url)
//
// 能力边界：
// - 只在渠道轮次内可用（桌面会话调用会明确拒绝，避免产生无人消费的残留）
// - 默认同时产出「语音条」和「整首音频文件」两份；平台语音条有时长上限时，
//   整首文件仍可完整收听
// - 单文件上限 20MiB（对齐 QQ 语音软限制）

import * as fs from "node:fs";
import * as path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { app } from "electron";
import type { ToolDefinition } from "../registry/tool-registry";
import type { ToolContext } from "../registry/tool-context";
import { enqueueChannelMedia, resolveChannelTurnKey } from "../../../channels/outbound-media-queue";

const execFileAsync = promisify(execFile);
const LOG_PREFIX = "[BuiltinTools]";
const MAX_BYTES = 20 * 1024 * 1024;
const IDLE_TIMEOUT_MS = 20_000;
const TRANSCODE_TIMEOUT_MS = 120_000;

function outboundDir(): string {
  const dir = path.join(app.getPath("userData"), "channels", "cache", "outbound");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** 定位打包内/开发目录里的 mpv（频道转码复用它的音频编码器）。 */
function resolveMpvBinary(): string | null {
  const candidates = [
    path.join(process.resourcesPath ?? "", "bin", "mpv", "mpv.exe"),
    path.join(app.getAppPath(), "resources", "bin", "mpv", "mpv.exe"),
  ];
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * 把任意音频转成 mp3。QQ 语音条对格式挑剔，m4a/aac 直链先转一道再尝试发语音条。
 * 失败就返回 null，调用方退回「只发文件」。
 */
async function transcodeToMp3(input: string, baseName: string): Promise<FetchedAudio | null> {
  const mpv = resolveMpvBinary();
  if (!mpv) return null;
  const output = path.join(outboundDir(), `${Date.now()}-${baseName}.mp3`);
  try {
    await execFileAsync(
      mpv,
      [input, `--o=${output}`, "--no-config", "--no-video", "--really-quiet"],
      { timeout: TRANSCODE_TIMEOUT_MS, windowsHide: true },
    );
    if (!fs.existsSync(output)) return null;
    const size = fs.statSync(output).size;
    if (!size) return null;
    if (size > MAX_BYTES) {
      fs.rmSync(output, { force: true });
      return null;
    }
    return { path: output, mime: "audio/mpeg", ext: ".mp3", voiceReady: true };
  } catch {
    return null;
  }
}

function safeName(title: string): string {
  const cleaned = title.replace(/[<>:"/\\|?*\r\n]+/g, "_").trim();
  return (cleaned || "audio").slice(0, 80);
}

interface FetchedAudio {
  path: string;
  mime: string;
  ext: string;
  /** QQ 语音条只收 silk/mp3/wav/ogg；m4a/aac 等只能当文件发 */
  voiceReady: boolean;
}

const VOICE_MIMES = new Set(["audio/mpeg", "audio/mp3", "audio/wav", "audio/x-wav", "audio/ogg"]);
const VOICE_EXTS = new Set([".mp3", ".wav", ".ogg", ".silk"]);

function pickExtension(mime: string, name: string): string {
  if (mime.includes("mpeg") || mime.includes("mp3")) return ".mp3";
  if (mime.includes("wav")) return ".wav";
  if (mime.includes("ogg")) return ".ogg";
  if (mime.includes("mp4") || mime.includes("m4a") || mime.includes("aac")) return ".m4a";
  const fromName = path.extname(name).toLowerCase();
  return [".mp3", ".wav", ".ogg", ".m4a", ".flac", ".aac"].includes(fromName) ? fromName : ".mp3";
}

async function downloadAudio(url: string, name: string): Promise<FetchedAudio> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), IDLE_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: ac.signal,
      headers: {
        "User-Agent": "Mozilla/5.0 (Keqing Agent) Chrome/120 Safari/537.36",
        Accept: "*/*",
      },
      redirect: "follow",
    });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    const declared = Number(res.headers.get("content-length") || 0);
    if (declared && declared > MAX_BYTES) throw new Error(`文件过大（${declared} 字节）`);

    const mime = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    const ext = pickExtension(mime, name);

    const reader = res.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      timer.refresh();
      total += value.byteLength;
      if (total > MAX_BYTES) throw new Error(`文件超过 ${MAX_BYTES} 字节上限`);
      chunks.push(Buffer.from(value));
    }
    const target = path.join(outboundDir(), `${Date.now()}-${safeName(name)}${ext}`);
    fs.writeFileSync(target, Buffer.concat(chunks, total));
    return {
      path: target,
      mime: mime || "audio/mpeg",
      ext,
      voiceReady: VOICE_MIMES.has(mime) || VOICE_EXTS.has(ext),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function executeSendChatAudio(
  args: Record<string, unknown>,
  ctx?: ToolContext,
): Promise<string> {
  const conversationId = resolveChannelTurnKey(ctx?.conversationId);
  if (!conversationId) {
    return "[错误] 当前不在渠道会话中（QQ 群/私聊）。send_chat_audio 只能把音频发进外部聊天，"
      + "桌面会话请改用本地播放。";
  }

  const url = String(args.url || "").trim();
  const filePath = String(args.filePath || "").trim();
  if (!url && !filePath) return "[错误] 需要提供 url 或 filePath";

  const title = String(args.title || "").trim();
  const wantVoice = args.asVoice !== false;
  const wantFile = args.asFile !== false;
  if (!wantVoice && !wantFile) return "[错误] asVoice 与 asFile 不能同时为 false";

  let audio: FetchedAudio;
  try {
    if (url) {
      if (!/^https?:\/\//i.test(url)) return "[错误] url 必须以 http:// 或 https:// 开头";
      audio = await downloadAudio(url, title || "audio");
    } else {
      if (!fs.existsSync(filePath)) return `[错误] 找不到音频文件：${filePath}`;
      const ext = path.extname(filePath).toLowerCase() || ".mp3";
      audio = {
        path: filePath,
        mime: ext === ".wav" ? "audio/wav" : ext === ".ogg" ? "audio/ogg" : "audio/mpeg",
        ext,
        voiceReady: VOICE_EXTS.has(ext),
      };
    }
    const size = fs.statSync(audio.path).size;
    if (size > MAX_BYTES) {
      return `[错误] 音频 ${(size / 1024 / 1024).toFixed(1)} MiB 超过上限 20 MiB`;
    }
    // m4a/aac 直链先转 mp3：平台语音条更认 mp3，转成功就顺带提升文件兼容性。
    // 转码失败不算错误，继续走「只发文件」。
    if (wantVoice && !audio.voiceReady) {
      const converted = await transcodeToMp3(
        audio.path,
        safeName(title || path.basename(audio.path, audio.ext)),
      );
      if (converted) {
        console.log(LOG_PREFIX, "send_chat_audio 已转码 mp3:", converted.path);
        audio = converted;
      }
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return `[错误] 音频获取失败: ${msg}`;
  }

  const displayName = `${safeName(title || path.basename(audio.path, audio.ext))}${audio.ext}`;
  const queued: string[] = [];
  const skipped: string[] = [];
  if (wantVoice) {
    if (!audio.voiceReady) {
      // m4a/aac 等格式平台语音条不收，宁可不发也不要发一条坏消息
      skipped.push(`语音条（${audio.ext} 格式不支持）`);
    } else if (enqueueChannelMedia(conversationId, { kind: "audio", filePath: audio.path, mime: audio.mime })) {
      queued.push("语音条");
    }
  }
  if (wantFile && enqueueChannelMedia(conversationId, {
    kind: "file",
    filePath: audio.path,
    name: displayName,
    mime: audio.mime,
  })) {
    queued.push("音频文件");
  }
  if (queued.length === 0) return `[错误] 入队失败${skipped.length ? `（${skipped.join("；")}）` : ""}`;

  console.log(LOG_PREFIX, "send_chat_audio 已入队:", queued.join(" + "), "->", audio.path);
  return `[send_chat_audio] 已排入本轮出站消息：${queued.join(" + ")}`
    + `${skipped.length ? `；跳过 ${skipped.join("、")}` : ""}`
    + `（${(fs.statSync(audio.path).size / 1024).toFixed(0)} KiB）。`
    + "请在回复里用一句话告诉用户已经发过去了，不要重复描述音频内容。";
}

export const sendChatAudioTool: ToolDefinition = {
  id: "send_chat_audio",
  name: "发送音频到当前聊天",
  description:
    "把一段音频发进当前外部聊天（QQ 群 / QQ 私聊），默认同时发一条语音条和一份完整音频文件。"
    + "只在渠道会话可用。\n\n"
    + "何时用：\n"
    + "- 用户在 QQ 群里说「播放某首歌」「放一首 X」——这里要优先用本工具，"
    + "因为用户要听的是群里的声音，不是你这台电脑的外放\n"
    + "- 用户要求「把这段声音发到群里」\n\n"
    + "典型流程：qq_music_search 找歌 → qq_music_song_url 拿直链 → 调本工具传 url 和 title\n\n"
    + "不要用于：\n"
    + "- 桌面会话（没有外部聊天目标）\n"
    + "- 拿到的是 m4a/aac 直链时：仍可传，本工具会自动只发文件、跳过语音条\n\n"
    + "参数：url（音频直链）或 filePath（本地音频路径），二选一；"
    + "title 用于文件显示名；asVoice / asFile 控制是否分别发送（默认都发）。",
  enabled: true,
  risk: "network",
  modes: ["chat", "work", "code", "learn"],
  needsContext: true,
  effectKind: "mutation" as const,
  verificationPolicy: "artifact" as const,
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", description: "音频直链（http/https）" },
      filePath: { type: "string", description: "本地音频文件绝对路径（与 url 二选一）" },
      title: { type: "string", description: "显示名，如歌名" },
      asVoice: { type: "boolean", description: "是否发送语音条，默认 true" },
      asFile: { type: "boolean", description: "是否发送完整音频文件，默认 true" },
    },
  },
  execute: executeSendChatAudio,
};
