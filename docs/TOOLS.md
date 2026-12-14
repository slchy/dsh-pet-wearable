# 项目脚本标定

仓库里 `scripts/` `bench/` `tools/` 加起来几十个脚本，每个都只回答一个问题。
这份文件干三件事：

1. **路由**：手上有个问题，该跑哪一个（§1）
2. **口径归属**：一个数字只允许有一个实现，别处必须复用它（§2）
3. **标定值**：跑对了应该看到什么数量级（§12）

## 0. 四条硬规矩

> **口径、原则、改动流程以 [`QOS.md`](./QOS.md) 为准。** 这份文档管的是「跑哪个脚本」
> 和「档案字段是什么意思」；「该信哪个数字」在 `QOS.md`。

**① `p50` / `p90` 不加限定 = 「闭嘴 → 出声」。** 这是项目级约定，唯一实现是
`src/latency-report.ts` 的 `firstWordMs`（① + ② + ③）。其余一律不许裸叫 p50：

- 单段说全名：「③ p50」「① p90」；或者干脆说「③ 该段中位」
- 模型层（`bench/fast_lane`）只能说「**模型首字** p50」—— 它少了 ASR、判停、TTS 三段
- 真机 mSBC 与 bench PCM16 不可比；只有同一条路径的改前/改后才可比

**② 先查 §1，再动手。** 手搓一个新脚本去算已有的口径，是本仓最常见的自伤 ——
算出来的数字通常还错（§13 第 1 条就是活例）。

**③ 新探针一律放 `bench/`。** 部署边界以 `tests/deploy-boundary.test.ts` 为准：
根测试只能引用 `src`、`mcp`、`tools`、`tests`、`scripts`，以及
`package.json`、`tsconfig.json`、`README.md`、`docs/TIME-KNOBS.md`。
`bench/` 与 `packages/` 不在清单里。往 `scripts/` 里塞一次性探针，等于把它推上生产服务器。
部署脚本本身不在本公开仓。

**④ 每个事实只有一个源，观测工具自动去那儿取，绝不复制。** 复制一份 = 多一份要维护，
而且两份的时钟对不上（dsh 的日志是 epoch ms，我们的档案是相对会话开始的毫秒）。

| 事实 | 唯一源 | 谁去取 |
|---|---|---|
| ①②③④ 分段、停嘴时刻、缺仪表 | 本仓会话档案 `events.jsonl` | `latency-report.ts` |
| 状态轮转、插话有没有停音频 | 同上 | `fsm-trace-check.ts` |
| 一轮内部（step / 工具调用 / reasoning） | **dsh 自己的 session log** | `dsh-timeline.ts` |
| 后台作业 / 子代理的状态转移 | **同上**（`job/registered`、`job/settled`、`subagent/catalog`） | 同上 |

最后一行是重点：**dsh 的日志已经够全了，不要往档案里再抄一遍 `job.*`**。
`dsh-timeline.ts` 靠 `turn.end.dsh_session` 自动定位那份日志，并把两份按同一时间轴摆好
（找不到 id 时退回「时间重叠最多 + 轮次数对得上」的那个）。

一把梭：`node scripts/observe.ts <会话目录>` —— 依次跑分段、审计、dsh 对齐，
头部先列这场会话有哪些源可用。缺源就说缺源、跳过那一段，**不拿别的源里的数顶上**。

---

## 1. 路由表：我要回答什么 → 跑哪个

| 我想知道 | 跑这个 | 读什么 |
|---|---|---|
| **一场会话的全部事实**（分段 + 审计 + dsh 内部） | `scripts/observe.ts <档案目录>` | 三节输出；头部先列有哪些源可用 |
| 一轮卡在哪、用户等了几秒 | `scripts/latency-report.ts <档案目录>` | ①②③ 分段 + 首字 p50/p90 vs 预算 |
| **该治哪一段**（谁占大头、p90 是谁顶上去的） | `scripts/latency-attribution.ts <档案目录>` | 各段份额、③ 内部拆分、超预算轮次逐条 |
| 这条链有没有一处不符合设计 | `scripts/fsm-trace-check.ts <档案>` | 违规列表（退出码 0/1；用法/读文件错误 2） |
| **这条会话跑的是哪条管道、为什么快车道没接上** | 启动日志第一行（`pipeline-mode` 打出 mode 与理由）+ [`src/pipeline-mode.ts`](../src/pipeline-mode.ts) | `VOICE_PIPELINE` 是否显式、`live` 缺 key 会直接抛错；`live` 下 `FastLlmClient` 根本不建 |
| **判定逻辑改了以后历史档案还认不认**（听到多少 / 少听没少听 / 该不该回注） | `scripts/kernel-replay.ts <events.jsonl>` | 逐轮 kernel 裁决 vs 档案里 `turn.end` 记的；有分歧退出码 1 |
| **状态机还有没有走不到 / 走错的边** | `npm run verify:formal`（`tests/fsm-verify.ts` + `tests/backchannel-verify.ts` + `tests/announce-fsm-verify.ts`） | 36 配置 / 330 转移的穷尽探索（INV1–INV10 + P1–P5）+ 22 条 `isBackchannelOnly` 用例 + `AnnounceFsm` / 决策函数穷举（INV-A1..A9 + INV-S1-5 + INV-S7-1..3）；退出码 0/1 |
| `dsh` 内部那几秒花在哪 | `scripts/dsh-timeline.ts <会话目录>` | Miai 档案与 dsh session log 同轴 |
| 「开跑→首块」是模型的锅还是 TTS 的锅 | `bench/tau2/reply_breakdown.py` | `dsh_ms` vs `tts_first_ms` |
| 改了一行代码，端到端快了没有 | `bench/replay/run.py`（同一份真机音频） | 同口径前后对比。比对器单测是 `bench/replay/baseline.test.ts`，进 `npm run test:bench`，不进 `npm test` |
| **live 管道离线 55 轮（11 场）语料准不准、护栏有没有破** | `bench/eval/`：`node bench/eval/score.ts --compare <基线> <候选>` | S1–S4 与首字延迟。快照 `bench/eval/baseline/20261124-live-v1-wave-ab.json`。单测 `npm run test:bench`；连同 `npm test` 与 web 用 `npm run test:all` |
| 不接眼镜、全自动跑几条话术 | `bench/e2e/run.py`（手机当喇叭+话筒） | 说完→首音 / 通过与否 |
| 声学判停为什么不敢收 | **档案里的 `judge.decide`**（线上就有，最省事）；要离线复算才用 `bench/latency/probe-turnjudge-silence.py` | 每次决定的 `p` + 等待；② 的成因 |
| 换个判停阈值/延长次数会怎样 | `bench/latency/probe-turnjudge-silence.py --curve START:END:STEP` | p 随尾部静音怎么变 |
| CosyVoice 首包多少 / 要几个字才开跑 | `bench/latency/probe-cosyvoice-firstbatch.mts` | 首批字数 × 首块时间 |
| 快车道会不会答错本该交给 `dsh` 的 | `bench/fast_lane/run.ts` | 误拦截率（>0 退出码 1） |
| 换哪家快模型首字更短 | `bench/fast_lane/probe_models.mjs` | 逐模型首 token |
| ASR 握手 40000002 / 权限到底缺哪个 | `scripts/nls-check.mjs` | 各接口交叉验证 |
| 上行音频被切碎了没有 | `scripts/env-dump.py <uplink.pcm>` | 逐窗能量包络 |
| 识别出字速度合理吗（幻觉判据） | `scripts/speed-check.py` | 字/秒（中文 3–5，>8 可疑） |
| 判停 / VAD 阈值该取多少（底噪离人声多远） | `node scripts/calibrate.ts <a.wav> [...]` | 逐秒概率分布 + 10 个阈值下的判停点；底噪段与人声段的概率差就是余量 |
| 上行 mSBC 损失了多少高频 | `scripts/hf-compare.py` | 对下行 24 kHz 比频谱斜率 |
| 云端链路通不通（不碰真机） | `tools/fake-phone.ts`（带音频的整条链路）/ `tools/fake-v2-device.ts`（拍照与电量） | 都是 v2：退出码 0 = 握手成功且收到下行（fake-phone 看 Audio/Pong/Call，fake-v2-device 看能否回图） |
| τ² 任务跑得好不好 | `bench/tau2/run_voice.py` | reward + 时序审计 |

---

## 2. 口径归属：一个数字只有一个实现

**档案分段（① ② ③ ④）**

| | |
|---|---|
| 唯一实现 | [`src/latency-report.ts`](../src/latency-report.ts) 的 `computeTurns()` |
| CLI | `node --experimental-strip-types scripts/latency-report.ts <档案目录> [--all]` |
| 测试 | [`tests/latency-report.test.ts`](../tests/latency-report.test.ts) |

```text
gate.close ──①──▶ asr.sentence ──②──▶ turn.start ──③──▶ tts.first ──④──▶ turn.end
```

- ① `silenceToAsr` = `asr.sentence.t − (gate.close.t − gapMs)`
  **别直接减 `gate.close.t`。** 能量门要等 `gapMs`（真机 2.0–2.1 s）走满才记，
  而 `asr.sentence` 常常记在它**之前** 300–400 ms。
  - ① 再拆两段：**①a `stopToCommitMs`** = 停嘴 → `asr.commit`（我们这侧封段，
    粒度是**上行包长**：75 ms 包实测 33–127，20 ms 包 19–39）；
    **①b `commitToFinalMs`** = `asr.commit` → `asr.sentence`（ASR 那侧）。
    `① = ①a + ①b` 逐轮成立。见 `docs/QOS.md` §2.5。
  - **一句可能配到多条 `asr.commit`**：`maybeCommit` 只保证「同一段语音封一次」，封段
    之后又来了有声帧就会再封（真机实测 0/14、2/18、6/30）。这时 ①b 说不清该从哪条算，
    记 `null`，条数在 `commitCount`，`--standard` 末尾单列一行「封段次数」。
    ①a / ① 不受影响。
  - **坏样本有两条判据**：`① < 0`（门配到了上一段语音）、`① > gapMs`（门落在定稿
    之前 = 抓到本句之外的门）。两条都会把 `firstWordMs` 降成 `null`。
- ② `asrToTurn` 定稿 → 开跑（同进程排队 / 等判停收口）
- ③ `turnToAudio` 开跑 → 首块音频。**含 `dsh` 模型首字**，不是纯 TTS
- ④ `playbackMs` 播放，不算延迟
- `firstWordMs = ①+②+③` = **闭嘴→出声** = 项目 p50/p90 指的那个数，预算 `FIRST_WORD_BUDGET_MS = 1200`
- `bench/eval/score.ts` 的延迟护栏调用同一对 `computeTurns()` / `summarize()`，不另写分位

