# dsh-tabularium · 档房

DeepSeek Harness 的本地长期记忆插件：记忆就是一堆能直接打开的文件（Markdown + JSONL），带检索、写入治理、每轮记忆导航、会话归档 / 隔离区，以及上下文到阈值自动排整理。默认放在 `~/.dsh/tabularium`，可用 `TABULARIUM_ROOT` 换。

**English** — dsh-tabularium is a local-first long-term memory plugin for DeepSeek Harness. Everything lives as plain files (Markdown + JSONL) in a directory you pick, so you can read, grep, back up, or move it without the agent. It ships retrieval, write governance, per-turn memory navigation, session archiving with quarantine, and automatic tidy-up when the context fills up.

## 安装

1. **插件市场**：DSH 设置 → 插件，搜 `dsh-tabularium` 装上，重启。
2. **手动**：
   ```bash
   pnpm add file:/path/to/dsh-tabularium
   ```
   或把包目录放进 profile 的 `node_modules/`，并在 `cordis.patch.yml` 里加 `dsh-tabularium`。

## 装完即用

1. **打开「设置 → 记忆」**：不用先配任何东西；面板里会显示实际的记忆根，目录不存在也不影响打开。
2. **首次扫描**：点「整理」页的「扫描会话」，第一次会在记忆根下自动建 `原文/`、`摘要/`、`.work/` 并落一份清单；之后按清单归档 / 删除。
3. **保存设置**（可选）：`整理设置.json` 不存在时按默认值跑，第一次点保存才落盘。

## 数据在哪 / 卸载不删

记忆根（默认 `~/.dsh/tabularium`）里是：`记忆库/记忆.jsonl`（记忆卡片）、`关系.md`、`记忆索引.md`、`01-重要信息.md`、`02-文件与路径地图.md`，加上 `日记/`、`摘要/`、`原文/`、`.work/` 和 `整理设置.json`。

插件目录里只有代码；**卸载或重装插件不会动这些文件**，重装后指回同一个目录（或保持默认）就能接着用。面板「概览 → 文件在哪」会把实际路径逐条列出来（含大小、是否已建），点路径就能复制。

## 默认路径与环境变量

| 东西 | 默认值 | 覆盖方式 |
|---|---|---|
| 记忆根 | `~/.dsh/tabularium` | 环境变量 `TABULARIUM_ROOT`，或 `cordis.patch.yml` 里的 `root` |
| 会话日志根 | `~/.dsh/sessions` | 面板「会话日志根」，或配置里的 `sessionsRoot` |
| projcache 根 | `~/.dsh/storages/session_projcache/sessions` | 面板 / 配置里的 `projcacheRoot` |
| 自动整理日志 | `<记忆根>/auto-tidy.log` | 配置里的 `autoTidyLog`（默认跟着记忆根走） |
| 整理设置 | `<记忆根>/整理设置.json` | 第一次保存时才创建 |

`~` 是当前用户的家目录（Windows 下取 `%USERPROFILE%`）。`原文/`、`摘要/`、`.work/` 都在第一次需要写入时自动创建。

历史版本逐条写在 [CHANGELOG.md](CHANGELOG.md)。

## 开发

```bash
git clone https://github.com/<org>/dsh-tabularium.git
cd dsh-tabularium
node --test                 # 296 项；全在 %TEMP% 的假 home 里跑，不碰真实记忆
node scripts/scenarios.mjs  # 十二组真实场景（tmpdir）
node scripts/eval-recall.mjs --vector  # 15 条评测，基线 vs 向量（tmpdir）
node test/client.smoke.mjs  # 客户端模块冒烟
```

- 运行时只依赖 Node ≥ 22.15（zlib 的 zstd 从这版才有），没有构建步骤；`lib/` 是 ESM，`client.js` 由宿主注入。
- 本地调试用 `pnpm add file:<仓库路径>` 装进 profile，改完重启 DSH 生效。
- `cordis.patch.yml` 的 `dsh.bundle.patch` 是相对路径（`./cordis.patch.yml`），npm 安装和 `file:` 安装都成立。
- `scripts/probe-*.mjs` 是本机调试用的小工具（读已装的 DSH 或 projcache），不参与测试、也不发布。

## v2.0.4 体积触发改看累计 token（2026-12-07）

- 设置新增 `autoTidyMinTotalTokens`（默认 **1500000**，0 = 关）；`autoTidyMinMB` 默认 20 → **8**，`autoTidyMinTurns` 300 → **150**。
- 累计 token 读 projcache 的 `tokenUsage.totals`：`uncachedInputTokens + outputTokens`（压缩不会把它清零）；`contextBreakdown.val.systems.length` 当压缩次数近似值，只展示。读不到按 0。
- 判定：日志 ≥ 8 MB **或** 轮数 ≥ 150 **或** 累计 token ≥ 150 万（开关/阈值都可改；token 阈值填 0 就不参与）。
- 状态多 `totalTokens / compactCount`，`volumeWhy` 会写「累计 2.1M token ≥ 1.5M」；面板加「累计 token ≥（万）」输入框。
- 当前会话（139 轮、日志约 4.9 MiB、累计 2.1M token）按新判据会触发。

## v2.0.3 自动整理按体积触发（2026-12-07）

- 病根：占比用 `pressureTokens`，压缩完掉回 20%，大日志会话永远到不了 85%。
- 设置（`整理设置.json`）：`autoTidyByVolume`（默认 `true`）、`autoTidyMinMB`（默认 `20`）、`autoTidyMinTurns`（默认 `300`）。
- 两条任一满足就触发：占比 ≥ `autoTidyPercent`；或日志 ≥ `autoTidyMinMB` MB；或轮数 ≥ `autoTidyMinTurns`。体积开关关掉就不参与。冷却仍然共用。
- 状态里每会话多 `logBytes / turns / volumeTrigger / volumeWhy`，`reason=volume`；文字写「按体积触发（日志 24.0 MB ≥ 20 MB）」。
- 面板「自动整理」阈值下加开关和两个输入框。

## v2.0.2 面板配色跟随主题（2026-12-07）

- 面板配色全部走 DSH 的设计变量（`--dsw-alias-label-*` / `border-*` / `state-error-*` / `state-success-*`），浅色和深色主题下与宿主 UI 一致；调色板之外不再有写死的颜色（静态测试守住）。
- 标题显式用主文本色；次要说明 / 更淡提示用二级 / 三级文本色；错误 / 成功 / 危险边框走状态色。

## v2.0.1 面板里直接处理冲突（2026-12-07）

- 接口 `POST /api/tabularium/conflicts/resolve`，body `{oldId, newId, action}`：
  - `supersede`：和 `mem_supersede` 同一条写入路径（锁 + 原子写 + 备份 + history），旧卡标 superseded。
  - `keep-both`：不动数据，只追加 `.work/conflict-dismissed.jsonl`；`/conflicts` 和 `mem_conflicts` 以后默认跳过这一对。
  - `forget-old`：和 `mem_forget` 同一条路径（旧卡 forgotten，可 restore）。
- 校验 action 白名单、两个 id 都存在且都是 active；返回 `{ok, note, category}`，非法请求 400，写失败原样返回 note。
- 面板条目页的冲突条目加三个按钮：**用新的覆盖旧的** / **都保留** / **忘掉旧的**，点一下先出内联确认（写清后果），矛盾类额外提示「建议先自己看一眼」；成功后刷新统计与冲突列表。

## v2.0.0 向量检索（可选，默认关）（2026-12-07）

- **默认关，旁路**：关着时检索路径与 v1.3 完全一致（单测有快照断言，且不会创建 `.work/vectors.json`）。开：设置 `vectorSearch: true`，或 `mem_search` 传 `vector: true`，或面板条目页勾「向量检索（本地，默认关）」。
- **零依赖**：默认嵌入是 256 维 bigram/词 FNV-1a hashing 向量，L2 归一化。**它衡量词面重合，不是语义相似**——同义词仍靠 `synonyms.json`，别指望它理解「电脑」和「机器」。
- **可选外部嵌入**：设置 `vectorEmbedCmd`（或环境变量 `TABU_EMBED_CMD`）填一个本地命令；命令从 stdin 读文本，stdout 回 256 个数字的 JSON 数组，例如：
  ```bash
  export TABU_EMBED_CMD='node /path/to/embed.cjs'
  ```
  调用失败（非 0 退出、超时、JSON 不合法、长度不是 256）会自动退回 hashing，失败次数记在 `.work/vectors.json` 的 `fallbacks` 和 `vectorStatus()` 里。
