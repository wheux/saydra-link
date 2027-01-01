"""英文字幕总控模块：人工纯英文字幕优先 + 本地 Faster-Whisper 回退。

规则：
1. 若未开启 force_whisper，且平台提供来源明确、纯英文、内容匹配且带时间轴的人工字幕：
   - YouTube：仅接受 subtitles（人工字幕），绝不使用 automatic_captions；
   - B 站：仅接受明确英文人工字幕，跳过中英双语混排或 AI 字幕；
2. 优先使用带词级时间戳的 json3 格式，其次 vtt/srt；
3. 若人工字幕仅有段级时间戳且含多句合段，先用本地 Faster-Whisper 做局部词级对齐，
   无法高置信度对齐则保留原段并记录到待校对列表（不污染 SRT 正文）；
4. 若无合适平台人工字幕，或用户开启 force_whisper，则使用本地 Faster-Whisper small.en 识别；
5. 原子写入 UTF-8 标准 SRT，字幕失败时不影响已完成的 M4A 文件。
"""

from __future__ import annotations

import json
import os
import re
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Optional

from .audio_extractor import (
    ProbedVideo,
    TaskCancelledError,
    _build_yt_dlp_base_args,
    _run_cancellable_process,
)
from .config import load_config
from .srt_segmenter import (
    RawSegment,
    SegmentationResult,
    WordTiming,
    clean_caption_text,
    segment_from_segments,
    segment_from_words,
)
from .transcriber import LocalSegmentAligner, transcribe_audio_english

_CJK_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]")
_LATIN_LETTER_RE = re.compile(r"[A-Za-z]")
_VTT_TIME_RE = re.compile(
    r"(?:(\d{1,2}):)?(\d{2}):(\d{2})[.,](\d{3})\s*-->\s*(?:(\d{1,2}):)?(\d{2}):(\d{2})[.,](\d{3})"
)


class SubtitleError(RuntimeError):
    """字幕获取或识别失败时的中文异常。"""


@dataclass
class SubtitleOutcome:
    srt_path: Path
    source_code: str  # "platform_manual_en" | "faster_whisper_small_en"
    source_label: str  # 面向用户的中文来源说明
    cue_count: int
    review_items: list[dict[str, Any]]
    device_used: Optional[str] = None


def _pick_manual_english_sub_lang(probed: Optional[ProbedVideo]) -> Optional[str]:
    """仅从人工字幕字典（非 automatic_captions）中挑选明确英文轨道。"""
    if not probed or not probed.subtitles:
        return None
    subs = probed.subtitles
    # 明确优先顺序：纯英文轨道
    preferred_keys = ("en", "en-US", "en-GB", "en-orig", "en-CA", "en-AU")
    for key in preferred_keys:
        if key in subs and subs[key]:
            return key

    # 次选：其他 en-* 人工轨道，排除明显带 ai/auto/zh/bilingual 标记的轨道
    for key, tracks in subs.items():
        if not tracks:
            continue
        low = key.lower()
        if any(bad in low for bad in ("ai-", "auto", "zh", "cn", "bilingual", "danmaku")):
            continue
        if low == "en" or low.startswith("en-") or low.startswith("en_"):
            return key
    return None


def _parse_hms_ms(h: Optional[str], m: str, s: str, ms: str) -> float:
    return (int(h or 0) * 3600) + (int(m) * 60) + int(s) + (int(ms) / 1000.0)


def _parse_json3_subtitles(raw_text: str) -> list[RawSegment]:
    """解析 YouTube json3 格式字幕（保留词级偏移时间戳）。"""
    data = json.loads(raw_text)
    events = data.get("events") or []
    segments: list[RawSegment] = []

    for idx, ev in enumerate(events):
        segs = ev.get("segs")
        if not segs or ev.get("tStartMs") is None:
            continue
        base_ms = float(ev["tStartMs"])
        dur_ms = float(ev.get("dDurationMs") or 0.0)
        if dur_ms <= 0 and idx + 1 < len(events) and events[idx + 1].get("tStartMs") is not None:
            dur_ms = max(200.0, float(events[idx + 1]["tStartMs"]) - base_ms)
        if dur_ms <= 0:
            dur_ms = 2000.0

        seg_start = base_ms / 1000.0
        seg_end = (base_ms + dur_ms) / 1000.0

        piece_items: list[tuple[str, Optional[float]]] = []
        has_offsets = False
        for piece in segs:
            utf8 = str(piece.get("utf8") or "")
            if not utf8.strip():
                continue
            off = piece.get("tOffsetMs")
            if off is not None:
                has_offsets = True
                piece_items.append((utf8, (base_ms + float(off)) / 1000.0))
            else:
                piece_items.append((utf8, None))

        full_text = clean_caption_text("".join(p[0] for p in piece_items))
        if not full_text:
            continue

        words: list[WordTiming] = []
        if has_offsets and len(piece_items) >= 2:
            # 将带偏移的片段映射为词级时间戳
            for i, (txt, t_start) in enumerate(piece_items):
                w_start = t_start if t_start is not None else seg_start
                nxt_start = None
                for j in range(i + 1, len(piece_items)):
                    if piece_items[j][1] is not None:
                        nxt_start = piece_items[j][1]
                        break
                w_end = nxt_start if (nxt_start is not None and nxt_start > w_start) else seg_end
                sub_tokens = clean_caption_text(txt).split()
                if len(sub_tokens) == 1:
                    words.append(WordTiming(text=sub_tokens[0], start=w_start, end=max(w_start + 0.05, w_end)))
                elif len(sub_tokens) > 1:
                    # 同一个 json3 词块里包含多个词时不再伪造词级时间，降级为段级处理
                    words = []
                    break

        segments.append(RawSegment(text=full_text, start=seg_start, end=seg_end, words=words))

    return segments


