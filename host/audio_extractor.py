"""音轨元数据解析、独立音轨下载、FFmpeg 封装/转码与 ffprobe 校验模块。"""

from __future__ import annotations

import json
import os
import queue
import re
import subprocess
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Optional

from .config import load_config, resolve_effective_proxy
from .env_check import find_ffmpeg_pair, find_js_runtime, find_yt_dlp
from .task_store import load_library_index
from .url_validator import NormalizedVideoUrl

_WIN_ILLEGAL_CHARS_RE = re.compile(r'[<>:"/\\|?*\x00-\x1f]')
_MULTI_SPACE_RE = re.compile(r"\s+")
_PROGRESS_RE = re.compile(r"\[download\]\s+(\d+(?:\.\d+)?)%")


class AudioExtractionError(RuntimeError):
    """音轨解析、下载或转码失败时的中文异常。"""


class TaskCancelledError(RuntimeError):
    """任务被用户主动取消。"""


@dataclass
class ProbedVideo:
    normalized: NormalizedVideoUrl
    title: str
    part_title: str
    duration: Optional[float]
    has_audio_only_stream: bool
    selected_audio_format: Optional[dict[str, Any]]
    subtitles: dict[str, list[dict[str, Any]]]
    raw_info: dict[str, Any]

    def to_public_dict(self) -> dict[str, Any]:
        return {
            **self.normalized.to_dict(),
            "title": self.title,
            "part_title": self.part_title,
            "duration": self.duration,
            "has_audio_only_stream": self.has_audio_only_stream,
            "selected_audio_ext": (self.selected_audio_format or {}).get("ext"),
            "selected_audio_codec": (self.selected_audio_format or {}).get("acodec"),
        }


def sanitize_filename(name: str, max_len: int = 80) -> str:
    """清理 Windows 非法文件名字符并保持可读性。"""
    cleaned = _WIN_ILLEGAL_CHARS_RE.sub(" ", name or "")
    cleaned = _MULTI_SPACE_RE.sub(" ", cleaned).strip(" .")
    if not cleaned:
        cleaned = "untitled"
    if len(cleaned) > max_len:
        cut = cleaned[:max_len]
        # 如果截断处恰好把英文/数字单词从中间腰斩，退回到前一个空白处优雅截断
        if cleaned[max_len].isascii() and cleaned[max_len].isalnum():
            last_sp = cut.rfind(" ")
            if last_sp >= int(max_len * 0.6):
                cut = cut[:last_sp]
        cleaned = cut.rstrip(" ._-｜|")
    # 避免 Windows 保留设备名
    reserved = {
        "CON",
        "PRN",
        "AUX",
        "NUL",
        *(f"COM{i}" for i in range(1, 10)),
        *(f"LPT{i}" for i in range(1, 10)),
    }
    if cleaned.upper() in reserved:
        cleaned = f"_{cleaned}"
    return cleaned


def create_material_folder(output_dir: Path, title: str) -> Path:
    """Reserve a new folder without merging unrelated materials."""
    name = sanitize_filename(title, max_len=78)
    output_dir.mkdir(parents=True, exist_ok=True)
    number = 1
    while True:
        folder = output_dir / (name if number == 1 else f"{name} ({number})")
        try:
            folder.mkdir()
            return folder
        except FileExistsError:
            number += 1