P90 用**线性插值**（`percentile()`），不是最近秩 —— 两者在 6 个样本上能差 40 ms。
所以别在别处重写一遍统计（`summarize()` 是唯一实现）。

**状态轮转与时序审计**

| | |
|---|---|
| 唯一实现 | [`src/fsm-trace.ts`](../src/fsm-trace.ts) 的 `checkTrace()` |
| CLI | `node --experimental-strip-types scripts/fsm-trace-check.ts <events.jsonl｜档案目录> [...]`（`--json` 给脚本吃） |
| 测试 | [`tests/fsm-trace.test.ts`](../tests/fsm-trace.test.ts) |
| 预算 | 单轮 `45 s`、停嘴→首块 `15 s`、插话后 `audio.stop` 必须落在 `±500 ms` |

状态白名单直接照抄 `DialogFsm` 的调用点。加一条转移必须同时改
`ALLOWED` 和它的测试 —— 目前 `speaking → thinking` 只有 `receiptEnded()`
一个来源（委派轮回执出声，见 `DialogFsm` 顶部约束 1）。

**「用户听到多少 / 少听没少听 / 该不该回注」**

| | |
|---|---|
| 唯一实现 | [`src/engine-contract.ts`](../src/engine-contract.ts) 的 `outcomeOf()`（口径）+ [`src/kernel.ts`](../src/kernel.ts) 的 `step()`（谁该结算、什么时候结、回注口气） |
| CLI | `node --experimental-strip-types scripts/kernel-replay.ts <events.jsonl>`（历史档案离线 reduce，与 `turn.end` 对账） |
| 测试 | [`tests/engine-contract.test.ts`](../tests/engine-contract.test.ts)、[`tests/kernel.test.ts`](../tests/kernel.test.ts)、[`tests/kernel-effects-wiring.test.ts`](../tests/kernel-effects-wiring.test.ts)（含"摘掉端口之后一条 `audio.stop` 都不发"的反证） |

**尺子是媒体时间，不是墙钟**：`heard = min(total, elapsed, sentMedia)`。
`elapsed` 是物理上限（声音播不了比实时快），`sentMedia` 是已送达上限（字节 / 采样率）。
`stale`（控制面，票据比对）与 `truncated`（内容面，媒体游标）**分属不同正交区域**，
不许合成一个变量 —— 真机 `20261123-002440` 第 3 轮「19.44 s 正好播完、用户 26 ms 后开口」
就是 stale 但没少听，该回注记忆。

**回注口气也是内核算的**：`settleTurn` 同时给出 `inject ∈ {spoken, unspoken, none}` ——
`none` = 用户少听了一段（不回注）；`spoken` = 播完了且念出去了；`unspoken` = 播完了但
一个字都没念出去（`audio_s=0`，照样要回注：`053719` 第 2 轮的《其主之声》就是这么丢的）。
执行层**照单执行**，别自己按 `audioBytes === 0` 再判一次。

**`dsh` 内部耗时**

| | |
|---|---|
| 唯一实现 | [`scripts/dsh-timeline.ts`](../scripts/dsh-timeline.ts) |
| CLI | `node --experimental-strip-types scripts/dsh-timeline.ts <会话目录> [--dsh-root ~/.dsh/sessions] [--verbose]` |

**τ² 侧的分段**（`bench/tau2/segment_split.py`）是**另一套实现**，因为它多一段
客户端首帧、锚点是客户端打点而不是 `gate.close`。两套不能混着比。

---

## 3. 延迟与分段

| 脚本 | 作用 |
|---|---|
| `scripts/observe.ts` | **单入口**：分段 + 审计 + dsh 对齐，头部列出这场会话有哪些事实源可用 |
| `scripts/latency-report.ts` | 档案 → 逐轮 ①②③④（**分段口径的唯一实现**）。加 `--standard` 出标准三表：按车道 / 按判停是否等待 / 按台词类别。报告末尾另给 `事件循环  本轮最大停顿 中位 / p90 / 最大`（`turn.end.loop_max_ms` 汇总；档案缺这个字段时不出这一行） |
| `scripts/fsm-trace-check.ts` | 档案 → 状态轮转违规 |
| `scripts/dsh-timeline.ts` | Miai 档案 × dsh session log 同轴对齐（**一轮内部/工具/作业的唯一源**） |
| **`scripts/partial-timeline.py`** | partial 时序：投机到底能提前多少。给三个覆盖口径、按句长分组，`--asks` 直接对 `agent.ask` 的实际发出账 |
| **`scripts/silence-runs.py`** | 封段统计：句内静音段长度分布 + **当前实际门槛**（「等一整包」）作为基线，再按 75/50/25 ms 包长模拟各门槛会误封多少次、封段能提前多少 |
| **`python scripts/time-knobs.py --check`** | **L1 跨参数不变量**（17 条，见 `scripts/time-knobs.py` 的 `INVARIANTS`）：改一个数会不会静默让另一个模块失效。进 `npm test`（`tests/qos-invariants.test.ts`） |
| **`python scripts/sample-size.py`** | **要多少遍回放才有显著性**：从现有回放档案量出「测试-重测噪声」，算出两侧各需几遍才能判出 Δ ms。口径见 `QOS.md` §6.4 |
| **`npm run mutate`** | **测试有效性**：当前清单 13 个必杀变异体 + 1 个对照组（改判据/改门槛/换分位算法；以 `python scripts/mutation-check.py --list` 为准），要求 13/13 全杀、对照组存活。**不能与其他测试并行**（它会改写 `src/`） |
| **`python bench/replay/run.py --baseline <json>`** | **L3 回放基线**（回放 vs 回放）：超容差 exit 1。`--baseline-save` 更新基线。判据见下方 §3.1 |
| **`scripts/time-knobs.py`** | **时间参数总表生成器**：从源码扫出所有旋钮与常量，输出 `docs/TIME-KNOBS.md`。`--write` 写回；`--prod .env` 对照线上、标出默认值差异。五列：默认值 / 时钟（音频 or 墙上）/ 持有者 / 被谁遮住 / 上限。**改了旋钮忘了重新生成会测试红灯** |
| `bench/tau2/segment_split.py` | 客户端打点 + 档案，五段（含 ⑤TTS首块→客户端首帧） |
| `bench/tau2/lat_summary.py` | 合并 `/tmp/tau2-lat-*.json` 出 p50/p90/p95，折真机体感 |
| `bench/tau2/reply_breakdown.py` | ③ 拆成模型侧 `dsh_ms` 与 TTS 握手 `tts_first_ms` |
| `bench/tau2/open_latency.py` | 按答复长度分桶看「τ² 任务是不是让模型开口更晚」 |
| `bench/latency/probe-single-turn.mjs` | 起生产形态服务端跑一整轮，读档案 —— 本地没有 Smart Turn 模型时②只作参考 |
| `bench/latency/analyze-real-archive.mjs` | 真机档案速览（含「等关门」列）。**只用于看 ②，段口径以 `latency-report.ts` 为准** |

`bench/latency/` 下其余探针按主题分见 §5（判停 / realtime ASR）、§5.2（韵律）、§6（TTS）、§9（dsh fork）。

### 3.1 延迟回归的四层闸门（实现细节）

分工与「红了意味着什么」在 [`QOS.md`](./QOS.md) §6.2。这里放**怎么跑、判什么、容差怎么来的**。

**L1 跨参数不变量** —— `python scripts/time-knobs.py --check`（进 `npm test`）

数值**从源码扫**（不是文档抄的），扫不到就报「缺参数」。当前 `INVARIANTS` 共 **17** 条
（名字与 `scripts/time-knobs.py` 逐字相同）：

| 关系 | 违反后的后果 |
|:---|:---|
| `DEFAULT_SPECULATE_MS` ≤ `DEFAULT_PAUSE_DETECT_MS` | 判停预跑抢在投机前面起跑，投机那 100 ms 的提前量白丢 |
| `VOICE_STT_COMMIT_MS` ≥ `VOICE_COMMIT_MS` | ASR 封段早于 omni 车道起跑，两路时序倒挂 |
| `DEFAULT_BROWSER_STT_COMMIT_MS` ≥ `VOICE_COMMIT_MS` | browser 档案同样倒挂 |
| `TURN_JUDGE_WAIT_BUDGET_MS` ≥ `TURN_JUDGE_EXTEND_MS` | 预算比一拍还短，等于没有预算 |
| `TURN_JUDGE_SEQUENCE_BUDGET_MS` ≥ `TURN_JUDGE_WAIT_BUDGET_MS` | 序列预算低于普通等待预算，序列豁免失效 |
| `TURN_JUDGE_MAX_OPEN_SILENCE_MS` ≥ `VOICE_OPEN_QUIET_MS` | 开轮静音门槛永远够不着，只能撞上限放行 |
| `DEFAULT_ASR_PREROLL_MS` ≤ `DEFAULT_GATE_PREROLL_MS` | ASR/Omni 预卷长过能量门滑窗，尾部没有完整预卷可裁 |
| `DEFAULT_MIN_SPEECH_MS` < `DEFAULT_GATE_HOLD_MS` | 最短有效人声不短于能量门保持，正常一句还没攒够门就关了 |
| `DEFAULT_GATE_HOLD_MS` > `VOICE_STT_COMMIT_MS` | 能量门在眼镜 ASR 封段到达前先关门 |
| `DEFAULT_GATE_HOLD_MS` > `DEFAULT_BROWSER_STT_COMMIT_MS` | 能量门在浏览器 ASR 封段到达前先关门 |
| `DEFAULT_GATE_HOLD_MS` > `VOICE_OPEN_QUIET_MS` | 能量门在开轮静音门槛到达前先关门 |
| `DEFAULT_GATE_HOLD_MS` > `TURN_JUDGE_MAX_OPEN_SILENCE_MS` | 能量门在开轮静音上限到达前先关门 |
| `DEFAULT_GATE_HOLD_MS` > `TURN_JUDGE_SEQUENCE_BUDGET_MS` | 序列预算顶过能量门保持，门会先关 |
| `PREWARM_TTL_MS` > `TURN_JUDGE_SEQUENCE_BUDGET_MS` | 序列句等满预算时预热 task 已过期，要付一次冷启动 |
| `DEFAULT_KEEPALIVE_MS` < `SERVER_IDLE_TIMEOUT_MS`（下界 60 s，上界未测） | 复用到一条服务端已关的连接，那一次请求直接失败 |
| `TURN_JUDGE_MAX_OPEN_SILENCE_MS` ≥ `SEMANTIC_MORE_MIN_WAIT_MS` | 普通静音上限低于语义 `more` 单拍下限，下限永远触顶 |
| `TURN_JUDGE_SEQUENCE_BUDGET_MS` ≥ `SEMANTIC_MORE_SEQUENCE_WAIT_MS` | 序列预算低于语义 `more` 序列单拍等待 |

