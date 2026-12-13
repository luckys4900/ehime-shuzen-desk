#!/usr/bin/env python3
"""修正依頼キューの通し実演（このクラウド環境用）。実際の `claude -p`（sonnet=修正、opus=監査）を少数だけ呼ぶ。

* ローカルにスタブのHTTPサーバ（キューの約束事：リース・延長・途中保存・冪等・版の不一致・期限切れ）を立てる
* 架空の依頼（example.com・架空の会社）を入れて、本物のランナー（python -m lead_engine queue run）を動かす
* 利用上限（偽の claude が「You've hit your session limit」を出す）→ 保留・終了コード75 → 再開、も見せる
* APIキーがあるとき／デモ許可が無いときに、claude を呼ぶ前に拒否することを見せる

注意：ここは Anthropic のクラウドのセッション認証で動いています。オーナーのMaxログインではないので、課金の挙動はオーナーのPCで確認が必要です。
本番のランナー・CLI には、認証の確認を省くフラグも環境変数も無い。このクラウド環境では、このファイルの CloudRunner（テスト専用のサブクラス）が、
認証の判定・追加使用量の確認ファイル・ゲートウェイ（ANTHROPIC_BASE_URL）の3つだけを差し替える。APIキー系の環境変数の拒否・設定ファイルの拒否・その他の検査は本番と同じ。
このファイルの StubQueue と FAKE_CLAUDE_SRC は lead-engine/tests/test_queue_runner.py からも使われます。
"""
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ENGINE = os.path.join(ROOT, 'lead-engine')
TOKEN = 'e2e-token-' + 'x' * 30


