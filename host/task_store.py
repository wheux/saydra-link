"""基于本地 JSON 文件的原子任务状态存储与并发控制模块。

设计目标：
1. 耗时任务在独立后台进程运行，关闭弹窗或切换标签页后状态持续保留；
2. 默认同一时间只执行一条任务，重复点击相同视频复用进行中的任务；
3. 支持取消标志、任务历史查询以及待校对字幕摘要记录。
"""

from __future__ import annotations

import json
import os
import time
import uuid
from pathlib import Path
from typing import Any, Optional

from .config import LIBRARY_INDEX_PATH, TASKS_DIR, ensure_app_dirs

ACTIVE_STATES = {"queued", "probing", "downloading", "converting", "transcribing"}
TERMINAL_STATES = {"completed", "failed", "cancelled"}


def _atomic_write_json(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.{uuid.uuid4().hex[:6]}.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, path)


def _read_json(path: Path, default: Any = None) -> Any:
    if not path.is_file():
        return default
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return default


def is_process_alive(pid: Optional[int]) -> bool:
    """检查 Windows 上指定 PID 是否仍在运行。"""
    if not pid or pid <= 0:
        return False
    try:
        import ctypes

        SYNCHRONIZE = 0x00100000
        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        STILL_ACTIVE = 259
        handle = ctypes.windll.kernel32.OpenProcess(
            SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid)
        )
        if not handle:
            return False
        try:
            exit_code = ctypes.c_ulong()
            if ctypes.windll.kernel32.GetExitCodeProcess(handle, ctypes.byref(exit_code)):
                return exit_code.value == STILL_ACTIVE
            return False
        finally:
            ctypes.windll.kernel32.CloseHandle(handle)
    except Exception:
        return False


def task_path(task_id: str) -> Path:
    ensure_app_dirs()
    safe_id = "".join(ch for ch in task_id if ch.isalnum() or ch in ("-", "_"))
    return TASKS_DIR / f"{safe_id}.json"


def cancel_flag_path(task_id: str) -> Path:
    ensure_app_dirs()
    safe_id = "".join(ch for ch in task_id if ch.isalnum() or ch in ("-", "_"))
    return TASKS_DIR / f"{safe_id}.cancel"


def create_task(
    *,
    video_info: dict[str, Any],
    mode: str,  # "audio" | "audio_and_srt" | "srt_only"
    output_dir: str,
    force_whisper: bool = False,
    existing_audio_path: Optional[str] = None,
    auto_translate: bool = False,
) -> dict[str, Any]:
    """创建一条新的任务记录并持久化。"""
    ensure_app_dirs()
    task_id = time.strftime("%Y%m%d_%H%M%S_") + uuid.uuid4().hex[:8]
    now = time.time()
    task = {
        "task_id": task_id,
        "status": "queued",
        "stage_label": "准备中",
        "progress": 0,
        "detail": "正在启动本地处理任务...",
        "mode": mode,
        "force_whisper": bool(force_whisper),
        "auto_translate": auto_translate,
        "platform": video_info.get("platform"),
        "video_id": video_info.get("video_id"),
        "page": video_info.get("page", 1),
        "video_key": video_info.get("video_key"),
        "normalized_url": video_info.get("normalized_url"),
        "title": video_info.get("title") or "",
        "part_title": video_info.get("part_title") or "",
        "duration": video_info.get("duration"),
        "output_dir": output_dir,
        "audio_path": existing_audio_path,
        "srt_path": None,
        "subtitle_source": None,
        "whisper_device_used": None,
        "review_items": [],  # 无法准确拆分时标记待校对的条号与说明
        "error": None,
        "can_retry_subtitle": False,
        "worker_pid": None,
        "created_at": now,
        "updated_at": now,
        "finished_at": None,
    }
    _atomic_write_json(task_path(task_id), task)
    return task


def get_task(task_id: str) -> Optional[dict[str, Any]]:
    data = _read_json(task_path(task_id))
    if not isinstance(data, dict):
        return None
    return _reconcile_stale_task(data)


def update_task(task_id: str, **fields: Any) -> Optional[dict[str, Any]]:
    path = task_path(task_id)
    data = _read_json(path)
    if not isinstance(data, dict):
        return None
    data.update(fields)
    data["updated_at"] = time.time()
    if data.get("status") in TERMINAL_STATES and not data.get("finished_at"):
        data["finished_at"] = data["updated_at"]
    _atomic_write_json(path, data)
    return data


