"""Regression tests for the independent audit (M-07 LLM trades need page evidence, M-08 stable item_id, M-09 sales_route variants). All data is fake."""
import datetime
import unittest

from lead_engine import channels, extract
from lead_engine.capability import Capability
from lead_engine.classify import apply_llm, classify_rules
from lead_engine.common import content_hash, fold, item_id, strip_dates
from lead_engine.gates import PENDING, PASS, evaluate

TODAY = datetime.date(2026, 12, 13)


def llm(trades, quote='協力業者を募集しています'):
    return dict(category='partner_recruitment', trades=trades, area='', demand_level=3, is_job_ad=False, deadline=None, quote=quote)


def gate_states(item, cls):
    st, res = evaluate(item, cls, Capability(None), dict(today=TODAY, refused=False, registry=None, channel=dict(channel='EMAIL_OK', evidence='窓口', window_text='', flags=set())))
    return st, {g: s for g, s, _ in res}


class LlmTradeEvidenceTests(unittest.TestCase):
    ITEM = dict(title='協力業者を募集しています', text='協力業者を募集しています。松山市。', raw_quote='協力業者を募集しています', area='松山市')

    def test_rules_find_no_trade_so_gate_is_pending(self):
        cls = classify_rules(self.ITEM, TODAY)
        self.assertEqual(cls['trades'], [])
        self.assertEqual(gate_states(self.ITEM, cls)[1]['trade'], PENDING)

    def test_invented_llm_trade_is_dropped_and_gate_stays_pending(self):
        cls = apply_llm(self.ITEM, classify_rules(self.ITEM, TODAY), llm(['外壁修繕']), 'ok')
        self.assertEqual(cls['trades'], [])                                  # '外壁修繕' appears nowhere in the page text
        self.assertEqual(cls['llm_unverified_trades'], ['外壁修繕'])
        self.assertEqual(gate_states(self.ITEM, cls)[1]['trade'], PENDING)

    def test_corroborated_llm_trade_is_kept_but_the_gate_never_passes_on_it(self):
        item = dict(self.ITEM, text='協力業者を募集しています。松山市。電気工事も含みます。')
        item['capab'] = 1
        cls = apply_llm(item, classify_rules(item, TODAY), llm(['電気']), 'ok')
        self.assertEqual((cls['trades'], cls.get('trades_source')), (['電気'], 'llm'))
        self.assertEqual(gate_states(item, cls)[1]['trade'], PENDING)         # the LLM can never flip a gate to pass
        cap_ok = Capability(None)
        cap_ok.cfg['trades']['電気'] = 'confirmed'                            # even a confirmed trade: LLM-filled -> still 確認待ち
        st, res = evaluate(item, cls, cap_ok, dict(today=TODAY, refused=False, registry=None, channel=dict(channel='EMAIL_OK', evidence='窓口', window_text='', flags=set())))
        self.assertEqual(dict((g, s) for g, s, _ in res)['trade'], PENDING)

    def test_rule_found_trade_is_untouched_by_llm(self):
        item = dict(title='外壁改修工事の協力業者募集', text='外壁改修工事の協力業者募集。松山市', area='松山市')
        cls = apply_llm(item, classify_rules(item, TODAY), llm(['屋根']), 'ok')
        self.assertEqual(cls['trades'], ['一般的な建物修繕', '外壁修繕'])
        self.assertNotIn('trades_source', cls)


