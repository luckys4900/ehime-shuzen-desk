"""Sales-route gate (fetchable != contactable), refresh of known items, proposal fingerprints / LP routing, push and capability pull. All data is fake."""
import json
import os
import threading
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from lead_engine import channels, nightly, pipeline, propose, push
from lead_engine.capability import Capability
from lead_engine.cli import main as cli_main
from lead_engine.common import item_id
from lead_engine.gates import FAIL, PASS, PENDING, evaluate
from lead_engine.templates import Templates, lp_url, segment_of
from tests.helpers import DataDirTest, mk_item, no_proxy_opener

TOKEN = 'T' * 40


def gate_of(item_extra=None, window='', channel='', evidence='', flags=''):
    """sales_route gate result for a record built the way the pipeline builds it."""
    rec = channels.record_for(dict(org='架空管理', contact_channel=channel, channel_evidence=evidence, contact_window_text=window, contact_flags=flags, **(item_extra or {})), {})
    return channels.sales_route_gate(rec)[0]


class SalesRouteTests(DataDirTest):
    def test_unknown_is_pending_never_pass(self):
        self.assertEqual(gate_of(), 'pending')
        self.assertEqual(gate_of(channel='EMAIL_OK'), 'pending')                    # channel without evidence
        self.assertEqual(gate_of(evidence='お問い合わせはこちら'), 'pending')          # evidence without channel
        self.assertEqual(gate_of(channel='CARRIER_PIGEON', evidence='x'), 'pending')   # invalid value

    def test_explicit_record_with_evidence_passes(self):
        for ch in ('EMAIL_OK', 'FORM_OK', 'PHONE_FIRST'):
            self.assertEqual(gate_of(channel=ch, evidence='法人向けのお問い合わせ窓口：https://x.invalid/contact'), 'pass')
        self.assertEqual(gate_of(channel='メール', evidence='法人窓口'), 'pass')          # Japanese alias

    def test_recruitment_only_windows_are_blocked(self):
        for w in ['採用に関するお問い合わせ', '求人・エントリーはこちら', 'Recruit entry', 'エントリーフォーム']:
            self.assertEqual(gate_of(window=w, channel='FORM_OK', evidence='窓口'), 'fail', w)

    def test_resident_tenant_owner_only_windows_are_blocked(self):
        for w in ['入居者様専用お問い合わせ', '入居中の方はこちら', 'ご入居者のお問い合わせ', 'オーナー様専用窓口',
                  '当社管理物件にお住まいの方に限ります']:                               # the real-world wording
            self.assertEqual(gate_of(window=w, channel='FORM_OK', evidence='窓口'), 'fail', w)

    def test_sales_refusal_windows_are_blocked(self):
        for w in ['営業お断り', 'セールスお断りです', '営業目的のお問い合わせはご遠慮ください', '営業を目的としたお問い合わせはご遠慮下さい']:   # last one is real-world
            self.assertEqual(gate_of(window=w, channel='FORM_OK', evidence='窓口'), 'fail', w)
        self.assertEqual(gate_of(channel='EMAIL_OK', evidence='営業を目的としたお問い合わせはご遠慮下さい'), 'fail')   # the evidence quote itself says no

    def test_explicit_flags_block(self):
        for f in ('recruit_only', '採用専用', 'resident_only', '入居者専用', 'sales_refused', '営業お断り'):
            self.assertEqual(gate_of(flags=f, channel='FORM_OK', evidence='窓口'), 'fail', f)
        self.assertEqual(gate_of(flags='unknown_flag', channel='FORM_OK', evidence='窓口'), 'pass')

    def test_ordinary_text_is_not_a_false_positive(self):
        self.assertEqual(gate_of(window='法人のお客様のお問い合わせフォーム。修繕のご相談を承ります', channel='FORM_OK', evidence='法人のお客様のお問い合わせ'), 'pass')

    def test_fetchable_official_source_does_not_imply_a_sales_route(self):
        # official source + route words => the old 'route' gate passes, but there is NO channel record => the item is 確認待ち, never pass
        self.registry([self.reg_row('SRC-T1', 'http://127.0.0.1:1/x')])
        it = mk_item('松山市 原状回復工事 見積合わせ', '松山市 原状回復工事 見積合わせ 建設業許可 お問い合わせ', deadline='2026-12-25', area='松山市', area_source='text')
        self.write_candidates([it])
        with open(os.path.join(self.dd, 'capability.json'), 'w', encoding='utf-8') as fh:
            json.dump({'qualifications_held': ['建設業許可']}, fh, ensure_ascii=False)
        pipeline.run(self.dd, env=self.env, use_llm=False)
        q = self.queue()[0]
        self.assertEqual(q['gate_status'], '確認待ち')
        self.assertIn('sales_route:確認待ち', q['gate_reasons'])
        self.assertNotIn('route:確認待ち', q['gate_reasons'].replace('sales_route:確認待ち', ''))
        self.assertEqual(q['sales_channel'], '')

    def test_master_channel_record_and_blocking_window_flow_into_the_queue(self):
        self.registry([self.reg_row('SRC-T1', 'http://127.0.0.1:1/x')])
        self.write_csv('companies-master.csv', ['法人名', '営業チャネル', 'チャネル根拠', '窓口の文面'], [
            dict(法人名='架空管理株式会社', 営業チャネル='FORM_OK', チャネル根拠='法人のお問い合わせフォーム', 窓口の文面='法人向け'),
            dict(法人名='架空入居株式会社', 営業チャネル='FORM_OK', チャネル根拠='お問い合わせ', 窓口の文面='当社管理物件にお住まいの方に限ります')])
        for org in ('架空管理株式会社', '架空入居株式会社'):
            self.write_candidates([mk_item('賃貸管理 修繕 ' + org, '賃貸管理 修繕 松山市 お問い合わせ', org=org, kind='company', source_id='SRC-T1', area='松山市', area_source='text')])
        pipeline.run(self.dd, env=self.env, use_llm=False)
        got = {q['org']: q for q in self.queue()}
        self.assertNotIn('sales_route', got['架空管理株式会社']['gate_reasons'])
        self.assertEqual(got['架空管理株式会社']['sales_channel'], 'FORM_OK')
        self.assertEqual(got['架空入居株式会社']['gate_status'], 'fail')
        self.assertIn('sales_route:fail', got['架空入居株式会社']['gate_reasons'])
        self.assertIn('入居者・オーナー専用', got['架空入居株式会社']['gate_reasons'])

    def test_findings_columns_carry_the_channel(self):
        from lead_engine import findings
        self.write_csv('live-findings.csv', ['取得日', '掲載日', '募集期限', '発注元', '所在地', '工種', '募集条件', '応募資格', '情報源URL', '原文引用', 'ルート', '状態', '営業チャネル', 'チャネル根拠', '窓口の文面'],
                       [dict(取得日='2026-12-13', 掲載日='2026-12-01', 募集期限='2027-01-10', 発注元='架空施設課', 所在地='松山市', 工種='松山市 壁面修繕工事', 募集条件='一般競争入札', 応募資格='', 情報源URL='http://127.0.0.1:1/f/1',
                             原文引用='壁面修繕工事の入札を公告します', ルート='E', 状態='募集中', 営業チャネル='PHONE_FIRST', チャネル根拠='担当課へ電話でお問い合わせください', 窓口の文面='')])
        findings.ingest(self.dd, env=self.env)
        with open(os.path.join(self.dd, 'candidates.jsonl'), encoding='utf-8') as fh:
            it = [json.loads(l) for l in fh][0]
        self.assertEqual((it['contact_channel'], it['channel_evidence']), ('PHONE_FIRST', '担当課へ電話でお問い合わせください'))


