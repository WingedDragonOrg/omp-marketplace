# octo

使用 Oh My Pi 的 `read`、`write`、`edit`、`glob`、`grep` 和 `find` 操作 Octo 聊天消息、文档、HTML、Drive 资源及 Loop 任务和评论。安装后启动新会话：

```sh
omp plugin marketplace add WingedDragonOrg/omp-marketplace
omp plugin install octo@winged-dragon-org
```

需要在运行 OMP 的环境中安装并配置 `octo-cli`。在 `/settings` → **Tools** → **Available Tools** 的 **Octo profile** 设置原生工具使用的 profile，默认是 `default`。原生 URI 和支持的 Octo 网页链接可通过唯一、非空的 `profile=<name>` 为单次操作选择 profile，优先于设置。设置为 `default` 时，环境凭据 `OCTO_BOT_ID`、`OCTO_TOKEN` 或 `OCTO_BOT_TOKEN` 沿用 CLI 的优先级；设置其他 profile 或在 URI 显式指定时使用该 profile。task credential mode 使用任务身份，忽略设置并拒绝 URI 显式指定 profile。格式错误、重复或未知查询参数会报错；所选身份贯穿读取、预览、写入和编辑快照。认证或权限错误会提示选择 profile 或更改设置。

插件针对 OMP 18.18.7 的内部协议和原生工具接口实现；升级 OMP 后应先验证兼容性。Octo 文档的 `edit` 使用 OMP 的 hashline 模式，包含按行范围读取和快照校验。某些模型会将 hashline 自动切换为其他编辑模式；如需固定 hashline，可将 `edit.mode` 设为 `hashline` 并在启动 OMP 前设置 `PI_STRICT_EDIT_MODE=1`。

在 `/settings` → **Tools** → **Available Tools** 中使用 **Octo** 开关启用或关闭 Octo 支持，默认开启。关闭后，Octo 操作不可用，普通本地文件和其他 URI 不受影响。

### 点击打开

在 OMP 普通终端的 `/settings` 中开启 **Tools → Extensions → Extension Reply Renderers** 和 **Appearance → Display → Mouse Click-to-Focus**，即可点击助手回复和 `read`、`grep`、`find` 等工具结果中的 `octo://` 资源链接，用系统默认浏览器打开。开启鼠标后，选中文字需按住 `Shift` 拖动。只开第一项时，可以按 `Alt+O` 选择回复中的链接；OMP 19 的键盘列表只收录助手回复。

| 链接 | 浏览器打开的位置 |
| --- | --- |
| Loop 项目、任务 | 对应的项目或任务详情 |
| 评论、回复、子任务列表、标签、时间线、执行记录、附件、订阅和用量 | 所属任务详情 |
| 工作区、任务列表、成员、专家、专家团等 | Loop 首页，沿用网页版当前工作区 |
| Docs、HTML 列表 | 文档首页 |
| 文档、评论、版本、附件、成员、工作表和单元格范围 | 所属文档或表格 |
| Drive 空间、文件夹、文件、分享列表和历史版本 | 对应空间、文件夹、文件预览或挂载文档 |

链接可带原生列表筛选参数和 `?profile=<name>`。浏览器按所选 profile 的网关打开，访问权限由浏览器登录账号决定。网页版不恢复工具的筛选、分页、排序，也不自动定位评论、历史版本或单元格。`_help`、`_schema`、`_actions` 和仅用于写入的路径保留为普通文本。点击或键盘选中后才查询跳转所需的信息。

### 路径与操作

从 `read octo://` 查看各域入口。快速查看任务用 `.../tasks?limit=3&fields=task_id,title,status`，向后翻页加 `&offset=3`。任务还可按 `status`、`priority`、`assignee_id`、`label_ids` 在服务端筛选。未指定排序时，分页接口只读取所需页；加 `&sort=updated_at&order=desc` 做全局排序时先读完整列表，再截取和选取字段。写入回执提供 `operation`、`outcome`、`uri`、`links`。

写入后用 `read` 读取回执中的 `links.verify`。有确定 ID 时读实例，否则到相应集合核对。`outcome: "unknown"` 表示服务器可能已经执行，先核实，不重复提交；同名或相同内容不能证明就是这次请求。

`read` 集合列出资源，`write` 可创建的集合新增一项（正文为 JSON），已有资源则先 `read` 实例再更新。集合路径末尾的 `/` 可省略。

