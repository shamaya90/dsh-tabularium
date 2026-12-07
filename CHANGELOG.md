# Changelog

## 2.0.4 — 2026-12-07

- 体积触发加「累计 token」：`autoTidyMinTotalTokens`（默认 1500000，0 = 关）。默认阈值下调：`autoTidyMinMB` 20 → 8、`autoTidyMinTurns` 300 → 150。
- 数据来源：projcache `record.rows.tokenUsage.val.totals`，累计 = `uncachedInputTokens + outputTokens`；`contextBreakdown.val.systems.length` 当压缩次数近似值（只展示）。读不到按 0，不抛错。
- 判定：
  ```
  volumeHit = byVolume && (日志 ≥ 8 MB || 轮数 ≥ 150
                          || (minTotalTokens > 0 && 累计 token ≥ 1500000))
  ```
- `mem_auto_tidy_status` 每会话多 `totalTokens / compactCount`，`volumeWhy` 写「累计 2.1M token ≥ 1.5M」；面板加「累计 token ≥（万）」输入框，MB / 轮数默认值同步改小。
- 当前会话 `session-90a15b8b…`：日志 5,145,256 B（≈4.9 MiB）、轮数 139、累计 2,104,863 token → **按 token 判据触发，reason=volume**。
- 测试 296 项；scenarios 第 12 组「累计 token 触发」。

## 2.0.3 — 2026-12-07

- 自动整理加「按体积触发」：`autoTidyByVolume`（默认开）、`autoTidyMinMB`（默认 20）、`autoTidyMinTurns`（默认 300）。
- 判定 (v2.0.3)：
  ```
  volumeHit = 日志 ≥ 20 MB 或 轮数 ≥ 300
  contextHit = pressureTokens / contextWindow ≥ 85%
  (contextHit || volumeHit) && !taskActive && !cooldown → 触发
  只有体积顶上来的 → reason=volume
  ```
- `mem_auto_tidy_status` 每会话多 `logBytes / turns / volumeTrigger / volumeWhy`，文字里写「按体积触发（日志 24.0 MB ≥ 20 MB）」；冷却仍共用。
- 面板「自动整理」阈值下加开关 + 两个输入框（MB / 轮数），保存进整理设置。
- 测试 289 项；scenarios 第 11 组「体积触发」。

## 2.0.2 — 2026-12-07

- 面板配色改走 DSH 主题变量（`--dsw-alias-*`）：文本 / 次要说明 / 更淡提示 / 边框 / 危险 / 成功 / hover 底全走 `C` 调色板，带原色回退。
- 所有 `fontWeight: 600/700` 标题显式加 `color: C.text`；带「· v0.x」的小标题用 `C.dim`；`inherit` 全部换掉。
- 调色板之外不再有 `#hex` / `rgba()` 字面量（静态测试守住），浅色/深色主题一致。
- 测试 281 项。

## 2.0.1 — 2026-12-07

- 新增 `POST /api/tabularium/conflicts/resolve`（body `{oldId,newId,action}`）：`supersede` 走 mem_supersede 同一条写入路径（锁/原子写/备份/history），`keep-both` 只追加 `.work/conflict-dismissed.jsonl`，`forget-old` 走 mem_forget。校验 action 白名单 + 两个 id 存在且都是 active；返回 `{ok,note,category}`，非法请求 400。
- `/conflicts` 和 `mem_conflicts` 默认跳过「都保留」过的对。
- 面板条目页冲突条目加三个按钮（用新的覆盖旧的 / 都保留 / 忘掉旧的），内联二次确认写清后果；矛盾类提示「建议先自己看一眼」；成功刷新统计与列表。
- 测试 277 项；scenarios 第 10 组「面板处理冲突」。

## 2.0.0 — 2026-12-07

- 可选本地向量检索（默认关，旁路）：`lib/retrieve/vector.js`，默认 256 维 bigram/词 FNV-1a hashing 向量（L2 归一化）。**这是词面相似，不是语义嵌入**。
- 外部嵌入：`TABU_EMBED_CMD` 或设置 `vectorEmbedCmd`，stdin 收文本、stdout 回 256 个数字的 JSON 数组；失败自动退回 hashing，并记 `fallbacks`。
- 索引缓存 `<记忆根>/.work/vectors.json`（version/dim/source/embedCmd/mtime/items）；`记忆.jsonl` mtime 或命令变了就重建。
- 融合：开时卡片分 = (1-w)·一致性分 + w·余弦（w 默认 0.25，范围 0–0.5）；关时检索路径与 1.3 一致（单测有快照断言，且关着不建缓存）。
- `mem_search` 加可选 `vector`；返回 `vectorUsed`。面板条目页加「向量检索（本地，默认关）」勾选。
- `scripts/eval-recall.mjs --vector`：同一 15 条评测集跑两遍。
  - 基线：Recall@5 1 ｜ MRR 0.956 ｜ 过时 0 ｜ 无关注入 0.12 ｜ 平均 16.6 字
  - 向量：Recall@5 1 ｜ MRR 0.956 ｜ 过时 0 ｜ 无关注入 0.12 ｜ 平均 16.6 字
  - 对比：ΔRecall 0 ｜ ΔMRR 0 ｜ Δ无关注入 0。**没有达到 audit 里「MRR +15%」的预期**；hashing 只抓词面重合，同义/语义召回要靠外部命令，如实写明。
