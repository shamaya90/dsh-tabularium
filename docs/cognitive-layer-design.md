# dsh-tabularium · Cognitive Layer 设计（v1 草案）

> 生成：2026-12-10，依据 Tabularium v2.4.1 的实际代码（332 条测试 / 133 项 scenarios）。
> 本文件只有设计，没有实现；Phase 0 的结论也写在第 1 节里。
> 出处：由外部模型（gpt-6-luna）按代码审计稿产出，主会话核对过与现有代码的对应关系。
# dsh-tabularium Cognitive Layer 设计文档

## 1. 兼容性审计

### 可挂接的位置

| 位置 | 用法 | 约束 |
|---|---|---|
| `lib/index.js` | 注册认知层查询、审阅、账本读取等独立工具；装配只读依赖 | 新工具应独立命名空间，默认关闭。不要改写现有工具语义或数据格式。 |
| `lib/config.js` | 增加 `cognition.enabled`、路径、预算、影子模式等配置 | 默认关闭；认知层数据目录放在记忆根的 `.work/cognition/`。 |
| `lib/core/files.js`、`lib/core/paths.js` | 复用路径解析、文本读取和 BOM 处理 | 认知层读取 L0 记录时使用只读适配器；写操作只能指向认知层 sidecar。 |
| `lib/core/schema.js` | 复用现有记录字段定义、校验和清晰度计算 | 不添加必填字段，不改变 `id` 计算、`status` 含义、清晰度公式或旧记录迁移规则。 |
| `lib/core/index.js` | 解析现有 Markdown 索引、日记、分节 | 仅用于定位和显示证据上下文，不把解析出的摘要冒充原始用户陈述。 |
| `lib/retrieve/search.js`、`lib/retrieve/read.js` | 作为候选召回器 | 可提供候选 L0 记录；L4 决策应读取原记录并记录候选来源、检索词和排序信息。 |
| `lib/retrieve/inject.js` | 作为可选消费端接入点 | 不得悄悄替换当前五块注入。先以影子模式产生日志；确认差异后，才可由配置切换注入结果。 |
| `lib/govern/conflict.js`、`conflict-resolve.js`、`conflict-dismiss.js` | 参考现有冲突分类和人工处置流程 | 认知层发现的冲突只追加认知事件，不调用自动解决，也不更改
 L0。 |
| `lib/govern/write.js` 中 `writeGate`、`addRecord`、`verifyRecord`、`supersedeRecord`、`forgetRecord`、`restoreRecord` | 仅作为
 L0 治理操作边界参考 | 认知层不得调用这些函数写入、验证、替代、遗忘或恢复原始记录。治理请求应经现有流程处理，再由认知层读取新状态。 |
| `.work/` 下的现有工作文件 | 参考路径布局、临时计划与日志风格 | cognition 使用独立子目录和独立格式，不占用现有 manifest、plan、journal 或向量缓存文件名。 |

### 必须绕开的路径

1. **不得修改 `记忆库/记忆.jsonl`。** 认知层只通过 `L0Reader` 读取记录快照，不以 `writeGate` 或任何原记录写入函数保存认知结论。
2. **不得重定义原有检索和注入。** `search.js` 的分数、`inject.js` 的五块结构和 `injectBudget` 先保持原样；认知层先影子计算并比较结果。
3. **不得用 `source`、`kind` 或模型生成的摘要断言“用户明确说过”。** 现有记录字段没有足以证明逐字原话、说话人和轮次的来源证明。它们可表示记录的现有来源，但不等于原始发言凭证。
4. **不得把模型推断作为用户证据。** 必须区分用户原话、用户原始文本的节选、模型抽取、模型推断和人工确认。推断可以形成待审 claim，不能升级成“明确表达”。
5. **不得绕过隐私和遗忘治理。** `forgetRecord` 等现有接口是原始记忆治理的唯一既有入口；认知层不自行模拟删除，也不以隐藏注入冒充删除。

### 用户明确表达的来源规则

Cognitive Layer 不能仅凭现有 JSONL 可靠还原“用户明确说的”。因此应设计一个可选的宿主适配接口 `captureUserTurn`，在对话入口处接收带角色和轮次的原始用户消息。该入口只能接收 `role === "u
ser"` 的文本，保存正文摘要哈希、会话 ID、轮次 ID 和来源；不得接受 assistant 消息或模型总结作为原话。

如果宿主不能提供原始用户轮次，则：

- 已有 L0 记录可作为“现有记忆记录的证据”，但 `authorship` 标记为 `unknown` 或 `model_extracted`。
- claim 最高只能是 `candidate` 或 `disputed`，不能凭其升级为确认事实。
- 不得从 `source` 字段推断原话存在。
- 用户在当前对话中纠正或确认时，须通过 `captureUserTurn` 或明确的人工确认事件记录；没有接入点时，认知层只能标记“待确认”。

## 2. 总体架构图

