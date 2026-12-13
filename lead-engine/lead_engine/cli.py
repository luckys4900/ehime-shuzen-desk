"""python -m lead_engine {discover|monitor sync|monitor pull|monitor check-defaults|pipeline|propose|export|push|pull-capability|run-nightly|status|fetch|ingest-findings}"""
import argparse
import json
import sys

from . import discover, findings, monitor, nightly, pipeline, propose, push
from .common import ConfigError, data_dir
from .fetch import Fetcher


def _print(obj):
    print(json.dumps(obj, ensure_ascii=False, indent=1))


def main(argv=None, env=None):
    ap = argparse.ArgumentParser(prog='lead_engine')
    sp = ap.add_subparsers(dest='cmd', required=True)
    d = sp.add_parser('discover')
    d.add_argument('--single-view', metavar='URL', help='manual one-page view of a URL (robots UNKNOWN allowed; max 1 per URL per day; never schedule)')
    m = sp.add_parser('monitor')
    ms = m.add_subparsers(dest='sub', required=True)
    ms.add_parser('sync')
    ms.add_parser('pull')
    cd = ms.add_parser('check-defaults')
    cd.add_argument('--delete', action='store_true', help='offer to delete watches that are not in the registry (asks for typed confirmation)')
    sp.add_parser('pipeline').add_argument('--no-llm', action='store_true')
    sp.add_parser('propose')
    sp.add_parser('export')
    sp.add_parser('push', help='POST the queue rows + the last run status to the GAS web app (env GAS_WEBAPP_URL, LEAD_IMPORT_TOKEN)')
    sp.add_parser('pull-capability', help='fetch the partner capability ledger from the GAS web app into capability.json')
    sp.add_parser('run-nightly')
    sp.add_parser('status')
    sp.add_parser('ingest-findings')
    q = sp.add_parser('queue', help='修正依頼キュー（オーナーのPCで claude -p を使って文面を直す）')
    qs = q.add_subparsers(dest='qsub', required=True)
    for _n, _h in (('run', '依頼を取得→修正→監査→結果を送る'), ('status', '件数と控えの状態'), ('preflight', '検査だけ（claudeの文面処理はしない）')):
        _p = qs.add_parser(_n, help=_h)
        if _n != 'status':
            _p.add_argument('--demo-allow-cloud-session', action='store_true', help='クラウドのデモ専用（QUEUE_DEMO_ENV=cloud-sandbox のときだけ有効。BATからは使わない）')
    f = sp.add_parser('fetch')
    f.add_argument('url')
    f.add_argument('--single-view', action='store_true')
    a = ap.parse_args(argv)
    if a.cmd == 'queue':
        from . import queue_runner
        try:
            _dd = data_dir(env)
        except ConfigError as e:
            print(str(e), file=sys.stderr)
            return 2
        return queue_runner.cli(a.qsub, _dd, env=env, demo=getattr(a, 'demo_allow_cloud_session', False))
    try:
        dd = data_dir(env)
    except ConfigError as e:
        print(str(e), file=sys.stderr)
        return 2
    try:
        if a.cmd == 'discover':
            if a.single_view:
                r = discover.single_view(dd, Fetcher(dd), a.single_view, env=env)
            else:
                r = discover.run(dd, Fetcher(dd), env=env)
            _print(r)
            return 0 if r['status'] in ('ok', 'skipped') else 1
        if a.cmd == 'fetch':
            r = Fetcher(dd).get(a.url, single_view=a.single_view)
            _print({k: v for k, v in r.items() if k != 'data'} | {'bytes': len(r.get('data') or b'')})
            return 1 if r.get('refused') else 0
        if a.cmd == 'monitor':
            client = monitor.Client.from_env(env)
            if client is None:
                print('CD_BASE_URL / CD_API_KEY が未設定です', file=sys.stderr)
                return 2
            if a.sub == 'sync':
                r = monitor.sync(dd, client, Fetcher(dd))
            elif a.sub == 'pull':
                r = monitor.pull(dd, client, env=env)
                r['webhooks'] = monitor.webhooks(dd, env=env)
            else:
                def confirm(unknown):
                    print(f'{len(unknown)} 件のウォッチを削除します:')
                    for u in unknown:
                        print(' -', u['url'])
                    return input('削除するには DELETE と入力: ').strip() == 'DELETE'
                r = monitor.check_defaults(dd, client, delete=a.delete, confirm=confirm)
                _print(r)
                return 0 if r['ok'] else 2
            _print(r)
            return 0
        if a.cmd == 'pipeline':
            _print(pipeline.run(dd, env=env, use_llm=not a.no_llm))
            return 0
        if a.cmd == 'propose':
            _print(propose.run(dd, env))
            return 0
        if a.cmd == 'export':
            _print(propose.export(dd, env))
            return 0
        if a.cmd == 'push':
            from .common import read_json
            st = read_json(nightly._state_path(dd), {})
            r = push.push(dd, st, env) if st else dict(status='skipped', detail='no nightly-state.json: run run-nightly first')
            _print(r)
            return 0 if r['status'] in ('ok', 'skipped') else 1
        if a.cmd == 'pull-capability':
            r = push.pull_capability(dd, env)
            _print(r)
            return 0 if r['status'] in ('ok', 'skipped') else 1
        if a.cmd == 'ingest-findings':
            _print(findings.ingest(dd, env=env))
            return 0
        if a.cmd == 'run-nightly':
            st = nightly.run(dd, env=env)
            _print(st)
            return 1 if nightly.failed(st) else 0
        if a.cmd == 'status':
            _print(nightly.status(dd))
            return 0
    except monitor.CDError as e:
        print(f'changedetection.io: {e.kind} {e}', file=sys.stderr)
        return 3
    return 0
