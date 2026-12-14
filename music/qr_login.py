#!/usr/bin/env python3
"""网易云扫码登录：拿一份新的 NETEASE_COOKIE 写进 .env。

为什么需要它：bridge 只读 .env 里的 cookie，那份会过期；而客户端自己维护的
登录态是独立的、且它的 Cookies 用自定义密钥加密，取不出来。所以最简单的
"续命"方式就是扫一次码，由本脚本把新 cookie 落盘。

流程（与网页版一致的三个接口）：
  1. POST /api/login/qrcode/unikey?type=1   拿 unikey
  2. 二维码内容 = https://music.163.com/login?codekey=<unikey>
  3. GET  /api/login/qrcode/client/login?key=<unikey>&type=1  轮询
       code 800 二维码过期 | 801 等待扫码 | 802 已扫待确认 | 803 成功
  4. 803 时 Set-Cookie 里就是登录态，写回 .env 的 NETEASE_COOKIE / NETEASE_CSRF

安全：cookie 值只在内存里拼、只写 .env，不打印、不落日志。
"""
import http.cookiejar
import json
import os
import sys
import time
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
ENV_PATH = os.path.join(HERE, ".env")
QR_PATH = os.path.join(HERE, "qr-login.png")

API = "https://music.163.com"
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/125.0 Safari/537.36")

jar = http.cookiejar.CookieJar()
opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))


def _req(path, method="GET", timeout=15):
    """带重试：短时间内连续请求时，网易云偶尔直接掐 TLS（SSLEOFError）。"""
    last = None
    for attempt in range(4):
        req = urllib.request.Request(
            API + path,
            data=b"" if method == "POST" else None,
            headers={"User-Agent": UA, "Referer": API + "/", "Origin": API},
            method=method,
        )
        try:
            with opener.open(req, timeout=timeout) as resp:
                return json.loads(resp.read().decode("utf-8", "replace"))
        except Exception as e:  # noqa: BLE001
            last = e
            time.sleep(1.5 * (attempt + 1))
    raise last


def write_env(cookie_header, csrf):
    """只改这两个键，其余行原样保留。"""
    lines = []
    if os.path.exists(ENV_PATH):
        with open(ENV_PATH, encoding="utf-8") as f:
            lines = f.read().splitlines()
    out, seen_cookie, seen_csrf = [], False, False
    for line in lines:
        if line.startswith("NETEASE_COOKIE="):
            out.append("NETEASE_COOKIE=" + cookie_header); seen_cookie = True
        elif line.startswith("NETEASE_CSRF="):
            out.append("NETEASE_CSRF=" + csrf); seen_csrf = True
        else:
            out.append(line)
    if not seen_cookie:
        out.append("NETEASE_COOKIE=" + cookie_header)
    if not seen_csrf:
        out.append("NETEASE_CSRF=" + csrf)
    tmp = ENV_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8", newline="\n") as f:
        f.write("\n".join(out) + "\n")
    os.replace(tmp, ENV_PATH)


def main():
    import qrcode

    # 二维码自带约 3 分钟有效期，人没及时扫就会失效。所以外层给足 8 分钟，
    # 内层一收到 800（过期）就自动换一张新码并重新弹窗，用户随时扫都是活的。
    deadline = time.time() + 480
    key = None
    last = None
    shown = 0

    while time.time() < deadline:
        if not key:
            body = _req("/api/login/qrcode/unikey?type=1", method="POST")
            key = body.get("unikey")
            if not key:
                print("FAIL: 没有拿到 unikey:", body, flush=True)
                return 2
            content = "https://music.163.com/login?codekey=" + key
            try:
                qrcode.make(content).save(QR_PATH)
            except OSError as e:
                print("二维码保存失败（看图程序可能锁着文件）:", e, flush=True)
                key = None
                time.sleep(2)
                continue
            shown += 1
            print("QR_READY %s (第 %d 张)" % (QR_PATH, shown), flush=True)
            try:
                if hasattr(os, "startfile"):
                    os.startfile(QR_PATH)   # 直接弹到用户面前
            except Exception:  # noqa: BLE001
                pass
            last = None

        time.sleep(2)
        try:
            b = _req("/api/login/qrcode/client/login?key=%s&type=1" % urllib.parse.quote(key))
        except Exception as e:  # noqa: BLE001
            print("poll error:", type(e).__name__, flush=True)
            continue
        code = b.get("code")
        if code != last:
            print("状态:", code, flush=True)
            last = code
        if code in (800, 8821):
            # 800 = 码过期；8821 = 码已被消费/登录未完成（实测扫了但没确认时会出现）。
            # 两种情况都直接换一张新码，别让轮询空转到一个死码上。
            print("状态 %s -> 换新码" % code, flush=True)
            key = None
            continue
        if code == 803:
            cookies = {c.name: c.value for c in jar}
            if "MUSIC_U" not in cookies:
                print("FAIL: 登录成功但没拿到 MUSIC_U，cookies:", sorted(cookies), flush=True)
                return 4
            header = "; ".join("%s=%s" % (k, v) for k, v in cookies.items())
            csrf = cookies.get("__csrf", "")
            write_env(header, csrf)
            print("OK cookie_len=%d csrf_len=%d keys=%d" % (len(header), len(csrf), len(cookies)), flush=True)
            return 0
    print("FAIL: 超时未完成扫码", flush=True)
    return 5


if __name__ == "__main__":
    sys.exit(main())
