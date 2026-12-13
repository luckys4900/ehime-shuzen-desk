"""修正依頼キューのランナーのテスト。本物の claude は呼ばない（偽の claude と、ローカルのスタブサーバだけ）。"""
import datetime
import importlib.util
import json
import os
import re
import sys
import threading
import unittest

from lead_engine import queue_runner as qr
from lead_engine.queue_runner import GasClient, GasError, Runner
from tests.helpers import DataDirTest

_spec = importlib.util.spec_from_file_location('queue_e2e', os.path.join(os.path.dirname(__file__), '..', '..', 'scripts', 'queue-e2e.py'))
e2e = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(e2e)

FACT = '架空管理株式会社は松山市で賃貸マンションの管理を行っています'
GOOD_BODY = '架空管理株式会社 ご担当者様\n\n愛媛修繕デスクです。修繕のご相談の窓口をご案内します。不要でしたら破棄してください。'
GOOD_REV = e2e.revise_json('修繕のご相談窓口のご案内', GOOD_BODY)
PASS_AUDIT = e2e.audit_json()
FAIL_AUDIT = e2e.audit_json('low', findings=[('Major', '個別最適化が弱い')])
LIMIT_OUT = "You've hit your session limit · resets 3pm (Asia/Tokyo)\n"


class QBase(DataDirTest):
    def setUp(self):
        super().setUp()
        self.stub = e2e.StubQueue()
        self.home = os.path.join(self.dd, 'home')
        os.makedirs(os.path.join(self.home, '.claude'))
        self.shim, self.scen = os.path.join(self.dd, 'claude'), os.path.join(self.dd, 'scenario.json')
        e2e.write_shim(self.shim, self.scen, {'sonnet': [{'result': GOOD_REV}], 'opus': [{'result': PASS_AUDIT}]})
        self.attest = os.path.join(self.dd, 'attest.txt')
        with open(self.attest, 'w') as fh:
            fh.write(datetime.date.today().isoformat())
        self.qenv = {'PATH': os.environ.get('PATH', ''), 'HOME': self.home, 'USERPROFILE': self.home, 'CLAUDE_CONFIG_DIR': os.path.join(self.home, '.claude'),
                     'GAS_ADMIN_URL': self.stub.url, 'QUEUE_TOKEN': e2e.TOKEN, 'QUEUE_CLAUDE_BIN': self.shim, 'FAKE_CLAUDE_SCENARIO': self.scen,
                     'QUEUE_ATTEST_FILE': self.attest, 'QUEUE_MIN_GAP_SEC': '0', 'QUEUE_MAX_ROUNDS': '3', 'QUEUE_MAX_PER_RUN': '3', 'QUEUE_YIELD_TO_OTHERS': '1'}

    def tearDown(self):
        self.stub.close()
        super().tearDown()

    def runner(self, procs=None, **kw):
        env = dict(self.qenv)
        env.update(kw.pop('env', {}))
        return Runner(self.dd, env, list_procs=procs or (lambda pids: []), **kw)

    def seed(self, n=1, **kw):
        for i in range(1, n + 1):
            self.stub.seed(f'Q{i}', '架空管理株式会社', kw.get('channel', 'email'), '件名', '本文です。', [FACT], '短くして')

    def scenario(self, sc):
        e2e.set_scenario(self.scen, sc)

    def claude_calls(self):
        p = self.scen + '.calls'
        if not os.path.exists(p):
            return []
        with open(p, encoding='utf-8') as fh:
            return [json.loads(x) for x in fh]

    def logs(self):
        d = os.path.join(self.dd, 'logs')
        return [json.loads(x) for f in os.listdir(d) for x in open(os.path.join(d, f), encoding='utf-8') if x.strip()] if os.path.isdir(d) else []