需求把 L0 到 L6 称为“六层”，但首尾都计入实际是七个编号层。这里按 L0–L6 七层定义，不合并编号。

```text
当前对话入口（可选宿主适配器）
  └── captureUserTurn：仅接收 role=user 的原始轮次
                  │
                  ▼
L0  Tabularium 原始记忆
    记忆.jsonl / Markdown / 原文档案
    只读边界：Cognitive Layer 不写、不覆盖、不改状态
                  │ 只读快照、记录 ID、原文定位
                  ▼
L1  Evidence 证据层 ─────── 用户原话 / L0 记录 / 人工确认 / 模型抽取
                  │             记录 provenance、hash、时间和可信类型
                  ▼
L2  Claim 主张层 ────────── 可被支持、反驳、限定或废弃的原子主张
                  │
                  ▼
L3  Relation / Belief 层 ── 关系边、候选解释、当前有效判断及历史判断
                  │
                  ▼
L4  Decision 决策层 ─────── USE / VERIFY / IGNORE / CONFLICT
                  │                         │
                  ▼                         ▼
L5  Injection / Feedback ── 注入包、逐项消费账本、用户反馈与审计事件
                  │
                  ▼
L6  工具和面板 ─────────── 查询、审阅、比较、治理请求；不直接改写 L0
```

**数据边界：**

- L0 到 L1 是只读复制/引用；证据可保存原记录 ID、字段摘要和校验值，不必复制整份私人原文。
- L1 至 L5 的所有变更只追加到认知层 JSONL 文件。
- L6 的人工确认以带操作者和时间的事件追加到认知层；如需修改原始记忆，仍调用现有治理工具，由 L0 状态变化反映结果。
- 任何注入都必须引用 L4 `decision_id`，并产生 L5 `injection` 记录；没有决策记录的内容不得进入认知层注入。

## 3. 目录与文件结构

建议先放在插件内 `lib/cognition/`，认知数据放在记忆根 `.work/cognition/`。暂不拆独立包。

**理由：**

- 这是现有插件的新可选能力，需要复用其路径、配置、检索和工具装配；同仓目录降低接口漂移。
- `lib/cognition/` 与 `lib/retrieve/`、`lib/govern/` 并列，依赖方向清楚。
- sidecar 数据不进入原记忆库，也不形成第二套独立记忆库；它只保存主张、证据引用和决策审计。
- 未来若认知层稳定且有独立复用需求，可将目录拆包；初期不建议独立包，因为会增加版本兼容和部署复杂度。

```text
lib/cognition/
  index.js             对外装配与导出
  config.js            默认值、路径和开关
  reader.js            L0 只读适配器
  capture.js           用户轮次来源适配、来源校验
  evidence.js          evidence 追加、校验、读取
  claim.js             claim 创建和状态事件
  relation.js          关系边和冲突判定
  belief.js            belief 视图构建、历史追溯
  decide.js            L4 决策规则
  inject.js            决策结果到注入候选的转换
  feedback.js          消费反馈追加与统计
  store.js             JSONL 追加、读取、校验和文件锁适配
  migrate.js           一次性迁移计划与执行器
  privacy.js           隐私/遗忘请求标记及回查
  audit.js              完整性检查、事件链追踪

.work/cognition/
  manifest.json        schema 版本、配置快照、迁移进度
  evidence.jsonl
  claims.jsonl
  relations.jsonl
  beliefs.jsonl
  decisions.jsonl
  injections.jsonl
  feedback.jsonl
  events.jsonl         状态变更、人工确认、迁移和治理事件
  checkpoints/         只读导出的迁移清单和校验报告
```

`store.js` 可复用 `lib/core/lock.js` 的文件锁机制，但锁只能保护 cognition sidecar。写入仍采取追加一行、刷新、回读核验的方式；不使用数据库或新依赖。若平台的原子追加语义不足，采用临时文件加 
rename 的既有文件策略，但不得复用原记录文件。

## 4. 存储 Schema

### 通用约束

- 所有 JSONL 均为 UTF-8，一行一个 JSON 对象。
- 每行必有 `schema_version`、稳定 ID、`created_at`。时间为 ISO 8601 UTC。
- 已写入的行不可原地修改；状态变化追加到对应文件或 `events.jsonl`，通过 `supersedes_event_id` 或事件序号追溯。
- ID 使用 `crypto` 内置模块生成的随机 UUID，或按稳定输入生成的 SHA-256 前缀。不得依赖外部库。
- 字段中的原文尽量存摘要、哈希和定位引用；若保存引用文本，按隐私配置限制访问和保留。

### `evidence.jsonl`

```json
{
  "schema_version": 1,
  "evidence_id": "ev_7b1c...",
  "kind": "user_quote",
  "authorship": "user",
  "source": {
    "type": "conversation_turn",
    "session_id": "s_2026_1208_a",
    "turn_id": "t_184",
    "record_id": null
  },
  "content_ref": {
    "text": "我现在主要用 TypeScript 写插件。",
    "sha256": "…",
    "locator": "turn:t_184"
  },
  "captured_at": "2026-12-08T09:15:00Z",
  "captured_by": "host_adapter",
  "confidence": "direct",
  "privacy_state": "active"
}
```

