// setup-gas.mjs の補助（引数の引用と、clasp を起動するための組み立て）。単体テスト：test-lib.mjs
// 方針：shell:true は使わない。Windows では cmd.exe /d /s /c "clasp 引数…" を verbatim で渡し、引数は自分で引用する。

/** Windows（cmd.exe）向けに1つの引数を引用する。空白・日本語は "…" で囲む。
 *  cmd.exe で安全に引用できない文字（" % 改行）を含む引数は、誤動作を防ぐため拒否する（本ツールが渡す値は、名前・ID・パスだけ） */
export function quoteWinArg(a) {
  const s = String(a);
  if (/["%\r\n\0]/.test(s)) throw new Error('引用できない文字（" % 改行）を含む引数です: ' + JSON.stringify(s));
  if (s === '') return '""';
  return /[\s&|<>^()!,;=]|[^\x20-\x7e]/.test(s) ? '"' + s + '"' : s;
}

/** POSIX シェル向けの表示用の引用（実行は shell なしで配列のまま渡すので、表示だけに使う） */
export function quotePosixArg(a) {
  const s = String(a);
  return /^[A-Za-z0-9_\/:.,=@+-]+$/.test(s) ? s : "'" + s.replace(/'/g, "'\\''") + "'";
}

/** 画面に出す「実際に実行されるコマンド」 */
export function formatCommand(args, platform = process.platform) {
  const q = platform === 'win32' ? quoteWinArg : quotePosixArg;
  return ['clasp'].concat(args.map(q)).join(' ');
}

/** spawnSync に渡す { file, args, options }。shell は使わない */
export function claspSpawn(args, platform = process.platform, env = process.env) {
  if (platform === 'win32') {
    // clasp は clasp.cmd（バッチ）。cmd.exe /d /s /c "…" で起動する。/s で最外側の " だけが外される
    return { file: env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', '"' + formatCommand(args, platform) + '"'], options: { windowsVerbatimArguments: true } };
  }
  return { file: 'clasp', args: args.slice(), options: {} };
}
