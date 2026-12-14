# dsh-pet-wearable

<div align="center">

[![CI](https://github.com/slchy/dsh-pet-wearable/actions/workflows/ci.yml/badge.svg)](https://github.com/slchy/dsh-pet-wearable/actions/workflows/ci.yml)
[![npm: dsh-voice-web](https://img.shields.io/npm/v/dsh-voice-web.svg?label=dsh-voice-web)](https://www.npmjs.com/package/dsh-voice-web)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.18.0-brightgreen.svg)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-blue.svg)](https://www.typescriptlang.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://github.com/slchy/dsh-pet-wearable/blob/main/LICENSE)

**面向智能穿戴设备的云端全双工语音伴生 Agent（基于 `dsh` / DeepSeek Harness）**

[架构](#架构) • [快速开始](#快速开始) • [实测延迟](#实测延迟) • [核心配置](#核心配置) • [开发与验证](#开发与验证) • [文档](#核心文档)

</div>

---

> **选包提示（npm 用户）**：
> - **要在 `dsh web` / Desktop 即插即用语音桌宠**：请直接安装 [`dsh-voice-web`](https://www.npmjs.com/package/dsh-voice-web)（`dsh plugin --profile web add dsh-voice-web`）。
> - **要部署穿戴端云端独立服务**：请从 [GitHub 仓库](https://github.com/slchy/dsh-pet-wearable) 或 [GitHub Releases](https://github.com/slchy/dsh-pet-wearable/releases) 拉取代码与部署包运行；`dsh-pet-wearable` 的 npm 包当前仅作包名保留与开发参考，不作为即插即用插件。

智能眼镜、耳机等穿戴设备受限于功耗与算力，端侧只适合透传音视频和传感器事件。本项目把人声检测、声学判停（TurnJudge：进程内 ONNX 的 Smart Turn v3.2，文本语义补判为可选）、实时对话与工具执行收口到云端，提供免唤醒全双工交互、即时打断（Barge-in），以及结合佩戴、电量与静默时长的克制主动开口。`src/pet/` 是穿戴侧的在场与主动开口；桌面立绘、拖拽和气泡在 Web 插件 [`packages/dsh-voice-web`](https://github.com/slchy/dsh-pet-wearable/blob/main/packages/dsh-voice-web/README.md)，不进穿戴状态机。

## 核心特性

- **两条互斥语音主管道（`VOICE_PIPELINE=live | cascade`）**：进程启动期显式二选一，会话内绝不混跑。**Pure Live** 以 Omni 为唯一前台嗓子，前台轮次与后台事实只经 [`live-session-store.ts`](https://github.com/slchy/dsh-pet-wearable/blob/main/src/pipelines/live-session-store.ts) 投影成单槽 `updateDynamicContext`，再由 `BackgroundTaskBus` 异步调度无头 `dsh`；**Pure Cascade** 走 `ASR → 判停 → CascadeAgent（快模型/投机 + dsh）→ CosyVoice 流式`。
- **统一单泵与确定性内核**：`TurnRunner` 仅消费 `FastVoiceEngine.respond()` 事件流；相位、打断与结算唯一归口纯函数 [kernel.ts](https://github.com/slchy/dsh-pet-wearable/blob/main/src/kernel.ts)（因果序号 `commitSeq` / `{no, gen}` + 媒体时间尺子），所有副作用经 `KernelRuntime.dispatchAndApply()` 唯一执行。
- **全双工即时打断与话筒仲裁**：Silero v5 神经 VAD（缺模型或 `VOICE_VAD=energy|0|off|false` 时自动退回能量门）+ TurnJudge（进程内 ONNX）声学判停免唤醒切句，文本语义补判（END 标签）可选；用户开口立刻下发 `audio.stop` 并抢占话筒（`user > reply > announce / pet > reflex`）。
- **硬件无关线协议**：`src/devices/` 仅定义 6 个下行指令与 6 个上行事件，握手期按能力集动态降级，接入新设备（如[雷鸟 X3 Pro](https://github.com/slchy/dsh-pet-wearable/blob/main/docs/devices/RAYNEO-X3-PRO.md)）不改核心状态机。
- **零密钥本地闭环与虚拟时间仿真**：内置 `canned / silent / echo` 离线桩、`npm run sim` 纯虚拟时间模拟器与 DialogFsm 穷尽状态验证。测试按归属拆分：根运行时/契约、bench、Web 包分别由 `npm test` / `npm run test:bench` / `npm run test:web` 覆盖，`npm run test:all` 一次跑完。

---

## 架构

```text
端侧（眼镜 / 耳机 / 手机）                     云端（单进程，一条主管道）
  PCM / mSBC · 拍照 · 佩戴 · 电量 ───TLS───► 共享底座
                                              · devices/primitives（v2 能力自报与协商）
                                              · UplinkPipeline（Silero v5 32 ms 帧，或能量门）
                                              · kernel.ts + causal.ts（纯 step / 因果屏障）
                                              · AppSession · FloorArbiter · pet/brain
                                              · dsh 后端（工具 / subagent / 后台 job / 记忆）
                                                           │
                                        VOICE_PIPELINE = live | cascade
                                           ┌───────────────┴───────────────┐
                                           ▼                               ▼
                                     【Pure Live】                   【Pure Cascade】
                              OmniShadow (20ms seal 抢跑)      ASR (150ms 封段) → UtteranceAssembler
                                           │                               │
                              LiveOrchestrator + live-session-store CascadeAgent (FastLlm + 投机 / dsh)
                              唯一前台 · 24 kHz PCM 直出       routeTurn(live:'off') → CascadeEngine
                                           │                               │
                              BackgroundTaskBus 异步派单       CosyVoice 流式 TTS（失败回落整段）
                              (tool_call/early_rule/image/记忆)            │
                                           ▼                               ▼
                                 无头 dsh → FloorArbiter              PCM 下行
                                 安静窗 speakFromText() 同嗓汇报
                                 （精确数字/长文走逐字 TTS，结论进单槽快照）
                                           └───────────────┬───────────────┘
                                                           ▼
                              TurnRunner 单泵（消费 FastVoiceEngine.respond()）
                                  └──► KernelRuntime.dispatchAndApply() → KernelPorts
```

有活跃任务或待播/可续播公告时，Pure Live 先走统一任务控制面（[`src/task-control-router.ts`](https://github.com/slchy/dsh-pet-wearable/blob/main/src/task-control-router.ts)）：把用户原话和短编号候选交给文本模型（默认 `qwen3.8-flash`，非思考 JSON，超时 2500 ms），再由编排层对**最新**快照和 attempt 令牌做本地复核。模型超时、HTTP 失败或校验不通过都落成 `none`，不产生取消或提优。`TASK_CONTROL_ROUTER=0`，或 `TASK_CONTROL_API_KEY` 与 `DASHSCOPE_API_KEY` 都为空时，装配返回 `null`，继续用本地同步判据。异步移交的目标以宿主结构化字段 `asyncDispatches` 为准（缺省才回退单目标字段）；正文不参与目标推导。

**运行形态**：独立进程 [src/main.ts](https://github.com/slchy/dsh-pet-wearable/blob/main/src/main.ts) 是穿戴/服务端生产入口。Web 插件 [packages/dsh-voice-web](https://github.com/slchy/dsh-pet-wearable/blob/main/packages/dsh-voice-web/README.md) 已作为即插即用包发布至 npm（`dsh plugin --profile web add dsh-voice-web`），其 `src/driver.ts` 把同一套语音栈挂进 dsh 宿主（`/dsh-voice/*` 与 `/dsh-voice/ws`、进程内 `InProcessDshAgent`、前端三档语音配置面板与程序合成动态音效、未设 `MIAI_ARCHIVE_DIR` 时档案落 `~/.voice-agent/archives`）。包内 `src/voice/` 由包内 `scripts/sync-voice.mjs` 从仓根 `src/` 生成，不进 git，`typecheck` / `prepack` 时自动刷新。仓根 [src/driver.ts](https://github.com/slchy/dsh-pet-wearable/blob/main/src/driver.ts) 仍是配置骨架（`apply()` 只做配置校验与绑定安全检查），不建监听；即插即用入口在 Web 包。

---

## 快速开始

环境要求：**Node.js >= 22.18.0**（接入真实硬件 mSBC 上行需安装 `ffmpeg`）。

### 1. 零密钥本地闭环

```bash
npm install

# 终端 1：离线 Mock 服务端
node src/main.ts --listen 8766 --stt canned --tts silent --agent echo

# 终端 2：模拟设备推流
node tools/fake-phone.ts --port 8766 --sbc tmp/voice.sbc
```

### 2. 纯虚拟时间仿真（无网络 / 无密钥）

```bash
npm run sim                          # 预设声明式场景
npm run sim -- --explore --runs 500  # 随机状态探索 + 不变量检查
```

### 3. 生产启动

```bash
cp .env.example .env
npm run install-profile              # 写入 ~/.dsh/profiles/sdk/cordis.patch.yml

# Pure Live（Omni 单前台 + dsh 纯异步后台）
VOICE_PIPELINE=live node src/main.ts --listen 8766 --stt qwen-realtime --tts cosyvoice --agent dsh --dsh-sdk

# Pure Cascade（ASR + 级联快车道/dsh + CosyVoice 流式）
VOICE_PIPELINE=cascade node src/main.ts --listen 8766 --stt qwen-realtime --tts cosyvoice --agent dsh --dsh-sdk
```

---

## 实测延迟

> 本仓 `p50` / `p90` **一律指服务端「闭嘴 → 出声」**（`firstWordMs` = `① 停嘴→定稿` + `② 判停` + `③ 模型与合成首块`）。

| 管道 / 轮次类型 | 真机实测表现 | 说明 |
|:---|:---|:---|
| **Pure Live（Omni 直出）** | p50 **716–776 ms** / p90 **758–932 ms** | 同场较级联省 p50 164–200 ms、p90 527–951 ms（详见 [OMNI-LANE.md](https://github.com/slchy/dsh-pet-wearable/blob/main/docs/OMNI-LANE.md)） |
| **Pure Cascade（快车道直答）** | p50 **906–1296 ms** / p90 **1208–2619 ms** | 受晚高峰与 TTS 首包长尾影响（详见 [QOS.md](https://github.com/slchy/dsh-pet-wearable/blob/main/docs/QOS.md)） |
| **工具 / 委派轮（dsh）** | Live 同轮垫话 ~650 ms 出声，后台异步汇报 | Cascade 走短回执后接正文；精确数字/端口/长文自动走逐字朗读 |

---

## 核心配置

完整时间旋钮见 [docs/TIME-KNOBS.md](https://github.com/slchy/dsh-pet-wearable/blob/main/docs/TIME-KNOBS.md)（`scripts/time-knobs.py` 守同一套不变量），部署与 TLS 运维细节见 [docs/OPERATIONS.md](https://github.com/slchy/dsh-pet-wearable/blob/main/docs/OPERATIONS.md)。

> **可选 ONNX 模型放哪**（`silero_vad.onnx` / `smart-turn-v3.2-cpu.onnx`）：
> - 默认查找 `models/` 与 `~/.voice-agent/models/`（可用 `VOICE_MODELS_DIR` / `VOICE_VAD_MODEL` / `TURN_JUDGE_MODEL` 覆盖）；
> - 首次启动未找到时自动从 [GitHub Releases](https://github.com/slchy/dsh-pet-wearable/releases/latest) / 上游镜像下载并校验 SHA-256（设 `VOICE_AUTO_DOWNLOAD_MODELS=0` 关闭）；
> - 离线环境可直接从 [GitHub Releases](https://github.com/slchy/dsh-pet-wearable/releases/latest) 手动下载两个 `.onnx` 附件放入上述目录，缺模型自动降级不阻断启动。

| 环境变量 / 参数 | 默认值 | 说明 |
|:---|:---:|:---|
| `VOICE_PIPELINE` | （未设则推断） | `live` 或 `cascade`（显式值优先，非法值启动即拒；未设时 `OMNI_SHADOW=1` 且 `OMNI_ANSWER!=off` 推断为 `live`） |
| `VOICE_VAD` | `auto` | `energy` / `0` / `off` / `false` 关闭神经 VAD。缺 `models/silero_vad.onnx`、加载失败同样退回能量门，不阻断启动。模型路径用 `VOICE_VAD_MODEL` |
| `TURN_JUDGE` | `auto` | 声学判停（Smart Turn v3.2，**进程内 ONNX**）。默认在独立 Worker 线程推理，不阻塞主线程事件循环；`TURN_JUDGE_MODE=inline` 显式回退主线程。`0` / `off` / `false` 关闭；缺 `models/smart-turn-v3.2-cpu.onnx` 或加载失败退回固定合并窗口。模型路径用 `TURN_JUDGE_MODEL`（兼容旧名 `SMART_TURN_MODEL`），**不需要 Python** |
| `MIAI_STT` / `--stt` | `(空)` | `qwen-realtime` / `openai-realtime`（`live` 需手动封段）/ `aliyun` / `canned` / `noop`，也可给模块路径 |
| `MIAI_TTS` / `--tts` | `mimo`（未显式指定时） | `cosyvoice` / `omni`（单音色逐字朗读）/ `mimo` / `openai` / `silent`，也可给模块路径 |
| `LIVE_API_KEY` / `OMNI_API_KEY` / `DASHSCOPE_API_KEY` / `OPENAI_API_KEY` | - | `live` 按 `LIVE_API_KEY` > `OMNI_API_KEY` > 方言回落（OpenAI 方言用 `OPENAI_API_KEY`，其余 `DASHSCOPE_API_KEY`）取音频 key；`cascade` 下配合 `OMNI_SHADOW=1` + `OMNI_ANSWER=off` 可挂只读测速探针 |
| `FAST_LANE_API_KEY` / `FAST_LANE_MODEL` | - / `qwen-flash` | 仅 `cascade` 生效；`live` 不加载 `FastLlmClient` |
| `FAST_LANE_SPECULATE` / `FAST_LANE_DELEGATE` | `1` / `0` | 仅 `cascade`：快慢双发投机开关 / `[[DELEGATE]]` 委派开关 |
| `FAST_LANE_CANCEL` | `rpc` | 快车道胜出后：缺省 `cancelTurn`（注释写当前 SDK 没放行，那一轮会跑完）；`sigint` 硬中断并重启；`off` 不取消。`live` 不装文本快车道 |
| `FAST_LANE_WINDOW_CHARS` / `COSYVOICE_FIRST_BATCH_CHARS` | `800` / `1` | 快车道历史窗字符预算（至少 200）；CosyVoice 首批至少几个字才送合成（至少 1） |
| `VOICE_REFINE_ASR` | 有 key 则开 | `0` / `false` / `off` 关闭。仅 `live`：委派 dsh 前整句精转。`VOICE_REFINE_ASR_*` 见 OPERATIONS |
| `LIVE_DIALECT` / `OMNI_DIALECT` | 未设则按 URL，否则 `dashscope` | `--stt openai-realtime` 的 `OPENAI_ASR_DIALECT` 未设时为 `openai-ga`。OpenAI 两档上行 24 kHz，DashScope 上行 16 kHz。`--tts openai` 缺省 `gpt-4o-mini-tts` / `alloy` / 24 kHz |
| `TASK_CONTROL_ROUTER` | （未设则按 key 装配） | 设 `0` 关闭统一任务控制面，编排层走本地同步判据。未设且能拿到 key 时装配 `TaskControlRouter` |
| `TASK_CONTROL_API_KEY` | 回落 `DASHSCOPE_API_KEY` | 控制面的 DashScope 兼容 key。两者都空则不建路由器 |
| `TASK_CONTROL_MODEL` | `qwen3.8-flash` | 控制面模型。缺省见 `DEFAULT_TASK_CONTROL_MODEL` |
| `TASK_CONTROL_BASE_URL` | `https://dashscope.aliyuncs.com/compatible-mode/v1` | 只在显式设置时覆盖；请求打到 `{baseUrl}/chat/completions` |
| `VOICE_ASYNC_TIMEOUT_MS` | `180000` | Pure Live 已移交后台任务的等待上限（毫秒）。`0` 或非正值在总线上不挂计时器，到期记 `unknown` 而不是失败播报 |
| `DSH_TURN_TIMEOUT_MS` | `120000` | 生产路径交给 `DshSession` 的单轮等待上限（毫秒），必须大于 0。类自身缺省仍是 60000，只在调用方没传 `timeoutMs` 时用 |
| `MIAI_TOKENS` / `MIAI_TLS_KEY` / `MIAI_TLS_CERT` | - | 绑定非本机地址时强制要求鉴权 Token 与 TLS 证书 |
| `PET_PROACTIVE` | `0` | 设 `1` 开启情境感知主动开口 |

---

## 开发与验证

```bash
npm test                                          # 云端运行时与契约测试（tests/*.test.ts + tests/contracts/*.test.ts）
npm run test:bench                                # bench/eval 与 bench/replay
npm run test:web                                  # packages/dsh-voice-web
npm run test:all                                  # 根 TS + bench/eval + bench/replay + web 全跑
python -m unittest bench.jio.test_jio_bench       # Python 离线 jio-bench（bench/jio/test_jio_bench.py）不在 test:all 里，须单独跑
npm run typecheck                                 # TypeScript 严格检查
npm run sim                                       # 虚拟时间仿真
node --experimental-strip-types tests/fsm-verify.ts  # DialogFsm 穷尽状态验证
npm run verify:formal                             # 形式验证入口：DialogFsm + 回话词穷尽检查 + tests/announce-fsm-verify.ts
npm run verify:secrets                            # 公开仓防泄漏扫描（禁入路径 + 高置信度密钥/公网 IPv4）
npm run verify:pack                               # 两个包的 npm pack --dry-run（发包内容体检）
npm run verify:release                            # 真实双包构建 + 清单校验 + 净室 npm install 冒烟
npm run version:bump -- <x.y.z>                   # 同步推进根包、web 包与两份 lockfile 版本号
npm run mutate                                    # 定向变异检查（单独执行，勿与 npm test 并行）
python scripts/time-knobs.py --write              # 修改时间参数后重新生成 TIME-KNOBS.md
node scripts/observe.ts <档案目录>                # 会话综合诊断（分段 / 审计 / dsh 对齐）
node scripts/probe-omni-inject-speak.mjs          # 真 DashScope 后台同嗓汇报协议探针
```

完整工具矩阵与回放脚本见 [docs/TOOLS.md](https://github.com/slchy/dsh-pet-wearable/blob/main/docs/TOOLS.md)。

### 持续集成与持续交付（CI / CD）

`.github/workflows/` 下共有四个工作流：

- `ci.yml`：`guards`（防泄漏扫描、两端 typecheck、时间参数不变量、形式验证、变异检查）与 `test-matrix`（Linux Node 22 逐文件隔离，Linux Node 24 与 Windows Node 24 跑 `npm run test:all`；Linux Node 24 另跑 `verify:pack`）。
- `model-parity.yml`：只在 VAD / 判停 / Worker / 特征相关文件变动时拉取两个 ONNX 模型，按 SHA256 校验后跑真模型单测（含 `tests/slice-b-turn-judge-worker.test.ts` 的 Worker 线程路径），并断言 `skipped 0`、`fail 0`（防止静默跳过假绿）。
- `release.yml`：推送 `vX.Y.Z` tag 或手动触发时执行全量闸门与净室打包冒烟；非 `dry_run` 时以 OIDC Trusted Publishing（或 `NPM_TOKEN`）发布 `dsh-voice-web` 至 npm、创建 GitHub Release 并附双包与 `SHA256SUMS.txt`，随后调用 `deploy.yml`（可跳过 npm 或部署）。
- `deploy.yml`：将干净服务端部署包通过严格 `known_hosts` SSH 上传至生产主机，由 `scripts/remote-deploy.sh` 完成 `releases/<id> + shared/ + current` 原子切换、探活与失败自动回滚（完整配置见 [docs/CD.md](https://github.com/slchy/dsh-pet-wearable/blob/main/docs/CD.md)）。

---

## 目录速览

```text
├── src/                                                 # 云端语音栈、设备协议与运行时装配
│   ├── main.ts · pipeline-mode.ts · vad.ts              # CLI 装配、管道切换、共享 SileroVadModel
│   ├── voice-session.ts · omni-shadow.ts                # 薄再导出；实现在 voice/ · omni/
│   ├── session.ts                                       # dsh 会话主管道；轮次/传输拆在 session/
│   ├── kernel.ts · kernel-runtime.ts · causal.ts        # 确定性控制内核（纯 step + 因果时间）
│   ├── turn-runner.ts · turn-router.ts · session-core.ts# 统一单泵、路由、会话决策
│   ├── voice/                                           # VoiceConnection、握手、ASR 前端、开麦相位
│   ├── omni/                                            # protocol / shadow / control-plane / socket / …
│   ├── session/                                         # dsh 传输、轮次机、headless、侧通道
│   ├── pipelines/                                       # live-orchestrator、live-session-store、entity-divergence、cascade
│   ├── engines/                                         # live / cascade / adapter（FastVoiceEngine）
│   ├── runtime/                                         # 装配、provider 工厂、vad / turn-judge bootstrap
│   ├── assembler/ · app/ · devices/                     # 语义闸与音频窗、应用层、v1/v2 协议
│   ├── pet/                                             # 穿戴侧主动开口、brain 与虚拟时间仿真
│   ├── background-task-bus.ts · task-control-router.ts  # 后台总线；统一任务控制面（可关）
│   ├── backend-error.ts · control-tags.ts               # 后台错误的中文口播；`[原意]` 与情绪头
│   ├── selective-cancel.ts · priority-promote.ts        # 路由器关闭时的本地取消 / 提优解析
│   └── speech-residue.ts · uplink-pipeline.ts           # 已听前缀；32 ms 帧对齐的上行
├── packages/dsh-voice-web/                              # 桌宠插件：host-* 安全边界与 WS 桥，browser/pet-* 立绘
│   └── src/voice/                                       # sync-voice.mjs 生成，不进 git
├── scripts/ · bench/ · tools/                           # 观测归因、回放探针、设备模拟器；bench/eval/ 为离线评测护栏
│                                                        # bench/jio/ 是方案 J1 评审（量表 j1-v2，默认模型 qwen3.8-flash）
├── docs/ · tests/                                       # 架构/QoS/ADR 与根测试
```

---

## 核心文档

| 主题 | 文档 | 内容 |
|:---|:---|:---|
| **架构与决策** | [CLOUD-ARCHITECTURE.md](https://github.com/slchy/dsh-pet-wearable/blob/main/docs/CLOUD-ARCHITECTURE.md) | 模块分层、单向依赖图与并发模型 |
| | [ADR-0003](https://github.com/slchy/dsh-pet-wearable/blob/main/docs/adr/0003-deterministic-kernel.md) · [ADR-0004](https://github.com/slchy/dsh-pet-wearable/blob/main/docs/adr/0004-flattened-pipelines.md) · [ADR-0005](https://github.com/slchy/dsh-pet-wearable/blob/main/docs/adr/0005-persistent-background-task-ledger.md) · [ADR-0006](https://github.com/slchy/dsh-pet-wearable/blob/main/docs/adr/0006-ledger-v2-outbox-correlation-compaction.md) | 确定性内核、双管道拍扁、后台任务账本 v2（Outbox 解耦、宿主关联、原生 settled 与原子压缩） |
| **状态机** | [state-machines.md](https://github.com/slchy/dsh-pet-wearable/blob/main/docs/state-machines.md) | 对话、话筒、后台总线与空窗播报状态转移真值表 |
| **QoS 与实时车道** | [QOS.md](https://github.com/slchy/dsh-pet-wearable/blob/main/docs/QOS.md) · [TIME-KNOBS.md](https://github.com/slchy/dsh-pet-wearable/blob/main/docs/TIME-KNOBS.md) | 延迟口径、六条原则、四层回归闸门与时间旋钮 |
| | [OMNI-LANE.md](https://github.com/slchy/dsh-pet-wearable/blob/main/docs/OMNI-LANE.md) | Omni 音频车道协议实测、延迟账与排障手册 |
| **协议与运维** | [device-protocol.md](https://github.com/slchy/dsh-pet-wearable/blob/main/docs/device-protocol.md) · [OPERATIONS.md](https://github.com/slchy/dsh-pet-wearable/blob/main/docs/OPERATIONS.md) · [CD.md](https://github.com/slchy/dsh-pet-wearable/blob/main/docs/CD.md) | 穿戴端线协议、生产部署、证书轮换与自动发版 CD 手册 |
| **工具索引** | [TOOLS.md](https://github.com/slchy/dsh-pet-wearable/blob/main/docs/TOOLS.md) | 观测、归因、回放与变异检查脚本手册 |

---

## License

基于 [MIT License](https://github.com/slchy/dsh-pet-wearable/blob/main/LICENSE) 开源；第三方模型与组件许可见 [THIRD-PARTY-NOTICES.md](https://github.com/slchy/dsh-pet-wearable/blob/main/THIRD-PARTY-NOTICES.md)。