必填：`evidence_id`、`kind`、`authorship`、`source.type`、`captured_at`、`captured_by`、`confidence`、`privacy_state`。  
`kind` 可取 `user_quote`、`l0_record`、`model_extraction`、`model_inference`、`human_confirmation`、`external_observation`。`au
thorship` 可取 `user`、`assistant`、`human_operator`、`unknown`。只有 `user_quote` 且 `authorship=user`、有可验证轮次来源的证据才能支撑“用户明确表达”。

### `claims.jsonl`

```json
{
  "schema_version": 1,
  "claim_id": "cl_9d20...",
  "text": "用户目前主要用 TypeScript 写插件。",
  "subject": "user",
  "predicate": "primary_plugin_language",
  "object": "TypeScript",
  "scope": "current",
  "polarity": "positive",
  "status": "candidate",
  "assertion_type": "explicit",
  "evidence_ids": ["ev_7b1c..."],
  "created_at": "2026-12-08T09:15:02Z",
  "created_by": "extractor_v1",
  "confidence": 0.82,
  "history_head": "evt_01..."
}
```

必填：`claim_id`、`text`、`status`、`assertion_type`、`evidence_ids`、`created_at`、`created_by`。  
`status` 为 `candidate`、`supported`、`disputed`、`retracted`、`superseded`、`forgotten`。`assertion_type` 为 `explicit`、`extra
cted`、`inferred`、`human_confirmed`。`explicit` 必须至少引用一条有效 `user_quote`；否则 schema 校验失败。`confidence` 是抽取置信度，不是事实概率，不能独立触发升
级。

### `relations.jsonl`

```json
{
  "schema_version": 1,
  "relation_id": "rel_81af...",
  "from_claim_id": "cl_9d20...",
  "type": "supports",
  "to_claim_id": "cl_2a40...",
  "directional": true,
  "status": "active",
  "evidence_ids": ["ev_7b1c..."],
  "created_at": "2026-12-08T09:16:00Z",
  "created_by": "relation_engine_v1"
}
```

必填：两端 ID、`type`、`directional`、`status`、`created_at`、`created_by`。仅允许第 7 节定义的关系种类。关系自身也须能追溯到证据或带规则版本的推导。

### `beliefs.jsonl`

```json
{
  "schema_version": 1,
  "belief_id": "bl_603e...",
  "topic_key": "user.primary_plugin_language",
  "current_claim_ids": ["cl_9d20..."],
  "status": "provisional",
  "valid_from": "2026-12-08T09:15:02Z",
  "valid_to": null,
  "supporting_evidence_ids": ["ev_7b1c..."],
  "contradicting_claim_ids": [],
  "rule_version": "belief_v1",
  "created_at": "2026-12-08T09:16:05Z",
  "supersedes_belief_id": null
}
```

必填：`belief_id`、`topic_key`、主张 ID 集合、状态、规则版本和创建时间。每次有效判断改变时追加新 belief；旧行不改写，`supersedes_belief_id` 串起版本。状态为 `provisional
`、`current`、`contested`、`historical`、`retracted`、`forgotten`。

### `decisions.jsonl`

```json
{
  "schema_version": 1,
  "decision_id": "dc_4dc1...",
  "task": {
    "task_id": "req_82",
    "text_hash": "…",
    "intent": "recommend_tool"
  },
  "candidate_claim_ids": ["cl_9d20..."],
  "outcomes": [
    {
      "claim_id": "cl_9d20...",
      "result": "USE",
      "reason_codes": ["TASK_MATCH", "DIRECT_EVIDENCE", "CURRENT"],
      "evidence_ids": ["ev_7b1c..."],
      "score": 0.78
    }
  ],
  "budget": {
    "chars": 560,
    "allocated": 54
  },
  "rule_version": "decision_v1",
  "created_at": "2026-12-08T09:20:00Z"
}
```

必填：决策 ID、任务指纹/意图、候选 claim、每项结果及理由、预算、规则版本、时间。结果只允许 `USE`、`VERIFY`、`IGNORE`、`CONFLICT`。得分仅用于排序，不能绕过硬规则。

### `injections.jsonl`

```json
{
  "schema_version": 1,
  "injection_id": "in_20261208_092000_4dc1",
  "decision_id": "dc_4dc1...",
  "claim_ids": ["cl_9d20..."],
  "rendered_hash": "…",
  "rendered_chars": 54,
  "channel": "shadow",
  "created_at": "2026-12-08T09:20:00Z",
  "rule_version": "inject_v1"
}
```