其中 `DEFAULT_MIN_SPEECH_MS = 120`、`DEFAULT_ASR_PREROLL_MS = 320` 写在 `src/voice-config.ts`；
`VAD_FRAME_MS = 32` 写在 `src/uplink-pipeline.ts`（帧长，不进上面这 17 条比较）。

> 已存在一条**警告**（不是失败）：`DEFAULT_KEEPALIVE_MS = 50 s`（`src/http-agent.ts`，
> `main.ts` 原样传给 `installHttpAgent`）超过 `fetch` 实测验证过的 45 s
> （60 s 是 `https.Agent` 的结果）。真机最大轮间隔 16.7 s 从未触及，所以不拦。

`tests/qos-invariants.test.ts` 里带一条**元测试**：注入一个必然违反的关系，确认检查器
会红 —— 防止它变成永远绿的摆设。

**L2 口径基线** —— `tests/latency-report-golden.test.ts`（进 `npm test`）

合成档案（无真实地址、无录音）→ 逐轮分段 + 三张分组表的数字全部钉死。另有一组
**边界值**轮次（①=0、②=70、合计=2000、只缺 `turn.end`）—— 是变异测试逼出来的：
第一版所有样本都远离判据，于是四个判据改成相邻值都能通过。

**`npm run mutate`** —— 定向变异，当前清单 **13 个必杀变异体 + 1 个对照组**（`python scripts/mutation-check.py --list` 可核对），**要求 13/13 全杀、对照组存活**

2026-11-20 首跑（当时清单 12 个）**7/12**。存活的五个全是真问题，其中第五个是代码 bug 不是测试漏洞：
`usable` 过滤器原本「`firstWordMs` 有值**且** `missing` 为空」，把「只缺 `turn.end`」
的轮次也剔出分母 —— 而 `turn.end` 不影响首字延迟，剔掉是白丢样本。

> **不能进 `npm test`**：它会改写 `src/` 再跑测试，和并行执行直接冲突（首跑就这样撞了）。
> `npm test` 里只留 `tests/qos-mutation.test.ts` 调 `python scripts/mutation-check.py --verify`（只查匹配点，不碰源码），防止改判据后清单静默过期。

**L3 回放基线** —— `python bench/replay/run.py --archive <向量> --baseline <json>`

基线在 `bench/replay/baseline/`，文件名只用时间戳。比对器单测是
`bench/replay/baseline.test.ts`（`npm run test:bench`）。基线文件本身要跑服务器，
不进 `npm test`（`npm test` 只收 `tests/*.test.ts` 与 `tests/contracts/*.test.ts`）。

**比的是回放 vs 回放，不是回放 vs 真机。** 同一份向量：回放 ③ = 648，真机当时 543
—— 回放**更慢**。差的 ~300 ms 在 TTS `setup`（回放 348 常数、真机 54 常数）：回放
轮间没有间隔，预热 task 撞上上一轮合成而排队。

容差是**量出来的**（同代码同调用 `--repeat 3`），不是设计的：

| 字段 | 逐轮跨次极差 p50 | 汇总极差 | 判 |
|:---|:---:|:---:|:---|
| ① 停嘴→定稿 | **280**（p90 1022） | p50 223 | ❌ 不判 —— 噪声 3–5 倍于信号 |
| ② 定稿→开轮 | **2** | p50 2 | ✅ 判 p50（容差 20） |
| ③ 开轮→首块 | 115 | p50 **46** | ✅ 判 p50（容差 120） |
| ③ p90 | — | 13（但第 4 次跑到 +298） | ❌ n≈17 时它就是第 2 慢那一轮 |
| 首/末批文本时刻 | 34 / 64 | — | ✅ 判 p50（容差 100 / 120） |

还判：轮数（±1）、ASR 文本不一致轮数（≤1）、车道（0）。**逐轮一律只打印**。

**L4 探针基线** —— `bench/latency/probe-cosyvoice-feed.mjs`

`base` 60 次 / `live` 80 次。判据：`>1000 ms` 计数 **0**，`p90 ≤ 500`。
要 key + 外网，不进 CI。

## 4. 真机回放与端到端

| 脚本 | 作用 |
|---|---|
| `bench/replay/run.py` | 把某场真机会话的上行音频原速重放，逐轮对比。`--list` 列可回放的场次，`--archive <名字>` 指定 |
| `bench/replay/baseline.test.ts` | L3 比对器会不会漏判 / 误判。进 `npm run test:bench`，不进 `npm test` |
| `bench/replay/client.mjs` | 线协议客户端，自报 `pcm16` 直接送解码后 PCM（回放没有 mSBC 可编） |
| `bench/eval/server.ts` | 隔离沙盒：生产装配 + stub dsh，不碰生产端口、生产 MEMORY、生产档案 |
| `bench/eval/runner.ts` | 按 `manifest.json` 原速推 eval-v1 的 11 场 55 轮 PCM，写出 `run-artifact.json` |
| `bench/eval/score.ts` | 离线准确率 + 延迟护栏。`node bench/eval/score.ts --compare <基线> <候选>`。延迟复用 `latency-report.ts` |
| `bench/eval/score.test.ts` | 打分口径。与 `bench/replay/baseline.test.ts` 一起由 `npm run test:bench` 跑；`npm run test:all` 覆盖根 TS + `bench/eval` + `bench/replay` + web 四套 |
| `bench/e2e/run.py` | 真机全自动：**不接眼镜**，手机当喇叭和话筒 |
| `bench/e2e/synth.mjs` | 在服务器上用线上同一条 TTS 合成「用户会说的话」 |
| `bench/e2e/mictap/build.py` | 打 MicTap APK（手机录 PCM 用；`app_process` 那条路会被 audioserver 静音） |

`bench/jio/test_jio_bench.py`（含 J1 漂移场景与 `assert_installed_profile_synced` 守卫）是 Python 离线单测，不属 `npm run test:all`，单独跑 `python -m unittest bench.jio.test_jio_bench`。

**为什么优先 `replay` 而不是 `e2e`**：`replay` 输入是同一份音频，跨次可比；
`e2e` 每轮内容不同，只能看"通不通"。

**回放的配置是显式的，唯一真相源是向量 `meta.json`**（录那段音频时真生效的 ASR/TTS）。
起 harness 时会先 `. .env`，再用显式 export 盖掉 `MIAI_STT`/`MIAI_TTS` ——
`.env` 里那个 `MIAI_STT=aliyun` 是陈旧值，回放不再依赖它。`MIAI_BENCH_ENV` 只用于
叠加实验自变量，会逐条打进配置表并写进 `out/last.json` 的 `config`；
**跨 ASR 默认拒跑**，必须显式 `--allow-cross-asr`（跨 ASR 时 ① 与逐轮对比都无效）。
详见 `bench/replay/README.md`。

## 5. 判停（TurnJudge 进程内声学判停）

推理默认在**独立 Worker 线程**（`src/turn-judge-worker.ts`）里跑：主线程只把最后 8 s PCM16
拷成 `ArrayBuffer` transfer 过去，Whisper 特征与 ONNX 推理都在 Worker 内完成，
`loop_max_ms` 不再被 ~75–81 ms 的同步推理抬高。`TURN_JUDGE_MODE=inline` 才回退主线程同步
执行（对照 / 紧急回退）；缺省或其它值都按 `worker`。
就绪日志带模式字段：`声学判停  Smart Turn v3.2 进程内 ONNX 已就绪（… ms，Worker 线程，p=…，模型路径）`；
inline 回退时同一位置写 `主线程 inline`。

| 脚本 | 作用 |
|---|---|
| `bench/latency/probe-turnjudge-padding.py` | **窗口怎么裁才是对的**：正样本（真停嘴）与负样本（句内切一刀）× 三种窗口（连续 8 s 滚动 / 按句裁+前补零 / 按句裁+后补零），逐格给 p。**这是查清「p 为什么是噪声」的那一个** |
| `bench/latency/probe-turnjudge-silence.py` | **p 随尾部静音怎么变**：`--curve START:END:STEP` 扫一条话音，`--events events.jsonl` 逐轮看真实停嘴处的 p。要在有 onnxruntime 的机器上跑（服务器 `~/miai-cloud/.venv/bin/python`） |
| `bench/latency/probe-turnjudge-output.py` | 模型输出到底是什么：形状 `[s6, 1]`、要不要 sigmoid、变长维 `s6` 怎么喂 |
| `bench/latency/probe-realtime-asr-silence.mjs` | DashScope realtime 的 `silence_duration_ms` 收不收各种值（**回执会骗人**，见 `docs/QWEN-REALTIME-ASR-PROBED.md`） |
| `bench/latency/probe-realtime-asr-events.mjs` | 客户端事件探测：`clear` / 空 `commit` / `session.finish` 收不收；`--idle 90` 测空闲超时 |
| `bench/latency/probe-realtime-asr-turn.mjs` | 用真机 `uplink.pcm` 原速重放，量「真停嘴→定稿」；`--manual 40` 走手动 commit，`--gain` 补回放大前的增益 |

**结论（2026-11-17 查清，别再按「p 是噪声」处理）**：p 不是噪声，是**窗口喂错了**。

| 偏差 | 事实 |
|---|---|
| 窗口 | 我们是**连续 8 s 滚动**（短句子里七秒可能是上一轮）；官方是 `speech_start − 500 ms` 到现在的**这一句**。同一句滚动 p=0.26、按句裁 p=0.95 |
| 补零 | 早期实现补在**末尾**，官方 `np.pad(audio, (padding, 0))` 补在**开头**（语音永远顶到窗口末尾） |
| 尾巴 | 尾巴上的静音会把 p 一路拉低（停嘴处 0.95、+300 ms 0.35、+800 ms 0.04），而 p 正是「要不要再等一拍」的依据 —— 每等一拍判据更差 |

模型、特征提取、ORT 都验过是对的：模型文件与 pipecat 内置的
`smart-turn-v3.2-cpu.onnx` **git blob 相同**；`bench/eot/whisper_features.py` 与上游逐行相同，
`src/whisper-features.ts` 是它的 1:1 TypeScript 移植，
输出与 `transformers.WhisperFeatureExtractor(chunk_length=8, do_normalize=True)`
**bit-identical**（maxdiff 0.0）；换 ORT 1.19 与 1.31 结果一致。中文准确率本来就低
（官方 benchmark 85.8%，其余语种 90–97%），所以 p 只当**参考信号**，别做硬判据。

**对齐坑（用档案复算时必踩）**：`uplink.pcm` 只含设备真的推上来的帧，时间轴比墙上钟
**越来越慢**（实测 75 s 差 −0.7 s，末尾 −3.8 s）。切片一律用事件里的 `at.pcm` / `at.down`，
不要用 `t × 32`。另外 **`downlink.pcm` 是 24 kHz**（CosyVoice 原生），按 16 kHz 读会慢 1.5 倍。

