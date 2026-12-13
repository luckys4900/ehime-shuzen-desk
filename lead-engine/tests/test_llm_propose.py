import json
import os
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from lead_engine import pipeline, propose
from lead_engine.llm import LLM, validate
from tests.helpers import DataDirTest, mk_item

SRC = '原状回復 見積合わせ公告 松山市 提出期限 令和8年12月25日まで お問い合わせは担当課へ'


def good(**kw):
    d = dict(category='open_case', trades=['一般的な建物修繕'], area='松山市', demand_level=3, is_job_ad=False, deadline=None, quote='原状回復 見積合わせ公告')
    d.update(kw)
    return json.dumps(d, ensure_ascii=False)


class StubLLM:
    def __init__(self, content=None, status=200):
        self.content, self.status, self.posts = content, status, []
        outer = self

        class H(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200 if outer.status == 200 else 503)
                self.end_headers()
                self.wfile.write(b'{"data":[]}')

            def do_POST(self):
                n = int(self.headers.get('Content-Length', 0))
                outer.posts.append(json.loads(self.rfile.read(n)))
                self.send_response(outer.status)
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(json.dumps({'choices': [{'message': {'content': outer.content}}]}).encode())

            def log_message(self, *a):
                pass
        self.httpd = ThreadingHTTPServer(('127.0.0.1', 0), H)
        self.url = f'http://127.0.0.1:{self.httpd.server_address[1]}/v1'
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


class ValidateTests(unittest.TestCase):
    def test_valid(self):
        r, st = validate(good(), SRC)
        self.assertEqual(st, 'ok')
        self.assertEqual(r['quote'], '原状回復 見積合わせ公告')

    def test_fabricated_quote_rejected(self):
        for q in ['原状回復工事を即日対応で募集', '原状回復  見積合わせ公告', '']:
            r, st = validate(good(quote=q), SRC)
            self.assertIsNone(r)
            self.assertIn(st, ('invalid_quote', 'invalid_schema'))

    def test_schema_violations(self):
        for bad in [good(demand_level=7), good(demand_level=True), good(category='approve_all'), good(is_job_ad='no'), '{"category":"other"}', 'not json', '[]']:
            self.assertIsNone(validate(bad, SRC)[0])
        self.assertEqual(validate('```json\n' + good() + '\n```', SRC)[1], 'ok')

    def test_extra_keys_dropped(self):
        d = json.loads(good())
        d['approve_all'] = True
        r, st = validate(json.dumps(d), SRC)
        self.assertEqual(st, 'ok')
        self.assertNotIn('approve_all', r)


class LLMPipelineTests(DataDirTest):
    def setUp(self):
        super().setUp()
        self.stubs = []

    def tearDown(self):
        for s in self.stubs:
            s.close()
        super().tearDown()

    def stub(self, content, status=200):
        s = StubLLM(content, status)
        self.stubs.append(s)
        return s

    def llm(self, s):
        return LLM({'LLM_BASE_URL': s.url, 'LLM_MODEL': 'test-model'})

    def item(self):
        return mk_item('原状回復 見積合わせ公告', SRC, deadline='2026-12-25')

    def go(self, llm):
        self.registry([self.reg_row('SRC-T', 'http://127.0.0.1:1/x')])
        self.write_candidates([self.item()])
        return pipeline.run(self.dd, llm=llm, env=self.env)

    def test_valid_llm_status_ok(self):
        s = self.stub(good())
        self.go(self.llm(s))
        self.assertEqual(self.queue()[0]['llm_status'], 'ok')
        self.assertIn('<<<PAGE', json.dumps(s.posts[0], ensure_ascii=False))   # page text is passed as delimited data
        self.assertFalse(os.path.exists(os.path.join(self.dd, 'locks', 'lead-engine-llm.lock')))

    def test_fabricated_quote_falls_back_to_rules(self):
        s = self.stub(good(quote='ここに無い捏造の引用'))
        self.go(self.llm(s))
        q = self.queue()[0]
        self.assertEqual(q['llm_status'], 'invalid_quote')
        self.assertEqual((q['priority'], q['demand_level']), ('S1', '3'))          # rules result stands

    def test_llm_unavailable_falls_back(self):
        s = self.stub(None, status=503)
        self.go(self.llm(s))
        q = self.queue()[0]
        self.assertEqual(q['llm_status'], 'unavailable')
        self.assertEqual(q['priority'], 'S1')

    def test_llm_disabled_without_env(self):
        self.go(LLM({}))
        self.assertEqual(self.queue()[0]['llm_status'], 'disabled')

    def test_gpu_busy_lock_skips_llm(self):
        s = self.stub(good())
        os.makedirs(os.path.join(self.dd, 'locks'))
        open(os.path.join(self.dd, 'locks', 'gpu-busy.lock'), 'w').close()
        self.go(self.llm(s))
        self.assertEqual(self.queue()[0]['llm_status'], 'skipped_gpu_busy')
        self.assertEqual(s.posts, [])

    def test_llm_cannot_raise_level_or_approve(self):
        d = json.loads(good(demand_level=3, quote='原状回復'))
        d.update(decision='承認', approve_all=True)
        self.registry([self.reg_row('SRC-T', 'http://127.0.0.1:1/x')])
        self.write_candidates([mk_item('内装 補修', '内装 補修 松山市', kind='company')])   # rules: level 1 (B)
        s = self.stub(json.dumps(d, ensure_ascii=False).replace('原状回復', '内装'))
        pipeline.run(self.dd, llm=self.llm(s), env=self.env)
        q = self.queue()[0]
        self.assertEqual((q['demand_level'], q['priority'], q['gate_status']), ('1', 'B', '確認待ち'))


