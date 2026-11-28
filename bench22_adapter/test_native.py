import unittest
from native_system import CheNativeR5
class NativeTest(unittest.TestCase):
    def test_native_prefix_and_rewind(self):
        s=CheNativeR5(config={'ranking':{'stateCandidates':True,'temporalIndex':True,'longTextIndex':True},'level':'L1'})
        try:
            s.ingest({'turn':1,'time':'2026-11-27T10:00:00+08:00','user':'书架的颜色是原木色。','assistant':'收到。'})
            mark=s.mark();s.begin_tail();s.ingest({'turn':2,'time':'2026-11-27T11:00:00+08:00','user':'尾部独有词 future859。','assistant':'收到。'})
            r=s.retrieve('书架颜色','2026-11-27T12:00:00+08:00',2)
            self.assertIn('原木色',r.prompt);self.assertIn('future859',r.prompt)
            s.rewind(mark);r=s.retrieve('书架颜色','2026-11-27T12:00:00+08:00',1);self.assertNotIn('future859',r.prompt);self.assertEqual(r.used_turns,[1]);self.assertEqual(r.meta['modelCalls'],0)
            with self.assertRaises(ValueError):s.retrieve('test','2026-11-27T12:00:00+08:00',2)
        finally:s.close()