class StableItemIdTests(unittest.TestCase):
    def test_strip_dates(self):
        self.assertEqual(strip_dates('外壁改修工事の協力業者募集 締切 2027年2月28日 松山市'), strip_dates('外壁改修工事の協力業者募集 締切 2027年1月15日 松山市'))
        self.assertNotIn('2027', strip_dates('募集 令和9年3月1日まで'))

    def test_item_id_ignores_deadline_in_every_form(self):
        a = item_id('http://x.invalid/n', '外壁改修工事の協力業者募集 締切 2027年2月28日 松山市', '2027-02-28')
        b = item_id('http://x.invalid/n', '外壁改修工事の協力業者募集 締切 2027年1月15日 松山市', '2027-01-15')
        self.assertEqual(a, b)
        self.assertNotEqual(a, item_id('http://x.invalid/n', '屋根改修工事の協力業者募集 締切 2027年2月28日 松山市'))

    def page(self, deadline):
        return f'<html><body><p>外壁改修工事の協力業者募集 締切 {deadline} 松山市 見積参加会社を募集します。お問い合わせは担当課まで</p></body></html>'

    def ids(self, html):
        items, _ = extract.items_from_page('http://x.invalid/list', html, '2026-12-13T00:00:00+09:00', TODAY)
        return [i['item_id'] for i in items], items

    def test_linkless_block_keeps_its_id_when_the_deadline_changes(self):
        a, ia = self.ids(self.page('2027年2月28日'))
        b, ib = self.ids(self.page('2027年1月15日'))
        self.assertEqual((len(a), a), (1, b))
        self.assertNotEqual(ia[0]['deadline'], ib[0]['deadline'])

    def test_same_link_same_text_different_content_are_not_dropped(self):
        html = ('<html><body>'
                '<p>松山市の外壁改修工事 公募 見積参加会社の募集 <a href="/koubo.pdf">外壁改修工事 公募</a> 令和9年1月10日まで</p>'
                '<p>今治市の外壁改修工事 公募 見積参加会社の募集 <a href="/koubo.pdf">外壁改修工事 公募</a> 令和9年3月10日まで</p>'
                '</body></html>')
        ids, items = self.ids(html)
        self.assertEqual(len(set(ids)), 2)
        # order independent and stable when only the deadlines move
        html2 = html.replace('令和9年1月10日', '令和9年1月20日').replace('令和9年3月10日', '令和9年3月30日')
        self.assertEqual(sorted(self.ids(html2)[0]), sorted(ids))
        html3 = ('<html><body>' + html.split('<body>')[1].split('</body>')[0].split('</p>')[1] + '</p>' + html.split('</p>')[0].split('<body>')[1] + '</p></body></html>')
        self.assertEqual(sorted(self.ids(html3)[0]), sorted(ids))

    def test_identical_notice_repeated_is_one_item(self):
        p = '<p>松山市の外壁改修工事 公募 見積参加会社の募集 <a href="/koubo.pdf">外壁改修工事 公募</a> 令和9年1月10日まで</p>'
        self.assertEqual(len(self.ids('<html><body>' + p + p.replace('1月10日', '2月10日') + '</body></html>')[0]), 1)


class SaltStabilityTests(unittest.TestCase):
    """N-03: a content salt must not move when a notice closes or when its group shrinks."""
    P1 = '松山市の外壁改修工事 公募 見積参加会社の募集 <a href="/koubo.pdf">外壁改修工事 公募</a> 令和9年1月10日まで'
    P2 = '今治市の外壁改修工事 公募 見積参加会社の募集 <a href="/koubo.pdf">外壁改修工事 公募</a> 令和9年3月10日まで'

    def run_page(self, *paras, salts=None):
        html = '<html><body>' + ''.join(f'<p>{p}</p>' for p in paras) + '</body></html>'
        items, _ = extract.items_from_page('http://x.invalid/list', html, '2026-12-13T00:00:00+09:00', TODAY, salts=salts)
        return {i['org'] or i['text'][:3]: i for i in items}

    def test_closing_a_notice_keeps_its_id_and_changes_its_signature(self):
        from lead_engine.common import item_sig
        a = self.run_page(self.P1, self.P2)
        b = self.run_page(self.P1 + ' 受付終了', self.P2)
        self.assertEqual(sorted(i['item_id'] for i in a.values()), sorted(i['item_id'] for i in b.values()))
        ida = [i for i in a.values() if '松山市' in i['text']][0]
        idb = [i for i in b.values() if '松山市' in i['text']][0]
        self.assertEqual(ida['item_id'], idb['item_id'])
        self.assertNotEqual(item_sig(ida), item_sig(idb))        # same id, changed content = a refresh, so a prior approval is invalidated downstream
        for w in ('受付終了', '募集終了', '締切', '終了しました', '受付中'):
            self.assertEqual(content_hash(self.P1), content_hash(self.P1 + ' ' + w), w)

    def test_group_shrinking_to_one_keeps_existing_ids(self):
        salts = {}
        two = self.run_page(self.P1, self.P2, salts=salts)
        self.assertEqual(len(two), 2)
        self.assertTrue(salts)                                   # persisted once assigned
        one = self.run_page(self.P1, salts=salts)
        ids_two = {i['item_id'] for i in two.values() if '松山市' in i['text']}
        self.assertEqual({i['item_id'] for i in one.values()}, ids_two)
        # without the persisted salt the id would have changed (the old behaviour)
        self.assertNotEqual({i['item_id'] for i in self.run_page(self.P1).values()}, ids_two)
        # and a closing + shrinking at once still keeps it
        self.assertEqual({i['item_id'] for i in self.run_page(self.P1 + ' 受付終了', salts=salts).values()}, ids_two)

    def test_discover_persists_salts(self):
        import tempfile
        from lead_engine import discover
        with tempfile.TemporaryDirectory() as dd:
            discover.save_salts(dd, {'L-x': ['abc']})
            self.assertEqual(discover.load_salts(dd), {'L-x': ['abc']})


