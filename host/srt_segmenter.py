"""英文整句断句与标准 SRT 生成模块。

核心原则（对齐 Saydra 精听体验）：
1. 一条字幕 = 一句完整的话；19 秒不是上限，长句可超过 19 秒，绝不因时长硬截断未完语义；
2. 把跨段的半句话接起来，把同一段里的多句独立发言分开；
3. 保留简短回答（如 "Five years." / "Eight years." / "Yes."），不把不同人的回答拼在一起；
4. 拆句优先用实际词级时间戳；只有段级时间戳时先尝试局部对齐，无法准确拆分则保留原段并输出待校对记录；
5. 时间轴严格单调递增、无重叠、结束晚于开始且不超过音频总时长，输出 UTF-8 纯英文标准 SRT。
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any, Callable, Optional

# 常见缩写：末尾点号不表示句末终止
_ABBREVIATIONS = {
    "mr.",
    "mrs.",
    "ms.",
    "dr.",
    "prof.",
    "sr.",
    "jr.",
    "st.",
    "vs.",
    "etc.",
    "e.g.",
    "i.e.",
    "a.m.",
    "p.m.",
    "u.s.",
    "u.k.",
    "u.n.",
    "u.s.a.",
    "no.",
    "fig.",
    "vol.",
    "inc.",
    "ltd.",
    "co.",
    "corp.",
    "jan.",
    "feb.",
    "mar.",
    "apr.",
    "aug.",
    "sep.",
    "sept.",
    "oct.",
    "nov.",
    "dec.",
    "mon.",
    "tue.",
    "tues.",
    "wed.",
    "thu.",
    "thur.",
    "thurs.",
    "fri.",
    "sat.",
    "sun.",
    "approx.",
    "dept.",
    "est.",
    "min.",
    "max.",
}

# 句尾若停在这些词上，说明语义高度可能尚未说完
_INCOMPLETE_TRAILING_WORDS = {
    "a",
    "an",
    "the",
    "and",
    "but",
    "or",
    "nor",
    "so",
    "yet",
    "because",
    "although",
    "though",
    "while",
    "whereas",
    "if",
    "unless",
    "until",
    "since",
    "when",
    "whenever",
    "where",
    "that",
    "which",
    "who",
    "whom",
    "whose",
    "of",
    "in",
    "on",
    "at",
    "to",
    "for",
    "with",
    "from",
    "by",
    "about",
    "into",
    "onto",
    "as",
    "like",
    "than",
    "my",
    "your",
    "his",
    "her",
    "its",
    "our",
    "their",
    "this",
    "these",
    "those",
    "is",
    "are",
    "was",
    "were",
    "be",
    "been",
    "have",
    "has",
    "had",
    "will",
    "would",
    "could",
    "should",
    "can",
    "may",
    "might",
    "must",
    "to",
    "just",
    "really",
    "very",
    "uh",
    "um",
    "all",
    "not",
    "no",
    "both",
    "each",
    "every",
    "some",
    "any",
    "more",
    "most",
}

# 模型偶发漏掉句号时，若伴随清晰词间停顿且下词为以下大写开头的常见新句引导词，可辅助判定句界
_IMPLICIT_SENTENCE_STARTERS = {
    "i",
    "i'm",
    "i've",
    "i'll",
    "i'd",
    "we",
    "we're",
    "we've",
    "we'll",
    "you",
    "you're",
    "you've",
    "you'll",
    "they",
    "they're",
    "they've",
    "they'll",
    "he",
    "he's",
    "she",
    "she's",
    "it",
    "it's",
    "this",
    "that",
    "that's",
    "these",
    "those",
    "there",
    "there's",
    "here",
    "here's",
    "so",
    "but",
    "and",
    "however",
    "instead",
    "actually",
    "honestly",
    "exactly",
    "yes",
    "no",
    "yeah",
    "well",
    "now",
    "next",
    "first",
    "second",
    "third",
    "finally",
    "let",
    "let's",
    "just",
    "what",
    "why",
    "how",
    "when",
    "where",
    "if",
    "for",
    "by",
    "in",
    "on",
    "to",
    "spot",
    "thanks",
    "thank",
    "bye",
    "all",
    "okay",
    "ok",
    "sure",
    "right",
    "think",
    "connect",
    "picture",
}

_CLOSING_TRAILERS = "\"'”’)]}"
_SENTENCE_END_CHARS = ".?!"
_HTML_TAG_RE = re.compile(r"<[^>]+>")
_STAGE_DIRECTION_ONLY_RE = re.compile(r"^[\[\(\{（【]\s*[A-Za-z0-9\s,&\-♪♫]+\s*[\]\)\}）】]$")
_MULTI_SPACE_RE = re.compile(r"\s+")
_SINGLE_INITIAL_RE = re.compile(r"^[A-Z]\.$")
_DOTTED_ACRONYM_RE = re.compile(r"^(?:[A-Za-z]\.){2,}$")
_DECIMAL_OR_VERSION_RE = re.compile(r"^\d+(?:\.\d+)+$")


@dataclass
class WordTiming:
    text: str
    start: float
    end: float


@dataclass
class RawSegment:
    text: str
    start: float
    end: float
    words: list[WordTiming] = field(default_factory=list)


@dataclass
class SubtitleCue:
    index: int
    start: float
    end: float
    text: str
    needs_review: bool = False
    review_reason: str = ""


@dataclass
class SegmentationResult:
    cues: list[SubtitleCue]
    review_items: list[dict[str, Any]]
    srt_text: str


def clean_caption_text(text: str) -> str:
    """清理 HTML 标签、控制字符与多余空白，合并为单行干净英文。"""
    s = _HTML_TAG_RE.sub("", text or "")
    s = s.replace("\u200b", "").replace("\ufeff", "")
    s = s.replace("\r\n", " ").replace("\n", " ").replace("\r", " ")
    s = _MULTI_SPACE_RE.sub(" ", s).strip()
    # 修复常见标点前多出的空格，以及 Whisper 偶发的 "G -forces" 连字符前空格
    s = re.sub(r"\s+([,.;:?!])", r"\1", s)
    s = re.sub(r"([A-Za-z])\s+-([A-Za-z])", r"\1-\2", s)
    return s


def _strip_closing_trailers(token: str) -> str:
    return token.rstrip(_CLOSING_TRAILERS)


def _is_non_terminal_dot_token(token: str) -> bool:
    core = _strip_closing_trailers(token.strip())
    if not core.endswith("."):
        return True
    low = core.lower()
    if low in _ABBREVIATIONS:
        return True
    if _SINGLE_INITIAL_RE.match(core) or _DOTTED_ACRONYM_RE.match(core):
        return True
    if _DECIMAL_OR_VERSION_RE.match(core):
        return True
    return False


def _starts_with_lowercase_continuation(next_text: str) -> bool:
    stripped = next_text.lstrip("\"'“‘([{ ")
    if not stripped:
        return False
    first = stripped[0]
    if not first.islower():
        return False
    return True


def _last_plain_word(text: str) -> str:
    tokens = text.strip().split()
    if not tokens:
        return ""
    return re.sub(r"^[^A-Za-z0-9']+|[^A-Za-z0-9']+$", "", tokens[-1]).lower()


def _has_terminal_punctuation(text: str) -> bool:
    s = _strip_closing_trailers(text.strip())
    if not s:
        return False
    if s.endswith("...") or s.endswith("…"):
        return False
    if s[-1] in ("?", "!"):
        return True
    if s[-1] == ".":
        last_tok = s.split()[-1]
        return not _is_non_terminal_dot_token(last_tok)
    return False


def _is_incomplete_clause(text: str) -> bool:
    s = text.strip()
    if not s:
        return True
    if _has_terminal_punctuation(s):
        return False
    if s.endswith((",", ";", ":", "-", "—", "...", "…")):
        return True
    last_w = _last_plain_word(s)
    if last_w in _INCOMPLETE_TRAILING_WORDS:
        return True
    return True


def _is_word_sentence_end(
    buf_words: list[WordTiming],
    next_word: Optional[WordTiming],
) -> bool:
    """判断当前词列表末尾是否构成一个完整句子的自然句界。"""
    if not buf_words:
        return False
    curr = buf_words[-1]
    token = curr.text.strip()
    core = _strip_closing_trailers(token)
    if not core:
        return False

    gap = (next_word.start - curr.end) if next_word is not None else 99.0

    # 1. 省略号特殊处理：仅在后续明显停顿或新句大写开头时断开
    if core.endswith("...") or core.endswith("…"):
        if next_word is None:
            return True
        if gap >= 0.8 and not _starts_with_lowercase_continuation(next_word.text):
            return True
        return False

    # 2. 问号 / 感叹号：强句末标志
    if core[-1] in ("?", "!"):
        # 若紧接着同句小写续写且几乎无停顿（极罕见），保持不切
        if next_word is not None and gap < 0.08 and _starts_with_lowercase_continuation(next_word.text):
            return False
        return True

    # 3. 句号：排除缩写、首字母、小数、以及模型误加在半句中间的伪句号
    if core[-1] == ".":
        if _is_non_terminal_dot_token(token):
            return False
        if next_word is not None and gap < 0.16 and _starts_with_lowercase_continuation(next_word.text):
            return False
        return True

    # 4. 偶发漏句号时的隐式句界识别：清晰停顿 + 大写强句首词 + 当前句语义结构较完整
    if next_word is not None:
        last_w = _last_plain_word(core)
        not_broken_tail = (
            last_w not in _INCOMPLETE_TRAILING_WORDS
            and not core.endswith((",", ";", ":", "-", "—"))
        )
        nxt_raw = next_word.text.strip().lstrip("\"'“‘([{")
        nxt_plain = re.sub(r"[^A-Za-z']+", "", nxt_raw).lower()
        nxt_is_cap_starter = (
            bool(nxt_raw)
            and nxt_raw[0].isupper()
            and nxt_plain in _IMPLICIT_SENTENCE_STARTERS
            and nxt_plain != "i"  # 单独大写 I 常在句中出现，不能仅凭 0.45s 停顿切
        )
        if gap >= 0.45 and nxt_is_cap_starter and len(buf_words) >= 4 and not_broken_tail:
            return True

        # 长停顿兜底（>= 1.6s）：避免无标点口语无限粘连，仍保护未完连接词/冠词/固定搭配（如 All right）
        if gap >= 1.6 and len(buf_words) >= 2 and not_broken_tail:
            return True

    return False


def _join_words(words: list[WordTiming]) -> str:
    parts: list[str] = []
    for w in words:
        t = w.text.strip()
        if not t:
            continue
        # 处理 Whisper 偶发将独立标点或缩写后缀拆成单独词的情况
        if parts and (
            t[0] in ",.;:?!)]}\"”’"
            or t in ("'s", "'t", "'re", "'ve", "'ll", "'d", "'m", "n't")
        ):
            parts[-1] = parts[-1] + t
        elif parts and parts[-1].endswith(("-", "—", "(", "[", "“", "‘")):
            parts[-1] = parts[-1] + t
        else:
            parts.append(t)
    return clean_caption_text(" ".join(parts))


def split_text_into_sentences(text: str) -> list[str]:
    """将纯英文文本按完整句子拆分成列表（保护缩写、小数和省略号）。"""
    cleaned = clean_caption_text(text)
    if not cleaned:
        return []
    tokens = cleaned.split(" ")
    sentences: list[str] = []
    buf: list[str] = []

    for i, tok in enumerate(tokens):
        buf.append(tok)
        nxt = tokens[i + 1] if i + 1 < len(tokens) else None
        core = _strip_closing_trailers(tok)
        if not core:
            continue
        if core.endswith("...") or core.endswith("…"):
            if nxt and not _starts_with_lowercase_continuation(nxt):
                sentences.append(" ".join(buf))
                buf = []
            continue
        if core[-1] in ("?", "!"):
            sentences.append(" ".join(buf))
            buf = []
            continue
        if core[-1] == "." and not _is_non_terminal_dot_token(tok):
            if nxt and _starts_with_lowercase_continuation(nxt):
                continue
            sentences.append(" ".join(buf))
            buf = []

    if buf:
        sentences.append(" ".join(buf))
    return [clean_caption_text(s) for s in sentences if clean_caption_text(s)]


def format_srt_timestamp(seconds: float) -> str:
    """将秒数格式化为标准 SRT 时间戳 HH:MM:SS,mmm。"""
    ms_total = max(0, int(round(seconds * 1000)))
    hours, rem = divmod(ms_total, 3_600_000)
    minutes, rem = divmod(rem, 60_000)
    secs, ms = divmod(rem, 1000)
    return f"{hours:02d}:{minutes:02d}:{secs:02d},{ms:03d}"


def render_srt(cues: list[SubtitleCue]) -> str:
    """渲染为标准 UTF-8 SRT 字符串。"""
    blocks: list[str] = []
    for idx, cue in enumerate(cues, start=1):
        cue.index = idx
        blocks.append(
            f"{idx}\n"
            f"{format_srt_timestamp(cue.start)} --> {format_srt_timestamp(cue.end)}\n"
            f"{cue.text}"
        )
    return "\n\n".join(blocks) + ("\n" if blocks else "")


def _normalize_timelines(
    cues: list[SubtitleCue],
    audio_duration: Optional[float] = None,
    pad_head: float = 0.04,
    pad_tail: float = 0.08,
) -> list[SubtitleCue]:
    """清洗并强制保证时间轴单调递增、无重叠、句尾不截词且不超过音频时长。"""
    cleaned = [c for c in cues if clean_caption_text(c.text)]
    if not cleaned:
        return []

    # 按原始开始时间稳定排序
    cleaned.sort(key=lambda c: (c.start, c.end))
    n = len(cleaned)
    max_t = float(audio_duration) if (audio_duration and audio_duration > 0) else None

    result: list[SubtitleCue] = []
    for i, cue in enumerate(cleaned):
        prev_end = result[-1].end if result else 0.0
        next_start = cleaned[i + 1].start if i + 1 < n else (max_t if max_t is not None else cue.end + pad_tail)

        # 轻微保护句首/句尾辅音，绝不侵入相邻句
        start = max(prev_end, cue.start - pad_head, 0.0)
        if start > cue.start:
            start = cue.start
        start = max(prev_end, start)

        raw_end = max(cue.end, start + 0.12)
        if next_start > raw_end:
            end = min(raw_end + pad_tail, next_start)
        else:
            end = raw_end

        if max_t is not None:
            if start >= max_t:
                start = max(prev_end, max_t - 0.15)
            end = min(end, max_t)

        # 确保严格 end > start
        if end <= start:
            end = start + 0.08
            if max_t is not None and end > max_t:
                end = max_t
                start = max(prev_end, max(0.0, end - 0.08))

        result.append(
            SubtitleCue(
                index=len(result) + 1,
                start=round(start, 3),
                end=round(end, 3),
                text=clean_caption_text(cue.text),
                needs_review=cue.needs_review,
                review_reason=cue.review_reason,
            )
        )

    # 最终二次扫一遍确保绝对无重叠、严格递增
    for i in range(1, len(result)):
        if result[i].start < result[i - 1].end:
            mid = round((result[i - 1].end + result[i].start) / 2.0, 3)
            if mid > result[i - 1].start and mid < result[i].end:
                result[i - 1].end = mid
                result[i].start = mid
            else:
                result[i].start = result[i - 1].end
                if result[i].end <= result[i].start:
                    result[i].end = round(result[i].start + 0.08, 3)
                    if max_t is not None and result[i].end > max_t:
                        result[i].end = round(max_t, 3)

    return result


def segment_from_words(
    words: list[WordTiming],
    audio_duration: Optional[float] = None,
) -> SegmentationResult:
    """基于词级时间戳生成整句 SRT（无 19 秒截断上限）。"""
    valid_words = [
        WordTiming(
            text=w.text.strip(),
            start=max(0.0, float(w.start)),
            end=max(float(w.start), float(w.end)),
        )
        for w in words
        if w.text and w.text.strip()
    ]
    if not valid_words:
        return SegmentationResult(cues=[], review_items=[], srt_text="")

    cues: list[SubtitleCue] = []
    buf: list[WordTiming] = []

    for i, w in enumerate(valid_words):
        buf.append(w)
        nxt = valid_words[i + 1] if i + 1 < len(valid_words) else None
        if _is_word_sentence_end(buf, nxt):
            sentence_text = _join_words(buf)
            if sentence_text and not _STAGE_DIRECTION_ONLY_RE.match(sentence_text):
                cues.append(
                    SubtitleCue(
                        index=len(cues) + 1,
                        start=buf[0].start,
                        end=buf[-1].end,
                        text=sentence_text,
                    )
                )
            buf = []

    if buf:
        sentence_text = _join_words(buf)
        if sentence_text and not _STAGE_DIRECTION_ONLY_RE.match(sentence_text):
            cues.append(
                SubtitleCue(
                    index=len(cues) + 1,
                    start=buf[0].start,
                    end=buf[-1].end,
                    text=sentence_text,
                )
            )

    final_cues = _normalize_timelines(cues, audio_duration=audio_duration)
    srt_text = render_srt(final_cues)
    return SegmentationResult(cues=final_cues, review_items=[], srt_text=srt_text)


def _match_sentences_to_aligned_words(
    sentences: list[str],
    aligned_words: list[WordTiming],
    seg_start: float,
    seg_end: float,
) -> Optional[list[SubtitleCue]]:
    """把多句文本按顺序精准对齐到局部识别出的词级时间戳。

    仅在每句首尾词都能高置信度匹配且时间单调递增时返回切分结果；
    否则返回 None，由调用方保留原段并标记待校对。
    """
    if not sentences or len(aligned_words) < len(sentences):
        return None

    def norm_word(w: str) -> str:
        return re.sub(r"[^a-z0-9']+", "", w.lower())

    w_norms = [norm_word(w.text) for w in aligned_words]
    cursor = 0
    matched_spans: list[tuple[float, float, str]] = []

    for s_idx, sent in enumerate(sentences):
        s_tokens = [norm_word(t) for t in sent.split() if norm_word(t)]
        if not s_tokens:
            return None

        # 在 cursor 附近寻找句首匹配（允许小范围偏移）
        first_tok = s_tokens[0]
        start_pos = None
        search_limit = min(len(w_norms), cursor + 8)
        for pos in range(cursor, search_limit):
            if w_norms[pos] == first_tok:
                start_pos = pos
                break
        if start_pos is None:
            return None

        # 估计句尾位置并匹配末词
        expected_end = min(len(w_norms) - 1, start_pos + len(s_tokens) - 1)
        last_tok = s_tokens[-1]
        end_pos = None
        lo = max(start_pos, expected_end - 4)
        hi = min(len(w_norms) - 1, expected_end + 5)
        for pos in range(lo, hi + 1):
            if w_norms[pos] == last_tok:
                end_pos = pos
                break
        if end_pos is None:
            return None

        c_start = max(seg_start, aligned_words[start_pos].start)
        c_end = min(seg_end, aligned_words[end_pos].end)
        if c_end <= c_start:
            return None
        matched_spans.append((c_start, c_end, sent))
        cursor = end_pos + 1

    # 验证单调性
    for i in range(1, len(matched_spans)):
        if matched_spans[i][0] < matched_spans[i - 1][1] - 0.15:
            return None

    return [
        SubtitleCue(index=i + 1, start=st, end=ed, text=tx)
        for i, (st, ed, tx) in enumerate(matched_spans)
    ]


def segment_from_segments(
    segments: list[RawSegment],
    audio_duration: Optional[float] = None,
    local_aligner: Optional[Callable[[float, float], list[WordTiming]]] = None,
) -> SegmentationResult:
    """将带词级或仅段级时间戳的字幕重排为整句 SRT。

    - 若所有段均含词级时间戳，直接走 `segment_from_words` 精确断句；
    - 若仅有段级时间戳：
      1. 先将跨段被截断的半句话接起来；
      2. 对段内包含多句独立发言的段落，优先尝试 `local_aligner` 局部词级对齐拆句；
      3. 若无法准确拆分，则保留原段不强切，并在 `review_items` 中标记待校对。
    """
    valid_segs: list[RawSegment] = []
    for seg in segments:
        txt = clean_caption_text(seg.text)
        if not txt or _STAGE_DIRECTION_ONLY_RE.match(txt):
            continue
        valid_segs.append(
            RawSegment(
                text=txt,
                start=max(0.0, float(seg.start)),
                end=max(float(seg.start), float(seg.end)),
                words=list(seg.words or []),
            )
        )

    if not valid_segs:
        return SegmentationResult(cues=[], review_items=[], srt_text="")

    # 如果词级时间戳完备，直接走词级断句（最高精度）
    words_covered = sum(1 for s in valid_segs if s.words)
    if words_covered == len(valid_segs):
        all_words = [w for s in valid_segs for w in s.words]
        return segment_from_words(all_words, audio_duration=audio_duration)

    # 1. 跨段拼接：合并跨段的半句话
    merged: list[RawSegment] = []
    for seg in valid_segs:
        if not merged:
            merged.append(seg)
            continue
        prev = merged[-1]
        gap = seg.start - prev.end
        prev_incomplete = _is_incomplete_clause(prev.text)
        next_cont = _starts_with_lowercase_continuation(seg.text)

        if (prev_incomplete and gap <= 1.5) or (next_cont and gap <= 1.0 and not _has_terminal_punctuation(prev.text)):
            merged[-1] = RawSegment(
                text=clean_caption_text(f"{prev.text} {seg.text}"),
                start=prev.start,
                end=max(prev.end, seg.end),
                words=(prev.words + seg.words) if (prev.words and seg.words) else [],
            )
        else:
            merged.append(seg)

    # 2. 同段拆句：检查合并后的每段是否包含多句独立发言
    cues: list[SubtitleCue] = []
    for seg in merged:
        sentences = split_text_into_sentences(seg.text)
        if len(sentences) <= 1:
            cues.append(SubtitleCue(index=len(cues) + 1, start=seg.start, end=seg.end, text=seg.text))
            continue

        # 尝试用局部词级对齐精准拆分
        aligned_cues: Optional[list[SubtitleCue]] = None
        if local_aligner is not None:
            try:
                aligned_words = local_aligner(seg.start, seg.end)
                aligned_cues = _match_sentences_to_aligned_words(
                    sentences, aligned_words, seg.start, seg.end
                )
            except Exception:
                aligned_cues = None

        if aligned_cues:
            cues.extend(aligned_cues)
        else:
            # 无法准确拆分：保留原段，并标记待校对（不污染 SRT 正文）
            cues.append(
                SubtitleCue(
                    index=len(cues) + 1,
                    start=seg.start,
                    end=seg.end,
                    text=seg.text,
                    needs_review=True,
                    review_reason=f"该段包含 {len(sentences)} 句且仅有段级时间轴，局部对齐未达高置信度，已保留原段待校对。",
                )
            )

    final_cues = _normalize_timelines(cues, audio_duration=audio_duration, pad_head=0.0, pad_tail=0.0)
    srt_text = render_srt(final_cues)
    review_items = [
        {
            "index": c.index,
            "start": format_srt_timestamp(c.start),
            "end": format_srt_timestamp(c.end),
            "reason": c.review_reason,
            "preview": c.text[:80],
        }
        for c in final_cues
        if c.needs_review
    ]
    return SegmentationResult(cues=final_cues, review_items=review_items, srt_text=srt_text)
