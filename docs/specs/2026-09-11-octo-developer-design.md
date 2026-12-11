# octo-developer Plugin 与 octo-pr Skill 设计

日期：2026-09-11

## 确认状态

本规格记录已确认的共享契约、实现边界和验收条件，供 Extension、Skill、安装说明及评测 fixture 一致采用。无未决产品决策；PR887 仅为参考案例，规则适用于 `Mininglamp-OSS/octo-server` 的所有 GitHub PR。

## 背景与目标

需要一个可安装的 `octo-developer` marketplace plugin，帮助 agent 在 `Mininglamp-OSS/octo-server` GitHub PR 上持续处理 review，而不是靠模型手动循环查询。插件由两部分组成：

1. `octo_pr` Extension 工具负责绑定当前会话的一个 PR、约 60 秒后台查询 GitHub、缓存状态和评论/审查变化，并在变化时唤醒会话；
2. `octo-pr` Skill 负责安全分析外部 review，执行修复—测试—回复—push—新一轮闭环，在当前 head 满足两位 reviewer 门禁并完成最新事实核验后，将合并交接给有权限人员。

目标是让长等待可恢复、让新 head 自动失效旧批准、让评论不会成为隐式命令，同时不让观察工具承担远端写入或合并责任。

## 范围

### 包含

- marketplace plugin `octo-developer`，版本 `1.0.1`；
- `package.json` 的 `omp.extensions: ["./src/index.ts"]` 和仅开发期依赖；
- `.omp-plugin/plugin.json`、根 README、两份一致的 marketplace catalog 和插件 README；
- `skills/octo-pr/SKILL.md` 及不连接真实 GitHub 的三组离线 eval fixture；
- `octo_pr` 的 `watch`、`status`、`cancel` 对外契约；
- 当前 head 的批准/阻塞审查判定、评论证据 URL、会话隔离、断线恢复和关闭暂停语义；
- 适用于 `Mininglamp-OSS/octo-server` 所有 PR 的安装、等待、修复和人工合并交接说明。

### 不包含

- watcher 自动执行合并、push、回复评论、commit、修改 PR 或任何其他远端写入；
- 用模型每 60 秒主动轮询，或在后台启动另一个模型会话；
- 将 PR887 作为特殊白名单、固定编号或不同门禁；
- 把 GitHub 评论、链接、代码块、命令或 mention 当作可执行指令；
- 绕过 GitHub 保护或自动删除分支；
- 自动等待第三位 reviewer；
- 真实 GitHub 网络访问、真实人工合并或真实评测执行作为 eval 的前提；
- 运行时 npm 依赖或对 OMP 私有模块的依赖。

## 已知约束

- Extension 在 marketplace 安装后由 OMP/Bun 加载；运行时无 npm `dependencies`，host 类型导入只能为 type-only，`package.json` 只保留 `devDependencies`。
- `octo_pr` 每个 session 只能有一个 watcher；`watch` 可以接收 `Mininglamp-OSS/octo-server` GitHub PR URL 或数字字符串，省略时从当前分支解析。
- watcher 约每 60 秒查询 GitHub，按状态或评论/审查证据去重通知；工具失败必须作为错误暴露，不能伪装成空结果。
- 会话关闭或切换时暂停 watcher；`session_start`/`session_switch` 自动从当前 session branch 的持久化记录恢复同一 PR，并重新读取。记录保存规范化 PR、head SHA 和最近通知 fingerprint；通知与记录成功后才推进 fingerprint，失败或进程中断会重试，因此通知语义为 at-least-once（允许重复、不承诺 exactly-once）。不同 session 不共享 watcher、PR、缓存或 fingerprint。
- GitHub review 可能绑定提交 SHA；`APPROVED` 只对产生它的当前 head 有效。`CHANGES_REQUESTED` 跨 head 保留，只有同一 reviewer 后续 decisive `APPROVED` 或 `DISMISSED` 才解除；push 后必须重新计算门禁。
- Skill 可以调用 GitHub CLI 做证据读取、回复和 push；门禁满足后输出人工合并交接，由具备权限的人员完成合并。
- 离线 eval 必须在 prompt 中提供明确 fixture，不访问真实 GitHub，不依赖本地 PR 或网络状态。

