import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import "../ui/theme";
import "./player.css";
import keqingAvatar from "../react/avatars/刻晴.png";

interface QQPlayerTrackInfo {
  name: string;
  singer: string;
  album: string;
  duration: number;
  songmid: string;
}

interface QQPlayerQueueInfo {
  name?: string;
  index?: number;
  total?: number;
  /** none / list / one */
  loop?: string;
  done?: boolean;
  tracks?: QQPlayerTrackInfo[];
}

interface QQPlayerViewState {
  active: boolean;
  finished: boolean;
  name: string;
  singer: string;
  album: string;
  songmid: string;
  elapsed: number;
  duration: number;
  paused: boolean;
  /** 当前曲目的 LRC；undefined 表示还没取到 */
  lyric?: string;
  queue?: QQPlayerQueueInfo;
}

interface QQPlayerApi {
  getState(): Promise<QQPlayerViewState>;
  action(action: string): Promise<{ ok: boolean; paused?: boolean; loop?: string }>;
  open(): Promise<boolean>;
  minimizeWindow(): void;
  closeWindow(): void;
  onState(handler: (state: QQPlayerViewState) => void): () => void;
}

const EMPTY_STATE: QQPlayerViewState = {  active: false,
  finished: false,
  name: "",
  singer: "",
  album: "",
  songmid: "",
  elapsed: 0,
  duration: 0,
  paused: false,
};

const LOOP_LABEL: Record<string, string> = {
  none: "顺序播放 · 点一下开列表循环",
  list: "列表循环 · 点一下切单曲循环",
  one: "单曲循环 · 点一下关循环",
};

function getApi(): QQPlayerApi | null {
  const bridge = (window as unknown as { qqMusic?: { player?: QQPlayerApi } }).qqMusic;
  return bridge?.player ?? null;
}

function formatTime(seconds: number): string {
  const value = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const minutes = Math.floor(value / 60);
  const rest = value % 60;
  return `${minutes}:${rest.toString().padStart(2, "0")}`;
}

interface LyricLine {
  time: number;
  text: string;
}

/** 解析 LRC：支持 [mm:ss.xx] / [mm:ss:xx]，以及一行挂多个时间标签。 */
function parseLrc(raw: string | undefined): LyricLine[] {
  if (!raw) return [];
  const tag = /\[(\d{1,2}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
  const lines: LyricLine[] = [];

  for (const rawLine of raw.split(/\r?\n/)) {
    const text = rawLine.replace(/\[[^\]]*\]/g, "").trim();
    if (!text) continue;

    tag.lastIndex = 0;
    let match: RegExpExecArray | null = tag.exec(rawLine);
    while (match) {
      const minutes = Number(match[1]);
      const seconds = Number(match[2]);
      const fraction = match[3] ? Number(match[3].padEnd(3, "0").slice(0, 3)) / 1000 : 0;
      lines.push({ time: minutes * 60 + seconds + fraction, text });
      match = tag.exec(rawLine);
    }
  }

  lines.sort((a, b) => a.time - b.time);
  return lines;
}

/** 当前该唱到第几行；前奏阶段返回 -1。 */
function activeLineIndex(lines: LyricLine[], elapsed: number): number {
  let index = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].time <= elapsed + 0.2) index = i;
    else break;
  }
  return index;
}

function IconPrev() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden>
      <path d="M7 5v14" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
      <path d="M19 6.5v11a.5.5 0 0 1-.77.42L10 12.42a.5.5 0 0 1 0-.84l8.23-5.5a.5.5 0 0 1 .77.42Z" fill="currentColor" />
    </svg>
  );
}

function IconNext() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden>
      <path d="M17 5v14" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
      <path d="M5 6.5v11a.5.5 0 0 0 .77.42L14 12.42a.5.5 0 0 0 0-.84L5.77 5.58A.5.5 0 0 0 5 6.5Z" fill="currentColor" />
    </svg>
  );
}

function IconPlay() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden>
      <path d="M8 5.5v13a.6.6 0 0 0 .92.5l10-6.5a.6.6 0 0 0 0-1l-10-6.5a.6.6 0 0 0-.92.5Z" fill="currentColor" />
    </svg>
  );
}

function IconPause() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden>
      <rect x="7" y="5" width="3.6" height="14" rx="1.4" fill="currentColor" />
      <rect x="13.4" y="5" width="3.6" height="14" rx="1.4" fill="currentColor" />
    </svg>
  );
}

function IconStop() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden>
      <rect x="6" y="6" width="12" height="12" rx="2.4" fill="currentColor" />
    </svg>
  );
}

function IconLoop({ mode }: { mode: string }) {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden>
      <path
        d="M4 9.5A4.5 4.5 0 0 1 8.5 5h7A4.5 4.5 0 0 1 20 9.5"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
      />
      <path
        d="M17.5 3.4 20 6l-2.5 2.6"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M20 14.5A4.5 4.5 0 0 1 15.5 19h-7A4.5 4.5 0 0 1 4 14.5"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
      />
      <path
        d="M6.5 20.6 4 18l2.5-2.6"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {mode === "one" ? (
        <text x="12" y="15.1" textAnchor="middle" fontSize="8.5" fontWeight="700" fill="currentColor">
          1
        </text>
      ) : null}
    </svg>
  );
}