### 5.1 两条判停收尾规则（2026-11-17 加，别再「调阈值」绕过去）

1. **文本含汉字时用 `TURN_JUDGE_THRESHOLD_CJK`（0.35），不是全局 0.5。**
   官方 benchmark 里中文是最差一档（85.8%，**漏报 9.26% / 误报 4.95%**）——方向是偏向
   说「没说完」。真机同一场的实测正好两簇分开：

   | 文本 | p | 真相 |
   |---|---:|---|
   | 「嗯，对。」「嗯，那先聊到这里吧，你挂一下。」 | 0.27–0.41 | **说完了** |
   | 「对吗？那句。」（后面还有「台词的经典是…」） | 0.007–0.11 | **没说完** |

   0.5 会把第一簇全判成没说完（各白等 400–800 ms）。0.35 落在两簇之间。
   ⚠️ 样本只有 21 轮，**这是暂定值**：按 `judge.decide` 里的 `p` 和 `threshold` 复盘再定。

2. **「再等一拍」只在等到的东西变了时才有意义。**
   静音期间快照会被裁掉尾巴，所以**字节数不变 = 输入一模一样 = 同一个 p**。真机
   `judge.decide` 里出现过 `0.412 → 0.280 → 0.280`：最后那个 0.280 是拿同一段音频
   重算的，400 ms 纯损失。现在音频和文本都没变就直接收下，只报一条
   `accept`（日志写「音频和文本都没变，不再等」）。

   **为什么不做「按 p 分档等」**（>0.8 立收 / 0.3–0.8 等 1 拍 / <0.3 等 2 拍）：
   p 的大小分不出「用户还在说」和「模型不灵」—— 真机上完整的「经济穿越你知道吗？」
   p=0.01，而没说完的「对吗？那句。」p=0.11。**「用户还在说」的证据是音频/文本变了**，
   不是 p 高低。

### 5.2 下一步方向：灰区用句末韵律仲裁（**未做，等数据**）

**目标**：判停 p 落在**灰区（0.35–0.5）**时——也就是现在会白等一拍的那批——用本地声学
特征仲裁，不再问一次模型（零延迟、零成本、不新增链路）。

**为什么值得**：中文句末的边界信号是真实存在的，而模型恰恰在中文上最弱（官方 85.8%，
929 条中文样本 vs 英文 7,820）。可靠的信号是**句末延长**、**末字能量衰减**和
**句末气声化**；**F0 方向不能用来判「说完」**（汉语语调只改调域/调阶，特指问和陈述同形，
「句末升 = 问句」不成立）。

**已有的证据**（`bench/latency/probe-prosody.py`，两份真机向量 23 句）：

| 特征 | 结论 |
|---|---|
| 末字能量斜率 | ✅ 方向对。12/14 负斜率；两个「真没说完」的都是**正**斜率（+148 / +324 dB/秒） |
| 末段延长 | 粗代理能算，但 10 ms 帧太粗，需要更好的音节切分 |
| F0 斜率 / 跨度 | ❌ 40 ms 自相关在短句、−40 dBFS、句末 creak 上会乱给（见过 906 / −485 半音每秒）。要用就换 pyworld / REAPER |

**卡在哪**：**负样本只有 3 例**。任何阈值在这个样本量上都是碰运气 —— 我们这两天已经
踩过一次（`trailingTrimMs` 100→20，离线扫描说好、真机复现不出来）。

**开工顺序**（前两步不依赖新录音）：

1. 写「自动捞负样本」。**先分清两类，别混成一个标签**（查过两份档案，都能捞）：
   - **合并类**：同一轮里 `asr.sentence` 的 `index=2`，它前一句当时**没被关掉** →
     说明那一刻 p 低是**对的**。实测有 3 例（a1 的「嗯。」/「对吗？那句。」，a2 的
     「我问你最近看过什么电影？」）。这类用来**防阈值调太低**。
   - **切错类**：`turn.end.interrupted=true` 且这一轮很短、紧接着又起了一轮 →
     这才是真正的误判（a1 轮 7 就是：判停给 0.007 却花光预算强收，半句成轮、
     刚出声就被后半句打断）。这类用来**定阈值**。
   产出 `(文本, 音频区间, 标签, 类别)` 表。
2. 换真 pitch tracker，把三个特征在**同一批**样本上重算，看 AUC；
   到这一步才知道韵律到底能不能用。
3. 攒够 15–20 个**切错类**负样本之后再标定阈值 —— 在那之前**不要动生产**。

## 6. TTS / 下行

| 脚本 | 作用 |
|---|---|
| **`bench/latency/probe-cosyvoice-feed.mjs`** | **分批送达对首包的影响**。四组：`base`（整句一次送）、`live`（预热 + 空闲 + 首 1 字 + 50 ms）、`lag`（首 1 字后隔 N 秒）、`idle`（预热后空转）。实测结论：**只送 1 个字时服务端不开始合成**，首包 = 等文本时间 + 318（300/800/1500/2000 四档误差 10 ms 内）；服务端 `run-task` 后约 23 s 报 `request timeout` |
| **`bench/latency/probe-cosyvoice-matrix.mjs`** | **首包长尾是不是连接用法造成的**（2026-11-21 加）。四组**交替**跑（`PROBE_GROUPS` 选组；**不能叫 `GROUPS`** —— bash 里那是只读特殊变量，`export` 会被静默吞掉，实测踩过）：`longconn`（一条长寿连接串行 N 个任务）/ `shortconn`（同节奏但每任务新连接）/ `realtext`（长寿连接 + 线上真实短回复）/ `quota`（每轮同时两个任务）。每个任务记**连接年龄、连接上跑过几个任务、厂商 `task_id`**。**2026-11-21 19:26 CST 跑 150 次：四组全部 0 长尾**（longconn 59 个任务、334 s 连接寿命，最大 819）→ 连接寿命不是长尾的原因 |
| `scripts/probe-cosyvoice.mjs` | CosyVoice 首包拆解（DashScope `api-ws/v1/inference`） |
| `scripts/probe-cosyvoice-warm.mjs` | 同一连接连跑 N 个 task，看稳态首包 |
| `scripts/probe-aliyun-tts.mjs` | NLS `SpeechSynthesizer` 首包（另一家，换供应商时比） |
| `scripts/probe-tts-latency.mts` | 首包里有多少是「重新建连」（undici keep-alive 4 s） |
| `bench/latency/probe-cosyvoice-firstbatch.mts` | **首批几个字才开跑** |
| `bench/latency/probe-cosyvoice-taskid.mjs` | 回执里有没有 `task_id`（决定能不能分槽） |
| `bench/latency/probe-cosyvoice-two-tasks.mjs` | 同连接连跑两个 task 什么时候能开第二个 |
| `bench/latency/probe-token-cadence.mts` | 流式模型第 8 / 第 20 个 token 各要多久 |

注意 `scripts/` 下这四个是**历史探针**，跑起来要 `.env` 里的 `ALIYUN_*` /
`DASHSCOPE_API_KEY`。新写的放 `bench/latency/`。

## 7. ASR / 上行音频

| 脚本 | 作用 |
|---|---|
| `scripts/aliyun-probe.mjs` | NLS 实时识别连通性（喂 pcm/sbc，`--rate` 改采样率） |
| `scripts/nls-check.mjs` | 权限交叉验证（握手 40000002 时定位是权限还是别的） |
| `scripts/probe-nls-vocab.mjs` | `customization_id` / `vocabulary_id` 真被解码时用了吗 |
| `scripts/asr-ab.mjs` | 同一段音频 16 kHz vs 8 kHz 识别对比 |
| `scripts/env-dump.py` | 逐窗能量包络：非语音段是不是数字静音、语音段有没有碎片 |
| `scripts/calibrate.ts` | 离线 Silero 阈值标定：用旧的单会话 `SileroVad` 逐秒打印概率分布，并在 10 个阈值（0.9 … 0.01，含 0.4）下给出判停点。它留在 `scripts/`，不进 `main.ts` 的静态 import，也不会被 `sync-voice.mjs` 带进 web 包。同一段录音里底噪段与人声段的概率差，配 `MIAI_MIC_GAIN` / `VOICE_PEAK_DBFS` 时当余量参考。**在线热路径已接回 Silero v5**：`src/vad.ts` 的共享 `SileroVadModel` + `src/runtime/vad-bootstrap.ts` 的 `loadSharedVad()`，缺模型或 `VOICE_VAD=energy\|0\|off\|false` 退回能量门。标定脚本的 0.4 不是能量门的 `0.45/0.30` 滞回 |
| `scripts/speed-check.py` | 字/秒（判断"音频问题 vs 模型幻觉"最硬的定量指标） |
| `scripts/hf-compare.py` | 上行 mSBC 对下行 24 kHz 的频谱斜率 |
| `scripts/sbc-sync-test.py` | ffmpeg 解 mSBC 是否依赖 syncword（HFP 用 0xAD 不是 0x9C） |
| `scripts/push-sbc.mjs` | 把 mSBC 按实时速率推给本地 harness，收下行 |

## 8. 快车道

| 脚本 | 作用 |
|---|---|
| `bench/fast_lane/run.ts` | 误拦截率 / 命中率 / 两条路径延迟。`--runs N` 看方差，`--offline` 假 fetch 只验 harness |
| `bench/fast_lane/probe_models.mjs` | 逐供应商量首 token |
| `bench/fast_lane/cases.json` | 用例（`chitchat` / `task`） |
| `scripts/probe-omni-inject-speak.mjs` | **live 管道的回注契约**：dangling `tool_call`（不回 `function_call_output`）之后，`injectAndSpeak` 还能不能出声、下一轮还记不记得注入的事实。跑真服务，要 `DASHSCOPE_API_KEY` |

`probe-omni-inject-speak.mjs` 的 instructions / 工具要与 `src/persona.ts` 的
`OMNI_SHORT_INSTRUCTIONS`、以及 `src/omni/protocol.ts` 的 `DELEGATE_TOOL` **逐字一致**。
车道行为在 `src/omni/shadow.ts`；`src/omni-shadow.ts` 只再导出 `OmniShadow`，里面没有这份工具描述。
改人设或工具要同步探针，否则它量的是另一套提示词。它不 import `.ts`，只依赖已装的 `ws`。

**注意管道**：文本快车道只在 `VOICE_PIPELINE=cascade` 下加载（`live` 里 `FastLlmClient` /
`PrefetchSlot` 根本不建）。在 `live` 进程里跑本节的门禁，量到的是"没装快车道"的那条路。

误拦截 > 0 → 退出码 1，可以当门禁用。

