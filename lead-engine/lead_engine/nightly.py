"""run-nightly: the night batch in a fixed order, with every step's status recorded in state/nightly-state.json.

Status per step: ok | source_error | api_down | quota | skipped.
Order: capability sync -> check-defaults -> monitor sync -> monitor pull (+webhooks) -> discover -> manual findings -> pipeline -> propose -> push.
Push is last: it sends the queue rows + this run's status to the sheet (a failed run is sent as 失敗 with no rows, never as 0件).
Downstream steps never produce leads from missing data: the pipeline consumes only candidates whose producing step ended
ok (or discover with partial source errors), and is skipped when no producing step succeeded; propose runs only after pipeline ok.
"""
import json
import os
import uuid

from . import discover, findings, monitor, pipeline, propose, push
from .common import file_lock, now_iso, read_json, write_json
from .fetch import Fetcher

OK_LIKE = ('ok',)


def _state_path(dd):
    return os.path.join(dd, 'state', 'nightly-state.json')


def _rec(state, name, status, detail='', count=None):
    state['steps'][name] = dict(status=status, detail=detail, at=now_iso())
    if count is not None:
        state['steps'][name]['count'] = count
    write_json(_state_path(state['_dd']), {k: v for k, v in state.items() if k != '_dd'})


def run(dd, env=None, fetcher=None, client=None, llm=None, opener=None):
    env = env if env is not None else os.environ
    with file_lock(os.path.join(dd, 'locks', 'nightly.lock')):
        run_id = 'N' + uuid.uuid4().hex[:8]
        state = dict(_dd=dd, run_id=run_id, started=now_iso(), finished='', steps={})
        fetcher = fetcher or Fetcher(dd)
        client = client or monitor.Client.from_env(env)
        producing = {}
        monitor_ok = True
        # 0 partner capability ledger (施工パートナー) -> capability.json, so ledger changes flow into the gates
        r = push.pull_capability(dd, env, opener)
        _rec(state, 'capability_sync', r['status'], r.get('detail', ''))
        # 1-3 changedetection.io
        if client is None:
            for n in ('check_defaults', 'monitor_sync', 'monitor_pull'):
                _rec(state, n, 'skipped', 'CD_BASE_URL / CD_API_KEY not set')
        else:
            cur = 'check_defaults'
            try:
                r = monitor.check_defaults(dd, client)
                if not r['ok']:
                    monitor_ok = False
                    _rec(state, 'check_defaults', 'source_error', f"{len(r['unknown'])} watch(es) not in registry: " + ', '.join(u['url'] for u in r['unknown'])[:300])
                else:
                    _rec(state, 'check_defaults', 'ok')
                if monitor_ok:
                    cur = 'monitor_sync'
                    r = monitor.sync(dd, client, fetcher)
                    _rec(state, 'monitor_sync', 'ok', f"registered={r['registered']} already={r['already']} skipped={r['skipped']}")
                    cur = 'monitor_pull'
                    r = monitor.pull(dd, client, run_id, env)
                    _rec(state, 'monitor_pull', 'ok', f"items={r['items']}")
                    producing['monitor'] = True
                else:
                    _rec(state, 'monitor_sync', 'skipped', 'check_defaults failed')
                    _rec(state, 'monitor_pull', 'skipped', 'check_defaults failed')
            except monitor.CDError as e:
                st = e.kind if e.kind in ('api_down', 'quota') else 'source_error'
                order = ['check_defaults', 'monitor_sync', 'monitor_pull']
                for n in order[order.index(cur):]:
                    _rec(state, n, st if n == cur else 'skipped', str(e) if n == cur else f'{cur} failed')
                producing.pop('monitor', None)
        r = monitor.webhooks(dd, run_id, env)
        _rec(state, 'webhooks', r['status'], f"items={r['items']} {r['detail']}")
        if r['status'] == 'ok':
            producing['webhook'] = True
        # 4 discovery
        r = discover.run(dd, fetcher, run_id, env)
        _rec(state, 'discover', r['status'], f"items={r['items']} fetched={r['fetched']} refused={r['refused']} errors={r['errors']} manual={r['manual']} {r['detail']}", count=r['items'] if r['status'] != 'skipped' else None)
        if r['status'] in ('ok', 'source_error') and r['fetched']:
            producing['discover'] = True
        # 5 manual findings
        r = findings.ingest(dd, run_id, env)
        _rec(state, 'manual_findings', r['status'], f"items={r['items']} {r['detail']}", count=r['items'] if r['status'] != 'skipped' else None)
        if r['status'] == 'ok':
            producing['manual'] = True
        # 6 pipeline
        origins = set()
        if producing.get('monitor'):
            origins.add('monitor')
        if producing.get('webhook'):
            origins.add('webhook')
        if producing.get('discover'):
            origins.add('discover')
        if producing.get('manual'):
            origins.add('manual')
        origins.add('single-view') if producing else None
        if not producing:
            _rec(state, 'pipeline', 'skipped', 'no upstream step succeeded: no leads are produced from missing data')
            _rec(state, 'propose', 'skipped', 'pipeline skipped')
        else:
            try:
                r = pipeline.run(dd, llm=llm, origins=origins, env=env)
                _rec(state, 'pipeline', 'ok', f"origins={sorted(origins)} queued={r['queued']} refreshed={r['refreshed']} rejected={r['rejected']} dup={r['near_duplicates']} llm={r['llm_endpoint']}", count=r['queued'] + r['refreshed'])
                r = propose.run(dd, env)
                _rec(state, 'propose', 'ok', f"generated={r['generated']} regenerated={r['regenerated']} failed_banned={len(r['failed'])}", count=r['generated'])
            except Exception as e:  # noqa: BLE001
                _rec(state, 'pipeline' if 'pipeline' not in state['steps'] else 'propose', 'source_error', type(e).__name__ + ': ' + str(e)[:200])
        state['finished'] = now_iso()
        # push LAST (also after a failure, so the sheet can show 失敗). Not configured -> skipped.
        r = push.push(dd, {k: v for k, v in state.items() if k != '_dd'}, env, opener)
        _rec(state, 'push', r['status'], r.get('detail') or json.dumps(r.get('response') or {}, ensure_ascii=False), count=r.get('sent'))
        clean = {k: v for k, v in state.items() if k != '_dd'}
        write_json(_state_path(dd), clean)
        return clean


def failed(state):
    return [n for n, s in state['steps'].items() if s['status'] in ('source_error', 'api_down', 'quota')]


def status(dd):
    import glob
    from .common import read_csv
    st = read_json(_state_path(dd), {})
    q = sorted(glob.glob(os.path.join(dd, 'queue-*.csv')))
    return dict(last_run=st, queue_files=len(q), queue_rows=sum(len(read_csv(p)) for p in q))
