"""QQ 音乐 MCP Server（FastMCP / stdio）。

给 Cyrene 提供：搜索、播放、停止、状态、歌词、榜单、歌单、会员 Cookie 配置。
"""

from __future__ import annotations

import os
import sys
import time

os.environ.setdefault("LOGURU_LEVEL", "WARNING")
os.environ.setdefault("CI", "true")

from fastmcp import FastMCP

from qq_music_mcp import api, player

mcp = FastMCP("QQ-Music-MCP")

TOPLIST_NAMES = {
    26: "热歌榜",
    4: "飙升榜",
    16: "新歌榜",
    62: "抖音热歌榜",
    27: "欧美热歌榜",
    58: "ACG 新歌榜",
}


def _fmt_song(index: int, s: dict) -> str:
    vip = " [VIP]" if s.get("need_vip") else ""
    dur = api.fmt_duration(s.get("duration", 0))
    return (
        f"{index}. {s['name']} - {s['singer']}{vip} | "
        f"专辑: {s.get('album') or '--'} | {dur} | mid={s['songmid']}"
    )


@mcp.tool(description="在 QQ 音乐搜索歌曲。返回歌曲名、歌手、专辑、时长、songmid（播放时要用的 ID）以及是否 VIP 曲目。")
def qq_music_search(keyword: str, limit: int = 10, page: int = 1) -> str:
    limit = max(1, min(30, int(limit)))
    page = max(1, int(page))
    songs = api.search(keyword, limit=limit, page=page)
    if not songs:
        return f"没有搜到「{keyword}」相关歌曲。"
    lines = [f"QQ 音乐搜索「{keyword}」，共 {len(songs)} 首："]
    lines.extend(_fmt_song(i + 1, s) for i, s in enumerate(songs))
    lines.append("提示：播放时把 mid 传给 qq_music_play；带 [VIP] 的需要配置会员 Cookie。")
    return "\n".join(lines)


@mcp.tool(description="获取 QQ 音乐某首歌的播放直链。需要传入搜索得到的 songmid。免费歌曲可直接拿到链接，VIP/付费歌曲需要先配置会员 Cookie。")
def qq_music_song_url(songmid: str) -> str:
    info = api.song_url(songmid.strip())
    if not info["url"]:
        if info.get("need_vip"):
            return (
                "这首歌是 VIP/付费曲目，当前未拿到播放链接。\n"
                "可以先用 qq_music_set_cookie 配置已登录 QQ 音乐的 Cookie，再来试。"
            )
        return f"没有拿到播放链接（result={info.get('result')}），可能已下架或受版权限制。"
    return f"播放直链：\n{info['url']}"


@mcp.tool(description="播放 QQ 音乐的一首歌。songmid 来自 qq_music_search 的结果。会自动结束上一首。")
def qq_music_play(songmid: str) -> str:
    songmid = songmid.strip()
    if not songmid:
        return "缺少 songmid，请先用 qq_music_search 搜索。"

    # vkey 接口不返回歌名，用详情接口补全
    name, singer, album, duration = songmid, "", "", 0
    try:
        detail = api.song_detail(songmid)
        if detail:
            name = detail.get("name") or songmid
            singer = detail.get("singer", "")
            album = detail.get("album", "")
            duration = detail.get("duration", 0)
    except Exception:
        pass

    info = api.song_url(songmid)
    if not info["url"]:
        if info.get("need_vip"):
            return "这首歌是 VIP/付费曲目，当前没有播放权限。配置会员 Cookie 后可以播放。"
        return f"拿不到播放链接（result={info.get('result')}），可能已下架或受版权限制。"

    try:
        player.play(info["url"], songmid, name, singer, album, duration)
    except Exception as exc:  # noqa: BLE001
        return f"播放失败：{exc}"
    return f"正在播放：{name}{(' - ' + singer) if singer else ''}"


