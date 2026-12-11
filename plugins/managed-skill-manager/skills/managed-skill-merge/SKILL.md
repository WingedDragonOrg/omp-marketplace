---
name: managed-skill-merge
description: 审计并合并膨胀的 managed skill 库（~/.omp/agent/managed-skills 或项目级 managed 目录）。当用户说 skill 太多了、有没有重复、合并/整理一下技能库、consolidate my skills、问某几个 skill 是不是同一件事，或 auto-learn 把同一次调查写成了好几份时，使用本 skill：按判据聚类、用并行 subagent 做无损合并、再用结构校验与真实加载探针验收。不要用于新建单个 skill、调单个 skill 的触发率，也不要用它改写用户手写或插件自带的只读 skill。
---

# 合并 managed skill 库

auto-learn 每次会话都可能新铸一个 skill，于是同一次调查被写成 2-4 份：中文一份英文一份、泛化一份产品具体一份、诊断一份修复一份。成员真的是同一套流程时合并是净收益；只是恰好共用产品名的不同判据，合并会毁掉两者。

## 0. 可写边界

只有 managed skills 可以改写（`~/.omp/agent/managed-skills`，或项目内的 managed 目录）。分组目录里的 `SKILL.md` 若紧跟 frontmatter 后的空行并且下一行精确为 `<!-- auto-learn-scope managed skill group index -->`，就是工具生成的组索引，不是合并或删除目标；不改写、不删除索引，也不删除组目录。`~/.agents/skills`、`~/.omp/agent/skills` 与插件 cache 下的 skill 属于用户和插件，**只报告候选，不编辑不删除**。

不同组可以有同名 Skill；同一组内的重复 Skill 名称或组名与直属 Skill 冲突属于异常，不应合并来“消重”。合并或删除只针对用户确认替代关系的叶子 Skill，不按组名或 frontmatter 名称拼接物理路径。不得跟随指向 managed 根目录外的符号链接操作；先以实际路径确认目标仍位于当前 managed 根目录内。

## 1. 先出清单和重叠排名，不要凭记忆

```bash
python3 scripts/skill_audit.py inventory <skills-dir>
python3 scripts/skill_audit.py overlap   <skills-dir> --top 25
```

`inventory` 与 `overlap` 同时支持旧平铺布局和多层组；组索引不会计作叶子 Skill，组内叶子以相对路径显示（例如 `engineering/database/postgresql`），重复 frontmatter 名称不会互相覆盖。`overlap` 用正文与 description 的 token Jaccard 排出最可疑的成对候选，能捞到名字看不出来的重叠（例如两个不同产品前缀、其实是同一套三层计时定位）。

排名只是线索。**候选成员的正文必须读过**再定案。名字相似而判据不同的不该合（见 §2）。

## 2. 聚类判据：同一问题 + 同一证据源 + 同一组修法

该合的典型形态：

- 同一次运行的中文版与英文版；
- 泛化蒸馏版 + 它的产品具体来源（若泛化版确实可移植，就按**层**拆分，而不是按产品）；
- 一个循环里的诊断 / 取证 / 修复切换三段。

该分开的：判据不同，即使技术栈与关键词重叠。例如「客户端实际发出了什么」与「谁回答了这次请求」都是网关探针；「写一个扩展」与「严格 typecheck 一个孤立 .ts」都是扩展工程。这类写进汇报让用户决定，不要自行合掉。

簇也可以是**重新分配**：4 个成员变成 2 个存活（一个产品无关的失败类、一个产品专属流程）比硬压成 1 个更有用。簇边界跟着失败类走，不跟着文件走。

- 每个文件必须只属于一个簇 —— 文件不相交是并行安全的前提。使用清单显示的叶子目录路径，不把组索引和组目录分配为合并目标。

派工前再 grep 全路径 `skill://...` 引用：既检查平铺名称，也检查组索引和叶子使用的 `skill://<组路径>/<成员目录>/SKILL.md` qualified link；把指向不存在目标的死链告诉负责它的 worker，否则合并后它仍然在。