- **融合**：开时卡片分 = `(1-w) × 原一致性分 + w × 余弦`，`w = vectorWeight`（默认 0.25，范围 0–0.5）。`mem_search` 返回值带 `vectorUsed`。
- **缓存**：`<记忆根>/.work/vectors.json`，字段 `version / dim / source / embedCmd / builtAt / mtime / fallbacks / items`；`记忆.jsonl` mtime 或命令变了就重建。
- **评测**（`node scripts/eval-recall.mjs --vector`，同一 15 条评测集）：
  - 基线：Recall@5 1 ｜ MRR 0.956 ｜ 过时 0 ｜ 无关注入 0.12 ｜ 平均 16.6 字
  - 向量：Recall@5 1 ｜ MRR 0.956 ｜ 过时 0 ｜ 无关注入 0.12 ｜ 平均 16.6 字
  - 对比：ΔRecall 0 ｜ ΔMRR 0 ｜ Δ无关注入 0。**未达到 audit 计划的 MRR +15%**——这版 hashing 是词面向量，评测集里同义/语义改写少，所以没提升；要语义召回得接外部嵌入命令。

## v1.3.0 冲突识别与合并建议（2026-12-07）

- **检测**（`lib/govern/conflict.js`）：active 卡片两两比 tokenize 的 bigram 相似度（Dice，阈值 0.45）；n ≤ 200 全量，超过用 bigram 倒排取候选、上限 500 对。排除同 id、不同 tier 且无共同实体、纯时间戳差异。
- **四分类**（只给建议，不改数据）：
  - `fact_update`：同一实体，数值/日期/版本号/路径不同，且能判断新旧 → 建议 supersede。
  - `preference_change`：两张都是偏好，主题相同、取向相反或取值变了 → 建议 supersede，note 写「偏好变了，不是错」。
  - `project_progress`：进度/计划卡，旧的更早、新的有推进标记或数字变大 → 不算冲突，建议追加一条、旧的不动。
  - `contradiction`：否定词相反，或数值矛盾且判断不了新旧 → `needs_human: true`，不建议自动覆盖。
- **暴露**：`mem_add` 返回 `conflicts`（最多 3 条，不阻断写入）；`mem_conflicts`（第 17 个工具，只读）扫全库分组列出；`mem_stats` 加冲突计数；面板「条目」页顶部提示，点开走 `/conflicts`。
- **测试**：单测 5 条 + 面板 1 条；scenarios 第 8 组。

## v1.2.0 检索质量 + 分层 + 评测（2026-12-07）

- **中文检索**：中文按 bigram 切、英文/数字整词；`synonyms.json` 35 组同义词参与查询扩展（命中按 0.7 权重）。`matchScore` = 0.85 × 命中比例 + 0.15 × 完整短语，0–1。
- **hybrid 排序**（只作用于记忆卡片）：0.55 匹配 + 0.20 时间新近（半衰期 30 天）+ 0.15 可信度（A1/B0.7/C0.4）+ 0.10 清晰度；文档命中保持原顺序、排在卡片之后；hits 多一个 `score`。
- **分层 tier**：long（偏好/知识）、short（事件/进度）、project（计划/目标）；旧记录读取时按 kind 推、不写回；`mem_add` 可显式覆盖；`mem_list` 和面板条目行显示；注入只在「需要细节」那行加一句提示。
- **来源与历史**：新写入记 `updated_at`；verify / supersede / forget / restore 追加 `history`（不覆盖，旧记录缺字段当空数组）。
- **评测**：`node scripts/eval-recall.mjs`，15 条问题，输出表格 + 一行 JSON；阈值 Recall@5 ≥ 0.8、MRR ≥ 0.6、过时误召回 = 0。
- **场景**：scenarios 第 7 组「检索质量」。

## v1.1.1 危险区：整理完自动隔离（2026-12-07）

- 设置 `autoQuarantineArchived`（默认 `false`，存 `整理设置.json`）：`mem_archive_session` 归档成功后，若开着就紧接着对这一个会话执行完整 apply（锁 → journal → move → verify → refs → commit），走 v1.1 流程，不抄近路。
- 三道硬闸：在保留集合 → 跳过并写「在保留集合，未移动」；在 `protectSessionIds` / 当前执行会话 → 跳过；有未完成 journal → 拒绝并提示先 `mem_archive_recover`。
- 返回值加 `autoQuarantined` / `quarantineDir`，跳过时 note 写原因。面板归档（`/archive/session`）同样生效。
- 面板「整理 → 危险区」加勾选：「整理完自动把会话移进隔离区（不再等我说「删」）」，红字写明：归档仍在，但会话会立刻从列表消失；要找回得去隔离区还原。
- 已知边界：面板的 `/archive/session` 没有 exec 上下文，「当前执行会话」这道保护只在工具调用（`mem_archive_session`）时生效。

## v1.1.0 锁 + 事务日志 + 崩溃恢复（2026-12-07）

- **锁**（`lib/core/lock.js`）：token + 心跳续期 + 持有者校验；心跳没超过 `ttlMs` 拿不到锁（错误里带持有者），心跳停了且超过 ttl 才允许接管，接管写 `<锁目录>/lock-audit.jsonl`；`release()` / `heartbeat()` 都校验 token。
- **事务日志**（`lib/archive/journal.js`）：apply 每一步先记 `pending`（带源大小/哈希）、做完记 `done`（带目标哈希）；`recoverJournal` 按状态机重做 / 标 done / 删残留源；哈希对不上或源和目标都缺失就停手标 `manual`，不猜。
- **`mem_archive_recover`**（第 16 个工具）：不带 path 时扫全部未 commit 的 journal；`confirm:"恢复"` 才执行。apply 发现有未完成 journal 会拒绝，先恢复再跑。
- **写入互斥**（`lib/govern/write.js`）：`writeGate` 用同一套锁，临界区内 读 → 改 → 临时文件（uuid）→ fsync → rename；mtime 检查保留，作为绕过锁直接写的二次校验。
- **缺失会话**：apply 不再因为一个会话找不到就整批拒绝，记 `session-missing`，其他会话照常处理。
- **场景验证**：`node scripts/scenarios.mjs`，五组（整理 / 恢复 / 手动删除 / 并发写入 / 崩溃注入），全部在 tmpdir。

## v1.0.6 自动保护开关（2026-12-07）

- 新设置 `autoProtectCurrent`（默认 `true`，存 `整理设置.json`）：开着时 `mem_archive_apply` 会把执行它的会话自动加进保护集；关掉后只认显式传的 `protectSessionIds`。
- 面板「整理 → 设置」多一个勾选：「自动保护正在运行的会话（关掉后可以删自己所在的会话）」，下面一行小字写关掉的风险。
- 返回值带 `autoProtectCurrent`；dryRun / 执行说明里写明当前是开还是关。

## v1.0.5 安全补丁（2026-12-07）

- **apply 结构约束**：默认拒绝空保留集合（显式 `allowEmptyKeep:true` 才放行）；`sessionIds` 里出现受保护（正在运行）的会话整次拒绝；工具层默认把当前会话加进保护集，面板/脚本可显式传 `protectSessionIds`。
- **id 扩宽**：卡片 id 从 6 位十六进制改成 32 位（128 bit），碰撞时返回明确错误；旧数据继续可读，按文本去重。
- **跨盘校验**：复制后比对文件数与总字节，不一致就删目标、留源；目录里有符号链接则拒绝整次搬移。
- **busyOf**：未知状态返回 `busy:true, known:false`，不再默认成空闲。
- **YAML 校验**：改 `cordis.patch.yml` 前做最小缩进/键/引号校验，失败不写文件。

