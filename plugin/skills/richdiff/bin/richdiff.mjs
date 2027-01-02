#!/usr/bin/env node
// richdiff — md / html などの文書の変更を、ブラウザ (live-web-diff-tool) で見せる CLI。
//
// 依存パッケージはゼロ。node_modules は作らない。使う API も
// node:http / node:fs / node:path / node:os / node:crypto (randomUUID) /
// node:child_process / node:url くらいまでにとどめている（Node 18 でも動く古い形の API）。
// 新しい構文・新しい API には手を出さない、というのがこのファイルの制約。

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as http from 'node:http';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// --version の出力はここ。値は plugin/build.mjs が plugin.json の version から
// 書き込むので、手で直さない（行の形も変えない）。
const VERSION = '1.49.1';

// Node の下限。18 を下回ったら動かさない。
// 18 と 20 はサポート切れなので --help / README では 22 以上を勧めるが、
// 実装が古い API しか使っていない以上、下限自体を上げる必要はない。
const MIN_NODE_MAJOR = 18;
const RECOMMENDED_NODE_MAJOR = 22;

const HELP_TEXT = `richdiff v${VERSION} — md / html の変更をブラウザで見せる

使い方:
  richdiff --proposed <path>=<新内容ファイル> [--proposed ...]
  richdiff --git [<path>...]
  richdiff --git --rev <ref> [<path>...]
  richdiff --pair <変更前ファイル> <変更後ファイル> [--pair ...]
  richdiff --manifest <manifest.json>

オプション:
  --view auto|text|markdown|html   表示方法（既定 auto。拡張子から判定）
  --port <n>                       ポート番号（既定は毎回空きポートを探す）
  --no-open                        ブラウザを開かず URL だけ出す
  --scripts                        文書が使う別ファイルの JavaScript も読み込む（既定は
                                   読み込まない。信頼できる文書だけで使う）
  --server-timeout <秒>            無操作でサーバが終了するまでの秒数（既定 1800。
                                   スリープしていた時間は数えない）
  --version                        バージョンを表示
  --help                           このヘルプを表示

--git のパス:
  実行したフォルダから指定する。フォルダは中の変更ファイル全部。省略するとリポジトリ全体。
  名前の変更は「旧 → 新」として追う（新しい方が git に追加されていなければ削除と新規）。

--manifest の形式（パスは実行したフォルダから。beforeFile を省くと新規のファイル）:
  [{ "label": "表示名", "beforeFile": "変更前", "afterFile": "変更後" }]

表示について:
  変更の前後が同じファイルは表示せず、名前を標準エラーに出す。
  文字コードは BOM、UTF-8、ISO-2022-JP、Shift_JIS、EUC-JP を判定する。改行コード
  （CRLF と LF）の違いは差分にしない。画像・PDF・圧縮ファイル・バイナリ・
  サブモジュールは表示せず、名前を標準エラーに出す。
  相対パスの画像・CSS・フォントは文書の場所を基準に読み込む（前後で同じ現在の版。
  / で始まるパスと . で始まる名前は読み込まない）。

必要なもの: Node.js ${MIN_NODE_MAJOR} 以上（Node ${RECOMMENDED_NODE_MAJOR} 以上を推奨。
18 と 20 はサポートが切れているため）。依存パッケージはありません。

例:
  richdiff --git
  richdiff --git src/foo.md src/bar.html
  richdiff --pair before.md after.md
  richdiff --proposed docs/spec.md=/tmp/spec.new.md --no-open
`;

// ---- Node バージョン判定 -----------------------------------------------
// テストではわざと古い Node を用意する代わりに、この関数を直接呼んで確かめてよい。
export function checkNodeVersion(versionString) {
  const m = /^v(\d+)\./.exec(versionString || '');
  const major = m ? parseInt(m[1], 10) : 0;
  if (!m || major < MIN_NODE_MAJOR) {
    return {
      ok: false,
      message:
        `richdiff の実行には Node.js ${MIN_NODE_MAJOR} 以上が必要です` +
        `（現在: ${versionString || '不明'}）。Node ${RECOMMENDED_NODE_MAJOR} 以上を推奨します。`,
    };
  }
  return { ok: true };
}

// ---- view / lang の判定 --------------------------------------------------
// text 表示のとき Monaco へ渡す言語 id。わからないものは plaintext に落とす。
const EXT_TO_LANG = {
  '.json': 'json',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.jsx': 'javascript',
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.py': 'python',
  '.css': 'css',
  '.scss': 'scss',
  '.less': 'less',
  '.xml': 'xml',
  '.sh': 'shell',
  '.bash': 'shell',
  '.go': 'go',
  '.rs': 'rust',
  '.java': 'java',
  '.c': 'c',
  '.h': 'c',
  '.cpp': 'cpp',
  '.cc': 'cpp',
  '.hpp': 'cpp',
  '.cs': 'csharp',
  '.php': 'php',
  '.rb': 'ruby',
  '.sql': 'sql',
  '.toml': 'toml',
  '.ini': 'ini',
  '.txt': 'plaintext',
  // 開くときはテキスト表示。プレビューを押したときに Markdown として読めるよう、言語だけ合わせる
  '.mdx': 'markdown',
  '.mdc': 'markdown',
  '.qmd': 'markdown',
  '.rmd': 'markdown',
  '.mdown': 'markdown',
  '.mkd': 'markdown',
};

export function inferLangFromExt(ext) {
  return EXT_TO_LANG[ext.toLowerCase()] || 'plaintext';
}

// ラベル（＝ファイルの見せかけ上のパス）の拡張子から、素の view / lang を決める。
// --view で強制されるのは view だけで、lang は常にこの表から決まる
// （text 表示に切り替わっても、Monaco のハイライトは元の言語のままにしたいため）。
export function naturalViewAndLang(label) {
  const ext = path.extname(label).toLowerCase();
  if (ext === '.md' || ext === '.markdown') return { view: 'markdown', lang: 'markdown' };
  if (ext === '.html' || ext === '.htm') return { view: 'html', lang: 'html' };
  return { view: 'text', lang: inferLangFromExt(ext) };
}

export function resolveFile(entry, forcedView) {
  // 名前の変更は label が「旧 → 新」になるので、種類は新しいパス (entry.path) で決める
  const { view, lang } = naturalViewAndLang(entry.path || entry.label);
  return {
    label: entry.label,
    before: entry.before,
    after: entry.after,
    view: forcedView && forcedView !== 'auto' ? forcedView : view,
    lang,
  };
}