class SalesRouteVariantTests(unittest.TestCase):
    def gate(self, window='', evidence='窓口', **item):
        rec = channels.record_for(dict(org='架空管理', contact_channel='EMAIL_OK', channel_evidence=evidence, contact_window_text=window, **item), {})
        return channels.sales_route_gate(rec)[0]

    def test_audit_variants_are_blocked(self):
        for w in ['営　業　お　断　り', '営業に関するお問い合わせはお受けしておりません', '業者様からのご提案・営業はお控えください', '売り込みのお電話はご遠慮ください',
                  '勧誘はお断り', '入居者の方専用ダイヤル', '入居中のお客様専用窓口', 'ｾｰﾙｽはお断りします', 'セールスのご連絡はご遠慮ください', 'せーるすお断り',
                  '営業のお電話は受け付けておりません', 'オーナー様に限ります', '入居者様のみのお問い合わせ窓口', '営業目的の方は　ご遠慮　ください', '採用 専用 窓口', 'ＲＥＣＲＵＩＴ']:
            self.assertEqual(self.gate(w), 'fail', w)

    def test_ordinary_windows_still_pass(self):
        for w in ['法人のお客様のお問い合わせフォーム。修繕のご相談を承ります', '施工・修繕に関するお見積りのご依頼は、こちらのフォームから', 'お電話でのお問い合わせは平日9時から17時まで']:
            self.assertEqual(self.gate(w), 'pass', w)

    def test_item_window_text_is_combined_with_the_master_never_replaces_it(self):
        master = {channels.norm_company('架空管理'): dict(channel='EMAIL_OK', evidence='窓口', window_text='営業お断り', flags='')}
        rec = channels.record_for(dict(org='架空管理', contact_window_text='お問い合わせはこちら'), master)    # the finding's text is harmless; the master's refusal must still win
        self.assertEqual(channels.sales_route_gate(rec)[0], 'fail')
        rec2 = channels.record_for(dict(org='架空管理', contact_window_text='営業はお控えください'), {channels.norm_company('架空管理'): dict(channel='EMAIL_OK', evidence='窓口', window_text='お問い合わせフォーム', flags='')})
        self.assertEqual(channels.sales_route_gate(rec2)[0], 'fail')

    def test_fold(self):
        self.assertEqual(fold('営　業 お​断り'), '営業お断り')
        self.assertEqual(fold('セールス'), fold('ｾｰﾙｽ'))


class DataDirTests(unittest.TestCase):
    def test_data_dir_inside_the_repository_is_refused(self):
        import os
        from lead_engine import common
        repo = common._repo_root()
        if not repo:
            self.skipTest('not run from a git checkout')
        with self.assertRaises(common.ConfigError):
            common.data_dir({'LEAD_DATA_DIR': os.path.join(repo, 'leaddata')})
        self.assertFalse(os.path.exists(os.path.join(repo, 'leaddata')))


if __name__ == '__main__':
    unittest.main()