## v1.0.3 仓库整理（2026-12-07）

按「要发到 GitHub、clone 就能跑」收了一遍：加 `.gitignore` 和 CI（ubuntu/windows × Node 20/22），删掉开发期的 asar 提取脚本与 `_compact.js`，测试夹具里的个人信息换成 `C:\fake\...`，补 `repository` / `homepage` / `bugs` / `publishConfig` 和 [CHANGELOG.md](CHANGELOG.md)。

## v1.0.2 卸载不删记忆（2026-12-07）

纯文案，不新增接口：

- `/overview` 多一个 `pluginDir`（插件包自身目录，`lib/ui/api.js` 往上退三层算出来）；
- 「文件在哪」里在路径下面用小字标出「插件代码在 …（只有代码，不是记忆）」；
- 迁移提示下面紧挨一句：「插件目录里只有代码，这些文件都在记忆根里——卸载或重装插件不会动它们；重装后指回同一个目录（或保持默认）就能接着用。」

## v1.0.1 概览「文件在哪」（2026-12-07）

概览页顶部固定一块「文件在哪」，把记忆根里的东西全列出来：

`GET /api/tabularium/overview` → `{ ok, root, files: [{ key, label, path, kind: 'dir'|'file', exists, bytes?, mtime? }] }`。

- 覆盖：记忆根、`记忆库/记忆.jsonl`、`关系.md`、`01-重要信息.md`、`02-文件与路径地图.md`、`记忆索引.md`、`整理设置.json`，以及 `日记/`、`摘要/`、`原文/`、`.work/`；
- 只读 stat：不存在就 `exists:false`，不创建目录、不抛错；
- 面板每行：名称 + 完整路径（等宽、点一下复制）+ 大小（有就显示），不存在标灰「还没建」；
- 下面常驻一句迁移提示：「这些文件就是全部记忆。如果你之前装在别的目录（比如旧版本的默认路径），让 AI 把它们挪到上面这个记忆根里就行——它会先列清单再搬。」
- 概览里原来手写的文件名，改成从同一份 `files` 数据拼（`namesText`），不再写死。

## v1.0.0 打包收口（2026-12-07）

发出去别人能直接用：

- `lib/config.js` 的默认值全部推导：`root = $TABULARIUM_ROOT 或 ~/.dsh/tabularium`，`sessionsRoot = ~/.dsh/sessions`，`projcacheRoot = ~/.dsh/storages/session_projcache/sessions`，`autoTidyLog = <root>/auto-tidy.log`；不再有任何本机绝对路径或用户名。
- 首次运行自举：root 和 `原文/ 摘要/ .work/` 在第一次写入时自动 `mkdir -p`；`整理设置.json` 不存在就按默认值跑（读不报错），第一次保存才落盘。
- 删掉面板接口里写 `tidy-probe.log` 的调试代码。
- 面板帮助文案里的记忆根改成从 `/archive` 读回来的实际值；两个路径 placeholder 改成「默认 ~/.dsh/…」。
- 保留会话允许为空：`plan` 空保留 = 全都不保留；`apply` 空保留时跳过引用改写并在 note 里说明，不再要求「先勾至少一个」。
- `package.json` 补 `description` / `license` / `keywords` / `engines` / `files`；加 MIT LICENSE。

## v0.12.1 面板合并页签（2026-12-07）

页签从四个变成三个：**概览 / 条目 / 整理**。「条目」和「搜索」合成一条流：

- 空查询 → `GET /entries?limit=50[&kind][&confidence]`，列记忆卡片，右边 A/B/C 改可信度；
- 有输入 → `GET /search?q&scope&budget[&kind][&confidence]`；输入即搜（本地文件，不防抖），清空自动回到条目；
- 顶部四个控件：搜索框、类型、可信度、预算（预算只作用于搜索）；
- 命中行带出处（文件 + 行号 / 日期），点出处展开「出处：…」和「复制出处」；
- 截断时一行「预算不够，还有 N 个文件」；
- 空状态还是「没有条目。」；概览和页头里指向旧「搜索」页签的文案都清了。

`/search` 新增可选 `kind` / `confidence`：只筛带这两个字段的命中（记忆卡片）；文档命中没有 kind，筛了就按字面意思丢掉。带筛选时返回 `filtered: true`。

## v0.12.0 推理等级并进模型那一行（2026-12-07）

「整理用的模型」现在是一行两个下拉：模型 + 推理等级。设置键不变（`autoTidyProvider` / `autoTidyModel` / `autoTidyEffort`），保存时三个一起写。

### GET /models 的 efforts

每条模型多了 `efforts: string[]`（能查到就填，查不到空数组），能查到默认等级时还有 `defaultEffort`；顶层多 `effortsSource`，写着 efforts 是从哪来的：

| effortsSource | 来源 |
|---|---|
| `listModels` | `ctx.llm.listModels(provider)` 的条目自带 `reasoningEfforts` / `efforts` / `reasoning.efforts` |
| `resolveModelInfo` | 条目没带，逐条问 `ctx.llm.resolveModelInfo(provider, model)` 的 `reasoning.efforts[].id`（有 40 条 / 2.5 秒上限，查不到就空） |
| `none` | 两处都没有 / 不支持 → 空数组 |

**本机实测**：`listModels` 的条目里**没有** effort 字段（dsh-llm 归一后只有 provider / id / name / description / inputModalities / badge）；efforts 实际只能从 `resolveModelInfo` 的 `reasoning.efforts` 拿——所以真机预期 `effortsSource: "resolveModelInfo"`，前提是 adapter 声明了 reasoning 元数据；没声明就是 `none`。

### 面板

同一行两个下拉：

- 模型：`沿用旧会话` + 探测到的 `provider/model`；
- 等级：选中模型声明的 efforts；没声明就固定 `low / medium / high`；当前值不在列表里也会保留显示。
- 换模型时等级自动切到该模型的 `defaultEffort`，没有就 `low`。
- 探不到模型列表时退化成 provider / model 两个输入框，等级仍是那几档。

### 状态

「整理模型：沿用旧会话 · low」/「整理模型：openai-custom/gpt-6.2-sol · high」。

## v0.11.0 自动整理用哪个模型（2026-12-07）

新键 `autoTidyProvider` / `autoTidyModel`（默认都空 = 沿用旧会话的模型，也就是以前的行为）。
`spawnTidySession`：**两个都非空**才用它们，否则走 `agent.model.current()`（读不到再随机挑一个活着的会话）。

### GET /api/tabularium/models

按优先级探测，返回 `{ ok, source, models: [{provider, model}] }`，`source` 写清走的哪一条：

| 顺序 | 来源 | source |
|---|---|---|
| 1 | `ctx.llm.listProviders()` + `ctx.llm.listModels(provider)` | `llm` |
| 2 | `ctx.modelCatalog.list()` | `modelCatalog.list` |
| 3 | `ctx.modelCatalog.models`（数组或函数） | `modelCatalog.models` |
| 4 | `ctx.models.list()` | `models.list` |
| 5 | 活着会话的 `agent.model.current()` | `agents` |
| — | 都没有 | `none` |

**本机实测**：`ctx.llm` 存在（`dsh-llm` 里 `super(ctx, "llm")`，4 处），`ctx.modelCatalog` / `ctx.models` **没有**（整份 asar 里没有对应的服务注册；`modelCatalog` 只是 session-controller 上的一个 `@Remote` RPC 方法，不是 ctx 服务）。所以正常情况 source 会是 `llm`；模型列表按 provider 逐个枚举，单个 provider 枚举失败只跳过它。

### 面板 / 状态

- 「自动整理」块多一行「整理用的模型」：有列表就是下拉（第一项「沿用旧会话」= 空），列表为空时退化成 provider / model 两个输入框；显示探测来源。
- `mem_auto_tidy_status` 顶层多 `provider` / `model`（空 = 沿用），状态文本多一行「整理模型：沿用旧会话 / <provider>/<model>」。

