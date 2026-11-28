# -*- coding: utf-8 -*-
"""Unit tests for the unified 1+2+3 CheMemoryUnified 2.2 adapter."""
import math
import unittest

from unified_system import CheMemoryUnified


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


class TestCheMemoryUnified(unittest.TestCase):
    def test_unified_calendar_fast_rewind_and_no_leak(self):
        gw = MockGateway(curate_reply='{"selected":[1, 2]}')
        sys = CheMemoryUnified(gw, embed_workers=1)
        try:
            sys.ingest({"turn": 1, "time": "2027-01-12T19:00:00+08:00", "user": "爸爸的生日是农历腊月十二，得提前准备礼物。", "assistant": "记下了。"})
            sys.ingest({"turn": 2, "time": "2027-01-18T20:00:00+08:00", "user": "今天天气不错，散了会儿步。", "assistant": "挺好。"})
            tok = sys.mark()
            sys.begin_tail()
            sys.ingest({"turn": 3, "time": "2027-01-19T08:00:00+08:00", "user": "早啊，刚起床。", "assistant": "早！"})

            ret = sys.retrieve("今天忙不忙", "2027-01-19T08:30:00+08:00", 3, item_id="U-1")
            # 2027-01-19 == 2026 lunar 腊月十二 -> due_anchor must surface turn 1
            self.assertIn(1, ret.meta["due_turns"])
            self.assertIn(1, ret.used_turns)
            self.assertIn(3, ret.used_turns)
            self.assertLessEqual(ret.meta["cand_count"], 20)
            self.assertIn(ret.meta["schema_backend"], ("native", "ajv"))

            # Fast O(1) rewind must NOT re-embed history turns and must discard turn 3
            embed_count_before = len(gw.embed_calls)
            sys.rewind(tok)
            self.assertEqual(sys.mark(), 2)
            ret2 = sys.retrieve("早啊", "2027-01-19T08:35:00+08:00", 2, item_id="U-2")
            self.assertNotIn(3, ret2.used_turns)
            # Only 1 new query embed call (zero history re-embeds)
            self.assertEqual(len(gw.embed_calls), embed_count_before + 1)
        finally:
            sys.close()

    def test_unified_preserves_empty_restraint(self):
        gw = MockGateway(curate_reply='{"selected":[]}')
        sys = CheMemoryUnified(gw, embed_workers=1)
        try:
            sys.ingest({"turn": 1, "time": "2026-10-01T10:00:00+08:00", "user": "上周买了个新耳机。", "assistant": "不错。"})
            ret = sys.retrieve("今天好困啊", "2026-10-10T10:00:00+08:00", 1, item_id="U-3")
            self.assertEqual(ret.used_turns, [])
            self.assertIn("（无）", ret.prompt)
        finally:
            sys.close()


if __name__ == "__main__":
    unittest.main()
