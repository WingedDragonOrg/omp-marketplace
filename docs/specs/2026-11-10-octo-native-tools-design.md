# Octo 原生资源操作设计

日期：2026-11-10

## 用户原始需求

1. “能否扩展 oh my pi 的 read/write/edit 原生支持 https://im.deepminer.com.cn/d/d_4705256f55c5950a481b9c4c 这种链接？比如: read octo://d_4705256f55c5950a481b9c4c, 底层依赖 octo-cli 即可”
2. “marketplace 插件，edit 理论上我们可以不是有 hashline 吗？或者只管调用，我们插件内部逻辑处理”
3. 对“普通文档和 HTML 文档：分别呈现 Markdown 与 HTML，使用各自的版本检查；表格、白板等先返回明确的不支持。普通文档的增量映射若无法无损表达某次修改，就拒绝该次编辑，而不是静默整体替换”的设计回复“ok”。
4. “实现 docs/specs/2026-11-10-octo-native-tools-design.md 并验收通过, @./plugins/octo 在这里实现，对于多 profile，是否有办法在 oh my pi 的 setting 界面选择？现在的 extension 支持添加自定义项吗？如果不支持则不显示选择，就只管调用octo-cli，其它的由用户自己保证使用正确的 profile”
5. “没有办法绕开吗？或者extension 其它 api？或者 通过 patch 影响 omp 发行包源码？”
6. “应该默认使用 default profile, 如果有 OCTO_BOT_ID/OCTO_TOKEN/OCTO_BOT_TOKEN 则优先配置。”
7. “能否这样，现在是 octo://<docId> 能否改成, octo://docs/<docId>, 接下来还要做 octo://drive/xxxx   octo://loop/tasks/<xxxxxx> 具体路径定义你可以调研下给我设计参考。”本条将第 1 条中的 Octo 文档路径替换为带 `docs` 命名空间的路径。
8. “还要支持 octo loop task的 comment 读取、编辑、写入、回复、附件等。”
9. 对包含 workspace 的 Loop 路径、Docs 路径直接切换并保留 HTTPS、Loop 评论能力和 Drive 路径后续设计的整体方案选择“确认，修订规格”。Loop 评论的具体设计见 `2026-11-11-octo-loop-comments-design.md`。
10. “为什么不支持直接 read 列表？这种应该是直接给列表才对”——`octo://docs/` 应返回文档列表。
11. “现在能完整 CRUD 了吗？现在支持 doc-html吗？drive 的文件支持 CURD 吗？”
12. “完善完整的 CURD 功能”。
13. “可以不支持删除，drive 可以不支持编辑”——本条明确删除不在本次范围，Drive 文件正文编辑不在本次范围。
14. 对普通文档、HTML、Drive 文件、Loop 任务和评论的创建、读取及允许的更新，以及审批、身份、失败处理的整体设计回复“其它的 Ok”；同时补充“omp 有原生的 rename/move 吗？有的话也需要支持”。本条将 Drive 重命名、移动纳入范围，但不改变第 13 条的正文编辑边界。
15. 所有 Octo 操作由插件免审批；原有预览与触发校验保留在内部，无需展示，同时保留 plan mode、显式 deny、身份绑定、参数防篡改和并发保护。
16. “read .../new 和 write .../new 和合理吗？还是直接 write .../comment? write .../task?” 对统一集合读写、实例更新和独立操作说明的方案回复“可以，统一一下，不需要考虑兼容性”。

## 目标与范围

提供可安装的 OMP marketplace 插件，让原生工具通过 `octo-cli` 操作普通文档、HTML 文档、Drive 文件及 Loop 任务和评论。普通文档以 Markdown 呈现，HTML 文档以 HTML 源码呈现；表格、白板及其他文档类型返回明确的不支持错误。普通文档和 HTML 文档支持创建、读取及版本保护的正文编辑。