## v0.10.0 保留会话改成多选（2026-12-07）

「当前会话永远保留」这句话不再成立：现在的做法是**勾选哪些不动**，没勾的都会进归档和删除清单——当前会话也一样。

### 设置

- 新键 `keepSessionIds: string[]`；读旧文件时把 `keepSessionId`（单数）并进数组（数组在前、旧的补后、去重）。
- 写回**只写数组**，旧的单数键不再落盘；为了兼容老调用方，读取结果里仍带一个派生的 `keepSessionId`（数组第一个）。
- `saveSettings` 认数组 / 逗号（中英文）、空白分隔的字符串 / 单值；逐个校验合法 id，去重，非法整次拒绝。

### 面板「整理 → 设置」

原来是「当前会话（保留，永远不算进整理）」单行输入，现在换成可展开的「▸ 保留会话（勾选的不动）· 已选 N 个」：

- 点开拉只读 `GET /api/tabularium/sessions`（不写 .work 清单），每行复选框 + 短 id + 标题 + 分类 + 轮数/大小；
- 下面一行小字：「勾选的会话不会被整理；开了「整理除整理会话外的所有会话」时，没勾的都会进归档和删除清单，包括当前会话。」
- 保存还是走 `POST /archive/settings`。

### 工具 / 接口

- `mem_archive_plan` 和 `mem_archive_apply` 的 `keepSessionId` 都允许**数组**或**逗号分隔字符串**（参数上另外提供 `keepSessionIds` 数组，优先用它）。
- `mem_archive_apply`：`sessionIds` 与**任一**保留 id 重叠就整次拒绝，什么也不动；引用清理指向主保留会话（数组第一个）。
- `mem_auto_tidy_status` 顶层多 `keepSessionIds`（当前设置），排查时能直接看到保留集合。

## v0.9.5 有大任务在跑 → 不自动整理（2026-12-07）

场景：一个大任务正在做，模型刚输出完、这一刻没在算，`agent.status` 看起来是 `idle`。这种不能自动整理——会打断。

### 信号（机械可读，不猜语气）

| 来源 | 判定 |
|---|---|
| `plan` 投影 | `active === true` |
| `todos` 投影 | 任一条 `status` 是 `pending` / `in_progress`（全 `completed` 不算） |

读法照 `contextPressure` 那套兜底：先 `session.projections.faceOf('plan'/'todos')` 取 snapshot，再 `ctx.sessionProjections.snapshot(session, ['plan','todos'])`；两路都读不到就**不拦**，状态里 `taskKnown: false`（`taskSource` 写来源）。

命中 → `canTidyNow` 返回 `{ ok:false, reason:'task-in-progress' }`，状态文本写「有大任务在跑，等你确认」。自动整理不动；要整理只能本人点「自动整理」命令或直接说——手动那条路不经过这个判定，所以不算绕开他。

### 判定表（v0.9.5）

| 顺序 | 条件 | reason |
|---|---|---|
| 1 | ratio 缺失 / 非数 / 负数 | `no-context-window` |
| 2 | ratio < percent/100 | `below-threshold` |
| 3 | 大任务在跑（plan / todos） | `task-in-progress` |
| 4 | now − lastFired < 冷却 | `cooldown` |
| 5 | 都过了 | `ok` |

`agent-busy` / `tidy-running` 从 v0.9.4 起就不在这里了，交给新会话里的模型。

## v0.9.4 忙闲交给模型，插件只判机械条件（2026-12-07）

v0.9.1 的判定里有 `agent-busy` / `tidy-running` 两条——那其实是插件替模型做决定。v0.9.4 把这两条拿掉：
插件只判**机械条件**，要不要动手让新会话里的模型自己看。

### 判定表（只剩机械条件）

> v0.9.5 又加回一条 `task-in-progress`（大任务在跑），见上一节。

| 顺序 | 条件 | reason |
|---|---|---|
| 1 | ratio 缺失 / 非数 / 负数 | `no-context-window` |
| 2 | ratio < percent/100 | `below-threshold` |
| 3 | now − lastFired < 冷却 | `cooldown` |
| 4 | 都过了 | `ok` |

`busy` / `tidyRunning` 不再参与判定，只做展示：每行的 `busy` / `busyKnown`（读不到 status 就标 `busyKnown: false`），顶层的 `runningTidySession`。

### 新会话提示词的第一句

```text
先自己判断现在能不能整理：如果旧会话 <旧> 上还有正在进行的 turn，或者已经有别的整理会话在跑，就先别动，只回一句『先等』；两个都没有，再按下面流程开始。
```

后面才接范围段（v0.9.3）和 `TIDY_PROMPT`。

### 状态文本

忙闲那行标成「仅供参考，不拦触发」：`会话在跑（仅供参考，不拦触发）` / `忙闲未知（仅供参考，不拦触发）`；整理会话那行是 `正在跑（仅供参考，不拦触发）`。

### 代价

「已有整理在跑」不再拦，所以同一轮里两个会话都到阈值，就会各开一个整理会话；第二个进去发现有人在跑，模型只回「先等」。
这是有意的：判断放在模型那边，插件不替它省这一步。

## v0.9.3 整理范围：只保留整理会话自己（2026-12-07）

新键 `tidyAllOthers`（布尔，默认 `false`），面板「自动整理」块里是「整理除整理会话外的所有会话（含当前会话）」。

| 开关 | 保留集合 | 结果 |
|---|---|---|
| 关（默认） | 「整理设置.json」里的 `keepSessionId` | 和 v0.9 **逐字一致**：plan → 归档主线 → 预演 → 等「删」 |
| 开 | **只有新开出来的整理会话自己（`<新>`）** | 旧会话（含当前会话）也要归档、也要进 apply 清单、也要被移进隔离区 |

开的时候整理在新会话里跑，所以旧会话被移走不影响整理本身。删除仍然等人回「删」。

### 怎么做到「只留自己」

`mem_archive_apply` 新增可选参数 `keepSessionId`（v0.9.3）：显式覆盖「整理设置.json」里的值。校验沿用老规则——必须是合法会话 id，且**不能出现在 sessionIds 里**（混进去整次拒绝）。不传就还是从设置文件读。API `POST /archive/apply` 同样认 `keepSessionId`。

所以开的时候提示词让新会话自己这么调：

```text
mem_archive_plan  keepSessionId: <新>
mem_archive_apply keepSessionId: <新>, sessionIds: [...全部其它会话，含 <旧>]
```

### 开 / 关两版提示词的差异

关（默认，一字不改）：

```text
这是自动整理起的独立会话。旧会话 <旧> 仍然是我在用的，请不要把它列进删除；keepSessionId 用你自己 <新>。整理流程照旧：plan → 归档主线 → 写日记/同步档案 → apply 预演 → 等我回「删」。
```

开（只换开头这段，后面还是 `TIDY_PROMPT`）：

```text
这是自动整理起的独立会话。旧会话 <旧> 也在这次的整理范围里：整理在新会话里跑，所以它被移走不影响整理本身。
整理范围：除你自己 <新> 之外的所有会话，包括旧会话 <旧>——plan 的 keepSessionId 用你自己；plan 里列出来的全部走 mem_archive_session 归档；mem_archive_apply 时传 keepSessionId:<新>、sessionIds 包含全部其它会话（含 <旧>）。删除仍然等我回「删」，但回「删」之后旧会话也会被移进隔离区、从会话列表消失。
```

`mem_auto_tidy_status` 顶层多 `tidyAllOthers`，状态文本多一行「整理范围：…」（开着写「除整理会话外全部（含当前会话）」）；面板的开关走同一个 `POST /archive/settings`。手动「自动整理」命令（`GET /prompt`）不受影响，永远是原来那条。

## v0.9.1 判定改成「能不能整理」（2026-12-07）

> v0.9.4 起 `agent-busy` / `tidy-running` 已从判定里拿掉（交给模型），这一节说的是当时的口径。

v0.9 把「到阈值」当成触发条件；v0.9.1 把**判定**和**手段**拆开：判的是现在能不能整理，开新会话只是执行手段，不参与判定。

