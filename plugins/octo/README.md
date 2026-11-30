# octo

使用 Oh My Pi 的 `read`、`write` 和 `edit` 操作 Octo 文档及 Loop 评论。安装后启动新会话：

```sh
omp plugin marketplace add WingedDragonOrg/omp-marketplace
omp plugin install octo@winged-dragon-org
```

需要在运行 OMP 的环境中安装并配置 `octo-cli`。在 `/settings` → **Tools** → **Available Tools** 的 **Octo profile** 设置原生工具使用的 profile，默认是 `default`。原生 URI 和 HTTPS Docs 别名也可通过唯一、非空的 `?profile=<name>` 为单次操作选择 profile，优先于设置。设置为 `default` 时，环境凭据 `OCTO_BOT_ID`、`OCTO_TOKEN` 或 `OCTO_BOT_TOKEN` 沿用 CLI 的优先级；设置其他 profile 或在 URI 显式指定时使用该 profile。task credential mode 使用任务身份，忽略设置并拒绝 URI 显式指定 profile。格式错误、重复或未知查询参数会报错；所选身份贯穿读取、预览、写入和编辑快照。认证或权限错误会提示选择 profile 或更改设置。

插件针对 OMP 18.18.7 的内部协议和原生工具接口实现；升级 OMP 后应先验证兼容性。Octo 文档的 `edit` 使用 OMP 的 hashline 模式，包含按行范围读取和快照校验。某些模型会将 hashline 自动切换为其他编辑模式；如需固定 hashline，可将 `edit.mode` 设为 `hashline` 并在启动 OMP 前设置 `PI_STRICT_EDIT_MODE=1`。

在 `/settings` → **Tools** → **Available Tools** 中使用 **Octo** 开关启用或关闭 Octo 支持，默认开启。关闭后，Octo 操作不可用，普通本地文件和其他 URI 不受影响。

原生 `read` 可浏览以下只读列表：

| 路径 | 列表 |
| --- | --- |
| `octo://docs/` | 当前身份可访问的文档 |
| `octo://loop/` 或 `octo://loop/workspaces/` | 可访问的 Loop 工作区 |
| `octo://loop/workspaces/<workspaceId>/tasks/` | 工作区任务 |
| `octo://loop/workspaces/<workspaceId>/tasks/<taskId>/comments/` | 任务评论及附件信息 |
| `octo://drive/` 或 `octo://drive/spaces/` | 可访问的 Drive 空间 |
| `octo://drive/spaces/<spaceId>/` | Drive 空间根目录 |
| `octo://drive/spaces/<spaceId>/folders/<folderId>/` | Drive 文件夹内容 |

列表路径末尾的 `/` 可省略。`spaceId` 中的特殊字符应按 URI 路径段编码，例如 `shared:abc` 写成 `shared%3Aabc`；Drive 文件夹 ID 按原始十进制字符串传入，`0` 表示空间根目录。

### 本地帮助与身份选择

使用原生 `read` 查看本地 URL 帮助：`octo://_help/docs`、`octo://_help/drive` 或 `octo://_help/loop`。URI 的最后一段指定 Docs、Drive 或 Loop 帮助；帮助内容不访问服务端。

原生 Octo URI 可附加唯一、非空的 `?profile=<name>`，选择已配置的 CLI profile，优先于 **Octo profile** 设置。它适用于 Docs、Drive 列表和创建 URI、Loop 读取与变更；HTTPS Docs 别名在规范化为原生 Docs 路径后也支持此参数。未知、重复或格式错误的查询参数、空 profile 值，以及 task credential mode 下显式指定 profile 都会失败，不会忽略参数或切换身份。

路径使用 `octo://docs/<docId>` 或 `https://im.deepminer.com.cn/d/<docId>`。普通文档以 Markdown 呈现，HTML 文档以 HTML 源码呈现；表格、白板及其他类型不支持。文档中不能直接表示的富文本节点以标记显示；无法证明无损的修改会被拒绝。已有文档的 `write` 表示整体替换；`write` 和 `edit` 都使用服务端版本检查。

`grep` 可搜索单篇文档或 Loop 评论，并使用当前 Octo profile。`glob octo://docs/*` 列出可读取的普通文档和 HTML 文档；也可用 `octo://docs/*?profile=<name>` 指定身份。表格和白板不包含在 glob 结果中。

新建资源用 `write` 并选择以下 URI，两者创建的资源不同：

- `octo://drive/spaces/<spaceId>/folders/<folderId>/files/<percent-encoded-name>?profile=<name>`：内容作为文本创建 Drive 文件/blob。返回的是 Drive 文件资源，不是 Octo 在线文档，不能用 `octo://docs/<docId>` 的 Docs 编辑流程修改。
- `octo://drive/spaces/<spaceId>/folders/<folderId>/documents/<percent-encoded-title>?profile=<name>`：内容作为 Markdown 创建可在线编辑的 Octo 文档。使用 `folders/0` 创建到空间根目录；成功结果报告挂载信息和文档 ID，并提供可继续编辑的 `octo://docs/<docId>` 路径（如果指定了 profile，则保留 `?profile=<name>`）。

若在线文档已创建但挂载到文件夹失败，失败结果会保留创建的 `docId`。使用 `write` 写入 `octo://drive/spaces/<spaceId>/folders/<folderId>/mounts/<docId>?profile=<name>` 重试挂载已有文档；使用创建时的 profile（若未指定则使用 CLI 默认 profile），写入内容未使用。这是对已有文档的挂载恢复，不会重新创建文档。

例如，`Project Notes` 的标题路径段编码为 `Project%20Notes`；写入 `octo://drive/spaces/shared%3Aabc/folders/0/documents/Project%20Notes?profile=work` 并传入 Markdown 正文会创建在线文档，而写入 `octo://drive/spaces/shared%3Aabc/folders/0/files/Project%20Notes.txt?profile=work` 并传入纯文本会创建 Drive blob.

Loop 使用 `octo://loop/workspaces/<workspaceId>/tasks/<taskId>`；其下的 `/comments` 可读取评论及附件信息，`/comments/<commentId>` 可读取和修改评论正文，`/comments/new` 用于发表新评论，`/comments/<commentId>/replies/new` 用于回复。新评论和回复的 `write` 内容是 JSON，例如 `{"content":"回复内容","attachment_ids":[],"suppress_expert_ids":[]}`。评论创建、回复和修改会显示预览并要求本次调用的明确审批；已有评论须先读取，`edit` 只支持整个评论正文的 hashline 修改。提交前会重读比较，但检查与提交之间仍可能发生并发覆盖。

二进制附件通过 `octo-cli loop attachment upload --workspace-id <workspaceId> --task-id <taskId> --file <本地文件>` 上传；通过 `octo-cli loop attachment download <attachmentId> --workspace-id <workspaceId> --output <本地文件>` 下载。上传结果的 `attachment_id` 可用于评论的 `attachment_ids`。

普通文件和其他 URI 仍交由 OMP 原生工具处理。

### 模型触发评测

运行 `python3 plugins/octo/test/trigger-eval.py [provider/model]`，使用真实 OMP 和模型评估首轮工具选择；默认模型为 `openai-codex/gpt-6.1-terra`。评测包含 Octo 正例和本地文件、概念问答等近邻负例，分别输出触发、目标命名空间、调用参数和汇总。工具调用被拦截，不会执行读写；结果只衡量首轮选择，不代表操作成功率。评测禁用其他扩展、技能和项目上下文，结果不能直接代表完整会话。