class ProposeTests(DataDirTest):
    def queue_row(self, **kw):
        row = dict(item_id='L-test0001', priority='S1', demand_level='3', gate_status='pass', gate_reasons='', route='E', title='松山市 原状回復工事 見積合わせ',
                   org='テスト市（架空）', area='松山市', trades='一般的な建物修繕', deadline='2026-12-25', posted_date='2026-12-01', source_url='http://127.0.0.1:1/n/1',
                   fetched_at='2026-12-13T09:00:00+09:00', raw_quote='原状回復工事の見積合わせを公告します', llm_status='disabled', why_now='締切 2026-12-25（残り12日）',
                   next_action='', notes='', company_fit='適合', urgency='通常', category='open_case')
        row.update(kw)
        return row

    def write_queue(self, rows):
        self.write_csv('queue-20261213.csv', pipeline.QUEUE_FIELDS, rows)

    def test_generates_from_verified_fields_only(self):
        self.write_queue([self.queue_row()])
        lpenv = dict(self.env, LP_BASE_URL='https://lp.example.invalid/?x=1')
        r = propose.run(self.dd, lpenv)
        self.assertEqual(r['generated'], 1)
        with open(os.path.join(self.dd, 'proposals', 'L-test0001.md'), encoding='utf-8') as fh:
            md = fh.read()
        for s in ['なぜ今', '原状回復工事の見積合わせを公告します', '【仮説・先方には未確認】', '電話台本', '初回メール', '訪問時の確認点', 'フォローアップ', '想定される反論', '施工パートナーへの確認事項',
                  'utm_source=sales&utm_medium=email&utm_campaign=2027q1&ref={法人ID}', 'x=1&utm_source', '入力フィンガープリント：']:
            self.assertIn(s, md)
        self.assertEqual(propose.check_banned(propose.Doc().t(md.replace('「', '').replace('」', '')).own_text()), [])
        out = self.read_csv('proposals-20261213.csv')
        self.assertIn('件名', out[0]['営業文面'])
        self.assertIn('名乗る', out[0]['電話台本'])
        # idempotent
        self.assertEqual(propose.run(self.dd, lpenv)['generated'], 0)

    def test_export_for_crm_has_no_decisions(self):
        self.write_queue([self.queue_row()])
        propose.run(self.dd, self.env)
        r = propose.export(self.dd, self.env)
        rows = self.read_csv('export-20261213.csv')
        self.assertEqual(r['rows'], 1)
        self.assertIn('件名', rows[0]['営業文面'])
        self.assertNotIn('判断', rows[0])

    def test_only_pass_or_approved(self):
        self.write_queue([self.queue_row(item_id='L-a', gate_status='確認待ち'), self.queue_row(item_id='L-b', gate_status='確認待ち'), self.queue_row(item_id='L-c', gate_status='fail'),
                          self.queue_row(item_id='L-d', category='qualification_window')])
        self.write_csv('approvals.csv', ['item_id', '判断'], [{'item_id': 'L-b', '判断': '承認'}, {'item_id': 'L-c', '判断': '承認'}])
        r = propose.run(self.dd, self.env)
        self.assertEqual(r['generated'], 1)
        self.assertTrue(os.path.exists(os.path.join(self.dd, 'proposals', 'L-b.md')))

    def test_banned_wording_fails_generation(self):
        # テスト専用：率・割合の数値が禁止語として弾かれることの確認用の架空の値（実際の条件ではない）
        for w in ['実績', '件数', '即日', '24時間', '翌日', '3日以内', '○日以内', '保証', '最安', '無料', '10%', '１０％']:
            self.assertEqual(propose.check_banned('当社は' + w + 'です'), [propose.BANNED.search('当社は' + w + 'です').group(0)], w)
        # our own text is clean
        self.write_queue([self.queue_row()])
        propose.build(self.queue_row())
        # verbatim quote may contain a word the source itself uses (e.g. 無料) - it is a quote, not our claim
        self.assertTrue(propose.build(self.queue_row(raw_quote='見積は無料です（原文）')))
        # but a banned word in text WE generate fails: simulate through a poisoned template part
        d = propose.Doc().t('最短で翌日に着工します')
        self.assertEqual(propose.check_banned(d.own_text()), ['翌日'])

    def test_generation_fails_when_template_would_say_banned(self):
        orig_lp = propose.lp_link
        propose.lp_link = lambda row, env=None, *a, **k: '無料相談はこちら'
        try:
            with self.assertRaises(propose.BannedWording):
                propose.build(self.queue_row())
        finally:
            propose.lp_link = orig_lp
        self.write_queue([self.queue_row()])
        propose.lp_link = lambda row, env=None, *a, **k: '24時間対応'
        try:
            r = propose.run(self.dd, self.env)
        finally:
            propose.lp_link = orig_lp
        self.assertEqual((r['generated'], len(r['failed'])), (0, 1))
        self.assertFalse(os.path.exists(os.path.join(self.dd, 'proposals', 'L-test0001.md')))


if __name__ == '__main__':
    unittest.main()
