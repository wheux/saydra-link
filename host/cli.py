"""浏览器精听助手本地命令行工具（用于自检、离线样本测试与真实链接验收）。"""

from __future__ import annotations

import argparse
import json
import shutil
import sys
import time
from pathlib import Path

from .audio_extractor import convert_audio_to_m4a, probe_video
from .config import TMP_DIR, load_config, validate_d_drive_dir
from .env_check import run_environment_check
from .subtitle_engine import generate_english_srt
from .task_store import create_task, get_task
from .url_validator import validate_and_normalize_url
from .worker import run_task


def _print_json(obj: object) -> None:
    print(json.dumps(obj, ensure_ascii=False, indent=2))


def cmd_env_check(_args: argparse.Namespace) -> int:
    res = run_environment_check(persist=True)
    _print_json(res)
    return 0 if res["ok"] else 1


def cmd_native_check(_args: argparse.Namespace) -> int:
    """使用标准 4 字节长度前缀协议端到端测试 native_host_launcher.cmd。"""
    import struct
    import subprocess

    launcher = Path(r"D:\ListeningHelper\scripts\native_host_launcher.cmd")
    proc = subprocess.Popen(
        [str(launcher)],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        shell=False,
    )

    def send_recv(obj: dict) -> dict:
        assert proc.stdin is not None and proc.stdout is not None
        raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        proc.stdin.write(struct.pack("<I", len(raw)) + raw)
        proc.stdin.flush()
        hdr = proc.stdout.read(4)
        if len(hdr) < 4:
            err = proc.stderr.read().decode("utf-8", errors="replace") if proc.stderr else ""
            raise RuntimeError(f"宿主无响应或提前退出：{err}")
        n = struct.unpack("<I", hdr)[0]
        body = proc.stdout.read(n)
        return json.loads(body.decode("utf-8"))

    try:
        ping = send_recv({"action": "ping"})
        env = send_recv({"action": "env_check"})
        if proc.stdin:
            proc.stdin.close()
        proc.wait(timeout=15)
        out = {
            "ping": ping,
            "env_ok": bool(env.get("ok") and env.get("env", {}).get("ok")),
            "items": env.get("env", {}).get("items", []),
        }
        _print_json(out)
        return 0 if (ping.get("ok") and out["env_ok"]) else 1
    finally:
        if proc.poll() is None:
            proc.kill()


def cmd_probe(args: argparse.Namespace) -> int:
    norm = validate_and_normalize_url(args.url)
    probed = probe_video(norm)
    _print_json(probed.to_public_dict())
    return 0


def cmd_run(args: argparse.Namespace) -> int:
    norm = validate_and_normalize_url(args.url)
    cfg = load_config()
    out_dir = str(validate_d_drive_dir(args.output_dir or cfg["output_dir"]))
    task = create_task(
        video_info=norm.to_dict(),
        mode=args.mode,
        output_dir=out_dir,
        force_whisper=args.force_whisper,
    )
    t0 = time.time()
    code = run_task(task["task_id"], device_override=args.device)
    final_task = get_task(task["task_id"])
    _print_json(
        {
            "elapsed_seconds": round(time.time() - t0, 2),
            "exit_code": code,
            "task": final_task,
        }
    )
    return code


def cmd_local_file(args: argparse.Namespace) -> int:
    """直接对本地音视频样本执行 M4A 提取 + Faster-Whisper 英文断句（不读取旁边任何已有字幕）。"""
    src = Path(args.input).resolve()
    if not src.is_file():
        print(f"找不到输入文件：{src}", file=sys.stderr)
        return 1
    out_dir = validate_d_drive_dir(args.output_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    stem = args.name or src.stem
    dest_m4a = out_dir / f"{stem}.m4a"
    dest_srt = out_dir / f"{stem}.srt"
    work_tmp = TMP_DIR / f"local_{int(time.time())}"
    work_tmp.mkdir(parents=True, exist_ok=True)

    t0 = time.time()
    try:
        audio_stats = convert_audio_to_m4a(src, dest_m4a)
        outcome = generate_english_srt(
            audio_path=dest_m4a,
            audio_duration=float(audio_stats["duration"]),
            dest_srt_path=dest_srt,
            work_tmp_dir=work_tmp,
            probed=None,
            force_whisper=True,
            device_override=args.device,
        )
        _print_json(
            {
                "elapsed_seconds": round(time.time() - t0, 2),
                "audio_path": str(dest_m4a),
                "audio_stats": audio_stats,
                "srt_path": str(outcome.srt_path),
                "subtitle_source": outcome.source_label,
                "cue_count": outcome.cue_count,
                "device_used": outcome.device_used,
                "review_items": outcome.review_items,
            }
        )
        return 0
    finally:
        shutil.rmtree(work_tmp, ignore_errors=True)


def main() -> int:
    parser = argparse.ArgumentParser(description="浏览器精听助手本地 CLI")
    sub = parser.add_subparsers(dest="command", required=True)

    p_env = sub.add_parser("env-check", help="运行本机环境检测")
    p_env.set_defaults(func=cmd_env_check)

    p_native = sub.add_parser("native-check", help="通过 Native Messaging 协议端到端测试宿主连通性")
    p_native.set_defaults(func=cmd_native_check)

    p_probe = sub.add_parser("probe", help="解析单条视频链接元数据")
    p_probe.add_argument("url")
    p_probe.set_defaults(func=cmd_probe)

    p_run = sub.add_parser("run", help="执行单条视频下载与字幕生成任务")
    p_run.add_argument("url")
    p_run.add_argument("--mode", choices=("audio", "audio_and_srt", "srt_only"), default="audio_and_srt")
    p_run.add_argument("--output-dir", default="")
    p_run.add_argument("--force-whisper", action="store_true")
    p_run.add_argument("--device", choices=("auto", "cpu"), default=None)
    p_run.set_defaults(func=cmd_run)

    p_local = sub.add_parser("local-file", help="对本地音视频样本执行 M4A 提取与英文识别")
    p_local.add_argument("input")
    p_local.add_argument("--output-dir", required=True)
    p_local.add_argument("--name", default="")
    p_local.add_argument("--device", choices=("auto", "cpu"), default=None)
    p_local.set_defaults(func=cmd_local_file)

    args = parser.parse_args()
    return int(args.func(args))


if __name__ == "__main__":
    sys.exit(main())
