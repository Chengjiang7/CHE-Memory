"""Formal V6 benchmark entry. No separate memory algorithm or evidence compiler.
The official gateway remains the provider and the temporary Node Session owns memory.
"""
import os, json, subprocess, tempfile
from pathlib import Path
from datetime import datetime, timezone
from threading import RLock
from bench22.systems import CeilingExceeded, Retrieval, System

from ._history import _fmt_turn, normalize_embedding, timestamp
from .config_v54 import answer_contract


CHAT_MODEL = "deepseek-v4.1-flash"
EMBED_MODEL = "qwen3.7-text-embedding"
RERANK_MODEL = "qwen3.7-text-rerank"
EMBED_BATCH = 10


class CheMemoryV6(System):
    name = "che-memory-v6"

    def __init__(self, gw):
        self.gw = gw
        self.config = dict(chatModel=CHAT_MODEL, embeddingModel=EMBED_MODEL, rerankModel=RERANK_MODEL)
        self.turns=[]; self._tail_start=None; self._horizon=None; self._latest_history_time=None; self._tag='init'; self.proc=None; self._temp=None; self.lock=RLock(); self._start()
    @staticmethod
    def _time(value):
        ts=timestamp(value)
        return None if ts is None else datetime.fromtimestamp(ts,timezone.utc).isoformat()
    def _start(self):
        self._temp=tempfile.TemporaryDirectory(prefix='che-v6-bench-host-')
        # The product subprocess receives no evaluator token or vendor credentials.
        env = {key: os.environ[key] for key in ("PATH", "SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR")
               if key in os.environ}
        env.update(CHE_V6_BENCH_TMP=self._temp.name, CHE_MEMORY_SCHEMA_BACKEND="native")
        try:
            self.proc = subprocess.Popen(
                ["node", str(Path(__file__).with_name("product_bridge.mjs"))],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding="utf-8", bufsize=1, env=env,
            )
            self.info=self._rpc('init',config=self.config)
            if self.info['entry']!='formal-product-session' or self.info['features']['preset']!='V6': raise RuntimeError('formal product configuration mismatch')
        except Exception:self.close();raise
    def _model(self, msg, op):
        kind, payload = msg["kind"], msg["payload"]
        if kind in ("dream", "retrieve"):
            opts = {k: payload[k] for k in ("max_tokens", "response_format") if payload.get(k) is not None}
            return self.gw.chat(
                CHAT_MODEL, payload["messages"], phase="ingest" if kind == "dream" else "retrieve",
                tag=self._tag, temperature=0, thinking={"type": "disabled"}, **opts,
            )
        if kind == "embedding":
            inputs = payload["input"]
            phase = "ingest" if op == "advance" else "retrieve"
            data = []
            for offset in range(0, len(inputs), EMBED_BATCH):
                batch = inputs[offset:offset + EMBED_BATCH]
                rows = self.gw.embed(batch, phase, self._tag, query=False)
                if len(rows) != len(batch):
                    raise ValueError("gateway embedding length mismatch")
                data.extend(
                    {"index": offset + index, "embedding": normalize_embedding(vector).tolist()}
                    for index, vector in enumerate(rows)
                )
            return {"model": EMBED_MODEL, "data": data}
        if kind == "rerank":
            return {"model": RERANK_MODEL, "results": self.gw.rerank(
                payload["query"], payload["documents"], "retrieve", self._tag)}
        raise ValueError("unknown formal product provider operation")

    def _rpc(self,op,**kw):
        p=self.proc
        if p is None:raise RuntimeError('formal product bridge closed')
        p.stdin.write(json.dumps(dict(op=op,**kw),ensure_ascii=False)+'\n');p.stdin.flush()
        while True:
            line=p.stdout.readline()
            if not line:raise RuntimeError('formal product bridge exited')
            msg=json.loads(line)
            if msg.get('rpc')=='product_model':
                try:reply={'ok':True,'result':self._model(msg, op)}
                except CeilingExceeded:self._abort();raise
                except Exception as e:reply={'ok':False,'error':str(e)[:200]}
                p.stdin.write(json.dumps(reply,ensure_ascii=False)+'\n');p.stdin.flush();continue
            if not msg.get('ok'):raise RuntimeError(msg.get('error','formal product bridge error'))
            return msg['result']
    def _abort(self):
        p=self.proc;self.proc=None
        if p is not None:
            if p.poll() is None:p.kill()
            p.wait(timeout=5);p.stdin.close();p.stdout.close()
        if self._temp is not None:self._temp.cleanup();self._temp=None
    def ingest(self,turn):
        with self.lock:
            if type(turn.get('turn')) is not int or turn['turn']!=len(self.turns)+1 or any(not isinstance(turn.get(k),str) for k in ('user','assistant')):raise ValueError('invalid turn')
            for k in ('user','assistant'):turn[k].encode('utf-8')
            time = timestamp(turn.get('time'))
            self._rpc('ingest', turn={**turn, 'time': self._time(turn.get('time'))})
            self.turns.append(dict(turn))
            if self._tail_start is None and time is not None:
                if self._latest_history_time is None or time > self._latest_history_time:
                    self._latest_history_time = time
    def mark(self):return len(self.turns)
    def begin_tail(self):
        with self.lock:
            if self._tail_start is not None:raise ValueError('tail already active')
            self._rpc('begin_tail');self._tail_start=len(self.turns)
    def _rebuild(self,turns,tail_start):
        self.close();self.turns=[];self._tail_start=None;self._horizon=None;self._latest_history_time=None;self._start()
        for i,t in enumerate(turns):
            if i==tail_start:self.begin_tail()
            self.ingest(t)
        if tail_start==len(turns):self.begin_tail()
    def rewind(self,token):
        with self.lock:
            if type(token) is not int or not 0<=token<=len(self.turns):raise ValueError('invalid rewind token')
            if self._tail_start is not None and token>=self._tail_start:
                self._rpc('rewind_tail',token=token);del self.turns[token:]
                if token==self._tail_start:self._tail_start=None
            elif token!=len(self.turns):self._rebuild(self.turns[:token],None)
    def retrieve(self,question,now,cutoff_turn,item_id=None):
        with self.lock:
            if not isinstance(question,str) or not question.strip() or cutoff_turn!=len(self.turns):raise ValueError('invalid retrieval')
            now_ts = timestamp(now)
            if now_ts is None:
                raise ValueError('invalid time')
            at = datetime.fromtimestamp(now_ts, timezone.utc).isoformat()
            tail = self.turns[self._tail_start:] if self._tail_start is not None else []
            tail_time = [timestamp(t.get('time')) for t in tail]
            if any(time is None or time > now_ts for time in tail_time):
                raise ValueError('invalid/future tail')
            # Probe times can decrease even as the cutoff grows. Retain the Session if
            # every ingested source is still visible; the product reads at the actual probe time.
            # Rebuild only if previously advanced state may include a now-invisible source.
            if (self._horizon is not None and now_ts < self._horizon
                    and self._latest_history_time is not None and now_ts < self._latest_history_time):
                self._rebuild(list(self.turns), self._tail_start)
            self._tag = str(item_id or f'c{cutoff_turn}')
            formation = self._rpc('advance', now=at)
            self._horizon = now_ts if self._horizon is None else max(self._horizon, now_ts)
            result=self._rpc('retrieve',question=question,now=at,cutoff=cutoff_turn)
            # Product already performed the budgeted reconstruction and exact evidence validation.
            prompt=answer_contract({'dateproof':True,'arithmetic':True,'semantic':True,'xactivation':True})+'\n\n【记忆材料】\n'+('\n\n'.join(result['snippets']) or '（无）')
            if result['knowledge']:prompt+='\n\n【知识】\n'+result['knowledge']
            if tail:prompt+='\n\n【当前会话】\n'+'\n\n'.join(_fmt_turn(t) for t in tail)
            prompt+='\n\n【现在】'+str(now)
            return Retrieval(prompt,sorted(set(result['usedTurns'])|{t['turn'] for t in tail}),{**result['meta'],'formation':formation,'productMaterials':result['materials']})
    def close(self):
        p=self.proc
        if p is None:
            if self._temp is not None:self._temp.cleanup();self._temp=None
            return
        try:
            if p.poll() is None:
                p.stdin.write('{"op":"close"}\n');p.stdin.flush();p.stdin.close()
            p.wait(timeout=5)
        except Exception:
            if p.poll() is None:p.kill()
            p.wait()
        finally:
            self.proc=None
            if p.stdin and not p.stdin.closed:p.stdin.close()
            if p.stdout:p.stdout.close()
            if self._temp is not None:self._temp.cleanup();self._temp=None
    def __del__(self):
        try:self.close()
        except Exception:pass

def create_system(gateway):return CheMemoryV6(gateway)
