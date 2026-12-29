const searchScopes = "octo://docs/, octo://html/, octo://loop/workspaces/<uuid> (tasks), a task's /comments or /comments/<uuid>/replies, octo://drive/ (or a space/folder), octo://im/ (or a conversation's /messages)";
const resume = "Continue with nextPath and unchanged arguments; skip is not a search checkpoint.";

export const octoToolHints = {
  read: "Octo: start with octo://, octo://_help or octo://<domain>/_help. Accepts Octo document, Drive, Loop task and project web links. List collections (limit, offset, fields, sort, order); append /_schema before ?profile=<name> for examples. Read Docs, sheets, HTML source, Drive files/<id>/content, IM messages/<id>/context or Loop workspaces/<uuid>/tasks/OCTO-1859. Use task UUID paths for updates, trailing / for links, /executions/<uuid> for current status.",
  write: 'Octo: create with JSON content on collections. Send {\"content\":\"…\"} immediately to octo://im/{users|groups|threads}/<id>/messages. Read before updating Docs/HTML source or Loop comment text; use JSON for tasks, projects, metadata and sheet ranges. See /_schema for fields and effects, octo://loop/_help for replies, attachments and actions, octo://im/_help for send-file, octo://drive/_help for save-as, uploads, mounts, copies and shares. Read links.verify; never replay an unknown write.',
  edit: "Octo: read the instance first; use its hashline header for Docs Markdown, HTML source, Loop task JSON or comment text, or one of your own IM messages. Use one target for HTML, Loop or IM. Drive edit moves/renames nodes; for text read /content then write /_actions/save-as. See octo://drive/_help for examples.",
  glob: "Octo: append /* to list readable URIs: octo://docs/*, octo://html/*, octo://drive/spaces/*, a Drive space or folder, or IM groups, members, threads and messages, e.g. octo://im/groups/*?profile=work. Use limit to bound results. List Loop collections with read.",
  grep: `Octo: regex search on ${searchScopes}. Include a required literal for index recall, e.g. OCTO-(1859|1885). Matches are checked against readable content; user-key IM previews may be partial. Also works on a Docs document or Loop comment. ${resume}`,
  find: `Octo: semantic search on ${searchScopes}. Use query for intent and grep_keywords for recall. The session judge checks candidates and nearby IM context; zero hits are not exhaustive. Use octo://docs/<id> for one document. ${resume}`,
};

const common = `# Octo · \`octo://_help\`

从 \`read octo://\` 选择资源。按域查阅 \`octo://<域>/_help\`，下方列出全部说明。\`read\` 集合列出资源，\`write\` 可写集合时把 JSON 对象作为 content 字符串传入。更新前先读同一身份下的实例，操作说明不产生编辑快照。
- \`read <路径>/_schema\` 查看操作、字段、示例及副作用。快速查看列表用 \`?limit=20&offset=0&fields=id,name\`，字段名以实际结果为准。加 \`sort=name&order=asc\` 时先排序再截取；全局排序需要读取全部记录。
- 资源路径末尾可加 \`?profile=<name>\`，优先于 Settings → Tools → Available Tools 中的 Octo profile；已有查询参数时用 \`&profile=\`。default 沿用 CLI 环境凭据。任务凭据只用于 Loop，不接受显式 profile。帮助是本地只读内容，不带 profile。
- \`grep\` 用含必要字面量的正则检索；\`find\` 用 query 和 grep_keywords 召回候选，由当前会话的 judge 判断。每次最多处理 100 个去重候选。搜索时查看进度，索引零命中不代表不存在。
- 结果有 \`nextPath\` 时，用原工具继续，只替换 path，保留其他参数。按资源 URI 汇总各批结果。续查路径只在原会话、原身份下有效，每个只能用一次；\`skip\` 是跳过命中的资源数。
- \`read\` 也接受 Octo 文档、网盘、Loop 任务或项目网页链接，后续用返回的原生 URI。
- 仅执行用户授权的变更。工作区文件传输、创建分享和显式动作需审批；遵循 plan mode 和显式 deny。检查回执的 outcome 和 uri，再 \`read\` 回执中的 \`links.verify\`。结果未知时核对稳定 ID 和状态，不能凭同名或相同正文重试。`;