class RefreshTests(DataDirTest):
    def setUp(self):
        super().setUp()
        self.registry([self.reg_row('SRC-T1', 'http://127.0.0.1:1/x')])
        self.item = mk_item('松山市 原状回復工事 見積合わせ', '松山市 原状回復工事 見積合わせ お問い合わせ', deadline='2026-12-25', area='松山市', area_source='text',
                            contact_channel='FORM_OK', channel_evidence='法人のお問い合わせフォーム')

    def test_item_id_ignores_the_deadline(self):
        self.assertEqual(item_id('http://a.invalid/x', 'T', '2026-12-25'), item_id('http://a.invalid/x', 'T', '2027-01-31'))

    def test_changed_deadline_is_a_refresh_of_the_same_item(self):
        self.write_candidates([self.item])
        r1 = pipeline.run(self.dd, env=self.env, use_llm=False)
        self.assertEqual((r1['queued'], r1['refreshed']), (1, 0))
        r2 = pipeline.run(self.dd, env=self.env, use_llm=False)
        self.assertEqual((r2['queued'], r2['refreshed'], r2['already']), (0, 0, 1))             # same page again = nothing
        self.write_candidates([dict(self.item, deadline='2027-01-31', fetched_at='2026-12-14T09:00:00+09:00')])
        r3 = pipeline.run(self.dd, env=self.env, use_llm=False)
        self.assertEqual((r3['queued'], r3['refreshed']), (0, 1))
        rows = [q for q in self.queue() if q['item_id'] == self.item['item_id']]
        self.assertEqual([q['deadline'] for q in rows], ['2026-12-25', '2027-01-31'])             # appended; the latest row wins downstream
        self.assertEqual(len(propose.export_rows(self.dd, self.env)), 1)
        self.assertEqual(propose.export_rows(self.dd, self.env)[0]['deadline'], '2027-01-31')

    def test_gate_change_from_outside_the_page_is_a_refresh(self):
        self.write_candidates([self.item])
        pipeline.run(self.dd, env=self.env, use_llm=False)
        self.write_csv('companies-master.csv', ['法人名', '窓口の文面'], [dict(法人名=self.item['org'] or '', 窓口の文面='営業お断り')])
        self.item_org = self.item['org']
        # the item has no org: use the item-level window text instead (same effect)
        self.write_candidates([dict(self.item, contact_window_text='営業を目的としたお問い合わせはご遠慮下さい')])
        r = pipeline.run(self.dd, env=self.env, use_llm=False)
        self.assertEqual(r['refreshed'], 1)
        last = [q for q in self.queue() if q['item_id'] == self.item['item_id']][-1]
        self.assertEqual(last['gate_status'], 'fail')

    def test_item_that_became_expired_is_re_emitted_as_closed(self):
        self.write_candidates([self.item])
        pipeline.run(self.dd, env=self.env, use_llm=False)
        self.write_candidates([dict(self.item, deadline='2026-12-01')])
        r = pipeline.run(self.dd, env=self.env, use_llm=False)
        self.assertEqual(r['refreshed'], 1)
        last = [q for q in self.queue() if q['item_id'] == self.item['item_id']][-1]
        self.assertEqual(last['gate_status'], 'fail')
        self.assertIn('closed:fail', last['gate_reasons'])