function IconMinimize() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden>
      <path d="M6 12h12" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

function IconClose() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden>
      <path d="M7 7l10 10M17 7 7 17" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

function App() {
  const [state, setState] = useState<QQPlayerViewState>(EMPTY_STATE);
  const [busy, setBusy] = useState(false);
  const [listOpen, setListOpen] = useState(false);
  const currentItemRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const api = getApi();
    if (!api) return;

    let alive = true;
    void api.getState().then((next) => {
      if (alive && next) setState(next);
    });
    const off = api.onState((next) => {
      if (alive && next) setState(next);
    });

    return () => {
      alive = false;
      off();
    };
  }, []);

  const runAction = useCallback(async (action: string) => {    const api = getApi();
    if (!api) return;
    setBusy(true);
    try {
      const result = await api.action(action);
      if (action === "toggle" && result.ok && typeof result.paused === "boolean") {
        setState((prev) => ({ ...prev, paused: result.paused as boolean }));
      }
      if (action === "stop") {
        setState((prev) => ({ ...prev, active: false, paused: false }));
      }
      if (action === "cycleLoop" && result.ok && result.loop) {
        const nextLoop = result.loop;
        setState((prev) => ({
          ...prev,
          queue: prev.queue ? { ...prev.queue, loop: nextLoop } : prev.queue,
        }));
      }
    } finally {
      setBusy(false);
    }
  }, []);

  const jumpTo = useCallback(async (index: number) => {
    const api = getApi();
    if (!api) return;
    setBusy(true);
    try {
      await api.action(`playIndex:${index}`);
      setListOpen(false);
    } finally {
      setBusy(false);
    }
  }, []);

  const progress = state.duration > 0 ? Math.min(100, (state.elapsed / state.duration) * 100) : 0;
  const queue = state.queue;
  const tracks = queue?.tracks ?? [];
  const currentIndex = Math.max(0, (queue?.index ?? 1) - 1);
  const hasQueue = Boolean(queue && (queue.total ?? 0) > 0);
  const loopMode = queue?.loop === "list" || queue?.loop === "one" ? queue.loop : "none";
  const lyricLines = useMemo(() => parseLrc(state.lyric), [state.lyric]);
  const activeLine = useMemo(
    () => activeLineIndex(lyricLines, state.elapsed),
    [lyricLines, state.elapsed],
  );

  useEffect(() => {
    if (!state.active) setListOpen(false);
  }, [state.active]);

  useEffect(() => {
    if (!listOpen) return;
    const timer = window.setTimeout(() => {
      currentItemRef.current?.scrollIntoView({ block: "center", behavior: "smooth" });
    }, 80);
    return () => window.clearTimeout(timer);
  }, [listOpen, currentIndex]);

  return (
    <div className="qqp-shell">
      <div className="qqp-card">
        <div className="qqp-aura" aria-hidden />
        <div className="qqp-sparkles" aria-hidden>
          <span />
          <span />
          <span />
          <span />
          <span />
          <span />
        </div>
        <div className="qqp-bar">
          <span className="qqp-badge">
            <img className="qqp-badge__avatar" src={keqingAvatar} alt="" aria-hidden />
            <span className="qqp-badge__text">
              {state.active ? (state.paused ? "和你一起歇一会儿" : "刻晴陪你听") : "刻晴 · 播放器"}
            </span>
            <span className={`qqp-dot${state.active && state.paused ? " qqp-dot--paused" : ""}`} />
          </span>
          <div className="qqp-window-actions">
            <button
              type="button"
              className="qqp-window-btn"
              title="最小化"
              onClick={() => getApi()?.minimizeWindow()}
            >
              <IconMinimize />
            </button>
            <button
              type="button"
              className="qqp-window-btn"
              title="关闭"
              onClick={() => getApi()?.closeWindow()}
            >
              <IconClose />
            </button>
          </div>
        </div>

        {state.active ? (
          <>
            <div className="qqp-stage">
              <div className={`qqp-vinyl${state.paused ? "" : " is-spinning"}`}>
                <img className="qqp-vinyl__avatar" src={keqingAvatar} alt="刻晴" />
              </div>
              <span className="qqp-note qqp-note--1" aria-hidden>
                ♪
              </span>
              <span className="qqp-note qqp-note--2" aria-hidden>
                ♫
              </span>
              <span className="qqp-note qqp-note--3" aria-hidden>
                ♪
              </span>
            </div>

            <div className="qqp-meta">
              <p className="qqp-name" title={state.name}>
                {state.name || "未知曲目"}
              </p>
              <p className="qqp-singer" title={state.singer}>
                {[state.singer, state.album].filter(Boolean).join(" · ") || "—"}
              </p>
            </div>

            <div className="qqp-lyric">
              {lyricLines.length > 0 ? (
                <div
                  className="qqp-lyric__inner"
                  style={{ transform: `translateY(${-Math.max(0, activeLine) * 22}px)` }}
                >
                  {lyricLines.map((line, index) => (
                    <p
                      key={`${line.time}-${index}`}
                      className={`qqp-lyric__line${index === activeLine ? " is-active" : ""}`}
                    >
                      {line.text}
                    </p>
                  ))}
                </div>
              ) : (
                <span className="qqp-lyric__hint">
                  {state.lyric === undefined ? "歌词正在赶来…" : "这首歌没有歌词呀"}
                </span>
              )}
            </div>

            <div className="qqp-progress">
              <div className="qqp-track">
                <div className="qqp-track__fill" style={{ width: `${progress}%` }} />
              </div>
              <div className="qqp-times">
                <span>{formatTime(state.elapsed)}</span>
                <span>{state.duration > 0 ? formatTime(state.duration) : "--:--"}</span>
              </div>
            </div>

            <div className="qqp-controls">
              <button
                type="button"
                className="qqp-btn"
                title="上一首"
                disabled={busy}
                onClick={() => void runAction("prev")}
              >
                <IconPrev />
              </button>
              <button
                type="button"
                className="qqp-btn qqp-btn--primary"
                title={state.paused ? "继续播放" : "暂停"}
                disabled={busy}
                onClick={() => void runAction("toggle")}
              >
                {state.paused ? <IconPlay /> : <IconPause />}
              </button>
              <button
                type="button"
                className="qqp-btn"
                title="下一首"
                disabled={busy}
                onClick={() => void runAction("next")}
              >
                <IconNext />
              </button>
            </div>

            <div className="qqp-queue">
              {hasQueue ? (
                <button
                  type="button"
                  className={`qqp-queue__toggle${listOpen ? " is-open" : ""}`}
                  title={listOpen ? "收起播放列表" : "打开播放列表"}
                  onClick={() => setListOpen((prev) => !prev)}
                >
                  <span className="qqp-queue__name" title={queue?.name}>
                    {queue?.name || "播放列表"}
                  </span>
                  <span className="qqp-chip">
                    {queue?.index ?? 1}/{queue?.total ?? 0}
                  </span>
                  <span className="qqp-queue__caret" aria-hidden>
                    ▾
                  </span>
                </button>
              ) : (
                <span>单曲 · 人家陪着</span>
              )}
              {hasQueue ? (
                <button
                  type="button"
                  className={`qqp-loop${loopMode === "none" ? " is-off" : ""}${
                    loopMode === "one" ? " is-one" : ""
                  }`}
                  title={LOOP_LABEL[loopMode]}
                  disabled={busy}
                  onClick={() => void runAction("cycleLoop")}
                >
                  <IconLoop mode={loopMode} />
                </button>
              ) : null}
              <button
                type="button"
                className="qqp-btn"
                style={{ width: 28, height: 28, boxShadow: "none", background: "transparent" }}
                title="停止播放"
                disabled={busy}
                onClick={() => void runAction("stop")}
              >
                <IconStop />
              </button>
            </div>

            {listOpen && tracks.length > 0 && (
              <div className="qqp-list">
                <div className="qqp-list__head">
                  <span className="qqp-list__title">{queue?.name || "播放列表"}</span>
                  <span className="qqp-list__count">
                    {queue?.index ?? 1}/{queue?.total ?? tracks.length}
                  </span>
                  <button type="button" className="qqp-list__close" onClick={() => setListOpen(false)}>
                    收起
                  </button>
                </div>
                <div className="qqp-list__body">
                  {tracks.map((track, index) => (
                    <button
                      key={`${track.songmid || "track"}-${index}`}
                      ref={index === currentIndex ? currentItemRef : undefined}
                      type="button"
                      className={`qqp-item${index === currentIndex ? " is-current" : ""}`}
                      disabled={busy}
                      title={`切到第 ${index + 1} 首`}
                      onClick={() => void jumpTo(index)}
                    >
                      <span className="qqp-item__index">
                        {index === currentIndex ? "♪" : String(index + 1).padStart(2, "0")}
                      </span>
                      <span className="qqp-item__meta">
                        <span className="qqp-item__name" title={track.name}>
                          {track.name || "未知曲目"}
                        </span>
                        <span className="qqp-item__sub" title={track.singer}>
                          {[track.singer, track.album].filter(Boolean).join(" · ") || "—"}
                        </span>
                      </span>
                      <span className="qqp-item__time">
                        {track.duration > 0 ? formatTime(track.duration) : ""}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </>
        ) : (
          <div className="qqp-empty">
            <img className="qqp-empty__avatar" src={keqingAvatar} alt="刻晴" />
            <span className="qqp-empty__title">
              {state.finished ? "这一单放完啦" : "人家在这儿等你点歌"}
            </span>
            <span className="qqp-hint">
              {state.finished ? "要再来一首吗？我还坐在这儿呢♪" : "让刻晴放一首歌，窗子会自己亮起来♪"}
            </span>
          </div>
        )}
        <span className="qqp-sign" aria-hidden>
          Keqing ♪
        </span>
      </div>
    </div>
  );
}

const container = document.getElementById("keqing-qq-player-root");
if (!container) {
  throw new Error("Root element #keqing-qq-player-root not found");
}

createRoot(container).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