## 3. 一簇一个 subagent，一批发出去

一次 `task` 批次发全部簇，上限 16 并发。共享 `context` 里写死这些约束，逐簇 task 里只写目标与验收：

- frontmatter 恰好两个键：`name` 与 `description`。旧平铺 Skill 的 `name` 等于目录名；组内 Skill 的 frontmatter `name` 是逻辑名称，物理成员目录可不同，按清单路径定位。
- 合并后的 `description` 是各成员触发条件的**并集**：成员语言不同就写双语，保留精确错误串与产品名。否则内容留下了、触发丢了；
- **合并 = 取并集，不是摘要**：命令、路径、`file:line`、spec 文件名、commit hash、阈值、实测数字、陷阱、修法优先级逐项保留；只去掉完全相同的表述；同一规则出现两种粒度时保留具体版，把泛化说法并进去；
- 产物必须读起来像新写的：不出现「合并自」「原先两个」「已整合」「替代 X」之类元叙述（no-negative-echo）；
- 成员之间的 `skill://` 链接若指向本簇要删的 skill，把内容内联进来，不要留链接；
- 仅删除用户已确认被替代的叶子 Skill 目录；删除前验证目标在当前 managed 根目录内，不能沿组外 symlink 操作。**不要使用组索引、组目录或组内同名但路径不同的 Skill 作为删除目标。**组间同名不代表可合并；
- 不跑 formatter、lint 或全量测试；只碰本簇目录；
- 汇报里明确说出「刻意丢掉了哪些具体内容」。

每个 task 额外**逐项点名必须落地的标识符**（那几条命令、那个 kubeconfig、那个 commit、那个数字）。这是防止 subagent 压缩最有效的一招；只写「保留细节」它会摘要。

跨簇内容（某文件的一节属于别的簇）在两边都写明归属：一边只读引用、另一边负责收纳。

## 4. 自己验收，不信汇报

```bash
python3 scripts/skill_audit.py validate <skills-dir> --extra-roots ~/.agents/skills
find <skills-dir> -type f -name SKILL.md -print
```

1. **结构与链接**：`validate` 检查叶子 frontmatter、平铺命名、组内重复名称、布局、代码围栏及旧 `skill://<name>` 和 producer `skill://<组路径>/<成员目录>/SKILL.md` / 组索引路径。它识别精确位置的生成组索引，索引不算叶子 Skill；`--extra-roots` 让指向用户 skill 的旧式名称链接也算有效。脚本自带最小 frontmatter 解析，因为 omp 环境常常没有 PyYAML。
2. **影响面**：`find` 会同时列出生成索引和叶子 Skill；对照 inventory 中的叶子相对路径，检查组索引没有被改写为 Skill 内容。**不要用文件大小判断**：`wc -c` 数字节、Python `len(text)` 数字符，中文文件相差约 3 倍，会伪造出「文件被改小了」的假象。
3. **残留**：grep 合并措辞，以及每个被删的叶子 Skill 名字和完整路径（能同时捞出别处的过期交叉引用）。
4. **内容抽查**：给每个存活 skill 列一批必须出现的 token（命令、ID、数字）并 grep 确认；再亲自读最大的一两份。subagent 会截断标识符（实测把 7 位 commit hash 写成 6 位）、也会产出混单位表述。
5. **真实加载探针**（唯一能证明 omp 还能用的证据）：

   ```bash
   omp -p --no-session "Count the skills available to you and reply with exactly two lines: line 1 = the total count; line 2 = comma-separated names matching <pattern>. No tool calls."
   ```

   新名字在、旧名字不在。平铺目录和顶层组会进入初始发现清单，inventory 的叶子数量不等于 OMP 初始清单数量；通过逐级读取组索引验证组内叶子可达，不要把组索引计入 Skill 总数。

## 5. 汇报

一张表：存活 ← 吸收了谁 ← 依据（同判据、同证据源那一句）；总数变化；验收清单；顺路修掉的既有缺陷；以及**刻意没合的边界簇**及原因，让用户决定要不要继续压。
