r"""本机运行环境检测与自检模块。

检测：
1. yt-dlp（优先 D:\ListeningHelper\runtime\bin\yt-dlp.exe）
2. JavaScript 运行时（优先 D:\ListeningHelper\runtime\bin\deno.exe，回退系统 node.exe）
3. FFmpeg 与 FFprobe（优先配置目录 D:\pyVideoTrans\app\ffmpeg）
4. Faster-Whisper 与本地 small.en 模型目录（D:\pyVideoTrans\app\models\models--Systran--faster-whisper-small.en）
5. GPU/CPU 推理可用性
6. D 盘保存目录可写性
"""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import time
from pathlib import Path
from typing import Any, Optional

from .config import (
    BIN_DIR,
    DEFAULT_FFMPEG_DIR,
    DEFAULT_WHISPER_MODEL_DIR,
    get_windows_system_proxy,
    load_config,
    save_config,
    validate_d_drive_dir,
)


def _run_version(cmd: list[str], timeout: float = 8.0) -> tuple[bool, str]:
    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            shell=False,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        out = (proc.stdout or proc.stderr or "").strip()
        first_line = out.splitlines()[0].strip() if out else ""
        return proc.returncode == 0, first_line
    except Exception as exc:
        return False, str(exc)


def find_yt_dlp() -> Optional[Path]:
    local = BIN_DIR / "yt-dlp.exe"
    if local.is_file():
        return local
    found = shutil.which("yt-dlp")
    return Path(found) if found else None


def find_js_runtime() -> tuple[Optional[str], Optional[Path]]:
    """查找 yt-dlp YouTube EJS 所需的 JS 运行时，优先 D 盘 deno.exe，其次系统 node.exe。"""
    local_deno = BIN_DIR / "deno.exe"
    if local_deno.is_file():
        return "deno", local_deno
    sys_deno = shutil.which("deno")
    if sys_deno:
        return "deno", Path(sys_deno)
    sys_node = shutil.which("node")
    if sys_node:
        return "node", Path(sys_node)
    return None, None


def find_ffmpeg_pair(cfg: Optional[dict[str, Any]] = None) -> tuple[Optional[Path], Optional[Path]]:
    cfg = cfg or load_config()
    candidates = [
        Path(cfg.get("ffmpeg_dir") or DEFAULT_FFMPEG_DIR),
        DEFAULT_FFMPEG_DIR,
        BIN_DIR,
    ]
    for folder in candidates:
        ff = folder / "ffmpeg.exe"
        fp = folder / "ffprobe.exe"
        if ff.is_file() and fp.is_file():
            return ff, fp
    ff_sys = shutil.which("ffmpeg")
    fp_sys = shutil.which("ffprobe")
    return (Path(ff_sys) if ff_sys else None), (Path(fp_sys) if fp_sys else None)


def find_whisper_model_dir(cfg: Optional[dict[str, Any]] = None) -> Optional[Path]:
    cfg = cfg or load_config()
    candidates = [
        Path(cfg.get("whisper_model_dir") or DEFAULT_WHISPER_MODEL_DIR),
        DEFAULT_WHISPER_MODEL_DIR,
    ]
    required = ("config.json", "model.bin", "tokenizer.json")
    for folder in candidates:
        if folder.is_dir() and all((folder / name).is_file() for name in required):
            return folder
    return None


def check_cuda_ready() -> tuple[bool, str]:
    """轻量检测本机 CUDA 推理条件是否就绪（不加载模型，避免耗时）。"""
    try:
        import ctranslate2

        count = ctranslate2.get_cuda_device_count()
        if count <= 0:
            return False, "未检测到可用 CUDA 设备，将使用 CPU INT8"
        # 检查核心 CUDA 运行时 DLL（CTranslate2 4.x 通常需要 cublas64_12.dll）
        import ctypes

        for dll_name in ("cublas64_12.dll", "cublasLt64_12.dll"):
            try:
                ctypes.WinDLL(dll_name)
            except OSError:
                return (
                    False,
                    f"检测到 {count} 块 NVIDIA 显卡，但缺少 {dll_name}，将自动回退 CPU INT8",
                )
        return True, f"检测到 {count} 块可用 CUDA 显卡（显存不足或失败时自动回退 CPU INT8）"
    except Exception as exc:
        return False, f"GPU 检测异常（{exc}），将使用 CPU INT8"


