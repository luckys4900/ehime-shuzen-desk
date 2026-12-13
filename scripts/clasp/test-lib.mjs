// node scripts/clasp/test-lib.mjs  … 引数の引用の単体テスト（Google に接続しない）
import assert from 'node:assert/strict';
import { quoteWinArg, quotePosixArg, formatCommand, claspSpawn } from './lib.mjs';

// 空白・日本語・全角括弧
assert.equal(quoteWinArg('--type'), '--type');
assert.equal(quoteWinArg('愛媛修繕デスク 受付（公開）'), '"愛媛修繕デスク 受付（公開）"');
assert.equal(quoteWinArg('【テスト】愛媛修繕デスク 管理画面'), '"【テスト】愛媛修繕デスク 管理画面"');
assert.equal(quoteWinArg('C:\\Users\\a b\\x'), '"C:\\Users\\a b\\x"');
assert.equal(quoteWinArg('日本語'), '"日本語"');                // 非ASCIIは常に囲む（コードページ依存を避ける）
assert.equal(quoteWinArg(''), '""');
assert.equal(quoteWinArg('a&b'), '"a&b"');                       // cmd のメタ文字は囲む
// 引用できないものは拒否（誤動作より失敗を選ぶ）
for (const bad of ['a"b', '50%', 'x\ny']) assert.throws(() => quoteWinArg(bad), /引用できない/);
// POSIX
assert.equal(quotePosixArg('a b'), "'a b'");
assert.equal(quotePosixArg("it's"), "'it'\\''s'");
assert.equal(quotePosixArg('--rootDir'), '--rootDir');
assert.equal(quotePosixArg('../../dist-gas/x'), '../../dist-gas/x');
// 組み立て：Windows は shell なし・cmd.exe に verbatim で1本の文字列、他は配列のまま
const args = ['create', '--type', 'standalone', '--title', '【テスト】愛媛修繕デスク 受付（公開）', '--rootDir', '../../../dist-gas/intake'];
const w = claspSpawn(args, 'win32', { ComSpec: 'C:\\Windows\\System32\\cmd.exe' });
assert.equal(w.file, 'C:\\Windows\\System32\\cmd.exe');
assert.deepEqual(w.args.slice(0, 3), ['/d', '/s', '/c']);
assert.equal(w.args[3], '"clasp create --type standalone --title "【テスト】愛媛修繕デスク 受付（公開）" --rootDir ../../../dist-gas/intake"');
assert.equal(w.options.windowsVerbatimArguments, true);
assert.ok(!('shell' in w.options));
const p = claspSpawn(args, 'linux');
assert.equal(p.file, 'clasp'); assert.deepEqual(p.args, args);   // タイトルは分割されない（配列の1要素）
assert.equal(formatCommand(['push', '--force'], 'win32'), 'clasp push --force');
console.log('OK: test-lib（引用の単体テスト）');