// ---- 引数パース ----------------------------------------------------------
export function parseArgs(argv) {
  const opts = {
    mode: null,
    modes: new Set(),
    proposedPairs: [],
    gitPaths: [],
    gitRev: 'HEAD',
    gitRevExplicit: false,
    pairs: [],
    manifestFile: null,
    view: 'auto',
    port: null,
    noOpen: false,
    scripts: false,
    serverTimeoutSec: 1800,
    help: false,
    version: false,
    // 親から切り離してサーバだけを動かすための内部モード。利用者は指定しない。
    internalServe: false,
    payloadFile: null,
  };

  let i = 0;
  while (i < argv.length) {
    const a = argv[i];
    if (a === '--help' || a === '-h') {
      opts.help = true;
      i += 1;
    } else if (a === '--version' || a === '-v') {
      opts.version = true;
      i += 1;
    } else if (a === '--proposed') {
      const v = argv[i + 1];
      if (v === undefined) throw new Error('--proposed には <path>=<新内容ファイル> が必要です');
      const eq = v.indexOf('=');
      if (eq < 0) throw new Error(`--proposed の指定が不正です（<path>=<新内容ファイル> の形で）: ${v}`);
      opts.proposedPairs.push({ path: v.slice(0, eq), newFile: v.slice(eq + 1) });
      opts.mode = 'proposed';
      opts.modes.add('proposed');
      i += 2;
    } else if (a === '--git') {
      opts.mode = 'git';
      opts.modes.add('git');
      i += 1;
    } else if (a === '--rev') {
      const v = argv[i + 1];
      if (v === undefined) throw new Error('--rev には ref が必要です');
      if (opts.gitRevExplicit) throw new Error('--rev は 1 つだけ指定してください');
      opts.gitRev = v;
      opts.gitRevExplicit = true;
      i += 2;
    } else if (a === '--pair') {
      const before = argv[i + 1];
      const after = argv[i + 2];
      if (before === undefined || after === undefined) {
        throw new Error('--pair には <変更前> <変更後> の 2 つが必要です');
      }
      opts.pairs.push([before, after]);
      opts.mode = 'pair';
      opts.modes.add('pair');
      i += 3;
    } else if (a === '--manifest') {
      const v = argv[i + 1];
      if (v === undefined) throw new Error('--manifest には json ファイルが必要です');
      if (opts.manifestFile !== null) throw new Error('--manifest は 1 つだけ指定してください');
      opts.manifestFile = v;
      opts.mode = 'manifest';
      opts.modes.add('manifest');
      i += 2;
    } else if (a === '--view') {
      const v = argv[i + 1];
      if (!['auto', 'text', 'markdown', 'html'].includes(v)) {
        throw new Error(`--view は auto|text|markdown|html のいずれかです: ${v}`);
      }
      opts.view = v;
      i += 2;
    } else if (a === '--port') {
      const v = argv[i + 1];
      const n = /^\d+$/.test(v) ? Number(v) : 0;
      if (n <= 0 || n > 65535) throw new Error(`--port の値が不正です: ${v}`);
      opts.port = n;
      i += 2;
    } else if (a === '--no-open') {
      opts.noOpen = true;
      i += 1;
    } else if (a === '--scripts') {
      opts.scripts = true;
      i += 1;
    } else if (a === '--server-timeout') {
      const v = argv[i + 1];
      const n = /^\d+$/.test(v) ? Number(v) : 0;
      if (n <= 0) throw new Error(`--server-timeout の値が不正です: ${v}`);
      opts.serverTimeoutSec = n;
      i += 2;
    } else if (a === '--__internal-serve') {
      opts.internalServe = true;
      i += 1;
    } else if (a === '--payload-file') {
      opts.payloadFile = argv[i + 1];
      i += 2;
    } else if (opts.mode === 'git' && !a.startsWith('-')) {
      opts.gitPaths.push(a);
      i += 1;
    } else {
      throw new Error(`不明な引数です: ${a}`);
    }
  }
  return opts;
}

// ---- 文字コード -----------------------------------------------------------
// 中身を読んでも意味のない拡張子。svg は文字として比べる。
const BINARY_EXT = /\.(png|jpe?g|gif|webp|avif|bmp|ico|tiff?|heic|psd|pdf|zip|t?gz|bz2|xz|7z|rar|jar|docx|xlsx|pptx|woff2?|ttf|otf|eot|mp[34]|mov|wasm|exe|dll|so|dylib)$/i;

// fatal で読めたものだけを返す。ICU の小さい Node にはデコーダが無いので null になる。
function tryDecode(label, buf) {
  try {
    return new TextDecoder(label, { fatal: true }).decode(buf);
  } catch {
    return null;
  }
}

// ICU の Shift_JIS は不正なバイトを外字や制御文字にして通すことがあるので、それは不採用にする
const BROKEN_CHARS = /[\u0080-\u009f\ue000-\uf8ff\ufffd]/;
const countOf = (text, re) => (text.match(re) || []).length;

// 壊れたバイトのある UTF-8 らしいか。正しく読めた ASCII 外の文字が、読めなかった分より多ければそう見る。
// Shift_JIS や EUC-JP の本文も一部は 2 バイトの UTF-8 として読めてしまうので、2 バイトの文字は
// 前後が ASCII のもの（欧文の é など）だけを数え、未割り当てと私用領域の文字は読めなかった側に入れる。
function looksUtf8(text) {
  const chars = Array.from(text);
  let good = 0;
  let bad = 0;
  chars.forEach((c, i) => {
    if (c <= '\x7f') return;
    if (c === '\ufffd' || /[\p{Cn}\p{Co}]/u.test(c)) bad += 1;
    else if (c >= '\u0800' || !(chars[i - 1] > '\x7f' || chars[i + 1] > '\x7f')) good += 1;
  });
  return good > bad;
}

// 戻り値は { text, encoding, lossy }。文字ではないもの（NUL を含むなど）は null。
export function decodeBytes(buf) {
  const utf8 = (body, name) => {
    const text = body.toString('utf8');
    return Buffer.from(text, 'utf8').equals(body)
      ? { text, encoding: name, lossy: false }
      : { text, encoding: name, lossy: true };
  };
  const head = buf.subarray(0, 4).toString('hex');
  if (head.startsWith('efbbbf')) return utf8(buf.subarray(3), 'UTF-8 (BOM)');
  if (head === 'fffe0000' || head === '0000feff') return null; // UTF-32
  if (head.startsWith('fffe') || head.startsWith('feff')) {
    const le = head.startsWith('fffe');
    const body = Buffer.from(buf.subarray(2, buf.length - (buf.length % 2)));
    if (!le) body.swap16();
    return { text: body.toString('utf16le'), encoding: le ? 'UTF-16LE' : 'UTF-16BE', lossy: buf.length % 2 === 1 };
  }
  if (buf.includes(0) || buf.subarray(0, 5).toString('latin1') === '%PDF-') return null;
  const ascii = buf.every((b) => b < 0x80);
  // ISO-2022-JP は 7 ビットだけなので UTF-8 としても通る。先に見る。
  if (ascii && (buf.includes('\x1b$B') || buf.includes('\x1b$@'))) {
    const text = tryDecode('iso-2022-jp', buf);
    if (text !== null) return { text, encoding: 'ISO-2022-JP', lossy: false };
  }
  const asUtf8 = utf8(buf, ascii ? 'ASCII' : 'UTF-8');
  if (!asUtf8.lossy || looksUtf8(asUtf8.text)) return asUtf8;
  // 両方で読めたら、半角カナが少ない方（同じなら、かなが多い方）を採る
  const found = [['shift_jis', 'Shift_JIS'], ['euc-jp', 'EUC-JP']]
    .map(([label, encoding]) => ({ text: tryDecode(label, buf), encoding, lossy: false }))
    .filter((c) => c.text !== null && !BROKEN_CHARS.test(c.text))
    .sort((a, b) => countOf(a.text, /[\uff61-\uff9f]/g) - countOf(b.text, /[\uff61-\uff9f]/g)
      || countOf(b.text, /[\u3041-\u30ff]/g) - countOf(a.text, /[\u3041-\u30ff]/g));
  return found[0] || { text: asUtf8.text, encoding: 'UTF-8', lossy: true };
}

