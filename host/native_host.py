"""Windows Native Messaging 宿主入口程序（Edge 与 Chrome 共用）。

协议：标准 4 字节小端无符号整数长度前缀 + UTF-8 JSON 消息。
安全边界：
1. 仅接受固定白名单 action 和结构化参数；
2. 自行校验 HTTPS 域名、视频 ID 和分 P，输出目录由本地配置强制限定在 D 盘；
3. 耗时任务交由独立后台 worker 进程运行，本宿主快速响应，弹窗关闭不丢失任务；
4. 所有子进程均使用参数数组（shell=False），绝不拼接 shell 命令。
"""

from __future__ import annotations

import json
import logging
import os
import struct
import subprocess
import sys
import traceback
from pathlib import Path
from typing import Any

from .audio_extractor import AudioExtractionError, probe_video
from .config import (
    APP_ROOT,
    LOGS_DIR,
    ConfigError,
    ensure_app_dirs,
    load_config,
    save_config,
    validate_d_drive_dir,
)
from .env_check import run_environment_check
from .task_store import (
    ACTIVE_STATES,
    create_task,
    find_latest_task_for_video,
    get_active_task,
    get_task,
    list_recent_tasks,
    lookup_existing_audio,
    request_cancel,
)
from .url_validator import UrlValidationError, validate_and_normalize_url

_MAX_MSG_BYTES = 1024 * 1024


def _setup_logger() -> logging.Logger:
    ensure_app_dirs()
    logger = logging.getLogger("native_host")
    logger.setLevel(logging.INFO)
    if not logger.handlers:
        fh = logging.FileHandler(LOGS_DIR / "native_host.log", encoding="utf-8")
        fmt = logging.Formatter("%(asctime)s [%(levelname)s] %(message)s")
        fh.setFormatter(fmt)
        logger.addHandler(fh)
    return logger


def _read_native_message() -> dict[str, Any] | None:
    raw_len = sys.stdin.buffer.read(4)
    if not raw_len or len(raw_len) < 4:
        return None
    msg_len = struct.unpack("<I", raw_len)[0]
    if msg_len == 0 or msg_len > _MAX_MSG_BYTES:
        raise ValueError(f"非法消息长度：{msg_len}")
    raw_body = sys.stdin.buffer.read(msg_len)
    if len(raw_body) != msg_len:
        return None
    data = json.loads(raw_body.decode("utf-8"))
    if not isinstance(data, dict):
        raise ValueError("消息体必须为 JSON 对象。")
    return data


def _write_native_message(payload: dict[str, Any]) -> None:
    encoded = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("<I", len(encoded)))
    sys.stdout.buffer.write(encoded)
    sys.stdout.buffer.flush()


def _spawn_worker(task_id: str) -> int:
    """以独立后台进程启动 host.worker，确保宿主退出或弹窗关闭后任务继续执行。"""
    py_exe = sys.executable
    # Windows 下使用 DETACHED_PROCESS + CREATE_NEW_PROCESS_GROUP + CREATE_NO_WINDOW
    flags = (
        getattr(subprocess, "DETACHED_PROCESS", 0)
        | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
        | getattr(subprocess, "CREATE_NO_WINDOW", 0)
    )
    proc = subprocess.Popen(
        [py_exe, "-m", "host.worker", task_id],
        cwd=str(APP_ROOT),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        close_fds=True,
        shell=False,
        creationflags=flags,
    )
    return int(proc.pid)


def _open_folder_safely(raw_path: str) -> dict[str, Any]:
    """安全打开 D 盘输出目录或选中刚生成的文件。"""
    cfg = load_config()
    allowed_dir = validate_d_drive_dir(cfg["output_dir"])
    target = Path(raw_path).resolve() if raw_path else allowed_dir

    # 仅允许打开 D 盘且位于当前保存目录（或有效 D 盘子目录）下的文件/文件夹
    if target.drive.upper() != "D:":
        raise ConfigError("出于安全限制，仅允许打开 D 盘上的材料目录。")

    if target.is_file():
        subprocess.Popen(
            ["explorer.exe", f"/select,{target}"],
            shell=False,
        )
    elif target.is_dir():
        subprocess.Popen(
            ["explorer.exe", str(target)],
            shell=False,
        )
    else:
        allowed_dir.mkdir(parents=True, exist_ok=True)
        subprocess.Popen(
            ["explorer.exe", str(allowed_dir)],
            shell=False,
        )
    return {"ok": True, "opened": str(target)}


