# Octo 原生资源列表设计

日期：2026-11-12

## 用户原始需求

1. “为什么不支持直接 read 列表？这种应该是直接给列表才对”——截图中的路径为 `octo://docs/`。
2. “类似的几个资源都应该支持 list 需求”——补充到其他 Octo 资源。
3. 对覆盖范围选择“包括（推荐）：Docs 根目录列文档；Loop 根目录列工作区，并保留任务和评论列表；Drive 根目录列空间，空间及文件夹路径列内容”。
4. “read octo://loop/workspaces/也应该是list workspace, /drive/spaces 同理”——补充集合路径的列表行为。
5. “是否可以支持一下？ @plugins/octo/ ? 支持更多的操作和协议，以及审视下当前的整体操作协议是否合理”——截图中依次读取工作区下的 `members`、`labels`、`tasks` 和 `tasks/new`。
6. 对统一使用集合读取列表、写入创建，独立读取操作说明的方案回复“可以，统一一下，不需要考虑兼容性”。
7. 对 IM 消息操作补充“glob 呢？”，确认“那就把这六个工具都支持一下”。
8. “先落地 spec-design 文档，然后都优化一下，P1 和 P2 都做(todos跟踪进度)，最后做端到端验收”。扩展 HTML 与 Drive 枚举、可读回执及 Loop 跟踪路径。

## 设计与验收

- `read octo://docs/` 或 `octo://docs` 通过 `octo-cli docs list` 逐页返回当前身份可访问的文档；`read octo://html/` 列出 HTML 文档。向这两个集合 `write` 含 `title` 和 `content` 的 JSON 分别创建 Markdown 和 HTML 文档，见 `2026-11-10-octo-native-tools-design.md`。
- `read octo://loop/` 或 `octo://loop` 等价于 `octo://loop/workspaces`，返回可访问工作区。`octo://loop/workspaces/<workspaceId>/tasks`、任务下的 `comments` 和评论下的 `replies` 分别列出任务、评论及指定评论的直接回复；向同一集合写入 JSON 创建对应资源。沿用 `2026-11-11-octo-loop-comments-design.md` 的权限和完整分页约束。
- `octo://im/` 提供消息入口。`read` 列出 `groups`、`groups/<groupId>/members`、`groups/<groupId>/threads` 及 `users/<uid>/messages`、`groups/<groupId>/messages`、`threads/<threadId>/messages` 的近期消息。在这些集合后加 `/*`，`glob` 按 `limit` 枚举可读 URI，保留显式 profile；话题使用完整组合频道 ID，消息 ID 保持十进制字符串。用受控网关核对枚举、实例回读及列表参数，不将近期消息窗口当作完整历史。（需求 7）
- `glob octo://html/*` 按页列出独立 HTML `slug` 的实例 URI；`glob octo://drive/spaces/*`、`.../spaces/<spaceId>/*`、`.../folders/<folderId>/*` 分别枚举空间、根目录和指定目录直接子项。文件夹可继续读取目录，文件和挂载项指向 `files/<fileId>`。保留显式 profile 和精确 ID，按去重实例应用 `limit`，用额外一项判断截断，不递归下载正文。受控网关验证空目录、混合节点、超大 ID、分页边界和命中回读。（需求 8）
- `octo://` 返回各域入口。工作区和带尾斜杠的任务路径提供保留 profile 的资源链接。请求完整列表时，成员按 CLI 约定读到首个短页，其余工作区集合按分页总数读取。工作区 `labels` 创建标签，任务 `labels` 关联标签；`projects/<id>` 先读后改，`experts/<id>` 和 `expert-teams/<id>/members` 可读。
- 任务 `children` 列出或创建子任务；`timeline`、`executions`、`attachments`、`subscribers`、`usage` 可读。按执行 ID 读取状态，附件集合支持上传，附件动作支持下载。`_actions` 就地列出动作，写入任务的 rerun、subscribe 或执行实例的 cancel 触发动作。
- Docs 支持元数据改名、成员、正文附件引用、评论和回复、历史版本及指定快照；表格按工作表和矩形范围读取并带版本局部更新。HTML 支持评论、资源、成员、历史版本及对应源码。
- 列表支持 `fields`、`sort`、`order`、`limit`、`offset`；任务另支持 CLI 的 `status`、`priority`、`assignee_id`、`label_ids`。写入回执含 `operation`、`outcome`、`uri`、`links`；`links.verify` 提供可读取的核实入口，语义见原生工具规格。
- 未指定 `sort` 时，支持页码的列表直接请求覆盖 `offset` 和 `limit` 的页；游标列表取得足够记录即停。任务 `?limit=3` 只请求一页三条。全局排序须读完整集合再排序、截取、投影。IM 消息仍仅在近期窗口内排序。Docs 保留全局 `total`；`glob` 按可读且去重的 URI 计数，发现额外结果即可报告截断。
- 对 Docs、HTML 集合及实例、Drive 文件夹和文件节点、Loop 各集合及实例读取 `<路径>/_schema`，返回本地 JSON 操作说明，含 `operations` 数组、`fields`、`example` 和 `effects`，链接保留显式 profile。不请求服务端、不证明资源存在或具备权限、不替代读取实例。说明只读。
- `read octo://drive/`、`octo://drive`、`octo://drive/spaces/` 或 `octo://drive/spaces` 使用 `octo-cli drive space list` 列出当前身份可访问的空间。`read octo://drive/spaces/<spaceId>` 使用 `octo-cli drive browse --space-id <spaceId> --parent-id 0` 列出空间根目录；`read octo://drive/spaces/<spaceId>/folders/<folderId>` 列出指定文件夹。路径段按 URI 规则编码；空间 ID 是不透明字符串，文件夹 ID 是十进制字符串，均不得转换为 JavaScript 数字。末尾斜杠可省略。返回 CLI 的 JSON 业务数据；Drive v1 的列表接口当前返回完整列表，页面对象不表示可翻页的数据切片。
- Drive 空间列表与空间根路径只读。文件夹读取保留 CLI 原始混合列表；写入 JSON 时 `type` 为 `file` 配 `name`、`content` 创建文本文件，`document` 或 `html` 配 `title`、`content` 创建并挂载在线文档。创建到根目录指定 `folders/0`。文件名目的路径仅供 `edit MV`，挂载恢复路径保留。
- Drive 文件夹另接受 `type:folder` 和 `type:upload`；节点提供 `_actions/download`、`shares`、`copies` 和挂载文档 `versions`。传输限工作区文件，下载不覆盖。传输、创建分享及显式动作请求审批。
- 集合末尾斜杠可省略。沿用 profile、环境变量及 task mode 选择；CLI 身份和权限失败原样报告，不更换身份。遵循 plan mode、显式 deny 和内部预览校验。
- 验收使用真实 OMP 和 `octo-cli`，覆盖 Docs 跨页、HTML 列表、Loop 各集合、Drive 空间和文件夹、大于 JavaScript 安全整数的文件夹 ID、空列表、只读路径拒写。对无权或不可用的 Drive 空间返回真实 CLI 错误。验证有无尾斜杠的集合读写、旧创建路径拒绝、工作区链接及本地说明保留显式 profile；创建仅在受控目标上验证，读取列表和说明不触发提交。
