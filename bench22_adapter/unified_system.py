# -*- coding: utf-8 -*-
"""Unified CHE-Memory Lite 2.2 Adapter (CheMemoryUnified).

Fuses all 3 directions into a single general-purpose architecture:
1. Real Node.js CHE-Memory-Lite plugin core (pure-file authoritative ledger,
   lexical BM25, general Chinese calendar due_anchor, structured-r4 slot tracking,
   and Ajv/Native schema validation) via unified_bridge.mjs.
2. Fast O(1) in-process rewind() for tail turns (zero subprocess restart, zero
   duplicate embedding billing).
3. All model calls (qwen3.7-text-embedding in canonical 10-turn batches,
   qwen3.7-text-rerank, deepseek-v4.1-flash curation) strictly routed through
   the official bench22 Gateway (OPENAI_BASE_URL), with stratified <=20 candidate
   budget and 100% zero persona/suite/item_id awareness.
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import subprocess
from typing import Any

import numpy as np

try:
    from bench22.systems import CeilingExceeded
except ImportError:
    class CeilingExceeded(RuntimeError):
        pass

try:
    from .che_memory_system import (
        ANSWER_SYSTEM_PROMPT,
        CURATE_MODEL,
        Retrieval,
        System,
        _fmt_turn,
        doc_text,
    )
except ImportError:
    from che_memory_system import (
        ANSWER_SYSTEM_PROMPT,
        CURATE_MODEL,
        Retrieval,
        System,
        _fmt_turn,
        doc_text,
    )

POOL = 32


class CheMemoryUnified(System):
    name = "che-memory-unified"

    def __init__(
        self,
        gw: Any,
        curate_model: str = CURATE_MODEL,
        pool: int = POOL,
        embed_workers: int = 4,
    ):
        self.gw = gw
        self.curate_model = curate_model
        self.pool = pool
        self.embed_workers = embed_workers

        self.turns: list[dict] = []
        self.turn_texts: list[str] = []
        self.vecs: list[np.ndarray | None] = []
        self.pending: list[int] = []
        self._tail_start: int | None = None
        self.proc: subprocess.Popen | None = None
        self.schema_backend: str = "unknown"
        self._start()

    def _start(self):
        bridge = Path(__file__).with_name("unified_bridge.mjs")
        self.proc = subprocess.Popen(
            ["node", str(bridge)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            bufsize=1,
        )
        try:
            res = self._rpc("init")
            self.schema_backend = str(res.get("schemaBackend", "unknown"))
        except Exception:
            self.close()
            raise

    def _handle_host_rpc(self, msg: dict):
        rpc = msg["rpc"]
        try:
            if rpc == "rerank":
                res = self.gw.rerank(msg["query"], msg["docs"], "retrieve", msg.get("tag", "rr"))
                return {"ok": True, "result": res}
            if rpc == "chat":
                extra_kw = {"thinking": {"type": "disabled"}} if self.curate_model.startswith("deepseek") else {}
                resp = self.gw.chat(
                    self.curate_model,
                    msg["messages"],
                    phase="retrieve",
                    tag=msg.get("tag", "c"),
                    temperature=0,
                    **extra_kw,
                )
                content = resp["choices"][0]["message"].get("content", "")
                return {"ok": True, "result": content}
            return {"ok": False, "error": f"unsupported host rpc: {rpc}"}
        except CeilingExceeded:
            self.close()
            raise
        except Exception as e:
            return {"ok": False, "error": str(e)}

    def _rpc(self, op: str, **kw) -> dict:
        if self.proc is None or self.proc.stdin is None or self.proc.stdout is None:
            raise RuntimeError("unified bridge closed")
        self.proc.stdin.write(json.dumps(dict(op=op, **kw), ensure_ascii=False) + "\n")
        self.proc.stdin.flush()
        while True:
            line = self.proc.stdout.readline()
            if not line:
                raise RuntimeError("unified bridge exited unexpectedly")
            msg = json.loads(line)
            if "rpc" in msg:
                reply = self._handle_host_rpc(msg)
                self.proc.stdin.write(json.dumps(reply, ensure_ascii=False) + "\n")
                self.proc.stdin.flush()
                continue
            if not msg.get("ok"):
                raise RuntimeError(msg.get("error", "unified bridge error"))
            return msg["result"]

    def ingest(self, turn: dict):
        idx = len(self.turns)
        if turn.get("turn") != idx + 1:
            raise ValueError(f"non-contiguous turn: {turn.get('turn')} != {idx + 1}")
        self._rpc("ingest", turn=turn)
        self.turns.append(dict(turn))
        self.turn_texts.append(doc_text(turn))
        # Only queue permanent history turns for embedding (never embed ephemeral tail turns)
        if self._tail_start is None:
            self.pending.append(idx)

    def mark(self) -> int:
        return len(self.turns)

    def begin_tail(self):
        self._tail_start = len(self.turns)
        self._rpc("begin_tail")

    def rewind(self, token: int):
        if not isinstance(token, int) or not (0 <= token <= len(self.turns)):
            raise ValueError(f"invalid rewind token: {token}")
        self._rpc("rewind", token=token)
        del self.turns[token:]
        del self.turn_texts[token:]
        if token < len(self.vecs):
            del self.vecs[token:]
        self.pending = [i for i in self.pending if i < token]
        if self._tail_start is not None and self._tail_start >= token:
            self._tail_start = None

    def _flush_history_embeddings(self, hist_n: int, tag: str):
        pend = [i for i in self.pending if i < hist_n]
        self.pending = [i for i in self.pending if i >= hist_n]
        if not pend:
            return
        if len(self.vecs) < hist_n:
            self.vecs.extend([None] * (hist_n - len(self.vecs)))
        pset = set(pend)
        batches: list[list[int]] = []
        for b in sorted({i // 10 for i in pend}):
            if 10 * b + 10 <= hist_n:
                batches.append(list(range(10 * b, 10 * b + 10)))
            else:
                batches.append([i for i in range(10 * b, hist_n) if i in pset])

        def _embed_batch(batch: list[int]):
            return batch, self.gw.embed([self.turn_texts[i] for i in batch], "ingest", tag)

        if len(batches) <= 1 or self.embed_workers <= 1:
            results = [_embed_batch(b) for b in batches]
        else:
            with ThreadPoolExecutor(max_workers=self.embed_workers) as ex:
                results = list(ex.map(_embed_batch, batches))
        for batch, vs in results:
            for i, v in zip(batch, vs):
                arr = np.asarray(v, dtype=np.float32)
                norm = float(np.linalg.norm(arr))
                self.vecs[i] = arr / norm if norm > 0 else arr

    def retrieve(self, question: str, now: str, cutoff_turn: int, item_id: str | None = None) -> Retrieval:
        n = len(self.turns)
        assert n == cutoff_turn, f"adapter holds {n} turns but cutoff is {cutoff_turn}"
        tail_start = self._tail_start if (self._tail_start is not None and self._tail_start <= n) else n
        hist_n = tail_start
        tag = str(item_id or f"c{cutoff_turn}")

        vec_top: list[int] = []
        if hist_n > 0:
            self._flush_history_embeddings(hist_n, "flush")
            q_vec = np.asarray(self.gw.embed([question], "retrieve", f"{tag}#q", query=True)[0], dtype=np.float32)
            q_norm = float(np.linalg.norm(q_vec))
            if q_norm > 0:
                q_vec = q_vec / q_norm
            mat = np.stack(self.vecs[:hist_n])
            vec_top = np.argsort(-(mat @ q_vec), kind="stable")[:self.pool].tolist()

        res = self._rpc(
            "retrieve",
            question=question,
            now=now,
            cutoff=cutoff_turn,
            vecTop=vec_top,
            tag=tag,
        )
        sel_turn_nums = res["selectedTurns"]
        due_turn_set = set(res.get("dueTurns", []))
        picked_turns = [self.turns[tnum - 1] for tnum in sel_turn_nums if 1 <= tnum <= hist_n]
        due_picked = [t for t in picked_turns if t["turn"] in due_turn_set]
        other_picked = [t for t in picked_turns if t["turn"] not in due_turn_set]
        tail_turns = self.turns[tail_start:n]

        parts = [ANSWER_SYSTEM_PROMPT]
        day_str = str(now or "")[:10]
        if due_picked:
            parts.append(f"【今日到期日程（日历核对命中今日 {day_str}）】\n" + "\n\n".join(_fmt_turn(t) for t in due_picked))
        if other_picked:
            parts.append("【记忆材料】\n" + "\n\n".join(_fmt_turn(t) for t in other_picked))
        elif not due_picked:
            parts.append("【记忆材料】\n（无）")
        if tail_turns:
            parts.append("【当前会话】\n" + "\n\n".join(_fmt_turn(t) for t in tail_turns))
        prompt = "\n\n".join(parts)

        used_turns = sorted({t["turn"] for t in picked_turns} | {t["turn"] for t in tail_turns})
        return Retrieval(
            prompt,
            used_turns,
            {
                "selected_turns": sel_turn_nums,
                "pool_turns": res.get("poolTurns", []),
                "tail_turns": [t["turn"] for t in tail_turns],
                "due_turns": res.get("dueTurns", []),
                "state_turns": res.get("stateTurns", []),
                "cand_count": res.get("candCount", 0),
                "schema_backend": res.get("schemaBackend", self.schema_backend),
            },
        )

    def close(self):
        p = self.proc
        if p is None:
            return
        try:
            if p.poll() is None:
                self._rpc("close")
        except Exception:
            pass
        finally:
            self.proc = None
            try:
                p.wait(timeout=5)
            except subprocess.TimeoutExpired:
                p.kill()
                p.wait()
            if p.stdin:
                p.stdin.close()
            if p.stdout:
                p.stdout.close()

    def __del__(self):
        try:
            self.close()
        except Exception:
            pass


def create_system(gateway):
    return CheMemoryUnified(gateway)