- 测试 272 项；scenarios 第 9 组「向量旁路」。

## 1.3.0 — 2026-12-07

- 新增 `lib/govern/conflict.js`：active 卡片两两比 bigram 相似度（Dice，阈值 0.45），n>200 用倒排取候选、上限 500 对；排除同 id、不同 tier 且无共同实体、纯时间戳差异。
- 四分类（只给建议，不改数据）：`fact_update` / `preference_change` / `project_progress`（不算冲突，建议追加）/ `contradiction`（needs_human）。
- `mem_add` 返回 `conflicts`（最多 3 条，不阻断写入）；新增第 17 个只读工具 `mem_conflicts`；`mem_stats` 加冲突计数（按类别）。
- 面板「条目」页顶部加冲突提示，点开走 `/conflicts` 分组清单。
- 单测 5 条 + 面板 1 条；scenarios 第 8 组「冲突识别」。

## 1.2.0 — 2026-12-07

- 中文检索：`lib/retrieve/tokenize.js`（中文 bigram、英文/数字整词）+ `synonyms.json`（35 组），`matchScore` 给 0–1 分（0.85 命中比例 + 0.15 完整短语，同义词命中按 0.7）。
- 卡片排序换成 hybrid：0.55 匹配 + 0.20 时间新近（30 天半衰期）+ 0.15 可信度 + 0.10 清晰度；文档命中不重排、仍在卡片之后；hits 加 `score`。
- 分层 `tier`：long（偏好/知识）/ short（事件/进度）/ project（计划/目标），按 kind 推，`mem_add` 可覆盖；`mem_list` 与面板条目行显示；注入导航加一句 tier 提示。
- 修改历史：新增写 `updated_at`，verify / supersede / forget / restore 追加 `history`（不覆盖）；旧记录没有 history 当空数组。
- 新增 `scripts/eval-recall.mjs`：15 条评测集，Recall@5 / MRR / 过时误召回 / 无关注入率 / 字符成本。
- scenarios 第 7 组「检索质量」。

## 1.1.1 — 2026-12-07

- 新设置 `autoQuarantineArchived`（默认 false）：`mem_archive_session` 归档成功后，若开着就紧接着对这一个会话执行完整 apply（锁 → journal → move → verify → refs → commit），不抄近路。
- 三道硬闸：在保留集合 → 跳过并写「在保留集合，未移动」；在 protectSessionIds / 当前执行会话 → 跳过；有未完成 journal → 拒绝并提示先 `mem_archive_recover`。
- `mem_archive_session` 返回值加 `autoQuarantined` / `quarantineDir`；跳过时 note 写原因。面板归档路径（`/archive/session`）同样生效。
- 面板「整理 → 危险区」加勾选与红字后果说明；设置读写带上这个键。

## 1.1.0 — 2026-12-07

- 新增 `lib/core/lock.js`：token + 心跳 + 持有者校验 + 接管审计（`lock-audit.jsonl`），不靠"超时删锁"。
- 新增 `lib/archive/journal.js`：apply 每一步先 pending 再 done，记 source/target/sha256/大小；`recoverJournal` 按状态机重做 / 标 done / 删残留源 / 哈希不一致转 manual。
- 新增工具 `mem_archive_recover`（预演 / `confirm:"恢复"`）；apply 发现有未完成 journal 会拒绝，先恢复再跑。
- `writeGate` 接入同一把锁：读 → 改 → 临时文件（uuid）→ fsync → rename，mtime 检查保留为二次校验。
- apply 遇到缺失会话不再整次拒绝：记一条 `session-missing`，其他会话照常处理。
- 新增 `scripts/scenarios.mjs`：五组场景（整理 / 恢复 / 手动删除 / 并发写入 / 崩溃注入），全部在 tmpdir。

## 1.0.6 — 2026-12-07

- 新设置 `autoProtectCurrent`（默认 true）：`mem_archive_apply` 是否把执行它的会话自动加进保护集；关掉后只认显式传的 `protectSessionIds`。
- 面板「整理 → 设置」加勾选与风险说明；返回值带 `autoProtectCurrent`，预演/执行说明写明当前开还是关。

## 1.0.5 — 2026-12-07

- apply 安全补丁：默认拒绝空保留集合（显式 allowEmptyKeep 才放行）；sessionIds 里出现受保护（正在运行）的会话整次拒绝，工具层默认把当前会话加进保护集。
- 卡片 id 从 6 位 hex 扩到 32 位（128 bit），碰撞时返回明确错误，不再静默丢弃；旧 6 位 id 继续可读、按文本去重。
- 跨盘搬移复制后做文件数 + 总字节校验，不一致就删目标、留源；符号链接不再静默跳过。
- busyOf 未知状态按"忙"返回（busy:true, known:false）。
- 改 cordis.patch.yml 前做 YAML 最小校验，失败不动文件。