@mcp.tool(description="按歌名直接播放 QQ 音乐。会搜索关键词并挑第一首能拿到链接的歌曲（跳过 VIP 曲目）。")
def qq_music_play_by_name(keyword: str) -> str:
    keyword = keyword.strip()
    if not keyword:
        return "请告诉我歌名或歌手。"
    songs = api.search(keyword, limit=10)
    if not songs:
        return f"没有搜到「{keyword}」。"

    skipped = []
    for s in songs:
        info = api.song_url(s["songmid"])
        if info["url"]:
            try:
                player.play(
                    info["url"], s["songmid"], s["name"], s["singer"],
                    s.get("album", ""), s.get("duration", 0),
                )
            except Exception as exc:  # noqa: BLE001
                return f"播放失败：{exc}"
            note = f"（跳过了 {len(skipped)} 首 VIP/无版权曲目）" if skipped else ""
            return f"正在播放：{s['name']} - {s['singer']}{note}"
        skipped.append(s["name"])

    return (
        f"「{keyword}」搜到的 {len(songs)} 首都拿不到播放链接，"
        "大多是 VIP/付费曲目。配置会员 Cookie 后可以再试。"
    )


@mcp.tool(description="停止 QQ 音乐播放（结束 mpv 进程）。")
def qq_music_stop() -> str:
    result = player.stop()
    if result["stopped"]:
        return "已停止播放。"
    return "当前没有在播放 QQ 音乐。"


@mcp.tool(description="查询 QQ 音乐当前播放状态：是否在播、曲目、已播放多久；连播时还包含队列进度（第几首/共几首）。")
def qq_music_status() -> str:
    st = player.status()
    if not st.get("playing"):
        queue = st.get("queue") or {}
        if st.get("finished") and queue:
            return (
                f"歌单「{queue.get('name') or '未命名'}」已播完"
                f"（共 {queue.get('total', '?')} 首）。（最后一首：{st.get('last', '')}）"
            )
        last = st.get("last")
        return f"没有在播放。（上一首：{last}）" if last else "当前没有在播放 QQ 音乐。"
    elapsed = api.fmt_duration(st.get("elapsed", 0))
    total = api.fmt_duration(st.get("duration", 0))
    queue = st.get("queue") or {}
    tail = ""
    if queue:
        loop = {"list": "，列表循环", "one": "，单曲循环"}.get(player.get_loop_mode(), "")
        tail = f"\n队列：{queue.get('name') or '未命名'} 第 {queue.get('index')}/{queue.get('total')} 首{loop}"
    return (
        f"正在播放：{st['name']} - {st['singer']}\n"
        f"进度：{elapsed} / {total}\n"
        f"songmid={st.get('songmid')}{tail}"
    )


@mcp.tool(description="获取 QQ 音乐某首歌的歌词（LRC 原文，含翻译如果有）。songmid 来自搜索结果。")
def qq_music_lyric(songmid: str) -> str:
    data = api.lyric(songmid.strip())
    lyric = (data.get("lyric") or "").strip()
    trans = (data.get("trans") or "").strip()
    if not lyric:
        return "这首歌没有取到歌词。"
    out = lyric
    if trans:
        out += "\n\n--- 翻译 ---\n" + trans
    if len(out) > 4000:
        out = out[:4000] + "\n...（歌词过长，已截断）"
    return out


@mcp.tool(description="获取 QQ 音乐排行榜。topid：26=热歌榜、4=飙升榜、16=新歌榜、62=抖音热歌榜、27=欧美热歌榜、58=ACG新歌榜。")
def qq_music_toplist(topid: int = 26, limit: int = 20) -> str:
    limit = max(1, min(50, int(limit)))
    try:
        data = api.toplist(topid=topid, limit=limit)
    except Exception as exc:  # noqa: BLE001
        return f"获取榜单失败：{exc}"
    if not data["songs"]:
        return "这个榜单没有取到歌曲。"
    name = data.get("name") or TOPLIST_NAMES.get(int(topid), f"榜单 {topid}")
    lines = [f"QQ 音乐 {name}（前 {len(data['songs'])} 首）："]
    lines.extend(_fmt_song(i + 1, s) for i, s in enumerate(data["songs"]))
    return "\n".join(lines)