### 判定表

`canTidyNow({ ratio, percent, now, lastFired, cooldownMin, busy, tidyRunning })` → `{ ok, reason }`

| 顺序 | 条件 | reason |
|---|---|---|
| 1 | ratio 缺失 / 非数 / 负数 | `no-context-window` |
| 2 | ratio < percent/100 | `below-threshold` |
| 3 | busy === true | `agent-busy` |
| 4 | tidyRunning === true | `tidy-running` |
| 5 | now − lastFired < 冷却 | `cooldown` |
| 6 | 都过了 | `ok` |

- **busy** 取 `agent.status === 'running'`（等审批、等回答也算在跑）；读不到 status 就当空闲放行，状态里标 `busyKnown: false`。
- **tidyRunning** 看本进程 spawn 出去的整理会话 id：`agents.get(id)` 还拿得到就算在跑；拿不到的当场从集合里删掉（整理结束自然消失，不额外清理）。还活着但**空闲超过 30 分钟**（`TIDY_IDLE_MS`）当成整理跑完在等人，不再挡——原因见下面的限制 1。
- 只有 `ok` 才往下走：新开会话 → 失败退回 `enqueueTidy`。**执行失败不是判定失败**，不影响阈值/忙闲/冷却的语义。

### 状态 / 面板

- `mem_auto_tidy_status` 每行多 `canTidy` / `busy` / `busyKnown`，顶层多 `runningTidySession`（活着的整理会话，没有就是 `''`）。
- 每行的 `reason` 现在就是**判定原因**；触发成功那行是 `ok`，动作结果在 `note`（`fired-new-session` / `fired-fallback` / `enqueue-failed`）。
- 面板「自动整理」块下面多一块「每个会话现在能不能整理」，一行一句「能不能整理：可以 / 不行（原因）」，带「刷新」。

### 已知限制（v0.9.1）

1. **DSH 不会因为「整理结束」把会话收掉**：查过 `dsh-api-session-controller`，没有 `handle.dispose`；`workspace/session-stop` 只 cancel turn。所以只按「`agents.get` 拿得到」判，第一次整理之后自动整理会永久停摆。折中：真的在跑（`status === 'running'`）一直算；**空闲超过 30 分钟**（`TIDY_IDLE_MS`）不再挡。想回到字面规则，把这个常量改成 `Infinity`。
2. **busy 依赖 `agent.status`**：拿不到 status 的宿主/假 agent 一律当空闲放行，状态里标 `busyKnown: false`（不拦，但看得见）。
3. 被空闲兜底放掉的整理会话如果之后又被叫起来（用户回去回「删」），它 `status` 变回 `running`、活跃时间刷新，会重新算在跑——不是永久踢出。

## v0.9 到阈值时新开一个会话跑整理（2026-12-07）

v0.8 到 85% 是往**当前**那个已经 85% 的会话里再塞一条提示词——它本来就快满了，整理还得在同一个上下文里跑。
v0.9 改成：触发时新开一个独立会话（推理等级默认 low），把整理提示词排到那边；旧会话一条消息都不收。

### 流程

1. 巡检命中阈值 → 读 `autoTidyNewSession` / `autoTidyEffort`；
2. 开（默认）：`ctx.agents.create({...})`
   - `sessionId` = `session-<randomUUID()>`（照 DSH `dsh-api-session-controller` 的写法）；
   - `meta.cwd` = 旧会话 `session.header.cwd`（同一个 workspace，列表里就在旁边）；
   - `agentOptions` = 旧会话 `agent.model.current()` 的 provider/model；读不到就随机挑一个活着的根会话的；
   - `agentOptions.reasoningEffort` = 设置里的等级；`auto` = 不传，交给 adapter 默认；
   - 不传 `setup` / `parentSession`：独立会话，不是子代理，也不继承旧会话的历史；
3. 起来以后往**新会话** followup：前缀讲清楚「旧会话还在用、别删、keepSessionId 用你自己」，后面接 `TIDY_PROMPT`；
4. 旧会话什么都不收；
5. 开不出来（没有 `agents.create` / create 抛错 / followup 失败）→ 写日志 + 退回 v0.8 老路径（排给当前会话）。

### 探针（真机跑出来的形状，不是猜的）

```powershell
node scripts/probe-agents.mjs
```

本机实测（DSH 0.2.2-rc.5，从安装目录的 `app.asar` 里读的）：

```text
[1] async create(options: CreateAgentOptions): Promise<AgentHandle>
[2] sessionId | meta | inheritedEventCount | seed | agentOptions | signal | setup
[3] AgentHandle { agent: Agent; dispose(): Promise<void> }   ← 没有 sessionId 字段
[4] AgentOptions: provider | model | reasoningEffort | maxTokens
[5] reasoningEffort: z.string().min(1)   ← 只校验非空字符串，没有枚举
[6] sessionId = session-<randomUUID()>
[7] workspace 成员按 session header.cwd 索引
```

结论：会话 id 在 `handle.agent.session.id`，排消息在 `handle.agent.followup(UserMessage)`；`reasoningEffort` 的取值白名单得插件自己守。

### 设置（记忆根的 `整理设置.json`）

| 键 | 默认 | 说明 |
|---|---|---|
| `autoTidyNewSession` | `true` | 触发时新开一个会话跑整理；关掉退回 v0.8 老行为 |
| `autoTidyEffort` | `low` | 新会话的推理等级：`off` / `minimal` / `low` / `medium` / `high` / `max` / `auto`；`auto` = 不传；非法值夹回 `low` |

面板「整理 → 自动整理 · v0.9」多了勾选「新开会话跑」和等级下拉，保存走同一个 `POST /archive/settings`。

### 状态

`mem_auto_tidy_status` / `GET /api/tabularium/auto-tidy` 多三个字段：`newSession`（开关）、`effort`（等级）、每个会话的 `spawnedSessionId`（这次触发开的新会话，空 = 没开 / 没开成）。

### 已知限制（v0.9）

1. 等级能不能用取决于模型：DeepSeek adapter 只认 `off/low/high/max`（其它值在请求时抛 `UNSUPPORTED_REASONING_EFFORT`），pi-ai 按模型自己声明的等级；默认 `low` 两边都有。选到不认识的值会在**新会话**里直接报错，插件本身不崩。
2. 新会话是巡检进程里 `agents.create` 开出来的，插件重启/卸载不会自动收掉它（`dispose` 只在 followup 失败时用）；它会照常落盘、出现在会话列表里。
3. 自动整理自己开出来的会话也会进巡检：v0.9.4 起它满了照样触发（插件不拦），新会话里那句「先自己判断」会让模型先回「先等」；同一个旧会话仍受 `autoTidyCooldownMin` 冷却约束。

## v0.8 上下文到阈值自动整理（2026-12-07）

每 60 秒巡一遍**活着的根会话**：上下文占用到阈值，就往那个会话排一条「做一次记忆整理」的提示词。只排提示词，不自动删任何东西。

### 比例怎么算

1. 优先 `pressureTokens / contextWindow`（provider 报的最近一次 prompt 大小）；
2. 缺 `pressureTokens` 就用 `surfaceTokens / contextWindow`；
3. `contextWindow` 缺失 → **跳过这个会话**（不猜、不按 0 算）；
4. 只处理 `agent.session.header.origin !== 'subagent'` 的根会话；子代理不排。

宿主侧的 `contextPressure` 投影有两种读法：

- 会话对象上的 `session.projections.faceOf('contextPressure').getSnapshot()`（或 `.get('contextPressure')`）；
- 没有这个门面时，退回 `ctx.sessionProjections.snapshot(session, ['contextPressure'])` 的 wire 视图，再退回 `ctx.tokenMeter.contextPressure(session)`。

wire 视图通常只有 `{contextWindow, pressureTokens, projectedTokens}`，没有 `surfaceTokens`；这时读 `session_projcache\<sessionId>.json` 里的 `record.rows.contextPressure.val` 兜底。探针：

```powershell
node scripts/probe-pressure.mjs
```

