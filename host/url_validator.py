"""严格 URL 校验与归一化模块。

仅允许 HTTPS 协议的 B 站单条视频页（保留分 P 参数）和 YouTube 单条点播视频页
（剔除播放列表与跟踪参数），拒绝未知域名、非点播页面与非法参数。
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Optional
from urllib.parse import parse_qs, urlparse

# B 站视频 ID 规则：BV + 10 位 Base58，或 av + 数字
_BILI_BV_RE = re.compile(r"^/video/(BV[0-9A-Za-z]{10})(?:/.*)?$")
_BILI_AV_RE = re.compile(r"^/video/(av\d+)(?:/.*)?$", re.IGNORECASE)

# YouTube 11 位视频 ID 规则
_YT_ID_RE = re.compile(r"^[0-9A-Za-z_-]{11}$")

_BILI_HOSTS = {"www.bilibili.com", "bilibili.com", "m.bilibili.com"}
_YT_HOSTS = {
    "www.youtube.com",
    "youtube.com",
    "m.youtube.com",
    "music.youtube.com",
    "youtu.be",
}


class UrlValidationError(ValueError):
    """URL 校验失败时抛出的面向用户的中文异常。"""


@dataclass(frozen=True)
class NormalizedVideoUrl:
    """归一化后的单条视频地址信息。"""

    platform: str  # "bilibili" 或 "youtube"
    video_id: str  # BV号 / av号 / 11位YouTube ID
    page: int  # B 站分 P（默认 1）；YouTube 恒为 1
    normalized_url: str  # 清理所有无关跟踪与列表参数后的标准 HTTPS 地址
    video_key: str  # 唯一键，如 "bilibili:BV1xx411c7mD:p2" 或 "youtube:dQw4w9WgXcQ"
    had_playlist_param: bool = False  # 原始链接是否携带了播放列表参数（已被忽略）

    def to_dict(self) -> dict:
        return {
            "platform": self.platform,
            "video_id": self.video_id,
            "page": self.page,
            "normalized_url": self.normalized_url,
            "video_key": self.video_key,
            "had_playlist_param": self.had_playlist_param,
        }


def _parse_positive_int(raw_values: Optional[list[str]], default: int = 1) -> int:
    if not raw_values:
        return default
    raw = raw_values[0].strip()
    if not raw.isdigit():
        return default
    val = int(raw)
    if val < 1 or val > 9999:
        raise UrlValidationError(f"分 P 参数无效：{raw}")
    return val


def validate_and_normalize_url(raw_url: str) -> NormalizedVideoUrl:
    """校验并归一化浏览器当前页面 URL。

    Args:
        raw_url: 原始页面链接。

    Returns:
        NormalizedVideoUrl 对象。

    Raises:
        UrlValidationError: 链接不合法或不属于受支持的单条点播视频页。
    """
    if not raw_url or not isinstance(raw_url, str):
        raise UrlValidationError("当前页面地址为空，请打开 B 站或 YouTube 单个视频页面。")

    url_str = raw_url.strip()
    if len(url_str) > 2048:
        raise UrlValidationError("页面地址过长，拒绝处理。")

    parsed = urlparse(url_str)
    if parsed.scheme.lower() != "https":
        raise UrlValidationError("仅支持 HTTPS 视频页面，不支持本地页面或非加密链接。")

    host = (parsed.hostname or "").lower()
    if parsed.username or parsed.password:
        raise UrlValidationError("链接包含异常认证信息，已拒绝处理。")

    # 1. B 站单条视频校验
    if host in _BILI_HOSTS:
        path = parsed.path or ""
        m_bv = _BILI_BV_RE.match(path)
        m_av = _BILI_AV_RE.match(path)
        if not m_bv and not m_av:
            raise UrlValidationError(
                "当前不是 B 站单个点播视频页面（暂不支持首页、直播、番剧列表或合集页）。"
            )
        video_id = m_bv.group(1) if m_bv else m_av.group(1).lower()
        qs = parse_qs(parsed.query, keep_blank_values=False)
        page = _parse_positive_int(qs.get("p"), default=1)
        if page > 1:
            normalized = f"https://www.bilibili.com/video/{video_id}/?p={page}"
        else:
            normalized = f"https://www.bilibili.com/video/{video_id}/"
        return NormalizedVideoUrl(
            platform="bilibili",
            video_id=video_id,
            page=page,
            normalized_url=normalized,
            video_key=f"bilibili:{video_id}:p{page}",
            had_playlist_param=False,
        )

    # 2. YouTube 单条点播视频校验
    if host in _YT_HOSTS:
        qs = parse_qs(parsed.query, keep_blank_values=False)
        had_playlist = "list" in qs or "playlist" in (parsed.path or "").lower()
        video_id: Optional[str] = None

        if host == "youtu.be":
            seg = (parsed.path or "").strip("/").split("/")[0]
            if seg and _YT_ID_RE.match(seg):
                video_id = seg
        else:
            path = (parsed.path or "").rstrip("/")
            if path == "/watch":
                v_vals = qs.get("v")
                if v_vals and _YT_ID_RE.match(v_vals[0]):
                    video_id = v_vals[0]
            elif path.startswith("/shorts/"):
                seg = path[len("/shorts/") :].split("/")[0]
                if seg and _YT_ID_RE.match(seg):
                    video_id = seg
            elif path.startswith("/embed/"):
                seg = path[len("/embed/") :].split("/")[0]
                if seg and _YT_ID_RE.match(seg):
                    video_id = seg

        if not video_id:
            raise UrlValidationError(
                "当前不是 YouTube 单个点播视频页面（暂不支持频道首页、搜索页或纯播放列表页）。"
            )

        normalized = f"https://www.youtube.com/watch?v={video_id}"
        return NormalizedVideoUrl(
            platform="youtube",
            video_id=video_id,
            page=1,
            normalized_url=normalized,
            video_key=f"youtube:{video_id}",
            had_playlist_param=had_playlist,
        )

    raise UrlValidationError(
        f"当前网站（{host or '未知域名'}）暂不支持，仅支持 B 站（bilibili.com）和 YouTube（youtube.com）。"
    )
