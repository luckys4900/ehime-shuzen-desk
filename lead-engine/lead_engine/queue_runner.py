"""修正依頼キューのPC側ランナー（`python -m lead_engine queue {run|status|preflight}`）。

オーナー自身のPCで、公式の Claude Code CLI（`claude -p`）を、オーナー自身の契約（Max/Pro のサブスクリプション）の範囲で呼ぶ。
追加の従量課金（APIキー・Bedrock 等）には絶対に切り替えない：
  * APIキー系の環境変数・設定・ゲートウェイ（ANTHROPIC_BASE_URL）が1つでもあれば実行を拒否する（終了コード 78）
  * `claude auth status` が「claude.ai のサブスクリプション」だと確認できなければ拒否する（未知の値は拒否＝既定で拒否）
  * 「追加使用量（usage credits）をOFFにした」というオーナーの確認ファイル（31日以内）が無ければ拒否する
  * 子プロセスの環境変数からも該当する変数を取り除く
このファイルには Anthropic の API への直接通信・APIキーの読み取りは一切ない（テストで検査）。トークンや資格情報は読まない・保存しない。
"""
import contextlib
import datetime
import json
import os
import re
import shutil
import subprocess
import sys
import time
import unicodedata
import urllib.request
import uuid
from urllib.parse import urlparse

from .common import now_iso, read_json, write_json

EXIT_OK, EXIT_ERROR, EXIT_CONFIG, EXIT_LOCKED, EXIT_OUTBOX = 0, 1, 2, 3, 4
EXIT_USAGE_LIMIT = 75
EXIT_REFUSED = 78
COST_NOTE = '参考値・請求額ではない'
METHOD = 'pc_claude_code'                       # PC・Claude Code方式（他に cloud_api＝クラウドAI方式、manual＝手動編集方式。このコードは前者だけ）
METHOD_JA = 'PC・Claude Code方式'
PROMPT_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'prompts')

# 実行を拒否する環境変数（値が空でないもの）。これらは認証の優先順位でサブスクより先に使われ、従量課金になりうる。
FORBIDDEN_ENV = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX',
                 'CLAUDE_CODE_USE_FOUNDRY', 'AWS_BEARER_TOKEN_BEDROCK', 'ANTHROPIC_BEDROCK_BASE_URL', 'ANTHROPIC_VERTEX_BASE_URL',
                 'ANTHROPIC_VERTEX_PROJECT_ID', 'ANTHROPIC_FOUNDRY_API_KEY', 'ANTHROPIC_FOUNDRY_BASE_URL', 'ANTHROPIC_FOUNDRY_RESOURCE']
OAUTH_ENV = 'CLAUDE_CODE_OAUTH_TOKEN'          # オーナーが QUEUE_ALLOW_OAUTH_TOKEN=1 で明示したときだけ許可
SETTINGS_ENV_BAD = re.compile(r'^(ANTHROPIC_|CLAUDE_CODE_USE_|AWS_BEARER_TOKEN_BEDROCK$|CLAUDE_CODE_OAUTH_TOKEN$)')
DEFAULT_ACCEPT_AUTH = {'claude.ai', 'claudeai', 'claude_ai', 'claude-ai', 'subscription', 'oauth'}
LIMIT_RE = re.compile(r"you[’']?ve hit your\s+(?:session|weekly|opus|sonnet)\s+limit", re.I)
RESET_RE = re.compile(r'(resets?[^\n]{0,80})', re.I)
AUTH_LOST_RE = re.compile(r'not logged in|please run /login|invalid api key|oauth token has expired|authentication_error', re.I)
def is_claude_proc(args):
    """プロセスの起動行が Claude Code か（実行ファイル名が claude、または node/bun で claude-code を動かしている）。"""
    toks = args.strip().split()
    if not toks:
        return False
    base = lambda t: re.split(r'[\\/]', t)[-1].lower()
    exe = base(toks[0])
    if exe in ('claude', 'claude.exe', 'claude.cmd'):
        return True
    if exe in ('node', 'node.exe', 'bun', 'bun.exe'):
        return any(re.search(r'@anthropic-ai[\\/]claude-code|claude-code[\\/]|[\\/]claude(?:\.js|\.exe)?$', t, re.I) for t in toks[1:4])
    return False

OUTREACH_BANNED = ['実績', '件数', '即日', '24時間', '翌日', '日以内', '保証', '最安', '無料', 'キーボックス', '立会い不要', '相見積', '顧問契約', '紹介料', '手数料',
                   '成功報酬', '報酬率', '割引', '小修繕', '写真見積', '1件から', '全域対応可能', '繁忙期も対応', '繁忙期でも対応', '相談無料']
PLACEHOLDER_RE = re.compile(r'\{(?!LP_URL\})[^{}\n]{0,40}\}|【要[^】]*】|【署名】')
PCT_RE = re.compile(r'\d\s*(?:%|％|パーセント)')
QUOTE_RE = re.compile(r'「([^「」]{1,200})」|“([^”]{1,200})”')
SCORE_MAX = {'個別最適化': 20, '相手企業のメリット': 20, '事実・根拠の正確性': 15, '信頼感・自然さ': 15, '押し売り感の少なさ': 10, '返信・相談のしやすさ': 10, '簡潔さ': 10}
PASS_SCORE = 85
SECRET_KEY_RE = re.compile(r'token|secret|key|password|credential|cookie', re.I)


class Refuse(Exception):
    def __init__(self, code, problems):
        super().__init__('; '.join(problems))
        self.code, self.problems = code, problems


class UsageLimit(Exception):
    def __init__(self, message='', reset=''):
        super().__init__(message)
        self.reset = reset


class AuthLost(Exception):
    pass


class LeaseLost(Exception):
    pass


class ItemError(Exception):
    pass


class CallError(Exception):
    pass


def nfkc(s):
    return unicodedata.normalize('NFKC', s or '')