class FingerprintLpTests(DataDirTest):
    def row(self, **kw):
        base = dict(item_id='L-fp0001', priority='S1', demand_level='3', gate_status='pass', gate_reasons='', route='E', title='松山市 原状回復工事 見積合わせ', org='架空市',
                    area='松山市', trades='一般的な建物修繕', deadline='2026-12-25', posted_date='2026-12-01', source_url='http://127.0.0.1:1/n/1', fetched_at='2026-12-13T09:00:00+09:00',
                    raw_quote='原状回復工事の見積合わせを公告します', llm_status='disabled', why_now='締切 2026-12-25', next_action='', notes='', company_fit='適合', urgency='通常',
                    category='open_case', finding_status='募集中', sales_channel='FORM_OK', channel_evidence='法人フォーム', segment='具体的な修繕案件の発注元')
        base.update(kw)
        return base

    def write_queue(self, *rows):
        self.write_csv('queue-20261213.csv', pipeline.QUEUE_FIELDS, rows)

    def env_lp(self):
        return dict(self.env, LP_BASE_URL='https://lp.production.invalid')

    def md(self):
        with open(os.path.join(self.dd, 'proposals', 'L-fp0001.md'), encoding='utf-8') as fh:
            return fh.read()

    def test_regenerates_when_any_input_changes_and_keeps_prev(self):
        env = self.env_lp()
        self.write_queue(self.row())
        self.assertEqual(propose.run(self.dd, env)['generated'], 1)
        fp1 = propose.stored_fingerprint(os.path.join(self.dd, 'proposals', 'L-fp0001.md'))
        self.assertRegex(fp1, r'^[0-9a-f]{16}$')
        self.assertIn('入力フィンガープリント：' + fp1, self.md())
        r = propose.run(self.dd, env)
        self.assertEqual((r['generated'], r['skipped'], r['regenerated']), (0, 1, 0))
        old = self.md()
        changes = [dict(raw_quote='原状回復工事の見積合わせを再公告します'), dict(source_url='http://127.0.0.1:1/n/2'), dict(gate_reasons='area:確認待ち(x)'), dict(sales_channel='EMAIL_OK'), dict(deadline='2027-01-31')]
        for i, ch in enumerate(changes):
            self.write_queue(self.row(**ch))
            r = propose.run(self.dd, env)
            self.assertEqual((r['generated'], r['regenerated']), (1, 1), ch)
            self.assertTrue(os.path.exists(os.path.join(self.dd, 'proposals', 'L-fp0001.md.prev')))
            self.assertNotEqual(propose.stored_fingerprint(os.path.join(self.dd, 'proposals', 'L-fp0001.md')), fp1)
            self.write_queue(self.row())
            propose.run(self.dd, env)                                     # back to the original inputs
        with open(os.path.join(self.dd, 'proposals', 'L-fp0001.md.prev'), encoding='utf-8') as fh:
            self.assertIn('入力フィンガープリント：', fh.read())
        self.assertTrue(old)

    def test_lp_url_templates_version_and_capability_are_inputs(self):
        self.write_queue(self.row())
        propose.run(self.dd, self.env_lp())
        for what in ('lp', 'templates', 'capability'):
            if what == 'lp':
                env = dict(self.env, LP_BASE_URL='https://lp2.production.invalid')
            elif what == 'templates':
                env = self.env_lp()
                with open(os.path.join(self.dd, 'templates.json'), 'w', encoding='utf-8') as fh:
                    json.dump({'version': 'fake-1'}, fh)
            else:
                env = self.env_lp()
                with open(os.path.join(self.dd, 'capability.json'), 'w', encoding='utf-8') as fh:
                    json.dump({'trades': {'屋根': 'confirmed'}}, fh, ensure_ascii=False)
            r = propose.run(self.dd, env)
            self.assertEqual(r['regenerated'], 1, what)
            self.assertEqual(propose.run(self.dd, env)['regenerated'], 0, what)       # stable once regenerated
            propose.run(self.dd, self.env_lp()) if what == 'lp' else None

    def test_lp_routing_by_segment_default_and_template(self):
        t = Templates(None)
        want = {'賃貸管理会社': '/repair/kanri/', '施設管理会社': '/repair/kanri/', '買取再販会社': '/repair/kaitori/', '店舗運営会社': '/repair/shop/',
                '売買仲介会社': '/sale-support/', '具体的な修繕案件の発注元': '/repair/#form', '協力業者募集企業': ''}
        for seg, path in want.items():
            self.assertEqual(t.lp_path(seg), path, seg)
        self.assertEqual(segment_of(dict(category='facility_firm', org='架空ビル管理株式会社')), '施設管理会社')
        self.assertEqual(segment_of(dict(category='facility_firm', org='架空買取再販株式会社')), '買取再販会社')
        self.assertEqual(segment_of(dict(category='facility_firm', org='架空店舗運営株式会社')), '店舗運営会社')
        self.assertEqual(segment_of(dict(category='facility_firm', org='架空不動産 売買仲介')), '売買仲介会社')
        self.assertEqual(segment_of(dict(category='open_case', org='架空市')), '具体的な修繕案件の発注元')
        self.assertEqual(segment_of(dict(category='partner_recruitment', org='架空工務店')), '協力業者募集企業')
        self.assertEqual(segment_of(dict(category='other', org='架空株式会社')), '')
        # the template's mapping wins when present (a FAKE fixture here; the real one stays outside the repository)
        with open(os.path.join(self.dd, 'templates.json'), 'w', encoding='utf-8') as fh:
            json.dump({'version': 'fake-2', 'lp_routes': {'賃貸管理会社 / 施設管理会社': '/repair/kanri-v2/'}, 'segment_meta': {'店舗運営会社': {'lp_path': '/repair/shop-v2/'}, '買取再販会社': {'lp_path': None}}}, fh, ensure_ascii=False)
        t2 = Templates(self.dd)
        self.assertEqual((t2.version, t2.lp_path('施設管理会社'), t2.lp_path('店舗運営会社'), t2.lp_path('買取再販会社'), t2.lp_path('売買仲介会社')), ('fake-2', '/repair/kanri-v2/', '/repair/shop-v2/', '', '/sale-support/'))

    def test_utm_parameters_and_ref_placeholder(self):
        u = lp_url('https://lp.production.invalid', '/repair/kanri/', 'form')
        self.assertEqual(u, 'https://lp.production.invalid/repair/kanri/?utm_source=sales&utm_medium=form&utm_campaign=2027q1&ref={法人ID}')
        self.assertEqual(lp_url('https://lp.production.invalid/', '/repair/#form', 'email'), 'https://lp.production.invalid/repair/?utm_source=sales&utm_medium=email&utm_campaign=2027q1&ref={法人ID}#form')
        self.assertEqual(lp_url('https://lp.production.invalid', '', 'email'), '')

    def test_proposal_and_csv_carry_the_lp_token_and_path(self):
        self.write_queue(self.row(category='facility_firm', segment='施設管理会社', org='架空ビル管理'))
        propose.run(self.dd, self.env_lp())
        self.assertIn('/repair/kanri/?utm_source=sales&utm_medium=email&utm_campaign=2027q1&ref={法人ID}', self.md())
        out = self.read_csv('proposals-20261213.csv')[0]
        self.assertIn('詳細：{LP_URL}', out['営業文面'])
        self.assertEqual(out['lp_path'], '/repair/kanri/')
        ex = propose.export_rows(self.dd, self.env)[0]
        self.assertEqual((ex['lp_path'], ex['hypothesis'] != ''), ('/repair/kanri/', True))

    def test_unknown_segment_or_missing_base_gives_a_visible_placeholder_not_a_link(self):
        row = self.row(segment='', category='other')
        self.assertIn('LPが決まりません', propose.lp_link(row, self.env_lp()))
        self.assertIn('LPのURL未設定', propose.lp_link(self.row(), self.env))


