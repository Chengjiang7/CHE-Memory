"""Native CHE R5 local-only 2.2 adapter. Separate from legacy CheMemory22.
No external model calls. Rewind rebuilds the exact visible prefix (slow, but correct).
The official runner still needs to register this System and score it; no claimed leaderboard result.
"""
import json, os, subprocess
from pathlib import Path
try:
    from .che_memory_system import System, Retrieval, ANSWER_SYSTEM_PROMPT, _fmt_turn
except ImportError:
    from che_memory_system import System, Retrieval, ANSWER_SYSTEM_PROMPT, _fmt_turn

class CheNativeR5(System):
    name = 'che-native-r5'
    def __init__(self, gw=None, config=None):
        self.config = dict(config if config is not None else json.loads(os.environ.get('CHE_NATIVE_R5_CONFIG','{}')))
        self.turns=[]; self._tail_start=None; self.proc=None
        self._start()
    def _start(self):
        self.proc=subprocess.Popen(['node', str(Path(__file__).with_name('native_bridge.mjs'))],stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True,encoding='utf-8',bufsize=1)
        try: self._rpc('init',config=self.config)
        except Exception: self.close(); raise
    def _rpc(self,op,**kw):
        if self.proc is None: raise RuntimeError('native bridge closed')
        self.proc.stdin.write(json.dumps(dict(op=op,**kw),ensure_ascii=False)+'\n');self.proc.stdin.flush()
        line=self.proc.stdout.readline()
        if not line: raise RuntimeError('native bridge exited')
        r=json.loads(line)
        if not r['ok']: raise RuntimeError(r['error'])
        return r['result']
    def ingest(self,turn):
        if turn.get('turn')!=len(self.turns)+1: raise ValueError('non-contiguous turn')
        self._rpc('ingest',turn=turn);self.turns.append(dict(turn))
    def mark(self): return len(self.turns)
    def begin_tail(self): self._rpc('begin_tail');self._tail_start=len(self.turns)
    def rewind(self,token):
        if not isinstance(token,int) or not 0<=token<=len(self.turns): raise ValueError('invalid rewind')
        prefix=self.turns[:token];tail=self._tail_start if self._tail_start is not None and self._tail_start<token else None
        self.close();self.turns=[];self._tail_start=None;self._start()
        for i,t in enumerate(prefix):
            if i==tail: self.begin_tail()
            self.ingest(t)
    def retrieve(self,question,now,cutoff_turn,item_id=None):
        if cutoff_turn!=len(self.turns): raise ValueError('cutoff mismatch')
        if any(t['time'] is None for t in self.turns): raise ValueError('missing time')
        r=self._rpc('retrieve',question=question,now=now,cutoff=cutoff_turn)
        tail=self.turns[self._tail_start:] if self._tail_start is not None else []
        from datetime import datetime
        if any(datetime.fromisoformat(t['time'].replace('Z','+00:00'))>datetime.fromisoformat(now.replace('Z','+00:00')) for t in tail): raise ValueError('future tail')
        prompt=ANSWER_SYSTEM_PROMPT+'\n\n【记忆材料】\n'+ ('\n\n'.join(r['snippets']) or '（无）')
        if tail: prompt+='\n\n【当前会话】\n'+'\n\n'.join(_fmt_turn(t) for t in tail)
        prompt+='\n\n【现在】'+now
        return Retrieval(prompt,sorted(set(r['usedTurns'])|{t['turn'] for t in tail}),r['meta'])
    def close(self):
        p=self.proc
        if p is None:return
        try:
            if p.poll() is None:self._rpc('close')
        finally:
            self.proc=None
            try:p.wait(timeout=5)
            except subprocess.TimeoutExpired:p.kill();p.wait()
            p.stdin.close();p.stdout.close()
    def __del__(self):
        try:self.close()
        except Exception:pass

def create_system(gateway): return CheNativeR5(gateway)
