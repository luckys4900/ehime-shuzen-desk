"""Capability config (capability.json in LEAD_DATA_DIR). Trade states: confirmed / voice / unconfirmed.

{"trades": {"一般的な建物修繕": "confirmed", ...}, "core_areas": [...], "case_areas": [...],
 "qualifications_held": ["建設業許可", ...], "unstated_qualifications_ok": false}
"""
import hashlib
import json
import os

from .common import read_json
from .keywords import CASE_AREAS, CORE_AREAS

DEFAULT = dict(
    trades={'一般的な建物修繕': 'confirmed', '内装': 'confirmed', '外壁修繕': 'confirmed', '屋根': 'voice', '小修繕': 'voice'},
    core_areas=CORE_AREAS, case_areas=CASE_AREAS, qualifications_held=[], unstated_qualifications_ok=False)


class Capability:
    def __init__(self, dd=None):
        cfg = dict(DEFAULT)
        if dd:
            cfg.update(read_json(os.path.join(dd, 'capability.json'), {}))
        self.cfg = cfg

    def digest(self):
        """Hash of the settings that decide the gates (part of a proposal's input fingerprint)."""
        return hashlib.sha256(json.dumps(self.cfg, ensure_ascii=False, sort_keys=True).encode('utf-8')).hexdigest()[:16]

    def trade_state(self, trade):
        return self.cfg['trades'].get(trade, 'unconfirmed')

    def match_trades(self, trades):
        """-> (status 'pass'|'pending', note). pass only when every detected trade is confirmed."""
        if not trades:
            return 'pending', '工種を特定できない'
        bad = [f'{t}={self.trade_state(t)}' for t in trades if self.trade_state(t) != 'confirmed']
        return ('pass', '') if not bad else ('pending', ' / '.join(bad))

    def match_area(self, area):
        if not area:
            return 'pending', 'エリア不明'
        if area in self.cfg['core_areas']:
            return 'pass', ''
        if area in self.cfg['case_areas']:
            return 'pending', f'{area}は個別判断'
        return 'pending', f'{area}はエリア未確認'