本机实跑到的真实状态（2026-12-07，session-90a15b8b…）：

```json
{ "surfaceTokens": 390448, "contextWindow": 1048576, "pressureTokens": 514765, "sampledSurfaceTokens": 390361 }
```

比例 514765 / 1048576 = **49.09%**，没到 85%，所以这一轮不排。

### 冷却

同一个会话两次触发至少隔 `autoTidyCooldownMin` 分钟（默认 180）。`lastFired` 只记在进程内（一个 Map），**重启后从零算**——这是有意的：重启后先让它重新量一轮，不背历史。

### 为什么只排提示词，不直接删

- 菜单里的「自动整理」仍然只把提示词填进输入框；v0.8 的自动巡检是直接 `followup` 排一条 user 消息（人不用再点发送）；
- 删除仍然要人点：走 `mem_archive_apply` 的预演 → 手打「删除」→ 执行，红线没变；
- 触发时 agent 可能正忙：`followup` 会排在下一轮，**不 cancel 任何 turn**；
- 只复用 `lib/command.js` 的 `TIDY_PROMPT` 和 `enqueueTidy`，排的是完整 `UserMessage`（`role/id/content/source`，少 `role` 会 422）。

### 设置（记忆根的 `整理设置.json`）

| 键 | 默认 | 范围 | 说明 |
|---|---|---|---|
| `autoTidyOn` | `true` | 布尔 | 总开关；关掉一次都不触发 |
| `autoTidyPercent` | `85` | 1–99 | 阈值百分比；**刚好等于也算到** |
| `autoTidyCooldownMin` | `180` | 5–1440 | 同一会话的最小触发间隔（分钟） |

改完保存就生效：巡检每轮重新读 `整理设置.json`，不用重启。面板「整理 → 自动整理」有开关、阈值、冷却和「保存自动整理」。

### 工具 / 接口 / 面板

- **`mem_auto_tidy_status`**（第 15 个，只读）：开关、阈值、冷却、巡检间隔、上次巡检、每个根会话的最新占用比例 / pressure / surface / window / 来源 / 上次触发时间 / 未触发原因。
- `GET /api/tabularium/auto-tidy`：同一份状态。
- 巡检整体和单个会话都各自 `try/catch`；错误写记忆根下的 `auto-tidy.log`（最多 200 行，滚动截断），日志写不进去也不抛。

### 已知限制

1. 冷却只在进程内，重启后 `lastFired` 清零；重启时已经 85% 的会话会重新排一次（仍受开关约束）。
2. 宿主 wire 视图不含 `surfaceTokens`，靠 `session_projcache` 兜底；缓存是检查点，可能比 live 慢几个事件。两边都拿不到 `pressureTokens` / `surfaceTokens` 时跳过，不猜。
3. 只测 `agents.list()` 里活着的根会话；已关闭、只剩日志的会话不参与巡检。

## v0.7 隔离区管理（2026-12-06）

v0.6 把会话移进 `<记忆根>\_quarantine\` 之后就断了——没有回滚入口。v0.7 补上「看得到、搬得回」，仍然不硬删任何日志。

| 你传的 `confirm` | 发生什么 |
|---|---|
| 留空 / 不传 | **预演**：只算不动，列出会搬哪个目录、哪个 projcache、清哪个空目录（`dryRun: true`） |
| `"恢复"`（正好这两个字） | 真搬：`<批次>\<sessionId>\` 整体移回 `sessionsRoot\<sessionId>`，里面的 `<sessionId>.json` 移回 `projcacheRoot\<sessionId>.json` |
| 别的非空字符串 | 整次拒绝，什么都不动（`ok: false`，仍然把会做的事列出来） |

### 还原的红线

- 目标已存在（会话目录或 projcache）→ **拒绝，不覆盖**；两边都不动
- `stamp` / `sessionId` 必须合法，路径必须落在 `_quarantine` / `sessionsRoot` / `projcacheRoot` 之内；越界拒绝
- 只 `rmdir` **确实空**的目录（批次空了连 `_quarantine` 一起）；日志一个字节都不删
- 跨盘（隔离区在记忆根那块盘、会话在 C:）走「复制 → 校验文件数/字节数 → 一致才删源」；校验不过就报错，源不动
- **引用不回滚**：v0.6 已经把 `workspace.json` / `schedule.json` / 插件配置里的旧 id 改成了当时的 `keepSessionId`；v0.7 只搬文件，不猜该改回哪。要改回去用 v0.6 留下的 `.bak-*` 备份手动还原

### 工具 / 接口 / 面板

- **`mem_quarantine_list`**（第 13 个，只读）：扫 `_quarantine` 下的批次，按批次倒序；每批给 `{stamp, dir, sessions: [{id, dir, bytes, files, projcache}]}`。空批次、坏批次名、越界路径跳过，不抛。
- **`mem_quarantine_restore`**（第 14 个）：`stamp` / `sessionId` / `confirm`，可选 `sessionsRoot`、`slug`；返回 `{ok, dryRun, note, actions: [{kind, path, ok, detail}], summary: {movedDirs, movedProjcache, removedDirs, failed, total}}`。
- 接口：`GET /api/tabularium/quarantine`（列批次）、`POST /api/tabularium/quarantine/restore`（body `{stamp, sessionId, confirm, slug?}`）。
- 面板「整理 → 隔离区」：按批次列出会话（id、大小、文件数、是否含 projcache），每个带「还原」；点一次变成「再点一次确认」，第二次才调接口；结果按动作逐行显示在下面。

### 「自动整理」改成只填输入框（同一版）

菜单里的「自动整理」以前是 `POST /api/tabularium/tidy`，直接把提示词排进会话、立刻开跑。现在：

1. 先 `GET /api/tabularium/prompt` 拿提示词（`TIDY_PROMPT`，从 `lib/command.js` 导出）；
2. `insertIntoComposer(text)` 找 `[data-composer-card]`：优先 `[contenteditable="true"]`（focus → 选区移到末尾 → `document.execCommand('insertText', false, text)`），没有就退回 `textarea`（按 selectionStart/End 插入 + 派发 `input` 事件）；
3. 找不到输入框就 `window.alert('没找到输入框')`，返回 `false`；
4. 发送留给人点。`POST /tidy` 保留不动（API 兼容，旧客户端还能用），只是新客户端不再调它。

能测到哪一步：`test/composer.test.mjs` 在 vm 里造最小 DOM（假 `[data-composer-card]` / contenteditable / `execCommand` / textarea），断言字真写进了那个节点、只发 `GET /prompt`、不发 `/tidy`；`node --test` 和 `node test/client.smoke.mjs` 都过。
**接不上真实输入框的部分只能靠宿主实测**：宿主真实 DOM 的选择器（`data-composer-card` 还在不在、输入区是 contenteditable 还是 textarea）、`execCommand` 在 Electron 里是否仍可用、插入后的光标位置与发送按钮状态——假 DOM 测不了，装完插件在真实面板点一次「自动整理」验收。

### 已知限制

1. 还原默认平铺到 `sessionsRoot\<sessionId>`；真实 DSH 的会话在 `sessionsRoot\<工作区 slug>\<sessionId>`，而 v0.6 的隔离区没记 slug，所以不传 `slug` 时 DSH 可能扫不到还原后的会话——知道 slug 就传 `slug`。
2. 引用不回滚（见上），还原后旧会话 id 在 `workspace.json` / 定时任务 / 插件配置里仍是当时的 `keepSessionId`。
3. 跨盘还原是「复制 + 校验 + 删源」，只校验文件数/字节数，不比内容哈希；大目录会慢。

## v0.6 删除与引用清理（2026-12-06）

v0.4 / v0.5 只归档不删；v0.6 把「删除」这一步开放出来，但做成**可回退**的：会话目录进隔离区，引用改到保留会话。

| 你传的 `confirm` | 发生什么 |
|---|---|
| 留空 / 不传 | **预演**：只算不动，逐步列出会移哪些目录、清哪些引用、改哪些文件、备份到哪（返回 `dryRun: true`） |
| `"删除"`（正好这两个字） | 真执行：会话目录 + projcache 进隔离区，引用改到 `keepSessionId` |
| 别的字符串 | 整次拒绝，什么都不动（防止「以为删了其实没删」） |

### 红线（任何情况下都不做）

- 不删 `keepSessionId`；`sessionIds` 里混进它 → **整次拒绝**
- 不删记忆根下的 `关系.md` / `日记/` / `摘要/` / `原文/` / `记忆库/`（不改 `记忆库/记忆.jsonl`）
- 会话目录**不是硬删**，只是移进 `<记忆根>\_quarantine\<YYYYMMDD-HHmmss>\<sessionId>\`
- `profiles\desktop\cordis.patch.yml` 默认不碰；只有 `includePatch: true` 才改，改完**必须重启 DSH**（运行中改它有 HMR 致命恢复风险）
- 所有会话 / projcache 路径必须落在 `sessionsRoot` / `projcacheRoot` 内，越界拒绝
- 写文件一律 UTF-8 无 BOM、同目录临时文件 + rename；改之前先备份

### 隔离区

```
<记忆根>\_quarantine\<YYYYMMDD-HHmmss>\
└─ <sessionId>\
   ├─ session.v4.jsonl.zstd     ← 原会话目录整体搬进来（跨盘就先复制再删源）
   └─ <sessionId>.json          ← 对应 projcache（也搬进来，不直接抹）