const guides = {
  docs: `## Octo Docs · \`octo://docs/_help\`

- \`read octo://docs/\` 列出可访问文档，\`glob octo://docs/*\` 列出可读的普通文档和 HTML 文档 URI。\`grep\`、\`find\` 可搜集合或单篇 \`octo://docs/<docId>\`；单篇 find 按正文分段判断。
- 读取 \`octo://docs/<docId>\` 或 \`https://im.deepminer.com.cn/d/<docId>\`。普通文档呈现 Markdown，已注册的 HTML 文档呈现源码。先读再用 hashline \`edit\` 局部修改，或 \`write\` 整体替换正文。服务端检查版本，无法无损映射的富文本修改会被拒绝。
- 向 \`octo://docs/\` 写 \`{"title":"周报","content":"# 进展"}\` 创建独立文档。创建并挂载到网盘见 \`octo://drive/_help\`；HTML 发布见 \`octo://html/_help\`。
- 文档下读 \`metadata\` 后可写 \`{"title":"新标题"}\` 改名；读 \`members\`、\`attachments\`（正文中的附件引用）、\`versions\` 和 \`versions/<docVersionSeq>\`。
- 读写 \`comments\` 或 \`comments/<rootId>/replies\`。根评论示例 \`{"body":"请核对","anchorText":"原文"}\`，回复只需 body。范围或 PPT 锚点见 \`comments/_schema\`。
- 在线表格先读 \`octo://docs/<docId>/sheets\`，再读写 \`.../sheets/<sheetId>/ranges/A1:F20\`。例如 \`{"cells":{"default!0:0":{"v":"进展"},"default!1:0":null}}\` 按工作表 ID 和绝对零基行列更新，null 清空该单元格，其他格不变。`,

  html: `## Octo HTML · \`octo://html/_help\`

- \`read octo://html/\` 列出 HTML 文档，\`glob octo://html/*\` 枚举实例 URI。对 \`octo://html/\` 用 \`grep\` 或 \`find\` 按列表分页搜索源码，包括独立发布的 HTML。
- 向集合写 \`{"title":"周报","content":"<h1>进展</h1>"}\` 发布新文档；要同时挂载到网盘，见 \`octo://drive/_help\`。
- 使用回执中的 \`octo://html/<docRef>\` 读取源码。先读再用 \`write\` 整体替换 HTML 或单独用 hashline \`edit\` 修改，基于读取的版本发布。
- 在实例下读 \`versions\`、\`versions/<version>\`、\`assets\` 和 \`members\`，历史版本只读。
- 读 \`comments\` 查看各版本评论；写 \`{"text":"请核对","version":"latest"}\` 评论，在同一集合写 \`{"text":"已核对","parent_id":"<rootId>"}\` 回复。根评论锚点见 \`comments/_schema\`。`,

  drive: `## Octo Drive · \`octo://drive/_help\`

- \`read octo://drive/spaces\` 列出空间，读取 \`octo://drive/spaces/<spaceId>\` 或 \`.../folders/<folderId>\` 列出根目录或文件夹。\`grep\`、\`find\` 可搜 \`octo://drive/\`、指定空间或文件夹子树；文件夹搜索最多浏览 100 个目录核实归属。
- \`glob octo://drive/spaces/*\` 枚举空间；空间和文件夹后加 \`/*\` 枚举直接子项，如 \`octo://drive/spaces/shared%3Aabc/folders/0/*?profile=work\`。
- spaceId 按路径段编码，如 \`shared%3Aabc\`；节点 ID 保留十进制字符串。空间根路径只读，在根目录创建使用 \`folders/0\`。
- 向 \`octo://drive/spaces/<spaceId>/folders/<folderId>\` 写 JSON，字段见文件夹的 \`/_schema\`：
  - \`{"type":"folder","name":"报告"}\` 创建目录，\`{"type":"upload","path":"report.pdf"}\` 上传工作区文件。
  - \`{"type":"file","name":"计划.txt","content":"正文"}\` 创建文本文件。
  - \`{"type":"document","title":"计划","content":"# 计划"}\` 创建并挂载 Markdown 文档，HTML 用 \`type:"html"\` 和 HTML 源码。
- 若创建成功但挂载失败，用原身份和返回的文档 ID 向 \`.../folders/<folderId>/mounts/<docId>\` 写空字符串核对挂载。只有确认前次未提交或被拒绝、且完整列表中没有该挂载时才可补挂，不要重新创建文档。
- 读取 \`octo://drive/files/<fileId>\` 获取节点元数据，追加 \`/content\` 读文本、\`/versions\` 读挂载文档历史。\`/shares\` 可列出或创建分享；向 \`/copies\` 写 \`{"parent_id":"0"}\` 创建副本，向 \`/_actions/download\` 写 \`{"path":"report.pdf"}\` 下载到工作区新文件。
- 修改文本文件：先完整读取 \`.../files/<fileId>/content\`，再向 \`.../files/<fileId>/_actions/save-as\` 写 \`{"name":"计划-v2.txt","content":"修改后的全文"}\`。新文件在原目录，按 \`links.verify\` 和 \`links.original\` 查看新旧版本。原件及旧分享保留。
- 上传、下载、另存及创建分享需审批。创建挂载文档的分享只返回文档链接，访问仍取决于文档权限。结果未知时先按 \`links.verify\` 核实，不要重新提交。
- 重命名或移动先读节点，再单独用 \`edit\` 提交：
  \`\`\`text
  *** Begin Patch
  *** Update File: octo://drive/files/<fileId>
  *** Move to: octo://drive/spaces/<spaceId>/folders/<folderId>/files/<percent-encoded-name>
  *** End Patch
  \`\`\`
  目的路径仅用于移动或改名。两步可能部分成功，按回执核实。`,

  loop: `## Octo Loop · \`octo://loop/_help\`

- 读 \`octo://loop/workspaces\` 列出工作区，读 \`octo://loop/workspaces/<workspaceId>/\` 获取操作目录。知道编号时直接读 \`.../tasks/OCTO-1859\`，后续操作使用返回的 UUID 路径。对工作区路径用 \`grep\`、\`find\` 检索任务；多个编号用正则 \`OCTO-(1859|1885)\`，最多并发查询 4 个编号。续查时仅把 path 换成 \`nextPath\`。
- 工作区下读 \`members\`、\`labels\`、\`projects\`、\`experts\`、\`expert-teams\`、\`experts/<id>\`、\`expert-teams/<id>/members\`。先读 \`projects/<id>\` 再写需要更新的字段。向工作区 labels 写 \`{"name":"Bug"}\` 创建标签，向任务 labels 写 \`{"label_id":"<UUID>"}\` 关联标签。
- 读 \`.../tasks?limit=3\` 快速查看前三条，可用 status、priority、assignee_id、label_ids 筛选，offset 翻页。向任务集合写 \`{"title":"修复登录问题"}\` 创建任务。读 \`.../tasks/<taskId>\` 获取详情后，写部分 JSON 更新或 hashline \`edit\` 任务 JSON。指派成员使用 \`assignee_type: "member"\` 和 \`assignee_octo_uid\`，保留 uid 大小写。状态和指派可能触发执行或通知。
- 读 \`.../tasks/<taskId>/\` 查看 children、labels、timeline、executions、attachments、subscribers、usage。向 children 写任务 JSON 创建子任务。读任务的 \`/_actions\` 查看 rerun、subscribe，读 \`executions/<id>/_actions\` 查看 cancel；写动作路径需审批。读 \`links.verify\` 核实，重复读 \`executions/<id>\` 跟踪状态；受理不代表执行结束。
- 对任务的 \`comments\` 或 \`comments/<commentId>/replies\`（直接回复）用 \`read\` 列表，\`grep\`、\`find\` 检索正文，\`write\` 发布。示例 \`{"content":"正文","attachment_ids":[],"suppress_expert_ids":[]}\`。评论可能通知或触发专家，缺少权威触发信息时不提交。
- 向任务的 \`attachments\` 写 \`{"path":"report.pdf"}\` 上传工作区文件，把返回的 attachment_id 放入评论的 attachment_ids。向 \`attachments/<id>/_actions/download\` 写 \`{"path":"copy.pdf"}\` 下载到工作区新文件。传输需审批。
- 先读 \`.../comments/<commentId>\`，再用 \`write\` 直接替换正文文本或单独用 hashline \`edit\` 编辑。`,

  im: `## Octo IM · \`octo://im/_help\`

- 读 \`octo://im/\` 查看入口，读 \`octo://im/groups\` 列出已加入的群，读 \`octo://im/groups/<groupId>/members\` 或 \`.../threads\` 查看群成员或话题。话题使用 threads 返回的完整频道 ID。
- 单聊 \`octo://im/users/<uid>/messages\`、群聊 \`octo://im/groups/<groupId>/messages\`、话题 \`octo://im/threads/<threadId>/messages\`。\`read\` 默认取最新 50 条，用 limit 和 offset 向前翻页。群、成员、话题、消息集合末尾加 \`/*\` 用 \`glob\` 枚举可读 URI。
- 向目标消息集合 \`write\` 字符串 \`{"content":"明天见"}\` 或 \`{"payload":{"type":1,"content":"明天见"}}\` 会立即发送。写前可读 \`.../messages/_schema\`。后续使用回执的 uri，保留完整的十进制消息 ID。
- 读 \`.../messages/<messageId>\` 后，复制 hashline 标头，用 \`edit\` 修改一条自己发送的消息。文本改正文，结构化消息改同类型 JSON。提交前重读并核对快照；服务端没有文本版本锁，同步结果可能仍是原始消息。
- 在消息集合中或跨会话的 \`octo://im/\` 上用 \`grep\` 搜正文，用 \`find\` 结合附近消息判断。直接读命中 URI 可复用已核实的序号；读 \`.../messages/<messageId>/context\` 看前后消息的索引预览，编辑前仍需读消息本身。
- 向 \`.../messages/_actions/send-file\` 写 \`{"path":"report.pdf"}\` 上传并发送文件，向文件消息的 \`.../messages/<messageId>/_actions/download\` 写 \`{"path":"copy.pdf"}\` 下载到工作区新文件。传输需审批；若只完成上传，按回执核实发送状态，不重发。
- User Bot 可操作有权访问的单聊、群聊和话题；App Bot 消息限单聊、不能搜索；用户 API Key 仅支持搜索和索引预览。`,
};

export type NativeHelpNamespace = keyof typeof guides;

export function isNativeHelpNamespace(value: string): value is NativeHelpNamespace {
  return Object.hasOwn(guides, value);
}

export function getNativeHelp(namespace?: NativeHelpNamespace): string {
  return namespace ? guides[namespace] : [common, ...Object.values(guides)].join("\n\n");
}
