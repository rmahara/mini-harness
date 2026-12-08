#!/usr/bin/env node
// minimal-harness 棚卸しスクリプト。
// 対象リポジトリを読み取り専用で調べ、<root>/.harness-audit/index.html に結果を出力する。
// 使い方: node audit.mjs [対象リポジトリのパス(省略時はカレント)]
// 依存パッケージなし(Node 18 以上)。

import fs from 'node:fs';
import path from 'node:path';

const FORMAT_VERSION = 1;
const OUT_DIR = '.harness-audit';
const MAX_AGENTS_LINES = 100;
const VERIFY_WORDS = /\b(npm|pnpm|yarn|bun|pytest|make|cargo|go test|dotnet|gradle|mvn)\b|テスト|lint/i;
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const GROUPS = ['指示', '検証', '拡張', '安全', 'レビュー', '進行管理'];
const STATUS_LABEL = { ok: 'あり', ng: 'なし', warn: '要改善' };

const root = path.resolve(process.argv[2] ?? process.cwd());

// ---------- ファイル確認の補助 ----------
const abs = (p) => path.join(root, p);
const exists = (p) => fs.existsSync(abs(p));
const isDir = (p) => {
  try { return fs.statSync(abs(p)).isDirectory(); } catch { return false; }
};
const hasContent = (p) => exists(p) && (!isDir(p) || fs.readdirSync(abs(p)).length > 0);
const read = (p) => {
  try { return fs.readFileSync(abs(p), 'utf8'); } catch { return null; }
};
const readJson = (p) => {
  const text = read(p);
  if (text === null) return null;
  try { return JSON.parse(text); } catch { return null; }
};
const found = (paths) => paths.filter(hasContent);
const lineCount = (text) => text.split(/\r?\n/).length;

const item = (group, label, status, detail, note = '') => ({
  group, label, status, detail, note,
});

const listItem = (group, label, hits, note = '') =>
  hits.length > 0
    ? item(group, label, 'ok', hits.join(', '), note)
    : item(group, label, 'ng', '見つからない', note);

const foundItem = (group, label, paths, note = '') => listItem(group, label, found(paths), note);

const withKey = (paths, key) => paths.filter((p) => Boolean(readJson(p)?.[key]));
const tomlHas = (p, re) => (re.test(read(p) ?? '') ? [p] : []);

// ---------- 指示 ----------
function checkAgentsMd() {
  const text = read('AGENTS.md');
  if (text === null) return item('指示', 'AGENTS.md', 'ng', 'ファイルがない');
  const lines = lineCount(text);
  const problems = [];
  if (lines > MAX_AGENTS_LINES) problems.push(`${lines}行(目安は${MAX_AGENTS_LINES}行以内)`);
  if (!VERIFY_WORDS.test(text)) problems.push('検証コマンドの記述が見当たらない');
  return problems.length > 0
    ? item('指示', 'AGENTS.md', 'warn', problems.join(' / '))
    : item('指示', 'AGENTS.md', 'ok', `${lines}行`);
}

function isImportOnly(text) {
  return text.trim() === '@AGENTS.md';
}

function checkClaudeMd() {
  const text = read('CLAUDE.md');
  if (text === null) return item('指示', 'CLAUDE.md', 'ng', 'ファイルがない');
  if (isImportOnly(text)) return item('指示', 'CLAUDE.md', 'ok', '@AGENTS.md の取り込みのみ');
  if (exists('AGENTS.md')) {
    return item('指示', 'CLAUDE.md', 'warn', 'AGENTS.md とは別に独自の内容がある(重複の可能性)');
  }
  return item('指示', 'CLAUDE.md', 'ok', `${lineCount(text)}行(独自の内容)`);
}

function checkDuplication() {
  const claude = read('CLAUDE.md');
  const independent = [
    exists('AGENTS.md') && 'AGENTS.md',
    claude !== null && !isImportOnly(claude) && 'CLAUDE.md',
    ...found(['.cursor/rules', '.cursorrules']),
    ...found(['.github/copilot-instructions.md', '.github/instructions']),
  ].filter(Boolean);
  return independent.length >= 2
    ? { ...item('指示', '指示の重複', 'warn', `独立した指示が${independent.length}つ: ${independent.join(', ')}。内容の重複を確認`), text: '重複の恐れ' }
    : { ...item('指示', '指示の重複', 'ok', '独立した指示ファイルが2つ未満'), text: '重複なし' };
}