def request_cancel(task_id: str) -> bool:
    """写入取消标志，后台 worker 会定期检查并终止子进程。"""
    t = get_task(task_id)
    if not t:
        return False
    cancel_flag_path(task_id).write_text("cancel", encoding="utf-8")
    if t.get("status") in ACTIVE_STATES:
        update_task(task_id, detail="正在取消任务并清理临时文件...")
    return True


def is_cancel_requested(task_id: str) -> bool:
    return cancel_flag_path(task_id).is_file()


def clear_cancel_flag(task_id: str) -> None:
    p = cancel_flag_path(task_id)
    if p.is_file():
        try:
            p.unlink()
        except Exception:
            pass


def _reconcile_stale_task(task: dict[str, Any]) -> dict[str, Any]:
    """如果任务状态显示进行中但 worker 进程已异常退出，自动纠正状态避免死锁。"""
    if task.get("status") not in ACTIVE_STATES:
        return task
    pid = task.get("worker_pid")
    age = time.time() - float(task.get("updated_at") or task.get("created_at") or 0)
    # 给刚启动还未回填 PID 的任务 8 秒宽限期
    if pid is None and age < 8:
        return task
    if pid is not None and is_process_alive(pid):
        return task
    # 进程已不在，标记为失败或取消
    new_status = "cancelled" if is_cancel_requested(task["task_id"]) else "failed"
    err = None if new_status == "cancelled" else "后台处理进程意外中断，请点击重试。"
    updated = update_task(
        task["task_id"],
        status=new_status,
        stage_label="已取消" if new_status == "cancelled" else "失败",
        error=err,
        detail=err or "任务已取消",
    )
    return updated or task


def list_recent_tasks(limit: int = 20) -> list[dict[str, Any]]:
    ensure_app_dirs()
    items: list[dict[str, Any]] = []
    for p in TASKS_DIR.glob("*.json"):
        data = _read_json(p)
        if isinstance(data, dict) and data.get("task_id"):
            items.append(_reconcile_stale_task(data))
    items.sort(key=lambda x: float(x.get("created_at") or 0), reverse=True)
    return items[:limit]


def get_active_task() -> Optional[dict[str, Any]]:
    for t in list_recent_tasks(limit=30):
        if t.get("status") in ACTIVE_STATES:
            return t
    return None


def find_latest_task_for_video(video_key: str) -> Optional[dict[str, Any]]:
    for t in list_recent_tasks(limit=50):
        if t.get("video_key") == video_key:
            return t
    return None


# --- 已下载音频库索引（用于同名不同视频判重，以及已完成音频免重复下载补做字幕） ---


def load_library_index() -> dict[str, Any]:
    ensure_app_dirs()
    data = _read_json(LIBRARY_INDEX_PATH, default={})
    if not isinstance(data, dict):
        return {"by_video_key": {}, "by_audio_path": {}}
    data.setdefault("by_video_key", {})
    data.setdefault("by_audio_path", {})
    return data


def record_completed_media(
    *,
    video_key: str,
    audio_path: str,
    srt_path: Optional[str] = None,
    title: str = "",
    subtitle_source: Optional[str] = None,
) -> None:
    idx = load_library_index()
    norm_audio = str(Path(audio_path).resolve())
    entry = {
        "video_key": video_key,
        "audio_path": norm_audio,
        "srt_path": str(Path(srt_path).resolve()) if srt_path else None,
        "title": title,
        "subtitle_source": subtitle_source,
        "updated_at": time.time(),
    }
    idx["by_video_key"][video_key] = entry
    idx["by_audio_path"][norm_audio.lower()] = video_key
    _atomic_write_json(LIBRARY_INDEX_PATH, idx)


def lookup_existing_audio(video_key: str, output_dir: str) -> Optional[str]:
    """查找该视频在当前输出目录下是否已有已完成的 M4A 音频。"""
    idx = load_library_index()
    entry = idx.get("by_video_key", {}).get(video_key)
    if not isinstance(entry, dict):
        return None
    audio_path = entry.get("audio_path")
    if not audio_path:
        return None
    p = Path(audio_path)
    if not p.is_file():
        return None
    try:
        if not p.resolve().is_relative_to(Path(output_dir).resolve()):
            return None
    except Exception:
        return None
    return str(p)
