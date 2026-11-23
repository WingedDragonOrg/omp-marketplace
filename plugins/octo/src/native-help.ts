export type NativeHelpNamespace = "docs" | "drive" | "loop";

const HELP_TEXT: Record<NativeHelpNamespace, string> = {
  docs: `Octo Docs（本地帮助：\`octo://_help/docs\`；不会访问服务端）

- 读取 \`octo://docs/\` 列出当前身份可访问的文档；读取 \`octo://docs/<docId>\` 或 \`https://im.deepminer.com.cn/d/<docId>\` 获取文档。原生 \`octo://\` URI 优先；HTTPS 别名会规范化为原生 Docs 路径。
- 普通文档以 Markdown 呈现，HTML 文档以 HTML 源码呈现；表格、白板及其他类型不支持。无法无损表示的富文本节点会显示标记，并拒绝无法证明无损的修改。
- 对已有文档使用 \`write\` 整体替换，或在先读取后用 hashline \`edit\` 修改；写入使用服务端版本检查。
- 新建可在线编辑的文档：将 Markdown 写入 \`octo://drive/spaces/<spaceId>/folders/<folderId>/documents/<percent-encoded-title>?profile=<name>\`。使用 \`folders/0\` 表示空间根目录。结果包含文档 ID 和挂载信息；若指定了 profile，返回的 \`octo://docs/<docId>?profile=<name>\` 路径可继续读取、编辑。它不同于 Drive 文件/blob。
- 在 Docs、Drive、Loop 原生 URI 和 HTTPS Docs 别名上，唯一的非空 \`?profile=<name>\` 可选择已配置的 octo-cli profile；省略时使用 CLI 默认 profile。格式错误、重复或未知查询参数，以及 task credential mode 下显式指定 profile 都会报错，不会静默丢弃参数或回退身份。所选身份贯穿操作及编辑快照。`,

  drive: `Octo Drive（本地帮助：\`octo://_help/drive\`；不会访问服务端）

- 读取 \`octo://drive/\` 或 \`octo://drive/spaces/\` 列出可访问空间；读取 \`octo://drive/spaces/<spaceId>/\` 列出空间根目录，读取 \`octo://drive/spaces/<spaceId>/folders/<folderId>/\` 列出文件夹内容。列表只读，末尾的 \`/\` 可省略。
- \`spaceId\` 中的特殊字符按 URI 路径段编码（例如 \`shared:abc\` 写作 \`shared%3Aabc\`）；文件夹 ID 使用十进制字符串，\`0\` 表示根目录。
- 写入 \`octo://drive/spaces/<spaceId>/folders/<folderId>/files/<percent-encoded-name>?profile=<name>\` 会以文本内容创建 Drive 文件/blob。结果是 Drive 文件，不是在线文档，不能作为 \`octo://docs/<docId>\` 文档用原生 Docs 编辑。
- 写入 \`octo://drive/spaces/<spaceId>/folders/<folderId>/documents/<percent-encoded-title>?profile=<name>\` 会以 Markdown 创建可在线编辑的文档，结果包含挂载信息和文档 ID；若指定了 profile，可使用返回的 \`octo://docs/<docId>?profile=<name>\` 继续编辑。要创建在空间根目录，使用 \`folders/0\`。文件/blob 与在线文档是不同的资源类型。
- 若文档已创建但挂载到文件夹失败，使用失败结果中的 \`docId\` 写入 \`octo://drive/spaces/<spaceId>/folders/<folderId>/mounts/<docId>?profile=<name>\` 重试挂载已有文档。使用创建时的 profile（省略时使用 CLI 默认 profile）；\`write\` 内容未使用。
- 原生 Octo URI 上可附加唯一的非空 \`?profile=<name>\`，指定已配置的 octo-cli profile；省略时使用 CLI 默认 profile。格式错误、重复或未知查询参数，以及 task credential mode 下显式指定 profile 都会报错，不会静默丢弃参数或回退身份。所选身份贯穿 Drive 列表、创建和挂载恢复操作。`,

  loop: `Octo Loop（本地帮助：\`octo://_help/loop\`；不会访问服务端）

- 读取 \`octo://loop/workspaces/\` 列出工作区；读取 \`octo://loop/workspaces/<workspaceId>/tasks/\` 列出任务，读取 \`octo://loop/workspaces/<workspaceId>/tasks/<taskId>\` 获取任务，读取 \`octo://loop/workspaces/<workspaceId>/tasks/<taskId>/comments/\` 列出评论及附件信息。列表和任务以 JSON 返回。
- 读取 \`octo://loop/workspaces/<workspaceId>/tasks/<taskId>/comments/<commentId>\` 获取评论正文。评论 ID、任务 ID 和工作区 ID 必须是 UUID。
- 对已有评论使用 \`write\` 更新整个正文，或先读取再用单一 whole-body hashline \`edit\` 编辑。写入 \`.../comments/new\` 创建评论，写入 \`.../comments/<commentId>/replies/new\` 回复；新评论和回复的内容是 JSON 对象，例如 \`{"content":"正文","attachment_ids":[],"suppress_expert_ids":[]}\`。
- 评论创建、回复和修改都会显示预览并要求本次调用的明确审批；这些操作可能触发通知或专家活动。已有评论须先读取；附件可用 \`octo-cli loop attachment upload/download\` 命令管理，再将上传返回的 ID 放入 \`attachment_ids\`。
- 原生 Octo URI 上可附加唯一的非空 \`?profile=<name>\`，指定已配置的 octo-cli profile；省略时使用 CLI 默认 profile。格式错误、重复或未知查询参数，以及 task credential mode 下显式指定 profile 都会报错，不会静默丢弃参数或回退身份。所选身份贯穿读取、预览和提交。`,
};

export function getNativeHelp(namespace: NativeHelpNamespace): string {
  return HELP_TEXT[namespace];
}
