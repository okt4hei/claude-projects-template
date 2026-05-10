# claude-session-sync

Claude Code のセッション履歴を深夜に自動要約し、翌朝の CLAUDE.md コンテキストを
自動で引き継ぐ仕組み。

## 全体の流れ

```
【退勤前(WSL2 cron)】
~/.claude/projects/ → git push → private GitHub repo

【深夜(GitHub Actions cron)】
JSONL の当日 diff → Claude で要約 → Notion に保存

【朝(WSL2 cron)】
Notion → fetch → .claude/sessions/YYYY-MM-DD.md + summary.md 更新
```

## セットアップ

### 1. ~/.claude/projects/ を git リポジトリにする

```bash
cd ~/.claude/projects
git init
git remote add origin git@github.com:<your-username>/claude-session-sync.git
echo "*.jsonl" >> ~/.gitignore_global  # 他のリポジトリに影響しないよう念のため
git add -A
git commit -m "initial"
git push -u origin main
```

### 2. このリポジトリを ~/.claude/projects/.github/ に配置

workflow ファイルは `~/.claude/projects/.github/workflows/nightly-summary.yml`
scripts は `~/.claude/projects/scripts/` に配置。

### 3. GitHub Secrets に以下を登録

| Secret 名 | 値 |
|---|---|
| `CLAUDE_CODE_OAUTH_TOKEN` | `claude setup-token` で取得したトークン |
| `NOTION_API_KEY` | Notion インテグレーションのトークン |
| `NOTION_INBOX_PAGE_ID` | Hub の Inbox ページ ID |

### 4. WSL2 の cron を設定

```bash
crontab -e
```

以下を追記:

```cron
# 退勤前(17:55)に push
55 17 * * 1-5 cd ~/.claude/projects && git add -A && git commit -m "sync $(date +\%F)" && git push >> ~/.claude/sync.log 2>&1

# 朝(9:00)に各プロジェクトのコンテキストを更新（~/以下を自動スキャンして各リポジトリに配置）
0 9 * * 1-5 NOTION_API_KEY=<key> NOTION_INBOX_PAGE_ID=<id> node ~/.claude/projects/scripts/fetch-context.js >> ~/.claude/fetch.log 2>&1
```

### 5. 各プロジェクトの CLAUDE.md に追記

```markdown
## 直近のセッションサマリ
@.claude/summary.md
```

### 6. 各プロジェクトの .gitignore に追加

```
.claude/
```

## ファイル構成（各プロジェクト側）

```
your-project/
  .claude/            ← .gitignore 対象
    sessions/
      2026-05-10.md   ← 日別詳細(Notion から fetch)
      2026-05-09.md
    summary.md        ← 直近3日サマリ(CLAUDE.md から @参照)
  CLAUDE.md           ← @.claude/summary.md を参照
```
