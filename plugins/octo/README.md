# octo

使用 Oh My Pi 的 `read`、`write` 和 `edit` 操作 Octo 文档、HTML/Drive 资源及 Loop 任务和评论。安装后启动新会话：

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
| `octo://html/<docRef>` | HTML 源码 |
| `octo://drive/files/<fileId>` / `.../content` | Drive 节点元数据 / 可呈现的文本正文 |
| `octo://loop/workspaces/<workspaceId>/tasks/<taskId>` | Loop 任务详情 |

列表路径末尾的 `/` 可省略。`spaceId` 中的特殊字符应按 URI 路径段编码，例如 `shared:abc` 写成 `shared%3Aabc`；Drive 文件夹 ID 按原始十进制字符串传入，`0` 表示空间根目录。

### 本地帮助与身份选择

使用原生 `read` 查看本地 URL 帮助：`octo://_help/docs`、`octo://_help/drive` 或 `octo://_help/loop`。URI 的最后一段指定 Docs、Drive 或 Loop 帮助；帮助内容不访问服务端。

原生 Octo URI 可附加唯一、非空的 `?profile=<name>`，选择已配置的 CLI profile，优先于 **Octo profile** 设置。它适用于 Docs、Drive 列表和创建 URI、Loop 读取与变更；HTTPS Docs 别名在规范化为原生 Docs 路径后也支持此参数。未知、重复或格式错误的查询参数、空 profile 值，以及 task credential mode 下显式指定 profile 都会失败，不会忽略参数或切换身份。

路径使用 `octo://docs/<docId>` 或 `https://im.deepminer.com.cn/d/<docId>`。普通文档以 Markdown 呈现，HTML 文档以 HTML 源码呈现；HTML 也可通过 `octo://html/<docRef>` 直接读取和修改。表格、白板及其他类型不支持。文档中不能直接表示的富文本节点以标记显示；无法证明无损的修改会被拒绝。已有文档的 `write` 表示整体替换；普通 Docs 与 HTML 更新均要求先读并进行服务端版本检查。

`grep` 和 `find` 可搜索 `octo://docs/`、`octo://loop/workspaces/<workspaceId>`、`octo://drive/` 和 `octo://drive/spaces/<spaceId>`。它们先通过对应业务服务的索引搜索召回候选；`grep` 匹配候选正文，`find` 使用当前会话的 judge 判断相关性。索引可能遗漏结果，零命中不代表资源不存在；权限错误、截断和未完成的判断会在结果中报告。`grep` 要求正则含可用于召回的必要文字，不支持的正则会报错。Drive 文件夹范围搜索尚不支持。

单篇文档可用 `find` 对正文进行语义判断，也可直接使用 `grep`；长文档分段判断，读取或判断不完整时会报告覆盖情况。Loop 评论可直接使用 `grep`。`glob octo://docs/*` 列出可读取的普通文档和 HTML 文档；也可用 `octo://docs/*?profile=<name>` 指定身份。表格和白板不包含在 glob 结果中。

新建资源用 `write` 并选择以下 URI，两者创建的资源不同：

- `octo://drive/spaces/<spaceId>/folders/<folderId>/files/<percent-encoded-name>?profile=<name>`：内容作为文本创建 Drive 文件/blob。返回的是 Drive 文件资源，不是 Octo 在线文档，不能用 `octo://docs/<docId>` 的 Docs 编辑流程修改。上传前本地临时目录或源文件写入失败时，回执的 `outcome` 和 `upload` 步骤均为 `not-submitted`，不会调用远端；修复本地问题后可直接重试，无需先核对远端。上传命令已调用但回执未知时为 `unknown`，不得重放，先核实目标。
- `octo://drive/spaces/<spaceId>/folders/<folderId>/documents/<percent-encoded-title>?profile=<name>`：内容作为 Markdown 创建可在线编辑的 Octo 文档。使用 `folders/0` 创建到空间根目录；成功结果报告挂载信息和文档 ID，并提供可继续编辑的 `octo://docs/<docId>` 路径（如果指定了 profile，则保留 `?profile=<name>`）。
- `octo://html/documents/<percent-encoded-title>` 创建 HTML 文档；服务端返回的 `docRef` 用于 `octo://html/<docRef>` 后续读取、修改。若需直接放入 Drive 文件夹，写入 `octo://drive/spaces/<spaceId>/folders/<folderId>/html/<percent-encoded-title>`，创建后挂载；未确认完整创建与挂载时不会报告成功。