# ---------------------------------------------------------------- config / helpers
def _truthy(v, default=False):
    if v is None or v == '':
        return default
    return str(v).strip().lower() in ('1', 'true', 'yes', 'on')


def _num(v, default, cast=int):
    try:
        return cast(v)
    except (TypeError, ValueError):
        return default


def home_dir(env):
    return env.get('USERPROFILE') or env.get('HOME') or os.path.expanduser('~')


def claude_config_dir(env):
    return env.get('CLAUDE_CONFIG_DIR') or os.path.join(home_dir(env), '.claude')


class Config:
    def __init__(self, env):
        self.env = env
        g = env.get
        self.url = (g('GAS_ADMIN_URL') or '').strip()
        self.token = (g('QUEUE_TOKEN') or '').strip()
        self.max_per_run = max(1, min(20, _num(g('QUEUE_MAX_PER_RUN'), 3)))
        self.max_rounds = max(1, min(6, _num(g('QUEUE_MAX_ROUNDS'), 3)))
        self.call_timeout = max(10, _num(g('QUEUE_CALL_TIMEOUT'), 300))
        self.min_gap = max(0.0, _num(g('QUEUE_MIN_GAP_SEC'), 10.0, float))
        self.yield_others = _truthy(g('QUEUE_YIELD_TO_OTHERS'), True)
        self.lease_minutes = _num(g('QUEUE_LEASE_MINUTES'), 30)
        self.hb_below_min = _num(g('QUEUE_HEARTBEAT_BELOW_MIN'), 15)
        self.revise_model = g('QUEUE_REVISE_MODEL') or 'sonnet'
        self.audit_model = g('QUEUE_AUDIT_MODEL') or 'opus'
        self.lock_stale = max(1, _num(g('QUEUE_LOCK_STALE_MIN'), 45)) * 60
        self.max_body = _num(g('QUEUE_MAX_BODY_CHARS'), 4000)
        self.allow_oauth_env = _truthy(g('QUEUE_ALLOW_OAUTH_TOKEN'))
        self.accept_auth = DEFAULT_ACCEPT_AUTH | {x.strip().lower() for x in (g('QUEUE_ACCEPT_AUTH_METHODS') or '').split(',') if x.strip()}
        self.attest_file = g('QUEUE_ATTEST_FILE') or os.path.join(home_dir(env), 'ehime-lead', 'usage-credits-off.txt')
        self.claude_bin = g('QUEUE_CLAUDE_BIN') or 'claude'


def redact(obj):
    """トークン・鍵らしいキーの値を伏せる（ログ・表示用）。"""
    if isinstance(obj, dict):
        return {k: ('<redacted>' if SECRET_KEY_RE.search(str(k)) and isinstance(v, (str, int)) and not isinstance(v, bool) else redact(v)) for k, v in obj.items()}
    if isinstance(obj, list):
        return [redact(x) for x in obj]
    return obj


def sanitized_env(env, demo=False):
    """子プロセス（claude）に渡す環境。課金経路になる変数を取り除く（デモ時のみクラウド環境のゲートウェイ設定は残す）。"""
    out = dict(env)
    for k in list(out):
        if k in FORBIDDEN_ENV or k == OAUTH_ENV and not _truthy(out.get('QUEUE_ALLOW_OAUTH_TOKEN')):
            if demo and k == 'ANTHROPIC_BASE_URL':
                continue
            del out[k]
    for k in ('QUEUE_TOKEN',):
        out.pop(k, None)                       # claude にキューの合言葉は渡さない
    return out


def read_json_file(path):
    try:
        with open(path, encoding='utf-8-sig') as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return None


def settings_files(env, workdir):
    cfg = claude_config_dir(env)
    files = [os.path.join(cfg, 'settings.json'), os.path.join(cfg, 'settings.local.json'),
             r'C:\Program Files\ClaudeCode\managed-settings.json', '/etc/claude-code/managed-settings.json',
             '/Library/Application Support/ClaudeCode/managed-settings.json',
             os.path.join(workdir, '.claude', 'settings.json'), os.path.join(workdir, '.claude', 'settings.local.json')]
    files += [x for x in (env.get('QUEUE_EXTRA_SETTINGS') or '').split(os.pathsep) if x]
    return files


def check_settings(env, workdir):
    """設定ファイルに課金経路・ログイン方法の固定がないか。-> [問題の文]"""
    probs = []
    for path in settings_files(env, workdir):
        if not os.path.isfile(path):
            continue
        d = read_json_file(path)
        if d is None:
            probs.append(f'設定ファイルを読めません（形式が不正）：{path}')
            continue
        if not isinstance(d, dict):
            continue
        if d.get('apiKeyHelper'):
            probs.append(f'設定に apiKeyHelper があります（APIキー認証になります）：{path}')
        envb = d.get('env')
        if isinstance(envb, dict):
            for k in envb:
                if SETTINGS_ENV_BAD.search(str(k)):
                    probs.append(f'設定の env に {k} があります（課金経路になりえます）：{path}')
        flm = d.get('forceLoginMethod')
        if flm is not None and str(flm).lower() != 'claudeai':
            probs.append(f'設定の forceLoginMethod が {flm} です（claudeai 以外）：{path}')
        for k in d:
            if re.search(r'bedrock|vertex|foundry', str(k), re.I) and d.get(k):
                probs.append(f'設定に {k} があります（サブスク以外の経路）：{path}')
    return probs


def check_env(env, demo=False):
    probs = []
    for k in FORBIDDEN_ENV:
        if (env.get(k) or '').strip():
            if demo and k == 'ANTHROPIC_BASE_URL':
                continue
            probs.append(f'環境変数 {k} が設定されています。サブスクではなく従量課金になりえるため実行しません。設定を消してください')
    if (env.get(OAUTH_ENV) or '').strip() and not _truthy(env.get('QUEUE_ALLOW_OAUTH_TOKEN')):
        probs.append(f'環境変数 {OAUTH_ENV} が設定されています（トークン認証）。通常のログイン（/login）を使ってください（許可するなら QUEUE_ALLOW_OAUTH_TOKEN=1）')
    return probs