@mcp.tool(description="获取 QQ 音乐歌单详情。disstid 是歌单链接里 id= 后面的数字。")
def qq_music_playlist(disstid: str, limit: int = 50) -> str:
    limit = max(1, min(200, int(limit)))
    try:
        data = api.playlist(disstid.strip(), limit=limit)
    except Exception as exc:  # noqa: BLE001
        return f"获取歌单失败：{exc}"
    if not data["songs"]:
        return "没有取到歌单内容，请确认 disstid 是否正确。"
    lines = [
        f"歌单：{data.get('name') or disstid}（共 {data.get('total', len(data['songs']))} 首，显示前 {len(data['songs'])} 首）"
    ]
    if data.get("creator"):
        lines.append(f"创建者：{data['creator']}")
    lines.extend(_fmt_song(i + 1, s) for i, s in enumerate(data["songs"]))
    return "\n".join(lines)


@mcp.tool(description="播放整个 QQ 音乐歌单并自动连播：一首播完自动接下一首，拿不到直链的曲目自动跳过。disstid 是歌单链接里 id= 后面的数字；start 从第几首开始（1 起）；limit 最多取多少首；loop=true 时整单循环。用户说「播放某个歌单」「连播」时用这个工具。")
def qq_music_play_playlist(disstid: str, start: int = 1, limit: int = 200, loop: bool = False) -> str:
    disstid = disstid.strip()
    if not disstid:
        return "缺少 disstid，请从歌单链接里取 id= 后面的数字。"
    limit = max(1, min(500, int(limit)))
    try:
        data = api.playlist(disstid, limit=limit)
    except Exception as exc:  # noqa: BLE001
        return f"获取歌单失败：{exc}"
    songs = data.get("songs") or []
    if not songs:
        return "没有取到歌单内容，请确认 disstid 是否正确。"

    start = max(1, min(len(songs), int(start)))
    name = data.get("name") or disstid
    try:
        player.play_queue(
            songs,
            resolve=lambda item: api.song_url(item["songmid"]),
            loop=bool(loop),
            playlist_name=name,
            start_index=start - 1,
        )
    except Exception as exc:  # noqa: BLE001
        return f"启动连播失败：{exc}"

    first = songs[start - 1]
    tail = "，整单循环" if loop else ""
    return (
        f"开始连播：{name}（共 {len(songs)} 首，从第 {start} 首开始{tail}）\n"
        f"第一首：{first['name']} - {first['singer']}\n"
        "一首播完会自动接下一首；qq_music_next 跳过当前，qq_music_stop 停止。"
    )


@mcp.tool(description="跳过当前曲目，播放连播队列里的下一首。")
def qq_music_next() -> str:
    result = player.skip()
    if not result.get("skipped"):
        return "当前没有正在连播的队列。"
    time.sleep(0.8)
    st = player.status()
    if st.get("playing"):
        queue = st.get("queue") or {}
        pos = f"（第 {queue.get('index')}/{queue.get('total')} 首）" if queue else ""
        return f"已跳到下一首：{st['name']} - {st['singer']}{pos}"
    return "已跳过当前曲目。"


