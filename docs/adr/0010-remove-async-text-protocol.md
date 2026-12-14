# ADR-0010 剔除 `[ASYNC]` 文本协议：异步移交只认宿主目标

- 状态：已落地（切片 A）。v3.5：U3（[ADR-0011](0011-unified-outbox-playback-settlement.md)）已把 `asyncConsumedInTurn` 从仓根 `src/providers.ts` 的 `AgentReplyView` 与 Web `in-process-agent.ts` 彻底删除，§2.7 与 §4 已同步，不再保留该字段或遗留清理项。v3.4：U2（[ADR-0011](0011-unified-outbox-playback-settlement.md)）已拔除 `asyncConsumedInTurn` 的投递静默裁决，§2.7 与 §4 已同步。v3.3：新增 §2.7（本轮已消耗静默收编、合法宿主目标单一判据、自发轮纯控制头合并）与 K6。v3：§2.6 的 `hasSubstantiveText()` 改为先剥控制头再清洗。v2 吸收 Neon 2026-12-10 对 Q1–Q3 的裁定：不加 `allowEmptyAnswer`；尾步覆盖取通用「清洗后可播」判据；K1 只记已知问题。
- 关系：取代 [ADR-0008](0008-cordis-async-dispatch-ssot.md) §2.3 中"正文 `[ASYNC]` 仍是结束本轮的指令"的部分（含该节表格前三行）与 §2.4 全节；取代 [ADR-0005](0005-persistent-background-task-ledger.md) 中续作接受需要 `[ASYNC]` 的条款（§6.2 第 4 条、§10 第 9 条）。ADR-0008 的 §2.1、§2.2 与 `readAsyncDispatches` 的目标顺序不变。不改 [ADR-0006](0006-ledger-v2-outbox-correlation-compaction.md) 的账本与 Outbox；C1.1 的后续路线（K6）由 [ADR-0011](0011-unified-outbox-playback-settlement.md) 修订。
- 实现：`src/control-tags.ts`、`src/emotion.ts`、`src/agent.ts`、`src/session.ts`、`src/session/types.ts`、`src/session/turn-router.ts`、`src/subagent-continuation.ts`、`src/background-task-bus.ts`、`src/persona.ts`、`src/providers.ts`、`src/pipelines/live-orchestrator.ts`、`src/pipelines/cascade-ledger-bridge.ts`、`packages/dsh-voice-web/src/in-process-agent.ts`、`mcp/profile.cordis.yml`、`mcp/mcp-subagent-guard.mjs`。`src/providers.ts` 的 `AgentReplyView`：`asyncDispatched` 的注释写明由本轮宿主结构化目标推导；A-S2.8 曾新增 `asyncConsumedInTurn?: true`；U2 已从 `AskResult`（`src/session/types.ts`）与 `DshSession.ask`（`src/session.ts`）移除该字段，U3 已从 `AgentReplyView` 与 Web `in-process-agent.ts` 彻底删除该字段（Web 的 `consumedInTurn` / `allLegalTargetsConsumedInTurn` 同步删除）。

## 1 背景

ADR-0008 已把初次移交的绑定交给宿主事件（配对 `send_message`、`subagent/catalog`、`job/registered`），但 `[ASYNC]` 仍留在六个外围判断里：裸标记纠正重试、正文是否算实质正文、尾步是否覆盖正文、是否播"已委派"短确认、续作是否接受、总线回调是否忽略。

这些残留造成了三类问题：

1. 假成功：无工具、无目标的裸标记在纠正一次后返回 `asyncDispatched: true` 且无目标，用户可能只听到一句"已委派"。
2. 假失败：续作的 `send_message` 已经成功，只因正文不是 `[ASYNC]` 就被判 `rejected` 并写失败。
3. 两条流水线结论不同：有目标且有正文时 `asyncDispatched` 不置位，Pure Live 仍按目标收编，Cascade 的 `asyncEvidence()` 却要求该标志，任务可能悬空或被当成同步完成。

另外实测 `cleanForSpeech` 并不能清掉标记：`'[ASYNC]'` 变成 `'ASYNC]'`，句中、行尾和全角括号里的标记原样进 TTS。整行静默完全依赖前置改判。

## 2 决策

### 2.1 异步移交只看宿主目标

`asyncDispatched === true` 当且仅当本轮存在至少一个合法宿主异步目标。目标缺失时不写该键。模型正文不参与推导。

- 是否收编进账本或总线：只看目标。Pure Live、Cascade 与 Web 同一判据。
- 是否播"已委派"短确认：有目标且清洗后正文为空才播。有正文就播正文，不追加短确认。
- 无目标且清洗后无可朗读内容：前台显式失败，不再有纠正重试，也不再静默成功。

### 2.2 "本轮无话可说"不需要文本标记