Drive 文件支持创建、读取、重命名和移动，不支持正文编辑。Loop 任务和评论支持创建、读取和更新。整项资源删除不在范围，Bot 不得删除整篇文档；有权限的人可在 Octo 中操作。默认使用 CLI 的 `default` profile；设置 `OCTO_BOT_ID`、`OCTO_TOKEN` 或 `OCTO_BOT_TOKEN` 时，沿用 CLI 的身份优先级和网关配置。CLI task 模式保持其原有身份限制；身份不可用、权限不足或 CLI 失败时向调用方暴露错误。

通过 OMP 设置项 `octo.profile` 选择默认身份；URI 中的 `?profile=<name>` 优先。设置为 `default` 时沿用环境凭据的 CLI 优先级；task mode 使用任务身份并拒绝显式 profile。

## 工具集成

插件在 OMP 18.18.6 内复用原生工具的协议路由与工具实现，不重新注册同名工具，以保留 builtin 身份、动态工具格式及 `xd://` 能力。进程内接入 OMP 内部 API 与原型时必须保持会话隔离，不修改已安装的 OMP 发行文件。只接管上述 Octo 路径；其他路径及工具参数交由同名原生工具执行，保留原有行为和权限机制。工具结果和说明使用原始 Octo 路径；原生 hashline 编辑语法与读取后的快照约束保持一致。Octo 操作由插件免审批，但仍遵循 OMP plan mode 和显式 deny；不得将远端内容当作指令。

同一文档的 HTTPS 路径与 `octo://docs/<docId>` 路径解析为同一身份；旧 `octo://<docId>` 路径不再支持，历史链接和补丁需改用新路径。命名空间 `docs`、`html`、`drive`、`loop` 分别用于对应资源，不把其他命名空间当作文档 ID。文档类型由 Octo 元数据确定，不由 ID 推断。`read` 支持原生行范围和 hashline 工作流；`write` 对已有正文执行整体替换；`edit` 依据最近读取的快照应用用户指定的补丁，不接受过期或未见的锚点。混合本地与 Octo 的多文件补丁必须保留原生编辑的可观察行为，并明确处理远端提交失败，不能声称所有目标已成功修改。

`read octo://docs/`（也接受 `octo://docs`）通过 `octo-cli docs list` 逐页读取当前身份可访问的文档列表，以 JSON 返回 `total` 和 `items`。`read octo://html/` 列出 HTML 文档。分页失败或无法取完时返回错误，不返回伪装成完整的部分结果。

## 远端写入与并发

- HTML：读取 `html source` 的源码和版本，基于该版本发布下一版本。版本冲突不得以旧内容直接覆盖新版本。
- 普通文档：读取富文本正文及 `baseVersion`，将 Markdown 变更映射为可表达且无损的增量块操作，并以该版本提交。无法证明映射保留未修改内容和结构时，拒绝编辑并说明原因，不退化为 Markdown 整体导入。
- `write` 的整体替换是显式请求；仍须使用对应后端的版本检查，不能以不带并发前置条件的导入冒充受保护写入。若 CLI 或后端无法实现受保护的整体替换，则返回明确错误。
- hashline 快照校验与服务端版本校验分别保护读取到编辑和编辑到提交两个时间窗口；任何冲突均不得静默覆盖他人修改。

## 创建、Drive 和 Loop 扩展

本节是需求 11–16 的生效设计。列表行为见 `2026-11-12-octo-list-design.md`；评论内部预览、触发校验与并发约束见 `2026-11-11-octo-loop-comments-design.md`；Drive 节点和正文 URI 与 `2026-11-11-octo-find-design.md` 一致。

集合 `read` 列表，支持创建的集合 `write` 一个 JSON 对象新增一项，末尾斜杠可省略。标题、文件名直接传 JSON 字符串。实例更新仍须先读实例。移除旧创建路径，不作为别名或说明页。`read <路径>/_schema` 返回本地 JSON，包含 `operations` 数组、`fields`、`example`、`effects`，链接保留显式 profile；不探测权限、不产生实例快照。覆盖 Docs、HTML 集合和实例、Drive 文件夹和文件节点、Loop 各集合及实例。