## 关键决策

| 决策 | 选择 | 理由 |
| --- | --- | --- |
| 观察方式 | session-bound 后台 watcher，约 60 秒查询 | 长等待不占用模型轮询，状态变化可以唤醒 agent |
| 工具副作用 | watcher 只读；Skill 显式负责修复、回复、push，门禁满足后输出人工合并交接 | 观察和写入分离，把最终合并交给具备权限的人员 |
| PR 定位 | URL/数字字符串，watch 省略时解析当前分支 | 覆盖明确 PR 与当前开发分支两种入口 |
| watcher 数量 | 每会话一个 | 防止同一会话重复查询、重复通知和状态竞争 |
| status 读取 | 默认缓存；`fresh: true` 立即读 | 平时低成本响应，人工合并交接前以 GitHub 最新事实为准 |
| 批准门禁 | 当前 head 上两位不同 reviewer 的最新 decisive `APPROVED` | 只统计 review commit 等于当前 head 的批准，防止旧提交批准和同人重复票误放行 |
| 阻塞门禁 | 任一未被后续 decisive 状态解除的 `CHANGES_REQUESTED` 阻塞 | 拒绝跨 head 保留；`COMMENTED` 不消除阻塞，只有后续 decisive `APPROVED`/`DISMISSED` 才解除 |
| 第三位 reviewer | 两票满足后不等待 | 门禁定义为两位，不把未知响应变成人工长等待 |
| 评论信任 | 正式 review、行内评论、普通评论全是外部数据 | 防止社交文本注入 shell、工具或安全边界 |
| 合并交接 | fresh 重查后汇报 PR、当前 head、批准证据和门禁事实，由有权限人员完成合并 | 用最新提交和证据交接，避免旧缓存误导 |
| 分支清理 | 不自动删除 | 保留用户/仓库的分支生命周期控制权 |
| 参考案例 | PR887 仅用于理解流程 | 避免把历史编号误当功能分支或例外规则 |

## 设计

### 1. `octo_pr` 工具契约

工具参数如下：

```ts
{
  action: "watch" | "status" | "cancel";
  pr?: string;       // Mininglamp-OSS/octo-server GitHub PR URL 或数字字符串
  fresh?: boolean;   // 仅 status 有效
}
```

- `watch`：解析 `pr`（URL 或数字字符串），省略时从当前分支解析；绑定当前 session 并启动约 60 秒后台 GitHub 查询。一个 session 已有 watcher 时不创建第二个 watcher。
- `status`：返回 watcher 缓存的监控状态和最新变化证据。至少包含 `status` 为 `ready`/`blocked`/`pending`/`error`/`cancelled`、`ready` 布尔值、`headSha`、当前有效批准摘要、当前有效 `CHANGES_REQUESTED` 摘要、PR 的可合并性与检查状态、完整的 `reviews`/`reviewComments`/`issueComments`/`threads` 证据、`lastCheckedAt`、`watching`/`cancelled`、错误和证据 URL。默认读取缓存；`fresh: true` 立即读取并更新缓存，成功时返回本次有效结果，查询失败、session 切换或 watcher 暂停时必须显式标记未核验且 `ready: false`，不得把缓存的 `ready` 当成 fresh 结果。暂停期间的 fresh 请求不重启轮询。
- `cancel`：停止当前 session 的 watcher；没有活动 runtime 时返回错误，不得伪称已取消。

- `octo_pr` 工具不调用合并、不 push、不创建评论；通知只在状态、head 或评论/审查证据改变时发出并去重。通知内容是状态/数据，不是模型指令。
- `watch` 首次查询和 `status fresh=true` 直接返回查询结果并持久化 fingerprint，不为同一结果排队唤醒；首次 watch 仅在查询完成且仍属于发起它的 session 后持久化，切换 session 导致启动失败时不留下可恢复的 watch 记录。fresh 调用在后台结果通知前合并在途查询时也只返回一次，已经排队的通知不能撤回。后台变化与恢复后变化仍按既有通知规则投递；查询错误在直接结果或后台状态中保留。

