"""打开 Edge 扫码登录 QQ 音乐，登录成功后把 Cookie 写入 qq-cookie.txt。

用法：python scan_login.py
窗口会保持打开，请在 5 分钟内用手机 QQ 或微信扫码。
"""

from __future__ import annotations

import os
import sys
import time

from playwright.sync_api import sync_playwright

APP_DATA = os.environ.get("APPDATA", os.path.expanduser("~"))
STATE_DIR = os.path.join(APP_DATA, "Cyrene", "music")
COOKIE_FILE = os.path.join(STATE_DIR, "qq-cookie.txt")
PROFILE_DIR = os.path.join(STATE_DIR, "edge-qq-login")

KEY_COOKIES = ("qm_keyst", "qqmusic_key", "qqmusic_key_name")
TIMEOUT_SECONDS = 300


def log(msg: str) -> None:
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


def click_login(page) -> None:
    candidates = [
        "#loginBtn",
        ".login__btn",
        "text=登录",
        "a:has-text('登录')",
        "button:has-text('登录')",
    ]
    for sel in candidates:
        try:
            el = page.query_selector(sel)
            if el and el.is_visible():
                el.click(timeout=3000)
                log(f"已点击登录入口：{sel}")
                return
        except Exception:
            continue
    log("没有自动点到登录按钮，请在窗口里手动点「登录」")


def cookie_header(cookies: list[dict]) -> str:
    return "; ".join(f"{c['name']}={c['value']}" for c in cookies if c.get("name"))


def main() -> int:
    os.makedirs(STATE_DIR, exist_ok=True)
    log("启动 Edge，准备打开 QQ 音乐…")

    with sync_playwright() as p:
        ctx = p.chromium.launch_persistent_context(
            PROFILE_DIR,
            channel="msedge",
            headless=False,
            args=["--start-maximized", "--disable-blink-features=AutomationControlled"],
            no_viewport=True,
        )
        page = ctx.pages[0] if ctx.pages else ctx.new_page()
        page.goto("https://y.qq.com/", wait_until="domcontentloaded", timeout=60000)
        log("页面已打开，等待加载…")
        time.sleep(3)
        click_login(page)
        log("请用手机扫码登录（窗口不要关），最长等待 5 分钟")

        deadline = time.time() + TIMEOUT_SECONDS
        last_state = ""
        while time.time() < deadline:
            time.sleep(2)
            try:
                cookies = ctx.cookies()
            except Exception as exc:  # noqa: BLE001
                log(f"读取 Cookie 失败：{exc}")
                break
            names = {c["name"] for c in cookies}
            if any(k in names for k in KEY_COOKIES):
                header = cookie_header(cookies)
                with open(COOKIE_FILE, "w", encoding="utf-8") as f:
                    f.write(header)
                log(f"登录成功，已写入 {len(header)} 字符的 Cookie")
                log(f"文件：{COOKIE_FILE}")
                time.sleep(1)
                ctx.close()
                return 0
            if "uin" in names and last_state != "uin":
                last_state = "uin"
                log("检测到 QQ 账号信息，正在等待音乐 Cookie 同步…")

        log("超时或未检测到登录状态")
        try:
            ctx.close()
        except Exception:
            pass
        return 1


if __name__ == "__main__":
    sys.exit(main())
