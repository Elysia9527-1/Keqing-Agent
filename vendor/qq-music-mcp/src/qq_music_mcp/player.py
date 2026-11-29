"""用 mpv 播放 QQ 音乐直链，支持歌单自动连播。

不依赖 IPC：每次播放启动一个独立 mpv 进程。
进程 pid 与曲目信息写入状态文件，供 status 查询。
歌单连播由一个后台线程驱动：一首播完（mpv 退出）后自动取下一首的直链继续。

队列行为：
- play() 单曲播放会中断正在进行的连播；
- play_queue() 启动连播，遇到拿不到直链的曲目自动跳过；
- stop() 停止播放并结束队列；
- skip() 跳到下一首。
"""

from __future__ import annotations

import ctypes
import json
import os
import subprocess
import threading
import time

CREATE_NO_WINDOW = 0x08000000
DETACHED_PROCESS = 0x00000008

STATE_DIR = os.path.join(
    os.environ.get("APPDATA", os.path.expanduser("~")), "Cyrene", "music"
)
STATE_FILE = os.path.join(STATE_DIR, "qq-player.json")
# 可恢复会话：记录上次听到哪首、哪一秒（由播放器窗口写入）
SESSION_FILE = os.path.join(STATE_DIR, "qq-last-session.json")
# 当前曲目的歌词（LRC 原文），由后台线程按需拉取，播放器窗口轮询读取
LYRIC_FILE = os.path.join(STATE_DIR, "qq-lyric.json")

# 播放器窗口（Electron 主进程）通过这几个信号文件控制播放，无需与 MCP 建立 IPC：
#   写文件 = 发请求，下次轮询时消费并删除。
SKIP_SIGNAL = os.path.join(STATE_DIR, "qq-skip.signal")
PREV_SIGNAL = os.path.join(STATE_DIR, "qq-prev.signal")
STOP_SIGNAL = os.path.join(STATE_DIR, "qq-stop.signal")
# 播放器窗口点击列表里的某一首：文件内容为目标下标（0 起）
JUMP_SIGNAL = os.path.join(STATE_DIR, "qq-jump.signal")
# 播放器窗口打开时请求「接着上次听」：文件内容为上次的进度秒数
RESUME_SIGNAL = os.path.join(STATE_DIR, "qq-resume.signal")
# 播放器窗口打开时请求「播放松弛歌单」：文件内容为歌单 disstid
AUTOPLAY_SIGNAL = os.path.join(STATE_DIR, "qq-autoplay.signal")
# 播放器窗口切换循环模式：文件内容为 none / list / one
LOOP_SIGNAL = os.path.join(STATE_DIR, "qq-loop.signal")

# 循环模式：none=顺序播完就停，list=整单循环，one=单曲循环
LOOP_MODES = ("none", "list", "one")
DEFAULT_LOOP_MODE = "list"

# mpv 的 JSON IPC 命名管道：播放器窗口用它切换暂停/继续。
MPV_IPC_PIPE = r"\\.\pipe\cyrene-qq-mpv"

MPV_CANDIDATES = (
    os.environ.get("QQ_MUSIC_MPV", ""),
    r"I:\Cyrene-Agent\Cyrene-Agent\resources\bin\mpv\mpv.exe",
    r"C:\Program Files\mpv\mpv.exe",
    r"C:\Program Files (x86)\mpv\mpv.exe",
)

# 队列轮询间隔（秒）：用于感知 mpv 退出、停止请求与切歌请求
POLL_INTERVAL = 0.4

_proc_lock = threading.Lock()
_current_proc: subprocess.Popen | None = None
_loop_lock = threading.Lock()
_loop_mode = DEFAULT_LOOP_MODE

_queue_lock = threading.RLock()
_queue_stop: threading.Event | None = None
_queue_skip: threading.Event | None = None
_queue_thread: threading.Thread | None = None


def find_mpv() -> str | None:
    for p in MPV_CANDIDATES:
        if p and os.path.exists(p):
            return p
    from shutil import which

    return which("mpv")


