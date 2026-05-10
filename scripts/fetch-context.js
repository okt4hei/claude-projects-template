#!/usr/bin/env node
/**
 * fetch-context.js
 *
 * Notion の「Claude Code セッションサマリ」ページを取得し、
 * プロジェクトごとに対応するローカルリポジトリの .claude/sessions/ に書き出す。
 *
 * ページ内の [project_dir]: <folderName> メタデータを手がかりに、
 * ~/以下のディレクトリを実際にスキャンして順変換照合でローカルパスを特定する。
 *
 * 使い方:
 *   NOTION_API_KEY=xxx NOTION_INBOX_PAGE_ID=xxx node fetch-context.js
 */

const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execSync } = require('child_process');

const NOTION_API_KEY = process.env.NOTION_API_KEY;
const NOTION_INBOX_PAGE_ID = process.env.NOTION_INBOX_PAGE_ID;
const HOME_DIR = os.homedir();
const DAYS_TO_FETCH = 7;

if (!NOTION_API_KEY || !NOTION_INBOX_PAGE_ID) {
  console.error('NOTION_API_KEY と NOTION_INBOX_PAGE_ID が必要です');
  process.exit(1);
}

// ----------------------------------------
// Notion API ヘルパー
// ----------------------------------------
function notionRequest(method, endpoint, body) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : undefined;
    const req = https.request(
      {
        hostname: 'api.notion.com',
        path: endpoint,
        method,
        headers: {
          Authorization: `Bearer ${NOTION_API_KEY}`,
          'Content-Type': 'application/json',
          'Notion-Version': '2022-06-28',
          ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {})
        }
      },
      res => {
        let data = '';
        res.on('data', d => (data += d));
        res.on('end', () => {
          try { resolve(JSON.parse(data)); }
          catch { reject(new Error(`JSON parse 失敗: ${data}`)); }
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function getInboxChildren() {
  const res = await notionRequest('GET', `/v1/blocks/${NOTION_INBOX_PAGE_ID}/children?page_size=50`);
  return (res.results || []).filter(b => b.type === 'child_page');
}

async function getPageText(pageId) {
  const res = await notionRequest('GET', `/v1/blocks/${pageId}/children?page_size=100`);
  return (res.results || [])
    .filter(b => b.type === 'paragraph')
    .map(b => b.paragraph.rich_text.map(t => t.plain_text).join(''))
    .join('\n');
}

// ----------------------------------------
// ローカルパス探索
// ----------------------------------------

// Claude Code のフォルダ名エンコードを再現:
// 絶対パスの英数字以外をすべて "-" に変換
function pathToFolderName(absPath) {
  return absPath.replace(/[^a-zA-Z0-9]/g, '-');
}

let _allDirs = null;
function scanLocalDirs() {
  if (_allDirs) return _allDirs;
  console.log(`ローカルディレクトリをスキャン中: ${HOME_DIR} (maxdepth 5)...`);
  try {
    const out = execSync(
      `find "${HOME_DIR}" -maxdepth 5 -type d -not -path "*/.git/*" 2>/dev/null`,
      { encoding: 'utf8', timeout: 30000 }
    );
    _allDirs = out.split('\n').filter(d => d.trim());
  } catch {
    _allDirs = [];
  }
  console.log(`  ${_allDirs.length} 件のディレクトリを検出`);
  return _allDirs;
}

function findLocalPath(folderName) {
  const dirs = scanLocalDirs();
  for (const dir of dirs) {
    if (pathToFolderName(dir) === folderName) {
      return dir;
    }
  }
  return null;
}

// ----------------------------------------
// ページ内容のパース
// ----------------------------------------

// [project_dir]: <folderName> を区切りとしてプロジェクトセクションに分割する
function parseProjectSections(text) {
  const sections = [];
  let currentDir = null;
  let currentLines = [];

  for (const line of text.split('\n')) {
    const m = line.match(/^\[project_dir\]:\s*(.+)$/);
    if (m) {
      if (currentDir !== null) {
        sections.push({ folderName: currentDir, content: currentLines.join('\n').trim() });
      }
      currentDir = m[1].trim();
      currentLines = [];
    } else {
      currentLines.push(line);
    }
  }

  if (currentDir !== null) {
    sections.push({ folderName: currentDir, content: currentLines.join('\n').trim() });
  }

  // [project_dir] が存在しない古い形式のページはそのまま返す
  if (sections.length === 0 && text.trim()) {
    sections.push({ folderName: null, content: text.trim() });
  }

  return sections;
}

// ----------------------------------------
// メイン
// ----------------------------------------
async function main() {
  const today = new Date().toISOString().slice(0, 10);

  console.log('Notion から子ページ一覧を取得中...');
  const children = await getInboxChildren();

  const summaryPages = children
    .map(b => ({ id: b.id, title: b.child_page?.title || '' }))
    .filter(p => /\d{4}-\d{2}-\d{2} Claude Code セッションサマリ/.test(p.title))
    .sort((a, b) => b.title.localeCompare(a.title))
    .slice(0, DAYS_TO_FETCH);

  if (summaryPages.length === 0) {
    console.log('サマリページが見つかりませんでした');
    return;
  }

  console.log(`${summaryPages.length} 件のサマリページを処理します`);

  // { "date:folderName" => [content, ...] } でセクションを集約してから書き出す
  const accumulated = new Map();

  for (const page of summaryPages) {
    const dateMatch = page.title.match(/(\d{4}-\d{2}-\d{2})/);
    if (!dateMatch) continue;
    const date = dateMatch[1];

    console.log(`\n取得中: ${page.title}`);
    const text = await getPageText(page.id);
    const sections = parseProjectSections(text);

    for (const { folderName, content } of sections) {
      if (!folderName) {
        console.log('  [project_dir] なし（旧形式）: スキップ');
        continue;
      }

      const key = `${date}:${folderName}`;
      if (!accumulated.has(key)) {
        accumulated.set(key, { date, folderName, pageTitle: page.title, contents: [] });
      }
      accumulated.get(key).contents.push(content);
    }
  }

  for (const { date, folderName, pageTitle, contents } of accumulated.values()) {
    const localPath = findLocalPath(folderName);
    if (!localPath) {
      console.log(`  → 未検出: ${folderName}`);
      continue;
    }

    console.log(`  → ${folderName} = ${localPath} (${contents.length} セッション)`);

    const sessionsDir = path.join(localPath, '.claude', 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });

    const body = contents.join('\n\n---\n\n');
    const sessionFile = path.join(sessionsDir, `${date}.md`);
    fs.writeFileSync(sessionFile, `# ${pageTitle}\n\n${body}\n`);
    console.log(`     ${sessionFile} に保存`);
  }

  console.log('\n完了');
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