## 1.0.3 — 2026-12-07

- 仓库整理：`.gitignore`、GitHub Actions（ubuntu/windows × Node 20/22）、删除开发期 asar 提取脚本与 `_compact.js`。
- 测试夹具里的本机路径、真实人名 / 地名全部换成虚构的（`C:\Users\demo\memory`、林舟、杭州）；全仓库不再有个人信息。
- `package.json` 补 `repository` / `homepage` / `bugs` / `publishConfig` / `files`，加 `.github/workflows/test.yml`。
- 新增 `CHANGELOG.md` 和 README 的安装 / 开发 / 数据说明。

## 1.0.2 — 2026-12-07

- 概览「文件在哪」补一句「卸载或重装插件不会动记忆」，`/overview` 带 `pluginDir`，面板标出插件代码目录。

## 1.0.1 — 2026-12-07

- 概览新增「文件在哪」：`GET /api/tabularium/overview` 只读 stat 记忆根、五份文档、四个目录和整理设置，面板逐条列出路径 / 大小 / 是否已建，点路径复制。

## 1.0.0 — 2026-12-07

- 默认路径全部推导（`~/.dsh/tabularium`、`TABULARIUM_ROOT` 可覆盖），去掉所有本机硬编码路径；空环境下第一次打开就能用。
- 首次写入自动建 `原文/ 摘要/ .work/`；`整理设置.json` 不存在按默认值跑。
- 保留会话允许为空：plan 空 = 全不保留，apply 空 = 跳过引用改写。
- 包元数据补齐，加 MIT LICENSE。

## 0.12.1 — 2026-12-07

- 面板页签从四个收成三个（概览 / 条目 / 整理）：条目页合并搜索，空查询走 `/entries`、有输入走 `/search`，命中带出处可展开复制。

## 0.12.0 — 2026-12-07

- 推理等级并进模型那一行；`/models` 每条带 `efforts` / `defaultEffort`，面板两个下拉联动。

## 0.11.0 — 2026-12-07

- 自动整理可选模型（`autoTidyProvider` / `autoTidyModel`），新增 `GET /models` 按优先级探测并写明 source。

## 0.10.0 — 2026-12-07

- 保留会话改成多选数组 `keepSessionIds`，plan / apply 支持多个保留；面板可展开勾选。

## 0.9.5 — 2026-12-07

- 会话里还有大任务在跑（plan active 或 todos 未完成）时不自动整理，等本人确认。

## 0.9.4 — 2026-12-07

- 忙闲 / 已有整理在跑交给新会话里的模型判断，插件只判阈值和冷却。

## 0.9.3 — 2026-12-07

- 整理范围口径改成「只保留整理会话自己」，旧会话也归档；`mem_archive_apply` 支持显式覆盖 keepSessionId。

## 0.9.2 — 2026-12-07

- 加 `tidyAllOthers` 范围开关：打开后除整理会话外的所有会话都进归档清单。

## 0.9.1 — 2026-12-07

- 自动整理判定改成「现在能不能整理」：阈值 / 冷却 / 读不到上下文，各有明确原因。

## 0.9 — 2026-12-07

- 触发自动整理时用 `ctx.agents.create` 新开一个会话跑整理，旧会话不再收到提示；失败回退旧行为。

## 0.8 — 2026-12-07

- 每 60 秒巡检测量根会话上下文占用，到阈值排一条整理提示词（冷却可配）。

## 0.7 — 2026-12-06

- 隔离区管理：`mem_quarantine_list` / `mem_quarantine_restore`，能看批次、能还原，只清空目录不删日志。

## 0.6 — 2026-12-06

- 删除与引用清理：`mem_archive_apply` 把会话目录和 projcache 移进 `_quarantine`，改 workspace / schedule / 插件配置里的旧引用，confirm 必须手打「删除」。

## 0.5 — 2026-12-06

- 面板新增「整理」页：扫描清单、归档成文件、设置存 `整理设置.json`。

## 0.4 — 2026-12-06

- 整理准备层：`mem_archive_plan` 列出会话清单，`mem_archive_session` 落 `原文/ 摘要/ .work/`，不删原会话。

## 0.2 — 2026-12-06

- 写入治理：add / verify / supersede / forget / restore，带 mtime 并发保护、写前备份、原子写和回读校验。

## 0.1 — 2026-12-06

- 只读：`mem_list` / `mem_search` / `mem_stats`、每轮 ≤300 字记忆导航、只读面板。

## 1.0.4

- 修：`mem_search` 默认不再返回 `forgotten` / `superseded` 的卡片（之前会把已遗忘、已被覆盖的旧事实搜出来）。新增 `includeClosed` 参数，面板加「含旧记忆」勾选。