```

想恢复：v0.7 起用 `mem_quarantine_restore`（面板「整理 → 隔离区」也有「还原」按钮）把 `<sessionId>\` 搬回 `sessionsRoot\`、`<sessionId>.json` 搬回 `projcacheRoot\`；引用仍要按备份手动还原。

### 引用清理

| 文件 | 改什么 | 备份 |
|---|---|---|
| `storages/workspace.json` | 从 `sessionIds` / `archivedSessionIds` / `pinnedSessionIds` 过滤掉已删 id | `.bak-delete-<ts>` |
| `storages/schedule.json` | 任务的 `target.sessionId` 与 `involvedSessionIds` 里旧 id → `keepSessionId`（去重） | `.bak-<ts>` |
| `bili-duty/config.json`、`feiyu-mood/config.json`、`speak-up-config.json`、`tts-bridge.json`、`tts-bridge-diag.json` | 字面替换旧 id → `keepSessionId` | `.bak-<ts>` |
| `profiles/desktop/cordis.patch.yml` | 只在 `includePatch: true` 时替换；`summary.needRestart = true` | `.bak-<ts>` |

ts 是 `YYYYMMDD-HHmmss`（本地时区），和隔离区目录同一枚。

### 工具 / 接口 / 面板

- 工具 **`mem_archive_apply`**（第 12 个）：`sessionIds` / `confirm`（必须正好是「删除」）/ `includePatch` / `sessionsRoot`；
  `keepSessionId` 从记忆根的 `整理设置.json` 读。每个动作返回 `{kind, path, ok, detail}`，`summary` 给移动数、引用数、备份清单、是否要重启。
- 接口：`POST /api/tabularium/archive/apply`，body `{ sessionIds, confirm, includePatch }`。
- 面板「整理 → 危险区」：清单行勾选（「保留」不给勾；归档成功的行自动勾上）→ 手打「删除」两个字 → 点「预演」出清单 → 再点「执行」；结果按每个动作一行显示。

## v0.4 整理准备层（2026-12-06）

### 工具表

| 工具 | 读写 | 作用 |
|---|---|---|
| `mem_archive_plan` | 只读（只写 `.work\plan-*.json`） | 扫 `sessionsRoot`，逐条给 id / 标题 / 轮数 / 大小 / 分类，落一份清单 |
| `mem_archive_session` | 写（**必须 `confirm: true`**） | 解压会话日志 → 原文 jsonl + md + digest + manifest；不删原会话 |
| `mem_read` | 只读 | 按文件或 `session:<id后6位>` 读 `摘要\`、`原文\*.md`、`日记\`，带 offset / limit / budget |
| `mem_search` | 只读 | 新增 `scope: "summary"`；默认 `all` 也扫摘要（排在四个文档之后） |

### 参数

**`mem_archive_plan`**

| 参数 | 必填 | 默认 | 说明 |
|---|---|---|---|
| `keepSessionId` | 是 | — | 当前会话 id，**永远不列入删除** |
| `sessionsRoot` | 否 | 配置里的 `sessionsRoot` | 会话日志根 |

**`mem_archive_session`**

| 参数 | 必填 | 默认 | 说明 |
|---|---|---|---|
| `sessionId` | 是 | — | 会话目录名，如 `session-90a15b8b-...` |
| `confirm` | 是 | — | 必须显式传 `true`，否则只返回拒绝原因 |
| `sessionsRoot` | 否 | 配置里的 `sessionsRoot` | 会话日志根 |

**`mem_read`**

| 参数 | 必填 | 默认 | 说明 |
|---|---|---|---|
| `file` | 是 | — | `摘要/…`、`原文/….md`、`日记/…`，或 `session:<id后6位>` |
| `offset` | 否 | 1 | 起始行（1 起） |
| `limit` | 否 | 不设 | 最多几行 |
| `budget` | 否 | `searchBudget`（4000） | 字数上限；超了返回 `truncated` 和 `nextOffset` |

**`mem_search`**：`scope` 增加 `summary`（只扫 `摘要/*.md`）；`all` 的顺序是 记忆卡片 → 四个文档 → 摘要 → 日记。

### 产物

| 文件 | 内容 |
|---|---|
| `原文\<YYYY-MM-DD>_<标题40字>_<id后6位>.jsonl` | 逐帧解压后的**无损**事件流（字节与日志解压结果一致） |
| `原文\<同名>.md` | 可读转写：用户/助手正文全文；工具输出每条截 **800 字**并标「原文 N 字符」 |
| `.work\<同名>.digest.md` | 写摘要用的压缩素材，按事件数分配每条上限，**≤ 200 KB** |
| `.work\manifest-<YYYYMMDD>.json` | 当天归档账本；按 `sessionId` 幂等合并，重复归档不重复记账 |

清单文件是 `.work\plan-<YYYYMMDD-HHmm>.json`，里面固定写着 `note: "这一版只给清单，不删任何东西。"`。

### 分类依据

| 分类 | 判据 |
|---|---|
| 保留 | `id === keepSessionId` |
| 空会话 | 日志 < 1 KB 且 ≤ 1 条**对话事件**（user / assistant / tool / turn；DSH v4 的空日志也会带 session / 权限 / 沙箱几条启动事件，不算） |
| 子代理 | `projcache.identity.parentSession`／日志 header 的 `parentSession`／`origin=subagent`／`delegationDepth>0`／目录里的 `parent*` 线索／标题像子代理提示词 |
| 主线 | 其余；排序依次为 保留 → 主线/子代理（轮数、大小降序）→ 空会话 |

### 技术点（踩过的坑）

1. **zstd 多帧**：`zlib.zstdDecompressSync` 只解第一帧。`lib/archive/zstd.js` 自己走 FHD（FCS / Single_Segment / Checksum / DictID）→ 逐 block（3 字节 header，RLE 占 1 字节）→ 4 字节 checksum，按帧切片再解压。真实日志 381 帧，逐帧拼回 1.8 MB。
2. **超长路径**：所有会话目录读写走 `\\?\` 前缀（`lib/archive/longpath.js`）。
3. **工具 schema**：`output.schema` 只支持子集，`additionalProperties` 必须是布尔值，否则 `JsonSchemaError` 且工具**静默不注册**。
4. **写文件**：UTF-8 无 BOM；同目录临时文件 + rename；jsonl / md / digest 都按帧/行流式写，不拼大字符串。

### 这一版不做什么

- 不删任何会话目录，不动 `session_projcache`、`workspace.json`、`schedule.json`、插件配置
- 不写摘要（`摘要\` 只读），不更新 `00-索引.md` / `01-重要信息.md`
- 不改 `记忆库\记忆.jsonl`（写操作仍是 v0.2 的五个工具）

### 已知限制

1. `mem_archive_plan` 只读日志第一帧和 projcache，不统计大日志的事件总数（JSON 里 `events: -1` 表示未统计；空会话的小日志才会真数）
2. `mem_archive_session` 遇到同名产物直接覆盖（按 `sessionId` 幂等）；要保留历史版本得先改文件名
3. 摘要检索是逐文件字面匹配，`摘要\` 很大时会慢；`mem_read` 只读 `.md`，不读 jsonl

## 装法

```powershell
dsh plugin --profile desktop add dsh-tabularium
# 或者从本地目录装：dsh plugin --profile desktop add file:<包目录>
```

装完重启 DSH。卸载不影响任何记忆文件。

## 配置（`cordis.patch.yml` 的 config，都有默认值）

| 键 | 默认 | 说明 |
|---|---|---|
| `root` | `~/.dsh/tabularium`（或 `$TABULARIUM_ROOT`） | 记忆根目录 |
| `injectBudget` | `300` | 每轮注入的硬上限（字） |
| `searchBudget` | `4000` | `mem_search` / `mem_read` 默认字数上限 |
| `listLimit` | `40` | `mem_list` 默认条数 |
| `context` | `true` | 是否注入导航 |
| `order` | `9240` | 注入在上下文里的位置 |
| `sessionsRoot` | `~/.dsh/sessions` | 会话日志根 |
| `projcacheRoot` | `~/.dsh/storages/session_projcache/sessions` | projcache（只读标题/轮数/parentSession） |
| `digestBudget` | `204800` | digest 字节上限（20 KB–2 MB） |
| `autoTidyLog` | `<记忆根>/auto-tidy.log` | v0.8 巡检日志；最多 200 行，滚动截断（v0.9 的新会话失败也记这里） |

## 检索范围

- `记忆索引.md`、`关系.md`、`01-重要信息.md`、`02-文件与路径地图.md`（按行命中，带行号）
- `摘要/*.md`（v0.4 加，按行命中，带文件 + 行号）
- `日记/<YYYY-MM>/<YYYY-MM-DD>.md`（日期正好命中那天）
- `记忆库/记忆.jsonl`（按 `text` 和 `tags` 命中，坏行跳过并计数）
- `原文/*.jsonl` **不进搜索**；要看用 `mem_read`（读同名 `.md`）

## 验收（自己跑）

```powershell
node --test                        # 296 项全过：v0.8 的 7 个纯判定 + 4 个设置键 + 5 个读占用 + 6 个巡检 + 1 个状态工具 + 1 个日志滚动 + 3 个接口用例，v0.9 的 14 个新开会话用例，v0.9.1/0.9.4 的 16 个判定/忙闲/整理占用用例（忙闲只展示、不拦触发），v0.9.2/0.9.3 的 9 个范围/提示词用例 + 5 个 apply keep 覆盖用例，v0.9.5 的 14 个大任务信号用例，v0.10.0 的 13 个多保留会话用例 + 2 个接口用例 + 1 个面板展开冒烟，v0.11.0/0.12.0 的 18 个模型选择/探测/efforts 用例，v1.0.0 的 5 个空环境首次安装用例 + v1.0.1 的 /overview 与面板用例 + v1.0.5 的 10 个安全用例（空 keep 拒绝、受保护会话、id 扩宽与碰撞、跨盘校验、YAML 校验）+ v1.0.6 的 5 个自动保护开关用例，加原有的隔离区/归档/删除/写入/检索/注入
node scripts/probe-pressure.mjs    # 只读：从 session_projcache 打一份真实的 contextPressure 快照
node scripts/probe-agents.mjs      # 只读：从本机 DSH（asar / checkout）打出 agents.create 的真实签名与返回形状
node test/selftest-quarantine.mjs  # 假 home：造两批隔离区 → 列表 → 还原一个 → 再列表，打印树和动作
node test/selftest-apply.mjs       # 假 home：dryRun → 执行 → 打印摘要、备份清单与隔离区树
node test/selftest-archive.mjs     # 假根 + 3 个假会话，打印 plan 表与归档产物
node test/client.smoke.mjs         # 客户端面板冒烟（命令 + 设置页渲染）
```

v0.6 / v0.7 的用例全部在 `%TEMP%` 的假 home 里造 sessions / projcache / `workspace.json` / `schedule.json` / 五个配置 / 隔离区的小样本，跑完删干净，**不碰真实目录**。

---

## v0.2-v0.3：写入与治理（2026-12-06）

| 工具 | 作用 | 关键约束 |
|---|---|---|
| `mem_list` / `mem_search` / `mem_stats` | 只读 | `mem_search` 的 `scope` 支持 all / index / relation / info / map / diary / memory / summary |
| `mem_add` | 写一条卡片 | text/kind/confidence 必填；同内容不重复写，返回已有 id |
| `mem_verify` | 升级可信度 | **C→A 必须 `by_user=true`**；写 verified_at |
| `mem_supersede` | 新覆盖旧 | 旧的标 superseded + superseded_by/at，正文保留 |
| `mem_forget` | 标为遗忘 | 只改 status，**不删行** |
| `mem_restore` | 拉回 active | 清晰度回到 0.60；对 active 记录拒绝 |

写入安全：路径限定在记忆根内、mtime 并发保护、写前备份（留最近 10 份）、临时文件 + rename、写后回读校验。**任何一边写的文件，`memory.py` 和插件都能读。**

## v0.1：只读

`mem_list` / `mem_search` / `mem_stats`、每轮 ≤300 字的记忆导航、只读面板。检索从 v0.1 起就只做字面匹配，没有 embedding。
---

## v0.5：面板上的「整理」页（2026-12-06）

整理这件事从工具挪到设置页单独一栏，相关设置也一起搬进去。

| 区块 | 内容 |
|---|---|
| 说明 | v0.5 只做「扫描出清单」和「归档成文件」；删除在 v0.6 才开放 |
| 设置 | 保留会话 id、会话日志根、projcache 根、摘要素材上限；存到记忆根的 `整理设置.json` |
| 清单 | 扫描后逐条列出分类 / 轮数 / 大小 / 依据，每行可单独「归档」 |
| 危险区 | v0.6 起解锁：勾选 → 手打「删除」→ 预演 → 执行（会话进隔离区，引用改到保留会话） |

接口：

| 方法与路径 | 作用 |
|---|---|
| `GET /api/tabularium/archive` | 读设置 |
| `POST /api/tabularium/archive/settings` | 存设置（四个键） |
| `GET /api/tabularium/archive/plan?keepSessionId=` | 扫描并写 `.work\plan-*.json` |
| `POST /api/tabularium/archive/session` | 归档一个会话（`confirm: true`） |

v0.5 的红线：这一页只写 `原文\`、`.work\` 和 `整理设置.json`，不删会话、不动 projcache / workspace.json / schedule.json / 插件配置。
v0.6 起「删除」由危险区显式触发（`confirm: "删除"`），红线和隔离区见上面 v0.6 那一节。

---

## v0.6.2：菜单里的「自动整理」（2026-12-06）

- 客户端贡献项：`name: tidy`，标签「自动整理」，动作 = `POST /api/tabularium/tidy`
- 宿主接口按 `sessionId` 找到活的 agent，`followup` 一条整理提示词；拿不到 agent 就返回 400
- **宿主命令名只允许 `/^[a-z][a-z0-9_-]*$/`**；中文名（试过「整理」）会在 `ctx.commands.register` 抛 TypeError，整条回调失败、菜单里不出现任何东西。中文标签只能走客户端贡献项

## 卸载 / 重装

插件目录里只有代码，记忆全部是记忆根下的普通文件（`关系.md`、`日记/`、`记忆库/记忆.jsonl`……）。

- 卸载插件**不会**删除任何记忆；重装后把记忆根指回原目录（或保持默认 `~/.dsh/tabularium`）就能接着用。
- 反过来也成立：想搬机器，只需要拷走记忆根，插件重新装一份。
