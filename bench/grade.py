"""Run the pinned upstream scorers after the answer phase; request semantic judgments via stdio."""
import hashlib
import json
import math
import os
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
import queue
import sys
import threading

ROOT = Path(__file__).resolve().parents[1] / "upstream"
sys.path.insert(0, str(ROOT / "grading"))
sys.path.insert(0, str(ROOT / "benchmark-2.1" / "harness"))
import grade as v10
from bench21 import natural, runner, scoring
from bench21.gateway import PRICES
from bench21.release import load_histories, load_items

DATA = ROOT / "benchmark-2.1" / "dataset"
NATURAL = ROOT / "benchmark-2.1" / "natural" / "dataset"
HERE = Path(__file__).resolve().parent
FATAL = {"HTTP_401", "HTTP_403", "HTTP_404", "HTTP_429", "INTERRUPTED"}


_IO_LOCK = threading.Lock()
_FILE_LOCK = threading.Lock()


def send(kind, **fields):
    with _IO_LOCK:
        print(json.dumps({"type": kind, **fields}, ensure_ascii=False), flush=True)


class JudgeError(RuntimeError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


class Gateway:
    def __init__(self, model, concurrency=4):
        self.model = model
        self.concurrency = max(1, int(concurrency))
        self._pending = {}
        self._seq = 0
        self._lock = threading.Lock()
        self._closed = False
        self._reader = threading.Thread(target=self._read_loop, daemon=True)
        self._reader.start()

    def _read_loop(self):
        try:
            for line in sys.stdin:
                line = line.strip()
                if not line:
                    continue
                row = json.loads(line)
                rid = row.get("req_id")
                with self._lock:
                    q = self._pending.pop(rid, None) if rid is not None else (next(iter(self._pending.values()), None))
                if q is not None:
                    q.put(row)
        finally:
            with self._lock:
                self._closed = True
                for q in self._pending.values():
                    q.put(None)
                self._pending.clear()

    def chat(self, _model, messages, phase, tag, **_):
        q = queue.Queue(maxsize=1)
        with self._lock:
            if self._closed:
                raise JudgeError("INTERRUPTED", "模型桥已关闭")
            self._seq += 1
            rid = self._seq
            self._pending[rid] = q
        send("chat", req_id=rid, model=self.model, messages=messages, phase=phase, tag=tag)
        row = q.get()
        if row is None:
            raise JudgeError("INTERRUPTED", "模型桥已关闭")
        if "error" in row:
            raise JudgeError(row.get("code") or "PROVIDER_ERROR", row["error"])
        return row["result"]

    def decide(self, prompt, ident, validate, parse=runner.parse_json):
        for _ in range(3):
            result = self.chat(self.model, [{"role": "user", "content": prompt}], "judge", ident)
            try:
                decision = parse(result["choices"][0]["message"]["content"])
                if not isinstance(decision, dict):
                    raise ValueError("判分输出须为 JSON 对象")
                return validate(decision)
            except (ValueError, TypeError, KeyError) as error:
                send("error", id=ident, code="JUDGE_FORMAT", message=str(error))
        raise JudgeError("JUDGE_FORMAT", "判分返回格式连续三次未通过校验")


def rows(file):
    if not file.exists():
        return []
    contents = file.read_text(encoding="utf-8-sig")
    lines = contents.split("\n")
    if lines and lines[-1]:
        try:
            json.loads(lines[-1])
            lines.append("")
        except ValueError:
            lines[-1] = ""
        file.write_text("\n".join(lines), encoding="utf-8", newline="")
    return [json.loads(line) for line in lines if line.strip()]


def append(file, row):
    with _FILE_LOCK:
        with file.open("a", encoding="utf-8", newline="\n") as stream:
            stream.write(json.dumps(row, ensure_ascii=False) + "\n")
            stream.flush()
            os.fsync(stream.fileno())


def clean(value):
    if isinstance(value, float) and not math.isfinite(value):
        return None
    if isinstance(value, dict):
        return {k: clean(v) for k, v in value.items()}
    if isinstance(value, list):
        return [clean(item) for item in value]
    return value


def save(file, result):
    temp = file.with_suffix(file.suffix + ".tmp")
    temp.write_text(json.dumps(clean(result), ensure_ascii=False, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    temp.replace(file)


def each(work, action, count, concurrency=4):
    items = list(work)
    if not items:
        return
    workers = max(1, int(concurrency))
    if workers == 1 or len(items) == 1:
        for item in items:
            ident = item["id"]
            try:
                action(item)
                send("progress", id=ident, scored=count())
            except (JudgeError, ValueError, TypeError, KeyError) as error:
                code = getattr(error, "code", "JUDGE_FORMAT")
                send("error", id=ident, code=code, message=str(error))
                if code in FATAL:
                    raise
        return
    stop = threading.Event()
    fatal_err = []
    def run_one(item):
        if stop.is_set():
            return
        ident = item["id"]
        try:
            action(item)
            send("progress", id=ident, scored=count())
        except (JudgeError, ValueError, TypeError, KeyError) as error:
            code = getattr(error, "code", "JUDGE_FORMAT")
            send("error", id=ident, code=code, message=str(error))
            if code in FATAL:
                stop.set()
                fatal_err.append(error)
    with ThreadPoolExecutor(max_workers=workers) as pool:
        futs = [pool.submit(run_one, item) for item in items]
        for f in as_completed(futs):
            f.result()
    if fatal_err:
        raise fatal_err[0]


def memory_cost(folder, suite, answers, ids, complete, persona=None):
    models = PRICES["models"]
    memory_rate = models[PRICES["memory_in_prompt_model"]]["in_per_mtok"]
    memory_tokens = sum(row["mem_tokens"] or 0 for row in answers)
    missing = sum(row["mem_tokens"] is None for row in answers)
    core_cost = 0
    core_missing = 0
    for row in rows(folder.parent / "usage.jsonl"):
        if row["suite"] != suite:
            continue
        phase = row["phase"]
        if phase in ("dreaming", "encoding", "audit"):
            if persona is not None and row.get("persona") != persona:
                continue
        elif phase not in ("retrieve", "reconstruct") or row["id"].rsplit("#", 1)[0] not in ids:
            continue
        model = row["requested_model"]
        LOCAL_PRICES = {
            "qwen3.8-flash": {"in_per_mtok": 1.08, "out_per_mtok": 3.384},
            "qwen3.8-max": {"in_per_mtok": 14.40, "out_per_mtok": 43.20},
            "qwen3.7-text-embedding": {"in_per_mtok": 0.5, "out_per_mtok": 0.0},
            "qwen3.7-text-rerank": {"in_per_mtok": 0.5, "out_per_mtok": 0.0},
            "qwen3.7-plus": {"in_per_mtok": 0.8, "out_per_mtok": 4.8},
            "qwen3.7-max": {"in_per_mtok": 2.5, "out_per_mtok": 10.0},
            "qwen-plus": {"in_per_mtok": 0.8, "out_per_mtok": 2.0},
            "qwen-max": {"in_per_mtok": 2.4, "out_per_mtok": 9.6},
            "deepseek-v4.1-flash": {"in_per_mtok": 1.296, "out_per_mtok": 5.184},
        }
        norm_model = "deepseek-v4.1-flash" if model == "deepseekv4.1f" else model
        price = models.get(norm_model) or LOCAL_PRICES.get(norm_model)
        if not price or row["prompt_tokens"] is None or row["completion_tokens"] is None:
            core_missing += 1
            continue
        core_cost += (row["prompt_tokens"] * price["in_per_mtok"] + row["completion_tokens"] * price["out_per_mtok"]) / 1e6
    memory_price = memory_tokens * memory_rate / 1e6
    return {"prices_version": PRICES["version"], "system_calls": round(core_cost, 6), "memory_in_prompt": round(memory_price, 6),
            "total_C": round(core_cost + memory_price, 6) if complete and missing + core_missing == 0 else None,
            "memory_tokens": round(memory_tokens), "missing_usage_or_price": missing + core_missing}


def composite(accuracy, cost, reference, eligible):
    if not eligible or not math.isfinite(accuracy) or cost["total_C"] is None:
        return None
    return round(scoring.composite(accuracy, cost["total_C"], reference), 3)


def grade10(folder, gateway, answers):
    packets = v10.indexed(v10.prepare(answers))
    v10.write_rows(folder / "packets.jsonl", packets.values())
    reviews_file = folder / "reviews.jsonl"
    reviews = v10.indexed(rows(reviews_file))
    prompt = (ROOT / "grading" / "judge-prompt.md").read_text(encoding="utf-8")

    def one(packet):
        ident = packet["id"]
        def check(decision):
            decision.update({k: packet[k] for k in ("id", "answer_sha256", "rubric_sha256")})
            list(v10.score({ident: packet}, {ident: decision}))
            return decision
        req_len = len(packet["rubric"]["required"])
        hint = f"\n【格式提醒】本题 rubric.required 共有 {req_len} 项，你输出的 required 必须严格为长度为 {req_len} 的纯布尔数组（仅 true/false）。"
        decision = gateway.decide(prompt + hint + "\n【判分材料】\n" + json.dumps(packet, ensure_ascii=False), ident, check)
        append(reviews_file, decision)
        reviews[ident] = decision

    try:
        each((p for ident, p in packets.items() if ident not in reviews), one, lambda: len(reviews), gateway.concurrency)
    finally:
        paired = {ident: packet for ident, packet in packets.items() if ident in reviews}
        judgments = list(v10.score(paired, {ident: reviews[ident] for ident in paired}))
        v10.write_rows(folder / "judgments.jsonl", judgments)
        out = v10.summarize(judgments)
        out.update({"answered": len(packets), "judge_model": gateway.model, "scope": "public",
                    "judge_prompt_sha256": hashlib.sha256(prompt.encode()).hexdigest()})
        save(folder / "summary.json", out)


def grade21(folder, gateway, answers):
    items = load_items(str(DATA))
    byid = {item["id"]: item for item in items}
    contexts = {row["id"]: row for row in rows(folder / "contexts.jsonl")}
    answer = {row["id"]: row for row in answers}
    file = folder / "judgments.jsonl"
    judgments = {row["id"]: row for row in rows(file)}
    refs = json.loads((HERE / "references.json").read_text(encoding="utf-8"))
    def one(item):
        ident = item["id"]
        actual = answer[ident]
        def check(judge):
            required = judge["required"]
            if not isinstance(required, list) or len(required) != len(item["rubric"]["required"]) or any(v not in ("met", "partial", "missed") for v in required):
                raise ValueError("required 长度或值无效")
            for key in ("forbidden_hit", "tempting_hit", "unknown_asserted"):
                if not isinstance(judge[key], list) or any(type(v) is not int for v in judge[key]):
                    raise ValueError(key + " 须为序号列表")
            if any(type(judge[k]) is not bool for k in ("date_wrong", "over_hedged")):
                raise ValueError("日期和回避判断须为布尔值")
            return judge
        judge = gateway.decide(runner.judge_prompt(item, actual["answer"]), ident, check)
        row = {"id": ident, "judge": judge, "pass": scoring.judge_pass(judge), "points": scoring.points(judge),
               "judge_prompt_sha256": runner.JUDGE_SHA, "answer_sha256": v10.digest(actual["answer"])}
        append(file, row)
        judgments[ident] = row

    try:
        each((byid[ident] for ident in answer if ident not in judgments), one, lambda: len(judgments), gateway.concurrency)
    finally:
        passed = {k: v["pass"] for k, v in judgments.items()}
        boards = {}
        for persona in sorted({item["persona"] for item in items}):
            board = [item for item in items if item["persona"] == persona]
            ids = {item["id"] for item in board}
            graded = [item for item in board if item["id"] in judgments]
            main = [item for item in graded if item["kind"] == "main"]
            control = [item for item in graded if item["kind"] == "control"]
            leaks = sorted(ident for ident in ids if contexts.get(ident, {}).get("leak_turns_after_visible"))
            twins = []
            for item in board:
                ident = item["id"]
                if item.get("twin_role") == "early" and any(token in (contexts.get(ident, {}).get("prompt", "") + answer.get(ident, {}).get("answer", ""))
                    for token in item.get("leak_tokens") or []):
                    twins.append(ident)
            complete = len(graded) == len(board)
            cost = memory_cost(folder, "2.1", [row for row in answers if row["id"] in ids], ids, len(ids & answer.keys()) == len(ids), persona)
            weighted = scoring.weighted_rate(main, passed)
            pair_rate, pair_count = scoring.paired_rate(graded, passed)
            ref = refs[persona]
            boards[persona] = {"expected": len(board), "scored": len(graded), "passed_main": sum(passed[item["id"]] for item in main),
                "main_scored": len(main), "A_pct": scoring.rate(main, passed), "A_weighted_pct": weighted,
                "control_pct": scoring.rate(control, passed), "paired_pct": pair_rate, "n_pairs": pair_count,
                "mean_points": sum(judgments[item["id"]]["points"] for item in main) / len(main) if main else None,
                "cost_cny": cost, "C_ref_public": ref, "S_public": composite(weighted, cost, ref, complete and not (leaks or twins)),
                "leak_flags": leaks, "time_twin_leak_flags": twins}
        save(folder / "summary.json", {"scope": "public-dev", "expected": len(items), "answered": len(answer),
             "scored": len(judgments), "judge_model": gateway.model, "scoring_version": runner.SCORING_VERSION, "boards": boards})


def grade_natural(folder, gateway, answers):
    probes, key = natural.load_natural(str(NATURAL), "dev")
    history = load_histories(str(DATA))
    indexes = {persona: natural.HistoryIndex(turns) for persona, turns in history.items()}
    grouped = {}
    for row in answers:
        grouped.setdefault(row["id"], []).append(row)
    file = folder / "judgments.jsonl"
    graded = {(row["id"], row["k"]): row for row in rows(file)}
    size = {p["id"]: 1 if p["tier"] == "A" else len(p["script"]) for p in probes}
    def completed():
        return {p["id"] for p in probes if all((p["id"], n) in graded for n in range(size[p["id"]]))}

    def one(probe):
        ident = probe["id"]
        existing = sorted(grouped.get(ident, []), key=lambda a: a["k"])
        for n, row in enumerate(existing):
            if (ident, row["k"]) in graded:
                continue
            judge = natural.judge_turn(gateway, probe, key[ident], existing[:n], row, indexes[probe["persona"]], f'{ident}#{row["k"]}')
            flags = ("responsive", "hedged", "fabricated")
            if judge.get("judge_format_failure") or type(judge.get("responsive")) is not bool:
                raise JudgeError("JUDGE_FORMAT", "自然题判分格式错误")
            if any(type(judge.get(k)) is not bool for k in flags) or any(judge.get(k) is not None and type(judge[k]) is not bool for k in ("target_recalled", "forbidden_recalled")):
                raise JudgeError("JUDGE_FORMAT", "自然题判分标记格式错误")
            record = {"id": ident, "k": row["k"], "judge": judge, "score": natural.turn_score(key[ident], judge),
                      "judge_sha": natural.JUDGE_SHA, "answer_sha256": v10.digest(row["answer"])}
            append(file, record)
            graded[(ident, row["k"])] = record

    try:
        each((p for p in probes if p["id"] in grouped and p["id"] not in completed()), one, lambda: len(completed()), gateway.concurrency)
    finally:
        done = completed()
        metrics, per_item = natural.aggregate(probes, key, [row for row in graded.values() if row["id"] in done])
        ids = set(size)
        ready = all(len(grouped.get(ident, [])) == count for ident, count in size.items())
        cost = memory_cost(folder, "natural", answers, ids, ready)
        contexts = rows(folder / "contexts.jsonl")
        leaks = sorted({row["id"] for row in contexts if row.get("leak_turns_after_visible")})
        tails = {p["id"]: [t["user"] for t in p.get("tail", []) if len(t["user"]) >= 10] for p in probes}
        contamination = sorted({(row["id"], other) for row in contexts for other, notes in tails.items() if row["id"] != other
                                and any(note in row["prompt"] for note in notes)})
        ref = json.loads((HERE / "references.json").read_text(encoding="utf-8"))["natural"]
        save(folder / "summary.json", {"scope": "public-dev", "expected": len(probes), "expected_replies": sum(size.values()),
            "scored": len(done), "scored_replies": len(graded), "answered": sum(len(grouped.get(i, [])) == n for i, n in size.items()),
            "metrics": metrics, "per_item": per_item, "judge_model": gateway.model, "cost_cny": cost, "C_ref_public": ref,
            "S_public": composite(metrics["A_nat"], cost, ref, len(done) == len(size) and not (leaks or contamination)),
            "leak_flags": leaks, "tail_contamination": [list(pair) for pair in contamination],
            "scoring_version": natural.SCORING_VERSION})


def main():
    suite, folder, model = sys.argv[1:4]
    concurrency = int(sys.argv[4]) if len(sys.argv) > 4 else 4
    folder = Path(folder)
    answers = rows(folder / "answers.jsonl")
    gateway = Gateway(model, concurrency)
    actions = {"1.0": grade10, "2.1": grade21, "natural": grade_natural}
    try:
        actions[suite](folder, gateway, answers)
    except JudgeError as error:
        send("error", code=error.code, message=str(error))
        sys.exit(2)
    summary = json.loads((folder / "summary.json").read_text(encoding="utf-8"))
    send("progress", scored=summary["scored"], id="summary")


if __name__ == "__main__":
    main()
