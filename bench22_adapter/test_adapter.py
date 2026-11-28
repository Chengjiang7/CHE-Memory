# -*- coding: utf-8 -*-
"""Unit tests for the official Bench 2.2 CheMemory22 adapter."""
import datetime
import json
import math
import unittest

from che_memory_system import (
    CheMemory22,
    DEFAULT_REMINDER_LEXICON,
    _build_reminder_re,
    _parse_iso_cn,
    matches_due_anchor,
)


class MockGateway:
    def __init__(self, curate_reply='{"selected":[1]}'):
        self.curate_reply = curate_reply
        self.embed_calls = []
        self.rerank_calls = []
        self.chat_calls = []

    def embed(self, texts, phase, tag="", query=False):
        self.embed_calls.append((len(texts), phase, tag, query))
        vecs = []
        for t in texts:
            v = [0.0] * 16
            for ch in t:
                v[ord(ch) % 16] += 1.0
            norm = math.sqrt(sum(x * x for x in v)) or 1.0
            vecs.append([x / norm for x in v])
        return vecs

    def rerank(self, query, docs, phase, tag=""):
        self.rerank_calls.append((query, len(docs), phase, tag))
        return [{"index": i, "relevance_score": 1.0 / (i + 1)} for i in range(len(docs))]

    def chat(self, model, messages, phase, tag="", **kw):
        self.chat_calls.append((model, phase, tag, kw))
        return {"choices": [{"message": {"content": self.curate_reply}}]}


class TestCheMemory22(unittest.TestCase):
    def test_due_anchor_rules(self):
        re_cue = _build_reminder_re(DEFAULT_REMINDER_LEXICON)
        now = _parse_iso_cn("2026-11-26T09:00:00+08:00")  # Thursday
        # Yesterday + 明天 + reminder cue -> match
        yest = _parse_iso_cn("2026-11-25T20:00:00+08:00")
        self.assertTrue(matches_due_anchor("明天上午约好去复查", now, yest, re_cue))
        # 2 days ago + 后天 + reminder cue -> match
        two_d = _parse_iso_cn("2026-11-24T18:00:00+08:00")
        self.assertTrue(matches_due_anchor("后天下午准备去开会", now, two_d, re_cue))
        # Negative lookbehind: 上周四 must NOT match Thursday
        five_d = _parse_iso_cn("2026-11-21T10:00:00+08:00")
        self.assertFalse(matches_due_anchor("上周四约好去聚餐", now, five_d, re_cue))
        # 下周四 from 7 days ago -> match
        seven_d = _parse_iso_cn("2026-11-19T10:00:00+08:00")
        self.assertTrue(matches_due_anchor("下周四答应一起去体检", now, seven_d, re_cue))

    def test_ingest_mark_tail_rewind_and_readonly_retrieve(self):
        gw = MockGateway(curate_reply='{"selected":[1]}')
        sys_mem = CheMemory22(gw, embed_workers=1)
        for i in range(1, 13):
            sys_mem.ingest({
                "turn": i,
                "time": f"2026-11-{i:02d}T10:00:00+08:00",
                "user": f"第{i}轮测试消息，周四约好去复查",
                "assistant": f"收到第{i}轮记录",
            })
        tok = sys_mem.mark()
        self.assertEqual(tok, 12)
        sys_mem.begin_tail()
        sys_mem.ingest({
            "turn": 13,
            "time": "2026-11-13T10:00:00+08:00",
            "user": "尾巴消息：今天天气不错",
            "assistant": "是的挺暖和",
        })
        ret = sys_mem.retrieve("我记得复查怎么安排的？", "2026-11-13T11:00:00+08:00", cutoff_turn=13, item_id="T1")
        self.assertIn("【记忆材料】", ret.prompt)
        self.assertIn("【当前会话】", ret.prompt)
        self.assertIn(13, ret.used_turns)
        # Verify canonical 10-turn batching happened
        ingest_batches = [c[0] for c in gw.embed_calls if c[1] == "ingest"]
        self.assertEqual(ingest_batches, [10, 3])
        # Verify rewind cleanly drops tail turn 13
        sys_mem.rewind(tok)
        self.assertEqual(len(sys_mem.turns), 12)
        self.assertIsNone(sys_mem._tail_start)
        # Retrieve at cutoff=12 must not contain turn 13
        ret2 = sys_mem.retrieve("今天聊啥", "2026-11-12T12:00:00+08:00", cutoff_turn=12, item_id="T2")
        self.assertNotIn(13, ret2.used_turns)

    def test_empty_selection_preserved_for_restraint(self):
        gw = MockGateway(curate_reply='{"selected":[]}')
        sys_mem = CheMemory22(gw, embed_workers=1)
        sys_mem.ingest({
            "turn": 1,
            "time": "2026-11-01T10:00:00+08:00",
            "user": "之前去公园散步了",
            "assistant": "挺好",
        })
        ret = sys_mem.retrieve("今天有点累，先歇会儿", "2026-11-26T20:00:00+08:00", cutoff_turn=1, item_id="N0")
        self.assertEqual(ret.used_turns, [])
        self.assertIn("【记忆材料】\n（无）", ret.prompt)
        # Must NOT retry when legitimate empty [] is returned
        self.assertEqual(len(gw.chat_calls), 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