def build_base_filename(
    *,
    title: str,
    part_title: str,
    normalized: NormalizedVideoUrl,
    output_dir: Path,
) -> Path:
    """构造无扩展名的目标输出路径，处理分 P 编号与同名不同视频冲突。"""
    base = sanitize_filename(title, max_len=78)
    if normalized.platform == "bilibili" and normalized.page > 1:
        p_tag = f"P{normalized.page}"
        p_suffix = f"_{p_tag}"
        if part_title:
            clean_part = sanitize_filename(part_title, max_len=32)
            if (
                clean_part
                and clean_part.lower() != p_tag.lower()
                and clean_part.lower() not in base.lower()
            ):
                p_suffix = f"_{p_tag}_{clean_part}"
        if not re.search(rf"(?i)(?:^|[\s_\-])p0?{normalized.page}(?:$|[\s_\-])", base):
            base = f"{base}{p_suffix}"
        elif p_suffix != f"_{p_tag}":
            base = f"{base}_{sanitize_filename(part_title, max_len=32)}"

    candidate = output_dir / f"{base}.m4a"
    idx = load_library_index()
    by_path = idx.get("by_audio_path", {})
    existing_owner = by_path.get(str(candidate.resolve()).lower())

    # 如果目标位置已存在文件，且不是同一条视频，则追加视频 ID 防止覆盖
    if candidate.exists() and existing_owner != normalized.video_key:
        candidate = output_dir / f"{base}_{normalized.video_id}.m4a"
        # 极端情况下该名字也已被未知文件占用，继续附加短后缀
        n = 2
        while candidate.exists() and by_path.get(str(candidate.resolve()).lower()) != normalized.video_key:
            candidate = output_dir / f"{base}_{normalized.video_id}_{n}.m4a"
            n += 1

    return candidate.with_suffix("")


def _build_yt_dlp_base_args(cfg: dict[str, Any], platform: str) -> list[str]:
    yt_dlp = find_yt_dlp()
    if not yt_dlp:
        raise AudioExtractionError("未找到 yt-dlp.exe，请先执行环境安装脚本。")

    args = [
        str(yt_dlp),
        "--no-playlist",
        "--no-warnings",
        "--no-color",
        "--encoding",
        "utf-8",
        "--socket-timeout",
        "20",
        "--retries",
        "2",
    ]

    # YouTube EJS JS 运行时配置
    js_kind, js_path = find_js_runtime()
    if js_kind and js_path:
        args.extend(["--js-runtimes", f"{js_kind}:{js_path}"])

    # FFmpeg 路径
    ffmpeg, _ = find_ffmpeg_pair(cfg)
    if ffmpeg:
        args.extend(["--ffmpeg-location", str(ffmpeg.parent)])

    # 代理策略（不读浏览器 Cookie，仅按配置决定代理）
    proxy = resolve_effective_proxy(cfg, platform)
    if proxy:
        args.extend(["--proxy", proxy])
    else:
        # 使用 --proxy= 显式清空代理，既防被误解析又防 B 站误走外网代理
        args.append("--proxy=")

    # 可选手动 cookies.txt（默认空，绝不自动读取浏览器 Cookie）
    cookies_file = str(cfg.get("cookies_file") or "").strip()
    if cookies_file and Path(cookies_file).is_file():
        args.extend(["--cookies", cookies_file])

    return args


def translate_yt_dlp_error(stderr_text: str, platform: str) -> str:
    """将 yt-dlp 英文报错转为面向用户的清晰中文提示。"""
    low = (stderr_text or "").lower()
    if any(k in low for k in ("sign in to confirm you're not a bot", "confirm you’re not a bot", "bot")):
        return "YouTube 触发了访客风控校验（要求登录验证）。当前默认不读取浏览器 Cookie；可稍后更换代理节点重试，或在高级设置中手动指定 cookies.txt。"
    if any(k in low for k in ("sign in to confirm your age", "age-restricted", "members-only", "join this channel")):
        return "该视频需要登录账号或会员权限才能访问，当前已停止处理。"
    if any(k in low for k in ("private video", "this video is private")):
        return "该视频为私密视频，当前无权访问。"
    if any(k in low for k in ("video unavailable", "removed", "deleted", "404")):
        return "视频不存在、已下架或链接无效，请核对当前页面。"
    if any(k in low for k in ("not available in your country", "geo-restricted", "copyright", "region")):
        return "该视频存在地区或版权限制，当前网络环境无法下载。"
    if any(k in low for k in ("vip", "大会员", "付费", "need login", "please log in", "412")):
        return "该视频需要登录、大会员或付费权限，或触发了平台访问限制，已停止处理。"
    if any(k in low for k in ("timed out", "timeout", "unable to download", "connection", "proxy", "failed to resolve", "urlopen error", "getaddrinfo")):
        if platform == "youtube":
            return "连接 YouTube 失败或超时，请检查本地代理（如 127.0.0.1:10808）是否运行正常，然后重试。"
        return "网络连接失败或超时，请检查网络状态后重试。"
    if "requested format is not available" in low:
        return "当前视频未提供可用的独立音轨格式，已按规则停止（不回退下载视频流）。"
    first_err = ""
    for line in (stderr_text or "").splitlines():
        if "error:" in line.lower():
            first_err = line.strip()
            break
    if not first_err:
        first_err = (stderr_text or "").strip()[-240:]
    return f"解析或下载失败：{first_err or '未知错误'}"


