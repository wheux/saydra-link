r"""本地配置与路径安全校验模块。

所有程序文件、缓存、日志与临时文件统一保存在 D:\ListeningHelper；
用户下载的精听材料默认保存在 D:\精听材料，并强制限制在 D 盘有效目录内。
"""

from __future__ import annotations

import json
import os
import re
from pathlib import Path
from typing import Any

# 核心固定目录（全部位于 D 盘）
APP_ROOT = Path(r"D:\ListeningHelper")
RUNTIME_DIR = APP_ROOT / "runtime"
BIN_DIR = RUNTIME_DIR / "bin"
DATA_DIR = APP_ROOT / "data"
TASKS_DIR = DATA_DIR / "tasks"
LOGS_DIR = DATA_DIR / "logs"
TMP_DIR = DATA_DIR / "tmp"
CONFIG_PATH = DATA_DIR / "config.json"
LIBRARY_INDEX_PATH = DATA_DIR / "library_index.json"

DEFAULT_OUTPUT_DIR = Path(r"D:\精听材料")
DEFAULT_FFMPEG_DIR = Path(r"D:\pyVideoTrans\app\ffmpeg")
DEFAULT_WHISPER_MODEL_DIR = Path(
    r"D:\pyVideoTrans\app\models\models--Systran--faster-whisper-small.en"
)

_PROXY_RE = re.compile(r"^(https?|socks5h?)://[A-Za-z0-9.\-:\[\]@_]+$", re.IGNORECASE)


class ConfigError(ValueError):
    """配置校验失败异常。"""


def ensure_app_dirs() -> None:
    """确保程序数据目录存在。"""
    for p in (DATA_DIR, TASKS_DIR, LOGS_DIR, TMP_DIR):
        p.mkdir(parents=True, exist_ok=True)


def validate_d_drive_dir(raw_path: str) -> Path:
    """校验保存目录必须位于 D 盘且合法安全。"""
    if not raw_path or not isinstance(raw_path, str):
        raise ConfigError("保存目录不能为空。")
    cleaned = raw_path.strip().strip('"').strip("'")
    if not cleaned:
        raise ConfigError("保存目录不能为空。")
    if any(ch in cleaned for ch in ("\x00", "\r", "\n", "*", "?", "<", ">", "|")):
        raise ConfigError("保存目录包含非法字符。")

    try:
        resolved = Path(cleaned).resolve()
    except Exception as exc:
        raise ConfigError(f"保存目录路径无效：{exc}") from exc

    if resolved.drive.upper() != "D:":
        raise ConfigError("为避免占用 C 盘空间，保存目录必须位于 D 盘（例如 D:\\精听材料）。")

    # 禁止直接指向 D 盘根目录或程序运行目录内部
    if resolved == Path("D:\\").resolve():
        raise ConfigError("不能直接保存到 D 盘根目录，请指定子文件夹（例如 D:\\精听材料）。")

    try:
        resolved.relative_to(APP_ROOT.resolve())
        raise ConfigError("保存目录不能放在程序目录 D:\\ListeningHelper 内部，请选择其他 D 盘目录。")
    except ValueError:
        pass

    return resolved


def validate_proxy_url(raw_proxy: str) -> str:
    """校验可选代理地址，留空表示跟随系统代理。"""
    if not raw_proxy:
        return ""
    proxy = raw_proxy.strip()
    if not proxy:
        return ""
    # 允许用户只输入 127.0.0.1:10808，自动补全 http://
    if "://" not in proxy and re.match(r"^[A-Za-z0-9.\-]+:\d{1,5}$", proxy):
        proxy = f"http://{proxy}"
    if not _PROXY_RE.match(proxy):
        raise ConfigError("代理地址格式无效，请留空（跟随系统代理）或填写如 http://127.0.0.1:10808。")
    return proxy


def validate_cookies_file(raw_path: str) -> str:
    """校验可选的手动 cookies.txt 路径（绝不读取浏览器数据库）。"""
    if not raw_path:
        return ""
    cleaned = raw_path.strip().strip('"').strip("'")
    if not cleaned:
        return ""
    p = Path(cleaned)
    if not p.is_file():
        raise ConfigError(f"指定的 Cookie 文件不存在：{cleaned}")
    if p.suffix.lower() != ".txt":
        raise ConfigError("手动导入的 Cookie 文件仅支持 Netscape 格式的 .txt 文件。")
    return str(p.resolve())