# ------------------------------------------------------------------ stub of the GAS queue contract
class StubQueue:
    """in-memory のキュー。リース30分・延長(heartbeat)・途中保存(partial)・冪等な取り込み・版の不一致(stale)・期限切れの拒否。"""
    def __init__(self, token=TOKEN, lease_min=30):
        self.token, self.lease_min, self.offset = token, lease_min, 0.0
        self.items, self.partials, self.imports, self.calls = {}, {}, [], []
        self.lock = threading.Lock()
        outer = self

        class H(BaseHTTPRequestHandler):
            def do_POST(self):
                n = int(self.headers.get('Content-Length', 0))
                try:
                    d = json.loads(self.rfile.read(n).decode('utf-8'))
                    out = outer.handle(d)
                except Exception as e:  # noqa: BLE001
                    out = {'ok': False, 'error': 'bad_request ' + type(e).__name__}
                b = json.dumps(out, ensure_ascii=False).encode('utf-8')
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(b)))
                self.end_headers()
                self.wfile.write(b)

            def log_message(self, *a):
                pass
        self.httpd = ThreadingHTTPServer(('127.0.0.1', 0), H)
        self.url = f'http://127.0.0.1:{self.httpd.server_address[1]}/exec'
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()

    def now(self):
        return time.time() + self.offset

    def advance(self, minutes):
        self.offset += minutes * 60

    def seed(self, iid, name, channel, subject, body, facts, instruction, version=1):
        self.items[iid] = dict(依頼ID=iid, 法人ID='C-' + iid, 会社=name, channel=channel, 対象version=version, subject=subject, body=body,
                               facts=[dict(quote=q, url='https://example.com/' + iid) for q in facts], instruction=instruction, rubric_version='r1',
                               状態='未処理', lease_id='', exp=0.0, result=None)

    def states(self):
        with self.lock:
            self._sweep()
            return {k: v['状態'] for k, v in self.items.items()}

    def _sweep(self):
        for r in self.items.values():
            if r['状態'] == '処理中' and r['exp'] < self.now():
                r.update(状態='未処理', lease_id='', exp=0.0)

    def _fmt(self, t):
        return time.strftime('%Y-%m-%d %H:%M:%S', time.localtime(t))

    def handle(self, d):
        with self.lock:
            self.calls.append(d.get('action'))
            if d.get('token') != self.token:
                return {'ok': False, 'error': 'unauthorized'}
            self._sweep()
            a = d.get('action')
            if a == 'queue_export':
                out = []
                for r in self.items.values():
                    if r['状態'] == '未処理' and len(out) < int(d.get('max') or 5):
                        r.update(状態='処理中', lease_id=uuid.uuid4().hex, exp=self.now() + self.lease_min * 60)
                        out.append({k: r[k] for k in ('依頼ID', '法人ID', 'channel', '対象version', 'subject', 'body', 'facts', 'instruction', 'rubric_version', 'lease_id')}
                                   | {'lease_expires': self._fmt(r['exp'])})
                return {'ok': True, 'count': len(out), 'items': out}
            if a == 'queue_status':
                c = {}
                for r in self.items.values():
                    c[r['状態']] = c.get(r['状態'], 0) + 1
                return {'ok': True, 'counts': c}
            r = self.items.get(str(d.get('依頼ID', '')))
            if a == 'queue_heartbeat':
                if not r or r['状態'] != '処理中' or r['lease_id'] != d.get('lease_id'):
                    return {'ok': False, 'error': 'lease_mismatch'}
                r['exp'] = self.now() + self.lease_min * 60
                return {'ok': True, 'lease_expires': self._fmt(r['exp'])}
            if a == 'queue_partial':
                if not r or r['状態'] != '処理中' or r['lease_id'] != d.get('lease_id'):
                    return {'ok': False, 'error': 'lease_mismatch'}
                self.partials.setdefault(r['依頼ID'], {})[int(d.get('round') or 0)] = d.get('partial')      # 同じラウンドは上書き（冪等）
                return {'ok': True}
            if a == 'queue_import':
                self.imports.append(d)
                res, counts, items = d.get('results') or [], dict(done=0, errors=0, released=0, duplicate=0, rejected=0, stale=0), []
                for it in res:
                    r = self.items.get(str(it.get('依頼ID', '')))
                    st = 'rejected'
                    if r and it.get('lease_id') and r['lease_id'] == it['lease_id'] and r['状態'] in ('完了', 'エラー', '処理中'):
                        if r['状態'] in ('完了', 'エラー'):
                            st = 'duplicate'
                        elif it.get('status') == '保留':
                            r.update(状態='未処理', lease_id='', exp=0.0)
                            st = 'released'
                        elif it.get('対象version') != r['対象version']:
                            r.update(状態='未処理', lease_id='', exp=0.0)
                            st = 'stale'
                        elif it.get('status') == 'エラー':
                            r.update(状態='エラー', result=it)
                            st = 'errors'
                        elif it.get('status') == '完了':
                            r.update(状態='完了', result=it)
                            st = 'done'
                    elif r and r['状態'] in ('完了', 'エラー') and r['lease_id'] != it.get('lease_id'):
                        st = 'rejected'
                    counts[st if st in counts else 'rejected'] += 1
                    items.append(dict(依頼ID=it.get('依頼ID'), status=st))
                return dict(ok=True, **counts, items=items)
            return {'ok': False, 'error': 'unknown_action'}


