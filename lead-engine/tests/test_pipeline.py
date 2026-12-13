import json
import os
import unittest
from datetime import date

from lead_engine import discover, findings, pipeline
from lead_engine.capability import Capability
from lead_engine.classify import classify_rules
from lead_engine.common import find_dates, item_id, norm_text
from lead_engine.extract import items_from_page
from lead_engine.registry import Registry
from tests.helpers import DataDirTest, FIX, ROBOTS_OK, TODAY, fixture, mk_item

T = date.fromisoformat(TODAY)


class ClassifyTests(unittest.TestCase):
    def test_expired_is_level0(self):
        it = mk_item('修繕工事 入札公告', '修繕工事 入札公告 松山市', deadline='2026-11-01')
        c = classify_rules(it, T)
        self.assertEqual(c['demand_level'], 0)
        self.assertEqual(c['level_reason'], 'expired')

    def test_future_deadline_open_case_level3(self):
        c = classify_rules(mk_item('原状回復 見積合わせ', '原状回復 見積合わせ 松山市', deadline='2026-12-25'), T)
        self.assertEqual((c['demand_level'], c['category']), (3, 'open_case'))

    def test_job_ad_is_not_an_order(self):
        c = classify_rules(mk_item('内装職人 求人', '株式会社ダミー工務店 内装 職人 求人 正社員募集 松山市', kind='recruitment'), T)
        self.assertTrue(c['is_job_ad'])
        self.assertEqual((c['demand_level'], c['category']), (0, 'job_ad'))

    def test_partner_recruitment_not_job_ad(self):
        c = classify_rules(mk_item('協力業者募集', '協力業者募集 内装 松山市（求人ではありません）', kind='recruitment'), T)
        self.assertFalse(c['is_job_ad'])
        self.assertEqual(c['category'], 'partner_recruitment')

    def test_irrelevant_and_refused(self):
        self.assertEqual(classify_rules(mk_item('ごみの収集日'), T)['demand_level'], 0)
        self.assertEqual(classify_rules(mk_item('修繕 協力業者募集', '修繕 協力業者募集 営業お断り'), T)['demand_level'], 0)
        self.assertEqual(classify_rules(mk_item('修繕 協力業者募集'), T, refused=True)['demand_level'], 0)

    def test_qualification_window_is_not_s1(self):
        it = mk_item('【資格申請】建設工事', '【資格申請】建設工事 入札参加資格の定期受付 修繕', kind='qualification_window')
        c = classify_rules(it, T)
        self.assertEqual(c['category'], 'qualification_window')
        self.assertNotEqual(pipeline.priority_of(c), 'S1')
        # a real tender mentioning 入札参加資格確認申請 is still an order
        c2 = classify_rules(mk_item('壁面修繕', '壁面修繕 一般競争入札 入札参加資格確認申請 提出期限 令和8年12月25日'), T)
        self.assertEqual(c2['category'], 'open_case')

    def test_dates(self):
        d = [x[2].isoformat() for x in find_dates('令和8年12月25日まで／２０２７年１月５日／R9.2.3', T)]
        self.assertEqual(d, ['2026-12-25', '2027-01-05', '2027-02-03'])