// ---------- 検証 ----------
function collectVerifyContext() {
  const pkg = readJson('package.json');
  const scripts = pkg?.scripts ?? {};
  const makefile = read('Makefile') ?? '';
  const pyproject = read('pyproject.toml') ?? '';
  return {
    script: (...names) => names.find((n) => typeof scripts[n] === 'string' && !/no test specified/.test(scripts[n])),
    make: (name) => new RegExp(`^${name}\\s*:`, 'm').test(makefile),
    py: (mark) => pyproject.includes(mark),
  };
}

function verifyItem(label, evidence) {
  const hits = evidence.filter(Boolean);
  return hits.length > 0
    ? item('検証', label, 'ok', hits.join(', '))
    : item('検証', label, 'ng', 'コマンドも設定も見つからない');
}

function checkVerification() {
  const ctx = collectVerifyContext();
  const scriptHit = (...names) => {
    const name = ctx.script(...names);
    return name && `package.json scripts.${name}`;
  };
  const makeHit = (name) => ctx.make(name) && `Makefile ${name}`;
  return [
    verifyItem('テスト', [
      scriptHit('test'), makeHit('test'),
      (ctx.py('[tool.pytest') || exists('pytest.ini') || exists('tox.ini')) && 'pytest 設定',
      exists('go.mod') && 'go.mod (go test)',
      exists('Cargo.toml') && 'Cargo.toml (cargo test)',
    ]),
    verifyItem('lint', [
      scriptHit('lint'), makeHit('lint'),
      found(['eslint.config.js', 'eslint.config.mjs', 'eslint.config.cjs', 'eslint.config.ts', '.eslintrc', '.eslintrc.json', '.eslintrc.js', 'biome.json'])[0],
      (ctx.py('[tool.ruff') || exists('ruff.toml') || exists('.ruff.toml')) && 'ruff 設定',
      found(['.golangci.yml', '.golangci.yaml'])[0],
    ]),
    verifyItem('型チェック', [
      scriptHit('typecheck', 'type-check', 'tsc'),
      exists('tsconfig.json') && 'tsconfig.json',
      (ctx.py('[tool.mypy') || exists('mypy.ini') || ctx.py('[tool.pyright') || exists('pyrightconfig.json')) && 'mypy / pyright 設定',
    ]),
    verifyItem('ビルド', [scriptHit('build'), makeHit('build')]),
    foundItem('検証', 'CI', ['.github/workflows', '.gitlab-ci.yml', 'azure-pipelines.yml', 'Jenkinsfile']),
    foundItem('検証', 'コミット前チェック', ['.pre-commit-config.yaml', '.husky', 'lefthook.yml', 'lefthook.yaml']),
  ];
}

// ---------- 拡張 ----------
// 配置場所の確認(2026-12-08): Claude Code / Codex / GitHub Copilot は公式ドキュメント。Cursor は変更履歴・公式ブログ・スタッフ発言(ドキュメント本文は取得できず)。
const NOTE_CURSOR = 'Cursor は公式の告知・スタッフ発言で確認(ドキュメント本文は未読)';

