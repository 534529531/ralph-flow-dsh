# Issue 跟踪器：GitHub

本仓库的 issue 与 spec 都放在 GitHub Issues（`534529531/ralph-flow-dsh`）。所有操作走 `gh` CLI。

## 约定

- **新建 issue**：`gh issue create --title "..." --body "..."`。正文多行用 heredoc。
- **读取 issue**：`gh issue view <number> --json number,title,body,labels,comments`。
- **列出 issue**：`gh issue list --state open --json number,title,body,labels,comments --jq '[.[] | {number, title, body, labels: [.labels[].name], comments: [.comments[].body]}]'`，按需加 `--label` 与 `--state` 过滤。
- **把 issue 挂成父 issue 的子 issue**：`gh issue create --parent <parent> ...`，或事后 `gh issue edit <parent> --add-sub-issue <child>`（`gh` 2.94+）。旧版 `gh`：`gh api --method POST repos/<owner>/<repo>/issues/<parent>/sub_issues -F sub_issue_id=<child-db-id>`（数据库 id，见下方 **阻塞**）。不支持子 issue 时，在子 issue 正文顶部写 `Part of #<parent>`。
- **阻塞**：用 GitHub **原生 issue 依赖**，这是规范且界面可见的表达。`gh issue create --blocked-by <n>,<n> ...` 或 `gh issue edit <child> --add-blocked-by <blocker>`（`gh` 2.94+）。旧版 `gh`：`gh api --method POST repos/<owner>/<repo>/issues/<child>/dependencies/blocked_by -F issue_id=<blocker-db-id>`，其中 `<blocker-db-id>` 是阻塞者的数字**数据库 id**（`gh api repos/<owner>/<repo>/issues/<n> --jq .id`，不是 `#number`，也不是 `node_id`）。环境不支持依赖时，退化为在子 issue 正文顶部写一行 `Blocked by: #<n>, #<n>`。所有阻塞者关闭后，该 ticket 才算解除阻塞。
- **统计未关闭的阻塞者**：`gh api repos/<owner>/<repo>/issues/<n> --jq .issue_dependencies_summary.blocked_by`（只算未关闭；0 表示可开工）。`gh issue view <n> --json blockedBy` 也会列出已关闭的阻塞者，需要过滤：`--jq '[.blockedBy.nodes[] | select(.state == "OPEN")] | length'`。
- **评论**：`gh issue comment <number> --body "..."`。
- **加/去标签**：`gh issue edit <number> --add-label "..."` / `--remove-label "..."`。
- **关闭**：先 `gh issue comment <number> --body "..."` 说明，再 `gh issue close <number>`。对已关闭的 issue，`gh issue close --comment` 会丢掉评论但仍退出 0。

仓库从 `git remote -v` 推断；在 clone 目录内运行 `gh` 会自动这么做。

只往用户自己的仓库提 issue。除非用户拥有 `mattpocock/skills`（这些技能的来源仓库），否则绝不往那里提。在 fork 里 `gh` 可能默认指向上游父仓库，所以每次会话第一次 `gh issue create` 之前，先用 `gh repo view --json nameWithOwner` 确认目标；不是用户的仓库就先与用户确认。

## PR 作为 triage 入口

**PR 是否作为需求入口：否。**（若本仓库把外部 PR 当作功能请求，改成 `yes`；`/triage` 会读这个开关。）

设为 `yes` 后，PR 与 issue 走同一套标签与状态，用对应的 `gh pr` 命令：

- **读取 PR**：`gh pr view <number>`，再 `gh pr view <number> --comments`（非 TTY 下 `--comments` 只打印评论、不含正文），要 diff 用 `gh pr diff <number>`。
- **列出用于 triage 的外部 PR**：`gh api --paginate 'repos/{owner}/{repo}/pulls?state=open' --jq '.[] | select(.author_association | IN("OWNER","MEMBER","COLLABORATOR") | not) | {number, title, author: .user.login, author_association, labels: [.labels[].name]}'`。
- **评论 / 打标签 / 关闭**：`gh pr comment`、`gh pr edit --add-label`/`--remove-label`、`gh pr close`。

GitHub 的 issue 与 PR 共用一个编号空间，裸写 `#42` 可能指其中任一个：先 `gh pr view 42`，不行再 `gh issue view 42`。

## 技能要求“发布到 issue 跟踪器”时

新建一个 GitHub issue。

## 技能要求“取回相关 ticket”时

按上文 **读取 issue** 读取。

## Wayfinding 操作

供 `/wayfinder` 使用。**地图**是一个 issue，**子 ticket** 是它的子 issue。

- **地图**：单个带 `wayfinder:map` 标签的 issue，正文承载 Notes（笔记）/ Decisions-so-far（已定决策）/ Fog（迷雾）三段。`gh issue create --label wayfinder:map`。
- **子 ticket**：用 GitHub 子 issue 挂到地图下（见 **把 issue 挂成父 issue 的子 issue**）。子 issue 不可用时，把子项加进地图正文的任务列表，并在子 issue 正文顶部写 `Part of #<map>`。标签：`wayfinder:<type>`（`research`/`prototype`/`grilling`/`task`）。认领后分配给驱动的开发者。
- **阻塞**：见 **约定** 下的 **阻塞**。
- **前沿查询**：列出地图下未关闭的子项（`gh issue list --state open`，限定为地图的子 issue / 任务列表），去掉有未关闭阻塞者的（见 **统计未关闭的阻塞者**，或 `Blocked by` 行里仍有未关闭 issue）和已有 assignee 的；按地图顺序取第一个。
- **认领**：`gh issue edit <n> --add-assignee @me`，这是本次会话的第一次写入。
- **解决**：`gh issue comment <n> --body "<答案>"`，然后 `gh issue close <n>`，再把一条上下文指针（要点 + 链接）追加到地图的 Decisions-so-far。