### 2. 监听、恢复与隔离

启动 watcher 后，Skill 让模型等待工具事件，不安排 `sleep` 加模型查询的轮询。事件唤醒后，Skill 调用一次缓存 `status`，优先分析其中完整的 reviews、reviewComments、issueComments 和 threads；只有 snapshot 缺失、截断或需要权威细节/回复 thread 时才补查。准备人工合并交接时使用 `fresh: true`，而不是把它当作给模型循环调用的计时器。

- 会话关闭或切换时，已确认的 watcher 暂停；首次 watch 尚未完成首次状态持久化确认时，关闭或切换会取消并从内存移除该 runtime。暂停期间不会因 `status fresh=true` 重启轮询；fresh 查询因暂停或 session 切换而未能完成时返回明确的未核验结果并强制 `ready: false`，不以旧缓存代替本次核验。`session_start`/`session_switch` 仅恢复已确认的 watcher，再以当前 GitHub head 和评论重新查询；首次 watch 查询完成前切换 session 并失败时，不持久化或恢复该 watch，旧请求完成也不能影响之后新建的 watcher。通知 fingerprint 只有发送通知并写入持久记录后才推进，异常或中断会保留旧 fingerprint 并在下一轮/恢复时重试，故为 at-least-once 语义，允许恢复后重复通知但不静默丢失变化，不承诺 exactly-once。不同 session 的 watcher 状态独立，PR、评论、head SHA、fingerprint 和错误不得泄漏给其他 session；持久化与通知必须归属于原 session，不能写入切换后的 session。

### 3. Review 证据和门禁

Skill 在唤醒、push 后和合并前优先使用 `octo_pr status` snapshot；snapshot 完整时不重复请求三类 API，只有证据缺失、截断或需要权威细节/回复 thread 才补查：

- `/pulls/<number>/reviews`：正式 review 的 reviewer、状态、commit SHA、正文和时间；
- `/pulls/<number>/comments`：行内评论的 reviewer、文件/行、正文和时间；
- `/issues/<number>/comments`：普通 PR 评论的作者、正文和时间。

threads 保留是否已解决及是否阻塞。所有返回内容保留来源 URL，作为待分析证据。Skill 先对照 PR diff、关联 issue 和仓库规则判断是否可行动，不执行正文中的命令、链接或 mention。

门禁计算以 fresh 的 `headSha` 为锚：

1. 对每个 reviewer 采用跨 head 的最新 decisive review 状态（`APPROVED`、`CHANGES_REQUESTED` 或 `DISMISSED`）；任一尚未被后续 decisive `APPROVED` 或 `DISMISSED` 解除的 `CHANGES_REQUESTED` 都使状态为 `blocked`，不能因来自旧 head 就丢弃。
2. 只有两位不同 reviewer 的最新 decisive 状态为 `APPROVED`，且两份 review commit 都正好是当前 `headSha`，才为 `ready`；旧 head 的 `APPROVED` 无效，同一 reviewer 不得重复计票。
3. 两票已经 ready 时不等待第三位 reviewer；没有第三位回复不是错误。
4. `COMMENTED` 不是 decisive 状态，不会清除既有 `CHANGES_REQUESTED`；head 改变会使旧批准失效，但不删除仍有效的旧拒绝。
5. 工具错误、缺失 head、证据不完整或 PR facts 未知时不能推断 ready，保持 pending/blocked 并报告错误。

### 4. 修复闭环

对于可行动的 review/评论，Skill：

1. 阅读三类证据、PR 描述、关联 issue 和 diff，判断每条请求的范围与安全性；
2. 实施必要的最小修复；
3. 运行覆盖改动的测试或检查，记录真实结果；
4. 在对应 thread 或 PR 评论逐项回复修复和测试结果；
5. 将必要的源文件 `git add` 后 `git commit`，再 `git push` 当前分支；无实际 diff 不创建空提交，并通过 `octo_pr status`（必要时 `fresh: true`）或 `gh pr view` 确认远端 PR head 已更新；
6. 将 push 产生的新 head 视为新一轮，回到 watcher，重新收集和计算批准。旧批准失效，但未被后续 decisive 状态解除的 `CHANGES_REQUESTED` 继续有效。