def _pick_best_audio_only_format(info: dict[str, Any]) -> Optional[dict[str, Any]]:
    """从 yt-dlp formats 列表中挑选纯音频格式（严格要求 vcodec == none 且 acodec != none）。"""
    formats = info.get("formats") or []
    audio_only = [
        f
        for f in formats
        if isinstance(f, dict)
        and (f.get("vcodec") in (None, "none"))
        and (f.get("acodec") not in (None, "none"))
        and f.get("url")
    ]
    if not audio_only:
        return None

    # 优先 m4a / aac，其次按 abr/tbr 降序
    def score(fmt: dict[str, Any]) -> tuple[int, float]:
        ext = str(fmt.get("ext") or "").lower()
        acodec = str(fmt.get("acodec") or "").lower()
        is_m4a_aac = 1 if (ext == "m4a" or "mp4a" in acodec or "aac" in acodec) else 0
        bitrate = float(fmt.get("abr") or fmt.get("tbr") or 0.0)
        return (is_m4a_aac, bitrate)

    audio_only.sort(key=score, reverse=True)
    return audio_only[0]


def _run_cancellable_process(
    cmd: list[str],
    *,
    cancel_check: Optional[Callable[[], bool]] = None,
    on_line: Optional[Callable[[str], None]] = None,
    timeout: float = 600.0,
) -> tuple[int, str, str]:
    """使用参数数组启动子进程，支持实时输出解析与中途取消终止。"""
    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        shell=False,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    output_lines: list[str] = []
    line_q: queue.Queue[Optional[str]] = queue.Queue()

    def _reader() -> None:
        assert proc.stdout is not None
        try:
            for ln in proc.stdout:
                line_q.put(ln)
        finally:
            line_q.put(None)

    t_reader = threading.Thread(target=_reader, daemon=True)
    t_reader.start()
    start = time.time()
    eof = False

    try:
        while not eof or proc.poll() is None:
            if cancel_check and cancel_check():
                proc.terminate()
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    proc.kill()
                raise TaskCancelledError("任务已被用户取消。")

            if time.time() - start > timeout:
                proc.kill()
                raise AudioExtractionError("操作超时，请检查网络后重试。")

            try:
                item = line_q.get(timeout=0.1)
                if item is None:
                    eof = True
                else:
                    output_lines.append(item)
                    if on_line:
                        on_line(item.rstrip("\r\n"))
            except queue.Empty:
                continue

        ret = proc.wait()
        joined = "".join(output_lines)
        return ret, joined, joined
    finally:
        if proc.poll() is None:
            proc.kill()
        t_reader.join(timeout=2)