def _parse_vtt_or_srt(raw_text: str) -> list[RawSegment]:
    """解析标准 WebVTT 或 SRT 字幕文件。"""
    lines = raw_text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    segments: list[RawSegment] = []
    i = 0
    n = len(lines)
    while i < n:
        line = lines[i].strip()
        m = _VTT_TIME_RE.search(line)
        if not m:
            i += 1
            continue
        start = _parse_hms_ms(m.group(1), m.group(2), m.group(3), m.group(4))
        end = _parse_hms_ms(m.group(5), m.group(6), m.group(7), m.group(8))
        i += 1
        text_lines: list[str] = []
        while i < n and lines[i].strip() != "":
            text_lines.append(lines[i].strip())
            i += 1
        cleaned = clean_caption_text(" ".join(text_lines))
        if cleaned and end > start:
            segments.append(RawSegment(text=cleaned, start=start, end=end))
        i += 1
    return segments


def _is_valid_english_manual_subtitle(
    segments: list[RawSegment],
    audio_duration: float,
) -> tuple[bool, str]:
    """校验平台字幕是否为干净、内容匹配的纯英文字幕（拒绝双语/中文/残缺字幕）。"""
    if not segments:
        return False, "字幕内容为空"

    joined = " ".join(s.text for s in segments)
    latin_cnt = len(_LATIN_LETTER_RE.findall(joined))
    cjk_cnt = len(_CJK_RE.findall(joined))

    if latin_cnt < 15:
        return False, "有效英文字符过少"
    # 含显著中文/日韩字符（如 B 站双语字幕）时拒绝，回退本地纯英文识别
    if cjk_cnt > 0 and (cjk_cnt / max(1, latin_cnt + cjk_cnt)) > 0.03:
        return False, "检测到中英双语或非纯英文内容，已回退本地英文识别"

    # 检查时间轴跨度与音频时长匹配（避免只覆盖片头几秒的残缺字幕）
    if audio_duration >= 20.0:
        span_end = max(s.end for s in segments)
        if span_end < audio_duration * 0.35:
            return False, "字幕时间轴覆盖比例过低，与音频不匹配"

    return True, "校验通过"