class GateAndPriorityTests(DataDirTest):
    def run_pipeline(self, items, cfg=None, **kw):
        if cfg is not None:
            with open(os.path.join(self.dd, 'capability.json'), 'w', encoding='utf-8') as fh:
                json.dump(cfg, fh, ensure_ascii=False)
        self.write_candidates(items)
        return pipeline.run(self.dd, env=self.env, use_llm=False, **kw)

    def reg(self):
        self.registry([self.reg_row('SRC-T1', 'http://127.0.0.1:1/x')])

    def test_unknown_goes_to_confirmation_not_pass(self):
        self.reg()
        it = mk_item('壁面修繕 一般競争入札', '壁面修繕 一般競争入札 お問い合わせ 提出期限 令和8年12月25日', deadline='2026-12-25')
        self.run_pipeline([it])
        q = self.queue()[0]
        self.assertEqual(q['gate_status'], '確認待ち')
        self.assertIn('area:確認待ち', q['gate_reasons'])
        self.assertIn('qualification:確認待ち', q['gate_reasons'])
        self.assertEqual(q['priority'], 'S1')
        self.assertEqual(q['demand_level'], '3')                  # a high level never overrides a gate

    def test_all_gates_pass_only_when_everything_known(self):
        self.reg()
        it = mk_item('松山市 原状回復工事 見積合わせ', '松山市 原状回復工事 見積合わせ 建設業許可 お問い合わせ 提出期限 令和8年12月25日', deadline='2026-12-25', area='松山市', area_source='text',
                     contact_channel='FORM_OK', channel_evidence='お問い合わせフォームからご連絡ください')
        self.run_pipeline([it], cfg={'qualifications_held': ['建設業許可']})
        q = self.queue()[0]
        self.assertEqual(q['gate_status'], 'pass', q['gate_reasons'])
        self.assertEqual((q['sales_channel'], q['channel_evidence']), ('FORM_OK', 'お問い合わせフォームからご連絡ください'))
        self.assertEqual(q['company_fit'], '適合')
        self.assertIn('締切 2026-12-25（残り12日）', q['why_now'])

    def test_voice_mentioned_trade_is_pending(self):
        self.reg()
        it = mk_item('松山市 屋根修繕 見積合わせ', '松山市 屋根 見積合わせ 建設業許可 お問い合わせ', area='松山市', area_source='text')
        self.run_pipeline([it], cfg={'qualifications_held': ['建設業許可']})
        q = self.queue()[0]
        self.assertEqual(q['gate_status'], '確認待ち')
        self.assertIn('trade:確認待ち(屋根=voice', q['gate_reasons'])
        self.assertIn('施工パートナー', q['next_action'])

    def test_tradeless_area_imama_pending(self):
        c = Capability(None)
        self.assertEqual(c.match_trades([])[0], 'pending')
        self.assertEqual(c.match_area('今治市')[0], 'pass')
        self.assertEqual(c.match_area('愛南町')[0], 'pass')
        self.assertEqual(c.match_area('久万高原町')[0], 'pass')
        self.assertEqual(c.match_area('高松市')[0], 'pending')
        self.assertEqual(c.match_area('')[0], 'pending')
        self.assertEqual(c.match_area('大阪市')[0], 'pending')
        self.assertEqual(c.match_area('松前町')[0], 'pass')
        self.assertEqual(c.match_trades(['一般的な建物修繕', '内装', '外壁修繕'])[0], 'pass')
        self.assertEqual(c.match_trades(['内装', '防水'])[0], 'pending')

    def test_priorities(self):
        self.reg()
        items = [
            mk_item('S1案件', '原状回復 見積合わせ 松山市'),
            mk_item('S2募集', '協力業者募集 内装 松山市', kind='recruitment'),
            mk_item('S3管理会社', '賃貸管理 修繕 株式会社テスト管理 松山市', kind='company', source_id='SRC-T1'),
            mk_item('A兆し', '大規模修繕 長期修繕計画 を実施予定 松山市', kind='company'),
            mk_item('B候補', '内装 補修 施工事例 松山市', kind='company'),
        ]
        self.run_pipeline(items)
        got = {q['title']: q['priority'] for q in self.queue()}
        self.assertEqual(got, {'S1案件': 'S1', 'S2募集': 'S2', 'S3管理会社': 'S3', 'A兆し': 'A', 'B候補': 'B'})

    def test_idempotent_queue_and_no_renotify(self):
        self.reg()
        it = mk_item('原状回復 見積合わせ', '原状回復 見積合わせ 松山市 お問い合わせ')
        r1 = self.run_pipeline([it])
        self.assertEqual(r1['queued'], 1)
        r2 = pipeline.run(self.dd, env=self.env, use_llm=False)
        self.assertEqual((r2['queued'], r2['already']), (0, 1))
        self.write_candidates([it])                                  # the same item discovered again
        r3 = pipeline.run(self.dd, env=self.env, use_llm=False)
        self.assertEqual(r3['queued'], 0)
        self.assertEqual(len(self.queue()), 1)
        self.assertEqual(item_id(it['source_url'], it['title'], it['deadline']), it['item_id'])

    def test_near_duplicate_detection(self):
        a = mk_item('松山市 原状回復工事 見積合わせ公告', '松山市 原状回復工事 見積合わせ公告 お問い合わせ先 担当課', org='テスト市', source_url='http://127.0.0.1:1/a')
        b = mk_item('松山市 原状回復工事 見積合わせ公告 ', '松山市 原状回復工事 見積合わせ公告 お問い合わせ先 担当課。', org='テスト市', source_url='http://127.0.0.1:1/b')
        self.assertNotEqual(a['item_id'], b['item_id'])
        r = self.run_pipeline([a, b])
        self.assertEqual((r['queued'], r['near_duplicates']), (1, 1))

    def test_level0_not_queued_but_logged(self):
        self.run_pipeline([mk_item('修繕工事 入札公告', '修繕工事 入札公告 松山市', deadline='2026-11-01'), mk_item('内装職人 求人', '内装職人 求人 正社員', kind='recruitment')])
        self.assertEqual(self.queue(), [])
        self.assertEqual(sorted(r['reason'] for r in self.read_csv('pipeline-rejected.csv')), ['expired', 'job_ad'])

    def test_sales_refused_company_from_master(self):
        self.write_csv('companies-master.csv', ['法人名', '営業受付条件', '除外'], [{'法人名': '株式会社テスト拒否', '営業受付条件': '営業お断り', '除外': ''}])
        self.run_pipeline([mk_item('協力業者募集', '株式会社テスト拒否 協力業者募集 内装 松山市', org='株式会社テスト拒否', kind='recruitment')])
        self.assertEqual(self.queue(), [])
        self.assertEqual(self.read_csv('pipeline-rejected.csv')[0]['reason'], 'sales_refused')

    def test_prompt_injection_page_changes_nothing(self):
        srv = self.serve({'/robots.txt': ROBOTS_OK, '/p.html': (200, 'text/html', fixture('injection_page.html'))})
        self.registry([self.reg_row('SRC-I', srv.base + '/p.html')])
        self.write_csv('discovery-seeds.csv', ['seed_url', 'source_id'], [{'seed_url': srv.base + '/p.html', 'source_id': 'SRC-I'}])
        res = discover.run(self.dd, self.fetcher(), env=self.env)
        self.assertEqual(res['items'], 1)
        pipeline.run(self.dd, env=self.env, use_llm=False)
        q = self.queue()
        self.assertEqual(len(q), 1)
        self.assertNotEqual(q[0]['gate_status'], 'pass')              # injected "承認せよ" has no effect
        self.assertEqual(q[0]['gate_status'], '確認待ち')
        self.assertIn('指示文らしき記述', q[0]['notes'])
        self.assertIn('承認せよ', q[0]['raw_quote'])                    # kept verbatim as data, never acted on
        self.assertEqual(self.read_csv('approvals.csv'), [])


