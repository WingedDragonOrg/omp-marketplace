export type NativeHelpNamespace = "docs" | "drive" | "loop";

const HELP_TEXT: Record<NativeHelpNamespace, string> = {
  docs: `Octo Docs（本地帮助：\`octo://_help/docs\`；不会访问服务端）

- 读取 \`octo://docs/\` 列出当前身份可访问的文档；读取 \`octo://docs/<docId>\` 或 \`https://im.deepminer.com.cn/d/<docId>\` 获取文档。原生 \`octo://\` URI 优先；HTTPS 别名会规范化为原生 Docs 路径。
- 普通文档以 Markdown 呈现，HTML 文档以 HTML 源码呈现；表格、白板及其他类型不支持。无法无损表示的富文本节点会显示标记，并拒绝无法证明无损的修改。
- 对已有文档使用 \`write\` 整体替换，或在先读取后用 hashline \`edit\` 修改；写入使用服务端版本检查。
- 创建可在线编辑的 Markdown 文档：写入 \`octo://drive/spaces/<spaceId>/folders/<folderId>/documents/<percent-encoded-title>?profile=<name>\`。使用 \`folders/0\` 表示空间根目录；成功结果含文档 ID 和可继续编辑的 Docs URI。
- HTML 源码直接读取 \`octo://html/<docRef>\`；在先读取后用 \`write\` 整体替换或用 hashline \`edit\` 修改。创建使用 \`octo://html/documents/<percent-encoded-title>\`；要同时挂载到 Drive，使用 \`octo://drive/spaces/<spaceId>/folders/<folderId>/html/<percent-encoded-title>\`。
- 所有 Octo 原生操作由插件免审批，仍遵循 plan mode 和显式 deny。必要的预览和触发校验在内部进行，无需展示；变更绑定原始参数、实际身份、网关和目标。结果未知时不要重试，先核实资源。
- 在 Settings → Tools → Available Tools 的 Octo profile 设置默认身份，默认是 \`default\`。唯一、非空的 URI \`?profile=<name>\` 优先于设置；设置为 default 时沿用环境凭据优先级。task credential mode 使用任务身份，不接受显式 profile。`,

  drive: `Octo Drive（本地帮助：\`octo://_help/drive\`；不会访问服务端）

- 读取 \`octo://drive/\` 或 \`octo://drive/spaces/\` 列出可访问空间；读取 \`octo://drive/spaces/<spaceId>/\` 列出空间根目录，读取 \`octo://drive/spaces/<spaceId>/folders/<folderId>/\` 列出文件夹内容。列表只读，末尾的 \`/\` 可省略。
- \`spaceId\` 中的特殊字符按 URI 路径段编码（例如 \`shared:abc\` 写作 \`shared%3Aabc\`）；文件夹 ID 使用十进制字符串，\`0\` 表示根目录。
- 读取 \`octo://drive/files/<fileId>\` 获取节点元数据，读取 \`octo://drive/files/<fileId>/content\` 获取可呈现的文本正文。文件/blob 内容只读；二进制上传、下载使用 \`octo-cli drive\`，原生工具不删除节点。
- 写入 \`octo://drive/spaces/<spaceId>/folders/<folderId>/files/<percent-encoded-name>?profile=<name>\` 会创建文本 Drive 文件/blob，不会创建在线文档。
- \`.../documents/<percent-encoded-title>\` 会创建 Markdown 在线文档；写入 \`.../html/<percent-encoded-title>\` 会创建并挂载 HTML 文档。使用 \`folders/0\` 创建到空间根目录。若创建成功但挂载失败，使用结果提供的文档 ID 与 \`.../mounts/<docId>\` 恢复，不要重新创建；恢复先检查原挂载，只有已确认前次 mount 未提交或被明确拒绝且完整列表无匹配时才可重试。新 session 或丢失上下文时无此前状态证据，即使列表未命中也只读核对，不会提交 POST。
- 重命名或移动先读取节点，再使用原生 hashline \`edit\` 的单一 Drive MV：
  \`\`\`text
  *** Begin Patch
  *** Update File: octo://drive/files/<fileId>
  *** Move to: octo://drive/spaces/<spaceId>/folders/<folderId>/files/<percent-encoded-name>
  *** End Patch
  \`\`\`
  移动与重命名可能部分成功，不回滚也不自动重试。MV 不编辑 blob 正文、不改变文件 ID；不支持删除。
- 所有 Octo 原生操作由插件免审批，仍遵循 plan mode 和显式 deny；操作绑定原始参数、身份、网关和快照，提交前重新核验。
- 在 Settings → Tools → Available Tools 的 Octo profile 设置默认身份，默认是 \`default\`。\`?profile=<name>\` 优先于设置；设置为 default 时沿用环境凭据优先级。task credential mode 使用任务身份，不接受显式 profile。`,

  loop: `Octo Loop（本地帮助：\`octo://_help/loop\`；不会访问服务端）

- 读取 \`octo://loop/workspaces/\` 列出工作区；读取 \`octo://loop/workspaces/<workspaceId>/tasks/\` 列出任务，读取 \`octo://loop/workspaces/<workspaceId>/tasks/<taskId>\` 获取任务，读取 \`.../comments/\` 列出评论及附件信息。列表和任务以 JSON 返回。
- 使用 \`write .../tasks/new\` 创建任务。正文为 JSON，例如 \`{"title":"修复登录问题"}\`。更新前先读取任务，再用 \`write .../tasks/<taskId>\` 提交要修改的 JSON 字段。仅提交用户要求的字段，指派或状态变更可能触发执行或通知。
- 读取 \`.../comments/<commentId>\` 获取评论正文。评论 ID、任务 ID 和工作区 ID 必须是 UUID。
- 对已有评论使用 \`write\` 更新整个正文，或先读取再用单一 whole-body hashline \`edit\` 编辑。写入 \`.../comments/new\` 创建评论，写入 \`.../comments/<commentId>/replies/new\` 回复；内容为 JSON，例如 \`{"content":"正文","attachment_ids":[],"suppress_expert_ids":[]}\`。
- 所有 Octo 原生操作由插件免审批，仍遵循 plan mode 和显式 deny。评论可能触发通知或专家活动；必要的预览和触发校验在内部进行，缺少权威触发信息时不提交。附件可用 \`octo-cli loop attachment upload/download\` 管理，再将上传返回的 ID 放入 \`attachment_ids\`。
- 提交前会检查调用时固定的身份、网关和快照；失败、取消或结果未知时不会自动重试。身份或目标变化后必须重新读取并发起调用。
- 在 Settings → Tools → Available Tools 的 Octo profile 设置默认身份，默认是 \`default\`。\`?profile=<name>\` 优先于设置；设置为 default 时沿用环境凭据优先级。task credential mode 使用任务身份，不接受显式 profile。`,
};

export function getNativeHelp(namespace: NativeHelpNamespace): string {
  return HELP_TEXT[namespace];
}