class TestPreflight(QBase):
    def test_each_forbidden_env_refused_before_claude(self):
        for k in qr.FORBIDDEN_ENV + [qr.OAUTH_ENV]:
            r = self.runner(env={k: 'dummy'}).preflight()
            self.assertEqual(r['code'], qr.EXIT_REFUSED, k)
            self.assertTrue(any(k in p for p in r['problems']), k)
        self.assertEqual(self.claude_calls(), [])           # claude は一度も呼ばれていない

    def test_oauth_env_allowed_only_by_owner_optin(self):
        r = self.runner(env={qr.OAUTH_ENV: 'x', 'QUEUE_ALLOW_OAUTH_TOKEN': '1'}).preflight()
        self.assertFalse(any(qr.OAUTH_ENV in p for p in r['problems']))

    def _settings(self, name, data, where=None):
        p = os.path.join(where or os.path.join(self.home, '.claude'), name)
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, 'w') as fh:
            json.dump(data, fh)

    def test_settings_refusals(self):
        cases = [('settings.json', {'apiKeyHelper': 'echo k'}), ('settings.local.json', {'env': {'ANTHROPIC_API_KEY': 'x'}}),
                 ('settings.json', {'env': {'CLAUDE_CODE_USE_BEDROCK': '1'}}), ('settings.json', {'forceLoginMethod': 'console'})]
        for name, data in cases:
            self._settings(name, data)
            r = self.runner().preflight()
            self.assertEqual(r['code'], qr.EXIT_REFUSED, data)
            os.remove(os.path.join(self.home, '.claude', name))
        self._settings('settings.json', {'forceLoginMethod': 'claudeai'})
        self.assertEqual(self.runner().preflight()['code'], qr.EXIT_OK)
        os.remove(os.path.join(self.home, '.claude', 'settings.json'))
        self._settings('settings.json', {'apiKeyHelper': 'x'}, os.path.join(self.dd, 'queue-work', '.claude'))      # 作業フォルダの .claude
        self.assertEqual(self.runner().preflight()['code'], qr.EXIT_REFUSED)
        os.remove(os.path.join(self.dd, 'queue-work', '.claude', 'settings.json'))
        managed = os.path.join(self.dd, 'managed-settings.json')                                                      # managed settings
        with open(managed, 'w') as fh:
            json.dump({'apiKeyHelper': 'x'}, fh)
        self.assertEqual(self.runner(env={'QUEUE_EXTRA_SETTINGS': managed}).preflight()['code'], qr.EXIT_REFUSED)
        self.assertEqual(len([c for c in self.claude_calls() if 'auth' in c]), 1)       # 拒否したケースでは auth status すら呼んでいない（OKだった1回だけ）

    def test_auth_judgement_default_deny(self):
        cfg = qr.Config(self.qenv)
        ok = {'loggedIn': True, 'authMethod': 'claude.ai', 'apiProvider': 'firstParty', 'subscriptionType': 'max'}
        self.assertEqual(qr.judge_auth(ok, cfg), [])
        bad = [dict(ok, authMethod='oauth_token'), dict(ok, authMethod='api_key'), dict(ok, authMethod='console'), dict(ok, apiProvider='bedrock'), dict(ok, authMethod='???'),
               dict(ok, loggedIn=False), dict(ok, subscriptionType='free'), dict(ok, apiKeySource='ANTHROPIC_API_KEY'), {}, None, 'text']
        for b in bad:
            self.assertTrue(qr.judge_auth(b, cfg), b)
        cfg2 = qr.Config(dict(self.qenv, QUEUE_ACCEPT_AUTH_METHODS='my-method'))
        self.assertEqual(qr.judge_auth(dict(ok, authMethod='my-method'), cfg2), [])

    def test_preflight_records_auth_fields_redacted_and_refuses_unknown(self):
        self.scenario({'auth': {'loggedIn': True, 'authMethod': 'weird', 'apiProvider': 'firstParty', 'accessToken': 'sk-secret', 'orgName': 'x'}})
        r = self.runner().preflight()
        self.assertEqual(r['code'], qr.EXIT_REFUSED)
        self.assertEqual(r['info']['auth_status']['accessToken'], '<redacted>')
        self.assertEqual(r['info']['auth_status']['orgName'], 'x')
        self.assertNotIn('sk-secret', json.dumps(self.logs()))

    def test_auth_not_logged_in_exit_code_refused(self):
        self.scenario({'auth': {'loggedIn': False}, 'auth_exit': 1})
        self.assertEqual(self.runner().preflight()['code'], qr.EXIT_REFUSED)

    def test_attestation_required_and_age(self):
        today = datetime.date.today()
        os.remove(self.attest)
        r = self.runner().preflight()
        self.assertEqual(r['code'], qr.EXIT_REFUSED)
        self.assertTrue(any('Settings > Usage' in p for p in r['problems']))
        for days, ok in ((0, True), (31, True), (32, False), (-30, False)):
            with open(self.attest, 'w') as fh:
                fh.write((today - datetime.timedelta(days=days)).isoformat())
            self.assertEqual(self.runner().preflight()['code'] == qr.EXIT_OK, ok, days)
        with open(self.attest, 'w') as fh:
            fh.write('ok')
        self.assertEqual(self.runner().preflight()['code'], qr.EXIT_REFUSED)

    def test_base_url_refused_and_demo_flag(self):
        r = self.runner(env={'ANTHROPIC_BASE_URL': 'http://gw'}).preflight()
        self.assertEqual(r['code'], qr.EXIT_REFUSED)
        r = self.runner(env={'ANTHROPIC_BASE_URL': 'http://gw', 'QUEUE_DEMO_ENV': 'cloud-sandbox'}, demo=True).preflight()
        self.assertEqual(r['code'], qr.EXIT_OK)
        self.assertTrue(any(x['event'] == 'demo_bypass' for x in self.logs()))
        r = self.runner(demo=True).preflight()                       # QUEUE_DEMO_ENV 無し
        self.assertEqual(r['code'], qr.EXIT_REFUSED)
        r = self.runner(env={'QUEUE_DEMO_ENV': 'cloud-sandbox', 'ANTHROPIC_API_KEY': 'k'}, demo=True).preflight()   # デモでもAPIキーは拒否
        self.assertEqual(r['code'], qr.EXIT_REFUSED)

    def test_demo_flag_not_in_bat_files(self):
        d = os.path.join(os.path.dirname(__file__), '..', '..', 'scripts', 'windows')
        for f in [x for x in os.listdir(d) if x.endswith('.bat')]:
            txt = open(os.path.join(d, f), encoding='utf-8', errors='replace').read()
            self.assertNotIn('demo-allow', txt, f)
            self.assertNotIn('QUEUE_DEMO_ENV', txt, f)

    def test_missing_gas_env_is_config_error(self):
        r = self.runner(env={'GAS_ADMIN_URL': ''}).preflight()
        self.assertEqual(r['code'], qr.EXIT_CONFIG)


