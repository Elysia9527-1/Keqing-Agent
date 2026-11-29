import * as path from "node:path";
import { app } from "electron";
import type { MusicPaths } from "./paths";
import { MusicService } from "./music-service";
import { registerMusicIpcHandlers } from "./ipc-handlers";
import { QQMusicLoginService } from "./qq-login-service";
import { registerQQMusicIpcHandlers } from "./qq-ipc-handlers";
import { registerQQPlayerIpc, startQQPlayerAutoOpen } from "./qq-player-window";
import { buildMusicTools } from "../orchestrator/tools/music-tools";
import { toolRegistry } from "../orchestrator/tools/registry/tool-registry";
import type { MusicShutdownReport } from "./types";

export interface MusicBootstrap {
  service: MusicService;
  qqService: QQMusicLoginService;
  isShuttingDown(): boolean;
  shutdown(): Promise<MusicShutdownReport>;
}

export function bootstrapMusicService(paths: MusicPaths): MusicBootstrap {
  const service = new MusicService(paths);
  const ipcDisposer = registerMusicIpcHandlers(service);
  // QQ 音乐登录态与 qq-music MCP server 共用同一个 cookie 文件目录，
  // 在设置页扫码后，AI 工具侧无需再次登录。
  const qqService = new QQMusicLoginService(path.join(app.getPath("userData"), "music"));
  const qqIpcDisposer = registerQQMusicIpcHandlers(qqService);
  // QQ 音乐迷你播放器：IPC + 播放状态监听（AI 一开始放歌就自动弹出）
  const qqPlayerIpcDisposer = registerQQPlayerIpc();
  const stopQQPlayerAutoOpen = startQQPlayerAutoOpen();
  const tools = buildMusicTools(service);
  for (const tool of tools) toolRegistry.register(tool);
  // Do not start the music backend here.  It is connected lazily by the first
  // real music action (ensureReady) so an idle Keqing window never holds a
  // network session merely because the extension is installed.

  let shuttingDown = false;
  return {
    service,
    qqService,
    isShuttingDown: () => shuttingDown,
    shutdown: async () => {
      if (shuttingDown) {
        return {
          rootProcessPid: undefined,
          transportClosed: true,
          processTreeExited: true,
          runtimeRemoved: true,
        };
      }
      shuttingDown = true;
      const report = await service.shutdown();
      ipcDisposer();
      qqIpcDisposer();
      qqPlayerIpcDisposer();
      stopQQPlayerAutoOpen();
      for (const t of tools) toolRegistry.unregister(t.id);
      return report;
    },
  };
}