def probe_video(
    normalized: NormalizedVideoUrl,
    cfg: Optional[dict[str, Any]] = None,
    cancel_check: Optional[Callable[[], bool]] = None,
) -> ProbedVideo:
    """用 yt-dlp 解析单条视频的标题、分 P、时长、独立音轨与可用字幕。"""
    cfg = cfg or load_config()
    cmd = _build_yt_dlp_base_args(cfg, normalized.platform)
    cmd.extend(["--dump-single-json", "--skip-download", normalized.normalized_url])

    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        shell=False,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )

    # 使用独立读取线程持续排空 stdout/stderr，避免 yt-dlp 大体积 JSON 撑满管道缓冲区导致死锁
    stdout_chunks: list[str] = []
    stderr_chunks: list[str] = []

    def _drain(pipe: Any, bucket: list[str]) -> None:
        try:
            data = pipe.read()
            if data:
                bucket.append(data)
        except Exception:
            pass

    t_out = threading.Thread(target=_drain, args=(proc.stdout, stdout_chunks), daemon=True)
    t_err = threading.Thread(target=_drain, args=(proc.stderr, stderr_chunks), daemon=True)
    t_out.start()
    t_err.start()

    start = time.time()
    try:
        while proc.poll() is None:
            if cancel_check and cancel_check():
                proc.terminate()
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    proc.kill()
                raise TaskCancelledError("任务已被用户取消。")
            if time.time() - start > 60:
                proc.kill()
                raise AudioExtractionError("解析视频信息超时，请检查网络后重试。")
            time.sleep(0.08)
    finally:
        if proc.poll() is None:
            proc.kill()
        t_out.join(timeout=3)
        t_err.join(timeout=3)

    stdout = "".join(stdout_chunks)
    stderr = "".join(stderr_chunks)
    if proc.returncode != 0 or not stdout.strip():
        raise AudioExtractionError(translate_yt_dlp_error(stderr or stdout, normalized.platform))

    try:
        info = json.loads(stdout)
    except json.JSONDecodeError as exc:
        raise AudioExtractionError(f"解析视频元数据 JSON 失败：{exc}") from exc

    if info.get("is_live") or info.get("live_status") in ("is_live", "is_upcoming"):
        raise AudioExtractionError("首版仅支持单条点播视频，暂不支持直播或未开播预告。")

    title = str(info.get("title") or normalized.video_id).strip()
    part_title = ""
    # B 站分 P 时尝试区分总标题和分 P 标题
    if normalized.platform == "bilibili" and normalized.page > 1:
        # yt-dlp 对 B 站分 P 有时会把分 P 信息放在 title 或 playlist_title / chapter 中
        pl_title = str(info.get("playlist_title") or "").strip()
        if pl_title and pl_title != title:
            part_title = title
            title = pl_title
        else:
            part_title = f"P{normalized.page}"

    duration_raw = info.get("duration")
    duration = float(duration_raw) if isinstance(duration_raw, (int, float)) and duration_raw > 0 else None

    best_audio = _pick_best_audio_only_format(info)
    subtitles = info.get("subtitles") if isinstance(info.get("subtitles"), dict) else {}

    return ProbedVideo(
        normalized=normalized,
        title=title,
        part_title=part_title,
        duration=duration,
        has_audio_only_stream=best_audio is not None,
        selected_audio_format=best_audio,
        subtitles=subtitles,
        raw_info=info,
    )


def ffprobe_media(file_path: Path, cfg: Optional[dict[str, Any]] = None) -> dict[str, Any]:
    """调用 ffprobe 读取媒体流信息和时长。"""
    _, ffprobe = find_ffmpeg_pair(cfg)
    if not ffprobe:
        raise AudioExtractionError("未找到 ffprobe.exe，无法校验音频文件。")

    cmd = [
        str(ffprobe),
        "-v",
        "error",
        "-show_entries",
        "format=duration,format_name,size:stream=index,codec_type,codec_name,sample_rate,channels,bit_rate",
        "-of",
        "json",
        str(file_path),
    ]
    proc = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=20,
        shell=False,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    if proc.returncode != 0:
        raise AudioExtractionError(f"ffprobe 校验失败：{proc.stderr.strip()}")
    try:
        return json.loads(proc.stdout)
    except Exception as exc:
        raise AudioExtractionError(f"无法解析 ffprobe 输出：{exc}") from exc