必填：`injection_id`、`decision_id`、claim 列表、渲染哈希、长度、通道、时间。`channel` 为 `shadow`、`active` 或 `manual`。只存必要文本哈希和 claim 引用；如需保留
最终注入内容用于审计，应由配置明确启用并设定保留期限。

### `feedback.jsonl`

```json
{
  "schema_version": 1,
  "feedback_id": "fb_9ae3...",
  "injection_id": "in_20261208_092000_4dc1",
  "claim_id": "cl_9d20...",
  "signal": "user_correction",
  "value": "outdated",
  "source_evidence_id": "ev_b20a...",
  "observed_at": "2026-12-08T09:22:00Z",
  "captured_by": "host_adapter"
}
```

必填：反馈 ID、注入 ID、claim ID、信号、时间和采集方式。信号可为 `user_confirmed`、`user_correction`、`user_rejected`、`not_observed`、`assistant_us
ed`。`assistant_used` 只反映使用，不代表正确。

## 5. 核心数据类型与接口

使用 JSDoc 在 `.js` 中维护类型；下列为设计签名，运行时由校验函数守住边界。

```js
/**
 * @typedef {'direct'|'recorded'|'extracted'|'inferred'|'human'} EvidenceKind
 * @typedef {'candidate'|'supported'|'disputed'|'retracted'|'superseded'|'forgotten'} ClaimStatus
 * @typedef {'USE'|'VERIFY'|'IGNORE'|'CONFLICT'} DecisionResult
 */

/** @typedef {{ readRecord(id: string): Promise<object|null>,
 * listRecords(opts?: object): AsyncIterable<object>,
 * getSnapshot(): Promise<{mtime: number, count: number, digest: string}> }} L0Reader */

/** @param {L0Reader} reader @param {object} opts
 * @returns {Promise<{recordsRead:number, evidenceAppended:number, warnings:string[]}>} */
export async function importL0Evidence(reader, opts) {}

/** @param {{role:'user', sessionId:string, turnId:string, text:string}} turn
 * @returns {Promise<{evidenceId:string, accepted:boolean, reason?:string}>} */
export async function captureUserTurn(turn) {}

/** @param {{text:string, evidenceIds:string[], assertionType:string, createdBy:string}} input
 * @returns {Promise<{claimId:string, status:ClaimStatus}>} */
export async function proposeClaim(input) {}

/** @param {{fromClaimId:string, type:string, toClaimId:string, evidenceIds:string[]}} input
 * @returns {Promise<{relationId:string}>} */
export async function addRelation(input) {}

/** @param {string} topicKey
 * @returns {Promise<{current:object[], history:object[]}>} */
export async function getBeliefHistory(topicKey) {}

/** @param {{task:object, candidates:object[], budget:number, now:string}} input
 * @returns {Promise<{decisionId:string, outcomes:object[]}>} */
export async function decide(input) {}

/** @param {{decisionId:string, channel:string}} input
 * @returns {Promise<{injectionId:string, text:string, claimIds:string[]}>} */
export async function createInjection(input) {}

/** @param {{injectionId:string, claimId:string, signal:string, evidenceId?:string}} input
 * @returns {Promise<{feedbackId:string}>} */
export async function recordFeedback(input) {}

/** @param {{requestId:string, evidenceIds:string[], reason:string}} input
 * @returns {Promise<{status:string, affectedIds:string[]}>} */
export async function markPrivacyRequest(input) {}

/** @param {{dryRun:boolean, since?:string}} opts
 * @returns {Promise<{plan:object, report:object}>} */
export async function migrateL0(opts) {}
```

写入函数须检查 schema、ID 唯一性、引用存在性、文件锁和追加结果回读。读取失败、校验失败、证据来源缺失时默认不生成可注入结论。

## 6. 状态机

### Claim 生命周期

| 当前状态 | 事件/条件 | 下一状态 | 规则 |
|---|---|---|---|
| — | 初次抽取 | `candidate` | 新 claim 总是从候选开始。 |
| `candidate` | 新增独立支持证据，且经规则审核 | `supported` | “supported”不代表绝对事实；不得按抽取置信度单独升级。 |
| `candidate` / `supported` | 出现有效反证 | `disputed` | 旧证据和旧判断保留。 |
| `disputed` | 人工确认其中一方或限定范围 | `supported` 或保持 `disputed` | 追加确认事件和新 belief。 |
| `supported` | 新观点取代当前观点 | `superseded` | 旧 claim 可继续作为历史判断被查询。 |
| 任一非终态 | 用户撤回或纠正 | `retracted` | 留下撤回证据和操作者。 |
| 任一状态 | 经治理确认的隐私/遗忘请求 | `forgotten` | 进入隐私流程；不得由普通推断触发。 |
| `retracted` / `superseded` | 重新出现相关证据 | 新建 claim | 不复活并覆盖旧行。 |

### Belief 状态