// 名前の中の改行などで 1 行のメッセージが崩れないようにする
const shown = (name) => String(name).replace(/[\x00-\x1f\x7f]/g, (c) => JSON.stringify(c).slice(1, -1));
const note = (message) => process.stderr.write(`注意: ${message}\n`);

// 読み込んだバイト列を画面に出す文字列にする。出せないものは null、前後が同じで出さないものは 'same'。
function toTexts(entry) {
  const name = shown(entry.label);
  const skip = (why) => {
    note(`${name} は${why}ので表示しません。`);
    return null;
  };
  if ([entry.path, entry.oldPath || entry.path].some((p) => BINARY_EXT.test(p))) return skip('画像・PDF・圧縮ファイルなどな');
  const sides = [entry.before, entry.after].map((buf) => (buf === null ? null : decodeBytes(buf)));
  if ((entry.before !== null && !sides[0]) || (entry.after !== null && !sides[1])) return skip('文字のファイルではない');
  const [b, a] = sides;
  const isPointer = (side) => !!side && side.text.startsWith('version https://git-lfs.github.com/spec/');
  if (isPointer(b) && !isPointer(a)) return skip('変更前が Git LFS のポインタな');

  if (sides.some((s) => s && s.lossy)) {
    note(`${name} に読めないバイトがあります。U+FFFD に置き換えて表示します（その部分の違いは見えないことがあります）。`);
  }
  if (b && a) {
    const same = b.encoding === a.encoding
      || (b.encoding === 'ASCII' && !a.encoding.startsWith('UTF-16'))
      || (a.encoding === 'ASCII' && !b.encoding.startsWith('UTF-16'));
    if (!same) note(`${name} は文字コードが違います（${b.encoding} → ${a.encoding}）。文字として比べます。`);
  }
  const other = sides.find((s) => s && /JIS|EUC/.test(s.encoding));
  if (other && !(b && a && b.encoding !== a.encoding)) note(`${name} は文字コード ${other.encoding} として読みました。`);

  // 改行コードは比べない（autocrlf などで全行が違って見えるのを防ぐ）
  const [before, after] = sides.map((s) => (s ? s.text.replace(/\r\n/g, '\n') : ''));
  if (b && a && before === after && b.text !== a.text) note(`${name} の違いは改行コードだけです。差分には出ません。`);
  // 名前の変更（label が「旧 → 新」）は、中身が同じでも出す
  if (b && a && before === after && entry.label === entry.path) {
    note(`${name} は前後が同じなので表示しません。`);
    return 'same';
  }
  return { label: entry.label, path: entry.path, before, after };
}

// ---- 各モードから files を作る -------------------------------------------
// どのモードも { label, path, oldPath?, before, after, serve } を返す。
// before / after は Buffer（その側にファイルが無ければ null）。
// serve は画像などを探す場所で、ブラウザには渡さない。

function readInput(file, what) {
  try {
    return fs.readFileSync(file);
  } catch (e) {
    throw new Error(`${what}が読めません: ${shown(file)}（${e.code || e.message}）`);
  }
}

const isFile = (p) => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

// まだ無い部分を含んでいてもよい realpath
function realDeep(p) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    const parent = path.dirname(p);
    return parent === p ? p : path.join(realDeep(parent), path.basename(p));
  }
}

const posix = (p) => p.split(path.sep).join('/');
const isOutside = (rel) => rel === '..' || rel.startsWith('../') || path.isAbsolute(rel);

// 文書の画像などを探す基準。リポジトリの中ならその根、外なら文書のフォルダ。
function rootFor(document) {
  const dir = realDeep(path.dirname(path.resolve(document)));
  let existing = dir;
  while (!fs.existsSync(existing) && path.dirname(existing) !== existing) existing = path.dirname(existing);
  try {
    const r = git(existing, ['rev-parse', '--show-toplevel']);
    if (r.status === 0) {
      const root = fs.realpathSync.native(r.stdout.toString().replace(/\r?\n$/, ''));
      const rel = posix(path.relative(root, dir));
      if (!isOutside(rel)) return { root, dir: rel };
    }
  } catch {
    // git が無ければ文書のフォルダを基準にする
  }
  return { root: dir, dir: '' };
}

function serveFor(document, beforeFile) {
  const serve = rootFor(document);
  if (beforeFile && path.dirname(path.resolve(beforeFile)) !== path.dirname(path.resolve(document))) {
    serve.before = rootFor(beforeFile);
  }
  return serve;
}

function buildFromProposed(opts) {
  const seen = new Set();
  return opts.proposedPairs.map(({ path: targetPath, newFile }) => {
    // 対象ファイルへの書き込みは一切しない。読むだけ。
    //
    // 見つからない場合は「これから作るファイル」とみなして変更前を空にする。
    // ただし黙って空にしてはいけない。パスを打ち間違えただけ、あるいは相対パスの
    // 基準となるカレントディレクトリが想定と違っただけのときに、「ファイル全体が
    // 新規追加された」という事実と異なる差分がそのまま表示されてしまうため。
    const key = realDeep(path.resolve(targetPath)).normalize('NFC');
    if (seen.has(key)) throw new Error(`--proposed に同じファイルが二度指定されています: ${shown(targetPath)}`);
    seen.add(key);
    let before = null;
    if (fs.existsSync(targetPath)) {
      before = readInput(targetPath, '対象ファイル');
    } else {
      process.stderr.write(
        `注意: ${targetPath} が見つかりません。新規作成とみなし、変更前を空として表示します。\n` +
        `      相対パスは実行時のカレントディレクトリ（${process.cwd()}）から解決されます。\n`
      );
    }
    const after = readInput(newFile, '新内容ファイル');
    return { label: targetPath, path: targetPath, before, after, serve: serveFor(targetPath) };
  });
}

function buildFromPair(opts) {
  return opts.pairs.map(([beforePath, afterPath]) => {
    const before = readInput(beforePath, '変更前ファイル');
    const after = readInput(afterPath, '変更後ファイル');
    return { label: afterPath, path: afterPath, oldPath: beforePath, before, after, serve: serveFor(afterPath, beforePath) };
  });
}

