#!/usr/bin/env python3
"""keepalive —— 保证两个本地服务活着。

为什么需要：`server.py` / `bridge.py` 是由 DSH 的进程树启动的，DSH 重启会把它们
一起带走；而 Startup 里的快捷方式只在登录时跑一次。结果就是"重启 DSH 之后工具没了"，
而且 dsh-mcp-client 对首次连接失败不重试、断线重连也有次数上限，掉了就回不来。

这个守护进程自己独立存活（登录时由 Startup 启动），每 15 秒探一次端口，
哪个没起来就拉起来。可以随便重启 DSH，服务会自己补回来。
"""
import os
import socket
import subprocess
import sys
import time

try:
    import msvcrt  # Windows: cross-process advisory lock for the single-instance guard
except ImportError:  # pragma: no cover - non-Windows
    msvcrt = None

HERE = os.path.dirname(os.path.abspath(__file__))
LOG = os.path.join(HERE, "keepalive.log")
LOCK = os.path.join(HERE, "keepalive.lock")

# 跟随当前解释器所在的解释器目录，不写死 C:\Python312——别的机器不一定是那个路径。
PYTHONW = os.path.join(os.path.dirname(sys.executable), "pythonw.exe")
if not os.path.exists(PYTHONW):
    PYTHONW = sys.executable

SERVICES = [
    ("server.py", 3456),
    ("bridge.py", 3457),
]


def log(msg):
    line = time.strftime("%Y-%m-%d %H:%M:%S ") + msg
    try:
        with open(LOG, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except OSError:
        pass


def alive(port):
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=1.5):
            return True
    except OSError:
        return False


def acquire_single_instance():
    """Hold a cross-process lock so two keepalives cannot both raise services.

    Two keepalives each see "port down" during a restart and each spawn a bridge.
    On Windows two sockets may share a port when SO_REUSEADDR is set, so the
    duplicate bridge starts silently and both then fight over the same command
    and state files - the volume slider stops having any effect. Keep the handle
    open for the process lifetime: the OS drops the lock when we exit.
    """
    if msvcrt is None:
        return True
    handle = open(LOCK, "a+")
    try:
        msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
    except OSError:
        handle.close()
        return None
    handle.seek(0)
    handle.truncate()
    handle.write(str(os.getpid()))
    handle.flush()
    return handle


def start(script):
    subprocess.Popen(
        [PYTHONW, os.path.join(HERE, script)],
        cwd=HERE,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )


if __name__ == "__main__":
    lock = acquire_single_instance()
    if lock is None:
        log("[keepalive] another instance is already running, exit")
        sys.exit(0)
    log(f"[keepalive] started pid={os.getpid()}")
    while True:
        try:
            for script, port in SERVICES:
                if not alive(port):
                    log(f"[keepalive] {port} down -> starting {script}")
                    start(script)
                    time.sleep(3)
        except Exception as e:  # noqa: BLE001
            log(f"[keepalive] error: {e}")
        time.sleep(15)