| 状态 | 含义 | 允许变化 |
|---|---|---|
| `provisional` | 证据不足，暂不可视作当前有效 | 有支持可转 `current`；有反证可转 `contested`。 |
| `current` | 当前规则选出的有效判断 | 新证据冲突时转 `contested`；新观点经确认后旧 belief 转 `historical`。 |
| `contested` | 并存证据支持不同判断 | 人工处置或补充证据后生成新版本。 |
| `historical` | 曾经有效，当前已被替代 | 不回写；新版本通过 `supersedes_belief_id` 引用。 |
| `retracted` | 已明确撤回 | 仅留历史，不参与常规注入。 |
| `forgotten` | 已进入隐私遗忘状态 | 不得参与检索、注入和普通审阅展示。 |

### Decision 结果

- `USE`：证据和任务匹配，且无未解决冲突、无隐私阻断。
- `VERIFY`：信息可能相关但证据过时、来源弱或缺少确认。
- `IGNORE`：不匹配、超预算或低于阈值。
- `CONFLICT`：存在未解决的反向或不兼容主张；禁止选择一方当作定论。

一个 decision 可对不同候选产生不同结果。决策对象不可更新；重新计算创建新的 decision。

## 7. 关系模型

| 关系 | 方向 | 可传递 | 语义与冲突规则 |
|---|---|---:|---|
| `supports` | 有向 | 否 | 证据或 claim 支持目标 claim；若证据只部分吻合，记录适用范围，不能自动做传递推理。 |
| `contradicts` | 有向存储、逻辑对称 | 否 | 两 claim 在相同主体、谓词、时间和范围上互斥时构成冲突。至少一端可指向反向 claim，读取时视作无向冲突。 |
| `supersedes` | 有向 | 否 | 新 claim 在新时间或新情境下取代旧 claim；不等价于旧 claim 为假。 |
| `refines` | 有向 | 否 | 新 claim 收窄或补充旧 claim，例如添加范围、条件；如无法同时成立则不能用此关系。 |
| `derived_from` | 有向 | 否 | claim 由一个或多个证据或 claim 推导；必须携带推导规则版本，不能提升为显式表述。 |
| `same_as` | 双向 | 是（等价闭包） | 两种写法代表同一实体/概念；需谨慎建边，避免把同名异义合并。 |
| `about` | 有向 | 否 | claim 指向实体或主题，可供检索分组，不表示事实支持。 |
| `temporally_precedes` | 有向 | 否 | 一条陈述早于另一条；仅表示时间顺序，不表示因果或否定。 |

**冲突判定：**仅当规范化后的 `subject`、`predicate`、`scope`、有效时间重叠，且极性或取值互斥时自动标记候选冲突。时间关系不互相覆盖；偏好变化应表示为新旧观点的 `supersedes` 或时间区间变化，而不
是矛盾。模型提出的冲突必须带 `derived_from`，状态为待审；不能伪装为用户确认的矛盾。

## 8. 决策算法（L4）

### 输入

- 当前任务：`task_id`、意图标签、文本哈希和可选查询词。默认不长期保存完整任务文本。
- 候选 claims、证据引用、关系、belief 当前状态和历史状态。
- 预算：字符预算；可扩展 token 预算，但不要假设与现有“按字数截断”相同。
- 时间：当前 UTC 时间、证据时间、`touched_at`，以及已有清晰度或半衰期。
- 证据强度：来源种类、是否原始用户轮次、独立证据数量、是否存在确认/反证、claim 状态。
- 安全状态：隐私状态、遗忘请求、L0 记录当前状态。

### 流程与优先级

1. **安全阻断**：证据已标记 `forgotten`、存在待处理隐私请求，或 L0 对应记录不可用时，不输出该 claim。
2. **来源门槛**：`explicit` 必须有有效的 `user_quote`。只有模型抽取/推断的 claim 不得升为显式或自动成为 `current`。
3. **冲突优先**：存在同一时间和范围的未解决 `contradicts`，结果为 `CONFLICT`；不得通过分数选一边。
4. **任务相关度**：复用现有关键词检索作为召回；计算相关性时记录检索器版本和候选来源。相关性不足则 `IGNORE`。
5. **时效评估**：读取证据时间和 L0 清晰度。低清晰度、半衰期过期或任务依赖时效信息时，优先 `VERIFY`。不要把现有 `<0.3` 清晰度规则解释成自动遗忘。
6. **证据强度**：区分直接用户原话、L0 记录、模型抽取、模型推断和人工确认。模型置信度只能排序或触发复核，不能单独授予事实地位。
7. **预算分配**：按任务相关度、证据来源等级、当前状态、简洁程度排序；对 `CONFLICT` 和 `VERIFY` 内容保留充分理由，必要时优先输出“存在冲突/待确认”，而不是有争议的细节。
8. **结果和理由码**：每个候选都输出结果、规则版本、理由码和采用/排除的证据 ID。

### 可解释评分

分数仅排序 `USE` 候选，不替代硬门槛。建议：

```text
score = 0.40 × task_relevance
      + 0.25 × provenance_strength
      + 0.20 × recency
      + 0.15 × belief_status
```

