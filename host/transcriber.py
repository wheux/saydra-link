"""本地 Faster-Whisper 英文语音识别模块。

特性：
1. 使用 FFmpeg 将输入音视频解码为 16 kHz 单声道 16-bit PCM，再转为 float32 numpy 数组送入模型，
   绕过 PyAV / 音频解码库兼容性问题；
2. 复用本机已有的 small.en 模型（不重复下载）；
3. 默认采用自动设备策略：先检测 GPU（CUDA）是否可用，若不可用、缺少 CUDA DLL 或显存不足，
   自动无缝回退到 CPU INT8；支持强制 CPU 模式；
4. 开启 word_timestamps=True 获取真实词级时间戳，并在完成后显式释放模型资源。
"""

from __future__ import annotations

import gc
import subprocess
from pathlib import Path
from typing import Any, Callable, Optional

import numpy as np

from .audio_extractor import AudioExtractionError, TaskCancelledError
from .config import load_config
from .env_check import check_cuda_ready, find_ffmpeg_pair, find_whisper_model_dir
from .srt_segmenter import RawSegment, WordTiming


class TranscriptionError(RuntimeError):
    """本地语音识别失败时的中文异常。"""


def decode_audio_to_pcm16k_float32(
    audio_path: Path,
    *,
    cfg: Optional[dict[str, Any]] = None,
    start_sec: Optional[float] = None,
    end_sec: Optional[float] = None,
) -> np.ndarray:
    """使用 FFmpeg 将任意音视频解码为 16 kHz 单声道 float32 PCM 数组。"""
    ffmpeg, _ = find_ffmpeg_pair(cfg)
    if not ffmpeg:
        raise TranscriptionError("未找到 ffmpeg.exe，无法解码音频。")

    cmd = [str(ffmpeg), "-v", "error"]
    if start_sec is not None and start_sec > 0:
        cmd.extend(["-ss", f"{start_sec:.3f}"])
    cmd.extend(["-i", str(audio_path)])
    if end_sec is not None:
        dur = max(0.2, end_sec - (start_sec or 0.0))
        cmd.extend(["-t", f"{dur:.3f}"])
    cmd.extend(
        [
            "-vn",
            "-ac",
            "1",
            "-ar",
            "16000",
            "-f",
            "s16le",
            "-acodec",
            "pcm_s16le",
            "pipe:1",
        ]
    )

    proc = subprocess.run(
        cmd,
        capture_output=True,
        shell=False,
        timeout=300,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", errors="replace").strip()
        raise TranscriptionError(f"FFmpeg 解码音频失败：{err}")

    pcm = np.frombuffer(proc.stdout, dtype=np.int16)
    if pcm.size == 0:
        raise TranscriptionError("音频解码后为空，无法进行语音识别。")
    return pcm.astype(np.float32) / 32768.0


def _load_whisper_model(
    model_dir: Path,
    preferred_device: str,
) -> tuple[Any, str]:
    """加载 Faster-Whisper 模型，GPU 不可用或出错时自动回退 CPU INT8。"""
    from faster_whisper import WhisperModel

    want_gpu = preferred_device == "auto"
    if want_gpu:
        cuda_ok, _ = check_cuda_ready()
        if cuda_ok:
            for compute_type in ("int8_float16", "float16"):
                try:
                    model = WhisperModel(
                        str(model_dir),
                        device="cuda",
                        compute_type=compute_type,
                        local_files_only=True,
                    )
                    return model, f"cuda ({compute_type})"
                except Exception:
                    continue

    # 默认 / 回退路径：CPU INT8
    model = WhisperModel(
        str(model_dir),
        device="cpu",
        compute_type="int8",
        local_files_only=True,
    )
    return model, "cpu (int8)"


_ENGLISH_PUNCTUATION_PROMPT = (
    "Hello, welcome to today's English podcast. "
    "Let's speak clearly with proper punctuation, periods, question marks, and complete sentences."
)


def _run_transcribe_with_model(
    model: Any,
    audio_array: np.ndarray,
    *,
    time_offset: float = 0.0,
    total_duration: Optional[float] = None,
    cancel_check: Optional[Callable[[], bool]] = None,
    on_progress: Optional[Callable[[float, str], None]] = None,
) -> tuple[list[RawSegment], list[WordTiming]]:
    segments_iter, _info = model.transcribe(
        audio_array,
        language="en",
        task="transcribe",
        beam_size=5,
        word_timestamps=True,
        vad_filter=True,
        vad_parameters={"min_silence_duration_ms": 400},
        initial_prompt=_ENGLISH_PUNCTUATION_PROMPT,
        # 关闭跨窗口文本条件依赖，防止 20~30 分钟长音频在中后段出现标点退化或漏句号漂移
        condition_on_previous_text=False,
    )

    raw_segments: list[RawSegment] = []
    all_words: list[WordTiming] = []
    dur = total_duration or (len(audio_array) / 16000.0)

    for seg in segments_iter:
        if cancel_check and cancel_check():
            raise TaskCancelledError("任务已被用户取消。")

        seg_words: list[WordTiming] = []
        if getattr(seg, "words", None):
            for w in seg.words:
                wt = WordTiming(
                    text=str(w.word),
                    start=float(w.start) + time_offset,
                    end=float(w.end) + time_offset,
                )
                seg_words.append(wt)
                all_words.append(wt)

        raw_segments.append(
            RawSegment(
                text=str(seg.text or ""),
                start=float(seg.start) + time_offset,
                end=float(seg.end) + time_offset,
                words=seg_words,
            )
        )

        if on_progress and dur > 0:
            pct = min(99.0, max(0.0, (float(seg.end) / dur) * 100.0))
            on_progress(pct, f"正在本地识别英文字幕（{pct:.0f}%）...")

    return raw_segments, all_words


def transcribe_audio_english(
    audio_path: Path,
    *,
    cfg: Optional[dict[str, Any]] = None,
    device_override: Optional[str] = None,
    cancel_check: Optional[Callable[[], bool]] = None,
    on_progress: Optional[Callable[[float, str], None]] = None,
) -> tuple[list[RawSegment], list[WordTiming], str]:
    """对完整音频进行本地 Faster-Whisper 英文识别，返回 (segments, words, device_used)。"""
    cfg = cfg or load_config()
    model_dir = find_whisper_model_dir(cfg)
    if not model_dir:
        raise TranscriptionError(
            "未找到本地 small.en 模型目录，请检查 D:\\pyVideoTrans\\app\\models\\models--Systran--faster-whisper-small.en。"
        )

    if cancel_check and cancel_check():
        raise TaskCancelledError("任务已被用户取消。")

    if on_progress:
        on_progress(2.0, "正在将音频解码为 16 kHz 单声道 PCM...")

    audio_array = decode_audio_to_pcm16k_float32(audio_path, cfg=cfg)
    total_dur = len(audio_array) / 16000.0
    preferred = (device_override or cfg.get("whisper_device") or "auto").lower()

    model = None
    device_used = "cpu (int8)"
    try:
        if on_progress:
            on_progress(5.0, "正在加载本地 Faster-Whisper small.en 模型...")
        model, device_used = _load_whisper_model(model_dir, preferred)
        try:
            if on_progress:
                on_progress(8.0, f"正在识别英文字幕（引擎：{device_used}）...")
            raw_segs, all_words = _run_transcribe_with_model(
                model,
                audio_array,
                total_duration=total_dur,
                cancel_check=cancel_check,
                on_progress=on_progress,
            )
            return raw_segs, all_words, device_used
        except TaskCancelledError:
            raise
        except Exception as exc:
            # 如果是 GPU 推理过程中出现 OOM 或 CUDA 运行时错误，自动回退 CPU INT8 重试
            if device_used.startswith("cuda"):
                del model
                model = None
                gc.collect()
                if on_progress:
                    on_progress(8.0, "显卡显存不足或 CUDA 异常，已自动回退到 CPU INT8 继续识别...")
                model, device_used = _load_whisper_model(model_dir, "cpu")
                raw_segs, all_words = _run_transcribe_with_model(
                    model,
                    audio_array,
                    total_duration=total_dur,
                    cancel_check=cancel_check,
                    on_progress=on_progress,
                )
                return raw_segs, all_words, f"{device_used}（GPU回退）"
            raise TranscriptionError(f"本地语音识别失败：{exc}") from exc
    finally:
        if model is not None:
            del model
        gc.collect()


class LocalSegmentAligner:
    """复用单个 Whisper 模型实例，对仅有段级时间戳的多句平台字幕做局部词级对齐。"""

    def __init__(self, audio_path: Path, cfg: Optional[dict[str, Any]] = None) -> None:
        self.audio_path = audio_path
        self.cfg = cfg or load_config()
        self._model: Any = None
        self.device_used: Optional[str] = None

    def _ensure_model(self) -> Any:
        if self._model is None:
            model_dir = find_whisper_model_dir(self.cfg)
            if not model_dir:
                raise TranscriptionError("未找到本地 small.en 模型。")
            preferred = str(self.cfg.get("whisper_device") or "auto").lower()
            self._model, self.device_used = _load_whisper_model(model_dir, preferred)
        return self._model

    def align_slice(self, start_sec: float, end_sec: float) -> list[WordTiming]:
        pad_start = max(0.0, start_sec - 0.35)
        pad_end = end_sec + 0.35
        audio_array = decode_audio_to_pcm16k_float32(
            self.audio_path, cfg=self.cfg, start_sec=pad_start, end_sec=pad_end
        )
        model = self._ensure_model()
        _, words = _run_transcribe_with_model(model, audio_array, time_offset=pad_start)
        return words

    def close(self) -> None:
        if self._model is not None:
            del self._model
            self._model = None
        gc.collect()