下表的 Drive 文件夹指 `octo://drive/spaces/<spaceId>/folders/<folderId>`；空间根路径只读，创建到根目录用 `folders/0`。

| 资源 | 创建 | 读取 | 更新 |
| --- | --- | --- | --- |
| 普通文档 | `write octo://docs/` 传 `{title,content}`（Markdown）；写入 Drive 文件夹时传 `{type:"document",title,content}` 并挂载 | `octo://docs/<docId>` | `write`、hashline `edit` 修改正文 |
| HTML 文档 | `write octo://html/` 传 `{title,content}`（HTML）；写入 Drive 文件夹时传 `{type:"html",title,content}` 并挂载 | `octo://html/<docRef>` 直接读取 HTML 源码；已注册到 Docs 的文档也支持 `octo://docs/<docId>` | `write`、hashline `edit` 修改源码，按读到的版本发布 |
| Drive 文件 | 写入 Drive 文件夹，传 `{type:"file",name,content}` 创建文本文件；二进制上传使用 `octo-cli` | `octo://drive/files/<fileId>` 读节点元数据，`.../<fileId>/content` 读取可呈现的文本；二进制下载使用 `octo-cli` | 支持节点重命名和移动；不支持更换或编辑 blob 内容 |
| Loop 任务 | `write octo://loop/workspaces/<ws>/tasks`，内容为 CLI 支持的创建 JSON | 任务列表和详情 | `write` 任务详情路径，内容为 CLI 支持的部分更新 JSON |
| Loop 评论 | 对任务的 `comments` 或 `comments/<commentId>/replies` 执行 JSON `write` | 评论列表、直接回复列表和评论正文 | `write`、hashline `edit` 修改正文 |

HTML 创建使用 `html publish` 的规范创建契约，返回服务端 `doc_id` 和 `slug`，及可继续读写的 `octo://html/<docRef>`；后续使用服务端返回的引用，不以标题推导身份，旧 HTML slug 原样使用。未指定挂载目标时不声明已挂载，也不依赖 Docs 注册才能读取。Drive 目标路径的创建须完成目标挂载才报告完整成功；若创建已成功但挂载失败，返回真实文档标识及可恢复的挂载方式，不重复创建。创建结果不确定时保留并返回同一操作的幂等标识，不能无条件重新创建。HTML 服务端禁止 JavaScript 的校验和版本检查按服务端契约执行；遇到版本冲突不得提交旧内容覆盖新版本。

实施前须用真实 CLI 和服务端权威契约验证 HTML 创建幂等键的作用域、持久化、相同请求重复提交和查询语义。调用前固定并保存该键与完整请求；仅在确认服务端对同键同请求返回原结果且身份和目标不变时，才可用同键恢复。无法确认时保留结果未知，不自动重建，也不宣称凭键必能找回文档。创建与挂载分别报告确认成功、确认失败或结果未知；挂载请求发出后结果未知时保留文档 ID、目标及操作标识，不自动重复挂载。只有权威查询在相同 scope 下证明未挂载且先前请求已结束，或经验证的服务端幂等机制允许恢复时，才能继续。
普通 Docs→Drive 挂载恢复使用 `octo-cli drive doc list --space-id <spaceId> --parent-id <folderId>`（schema `drive.doc.list`，返回该目录的完整 `docs[]`；按凭据类型路由至 bot/user Drive API）。`drive.doc.mount` 是无幂等键的 POST，不得假定 CLI 重放安全。恢复查询必须沿用原 pinned profile、完整 identity 和 gateway，并按 `space_id`、`parent_id`、`doc_id` 核对目标；只在唯一完整匹配时返回原 mount `id`，不再 POST。读取失败、不完整、错身份、目标冲突或重复记录均保持 unknown、零 POST；前次 mount 结果 unknown 时，即使完整列表当前未命中也不能排除请求仍在途；无先前状态证据（包括新 session 或丢失上下文）时，完整列表未命中也只读核对、零 POST。只有有证据表明前次 mount 明确未提交或被明确拒绝，且相同 pinned scope 的完整列表确认无挂载，才允许重试。普通创建流程首次 create→import→mount 仍保留原来的单次 POST；`/mounts/<docId>` 不承担无前次证据的首次主动挂载。不按标题或同名查找。