**判据只有形态（2026-11-19 起）**：`isFastCandidate()` 挡空、超 `FAST_LANE_MAX_CHARS`、含阿拉伯数字，
**不判语义**。要转交就由模型在流里输出 `[[DELEGATE]]`（`abandon()` 接 dsh）。
`cases.json` 里 `task` 那组用例验的是「模型会不会自己说 `[[DELEGATE]]`」，不是「词表挡不挡得住」——
测试里的 fake fetch 返回 `[[DELEGATE]]` 来触发委派。为什么删词表：
「你看过星球大战没？」「为什么？」这类闲聊因为含「看」「为什么」被一票判成任务，
真机 92 轮里 25 轮白走 `dsh`，账见 `LATENCY-CLOSURE.md` §7。

## 9. `dsh` / agent 侧

| 脚本 | 作用 |
|---|---|
| `scripts/probe-dsh-events.mjs` | 把 SDK 的所有 JSON-RPC 通知原样打出来 |
| `scripts/probe-stream-shape.mjs` | 长回答时 `assistant/message` 推几次（能不能做流式 TTS 的决定性证据） |
| `scripts/probe-api-speed.sh` | 裸 DeepSeek API 的 TTFT + token/s（判断慢在模型还是 dsh 层） |
| `scripts/probe-announce.mjs` | 「后台 job 结算 → 播报」这条链路走不走得通 |
| `scripts/patch-sdk-cancel.mjs` | 给 dsh SDK 补 `session/cancel` **v2**（主轮 + `childIds` / `jobIds` 定向取消）。`--check` 退出码 0 = v2 在，3 = 不在（只打过 v1 也算不在） |
| `scripts/patch-sdk-fork.mjs` | 给 dsh SDK 补 `session/fork`（双轨撤回用；`--check` 返回 0 = 已打） |
| `bench/latency/probe-dsh-fork.mjs` | 验 fork 能不能用、切点取在哪才干净（起真 dsh，跑两轮再切掉第二轮） |
| `bench/eot/our_judge_adapter.py` | 把线上判停器接到公开基准 `livekit/eot-bench` 上（numpy + onnxruntime，不装 torch）；跑法见 `bench/eot/README.md`，结果见 `docs/EOT-BENCH-RESULTS.md` |
| `scripts/said-audit.ts` | **审计模型行为**：把每轮「用户说了什么 → 被问了什么（全量 messages）→ 模型答了什么 → 用户听到多少」摆成时间线。快车道没有 session log，只能靠 `agent.*` + `turn.end.said`；老档案会显示「缺仪表」而不是空白 |
| `bench/eot/policy_replay.py` | 在真机 `judge.decide` 轨迹上**确定性重放**新的判停策略，出「② old→new / 定稿→首声 / 误切逐条清点」。改判停逻辑后的验收就靠它，结果见 `docs/EOT-SUPPLEMENT.md` §10 |
| `bench/eot/turn_open_probe.py` | 量「开轮时静音多长」和「开早了之后发生什么」（结局 a/b/c 三分类） |
| `bench/eot/judge_extend_probe.py` | 数每一次 `extend` 到底救到没有（窗口内用户有没有重新出声） |
| `bench/eot/paired_replay.py` / `degrade_probe.py` | 判停模型的**唯一有效评估口径**（真机配对重放）+ 把 bench 音频走真机链路的消融（分离「音频链路」与「问题定义」） |
| `scripts/install-profile-patch.mjs` | 把人设 patch **和** `mcp/mcp-subagent-guard.mjs` 装进本机 dsh sdk profile（`npm run install-profile`）。先落守卫模块，再原子换 `cordis.patch.yml` |
| `scripts/check-ledger-wal.ts` | **只读**体检 Schema v2 WAL：`node scripts/check-ledger-wal.ts [--strict] <wal 路径>`。默认只报告、退出码 0；`--strict` 且 `ok === false` 时退出码 1；缺路径、未知选项或两个路径时退出码 2。报告来自 `src/ledger-health.ts` 的 `checkLedgerWalHealth`（含冷回放是否等价） |

### 9.1 主会话工具面：守卫、目录、`voice_report`

人设仍只在 `mcp/profile.cordis.yml`。同一份 profile 用 `insert` 挂上
`mcp-subagent-guard`（`allowedServers`：`camera` / `session` / `memory` / `sessions`）。
`npm run install-profile` 把这两份文件都写到 `<DSH_HOME>/profiles/sdk/`
（守卫模块名 `mcp-subagent-guard.mjs`，与 patch 里的 `./mcp-subagent-guard.mjs` 相对）。
没装守卫时，profile 会因为插件模块缺失而加载失败。

守卫只动**根会话**（`mcp/mcp-subagent-guard.mjs`）：

- **白名单。** 缺省 `DEFAULT_ALLOWED_MCP_SERVERS` 就是上面四个服务名；profile 里的
  `allowedServers` 显式数组优先（空数组 = 没有白名单）。服务名从
  `mcp__<server>__<tool>` 的**第一个** `__` 切开。白名单内的 MCP、以及根本不是
  `mcp__*` 的工具，主会话可以直接调。`memory` 在这份白名单里，所以
  `remember` 这条记忆工具留在主会话，不跟外部查询一起赶去子代理。
- **外部 MCP 不得在主对话直调。** 白名单外的 `mcp__*` 会 `restrict({ deny })`
  从主会话工具面拿掉；守卫再挡一层，返回中文拒绝理由，要求改走 `subagent`。
  子代理执行（`session.header.origin === 'subagent'`，或合法的
  `delegationDepth > 0`）放行。没有外部工具时**不**对空集合调用 `restrict`。
- **目录。** 根会话动态上下文名是 `voice-external-mcp-catalog`（`order` 130）。
  文本由 `buildExternalMcpCatalogText` 生成：服务名、工具名按字典序；有简介时写成
  `名字（简介）`，简介压成单行，超过 48 个码点就留前 47 个再加 `…`。
  目录写明这些工具已从主对话隐藏，外部查询要调 `subagent`，多项独立查询同轮并发。
  子代理不注册这份目录，也不 `restrict`。
- **`voice_report`。** 只在根会话注册。`parameters.required` 为 `[]`：汇报后台结果
  优先用 `entries: [{ speech, source_ids? }]`，`source_ids` 照抄完成通知首行
  `Background subagent <UUID> finished` 或派发返回的真实 ID，严禁编造；仍兼容旧版
  `items`（至少一条非空字符串）。可选 `emotion`（八个标签，与 `src/emotion.ts` 的
  `EMOTION_LABELS` 同值：开心 / 得意 / 惊讶 / 平静 / 担心 / 委屈 / 生气 / 厌恶）、
  `canonical_user`、`needs_confirm`。成功时 `concludeTurn()`，`presentationMeta` 带
  `kind: 'voice_report'`。`src/session/turn-router.ts` 的 `parseVoiceReport`
  只接受 `ok === true` 且条目非空的载荷，同步解析 `entries` 与旧 `items` 生成
  初始 `reportItems`；宿主再按 `observedHostTargets` / 本轮终局证据过滤
  `targetIds`（为空则省略）；`meta.kind` 不是 `voice_report` 时直接拒绝，
  不回退自由文本。情绪不在枚举里整份作废。
- **子代理人设与 effort。** `mcp/profile.cordis.yml` 里 `llm-deepseek` 是 `off`，
  `tool-subagent.agentOptions` 的是 `max`（2026-12-10 用户决定）。注释保留历史顾虑：
  子代理用 `low` 会长时间过度思考并质疑专用 MCP 工具。独立 `spawn` 的子代理
  （`isSeeded !== true`）用 `SUBAGENT_PERSONA` 盖掉 `deployment:persona-prefix` /
  `persona-suffix`；`subagent_fork` 复用父会话前缀，不改这两段。这段人设只描述查证，
  不含语音寒暄，并要求优先采信专用 `mcp__*`、不要 `send_message`。
- **扇出与每目标标签。** 提示词（`src/persona.ts` 的 `LIVE_BACKEND_TASK_DIRECTIVE`，
  以及 profile 的 `personaSuffix`）要求外部 `mcp__*` 交给 `subagent`，同轮多项查询并发
  派发，派发后主对话直接结束本轮、不再输出正文。宿主侧目标以 `asyncDispatches` 为准
  （`src/session/types.ts` 的 `AsyncDispatchTarget`：`targetId` + `kind`，可选
  `childId`、`parentSessionId`、`label`）。`label` 来自 `subagent/catalog.label` /
  `job/registered.label`，经 `normalizeDispatchLabel`：空白折叠、`trim`、按码点截到 60。扇出（至少两个目标）
  且任务仍在 `handed_off`、非静默时，主任务查询可被这条标签换成更短的宿主标签
  （`src/background-task-bus.ts` 的 `fanoutRefinedLabel`）；对不上或为空就保持原查询。

`scripts/patch-sdk-cancel.mjs` 打的是 v2：`session/cancel` 仍接受只带 `sessionId`
的旧调用（`cancelMain` 缺省会取消主轮），另外可带 `childIds` / `jobIds`。
一个目标失败不影响其余目标；返回里只列真正打断/杀掉的 id。升级 dsh 会覆盖补丁，
要重跑；`--check` 认不出 v2 就退出 3。补丁不在时客户端收到 `-32603`，取消退化为
`src/session.ts` 里 `cancelTurn` 的兜底，不会把进程打崩。

## 10. τ²-bench

| 脚本 | 作用 |
|---|---|
| `bench/tau2/run_voice.py` | 跑一题中文语音 τ²（被测方是 dsh，顾客是 Qwen realtime）。`SimulationRun` 结果用同目录独占临时文件 + `os.replace` **原子落盘**，超时强杀不会留下半截 JSON；仿真或 dsh 启动异常时写失败 JSON（`error` / `domain` / `task_id` / `tool_calls`）并以退出码 3 结束，不伪装成正常结果 |
| `bench/tau2/harness_adapter.py` | 把 dsh 语音链路伪装成一台设备给 τ²。`lat` 打点仍直接 `write_text` 到 `TAU2_LAT_OUT`（缺省 `/tmp/tau2-lat.json`），**不是原子写**，只用于跑完后的汇总 |
| `bench/tau2/bridge_server.py` | 把 τ² `Environment` 暴露成本地 HTTP，给 MCP 工具回程 |
| `bench/tau2/mcp-tau2.mjs` | stdio MCP 代理，工具名 `mcp__tau2__<tool>` |
| `bench/tau2/bench-lat-run.sh` | 跑一场 bench 后出「说完→首字节」p50/p90/p95 |
| `bench/tau2/smoke_bridge.py` | 工具桥三段自测（建环境 / HTTP / MCP 代理） |
| `bench/tau2/smoke_user.py` | 顾客能不能开口、能不能收音频与转写 |
| `bench/tau2/probe_qwen.py` | 裸看 Qwen realtime 事件流（`session.update` 有没有被吃） |
| `bench/tau2/qwen_realtime_user.py` | τ² 的模拟顾客（端到端全双工） |
| `bench/sfe/fetch.py` | 下 SpeechFCEval 中文子集 |