const MANIFEST_KEYS = ['label', 'beforeFile', 'afterFile'];

function buildFromManifest(opts) {
  const raw = readInput(opts.manifestFile, '--manifest のファイル');
  let list;
  try {
    list = JSON.parse(raw.toString('utf8').replace(/^\ufeff/, ''));
  } catch {
    throw new Error(`--manifest の JSON が壊れています: ${shown(opts.manifestFile)}`);
  }
  if (!Array.isArray(list)) throw new Error('--manifest の JSON はファイルの配列である必要があります');
  return list.map((entry) => {
    const unknown = Object.keys(entry || {}).find((key) => !MANIFEST_KEYS.includes(key));
    if (unknown !== undefined) {
      throw new Error(`--manifest に知らないキーがあります: ${shown(unknown)}（使えるのは ${MANIFEST_KEYS.join('、')}）`);
    }
    if (!entry || typeof entry.label !== 'string' || typeof entry.afterFile !== 'string') {
      throw new Error(`--manifest の各要素には label と afterFile が必要です: ${shown(opts.manifestFile)}`);
    }
    const before = entry.beforeFile ? readInput(entry.beforeFile, '変更前ファイル') : null;
    const after = readInput(entry.afterFile, '変更後ファイル');
    const document = isFile(entry.label) ? entry.label : entry.afterFile;
    return { label: entry.label, path: entry.label, before, after, serve: serveFor(document, entry.beforeFile) };
  });
}

// ---- 動かすプログラム -------------------------------------------------------
// PATH の絶対パスの中からだけ探す。作業フォルダに同じ名前のファイルが置かれていても、
// それは動かさない（Windows は何もしないと作業フォルダを先に見る）。
function onPath(name) {
  for (const entry of (process.env.PATH || '').split(path.delimiter)) {
    const dir = entry.replace(/^"(.*)"$/, '$1');
    if (!path.isAbsolute(dir)) continue;
    const file = path.join(dir, process.platform === 'win32' ? `${name}.exe` : name);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return file;
    } catch {
      // ここには無い
    }
  }
  return null;
}

// ---- git --------------------------------------------------------------------
// 利用者の状態は変えない（読むコマンドだけを使い、index の更新もさせない）。
// パスは文字どおりに扱う（* や : で始まる名前があるため）。
// リポジトリの中に置かれた別のリポジトリの設定は読まない（設定に書かれたプログラムが動くため）。
let gitPath;
function git(cwd, args, input) {
  if (gitPath === undefined) gitPath = onPath('git');
  if (!gitPath) throw new Error('git が見つかりません');
  const r = spawnSync(gitPath, ['-c', 'safe.bareRepository=explicit', ...args], {
    cwd,
    input,
    maxBuffer: Infinity,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_LITERAL_PATHSPECS: '1' },
  });
  if (r.error) {
    throw new Error(`git を実行できませんでした（${r.error.code}）`);
  }
  return r;
}

const firstLine = (buf) => buf.toString('utf8').trim().split('\n')[0];

function gitOut(cwd, args, what, input) {
  const r = git(cwd, args, input);
  if (r.status !== 0) {
    throw new Error(`git ${args[0]} に失敗しました${what ? `（${shown(what)}）` : ''}: ${firstLine(r.stderr) || `終了コード ${r.status}`}`);
  }
  return r.stdout;
}

const zList = (buf) => buf.toString('utf8').split('\0').filter(Boolean);

// その版にあるファイル（パス → mode と blob の id）
function readTree(top, sha) {
  return new Map(zList(gitOut(top, ['ls-tree', '-r', '-z', '--full-tree', sha])).map((item) => {
    const tab = item.indexOf('\t');
    const [mode, , oid] = item.slice(0, tab).split(' ');
    return [item.slice(tab + 1), { mode, oid }];
  }));
}

// index を書き直さないと、更新時刻が変わっただけのファイルも変更として返る。
// 作業ツリーの中身を git と同じ変換（改行コードなど）で id にして、版と同じものを選ぶ。
function unchanged(top, touched) {
  const readable = touched.filter(([name]) => {
    // 1 行に 1 つ渡すので、改行のある名前などは確かめない（変更として残る）
    if (/[\n\r]|^"/.test(name)) return false;
    try {
      fs.accessSync(path.join(top, name), fs.constants.R_OK);
      return fs.lstatSync(path.join(top, name)).isFile();
    } catch {
      return false;
    }
  });
  if (!readable.length) return [];
  const r = git(top, ['hash-object', '--stdin-paths'], readable.map(([name]) => `${name}\n`).join(''));
  if (r.status !== 0) return [];
  const oids = r.stdout.toString().split('\n');
  return readable.filter(([, oid], i) => oids[i] === oid).map(([name]) => name);
}

// rev から作業ツリーまでの変更（新しいパス → { path, oldPath, status, gitlink }）
function readChanges(top, sha, untracked) {
  const changes = new Map();
  // git diff はそのままだと index を書き直すので止める
  const diff = git(top, ['-c', 'diff.autoRefreshIndex=false', 'diff', '--raw', '-z', '-M', '--no-abbrev', '--no-ext-diff', sha, '--']);
  if (diff.status !== 0) throw new Error(`git diff に失敗しました: ${firstLine(diff.stderr)}`);
  if (/rename detection/.test(diff.stderr)) note('ファイルが多いため、git が名前の変更の一部を追えません（削除と新規になります）。');
  const items = zList(diff.stdout);
  const touched = []; // 中身を確かめるもの [パス, 版の中身の id]
  for (let i = 0; i < items.length;) {
    const [oldMode, newMode, oldOid, , code] = items[i].slice(1).split(' ');
    const renamed = code[0] === 'R';
    const oldPath = items[i + 1];
    const filePath = items[i + (renamed ? 2 : 1)];
    i += renamed ? 3 : 2;
    if (code[0] === 'U' && changes.has(filePath)) continue;
    if (code === 'M' && oldMode === newMode && oldMode.startsWith('100')) touched.push([filePath, oldOid]);
    changes.set(filePath, { path: filePath, oldPath, status: code[0], gitlink: oldMode === '160000' || newMode === '160000' });
  }
  for (const filePath of unchanged(top, touched)) changes.delete(filePath);
  for (const name of untracked) {
    // 末尾が / のものは、中にある別のリポジトリ
    const filePath = name.replace(/\/$/, '');
    if (!changes.has(filePath)) changes.set(filePath, { path: filePath, oldPath: filePath, status: '?', gitlink: name !== filePath });
  }
  return changes;
}

// 作業ツリーの中身。ファイルが無ければ null。読めないときは止まる（削除と見せないため）。
// シンボリックリンクは、git が持っているのと同じくリンク先の文字列にする。
function readWork(top, rel) {
  const parts = rel.split('/');
  let p = top;
  try {
    for (let i = 0; i < parts.length; i += 1) {
      p = path.join(p, parts[i]);
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink()) {
        // 途中がリンクなら、その先は同じファイルではない
        return i === parts.length - 1 ? { link: true, data: Buffer.from(fs.readlinkSync(p)) } : null;
      }
      if (i === parts.length - 1) return st.isFile() ? { link: false, data: fs.readFileSync(p) } : null;
    }
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
    throw new Error(`作業ツリーのファイルが読めません: ${shown(rel)}（${e.code}）`);
  }
  return null;
}

