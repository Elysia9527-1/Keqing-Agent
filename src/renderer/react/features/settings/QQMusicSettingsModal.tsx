import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, Button, Modal, Spin } from "antd";
import { siQq } from "simple-icons";
import { BrandIcon } from "../../components/ui/BrandIcon";
import { useTranslation } from "../../i18n";

interface QQMusicLoginStatus {
  signedIn: boolean;
  uin: string;
  updatedAt: number | null;
  loginInProgress: boolean;
}

interface QQMusicApi {
  getStatus: () => Promise<QQMusicLoginStatus>;
  beginLogin: () => Promise<QQMusicLoginStatus>;
  cancelLogin: () => Promise<{ ok: boolean }>;
  logout: () => Promise<{ ok: boolean }>;
  onStateChanged?: (callback: (status: QQMusicLoginStatus) => void) => (() => void) | void;
  player?: {
    open: () => Promise<boolean>;
  };
}

function qqMusicApi(): QQMusicApi | undefined {
  return (window as Window & { qqMusic?: QQMusicApi }).qqMusic;
}

type BusyAction = "" | "login" | "cancel" | "logout" | "player";

export function QQMusicSettingsModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<QQMusicLoginStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<BusyAction>("");
  const [feedback, setFeedback] = useState<{ type: "success" | "error" | "info"; text: string } | null>(null);
  const pollTimer = useRef<number | null>(null);
  const active = useRef(false);

  const stopPolling = useCallback(() => {
    if (pollTimer.current !== null) window.clearInterval(pollTimer.current);
    pollTimer.current = null;
  }, []);

  const refresh = useCallback(async () => {
    const api = qqMusicApi();
    if (!api) return;
    try {
      const next = await api.getStatus();
      if (!active.current) return;
      setStatus(next);
      if (!next.loginInProgress) stopPolling();
    } catch {
      if (active.current) setFeedback({ type: "error", text: t("settingsPage.tools.qqMusicModal.statusFailed") });
    }
  }, [stopPolling, t]);

  useEffect(() => {
    if (!open) return;
    active.current = true;
    setLoading(true);
    setFeedback(null);
    const api = qqMusicApi();
    if (!api) {
      setLoading(false);
      setFeedback({ type: "error", text: t("settingsPage.tools.qqMusicModal.unavailable") });
      return () => { active.current = false; };
    }
    void api.getStatus()
      .then((next) => {
        if (!active.current) return;
        setStatus(next);
        if (next.loginInProgress) {
          pollTimer.current = window.setInterval(() => void refresh(), 1500);
        }
      })
      .catch(() => {
        if (active.current) setFeedback({ type: "error", text: t("settingsPage.tools.qqMusicModal.statusFailed") });
      })
      .finally(() => { if (active.current) setLoading(false); });

    const unsubscribe = api.onStateChanged?.((next) => {
      if (!active.current) return;
      setStatus(next);
      if (!next.loginInProgress) stopPolling();
    });

    return () => {
      active.current = false;
      stopPolling();
      if (typeof unsubscribe === "function") unsubscribe();
    };
  }, [open, refresh, stopPolling, t]);

  async function beginLogin() {
    const api = qqMusicApi();
    if (!api) return;
    setBusy("login");
    setFeedback({ type: "info", text: t("settingsPage.tools.qqMusicModal.openingWindow") });
    try {
      const next = await api.beginLogin();
      if (!active.current) return;
      setStatus(next);
      setFeedback({ type: "info", text: t("settingsPage.tools.qqMusicModal.waitingScan") });
      stopPolling();
      pollTimer.current = window.setInterval(() => void refresh(), 1500);
    } catch {
      if (active.current) setFeedback({ type: "error", text: t("settingsPage.tools.qqMusicModal.loginFailed") });
    } finally {
      setBusy("");
    }
  }

  async function endLogin(mode: "cancel" | "logout") {
    const api = qqMusicApi();
    if (!api) return;
    setBusy(mode);
    stopPolling();
    try {
      await (mode === "cancel" ? api.cancelLogin() : api.logout());
      setFeedback({
        type: "success",
        text: t(mode === "cancel" ? "settingsPage.tools.qqMusicModal.cancelled" : "settingsPage.tools.qqMusicModal.disconnected"),
      });
      await refresh();
    } catch {
      setFeedback({ type: "error", text: t("settingsPage.tools.qqMusicModal.actionFailed") });
    } finally {
      setBusy("");
    }
  }

  const signedIn = Boolean(status?.signedIn);
  const loggingIn = Boolean(status?.loginInProgress);

  async function openPlayer() {
    const api = qqMusicApi();
    if (!api?.player) {
      setFeedback({ type: "error", text: t("settingsPage.tools.qqMusicModal.unavailable") });
      return;
    }
    setBusy("player");
    try {
      await api.player.open();
      if (active.current) {
        setFeedback({ type: "success", text: t("settingsPage.tools.qqMusicModal.playerOpened") });
      }
    } catch {
      if (active.current) {
        setFeedback({ type: "error", text: t("settingsPage.tools.qqMusicModal.actionFailed") });
      }
    } finally {
      setBusy("");
    }
  }

  return <Modal
    open={open}
    onCancel={onClose}
    footer={null}
    width={520}
    destroyOnHidden
    rootClassName="cy-settings-music-modal"
    title={<span className="cy-settings-music-modal__title"><BrandIcon icon={siQq} size={22} label={t("settingsPage.tools.qqMusic")} />{t("settingsPage.tools.qqMusic")}</span>}
  >
    {loading ? <div className="cy-settings-loading"><Spin /></div> : <div className="cy-settings-music-modal__body">
      <p className="cy-settings-music-modal__intro">{t("settingsPage.tools.qqMusicModal.description")}</p>
      {feedback && <Alert showIcon type={feedback.type} message={feedback.text} />}
      <section className="cy-settings-music-modal__section">
        <h3>{t("settingsPage.tools.qqMusicModal.connectionTitle")}</h3>
        <div className="cy-settings-music-modal__connection">
          <span className={`cy-settings-music-modal__dot ${signedIn ? "is-connected" : ""}`} />
          <span>{signedIn
            ? t("settingsPage.tools.qqMusicModal.signedInAs", { uin: status?.uin || "-" })
            : loggingIn
              ? t("settingsPage.tools.qqMusicModal.waitingScanShort")
              : t("settingsPage.tools.qqMusicModal.signedOut")}</span>
          {signedIn
            ? <Button loading={busy === "logout"} disabled={Boolean(busy) && busy !== "logout"} onClick={() => void endLogin("logout")}>{t("settingsPage.tools.qqMusicModal.disconnect")}</Button>
            : loggingIn
              ? <Button loading={busy === "cancel"} disabled={Boolean(busy) && busy !== "cancel"} onClick={() => void endLogin("cancel")}>{t("settingsPage.tools.qqMusicModal.cancelLogin")}</Button>
              : <Button type="primary" loading={busy === "login"} disabled={Boolean(busy) && busy !== "login"} onClick={() => void beginLogin()}>{t("settingsPage.tools.qqMusicModal.scanLogin")}</Button>}
        </div>
        {loggingIn && <p className="cy-settings-music-modal__hint">{t("settingsPage.tools.qqMusicModal.windowHint")}</p>}
        {signedIn && status?.updatedAt && <p className="cy-settings-music-modal__hint">{t("settingsPage.tools.qqMusicModal.updatedAt", { time: new Date(status.updatedAt).toLocaleString() })}</p>}
      </section>
      <section className="cy-settings-music-modal__section">
        <h3>{t("settingsPage.tools.qqMusicModal.howTitle")}</h3>
        <p>{t("settingsPage.tools.qqMusicModal.howHint")}</p>
      </section>
      <section className="cy-settings-music-modal__section cy-settings-music-modal__player">
        <div>
          <h3>{t("settingsPage.tools.qqMusicModal.playerTitle")}</h3>
          <p>{t("settingsPage.tools.qqMusicModal.playerHint")}</p>
        </div>
        <Button loading={busy === "player"} disabled={Boolean(busy) && busy !== "player"} onClick={() => void openPlayer()}>
          {t("settingsPage.tools.qqMusicModal.openPlayer")}
        </Button>
      </section>
    </div>}
  </Modal>;
}