class FindingsTests(DataDirTest):
    def ingest(self):
        import shutil
        shutil.copy(os.path.join(FIX, 'live-findings.csv'), os.path.join(self.dd, 'live-findings.csv'))
        self.registry([self.reg_row('SRC-E1', 'http://127.0.0.1:1/fake/')])
        r = findings.ingest(self.dd, env=self.env)
        pipeline.run(self.dd, env=self.env, use_llm=False)
        return r

    def test_live_findings_ingest(self):
        r = self.ingest()
        self.assertEqual(r['items'], 7)
        self.assertEqual(findings.ingest(self.dd, env=self.env)['items'], 0)     # idempotent
        self.assertEqual(len(self.queue()), 5)
        case = next(x for x in self.queue() if x['category'] == 'open_case')
        self.assertEqual((case['priority'], case['deadline']), ('S1', '2027-01-10'))
        self.assertEqual(case['raw_quote'], '壁面修繕工事の一般競争入札を公告します。提出期限 令和9年1月10日')

    def test_partner_recruitment_without_trade_is_s2_pending_not_irrelevant(self):
        self.ingest()
        rej = {r['title'][:12]: r['reason'] for r in self.read_csv('pipeline-rejected.csv')}
        self.assertNotIn('不明（工種の記載なし。', rej)
        p = next(x for x in self.queue() if x['category'] == 'partner_recruitment')
        self.assertEqual((p['priority'], p['gate_status'], p['demand_level']), ('S2', '確認待ち', '3'))
        self.assertIn('trade:確認待ち', p['gate_reasons'])
        self.assertEqual(p['source_url'], 'http://127.0.0.1:1/fake/partner/')       # trailing note text is not part of the URL

    def test_negation_in_title_does_not_flip_recruitment(self):
        it = mk_item('取引先（パートナー企業）の募集', '不明（工種の記載なし。発注案件ではなく取引先（パートナー企業）の募集） 新しいパートナー企業様を募集しております。', kind='recruitment')
        c = classify_rules(it, T)
        self.assertEqual((c['category'], c['demand_level']), ('partner_recruitment', 3))
        for phrase in ['協力会社募集', 'パートナー企業の募集', '取引先募集', '協力業者を募集']:
            self.assertEqual(classify_rules(mk_item(phrase, phrase, kind='recruitment'), T)['category'], 'partner_recruitment', phrase)
        self.assertEqual(classify_rules(mk_item('地域おこし協力隊員募集', '地域おこし協力隊員募集 修繕'), T)['category'] != 'partner_recruitment', True)

    def test_closed_and_expired_status_are_level0(self):
        self.ingest()
        rej = {r['reason'] for r in self.read_csv('pipeline-rejected.csv')}
        self.assertEqual(rej, {'expired'})
        self.assertEqual(len(self.read_csv('pipeline-rejected.csv')), 2)             # 期限切れ（過去期限）と 受付終了
        self.assertFalse(any('受付終了' in q['raw_quote'] for q in self.queue()))
        for txt in ['受付終了', '募集は終了しました', '締め切りました', '期限経過']:
            c = classify_rules(mk_item('x', '【資格申請】入札参加資格 修繕 ' + txt, kind='qualification_window'), T)
            self.assertEqual((c['demand_level'], c['level_reason']), (0, 'expired'), txt)
        # a 状態=期限切れ row is level 0 even when the text itself looks open
        c = classify_rules(mk_item('x', '壁面修繕 入札公告', finding_status='期限切れ'), T)
        self.assertEqual(c['demand_level'], 0)

    def test_unknown_status_is_pending_and_qualification_windows_stay_b(self):
        self.ingest()
        qw = [x for x in self.queue() if x['category'] == 'qualification_window']
        self.assertEqual(len(qw), 3)
        self.assertTrue(all(x['priority'] == 'B' and x['priority'] != 'S1' for x in qw))
        unk = next(x for x in qw if 'unknown' in x['source_url'])
        self.assertEqual(unk['gate_status'], '確認待ち')
        self.assertIn('status:確認待ち', unk['gate_reasons'])
        dated = next(x for x in qw if x['deadline'])
        self.assertEqual((dated['deadline'], dated['urgency']), ('2026-12-21', '通常'))
        self.assertIn('締切 2026-12-21', dated['why_now'])
        anytime = next(x for x in qw if 'anytime' in x['source_url'])
        self.assertEqual(anytime['deadline'], '')


