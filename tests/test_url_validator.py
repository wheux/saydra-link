"""URL 校验与归一化单元测试。"""

from __future__ import annotations

import unittest

from host.url_validator import UrlValidationError, validate_and_normalize_url


class TestUrlValidator(unittest.TestCase):
    def test_bilibili_single_and_tracking_stripped(self) -> None:
        r = validate_and_normalize_url(
            "https://www.bilibili.com/video/BV1GJ411x7h7/?spm_id_from=333.1007.tianma.1-1-1.click&vd_source=abc123"
        )
        self.assertEqual(r.platform, "bilibili")
        self.assertEqual(r.video_id, "BV1GJ411x7h7")
        self.assertEqual(r.page, 1)
        self.assertEqual(r.normalized_url, "https://www.bilibili.com/video/BV1GJ411x7h7/")

    def test_bilibili_non_first_page_preserved(self) -> None:
        r = validate_and_normalize_url(
            "https://www.bilibili.com/video/BV1GJ411x7h7/?p=3&spm_id_from=333.788.player.switch"
        )
        self.assertEqual(r.page, 3)
        self.assertEqual(r.normalized_url, "https://www.bilibili.com/video/BV1GJ411x7h7/?p=3")
        self.assertEqual(r.video_key, "bilibili:BV1GJ411x7h7:p3")

    def test_youtube_playlist_ignored(self) -> None:
        r = validate_and_normalize_url(
            "https://www.youtube.com/watch?v=aqz-KE-bpKQ&list=PL1234567890&index=4&si=trackme&t=35s"
        )
        self.assertEqual(r.platform, "youtube")
        self.assertEqual(r.video_id, "aqz-KE-bpKQ")
        self.assertEqual(r.normalized_url, "https://www.youtube.com/watch?v=aqz-KE-bpKQ")
        self.assertTrue(r.had_playlist_param)

    def test_youtube_short_and_youtu_be(self) -> None:
        r1 = validate_and_normalize_url("https://youtu.be/aqz-KE-bpKQ?si=xyz")
        self.assertEqual(r1.normalized_url, "https://www.youtube.com/watch?v=aqz-KE-bpKQ")
        r2 = validate_and_normalize_url("https://www.youtube.com/shorts/aqz-KE-bpKQ?feature=share")
        self.assertEqual(r2.normalized_url, "https://www.youtube.com/watch?v=aqz-KE-bpKQ")

    def test_reject_invalid_urls(self) -> None:
        bad_urls = [
            "http://www.youtube.com/watch?v=aqz-KE-bpKQ",  # 非 HTTPS
            "https://www.youtube.com/playlist?list=PL123456",  # 纯播放列表
            "https://www.bilibili.com/",  # 首页
            "https://example.com/video/123",  # 未知域名
            "file:///D:/test.mp4",  # 本地文件
        ]
        for u in bad_urls:
            with self.assertRaises(UrlValidationError, msg=f"应拒绝：{u}"):
                validate_and_normalize_url(u)


if __name__ == "__main__":
    unittest.main()
