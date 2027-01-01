"""独立后台任务执行进程（worker）。

由 native_host 或 cli 以独立进程启动，关闭浏览器弹窗、切换标签页后继续执行，
按 task_id 持续原子更新状态，并在任务结束（成功/失败/取消）时彻底清理本次临时文件。
"""

from __future__ import annotations

import logging
import os
import shutil
import sys
import traceback
from pathlib import Path
from typing import Optional

from .audio_extractor import (
    AudioExtractionError,
    TaskCancelledError,
    download_and_extract_m4a,
    probe_video,
    validate_m4a_file,
)
from .config import LOGS_DIR, TMP_DIR, ensure_app_dirs, load_config, validate_d_drive_dir
from .subtitle_engine import SubtitleError, generate_english_srt
from .task_store import (
    clear_cancel_flag,
    get_task,
    is_cancel_requested,
    lookup_existing_audio,
    record_completed_media,
    update_task,
)
from .url_validator import UrlValidationError, validate_and_normalize_url


def _setup_logger(task_id: str) -> logging.Logger:
    ensure_app_dirs()
    logger = logging.getLogger(f"worker.{task_id}")
    logger.setLevel(logging.INFO)
    if not logger.handlers:
        fh = logging.FileHandler(LOGS_DIR / "worker.log", encoding="utf-8")
        fmt = logging.Formatter("%(asctime)s [%(levelname)s] [%(name)s] %(message)s")
        fh.setFormatter(fmt)
        logger.addHandler(fh)
    return logger


