"""push: send the queue rows + the run status to the Google Apps Script web app (`lead_import`), and pull the partner capability.

No CSV copy-paste. The token is read from the environment ONLY (LEAD_IMPORT_TOKEN; never from a file in the repository).
GAS_WEBAPP_URL is the web-app URL. Failure is not zero: when the pipeline could not run (nothing was produced), a 'failed' run is sent
WITH NO ROWS (the sheet shows 失敗 in red). When the pipeline ran but ONE OR MORE sources failed, the run is 'partial': the rows produced by the
sources that worked ARE pushed and the failed steps are listed in the run status (the sheet shows 一部失敗 in yellow). A run that succeeded
with nothing new is sent as ok with 0 rows (shown as 0件 in green).
Re-sending the same run_id is harmless (the sheet ignores a run_id it has already imported)."""
import csv
import io
import json
import os
import urllib.request
from urllib.parse import urlparse

from .common import now_iso, read_json, sha16, write_json
from .propose import EXPORT_FIELDS, export_rows

MAX_ROWS = 400
MAX_CSV_CHARS = 250000
LOOPBACK = ('127.0.0.1', 'localhost', '::1')
FAIL_STATES = ('source_error', 'api_down', 'quota')


class PushError(Exception):
    def __init__(self, kind, msg=''):
        super().__init__(f'{kind}: {msg}' if msg else kind)
        self.kind = kind


def _conf(env):
    env = env if env is not None else os.environ
    url, tok = env.get('GAS_WEBAPP_URL', '').strip(), env.get('LEAD_IMPORT_TOKEN', '').strip()
    if not url or not tok:
        raise PushError('not_configured', 'GAS_WEBAPP_URL / LEAD_IMPORT_TOKEN is not set')
    u = urlparse(url)
    if u.scheme != 'https' and not (u.scheme == 'http' and u.hostname in LOOPBACK):
        raise PushError('insecure_url', 'GAS_WEBAPP_URL must be https')
    if len(tok) < 32:
        raise PushError('weak_token', 'LEAD_IMPORT_TOKEN must be at least 32 characters')
    return url, tok


def configured(env):
    try:
        _conf(env)
        return True
    except PushError:
        return False


def _post(url, obj, opener=None, timeout=60):
    req = urllib.request.Request(url, data=json.dumps(obj, ensure_ascii=False).encode('utf-8'), method='POST', headers={'Content-Type': 'text/plain; charset=utf-8'})
    try:
        with (opener or urllib.request.build_opener()).open(req, timeout=timeout) as r:
            body = r.read().decode('utf-8', 'replace')
    except Exception as e:  # noqa: BLE001
        raise PushError('network', type(e).__name__) from None          # never echo the URL or token
    try:
        return json.loads(body)
    except ValueError:
        raise PushError('bad_response', 'not JSON') from None


def run_status(state):
    """Normalise nightly-state into the run object the sheet stores. Per step: ok | zero | error | skipped."""
    steps = {}
    for name, s in (state.get('steps') or {}).items():
        st = s.get('status', '')
        norm = 'error' if st in FAIL_STATES else 'skipped' if st == 'skipped' else 'ok'
        if norm == 'ok' and s.get('count') == 0:
            norm = 'zero'
        steps[name] = dict(status=norm, detail=str(s.get('detail', ''))[:200], count=s.get('count'))
    pipe = steps.get('pipeline', {})
    # failed: the pipeline did not run / did not succeed -> nothing trustworthy was produced.
    # partial: the pipeline ran, but some other step (a source, capability sync, ...) failed -> push what the working sources produced.
    failed = pipe.get('status') in (None, 'skipped', 'error')
    broken = sorted(n for n, v in steps.items() if v['status'] == 'error' and n != 'push')
    status = 'failed' if failed else 'partial' if broken else 'ok'
    return dict(run_id=state.get('run_id', ''), started=state.get('started', ''), finished=state.get('finished', '') or now_iso(),
                status=status, steps=steps, failed_steps=broken, counts=dict(queued=(pipe.get('count') or 0)))


def _csv_text(rows):
    buf = io.StringIO()
    w = csv.DictWriter(buf, fieldnames=EXPORT_FIELDS, extrasaction='ignore')
    w.writeheader()
    for r in rows:
        w.writerow(r)
    return buf.getvalue()


def _row_hash(r):
    return sha16(*[r.get(k, '') for k in EXPORT_FIELDS])


def push(dd, state, env=None, opener=None):
    """-> dict(status ok|failed|skipped|source_error, sent, ...). Updates state/push-state.json only after the sheet accepted the rows."""
    try:
        url, tok = _conf(env)
    except PushError as e:
        return dict(status='skipped', detail=str(e), sent=0)
    run = run_status(state)
    payload = dict(action='lead_import', token=tok, run=run)
    sent_hashes = {}
    if run['status'] == 'failed':
        payload['csv'] = ''                                  # failure: no rows at all (the sheet must not read it as "0件")
    else:
        pst = read_json(os.path.join(dd, 'state', 'push-state.json'), {})
        changed = []
        for r in export_rows(dd, env):
            h = _row_hash(r)
            if pst.get(r['item_id']) != h:
                changed.append((r, h))
        batch, size = [], 0
        for r, h in changed:
            n = len(_csv_text([r]))
            if len(batch) >= MAX_ROWS or size + n > MAX_CSV_CHARS:
                break
            batch.append(r)
            sent_hashes[r['item_id']] = h
            size += n
        payload['csv'] = _csv_text(batch) if batch else ''
        run['counts']['rows_sent'] = len(batch)
        run['counts']['rows_deferred'] = len(changed) - len(batch)
    try:
        res = _post(url, payload, opener)
    except PushError as e:
        return dict(status='source_error', detail=str(e), sent=0)
    if not res.get('ok'):
        return dict(status='source_error', detail='rejected: ' + str(res.get('error', 'unknown')), sent=0)
    rejected = res.get('rejected') or 0
    if sent_hashes and not rejected:                                    # the sheet refused some rows: do not mark this batch as delivered (re-send next night)
        pst = read_json(os.path.join(dd, 'state', 'push-state.json'), {})
        pst.update(sent_hashes)
        write_json(os.path.join(dd, 'state', 'push-state.json'), pst)
    return dict(status='ok', sent=len(sent_hashes), run_status=run['status'], response={k: res.get(k) for k in ('added', 'updated', 'duplicates', 'invalidated', 'rejected', 'refused_test', 'run')})


def pull_capability(dd, env=None, opener=None):
    """Fetch the partner capability ledger (ONLY capability data: no customer data) and write capability.json (the old file kept as .prev)."""
    try:
        url, tok = _conf(env)
    except PushError as e:
        return dict(status='skipped', detail=str(e))
    try:
        res = _post(url, dict(action='capability_export', token=tok), opener)
    except PushError as e:
        return dict(status='source_error', detail=str(e))
    cap = res.get('capability') if res.get('ok') else None
    if not isinstance(cap, dict) or not isinstance(cap.get('trades'), dict):
        return dict(status='source_error', detail='rejected: ' + str(res.get('error', 'bad capability payload')))
    keep = {k: cap[k] for k in ('trades', 'core_areas', 'case_areas', 'qualifications_held', 'unstated_qualifications_ok', 'ledger') if k in cap}
    path = os.path.join(dd, 'capability.json')
    old = read_json(path, None)
    if old == keep:
        return dict(status='ok', changed=False, detail='unchanged')
    if os.path.exists(path):
        os.replace(path, path + '.prev')
    write_json(path, keep)
    return dict(status='ok', changed=True, detail='capability.json updated')