def default_config() -> dict[str, Any]:
    return {
        "output_dir": str(DEFAULT_OUTPUT_DIR),
        "proxy_mode": "system",  # "system" | "custom" | "direct"
        "proxy_url": "",
        "cookies_file": "",  # 可选手动 Netscape cookies.txt，默认空，不读取浏览器 Cookie
        "whisper_device": "auto",  # "auto" | "cpu"
        "ffmpeg_dir": str(DEFAULT_FFMPEG_DIR),
        "whisper_model_dir": str(DEFAULT_WHISPER_MODEL_DIR),
        "env_checked_ok": False,
        "env_checked_at": None,
        "last_env_summary": None,
    }


def load_config() -> dict[str, Any]:
    """读取本地配置，与默认值合并。"""
    ensure_app_dirs()
    cfg = default_config()
    if CONFIG_PATH.is_file():
        try:
            loaded = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                cfg.update(loaded)
        except Exception:
            pass
    return cfg


def save_config(updates: dict[str, Any]) -> dict[str, Any]:
    """校验并原子写入本地配置。"""
    ensure_app_dirs()
    cfg = load_config()

    if "output_dir" in updates:
        out_dir = validate_d_drive_dir(str(updates["output_dir"]))
        out_dir.mkdir(parents=True, exist_ok=True)
        cfg["output_dir"] = str(out_dir)

    if "proxy_mode" in updates:
        mode = str(updates["proxy_mode"]).strip().lower()
        if mode not in ("system", "custom", "direct"):
            raise ConfigError("代理模式无效，仅支持 system / custom / direct。")
        cfg["proxy_mode"] = mode

    if "proxy_url" in updates:
        cfg["proxy_url"] = validate_proxy_url(str(updates["proxy_url"] or ""))

    if "cookies_file" in updates:
        cfg["cookies_file"] = validate_cookies_file(str(updates["cookies_file"] or ""))

    if "whisper_device" in updates:
        dev = str(updates["whisper_device"]).strip().lower()
        if dev not in ("auto", "cpu"):
            raise ConfigError("推理设备仅支持 auto（自动检测 GPU，失败回退 CPU）或 cpu。")
        cfg["whisper_device"] = dev

    for key in ("env_checked_ok", "env_checked_at", "last_env_summary"):
        if key in updates:
            cfg[key] = updates[key]

    tmp_path = CONFIG_PATH.with_suffix(".json.tmp")
    tmp_path.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp_path, CONFIG_PATH)
    return cfg


def get_windows_system_proxy() -> str:
    """读取 Windows 当前用户的系统代理设置（如 127.0.0.1:10808）。"""
    try:
        import winreg

        with winreg.OpenKey(
            winreg.HKEY_CURRENT_USER,
            r"Software\Microsoft\Windows\CurrentVersion\Internet Settings",
        ) as key:
            enabled, _ = winreg.QueryValueEx(key, "ProxyEnable")
            if not enabled:
                return ""
            server, _ = winreg.QueryValueEx(key, "ProxyServer")
            server = str(server or "").strip()
            if not server:
                return ""
            # 处理类似 "http=127.0.0.1:10808;https=127.0.0.1:10808" 的分段写法
            if "=" in server:
                parts = dict(
                    item.split("=", 1) for item in server.split(";") if "=" in item
                )
                server = parts.get("https") or parts.get("http") or next(iter(parts.values()))
            if "://" not in server:
                server = f"http://{server}"
            return server
    except Exception:
        return ""


def resolve_effective_proxy(cfg: dict[str, Any], platform: str) -> str:
    """根据配置与目标平台决定 yt-dlp 使用的代理地址。

    返回空字符串表示直连（或使用 --proxy ""）。
    """
    mode = cfg.get("proxy_mode", "system")
    if mode == "direct":
        return ""
    if mode == "custom":
        return str(cfg.get("proxy_url") or "")
    # system 模式：YouTube 自动走系统代理；B 站直连（若系统代理开启，B 站直连更稳更快，
    # 但也可以通过环境变量或 custom 代理覆盖）
    if platform == "youtube":
        return get_windows_system_proxy()
    # B 站默认不强制走外网代理，避免国内节点绕路或触发风控
    return ""