def check_attestation(cfg, today=None):
    """「追加使用量をOFFにした」確認ファイル（YYYY-MM-DD、31日以内）。コードからは設定を読めないので、オーナーの確認を要求する。"""
    where = 'claude.ai の Settings > Usage で「追加使用量（usage credits / extra usage）」がOFFか確認し、'
    p = cfg.attest_file
    today = today or datetime.date.today()
    try:
        with open(p, encoding='utf-8-sig') as fh:
            txt = fh.read()
    except OSError:
        return [f'追加使用量OFFの確認ファイルがありません：{p}。{where}今日の日付（例 {today.isoformat()}）だけを書いたこのファイルを作ってください']
    m = re.search(r'(\d{4})-(\d{2})-(\d{2})', nfkc(txt))
    try:
        d = datetime.date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
    except (AttributeError, ValueError):
        return [f'確認ファイルの日付を読めません（YYYY-MM-DD で書く）：{p}']
    age = (today - d).days
    if age > 31 or age < -1:
        return [f'追加使用量OFFの確認が古い／日付が不正です（{d.isoformat()}）。{where}日付を更新してください：{p}']
    return []


def judge_auth(info, cfg):
    """`claude auth status` のJSONから「claude.ai のサブスク」だと確実に言えるか。-> [問題の文]（空＝確認できた）。未知の値は拒否。"""
    if not isinstance(info, dict):
        return ['claude auth status の出力を読めません（サブスクか確認できないため実行しません）']
    if info.get('loggedIn') is not True:
        return ['Claude Code にログインしていません。`claude` を起動して /login でMax/Proのアカウントにログインしてください']
    probs = []
    method = str(info.get('authMethod', '')).strip().lower()
    if method not in cfg.accept_auth:
        probs.append(f'ログイン方式が claude.ai のサブスクと確認できません（authMethod={info.get("authMethod")!r}）。APIキー・コンソール・トークン認証・クラウド経由の可能性があるため実行しません'
                     f'（本当にサブスクのログインなら、この値を QUEUE_ACCEPT_AUTH_METHODS に足してください）')
    prov = info.get('apiProvider')
    if prov is not None and str(prov).strip().lower() != 'firstparty':
        probs.append(f'apiProvider が firstParty ではありません（{prov!r}）')
    for k in ('subscriptionType', 'plan', 'subscription', 'organizationType'):
        v = info.get(k)
        if v not in (None, ''):
            s = str(v).lower()
            if not re.search(r'max|pro', s) or re.search(r'api|console|free', s):
                probs.append(f'契約の種類がMax/Proと確認できません（{k}={v!r}）')
    for k, v in info.items():
        if re.search(r'api.?key', str(k), re.I) and v not in (None, '', False, 'none'):
            probs.append(f'認証情報に API キー系の項目があります（{k}）')
    return probs


# ---------------------------------------------------------------- text validation (mirrors the sheet-side checks)
def facts_text(facts):
    lines = []
    for f in facts or []:
        q = str(f.get('quote', '') if isinstance(f, dict) else f).replace('<<<', '＜＜＜').replace('>>>', '＞＞＞').strip()
        u = str(f.get('url', '') if isinstance(f, dict) else '')
        if q:
            lines.append(f'- {q}' + (f'（出典 {u}）' if u else ''))
    return '\n'.join(lines) or '（確認済みの事実はありません。相手企業の事実は書かないでください）'


def validate_revision(subject, body, channel, facts, instruction, max_body=4000):
    """-> 問題の一覧（空なら可）。禁止語・％・置き場所の記号・長さ・事実にない引用。"""
    p = []
    if not isinstance(body, str) or not body.strip():
        return ['本文が空です']
    if not isinstance(subject, str):
        return ['件名が文字列ではありません']
    subject = subject.replace('\r', ' ').replace('\n', ' ').strip()
    if channel != 'phone' and not subject:
        p.append('件名が空です')
    if len(subject) > 200:
        p.append('件名が長すぎます')
    if len(body) > max_body:
        p.append(f'本文が長すぎます（{len(body)}字。{max_body}字まで）')
    allt = nfkc(subject + '\n' + body)
    for w in OUTREACH_BANNED:
        if w in allt:
            p.append('禁止語：' + w)
    if PCT_RE.search(allt):
        p.append('数値の％は書かない')
    if PLACEHOLDER_RE.search(body) or PLACEHOLDER_RE.search(subject):
        p.append('未置換の置き場所の記号が残っています')
    hay = nfkc('\n'.join((f.get('quote', '') if isinstance(f, dict) else str(f)) for f in (facts or [])) + '\n' + (instruction or ''))
    for m in QUOTE_RE.finditer(subject + '\n' + body):
        q = nfkc(m.group(1) or m.group(2)).strip()
        if q and q not in hay:
            p.append(f'確認済みの事実にない引用：「{q}」')
    return p


def extract_json(text, need=()):
    """文章の中から最初のJSONオブジェクトを取り出す（コードフェンス・前後の説明があっても可）。needのキーを持つものを優先。"""
    if not isinstance(text, str):
        return None
    dec, first, i = json.JSONDecoder(), None, 0
    while True:
        i = text.find('{', i)
        if i < 0:
            return first
        try:
            obj, end = dec.raw_decode(text, i)
        except ValueError:
            i += 1
            continue
        if isinstance(obj, dict):
            if all(k in obj for k in need):
                return obj
            first = first or obj
        i = end