回调轮是 dsh 的自发轮，不经过 `DshSession.ask`。自发轮正常结束且正文为空时，本来就不产出播报。人设规则：结算回调轮（subagent-settled）必须输出结论摘要正文，即使与此前的 agent-message 中间进度重复也要输出；agent-message 中间进度不会播给用户，不得当作"已播报"；禁止输出"已播报""之前说过了""无新增结论"之类的占位话。

不为 `DshSession.ask` 新增 `allowEmptyAnswer` 选项。三条约束落在自发轮的 settle 处，`src/session/turn-router.ts` 与 Web `in-process-agent.ts` 口径一致：

1. 只有本轮正常结束（无 `turnError`，非取消、非断线）时，清洗后无可播内容的自发轮才算 noop，记一行 `callback_turn_empty_noop`。带错误结束的自发轮不记 noop，沿用现有错误日志。
2. 空回调不产出播报，不写账、不建 announcement、不清除原生回退计时器、不改变任何投递状态。

判"清洗后无可播内容"用 2.6 的通用判据。

派发后结束本轮同理：拿到 ID 后直接结束，不再输出正文。宿主目标已经是移交证据。

### 2.3 续作接受只看投递回执

`SubagentContinuationAdapter` 的接受条件只剩结构化投递：配对的 `send_message` 有结果、非错误、`accepted !== false`、目标与预期一致。正文为空、普通文本或残留标记都不影响结论。续作提示不再要求主会话返回任何标记。

### 2.4 残留标记只在播报前剥离

旧会话历史、长期记忆或未重装 profile 的子代理仍可能吐出 `[ASYNC]`。`src/emotion.ts` 的 `cleanForSpeech` 在播报前剥掉任意位置的 `[ASYNC]`、`【ASYNC】`、`［ASYNC］`（大小写不敏感），命中时由入口记一行 `⚠ legacy_async_marker_stripped`。

剥离规则带括号匹配：只认被 `[…]`、`【…】`、`［…］` 包住的 `ASYNC`，大小写不敏感，括号内允许空白；裸词 `ASYNC`、`[ASYNCHRONOUS]`、`【TASK_RESULT】` 不命中。

这条规则只做文本清洗。它不直接参与 `asyncDispatched` 推导、账本收编、续作接受或回调过滤。覆盖保护只通过 `cleanForSpeech` 的结果间接用到它（2.6）。线上命中稳定归零后删除这条规则。

### 2.5 Web 端同口径

`packages/dsh-voice-web/src/in-process-agent.ts` 删除自带的 `isAsyncTagOnly`，`toView()`、尾步保护、放手回注与 watcher 多步封存都改用 2.1–2.4 的判据。`packages/dsh-voice-web/src/voice/` 是生成副本，只靠重新同步更新。

### 2.6 "实质正文"是通用的"清洗后可播"

`TurnRouter` 的 `hasSubstantiveText()` 改为 `cleanForSpeech(splitLeadingControlTags(text).body) !== ''`（即仓内已有的 `hasSubstantivePrefix`，`src/control-tags.ts:123-125`）：先剥掉开头最多两轮情绪头与 `[原意: …]`，再做播报前清洗，仍有可朗读正文，才算实质正文。`cleanForSpeech` 本身不剥 `[原意]`，所以不能省略前一步。空白、裸情绪头、裸 `[原意]`、只剩残留标记，一律视为非实质。不做任何标签特判。

已有实质正文时，后续一步若非实质，在三种既有保护范围内不覆盖前文：自发轮、宿主通知拼在正文之后、已有正文是合法任务信封且本轮无新派发。普通前台的覆盖语义不变。

合法 `【TASK_RESULT】` 信封步清洗后仍非空，不得被判成非实质。Web 的尾步保护与 watcher 多步封存用同一判据（先剥控制头，再清洗）。

### 2.7 v3.3 增补（v3.4 U2 拔除静默裁决；v3.5 U3 彻底删除字段）：本轮已消耗与目标判据