def _resume_last_session(payload: str = "") -> dict:
    """读会话快照，重新取播放直链，从上次的位置接着放。

    由播放器窗口在打开时通过 qq-resume.signal 触发；payload 是上次的进度秒数。
    """
    session = player.read_session()
    if not session:
        return {"resumed": False}

    position = player.parse_seek(payload, 0.0)
    if position <= 0:
        position = player.parse_seek(session.get("position"), 0.0)

    duration = player.parse_seek(session.get("duration"), 0.0)
    # 差几秒就结束的曲目，从头放比卡在结尾自然
    if duration > 0 and position > duration - 10:
        position = 0.0

    queue = session.get("queue") or {}
    tracks = queue.get("tracks") or []
    if tracks:
        items = [
            {
                "songmid": t.get("songmid", ""),
                "name": t.get("name", ""),
                "singer": t.get("singer", ""),
                "album": t.get("album", ""),
                "duration": t.get("duration", 0),
            }
            for t in tracks
            if t.get("songmid")
        ]
        if items:
            try:
                index = int(queue.get("index") or 1) - 1
            except (TypeError, ValueError):
                index = 0
            index = max(0, min(len(items) - 1, index))
            player.play_queue(
                items,
                resolve=lambda item: api.song_url(item["songmid"]),
                loop=queue.get("loop"),
                playlist_name=queue.get("name") or "",
                start_index=index,
                start_at=position,
            )
            return {"resumed": True, "position": position}

    songmid = session.get("songmid") or ""
    if not songmid:
        return {"resumed": False}

    info = api.song_url(songmid)
    if not info.get("url"):
        player.clear_session()
        return {"resumed": False}

    player.play(
        info["url"],
        songmid,
        session.get("name", ""),
        session.get("singer", ""),
        session.get("album", ""),
        session.get("duration", 0),
        start_at=position,
    )
    return {"resumed": True, "position": position}


def _start_default_playlist(disstid: str = "") -> dict:
    """打开播放器时自动播放默认歌单：拉取曲目，从第一首开始。"""
    disstid = (disstid or "").strip()
    if not disstid:
        return {"started": False}

    try:
        data = api.playlist(disstid, limit=500)
    except Exception:  # noqa: BLE001
        return {"started": False}

    songs = data.get("songs") or []
    if not songs:
        return {"started": False}

    player.play_queue(
        songs,
        resolve=lambda item: api.song_url(item["songmid"]),
        playlist_name=data.get("name") or "",
        start_index=0,
    )
    return {"started": True, "name": data.get("name") or "", "total": len(songs)}


def _lyric_text(songmid: str) -> str:
    """给播放器窗口取歌词原文（LRC）；拿不到就返回空串，不打扰播放。"""
    if not songmid:
        return ""
    try:
        return api.lyric(songmid).get("lyric") or ""
    except Exception:  # noqa: BLE001
        return ""


@mcp.tool(description="查看 QQ 音乐会员 Cookie 的配置状态。配置后可以播放 VIP 歌曲、访问个人相关内容。")
def qq_music_cookie_status() -> str:
    st = api.cookie_status()
    if not st["configured"]:
        return (
            "还没有配置 QQ 音乐 Cookie。\n"
            f"配置文件位置：{st['cookie_file']}\n"
            "把浏览器里 y.qq.com 登录后的完整 Cookie 交给 qq_music_set_cookie 即可。"
        )
    return (
        "已配置 Cookie。\n"
        f"账号 UIN：{st['uin'] or '未识别'}\n"
        f"文件：{st['cookie_file']}（{st['length']} 字符）"
    )


@mcp.tool(description="保存 QQ 音乐会员 Cookie，用于播放 VIP 歌曲。cookie 从浏览器登录 y.qq.com 后的请求头里复制完整内容。")
def qq_music_set_cookie(cookie: str) -> str:
    cookie = cookie.strip()
    if len(cookie) < 20:
        return "这段内容看起来不像完整 Cookie，请从浏览器请求头里复制整段。"
    path = api.save_cookie(cookie)
    st = api.cookie_status()
    return f"Cookie 已保存到 {path}。识别到账号 UIN：{st['uin'] or '未识别'}。现在可以试播 VIP 歌曲了。"


# 播放器窗口打开时会写 qq-resume.signal / qq-autoplay.signal，这里常驻接住
player.set_resume_handler(_resume_last_session)
player.set_autoplay_handler(_start_default_playlist)
player.set_lyric_provider(_lyric_text)
player.start_control_watcher()


def main() -> None:
    mcp.run()


if __name__ == "__main__":
    main()
