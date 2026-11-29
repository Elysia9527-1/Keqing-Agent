"""QQ 音乐 Web 接口封装。

免登录即可搜索、取歌词、播放免费歌曲；
付费/会员歌曲需要用户在 qq-cookie.txt 里配置已登录的 Cookie。
"""

from __future__ import annotations

import json
import os
import re
import urllib.parse
import urllib.request

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

COOKIE_FILE = os.path.join(
    os.environ.get("APPDATA", os.path.expanduser("~")), "Cyrene", "music", "qq-cookie.txt"
)

TIMEOUT = 15


def load_cookie() -> str:
    try:
        with open(COOKIE_FILE, "r", encoding="utf-8") as f:
            return f.read().strip()
    except OSError:
        return ""


def save_cookie(cookie: str) -> str:
    os.makedirs(os.path.dirname(COOKIE_FILE), exist_ok=True)
    with open(COOKIE_FILE, "w", encoding="utf-8") as f:
        f.write(cookie.strip())
    return COOKIE_FILE


def cookie_status() -> dict:
    cookie = load_cookie()
    uin = _uin()
    return {
        "configured": bool(cookie),
        "uin": "" if uin == "0" else uin,
        "cookie_file": COOKIE_FILE,
        "length": len(cookie),
    }


def _uin() -> str:
    m = re.search(r"(?:^|;\s*)uin=o?(\d+)", load_cookie())
    return m.group(1) if m else "0"


def _headers(extra: dict | None = None) -> dict:
    h = {
        "User-Agent": UA,
        "Referer": "https://y.qq.com/",
        "Accept": "application/json, text/plain, */*",
    }
    cookie = load_cookie()
    if cookie:
        h["Cookie"] = cookie
    if extra:
        h.update(extra)
    return h


def _clean_json(raw: str):
    raw = raw.strip()
    if raw.startswith("callback("):
        raw = raw[len("callback("):].rstrip(");")
    if raw and not raw.startswith("{") and not raw.startswith("["):
        i, j = raw.find("{"), raw.rfind("}")
        if i >= 0 and j > i:
            raw = raw[i:j + 1]
    return json.loads(raw)


def _get(url: str, timeout: int = TIMEOUT):
    req = urllib.request.Request(url, headers=_headers())
    with urllib.request.urlopen(req, timeout=timeout) as r:
        raw = r.read().decode("utf-8", errors="replace")
    return _clean_json(raw)


def _post(url: str, body: dict, timeout: int = TIMEOUT):
    data = json.dumps(body).encode("utf-8")
    req = urllib.request.Request(
        url, data=data, headers=_headers({"Content-Type": "application/json"})
    )
    with urllib.request.urlopen(req, timeout=timeout) as r:
        raw = r.read().decode("utf-8", errors="replace")
    return _clean_json(raw)


def _song_item(song: dict) -> dict:
    return {
        "songmid": song.get("mid") or song.get("songmid") or song.get("songMid") or "",
        "name": song.get("name") or song.get("title") or song.get("songname") or "",
        "singer": "/".join(
            x.get("name", "") for x in (song.get("singer") or []) if isinstance(x, dict)
        ),
        "album": (song.get("album") or {}).get("name", "")
        or song.get("albumname", ""),
        "duration": song.get("interval") or song.get("duration") or 0,
        "need_vip": bool((song.get("pay") or {}).get("pay_play")),
    }


def search(keyword: str, limit: int = 10, page: int = 1) -> list[dict]:
    params = {
        "w": keyword,
        "format": "json",
        "n": str(limit),
        "p": str(page),
        "new_json": "1",
    }
    url = "https://c.y.qq.com/soso/fcgi-bin/client_search_cp?" + urllib.parse.urlencode(params)
    data = _get(url)
    songs = ((data.get("data") or {}).get("song") or {}).get("list") or []
    return [_song_item(s) for s in songs]