// --rev（省略時は HEAD）をコミットの id にする。コミットがまだ無ければ空のツリー。
function resolveRev(top, rev, explicit) {
  if (!rev.startsWith('-')) {
    const r = git(top, ['rev-parse', '--verify', `${rev}^{commit}`]);
    if (r.status === 0) {
      // reflog より古い日時の指定などは、git が警告を出して別のコミットを返す
      const warning = firstLine(r.stderr);
      if (warning) note(`--rev ${shown(rev)}: ${shown(warning)}`);
      return { sha: r.stdout.toString().trim(), unborn: false };
    }
    if (!explicit && git(top, ['symbolic-ref', '-q', 'HEAD']).status === 0) {
      note('コミットがまだありません。すべて新規として表示します。');
      return { sha: gitOut(top, ['hash-object', '-t', 'tree', '--stdin'], '', '').toString().trim(), unborn: true };
    }
  }
  throw new Error(`--rev がコミットを指していません: ${shown(rev)}`);
}

// 版の中身をまとめて読む（id → Buffer）。読めなかった id は入らない。
function readBlobs(top, oids) {
  const blobs = new Map();
  if (!oids.length) return blobs;
  const out = git(top, ['cat-file', '--batch'], oids.map((oid) => `${oid}\n`).join('')).stdout;
  for (let at = 0; at < out.length;) {
    const end = out.indexOf('\n', at);
    if (end < 0) break;
    const [oid, type, size] = out.toString('latin1', at, end).split(' ');
    at = end + 1;
    if (size === undefined) continue; // <id> missing
    const next = at + Number(size);
    if (type === 'blob' && next <= out.length) blobs.set(oid, out.subarray(at, next));
    at = next + 1;
  }
  return blobs;
}

// 指定されたパスを、git が使う「根からの名前」にする
function toRepoPath(top, given, known) {
  const abs = path.resolve(fs.realpathSync.native(process.cwd()), given);
  let rel = posix(path.relative(top, abs));
  if (known.has(rel)) return rel;
  // 途中のリンク、大文字小文字の違いを実際の名前にそろえる。末尾のリンクはたどらない。
  let isLink = false;
  try {
    isLink = fs.lstatSync(abs).isSymbolicLink();
  } catch {
    // 無いファイル
  }
  const real = isLink ? path.join(realDeep(path.dirname(abs)), path.basename(abs)) : realDeep(abs);
  rel = posix(path.relative(top, real));
  if (isOutside(rel)) throw new Error(`リポジトリの外のパスです: ${shown(given)}`);
  if (known.has(rel)) return rel;
  // Unicode の正規化（NFC / NFD）の違い
  const wanted = rel.normalize('NFC');
  for (const name of known) if (name.normalize('NFC') === wanted) return name;
  // git mv を使わずに大文字小文字だけ変えた名前。ディスクの上で同じファイルなら、git の知る名前にする。
  const lower = wanted.toLowerCase();
  for (const name of known) if (name.normalize('NFC').toLowerCase() === lower && sameFile(path.join(top, name), real)) return name;
  return rel;
}

function sameFile(a, b) {
  try {
    const x = fs.statSync(a);
    const y = fs.statSync(b);
    return x.dev === y.dev && x.ino === y.ino;
  } catch {
    return false;
  }
}

