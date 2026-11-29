// 渠道出站媒体队列。
//
// 问题：渠道 Agent 的返回值只有 { text, sticker }，工具层无法直接把音频塞进
// 本轮回复。但工具（例如"把这首歌发到当前聊天"）确实需要在当前轮次产出一条
// 语音/文件。
//
// 做法：工具把待发送媒体按 conversationId 入队；dispatcher 在本轮 compose 之后、
// 发送之前取走队列内容，追加成 OutgoingPart。队列只在「渠道轮次活跃」时可用，
// 否则普通桌面会话调工具会写入永远没人消费的残留。
//
// 生命周期：一轮结束（成功/失败）必须 clearChannelTurn，避免跨轮串音。

export interface PendingChannelMedia {
  kind: "audio" | "file";
  /** 本地绝对路径（适配器负责上传） */
  filePath: string;
  /** 发送时的显示名（文件卡片用） */
  name?: string;
  mime?: string;
}

/** conversationId → 本轮待发送媒体 */
const pendingMedia = new Map<string, PendingChannelMedia[]>();
/** 当前处于渠道轮次的 conversationId */
const activeTurns = new Set<string>();
/** 最近开启的渠道轮次：工具侧 ID 与 dispatcher 侧不完全一致时用于回退对齐 */
let lastActiveConversationId: string | null = null;

export function beginChannelTurn(conversationId: string): void {
  if (!conversationId) return;
  activeTurns.add(conversationId);
  pendingMedia.delete(conversationId);
  lastActiveConversationId = conversationId;
}

export function isChannelTurnActive(conversationId: string | undefined): boolean {
  return !!conversationId && activeTurns.has(conversationId);
}

/**
 * 把工具侧传来的 conversationId 对齐到真正在跑的渠道轮次。
 *
 * 正常情况下两者相等（工具 ctx 的 conversationId 来自 options.conversationId，
 * 渠道侧就是 target.conversationId）。但工具运行在独立上下文里，一旦上游把
 * 会话 ID 做了归一化（例如空值回落 "default"），直接写入会得到一个永远没人
 * 消费的队列键。此时回退到最近开启的轮次，保证音频能随本轮发出。
 */
export function resolveChannelTurnKey(conversationId: string | undefined): string | null {
  if (conversationId && activeTurns.has(conversationId)) return conversationId;
  if (lastActiveConversationId && activeTurns.has(lastActiveConversationId)) {
    return lastActiveConversationId;
  }
  return null;
}

/**
 * 入队一条待发送媒体。
 * 返回 false 表示当前不是渠道轮次（调用方应告知模型"当前会话不能发媒体"）。
 */
export function enqueueChannelMedia(
  conversationId: string | undefined,
  item: PendingChannelMedia,
): boolean {
  if (!isChannelTurnActive(conversationId)) return false;
  const key = conversationId as string;
  const list = pendingMedia.get(key) ?? [];
  list.push(item);
  pendingMedia.set(key, list);
  return true;
}

/** 取走本轮队列（取完即清空）。 */
export function takeChannelMedia(conversationId: string): PendingChannelMedia[] {
  const list = pendingMedia.get(conversationId) ?? [];
  pendingMedia.delete(conversationId);
  return list;
}

/** 结束轮次：无论成功失败都清空，防止跨轮泄漏。 */
export function clearChannelTurn(conversationId: string): void {
  if (!conversationId) return;
  activeTurns.delete(conversationId);
  pendingMedia.delete(conversationId);
}