function checkExtensions() {
  const jsonSettings = [
    '.claude/settings.json', '.claude/settings.local.json',
    '.github/copilot/settings.json', '.github/copilot/settings.local.json',
  ];
  return [
    foundItem('拡張', 'skills', ['.claude/skills', '.agents/skills', '.github/skills', '.cursor/skills'], NOTE_CURSOR),
    listItem('拡張', 'hooks', [
      ...withKey(jsonSettings, 'hooks'),
      ...found(['.codex/hooks.json', '.github/hooks', '.cursor/hooks.json']),
      ...tomlHas('.codex/config.toml', /^\[hooks/m),
    ], NOTE_CURSOR),
    foundItem('拡張', 'サブエージェント', ['.claude/agents', '.codex/agents', '.github/agents', '.cursor/agents'], NOTE_CURSOR),
    listItem('拡張', 'MCP', [
      ...found(['.mcp.json', '.vscode/mcp.json', '.cursor/mcp.json']),
      ...tomlHas('.codex/config.toml', /mcp_servers/),
    ], NOTE_CURSOR),
  ];
}

// ---------- 安全 ----------
function checkSafety() {
  return [
    listItem('安全', '権限設定', [
      ...withKey(['.claude/settings.json', '.claude/settings.local.json'], 'permissions'),
      ...tomlHas('.codex/config.toml', /approval_policy|sandbox_mode/),
      ...withKey(['.cursor/cli.json'], 'permissions'),
      ...found(['.cursor/sandbox.json', '.cursor/permissions.json']),
    ], 'Copilot はリポジトリ内に設定ファイルなし(公式ドキュメント上) / Cursor はスタッフ発言ベース(.cursor/permissions.json の allowlist はプロジェクト側で無視される報告あり)'),
  ];
}

// ---------- 読み書き禁止(安全) ----------
const FILE_RULE = /^(Read|Edit|Write|MultiEdit|NotebookEdit)\(/;
const SECRET_PATH = /\.env|secret|credential/i;
const DENY_NOTE = 'Copilot の Content exclusion は GitHub 側の設定でファイルから判定不可 / Codex の deny は起動時点で存在するファイルだけが対象 / Cursor はスタッフ発言ベース';

const denyRules = (paths) =>
  paths.flatMap((p) => readJson(p)?.permissions?.deny ?? []).filter((r) => typeof r === 'string');

// Claude Code(permissions.deny)と Cursor CLI(.cursor/cli.json の permissions.deny)は同じ書式。
function describeFileDeny(tool, rules) {
  const fileRules = rules.filter((r) => FILE_RULE.test(r));
  if (fileRules.length === 0) return null;
  const secrets = fileRules.some((r) => SECRET_PATH.test(r)) ? '.env 系: 対象あり' : '.env 系: 対象なし';
  return `${tool}: ファイル系 deny ${fileRules.length}件(${secrets})`;
}

function codexDenyHits() {
  const toml = read('.codex/config.toml') ?? '';
  const hits = [];
  if (/^\[permissions\./m.test(toml) && /=\s*"deny"/.test(toml)) {
    const secrets = /(\.env|secret|credential)[^\n]*=\s*"deny"/i.test(toml) ? '.env 系: 対象あり' : '.env 系: 対象なし';
    hits.push(`Codex: permissions の filesystem deny(${secrets})`);
  }
  const forbidden = names('.codex/rules').filter((n) => n.endsWith('.rules'))
    .some((n) => (read(`.codex/rules/${n}`) ?? '').includes('forbidden'));
  if (forbidden) hits.push('Codex: .codex/rules に forbidden(コマンド禁止)');
  return hits;
}

function checkDeny() {
  const claudeRules = denyRules(['.claude/settings.json', '.claude/settings.local.json']);
  const cursorRules = denyRules(['.cursor/cli.json']);
  const hits = [
    describeFileDeny('Claude', claudeRules),
    describeFileDeny('Cursor CLI', cursorRules),
    ...codexDenyHits(),
    ...found(['.cursorignore']).map((f) => `${f}(Cursor: AIの読み取り・編集・インデックスを遮断)`),
  ].filter(Boolean);
  if (hits.length > 0) return item('安全', '読み書き禁止(deny)', 'ok', hits.join(' / '), DENY_NOTE);
  if (claudeRules.length + cursorRules.length > 0) {
    return item('安全', '読み書き禁止(deny)', 'warn', 'deny はあるが Read/Edit/Write の規則がない', DENY_NOTE);
  }
  return item('安全', '読み書き禁止(deny)', 'ng', '見つからない', DENY_NOTE);
}

// ---------- レビュー(確率的チェック) ----------
const names = (dir) => {
  try { return fs.readdirSync(abs(dir)); } catch { return []; }
};
const SUBAGENT_DIRS = ['.claude/agents', '.github/agents', '.codex/agents', '.cursor/agents'];
const INLINE_DIRS = ['.claude/skills', '.claude/commands', '.agents/skills', '.github/skills', '.cursor/skills'];
const AI_CI = /claude-code-action|anthropics\/claude|codex|copilot|ai[-_ ]?review/i;
const REVIEW_NOTE = 'Copilot の自動コードレビューは GitHub 側の設定でファイルから判定不可';

const namedIn = (dirs, re) =>
  dirs.flatMap((d) => names(d).filter((n) => re.test(n)).map((n) => `${d}/${n}`));

const aiWorkflows = () =>
  names('.github/workflows')
    .filter((n) => /\.ya?ml$/.test(n))
    .map((n) => ({ path: `.github/workflows/${n}`, text: read(`.github/workflows/${n}`) ?? '' }))
    .filter((w) => AI_CI.test(w.text));

function checkReview() {
  const ci = aiWorkflows();
  const sub = namedIn(SUBAGENT_DIRS, /review/i);
  const inline = namedIn(INLINE_DIRS, /review/i);
  const security = [
    ...namedIn([...SUBAGENT_DIRS, ...INLINE_DIRS], /security/i),
    ...ci.filter((w) => /security/i.test(w.text)).map((w) => w.path),
  ];
  return [
    listItem('レビュー', 'AIレビュー(確率的チェック)', [...ci.map((w) => w.path), ...sub, ...inline, ...found(['REVIEW.md'])], REVIEW_NOTE),
    reviewSession(ci, sub, inline),
    listItem('レビュー', 'セキュリティレビュー', security),
  ];
}

function reviewSession(ci, sub, inline) {
  const label = '別セッションでの実行';
  if (ci.length > 0) return item('レビュー', label, 'ok', `CI で実行: ${ci.map((w) => w.path).join(', ')}`);
  if (sub.length > 0) {
    return item('レビュー', label, 'warn', `サブエージェント(別コンテキストだが同一セッション): ${sub.join(', ')}`);
  }
  if (inline.length > 0) {
    return item('レビュー', label, 'warn', `同一セッション内で動く形式(skills / commands): ${inline.join(', ')}`);
  }
  return item('レビュー', label, 'ng', 'AIレビュー自体が見つからない');
}

// ---------- 進行管理 ----------
function checkWorkflow() {
  return [
    foundItem('進行管理', 'タスク管理(作業の順番)',
      ['TASKS.md', 'TODO.md', 'PLAN.md', 'PLANS.md', '.planning', '.taskmaster', '.kiro/specs', 'openspec', 'specs'],
      'Issue やプロジェクトボードなど、リポジトリ外のタスク管理は判定できない'),
  ];
}

// ---------- HTML 出力 ----------
const statusText = (r) => r.text ?? STATUS_LABEL[r.status];

const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const STYLE = `
body{font-family:system-ui,"Yu Gothic UI",sans-serif;margin:2rem auto;max-width:56rem;padding:0 1rem;color:#1f2328}
h1{font-size:1.5rem;margin-bottom:.25rem}h2{font-size:1.1rem;margin:1.75rem 0 .5rem}
.meta{color:#656d76;font-size:.85rem}
.summary{display:flex;gap:.75rem;margin:1rem 0}
.summary div{border:1px solid #d0d7de;border-radius:6px;padding:.5rem 1rem}
table{border-collapse:collapse;width:100%}th,td{border-bottom:1px solid #d0d7de;padding:.5rem;text-align:left;vertical-align:top}
th{background:#f6f8fa;font-size:.85rem}
.badge{display:inline-block;border-radius:1rem;padding:.1rem .6rem;font-size:.8rem;font-weight:600}
.ok{background:#dafbe1;color:#116329}.ng{background:#eaeef2;color:#57606a}.warn{background:#fff8c5;color:#7d4e00}
.note{color:#9a6700;font-size:.75rem;margin-left:.4rem}
`;

function renderRow(r) {
  const note = r.note ? `<span class="note">${escapeHtml(r.note)}</span>` : '';
  return `<tr><td>${escapeHtml(r.label)}${note}</td>`
    + `<td><span class="badge ${r.status}">${statusText(r)}</span></td>`
    + `<td>${escapeHtml(r.detail)}</td></tr>`;
}

function renderGroup(group, results) {
  const rows = results.filter((r) => r.group === group).map(renderRow).join('\n');
  return `<h2>${group}</h2>\n<table><thead><tr><th>項目</th><th>状態</th><th>詳細</th></tr></thead>\n<tbody>\n${rows}\n</tbody></table>`;
}

const NOTES = [
  '`.codex/` 配下(config・hooks・agents)は、Codex が信頼済みと判断したプロジェクトでのみ読み込まれる。',
  'Claude Code は CLAUDE.md がないときだけ AGENTS.md を直接読む。CLAUDE.md があるときは `@AGENTS.md` の取り込みが必要。',
  'Copilot の hooks はプレビュー機能。`.vscode/mcp.json` は旧方式(非推奨)で、新方式は `.mcp.json`。',
  'Cursor の配置場所は、公式の変更履歴・ブログ・スタッフ発言で確認した。cursor.com/docs の本文は取得できていない。',
  'Cursor の `.cursorignore` は AI の読み取り・編集・インデックスを遮断する。`.cursorindexingignore` はインデックスのみで、現行の有効性は未確認。',
  'Codex の deny は、起動時点で存在するファイルが対象。あとから作られた `.env` は守られない。permissions プロファイルをプロジェクトの `.codex/config.toml` に置けるかは、ドキュメントに記載なし。',
  'Copilot の Content exclusion は GitHub の設定画面で行い、リポジトリ内のファイルでは判定できない。リポジトリ内で禁止できるのは `.github/hooks` の `preToolUse`(プレビュー)だけ。',
  'レビューの「別セッション」は、CI で動く場合を完全に別、サブエージェントを別コンテキストだが同一セッション、skills / commands を同一セッションとして扱う。',
  '読み書き禁止は、Claude Code の permissions.deny(Read / Edit / Write)で確認している。他ツールの設定方法は未確認または対象外。',
  '配置場所の確認日: 2026-12-08',
];

function renderNotes() {
  const items = NOTES.map((n) => `<li>${escapeHtml(n)}</li>`).join('\n');
  return `<h2>注意</h2>\n<ul>\n${items}\n</ul>`;
}

function renderHtml(results, generatedAt) {
  const count = (s) => results.filter((r) => r.status === s).length;
  const summary = ['ok', 'warn', 'ng']
    .map((s) => `<div><span class="badge ${s}">${STATUS_LABEL[s]}</span> ${count(s)}</div>`)
    .join('');
  return `<!DOCTYPE html>
<html lang="ja"><head><meta charset="utf-8"><title>ハーネス棚卸し</title><style>${STYLE}</style></head>
<body>
<h1>ハーネス棚卸し</h1>
<p class="meta">対象: ${escapeHtml(root)}<br>実行: ${escapeHtml(generatedAt)} / フォーマット v${FORMAT_VERSION}</p>
<div class="summary">${summary}</div>
${GROUPS.map((g) => renderGroup(g, results)).join('\n')}
${renderNotes()}
</body></html>
`;
}

function formatSummary(results) {
  return GROUPS.map((g) => {
    const parts = results.filter((r) => r.group === g).map((r) => `${r.label}: ${statusText(r)}`);
    return `${g}  ${parts.join(' / ')}`;
  }).join('\n');
}

// ---------- 実行 ----------
function main() {
  if (!isDir('.')) {
    console.error(`対象フォルダが見つかりません: ${root}`);
    process.exit(1);
  }
  const results = [
    checkAgentsMd(), checkClaudeMd(), foundItem('指示', 'Cursor ルール', ['.cursor/rules', '.cursorrules']),
    foundItem('指示', 'Copilot 指示', ['.github/copilot-instructions.md', '.github/instructions']),
    checkDuplication(),
    ...checkVerification(),
    ...checkExtensions(),
    ...checkSafety(),
    checkDeny(),
    ...checkReview(),
    ...checkWorkflow(),
  ];
  const generatedAt = new Date(Date.now() + JST_OFFSET_MS).toISOString().slice(0, 16).replace('T', ' ') + ' (JST)';
  fs.mkdirSync(abs(OUT_DIR), { recursive: true });
  // フォルダ自身が git 対象外になる。利用先の .gitignore は触らない。
  fs.writeFileSync(abs(path.join(OUT_DIR, '.gitignore')), '*\n');
  fs.writeFileSync(abs(path.join(OUT_DIR, 'index.html')), renderHtml(results, generatedAt));
  console.log(formatSummary(results));
  console.log(`\n出力: ${path.join(root, OUT_DIR, 'index.html')}`);
}

main();