| 路径 | `read` 结果 |
| --- | --- |
| `octo://im/` | 聊天入口和操作路径 |
| `octo://im/groups` | 当前机器人已加入的群聊 |
| `octo://im/groups/<groupId>/members` 或 `.../threads` | 群成员或群内话题 |
| `octo://im/users/<uid>/messages` | 与指定用户的单聊记录 |
| `octo://im/groups/<groupId>/messages` | 群聊记录 |
| `octo://im/threads/<threadId>/messages` | 话题记录，`threadId` 是完整的 `<groupId>____<shortId>` |
| `.../messages/<messageId>` | 单条消息正文 |
| `.../messages/<messageId>/context` | 指定消息前后的索引预览 |
| `octo://docs/` | 当前身份可访问的文档 |
| `octo://html/` | HTML 文档列表 |
| `octo://docs/<docId>` | Markdown 正文或 HTML 源码 |
| `octo://loop/` 或 `octo://loop/workspaces/` | 可访问的 Loop 工作区 |
| `octo://loop/workspaces/<workspaceId>/` | 本地操作目录，提供 `read`、`write`、`_schema` 链接，保留显式 profile |
| `octo://loop/workspaces/<workspaceId>/members` | 工作区成员（含机器人） |
| `octo://loop/workspaces/<workspaceId>/labels` | 工作区标签 |
| `octo://loop/workspaces/<workspaceId>/projects` | 工作区项目 |
| `octo://loop/workspaces/<workspaceId>/experts` | 专家 |
| `octo://loop/workspaces/<workspaceId>/expert-teams` | 专家团 |
| `octo://loop/workspaces/<workspaceId>/tasks/` | 工作区任务 |
| `.../tasks/OCTO-1859` | 按完整编号定位唯一任务，返回可编辑的 UUID 路径 |
| `.../tasks/<taskId>/executions/<executionId>` | 该任务的一次执行及当前状态 |
| `.../tasks/<taskId>/attachments/<attachmentId>` | 该任务的一份附件信息 |
| `octo://loop/workspaces/<workspaceId>/tasks/<taskId>/comments/` | 任务评论及附件信息 |
| `octo://loop/workspaces/<workspaceId>/tasks/<taskId>/comments/<commentId>` | 评论正文 |
| `octo://loop/workspaces/<workspaceId>/tasks/<taskId>/comments/<commentId>/replies` | 该评论的直接回复 |
| `octo://drive/` 或 `octo://drive/spaces/` | 可访问的 Drive 空间 |
| `octo://drive/spaces/<spaceId>/` | Drive 空间根目录 |
| `octo://drive/spaces/<spaceId>/folders/<folderId>/` | 文件夹混合列表，保留 CLI 返回的原始字段 |
| `octo://html/<docRef>` | HTML 源码 |
| `octo://drive/files/<fileId>` / `.../content` | Drive 节点元数据 / 可呈现的文本正文 |
| `octo://loop/workspaces/<workspaceId>/tasks/<taskId>` | Loop 任务详情 |

`spaceId` 中的特殊字符应按 URI 路径段编码，例如 `shared:abc` 写成 `shared%3Aabc`；Drive 文件夹 ID 按原始十进制字符串传入。空间根路径只读，向根目录创建时使用 `folders/0`。

### 本地帮助与身份选择

用 `read octo://_help` 查看全部操作说明，或按域读取 `octo://docs/_help`、`octo://html/_help`、`octo://drive/_help`、`octo://loop/_help`、`octo://im/_help`。帮助只读，在本地生成，不带 profile。

要确认具体路径接受哪些操作和字段，用 `read <路径>/_schema`。例如 `octo://docs/_schema?profile=work`、`octo://drive/spaces/shared%3Aabc/folders/0/_schema`、`octo://loop/workspaces/<workspaceId>/tasks/_schema`。返回本地 JSON，`operations` 列出可用操作，`fields`、`example` 和 `effects` 说明字段、示例和副作用。操作说明保留显式 profile，不能证明访问权限，也不能代替更新前的实例读取。

`?profile=<name>` 放在完整路径末尾，包括 `/_schema` 之后。`read` 也接受 `https://im.deepminer.com.cn` 下的 `/d/<docId>`、`/fleet/<slug>/issues/<任务编号>`、`/fleet/<slug>/projects/<UUID>`、`/drive?space=<spaceId>&file=<folderId>` 和 `/drive/f/<fileId>?spaceId=<spaceId>`。已有参数时加 `&profile=work`。插件把链接解析为原生路径，在所选身份下读取；后续操作使用返回的 `octo://` 路径。