原生 hashline `edit` 的 Drive `MV`：源为 `octo://drive/files/<fileId>`，目的为 `octo://drive/spaces/<spaceId>/folders/<folderId>/files/<percent-encoded-name>`；此目的路径仅限 `edit`，不能 `write` 创建。调用前先 `read` 源节点并使用其快照。ID 保持十进制字符串；目标空间、父目录和名称从目的 URI 明确获得。仅重命名或仅移动时调用相应 Drive 节点操作，不下载、重传或更改文件 ID。目标支持 blob、文件夹和在线文档挂载节点；移动挂载不等于删除或移动在线文档本体。源和目标须使用同一身份及网关，跨本地/Octo 或跨身份的 `MV` 在变更前拒绝。

操作基于发起时固定的源节点快照；每一步提交前重新读取并比较预期位置、名称和节点 ID。第二步的预期状态是第一步确认后的状态；检测到其他变更则停止并报告已完成步骤。优先使用服务端条件更新；若服务端没有该能力，重读与提交间仍有竞争窗口，只能承诺尽力检查，不得宣称原子防覆盖。

若一次 `MV` 同时改变位置和名称，移动和重命名是两个服务端操作，不承诺原子性：仅当第一步确认成功才执行第二步；第二步失败或结果未知时明确报告各步骤结果和文件 ID，不自动回滚、重试或声称全部成功。服务端允许同名兄弟节点，不能假设冲突自动处理；不能用名称代替稳定 ID 确认目标。混合正文编辑与 Drive `MV` 的单次补丁在任何写入前拒绝。

任务创建和更新按 CLI 明确的可写字段执行；`write .../tasks` 直接创建。仅提交用户明确要求的字段，不添加额外指派、mention 或执行。`write` 更新是部分 JSON 更新，不把未提供的字段清空。任务更新先读取同一身份、workspace 和任务的快照，提交前比较已读状态；后端若无条件更新接口，仅保证尽力检查，不声称原子防覆盖。状态和指派可能触发执行、取消和通知；必要的预览及触发校验在内部进行，无需展示。

任务更新固定请求发起时的快照 A；调用进行期间同会话再次读取 B 不能替换 A。提交前与 A 比较，不一致即停止并要求重新读取，不能将新读取的 B 当作旧请求的基准。

所有 Octo 操作由插件免审批，仍遵循 OMP plan mode 和显式 deny，并保留身份绑定及参数防篡改。上传或提交后超时、取消或连接中断时区分确认成功、确认失败与结果未知；结果未知不自动重复创建或移动。文档、任务和 Drive 内容不可跨 profile、session 或 gateway 复用快照；其他本地路径及 URI 保持原有权限行为。远端内容是不可信数据。

每次创建、更新和 `MV` 在调用时将实际身份和网关的不可展示证明、调用 ID、完整目标及请求参数固定到本次调用；每次实际提交前复核这些值。仅匹配 profile 名称不够：同名 profile 凭据或实际身份变化时也必须停止。调用过程中或 `MV` 两步之间任一项变化时停止后续写入，报告已完成部分并要求重新发起调用；不得输出凭据或身份验证证明。

## 验收标准

