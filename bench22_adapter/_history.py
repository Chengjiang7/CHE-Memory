"""Shared history and embedding helpers from the V6 benchmark bridge."""
import numpy as np


def _fmt_turn(t: dict) -> str:
    return f"[{t.get('time', '')}] (第{t.get('turn', '?')}轮)\n用户：{t.get('user', '')}\n助手：{t.get('assistant', '')}"


def timestamp(value):
    from datetime import datetime, timezone, timedelta
    try:
        import re
        v=str(value).strip().replace(' ','T')
        if not re.fullmatch(r'\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2})?)?',v):return None
        offset=re.search(r'([+-])(\d{2}):(\d{2})$',v)
        if offset and (int(offset[2])>23 or int(offset[3])>59):return None
        dt=datetime.fromisoformat(v.replace('Z','+00:00'))
        if dt.tzinfo is None:dt=dt.replace(tzinfo=timezone(timedelta(hours=8)))
        return dt.timestamp()
    except (ValueError,TypeError,OverflowError):return None

class InvalidEmbeddingResponse(RuntimeError):
    """Invalid provider payload, distinct from a configuration/dimension mismatch."""

def normalize_embedding(v):
    try:
        # NumPy promotes a mixed bool/float list to float, hiding invalid boolean coordinates.
        if isinstance(v,(list,tuple)) and any(isinstance(x,(bool,np.bool_)) for x in v):raise ValueError('boolean vector coordinate')
        raw=np.asarray(v)
        if raw.dtype.kind not in "fiu":raise ValueError('non-numeric vector')
        arr=raw.astype(np.float64)
        if arr.ndim!=1 or not arr.size or not np.isfinite(arr).all():raise ValueError('invalid vector')
        scale=float(np.max(np.abs(arr)))
        if scale<=0:raise ValueError('zero vector')
        arr=arr/scale
        norm=float(np.linalg.norm(arr))
        if not np.isfinite(norm) or norm<=0:raise ValueError('invalid norm')
        return (arr/norm).astype(np.float32)
    except (ValueError,TypeError,OverflowError) as e:
        raise InvalidEmbeddingResponse('invalid embedding vector') from e