def parse_audit(obj):
    """監査JSON -> dict(scores,total,hard_fail,findings[str],passed)。形式が不正なら ValueError。"""
    if not isinstance(obj, dict) or not isinstance(obj.get('scores'), dict):
        raise ValueError('scores がありません')
    sc, total = {}, 0
    for k, mx in SCORE_MAX.items():
        v = obj['scores'].get(k)
        if isinstance(v, bool) or not isinstance(v, (int, float)):
            raise ValueError(f'点数が不正：{k}')
        sc[k] = int(max(0, min(mx, round(v))))
        total += sc[k]
    hard = obj.get('hard_fail')
    if not isinstance(hard, bool):
        raise ValueError('hard_fail が真偽値ではありません')
    raw = obj.get('findings', [])
    if not isinstance(raw, list):
        raise ValueError('findings が配列ではありません')
    findings, blocking = [], False
    for f in raw[:30]:
        if isinstance(f, dict):
            sev, txt = str(f.get('severity', 'Major')).strip().capitalize(), str(f.get('text', '')).strip()
        else:
            sev, txt = 'Major', str(f).strip()                     # 形式が違う指摘は重く扱う
        if sev not in ('Critical', 'Major', 'Minor'):
            sev = 'Major'
        if not txt:
            continue
        blocking = blocking or sev in ('Critical', 'Major')
        findings.append(f'[{sev}] {txt[:280]}')
    return dict(scores=sc, total=total, hard_fail=hard, findings=findings, passed=(total >= PASS_SCORE and not hard and not blocking))


# ---------------------------------------------------------------- locks / other work
class RunLock:
    """単一実行の鎖。LEAD_DATA_DIR/locks/queue.lock。一定時間更新がなければ古い鎖として奪える。"""
    def __init__(self, path, stale_s, clock=time.time):
        self.path, self.stale, self.clock, self.token = path, stale_s, clock, uuid.uuid4().hex

    def info(self):
        try:
            st = os.stat(self.path)
        except OSError:
            return None
        return dict(path=self.path, age_s=int(self.clock() - st.st_mtime), stale=(self.clock() - st.st_mtime) > self.stale, content=read_json(self.path, {}))

    def acquire(self):
        os.makedirs(os.path.dirname(self.path), exist_ok=True)
        for _ in range(2):
            try:
                fd = os.open(self.path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            except FileExistsError:
                i = self.info()
                if i and i['stale']:
                    with contextlib.suppress(OSError):
                        os.remove(self.path)
                    continue
                return False
            with os.fdopen(fd, 'w', encoding='utf-8') as fh:
                json.dump(dict(token=self.token, pid=os.getpid(), started=now_iso()), fh)
            return True
        return False

    def touch(self):
        with contextlib.suppress(OSError):
            os.utime(self.path, None)

    def release(self):
        if (read_json(self.path, {}) or {}).get('token') == self.token:
            with contextlib.suppress(OSError):
                os.remove(self.path)


def flock_busy(path):
    """別プロセスが flock を握っているか（nightly.lock 用。無ければ False）。"""
    if not os.path.exists(path):
        return False
    try:
        import fcntl
        with open(path, 'a+') as fh:
            try:
                fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                return True
            fcntl.flock(fh, fcntl.LOCK_UN)
        return False
    except ImportError:
        try:
            import msvcrt
            with open(path, 'a+') as fh:
                try:
                    msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
                except OSError:
                    return True
                msvcrt.locking(fh.fileno(), msvcrt.LK_UNLCK, 1)
            return False
        except Exception:  # noqa: BLE001
            return False


def list_other_claude(own_pids=(), run=subprocess.run):
    """このランナーが起動したもの以外の Claude Code のプロセス。-> ['pid 説明', ...]（取得できなければ []）。"""
    out, own = [], set(str(p) for p in own_pids) | {str(os.getpid())}
    try:
        if os.name == 'nt':
            r = run(['tasklist', '/FO', 'CSV', '/NH'], capture_output=True, text=True, timeout=20)
            for line in r.stdout.splitlines():
                parts = [x.strip('"') for x in line.split('","')]
                if len(parts) > 1 and parts[0].lower() in ('claude.exe',) and parts[1] not in own:
                    out.append(f'{parts[1]} {parts[0]}')
            ps = run(['powershell', '-NoProfile', '-Command', "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | ForEach-Object { \"$($_.ProcessId) $($_.CommandLine)\" }"],
                     capture_output=True, text=True, timeout=30)
            for line in ps.stdout.splitlines():
                pid = line.split(' ', 1)[0]
                if pid not in own and is_claude_proc(line.split(' ', 1)[1] if ' ' in line else ''):
                    out.append(line.strip()[:160])
        else:
            r = run(['ps', '-eo', 'pid=,ppid=,args='], capture_output=True, text=True, timeout=20)
            rows = []
            for line in r.stdout.splitlines():
                m = re.match(r'\s*(\d+)\s+(\d+)\s+(.*)', line)
                if m:
                    rows.append((m.group(1), m.group(2), m.group(3)))
            changed = True
            while changed:                                   # 自分の子孫は除く
                changed = False
                for pid, ppid, _ in rows:
                    if ppid in own and pid not in own:
                        own.add(pid)
                        changed = True
            for pid, _, args in rows:
                if pid not in own and is_claude_proc(args):
                    out.append(f'{pid} {args[:120]}')
    except Exception:  # noqa: BLE001
        return []
    return out


# ---------------------------------------------------------------- GAS client
class GasError(Exception):
    pass


class GasClient:
    def __init__(self, url, token, timeout=60):
        u = urlparse(url)
        if u.scheme != 'https' and not (u.scheme == 'http' and u.hostname in ('127.0.0.1', 'localhost', '::1')):
            raise GasError('GAS_ADMIN_URL は https:// で始まる必要があります')
        self.url, self.token, self.timeout = url, token, timeout
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({})) if u.hostname in ('127.0.0.1', 'localhost', '::1') else urllib.request.build_opener()

    def call(self, action, **kw):
        body = json.dumps(dict(action=action, token=self.token, **kw), ensure_ascii=False).encode('utf-8')
        req = urllib.request.Request(self.url, data=body, method='POST', headers={'Content-Type': 'text/plain; charset=utf-8'})
        try:
            with self.opener.open(req, timeout=self.timeout) as r:
                txt = r.read().decode('utf-8', 'replace')
        except Exception as e:  # noqa: BLE001
            raise GasError(f'network: {type(e).__name__}') from None           # URL・トークンは出さない
        try:
            d = json.loads(txt)
        except ValueError:
            raise GasError('bad_response: JSONではありません') from None
        if not isinstance(d, dict):
            raise GasError('bad_response')
        return d