## 11. 设备模拟 / 运维

| 脚本 | 作用 |
|---|---|
| `tools/fake-phone.ts` | 假手机（v2）：`Hello` 自报能力 → 推 mSBC 音频 → 认 `Call`；`--hq` 会按 id 回 `CaptureImage`。也是协议的最小实现，给客户端作者当参照 |
| `tools/fake-v2-device.ts` | 假 v2 设备：`CaptureImage` / 电量上报。`--host <服务器地址> --port <端口> --tls --token <hex>` |
| `scripts/watch-tune.sh` | 两端日志同时抓、按时间对齐（本机或能 ssh 到 `<服务器地址>`） |
| `scripts/env-dump.py` | 见 §7 |
| `npm run verify:formal` | 形式验证入口：`tests/fsm-verify.ts`（`DialogFsm` 穷尽状态空间：36 配置 / 330 转移 + INV1–INV10 + P1–P5）+ `tests/backchannel-verify.ts`（22 条 `isBackchannelOnly` 用例）+ `tests/announce-fsm-verify.ts`（`AnnounceFsm` / 决策函数穷举：INV-A1..A9 + INV-S1-5 + INV-S7-1..3）。**不在 `npm test`**（那份 glob 只收 `.test.ts`，含 `tests/contracts/`），改状态机或回话词后单跑 |

`npm run` 入口：`start` / `pair` / `sim` / `typecheck` / `test` / `test:bench` / `test:web` / `test:all` / `mutate` / `verify:formal` / `verify:secrets` / `verify:pack` / `verify:release` / `version:bump` / `install-profile`
（`prepublishOnly` 是生命周期钩子，不算入口）。`npm test` 只跑 `tests/*.test.ts` 与 `tests/contracts/*.test.ts`。
`bench/replay/baseline.test.ts` 与 `bench/eval/*.test.ts` 在 `npm run test:bench`；
`npm run test:all` 覆盖根 TS + `bench/eval` + `bench/replay` + web 四套。
`bench/jio/test_jio_bench.py`（Python 离线单测）不属 `test:all`，单独 `python -m unittest bench.jio.test_jio_bench`。
其余一律直接 `node <路径>`。`.ts` / `.mts` 在 Node ≥ 22.18 上直接跑（类型擦除已默认开，
`package.json` 的 `engines.node` 也是 `>=22.18.0`）；老版本要加 `--experimental-strip-types`，
几个 .ts 脚本的头部注释里带着它，加上也无害。

**全量测试用 Node 24**（CI 的 guards 与 Ubuntu/Windows 主测试矩阵）；Node 22 下限由 Ubuntu job
用「逐文件 `node <file>`」进程隔离守住（`.github/workflows/ci.yml`，2026-11-28 核对）。
Node 22 的 `node --test` 仍可能偶发 IPC 反序列化（`#processRawBuffer`）或定时器判定
（`cancelledByParent`，`Promise resolution is still pending but the event loop has already resolved`）——
`tests/omni-shadow.test.ts` 的「后台汇报途中断线、stop 或 response 超时」就是这类 runner 判定，
Node 24 上自然转绿。这是 runner 的问题，不是代码问题，只在跑测试时出现，常驻进程不受影响
（`unref()` 对常驻服务本来就是正确写法）。**服务器运行时 2026-11-24 起是 Node v24.22.3**
（`docs/OPS-RECORD.md` §2，本机私有台账）；本机 2026-11-28 实测 `node -v` 为 v22.23.2，
`node --test tests/omni-shadow.test.ts` 72/72 通过 —— Node 22 不是不能跑，只是 CI 不让它跑并发 `node --test`。

---

## 12. 标定值（跑对了应该看到什么）

**真机实测（2026-11-17，`v2` 设备，两场共 12 轮；档案目录名见 §12.1 的字段说明）**：

> 采集时只有**一条**管道（级联：ASR → 文本 → TTS）。两条互斥管道（`VOICE_PIPELINE=live|cascade`）
> 是 2026-11-23 之后的事，所以这一节的数字**只对 `cascade` 有意义**，别拿它去衡量 `live`。
> live 的离线 55 轮护栏在 `bench/eval/baseline/20261124-live-v1-wave-ab.json`，
> 数字见 [OMNI-LANE.md](./OMNI-LANE.md) §十三。

> 这里是**两场 12 轮**的样本；另有一份 13 轮同向量（`…_46019`）的标定记录，
> 数字不同属正常，别把两套混着引用。

> **这张表里只有「闭嘴→出声」那行的 p50/p90 是项目口径**，其余都是单段中位，
> 只用来定位，不能引用成 p50。

| **闭嘴→出声** | **p50** | **p90** | 取值 |
|---|---:|---:|---|
| 真机 **快车道**（qwen-flash）轮 | **1253** | **2490** | 901 / 1154 / 1253 / 1791 / 2956（n=5） |
| 真机 **`dsh`** 轮 | **2896** | **3652** | 1516 / 2835 / 2896 / 3598 / 3688（n=5） |
| 预算 | 1200 | 1200 | |

两组各段中位：

| | ① 说完→定稿 | ② 定稿→开轮 | ③ 开轮→首块 |
|---|---:|---:|---:|
| 快车道（n=6） | 384 | 64 | 562 |
| `dsh`（n=6） | 330 | 1470 | 1238 |

**别把 ② 的差别算到「换模型」头上** —— 这两个 ② 是**样本巧合**，不是路径差异：

- 快车道那 6 句里 4 句判停当场收下（②= 5/6/53/75），2 句等到门关（②= 950/2115）
- `dsh` 那 6 句里 4 句等到门关（②= 1466/1474/1889/1900），2 句当场收（②= 1/75）
- 逐轮对得上：`② ≈ 等关门`。`②` 是**声学判停敢不敢收**，和走哪条无关

真正由路径决定的是 ③：`dsh` 的 ③ 再拆是模型首字 **888** + TTS **~300**；
快车道是 qwen-flash 首字 **~300** + TTS **~260**。

所以**端到端的地板不在模型**：② 的跨度是 `5–2115 ms`，比换模型省下的 ~200 ms 大一个数量级。

读法（**这三条比数字本身重要**）：

1. **③ 里 80% 是模型首字**（`dsh` 组），不是 TTS。看到 ③ 大先去 `reply_breakdown.py`
   分锅，别直接怀疑 TTS —— TTS 首包一直稳在 300 ms 上下。
2. **换 qwen-flash 在端到端上看不出来**：它只动 ③（模型首字 ~500 → ~300），
   而 ③ 只占端到端的三成多。`p50 1253` 对 baseline（`bench/replay` 8 场 21 轮）
   的 `1408` 是 −155 ms，和噪声一个量级；而 `p90 2490` 对 `1652` 反而更差，
   因为这次的 5 个样本里有一次 `② = 2115`。**n=5 不支撑任何显著性结论。**
3. **② 大不等于排队，也不等于走慢车道**：它就是声学判停不敢收，一直等到能量门
   走满 2 s 静音才被迫开轮（判停 p 值只有 0.025–0.356；而「还在吗？」p=0.94，
   ②只有 6 ms）。用 `analyze-real-archive.mjs` 的「等关门」列一看就知道。
   **要压端到端先压 ②**，换模型省下的 200 ms 会被它的方差（5–2115）淹掉。

**② 压过两刀**——同向量回放（`…_51313`）：

| 改了什么 | 闭嘴→出声 p50 | p90 |
|---|---:|---:|
| 起点：`unsure` 与其他三种延长共用 7 拍 | 2888 | 3273 |
| `MAX_UNSURE=2`（`7577c04`） | 1915 | 2344 |
| **+ 窗口按句裁 / 补零在前 / 裁尾巴静音（`f96ef1d`）** | **约 1630** | — |

第二刀是**结构性的**：`judge.decide` 里前几句的 p 从 `0.45 / 0.31` 变成
`0.93 / 0.81`，`② 定稿→开轮` 从 `1889 / 1900` 掉到 `1 / 2 ms` —— 不是少等几拍，
而是第一次问就已经是「说完了」。剩下的时间全在 ③（模型首字 + TTS）。

第三刀（中文阈值 0.35 + 「没变就不等」）在**另一份更新的真机向量**上验的
（`20261117-221010-…_46019`，13 轮，2026-11-17 22:10 真机）。
**当前 README 未保留逐轮回放日志（2026-11-28 核对）；下面只放两次回放的汇总：**

| 同一份向量 | qwen（fast）p50 | dsh p50 | 全部 p50 |
|---|---:|---:|---:|
| 真机源档案（改前） | 1417（n=6） | 1671（n=6） | 1629 |
| 同向量回放·第 1 次 | 1151（n=7） | 1476（n=5） | 1171 |
| **同向量回放·第 2 次（标定记录）** | **1011（n=5）** | **1500（n=7）** | **1298** |

两次跑的差别全在 ③（服务端抖动 ±400 ms）和快慢比例（快模型偶尔自己回 `[[DELEGATE]]`），
所以**看量级不看单次**。

直接效应全在 ②：三句短应答（「嗯，对。」×2、「嗯，那先聊到这里吧，你挂一下。」）
原来各等 944–956 ms，现在 **475 / 3 / 2 ms**（第 1 次是 479 / 3 / 1，可复现）；
而「对吗？那句。」（用户确实还在说）仍然等 1020 ms —— 那是**该等**的。

### 12.1 档案里能查什么（字段级）

**这张表是「观测工具」的另一半**：脚本给段号，字段给原因。写新脚本前先看这里有没有现成字段，
不要再从 console 日志里 grep。