def song_url(songmid: str) -> dict:
    uin = _uin()
    body = {
        "req_0": {
            "module": "vkey.GetVkeyServer",
            "method": "CgiGetVkey",
            "param": {
                "guid": "10000",
                "songmid": [songmid],
                "songtype": [0],
                "uin": uin,
                "loginflag": 1,
                "platform": "20",
            },
        },
        "loginUin": uin,
        "comm": {"uin": uin, "format": "json", "ct": 24, "cv": 0},
    }
    resp = _post("https://u.y.qq.com/cgi-bin/musicu.fcg", body)
    data = (resp.get("req_0") or {}).get("data") or {}
    infos = data.get("midurlinfo") or []
    info = infos[0] if infos else {}
    purl = info.get("purl") or ""
    result = info.get("result")
    if not purl:
        return {"url": "", "result": result, "filename": info.get("filename", ""),
                "need_vip": result == 104003}
    sip = data.get("sip") or []
    base = sip[0] if sip else "http://aqqmusic.tc.qq.com/"
    return {
        "url": base.rstrip("/") + "/" + purl.lstrip("/"),
        "result": result,
        "filename": info.get("filename", ""),
        "need_vip": False,
    }


def song_detail(songmid: str) -> dict:
    body = {
        "req_1": {
            "module": "music.pf_song_detail_svr",
            "method": "get_song_detail",
            "param": {"song_mid": songmid},
        },
        "comm": {"uin": _uin(), "format": "json", "ct": 24, "cv": 0},
    }
    resp = _post("https://u.y.qq.com/cgi-bin/musicu.fcg", body)
    info = ((resp.get("req_1") or {}).get("data") or {}).get("track_info") or {}
    if not info:
        return {}
    return {
        "songmid": info.get("mid", songmid),
        "name": info.get("name", ""),
        "singer": "/".join(x.get("name", "") for x in info.get("singer") or []),
        "album": (info.get("album") or {}).get("name", ""),
        "duration": info.get("interval", 0),
    }


def lyric(songmid: str) -> dict:
    params = {
        "songmid": songmid,
        "format": "json",
        "nobase64": "1",
        "g_tk": "5381",
        "loginUin": _uin(),
        "hostUin": "0",
        "inCharset": "utf8",
        "outCharset": "utf-8",
        "notice": "0",
        "platform": "yqq.json",
        "needNewCode": "0",
    }
    url = "https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?" + urllib.parse.urlencode(params)
    data = _get(url)
    return {"lyric": data.get("lyric", ""), "trans": data.get("trans", "")}


def toplist(topid: int = 26, limit: int = 20) -> dict:
    params = {
        "topid": str(topid),
        "format": "json",
        "page": "detail",
        "type": "top",
        "song_begin": "0",
        "song_num": str(limit),
        "g_tk": "5381",
        "loginUin": _uin(),
        "hostUin": "0",
        "inCharset": "utf8",
        "outCharset": "utf-8",
        "notice": "0",
        "platform": "yqq.json",
        "needNewCode": "0",
    }
    url = "https://c.y.qq.com/v8/fcg-bin/fcg_v8_toplist_cp.fcg?" + urllib.parse.urlencode(params)
    data = _get(url)
    songs = []
    for item in data.get("songlist") or []:
        s = item.get("data") or {}
        songs.append(_song_item(s))
    topinfo = data.get("topinfo") or {}
    return {"name": topinfo.get("ListName", ""), "songs": songs}


def playlist(disstid: str, limit: int = 50) -> dict:
    params = {
        "type": "1",
        "json": "1",
        "utf8": "1",
        "onlysong": "0",
        "disstid": disstid,
        "format": "json",
    }
    url = "https://c.y.qq.com/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg?" + urllib.parse.urlencode(params)
    data = _get(url)
    cds = data.get("cdlist") or []
    if not cds:
        return {"name": "", "songs": []}
    cd = cds[0]
    songs = [_song_item(s) for s in (cd.get("songlist") or [])[:limit]]
    return {
        "name": cd.get("dissname", ""),
        "creator": (cd.get("creator") or {}).get("nick", ""),
        "total": cd.get("songnum", len(songs)),
        "songs": songs,
    }


def fmt_duration(seconds: int) -> str:
    seconds = int(seconds or 0)
    return f"{seconds // 60}:{seconds % 60:02d}"