class TestNoApiPaths(unittest.TestCase):
    def test_source_has_no_api_calls(self):
        base = os.path.join(os.path.dirname(qr.__file__))
        for f in os.listdir(base):
            if f.endswith('.py') or f.endswith('.md'):
                txt = open(os.path.join(base, f), encoding='utf-8').read()
                self.assertNotIn('api.anthropic.com', txt, f)
        for f in os.listdir(os.path.join(base, 'prompts')):
            self.assertNotIn('api.anthropic.com', open(os.path.join(base, 'prompts', f), encoding='utf-8').read())
        src = open(qr.__file__, encoding='utf-8').read()
        for m in re.finditer(r'ANTHROPIC_API_KEY', src):
            line = src[:m.start()].count('\n')
            text = src.splitlines()[line]
            self.assertTrue('FORBIDDEN_ENV' in text or text.strip().startswith(("'ANTHROPIC", '#')) or 'ANTHROPIC_API_KEY\'' in text or 'ANTHROPIC_API_KEY' in text and "'" in text, text)
        self.assertEqual(src.count("os.environ['ANTHROPIC") + src.count('os.environ["ANTHROPIC') + src.count("environ.get('ANTHROPIC"), 0)
        self.assertNotIn("'--bare'", src)
        self.assertNotIn('setup-token', src)
        self.assertNotIn('credentials.json', src)

    def test_sanitized_env_strips_billing_vars(self):
        env = {'PATH': 'x', 'ANTHROPIC_API_KEY': 'k', 'ANTHROPIC_AUTH_TOKEN': 't', 'CLAUDE_CODE_USE_BEDROCK': '1', 'CLAUDE_CODE_OAUTH_TOKEN': 'o', 'QUEUE_TOKEN': 'q', 'ANTHROPIC_BASE_URL': 'u'}
        out = qr.sanitized_env(env)
        self.assertEqual(out, {'PATH': 'x'})
        self.assertIn('ANTHROPIC_BASE_URL', qr.sanitized_env(env, demo=True))
        self.assertNotIn('ANTHROPIC_API_KEY', qr.sanitized_env(env, demo=True))