function buildFromGit(opts) {
  const found = git(process.cwd(), ['rev-parse', '--show-toplevel']);
  if (found.status !== 0) throw new Error(`--git は git リポジトリの中で実行してください: ${firstLine(found.stderr)}`);
  const top = fs.realpathSync.native(found.stdout.toString().replace(/\r?\n$/, ''));
  const { sha, unborn } = resolveRev(top, opts.gitRev, opts.gitRevExplicit);
  const revName = shown(opts.gitRev);

  const tree = readTree(top, sha);
  const indexed = new Set();
  const skipped = new Set(); // sparse-checkout で作業ツリーに出していないもの
  const assumed = []; // assume-unchanged。git diff は変更を報告しない
  let conflicted = false;
  for (const item of zList(gitOut(top, ['ls-files', '-z', '-v', '--cached']))) {
    const name = item.slice(2);
    indexed.add(name);
    if (item[0] === 'S' || item[0] === 's') skipped.add(name);
    else if (item[0] !== item[0].toUpperCase()) assumed.push(name);
    if (item[0] === 'M' || item[0] === 'm') conflicted = true;
  }
  const changes = readChanges(top, sha, zList(gitOut(top, ['ls-files', '-z', '--others', '--exclude-standard'])));

  let selected = Array.from(changes.values());
  if (opts.gitPaths.length === 0 && assumed.length > 0) {
    note(`assume-unchanged のファイルは変更があっても一覧に出ません。パスで指定してください: ${assumed.map(shown).join(', ')}`);
  }
  if (opts.gitPaths.length > 0) {
    const known = new Set(['']);
    for (const name of [...tree.keys(), ...indexed, ...changes.keys()]) {
      for (let n = name; n && !known.has(n); n = n.slice(0, Math.max(n.lastIndexOf('/'), 0))) known.add(n);
    }
    const picked = new Map();
    for (const given of opts.gitPaths) {
      const rel = toRepoPath(top, given, known);
      const parts = rel.split('/');
      for (let i = 1; i < parts.length; i += 1) {
        const dir = parts.slice(0, i).join('/');
        if ((tree.get(dir) || {}).mode === '160000' || fs.existsSync(path.join(top, dir, '.git'))) {
          throw new Error(`サブモジュールか別のリポジトリの中です。そのフォルダで実行してください: ${shown(given)}`);
        }
      }
      // ファイルでもフォルダでも、名前そのものと配下の変更を拾う
      const under = (name) => rel === '' || name === rel || name.startsWith(`${rel}/`);
      const matches = selected.filter((c) => under(c.path) || under(c.oldPath));
      // assume-unchanged は git diff に出ないので、フォルダの配下は中身を比べて拾う
      const hidden = assumed.filter((n) => n !== rel && under(n) && !matches.some((c) => c.path === n) && readWork(top, n));
      const same = new Set(unchanged(top, hidden.map((n) => [n, (tree.get(n) || {}).oid])));
      for (const n of hidden) if (!same.has(n)) matches.push({ path: n, oldPath: n, status: null, gitlink: false });
      if (matches.length === 0) {
        let stat = null;
        try {
          stat = fs.lstatSync(path.join(top, rel));
        } catch {
          // 作業ツリーに無い
        }
        if (stat && !stat.isDirectory()) {
          matches.push({ path: rel, oldPath: rel, status: null, gitlink: false });
        } else if (tree.has(rel) && !stat) {
          throw new Error(`作業ツリーにありません（sparse-checkout などで外れています）: ${shown(given)}`);
        } else if (stat || known.has(rel)) {
          if ((tree.get(rel) || indexed.has(rel)) && !stat) throw new Error(`作業ツリーにも ${revName} にも無いパスです: ${shown(given)}`);
          note(`${shown(given)} に表示する変更はありません。`);
        } else {
          throw new Error(`作業ツリーにも ${revName} にも無いパスです: ${shown(given)}`);
        }
      }
      for (const c of matches) picked.set(c.path, c);
    }
    selected = Array.from(picked.values());
  }

  if (conflicted) note('競合が解決されていないファイルがあります（マージなどの途中です）。取り込み中の内容も差分に含まれます。');
  const entries = [];
  for (const change of selected) {
    const { path: filePath, status } = change;
    const oldPath = status === 'R' ? change.oldPath : filePath;
    const label = oldPath === filePath ? filePath : `${oldPath} → ${filePath}`;
    const old = tree.get(oldPath);
    if (change.gitlink || (old && old.mode === '160000')) {
      note(`サブモジュールまたは別のリポジトリは表示しません: ${shown(filePath)}`);
      continue;
    }
    const work = readWork(top, filePath);
    if (!work && skipped.has(filePath)) {
      note(`${shown(filePath)} は sparse-checkout で作業ツリーに無いので表示しません。`);
      continue;
    }
    if (!old && !work) continue;
    if (!old && status === null) note(`${shown(filePath)} は ${revName} に無いので、全体を追加として表示します。`);
    const oldIsLink = !!old && old.mode === '120000';
    const isLink = oldIsLink || !!(work && work.link);
    if (isLink) {
      const changedKind = old && work && oldIsLink !== work.link;
      note(`${shown(label)} はシンボリックリンク${changedKind ? 'と普通のファイルが入れ替わっています' : 'です'}。リンクの側はリンク先の名前を比べます。`);
    }
    const dir = path.posix.dirname(filePath);
    entries.push({
      label,
      path: filePath,
      oldPath,
      isLink,
      oid: old ? old.oid : null,
      after: work ? work.data : null,
      serve: { root: top, dir: dir === '.' ? '' : dir, rev: sha },
    });
  }
  const blobs = readBlobs(top, [...new Set(entries.map((e) => e.oid).filter(Boolean))]);
  for (const entry of entries) {
    // まとめて読めなかったものは 1 つずつ読み直し、git の理由にファイル名を添えて止まる
    entry.before = entry.oid && (blobs.get(entry.oid) || gitOut(top, ['cat-file', 'blob', entry.oid], entry.oldPath));
  }
  // --rev を省略した（＝ HEAD 比較の）とき、対象ファイルに未コミットの変更が
  // あるなら、「作業前からの変更も混ざっているかもしれない」と一度だけ知らせる。
  // 誰がいつ入れた変更かはここでは区別できないので、可能性の指摘にとどめる。
  if (!opts.gitRevExplicit && !unborn && selected.some((c) => c.status !== null || !indexed.has(c.path))) {
    process.stderr.write(
      '警告: 対象ファイルには未コミットの変更があります。作業前からの変更も差分に含まれている可能性があります。\n'
    );
  }

  entries.unborn = unborn;
  return entries;
}

