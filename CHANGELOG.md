# Changelog

## 2.6.1 — 2026-12-10

外部审查（GPT 工作区 `DSH-review-20261210-171451`）的 20 处改动，逐条核对后并入。

- **检索**：`kind` / `confidence` 从「搜完再 filter」挪进 `search()` 本体，在预算裁剪前生效；带这两个条件时不再翻文档 / 摘要 / 日记（`cardsOnly`）。
- **向量**：索引构建改成「全部成功才用外部嵌入」——任一张退回 hashing 就整份改用 hashing（原来会混源比较）；`VECTOR_VERSION` 1 → 2；`search()` 只在 `source === 'cmd'` 且查询向量没退回时才走向量融合。
- **注入**：预算不够截断时，尾巴换成一句短提示（`mem_search / mem_list`），不再把最后那句用法提示整个丢光。
- **归档校验**：`verified:true` 现在同时核对 `jsonl` 与 `md` 都在、都非空、字节数与清单记录一致（原来只查 jsonl 存在）。
- **写库**：`readForWrite` 发现文件被删但 stat 还在、或存在坏行时抛出，不再带着坏数据覆盖；写入后的回读校验也认坏行。
- **设置**：`loadSettings` 只在解析结果是普通对象时采用，数组 / 标量当解析失败。
- **配置**：`autoTidyLog` 的默认值判断看原始输入，不看已被填过默认值的对象。
- **面板**：条目列表补上 `all=1`（「显示已关闭」以前不生效）；归档预览与当前勾选绑定，改了勾选旧预览失效；顺手修了一处无 key 的兄弟节点。
- **测试**：`npm test` 改成 `node --test "test/*.test.mjs"`，CI 用 `npm test`；新增/扩充 8 个用例。
- 测试 337 项全过；scenarios 13 组 133 项。

## 2.6.0 — 2026-12-10

认知层拆成独立插件 `dsh-cognition`，本插件回到 **17 个工具**。

- 移走：`lib/cognition/` 整个目录（config / types / l0-reader / store / evidence / claims / relations / conflicts / decisions）和 5 个认知测试文件，落到 `D:\\杂\\dsh-cognition`。
- `lib/index.js`：删掉 10 个 `mem_cog_*` 工具、`session/event` 证据钩子、相关 import 与头部清单里的名字；其余工具与行为一个字节没改。
- 认知层的 `_cog_` 数据目录（`<记忆根>/认知`）不再由本插件创建；新插件的 sidecar 默认 `~/.dsh/cognition`，L0 只读 `~/.dsh/tabularium`。
- 测试回到 342 项（本插件）；认知层 49 项测试搬到新仓库独立跑。scenarios 仍是 13 组 133 项。

## 2.5.4 — 2026-12-10

Phase 4：L4 决策门（只写决策，不注入任何上下文）。

- `lib/cognition/decisions.js`：
  - `RULE_VERSION = 'decision-v1'`；`decide(cfg, {claimIds?, task?, scope?, budgetChars?, now?})` 七条规则**固定优先级、命中即停**：`privacy_blocked` → `status_closed` → `active_conflict`（复用 Phase 3 的 `detectConflicts`）→ `weak_evidence`（inferred 或没有 user_quote）→ `stale`（validTo 早于 now）→ `explicit_and_current` → `unknown_quality`。
  - 排序分（只决定预算先后）：断言类型权重 explicit / human_confirmed 3、extracted 2、inferred 1、其余 1；+ 证据数 × 0.1；+ 最近 30 天 +0.2。score 降序，同分按 claim_id 升序（同一输入顺序确定）。
  - 预算：按上述顺序累加 `text.length`，已判 IGNORE 的不占；一旦超 `budgetChars`（默认 600），这一条和后面的都改成 `IGNORE / over_budget`。
  - 每行带 `decision_id`（`dec_` + `sha256(claimId+decision+ruleVersion+decidedAt)` 前 32）、`claim_id`、`decision`、`reasons[{code, why}]`、`scope`、`rule_version`、`decided_at`、`budget_chars`、`task`（截 120）、`score`。
  - `appendDecisions`（锁 + 追加 `decisions.jsonl` + 回读核验）、`readDecisions`（只读）。
- Phase 2 欠账：`appendClaim` 现在**自己在同一次锁里**写 `created` 事件（工具层不再补第二遍）。
- 两个工具（第 26–27 个）：`mem_cog_decide`（写）、`mem_cog_decisions`（只读）。默认关时都返回 disabled / 空，不建目录。
- 测试 380 项；scenarios 13 组 133 项。