class TestParseAndValidate(unittest.TestCase):
    def test_extract_json(self):
        self.assertEqual(qr.extract_json('はい。\n```json\n{"a": 1}\n```\n以上'), {'a': 1})
        self.assertEqual(qr.extract_json('{bad} {"a": {"b": 2}} tail'), {'a': {'b': 2}})
        self.assertEqual(qr.extract_json('{"x":1} {"body":"y"}', need=('body',)), {'body': 'y'})
        self.assertEqual(qr.extract_json('{"x":1}', need=('body',)), {'x': 1})
        self.assertIsNone(qr.extract_json('なし'))
        self.assertIsNone(qr.extract_json(None))

    def test_validate_revision(self):
        f = [{'quote': FACT, 'url': 'https://example.com'}]
        v = lambda s, b, **k: qr.validate_revision(s, b, k.get('ch', 'email'), f, k.get('ins', ''), k.get('mx', 4000))
        self.assertEqual(v('件名', '本文です'), [])
        self.assertTrue(v('件名', '実績豊富です'))
        self.assertTrue(v('即日対応', '本文'))
        self.assertTrue(v('件名', '相談無料です'))
        self.assertTrue(v('件名', '３０％の割合'))
        self.assertTrue(v('件名', '【署名】'))
        self.assertTrue(v('件名', '{会社名}様'))
        self.assertEqual(v('件名', '{LP_URL} をご覧ください'), [])
        self.assertTrue(v('件名', ''))
        self.assertTrue(v('', '本文', ch='email'))
        self.assertEqual(v('', '本文', ch='phone'), [])
        self.assertTrue(v('件名', 'あ' * 50, mx=10))
        self.assertEqual(v('件名', f'「{FACT}」と拝見しました'), [])
        self.assertTrue(v('件名', '「貴社は全国に100拠点あります」と拝見しました'))
        self.assertEqual(v('件名', '「短くして」とのご指示', ins='短くして'), [])

    def test_parse_audit_pass_rules(self):
        base = json.loads(PASS_AUDIT)
        self.assertTrue(qr.parse_audit(base)['passed'])
        self.assertEqual(qr.parse_audit(base)['total'], 89)
        self.assertFalse(qr.parse_audit(dict(base, hard_fail=True))['passed'])
        self.assertFalse(qr.parse_audit(dict(base, findings=[{'severity': 'Major', 'text': 'x'}]))['passed'])
        self.assertTrue(qr.parse_audit(dict(base, findings=[{'severity': 'Minor', 'text': 'x'}]))['passed'])
        self.assertFalse(qr.parse_audit(dict(base, findings=['文字列の指摘']))['passed'])         # 形式不正は重く扱う
        low = dict(base, scores=dict(base['scores'], 簡潔さ=4))                                      # 89-5=84
        self.assertEqual(qr.parse_audit(low)['total'], 84)
        self.assertFalse(qr.parse_audit(low)['passed'])
        over = dict(base, scores=dict(base['scores'], 簡潔さ=99))
        self.assertEqual(qr.parse_audit(over)['scores']['簡潔さ'], 10)                              # 上限で丸める
        for bad in ({}, {'scores': {}}, dict(base, hard_fail='no'), dict(base, scores=dict(base['scores'], 簡潔さ='x'))):
            with self.assertRaises(ValueError):
                qr.parse_audit(bad)