- 本轮已消耗（A-S2.8；U2 拔除投递静默裁决，U3 彻底删除字段）：A-S2.8 曾在仓根 `AgentReplyView`、仓根 `AskResult`（管道字段）与 Web 视图引入可选字段 `asyncConsumedInTurn?: true`，并让 Live、Cascade、Web 三条流水线据此走 `silent: true` 静默收编。U2（[ADR-0011](0011-unified-outbox-playback-settlement.md)）已拔除该投递静默裁决：`DshSession.ask` 与 `AskResult`（`src/session.ts`、`src/session/types.ts`）不再产出该字段；`LiveOrchestrator` 与 `CascadeLedgerBridge` 不再据此给后台任务置 `silent: true`，`fallbackDsh` 在 Omni 零音频或早段打断时仍必须非静默收编，并保留 2500 ms 兜底 / Phase B 播报，绝不静默漏播。U3 进一步从仓根 `src/providers.ts` 的 `AgentReplyView` 与 Web `packages/dsh-voice-web/src/in-process-agent.ts` 彻底删除该字段，Web 的 `consumedInTurn` / `allLegalTargetsConsumedInTurn` 判据一并删除；全仓不再保留该字段，根管线与 Web 任何收编路径**严禁**再读取或重新引入。
- 合法宿主目标单一判据（A-S2.9）：`src/session/types.ts` 新增导出 `isLegalHostAsyncTarget(target)`：`targetId` 去空白后非空，且 `kind` ∈ `{'job', 'continuable_subagent'}`。`src/agent.ts`、Live 与 Cascade 的目标判定一律改用它，不再各自抄一份条件。
- 自发轮纯控制头合并（A-S3.7）：自发轮多步合并时，情绪头与原意头同等对待。某步只有控制头、没有正文时，该步并入下一步，不得被下一步整条覆盖。例：`'[开心]'` → `'天气晴'` ⇒ 播报情绪为开心、正文“天气晴”。Web watcher 多步封存同一语义。

## 3 不选的做法

| 方案 | 为什么不选 |
|:--|:--|
| 保留 `[ASYNC]` 作为"结束本轮"指令 | 绑定已不读它，它只剩制造假成功、假失败和流水线分叉 |
| `asyncDispatched` 定义为"有目标且无正文" | 字段名是"已派发"，语义却变成"静默移交"；调用方用它判断有没有派发会出错 |
| 另加 `hasHostDispatches` 布尔，保留旧字段旧语义 | 又多一个真源 |
| 给 `DshSession.ask` 加"允许空答"选项 | 回调轮不走 `ask`；前台、后台工人与续作都不需要合法空答（续作成功时宿主目标非空，本就不抛 `empty_answer`）。已裁定不加 |
| 完全不清洗残留标记 | TTS 会念出 "ASYNC"，句中残留今天就会被念出 |

## 4 后果

- 只调了同步工具、正文却写了标记的轮次，不再被误判为异步移交。
- 宿主漏发目标事件的轮次，从静默成功变成显式失败。这是预期变化，日志可见。
- 续作不再因正文不是标记而写假失败，减少重复投递。
- Cascade 下有目标且有正文的回复会被正确收编，不再悬空或被当成同步完成。
- 改 `mcp/profile.cordis.yml` 或 `mcp/mcp-subagent-guard.mjs` 后，要重跑 `npm run install-profile` 才会生效。
- 已知取舍 K6（v3.3，混合轮可能重复播报）：切片 C1.1 只落地持久化认领原语，**本片没有前台认领调用方**；Neon C1 片 2–4 已由 [ADR-0011](0011-unified-outbox-playback-settlement.md) 正式暂停 / 替代，`claimAttemptSpeech` / `attempt.speech_claimed` 冻结为历史 WAL 回放兼容，**不再有「后续片 2a/2b/3 调用」的路线**。生产唯一入队写路径是 `announce.enqueued`；`speechEnqueued` 只表示结果已进入投递系统（入队防重），绝不解释为「用户已听到」。因此已念目标在混合轮仍可能兜底一次（at-least-once，允许适度重复）；U2（[ADR-0011](0011-unified-outbox-playback-settlement.md)）已拔除 `asyncConsumedInTurn` 的静默裁决：`DshSession.ask` 不再产出该字段，`LiveOrchestrator` 与 `CascadeLedgerBridge` 不再据此置 `silent: true`，混合轮一律按非静默收编（允许重复、绝不漏播）；U3 已把 `asyncConsumedInTurn` 从仓根 `src/providers.ts` 与 Web `in-process-agent.ts` 彻底移除，不再保留该字段或遗留清理项。待播判定与压缩 INV-4 共用 `isAttemptSpeechPending`（`compact()` 必留只用缺省三参口径）；Phase B 入队按「参数校验 → 幂等键（同键同 refs 返回原公告）→ `requireUnclaimed` 硬闸」执行，已认领抛 `SpeechAlreadyClaimedError` 且零 WAL；`recordResult` 默认路径遇已认领自动降级为只写 `attempt.result`，幂等键冲突不阻止该降级；合批预检、未认领兄弟的 Phase A 形状与整批单兜底计时器行为不变。前台复述或逐字相同文本自 U1 起**不再核销** Outbox / 任务投递态，投递只由带明确身份的播放结算或显式用户控制推进。`consumedInTurn` / `claimScope` 等旧认领机制已删除。
- 已知问题，不在本决策内修：原生任务执行终态为 `completed`，且既无缓存进度也无可用 `detail` 时，原生回退计时器被清；若之后回调轮正文为空，任务会一直等不到正文。与本决策无关（现状下回调回 `[ASYNC]` 结果相同），无运行时复现。只记录，等线上日志或回放抓到真实样本再开票。