# ------------------------------------------------------------------ fake `claude` (shim) for the usage-limit demo and the unit tests
FAKE_CLAUDE_SRC = r'''#!%(py)s
import json, os, sys, time
sc_path = os.environ['FAKE_CLAUDE_SCENARIO']
sc = json.load(open(sc_path, encoding='utf-8'))
args = sys.argv[1:]
def rec(d):
    with open(sc_path + '.calls', 'a', encoding='utf-8') as f:
        f.write(json.dumps(d, ensure_ascii=False) + '\n')
if args[:1] == ['--help']:
    print('  --permission-prompts <t>\n  --strict-mcp-config\n  --disable-slash-commands'); sys.exit(0)
if args[:2] == ['auth', 'status']:
    rec({'auth': 1}); print(json.dumps(sc.get('auth', {'loggedIn': True, 'authMethod': 'claude.ai', 'apiProvider': 'firstParty', 'subscriptionType': 'max'}))); sys.exit(sc.get('auth_exit', 0))
prompt = sys.stdin.read()
model = args[args.index('--model') + 1]
sp = sc_path + '.state'
st = json.load(open(sp)) if os.path.exists(sp) else {}
i = st.get(model, 0); st[model] = i + 1
json.dump(st, open(sp, 'w'))
lst = sc.get(model) or [{'result': '{}'}]
r = lst[min(i, len(lst) - 1)]
rec({'model': model, 'args': args, 'cwd': os.getcwd(), 'prompt': prompt, 'env_has_key': bool(os.environ.get('ANTHROPIC_API_KEY'))})
if r.get('sleep'): time.sleep(r['sleep'])
if 'stdout' in r: sys.stdout.write(r['stdout'])
else: print(json.dumps({'type': 'result', 'subtype': 'success', 'is_error': r.get('is_error', False), 'result': r['result'], 'total_cost_usd': 0.01, 'num_turns': 1, 'usage': {'input_tokens': 10, 'output_tokens': 20}}, ensure_ascii=False))
if r.get('stderr'): sys.stderr.write(r['stderr'])
sys.exit(r.get('exit', 0))
'''


def write_shim(path, scenario_path, scenario):
    with open(path, 'w', encoding='utf-8') as fh:
        fh.write(FAKE_CLAUDE_SRC % {'py': sys.executable})
    os.chmod(path, 0o755)
    set_scenario(scenario_path, scenario)


def set_scenario(path, scenario):
    with open(path, 'w', encoding='utf-8') as fh:
        json.dump(scenario, fh, ensure_ascii=False)
    for ext in ('.state',):
        if os.path.exists(path + ext):
            os.remove(path + ext)


def revise_json(subject, body, changes=('短くした',)):
    return json.dumps(dict(subject=subject, body=body, changes=list(changes)), ensure_ascii=False)


