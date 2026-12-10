# 设计草稿：单一对话日志（暂不实现）

> 状态：**草稿**。第 4 步只要求「留一页，不做」。
> 相关代码：`src/fronted-agent.ts`（旧非流式装配的 L1 窗口）、
> `src/pipelines/cascade-agent.ts`（Pure Cascade 的 L1 窗口，与前者同形但各一份）、
> `src/session.ts`（L2 会话）；对齐报告见 `../fsm-align-report.md`。
>
> 范围：下文的 L1/L2 双通道只描述「文本快车道 + dsh」。`VOICE_PIPELINE=live` 不走这条：
> 前台是 Omni，事实账是 `LiveSessionState` 的 `LiveTurnRecord`（`rawAsr` /
> `canonicalUser` / `assistantSpoken` / `lane`）。统一日志若要覆盖 live，得把它一起算进来。

## 问题

两条通道各有一份对话历史，靠**拼接**保持一致：

| 方向 | 机制 | 代价 |
|---|---|---|
| L1 → L2 | `pending` 随下一次真正需要 dsh 的轮次当 `note` 送出，先抄进 `sentPending` 再从 `pending` 拿走。只有 `rememberDsh`（dsh 答完且这一轮被采用）才清空 `sentPending`；这一轮被掐掉（`cancelInner`：快车道胜出）或下一次 `startInner` 发现上一批没被采用时，整批放回 `pending`。`fronted-agent.ts` 与 `cascade-agent.ts` 同形。生产默认 `FAST_LANE_KEEP_TURNS=0`，不按计数强制委派（类里缺省 4 只给直接构造/测试） | 注记不是用户原话；未确认就清掉，那几轮会从快车道窗口和 dsh 会话里一起消失。配了 `KEEP_TURNS>0` 才会为「刷上下文」多委派一次 |
| `pending` 上限 | `pendingCap = max(8, keepTurns > 0 ? keepTurns * 4 : 16)`（`keepTurns=0` 时是 16 轮）。轮数超过上限就丢最旧的一对，并落 `agent.trim`：`dropped_turns` 是累计丢掉的轮数，`cap_turns` 是这个上限 | 静默丢上下文，dsh 以后看不到那几轮 |
| L2 → L1 | dsh 的回复经 `rememberDsh()` 进同一个 prompt 窗口；窗口按整对保留最近 8 条 messages（≤800 字） | 更早的 dsh 发言 L1 看不到 |
| L1 → L1 | 快车道自己的回答也进同一个窗口，裁剪同样按整对 | 裁剪掉的历史只能靠委派让 dsh 知道 |

三套东西合起来能跑，但每次「谁该知道什么」都要现场推一遍，而且**顺序**要靠
`pending` 的时机保证（旁白插进来就可能因果倒置）。

## 目标

一份 append-only 的对话日志：

```
{ seq, at, lane: 'L1' | 'L2', role: 'user' | 'assistant', text, ticket?: {no, gen} }
```

- 两条通道**都写**，写完不可改；`seq` 单调递增
- L1 取最近 N 条做提示词窗口；L2 继续用自己的会话，日志只作对账
- 旁白、后台汇报也进日志（`lane: 'L2'`），带起始 `seq`

## 为什么现在不做

1. **dsh 的会话审计不能拆**：它按完整会话事件落盘，SDK 运行时只暴露
   `session/prompt` / `session/event`（外加 cancel / resume 等 RPC），没有「导入一段
   历史」的接口。而且现在会用 `session/fork` 撤回双轨幽灵轮：fork 之后 L2 的 session id
   会变、旧会话仍留在磁盘；`RollbackOutcome` 还有 `unknown` / `pending`，此时连「上一轮
   在不在 dsh 历史里」都没有定论。要共享就得在 L2 侧再维护一份，两边一旦不一致更难查。
2. **收益不明确**：窗口 + `pending` 已覆盖实测出现过的场景；真正缺的是「更早的
   dsh 发言」，而那种问题直接委派就好（约 700 ms）。
3. **维护成本**：多一份要落盘、裁剪、迁移的状态，一个人维护不划算。

## 如果以后要做

1. 先加**只读**日志：L1 / L2 都往 `conversation.jsonl` 追加，谁都不改历史。
   - **部分已落**（2026-11-18，`e1c3d6a`）：档案里已经有 L1 的**只读**痕迹 ——
     `agent.ask`（全量 messages，含历史窗）、`agent.done`（模型原文）、
     `turn.end.said`（实际播出的话）、`receipt`（回执）。读法是 `scripts/said-audit.ts`。
   - **仍缺的**：没有统一的 `seq`、L2 的回复不在这份里（在 dsh 自己的 session log，
     而 fork 后这个 log 会换前缀）、Pure Live 的 `LiveTurnRecord` 也不在这份里，
     也没有一份给 L2 读的日志。所以这一步只到了「能事后对账」，没到「能重建上下文」。
2. L1 的窗口改成从日志取（语义与现在的 `history` 一致）。
3. 观察一段：日志与 dsh 自己的会话是否一致；不一致先修对账，别急着让 L2 读日志。
4. 最后才考虑让 L2 从日志重建上下文 —— 那一步要 dsh 支持导入历史
   （`session/prompt` 之外还得有 `session/import` 之类），属于上游改动。

## 判定标准（什么时候值得做）

- L1 因为「看不到更早的 dsh 发言」而委派的轮次 > 10%
- 或者出现「旁白与用户话因果倒置」的真机事故

两个条件都不满足时，保持现状。