各项范围 `0..1`。`task_relevance` 复用可解释的检索分；`provenance_strength` 以直接用户原话/人工确认高于模型推断；`recency` 依任务类型计算；`belief_status` 仅反映状态
。出现隐私阻断或未解冲突时，不管 score 多高都不得 `USE`。输出理由如 `DIRECT_EVIDENCE`、`MODEL_INFERENCE_ONLY`、`STALE_SOURCE`、`UNRESOLVED_CONTRADICT
ION`、`TASK_MISMATCH`、`OVER_BUDGET`。

## 9. 注入与消费账本（L5）

### ID 和关联

`injection_id` 用 `crypto.randomUUID()` 生成，或由时间戳加随机后缀生成；不得仅以时间戳作为 ID。每条注入关联一个 `decision_id`，并记录实际呈现的 `claim_ids`、渲染内容哈希、
长度、通道和规则版本。被决策选中但最终未呈现的 claim 不进入 `injection.claim_ids`。

每次生成注入包都追加一行。重放同一个决策也创建新 injection，因为它是一次新的消费机会；可记录 `replay_of` 便于关联。影子模式也写账本，标记 `channel: "shadow"`，但不进入上下文。

### 反馈

用户明确纠正、确认或撤回时，追加 `feedback.jsonl` 记录并关联 `injection_id`、claim 和新证据；由后续审核流程创建新 claim/belief 或标记旧 claim `disputed`。不得直接更改原
注入、原 claim 行或 L0。

### 避免“用得多就正确”

- 注入次数和被助手引用次数只能用于测量曝光、排序负载或质量审计，不能提升 belief 状态和证据强度。
- 反馈缺失表示 `not_observed`，不能推定为确认。
- “用户未纠正”不等于同意。
- 反馈统计按 claim、任务类别和时间窗口分开，并展示样本量；禁止把同一主张的重复注入当作多条独立证据。
- 升级判断只接受独立来源、用户明确确认或人工审核事件。

## 10. 迁移与回滚

### 一次性迁移流程

新增 `lib/cognition/migrate.js`，采用两步执行：

1. **Dry run**：通过 `L0Reader` 读取 `记忆.jsonl`；记录快照 `mtime`、行数、digest；逐行用现有 schema 校验。为每条有效记录生成一个 `kind: "l0_record"` 的 evi
dence 和一条 `assertion_type: "extracted"` 的 candidate claim。保留原记录 ID、字段摘要、创建时间和来源字段。不可从原记录推断用户原话。
2. **提交**：先写 `checkpoints/migration-<id>.json` 清单，含输入快照、预计输出行数、ID 映射、规则版本和错误列表；逐文件追加 JSONL；回读核对行数与 ID；最后更新 manifest 的迁移
状态为 `complete`。

异常行进入报告，不悄悄跳过。重复执行同一迁移 ID 必须幂等：依据 `migration_id + l0_record_id + extractor_version` 生成稳定 evidence/claim ID，已写项目跳过，并在报告中
计数。

### 失败回滚

认知层 JSONL 为追加式，回滚不物理覆盖或删行：

- 若提交未完成，manifest 保持 `in_progress`，下次启动先校验 checkpoint 与已写 ID。
- 管理员可追加 `migration_aborted` 事件，并把本次生成的 claims 标记为 `retracted` 或 `ignored`；旧行仍可审计。
- 清理空间时只能对认知层完整快照做受控归档；不得借迁移回滚修改 L0。
- 迁移必须保留原 `记忆.jsonl` 的只读快照哈希，并验证迁移前后 L0 digest 相同；不相同则终止并报告。

## 11. 安全与隐私

1. **隐私请求有最高优先级。** `markPrivacyRequest` 写入请求事件并找出关联 evidence、claims、relations、beliefs、decisions、injections 和 feedback。
2. **先阻断，后处理。** 请求确认期间，对关联 claim 立即设置认知层隐私阻断，停止检索、注入和面板正文展示。阻断是 sidecar 事件，不替代现有治理操作。
3. **穿透到 L0 治理。** 如果用户要求删除原始记忆，交由既有 `forgetRecord` / 删除治理流程处理；认知层只记录请求、L0 处理结果和验证证据，不自行调用未授权的删除路径。
4. **认知层清除策略。** 请求获准后，认知 sidecar 应按策略清除可还原正文；不可变审计文件仅保留不含敏感文本的 tombstone、对象 ID 的不可逆摘要、治理时间和操作结果。若法规/产品要求连关联标识也删除，应以新加密密
钥销毁或重建白名单快照处理，不能声称“不可改日志”即可满足物理删除。
5. **证据不可改保证。** 通过追加式文件、锁、行校验、checkpoint digest、权限隔离和操作审计实现防篡改检测；普通文件并非密码学意义上的绝对不可篡改。不要把哈希链描述成绝对防伪。
6. **最小化保留。** 原始用户轮次优先保存引用和哈希，不在多个文件复制全文。提供配置控制注入渲染内容是否落盘及保留时长。
7. **不从反馈推断同意。** 无反馈、助手引用、长期曝光都不得转成用户确认或事实升级。