普通文档以 Markdown 呈现，HTML 可通过 `octo://html/<docRef>` 读写源码。更新正文先读取实例；`write` 整体替换并检查服务端版本，无法证明无损的修改会被拒绝。Docs 实例下可读 `metadata`（先读再写 `{"title":"新标题"}`）、`members`、`attachments`（当前富文本正文的附件引用）、`versions` 及 `versions/<docVersionSeq>`。`comments`、`comments/<rootId>/replies` 支持列表和创建。HTML 支持 `versions`、`versions/<version>`、`assets`、`members` 和读写 `comments`。

在线表格从 `octo://docs/<docId>/sheets` 选择工作表，读取 `.../sheets/default/ranges/A1:F20` 后向同一路径写 `{"cells":{"default!0:0":{"v":"示例"},"default!19:5":null}}`。键为工作表 ID 和绝对零基行列；`null` 删除指定单元格，未列出的单元格保持不变。

### 检索与续查

`grep`、`find` 可检索 `octo://docs/`、`octo://loop/workspaces/<workspaceId>`、`octo://drive/`、`octo://drive/spaces/<spaceId>`、`.../folders/<folderId>`、`octo://im/` 或单个会话的消息集合。先通过索引召回候选，再核对可读内容。文件夹搜索还要核对候选是否在子树内，最多浏览 100 个目录。独立 HTML 用 `octo://html/`，评论用任务下的 `comments` 或 `comments/<commentId>/replies`；这三类按列表分页搜索，回复只查直接回复。

索引检索的 `grep` 正则需含必要文字。查多个任务可用 `OCTO-(1859|1885)`，先按完整编号分别查询（最多同时查 4 个编号），再对正文执行原正则。`find` 使用当前会话的 judge 判断相关性。单篇 Docs 也支持 `grep`、`find`，长文档分段判断；单条 Loop 评论可直接用 `grep`。

每次集合检索最多处理 100 个去重候选，最多同时读 4 个。工具显示候选、已读、命中或已判断数量。`grep` 限时 30 秒，每页最多展示 20 个命中资源；`find` 限时 20 秒。超时后保留已核实的命中，标明覆盖范围。索引零命中不代表资源不存在。

结果带 `nextPath` 时，**只替换 `path`**，用原工具和原参数继续，按资源 URI 合并结果。每个续查路径只能使用一次，限原会话及身份。`grep skip` 只在整条检索中跳过一次指定数量的命中资源。

`glob octo://docs/*` 列出可读的普通文档和 HTML 文档，不含表格、白板；`glob octo://html/*` 列出独立 HTML。`glob octo://drive/spaces/*` 枚举空间，空间或文件夹路径后加 `/*` 只枚举直接子项。通配符后可加 `?profile=work`。

### 聊天消息

先用 `glob octo://im/groups/*` 找群，再用 `read octo://im/groups/<groupId>/messages?limit=20` 读最近消息。消息默认取最新 50 条，可用 `offset` 向前翻页；`sort` 仅对本次读取的近期记录排序。群成员、话题和三类消息集合加 `/*` 可用 `glob` 枚举实例 URI；`limit` 控制返回数量，`?profile=<name>` 放在通配符后。话题用群内 `threads` 返回的完整频道 ID，单聊使用对方的 UID。

读历史搜索命中的消息 URI 时，插件复用当前会话和身份下核实过的序号定位，并重新核对消息。要看上下文可在消息路径后加 `/context`；编辑前仍需读消息实例。

| 工具 | 用法 |
| --- | --- |
| `write` | 向目标 `messages` 集合写入 `{"content":"明天见"}` 立即发送文本；也可传 `{"payload":{"type":1,"content":"明天见"}}`。频道由路径指定，写前可读 `.../messages/_schema`。 |
| `edit` | 用 `read` 读取自己发送的消息实例，复制返回的 `[路径#快照]` 标头，用 hashline 修改这一条消息。文本直接编辑正文，结构化消息保留原类型。 |
| `grep` | 在消息集合上按正则检索，例如对 `octo://im/groups/<groupId>/messages` 搜 `上线\s*时间`。 |
| `find` | 在消息集合上用自然语言检索，例如 `query` 为“为什么推迟上线？”，`grep_keywords` 为 `["上线","延期"]`。当前会话的 judge 会结合候选及附近消息判断相关性。 |
| `write` | 向 `.../messages/_actions/send-file` 写 `{"path":"report.pdf"}` 上传并发送文件。向 `.../messages/<messageId>/_actions/download` 写 `{"path":"copy.pdf"}` 下载文件消息到工作区新文件。两者都需审批。 |

