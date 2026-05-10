const { execSync, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const https = require('https');

// ----------------------------------------
// 1. 今日（00:00以降）のコミットハッシュを取得
// ----------------------------------------
function getTodayCommits() {
  try {
    const out = execSync(
      `git log --after="24 hours ago" --format="%H" -- "*.jsonl"`,
      { encoding: 'utf8' }
    );
    return out.trim().split('\n').filter(h => h);
  } catch {
    return [];
  }
}

// 今日のコミットで変更された JSONL ファイル一覧を返す
function getChangedJsonlFiles(commits) {
  const files = new Set();
  for (const hash of commits) {
    try {
      const out = execSync(`git show --name-only --format="" ${hash}`, { encoding: 'utf8' });
      out.trim().split('\n')
        .filter(f => f.endsWith('.jsonl') && f)
        .forEach(f => files.add(f));
    } catch {}
  }
  return [...files];
}

// ----------------------------------------
// 2. 今日のコミット群から差分行を取得
// ----------------------------------------
function getDiffLines(file, commits) {
  const lines = [];
  for (const hash of commits) {
    try {
      const diff = execSync(`git show ${hash} -- "${file}"`, { encoding: 'utf8' });
      diff.split('\n')
        .filter(l => l.startsWith('+') && !l.startsWith('+++'))
        .map(l => l.slice(1))
        .filter(l => l.trim())
        .forEach(l => lines.push(l));
    } catch {}
  }
  return lines.join('\n');
}

// ----------------------------------------
// 3. JSONL からテキストを抽出
//    ツール呼び出し等は除いて人間/AIの発言のみ
// ----------------------------------------
function extractMessages(jsonlContent) {
  const messages = [];
  for (const line of jsonlContent.split('\n')) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      // 実際のフォーマット: { type: "user"|"assistant", message: { role, content } }
      const role = obj.type;
      const raw = obj.message?.content ?? obj.content;

      if (role === 'user') {
        const content = typeof raw === 'string'
          ? raw
          : Array.isArray(raw)
            ? raw.filter(c => c.type === 'text').map(c => c.text).join('')
            : '';
        if (content.trim()) messages.push(`[User]\n${content.slice(0, 800)}`);
      }

      if (role === 'assistant') {
        const content = typeof raw === 'string'
          ? raw
          : Array.isArray(raw)
            ? raw.filter(c => c.type === 'text').map(c => c.text).join('')
            : '';
        if (content.trim()) messages.push(`[Claude]\n${content.slice(0, 800)}`);
      }
    } catch {
      // JSON parse 失敗行はスキップ
    }
  }
  // 直近 40 メッセージに絞る（トークン節約）
  return messages.slice(-40).join('\n\n');
}

// ----------------------------------------
// 4. Claude で要約（headless mode）
// ----------------------------------------
function summarize(projectName, text) {
  const prompt = `以下は Claude Code のセッションログ（本日の差分）です。
プロジェクト: ${projectName}

${text}

---
以下の形式で日本語で簡潔に要約してください:

## やったこと
- (箇条書き)

## 未解決・積み残し
- (箇条書き。なければ「なし」)

## 次やること
- (箇条書き。明確なものだけ)

## 知見メモ
- (再利用できそうな判断・発見があれば。なければ省略)`;

  try {
    const result = spawnSync(
      'claude',
      ['-p', prompt],
      {
        encoding: 'utf8',
        timeout: 120_000,
        env: { ...process.env }
      }
    );
    if (result.error) throw result.error;
    return (result.stdout || '').trim() || '（要約結果が空でした）';
  } catch (e) {
    return `要約エラー: ${e.message}`;
  }
}

// ----------------------------------------
// 5. Notion Inbox ページに子ページとして追加
// ----------------------------------------
function postToNotion(title, content) {
  return new Promise((resolve, reject) => {
    // Notion ブロック: 2000文字制限があるため段落に分割
    const chunks = [];
    for (let i = 0; i < content.length; i += 1900) {
      chunks.push({
        object: 'block',
        type: 'paragraph',
        paragraph: {
          rich_text: [{ type: 'text', text: { content: content.slice(i, i + 1900) } }]
        }
      });
    }

    const body = JSON.stringify({
      parent: { page_id: process.env.NOTION_INBOX_PAGE_ID },
      properties: {
        title: [{ text: { content: title } }]
      },
      children: chunks
    });

    const req = https.request(
      {
        hostname: 'api.notion.com',
        path: '/v1/pages',
        method: 'POST',
        headers: {
          Authorization: `Bearer ${process.env.NOTION_API_KEY}`,
          'Content-Type': 'application/json',
          'Notion-Version': '2022-06-28',
          'Content-Length': Buffer.byteLength(body)
        }
      },
      res => {
        let data = '';
        res.on('data', d => (data += d));
        res.on('end', () => {
          const parsed = JSON.parse(data);
          if (parsed.object === 'error') reject(new Error(parsed.message));
          else resolve(parsed);
        });
      }
    );
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

// ----------------------------------------
// メイン処理
// ----------------------------------------
async function main() {
  const today = new Date().toISOString().slice(0, 10);
  const commits = getTodayCommits();

  if (commits.length === 0) {
    console.log('本日のコミットなし。終了。');
    return;
  }

  console.log(`本日のコミット: ${commits.length} 件`);

  const changedFiles = getChangedJsonlFiles(commits);

  if (changedFiles.length === 0) {
    console.log('本日更新されたセッションなし。終了。');
    return;
  }

  console.log(`処理対象: ${changedFiles.length} ファイル`);

  const summaries = [];

  for (const file of changedFiles) {
    const projectDir = path.dirname(file);
    const projectName = projectDir;

    console.log(`処理中: ${projectDir}`);

    const diffLines = getDiffLines(file, commits);
    if (!diffLines) {
      console.log(`  → 差分なし。スキップ。`);
      continue;
    }

    const text = extractMessages(diffLines);
    if (!text) {
      console.log(`  → 有効なメッセージなし。スキップ。`);
      continue;
    }

    const summary = summarize(projectName, text);
    summaries.push({ projectDir, projectName, summary });
    console.log(`  → 要約完了`);
  }

  if (summaries.length === 0) {
    console.log('要約対象なし。終了。');
    return;
  }

  // まとめて1ページに書き出す
  // [project_dir] はフォルダ名（生）を保持する。fetch-context.js がローカルパスの照合に使う
  const fullContent = summaries
    .map(({ projectDir, projectName, summary }) =>
      `[project_dir]: ${projectDir}\n# ${projectName}\n\n${summary}`)
    .join('\n\n---\n\n');

  const pageTitle = `${today} Claude Code セッションサマリ`;

  try {
    const result = await postToNotion(pageTitle, fullContent);
    console.log(`Notion 保存完了: ${result.url}`);
  } catch (e) {
    console.error(`Notion 保存失敗: ${e.message}`);
    process.exit(1);
  }
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