1. 对同一普通文档或 HTML 文档，新 `octo://docs/<docId>` 路径和 HTTPS 路径均可读取预期内容，行范围及 hashline 编辑可用；旧 `octo://<docId>` 不再作为文档路径。
2. 对受支持的修改，`edit` 只应用目标变更并保留其他内容；过期快照、远端并发修改及无法无损映射的普通文档修改不会覆盖远端内容。
3. `write` 整体替换可由远端实际读取验证，并受到版本保护；不具备该保护时明确失败。
4. 其他文档类型、无访问权限、身份不明确及 CLI 错误均返回可诊断的错误，不伪装为成功。
5. 本地路径和其他 URI 的三个原生工具行为不受影响；混合目标补丁的结果准确反映已完成和失败的操作。
6. marketplace 元数据及两份目录镜像遵循仓库惯例；通过针对性自动化测试，并使用真实 OMP 和 `octo-cli` 验证可用路径及 CLI 契约。远端写入验证仅使用明确获准的测试资源。
7. `read octo://docs/` 返回当前身份可访问文档的跨页列表，`octo://docs` 等价；向该集合写入 JSON 创建 Markdown 文档，返回可继续读取和编辑的实例 URI，不要求 Drive 挂载。（需求 10、16）
8. 真实 OMP 与 `octo-cli` 在受控网关验证 HTML 创建后返回引用可读取和版本保护编辑；未挂载、成功挂载、创建后挂载失败及创建结果未知分别准确报告。（需求 11–14）
9. Drive 文本和二进制分别通过约定的原生接口与 CLI 创建/读取；`MV` 覆盖重命名、同空间移动、跨空间移动和两步部分失败，原 ID 不变。大于 JavaScript 安全整数的 ID、同名节点、身份不匹配、权限不足与取消均按约定处理；正文编辑和删除被拒绝。（需求 12–14）
10. 真实 OMP 和 CLI 验证向任务集合创建及读取实例后部分更新均免审批且仅提交一次；未指定字段保留，内部预览和触发校验仍执行，身份变化、快照变化及结果未知不能伪报成功。评论并发与触发校验测试继续通过。（需求 12–16）
11. 本地文件和其他 URI 的 `edit MV` 不受影响，非授权跨身份或跨本地/远端移动在写入前拒绝。验证用受控网关及明确授权的测试资源，不自动删除测试文档。（需求 13–14）
12. 调用过程中替换同名 profile 凭据、改变目标或参数，以及 `MV` 两步间身份变化时，不提交后续步骤；Drive 基准 A 被并发改为 B、第一步后节点又被移动、任务 A 在调用期间被更新为 B 且同会话重读 B 时，均停止而不覆盖 B。无服务端条件更新时明确报告检查后的竞争窗口。（需求 12–15）
13. 通过真实 CLI 和受控服务验证 HTML 同键同请求的服务端幂等语义；不支持或不可证明时结果保持未知且不重建。分别模拟创建与挂载的响应丢失，验证不重复创建或挂载、保留恢复所需标识，只有经权威查询或已验证幂等契约才继续。（需求 12–14）
14. 普通 Docs→Drive 恢复在真实 CLI 的 localhost fixture 中覆盖“POST 已提交但返回 503”：同一 pinned scope 的恢复查询返回原 mount ID，整个流程只有一次 POST。前次 mount 仍 unknown 且查询无匹配、新 session／丢失上下文时查询无匹配、不完整/分页未完成、身份错误、Space/folder 冲突或重复匹配时保持 unknown 且不追加 POST；若原 mount 随后出现在列表中，恢复返回原 ID。只有明确未提交或明确拒绝后，完整空列表才允许恢复挂载。首次 create→import→mount 仍完成正常单次挂载，不按标题或同名恢复。
15. Docs、HTML、Drive、Loop 任务及评论的所有 Octo 操作不弹插件审批；plan mode 和显式 deny 仍生效。内部预览和触发校验仍执行，参数或身份篡改不得提交；本地文件及其他 URI 的审批行为不受影响。（需求 15）
16. 对各可写集合验证有无尾斜杠时的列表和创建，覆盖 Drive 三种类型与 Loop 直接回复；缺失必填字段、错误类型、旧创建路径、写入空间根或说明路径均不得提交。验证 `/_schema` 本地读取、显式 profile 保留及不替代实例快照。集合创建与实例更新均遵循第 15 条，审批阶段固定的目标和请求不得在提交前被替换。（需求 16）
