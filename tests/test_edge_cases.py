"""端到端异常与边界场景验收测试。

覆盖交接文档验收清单：
1. 关闭弹窗后后台继续处理（Native Messaging 宿主退出后 worker 独立完成）；
2. 取消任务与临时目录清理；
3. 断网（代理不可达）中文报错与恢复后重试；
4. 同名不同视频文件保护（追加视频 ID，原文件完整不被覆盖）；
5. 全部实测 M4A 文件的 ffprobe 纯音频流校验。
"""

from __future__ import annotations

import json
import struct
import subprocess
import tempfile
import time
import unittest
from pathlib import Path

from host.audio_extractor import build_base_filename, ffprobe_media
from host.config import TMP_DIR, load_config, save_config
from host.task_store import get_task
from host.url_validator import validate_and_normalize_url

LAUNCHER = Path(r"D:\ListeningHelper\scripts\native_host_launcher.cmd")


def send_single_native_msg(payload: dict) -> dict:
    """模拟弹窗发起一次 Native Messaging 请求后立即关闭连接（模拟关闭弹窗）。"""
    proc = subprocess.Popen(
        [str(LAUNCHER)],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        shell=False,
    )
    try:
        assert proc.stdin is not None and proc.stdout is not None
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        proc.stdin.write(struct.pack("<I", len(raw)) + raw)
        proc.stdin.flush()
        hdr = proc.stdout.read(4)
        if len(hdr) < 4:
            err = proc.stderr.read().decode("utf-8", errors="replace") if proc.stderr else ""
            raise RuntimeError(f"宿主无响应：{err}")
        n = struct.unpack("<I", hdr)[0]
        resp = json.loads(proc.stdout.read(n).decode("utf-8"))
        # 立即关闭 stdin 让宿主退出，模拟关闭弹窗
        proc.stdin.close()
        proc.wait(timeout=10)
        return resp
    finally:
        for pipe in (proc.stdin, proc.stdout, proc.stderr):
            if pipe is not None:
                try:
                    pipe.close()
                except Exception:
                    pass
        if proc.poll() is None:
            proc.kill()


