import { BrowserWindow, ipcMain } from "electron";
import { IPC } from "../../shared/ipc-channels";
import type { QQMusicLoginService, QQMusicLoginStatus } from "./qq-login-service";

/**
 * QQ 音乐设置页用到的 IPC。与网易云的 registerMusicIpcHandlers 分开注册，
 * 因为 QQ 音乐只负责登录态，不参与主进程的播放队列。
 */
export function registerQQMusicIpcHandlers(service: QQMusicLoginService): () => void {
  const channels: string[] = [];

  ipcMain.handle(IPC.QQ_MUSIC_GET_STATUS, () => service.getStatus());
  channels.push(IPC.QQ_MUSIC_GET_STATUS);

  ipcMain.handle(IPC.QQ_MUSIC_BEGIN_LOGIN, async () => {
    const sender = BrowserWindow.getFocusedWindow();
    return service.beginLogin(sender);
  });
  channels.push(IPC.QQ_MUSIC_BEGIN_LOGIN);

  ipcMain.handle(IPC.QQ_MUSIC_CANCEL_LOGIN, async () => {
    await service.cancelLogin();
    return { ok: true };
  });
  channels.push(IPC.QQ_MUSIC_CANCEL_LOGIN);

  ipcMain.handle(IPC.QQ_MUSIC_LOGOUT, async () => {
    await service.logout();
    return { ok: true };
  });
  channels.push(IPC.QQ_MUSIC_LOGOUT);

  const disposeStatus = service.onStatusChanged((status: QQMusicLoginStatus) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send(IPC.QQ_MUSIC_STATE_CHANGED, status);
      }
    }
  });

  return () => {
    for (const channel of channels) ipcMain.removeHandler(channel);
    disposeStatus();
  };
}