def _pid_alive(pid) -> bool:
    try:
        pid = int(pid)
    except (TypeError, ValueError):
        return False
    if pid <= 0:
        return False

    import ctypes.wintypes as wt

    PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
    STILL_ACTIVE = 259

    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    k32.OpenProcess.restype = wt.HANDLE
    k32.OpenProcess.argtypes = [wt.DWORD, wt.BOOL, wt.DWORD]
    k32.GetExitCodeProcess.restype = wt.BOOL
    k32.GetExitCodeProcess.argtypes = [wt.HANDLE, ctypes.POINTER(wt.DWORD)]
    k32.CloseHandle.argtypes = [wt.HANDLE]

    handle = k32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
    if not handle:
        return False
    code = wt.DWORD()
    ok = k32.GetExitCodeProcess(handle, ctypes.byref(code))
    k32.CloseHandle(handle)
    return bool(ok) and code.value == STILL_ACTIVE


def _read_state() -> dict:
    try:
        with open(STATE_FILE, "r", encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def _write_state(state: dict) -> None:
    os.makedirs(STATE_DIR, exist_ok=True)
    tmp = STATE_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(state, f, ensure_ascii=False, indent=2)
    os.replace(tmp, STATE_FILE)


def _clear_state() -> None:
    try:
        os.remove(STATE_FILE)
    except OSError:
        pass


def _normalize_loop(value) -> str:
    """把 bool / 字符串规整成三种模式之一，陌生值回落到顺序播放。"""
    if isinstance(value, bool):
        return "list" if value else "none"
    text = str(value or "").strip().lower()
    return text if text in LOOP_MODES else "none"


def get_loop_mode() -> str:
    with _loop_lock:
        return _loop_mode


def set_loop_mode(mode) -> str:
    """切换循环模式，并同步进状态文件的队列信息，供播放器窗口显示。"""
    global _loop_mode
    normalized = _normalize_loop(mode)
    with _loop_lock:
        _loop_mode = normalized

    state = _read_state()
    queue = state.get("queue")
    if isinstance(queue, dict):
        queue = dict(queue)
        queue["loop"] = normalized
        state = dict(state)
        state["queue"] = queue
        try:
            _write_state(state)
        except OSError:
            pass
    return normalized


def cycle_loop_mode() -> str:
    """顺序 → 列表循环 → 单曲循环 → 顺序。"""
    current = get_loop_mode()
    index = LOOP_MODES.index(current) if current in LOOP_MODES else 0
    return set_loop_mode(LOOP_MODES[(index + 1) % len(LOOP_MODES)])


def read_session() -> dict:
    """读取「上次听到哪」的快照；没有或损坏时返回空 dict。"""
    try:
        with open(SESSION_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def clear_session() -> None:
    """丢弃可恢复会话（用户主动停止 / 曲目播完时调用）。"""
    try:
        os.remove(SESSION_FILE)
    except OSError:
        pass


def parse_seek(payload, default: float = 0.0) -> float:
    """解析恢复请求里的秒数；非法值回落到默认值。"""
    try:
        value = float(str(payload).strip())
    except (TypeError, ValueError):
        return default
    if value < 0 or value != value:  # 负值 / NaN 都当作无效
        return default
    return value


_lyric_provider = None


def set_lyric_provider(provider) -> None:
    """注册取歌词的函数（需要曲库接口，所以由 MCP 层提供）。"""
    global _lyric_provider
    _lyric_provider = provider


def _write_lyric(songmid: str, lrc: str) -> None:
    """把当前曲目的歌词写进独立文件，供播放器窗口轮询。"""
    if not songmid:
        return
    # 切歌太快时，旧曲的后台请求不要覆盖新曲的歌词
    if _read_state().get("songmid") != songmid:
        return
    tmp = LYRIC_FILE + ".tmp"
    try:
        os.makedirs(STATE_DIR, exist_ok=True)
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump({"songmid": songmid, "lrc": lrc or ""}, f, ensure_ascii=False)
        os.replace(tmp, LYRIC_FILE)
    except OSError:
        pass


def _refresh_lyric(songmid: str) -> None:
    if _lyric_provider is None:
        return
    try:
        lrc = _lyric_provider(songmid) or ""
    except Exception:  # noqa: BLE001 - 歌词拿不到不影响播放
        lrc = ""
    _write_lyric(songmid, lrc)


def _kick_lyric(songmid: str) -> None:
    """后台取歌词，不阻塞起播和切歌。"""
    if not songmid or _lyric_provider is None:
        return
    threading.Thread(
        target=_refresh_lyric,
        args=(songmid,),
        daemon=True,
        name="qq-music-lyric",
    ).start()


_resume_handler = None
_autoplay_handler = None
_control_thread: threading.Thread | None = None


def set_resume_handler(handler) -> None:
    """注册「接着上次听」的处理函数（需要曲库接口，所以由 MCP 层提供）。"""
    global _resume_handler
    _resume_handler = handler


def set_autoplay_handler(handler) -> None:
    """注册「打开就播默认歌单」的处理函数（需要曲库接口，所以由 MCP 层提供）。"""
    global _autoplay_handler
    _autoplay_handler = handler


def _control_loop() -> None:
    while True:
        payload = _consume_signal_payload(RESUME_SIGNAL)
        if payload is not None and _resume_handler is not None:
            try:
                _resume_handler(payload)
            except Exception:  # noqa: BLE001 - 恢复失败不应影响 MCP 主流程
                pass
        autoplay = _consume_signal_payload(AUTOPLAY_SIGNAL)
        if autoplay is not None and _autoplay_handler is not None:
            try:
                _autoplay_handler(autoplay)
            except Exception:  # noqa: BLE001 - 起播失败不应影响 MCP 主流程
                pass
        loop_mode = _consume_signal_payload(LOOP_SIGNAL)
        if loop_mode is not None:
            set_loop_mode(loop_mode)
        time.sleep(0.5)


def start_control_watcher() -> None:
    """常驻监听恢复信号：即使当前没有队列在播，也能接住「接着上次听」。"""
    global _control_thread
    if _control_thread is not None and _control_thread.is_alive():
        return
    _control_thread = threading.Thread(
        target=_control_loop, daemon=True, name="qq-music-control"
    )
    _control_thread.start()


def _consume_signal(path: str) -> bool:
    """信号文件存在即认为收到请求，删除后返回 True。"""
    try:
        os.remove(path)
        return True
    except OSError:
        return False


def _consume_signal_payload(path: str) -> str | None:
    """读取并删除带内容的信号文件；不存在或读不了时返回 None。"""
    try:
        with open(path, "r", encoding="utf-8") as f:
            payload = f.read().strip()
        os.remove(path)
        return payload
    except OSError:
        return None


def _spawn(url: str, title: str, volume: int = 70,
           start_at: float = 0.0) -> tuple[subprocess.Popen, str]:
    """启动一个 mpv 进程播放 url，返回 (proc, mpv_path)。

    start_at 大于 0 时用 mpv 的 --start 从指定秒数开始播放。
    """
    global _current_proc

    mpv = find_mpv()
    if not mpv:
        raise RuntimeError("找不到 mpv.exe，可用环境变量 QQ_MUSIC_MPV 指定路径")

    args = [
        mpv,
        "--no-video",
        "--force-window=no",
        "--really-quiet",
        f"--volume={max(0, min(130, int(volume)))}",
        "--cache=yes",
        "--cache-secs=30",
        # 播放器窗口通过这个命名管道切暂停/继续（不影响主流程）
        f"--input-ipc-server={MPV_IPC_PIPE}",
    ]
    if start_at and start_at > 0:
        args.append(f"--start={max(0.0, float(start_at)):.1f}")
    args.extend([f"--title={title}", url])
    proc = subprocess.Popen(
        args,
        creationflags=CREATE_NO_WINDOW | DETACHED_PROCESS,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        close_fds=True,
    )
    with _proc_lock:
        _current_proc = proc
    return proc, mpv


def _kill(proc: subprocess.Popen | None) -> bool:
    """结束一个 mpv 进程；返回它原本是否还活着。"""
    global _current_proc

    if proc is None:
        return False
    alive = proc.poll() is None
    if alive:
        try:
            proc.kill()
        except OSError:
            pass
        try:
            subprocess.run(
                ["taskkill", "/PID", str(int(proc.pid)), "/F"],
                capture_output=True,
                creationflags=CREATE_NO_WINDOW,
            )
        except OSError:
            pass
    with _proc_lock:
        if _current_proc is proc:
            _current_proc = None
    # 等进程真正退出，否则下一首启动时 mpv 的命名管道可能还被占着
    if alive:
        deadline = time.time() + 2.0
        while time.time() < deadline and proc.poll() is None:
            time.sleep(0.05)
    return alive


def _halt_queue() -> None:
    """请求连播线程退出，并结束当前曲目。"""
    global _queue_stop

    with _queue_lock:
        ev = _queue_stop
    if ev is not None:
        ev.set()
    with _proc_lock:
        proc = _current_proc
    _kill(proc)


def _title_of(item: dict) -> str:
    name = item.get("name") or item.get("songmid") or ""
    singer = item.get("singer") or ""
    return f"{name} - {singer}" if singer else name


def play(url: str, songmid: str, name: str, singer: str,
         album: str = "", duration: int = 0, volume: int = 70,
         start_at: float = 0.0) -> dict:
    """单曲播放，会中断正在进行的歌单连播；start_at 用于「接着上次听」。"""
    _halt_queue()

    title = f"{name} - {singer}" if singer else name
    proc, mpv = _spawn(url, title, volume, start_at=start_at)
    state = {
        "pid": proc.pid,
        "songmid": songmid,
        "name": name,
        "singer": singer,
        "album": album,
        "duration": duration,
        "started_at": time.time(),
        "mpv": mpv,
    }
    _write_state(state)
    _kick_lyric(songmid)
    return state


def _parse_jump_index(payload: str | None, total: int) -> int | None:
    """把跳转信号的文本解析成合法下标；非法、越界或缺失时返回 None。"""
    if payload is None:
        return None
    try:
        target = int(payload)
    except (TypeError, ValueError):
        return None
    if 0 <= target < total:
        return target
    return None


def _to_int(value, default: int = 0) -> int:
    """把接口给的时长等数值安全转成 int，异常值回落到默认值。"""
    try:
        return int(value or 0)
    except (TypeError, ValueError):
        return default


def _track_view(item: dict) -> dict:
    """写进状态文件的曲目摘要，供播放器窗口渲染列表。"""
    return {
        "name": item.get("name") or item.get("songmid") or "",
        "singer": item.get("singer", ""),
        "album": item.get("album", ""),
        "duration": _to_int(item.get("duration")),
        "songmid": item.get("songmid", ""),
    }


def _queue_worker(items: list[dict], resolve, volume: int, loop: bool,
                  playlist_name: str, start_index: int,
                  stop_ev: threading.Event, skip_ev: threading.Event,
                  started_ev: threading.Event, start_at: float = 0.0) -> None:
    idx = max(0, int(start_index))
    skipped: list[str] = []
    last_title = ""
    tracks = [_track_view(it) for it in items]
    # 只有第一首需要从上次的进度接着放，之后都从头开始
    pending_seek = max(0.0, float(start_at or 0.0))

    try:
        while not stop_ev.is_set():
            if idx >= len(items):
                if get_loop_mode() == "list" and items:
                    idx = 0
                    continue
                break

            item = items[idx]
            url = item.get("url") or ""
            if not url and resolve is not None:
                try:
                    info = resolve(item) or {}
                except Exception:  # noqa: BLE001 - 单曲取链失败不应终止整单
                    info = {}
                url = info.get("url") or ""

            name = item.get("name") or item.get("songmid") or ""
            if not url:
                skipped.append(name)
                idx += 1
                continue

            title = _title_of(item)
            try:
                proc, mpv = _spawn(url, title, volume, start_at=pending_seek)
                pending_seek = 0.0
            except Exception:  # noqa: BLE001
                skipped.append(name)
                idx += 1
                continue

            last_title = title
            _write_state({
                "pid": proc.pid,
                "songmid": item.get("songmid", ""),
                "name": name,
                "singer": item.get("singer", ""),
                "album": item.get("album", ""),
                "duration": item.get("duration", 0),
                "started_at": time.time(),
                "mpv": mpv,
                "queue": {
                    "name": playlist_name,
                    "index": idx + 1,
                    "total": len(items),
                    "loop": get_loop_mode(),
                    "skipped": skipped[-20:],
                    "tracks": tracks,
                },
            })
            started_ev.set()
            _kick_lyric(item.get("songmid", ""))

            # 等待这一首播完，同时消费播放器窗口发来的控制信号
            go_prev = False
            go_next = False
            go_to: int | None = None
            while proc.poll() is None:
                if stop_ev.is_set() or _consume_signal(STOP_SIGNAL):
                    stop_ev.set()
                    _kill(proc)
                    return
                if _consume_signal(PREV_SIGNAL):
                    go_prev = True
                    _kill(proc)
                    break
                if skip_ev.is_set() or _consume_signal(SKIP_SIGNAL):
                    skip_ev.clear()
                    go_next = True
                    _kill(proc)
                    break
                jump = _consume_signal_payload(JUMP_SIGNAL)
                if jump is not None:
                    target = _parse_jump_index(jump, len(items))
                    # 点到当前这首也重播：从头再来一遍
                    if target is not None:
                        go_to = target
                        _kill(proc)
                        break
                time.sleep(POLL_INTERVAL)

            if go_to is not None:
                idx = go_to
            elif go_prev:
                idx = max(0, idx - 1)
            elif go_next:
                idx += 1
            elif get_loop_mode() != "one":
                # 自然播完：单曲循环原地重播，其他模式进到下一首
                idx += 1
    finally:
        started_ev.set()
        if stop_ev.is_set():
            _clear_state()
        else:
            _write_state({
                "finished": True,
                "last": last_title,
                "queue": {
                    "name": playlist_name,
                    "index": min(idx, len(items)),
                    "total": len(items),
                    "loop": get_loop_mode(),
                    "done": True,
                    "skipped": skipped[-20:],
                    "tracks": tracks,
                },
            })
            # 整单播完就没有「接着听」的意义了
            clear_session()


def play_queue(items: list[dict], resolve=None, volume: int = 70,
               loop: bool | str | None = None, playlist_name: str = "",
               start_index: int = 0, start_at: float = 0.0) -> dict:
    """播放曲目队列并自动连播。

    items: 曲目 dict 列表（name/singer/album/duration/songmid）；
    resolve: 回调，输入曲目 dict，返回 {"url": ...}；为空时只播放 items 里已有的 url；
    loop: 循环模式 none / list / one；传 True/False 按旧语义映射；不传则沿用当前模式；
    start_index: 从第几首开始（0 起）；
    start_at: 第一首从第几秒开始放（恢复上次进度用）。
    """
    global _queue_stop, _queue_skip, _queue_thread

    if not items:
        raise ValueError("队列为空")

    _halt_queue()
    if loop is not None:
        set_loop_mode(loop)

    # 清掉上一轮残留的控制信号，避免新队列刚启动就被停掉
    for sig in (SKIP_SIGNAL, PREV_SIGNAL, STOP_SIGNAL, JUMP_SIGNAL):
        _consume_signal(sig)

    stop_ev = threading.Event()
    skip_ev = threading.Event()
    started_ev = threading.Event()

    with _queue_lock:
        _queue_stop = stop_ev
        _queue_skip = skip_ev
        thread = threading.Thread(
            target=_queue_worker,
            args=(items, resolve, volume, loop, playlist_name, start_index,
                  stop_ev, skip_ev, started_ev, start_at),
            daemon=True,
            name="qq-music-queue",
        )
        _queue_thread = thread

    thread.start()
    started_ev.wait(timeout=15)

    return {
        "started": True,
        "total": len(items),
        "index": max(0, int(start_index)),
        "playlist": playlist_name,
        "loop": get_loop_mode(),
    }


def skip() -> dict:
    """跳到队列里的下一首。"""
    with _queue_lock:
        skip_ev = _queue_skip
        stop_ev = _queue_stop

    if skip_ev is None or (stop_ev is not None and stop_ev.is_set()):
        return {"skipped": False}
    skip_ev.set()
    return {"skipped": True}


def stop() -> dict:
    state = _read_state()
    had = bool(state.get("pid")) or bool(state.get("finished"))
    _halt_queue()
    _clear_state()
    # 主动停止等于「不想听了」，下次打开播放器不该再自动续上
    clear_session()
    return {
        "stopped": had,
        "last": state.get("name") or state.get("last") or "",
    }


def status() -> dict:
    state = _read_state()
    if not state:
        return {"playing": False}

    if state.get("finished"):
        return {
            "playing": False,
            "finished": True,
            "last": state.get("last", ""),
            "queue": state.get("queue", {}),
        }

    if not _pid_alive(state.get("pid", 0)):
        _clear_state()
        return {"playing": False, "last": state.get("name", "")}

    elapsed = int(time.time() - float(state.get("started_at", time.time())))
    out = {
        "playing": True,
        "name": state.get("name", ""),
        "singer": state.get("singer", ""),
        "album": state.get("album", ""),
        "songmid": state.get("songmid", ""),
        "duration": state.get("duration", 0),
        "elapsed": elapsed,
    }
    queue = state.get("queue")
    if queue:
        out["queue"] = queue
    return out