## 2.5.3 — 2026-12-10

Phase 3：关系层（L3）与冲突检测（只读）。

- `lib/cognition/relations.js`：`relationIdOf`（`sha256(from + NUL + type + NUL + to)` 前 32 位 + `rel_`）、`buildRelation`（8 种类型直接 import `RELATION_TYPES`，不另抄；拒绝 `bad_type / self_loop / missing_claim / no_evidence`；`contradicts` / `supersedes` 至少一条证据不是 `model_inference`）、`appendRelation`（锁 + 追加 `relations.jsonl` + 回读核验 + duplicate）、`readRelations`。同 from/type/to 幂等；反向是另一条，允许。
- `lib/cognition/conflicts.js`：`detectConflicts`（**只读，不写库**）三条规则 —— R1 已有 `contradicts` 关系必报；R2 `subject + predicate + scope` 相同、`object` 不同；R3 两条 `preference` 同 subject、取值不同、`validFrom/validTo` 区间**重叠**（缺省当无穷；不重叠不报）。输出按 `rule` 分组，每对带中文 `why` 与 `suggestedType: contradicts`。
- 三个工具（第 23–25 个）：`mem_cog_relations`（只读，from/to/type/limit）、`mem_cog_relation_add`（写）、`mem_cog_conflicts`（只读）。默认关时三者都返回「认知层未启用」，不建目录。
- 测试 371 项；scenarios 13 组 133 项。

## 2.5.2 — 2026-12-10

Phase 2：claim 层（L2）与历史 —— 只追加，不改旧行。

- `lib/cognition/claims.js`：
  - `claimIdOf`：`sha256(text + NUL + 排序后的 evidenceIds)` 前 32 位，`cl_` 前缀；同文本同证据 → 同 id。
  - `buildClaim`（纯函数）：explicit **必须**至少有一条 `user_quote + authorship=user` 证据，否则 `explicit_without_user_quote`；其余拒绝原因 `empty_text / text_too_long / no_evidence / bad_assertion_type / bad_kind / evidence_not_found`；`kind` 默认 `fact`，初始状态一律 `candidate`。
  - `appendClaim`：锁 → 追加 `claims.jsonl` → 回读核验行数 +1 → 同 id 返回 `duplicate`。
  - `appendClaimEvent`：追加 `events.jsonl`（`created / status_changed / evidence_added / retracted / forgotten`）。
  - `setClaimStatus`：状态机写死 —— `candidate→supported|disputed|retracted|forgotten`、`supported→disputed|retracted|superseded|forgotten`、`disputed→supported|retracted|superseded|forgotten`、`retracted→forgotten`、`superseded→forgotten`、`forgotten` 终态；非法转移一行都不写。
  - `readClaims` / `getClaim`：状态按事件折叠，最后一个 `status_changed` 为准；claims.jsonl 的旧行永远保持 `candidate`。
- 三个工具（第 20–22 个）：`mem_cog_claims`（只读，status / kind / limit 过滤）、`mem_cog_claim_add`（buildClaim + appendClaim + `created` 事件；重复建返回 `duplicate`）、`mem_cog_claim_status`（走状态机，只追加事件）。默认关时三者都不建目录。
- 测试 360 项；scenarios 13 组 133 项。

## 2.5.1 — 2026-12-10

Phase 1：证据层（L1）——只抓「他本人说的原话」。

- `lib/cognition/evidence.js`：`evidenceIdOf`（`sha256(sessionId + NUL + seq + NUL + text)` 前 32 位，重放同一条消息得同一个 id）、`buildUserEvidence`（纯函数；判据是 `data.source.kind === 'user'`，不是 `origin`；拒绝原因固定四枚举 `not_user_message / not_user_origin / empty_text / no_source`）、`appendEvidence`（锁目录 = sidecar 目录、purpose `cognition`；同 id 不重复写；追加后回读核验行数 +1；`enabled=false` 直接 `disabled`，不建目录；所有失败都在内部吃掉，返回 `error`）、`readEvidence` / `findEvidence`。
- `lib/index.js`：注册 `session/event` 监听（`ctx.on`）。只有 `user/message` 且 `data.source.kind === 'user'` 才记；`cognition.enabled` 为假只算不写；整个回调 try/catch，任何异常只 `logger.warn`，不影响宿主。
- 新工具 `mem_cog_evidence`（第 19 个，只读）：`{total, shown, items:[{id, kind, authorship, sessionId, seq, capturedAt, preview}]}`，`limit` 默认 20（1–200）；禁用时返回空 +「认知层未启用」，不建目录。
- 测试 350 项；scenarios 13 组 133 项。

