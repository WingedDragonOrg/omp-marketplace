const searchScopes = "octo://docs/, octo://loop/workspaces/<workspaceId>, octo://drive/ (or a space/folder), octo://im/ (or one conversation's /messages)";

export const octoToolHints = {
  read: "Octo: start at octo://, octo://_help or e.g. octo://im/_help. List collections (limit, offset, fields, sort, order); append /_schema before ?profile=<name> for examples and effects. Read octo://docs/<id> (also sheets, comments, versions), octo://html/<ref> for source, octo://drive/files/<id>/content for text, or IM /messages for history. Loop workspace and task paths ending in / list links; /_actions lists explicit actions.",
  write: "Octo: pass JSON as content to create on a collection, e.g. {\"title\":\"Report\",\"content\":\"…\"} on octo://docs/ or octo://html/. Writing {\"content\":\"…\"} to octo://im/{users|groups|threads}/<id>/messages sends immediately. Read the instance before updating: raw Docs/HTML source or Loop comment text; JSON for tasks, projects, metadata or sheet ranges. See octo://loop/_help for replies, labels and actions; octo://drive/_help for files, mounts, transfers, copies and shares. Check /_schema first. Never replay an unknown write.",
  edit: "Octo: read the instance first; use its hashline header for Docs Markdown, HTML source, Loop task JSON or comment text, or one of your own IM messages. Use a single target for HTML, Loop or IM. Drive supports move/rename only; read octo://drive/_help for the exact patch. Use write for sheet ranges and collection creation.",
  glob: "Octo: list readable URIs with octo://docs/* (Markdown and HTML) or append /* to IM groups, group members, threads or messages collections, e.g. octo://im/groups/*?profile=work. Use limit to bound results. Use read to list Drive and Loop collections.",
  grep: `Octo: regex search on ${searchScopes}. Include a required literal for index recall; matches are checked against readable content. User-key IM previews and index coverage can be incomplete. Also works directly on a Docs document or Loop comment.`,
  find: `Octo: semantic search on ${searchScopes}. Use query for intent and grep_keywords for index recall. The session judge checks candidates, including nearby IM context; zero hits are not exhaustive. Use octo://docs/<docId> to search within one document.`,
};

const common = `# Octo · \`octo://_help\`

从 \`read octo://\` 选择资源。按域查阅 \`octo://<域>/_help\`，下方列出全部说明。\`read\` 集合列出资源，\`write\` 可写集合时把 JSON 对象作为 content 字符串传入。更新前先读同一身份下的实例，操作说明不产生编辑快照。
- \`read <路径>/_schema\` 查看操作、字段、示例及副作用。快速查看列表用 \`?limit=20&offset=0&fields=id,name\`，字段名以实际结果为准。加 \`sort=name&order=asc\` 时先排序再截取；全局排序需要读取全部记录。
- 资源路径末尾可加 \`?profile=<name>\`，优先于 Settings → Tools → Available Tools 中的 Octo profile；已有查询参数时用 \`&profile=\`。default 沿用 CLI 环境凭据。任务凭据只用于 Loop，不接受显式 profile。帮助是本地只读内容，不带 profile。
- \`grep\` 用含必要字面量的正则检索；\`find\` 用 query 和 grep_keywords 召回候选，再由当前会话的 judge 判断。每次最多处理 100 个去重候选。超时会标明已完成范围，索引零命中不代表不存在。
- 仅执行用户授权的变更。传输本地文件、创建分享和显式动作需审批；遵循 plan mode 和显式 deny。检查回执的 outcome、uri 和 links；结果未知时先核实，不要重复提交。`;