若在线文档已创建但挂载失败，结果会保留 `docId`。使用 `write` 写入 `octo://drive/spaces/<spaceId>/folders/<folderId>/mounts/<docId>?profile=<name>` 恢复挂载；内容未使用，不会重新创建文档。恢复先在原 pinned profile、identity 和 gateway 下执行 `drive doc list --space-id <spaceId> --parent-id <folderId>`，只按唯一且完整的 `space_id`、`parent_id`、`doc_id` 匹配；找到时返回已有 mount ID，不重放 POST，不按标题或同名匹配。读取不完整、身份或目标不符、有冲突时保持 unknown、零 POST。该路径仅用于恢复：无前次安全重试证据时（包括新 session 或丢失上下文），即使完整列表没有匹配也只返回 unknown、零 POST；只有已确认前次 mount 未提交或被明确拒绝，并且列表完整确认无挂载时才可在审批下重试。创建新文档的首次 create→import→mount 仍保留原来的单次挂载 POST。`drive doc mount` 没有可用的服务端幂等键；未知结果不得仅凭重复调用或相同内容重试。

例如，`Project Notes` 的标题路径段编码为 `Project%20Notes`；写入 `octo://drive/spaces/shared%3Aabc/folders/0/documents/Project%20Notes?profile=work` 并传入 Markdown 正文会创建在线文档，而写入 `octo://drive/spaces/shared%3Aabc/folders/0/files/Project%20Notes.txt?profile=work` 并传入纯文本会创建 Drive blob.

Drive 节点可通过 `octo://drive/files/<fileId>` 读取元数据，或通过 `.../<fileId>/content` 读取可呈现文本。原生工具不删除节点、不编辑或替换 blob 正文；二进制上传和下载仍使用 `octo-cli`。重命名或移动需先读取节点，再以单个 hashline `edit` 提交 Drive MV：

```text
*** Begin Patch
*** Update File: octo://drive/files/<fileId>
*** Move to: octo://drive/spaces/<spaceId>/folders/<folderId>/files/<percent-encoded-name>
*** End Patch
```

审批绑定源快照、目标、原始调用参数、实际身份和网关。移动与重命名可能是两个非原子步骤；结果会逐步报告，失败或未知时不自动回滚、重试。不得将未知结果当作成功。

Loop 任务使用 `octo://loop/workspaces/<workspaceId>/tasks/<taskId>`；以 `write .../tasks/new` 创建，以 `write .../tasks/<taskId>` 部分更新 CLI 支持的 JSON 字段。已有任务须先读取；审批展示 workspace、目标字段及可能的状态、指派或通知影响，不添加用户未要求的副作用。任务和评论变更均须本次调用的明确审批；提交前按发起时固定的身份及快照重新核验。评论的 `/comments` 可读取评论及附件信息，`/comments/<commentId>` 可读取和修改评论正文，`/comments/new` 用于发表新评论，`/comments/<commentId>/replies/new` 用于回复。评论 JSON 示例：`{"content":"回复内容","attachment_ids":[],"suppress_expert_ids":[]}`。已有评论须先读取，`edit` 只支持整个评论正文的 hashline 修改；评论预览缺少权威触发信息时不提交。

二进制附件通过 `octo-cli loop attachment upload --workspace-id <workspaceId> --task-id <taskId> --file <本地文件>` 上传；通过 `octo-cli loop attachment download <attachmentId> --workspace-id <workspaceId> --output <本地文件>` 下载。上传结果的 `attachment_id` 可用于评论的 `attachment_ids`。

HTML、Drive 和 Loop 新增的原生变更遵循 OMP plan mode，并要求本次调用的明确审批；实际身份、网关、目标和审批前的参数快照绑定到该调用，提交前再次核验。未知结果不会自动重试；先读取核实，不能只凭相同内容认定先前请求成功。

普通文件和其他 URI 仍交由 OMP 原生工具处理。

### 模型触发评测

运行 `python3 plugins/octo/test/trigger-eval.py [provider/model]`，使用真实 OMP 和模型评估首轮工具选择；默认模型为 `openai-codex/gpt-6.1-terra`。评测包含 Octo 正例和本地文件、概念问答等近邻负例，分别输出触发、目标命名空间、调用参数和汇总。工具调用被拦截，不会执行读写；结果只衡量首轮选择，不代表操作成功率。评测禁用其他扩展、技能和项目上下文，结果不能直接代表完整会话。