// 文書が使う別ファイルのスクリプト。http: などや / で始まるものは、もともと配らない。
function localScripts(html) {
  const names = new Set();
  for (const [, a, b, c] of html.matchAll(/<script\b[^>]*?\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
    const name = (a ?? b ?? c).trim();
    if (name && !/^(?:[a-z][a-z0-9+.-]*:|[/#?])/i.test(name)) names.add(name);
  }
  return [...names];
}

export function buildFiles(opts) {
  if (opts.modes.size > 1) throw new Error('--proposed / --git / --pair / --manifest はどれか 1 つだけ指定してください');
  if (opts.gitRevExplicit && opts.mode !== 'git') throw new Error('--rev は --git と一緒に指定してください');
  let raw;
  if (opts.mode === 'proposed') raw = buildFromProposed(opts);
  else if (opts.mode === 'pair') raw = buildFromPair(opts);
  else if (opts.mode === 'manifest') raw = buildFromManifest(opts);
  else if (opts.mode === 'git') raw = buildFromGit(opts);
  else throw new Error('モードを 1 つ指定してください（--proposed / --git / --pair / --manifest）');

  const files = [];
  const scripted = [];
  let same = 0;
  for (const entry of raw) {
    const texts = toTexts(entry);
    if (texts === 'same') same += 1;
    if (!texts || texts === 'same') continue;
    const forced = entry.isLink && (!opts.view || opts.view === 'auto') ? 'text' : opts.view;
    const file = resolveFile(texts, forced);
    files.push({ ...file, serve: entry.serve });
    const names = file.view === 'html' && !opts.scripts ? localScripts(`${file.before}\n${file.after}`) : [];
    if (names.length) scripted.push(`${shown(file.label)}（${names.slice(0, 3).map(shown).join('、')}${names.length > 3 ? ` ほか ${names.length - 3} 件` : ''}）`);
  }
  if (scripted.length) {
    note(`別ファイルの JavaScript は読み込みません: ${scripted.join('、')}。それが描く部分は表示されません。信頼できる文書なら --scripts を付けてください。`);
  }
  // コミットした後に「変更を見せて」と頼まれた場合の行き先を示す
  if (opts.mode === 'git' && !opts.gitRevExplicit && !raw.unborn && (same || !files.length)
    && git(process.cwd(), ['rev-parse', '-q', '--verify', 'HEAD~1^{commit}']).status === 0) {
    note('コミット済みの変更を見るには --rev を付けてください（例: --git --rev HEAD~1）。');
  }
  return files;
}

// ---- 空きポート -----------------------------------------------------------
// --port を指定されたときも、先に空いていることを確かめる。
function pickPort(explicitPort) {
  return new Promise((resolve, reject) => {
    const probe = http.createServer();
    probe.on('error', (e) => {
      reject(new Error(e.code === 'EADDRINUSE'
        ? `ポート ${explicitPort} はすでに使われています。別の番号にするか --port を外してください。`
        : `ポートを確保できません（${e.code}）`));
    });
    probe.listen(explicitPort || 0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

// ---- サーバが待ち受けを始めるのを待つ ---------------------------------------
// 切り離した子プロセスは spawn した直後にはまだ bind していない。ここを待たずに
// URL を出してブラウザを開くと、接続を拒否されて空のタブになる（実測で 1 回目が
// ECONNREFUSED、400ms 後に 200）。待ち受けが始まったことを確かめてから先へ進む。
// 別のサーバの返事を自分のものと取り違えないよう、トークン付きの /alive が
// 目印のヘッダと一緒に 204 を返したときだけ成功とする。
function waitForServer(port, token, child, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let exited = false;
  child.on('exit', () => { exited = true; });
  child.on('error', () => { exited = true; });
  return new Promise((resolve) => {
    const retry = () => {
      if (exited) resolve('exited');
      else if (Date.now() >= deadline) resolve('timeout');
      else setTimeout(attempt, 60);
    };
    const attempt = () => {
      const req = http.get({ host: '127.0.0.1', port: port, path: `/alive?token=${token}`, agent: false }, (res) => {
        res.resume();
        if (res.statusCode === 204 && res.headers['x-richdiff'] === '1') resolve('ok');
        else retry();
      });
      req.on('error', retry);
      req.setTimeout(1000, () => req.destroy());
    };
    attempt();
  });
}

// ---- ブラウザを開く --------------------------------------------------------
function openBrowser(url) {
  // 既定ブラウザで開く。失敗しても異常終了にはしない（URL は常に標準出力に出ているので、
  // それを人が拾えばよい）。
  try {
    const win = process.platform === 'win32';
    const program = onPath(win ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open');
    if (!program) return;
    const child = spawn(program, win ? ['/c', 'start', '""', url] : [url], { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
  } catch {
    // 開けなくても致命的ではない
  }
}

// ---- 文書の画像・CSS・フォント ---------------------------------------------
// ここに無い拡張子は返さない。スクリプトは --scripts のときだけ返す。他人の文書が
// リポジトリの中のスクリプト（鍵を書いた設定など）を読み込み、外へ送れてしまうため。
const ASSET_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
};
const isScript = (type) => type.startsWith('text/javascript');
const assetType = (name) => ASSET_TYPES[path.extname(name).toLowerCase()];
// 文書のリンクなどから直接開かれた SVG が、このツールのページとして動いて差分を読まないようにする。
// 画像・CSS・フォントとして使われるときには効かない。
const ASSET_POLICY = "sandbox; default-src 'none'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self' data:";
const hasDotSegment = (rel) => rel.split('/').some((s) => s.startsWith('.'));

// URL の 1 区切りをファイル名にする。抜け道になるものは null。
function decodeSegment(segment) {
  let name;
  try {
    name = decodeURIComponent(segment);
  } catch {
    return null;
  }
  return !name || name.startsWith('.') || /[/\\\0]|%[0-9a-f]{2}/i.test(name) ? null : name;
}

// root の中のファイルを読む。無ければ undefined、返してはいけないものは null。
function readAsset(root, rel) {
  try {
    const rootReal = fs.realpathSync.native(root);
    const real = fs.realpathSync.native(path.join(rootReal, rel));
    // リンクをたどった先でも、根の中・. で始まらない・頼まれた名前と同じ種類であること
    const inside = path.relative(rootReal, real);
    if (path.isAbsolute(inside) || hasDotSegment(posix(inside)) || assetType(real) !== assetType(rel) || !fs.statSync(real).isFile()) return null;
    return fs.readFileSync(real);
  } catch (e) {
    return e.code === 'ENOENT' ? undefined : null;
  }
}

// 作業ツリーから消えたファイルを版から取る
function readAssetAtRev(root, rev, rel) {
  try {
    for (const name of new Set([rel, rel.normalize('NFC')])) {
      const [item] = zList(gitOut(root, ['ls-tree', '-z', rev, '--', name]));
      const m = /^100(?:644|755) blob ([0-9a-f]+)\t/.exec(item || '');
      if (m) return gitOut(root, ['cat-file', 'blob', m[1]]);
    }
  } catch {
    // 読めなければ無いものとする
  }
  return undefined;
}

function findAsset(serve, rel) {
  let data = readAsset(serve.root, rel);
  if (data === undefined && serve.rev) data = readAssetAtRev(serve.root, serve.rev, rel);
  if (data === undefined && serve.before) {
    // 変更後の側に無ければ、変更前のファイルから見て同じ位置を探す
    const fromDocument = path.posix.relative(`/${serve.dir}`, `/${rel}`);
    const other = path.posix.join(serve.before.dir, fromDocument);
    if (!hasDotSegment(other)) data = readAsset(serve.before.root, other);
  }
  return data;
}

// ---- サーバ本体（切り離された子プロセスで動く側） --------------------------
function runServer(opts) {
  const selfPath = fileURLToPath(import.meta.url);
  const webIndexPath = path.join(path.dirname(selfPath), '..', 'web', 'index.html');

  let payload = { token: '', scripts: false, files: [], serve: [] };
  try {
    payload = JSON.parse(fs.readFileSync(opts.payloadFile, 'utf8'));
  } catch {
    // 空のまま動かす
  }
  // 読み終わったら一時ファイルは不要なので消す
  try {
    fs.unlinkSync(opts.payloadFile);
  } catch {
    // 消せなくても致命的ではない
  }
  // ブラウザに渡すのは files だけ（serve にはこの端末の絶対パスがある）
  const payloadJson = JSON.stringify({ files: payload.files });

  const tokenOk = (t) => typeof t === 'string' && t.length > 0 && t === payload.token;
  const hosts = [`127.0.0.1:${opts.port}`, `localhost:${opts.port}`];
  if (opts.port === 80) hosts.push('127.0.0.1', 'localhost');

  // 無操作の時間は刻みごとに足す。スリープで飛んだ時間は 1 刻み分しか数えない。
  const limitMs = opts.serverTimeoutSec * 1000;
  const tickMs = Math.max(100, Math.min(60000, limitMs / 10));
  let idleMs = 0;
  let lastTick = Date.now();
  let timer = null;

  const reply = (res, status, headers, body) => {
    res.writeHead(status, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers });
    res.end(body);
  };
  const text = (res, status, message) => reply(res, status, { 'Content-Type': 'text/plain; charset=utf-8' }, message);
  const page = (res) => {
    fs.readFile(webIndexPath, (err, data) => {
      if (err) text(res, 500, 'index.html を読み込めませんでした');
      else reply(res, 200, { 'Content-Type': 'text/html; charset=utf-8' }, data);
    });
  };

  const handle = (req, res) => {
    if (!hosts.includes(String(req.headers.host).toLowerCase())) return text(res, 403, '403 Forbidden');
    idleMs = 0;
    lastTick = Date.now();
    if (req.method !== 'GET' && req.method !== 'HEAD') return text(res, 405, 'Method Not Allowed');

    // URL クラスは .. や %2e%2e を畳んでしまうので、パスは届いたまま調べる
    const q = req.url.indexOf('?');
    const rawPath = q < 0 ? req.url : req.url.slice(0, q);
    const token = new URLSearchParams(q < 0 ? '' : req.url.slice(q + 1)).get('token');

    if (rawPath === '/') return page(res);
    if (rawPath === '/payload.json') {
      if (!tokenOk(token)) return text(res, 403, '403 Forbidden');
      return reply(res, 200, { 'Content-Type': 'application/json; charset=utf-8' }, payloadJson);
    }
    if (rawPath.startsWith('/open/')) {
      // ブラウザを起動するときの入口。起動の引数は他の利用者から見えるので、1 回しか使えない。
      const { entry } = payload;
      if (req.method !== 'GET' || !entry || rawPath !== entry.from) {
        return text(res, 410, 'このアドレスは 1 回しか使えません。ターミナルに出ているアドレスを開いてください。');
      }
      payload.entry = null;
      return reply(res, 302, { Location: entry.to });
    }
    if (rawPath === '/alive') {
      if (!tokenOk(token)) return text(res, 403, '403 Forbidden');
      return reply(res, 204, { 'X-Richdiff': '1' });
    }

    const [, pathToken, index, ...rest] = rawPath.split('/');
    const serve = tokenOk(pathToken) && /^(0|[1-9]\d*)$/.test(index) ? payload.serve[Number(index)] : null;
    if (!serve || rest.length === 0) return text(res, 404, 'Not Found');
    if (rawPath.endsWith('/')) return page(res);

    const names = rest.map(decodeSegment);
    if (names.includes(null)) return text(res, 404, 'Not Found');
    const rel = names.join('/');
    const type = assetType(rel);
    const data = type && (payload.scripts || !isScript(type)) ? findAsset(serve, rel) : null;
    if (!data) return text(res, 404, 'Not Found');
    // 文書は出どころを持たない frame で表示するので、フォントと module のスクリプトは CORS を許す
    const cors = type.startsWith('font/') || isScript(type) ? { 'Access-Control-Allow-Origin': '*' } : {};
    return reply(res, 200, { 'Content-Type': type, 'Content-Security-Policy': ASSET_POLICY, ...cors }, data);
  };

  const server = http.createServer((req, res) => {
    try {
      handle(req, res);
    } catch {
      res.destroy();
    }
  });
  server.on('error', () => process.exit(1));

  const stop = () => {
    clearInterval(timer);
    server.close(() => process.exit(0));
    // keep-alive の接続が残っていても終わる
    if (server.closeAllConnections) server.closeAllConnections();
    setTimeout(() => process.exit(0), 1000);
  };

  // 127.0.0.1 だけに bind する。0.0.0.0 にすると同じ Wi-Fi の他人からも
  // 仕様書の中身が読めてしまうため。
  server.listen(opts.port, '127.0.0.1', () => {
    lastTick = Date.now();
    timer = setInterval(() => {
      const now = Date.now();
      idleMs += Math.min(now - lastTick, tickMs);
      lastTick = now;
      if (idleMs >= limitMs) stop();
    }, tickMs);
  });
}

// ---- 通常モード（サーバを立てて即終了する側） -------------------------------
async function main(argv) {
  const opts = parseArgs(argv);

  if (opts.internalServe) {
    runServer(opts);
    return; // このプロセスは終了せず、サーバとして生き続ける
  }

  if (opts.help) {
    process.stdout.write(HELP_TEXT);
    return;
  }
  if (opts.version) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  const nodeCheck = checkNodeVersion(process.version);
  if (!nodeCheck.ok) {
    process.stderr.write(`${nodeCheck.message}\n`);
    process.exitCode = 1;
    return;
  }

  const files = buildFiles(opts);
  if (files.length === 0) {
    process.stderr.write('表示できる差分の対象ファイルがありません。\n');
    process.exitCode = 1;
    return;
  }

  const token = randomUUID();
  const port = await pickPort(opts.port);

  // 合言葉（token）は子プロセスの引数にもファイル名にも書かない。どちらも他の利用者から見える。
  const payloadPath = path.join(os.tmpdir(), `richdiff-payload-${randomUUID()}.json`);
  // 一時ディレクトリは他の利用者からも見える。サーバが読んだ直後に消しているとはいえ、
  // その一瞬のあいだ文書の中身が置かれるので、自分だけが読める権限で書く。
  // at は文書のフォルダにあたる URL のパス。相対パスの画像などはここを基準に解決される。
  const at = files.map(({ serve }, i) => {
    const folder = serve.dir ? `${serve.dir.split('/').map(encodeURIComponent).join('/')}/` : '';
    return `/${token}/${i}/${folder}`;
  });
  const address = `${at[0]}?token=${token}`;
  const entry = { from: `/open/${randomUUID()}`, to: address };
  const payload = {
    token,
    entry,
    scripts: opts.scripts,
    files: files.map(({ serve, ...file }, i) => ({ ...file, at: at[i] })),
    serve: files.map((file) => file.serve),
  };
  fs.writeFileSync(payloadPath, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 });

  const selfPath = fileURLToPath(import.meta.url);
  const child = spawn(
    process.execPath,
    [
      selfPath,
      '--__internal-serve',
      '--port',
      String(port),
      '--payload-file',
      payloadPath,
      '--server-timeout',
      String(opts.serverTimeoutSec),
    ],
    { detached: true, stdio: 'ignore' }
  );
  // CLI 本体はサーバを抱えたまま待たない。切り離して即終了する。
  // ここで待つと呼び出し側のターミナルが止まってしまう。
  child.unref();

  // ただし「待ち受けが始まったこと」だけは確かめる。ここを飛ばすと、開いた
  // ブラウザのほうが先に着いて接続を拒否され、空のタブが出る。
  const state = await waitForServer(port, token, child, 8000);
  if (state !== 'ok') {
    if (state === 'timeout') child.kill();
    process.stderr.write(state === 'exited'
      ? `サーバを起動できませんでした（ポート ${port} が使えないことがあります）。\n`
      : 'サーバの待ち受けを確認できませんでした。時間をおいて試してください。\n');
    process.exitCode = 1;
    return;
  }

  const url = `http://127.0.0.1:${port}${address}`;
  if (!opts.noOpen) {
    openBrowser(`http://127.0.0.1:${port}${entry.from}`);
  }

  const first = files[0].label;
  const countText = files.length > 1 ? `（${files.length} 件: ${first} ほか${files.length - 1}件）` : `（1 件: ${first}）`;
  const prefix = opts.noOpen ? 'URL' : '差分をブラウザで開きました';
  process.stdout.write(`${prefix}: ${url}  ${countText}\n`);
}

// このファイルを直接実行したときだけ main を動かす。import されただけなら
// 何も実行しない（テストから checkNodeVersion 等を直接呼べるようにするため）。
// リンクを通して起動しても一致するように、両方とも実体のパスで比べる
const isMainModule = process.argv[1] && realDeep(path.resolve(process.argv[1])) === realDeep(fileURLToPath(import.meta.url));
if (isMainModule) {
  main(process.argv.slice(2)).catch((err) => {
    process.stderr.write(`エラー: ${err && err.message ? err.message : err}\n`);
    process.exitCode = 1;
  });
}