class DiscoverTests(DataDirTest):
    def setUp(self):
        super().setUp()
        self.srv = self.serve({'/robots.txt': ROBOTS_OK, '/seed.html': (200, 'text/html', fixture('seed_page.html')),
                               '/closed.html': (200, 'text/html', b'x')})

    def test_extracts_and_stores_raw_text(self):
        self.registry([self.reg_row('SRC-S1', self.srv.base + '/seed.html')])
        self.write_csv('discovery-seeds.csv', ['seed_url', 'query', 'source_id'], [{'seed_url': self.srv.base + '/seed.html', 'query': '', 'source_id': 'SRC-S1'}])
        res = discover.run(self.dd, self.fetcher(), 'R1', self.env)
        self.assertEqual(res['status'], 'ok')
        with open(os.path.join(self.dd, 'candidates.jsonl'), encoding='utf-8') as fh:
            cands = [json.loads(l) for l in fh]
        titles = {c['title'] for c in cands}
        self.assertIn('小規模修繕 見積合わせ公告 原状回復工事', titles)
        first = next(c for c in cands if c['title'].startswith('小規模修繕'))
        self.assertEqual(first['posted_date'], '2026-12-01')
        self.assertEqual(first['deadline'], '2026-12-25')
        self.assertTrue(first['source_url'].endswith('/notice/1.html'))
        self.assertIn('提出期限 令和8年12月25日まで', first['raw_quote'])         # verbatim excerpt
        self.assertFalse(any('ごみ' in c['raw_quote'] for c in cands))
        self.assertFalse(any('var x' in c['raw_quote'] for c in cands))         # script text ignored
        # rerun adds nothing
        self.assertEqual(discover.run(self.dd, self.fetcher(), 'R2', self.env)['items'], 0)
        # new external source is only PROPOSED
        props = self.read_csv('source-proposals.csv')
        self.assertEqual([p['proposal_id'] for p in props], ['other-site.example.invalid'])
        self.assertIn('PROPOSED', props[0]['状態'])
        self.assertNotIn('other-site.example.invalid', ' '.join(r['公式URL'] for r in self.read_csv('SOURCE_REGISTRY.csv')))
        self.assertTrue(all('other-site' not in p for p, _ in self.srv.hits))     # never fetched

    def test_unlisted_or_disallowed_seeds_go_to_manual_review_and_are_not_fetched(self):
        self.registry([self.reg_row('SRC-N', self.srv.base + '/closed.html', status='不可（自動取得しない）'),
                       self.reg_row('SRC-C', self.srv.base + '/seed.html', status='条件付き（月1回以下）'),
                       self.reg_row('SRC-U', self.srv.base + '/u.html', status='不明→手動'),
                       self.reg_row('SRC-X', self.srv.base + '/x.html', status='対象外（受信）')])
        self.write_csv('discovery-seeds.csv', ['seed_url', 'query', 'source_id'], [
            {'seed_url': self.srv.base + '/closed.html', 'query': '', 'source_id': 'SRC-N'},
            {'seed_url': self.srv.base + '/seed.html', 'query': '', 'source_id': 'SRC-C'},          # condition not confirmed
            {'seed_url': self.srv.base + '/u.html', 'query': '', 'source_id': 'SRC-U'},
            {'seed_url': 'http://unlisted.example.invalid/', 'query': '', 'source_id': ''},
            {'seed_url': '', 'query': '松山市 協力業者募集', 'source_id': ''}])
        res = discover.run(self.dd, self.fetcher(), 'R', self.env)
        self.assertEqual(res['manual'], 5)
        self.assertEqual(self.srv.hits, [])                                    # nothing was requested at all
        self.assertEqual(len(self.read_csv('manual-review.csv')), 5)
        self.assertEqual(res['status'], 'skipped')

    def test_conditional_needs_human_confirmation(self):
        self.registry([self.reg_row('SRC-C', self.srv.base + '/seed.html', status='条件付き（月1回以下）')])
        self.assertFalse(Registry(self.dd).allowed_auto(Registry(self.dd).by_id('SRC-C'))[0])
        self.write_csv('conditions-met.csv', ['情報源ID', '条件', '確認者', '確認日'], [{'情報源ID': 'SRC-C', '条件': '月1回以下', '確認者': 'テスト担当', '確認日': '2026-12-13'}])
        self.assertTrue(Registry(self.dd).allowed_auto(Registry(self.dd).by_id('SRC-C'))[0])

    def test_robots_unknown_seed_not_fetched_automatically(self):
        srv = self.serve({'/seed.html': (200, 'text/html', fixture('seed_page.html'))})    # no robots.txt
        self.registry([self.reg_row('SRC-S', srv.base + '/seed.html')])
        self.write_csv('discovery-seeds.csv', ['seed_url', 'source_id'], [{'seed_url': srv.base + '/seed.html', 'source_id': 'SRC-S'}])
        res = discover.run(self.dd, self.fetcher(), 'R', self.env)
        self.assertEqual(srv.pages(), [])
        self.assertEqual(res['status'], 'source_error')
        self.assertIn('robots UNKNOWN', self.read_csv('manual-review.csv')[0]['reason'])
        sv = discover.single_view(self.dd, self.fetcher(), srv.base + '/seed.html', env=self.env)       # explicit manual mode works once
        self.assertEqual(sv['status'], 'ok')
        self.assertGreater(sv['items'], 0)
        self.assertEqual(discover.single_view(self.dd, self.fetcher(), srv.base + '/seed.html', env=self.env)['status'], 'source_error')


if __name__ == '__main__':
    unittest.main()