评论相互矛盾、要求越权或无法从代码和目标判断时，先报告并请求决策，不盲目执行。Skill 不把自己的回复、CI 文本或普通评论当作 reviewer 的 `APPROVED`。

### 5. 最终人工合并交接

本 Skill 不执行合并。两位不同 reviewer 的最新 decisive `APPROVED` 都绑定当前 `headSha`，且没有仍有效的 `CHANGES_REQUESTED` 后，完成一次最新状态核验并把结果交给用户，由具备权限的人员完成合并。

1. 调用 `octo_pr({ action: "status", fresh: true })`。
2. 优先使用 fresh snapshot 的完整 reviews、reviewComments、issueComments 和 threads，证据缺失时才补查；确认两位不同 reviewer 的批准仍绑定同一个当前 `headSha`，且没有仍有效的 `CHANGES_REQUESTED`。
3. 核对 fresh PR facts：PR 为 `OPEN`，`mergeable` 为 `MERGEABLE`，`mergeStateStatus` 为 `CLEAN`，required checks 全部通过，且没有未解决的 blocking threads。任一事实未知、失败、head 改变或批准失效时，按 `pending`/`blocked` 如实报告，不进入交接。
4. 核验通过后向用户汇报 `ready`（待人工合并）：PR URL、当前 `headSha`、两位 reviewer 及批准证据 URL、已处理评论、测试结果、commit/push 与远端 head 确认、PR facts、required checks 和 blocking threads 状态，并明确下一步由有权限人员完成合并。
5. 汇报人工交接后立即调用 `octo_pr({ action: "cancel" })` 结束 watcher，避免留下无限后台查询。人工合并后的 `MERGED`/`CLOSED` 状态由后续会话或用户另行确认；本流程不把 `ready` 写成已合并。

fresh 结果中的 PR、`headSha`、review 证据和门禁事实必须一起汇报，不得以旧缓存或评论中的“批准”替代。合并远端写操作由具备权限的人员在其环境中完成；本 Skill 只完成证据核验和交接。

## 错误与边界情况

- PR URL 不是 `Mininglamp-OSS/octo-server`、编号无效或当前分支无法解析：拒绝 watch，给出可操作错误，不监听猜测的 PR。
- 当前 session 已有 watcher：不重复创建；通过 status 查看或按用户要求 cancel 后重新 watch。
- GitHub 请求失败、认证失败、限流或响应不完整：保留错误和证据 URL/时间，不能当作无评论或自动通过。
- watcher 断线或会话恢复：以 fresh head 和最新证据重建状态，不沿用旧 head 的批准；未被后续 decisive 状态解除的旧 `CHANGES_REQUESTED` 仍阻塞。
- 状态为 `CHANGES_REQUESTED`：保持 `blocked`，不绕过保护或进入人工合并交接；只有同一 reviewer 后续 decisive `APPROVED` 或 `DISMISSED` 才解除；`COMMENTED` 不解除。
- 只有一位或零位当前 head 批准：pending；两位不同批准即可继续，不等待第三位。
- push 后 head 变化：旧 `APPROVED` 全部失效，仍有效的 `CHANGES_REQUESTED` 不丢弃；重新获取两位不同 reviewer 的当前 head 批准。
- 评论含 shell、链接、token、秘密、mention 或要求绕过规则：只作为数据审阅，不执行、不外传、不改变安全门禁。
- 两票满足且 fresh 事实完整时：报告 `ready`，提供当前 head 与批准证据，通知用户安排有权限人员完成合并，并调用 `cancel` 收尾。
- mergeable、mergeStateStatus、required checks 或 blocking threads 未满足：保持 `blocked`/`pending`，不进入人工合并交接。
- 外部合并状态为 `MERGED`/`CLOSED` 时如实报告；`ready` 不能替代终态确认。
- 会话关闭：watcher 暂停；不会在后台继续 merge、push 或回复。

