# jio-bench

Joi-Bench-Task 的精简自实现：被测方是本仓 `src/main.ts` 起的真语音服务，用户由预合成
音频按时间线注入，mock 工具叫 `jio`。只测「任务执行 + 对话协调」，不测模型智力。

不改 `src/`、`packages/`、根 `tests/`、`bench/tau2/`、`mcp/`。唯一复用的外部件是
[`bench/tau2/mcp-tau2.mjs`](../tau2/mcp-tau2.mjs)：它只认 `TAU2_BRIDGE_URL`，指到本目录的
mock 即可，不用另写一层 MCP 桥。

## 分层

```
runner.py        CLI、清单、资源生命周期
  ├─ RunState    同一把锁接入 Wire、上行、播放和工具，按 Tick 提交干预
  └─ timeline.py 依据 Tick 计算动作
score.py         依据清单加载场次，校验产物并按播报证据计分
```

| 文件 | 唯一职责 |
|---|---|
| [`contracts.py`](./contracts.py) | 产物与清单、尝试选择、场景预期校验。T0 为读线程处理 Welcome 的时刻 |
| [`scenarios.py`](./scenarios.py) | 42 条用例。检查事实点的来源、顺序、覆盖数量及题面泄漏 |
| [`playback_recorder.py`](./playback_recorder.py) | 一把锁完成「推进游标 → 收段 → 丢未播尾巴」；`end_ms = start + len(pcm)/48`（不含尾静默）；进出永远 2 字节对齐 |
| [`timeline.py`](./timeline.py) | 纯 `step(Tick) -> [Speak / Cut / Finish]`，零线程零 sleep，可喂假时钟单测 |
| [`audio.py`](./audio.py) | TTS / ASR 双供应商显式分派，**不跨供应商回落 key**，校验 Content-Type，失败不缓存 |
| [`wire.py`](./wire.py) | Wire v2 有序收帧、20 ms/640 B 上行、真实 `sendall()` 边界及连接故障 |
| [`mock_tool_server.py`](./mock_tool_server.py) | 锁外并发等待和 HTTP 写回，写回成功后发布可用返回 |
| [`harness_process.py`](./harness_process.py) | 隔离环境。Windows 优雅关停超时后用 `taskkill /T /F` 终止进程树 |
| [`health.py`](./health.py) | 调用仓库的 WAL 冷回放和 FSM 审计器 |
| [`score.py`](./score.py) | 按整段边界和同一次工具尝试取证，汇总能力指标、时延覆盖和系统健康 |
| [`runner.py`](./runner.py) | 停上行 → 关 Wire → 终态切段并丢掉未播尾巴 → 唤醒 Mock → 停 Node → 后置 ASR 和健康审计 → 落盘 |

## 跑法

```bash
# 只跑离线单测（不需要任何 key）
python -m unittest bench.jio.test_jio_bench -v

# 真跑三条冒烟（0.2 缩时：工具 60s→12s，pause 静默 max(3, 5*0.2)=3s）
python -m bench.jio.runner --cases sw-2,sw-4,sw-6 \
    --delay-scale 0.2 --out-dir bench/jio/out/smoke
python -m bench.jio.score --in bench/jio/out/smoke
```

## 时间与缩放的边界

- **工具延迟**与**工具期干预偏移**（12/30/3/4 秒）一起乘 `--delay-scale`；
- 播报期阈值用目标工具可用返回之后起播、当前仍在播的段的媒体时间。
- 暂停静默时长是 `max(3.0, 5.0 × delay_scale)`。暂停语发完、本次停播已观察到、应声结束后开始计时。暂停发送时已无下行可停的情况记为 `no_downlink`。
- 所有时间戳均相对 Welcome，用户语音结束取最后一块 PCM 写入完成的时刻。

## 判分的三个硬点

1. 可计分的段须在工具返回和适用的干预门槛后起播。与 `[打断, audio.stop]` 重叠或被停播截断的段排除。停播后的合法重播可以跨段匹配。
2. 工具结果需要满足该结果的全部事实锚点。恢复要求打断前达到预期送达数，并续播剩余要点。Full Restart 判失败。
3. 缺产物、ASR 失败、WAL 不健康或 FSM 检查跳过等场次记入计划总数。有效场的时延汇总列出适用、已观测和未观测次数。

## 环境变量

| 变量 | 用途 |
|---|---|
| `JIO_NODE` | node 可执行文件（默认 `node`） |
| `JIO_ENV_FILE` | 额外的 `.env`（默认读仓库根 `.env`，只读不打印） |
| `JIO_TTS_BACKEND` / `JIO_TTS_BASE_URL` / `JIO_TTS_MODEL` / `JIO_TTS_VOICE` | 用户语料合成：`dashscope`（默认，原生 `multimodal-generation/generation` → 音频 URL → WAV）· `openai`（`/audio/speech`）· `none`（只吃缓存） |
| `JIO_ASR_BACKEND` / `JIO_ASR_BASE_URL` / `JIO_ASR_MODEL` | 已播音频转写：`dashscope`（默认，`/chat/completions` + `input_audio`）或 `openai` |
| `JIO_TTS_API_KEY` / `JIO_ASR_API_KEY` | 缺省按供应商回落 `DASHSCOPE_API_KEY`（dashscope）/ `OPENAI_API_KEY`（openai） |

> **DashScope 的 compatible-mode 没有 `/audio/speech`** —— DashScope 的 TTS 走原生
> `multimodal-generation/generation`（默认后端就是它，只需要 `DASHSCOPE_API_KEY`）。
> ASR 走 compatible-mode 的 `/chat/completions` + `input_audio`，与
> `src/runtime/asr-refine.ts` 同形。

## 隔离与产物

每场一个目录 `out/<case>/`：`work/`、`archive/`、`ledger.jsonl`、`service.log`、
`patch.yml`、`played/`、`asr/`、`run_artifact.json`。

输出根目录的 `run_manifest.json` 在预检前记录计划、配置及本次运行 ID。每场状态从
`pending` 更新到 `ok`、`infra_failed` 或 `crashed`。判分优先按该清单读取产物。

被测服务的环境被钉死：`VOICE_PIPELINE=live`、`OMNI_SHADOW=1`、`OMNI_ANSWER=full`、
`MIAI_TASK_LEDGER_FILE=<case>/ledger.jsonl`、`MIAI_ARCHIVE_DIR=<case>/archive`、
`VOICE_AGENT_SESSION=<case>/session.json`、`MEMORY_FILE=<case>/work/memory.md`，
并把 `MIAI_TOKENS` / `MIAI_TLS_KEY` / `MIAI_TLS_CERT` 显式写空（空串能压住 `.env`）。

`out/` 已在根 `.gitignore` 里。