def validate_m4a_file(
    m4a_path: Path,
    expected_duration: Optional[float] = None,
    cfg: Optional[dict[str, Any]] = None,
) -> dict[str, Any]:
    """严格校验 M4A：必须包含音频流、不含任何视频流、时长合理。"""
    if not m4a_path.is_file() or m4a_path.stat().st_size < 1024:
        raise AudioExtractionError("生成的音频文件为空或体积异常。")

    info = ffprobe_media(m4a_path, cfg=cfg)
    streams = info.get("streams") or []
    audio_streams = [s for s in streams if s.get("codec_type") == "audio"]
    video_streams = [s for s in streams if s.get("codec_type") == "video"]

    if not audio_streams:
        raise AudioExtractionError("音频校验失败：文件中未检测到音频流。")
    if video_streams:
        raise AudioExtractionError("音频校验失败：文件中包含视频流，已拒绝保存。")

    codec = str(audio_streams[0].get("codec_name") or "").lower()
    if codec != "aac":
        raise AudioExtractionError(f"音频校验失败：M4A 内部编码为 {codec}，非标准 AAC 编码。")

    fmt = info.get("format") or {}
    duration = float(fmt.get("duration") or 0.0)
    if duration <= 0.3:
        raise AudioExtractionError(f"音频校验失败：时长异常（{duration:.2f} 秒）。")

    if expected_duration and expected_duration >= 5.0:
        ratio = duration / expected_duration
        if ratio < 0.85 or ratio > 1.15:
            raise AudioExtractionError(
                f"音频时长与页面信息偏差过大（音频 {duration:.1f}s，原视频 {expected_duration:.1f}s），可能下载不完整。"
            )

    return {
        "duration": duration,
        "codec": codec,
        "sample_rate": audio_streams[0].get("sample_rate"),
        "channels": audio_streams[0].get("channels"),
        "size_bytes": m4a_path.stat().st_size,
    }


def convert_audio_to_m4a(
    src_path: Path,
    dest_m4a_path: Path,
    *,
    cfg: Optional[dict[str, Any]] = None,
    expected_duration: Optional[float] = None,
    cancel_check: Optional[Callable[[], bool]] = None,
) -> dict[str, Any]:
    """将独立音轨（或本地样本）封装/转码为标准 AAC M4A 并做 ffprobe 校验，成功后原子改名。"""
    ffmpeg, _ = find_ffmpeg_pair(cfg)
    if not ffmpeg:
        raise AudioExtractionError("未找到 ffmpeg.exe，无法封装或转换音频。")

    probe = ffprobe_media(src_path, cfg=cfg)
    streams = probe.get("streams") or []
    audio_streams = [s for s in streams if s.get("codec_type") == "audio"]
    if not audio_streams:
        raise AudioExtractionError("下载的文件中未找到音频流。")

    src_codec = str(audio_streams[0].get("codec_name") or "").lower()
    tmp_m4a = dest_m4a_path.with_name(f".{dest_m4a_path.stem}.{os.getpid()}.tmp.m4a")
    dest_m4a_path.parent.mkdir(parents=True, exist_ok=True)

    # AAC 直接无损封装为 M4A；Opus 等其他编码使用 FFmpeg 转 AAC 再封装
    if src_codec == "aac":
        cmd = [
            str(ffmpeg),
            "-y",
            "-v",
            "error",
            "-i",
            str(src_path),
            "-map",
            "0:a:0",
            "-vn",
            "-sn",
            "-dn",
            "-c:a",
            "copy",
            "-movflags",
            "+faststart",
            "-f",
            "ipod",
            str(tmp_m4a),
        ]
    else:
        cmd = [
            str(ffmpeg),
            "-y",
            "-v",
            "error",
            "-i",
            str(src_path),
            "-map",
            "0:a:0",
            "-vn",
            "-sn",
            "-dn",
            "-c:a",
            "aac",
            "-b:a",
            "192k",
            "-movflags",
            "+faststart",
            "-f",
            "ipod",
            str(tmp_m4a),
        ]

    try:
        ret, _, out = _run_cancellable_process(cmd, cancel_check=cancel_check, timeout=300.0)
        if ret != 0:
            raise AudioExtractionError(f"FFmpeg 音频封装/转码失败：{out.strip()[-240:]}")
        stats = validate_m4a_file(tmp_m4a, expected_duration=expected_duration, cfg=cfg)
        os.replace(tmp_m4a, dest_m4a_path)
        stats["source_codec"] = src_codec
        stats["remux_only"] = src_codec == "aac"
        return stats
    except Exception:
        if tmp_m4a.exists():
            tmp_m4a.unlink(missing_ok=True)
        raise


