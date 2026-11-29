# qq-music-mcp

Cyrene 的 QQ 音乐 MCP Server（stdio）。

## 能力

| 工具 | 作用 |
| --- | --- |
| `qq_music_search` | 搜索歌曲，返回 songmid |
| `qq_music_song_url` | 取播放直链 |
| `qq_music_play` | 按 songmid 播放（mpv） |
| `qq_music_play_by_name` | 按歌名搜索并播放第一首可播的 |
| `qq_music_stop` | 停止播放 |
| `qq_music_status` | 查询播放状态 |
| `qq_music_lyric` | 歌词（LRC） |
| `qq_music_toplist` | 排行榜 |
| `qq_music_playlist` | 歌单详情 |
| `qq_music_cookie_status` / `qq_music_set_cookie` | 会员 Cookie 配置 |

## 说明

- 免登录可搜索、取歌词、播放免费歌曲。
- VIP / 付费歌曲需要在 <APPDATA>\Cyrene\music\qq-cookie.txt 配置已登录 Cookie。
- 播放使用 Cyrene 自带的 mpv：`resources/bin/mpv/mpv.exe`，可用环境变量 `QQ_MUSIC_MPV` 覆盖。

## 开发

```bat
python -m venv .venv
.venv\Scripts\python -m pip install -U pip
.venv\Scripts\pip install -e .
```
