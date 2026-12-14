# ADR-0009 续播双上下文：剩余正文不再按转写逆向裁切

- 状态：已落地（2026-12-10 按代码核对）；§2.4 基于 2-gram 的 `foregroundCoveredRemaining` / `mark_source_covered` 前台覆盖判据已由 [ADR-0011](0011-unified-outbox-playback-settlement.md)（U1/U2）停用并从 `src/pipelines/live-session-store.ts` 移除，其余双上下文续播、停顿边界与打断续话机制继续生效。
- 关系：补 [ADR-0004](0004-flattened-pipelines.md) 的播报空窗：打断之后「接着说什么」由本决策定义。不改 [ADR-0006](0006-ledger-v2-outbox-correlation-compaction.md) 的 `early` / `substantial` 分级，也不改 `announceId` 与 `remainingText` 的字段身份。`remainingText` 的**内容**不再被跨文本对齐切短。
- 实现：`src/speech-residue.ts`、`src/persona.ts` 的 `buildLiveReportPrompt`、`src/pipelines/live-orchestrator.ts`；`src/pipelines/live-session-store.ts` 的 `foregroundCoveredRemaining` 已由 ADR-0011（U1/U2）移除（见 §2.4）。

## 1 背景

后台结论是 dsh 写的全文，omni 念出来的是自己的转写，两者用词对不齐。旧的续播试图把转写逆向对齐回原文，再用标题、序数、引号和 bigram 切出「还没说的尾巴」。切错就把后半段弄丢，或把已听过的句子再切进去。

打断时真正知道的只有媒体时间：这段转写对应的音频放了多久。已听内容应该记在投递记录上，下次开口把「已经听过」和「完整待播」一起交给同一副嗓子，而不是先在本地把全文切成残句。

## 2 决策

### 2.1 `speech-residue.ts` 只做确定性文本

该文件不再导出跨文本残留切分。现行导出是：

| 函数 | 作用 |
|:--|:--|
| `clipTranscriptByPlayback` | 只裁 **omni 自己的** `transcript`。`spokenMs <= 0` 或转写为空白则返回空串。不读原文 |
| `collectAlreadyHeard` | 按时间顺序收集 `interrupted` 且 `progress !== 'none'`、`spokenText` 非空白的片段。相邻重复去重，用 LF 拼接。默认最多 `DEFAULT_MAX_ALREADY_HEARD_CHARS = 600` 个码点，超出留尾部 |
| `splitSpeechSentences` | 按 `。！？；` 与换行切句 |
| `normalizeForCoverage` | 全角 ASCII 转半角、中文数字转阿拉伯数字、转小写、去掉非字母数字，供两侧对称比较 |

`clipTranscriptByPlayback` 同时用两个下界，取更短的那个：

- 比例：`spokenMs / effectiveTotalMs`。调用方给了 `totalMs` 时，有效总长是它和「转写长度 / 语速」里较大的一个，避免总长被报低后高估已播。默认语速是 `TTS_CHARS_PER_SEC`（`src/interrupted-tail.ts` 中为 `4.8`）
- 保守语速：`CONSERVATIVE_CHARS_PER_SEC = 4.5` 字/秒

### 2.2 打断落账不切待播正文

`speakBackgroundReport` 在有声打断时：

- `spokenText` 写入 `clipTranscriptByPlayback` 的结果；0 字节点节不写入已听前缀
- `remainingText` 写入这次拿去念的完整正文（Outbox 里已有的 `remainingText`，否则是条目原文）

预裁过的旧账（`remainingText` 非空且不等于 `payload.speech`）不再把历史 `spokenText` 当成双上下文里的「禁止重说」。`isPreSlicedRemaining` 为真时不累计 `alreadyHeard`。

### 2.3 续播提示是两段上下文，不是一段尾巴

`shouldUseResumeLeadIn` 只看历史实播：至少有一次 `interrupted` 且 `progress !== 'none'`，并且已经累计到已听文本，或历史上有过 `resumed` 记录。0 字节、`progress === 'none'` 的打断本身不打开导语。

`buildLiveReportPrompt` 在 `resumeLeadIn === true` 时：

- `alreadyHeard` 非空：要求先用「接着刚才说」开头；提示里并列「已经听过（禁止重说）」和「完整待汇报内容」。禁止重说的是已听段，要讲的是完整正文里还没讲到的部分
- `alreadyHeard` 为空：仍然用「接着刚才说」开头，但正文栏是「剩余内容」，没有「已经听过」那一栏

普通首播（`resumeLeadIn` 不为真）不说「接着刚才说」，并禁止复读其它问题的答案或替未出现的问题补「没查到」。

### 2.4 前台是否已经讲完，曾是覆盖判定，不切正文

> 注（[ADR-0011](0011-unified-outbox-playback-settlement.md) U1/U2）：本节基于 2-gram 的 `foregroundCoveredRemaining` / `mark_source_covered` 前台覆盖判据已停用，并已从 `src/pipelines/live-session-store.ts` 移除；投递状态只由带明确身份的播放结算或显式用户控制推进。以下保留为历史描述，其余双上下文续播、停顿边界与打断续话机制继续生效。

`foregroundCoveredRemaining` 曾用归一化后的整段 2-gram 判断前台这轮是否已经把剩余正文讲完，用来决定还要不要再播。它不写回 `remainingText`。门槛曾是代码里的这些数：归一化后前台不足 8 个码点则否；命中不足 3 或不足剩余 bigram 的 `0.50` 则否；剩余正文里有至少两句实质句（归一化后至少 4 个码点）时，两句必须都达到 `0.35`，更多句则至少 `ceil(句数 * 0.60)` 句达到 `0.35`。短回答只覆盖其中一句不算整段讲完。

`LiveOrchestrator` 当时在此之外还有一条补充（已随 ADR-0011 §6.2 的纯文本核销清理一并删除）：非预裁公告上，已听前缀单独没盖住全文，但「已听前缀 + 本轮前台」（前台至少 8 个归一化码点）盖住了，也视为补播完毕。

## 3 不选的做法

| 方案 | 为什么不选 |
|:--|:--|
| 继续用转写把 dsh 原文切成「未播尾巴」再交给 omni | 两份文本不是同一份字。切点一错，WAL 里的 `remainingText` 就永久缺段 |
| 0 字节打断也记一段已听、并加「接着刚才说」 | 一个音都没出去。导语会让模型以为前文已经讲过 |
| 删掉一切 2-gram | 续播提示本来就不靠它切正文。前台代播是否覆盖整段剩余的 2-gram 判据已由 ADR-0011（U1/U2）停用并移除；投递只认播放结算，不再用短回答近似整段已播 |

## 4 后果

- 新打断的 `remainingText` 保持完整待播正文，已听片段在 `spokenText` 里按媒体时间累计，默认 600 码点封顶。
- omni 续播看到的是「禁止重说的已听转写」加「完整待播」，不是本地切好的半句。
- 旧 WAL 里已经被预裁过的 `remainingText` 不会被当成新的双上下文前缀。
- 计划里「`alreadyHeard` 为空就不加『接着刚才说』」与现行提示不一致：导语由 `resumeLeadIn` 决定；空的已听段只是少了「已经听过」那一栏。
- `speech-residue.ts` 不再包含 `computeSpeechResidue` 一类逆向切分。覆盖判定的 2-gram 已由 ADR-0011（U1/U2）从 `live-session-store.ts` 移除。