class GasStub:
    """Stub of the GAS web app: records POSTs, answers like lead_import / capability_export."""
    def __init__(self, token=TOKEN, capability=None, fail_http=False, extra=None):
        self.posts, self.token, self.capability, self.fail_http, self.extra = [], token, capability, fail_http, extra or {}
        outer = self

        class H(BaseHTTPRequestHandler):
            def do_POST(self):
                n = int(self.headers.get('Content-Length', 0))
                body = json.loads(self.rfile.read(n))
                outer.posts.append(body)
                if outer.fail_http:
                    self.send_response(500)
                    self.end_headers()
                    return
                if body.get('token') != outer.token:
                    res = {'ok': False, 'error': 'unauthorized'}
                elif body.get('action') == 'capability_export':
                    res = {'ok': True, 'capability': outer.capability}
                else:
                    rows = [l for l in (body.get('csv') or '').splitlines()[1:] if l]
                    res = {'ok': True, 'added': len(rows), 'updated': 0, 'duplicates': 0, 'invalidated': 0, 'rejected': 0, 'refused_test': 0, 'run': 'recorded'}
                    res.update(outer.extra)
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(json.dumps(res).encode())

            def log_message(self, *a):
                pass
        self.httpd = ThreadingHTTPServer(('127.0.0.1', 0), H)
        self.url = f'http://127.0.0.1:{self.httpd.server_address[1]}/exec'
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