| 事件 | 关键字段 | 能回答什么 |
|---|---|---|
| `gate.open` / `gate.close` | `gapMs` | 真实停嘴时刻 = `gate.close.t − gapMs`（**别直接减 `t`**） |
| `asr.partial` / `asr.sentence` | `text`、`index`、`at.pcm`；可选 `dropped`、**`commit_seq`** | ASR 逐字对比；`at.pcm` 是音频里的字节偏移，离线复算判停要用。`dropped: 'pre-turn'` = 这条定稿的音频早于本轮开轮（内核 `isPreTurnCommit` 拦下的开轮前旧段）→ **不当插话、也不开轮**，用户下一句会重新说到它。**`commit_seq`（2026-11-26 加）= 产出这条定稿的那一发 ASR commit**：一句封了两次段时，`latency-report.ts` 靠它精确配对 ①b（老档案没有这个字段，退回「窗口里只有一条 commit」的旧判据） |
| `turn.start` | `text_len`、`image`、**`base_commit_seq`** | 这一轮进来的文字长度（并句后会更长）；`base_commit_seq` = 开轮瞬间已发出的最大 ASR commit 序号（与票据上锁存的水位线同源），档案里据此判「这段转写是开轮前录的还是开轮后的」，不必靠到达时刻猜 |
| **`judge.decide`** | `p`、`waitMs`、`action`、`why`、**`whyAccept`**、**`threshold`**、`silenceMs`、`waitedMs`、`budgetMs` | **② 的成因**：判停每次给的概率 + 还要等多久。`action` = `accept`/`extend`/`error`；`why` = `silence`/`short`/`unsure`（`grace`/`unfinished` 已在 `ed87bc7` 删除，旧档案里还会有）；`whyAccept=cap` = 静音到了统一上限（`TURN_JUDGE_MAX_OPEN_SILENCE_MS`）而放行；`threshold` 是这次用的阈值（中文 0.35 / 其他 0.5），没有它分不清「换语言了」还是「p 变了」 |
| **`semantic.gate`** | `waitedMs`、`verdict`、`budgetMs` | **语义判停真的等了一趟**（2026-11-26 加，只有 `SEMANTIC_END_TAG=1` 才可能有）。`verdict` = `end` / `more` / `timeout` / `unsure`；`judge.decide.waitedMs` 是累计等待，分不出「语义说 end（0 成本）」和「语义超时（白等一整拍）」，这条能 |
| `llm.first` | `ms` | 模型首字 |
| `tts.first` | `ms` | TTS 首块（③ 的终点） |
| **`tts.task`** | `setup_ms`、`feed_ms`、`first_ms`、`stream`、`prewarmed`、`conn_new`、`conn_idle_ms`、**`conn_tasks`**、**`conn_peer`** | **TTS 那一段拆三截**，常开（不是调试探针）：`setup_ms` = run-task → task-started（还没轮到我们 / 进程被卡）；`feed_ms` = task-started → 首批文本送出（**我们这侧**没供上字，等模型吐字 / 等攒够批）；`first_ms` = 首批文本送出 → 首块音频（服务端合成）。三截慢起来长得一样、治法完全不同 —— 见 `OPS-RECORD.md` §12.8.1。`feed_ms` 是 2026-11-19 加的：那之前出现「首包 1690 ms」时只能归到「服务端」这一层，再也下不去。非流式（`stream=false`，回执那条）没有分批送字，`feed_ms = -1`。一轮里可能不止一条（回执 + 回答），**回答那条在最后**。`conn_new`/`conn_idle_ms`/`conn_tasks`（2026-11-21 加）是 run-task 发出那刻的连接状态：`conn_new` = 这条连接上还没跑完过 task；`conn_idle_ms` = 距**上一个 task 的 `task-finished`**（厂商说做完了，不是我们的 `tts.done`）多久，首任务报距建连多久；`conn_tasks` = 这条连接上已收尾的 task 数。`conn_peer`（同日加）= 对端 `IP:端口` —— 用来把 `setup_ms` 的双峰分成「落到不同节点」和「同一节点状态差异」（实测 11:34 那场只有 2 条连接、同一 IP 内部来回切，见 `QOS.md` §2.7 第 8 项） |
| **`tts.done`** | `setup_ms`、`first_ms`、`feed_ms`、`prewarmed`、`batches`、`chars`、`first_text_ms`、`last_text_ms`、`finish_ms`、`head`、`tail` | **流式 task 的分批送达明细**，收尾时落一次。`head`/`tail` 每项是 `[累积字数, 相对 run-task 毫秒, 这批是否以标点结尾]`（只记前 4 批 + 最后一批）。它回答 `tts.task` 答不了的问题：首包慢的时候，**后面那几批文本到底什么时候送上去的**。`first_ms` 是「首批 → 首块」，而 `finish_ms` 是「run-task → finish-task 发出」—— **`first_text_ms + first_ms - finish_ms` 就是 finish 之后纯粹等合成的时间**。2026-11-20 实测：正常轮这段 300 出头（与探针一致），长尾轮 1250/1339，同期 `loop_max_ms` 只有 3 |
| **`dialog.state`** | `from`、`to`、**`why`** | **为什么进这个状态**。`why` 里写着「回执出声（可打断）」还是「首块音频已下发」—— 没有它，`thinking → speaking` 分不出是回执还是答案（差约 1 s） |
| **`turn.end`** | `interrupted`、**`truncated`**、`audio_s`、`heard_s`、`dsh_ms`、`tts_first_ms`、`dsh_session`、**`path`**、**`delegate`**、**`said`**、`said_chars`、**`loop_max_ms`**、**`loop_p99_ms`**、**`net_*`** | **`interrupted` = 票据被作废（控制面）**，`truncated` = **用户真的少听了**（`heard_s + 0.3 < audio_s`，内容面）—— 两者不是一回事，别拿 `interrupted` 当「被打断率」：真机 2026-11-23 第 3 轮 19.44 s 音频**正好播完**、用户 26 ms 后才开口，`interrupted=true` 而 `truncated=false`。`path` = `fast`/`dsh`/`omni`：**这一轮谁答的**（`omni` = omni 一体模型直出）；`delegate` = `task`/`answer`/`memory`/`overcap`/`delegate`/`timeout`/`empty`/`error`：**为什么交给 dsh**；`dsh_session` 用来定位 dsh 的 session log；**`said` = 这一轮实际念出去的文本**（已剥情绪标签、多步时含全部增量；回执不算）—— 审计「抢话之后模型有没有接上」靠它，因为快车道（qwen-flash）**没有 session log**，dsh 那侧另有 `assistant/message` 可对；**`loop_max_ms` = 这一轮里事件循环被占住的最大时长**——它跟着 TTS 尖峰一起大，说明是**我们自己被卡住**，不是厂商慢。**`net_*`（2026-11-21 加，六项）** = 这一轮**整机** TCP 计数增量：`net_retrans` / `net_timeouts`（RTO 触发）/ `net_fast_retrans` / `net_lost_retrans`（重传包又丢）/ `net_ofo_queue` / `net_dsack`（入向）。**只能当「这台机器这段时间有没有重传」，不能当「哪条连接丢的」** —— 实测有一轮 `retrans 388` 而该轮 TTS 首包完全正常，那 388 次属于别的连接（见 `QOS.md` §2.7 第 7 项）；要归因看 `net.sockets` |
| **`turn.report`** | `turn`、`gen`、`base_commit_seq`、`status`、`path`、`lane`、`delegated`、`delegate_reason`、`non_blocking_delegate`、`interrupted`、`interrupt_reason`、`interrupt_why`、`error`、`stale`、`truncated`、`reflect`、`inject`、`heard_ms`、`total_audio_ms`、`audio_bytes`、`said_chars`、`agent_ms`、`llm_first_ms`、`first_text_ms`、`tts_first_ms`、`turn_to_audio_ms`、`played_ms`、`dsh_session` | **一轮的结构化结算快照**（2026-11-26 加，`turn-report.ts`）：每轮恰好一条，晚于 `turn.end`。`status` = `completed`/`interrupted`/`closed`/`failed`；`interrupt_reason` = `bargeIn`/`closed`/`superseded`（首次设定的强原因不被弱原因覆盖）；`stale`/`truncated`/`reflect`/`inject` 全部取自内核结算（执行层不再自己判）；`tts_first_ms` 由引擎用**同一把时钟**算好，不会再出现跨基准的负数；缺失值一律 `null`，不写 `-1` |
| **`net.sockets`** | `sockets[]`，每项 `peer` / `retrans` / `rto` / `rtt` / `unacked` | **每条连接自己的**计数（`ss -tin` 读，2026-11-21 加）。在 `turn.end` **之后异步**采一次、不占关键路径，所以它可能排在 `turn.end` 后面几条事件 —— 按「最近的上一条 `turn.end`」配对。`retrans` 是这条连接**累计**重传段数（`retrans:1/14` 取 14），跨轮相减才是本轮的增量。判读：335 轮里厂商 socket 的 `retrans` 增 ≥1 → 是丢包；一直 0 → 那 270 ms 是延迟注入 |
| `call.send` | `json` | 下行原语（`audio.stop` / `listen.stop` …） |
| `device.played` | — | v2 设备「真播完」回执 |
| `announce` / `announce.replay` | `len`、`emotion` / `count` | 后台汇报要播 / 补播了几条 |
| **`announce.outcome`** | `task_id`、`announce_id`、`outcome`、`spoken_bytes`、`interrupted`、`cancelled_by_lane` | **一条后台播报最后怎么收的**（`live` 车道的审计出口）：`outcome` = `spoken` / `skipped_terminal` / `defer_busy` / `defer_cancelled` / `defer_interrupted` / `defer_outbox_pending` / `fallback_zero_bytes` / `interrupted_settled`。`skipped_terminal` + `spoken_bytes=0` = Outbox 已给出终局、不再重复播报；`fallback_zero_bytes` = 播放端 0 字节且未被打断，保持 pending 等重试 |
| **`agent.ask`** | `kind`（`prefetch`/`spec`/`live`）、`model`、`hedge`、`text`、**`msgs`** | **快车道问了什么**：`msgs` 是**全量** messages（system + 历史窗 + 当前句），不截断 |
| **`agent.done`** | 快车道：`kind`、`ok`、`ms`、`first_token_ms`、**`raw`**、`opened`、`delegated`（失败时 `ok:false` + `err`）；dsh：`kind:'dsh'`、`ok`、`ms`、`tool_calls`、`tool_names`、`verbal_promise_no_tool`；omni：`path:'omni'`、`len`、`text`、`truncated` | **模型答了什么**：快车道的 `raw` 是原文（含情绪标签、可能被 `[[DELEGATE]]` 早退），`opened` = 有没有已经推给 TTS（推过就撤不回）；dsh 的 `tool_calls` / `tool_names` 是这一轮真正回执的工具，`verbal_promise_no_tool` = 零工具却出现「待查 / 已办」表述；omni 是直出轮事后补记（`len` 是字数，`truncated` 是用户少听了一段） |
| **`agent.trim`** | `dropped_turns`、`cap_turns` | **静默丢掉的待同步闲聊**。`pending` 的轮数超过 `pendingCap` 时丢最旧的一对；`dropped_turns` 是累计丢掉的轮数（变了才再落一条），`cap_turns` 是当时的上限。用来回答「dsh 还知不知道刚才聊了什么」（`src/fronted-agent.ts` 与 `src/pipelines/cascade-agent.ts`） |
| **`agent.conn`** | `kind`（`prefetch` / `spec` / `live`）、`err` | **HTTP 连接复用失败**。只在错误文本命中 `ECONNRESET` / `EPIPE` / `UND_ERR_SOCKET` / `socket hang up` / `other side closed` 时落；`err` 截到 100 字。它是判断 `MIAI_HTTP_KEEPALIVE_MS` 是否超过服务端空闲超时的依据（`src/fast-llm-client.ts`） |
| **`agent.drop`** / **`agent.claim`** | `why` / `ok` + `ran_for_ms` | 预跑为什么作废、有没有被认领 —— **预跑不一定变成一轮**，只有这两条能看见被丢掉的那几趟 |
| **`agent.spec`** | `spec`、`final`、`coverage`、**`missing`**、`ran_for_ms` | 投机被定稿确认时，**缺了哪几个字**。认领已收紧成「去标点后完全一致」（2026-11-19），所以这一条现在应该几乎总是 `missing: ""`；一旦出现非空，就说明闸门又松了 |
| **`asr.commit`** | `seq`（ASR 自己的封段号）、`silence_ms`（实际静音）、`front_silence_ms`（能量门算的真静音）、`want_ms`（配置的 `VOICE_STT_COMMIT_MS`）、**`lane_seq`** | **停嘴→封段**的真实间隔。`asr.commit` 在 `VOICE_STT_COMMIT_MS`（默认 150 ms）才封段，omni 车道先按 `VOICE_COMMIT_MS`（默认 20 ms）`seal` —— 两个号**不再相等**，想配对看 `lane_seq`（`omni.shadow.seq` 与它同源），别假设 `seq` 一样。静音计时已从组装器拆到 [`src/silence-triggers.ts`](../src/silence-triggers.ts)，由 `AudioFrame`（`UtteranceAssembler.addFrame`）驱动；`silence_ms − front_silence_ms` 就是「静音开始 → 真有音频帧到达」的 tick 延迟 —— 上行包多大、设备静音时推不推帧，全在这一条上显形 |
| **`receipt`** | `text`、`chars` | 委派轮先说的那句「嗯，我想想」，它不在 `turn.end.said` 里 |

