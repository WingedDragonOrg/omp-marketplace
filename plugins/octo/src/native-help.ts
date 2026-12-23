export type NativeHelpNamespace = "docs" | "drive" | "loop";

const HELP_TEXT: Record<NativeHelpNamespace, string> = {
  docs: `Octo Docs（本地帮助：\`octo://_help/docs\`；不会访问服务端）

- 读取 \`octo://docs/\` 列出当前身份可访问的文档；读取 \`octo://docs/<docId>\` 或 \`https://im.deepminer.com.cn/d/<docId>\` 获取文档。原生 \`octo://\` URI 优先；HTTPS 别名会规范化为原生 Docs 路径。
- 普通文档以 Markdown 呈现，HTML 文档以 HTML 源码呈现。富文本节点会显示标记，并拒绝无法证明无损的修改。
- 从 \`octo://\` 查看入口。列表可用 \`?limit=20&offset=0&fields=docId,title&sort=title&order=asc\`。写入回执包含 operation、outcome、uri、links。
- Docs 下读取 metadata、comments、comments/<id>/replies、versions、versions/<seq>、members、attachments（正文引用）。先读 metadata 再写标题；向评论或回复集合写入 JSON。
- 在线表格先读取 sheets，再读写 sheets/<sheetId>/ranges/A1:F20。单元格按工作表绝对零基坐标局部更新，详见范围的 /_schema。
- HTML 下读取 versions、versions/<version>、assets、members，向 comments 读取或写入评论及回复。
- 先读取已有文档，再用 \`write\` 整体替换或用 hashline \`edit\` 修改；写入使用服务端版本检查。
- 读取 \`octo://html/\` 列出 HTML 文档；读取 \`octo://html/<docRef>\` 获取源码。已有 HTML 同样先读再更新。
- 向 \`octo://docs/\` 写入 \`{"title":"周报","content":"# 进展"}\` 创建 Markdown 文档，向 \`octo://html/\` 写入 \`{"title":"周报","content":"<h1>进展</h1>"}\` 创建 HTML 文档。集合尾斜杠可省略。需要同时挂载时向 Drive 文件夹写入，见 \`octo://_help/drive\`。
- 对集合或实例读取 \`<路径>/_schema\`，例如 \`octo://docs/_schema?profile=work\` 或 \`octo://html/<docRef>/_schema\`，查看本地 JSON 操作说明（operations 数组、fields、example、effects）；链接保留显式 profile。
- 所有 Octo 原生操作由插件免审批，仍遵循 plan mode 和显式 deny。必要的预览和触发校验在内部进行，无需展示；变更绑定原始参数、实际身份、网关和目标。结果未知时不要重试，先核实资源。
- 在 Settings → Tools → Available Tools 的 Octo profile 设置默认身份，默认是 \`default\`。唯一、非空的 URI \`?profile=<name>\` 优先于设置；设置为 default 时沿用环境凭据优先级。task credential mode 使用任务身份，不接受显式 profile。`,

  drive: `Octo Drive（本地帮助：\`octo://_help/drive\`；不会访问服务端）

- 读取 \`octo://drive/\` 或 \`octo://drive/spaces/\` 列出可访问空间；读取 \`octo://drive/spaces/<spaceId>/\` 列出空间根目录，读取 \`octo://drive/spaces/<spaceId>/folders/<folderId>/\` 获取原始混合列表。集合末尾的 \`/\` 可省略。
- \`spaceId\` 中的特殊字符按 URI 路径段编码（例如 \`shared:abc\` 写作 \`shared%3Aabc\`）；文件夹 ID 使用十进制字符串，\`0\` 表示根目录。
- 读取 \`octo://drive/files/<fileId>\` 获取节点元数据，追加 /content 读文本、/versions 读挂载文档历史、/shares 查看或创建分享、/copies 创建副本。向 /_actions/download 写入 {"path":"report.pdf"}，仅写入工作区新文件。
- 向文件夹写入 {"type":"folder","name":"报告"} 创建目录，或 {"type":"upload","path":"report.pdf"} 上传工作区文件。传输及创建分享需审批。grep、find 可指定文件夹，核验候选是否在子树中。
- 向 \`octo://drive/spaces/<spaceId>/folders/<folderId>?profile=<name>\` 写入 JSON。空间根路径只读，创建到根目录用 \`folders/0\`。读取文件夹或文件节点的 \`/_schema\` 查看本地 JSON 操作说明（operations 数组、fields、example、effects），链接保留显式 profile。
  - \`{"type":"file","name":"计划.txt","content":"正文"}\` 创建文本 Drive 文件/blob，不会创建在线文档。
  - \`{"type":"document","title":"计划","content":"# 计划"}\` 创建并挂载 Markdown 在线文档。
  - \`{"type":"html","title":"计划","content":"<h1>计划</h1>"}\` 创建并挂载 HTML 文档。
- 若创建成功但挂载失败，使用结果提供的文档 ID 与 \`.../mounts/<docId>\` 恢复，不要重新创建；恢复先检查原挂载，只有已确认前次 mount 未提交或被明确拒绝且完整列表无匹配时才可重试。新 session 或丢失上下文时无此前状态证据，即使列表未命中也只读核对，不会提交 POST。
- 重命名或移动先读取节点，再使用原生 hashline \`edit\` 的单一 Drive MV：
  \`\`\`text
  *** Begin Patch
  *** Update File: octo://drive/files/<fileId>
  *** Move to: octo://drive/spaces/<spaceId>/folders/<folderId>/files/<percent-encoded-name>
  *** End Patch
  \`\`\`
  上述目的路径仅用于 \`edit\`，不能用 \`write\` 创建文件。移动与重命名可能部分成功，不回滚也不自动重试。MV 不编辑 blob 正文、不改变文件 ID；不支持删除。
- 所有 Octo 原生操作由插件免审批，仍遵循 plan mode 和显式 deny；操作绑定原始参数、身份、网关和快照，提交前重新核验。
- 在 Settings → Tools → Available Tools 的 Octo profile 设置默认身份，默认是 \`default\`。\`?profile=<name>\` 优先于设置；设置为 default 时沿用环境凭据优先级。task credential mode 使用任务身份，不接受显式 profile。`,

  loop: `Octo Loop（本地帮助：\`octo://_help/loop\`；不会访问服务端）

- 读取 \`octo://loop/workspaces/<workspaceId>/\` 查看本地操作目录，提供保留 profile 的 read、write 和 _schema 链接。members、labels、projects、experts、expert-teams 列出成员、标签、项目、专家、专家团。读取 projects/<id> 后可更新；可读 experts/<id>、expert-teams/<id>/members。
- 读取集合或实例的 \`/_schema\`（如 \`.../tasks/_schema\`）查看本地 JSON 操作说明（operations 数组、fields、example、effects）。指派给成员用 \`assignee_type: "member"\` 和 \`assignee_octo_uid\`（保留 uid 大小写）。向工作区 labels 写 {"name":"Bug"}，向任务 labels 写 {"label_id":"<UUID>"}。
- 任务筛选支持 status、priority、assignee_id、label_ids；列表支持 limit、offset、fields、sort、order。例如 \`?status=todo&priority=high&fields=task_id,title\`。
- 读 tasks/<taskId>/ 发现 children、labels、timeline、executions、attachments、subscribers、usage。向 children 写入任务 JSON 创建子任务。读取任务 /_actions 查看 rerun、subscribe，读取 executions/<id>/_actions 查看 cancel；写具体动作路径前确认副作用。
- 读取 \`octo://loop/workspaces/\` 列出工作区；读取 \`octo://loop/workspaces/<workspaceId>/tasks/\` 列出任务，读取 \`octo://loop/workspaces/<workspaceId>/tasks/<taskId>\` 获取任务，读取 \`.../comments/\` 列出评论及附件信息。列表和任务以 JSON 返回。
- 使用 \`write .../tasks\` 创建任务。正文为 JSON，例如 \`{"title":"修复登录问题"}\`。更新前先读取任务，再用 \`write .../tasks/<taskId>\` 提交要修改的 JSON 字段。仅提交用户要求的字段，指派或状态变更可能触发执行或通知。
- 在任务下写入 \`.../comments\` 创建评论，写入 \`.../comments/<commentId>/replies\` 回复，内容为 JSON，例如 \`{"content":"正文","attachment_ids":[],"suppress_expert_ids":[]}\`。读取回复集合仅列出直接回复。
- 先读取 \`.../comments/<commentId>\` 获取评论正文，再使用 \`write\` 整体替换正文文本，或用单一 whole-body hashline \`edit\` 编辑。评论 ID、任务 ID 和工作区 ID 必须是 UUID。
- 所有 Octo 原生操作由插件免审批，仍遵循 plan mode 和显式 deny。评论可能触发通知或专家活动；必要的预览和触发校验在内部进行，缺少权威触发信息时不提交。附件可用 \`octo-cli loop attachment upload/download\` 管理，再将上传返回的 ID 放入 \`attachment_ids\`。
- 提交前会检查调用时固定的身份、网关和快照；失败、取消或结果未知时不会自动重试。身份或目标变化后必须重新读取并发起调用。
- 在 Settings → Tools → Available Tools 的 Octo profile 设置默认身份，默认是 \`default\`。\`?profile=<name>\` 优先于设置；设置为 default 时沿用环境凭据优先级。task credential mode 使用任务身份，不接受显式 profile。`,
};

export function getNativeHelp(namespace: NativeHelpNamespace): string {
  return HELP_TEXT[namespace];
}