# ---------------------------------------------------------------- runner
def _template(name):
    with open(os.path.join(PROMPT_DIR, name), encoding='utf-8') as fh:
        return fh.read()


def fill(tpl, **kw):
    for k, v in kw.items():
        tpl = tpl.replace('{{' + k + '}}', str(v))
    return tpl


class Runner:
    def __init__(self, dd, env=None, demo=False, clock=time.time, sleep=time.sleep, run_proc=None, list_procs=None, gas=None, today=None):
        self.env = dict(os.environ if env is None else env)
        self.dd, self.cfg, self.demo = dd, Config(self.env), demo
        self.clock, self.sleep = clock, sleep
        self.list_procs = list_procs or list_other_claude
        self.workdir = os.path.join(dd, 'queue-work')
        self.outbox_path = os.path.join(dd, 'queue', 'outbox.json')
        self.lock = RunLock(os.path.join(dd, 'locks', 'queue.lock'), self.cfg.lock_stale, clock)
        self.gas = gas
        self.today = today
        self.child_pids = set()
        self.last_call = 0.0
        self.flags = None
        self.auth_info = None
        self.child_env = sanitized_env(self.env, demo)
        self.stats = dict(calls=0, claims=0)

    # ---- logging
    def log(self, event, **kw):
        d = dict(ts=now_iso(), method=METHOD, event=event, **kw)
        line = json.dumps(d, ensure_ascii=False)
        if self.cfg.token:
            line = line.replace(self.cfg.token, '<redacted>')
        p = os.path.join(self.dd, 'logs', 'queue-' + datetime.datetime.now().strftime('%Y%m%d') + '.jsonl')
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, 'a', encoding='utf-8') as fh:
            fh.write(line + '\n')

    # ---- claude subprocess
    def claude_path(self):
        return shutil.which(self.cfg.claude_bin, path=self.env.get('PATH')) or (self.cfg.claude_bin if os.path.isfile(self.cfg.claude_bin) else None)

    def _popen_kw(self):
        kw = {}
        if os.name == 'nt':
            kw['creationflags'] = getattr(subprocess, 'BELOW_NORMAL_PRIORITY_CLASS', 0)       # 他の作業を邪魔しない
        else:
            kw['preexec_fn'] = lambda: os.nice(10)
        return kw

    def _exec(self, argv, stdin=None, timeout=60):
        """claude を実行。-> (rc, stdout, stderr)。タイムアウトなら CallError。"""
        os.makedirs(os.path.join(self.workdir), exist_ok=True)
        p = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, cwd=self.workdir, env=self.child_env,
                             text=True, encoding='utf-8', errors='replace', **self._popen_kw())
        self.child_pids.add(p.pid)
        try:
            out, err = p.communicate(stdin, timeout=timeout)
        except subprocess.TimeoutExpired:
            p.kill()
            with contextlib.suppress(Exception):
                p.communicate(timeout=10)
            raise CallError('timeout') from None
        finally:
            self.child_pids.discard(p.pid)
        return p.returncode, out or '', err or ''

    def probe_flags(self):
        if self.flags is None:
            self.flags = set()
            try:
                _, out, err = self._exec([self.claude_path(), '--help'], timeout=30)
                self.flags = {f for f in ('--permission-prompts', '--strict-mcp-config', '--disable-slash-commands') if f in out + err}
            except Exception:  # noqa: BLE001
                pass
        return self.flags

    def auth_status(self):
        """`claude auth status`。-> (info dict|None, rc)。"""
        rc, out, err = self._exec([self.claude_path(), 'auth', 'status'], timeout=60)
        info = extract_json(out) if out.strip() else None
        return info, rc

    def claude_call(self, prompt, model, kind, item_id=''):
        """claude -p を1回。-> (result_text, meta)。利用上限は UsageLimit、ログイン切れは AuthLost、他の失敗は CallError。"""
        flags = self.probe_flags()
        argv = [self.claude_path(), '-p', '--model', model, '--tools', '', '--max-turns', '1', '--output-format', 'json', '--permission-mode', 'dontAsk',
                '--no-session-persistence']
        for f in ('--permission-prompts', '--strict-mcp-config', '--disable-slash-commands'):
            if f in flags:
                argv += [f, 'none'] if f == '--permission-prompts' else [f]
        wait = self.cfg.min_gap - (self.clock() - self.last_call)
        if self.last_call and wait > 0:
            self.sleep(wait)                                           # 連続呼び出しの最小間隔
        t0 = self.clock()
        self.stats['calls'] += 1
        rc, out, err, obj, res, cerr = None, '', '', None, '', ''
        try:
            rc, out, err = self._exec(argv, stdin=prompt, timeout=self.cfg.call_timeout)
        except CallError as e:
            cerr = str(e)
        self.last_call = self.clock()
        obj = extract_json(out, need=('result',)) if out.strip() else None
        if isinstance(obj, dict) and isinstance(obj.get('result'), str):
            res = obj['result']
        is_err = bool(isinstance(obj, dict) and obj.get('is_error'))
        usage = (obj or {}).get('usage') if isinstance(obj, dict) else None
        meta = dict(kind=kind, model=model, item=item_id, duration_s=round(self.last_call - t0, 1), exit_code=rc,
                    estimated_cost_usd_not_billing=(obj or {}).get('total_cost_usd') if isinstance(obj, dict) else None, cost_note=COST_NOTE,
                    usage={k: usage.get(k) for k in ('input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens')} if isinstance(usage, dict) else None,
                    num_turns=(obj or {}).get('num_turns') if isinstance(obj, dict) else None, is_error=is_err, error=cerr)
        # 利用上限：stderr は常に、stdout／result は失敗時または短いときだけ調べる（本文の偶然の一致を避ける）
        hay = [err] + ([out, res] if (rc not in (0, None) or is_err or len(res) < 400) else [])
        for h in hay:
            m = LIMIT_RE.search(h or '')
            if m:
                line = next((ln for ln in (h or '').splitlines() if LIMIT_RE.search(ln)), m.group(0))
                rs = RESET_RE.search(h or '')
                meta['outcome'] = 'usage_limit'
                self.log('claude_call', **meta, message=line.strip()[:200], reset=(rs.group(1).strip() if rs else ''))
                raise UsageLimit(line.strip()[:200], rs.group(1).strip() if rs else '')
        if (rc not in (0, None) or is_err) and AUTH_LOST_RE.search(out + res + err):
            meta['outcome'] = 'auth_lost'
            self.log('claude_call', **meta)
            raise AuthLost()
        if cerr or rc != 0 or is_err or not res.strip():
            meta['outcome'] = 'failed'
            self.log('claude_call', **meta, stderr=(err or '')[:200], head=(res or out)[:200])
            raise CallError(cerr or f'exit={rc} is_error={is_err}')
        meta['outcome'] = 'ok'
        self.log('claude_call', **meta)
        return res, meta

    # ---- preflight
    def preflight(self, check_claude=True):
        """-> dict(ok, code, problems, info)。env/設定/確認ファイルの検査を、claude の実行より先に行う。"""
        c, probs, info = self.cfg, [], {}
        demo = self.demo
        if demo:
            if self.env.get('QUEUE_DEMO_ENV') != 'cloud-sandbox':
                return dict(ok=False, code=EXIT_REFUSED, problems=['--demo-allow-cloud-session は QUEUE_DEMO_ENV=cloud-sandbox のときだけ使えます（オーナーのPCでは使えません）'], info={})
            banner = '!!! デモ用：サブスクの確認を省略しています（クラウドのサンドボックス専用。オーナーのPCでは使えません） !!!'
            print(banner, file=sys.stderr)
            self.log('demo_bypass', warning=banner, bypassed=['ANTHROPIC_BASE_URL', 'authMethod', 'usage-credits-attestation'])
            info['demo_bypass'] = True
        probs += check_env(self.env, demo)
        os.makedirs(self.workdir, exist_ok=True)
        probs += check_settings(self.env, self.workdir)
        if not demo:
            probs += check_attestation(c, self.today)
        refusal = list(probs)
        config = []
        if not c.url or not c.token:
            config.append('環境変数 GAS_ADMIN_URL / QUEUE_TOKEN が未設定です（env.bat を確認）')
        else:
            try:
                GasClient(c.url, c.token)
            except GasError as e:
                config.append(str(e))
        info['claude_path'] = self.claude_path() if check_claude else None
        if check_claude and not info['claude_path']:
            config.append('claude コマンドが見つかりません（Claude Code を公式インストーラで入れてください）')
        if check_claude and info['claude_path'] and not refusal:                     # 拒否事項が1つでもあれば claude は呼ばない
            try:
                ai, rc = self.auth_status()
            except CallError:
                ai, rc = None, None
            info['auth_status_exit'] = rc
            info['auth_status'] = redact(ai) if isinstance(ai, dict) else None
            self.auth_info = ai
            if rc != 0 and not (demo and isinstance(ai, dict) and ai.get('loggedIn')):
                refusal.append('`claude auth status` がログイン済みを返しませんでした。`claude` を起動して /login でログインしてください')
            elif demo:
                if not (isinstance(ai, dict) and ai.get('loggedIn') is True):
                    refusal.append('デモ環境でも claude にログインしている必要があります')
            else:
                refusal += judge_auth(ai, c)
        info['lock'] = self.lock.info()
        info['usage_credits_reminder'] = 'Settings > Usage の「追加使用量（usage credits）」は必ずOFFのままにしてください（コードからは確認できません）'
        code = EXIT_REFUSED if refusal else EXIT_CONFIG if config else EXIT_OK
        self.log('preflight', ok=not (refusal or config), code=code, refusal=refusal, config=config, info=info)
        return dict(ok=code == EXIT_OK, code=code, problems=refusal + config, info=info)

    # ---- deferral
    def busy_reason(self):
        if os.path.exists(os.path.join(self.dd, 'locks', 'gpu-busy.lock')):
            return 'locks/gpu-busy.lock があるため'
        if flock_busy(os.path.join(self.dd, 'locks', 'nightly.lock')):
            return '夜間バッチ（nightly）の実行中のため'
        if self.cfg.yield_others:
            others = self.list_procs(self.child_pids)
            if others:
                return '他のClaude Code作業中のため（' + others[0][:80] + '）'
        return ''

    # ---- outbox
    def outbox(self):
        d = read_json(self.outbox_path, [])
        return d if isinstance(d, list) else []

    def push(self, results):
        """結果を手元の控えに書いてから送る。送れなかった分は控えに残り、次回再送（取り込みは冪等）。-> dict(pushed, pending, stale, rejected)"""
        box = self.outbox() + [dict(saved_at=self.clock(), result=r) for r in results]
        box = [b for b in box if self.clock() - b.get('saved_at', 0) < 3 * 86400]
        write_json(self.outbox_path, box)
        if not box:
            return dict(pushed=0, pending=0, stale=0, rejected=0)
        try:
            resp = self.gas.call('queue_import', results=[b['result'] for b in box])
        except GasError as e:
            self.log('push', ok=False, error=str(e), pending=len(box))
            return dict(pushed=0, pending=len(box), stale=0, rejected=0, error=str(e))
        if not resp.get('ok'):
            self.log('push', ok=False, error=str(resp.get('error', ''))[:100], pending=len(box))
            return dict(pushed=0, pending=len(box), stale=0, rejected=0, error=str(resp.get('error', 'rejected')))
        write_json(self.outbox_path, [])
        out = dict(pushed=len(box), pending=0, stale=int(resp.get('stale') or 0), rejected=int(resp.get('rejected') or 0), response={k: v for k, v in resp.items() if k != 'items'})
        if resp.get('items'):
            out['items'] = resp['items']
        self.log('push', ok=True, **{k: v for k, v in out.items() if k != 'items'}, items=resp.get('items'))
        return out

    # ---- per item
    def ensure_lease(self, it):
        """リースの残りが少なければ延長する。延長できなければ LeaseLost。"""
        remain = it['_deadline'] - self.clock()
        if remain > self.cfg.hb_below_min * 60:
            return
        try:
            r = self.gas.call('queue_heartbeat', 依頼ID=it['依頼ID'], lease_id=it['lease_id'])
        except GasError as e:
            if remain > 60:
                self.log('heartbeat', item=it['依頼ID'], ok=False, error=str(e))
                return
            raise LeaseLost('heartbeat failed') from None
        if not r.get('ok'):
            self.log('heartbeat', item=it['依頼ID'], ok=False, error=str(r.get('error', '')))
            raise LeaseLost(str(r.get('error', 'heartbeat rejected')))
        it['_deadline'] = self.clock() + self.cfg.lease_minutes * 60
        self.log('heartbeat', item=it['依頼ID'], ok=True, lease_expires=r.get('lease_expires'))

    def llm_json(self, it, kind, prompt, model, need, check):
        """claude を呼び、JSONを取り出して check(obj)->(value, problems) で検証。失敗は1回だけやり直す。"""
        last = ''
        for attempt in (1, 2):
            self.ensure_lease(it)
            self.lock.touch()
            p = prompt if attempt == 1 else prompt + f'\n\n# 前回の出力は却下されました\n理由：{last}\n同じ誤りをせず、形式どおりにやり直してください。'
            try:
                text, meta = self.claude_call(p, model, kind, it['依頼ID'])
            except CallError as e:
                last = f'呼び出し失敗（{e}）'
                continue
            obj = extract_json(text, need=need)
            if obj is None:
                last = 'JSONを取り出せませんでした'
                self.log('parse_fail', item=it['依頼ID'], kind=kind, attempt=attempt)
                continue
            try:
                val, probs = check(obj)
            except ValueError as e:
                val, probs = None, [str(e)]
            if probs:
                last = '／'.join(probs[:4])
                self.log('validation_fail', item=it['依頼ID'], kind=kind, attempt=attempt, problems=probs[:6])
                continue
            return val, meta
        raise ItemError(f'{kind}: {last}')

    def process_item(self, it):
        iid, ch = it['依頼ID'], it.get('channel', 'email')
        facts, instr = it.get('facts') or [], str(it.get('instruction') or '')
        ftxt = facts_text(facts)
        subject, body = str(it.get('subject') or ''), str(it.get('body') or '')
        t_rev, t_aud = _template('revise.md'), _template('audit.md')
        audits, feedback, usage_rounds, final = [], '', 0, None
        for rnd in range(1, self.cfg.max_rounds + 1):
            fb = f'# 直前の監査の指摘（これを直す）\n{feedback}' if feedback else ''
            prompt = fill(t_rev, BANNED='、'.join(OUTREACH_BANNED), CHANNEL=ch, FACTS=ftxt, SUBJECT=subject, BODY=body.replace('<<<', '＜＜＜'), INSTRUCTION=instr, FEEDBACK=fb)

            def check_rev(o):
                if not isinstance(o.get('body'), str):
                    raise ValueError('body がありません')
                s = o.get('subject', '')
                pr = validate_revision(s, o['body'], ch, facts, instr, self.cfg.max_body)
                return dict(subject=str(s).replace('\r', ' ').replace('\n', ' ').strip(), body=o['body'], changes=[str(c)[:200] for c in (o.get('changes') or [])][:10] if isinstance(o.get('changes'), list) else []), pr
            rev, _ = self.llm_json(it, 'revise', prompt, self.cfg.revise_model, ('body',), check_rev)
            aprompt = fill(t_aud, CHANNEL=ch, FACTS=ftxt, SUBJECT=rev['subject'], BODY=rev['body'].replace('<<<', '＜＜＜'))
            au, ameta = self.llm_json(it, 'audit', aprompt, self.cfg.audit_model, ('scores',), lambda o: (parse_audit(o), []))
            usage_rounds += 1
            rec = dict(round=rnd, model=self.cfg.audit_model, score_total=au['total'], scores=au['scores'], hard_fail=au['hard_fail'], findings=au['findings'],
                       status='合格' if au['passed'] else '不合格')
            audits.append(rec)
            final = rev
            self.log('round', item=iid, round=rnd, score=au['total'], passed=au['passed'], hard_fail=au['hard_fail'], changes=rev['changes'])
            try:
                self.gas.call('queue_partial', 依頼ID=iid, lease_id=it['lease_id'], round=rnd, partial=dict(new_version=dict(subject=rev['subject'], body=rev['body']), audit=rec, changes=rev['changes']))
            except GasError as e:
                self.log('partial', item=iid, round=rnd, ok=False, error=str(e))
            if au['passed']:
                break
            feedback = '\n'.join(au['findings']) or f'合計{au["total"]}点で基準（{PASS_SCORE}点）未満'
            subject, body = rev['subject'], rev['body']
        return dict(依頼ID=iid, lease_id=it['lease_id'], 対象version=it.get('対象version'), status='完了', new_version=dict(subject=final['subject'], body=final['body']),
                    audits=audits, error='', usage=dict(rounds=usage_rounds, note=METHOD_JA + '：Claude Code サブスクリプション内の利用（請求額ではない）'))

    @staticmethod
    def release_result(it, why=''):
        return dict(依頼ID=it['依頼ID'], lease_id=it['lease_id'], 対象version=it.get('対象version'), status='保留', error=why[:150], audits=[], usage=dict(rounds=0, note=why[:100]))

    # ---- run
    def run(self, out=print):
        """-> (exit_code, summary)。"""
        summary = dict(started=now_iso(), items=[], note='')
        pf = self.preflight()
        if not pf['ok']:
            summary.update(refused=True, problems=pf['problems'])
            return pf['code'], summary
        if not self.lock.acquire():
            summary['note'] = '別のランナーが実行中のため何もしません（鎖：locks/queue.lock）'
            self.log('run_end', **summary)
            return EXIT_LOCKED, summary
        try:
            return self._run_locked(summary)
        finally:
            self.lock.release()

    def _run_locked(self, summary):
        c = self.cfg
        self.gas = self.gas or GasClient(c.url, c.token)
        why = self.busy_reason()
        if why:
            summary['note'] = f'{why}後回しにします（依頼には触れていません）'
            self.log('deferred', reason=why)
            return EXIT_OK, summary
        if self.outbox():                                       # 前回送れなかった結果を先に再送
            summary['outbox_retry'] = self.push([])
        try:
            r = self.gas.call('queue_export', max=c.max_per_run)
        except GasError as e:
            summary['note'] = f'依頼の取得に失敗：{e}'
            self.log('run_end', **summary)
            return EXIT_ERROR, summary
        if not r.get('ok'):
            summary['note'] = f'依頼の取得を拒否されました：{r.get("error")}'
            self.log('run_end', **summary)
            return EXIT_ERROR, summary
        items = [x for x in r.get('items', []) if isinstance(x, dict) and x.get('依頼ID') and x.get('lease_id')]
        t0 = self.clock()
        for it in items:
            it['_deadline'] = t0 + c.lease_minutes * 60
        results, code, stop, pending = [], EXIT_OK, '', list(items)
        while pending:
            it = pending.pop(0)
            try:
                res = self.process_item(it)
            except UsageLimit as e:
                code, stop = EXIT_USAGE_LIMIT, f'利用上限に達しました：{e}'
                summary['reset'] = e.reset
                pending.insert(0, it)
                break
            except AuthLost:
                code, stop = EXIT_REFUSED, 'Claude Code のログインが切れています（/login し直してください）'
                pending.insert(0, it)
                break
            except LeaseLost as e:
                self.log('lease_lost', item=it['依頼ID'], error=str(e))
                summary['items'].append(dict(依頼ID=it['依頼ID'], status='lease_lost'))
                continue
            except ItemError as e:
                res = dict(依頼ID=it['依頼ID'], lease_id=it['lease_id'], 対象version=it.get('対象version'), status='エラー', new_version=None, audits=[], error=str(e)[:150],
                           usage=dict(rounds=0, note=''))
            results.append(res)
            last = res['audits'][-1] if res.get('audits') else {}
            summary['items'].append(dict(依頼ID=res['依頼ID'], status=res['status'], rounds=len(res['audits']), score=last.get('score_total'), audit=last.get('status'), error=res.get('error', '')))
            # 次の項目の前に、他の作業が始まっていないか
            if pending:
                w = self.busy_reason()
                if w:
                    code, stop = EXIT_OK, f'{w}、残りは保留にして終了します'
                    break
        for it in pending:                                       # 残りはリースを返す（保留）
            results.append(self.release_result(it, stop[:100]))
            summary['items'].append(dict(依頼ID=it['依頼ID'], status='保留'))
        if results:
            pr = self.push(results)
            summary['push'] = {k: v for k, v in pr.items() if k != 'items'}
            if pr['pending']:
                code = code or EXIT_OUTBOX
                summary['note'] += '結果の送信に失敗しました。控えに保存し、次回の実行で再送します。'
        summary['note'] = (stop + ' ' + summary['note']).strip()
        self.log('run_end', code=code, **{k: v for k, v in summary.items() if k != 'items'}, n_items=len(summary['items']))
        return code, summary

    def status(self):
        gas = self.gas or GasClient(self.cfg.url, self.cfg.token)
        r = gas.call('queue_status')
        return dict(remote=r, outbox_pending=len(self.outbox()), lock=self.lock.info())