const guides = {
  docs: `## Octo Docs · \`octo://docs/_help\`

- \`read octo://docs/\` 列出可访问文档，\`glob octo://docs/*\` 列出可读的普通文档和 HTML 文档 URI。\`grep\`、\`find\` 可搜集合或单篇 \`octo://docs/<docId>\`；单篇 find 按正文分段判断。
- 读取 \`octo://docs/<docId>\` 或 \`https://im.deepminer.com.cn/d/<docId>\`。普通文档呈现 Markdown，已注册的 HTML 文档呈现源码。先读再用 hashline \`edit\` 局部修改，或 \`write\` 整体替换正文。服务端检查版本，无法无损映射的富文本修改会被拒绝。
- 向 \`octo://docs/\` 写 \`{"title":"周报","content":"# 进展"}\` 创建独立文档。创建并挂载到网盘见 \`octo://drive/_help\`；HTML 发布见 \`octo://html/_help\`。
- 文档下读 \`metadata\` 后可写 \`{"title":"新标题"}\` 改名；读 \`members\`、\`attachments\`（正文中的附件引用）、\`versions\` 和 \`versions/<docVersionSeq>\`。
- 读写 \`comments\` 或 \`comments/<rootId>/replies\`。根评论示例 \`{"body":"请核对","anchorText":"原文"}\`，回复只需 body。范围或 PPT 锚点见 \`comments/_schema\`。
- 在线表格先读 \`octo://docs/<docId>/sheets\`，再读写 \`.../sheets/<sheetId>/ranges/A1:F20\`。例如 \`{"cells":{"default!0:0":{"v":"进展"},"default!1:0":null}}\` 按工作表 ID 和绝对零基行列更新，null 清空该单元格，其他格不变。`,

  html: `## Octo HTML · \`octo://html/_help\`

- \`read octo://html/\` 列出 HTML 文档。向集合写 \`{"title":"周报","content":"<h1>进展</h1>"}\` 发布新文档；要同时挂载到网盘，见 \`octo://drive/_help\`。
- 使用回执中的 \`octo://html/<docRef>\` 读取源码。先读再用 \`write\` 整体替换 HTML 或单独用 hashline \`edit\` 修改，基于读取的版本发布。
- 在实例下读 \`versions\`、\`versions/<version>\`、\`assets\` 和 \`members\`，历史版本只读。
- 读 \`comments\` 查看各版本评论；写 \`{"text":"请核对","version":"latest"}\` 评论，在同一集合写 \`{"text":"已核对","parent_id":"<rootId>"}\` 回复。根评论锚点见 \`comments/_schema\`。`,

  drive: `## Octo Drive · \`octo://drive/_help\`

- \`read octo://drive/spaces\` 列出空间，读取 \`octo://drive/spaces/<spaceId>\` 或 \`.../folders/<folderId>\` 列出根目录或文件夹。\`grep\`、\`find\` 可搜 \`octo://drive/\`、指定空间或文件夹子树；文件夹搜索最多浏览 100 个目录核实归属。
- spaceId 按路径段编码，如 \`shared%3Aabc\`；节点 ID 保留十进制字符串。空间根路径只读，在根目录创建使用 \`folders/0\`。
- 向 \`octo://drive/spaces/<spaceId>/folders/<folderId>\` 写 JSON，字段见文件夹的 \`/_schema\`：
  - \`{"type":"folder","name":"报告"}\` 创建目录，\`{"type":"upload","path":"report.pdf"}\` 上传工作区文件。
  - \`{"type":"file","name":"计划.txt","content":"正文"}\` 创建文本文件。
  - \`{"type":"document","title":"计划","content":"# 计划"}\` 创建并挂载 Markdown 文档，HTML 用 \`type:"html"\` 和 HTML 源码。
- 若创建成功但挂载失败，用原身份和返回的文档 ID 向 \`.../folders/<folderId>/mounts/<docId>\` 写空字符串核对挂载。只有确认前次未提交或被拒绝、且完整列表中没有该挂载时才可补挂，不要重新创建文档。
- 读取 \`octo://drive/files/<fileId>\` 获取节点元数据，追加 \`/content\` 读文本、\`/versions\` 读挂载文档历史。\`/shares\` 可列出或创建分享；向 \`/copies\` 写 \`{"parent_id":"0"}\` 创建副本，向 \`/_actions/download\` 写 \`{"path":"report.pdf"}\` 下载到工作区新文件。
- 上传、下载本地文件及创建分享需审批。结果未知时先核实目标，不要重新提交。
- 重命名或移动先读节点，再单独用 \`edit\` 提交：
  \`\`\`text
  *** Begin Patch
  *** Update File: octo://drive/files/<fileId>
  *** Move to: octo://drive/spaces/<spaceId>/folders/<folderId>/files/<percent-encoded-name>
  *** End Patch
  \`\`\`
  目的路径仅用于移动或改名。两步可能部分成功，按回执核实。不支持编辑 blob 正文或删除节点。`,

  loop: `## Octo Loop · \`octo://loop/_help\`

- 读 \`octo://loop/workspaces\` 列出工作区，读 \`octo://loop/workspaces/<workspaceId>/\` 获取操作目录。对工作区路径用 \`grep\`、\`find\` 检索任务；查多个编号用 \`grep\` 正则 \`OCTO-(1859|1885)\`，按完整编号查询。单条评论可直接 \`grep\`。资源路径使用完整 UUID。
- 工作区下读 \`members\`、\`labels\`、\`projects\`、\`experts\`、\`expert-teams\`、\`experts/<id>\`、\`expert-teams/<id>/members\`。先读 \`projects/<id>\` 再写需要更新的字段。向工作区 labels 写 \`{"name":"Bug"}\` 创建标签，向任务 labels 写 \`{"label_id":"<UUID>"}\` 关联标签。
- 读 \`.../tasks?limit=3\` 快速查看前三条，可用 status、priority、assignee_id、label_ids 筛选，offset 翻页。向任务集合写 \`{"title":"修复登录问题"}\` 创建任务。读 \`.../tasks/<taskId>\` 获取详情后，写部分 JSON 更新或 hashline \`edit\` 任务 JSON。指派成员使用 \`assignee_type: "member"\` 和 \`assignee_octo_uid\`，保留 uid 大小写。状态和指派可能触发执行或通知。
- 读 \`.../tasks/<taskId>/\` 发现 children、labels、timeline、executions、attachments、subscribers、usage。向 children 写任务 JSON 创建子任务。读任务的 \`/_actions\` 查看 rerun、subscribe，读 \`executions/<id>/_actions\` 查看 cancel；写具体动作路径需审批。
- 读写任务下的 \`comments\` 或 \`comments/<commentId>/replies\`（直接回复）。发布示例 \`{"content":"正文","attachment_ids":[],"suppress_expert_ids":[]}\`。附件上传下载用 \`octo-cli loop attachment upload/download\`。评论可能通知或触发专家，缺少权威触发信息时不提交。
- 先读 \`.../comments/<commentId>\`，再用 \`write\` 直接替换正文文本或单独用 hashline \`edit\` 编辑。`,

  im: `## Octo IM · \`octo://im/_help\`

- 读 \`octo://im/\` 查看入口，读 \`octo://im/groups\` 列出已加入的群，读 \`octo://im/groups/<groupId>/members\` 或 \`.../threads\` 查看群成员或话题。话题使用 threads 返回的完整频道 ID。
- 单聊 \`octo://im/users/<uid>/messages\`、群聊 \`octo://im/groups/<groupId>/messages\`、话题 \`octo://im/threads/<threadId>/messages\`。\`read\` 默认取最新 50 条，用 limit 和 offset 向前翻页。群、成员、话题、消息集合末尾加 \`/*\` 用 \`glob\` 枚举可读 URI。
- 向目标消息集合 \`write\` 字符串 \`{"content":"明天见"}\` 或 \`{"payload":{"type":1,"content":"明天见"}}\` 会立即发送。写前可读 \`.../messages/_schema\`。后续使用回执的 uri，保留完整的十进制消息 ID。
- 读 \`.../messages/<messageId>\` 后，复制 hashline 标头，用 \`edit\` 修改一条自己发送的消息。文本改正文，结构化消息改同类型 JSON。提交前重读并核对快照；服务端没有文本版本锁，同步结果可能仍是原始消息。
- 在消息集合中或跨会话的 \`octo://im/\` 上用 \`grep\` 检索原文，用 \`find\` 结合邻近消息判断相关性。
- User Bot 可操作有权访问的单聊、群聊和话题；App Bot 消息限单聊、不能搜索；用户 API Key 仅支持搜索和索引预览。`,
};

export type NativeHelpNamespace = keyof typeof guides;

export function isNativeHelpNamespace(value: string): value is NativeHelpNamespace {
  return Object.hasOwn(guides, value);
}

export function getNativeHelp(namespace?: NativeHelpNamespace): string {
  return namespace ? guides[namespace] : [common, ...Object.values(guides)].join("\n\n");
}