class PushTests(DataDirTest):
    def stub(self, **kw):
        s = GasStub(**kw)
        self.servers.append(s)
        return s

    def penv(self, s, token=TOKEN):
        return dict(self.env, GAS_WEBAPP_URL=s.url, LEAD_IMPORT_TOKEN=token)

    def queue_rows(self, n=2):
        rows = []
        for i in range(n):
            r = {k: '' for k in pipeline.QUEUE_FIELDS}
            r.update(item_id=f'L-push{i:04d}', priority='S1', demand_level='3', gate_status='pass', title=f'件名{i}', org='架空市', source_url=f'http://127.0.0.1:1/p/{i}', raw_quote='原文', category='open_case', segment='具体的な修繕案件の発注元')
            rows.append(r)
        self.write_csv('queue-20261213.csv', pipeline.QUEUE_FIELDS, rows)

    def ok_state(self, queued=2):
        return dict(run_id='N0000001', started='2026-12-13T02:30:00+09:00', finished='2026-12-13T02:40:00+09:00',
                    steps={'discover': dict(status='ok', detail='', count=queued), 'pipeline': dict(status='ok', detail='', count=queued), 'propose': dict(status='ok', detail='', count=0)})

    def test_run_status_distinguishes_failure_from_zero(self):
        ok0 = push.run_status(self.ok_state(0))
        self.assertEqual((ok0['status'], ok0['steps']['pipeline']['status'], ok0['steps']['discover']['status']), ('ok', 'zero', 'zero'))
        bad = self.ok_state(0)
        bad['steps']['discover'] = dict(status='source_error', detail='HTTP 500', count=0)
        r = push.run_status(bad)
        self.assertEqual((r['status'], r['steps']['discover']['status'], r['failed_steps']), ('partial', 'error', ['discover']))   # the pipeline ran: partial (一部失敗), not failed
        skipped = self.ok_state(0)
        skipped['steps']['pipeline'] = dict(status='skipped', detail='no upstream step succeeded')
        self.assertEqual(push.run_status(skipped)['status'], 'failed')                  # nothing ran is not "0件"

    def test_push_sends_rows_with_run_status_and_is_incremental(self):
        s = self.stub()
        self.queue_rows(2)
        r = push.push(self.dd, self.ok_state(2), self.penv(s), opener=no_proxy_opener())
        self.assertEqual((r['status'], r['sent']), ('ok', 2))
        p = s.posts[0]
        self.assertEqual((p['action'], p['token'], p['run']['run_id'], p['run']['status']), ('lead_import', TOKEN, 'N0000001', 'ok'))
        self.assertIn('L-push0000', p['csv'])
        self.assertIn('lp_path', p['csv'].splitlines()[0])
        r2 = push.push(self.dd, self.ok_state(2), self.penv(s), opener=no_proxy_opener())          # same rows again: nothing re-sent
        self.assertEqual(r2['sent'], 0)
        self.assertEqual(s.posts[1]['csv'], '')
        self.assertEqual(s.posts[1]['run']['status'], 'ok')                                         # still a successful run: 0件, not 失敗

    def test_partial_run_pushes_rows_of_the_sources_that_worked(self):
        s = self.stub()
        self.queue_rows(2)
        part = self.ok_state(2)
        part['steps']['discover']['status'] = 'source_error'          # one source failed, the pipeline still ran
        r = push.push(self.dd, part, self.penv(s), opener=no_proxy_opener())
        self.assertEqual((r['status'], r['sent']), ('ok', 2))
        self.assertEqual((s.posts[0]['run']['status'], s.posts[0]['run']['failed_steps']), ('partial', ['discover']))
        self.assertIn('L-push0000', s.posts[0]['csv'])

    def test_rows_the_sheet_rejected_are_not_marked_delivered(self):
        s = self.stub(extra=dict(rejected=1))
        self.queue_rows(2)
        push.push(self.dd, self.ok_state(2), self.penv(s), opener=no_proxy_opener())
        self.assertEqual(push.push(self.dd, self.ok_state(2), self.penv(self.stub()), opener=no_proxy_opener())['sent'], 2)

    def test_failed_run_pushes_no_rows(self):
        s = self.stub()
        self.queue_rows(2)
        bad = self.ok_state(2)
        bad['steps']['discover']['status'] = 'source_error'
        bad['steps']['pipeline'] = dict(status='skipped', detail='no upstream step succeeded')
        r = push.push(self.dd, bad, self.penv(s), opener=no_proxy_opener())
        self.assertEqual(r['status'], 'ok')
        self.assertEqual((s.posts[0]['csv'], s.posts[0]['run']['status']), ('', 'failed'))
        self.assertEqual(r['sent'], 0)
        self.assertEqual(push.push(self.dd, self.ok_state(2), self.penv(s), opener=no_proxy_opener())['sent'], 2)   # rows still pending for the next good run

    def test_not_configured_weak_token_and_insecure_url(self):
        s = self.stub()
        self.queue_rows(1)
        self.assertEqual(push.push(self.dd, self.ok_state(1), self.env)['status'], 'skipped')
        self.assertEqual(push.push(self.dd, self.ok_state(1), self.penv(s, token='short'))['status'], 'skipped')
        self.assertEqual(push.push(self.dd, self.ok_state(1), dict(self.env, GAS_WEBAPP_URL='http://example.invalid/exec', LEAD_IMPORT_TOKEN=TOKEN))['status'], 'skipped')
        self.assertEqual(s.posts, [])

    def test_token_comes_from_env_only_and_wrong_token_or_http_error_is_a_failure(self):
        s = self.stub()
        self.queue_rows(1)
        r = push.push(self.dd, self.ok_state(1), self.penv(s, token='W' * 40), opener=no_proxy_opener())
        self.assertEqual(r['status'], 'source_error')
        self.assertIn('unauthorized', r['detail'])
        self.assertNotIn('W' * 40, json.dumps(r))
        self.assertFalse(os.path.exists(os.path.join(self.dd, 'state', 'push-state.json')))          # nothing marked as sent
        down = self.stub(fail_http=True)
        r = push.push(self.dd, self.ok_state(1), self.penv(down), opener=no_proxy_opener())
        self.assertEqual(r['status'], 'source_error')
        self.assertNotIn(TOKEN, json.dumps(r))

    def test_pull_capability_writes_capability_json_and_gates_use_it(self):
        cap = {'trades': {'一般的な建物修繕': 'confirmed', '屋根': 'voice', '塗装': 'unconfirmed'}, 'core_areas': ['松山市'], 'case_areas': [], 'qualifications_held': [], 'unstated_qualifications_ok': False}
        s = self.stub(capability=cap)
        r = push.pull_capability(self.dd, self.penv(s), no_proxy_opener())
        self.assertEqual((r['status'], r['changed']), ('ok', True))
        self.assertEqual(s.posts[0]['action'], 'capability_export')
        c = Capability(self.dd)
        self.assertEqual((c.match_area('松山市')[0], c.match_area('今治市')[0], c.trade_state('屋根')), ('pass', 'pending', 'voice'))
        self.assertEqual(push.pull_capability(self.dd, self.penv(s), no_proxy_opener())['changed'], False)
        s.capability = dict(cap, trades={'一般的な建物修繕': 'unavailable'})
        push.pull_capability(self.dd, self.penv(s), no_proxy_opener())
        self.assertTrue(os.path.exists(os.path.join(self.dd, 'capability.json.prev')))
        self.assertEqual(Capability(self.dd).match_trades(['一般的な建物修繕'])[0], 'pending')
        s.capability = {'oops': 1}
        self.assertEqual(push.pull_capability(self.dd, self.penv(s), no_proxy_opener())['status'], 'source_error')

    def test_nightly_pushes_last_and_cli_commands_exist(self):
        s = self.stub(capability={'trades': {'一般的な建物修繕': 'confirmed'}, 'core_areas': ['松山市']})
        page = self.serve({'/robots.txt': (200, 'text/plain', 'User-agent: *\nAllow: /\n'), '/seed.html': (200, 'text/html', '<html><body><ul><li>株式会社テスト管理 協力業者募集 内装・クロス 松山市 応募はお問い合わせフォームから</li></ul></body></html>')})
        self.registry([self.reg_row('SRC-S1', page.base + '/seed.html')])
        self.write_csv('discovery-seeds.csv', ['seed_url', 'source_id'], [{'seed_url': page.base + '/seed.html', 'source_id': 'SRC-S1'}])
        st = nightly.run(self.dd, env=self.penv(s), fetcher=self.fetcher(), client=None, opener=no_proxy_opener())
        self.assertEqual(st['steps']['push']['status'], 'ok')
        self.assertEqual([p['action'] for p in s.posts], ['capability_export', 'lead_import'])      # capability first, push last
        self.assertEqual(s.posts[1]['run']['status'], 'ok')
        self.assertEqual(list(st['steps'])[-1], 'push')
        self.assertEqual(cli_main(['push'], env=dict(self.penv(s), LEAD_DATA_DIR=self.dd)), 0)
        self.assertEqual(cli_main(['pull-capability'], env=dict(self.env)), 0)                     # not configured: skipped, not an error