# ---------------------------------------------------------------- CLI entry
def cli(sub, dd, env=None, demo=False, out=print):
    env = dict(os.environ if env is None else env)
    try:
        rn = Runner(dd, env, demo=demo)
        if sub == 'preflight':
            pf = rn.preflight()
            out(json.dumps(redact(dict(ok=pf['ok'], code=pf['code'], problems=pf['problems'], info=pf['info'])), ensure_ascii=False, indent=1, default=str))
            for p in pf['problems']:
                print('NG: ' + p, file=sys.stderr)
            if pf['ok']:
                print('OK: 実行できます。' + pf['info']['usage_credits_reminder'], file=sys.stderr)
            return pf['code']
        if sub == 'status':
            out(json.dumps(redact(rn.status()), ensure_ascii=False, indent=1, default=str))
            return EXIT_OK
        code, summary = rn.run()
        out(json.dumps(redact(summary), ensure_ascii=False, indent=1, default=str))
        if summary.get('refused'):
            for p in summary['problems']:
                print('NG: ' + p, file=sys.stderr)
        elif code == EXIT_USAGE_LIMIT:
            print('利用上限に達したため停止しました。未完了の依頼は「未処理」に戻しました。上限が回復した後に、queue-run.bat をもう一度ダブルクリックしてください（続きを処理します）。'
                  + (f'（{summary.get("reset")}）' if summary.get('reset') else ''), file=sys.stderr)
        print('※ 追加使用量（usage credits）はOFFのままにしてください。', file=sys.stderr)
        return code
    except GasError as e:
        print(f'キューの通信エラー：{e}', file=sys.stderr)
        return EXIT_ERROR