## 12. 测试策略

现有测试基线为 332 项单元测试和 133 个端到端场景。认知层测试应采用 `node --test`，不引入新依赖；在独立临时目录运行，避免触碰真实记忆目录。

### 单元测试

具体用例名建议：

- `captureUserTurn.rejectsAssistantRole`
- `captureUserTurn.rejectsMissingTurnId`
- `claim.explicitRequiresUserQuoteEvidence`
- `claim.modelInferenceCannotBecomeExplicit`
- `evidence.appendIsIdempotentForSameMigrationKey`
- `l0Reader.neverInvokesWriteFunctions`
- `privacy.blockedEvidenceIsNotReturned`
- `relation.contradictionRequiresOverlappingScopeAndTime`
- `belief.appendPreservesHistoricalVersion`
- `decision.unresolvedConflictAlwaysWinsOverScore`
- `decision.staleEvidenceReturnsVerify`
- `decision.budgetRecordsExcludedClaims`
- `injection.requiresDecisionAndStoresRenderedHash`
- `feedback.noFeedbackDoesNotIncreaseConfidence`
- `feedback.repeatedInjectionIsNotIndependentEvidence`
- `store.detectsTruncatedJsonlLine`
- `migration.dryRunDoesNotWrite`
- `migration.partialFailureCanResumeIdempotently`

### 场景测试

- `scenario.migratesLegacyRecordsAsExtractedCandidates`
- `scenario.directQuoteCreatesCandidateWithProvenance`
- `scenario.twoConflictingPreferencesProduceConflict`
- `scenario.newPreferenceSupersedesButKeepsOldBelief`
- `scenario.userCorrectionAddsEvidenceAndRevisesBelief`
- `scenario.privacyRequestBlocksAllLinkedInjection`
- `scenario.l0DigestUnchangedAfterMigration`
- `scenario.shadowInjectionDoesNotChangeCurrentFiveBlocks`
- `scenario.malformedEvidenceFailsClosed`
- `scenario.concurrentAppendUsesSidecarLock`

### 影子对照

在 `lib/retrieve/inject.js` 的调用路径接入可关闭的观察钩子，只比较，不替换输出：

- `shadow.sameTaskLegacyAndCognitiveBothLogged`
- `shadow.recordsOmissionsAndAdditionsWithReasons`
- `shadow.budgetNeverExceedsConfiguredChars`
- `shadow.noCognitiveWriteToL0`
- `shadow.measureClaimFreshnessAndConflictRate`

对照至少采集 2 周或 500 次任务，以先达到的条件为准。报告覆盖率、过期候选比例、冲突率、单次注入字符数、无证据使用率和隐私阻断正确率；隐私阻断错误必须为 0。未经用户确认不得自动切流。

## 13. 分阶段计划 Phase 0–7

每阶段以开关隔离；所有阶段均不得改变 L0 schema 或写入路径。

| 阶段 | 目标与改动面 | 验收标准 |
|---|---|---|
| **Phase 0：接口与边界** | 在 `lib/cognition/` 建立配置、类型、目录约定和只读 `L0Reader`；工具默认关闭。 | 读取 100 条样例记录无 L0 写入；L0 digest 前后相同；现有 332
 个测试仍通过。 |
| **Phase 1：证据与来源捕获** | 加 `evidence.jsonl`、`captureUserTurn`；无宿主原话来源时只接受 L0 引用和模型抽取标记。 | assistant 角色输入拒绝率 100%；没有有效 us
er turn 的 evidence 不会被标成 direct；重复导入幂等。 |
| **Phase 2：Claim 与历史** | 实现 claim 创建、状态事件、belief 版本视图。 | 每个 claim 都有 evidence 引用；状态变化不改旧行；可重建任一 topic 的完整历史。 |
| **Phase 3：关系与冲突** | 加 8 类关系、时间/范围约束、待审冲突视图。 | 时间不重叠的偏好变化不误报冲突；同范围互斥值产生冲突；无关系结论不可冒充自动确认。 |
| **Phase 4：L4 决策** | 加 `decide`，只产出 decision JSONL，不注入。 | 每个候选都有结果和理由码；隐私阻断/冲突硬规则 100% 生效；所有 decision 均有规则版本。 |
| **Phase 5：L5 影子注入与反馈** | 接入 `inject.js` 影子钩子，写 injection/feedback 账本。 | 连续 2 周或 500 次任务；注入不超配置预算；影子模式不改变现有注入正文；消费频率不提
升 claim 置信度。 |
| **Phase 6：迁移与治理** | Dry run、提交迁移、隐私阻断与回滚事件；不自动删除 L0。 | 全量迁移报告覆盖 100% 有效记录及错误行；可幂等重跑；模拟中断可恢复；L0 digest 不变。 |
| **Phase 7：受控启用** | 增加明确配置开关，让认知层结果可选替代当前注入；保留一键回退到旧 `inject.js` 路径。 | 先在至少 100 次人工审阅任务中对照；隐私阻断错误为 0、注入预算违规为 0；决策理由可审计
率 100%；回退后旧注入行为恢复。 |