`grep`、`find` 的范围也可以是 `octo://im/`，表示跨会话检索。服务器按关键词返回候选，索引可能遗漏消息。User Bot 可在有权限的单聊、群聊、话题中操作；App Bot 消息限已建立关系的单聊，无法搜索。用户 API Key 可搜索和读取索引预览，预览可能截断。任务凭据只用于 Loop。

发送成功后，使用回执中的 `uri` 继续读取，保留完整的十进制消息 ID。编辑前会重新读取，快照或身份变化时停止。服务端没有文本版本锁，消息同步也可能仍返回原始正文。发送或编辑结果为 `unknown` 时，先在会话中核实，避免重复发送。

### 新建文档和 Drive 资源

将下表中的 JSON 作为 `write` 的 `content` 字符串。名称和标题直接写在 JSON 中，无须 URI 编码。

| `write` 路径 | JSON 示例 | 结果 |
| --- | --- | --- |
| `octo://docs/` | `{"title":"Project Notes","content":"# 计划"}` | Markdown 在线文档 |
| `octo://html/` | `{"title":"Project Notes","content":"<h1>计划</h1>"}` | HTML 在线文档 |
| `octo://drive/spaces/shared%3Aabc/folders/0?profile=work` | `{"type":"file","name":"Project Notes.txt","content":"计划"}` | Drive 文本文件（blob） |
| `octo://drive/spaces/shared%3Aabc/folders/0?profile=work` | `{"type":"document","title":"Project Notes","content":"# 计划"}` | 创建 Markdown 文档并挂载 |
| `octo://drive/spaces/shared%3Aabc/folders/0?profile=work` | `{"type":"html","title":"Project Notes","content":"<h1>计划</h1>"}` | 创建 HTML 文档并挂载 |
| `octo://drive/spaces/shared%3Aabc/folders/0` | `{"type":"folder","name":"报告"}` | 创建文件夹 |
| `octo://drive/spaces/shared%3Aabc/folders/0` | `{"type":"upload","path":"report.pdf"}` | 上传工作区文件 |
| `octo://drive/files/<fileId>/_actions/download` | `{"path":"report.pdf"}` | 下载到工作区新文件 |
| `octo://drive/files/<fileId>/_actions/save-as` | `{"name":"notes-v2.txt","content":"修订后的全文"}` | 将已读取的文本文件另存到同一目录 |
| `octo://drive/files/<fileId>/shares` | `{"permission":"view","expires_in_seconds":86400}` | 创建分享；同路径可列出自己的分享 |
| `octo://drive/files/<fileId>/copies` | `{"parent_id":"0","name":"副本"}` | 复制，可另传 `target_space_id` |

在线文档使用创建结果中的 `octo://docs/<docId>` 或 `octo://html/<docRef>` 继续读写，保留显式 profile。指定 Drive 文件夹时，创建和挂载均确认才报告完整成功。挂载后用回执的 `links.mount` 读取节点，向 `links.shares` 写分享参数。

若在线文档已创建但挂载失败，结果会保留 `docId`。使用 `write` 写入 `octo://drive/spaces/<spaceId>/folders/<folderId>/mounts/<docId>?profile=<name>` 恢复挂载；内容未使用，不会重新创建文档。恢复先在原 pinned profile、identity 和 gateway 下执行 `drive doc list --space-id <spaceId> --parent-id <folderId>`，只按唯一且完整的 `space_id`、`parent_id`、`doc_id` 匹配；找到时返回已有 mount ID，不重放 POST，不按标题或同名匹配。读取不完整、身份或目标不符、有冲突时保持 unknown、零 POST。该路径仅用于恢复：无前次安全重试证据时（包括新 session 或丢失上下文），即使完整列表没有匹配也只返回 unknown、零 POST；只有已确认前次 mount 未提交或被明确拒绝，并且列表完整确认无挂载时才可重试。创建新文档的首次 create→import→mount 仍保留原来的单次挂载 POST。`drive doc mount` 没有可用的服务端幂等键；未知结果不得仅凭重复调用或相同内容重试。

修改 Drive 文本文件时，先完整读取 `octo://drive/files/<fileId>/content`，再向 `.../_actions/save-as` 写入新文件名和修订后的全文。只读元数据、片段或搜索结果不算完整读取。提交前会核对原文，已变化则需重新读取。回执的 `links.original` 指向原文，`links.verify` 指向新文件正文；原件及旧分享保持不变。