def download_and_extract_m4a(
    probed: ProbedVideo,
    output_dir: Path,
    work_tmp_dir: Path,
    *,
    cfg: Optional[dict[str, Any]] = None,
    cancel_check: Optional[Callable[[], bool]] = None,
    on_download_progress: Optional[Callable[[float, str], None]] = None,
    on_converting: Optional[Callable[[str], None]] = None,
) -> tuple[Path, dict[str, Any]]:
    """下载独立音轨并输出校验通过的 M4A 文件。"""
    cfg = cfg or load_config()
    if not probed.has_audio_only_stream:
        raise AudioExtractionError(
            "当前视频没有独立音轨（仅有音视频混合流），已按规则停止，不回退下载视频文件。"
        )

    work_tmp_dir.mkdir(parents=True, exist_ok=True)
    raw_template = str(work_tmp_dir / "raw_audio.%(ext)s")

    cmd = _build_yt_dlp_base_args(cfg, probed.normalized.platform)
    # 严格只选独立音轨（禁止回退到任何带视频流的格式）
    cmd.extend(
        [
            "-f",
            "bestaudio[vcodec=none][ext=m4a]/bestaudio[vcodec=none]",
            "--newline",
            "--no-part",
            "-o",
            raw_template,
            probed.normalized.normalized_url,
        ]
    )

    def handle_line(line: str) -> None:
        m = _PROGRESS_RE.search(line)
        if m and on_download_progress:
            pct = min(100.0, max(0.0, float(m.group(1))))
            on_download_progress(pct, f"正在下载独立音轨（{pct:.0f}%）...")

    ret, _, out = _run_cancellable_process(
        cmd,
        cancel_check=cancel_check,
        on_line=handle_line,
        timeout=900.0,
    )
    if ret != 0:
        raise AudioExtractionError(translate_yt_dlp_error(out, probed.normalized.platform))

    downloaded_files = [
        p for p in work_tmp_dir.glob("raw_audio.*") if p.is_file() and p.stat().st_size > 0
    ]
    if not downloaded_files:
        raise AudioExtractionError("下载完成但未找到临时音频文件，请重试。")

    src_audio = downloaded_files[0]
    if on_converting:
        on_converting("正在校验并封装为标准 M4A 音频...")

    base_path = build_base_filename(
        title=probed.title,
        part_title=probed.part_title,
        normalized=probed.normalized,
        output_dir=output_dir,
    )
    folder = create_material_folder(output_dir, base_path.name)
    dest_m4a = folder / f"{folder.name}.m4a"
    try:
        stats = convert_audio_to_m4a(
            src_audio,
            dest_m4a,
            cfg=cfg,
            expected_duration=probed.duration,
            cancel_check=cancel_check,
        )
    except Exception:
        if not any(folder.iterdir()):
            folder.rmdir()
        raise
    return dest_m4a, stats
