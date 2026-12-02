"""Offline contract check with the official harness and a loopback-only test gateway."""
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from bench22 import natural, runner
from bench22.systems import CeilingExceeded, Gateway, Retrieval

from .product_system import CHAT_MODEL, EMBED_MODEL, RERANK_MODEL, CheMemoryV6


DATE = datetime(2026, 1, 1, tzinfo=timezone.utc)


def at(day=0, minute=0):
    return (DATE + timedelta(days=day, minutes=minute)).isoformat()


def turn(n, text, assistant="", day=0):
    return dict(turn=n, time=at(day, n), user=text, assistant=assistant)


class TestOfficial(unittest.TestCase):
    def setUp(self):
        self.requests = []
        self.force_ceiling = False
        test = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                data = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                test.requests.append((self.path, self.headers, data))
                if test.force_ceiling:
                    self.send_error(403, 'RUN_COST_CEILING')
                    return
                if self.path == '/v1/embeddings':
                    response = {'data': [
                        {'index': i, 'embedding': [1.0] + [0.0] * 2559}
                        for i, _ in enumerate(data['input'])
                    ]}
                elif self.path == '/v1/rerank':
                    response = {'results': [
                        {'index': i, 'relevance_score': 1.0 / (i + 1)}
                        for i, _ in enumerate(data['documents'])
                    ]}
                elif self.path == '/v1/chat/completions':
                    response = {
                        'choices': [{'message': {'content': '{"topics":[],"organization":[]}'},
                                     'finish_reason': 'stop'}],
                        'usage': {'prompt_tokens': 4, 'completion_tokens': 1},
                    }
                else:
                    self.send_error(404)
                    return
                body = json.dumps(response).encode()
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_):
                pass

        server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join, 5)
        self.addCleanup(server.shutdown)
        self.gw = Gateway(f'http://127.0.0.1:{server.server_port}/v1', 'offline', CheMemoryV6.name, timeout=5)

    def system(self):
        system = CheMemoryV6(self.gw)
        self.addCleanup(system.close)
        return system

    def test_main_board_visible_history_and_champion(self):
        history = [
            turn(i, f'紫鸢项目过程第{i}步，记在蓝色手册里面。', f'收到第{i}步。')
            for i in range(1, 19)
        ]
        history += [turn(19, '绝对不应看到的青铜信号', day=4)]
        items = [
            dict(id='one', persona='synthetic', cutoff_turn=17, question='紫鸢项目的手册是什么颜色？', now=at(1)),
            dict(id='two', persona='synthetic', cutoff_turn=18, question='紫鸢项目的进度如何？', now=at(2)),
        ]
        args = SimpleNamespace(system=CheMemoryV6.name, split='dev')
        with TemporaryDirectory() as out, patch.dict(runner.REGISTRY, {CheMemoryV6.name: lambda _: self.system()}):
            self.assertEqual(runner.run_persona(args, None, {'synthetic': history},
                                                'synthetic', items, out, self.gw, None), [])
            rows = [json.loads(line) for line in (Path(out) / 'contexts.jsonl').read_text(encoding='utf-8').splitlines()]
        self.assertEqual(len(rows), 2)
        for row in rows:
            self.assertEqual(row['meta']['retrievalEngine'], 'champion')
            self.assertEqual(row['meta']['features']['preset'], 'V6')
            self.assertTrue(row['used_turns'])
            self.assertLessEqual(max(row['used_turns']), row['cutoff_turn'])
            self.assertNotIn('绝对不应看到的青铜信号', row['prompt'])
        self.assertIn('/v1/embeddings', [path for path, _, _ in self.requests])
        self.assertIn('/v1/chat/completions', [path for path, _, _ in self.requests])
        self.assertNotIn('绝对不应看到的青铜信号', str(self.requests))

    def test_natural_live_tail_is_not_persisted(self):
        system = self.system()
        system.ingest(turn(1, '紫鸢项目用蓝色手册。', '记下了。'))
        rows = []

        def answer(row, async_ok):
            row['answer'] = '临时回答的水晶回声'
            rows.append(row)

        p = dict(id='probe-a', persona='synthetic', cutoff_turn=1, tier='B',
                 tail=[dict(time=at(1), user='临时尾巴的琥珀暗号', assistant='好的')],
                 script=[dict(time=at(1, 1), user='第一次问项目'), dict(time=at(1, 2), user='继续问项目')])
        natural.run_item(system, self.gw, 1, p, None, answer, CheMemoryV6.name)
        self.assertIn('临时尾巴的琥珀暗号', rows[0]['prompt'])
        self.assertIn('临时回答的水晶回声', rows[1]['prompt'])
        self.assertTrue(all(not row['leak_turns_after_visible'] for row in rows))
        self.assertEqual(system.mark(), 1)

        result = system.retrieve('紫鸢项目的手册是什么颜色？', at(2), 1)
        self.assertIsInstance(result, Retrieval)
        self.assertIn('蓝色手册', result.prompt)
        self.assertNotIn('临时尾巴的琥珀暗号', result.prompt)
        self.assertNotIn('临时回答的水晶回声', result.prompt)
        self.assertNotIn('第一次问项目', result.prompt)
        self.assertEqual(result.used_turns, [1])

    def test_clock_regression_reuses_session_only_with_visible_history(self):
        system = self.system()
        system.ingest(turn(1, '紫鸢项目用蓝色手册。', day=0))
        system.ingest(turn(2, '未来青铜信号用于紫鸢项目。', day=3))
        original = system.proc

        later = system.retrieve('紫鸢项目', at(5), 2)
        self.assertIn(2, later.used_turns)
        system.retrieve('紫鸢项目', at(4), 2)
        self.assertIs(system.proc, original, 'all ingested sources remain visible')

        earlier = system.retrieve('紫鸢项目', at(2), 2)
        self.assertIsNot(system.proc, original)
        self.assertEqual(earlier.used_turns, [1])
        self.assertNotIn('未来青铜信号', earlier.prompt)

    def test_exact_model_requests_and_embedding_batching(self):
        system = self.system()
        system._model(dict(kind='dream', payload={'messages': [], 'model': 'ignored', 'temperature': 0.8}), 'advance')
        system._model(dict(kind='retrieve', payload={'messages': []}), 'retrieve')
        vector = system._model(dict(kind='embedding', payload={'input': [f'synthetic-{i}' for i in range(23)]}), 'advance')
        system._model(dict(kind='rerank', payload={'query': 'synthetic', 'documents': ['a', 'b']}), 'retrieve')

        self.assertEqual([row['index'] for row in vector['data']], list(range(23)))
        self.assertEqual([b['model'] for _, _, b in self.requests],
                         [CHAT_MODEL, CHAT_MODEL, EMBED_MODEL, EMBED_MODEL, EMBED_MODEL, RERANK_MODEL])
        self.assertEqual([len(b['input']) for _, _, b in self.requests[2:5]], [10, 10, 3])
        self.assertTrue(all(b['dimensions'] == 2560 for _, _, b in self.requests[2:5]))
        self.assertTrue(all(b['temperature'] == 0 and b['thinking'] == {'type': 'disabled'} for _, _, b in self.requests[:2]))
        self.assertEqual([h['X-Bench-Phase'] for _, h, _ in self.requests],
                         ['ingest', 'retrieve', 'ingest', 'ingest', 'ingest', 'retrieve'])
        self.assertTrue(all(not h['X-Bench-Eval-Token'] for _, h, _ in self.requests))

    def test_ceiling_stops_and_cleans_up(self):
        system = self.system()
        root = Path(system._temp.name)
        system.ingest(turn(1, '仅用于费用上限测试的历史。'))
        self.force_ceiling = True
        with self.assertRaises(CeilingExceeded):
            system.retrieve('费用上限', at(1), 1)
        self.assertIsNone(system.proc)
        self.assertFalse(root.exists())


if __name__ == '__main__':
    unittest.main()
