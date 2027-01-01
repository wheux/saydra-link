"""英文整句断句引擎单元测试（覆盖 >19 秒长句、多句对话、跨段拼接与待校对标记）。"""

from __future__ import annotations

import unittest

from host.srt_segmenter import (
    RawSegment,
    WordTiming,
    segment_from_segments,
    segment_from_words,
)


def _make_words(sentence: str, start: float, step: float = 0.45) -> list[WordTiming]:
    words: list[WordTiming] = []
    t = start
    for tok in sentence.split():
        words.append(WordTiming(text=tok, start=t, end=t + step * 0.85))
        t += step
    return words


class TestSrtSegmenter(unittest.TestCase):
    def test_long_sentence_over_19_seconds_not_split(self) -> None:
        """验收项：超过 19 秒的完整长句必须保持为一条字幕，绝不以 19 秒截断。"""
        long_sentence = (
            "When you are walking through the older section of the theme park right after the "
            "afternoon rainstorm clears out and every mechanic is checking the magnetic brake "
            "sensors along the launch track, you start to notice that the rides built on folded "
            "steel frames are the ones that rattle the loudest before the gates even open."
        )
        words = _make_words(long_sentence, start=0.5, step=0.45)
        total_dur = words[-1].end + 1.0
        self.assertGreater(words[-1].end - words[0].start, 20.0)

        res = segment_from_words(words, audio_duration=total_dur)
        self.assertEqual(len(res.cues), 1)
        self.assertEqual(res.cues[0].text, long_sentence)
        self.assertGreater(res.cues[0].end - res.cues[0].start, 20.0)
        self.assertLessEqual(res.cues[0].end, total_dur)

    def test_multi_speaker_dialogue_and_short_answers_preserved(self) -> None:
        """验收项：同段多句发言分开，保留简短回答（如 Five years. / Eight years.），不拼在一起。"""
        w = []
        w += _make_words("I worked at the theme parks for three years and five months.", 12.96, 0.25)
        w += _make_words("Five years.", 15.80, 0.30)
        w += _make_words("Eight years.", 16.50, 0.30)
        w += _make_words("Best seat on the roller coaster has to be the front.", 17.30, 0.24)
        w += _make_words("Last row, 100%.", 19.70, 0.35)
        w += _make_words("I prefer the front.", 21.10, 0.25)

        res = segment_from_words(w, audio_duration=23.0)
        texts = [c.text for c in res.cues]
        self.assertEqual(
            texts,
            [
                "I worked at the theme parks for three years and five months.",
                "Five years.",
                "Eight years.",
                "Best seat on the roller coaster has to be the front.",
                "Last row, 100%.",
                "I prefer the front.",
            ],
        )
        # 验证时间轴严格单调不重叠
        for i in range(len(res.cues)):
            self.assertGreater(res.cues[i].end, res.cues[i].start)
            self.assertLessEqual(res.cues[i].end, 23.0)
            if i > 0:
                self.assertGreaterEqual(res.cues[i].start, res.cues[i - 1].end)

    def test_abbreviations_not_broken(self) -> None:
        words = _make_words(
            "Dr. Smith flew from the U.S. at 8 a.m. and arrived on time. Really?",
            0.2,
            0.3,
        )
        res = segment_from_words(words, audio_duration=10.0)
        self.assertEqual(
            [c.text for c in res.cues],
            [
                "Dr. Smith flew from the U.S. at 8 a.m. and arrived on time.",
                "Really?",
            ],
        )

    def test_cross_segment_merge_and_unaligned_review_flag(self) -> None:
        """测试段级字幕跨段拼接，以及多句合段无法准确拆分时保留原段并记录待校对（不污染 SRT）。"""
        segs = [
            RawSegment(text="Most of the time it's down just because one of the sensors went out of whack and we have", start=1.0, end=4.5),
            RawSegment(text="to figure out which sensor it is and recalibrate it.", start=4.5, end=8.0),
            RawSegment(text="Five years. Eight years. Last row, 100%.", start=9.0, end=14.0),
        ]
        res = segment_from_segments(segs, audio_duration=15.0, local_aligner=None)
        self.assertEqual(len(res.cues), 2)
        self.assertEqual(
            res.cues[0].text,
            "Most of the time it's down just because one of the sensors went out of whack and we have to figure out which sensor it is and recalibrate it.",
        )
        self.assertEqual(res.cues[1].text, "Five years. Eight years. Last row, 100%.")
        self.assertEqual(len(res.review_items), 1)
        self.assertEqual(res.review_items[0]["index"], 2)
        # 确保 SRT 正文中不含有脏的中文标记
        self.assertNotIn("待校对", res.srt_text)
        self.assertNotIn("[REVIEW]", res.srt_text)

    def test_implicit_sentence_boundary_and_all_right_protection(self) -> None:
        """模型偶发漏掉句号但存在清晰停顿+大写句首词时能正确拆句，同时不拆开 All right。"""
        w = [
            WordTiming("Struggles", 0.0, 0.25),
            WordTiming("are", 0.26, 0.45),
            WordTiming("part", 0.46, 0.80),
            WordTiming("of", 0.81, 0.95),
            WordTiming("the", 0.96, 1.08),
            WordTiming("process", 1.09, 1.45),
            # 漏了句号，但有 0.6s 清晰停顿 + 大写强句首词 Let
            WordTiming("Let", 2.05, 2.30),
            WordTiming("me", 2.31, 2.50),
            WordTiming("share", 2.51, 2.75),
            WordTiming("three.", 2.76, 3.30),
            # All 与 right 之间即使有长停顿也不得把 All 孤立留在句尾
            WordTiming("All", 4.00, 4.20),
            WordTiming("right,", 5.90, 6.20),
            WordTiming("let's", 6.25, 6.50),
            WordTiming("begin.", 6.52, 6.90),
        ]
        res = segment_from_words(w, audio_duration=8.0)
        self.assertEqual(
            [c.text for c in res.cues],
            [
                "Struggles are part of the process",
                "Let me share three.",
                "All right, let's begin.",
            ],
        )


if __name__ == "__main__":
    unittest.main()