> **为什么 `agent.*` 单独一组**：预跑/投机可能在 `turn.start` **之前**就被作废（换一句、
> 判停并段、插话），那些请求已经发出去、模型也已经答了，但永远不会走到 `turn.end`。
> 不单独落，就只剩 console 里截断的 120 字 —— 而快车道**没有 session log**。

`turn.end` 的一行实例：

```
{"interrupted":false,"truncated":false,"audio_s":5.0,"heard_s":5.0,"said":"在呢，刚看了一下。",
 "said_chars":8,"dsh_ms":714,"tts_first_ms":666,"path":"dsh","delegate":"task","dsh_session":"session-…"}
```

**为什么必须由 agent 报 `path`**：`dsh_ms` 分不出来。快车道预跑被认领的轮次是 ~0，
qwen 现场回的是 200–660，`dsh` 是 885–1342 —— **三段有重叠**（「还在吗？」343 ms 是快车道，
「我怎么说？」662 ms 是 `dsh`）。而「本地闸挡住」和「快车道自己让位」在 console 日志里
长得一模一样，只有 `delegate` 能分开。

**为什么要 `said`**：`path=dsh` 的回复还能去 dsh 的 `session.v4.jsonl.zstd` 里翻
`assistant/message`（`dsh-timeline.ts` 已经会按 `dsh_session` 对齐）；**快车道没有这份东西**，
只有 console 里截断的前 120 字。而 `isFastCandidate()` 只挡 ASCII 数字 —— 中文数字
（「幺三八」）、短碎片、闲聊全都走快车道，正好是最需要审模型行为的那一批。

### 12.2 还是缺口（别假装有）

| 缺什么 | 现在只能 |
|---|---|
| **回执的时长 / 首块** | 回执的**文本**已有（`receipt` 事件带 `text` + `chars`），但**时长和首块**仍只有 console 的 `回执 … 0.65 s（首块 330ms）` 那一行 |
| TTS 这条流走的是流式还是整段回退 | 看 console 的 `流式 分支=…` / `流式 ✗ 合成失败…` |
| 判停 `predict` 那一趟往返的耗时 | 看 console 的 `声学判停  Smart Turn v3.2 进程内 ONNX 已就绪（… ms，Worker 线程，p=…，模型路径）`（只有预热有数；`TURN_JUDGE_MODE=inline` 时模式字段写 `主线程 inline`） |
| 作业 / 子代理的状态转移 | **不要往档案里抄** —— dsh 的 session log 已经写全，用 `dsh-timeline.ts` 去取 |

**已经有的 console / 启动日志出口（不进档案）**：

人类可读文本日志的级别是 `MIAI_LOG_LEVEL`（`debug` / `info` / `warn` / `error` / `silent`，缺省 `info`，非法值回退 `info`）。`MIAI_LOG_TS=1`（只有精确的 `1`）在行首加单调毫秒前缀。结构化事件仍走 `events.jsonl`，不受这两个开关影响（`src/logger.ts`）。

- `dsh` 轮的工具实况：`  dsh     … s  续会话  情绪=…  tokens=…/…  cache=…  ctx=…  tools=2[remember,search_sessions]`
  —— `tools=n[...]` 是这一轮真正回执的工具数与名字；
- 同一轮零工具却有「我查一下 / 已经记下」这类表述，紧跟一行
  `  dsh     ⚠ 空工具口头承诺（toolCalls=0，回复含待查/已办表述）`；
- 持久账本启停：正常启动 `账本      <路径>（epoch=…，seq=…，任务 N 条，待播 M 条，启动恢复 K 条）`；
  显式空串 `账本      内存模式（MIAI_TASK_LEDGER_FILE=""，不写盘、不拿锁，epoch=…）`。

前三条要补的话，各自是一个 `onEvent` 调用；**先问值不值**（新增字段 = 档案变长 + 一套要维护的读法）。

> **已经补上的（2026-11-18，`5c96bf6` + `e1c3d6a`）**：模型行为这一层不再算缺口 ——
> `agent.ask`（全量 messages）、`agent.done`（原文）、`agent.drop` / `agent.claim`（被丢掉的预跑）、
> `turn.end.said`（实际播出的话）、`receipt`（回执文本），读法是 `scripts/said-audit.ts`。
> 见上面 §12.1 的事件表和那个工具的说明。

**TTS 服务端**（CosyVoice）：task 建立 50–62 ms，首包 275–440 ms，
**服务端要 ~8 个字符才开跑**（2 字要 901 ms），首批音频恒定 22 ms / 1040 B @ 24 kHz。

**快车道模型首字**（`qwen-flash`，`--runs 3`，n=39，生产参数 `--timeout 1200`）：
**p50 284 / p90 359 ms**；整句 p50 409 / p90 475；误拦截 0/30；闲聊命中 39/39。
这是**模型首字**，不是闭嘴→出声。

---


### 12.3 ASR 端点自控（实验路径，⚠️ **尚未全量验证**，2026-11-18）

`MIAI_STT=qwen-realtime`：关掉服务端 VAD（`turn_detection: null`），由宿主在静音到点发
`commit`，开轮另设静音门槛（`VOICE_OPEN_QUIET_MS`）。

**现在的默认已经拆成两个旋钮**：`VOICE_COMMIT_MS=20`（omni 车道 `seal`，只封车道、不碰
ASR）与 `VOICE_STT_COMMIT_MS=150`（ASR 封段解码）。下面那张 2026-11-18 的表记的是更早
的 `commit 40` 单旋钮实验 —— 两组数字口径不同，别直接比。

同一份向量（`…_46019`）只动这一段：

| 配置 | ① 停嘴→出句 中位 |
|:---|:---:|
| NLS（现网） | 372（真机源）/ 400（回放） |
| qwen realtime，commit 40 + 门槛 300/200 | **254 – 302**（4 次回放） |

**别把 §12 的端到端 p50 套到这条路径上**：`②`/`③` 的单次回放方差有 1 s 以上，
4 次样本还定不出端到端数字。按账推算是 **0.95 – 1.05 s**，但那是推算，不是标定值。

四个配置的逐轮对比、拆句计数、以及「门槛取 400/250 会过度合并」的反例，见
[QWEN-REALTIME-ASR-PROBED.md](./QWEN-REALTIME-ASR-PROBED.md)。

### 12.4 判停模型的中文基准（eot-bench，2026-11-18）

判停器接到公开基准 [livekit/eot-bench](https://github.com/livekit/eot-bench) 的中文子集上跑过一轮：
本项目 AUC **0.754**、5% 误切预算下等待 **0.918 s**；官方同模型（GPU 导出）0.745 / 0.959 s。

**这是策略层指标**（基准一起扫 `threshold` / `action_delay` / `timeout`），
**不是本项目的 ①**，别混着引用。

结论：窗预处理只值 +0.009 AUC / −41 ms（**已到顶**），短板是模型本身。
完整表与口径见 [EOT-BENCH-RESULTS.md](./EOT-BENCH-RESULTS.md)（§6 是 mini 的形态与许可），
复现见 [bench/eot/README.md](../bench/eot/README.md)。

**mini 是纯音频模型**（最近 2.0 s + 本轮已说长度），和我们现在的 Smart Turn 同一个槽位，
不在「语义侧」；榜单里只有 LiveKit v1.1（云）和 ultraVAD 吃「上一句助手回复」，
没有任何纯文本条目 —— 按输入模态的分类见 [EOT-BENCH-RESULTS.md](./EOT-BENCH-RESULTS.md) §5。
mini 的 AUC 是 0.874 / 0.835 s，但**许可不允许我们这样用**：它是编译好的原生扩展
（`livekit-local-inference`，90 MB wheel + 315 MB 常驻），权重走专有的
`LicenseRef-LiveKit-Model`，只能在 LiveKit Agents 框架内使用。

## 13. 踩过的坑（别重现）

1. **手搓分段脚本**（`bench/latency/analyze-real-archive.mjs` 第一版）：
   轮次配对用了 `Array.find`，它给的是**最靠前**的那条定稿，于是第 2 轮配到第 1 轮的
   句子，② 算出 `63543 ms`；`gate.close` 还往**前**找（实际它记在 `asr.sentence`
   之后），① 全废。→ 档案分段只准用 `latency-report.ts`。
2. **事件名猜错**：`probe-single-turn.mjs` 找 `event`/`type`/`e`，档案里是 `ev`，
   于是 ①②③ 全印成 `—`，看着像"没仪表"，其实仪表齐全。
3. **偶数样本中位**：`s[n/2]` 在 6 个样本时取第 4 个，系统性偏高（2835 vs 2313）。
   偶数要取中间两个的均值。
4. **两个口径的中位数相减得不到"开销"**（`lat_summary.py` 的教训）：曾经用
   bench 2010 − 真机 1400 反推出 500 ms 的固定开销，那 600 ms 其实是 τ² 任务答复更长。
5. **跨路径不可比**：真机上行是 mSBC（570 B / 75 ms），bench adapter 是 PCM16
   （640 B / 20 ms）。同一条路径的改前/改后才可比。
6. **快车道的 ③ 和 `dsh` 的 ③ 不能混**：前者是 `qwen-flash` 首字，后者是
   `deepseek-flash` 一整轮 agent（含工具往返）。
