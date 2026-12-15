# PaperMind 贡献指南

先读[仓库规则](../../AGENTS.md)和[安装说明](../../README.md)。下面的命令以 `origin/main` 为例，使用前核实远端、目标分支及 fork 关系，替换大写占位符。代理仅在获得相应授权后提交、推送、发布或评审 PR、合并、改写历史或删除资源。已有授权在原范围内继续有效。

## 确认任务与工作目录

```bash
pwd
git branch -vv
git status --short --branch
git worktree list
git remote
git diff --stat
git diff --cached --stat
git ls-files --others --exclude-standard
```

先核对相关文件已暂存和未暂存的差异，保护他人的修改。约定交付物、验收范围、依赖和写入人。同一任务复用原分支和工作树。独立任务从最新目标分支开始，禁止直接在主分支开发。

在首次访问 GitHub 前用 `gh auth status`、`gh api user --jq .login` 和 `gh repo view --json nameWithOwner,url,defaultBranchRef` 核对身份和目标仓库。避免在共享日志中打印令牌或带凭据的远端 URL。

- 目录可独占且切换不会带入其他改动时，运行 `git fetch origin`，核实 `git log -5 --oneline origin/main`，再运行 `git switch -c TASK_BRANCH origin/main`。
- 如需保留原现场或并行开发，抓取后改用 `git worktree add -b TASK_BRANCH WORKTREE_PATH origin/main`。各工作树分别安装依赖，协调端口和数据目录。
- 分支使用 `<type>/<short-description>`，例如 `feat/reader-search`。常用类型有 `feat`、`fix`、`refactor`、`perf`、`test`、`docs`、`chore`、`ci` 和 `exp`。只有明确依赖未合并任务时才从其分支派生，记录合并顺序和同步责任人。

## 验证与提交

按 [package.json](../../package.json) 选择检查。用 `npm ci` 安装锁定依赖。代码变更运行 `npm test` 和 `npm run typecheck`。文档变更核对 Markdown 结构、相对链接和仓库路径，运行 `npm run test:architecture`、`npm run test:install` 和 `git diff --check`。行为验收见[验收清单](../testing/acceptance.md)。

一次提交只表达一个完整意图，带上必要的测试、配置和文档。明确选择文件或用 `git add -p` 选择改动。部分暂存时确认验证结果不依赖未包含的文件。

```bash
git diff -- FILE_PATH
git add -- FILE_PATH
git diff --cached --stat
git diff --cached
git diff --cached --check
git ls-files --unmerged
git status --short --branch
```

检查冲突、凭据、用户原件、数据库、缓存及生成物。用 `git config --get core.hooksPath` 和 `git rev-parse --git-path hooks` 核对钩子，按仓库配置检查文件大小和提交信息。不要绕过验证。

遵循 [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/)。使用 `<type>(<scope>): <summary>`，范围可省略，摘要默认中文，保留技术标识符。破坏性变更标记 `!` 或 `BREAKING CHANGE:` 并说明迁移方法。按暂存差异撰写消息并提交，推送前复核分支和最新提交。

```bash
git commit -m 'docs(reader): 说明阅读位置的恢复规则'
git show --stat --oneline HEAD
git status --short --branch
git push -u origin TASK_BRANCH
```

以上为首次推送示例。后续使用 `git push origin TASK_BRANCH`，同一任务继续更新原 PR。

## 预览与发布 PR

检查整个分支的交付内容，查询同名分支的既有 PR。

```bash
git fetch origin
git log --oneline origin/main..HEAD
git diff --stat origin/main...HEAD
git diff origin/main...HEAD
gh pr list --repo OWNER/REPO --head TASK_BRANCH --state all \
  --json number,url,state,headRefName,baseRefName
```

每个 PR 交付一个可独立验收的目标。标题沿用提交格式，正文说明问题、实现、最终行为、实际验证、未验证项、风险和迁移要求。将正文写入临时文件 `BODY_FILE`。核对来源仓库与分支后按情况选用一条命令，提前讨论时可加 `--draft` 创建草稿。

```bash
gh pr create --repo OWNER/REPO --base main --head TASK_BRANCH --title 'PR_TITLE' --body-file BODY_FILE
gh pr edit PR_NUMBER --repo OWNER/REPO --body-file BODY_FILE
```

## 评审、检查与合并

使用 GitHub 实际返回的 PR 编号。对照需求阅读已发布差异、讨论、评审结果、行内评论和检查。修复后在原分支重新验证并更新 PR，实质变更应重新请求评审。

```bash
gh pr diff PR_NUMBER --repo OWNER/REPO
gh pr view PR_NUMBER --repo OWNER/REPO --comments
gh api --paginate repos/OWNER/REPO/pulls/PR_NUMBER/comments
gh pr view PR_NUMBER --repo OWNER/REPO \
  --json state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,reviews,reviewDecision,statusCheckRollup
gh pr checks PR_NUMBER --repo OWNER/REPO
```

核对检查对应的提交和事件。GitHub Actions 失败时，从关联检查确定运行编号，用 `gh run view RUN_ID --repo OWNER/REPO --log-failed` 查看日志。区分失败、待完成、跳过、缺失和查询失败。共享同一账号的代理不能代替独立审批。

三点差异从共同祖先计算。合并前抓取最新目标，验证与目标分支组合后的结果，再刷新 PR 状态和检查。满足验收、必需检查与评审要求并解决阻塞反馈后，按约定方式合并。以下仅示例约定使用 squash 的情形，`HEAD_SHA` 取自刚核验的 `headRefOid`。

```bash
gh pr merge PR_NUMBER --repo OWNER/REPO --squash --match-head-commit HEAD_SHA
gh pr view PR_NUMBER --repo OWNER/REPO --json url,state,mergedAt,mergeCommit
```

以返回状态确认结果，排队时仅报告已排队。合并后抓取远端，在主分支所属工作树安全时用 `git merge --ff-only origin/main` 同步。发生分叉时停止并核查。待任务结束、写入停止、依赖已处理且改动已保留，检查未跟踪和忽略文件。获得清理授权后，从其他目录用 `git worktree remove WORKTREE_PATH` 移除工作树，另行处理分支。若 `git branch -d TASK_BRANCH` 拒绝删除，先核对 PR 和保留的提交。

## 安装包和发布草稿

在 Actions → Release → Run workflow 选择分支和平台。默认的 `all` 构建全部七个安装包，也可选 `win32`、`darwin` 或 `linux`。手动运行只生成附件，保留 7 天。解压对应的 `pkg-*` 和 `checksums` 后，用清单核对安装包的 SHA-256。

| 平台 | x64 | ARM64 |
| --- | --- | --- |
| Windows | EXE | EXE |
| macOS | DMG | DMG |
| Linux | DEB、RPM | DEB |

正式发布前，确认目标提交、版本号和发布授权。推送与 `package.json` 版本对应的标签（如 `v0.1.0`）会触发全部平台打包。所有构建和校验通过后，工作流创建附带更新说明、安装包和 `checksums-sha256.txt` 的 Release 草稿。维护者检查草稿和真机测试结果后手动发布。Windows 包未做发布者签名，macOS 使用本地临时签名，未公证。