创建文件时，若上传前本地临时目录或源文件写入失败，回执的 `outcome` 和 `upload` 步骤均为 `not-submitted`，修复本地问题后可直接重试。上传命令已调用但回执未知时为 `unknown`，先核实目标。

### 移动和重命名

Drive 节点可通过 `octo://drive/files/<fileId>` 读取元数据，`.../<fileId>/content` 读取可呈现文本；`.../<fileId>/versions` 读取挂载 Docs 或 HTML 的历史版本，CLI 不提供普通二进制文件历史。重命名或移动需先读取节点，再以单个 hashline `edit` 提交 Drive MV：

```text
*** Begin Patch
*** Update File: octo://drive/files/<fileId>
*** Move to: octo://drive/spaces/<spaceId>/folders/<folderId>/files/<percent-encoded-name>
*** End Patch
```

`folders/<folderId>/files/<percent-encoded-name>` 仅用作 `edit` 的 MV 目的路径，不能用 `write` 创建文件。操作绑定源快照、目标、原始调用参数、实际身份和网关。移动与重命名可能是两个非原子步骤；结果会逐步报告，失败或未知时不自动回滚、重试。不得将未知结果当作成功。

### Loop 任务、评论与回复

`write octo://loop/workspaces/<workspaceId>/tasks` 创建任务，例如 `{"title":"修复登录问题"}`。已有任务须先读取，再用 `write .../tasks/<taskId>` 部分更新。指派给成员时，设置 `assignee_type` 为 `member`，将 `members` 返回的 `uid` 原样填入 `assignee_octo_uid`。向工作区 `labels` 写 `{"name":"Bug"}` 创建标签，向任务 `labels` 写 `{"label_id":"<UUID>"}` 关联标签。项目 `projects/<id>` 先读后改；专家 `experts/<id>` 和专家团 `expert-teams/<id>/members` 可读。

读 `.../tasks/<taskId>/` 查看子资源链接：`children` 可读写，`timeline`、`executions`、`attachments`、`subscribers`、`usage` 可读。先读 `.../_actions` 查看副作用，再向任务的 `.../_actions/rerun` 写 `{"execution_id":"<UUID>"}`、`.../_actions/subscribe` 写 `{}`，或向 `.../executions/<executionId>/_actions/cancel` 写 `{}`。派发、指派和状态变更可能触发执行或通知。

动作被受理不代表执行结束。用 `read` 读取 `links.verify`，拿到执行 ID 后可重复读 `.../executions/<executionId>` 跟踪同一次执行的状态。

在任务路径下，`write .../comments` 发表评论，`write .../comments/<commentId>/replies` 回复指定评论，例如 `{"content":"回复内容","attachment_ids":[],"suppress_expert_ids":[]}`。父评论由路径指定。`read .../comments` 获取评论及附件信息，`read .../comments/<commentId>/replies` 仅列直接回复。先读 `.../comments/<commentId>` 后可用 `write` 直接替换正文文本，或用 `edit` 做整个评论正文的 hashline 修改。内部评论预览缺少权威触发信息时不提交。

查单条评论时按页定位，找到即可返回；直接回复会先核实父评论。完整评论列表上限为 2,000 条，大任务优先指定评论 ID 或使用 `limit` 和 `offset`。

向 `.../tasks/<taskId>/attachments` 写 `{"path":"report.pdf"}` 上传工作区文件，把回执的 `attachment_id` 放入评论的 `attachment_ids`。向 `.../attachments/<attachmentId>/_actions/download` 写 `{"path":"copy.pdf"}` 下载到工作区新文件。传输需审批。

本地文件传输、创建分享、执行显式动作需审批。所有操作遵循 OMP plan mode 和显式 deny。身份、网关、目标和原始参数快照绑定到调用，提交前再次核验。未知结果不会自动重试；先读取核实，不能只凭相同内容认定先前请求成功。普通本地文件和其他 URI 的权限机制不变。

### 模型触发评测

运行 `python3 plugins/octo/test/trigger-eval.py [provider/model]`，使用真实 OMP 和模型评估首轮工具选择；默认模型为 `openai-codex/gpt-6.1-terra`。评测包含 Octo 正例和本地文件、概念问答等近邻负例，分别输出触发、目标命名空间、调用参数和汇总。工具调用被拦截，不会执行读写；结果只衡量首轮选择，不代表操作成功率。评测禁用其他扩展、技能和项目上下文，结果不能直接代表完整会话。