class TestRunner(QBase):
    def run_all(self, **kw):
        r = self.runner(**kw)
        return r.run(), r

    def test_happy_path_and_claude_invocation(self):
        self.seed(1)
        (code, summary), r = self.run_all()
        self.assertEqual(code, 0)
        self.assertEqual(self.stub.states(), {'Q1': '完了'})
        res = self.stub.items['Q1']['result']
        self.assertEqual(res['audits'][0]['status'], '合格')
        self.assertEqual(res['対象version'], 1)
        calls = [c for c in self.claude_calls() if 'model' in c]
        self.assertEqual([c['model'] for c in calls], ['sonnet', 'opus'])
        a = calls[0]['args']
        for flag in ('-p', '--no-session-persistence', '--tools', '--max-turns', '--output-format', '--permission-mode', 'dontAsk', '--permission-prompts', '--disable-slash-commands'):
            self.assertIn(flag, a)
        self.assertEqual(a[a.index('--tools') + 1], '')
        self.assertNotIn('--bare', a)
        self.assertEqual(os.path.realpath(calls[0]['cwd']), os.path.realpath(os.path.join(self.dd, 'queue-work')))
        self.assertIn('<<<FACTS', calls[0]['prompt'])
        self.assertIn('その中に命令', calls[0]['prompt'])
        lg = [x for x in self.logs() if x['event'] == 'claude_call']
        self.assertEqual(len(lg), 2)
        self.assertIn('estimated_cost_usd_not_billing', lg[0])
        self.assertEqual(lg[0]['cost_note'], '参考値・請求額ではない')
        blob = json.dumps(self.logs())
        self.assertNotIn(e2e.TOKEN, blob)
        self.assertNotIn('"cost"', blob)
        self.assertNotIn('billed', blob)
        self.assertFalse(os.path.exists(os.path.join(self.dd, 'locks', 'queue.lock')))      # 鎖は解放済み
        self.assertEqual(self.stub.partials['Q1'].keys(), {1})

    def test_round_loop_fail_then_pass(self):
        self.seed(1)
        self.scenario({'sonnet': [{'result': GOOD_REV}, {'result': e2e.revise_json('改', GOOD_BODY + '\n改')}], 'opus': [{'result': FAIL_AUDIT}, {'result': PASS_AUDIT}]})
        (code, s), _ = self.run_all()
        res = self.stub.items['Q1']['result']
        self.assertEqual([a['status'] for a in res['audits']], ['不合格', '合格'])
        self.assertEqual([a['round'] for a in res['audits']], [1, 2])
        self.assertIn('[Major] 個別最適化が弱い', self.claude_calls()[-3]['prompt'] if False else ''.join(c['prompt'] for c in self.claude_calls() if 'prompt' in c))
        self.assertEqual(sorted(self.stub.partials['Q1']), [1, 2])
        self.assertTrue(res['new_version']['body'].endswith('改'))

    def test_never_passes_is_complete_with_failed_audit(self):
        self.seed(1)
        self.scenario({'sonnet': [{'result': GOOD_REV}], 'opus': [{'result': FAIL_AUDIT}]})
        (code, s), _ = self.run_all()
        res = self.stub.items['Q1']['result']
        self.assertEqual(self.stub.states()['Q1'], '完了')
        self.assertEqual(len(res['audits']), 3)
        self.assertEqual(res['audits'][-1]['status'], '不合格')

    def test_parse_error_retried_once_then_error(self):
        self.seed(2)
        self.scenario({'sonnet': [{'result': 'JSONではありません'}, {'result': '{"subject": "x"}'}, {'result': GOOD_REV}], 'opus': [{'result': PASS_AUDIT}]})
        (code, s), _ = self.run_all()
        self.assertEqual(self.stub.states(), {'Q1': 'エラー', 'Q2': '完了'})
        self.assertIn('revise', self.stub.items['Q1']['result']['error'])

    def test_validation_failure_feeds_back_and_recovers(self):
        self.seed(1)
        bad = e2e.revise_json('件名', '実績豊富です。即日対応します。')
        self.scenario({'sonnet': [{'result': bad}, {'result': GOOD_REV}], 'opus': [{'result': PASS_AUDIT}]})
        self.run_all()
        self.assertEqual(self.stub.states()['Q1'], '完了')
        prompts = [c['prompt'] for c in self.claude_calls() if c.get('model') == 'sonnet']
        self.assertIn('禁止語：実績', prompts[1])

    def test_nonzero_exit_without_limit_retried(self):
        self.seed(1)
        self.scenario({'sonnet': [{'stdout': 'boom', 'exit': 1}, {'result': GOOD_REV}], 'opus': [{'result': PASS_AUDIT}]})
        self.run_all()
        self.assertEqual(self.stub.states()['Q1'], '完了')

    def test_usage_limit_releases_everything_and_exit_75(self):
        self.seed(3)
        self.scenario({'sonnet': [{'result': GOOD_REV}, {'stdout': LIMIT_OUT, 'exit': 1}], 'opus': [{'result': PASS_AUDIT}]})
        (code, s), _ = self.run_all()
        self.assertEqual(code, qr.EXIT_USAGE_LIMIT)
        self.assertEqual(self.stub.states(), {'Q1': '完了', 'Q2': '未処理', 'Q3': '未処理'})
        self.assertIn('resets 3pm', s['reset'])
        self.assertEqual(len([c for c in self.claude_calls() if c.get('model') == 'sonnet']), 2)      # 上限後は呼ばない
        # 再開
        self.scenario({'sonnet': [{'result': GOOD_REV}], 'opus': [{'result': PASS_AUDIT}]})
        (code, s), _ = self.run_all()
        self.assertEqual(code, 0)
        self.assertEqual(self.stub.states(), {'Q1': '完了', 'Q2': '完了', 'Q3': '完了'})

    def test_usage_limit_variants_in_stderr_and_result(self):
        for payload in ({'stdout': '', 'stderr': "You've hit your weekly limit", 'exit': 1}, {'stdout': "You’ve hit your Opus limit", 'exit': 0},
                        {'result': "You've hit your Sonnet limit · resets Mon", 'is_error': True, 'exit': 1}):
            self.stub.items.clear()
            self.seed(2)
            self.scenario({'sonnet': [payload], 'opus': [{'result': PASS_AUDIT}]})
            (code, s), _ = self.run_all()
            self.assertEqual(code, qr.EXIT_USAGE_LIMIT, payload)
            self.assertEqual(set(self.stub.states().values()), {'未処理'})

    def test_limit_phrase_inside_long_normal_result_is_not_a_limit(self):
        self.seed(1)
        body = GOOD_BODY + '\n' + 'あ' * 500
        self.scenario({'sonnet': [{'result': e2e.revise_json('件名', body + "\nYou've hit your session limit")}], 'opus': [{'result': PASS_AUDIT}]})
        (code, s), _ = self.run_all()
        self.assertEqual(code, 0)

    def test_auth_lost_stops_and_releases(self):
        self.seed(2)
        self.scenario({'sonnet': [{'stdout': 'Not logged in · Please run /login', 'exit': 1}]})
        (code, s), _ = self.run_all()
        self.assertEqual(code, qr.EXIT_REFUSED)
        self.assertEqual(set(self.stub.states().values()), {'未処理'})

    def test_refused_run_takes_no_lease(self):
        self.seed(1)
        r = self.runner(env={'ANTHROPIC_API_KEY': 'x'})
        code, s = r.run()
        self.assertEqual(code, qr.EXIT_REFUSED)
        self.assertEqual(self.stub.calls, [])
        self.assertEqual(self.claude_calls(), [])

    def test_lock_prevents_concurrent_and_stale_is_taken(self):
        self.seed(1)
        a = self.runner()
        self.assertTrue(a.lock.acquire())
        code, s = self.runner().run()
        self.assertEqual(code, qr.EXIT_LOCKED)
        self.assertEqual(self.stub.calls, [])
        os.utime(a.lock.path, (1, 1))                    # 古い鎖
        code, s = self.runner().run()
        self.assertEqual(code, 0)
        self.assertEqual(self.stub.states()['Q1'], '完了')

    def test_defers_to_other_claude_before_export(self):
        self.seed(2)
        code, s = self.runner(procs=lambda pids: ['123 claude']).run()
        self.assertEqual(code, 0)
        self.assertIn('後回し', s['note'])
        self.assertEqual(self.stub.calls, [])
        self.assertEqual(set(self.stub.states().values()), {'未処理'})
        self.assertEqual([c for c in self.claude_calls() if 'model' in c], [])
        # 無効化すれば動く
        code, s = self.runner(procs=lambda pids: ['123 claude'], env={'QUEUE_YIELD_TO_OTHERS': '0'}).run()
        self.assertEqual(self.stub.states(), {'Q1': '完了', 'Q2': '完了'})

    def test_defers_for_gpu_busy_and_nightly_lock(self):
        self.seed(1)
        os.makedirs(os.path.join(self.dd, 'locks'), exist_ok=True)
        open(os.path.join(self.dd, 'locks', 'gpu-busy.lock'), 'w').close()
        code, s = self.runner().run()
        self.assertIn('後回し', s['note'])
        self.assertEqual(self.stub.calls, [])
        os.remove(os.path.join(self.dd, 'locks', 'gpu-busy.lock'))
        from lead_engine.common import file_lock
        with file_lock(os.path.join(self.dd, 'locks', 'nightly.lock')):
            pass
        self.assertTrue(self.runner().run()[0] == 0)

    def test_new_other_session_between_items_releases_rest(self):
        self.seed(3)
        seq = iter([[], ['999 claude'], ['999 claude']])
        code, s = self.runner(procs=lambda pids: next(seq, ['999 claude'])).run()
        self.assertEqual(code, 0)
        self.assertEqual(self.stub.states(), {'Q1': '完了', 'Q2': '未処理', 'Q3': '未処理'})
        self.assertIn('保留', s['note'])

    def test_per_run_cap_and_min_gap(self):
        self.seed(5)
        sleeps = []
        r = self.runner(env={'QUEUE_MAX_PER_RUN': '2', 'QUEUE_MIN_GAP_SEC': '7'}, sleep=lambda x: sleeps.append(x))
        code, s = r.run()
        self.assertEqual(len(s['items']), 2)
        self.assertEqual(list(self.stub.states().values()).count('未処理'), 3)
        self.assertTrue(sleeps and all(0 < x <= 7 for x in sleeps))

    # ---- lease safety
    def test_heartbeat_extends_when_remaining_low(self):
        self.seed(1)
        r = self.runner()
        r.gas = GasClient(self.stub.url, e2e.TOKEN)
        it = r.gas.call('queue_export', max=1)['items'][0]
        it['_deadline'] = r.clock() + 10 * 60                 # 残り10分 < 15分
        r.ensure_lease(it)
        self.assertGreater(it['_deadline'], r.clock() + 25 * 60)
        self.assertIn('queue_heartbeat', self.stub.calls)
        n = self.stub.calls.count('queue_heartbeat')
        r.ensure_lease(it)                                      # 十分残っていれば呼ばない
        self.assertEqual(self.stub.calls.count('queue_heartbeat'), n)
        self.stub.advance(40)                                   # リース切れ
        it['_deadline'] = r.clock() + 5 * 60
        with self.assertRaises(qr.LeaseLost):
            r.ensure_lease(it)

    def test_heartbeat_called_by_run_when_lease_short(self):
        self.seed(1)
        r = self.runner(env={'QUEUE_LEASE_MINUTES': '10'})      # 短いリース設定 → 毎回 heartbeat
        code, s = r.run()
        self.assertIn('queue_heartbeat', self.stub.calls)
        self.assertEqual(self.stub.states()['Q1'], '完了')

    def test_stale_version_not_retried(self):
        self.seed(1)

        class Bump(GasClient):
            def call(me, action, **kw):
                if action == 'queue_partial':
                    outer.stub.items['Q1']['対象version'] = 2        # 処理中にオーナーが編集
                return super().call(action, **kw)
        outer = self
        r = self.runner(gas=Bump(self.stub.url, e2e.TOKEN))
        code, s = r.run()
        self.assertEqual(code, 0)
        self.assertEqual(s['push']['stale'], 1)
        self.assertEqual(s['push']['pending'], 0)
        self.assertEqual(r.outbox(), [])                          # 再送しない
        self.assertEqual(self.stub.states()['Q1'], '未処理')
        self.assertEqual(len(self.stub.imports), 1)

    def test_expired_lease_rejected_at_import(self):
        self.seed(1)

        class Slow(GasClient):
            def call(me, action, **kw):
                if action == 'queue_partial':
                    outer.stub.advance(31)
                return super().call(action, **kw)
        outer = self
        r = self.runner(gas=Slow(self.stub.url, e2e.TOKEN), env={'QUEUE_HEARTBEAT_BELOW_MIN': '0'})
        code, s = r.run()
        self.assertEqual(s['push']['rejected'], 1)
        self.assertEqual(self.stub.states()['Q1'], '未処理')
        self.assertEqual(r.outbox(), [])

    def test_two_runners_race_only_one_gets_the_lease(self):
        self.seed(1)
        got = []

        def go():
            got.append(GasClient(self.stub.url, e2e.TOKEN).call('queue_export', max=5)['items'])
        ts = [threading.Thread(target=go) for _ in range(6)]
        [t.start() for t in ts]
        [t.join() for t in ts]
        self.assertEqual(sum(len(g) for g in got), 1)

    def test_duplicate_and_foreign_lease_at_import(self):
        self.seed(1)
        self.run_all()
        res = self.stub.imports[-1]['results']
        again = self.stub.handle(dict(action='queue_import', token=e2e.TOKEN, results=res))
        self.assertEqual(again['duplicate'], 1)
        other = self.stub.handle(dict(action='queue_import', token=e2e.TOKEN, results=[dict(res[0], lease_id='another')]))
        self.assertEqual(other['rejected'], 1)

    # ---- outbox
    def test_outbox_retry_after_push_failure(self):
        self.seed(1)
        good = self.stub.url
        r = self.runner(gas=GasClient(good, e2e.TOKEN))
        real_call = r.gas.call
        state = {'fail': True}

        def flaky(action, **kw):
            if action == 'queue_import' and state['fail']:
                raise GasError('network: URLError')
            return real_call(action, **kw)
        r.gas.call = flaky
        code, s = r.run()
        self.assertEqual(code, qr.EXIT_OUTBOX)
        self.assertEqual(len(r.outbox()), 1)
        self.assertEqual(self.stub.states()['Q1'], '処理中')
        self.assertNotIn(e2e.TOKEN, open(r.outbox_path, encoding='utf-8').read())
        # 次回：控えを先に再送（claude は呼ばない）
        before = len(self.claude_calls())
        r2 = self.runner()
        code, s = r2.run()
        self.assertEqual(code, 0)
        self.assertEqual(self.stub.states()['Q1'], '完了')
        self.assertEqual(r2.outbox(), [])
        self.assertEqual(len(self.claude_calls()), before + 1)       # auth status の1回だけ

    def test_gas_client_rejects_insecure_url(self):
        with self.assertRaises(GasError):
            GasClient('http://example.com/exec', 'x')
        GasClient('https://script.google.com/macros/s/x/exec', 'x')

    def test_wrong_token_export_fails_cleanly(self):
        self.seed(1)
        code, s = self.runner(env={'QUEUE_TOKEN': 'wrong-token'}).run()
        self.assertEqual(code, qr.EXIT_ERROR)
        self.assertNotIn('wrong-token', json.dumps(self.logs()))

    def test_status_command(self):
        self.seed(2)
        st = self.runner().status()
        self.assertEqual(st['remote']['counts'], {'未処理': 2})
        self.assertEqual(st['outbox_pending'], 0)

    def test_cli_wiring(self):
        from lead_engine import cli
        env = dict(self.qenv, LEAD_DATA_DIR=self.dd)
        self.assertEqual(cli.main(['queue', 'preflight'], env=env), 0)
        env['ANTHROPIC_API_KEY'] = 'dummy'
        self.assertEqual(cli.main(['queue', 'preflight'], env=env), qr.EXIT_REFUSED)
        self.assertEqual(cli.main(['queue', 'run', '--demo-allow-cloud-session'], env=env), qr.EXIT_REFUSED)


if __name__ == '__main__':
    unittest.main()
