/**
 * Google Apps Script のサービス（SpreadsheetApp・PropertiesService・LockService・CacheService・GmailApp・DriveApp・Session・Utilities など）を
 * メモリ上で模した実装。Node（vm）でもブラウザでも動く（import / require を使わない・ネットワークを使わない）。
 *
 *   var mock = makeGasMock({ user: 'demo-owner@example.com' });
 *   mock.env      … Code.gs 等を実行するときのグローバル（vm の context に渡す／ブラウザでは window に張る）
 *   mock.state    … すべての状態（JSON にできる。localStorage に保存して復元できる：serializeState / reviveState）
 *   mock.gm       … Gmail の模擬（drafts / threads）。人が送ったことにする humanSend、返信を受け取ったことにする inbound
 *
 * GmailApp に「送信」は存在しない（createDraft・getDraft・getDrafts・getThreadById のみ）。MailApp.sendEmail は送らず、記録するだけ。
 * test-backend.mjs の makeEnv（単一シート前提）の模擬を、複数のスプレッドシート（台帳・パートナー用シート）に対応させて移したもの。
 */
(function (root) {
  function makeGasMock(opts) {
    opts = opts || {};
    var state = opts.state || {
      props: {},
      books: {},          // スプレッドシートID -> { hdr: {シート名: 見出し行}, rows: {シート名: [行]}, grids: {シート名: [[...]]} }
      gm: { drafts: {}, threads: {}, seq: 0 },
      files: [], trashed: [], mails: [], shares: [], cache: {}, formulas: [], folders: {},
      user: opts.user || 'demo-owner@example.com', own: opts.own || opts.user || 'demo-owner@example.com', clock: null
    };
    if (opts.user && !opts.state) { state.user = opts.user; state.own = opts.own || opts.user; }
    if (opts.sharedBooks) state.books = opts.sharedBooks;      // 別のスクリプト（パートナー用）が、同じスプレッドシートを自分の権限で開く
    var knownIds = opts.sheetIds || ['sheet1'];
    if (opts.sheetIdsRef) knownIds = opts.sheetIdsRef;     // 配列を共有して、あとから増えたシートIDも開けるようにする
    knownIds.forEach(function (id) { book(id); });
    var gm = state.gm;

    function book(id) {
      if (!state.books[id]) state.books[id] = { hdr: {}, rows: {}, grids: {} };
      return state.books[id];
    }
    function nowD() { return state.clock ? new Date(state.clock) : new Date(); }
    function p2(n) { return String(n).padStart(2, '0'); }
    // 実際の Sheets（USER_ENTERED 相当）に近づけた型変換：' 始まりは文字列、数字だけは数値、= + - @ 始まりは数式、日時らしい文字列は Date
    function conv(x) {
      if (typeof x !== 'string') return x;
      if (x.charAt(0) === "'") return x.slice(1);
      if (/^[+-]?\d+(\.\d+)?$/.test(x)) return Number(x);
      if (/^[+-]?[\d,]+(\.\d+)?%?$/.test(x)) return Number(x.replace(/[,%]/g, '')) / (x.slice(-1) === '%' ? 100 : 1);
      if (/^(true|false)$/i.test(x.trim())) return x.trim().toLowerCase() === 'true';
      if (/^\s*[=+\-@]/.test(x)) { state.formulas.push(x); return { formula: x }; }
      if (/^\d{1,2}[\/-]\d{1,2}$/.test(x) || /^\d{1,2}:\d{2}(:\d{2})?$/.test(x)) return new Date(Date.UTC(2026, 0, 2));
      var dm = /^(\d{4})\/(\d{1,2})\/(\d{1,2})(?: (\d{1,2}):(\d{2}):(\d{2}))?$/.exec(x);
      if (dm) return new Date(Date.UTC(+dm[1], dm[2] - 1, +dm[3], +(dm[4] || 0) - 9, +(dm[5] || 0), +(dm[6] || 0)));
      return x;
    }
    function mkSheet(b, n) {
      if (b.grids[n]) {
        var g = b.grids[n];
        return {
          clear: function () { g.length = 0; }, setFrozenRows: function () {}, getLastRow: function () { return g.length; }, getLastColumn: function () { return (g[0] || []).length; },
          getDataRange: function () { return { getValues: function () { return g; } }; },
          getRange: function (r, c) { return { setValues: function (v) { v.forEach(function (row, i) { g[r - 1 + i] = row.map(conv); }); }, setFontWeight: function () {} }; }
        };
      }
      return {
        appendRow: function (r) { if (b.hdr[n] === undefined) b.hdr[n] = r.slice(); else b.rows[n].push(r.map(conv)); },
        getLastRow: function () { return b.rows[n].length + 1; },
        setFrozenRows: function () {},
        deleteRow: function (r) { b.rows[n].splice(r - 2, 1); },
        getLastColumn: function () { return (b.hdr[n] || []).length; },
        getDataRange: function () { return { getValues: function () { return [b.hdr[n]].concat(b.rows[n]); } }; },
        getRange: function (r, c, nr, nc) {
          nr = nr || 1; nc = nc || 1;
          return {
            getValues: function () { var out = []; for (var i = 0; i < nr; i++) out.push((r + i === 1 ? b.hdr[n] : b.rows[n][r + i - 2] || []).slice(c - 1, c - 1 + nc)); return out; },
            setValues: function (v) { v.forEach(function (row, i) { row.forEach(function (x, j) { put(r + i, c + j, x, true); }); }); },
            setValue: function (x) { put(r, c, x, false); },
            setDataValidation: function () {}
          };
        }
      };
      function put(r, c, x, raw) {
        if (r === 1) { b.hdr[n][c - 1] = x; return; }
        var row = b.rows[n][r - 2];
        while (row.length < c) row.push('');
        row[c - 1] = raw && typeof x !== 'string' ? x : conv(x);
      }
    }

    // ---- Drive ----
    function mkFolder(id) {
      return {
        getId: function () { return id; }, getName: function () { return id; }, getUrl: function () { return 'https://drive.example.com/folders/' + id; },
        createFolder: function (name) { state.folders[name] = id; var f = mkFolder(name); f.createFile = function (blob) { state.files.push({ folder: name, name: blob && blob.name, type: blob && blob.type }); }; return f; },
        setTrashed: function () { state.trashed.push(id); },
        addViewer: function (e) { state.shares.push({ folder: id, role: 'viewer', email: e }); return this; },
        addEditor: function (e) { state.shares.push({ folder: id, role: 'editor', email: e }); return this; },
        getParents: function () { var pid = id === 'folder1' ? 'drive-root' : (state.folders[id] || 'someone-elses-folder'); var used = false; return { hasNext: function () { return !used; }, next: function () { used = true; return mkFolder(pid); } }; }
      };
    }

    // ---- Gmail（送信は存在しない）----
    function mkMsg(th, m) {
      return {
        getId: function () { return m.id; }, getFrom: function () { return m.from; }, getTo: function () { return m.to || ''; }, getSubject: function () { return m.subject; },
        getDate: function () { return m.date; }, getPlainBody: function () { return m.body; }, isDraft: function () { return !!m.draft; }, getThread: function () { return mkThread(th); }
      };
    }
    function mkThread(th) {
      return {
        getId: function () { return th.id; },
        getMessages: function () { return th.messages.map(function (m) { return mkMsg(th, m); }); },
        createDraftReply: function (body) { return newDraft(th, { from: state.own, to: '', subject: 'Re: ' + (th.messages[0] && th.messages[0].subject), body: body }); }
      };
    }
    function newDraft(th, m) {
      var id = 'dr' + (++gm.seq);
      var msg = { id: 'm' + (++gm.seq), draft: true, date: nowD() };
      Object.keys(m).forEach(function (k) { msg[k] = m[k]; });
      th.messages.push(msg); gm.drafts[id] = { id: id, threadId: th.id, msgId: msg.id };
      return mkDraft(id);
    }
    function draftRec(id) { var d = gm.drafts[id]; if (!d) throw new Error('Invalid draft id'); var th = gm.threads[d.threadId]; return { d: d, th: th, msg: th.messages.filter(function (x) { return x.id === d.msgId; })[0] }; }
    function mkDraft(id) {
      return {
        getId: function () { return id; },
        getMessage: function () { var r = draftRec(id); return mkMsg(r.th, r.msg); },
        deleteDraft: function () { var r = draftRec(id); delete gm.drafts[id]; r.th.messages = r.th.messages.filter(function (x) { return x !== r.msg; }); }
      };
    }
    // 人が Gmail で送った（下書きが送信済みになった）ことにする。画面の「送信」ではなく、デモ・テストの操作
    gm.humanSend = function (draftId, date) { var r = draftRec(draftId); r.msg.draft = false; r.msg.date = date || nowD(); delete gm.drafts[draftId]; return r.msg.id; };
    // 先方からの返信が届いたことにする
    gm.inbound = function (threadId, o) { var th = gm.threads[threadId]; var m = { id: 'm' + (++gm.seq), from: o.from, to: state.own, subject: o.subject || 'Re: x', body: o.body, date: o.date || nowD() }; th.messages.push(m); return m.id; };

    var locked = false;
    var env = {
      Session: {
        getActiveUser: function () { return { getEmail: function () { return state.user; } }; },
        getEffectiveUser: function () { return { getEmail: function () { return state.own; } }; }
      },
      GmailApp: {
        createDraft: function (to, subject, body) { var th = { id: 'th' + (++gm.seq), messages: [] }; gm.threads[th.id] = th; return newDraft(th, { from: state.own, to: to, subject: subject, body: body }); },
        getDraft: function (id) { draftRec(id); return mkDraft(id); },
        getDrafts: function () { if (gm.draftsFail) throw new Error('Service unavailable'); return Object.keys(gm.drafts).map(mkDraft); },
        getThreadById: function (id) { return gm.threads[id] ? mkThread(gm.threads[id]) : null; },
        getUserLabelByName: function () { return null; }
      },
      console: { error: function () {}, warn: function () {}, log: function () {} },
      PropertiesService: { getScriptProperties: function () { return {
        getProperty: function (k) { return Object.prototype.hasOwnProperty.call(state.props, k) ? state.props[k] : null; },
        setProperty: function (k, v) { state.props[k] = String(v); },
        deleteProperty: function (k) { delete state.props[k]; }
      }; } },
      LockService: { getScriptLock: function () { return {
        waitLock: function () { if (locked) throw new Error('lock is already held'); locked = true; },
        releaseLock: function () { locked = false; }
      }; } },
      Utilities: {
        formatDate: function (d, tz, f) {
          var j = new Date(d.getTime() + 9 * 3600e3);
          var map = { yyyy: j.getUTCFullYear(), MM: p2(j.getUTCMonth() + 1), M: j.getUTCMonth() + 1, dd: p2(j.getUTCDate()), d: j.getUTCDate(), HH: p2(j.getUTCHours()), mm: p2(j.getUTCMinutes()), ss: p2(j.getUTCSeconds()) };
          return f.replace(/yyyy|MM|dd|HH|mm|ss|M|d/g, function (t) { return map[t]; });
        },
        base64Decode: function (b) { if (!/^[A-Za-z0-9+/=\s]+$/.test(b)) throw new Error('Invalid base64'); var s = typeof atob === 'function' ? atob(b.replace(/\s/g, '')) : Buffer.from(b, 'base64').toString('binary'); var a = []; for (var i = 0; i < s.length; i++) a.push(s.charCodeAt(i)); return a; },
        newBlob: function (bytes, type, name) { return { bytes: bytes, type: type, name: name }; },
        getUuid: function () { return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) { var r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16); }); }
      },
      SpreadsheetApp: {
        openById: function (id) {
          if (knownIds.indexOf(id) < 0) throw new Error('No spreadsheet with id ' + id);
          var b = book(id);
          return {
            getId: function () { return id; },
            getSheetByName: function (n) { return b.hdr[n] !== undefined || b.grids[n] ? mkSheet(b, n) : null; },
            insertSheet: function (n) { b.rows[n] = []; if (n === 'TODAY_ACTIONS') b.grids[n] = []; return mkSheet(b, n); }
          };
        },
        newDataValidation: function () { return { requireValueInList: function () { return this; }, build: function () { return {}; } }; },
        getUi: function () { throw new Error('UI is not available in this environment'); },
        getActiveSpreadsheet: function () { return env.SpreadsheetApp.openById(knownIds[0]); }
      },
      DriveApp: { getFolderById: function (id) { return mkFolder(id); }, createFolder: function (name) { return mkFolder(name); } },
      MailApp: { sendEmail: function (m) { state.mails.push(m); } },
      CacheService: { getScriptCache: function () { return { get: function (k) { return k in state.cache ? state.cache[k] : null; }, put: function (k, v) { state.cache[k] = String(v); } }; } },
      ContentService: { MimeType: { JSON: 'json' }, createTextOutput: function (t) { return { text: t, setMimeType: function () { return this; } }; } },
      HtmlService: {
        XFrameOptionsMode: { ALLOWALL: 'ALLOWALL' },
        createHtmlOutput: function (h) { return makeHtml(h, null); },
        createHtmlOutputFromFile: function (n) { return makeHtml('', n); }
      }
    };
    function makeHtml(content, file) { var o = { content: content, file: file, title: '', metas: [] }; o.setTitle = function (t) { o.title = t; return o; }; o.addMetaTag = function (n, c) { o.metas.push([n, c]); return o; }; o.setXFrameOptionsMode = function () { return o; }; return o; }

    // ---- 補助（テスト・デモ用） ----
    function table(sheetName, id) { var b = book(id || knownIds[0]); return { hdr: b.hdr[sheetName], rows: b.rows[sheetName] }; }
    // 見出しの名前で1行足す（型変換なし・Code.gs を通さない。デモの初期データ用）。値は Date / 数値 / 文字列
    function seedRow(sheetName, obj, id) {
      var b = book(id || knownIds[0]);
      if (b.hdr[sheetName] === undefined) throw new Error('no sheet ' + sheetName);
      b.rows[sheetName].push(b.hdr[sheetName].map(function (h) { return obj[h] === undefined ? '' : obj[h]; }));
    }
    function snapshot() { return serializeState(state); }
    return { env: env, state: state, gm: gm, table: table, seedRow: seedRow, snapshot: snapshot, book: book, nowD: nowD };
  }

  // 状態の保存・復元（Date を壊さない JSON）
  function serializeState(state) {
    return JSON.stringify(state, function (k, v) {
      if (this[k] instanceof Date) return { $date: this[k].getTime() };
      return v;
    });
  }
  function reviveState(text) {
    return JSON.parse(text, function (k, v) { return v && typeof v === 'object' && typeof v.$date === 'number' && Object.keys(v).length === 1 ? new Date(v.$date) : v; });
  }

  root.makeGasMock = makeGasMock; root.serializeGasState = serializeState; root.reviveGasState = reviveState;
})(typeof globalThis !== 'undefined' ? globalThis : this);