## 2.5.0 — 2026-12-10

Phase 0：认知层**只读骨架**，默认关，不写 L0、不建目录、不接注入。

- `lib/cognition/config.js`：`COGNITION_DEFAULTS` / `resolveCognitionConfig(raw)` —— `enabled: false`、`storeDir: <记忆根>/认知`、`captureOrigin: ['user']`、`budgetChars: 600`（clamp 100–4000，非法值退回默认，不抛）。
- `lib/cognition/types.js`：`SCHEMA_VERSION`、`CLAIM_TYPES`(7)、`CLAIM_STATUS`(6)、`RELATION_TYPES`(8：supports / contradicts / refines / supersedes / depends_on / derived_from / condition_of / alternative_to)、`DECISIONS`(4)、`FEEDBACK_KINDS`(7：helpful / harmful / stale / incorrect / conflict / unused / unknown)、`REVIEW_ACTIONS`(2：用户撤回 / 人工审核，不混进反馈信号) + evidence / claim / relation / decision / injection / feedback 六个 typedef；只有常量，没有逻辑。
- `lib/cognition/l0-reader.js`：只读适配器 —— `listRecords`（逐行解析，坏行计数）、`digestL0`（关键文件 + 日记逐个 sha256，再整体 sha256；排序只按相对路径）、`peek`（前 N 条精简视图，text 截 80 字）。整份文件不含任何写盘调用，测试里有源码守卫。
- `lib/cognition/store.js`：`storeDirOf` / `ensureStore`（`enabled=false` 什么都不建；开了只建目录不建文件）/ `listLedgers`（7 个账本的行数，文件不存在算 0）。
- 新工具 `mem_cog_status`（第 18 个，只读，入参空对象）：`enabled` / `storeDir` / `storeExists` / `l0: {records, badLines, hash, files}` / `ledgers` / `note`；默认关时 note 写「认知层未启用」，且调用不会建目录。
- 测试 342 项；scenarios 13 组 133 项。

## 2.4.1 — 2026-12-10

- 注入加两块，默认预算 400 → **520** 字（截断逻辑不变）：
  - `· 他是谁：` —— 读 `关系.md` 的 `## 他是谁`，取前 3 条 `- ` 列表项，去 markdown 记号后每条截 26 字，用「；」连成一行（整行 ≤120 字，超了从第三条开始丢）；没有这一节 / 没有关系.md 就整行不输出，不报错。
  - `· 待复核：` —— 记忆库里清晰度最低的一条 active，清晰度 < 0.5 才给，文本截 40 字，括号里写两位小数的清晰度；没有就整行不输出。清晰度用 `lib/core/schema.js` 的 `effectiveClarity`（和 mem_stats / mem_list 同一套），没有另写公式。
- 新增 `test/v2.4.1-inject-relation.test.mjs` / `test/v2.4.1-inject-pending.test.mjs`；旧断言里 300 / 400 字上限按 520 更新（memory / v1.2 / v2.4-inject-recent / selftest）。
- 测试 330 项；scenarios 13 组 133 项。

## 2.4.0 — 2026-12-10

- 每轮注入的记忆导航从 ≤300 字加到 **≤400 字**，并列出**最近三天日记**（日期 + 首行，续行用全角空格缩进）；只有一篇时输出跟旧版逐字一致，某篇读不到就跳过那一行。
- 归档后**自检**（`verifyArchive`）：原文 jsonl 非空行数与事件数差 > 1、或 md 转写小于 `max(64, events × 8)` 字节 → 抛错；比例不封顶（封顶会放走长会话的截断），消息带会话 id / 事件数 / 实际行数 / 实际阈值，半成品与原会话都不动。自检通过才在当天清单那位会话的 entry 里记 `verified: true`（不过就留 `verified: false`），返回值也带 `verified: true`。
- apply 加**归档前置检查**，按三档判归档件：清单里 `verified: true` → 直接放行；老归档（清单里没这个会话，或 entry 没有 `verified` 字段）→ 降级宽检（jsonl > 1024 字节、md 非空）并在 note 里注明「这条归档没做过自检」；自检没过（`verified: false`）、清单说过了但文件没了、宽检也不满足 → 整次拒绝，提示先重跑 `mem_archive_session`。只有「有轮数、不是子代理 / 空会话」的会话才要归档件；轮数读不到（缺 projcache / 坏 JSON）按"要归档"处理，不默认豁免。
- `mem_stats` 加 `pendingReview`（active 且清晰度 < 0.5，按清晰度升序，最多 20 条），概要里加一句「待复核 N 条（清晰度 < 0.5）」。
- 测试 325 项；scenarios 13 组 133 项。