def _try_fetch_platform_manual_subtitle(
    probed: ProbedVideo,
    work_tmp_dir: Path,
    audio_path: Path,
    audio_duration: float,
    *,
    cfg: dict[str, Any],
    cancel_check: Optional[Callable[[], bool]] = None,
    on_progress: Optional[Callable[[float, str], None]] = None,
) -> Optional[tuple[SegmentationResult, str, Optional[str]]]:
    """尝试下载并校验平台人工纯英文字幕。不满足条件则返回 None，无缝回退 Whisper。"""
    lang = _pick_manual_english_sub_lang(probed)
    if not lang:
        return None

    if on_progress:
        on_progress(15.0, f"检测到平台人工英文字幕（{lang}），正在下载并校验...")

    sub_dir = work_tmp_dir / "subs"
    sub_dir.mkdir(parents=True, exist_ok=True)
    cmd = _build_yt_dlp_base_args(cfg, probed.normalized.platform)
    cmd.extend(
        [
            "--skip-download",
            "--write-subs",
            "--no-write-auto-subs",
            "--sub-langs",
            lang,
            "--sub-format",
            "json3/vtt/srt/best",
            "-o",
            str(sub_dir / "manual.%(ext)s"),
            probed.normalized.normalized_url,
        ]
    )

    try:
        ret, _, _ = _run_cancellable_process(cmd, cancel_check=cancel_check, timeout=60.0)
        if ret != 0:
            return None
    except TaskCancelledError:
        raise
    except Exception:
        return None

    sub_files = sorted(
        [p for p in sub_dir.glob("manual.*") if p.is_file() and p.stat().st_size > 0],
        key=lambda p: {".json3": 0, ".vtt": 1, ".srt": 2}.get(p.suffix.lower(), 9),
    )
    if not sub_files:
        return None

    sub_file = sub_files[0]
    raw_text = sub_file.read_text(encoding="utf-8", errors="replace")

    try:
        if sub_file.suffix.lower() == ".json3":
            raw_segs = _parse_json3_subtitles(raw_text)
        elif sub_file.suffix.lower() in (".vtt", ".srt"):
            raw_segs = _parse_vtt_or_srt(raw_text)
        else:
            return None
    except Exception:
        return None

    ok, _reason = _is_valid_english_manual_subtitle(raw_segs, audio_duration)
    if not ok:
        return None

    if on_progress:
        on_progress(55.0, "正在按整句规则重排平台人工英文字幕...")

    aligner = LocalSegmentAligner(audio_path, cfg=cfg)
    try:
        seg_result = segment_from_segments(
            raw_segs,
            audio_duration=audio_duration,
            local_aligner=aligner.align_slice,
        )
        used_dev = aligner.device_used
    finally:
        aligner.close()

    if not seg_result.cues:
        return None

    platform_name = "YouTube" if probed.normalized.platform == "youtube" else "B 站"
    source_label = f"{platform_name} 人工英文字幕（{lang}，已整句重排）"
    return seg_result, source_label, used_dev


def generate_english_srt(
    *,
    audio_path: Path,
    audio_duration: float,
    dest_srt_path: Path,
    work_tmp_dir: Path,
    probed: Optional[ProbedVideo] = None,
    force_whisper: bool = False,
    device_override: Optional[str] = None,
    cfg: Optional[dict[str, Any]] = None,
    cancel_check: Optional[Callable[[], bool]] = None,
    on_progress: Optional[Callable[[float, str], None]] = None,
) -> SubtitleOutcome:
    """生成 UTF-8 标准整句英文 SRT（原子写入，确保不会破坏已有音频）。"""
    cfg = cfg or load_config()
    seg_result: Optional[SegmentationResult] = None
    source_code = "faster_whisper_small_en"
    source_label = "本地 Faster-Whisper（small.en）识别"
    device_used: Optional[str] = None

    # 1. 优先尝试平台人工纯英文字幕（除非用户要求强制重新识别）
    if not force_whisper and probed is not None:
        fetched = _try_fetch_platform_manual_subtitle(
            probed,
            work_tmp_dir,
            audio_path,
            audio_duration,
            cfg=cfg,
            cancel_check=cancel_check,
            on_progress=on_progress,
        )
        if fetched is not None:
            seg_result, source_label, device_used = fetched
            source_code = "platform_manual_en"

    # 2. 回退或强制使用本地 Faster-Whisper small.en 识别
    if seg_result is None:
        raw_segs, all_words, device_used = transcribe_audio_english(
            audio_path,
            cfg=cfg,
            device_override=device_override,
            cancel_check=cancel_check,
            on_progress=on_progress,
        )
        if all_words:
            seg_result = segment_from_words(all_words, audio_duration=audio_duration)
        else:
            seg_result = segment_from_segments(raw_segs, audio_duration=audio_duration)

        if not seg_result.cues:
            raise SubtitleError("未能从音频中识别出有效英文语音内容（可能是纯音乐或无声片段）。")

        source_code = "faster_whisper_small_en"
        source_label = f"本地 Faster-Whisper（small.en，{device_used}）"

    if cancel_check and cancel_check():
        raise TaskCancelledError("任务已被用户取消。")

    # 3. 原子写入 UTF-8（无 BOM）标准 SRT
    dest_srt_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_srt = dest_srt_path.with_name(f".{dest_srt_path.stem}.{os.getpid()}.tmp.srt")
    try:
        tmp_srt.write_text(seg_result.srt_text, encoding="utf-8", newline="\n")
        os.replace(tmp_srt, dest_srt_path)
    finally:
        if tmp_srt.exists():
            tmp_srt.unlink(missing_ok=True)

    return SubtitleOutcome(
        srt_path=dest_srt_path,
        source_code=source_code,
        source_label=source_label,
        cue_count=len(seg_result.cues),
        review_items=seg_result.review_items,
        device_used=device_used,
    )