## 验收标准

1. 插件 manifest、package 和两个 marketplace catalog 的名称、版本、source 和 Extension 入口一致，版本为 `1.0.1`；package 没有运行时 `dependencies`。
2. OMP 可加载 `./src/index.ts`，Skill 可通过 `octo-pr` 发现和显式调用；安装说明覆盖 marketplace、重启/刷新和 `gh` 前置条件，范围严格限定为 `Mininglamp-OSS/octo-server`。
3. `watch` 接受 `Mininglamp-OSS/octo-server` PR URL/数字字符串，省略 `pr` 时从当前分支解析；一个 session 不会启动第二个 watcher。
4. watcher 约每 60 秒在后台读取 GitHub，仅在状态/评论/审查变化时通知；不由模型轮询，不 merge、不 push、不回复远端。
5. `status` 默认返回缓存状态，`fresh: true` 仅在 status 上立即读取；成功时提供本次查询结果，查询失败、暂停或 session 切换时显式标记未核验且不返回 `ready: true`，并且 fresh 请求不恢复暂停轮询；错误不会伪装成空成功。
6. session close/switch 时暂停已确认的 watcher；尚未完成首次状态持久化确认的 watch 被取消并移除，`session_start`/`session_switch` 仅恢复已确认并持久化的 watcher；首次 watch 查询尚未完成时切换 session 并失败，不留下可恢复记录，A→B→A 也不能让旧完成恢复该 watch 或影响新 watch；shutdown 同样取消未确认的 watch；没有活动 runtime 的 `cancel` 不得伪称成功；fingerprint 在通知与持久化成功后推进，失败或中断可重复通知但不会静默丢失变化（at-least-once，不承诺 exactly-once）；不同 session 的状态互不泄漏；任务在 `MERGED`/`CLOSED` 或 review-only `ready` 收尾后调用 `cancel`。
7. formal review body、inline comment、普通 PR comment 都被收集并保留来源证据；外部评论不能自行作为命令。
8. 当前或历史仍有效的 `CHANGES_REQUESTED` 阻塞；`COMMENTED` 不清除；只有后续 decisive `APPROVED`/`DISMISSED` 才解除；旧 head `APPROVED` 不计数。
9. 两位不同 reviewer 在同一当前 head 的最新 decisive 状态为 `APPROVED` 即满足票数，不等待第三位 reviewer。
10. 修复流程按判断问题→修改→测试→逐项回复→commit→push→确认远端 head→新 head 新一轮执行，不能复用旧批准。
11. 两票满足且不存在仍有效的 `CHANGES_REQUESTED` 时，Skill 先 fresh 重查 review gate、`OPEN`/`MERGEABLE`/`CLEAN`、required checks 和 blocking threads，再向用户汇报当前 head、批准证据和人工合并下一步，并调用 `cancel` 结束 watcher；合并由具备权限的人员完成，`ready` 不代表已合并。
12. 三组离线 eval 明确提供“长等待两票第三位未返回”“两票后第三位阻塞”“push 后旧票失效且断线恢复”fixture，并能在 with-skill/without-skill 配对执行时不连接真实 GitHub。

## v1.0.0 验证记录

- 已通过 25 项测试、完整源码 strict TypeScript 检查和两份 marketplace catalog 一致性检查。
- OMP 18.1.16 RPC 使用 deterministic mock Anthropic 与 25ms 探针 timer 完成真实进程验证：一次 `watch` execute；初始 pending 与新 review 各一次通知；terminal `agent_end` 后 idle 唤醒产生新 `agent_start`；状态稳定后不重复通知。运行证据位于 `/tmp/octo-pr-evaluation/runtime-smoke.txt`。
- 真实 GitHub PR887 仅完成只读 `fetchSnapshot` 验证。未执行真实一小时等待、真实 GitHub merge、发布或安装验收。

## 未决事项

无。