def run_environment_check(persist: bool = True) -> dict[str, Any]:
    """执行完整环境检测并返回结构化结果。"""
    cfg = load_config()
    items: list[dict[str, Any]] = []
    all_ok = True

    # 1. yt-dlp
    yt_dlp = find_yt_dlp()
    if yt_dlp:
        ok, ver = _run_version([str(yt_dlp), "--version"])
        items.append(
            {
                "id": "yt_dlp",
                "name": "yt-dlp 音轨解析工具",
                "ok": ok,
                "path": str(yt_dlp),
                "version": ver if ok else "",
                "message": f"可用（{ver}）" if ok else f"执行失败：{ver}",
            }
        )
        if not ok:
            all_ok = False
    else:
        all_ok = False
        items.append(
            {
                "id": "yt_dlp",
                "name": "yt-dlp 音轨解析工具",
                "ok": False,
                "path": "",
                "version": "",
                "message": "未找到 yt-dlp.exe，请运行 scripts\\setup_env.ps1 安装到 D 盘。",
            }
        )

    # 2. JS 运行时（YouTube EJS）
    js_kind, js_path = find_js_runtime()
    if js_kind and js_path:
        ok, ver = _run_version([str(js_path), "--version"])
        items.append(
            {
                "id": "js_runtime",
                "name": f"YouTube JS 运行时（{js_kind}）",
                "ok": ok,
                "path": str(js_path),
                "version": ver if ok else "",
                "message": f"可用（{ver}）" if ok else f"执行失败：{ver}",
            }
        )
        if not ok:
            all_ok = False
    else:
        all_ok = False
        items.append(
            {
                "id": "js_runtime",
                "name": "YouTube JS 运行时",
                "ok": False,
                "path": "",
                "version": "",
                "message": "未找到 Deno 或 Node.js，YouTube 高音质独立音轨可能无法解析。",
            }
        )

    # 3. FFmpeg / FFprobe
    ffmpeg, ffprobe = find_ffmpeg_pair(cfg)
    if ffmpeg and ffprobe:
        ok_ff, ver_ff = _run_version([str(ffmpeg), "-version"])
        ok_fp, _ = _run_version([str(ffprobe), "-version"])
        ok = ok_ff and ok_fp
        short_ver = ver_ff.split(" Copyright")[0] if ver_ff else ""
        items.append(
            {
                "id": "ffmpeg",
                "name": "FFmpeg / FFprobe 音频工具",
                "ok": ok,
                "path": str(ffmpeg),
                "version": short_ver,
                "message": f"可用（{short_ver}）" if ok else "FFmpeg/FFprobe 无法运行。",
            }
        )
        if not ok:
            all_ok = False
    else:
        all_ok = False
        items.append(
            {
                "id": "ffmpeg",
                "name": "FFmpeg / FFprobe 音频工具",
                "ok": False,
                "path": "",
                "version": "",
                "message": "未找到 ffmpeg.exe 或 ffprobe.exe。",
            }
        )

    # 4. Faster-Whisper 运行库
    try:
        import ctranslate2
        import faster_whisper
        import numpy

        fw_ver = getattr(faster_whisper, "__version__", "unknown")
        ct_ver = getattr(ctranslate2, "__version__", "unknown")
        np_ver = getattr(numpy, "__version__", "unknown")
        items.append(
            {
                "id": "faster_whisper",
                "name": "Faster-Whisper 语音识别库",
                "ok": True,
                "path": faster_whisper.__file__,
                "version": f"faster-whisper {fw_ver} / ctranslate2 {ct_ver}",
                "message": f"可用（faster-whisper {fw_ver}，ctranslate2 {ct_ver}，numpy {np_ver}）",
            }
        )
    except Exception as exc:
        all_ok = False
        items.append(
            {
                "id": "faster_whisper",
                "name": "Faster-Whisper 语音识别库",
                "ok": False,
                "path": "",
                "version": "",
                "message": f"未安装或导入失败：{exc}",
            }
        )

    # 5. 本地 small.en 模型
    model_dir = find_whisper_model_dir(cfg)
    if model_dir:
        size_mb = round((model_dir / "model.bin").stat().st_size / (1024 * 1024), 1)
        items.append(
            {
                "id": "whisper_model",
                "name": "本地英文模型（small.en）",
                "ok": True,
                "path": str(model_dir),
                "version": f"{size_mb} MB",
                "message": f"已复用共享模型（{size_mb} MB），无需重复下载",
            }
        )
    else:
        all_ok = False
        items.append(
            {
                "id": "whisper_model",
                "name": "本地英文模型（small.en）",
                "ok": False,
                "path": "",
                "version": "",
                "message": f"未在 {DEFAULT_WHISPER_MODEL_DIR} 找到完整的 small.en 模型文件。",
            }
        )

    # 6. GPU / CPU 推理模式（信息项，不阻塞通过）
    cuda_ok, cuda_msg = check_cuda_ready()
    items.append(
        {
            "id": "compute_device",
            "name": "推理加速状态",
            "ok": True,
            "path": "",
            "version": "CUDA" if cuda_ok else "CPU INT8",
            "message": cuda_msg,
        }
    )

    # 7. 保存目录检查
    try:
        out_dir = validate_d_drive_dir(cfg.get("output_dir", ""))
        out_dir.mkdir(parents=True, exist_ok=True)
        probe_file = out_dir / ".listening_helper_write_test.tmp"
        probe_file.write_text("ok", encoding="utf-8")
        probe_file.unlink(missing_ok=True)
        items.append(
            {
                "id": "output_dir",
                "name": "D 盘保存目录",
                "ok": True,
                "path": str(out_dir),
                "version": "",
                "message": f"可写（{out_dir}）",
            }
        )
    except Exception as exc:
        all_ok = False
        items.append(
            {
                "id": "output_dir",
                "name": "D 盘保存目录",
                "ok": False,
                "path": cfg.get("output_dir", ""),
                "version": "",
                "message": f"目录不可写或配置无效：{exc}",
            }
        )

    sys_proxy = get_windows_system_proxy()
    summary = {
        "ok": all_ok,
        "checked_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "system_proxy": sys_proxy,
        "cuda_ready": cuda_ok,
        "items": items,
    }
    if persist:
        save_config(
            {
                "env_checked_ok": all_ok,
                "env_checked_at": summary["checked_at"],
                "last_env_summary": summary,
            }
        )
    return summary