class TestEdgeCases(unittest.TestCase):
    def test_same_name_different_video_preserves_original(self) -> None:
        """同名不同视频必须追加视频 ID，绝不覆盖原文件。"""
        with tempfile.TemporaryDirectory(dir=str(TMP_DIR)) as d:
            out_dir = Path(d)
            existing = out_dir / "My Lesson.m4a"
            existing.write_bytes(b"ORIGINAL_PROTECTED_BYTES")

            norm = validate_and_normalize_url("https://www.youtube.com/watch?v=abcdefghijk")
            base = build_base_filename(
                title="My Lesson",
                part_title="",
                normalized=norm,
                output_dir=out_dir,
            )
            self.assertEqual(base.name, "My Lesson_abcdefghijk")
            self.assertEqual(existing.read_bytes(), b"ORIGINAL_PROTECTED_BYTES")

    def test_popup_close_continues_and_cancel_cleans_tmp(self) -> None:
        """测试：1) 宿主退出后后台继续运行并完成；2) 取消任务后状态为 cancelled 且临时文件清理。"""
        orig_cfg = load_config()
        test_out = Path(r"D:\精听材料\_verify_edge")
        test_out.mkdir(parents=True, exist_ok=True)
        try:
            save_config({"output_dir": str(test_out), "proxy_mode": "system"})

            # 1) 启动一个 B 站纯音频任务，立刻退出宿主进程（模拟关闭弹窗）
            start_resp = send_single_native_msg(
                {
                    "action": "start_task",
                    "url": "https://www.bilibili.com/video/av582553660/",
                    "mode": "audio",
                    "title": "PopupCloseTest",
                }
            )
            self.assertTrue(start_resp.get("ok"), msg=str(start_resp))
            tid = start_resp["task"]["task_id"]

            # 独立轮询直到后台 worker 自主完成
            deadline = time.time() + 60
            final = None
            while time.time() < deadline:
                final = get_task(tid)
                if final and final["status"] in ("completed", "failed", "cancelled"):
                    break
                time.sleep(0.5)

            self.assertIsNotNone(final)
            assert final is not None
            self.assertEqual(final["status"], "completed", msg=str(final))
            self.assertTrue(Path(final["audio_path"]).is_file())
            self.assertFalse((TMP_DIR / f"task_{tid}").exists())

            # 2) 测试取消任务：启动强制 Whisper 任务，稍候取消
            start_cancel = send_single_native_msg(
                {
                    "action": "start_task",
                    "url": "https://www.bilibili.com/video/av582553660/",
                    "mode": "audio_and_srt",
                    "force_whisper": True,
                }
            )
            self.assertTrue(start_cancel.get("ok"), msg=str(start_cancel))
            cancel_tid = start_cancel["task"]["task_id"]
            time.sleep(1.2)
            cancel_resp = send_single_native_msg({"action": "cancel_task", "task_id": cancel_tid})
            self.assertTrue(cancel_resp.get("ok"), msg=str(cancel_resp))

            deadline = time.time() + 25
            c_final = None
            while time.time() < deadline:
                c_final = get_task(cancel_tid)
                if c_final and c_final["status"] in ("cancelled", "completed", "failed"):
                    break
                time.sleep(0.4)
            self.assertIsNotNone(c_final)
            assert c_final is not None
            self.assertEqual(c_final["status"], "cancelled", msg=str(c_final))
            # 原已完成音频依然完好
            self.assertTrue(Path(final["audio_path"]).is_file())
            self.assertFalse((TMP_DIR / f"task_{cancel_tid}").exists())

            # 3) 测试断网（不可达代理）报错与恢复重试
            save_config({"proxy_mode": "custom", "proxy_url": "http://127.0.0.1:19999"})
            fail_start = send_single_native_msg(
                {
                    "action": "start_task",
                    "url": "https://www.youtube.com/watch?v=N9B59PHIFbA",
                    "mode": "audio",
                }
            )
            self.assertTrue(fail_start.get("ok"), msg=str(fail_start))
            fail_tid = fail_start["task"]["task_id"]

            deadline = time.time() + 40
            f_final = None
            while time.time() < deadline:
                f_final = get_task(fail_tid)
                if f_final and f_final["status"] in ("failed", "completed", "cancelled"):
                    break
                time.sleep(0.5)
            self.assertIsNotNone(f_final)
            assert f_final is not None
            self.assertEqual(f_final["status"], "failed", msg=str(f_final))
            self.assertTrue(f_final.get("error"), msg="应返回清晰的中文失败原因")

            # 恢复系统代理后重试
            save_config({"proxy_mode": "system", "proxy_url": ""})
            retry_resp = send_single_native_msg({"action": "retry_task", "task_id": fail_tid})
            self.assertTrue(retry_resp.get("ok"), msg=str(retry_resp))
            retry_tid = retry_resp["task"]["task_id"]

            deadline = time.time() + 60
            r_final = None
            while time.time() < deadline:
                r_final = get_task(retry_tid)
                if r_final and r_final["status"] in ("completed", "failed", "cancelled"):
                    break
                time.sleep(0.5)
            self.assertIsNotNone(r_final)
            assert r_final is not None
            self.assertEqual(r_final["status"], "completed", msg=str(r_final))
            self.assertTrue(Path(r_final["audio_path"]).is_file())
            self.assertFalse((TMP_DIR / f"task_{retry_tid}").exists())
        finally:
            save_config(
                {
                    "output_dir": orig_cfg["output_dir"],
                    "proxy_mode": orig_cfg["proxy_mode"],
                    "proxy_url": orig_cfg["proxy_url"],
                }
            )

    def test_verify_real_m4a_files_audio_only(self) -> None:
        """用 ffprobe 验证实测生成的所有 M4A 文件均仅有音频流、无视频流。"""
        real_dir = Path(r"D:\精听材料\_verify_real")
        m4as = list(real_dir.rglob("*.m4a"))
        self.assertGreaterEqual(len(m4as), 2, "实测目录中应有生成的 M4A 文件")
        for m4a in m4as:
            info = ffprobe_media(m4a)
            streams = info.get("streams") or []
            audio_streams = [s for s in streams if s.get("codec_type") == "audio"]
            video_streams = [s for s in streams if s.get("codec_type") == "video"]
            self.assertEqual(len(video_streams), 0, msg=f"{m4a.name} 不应包含视频流")
            self.assertGreaterEqual(len(audio_streams), 1, msg=f"{m4a.name} 应包含音频流")


if __name__ == "__main__":
    unittest.main()