## 2.3.0 — 2026-12-09

- 自动整理**改派子代理**：新建的整理会话挂到触发它的旧会话下（`meta.parentSession` = 旧会话 id、`origin='subagent'`、`delegationDepth` = 父深度 + 1，跟 DSH 的 childSessionMeta 同形）；旧主会话不再收整理结果消息，只收完成通知。
- 归档计划里子代理单独归类（projcache / header 的 `parentSession`、`origin='subagent'` 都认）；它们不是主线内容，删掉时不按"有内容的会话"要求归档件。

## 2.2.0 — 2026-12-09

- 自动整理新建会话**继承旧会话的 `agentPreset`**（`meta.agentPreset`）：旧会话是 `ptc` 就继续用 `ptc`；读不到就不传，交给宿主按默认走。
- `agentPreset` 的读法有三条路（会话对象字段 / header / 投影），哪条都读不到就当空串，不抛错。

## 2.1.1 — 2026-12-08

- 自动整理的提示词加第 5 步：收尾时对 `~/.dsh/AGENTS.md` 做一次去重（合并重复规则、细节指针化）；禁语、硬规则、删除安全条款不删，改前备份 `AGENTS.md.bak-<YYYYMMDD>`。
- `_整理规则.md` 收尾一节同步这一条，手动的记忆整理也走同一套。
## 2.1.0 — 2026-12-07

自动整理开出来的新会话可以挂到指定工作区（可选；默认不挂，跟以前一样落「未分组」）。

- 新设置 `autoTidyWorkspaceId`（36 位 uuid，空 = 不挂）：存进 `整理设置.json`，面板「整理 → 自动整理」有下拉，手改文件也认。保存时非法值整次拒绝（400），读盘时坏值当空串（不会因为手改坏一个键就读不了整份设置）。
- `spawnTidySession`：设置非空且能在 `ctx.workspaceRegistry.list()` 里找到该 id → `agents.create({ meta: { cwd: entity.path } })`，**create 成功之后**再 `entity.attachSession(sessionId)`。顺序不能反：宿主 attach 时校验会话 header 的 `cwd`（realpath 后）必须等于 `entity.path`。
- attach 失败重试一次（约 100ms，等 header 落盘）；两次都失败只写日志「整理继续」，不 dispose、不回退、不影响这一轮整理。找不到 id / 服务不在 / list() 读不出 / path 不是绝对路径 → 退回沿用旧会话 cwd，日志写清原因。
- 接口：新增 `GET /api/tabularium/workspaces` → `[{id, path, title, sessionCount}]`（宿主没挂 workspaceRegistry 就是 `[]`，不 500）；`POST /archive/settings` 接受并校验新键。`mem_auto_tidy_status` / `GET /auto-tidy` 多 `autoTidyWorkspaceId / workspacePath / workspaceTitle / workspaceKnown`。
- 面板：自动整理区块加「整理会话挂到哪个工作区」下拉，第一项「不挂（未分组）」，其余是 `title — path（N 个会话）`；设置里的 id 不在列表里也会回显并标「列表里没有」。
- 测试 315 项（新增 19：设置校验 / cwd / attach 顺序 / 重试 / 两次失败不中断 / 找不到 / 无服务 / 接口 / 面板）；scenarios 第 13 组「选工作区」。
- 运行时风险（已知，未在本机真机验证）：
  - **attach 时机**：`create` 返回后立刻 `attachSession`，走的是宿主的 `readSessionHeader`（先查 live sessions，再读 persistence）。若那一刻 header 既没进 live 也没落盘，会失败——靠 100ms 重试兜，仍失败就是这一轮没挂上。
  - **工作区被删 / 换机器**：设置里的 id 失效时不会报错，只会每轮写一条日志并退回旧 cwd；面板会把它标成「列表里没有」。
  - **dispose 后的残留**：attach 成功但 followup 失败时，会话会被 dispose；本版没有主动 detach，工作区里可能留一个空会话条目（下次打开工作区时由宿主自己过滤）。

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