def audit_json(total_each=None, hard=False, findings=(), blocked_by=''):
    """findings の要素は (重大度, 文) か、構造化された dict（severity/item/location/quote/problem/fix/blocked_by）。"""
    sc = {'個別最適化': 18, '相手企業のメリット': 17, '事実・根拠の正確性': 14, '信頼感・自然さ': 13, '押し売り感の少なさ': 9, '返信・相談のしやすさ': 9, '簡潔さ': 9}
    if total_each == 'low':
        sc = {k: v // 2 for k, v in sc.items()}
    fs = [f if isinstance(f, dict) else dict(severity=f[0], text=f[1]) for f in findings]
    return json.dumps(dict(scores=sc, hard_fail=hard, blocked_by=blocked_by, findings=fs), ensure_ascii=False)


# ------------------------------------------------------------------ the demo
def make_cloud_runner():
    """テスト専用：クラウドのサンドボックス用のサブクラス（`python -m lead_engine` からは届かない）。差し替えるのは3つだけ。"""
    sys.path.insert(0, ENGINE)
    from lead_engine import queue_runner as qr

    class CloudRunner(qr.Runner):
        def __init__(self, dd, env=None, **kw):
            super().__init__(dd, env, **kw)
            if (self.env.get('ANTHROPIC_BASE_URL') or '').strip():
                self.child_env['ANTHROPIC_BASE_URL'] = self.env['ANTHROPIC_BASE_URL']      # クラウドのゲートウェイ（claude が動くのに必要）

        def env_problems(self):
            return qr.check_env({k: v for k, v in self.env.items() if k != 'ANTHROPIC_BASE_URL'})   # ほかの変数（APIキー等）は本番と同じく拒否

        def attest_problems(self):
            return []                                                                       # オーナーの追加使用量の確認ファイルは、クラウドには無い

        def auth_problems(self, info):
            return [] if isinstance(info, dict) and info.get('loggedIn') is True else ['claude にログインしている必要があります']
    return qr, CloudRunner


def cloud_child(args):
    qr, cr = make_cloud_runner()
    print('!!! クラウドのサンドボックス専用の実行（認証の判定・確認ファイル・ゲートウェイだけ差し替え。オーナーのPCでは使えない） !!!', file=sys.stderr)
    return qr.cli(args[0], os.environ['LEAD_DATA_DIR'], env=dict(os.environ), runner_cls=cr)


def run_runner(env, args, timeout=900, cloud=False):
    e = dict(os.environ)
    e.update(env)
    e['PYTHONPATH'] = ENGINE
    cmd = [sys.executable, os.path.abspath(__file__), '--cloud-child'] + args if cloud else [sys.executable, '-m', 'lead_engine', 'queue'] + args
    p = subprocess.run(cmd, cwd=ENGINE, env=e, capture_output=True, text=True, timeout=timeout)
    try:
        js = json.loads(p.stdout) if p.stdout.strip() else {}
    except ValueError:
        js = {'raw': p.stdout[:300]}
    return p.returncode, js, p.stderr


def say(s=''):
    print(s, flush=True)


def main():
    tmp = tempfile.mkdtemp(prefix='queue-e2e-')
    dd = os.path.join(tmp, 'data')
    stub = StubQueue()
    shim, scen = os.path.join(tmp, 'claude'), os.path.join(tmp, 'scenario.json')
    write_shim(shim, scen, {})
    base = dict(LEAD_DATA_DIR=dd, GAS_ADMIN_URL=stub.url, QUEUE_TOKEN=TOKEN, QUEUE_MIN_GAP_SEC='0', QUEUE_MAX_ROUNDS='3', QUEUE_TRACE='1', QUEUE_MAX_PER_RUN='3',
                QUEUE_ATTEST_FILE=os.path.join(tmp, 'attest.txt'), FAKE_CLAUDE_SCENARIO=scen, NO_PROXY='127.0.0.1,localhost')
    demo = dict(QUEUE_YIELD_TO_OTHERS='0')
    say('=' * 70 + '\n0. このクラウド環境の前提（オーナーのPCとは違う）\n' + '=' * 70)
    say(f"ANTHROPIC_BASE_URL は{'設定あり' if os.environ.get('ANTHROPIC_BASE_URL') else '設定なし'}。認証はクラウドのセッションのものです。")

    say('\n' + '=' * 70 + '\n1. 通常のpreflight（デモ許可なし）→ 拒否されるのが正しい\n' + '=' * 70)
    rc, js, err = run_runner(base, ['preflight'])
    say(f'終了コード {rc}（78=サブスク確認できず拒否）')
    say(err.strip())

    say('\n' + '=' * 70 + '\n1b. verify-auth（本物の claude auth status。クラウドでは、サブスクの証拠が無い／ゲートウェイがあるので拒否される）\n' + '=' * 70)
    rc, js, err = run_runner(base, ['verify-auth'])
    say(f"終了コード {rc}  accepted={js.get('accepted')}  fields={json.dumps(js.get('fields'), ensure_ascii=False)}")
    say(err.strip()[:900])
    say('\n' + '=' * 70 + '\n2. 偽の claude を PATH 相当に置き、APIキー（ダミー）を設定 → claude を呼ぶ前に拒否\n' + '=' * 70)
    calls = scen + '.calls'
    rc, js, err = run_runner(dict(base, QUEUE_CLAUDE_BIN=shim, ANTHROPIC_API_KEY='dummy-not-a-real-key', **demo), ['run'], cloud=True)
    say(f'終了コード {rc}（デモ許可があってもAPIキーは拒否）。偽claudeの呼び出し回数：{len(open(calls).read().splitlines()) if os.path.exists(calls) else 0}')
    say(err.strip())
    say(f'スタブへの要求（リースを取っていない）：{stub.calls}')
    rc, js, err = run_runner(dict(base, QUEUE_CLAUDE_BIN=shim, QUEUE_DEMO_ENV='cloud-sandbox'), ['preflight', '--demo-allow-cloud-session'])
    say(f'本番のCLIに認証を省くフラグは無い（--demo-allow-cloud-session は未知の引数）：終了コード {rc}（2=引数エラー）  {err.strip().splitlines()[-1] if err.strip() else ""}')

    say('\n' + '=' * 70 + '\n3. 他のClaude Code作業中は後回し（export前。リースを取らない）\n' + '=' * 70)
    stub.seed('R0', '架空管理株式会社', 'email', '件名', '本文', ['x'], '直して')
    rc, js, err = run_runner(dict(base, QUEUE_YIELD_TO_OTHERS='1'), ['run'], cloud=True)
    say(f'終了コード {rc}  {js.get("note")}  / スタブの状態 {stub.states()}  / 要求 {stub.calls}')
    stub.items.clear()
    stub.calls.clear()

    say('\n' + '=' * 70 + '\n4. 本物の claude（sonnet=修正／opus=監査）で通しの実行（デモ許可あり）\n' + '=' * 70)
    # 事実は、実際の送付準備と同じく「相手企業のサイトの文言そのまま」を2〜3件（架空の会社）。
    stub.seed('R1', '架空管理株式会社', 'email', '修繕のご相談窓口のご案内',
              '架空管理株式会社 ご担当者様\n\n突然のご連絡失礼いたします。愛媛修繕デスクと申します。貴社が松山市内で賃貸マンションを管理されていると拝見しました。'
              '修繕のご相談を受け、対応できる施工パートナーをご紹介する窓口です。もしご興味がありましたら、このメールにご返信ください。\n\n愛媛修繕デスク',
              ['松山市内の賃貸マンション・アパートの管理を行っています', '退去後の原状回復工事の手配も承ります', 'オーナー様の賃貸経営をトータルにサポートします'],
              'もう少し短く、丁寧にしてください。退去後の補修の相談先になれることが伝わるようにしてください')
    stub.seed('R2', '架空ビル管理サービス株式会社', 'form', '修繕のご相談窓口について',
              '架空ビル管理サービス株式会社 ご担当者様\n\n愛媛修繕デスクです。貴社のビル管理のお仕事に関連して、建物の修繕のご相談を受ける窓口をご案内します。'
              '施工は紹介先の施工パートナーが行います。不要でしたら、このまま破棄してください。\n\n愛媛修繕デスク',
              ['オフィスビル・商業施設の設備管理、清掃、警備を一括でお受けしています', '松山市・東温市・伊予市のビルを中心に管理しています'],
              '押しつけがましくならないよう、最後の一文を柔らかくしてください')
    stub.seed('R3', '架空不動産株式会社', 'email', '修繕は弊社にお任せください',
              '架空不動産株式会社 ご担当者様\n\n弊社は実績豊富で、即日対応・相談無料です！今すぐお電話ください。\n\n愛媛修繕デスク',
              ['今治市で賃貸物件の仲介・管理を行っています', '入居者様の退去立会いから原状回復まで対応しています'],
              '営業の押し売りに見える表現を全部取って、丁寧な依頼文にしてください')
    t = time.time()
    rc, js, err = run_runner(dict(base, **demo), ['run'], cloud=True)
    say(f'終了コード {rc}（{time.time() - t:.0f}秒）')
    for it in js.get('items', []):
        say('  ' + json.dumps(it, ensure_ascii=False))
    say('  push: ' + json.dumps(js.get('push'), ensure_ascii=False))
    say(f'  スタブの状態：{stub.states()}')
    for iid, r in stub.items.items():
        res = r.get('result') or {}
        say(f'  [{iid}] ' + ' → '.join(f"R{a['round']}:{a['score_total']}点{a['status']}" + ('(重大欠陥)' if a.get('hard_fail') else '') + (f"(blocked_by:{a['blocked_by']})" if a.get('blocked_by') else '') for a in res.get('audits', [])))
        for a in res.get('audits', []):
            say(f"      R{a['round']}の内訳：{json.dumps(a['scores'], ensure_ascii=False)}")
            for f in a.get('findings', []):
                say(f"        - {f}")
        nv = (res.get('new_version') or {})
        say('      新しい件名：' + (nv.get('subject', '') or ''))
        say('      新しい本文：' + (nv.get('body', '') or '').replace('\n', ' / '))
        say(f"      fail_reason={res.get('fail_reason', '')!r}  next_action={res.get('next_action', '')!r}")
    say('  途中保存（queue_partial）のラウンド：' + json.dumps({k: sorted(v) for k, v in stub.partials.items()}))
    logs = [json.loads(x) for f in os.listdir(os.path.join(dd, 'logs')) for x in open(os.path.join(dd, 'logs', f), encoding='utf-8') if x.strip()]
    cc = [x for x in logs if x['event'] == 'claude_call']
    say(f'  claude 呼び出し {len(cc)} 回。見積もりの合計（estimated_cost_usd_not_billing＝参考値・請求額ではない）：'
        f"{sum(x.get('estimated_cost_usd_not_billing') or 0 for x in cc):.3f} USD")
    for x in cc:
        say(f"    {x['item']} {x['kind']:6} {x['model']:6} {x['duration_s']}s exit={x['exit_code']} est={x.get('estimated_cost_usd_not_billing')} usage={x.get('usage')} -> {x['outcome']}")

    say('\n' + '=' * 70 + '\n5. 同じ取り込みの再送は無視される（冪等）／別のリースは拒否\n' + '=' * 70)
    last = stub.imports[-1]
    r1 = stub.handle(dict(action='queue_import', token=TOKEN, results=last['results']))
    say('  同じ結果をもう一度：' + json.dumps([i['status'] for i in r1['items']]))
    bad = [dict(x, lease_id='other-lease') for x in last['results']]
    r2 = stub.handle(dict(action='queue_import', token=TOKEN, results=bad))
    say('  別のリースで：' + json.dumps([i['status'] for i in r2['items']]))

    say('\n' + '=' * 70 + '\n6. リース期限切れ → 未処理に戻る／古いリースの取り込みは拒否／版が変わったら stale\n' + '=' * 70)
    stub.seed('L1', '架空管理株式会社', 'email', 's', 'b', ['x'], 'i')
    stub.seed('L2', '架空管理株式会社', 'email', 's', 'b', ['x'], 'i')
    ex = stub.handle(dict(action='queue_export', token=TOKEN, max=2))['items']
    say('  取得直後：' + json.dumps(stub.states(), ensure_ascii=False))
    stub.advance(31)
    say('  31分後（シミュレーション）：' + json.dumps({k: v for k, v in stub.states().items() if k.startswith('L')}, ensure_ascii=False))
    rr = stub.handle(dict(action='queue_import', token=TOKEN, results=[dict(依頼ID=ex[0]['依頼ID'], lease_id=ex[0]['lease_id'], 対象version=1, status='完了', new_version=dict(subject='s', body='b'), audits=[])]))
    say('  期限切れのリースで取り込み：' + json.dumps([i['status'] for i in rr['items']]))
    ex2 = stub.handle(dict(action='queue_export', token=TOKEN, max=1))['items']
    stub.items[ex2[0]['依頼ID']]['対象version'] = 2          # オーナーが文面を編集した
    rr = stub.handle(dict(action='queue_import', token=TOKEN, results=[dict(依頼ID=ex2[0]['依頼ID'], lease_id=ex2[0]['lease_id'], 対象version=1, status='完了', new_version=dict(subject='s', body='b'), audits=[])]))
    say('  版が変わった後の取り込み：' + json.dumps([i['status'] for i in rr['items']]) + '（stale。ランナーは再送しない）')
    stub.items.clear()

    say('\n' + '=' * 70 + '\n7. 利用上限の模擬（偽claude）→ 保留・終了コード75 → 再開で完了\n' + '=' * 70)
    for i in (1, 2, 3):
        stub.seed(f'U{i}', '架空管理株式会社', 'email', '件名', '本文です。', ['架空管理株式会社は松山市で賃貸マンションの管理を行っています'], '短くして')
    good_rev = revise_json('修繕のご相談窓口のご案内', '架空管理株式会社 ご担当者様\n\n愛媛修繕デスクです。修繕のご相談の窓口をご案内します。不要でしたら破棄してください。\n\n愛媛修繕デスク')
    set_scenario(scen, {'sonnet': [{'result': good_rev}, {'stdout': "You've hit your session limit · resets 3pm (Asia/Tokyo)\n", 'exit': 1}], 'opus': [{'result': audit_json()}]})
    rc, js, err = run_runner(dict(base, QUEUE_CLAUDE_BIN=shim, **demo), ['run'], cloud=True)
    say(f'  終了コード {rc}（75=利用上限）  reset={js.get("reset")!r}')
    for it in js.get('items', []):
        say('   ' + json.dumps(it, ensure_ascii=False))
    say('  スタブの状態：' + json.dumps(stub.states(), ensure_ascii=False))
    say('  ' + err.strip().splitlines()[-2] if err.strip() else '')
    set_scenario(scen, {'sonnet': [{'result': good_rev}], 'opus': [{'result': audit_json()}]})
    rc, js, err = run_runner(dict(base, QUEUE_CLAUDE_BIN=shim, **demo), ['run'], cloud=True)
    say(f'  再開の実行：終了コード {rc}  状態 {json.dumps(stub.states(), ensure_ascii=False)}')
    stub.items.clear()

    say('\n' + '=' * 70 + '\n8. 落ちる→直す→再監査のループ（偽claudeで確実に再現）\n' + '=' * 70)
    stub.seed('F1', '架空管理株式会社', 'email', '件名', '本文です。', ['架空管理株式会社は松山市で賃貸マンションの管理を行っています'], '直して')
    rev2 = revise_json('修繕のご相談窓口のご案内（改）', '架空管理株式会社 ご担当者様\n\n松山市で賃貸マンションを管理されていると拝見しました。愛媛修繕デスクは修繕のご相談の窓口です。不要でしたら破棄してください。\n\n愛媛修繕デスク')
    set_scenario(scen, {'sonnet': [{'result': good_rev}, {'result': rev2}],
                        'opus': [{'result': audit_json('low', findings=[('Major', '相手企業に合わせた内容が少ない')])}, {'result': audit_json()}]})
    rc, js, err = run_runner(dict(base, QUEUE_CLAUDE_BIN=shim, **demo), ['run'], cloud=True)
    res = stub.items['F1']['result']
    say(f'  終了コード {rc}  ' + ' → '.join(f"R{a['round']}:{a['score_total']}点{a['status']}" for a in res['audits']) + f"  最終状態 {stub.states()}")

    say('\n※ PC・Claude Code方式（pc_claude_code）。このデモはクラウドのセッション認証で動いています。オーナーのPCでのMaxログインでの実際の接続・課金の挙動は【未確認】です。オーナーのPCで queue-preflight.bat と実際の1件で確認してください。定時自動実行：無効（公式な確認待ち）。')
    stub.close()
    return 0


if __name__ == '__main__':
    sys.exit(cloud_child(sys.argv[2:]) if sys.argv[1:2] == ['--cloud-child'] else main())