## 14. 风险与取舍

### 最可能失败的地方

- **来源溯源不足。** 旧记录没有可验证的原始用户轮次来源，迁移产生的 claim 只能是“从旧记录抽取”，不能标成用户原话。若宿主不提供 `captureUserTurn`，认知层无法实现可靠的显式/推断区分。
- **自动抽取制造主张膨胀。** 一条记录可能被拆成过多低价值 claims。迁移初期应一条记录一条宽泛候选 claim，不做激进分句和关系自动发现。
- **关系图和 belief 过度设计。** 若团队无法稳定定义 topic、时间范围和互斥关系，图会变成不可维护的标签网。建议先实现 `supports`、`contradicts`、`supersedes`，其余类型仅在实际场景证明
必要后启用。
- **评分制造虚假精确感。** 0.78 并非概率，用户容易误以为是事实可信度。UI 和日志应标为排序分，显示具体来源和理由，不显示“准确率”式措辞。
- **审计日志与删除要求冲突。** 不可变日志不适合保存可还原的敏感文本。认知层应默认存引用和哈希，隐私删除时清除正文副本；如果法规要求删除全部关联信息，需允许重建非敏感审计视图。
- **注入反馈有偏差。** 用户少纠正可能只是没注意；助手重复引用可能是循环放大。反馈只作为审核线索，不作为正确性标签。
- **双套记忆漂移。** 若认知层复制正文并独立管理状态，会变成第二个互相矛盾的记忆库。必须坚持保存证据引用、判断版本和决策，不复制完整记忆事实集。
- **锁与追加写入被误用。** 复用文件锁时要限定在 sidecar；不得让认知层和原记录写入共享一个未经验证的事务假设。
- **新接入导致现有注入退化。** 必须先影子运行，保留原有五块注入和一键关闭配置。没有基准数据就不应默认切流。

### 不建议做

- **不建议引入图数据库、向量服务、云端记忆或新依赖。** 当前需求以可追溯和治理为主，JSONL sidecar 足够验证；外部服务会扩大隐私、部署和故障面。
- **不建议自动遗忘低清晰度 claim。** 现有清晰度只定义候选衰减，不能取代用户遗忘请求和显式治理。
- **不建议让模型自动“解决”冲突。** 冲突可能反映偏好随时间改变、场景差异或抽取错误；应保留双边证据并要求限定时间/范围或用户确认。
- **不建议初期独立成包。** 当前能力依赖插件现有配置、读取器和检索器，拆包收益低于版本和部署成本。
- **不建议宣称日志绝对不可篡改。** 本地文件系统可检测篡改、保留历史和审计，但不能仅靠 JSONL 与哈希实现对有权限操作者的绝对防伪。
- **不建议在无宿主入口时声称能识别用户明确表达。** 现有 `记忆.jsonl` 的字段和摘要无法补造原话来源；应把此功能标记为未接入，直到可靠采集原始 user turn。

---

## 附录：主会话的核对与不同意见（2026-12-10）

1. **`captureUserTurn` 可行，但必须先过滤注入。** DSH 的 `user/message` 事件里，只有 `data.source.kind === 'user'` 才是他本人打的（不是 `origin`，`origin` 是会话 header 上区分 subagent 的字段，两码事）；采样过一个会话，235 条「用户话」里 109 条是本人，其余是 runtime-context / time-context / subagent 回执 / 压缩摘要。抓证据必须按来源白名单，否则「用户明确表达」会被系统注入污染。钩子用 `session/event`（每条事件落盘后广播）比 `agent/pre-step` 更合适。
2. **认知层不做第六个家。** 正文仍留在 01 / 关系.md / 记忆库；claim 只存「原子主张 + 证据引用 + 状态」。这条和我今天刚定的权威源表一致，写进 Phase 0 的验收里。
3. **我不同意把关系图一次上全。** 8 种关系里先做 `supports` / `contradicts` / `supersedes` 三种；`condition_of`、`alternative_to` 在没有稳定 topic 定义前会产生大量误连。GPT 在风险节也这么建议，我把它提前到 Phase 3 的硬要求。
4. **「被引用得多」绝不能进任何置信度公式。** 这条要落到代码里：`feedback` 只能写入 `consumption.jsonl`，任何 belief 计算不得读取它，只允许人工审阅时展示。
5. **先做只读。** Phase 0–2 期间认知层只读 L0、只写自己的 sidecar，不改 `inject.js` 一个字节；影子注入（Phase 5）也必须走开关，默认关。