def dispatch_request(req: dict[str, Any], *, auto_translate: bool = False) -> dict[str, Any]:
    """分发白名单动作请求。"""
    action = str(req.get("action") or "").strip()

    if action == "ping":
        return {"ok": True, "version": "1.0.0"}

    if action == "get_config":
        cfg = load_config()
        return {"ok": True, "config": cfg}

    if action == "save_config":
        updates = req.get("config")
        if not isinstance(updates, dict):
            raise ConfigError("缺少有效的配置参数。")
        allowed_keys = {"output_dir", "proxy_mode", "proxy_url", "cookies_file", "whisper_device"}
        filtered = {k: v for k, v in updates.items() if k in allowed_keys}
        cfg = save_config(filtered)
        return {"ok": True, "config": cfg}

    if action == "env_check":
        summary = run_environment_check(persist=True)
        return {"ok": True, "env": summary, "config": load_config()}

    if action == "probe_video":
        raw_url = str(req.get("url") or "")
        normalized = validate_and_normalize_url(raw_url)
        cfg = load_config()
        existing_audio = lookup_existing_audio(normalized.video_key, cfg["output_dir"])
        existing_srt = None
        if existing_audio and Path(existing_audio).with_suffix(".srt").is_file():
            existing_srt = str(Path(existing_audio).with_suffix(".srt"))

        # 快速模式仅做 URL 归一化与本地状态查询；full=True 时调用 yt-dlp 实时探测标题和时长
        if req.get("fast_only"):
            latest = find_latest_task_for_video(normalized.video_key)
            return {
                "ok": True,
                "video": normalized.to_dict(),
                "existing_audio_path": existing_audio,
                "existing_srt_path": existing_srt,
                "latest_task": latest,
                "active_task": get_active_task(),
            }

        probed = probe_video(normalized, cfg=cfg)
        latest = find_latest_task_for_video(normalized.video_key)
        return {
            "ok": True,
            "video": probed.to_public_dict(),
            "existing_audio_path": existing_audio,
            "existing_srt_path": existing_srt,
            "latest_task": latest,
            "active_task": get_active_task(),
        }

    if action == "start_task":
        raw_url = str(req.get("url") or "")
        mode = str(req.get("mode") or "audio").strip()
        if mode not in ("audio", "audio_and_srt", "srt_only"):
            raise ValueError("不支持的任务模式。")
        force_whisper = bool(req.get("force_whisper", False))
        normalized = validate_and_normalize_url(raw_url)
        cfg = load_config()

        # 单任务并发保护：若当前已有进行中任务
        active = get_active_task()
        if active is not None:
            # 同一视频重复点击：直接复用进行中的任务
            if active.get("video_key") == normalized.video_key:
                if auto_translate and not active.get("auto_translate"):
                    return {"ok": False, "error": "该视频正在处理中，结束后可使用手动翻译。"}
                return {"ok": True, "reused": True, "task": active}
            return {
                "ok": False,
                "error": f"当前已有任务正在处理（{active.get('title') or active.get('video_id')}），请等待完成或先取消后再开始新任务。",
                "active_task": active,
            }

        existing_audio = lookup_existing_audio(normalized.video_key, cfg["output_dir"])
        if mode == "srt_only" and not existing_audio:
            mode = "audio_and_srt"

        video_info = {
            **normalized.to_dict(),
            "title": str(req.get("title") or "").strip(),
            "part_title": str(req.get("part_title") or "").strip(),
            "duration": req.get("duration"),
        }
        task = create_task(
            video_info=video_info,
            mode=mode,
            output_dir=cfg["output_dir"],
            force_whisper=force_whisper,
            existing_audio_path=existing_audio,
            auto_translate=auto_translate and mode != "audio",
        )
        _spawn_worker(task["task_id"])
        return {"ok": True, "reused": False, "task": task}

    if action == "get_status":
        task_id = str(req.get("task_id") or "").strip()
        task = get_task(task_id) if task_id else get_active_task()
        recent = list_recent_tasks(limit=8)
        if not task and recent:
            task = recent[0]
        return {
            "ok": True,
            "task": task,
            "active_task": get_active_task(),
            "recent_tasks": recent,
            "config": load_config(),
        }

    if action == "cancel_task":
        task_id = str(req.get("task_id") or "").strip()
        if not task_id:
            active = get_active_task()
            task_id = active["task_id"] if active else ""
        if not task_id:
            return {"ok": False, "error": "当前没有可取消的任务。"}
        ok = request_cancel(task_id)
        return {"ok": ok, "task": get_task(task_id)}

    if action == "retry_task":
        task_id = str(req.get("task_id") or "").strip()
        old = get_task(task_id)
        if not old:
            return {"ok": False, "error": "未找到需要重试的任务。"}
        active = get_active_task()
        if active is not None:
            return {"ok": False, "error": "当前已有进行中的任务，请等待完成或取消后再重试。", "active_task": active}

        srt_only = bool(req.get("srt_only", False))
        force_whisper = bool(req.get("force_whisper", old.get("force_whisper", False)))
        existing_audio = old.get("audio_path") if (old.get("audio_path") and Path(old["audio_path"]).is_file()) else None
        mode = "srt_only" if (srt_only and existing_audio) else str(old.get("mode") or "audio_and_srt")

        new_task = create_task(
            video_info={
                "platform": old.get("platform"),
                "video_id": old.get("video_id"),
                "page": old.get("page", 1),
                "video_key": old.get("video_key"),
                "normalized_url": old.get("normalized_url"),
                "title": old.get("title") or "",
                "part_title": old.get("part_title") or "",
                "duration": old.get("duration"),
            },
            mode=mode,
            output_dir=load_config()["output_dir"],
            force_whisper=force_whisper,
            existing_audio_path=existing_audio,
        )
        _spawn_worker(new_task["task_id"])
        return {"ok": True, "task": new_task}

    if action == "open_folder":
        return _open_folder_safely(str(req.get("path") or ""))

    raise ValueError(f"不支持的操作类型：{action}")


def main() -> int:
    logger = _setup_logger()
    try:
        while True:
            req = _read_native_message()
            if req is None:
                break
            try:
                resp = dispatch_request(req)
            except (UrlValidationError, ConfigError, AudioExtractionError, ValueError) as exc:
                resp = {"ok": False, "error": str(exc)}
            except Exception as exc:
                logger.error("处理请求异常：%s\n%s", exc, traceback.format_exc())
                resp = {"ok": False, "error": f"本地程序执行异常：{exc}"}
            _write_native_message(resp)
        return 0
    except Exception as exc:
        logger.error("Native Host 致命异常：%s\n%s", exc, traceback.format_exc())
        return 1


if __name__ == "__main__":
    sys.exit(main())