def run_task(task_id: str, device_override: Optional[str] = None) -> int:
    """执行指定 task_id 的完整下载/转换/转录流程。"""
    logger = _setup_logger(task_id)
    task = get_task(task_id)
    if not task:
        logger.error("未找到任务记录：%s", task_id)
        return 1

    update_task(task_id, worker_pid=os.getpid())
    work_tmp_dir = TMP_DIR / f"task_{task_id}"
    cfg = load_config()
    audio_path: Optional[Path] = None
    audio_duration: float = 0.0

    def cancel_check() -> bool:
        return is_cancel_requested(task_id)

    try:
        output_dir = validate_d_drive_dir(task.get("output_dir") or cfg["output_dir"])
        output_dir.mkdir(parents=True, exist_ok=True)
        mode = str(task.get("mode") or "audio")
        force_whisper = bool(task.get("force_whisper"))
        normalized = validate_and_normalize_url(str(task.get("normalized_url") or ""))

        if cancel_check():
            raise TaskCancelledError("任务已被用户取消。")

        # 1. 检查是否已有可复用的 M4A（用于单独重试字幕 / 补做字幕，避免重复下载）
        existing_audio_str = task.get("existing_audio_path") or task.get("audio_path")
        if not existing_audio_str:
            existing_audio_str = lookup_existing_audio(normalized.video_key, str(output_dir))

        reuse_audio = False
        if existing_audio_str and Path(existing_audio_str).is_file():
            try:
                stats = validate_m4a_file(Path(existing_audio_str), cfg=cfg)
                audio_path = Path(existing_audio_str)
                audio_duration = float(stats["duration"])
                reuse_audio = True
                logger.info("复用已有校验通过的 M4A：%s", audio_path)
            except Exception as exc:
                logger.warning("已有 M4A 校验未通过，将重新下载：%s", exc)
                audio_path = None
                reuse_audio = False

        # 2. 解析视频元数据（需要下载音频，或者生成字幕且未强制 Whisper 时用于探测人工字幕）
        probed = None
        need_probe = (not reuse_audio) or (mode in ("audio_and_srt", "srt_only") and not force_whisper)
        if need_probe:
            update_task(
                task_id,
                status="probing",
                stage_label="解析中",
                progress=5,
                detail="正在核对视频标题、分 P 与独立音轨...",
            )
            try:
                probed = probe_video(normalized, cfg=cfg, cancel_check=cancel_check)
                update_task(
                    task_id,
                    title=probed.title,
                    part_title=probed.part_title,
                    duration=probed.duration,
                )
            except TaskCancelledError:
                raise
            except Exception as exc:
                # 如果已经复用本地 M4A 仅补做字幕，且平台元数据探测失败，则直接降级走本地 Whisper 而不阻断
                if reuse_audio and mode in ("audio_and_srt", "srt_only"):
                    logger.warning("复用音频补做字幕时探测平台信息失败，直接走本地 Whisper：%s", exc)
                    probed = None
                else:
                    raise

        # 3. 下载并封装/转码 M4A（未复用时执行）
        if not reuse_audio:
            assert probed is not None
            update_task(
                task_id,
                status="downloading",
                stage_label="下载中",
                progress=10,
                detail="正在下载独立音轨...",
            )

            def on_dl_progress(pct: float, msg: str) -> None:
                # 下载阶段占 10% -> 55%（纯音频模式占 10% -> 85%）
                span = 45.0 if mode != "audio" else 75.0
                update_task(
                    task_id,
                    status="downloading",
                    stage_label="下载中",
                    progress=int(10 + (pct / 100.0) * span),
                    detail=msg,
                )

            def on_conv(msg: str) -> None:
                update_task(
                    task_id,
                    status="converting",
                    stage_label="转换中",
                    progress=60 if mode != "audio" else 90,
                    detail=msg,
                )

            audio_path, audio_stats = download_and_extract_m4a(
                probed,
                output_dir,
                work_tmp_dir,
                cfg=cfg,
                cancel_check=cancel_check,
                on_download_progress=on_dl_progress,
                on_converting=on_conv,
            )
            audio_duration = float(audio_stats["duration"])
            # 立即记录已完成的 M4A：即使后续字幕失败，音频也安全保留且可免下载重试字幕
            record_completed_media(
                video_key=normalized.video_key,
                audio_path=str(audio_path),
                title=probed.title,
            )
            update_task(
                task_id,
                audio_path=str(audio_path),
                duration=audio_duration,
            )
            logger.info("M4A 音频生成并校验成功：%s (%.2fs)", audio_path, audio_duration)
        else:
            update_task(
                task_id,
                audio_path=str(audio_path),
                duration=audio_duration,
                detail="已检测到本地同名 M4A，跳过重复下载...",
            )

        # 若仅下载音频，至此完成
        if mode == "audio":
            update_task(
                task_id,
                status="completed",
                stage_label="已完成",
                progress=100,
                detail="音频已保存并通过校验，可直接导入 Saydra 精听。",
                error=None,
                can_retry_subtitle=False,
            )
            return 0

        # 4. 生成同名英文 SRT（字幕失败时保留已完成 M4A，并允许单独重试字幕）
        assert audio_path is not None
        dest_srt = audio_path.with_suffix(".srt")
        update_task(
            task_id,
            status="transcribing",
            stage_label="转录中",
            progress=65 if not reuse_audio else 15,
            detail="正在准备生成整句英文字幕...",
        )

        def on_sub_progress(pct: float, msg: str) -> None:
            base = 65.0 if not reuse_audio else 15.0
            span = 98.0 - base
            update_task(
                task_id,
                status="transcribing",
                stage_label="转录中",
                progress=int(base + (pct / 100.0) * span),
                detail=msg,
            )

        try:
            outcome = generate_english_srt(
                audio_path=audio_path,
                audio_duration=audio_duration,
                dest_srt_path=dest_srt,
                work_tmp_dir=work_tmp_dir,
                probed=probed,
                force_whisper=force_whisper,
                device_override=device_override,
                cfg=cfg,
                cancel_check=cancel_check,
                on_progress=on_sub_progress,
            )
        except TaskCancelledError:
            raise
        except Exception as exc:
            err_msg = str(exc) if isinstance(exc, (SubtitleError, AudioExtractionError)) else f"英文字幕生成失败：{exc}"
            logger.error("字幕生成失败（已保留 M4A）：%s\n%s", err_msg, traceback.format_exc())
            update_task(
                task_id,
                status="failed",
                stage_label="字幕失败（音频已保留）",
                progress=100,
                detail="M4A 音频已保留，可点击“重试字幕”单独补做，无需重新下载。",
                error=err_msg,
                can_retry_subtitle=True,
            )
            return 2

        record_completed_media(
            video_key=normalized.video_key,
            audio_path=str(audio_path),
            srt_path=str(outcome.srt_path),
            title=task.get("title") or (probed.title if probed else audio_path.stem),
            subtitle_source=outcome.source_label,
        )

        bilingual = None
        if task.get("auto_translate"):
            from . import desktop_key
            from .translate_srt import translate

            def checkpoint(done, total):
                if cancel_check():
                    raise TaskCancelledError("取消翻译")
                update_task(task_id, stage_label=f"正在翻译 {done}/{total}",
                            progress=95 + int(4 * done / total))

            update_task(task_id, srt_path=str(outcome.srt_path), stage_label="准备翻译",
                        detail="英文已保存，正在生成双语字幕")
            try:
                key = desktop_key.load() or os.getenv("DEEPSEEK_API_KEY")
                if not key:
                    raise ValueError("请先设置 DeepSeek 密钥")
                bilingual = translate(Path(outcome.srt_path), key, checkpoint)
            except TaskCancelledError:
                raise
            except Exception as exc:
                reason = "同名双语文件已存在" if isinstance(exc, FileExistsError) else "请检查密钥、余额或网络"
                update_task(task_id, status="failed", stage_label="翻译失败", progress=100,
                            error=f"{reason}，音频和英文已保留，可手动翻译。")
                return 2

        review_note = ""
        if outcome.review_items:
            review_note = f"（有 {len(outcome.review_items)} 处段级字幕建议校对，SRT 正文未受污染）"

        update_task(
            task_id,
            status="completed",
            stage_label="音频、英文和双语字幕已完成" if bilingual else "已完成",
            bilingual_path=str(bilingual) if bilingual else None,
            progress=100,
            detail=f"已生成音频和 {outcome.cue_count} 句英文字幕{review_note}。" + ("已生成双语字幕。" if bilingual else ""),
            srt_path=str(outcome.srt_path),
            subtitle_source=outcome.source_label,
            whisper_device_used=outcome.device_used,
            review_items=outcome.review_items,
            error=None,
            can_retry_subtitle=False,
        )
        logger.info(
            "任务完成：M4A=%s, SRT=%s, source=%s, cues=%d",
            audio_path,
            outcome.srt_path,
            outcome.source_label,
            outcome.cue_count,
        )
        return 0

    except TaskCancelledError:
        logger.info("任务已取消：%s", task_id)
        update_task(
            task_id,
            status="cancelled",
            stage_label="已取消",
            detail="任务已取消，临时文件已清理。",
            error=None,
            can_retry_subtitle=bool(audio_path and audio_path.is_file()),
        )
        return 0
    except (UrlValidationError, AudioExtractionError, SubtitleError) as exc:
        logger.error("任务失败：%s", exc)
        update_task(
            task_id,
            status="failed",
            stage_label="失败",
            detail=str(exc),
            error=str(exc),
            can_retry_subtitle=bool(audio_path and audio_path.is_file()),
        )
        return 1
    except Exception as exc:
        logger.error("任务未预期异常：%s\n%s", exc, traceback.format_exc())
        update_task(
            task_id,
            status="failed",
            stage_label="失败",
            detail=f"处理失败：{exc}",
            error=f"处理失败：{exc}",
            can_retry_subtitle=bool(audio_path and audio_path.is_file()),
        )
        return 1
    finally:
        # 无论成功、失败还是取消，彻底清理本次任务的临时工作目录
        clear_cancel_flag(task_id)
        if work_tmp_dir.exists():
            shutil.rmtree(work_tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit(2)
    dev_override = sys.argv[2] if len(sys.argv) >= 3 and sys.argv[2] else None
    sys.exit(run_task(sys.argv[1], device_override=dev_override))
