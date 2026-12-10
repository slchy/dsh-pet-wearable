# 运维

跑起来之后的事：怎么常驻、怎么收鉴权、出问题怎么查。**不含业务逻辑**，那部分见
[CLOUD-ARCHITECTURE.md](./CLOUD-ARCHITECTURE.md)。

> **版本说明**：本文按当前工作区的 `package.json`、`.github/workflows/deploy.yml`、
> `scripts/remote-deploy.sh`、`scripts/install-profile-patch.mjs`、`mcp/`、`src/session.ts`
> 与 `src/background-task-ledger-v2.ts` / `src/announcement-outbox.ts` 对齐。文中带日期的实测、调参与故障段落是**历史记录**，
> 只说明当时观察到什么；**不代表这些行为已经部署到线上**。当前线上是什么，以实际部署
> 记录和 `systemctl cat` 为准。部署流程、参数与回滚见 [CD.md](./CD.md)。

## 两种运行形态

| 形态 | 谁在跑 | 什么时候用 |
|---|---|---|
| **独立进程**（服务端生产入口） | `node src/main.ts --listen <port> ...` | 穿戴设备 / 服务器 |
| **Web 插件** | `dsh` 进程内的 `packages/dsh-voice-web/src/driver.ts` | 浏览器 / 桌面 |

仓根的 `src/driver.ts` 仍是配置骨架，不建监听；完整语音链路走独立进程，或走
`packages/dsh-voice-web` 里的插件副本。

独立进程自己不起 agent，而是把 `dsh` 当子进程拉起来说话（`--agent dsh`）。**要挂
MCP 工具和 `--patch`，还必须带 `--dsh-sdk`**；不带这个标志的 headless 模式不会注册工具。

```
node src/main.ts --listen 8766 --stt qwen-realtime --tts cosyvoice --agent dsh --dsh-sdk
  └─ dsh --profile sdk --patch <DSH_PATCH>      ← stdio JSON-RPC，一辈子跟着父进程
     ├─ mcp/mcp-camera.mjs       拍照
     ├─ mcp/mcp-session.mjs      挂断
     ├─ mcp/mcp-memory.mjs       remember（写 MEMORY.md）
     └─ mcp/mcp-sessions.mjs     搜过去的对话
```

服务端常用组合是 `--stt qwen-realtime`（DashScope）＋ `--tts cosyvoice`；服务端 unit
常见用 `--tts omni`（实际以 `systemctl cat` 为准，见 [CD.md](./CD.md) 第三节）。
`DSH_PATCH` 是 `mcp/camera.yml` 这一层 `--patch` 的路径，和下面的人设 profile patch
不是同一个文件。
`QWEN_ASR_TURN_DETECTION` 默认 `manual`：端点由我们控，`VOICE_COMMIT_MS` /
`VOICE_STT_COMMIT_MS` / `VOICE_OPEN_QUIET_MS` 才有意义。设成 `vad` 时端点交给服务端，
`src/voice-config.ts` 把 `commitMs` / `sttCommitMs` 收成 0，并且不传开轮静音门槛，
免得客户端和服务器 VAD 各切一次。换回 NLS 写 `--stt aliyun`；
`--tts` 留空会兜底成 `mimo`（不是静音）。

`MEMORY.md` 放在 `--work-dir` 目录下，由 dsh 的 `agent-instructions` **每轮注入**
系统提示词（不用调工具，省一轮往返）；改它会让下一轮前缀缓存失效一次。
能写这份文件的只有 `mcp/mcp-memory.mjs` 的 `remember`：追加一行；空白折叠后的正文已经出现在文件里就不再写；超过 `MEMORY_MAX_BYTES`（缺省 `4096`）就从最旧的条目丢。
快车道的 `MemoryFile`（`src/memory-file.ts`）只读，按相关度挑几条注入。像长期事实的短句由 `looksMemorable`（`src/turn-router.ts`）把**用户原话**交给 dsh，L1 不改写、也不落盘。
`mcp/mcp-memory.mjs` 写入的是 `MEMORY_FILE`（缺省 `~/voice-workspace/MEMORY.md`）；
`--work-dir` 改过时要把 `MEMORY_FILE` 一起指过去，否则 remember 写一份、注入读另一份。
探针必须把 `MEMORY_FILE` 指到独立文件，否则 mock 记忆会写进生产这份。

## Profile patch 安装与 DSH 目录

人设与模型参数在 `mcp/profile.cordis.yml`。安装要落**两份**文件，顺序写死在
`scripts/install-profile-patch.mjs`：先原子写入
`<DSH_HOME>/profiles/sdk/mcp-subagent-guard.mjs`，再原子写入
`<DSH_HOME>/profiles/sdk/cordis.patch.yml`。profile 里的插件路径是
`./mcp-subagent-guard.mjs`，守卫没先落盘的话，切换 patch 会指向一个还不存在的模块。
`DSH_HOME` 缺省 `~/.dsh`，空串或纯空白按未设处理。本地改完 `mcp/profile.cordis.yml`
或 `mcp/mcp-subagent-guard.mjs` 都必须：

```bash
npm run install-profile
```

服务器上由 `scripts/remote-deploy.sh` 在解压完 release、切 `current` 之前尽力安装一次。
**这一步失败只打警告，不影响主部署**（人设丢失比切版本失败轻），所以部署绿了不等于
profile 装上了。

这份 patch 里持久生效的输出与压缩参数（改完同样要重新 `npm run install-profile`）：
`llm-deepseek.maxTokens` 为 `8192`（文件注释：dsh 自身缺省 256000；`maxTokens` 与 `reasoningEffort` 一样，`--patch` 层改不动）；
`compaction-basic.thresholdRatio` 为 `0.125`，`retainTokens` 为 `30000`。
`src/agent.ts` 另硬编码 `COMPACTION_THRESHOLD = 125000`，只用于日志里的「接近压缩阈值」，必须和 profile 的比例一起改，否则提示会指错地方。

### 服务用户与 SSH 用户不一致时

这是最容易静默出错的地方，现行规则如下（按本仓代码）：

- 部署 workflow 有一个可选 **Variable** `DEPLOY_DSH_HOME`。`remote-deploy.sh` 只在
  调用安装脚本的那一行把它映射成 `DSH_HOME`：
  `DSH_HOME="${DEPLOY_DSH_HOME}" node .../install-profile-patch.mjs`。
- 它**不改变 dsh 进程的 HOME**。dsh 子进程由 `src/session/sdk-process.ts` 用
  `process.env` 启动，继承 systemd 的环境；本仓没有把 `DEPLOY_DSH_HOME` 写进 dsh 的环境。
  `mcp/mcp-sessions.mjs` 的扫描根、`src/session.ts` 维护的 `~/.dsh/sessions`、会话指针
  `~/.voice-agent/session.json` 和 `~/.voice-agent/background-tasks.jsonl` 也都按进程的
  `homedir()` 定位，不读 `DEPLOY_DSH_HOME`。
- 因此：**安装脚本写到的目录，必须就是服务用户的 dsh 实际读取的目录**。服务跑在哪个
  用户下，先看 `systemctl show <服务名> -p User`。若 unit 没写 `User=`，服务通常是
  root，dsh 读的是 `/root/.dsh`，而不是 SSH 部署用户的 `~/.dsh`。
- 两者不一致时，把 `DEPLOY_DSH_HOME` 设为 `<服务用户 HOME>/.dsh`，并保证执行
  `remote-deploy.sh` 的 SSH 用户能进入、能写入该目录（服务用户 HOME 可能只有属主
  可进入，例如 `700`；SSH 用户进不去就会安装失败）。部署脚本不会替你建这个目录，
  也不会改 systemd。
- 如果 dsh 版本通过 `DSH_HOME` 而不是 `HOME` 定位配置，systemd 里也要设同一个
  `DSH_HOME`；否则会出现「安装脚本写对目录、dsh 却读另一个」的错位。本仓不负责推导
  这一层，部署后必须实际核对。
- 核对（只读）：

  ```bash
  systemctl show <服务名> -p User -p Environment
  pid=$(systemctl show -p MainPID --value <服务名>)
  sudo cat "/proc/${pid}/environ" | tr '\0' '\n' | grep -E '^(HOME|DSH_HOME)='
  ls -l "<服务用户 HOME>/.dsh/profiles/sdk/cordis.patch.yml"
  ```

  文件的 mtime 应当是本次部署时间。没有自动校验。

- 会话搜索还有第二个错位：`mcp/mcp-sessions.mjs` 缺省扫 `~/.dsh/sessions`
  （`SESSION_SEARCH_ROOT` 可覆盖），不读 `DSH_HOME`。dsh 的会话若在别处，要把它指到
  同一棵树，否则 `search_sessions` 什么都搜不到。

### full 与 delegate 两套人设

仓里两份都在：`mcp/profile.cordis.yml` + `mcp/camera.yml`（full），以及
`mcp/profile.delegate.cordis.yml` + `mcp/camera.delegate.yml`（delegate）。**当前仓内
没有代码读 `MIAI_AGENT_SHAPE`**：`grep` 只会在文档和测试注释里命中它；
`install-profile-patch.mjs` 固定安装 `profile.cordis.yml` 和同目录的
`mcp-subagent-guard.mjs`，不读 delegate 那一对；`remote-deploy.sh` 固定把
`shared/camera.yml` 挂成 `mcp/camera.yml`。

所以：

- 旧的 `MIAI_AGENT_SHAPE=delegate python scripts/deploy_cloud.py` 是**历史部署脚本**
  （不在本仓）的用法，当前 GitHub 部署不会因此切换；
- 要切 delegate 只能人工：把 `profile.delegate.cordis.yml` 安装到服务用户实际的
  `profiles/sdk/cordis.patch.yml`，并让 `DSH_PATCH` 指向
  `<部署路径>/current/mcp/camera.delegate.yml`（若 `shared/camera.delegate.yml` 存在，
  `remote-deploy.sh` 会把它链到 release 里）；
- 下一次部署会重新安装 full 的 profile，人工切换会被覆盖。这里不新增自动切换。

`KEEPALIVE_MINUTES`（默认 180，`0` 关闭）：空闲这么久就发一条极短请求把 DeepSeek
的前缀缓存焐热。实测缓存空闲 4.7 小时仍热、23 小时凉，凉了当天第一次开口要多等
1–3 秒（历史实测，不是当前线上承诺）。

两个要点：

- **`dsh` 没有 daemon 模式**。它的"常驻"完全来自父进程不杀它。要它活多久，就管好父进程。
- **`--dsh-sdk` 才能挂 MCP 工具**。不带这个标志的 headless 模式不接 `--patch`，工具根本
  不注册，模型只会回"工具不可用"。

常驻单元、目录布局、`DEPLOY_DSH_HOME` 的部署侧配置与权限要求统一写在
[CD.md](./CD.md)，这里不重复一份。最短要求是：`WorkingDirectory` 指到
`<部署路径>/current`，`EnvironmentFile` 指到 `<部署路径>/shared/.env`，unit 里要有
`--agent dsh --dsh-sdk`。

## 语音主管道

一次进程、一次会话只跑一条语音管道。开关是 `VOICE_PIPELINE`，判据在
[`src/pipeline-mode.ts`](../src/pipeline-mode.ts) 的 `resolveVoicePipeline` /
`resolveVoicePipelineFromEnv`。这两个函数不读 `process.env`，只解释调用方传入的那一份记录。
装配层把返回的 `mode` 传给连接的 `pipelineMode`，并把 `LiveOrchestrator.toEngine()`
或 `CascadeAgent.toEngine()` 交给 `TurnRunner`。

| `VOICE_PIPELINE` | 结果 |
|---|---|
| `live` | omni 直出。前台是 `LiveOrchestrator`，出话泵是 `LiveVoiceEngine`。`FastLlmClient` / `PrefetchSlot` 不加载 |
| `cascade` | 文本快车道 → TTS。前台是 `CascadeAgent`。`OMNI_ANSWER=full` 不会把发声抢回去 |
| 未设置，或只有空白 | 按下面的旧变量推断 |

大小写和首尾空白都认：`LIVE`、` cascade ` 都合法。其它值直接失败，错误原文是
`VOICE_PIPELINE 无效值 "<原文>"：只允许 "live" 或 "cascade"`。

**`live` 启动即失败**（默认严格），避免装成开了其实没声音：

| 缺什么 | 错误 |
|---|---|
| 音频 key 全空（只含空白也算空）。`resolveLiveApiKey`（`src/voice-config.ts`）按 `LIVE_API_KEY` → `OMNI_API_KEY` / `DASHSCOPE_API_KEY`（OpenAI 方言还会看 `OPENAI_API_KEY`）取；CLI、Web 插件、评测沙盒同一份 | `VOICE_PIPELINE=live 需要 OMNI_API_KEY 或 DASHSCOPE_API_KEY（或 LIVE_API_KEY / OpenAI 方言下的 OPENAI_API_KEY）` |
| 装配层传入的 STT 不支持客户端手动封段（`qwen-realtime` / `openai-realtime` 等） | `VOICE_PIPELINE=live 需要支持手动封段的 STT（--stt qwen-realtime / openai-realtime，当前是 <名字>）` |

两样都缺时先报 key。按旧变量**推断**出来的 live 走同一套失败条件。

**没写 `VOICE_PIPELINE` 时：**

| `OMNI_SHADOW` | `OMNI_ANSWER` | 推断 |
|---|---|---|
| `1` | `full` 或 `clip`（凡不是 `off`） | `live`。`clip` 已并入 `full`，启动时会打一行说明 |
| `1` | `off`，或未设（未设按 `off`） | `cascade`，并挂只读探针（见下） |
| 不是精确的 `1` | 任意 | `cascade`，不挂探针 |

`OMNI_ANSWER` 的其它值在 live 装配时直接报错（`off|full`，`clip` 兼容并降级为 full）。

**只读探针**（cascade 里量封段→首块，不认领、不发声）：`OMNI_SHADOW=1`、
`OMNI_ANSWER=off`、音频 key 非空，并且 STT 未指定或支持手动封段。
显式 `VOICE_PIPELINE=cascade` 时同样可以这样挂。`OMNI_ANSWER` 写成 `full` / `clip`
时探针不挂，启动说明里会有一句
`显式 VOICE_PIPELINE=cascade：忽略 OMNI_ANSWER，不接管发声`。

`OMNI_SHADOW` 未设 = 不建连、零成本。回滚见 [OMNI-LANE.md](./OMNI-LANE.md) §12.3。

### 嗓子（TTS）不是管道的判据

`VOICE_PIPELINE` 只管「谁对用户出声」，**不校验 `--tts` 与它是否自洽**。两条管道对
`--tts` / `MIAI_TTS` 的用法也不一样：

| 管道 | `--tts` 的角色 |
|:--|:--|
| `live` | **不参与出声**。主嗓子是 omni 直出；`VOICE_PIPELINE=live` 时 `DialogRuntime` 的 `allowTtsFallback` 为 false，短回执钩子直接返回，后台汇报的 `fallback` 只展示文字，识图应声改走 `enqueueAnnounce`。`--tts` 仍会被装配与预热，但这条管道不合成语音 |
| `cascade` | **就是主嗓子**。逐句 `tts.synthesizeStream`，流式失败退回整段 `synthesize` |

所以 `VOICE_PIPELINE=cascade` + `MIAI_TTS=omni` 是**合法但没定义过**的组合：omni 朗读
连接是「攒完再念」（逐句要付一次 ~630 ms 握手），而 cascade 换嗓子的本意通常是压低首包。
启动期既不校验也不告警 —— **换管道时记得一起看 `--tts`**。

顺带：延迟数字必须标嗓子。历史上的「TTS 首包 330–400 ms」是 CosyVoice 测的；omni 朗读
连接是另一个量级（首块 630–780 ms），两者不能横比（口径见 [QOS.md](./QOS.md) §1.0）。

## 鉴权与 TLS

**先看判据**：非本机地址必须同时具备 token 与 TLS，否则不监听（退出码 2）。
判据在 [`src/bind-policy.ts`](../src/bind-policy.ts)，`transport.ts` 与 `driver.ts` 共用；
`tests/bind-policy.test.ts` 钉矩阵，`tests/transport-bind.test.ts` 断言拒绝时端口没被占。

### token 从哪来

**不来自任何外部系统，也不该复用眼镜的 token。** 由部署方在初始化时现场生成：

```bash
npm run pair -- new --device pixel-9 --host 203.0.113.10 --port 8766 --tls
# → 写入 tokens.txt，并打印 dshpet://pair?... 配对串
```

实现见 [`src/tokens.ts`](../src/tokens.ts)（生成 / 强度 / 文件 / 比对）与
[`src/pair.ts`](../src/pair.ts)（CLI）。四条要记住的行为：

| 行为 | 为什么 |
|---|---|
| **追加不覆盖** | 重新生成只影响新设备，不会把已配对的全部踢下线 |
| **弱 token 拒绝启动** | `< 32 字节` 报错并指向 `pair new`。`^[0-9a-f]{32}$` 额外判成「这是眼镜的 token」 |
| **文件变化自动重读** | 吊销不必重启。`TokenGate` 按 mtime 判，读不到就拒绝一切（fail closed） |
| **`token:deviceId` 真绑定** | `Hello.deviceId` 对不上也拒。否则那一列只是注释 |

`tokens.txt` 需要服务用户可读；`.env` 通常由 systemd 以 root 读入。两者都建议 `600`，
属主给实际读取者；服务用户与 SSH 用户不同时用属组解决。部署脚本不维护 `shared/` 的
权限，换机器或迁移后要自己核对（完整清单见 [CD.md](./CD.md)「密钥与文件权限」）。

### 宠物环（主动开口）

**默认关。** `AppSession` **总是构造**（它持有话筒仲裁 `FloorArbiter`，对话环自己要用）；
关掉的只是 `PetSession`（`PET_PROACTIVE=1` 才建）—— 也就是「不会主动开口」。
类名是 `VoiceConnection`（`src/voice-session.ts`），没有 `aliyun-session.ts` 这个文件。启动日志会明说：

```
宠物环   开（主动开口）：心跳每 3000 ms，离场 300000 ms 后重戴会打招呼
宠物环   关（PET_PROACTIVE≠1）：只跑对话环，不会主动开口
```

开着的时候，每次输入/意图都会打一行，**「它为什么不出声」要能当场读出来**：

```
宠物 ← 心跳  [闲置]
宠物 ·  心跳后仍不出声  [闲置]
宠物 ← 佩戴=戴上  [闲置]
宠物 → 进入 look（计划 look→compose→speak，截止 4000 ms，不占话筒）
宠物 → 收尾：greet / spoke
```

`[闲置]` / `[look #1]` 是当前 `engagement` 的阶段。心跳即便什么都不做也留一行 ——
它是唯一"没反应也照跑"的输入，不写就又回到"分不清没跑还是没想说"。

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `PET_PROACTIVE` | 未设（关） | `1` = 装宠物环 |
| `PET_TICK_MS` | `3000` | 心跳间隔。`src/main.ts` 的缺省（`envNumber('PET_TICK_MS', 3_000)`）；调用方没传 `tickMs` 时 `AppSession` 自己用 `30000` |
| `PET_GREET_AWAY_MS` | `300000` | 离场多久后重戴会打招呼 |
| `PET_CHATTER_IDLE_MS` | `1200000` | 安静多久后可以主动搭话 |
| `PET_LISTEN_MS` | 见 `DEFAULT_PET_PARAMS.listenMs` | 说完后开麦听回应多久。常量在 `src/pet/brain/registry.ts`（现为 `8000`）。`src/main.ts` 用 `envNumber('PET_LISTEN_MS', DEFAULT_PET_PARAMS.listenMs)` 送进主动开口 |
| `PET_MIC_OPEN_TIMEOUT_MS` | `1500` | 开麦到首帧上行的截止 |

> 注意 `presence`（佩戴）不是所有设备都报。v1 基线没有佩戴源，`greet` 这条触发不了，
> 能观察到的第一条通常是 `chatter`（安静够久）。

**已建立的连接不会因吊销而断开** —— 吊销影响新连接；要立刻清场就重启进程。

### 独立进程形态的环境变量

| 环境变量 | 作用 |
|---|---|
| `MIAI_TLS_KEY` / `MIAI_TLS_CERT` | 给了就走 TLS（另一条路径是明文 TCP，同一份代码）。**只给一个会启动即失败** —— 静默降级成明文会让人以为已经加密了 |
| `MIAI_TOKENS` | 指向 `token` 或 `token:deviceId` 一行的文件；配了就要求首帧 `Hello` |
| `MIAI_STT` / `MIAI_TTS` | `--stt` / `--tts` 的缺省；`--tts` 为空时仍兜底成 `mimo`（不是静音） |
| `MIAI_AGENT` | `--agent` 的缺省；不设时是 `none`（不启 agent）。服务端 unit 要显式 `--agent dsh` |
| `MIAI_SERVE` | `1` 等价 `--serve`：允许多条连接并存，但同一时间只有一个活跃连接 |
| `MIAI_LOG_LEVEL` | 人类可读文本日志的最低级别：`debug` / `info` / `warn` / `error` / `silent`。缺省 `info`；空串或非法值也回退 `info`（`src/logger.ts` 的 `parseLogLevel`）。不改变 `events.jsonl` |
| `MIAI_LOG_TS` | 只有精确等于 `1` 时，每行前面加进程内单调毫秒前缀（形如 `+000123ms `）。其它值不加 |
| `QWEN_ASR_TURN_DETECTION` | `manual`（默认）或 `vad`。`vad` 时 `src/voice-config.ts` 把客户端 `commitMs` / `sttCommitMs` 收成 0，并且不传 `openQuietMs`，于是 `VOICE_COMMIT_MS` / `VOICE_STT_COMMIT_MS` / `VOICE_OPEN_QUIET_MS` 不再生效，避免和服务器 VAD 各切一次。服务端静音窗是 `QWEN_ASR_VAD_SILENCE_MS`（默认 `200`，下限 200） |
| `LIVE_API_KEY` / `OMNI_API_KEY` / `DASHSCOPE_API_KEY` | 音频直出车道的 key。`resolveLiveApiKey`（`src/voice-config.ts`）的优先级是 `LIVE_API_KEY` > `OMNI_API_KEY` > 方言回落（OpenAI 方言/URL 用 `OPENAI_API_KEY`，其余用 `DASHSCOPE_API_KEY`），只含空白当没配。CLI（`src/main.ts`）、Web 插件、评测沙盒（`bench/eval/server.ts` 经 `assemblePipelinePlan`）同一份 |
| `DSH_BIN` | dsh 可执行文件，缺省 `dsh`；`src/session.ts` 读它。用绝对路径可以绕开 systemd 的 PATH |
| `DSH_PATCH` | `--patch` 层的路径（通常是 `mcp/camera.yml`）。**不要写死 `releases/<id>`**：生产指向 `<部署路径>/current/mcp/camera.yml`，切版本后自然跟着 `current` 走 |
| `MEMORY_FILE` | `mcp/mcp-memory.mjs` 的写入目标，缺省 `~/voice-workspace/MEMORY.md`；`--work-dir` 不是缺省值时必须同步设置，否则和 `agent-instructions` 读的 `MEMORY.md` 不是同一份。探针必须指到独立文件 |
| `MEMORY_MAX_BYTES` | `remember` 的字节上限，缺省 `4096`。超限从最旧条目丢（`trim` 留下文件开头三行，再从条目头删）；空白折叠后的正文已在文件里则不追加 |
| `VOICE_AGENT_SESSION` | 会话指针文件路径，缺省 `~/.voice-agent/session.json`。空串/纯空白按未设处理。同机第二实例（bench、探针）必须指到别处，见「会话指针与恢复」 |
| `MIAI_TASK_LEDGER_FILE` | 后台任务与播报 Outbox 统一账本（Schema v2），缺省 `~/.voice-agent/background-tasks.jsonl`；显式设为空串 `""` 时不写盘、不拿锁，构造 `InMemoryBackgroundTaskLedgerV2`（Outbox 是账本自己的那一份，语义与持久账本一致；见 `src/main.ts`。旧 `MIAI_ANNOUNCE_FILE` / `MIAI_ANNOUNCE_MAX` / `announce.jsonl` 已退役） |
| `VOICE_VAD` | 缺省 `auto`。`energy` / `0` / `off` / `false` 退回能量门，不加载 ONNX。其它值（含 `auto`）尝试 Silero v5。见下节 |
| `VOICE_VAD_MODEL` | 非空则原样当模型路径（相对路径也可以，存在性由加载时再查）。空则按下面的顺序找 `models/silero_vad.onnx`；显式给了但文件缺失时**不会**自动下载 |
| `--host` | 缺省 `127.0.0.1`；上公网由部署方显式给 `0.0.0.0`（**且必须配齐 `MIAI_TLS_*` 与 `MIAI_TOKENS`**） |
| `TASK_CONTROL_ROUTER` | 仅精确等于 `0` 时关闭 Pure Live 的任务控制面。其它值（含未设置）只要下面的 key 非空就会装配。只接在 `VOICE_PIPELINE=live` 的装配里（`src/runtime/pipeline-assembly.ts` 的 `autoTaskControlRouter`） |
| `TASK_CONTROL_API_KEY` | 控制面的 key。`trim` 后为空则改用 `DASHSCOPE_API_KEY`；两者都空则**不装配**路由器，编排层继续走本地同步判据。不读 `OMNI_API_KEY` / `LIVE_API_KEY` |
| `TASK_CONTROL_MODEL` | 控制面模型。`trim` 后为空则用 `src/task-control-router.ts` 的 `DEFAULT_TASK_CONTROL_MODEL`（`qwen3.8-flash`） |
| `TASK_CONTROL_BASE_URL` | 控制面 OpenAI 兼容根地址。`trim` 后为空则用代码缺省 `https://dashscope.aliyuncs.com/compatible-mode/v1`（请求路径再接 `/chat/completions`） |
| `VOICE_ASYNC_TIMEOUT_MS` | Pure Live 异步后台等待上限，缺省 `180000`（`pipeline-assembly.ts` 的 `envNum`）。`0` 与其它非正值在 `BackgroundTaskBus` 里不挂计时器。到期把该 attempt 记成 `unknown`，**不**发失败播报 |
| `DSH_TURN_TIMEOUT_MS` | `DshSession` 等一轮结束的上限，缺省 `120000`（`src/voice-config.ts` 的 `resolveDshTurnTimeoutMs`）。空串或 `"0"` 被 `envNumberFrom` 当成未设置，退回缺省；解析结果不是正数则启动抛 `RangeError`。超时抛 `DshError`，`kind: 'timeout'`（码 `DSH_TIMEOUT`） |
| `VOICE_REFINE_ASR` | 只在 `live` 装配里解析。未设成 `0` / `false` / `off`、且能选出后端和 key 时，委派 dsh 前对整句 PCM 再精转一次；失败、空串或与流式文本相同则仍用流式结果，不阻断委派。单测进程（`NODE_TEST_CONTEXT` 非空）还要显式 `=1` 或注入 fetch 才发请求 |
| `VOICE_REFINE_ASR_PROVIDER` / `VOICE_REFINE_ASR_URL` / `VOICE_REFINE_ASR_API_KEY` / `VOICE_REFINE_ASR_MODEL` / `VOICE_REFINE_ASR_TIMEOUT_MS` | 显式 `PROVIDER=openai` 或 `dashscope` 优先。否则：URL 非空且不含 `dashscope`，或有 OpenAI key 且（没有 `DASHSCOPE_API_KEY` 或 `MIAI_STT` 以 `openai` 开头）时走 OpenAI；再否则有 DashScope key 走 DashScope；都没有则精转关闭。专用 key 优先于 `OPENAI_ASR_API_KEY` / `OPENAI_API_KEY` / `DASHSCOPE_API_KEY`。模型缺省 `qwen3-asr-flash` 或 `gpt-4o-transcribe`。超时缺省 `3500` ms，只有正有限数才覆盖。OpenAI 的 URL 再回落 `OPENAI_ASR_BASE_URL` / `OPENAI_BASE_URL` |
| `VOICE_REFINE_ASR_CORPUS` | 精确 `0` 关闭精转热词（`src/runtime/asr-context.ts`）。热词文件读不到就当没有，不抛 |
| `OPENAI_TTS_API_KEY` / `OPENAI_TTS_BASE_URL` / `OPENAI_TTS_MODEL` / `OPENAI_TTS_VOICE` / `OPENAI_TTS_SAMPLE_RATE` / `OPENAI_TTS_SPEED` / `OPENAI_TTS_INSTRUCTIONS` | `--tts openai`（别名 `openai-tts`）。key 回落 `OPENAI_API_KEY`，没有就启动失败。URL 回落 `OPENAI_BASE_URL`，再缺省 `https://api.openai.com/v1`。模型缺省 `gpt-4o-mini-tts`，音色缺省 `alloy`，采样率缺省 `24000`（设了必须是正有限数）。`SPEED` 未设则请求不带语速，设了必须是正有限数。`INSTRUCTIONS` 空白则不发风格字段 |
| `OPENAI_ASR_DIALECT` | 只用于 `--stt openai-realtime`。未设置时固定 `openai-ga`（不按 URL 嗅探）。别名：`dashscope` / `qwen`，`openai-beta` / `openai-v1` / `beta`，`openai-ga` / `openai` / `ga`；其它显式值直接抛错。上行采样率：DashScope 16 kHz，OpenAI 两档 24 kHz |
| `LIVE_DIALECT` / `OMNI_DIALECT` | 直播与影子的 Realtime 方言，`LIVE_DIALECT` 优先。两者都未设置时按 URL 嗅探（含 `openai.com` → `openai-ga`，含 `dashscope` → `dashscope`），否则 `dashscope`。别名与非法值同 `OPENAI_ASR_DIALECT`。DashScope 上行 16 kHz、下行 24 kHz；OpenAI 两档上行和下行都是 24 kHz |
| `FAST_LANE_CANCEL` | 快车道胜出后怎么处置在途 dsh（cascade 装了文本快车道时，以及旧的 `FrontedAgent`；`live` 不装文本快车道）。除精确的 `sigint` / `off` 外都是 `rpc`：调用 `cancelTurn`。`src/fronted-agent.ts` 注释写当前 SDK 运行时没放行 `session/cancel`，实际效果是让那一轮跑完。`sigint` 映射 `interrupt`（`interruptTurn`：SIGINT，进程退出，下一轮重启；同文件与 `src/providers.ts` 注释记实测多花约 2 s）。`off` 不取消 |
| `FAST_LANE_WINDOW_CHARS` | 快车道历史窗的字符预算，缺省 `800`（空串或非法值退回 `800`）。`FrontedAgent` / `CascadeAgent` 再 `Math.max(200, …)` 钳到至少 200 |
| `COSYVOICE_FIRST_BATCH_CHARS` | CosyVoice 流式合成**第一批**至少几个字才送出，缺省 `1`，再 `Math.max(1, Number(…))` 钳到至少 1。后续批次仍是代码里的 `STREAM_BATCH_CHARS`（10） |

`DSH_BIN` / `DSH_PATCH` 属于 dsh 的启动环境。某些 dsh 版本会拒绝 `.env` 里出现
`only the launching environment may set` 的键，这类值放 systemd unit 或显式 `export`，
不要只写进 `shared/.env`。

### 任务控制面与后台失败口播

路由器只在 **live** 装配、且 key 齐、且 `TASK_CONTROL_ROUTER` 不是 `0` 时存在。
单次 HTTP 上限是 `src/task-control-router.ts` 的 `DEFAULT_TIMEOUT_MS = 2500`
（另有一条 `timeoutMs + 50` 的硬超时，防止自定义 `fetch` 不看 `AbortSignal`）。
请求体固定 `temperature: 0`、`max_tokens: 160`、`enable_thinking: false`、
`response_format: json_object`。空话、或快照里既没有候选也没有暂停/可续播/正在播的公告，
直接 `{ kind: 'none' }`，不发 HTTP。HTTP 非 2xx、解析失败、超时、调用方中止，都同样落
`none`，不把异常抛进热路径。

`LiveOrchestrator.respond` 只在 `hasTaskControlContext` 为真时才等这次仲裁
（有候选、有暂停/可续播公告、正在播报，或 inner 报告还有后台活）。没有上下文则
0 次调用。`prefetch()` 可以在定稿时先发同一句（按文本 + 快照 `version` 复用），
但它固定返回 `false`，不触发外部 TTS 预热。裁决还要过本地护栏；对不上当前快照就降级。
路由器在场时，Omni 的 `cancel_task` 事件被忽略，取消只走控制面。`none` **不会**再被
旧的取消/暂停正则接过去。

后台执行失败的口播不念原始英文。`src/backend-error.ts` 的 `classifyBackendError`
把错误收成六类，每类一句固定中文（`BACKEND_FAILURE_SPEECH`）：

| 类别 | 什么时候落到这里 | 念出来的话 |
|---|---|---|
| `billing_quota` | HTTP 402，或远端码如 `insufficient_balance` / `quota_exceeded` | 后台服务余额不足，刚才那个任务暂时没法查。 |
| `rate_limit` | HTTP 429，或 `rate_limit` / `too_many_requests` | 后台服务现在请求太频繁，刚才那个任务没查成，稍后再试试。 |
| `timeout` | `kind === 'timeout'`、码 `DSH_TIMEOUT`、HTTP 408/504，或文本里的 timeout / 超时 | 刚才那个任务查得太久超时了，稍后可以再让我试一次。 |
| `upstream_unavailable` | `kind` 为 `disconnected` / `not_ready`，码 `DSH_DISCONNECTED` / `DSH_NOT_READY`，其它 5xx，或连接类文本 | 后台服务暂时连不上，刚才那个任务没查成，稍后再试试。 |
| `cancelled` | `name === 'AbortError'` 或码 `ABORT_ERR`，或文本里的 cancelled / 已取消 | 刚才那个任务已经取消了。 |
| `unknown` | 上面都没对上 | 刚才那个任务没跑成，稍后可以再让我试一次。 |

`DSH_TURN_ERROR` 和 `DSH_EMPTY_ANSWER` 是 `src/session/types.ts` 里的 `DshError` 码，
**不是**上面表里的类别。结构化字段对不上时才看文本；文本也没有 timeout / 断连 / 取消
这些词，就落 `unknown`。沿 `cause` 最多看 16 层。

原生终局是 `failed` 时，回退播报用这段分类口播（`BackgroundTaskBus.resolveNativeFallbackSpeech`），
不把缓存进度当失败正文。`detail` 只有在已经带情绪标签、是中文、且没有
`request_id` / 堆栈这类机器噪声时才原样保留。回退计时缺省
`DEFAULT_NATIVE_SPEECH_FALLBACK_MS = 2500`；静默任务或把回退设成非正值时不挂计时器。
这和 `VOICE_ASYNC_TIMEOUT_MS` 不是一回事：异步等待到期只 `markUnknown`，明确不播「失败」。

`scripts/patch-sdk-cancel.mjs` 现在补的是 v2 定向取消（`childIds` / `jobIds`）。
`--check` 退出码 0 表示 v2 在，3 表示不在；只剩 v1 的主轮取消也算不在，重跑脚本会原地升级。
用法与退路见 [TOOLS.md](./TOOLS.md) §9.1。

最短人声与分层预卷属于 `src/voice-config.ts` 的二级热路径常量（不通过环境变量覆盖），由 `buildVoiceRuntimeConfig` 直接填进 `gate`：

| 常量 | 默认 | 写进 |
|---|---:|---|
| `DEFAULT_MIN_SPEECH_MS` | `120` | `gate.minSpeechMs`。本段有声累计不够时，封段、ASR 封段、投机、判停预跑都不开火 |
| `DEFAULT_ASR_PREROLL_MS` | `320` | `gate.asrPrerollMs`。开门时喂给 ASR 与 Omni 的预卷尾窗 |
| `DEFAULT_GATE_PREROLL_MS` | `800` | `gate.prerollMs`。TurnJudge 仍吃完整这一段 |

### 神经 VAD（Silero v5）模型与降级

模型文件是 `models/silero_vad.onnx`。`.gitignore` 忽略 `models/*.onnx`，**不进 git**；
`scripts/pack-server-bundle.mjs` 的部署包清单里只有 `models/README.md`，**不带 `.onnx`**。
新机器把文件放进部署目录的 `shared/models/`（`remote-deploy.sh` 会把它链成 release 的
`models/`），或设 `VOICE_VAD_MODEL` / `VOICE_MODELS_DIR`。

未设置 `VOICE_VAD_MODEL` 时，`resolveVadModelPath` 按固定顺序找第一个存在的文件。
其中第 3–5 档是相对**这个模块文件**的 URL，CLI 与插件同步副本因此落到不同目录：

1. `VOICE_MODELS_DIR` 下的 `silero_vad.onnx`（设置了才看）
2. 进程 cwd 下的 `models/silero_vad.onnx`
3. `../../models/silero_vad.onnx`。文件在 `src/runtime/` 时这是仓根 `models/`
4. `../../../models/silero_vad.onnx`。文件在 `packages/dsh-voice-web/src/voice/runtime/` 时这是插件包内的 `models/`
5. `../../../../../models/silero_vad.onnx`。同一份插件副本再往上，回到仓根 `models/`
6. `defaultModelCacheDir()`：缺省 `~/.voice-agent/models/`，可用 `VOICE_MODELS_DIR` 改

本地全缺失、且没有显式给 `VOICE_VAD_MODEL` 时，会尝试首次启动自动下载到上面那个缓存
目录，先写临时文件、**SHA-256 校验通过才原子改名**。开关是
`VOICE_AUTO_DOWNLOAD_MODELS`：显式 `0|off|false|no` 关闭、`1|on|true|yes` 开启；
默认在真实运行态开启，在 `CI` / `NODE_TEST_CONTEXT` 下关闭。镜像可用
`VOICE_MODEL_BASE_URL` 覆盖（只接受 HTTPS，或本机 HTTP）。下载失败只打一行日志。

`loadSharedVad` 由 CLI（`src/main.ts`）和 Web 插件（`packages/dsh-voice-web/src/boot-voice-stack.ts`，同步后的 `voice/runtime/vad-bootstrap.ts`）共用。
找不到文件，或 ONNX 加载失败，都打一行日志并返回 `null`，能量门接着用，**不阻断启动**。
神经门接上的标志是启动日志里的 `VAD Silero v5 神经 VAD 已就绪`（后面带加载毫秒和模型路径）。
退回时是 `退回能量门`，显式关掉时是 `能量门（VOICE_VAD=…，神经 VAD 已关闭）`。
缓存目录在服务用户的 HOME 下；服务用户与 SSH 用户不同、目录不可写时，自动下载会失败并
退回能量门。

### 声学判停（Smart Turn v3.2）模型与降级

模型文件是 `models/smart-turn-v3.2-cpu.onnx`（8 679 182 字节），同样不进 git、不进部署包。
`src/runtime/turn-judge-bootstrap.ts` 的 `resolveTurnJudgeModelPath()` 先读
`TURN_JUDGE_MODEL`（兼容旧名 `SMART_TURN_MODEL`），否则按 `VOICE_MODELS_DIR`、cwd、
相对模块文件的三档路径、`~/.voice-agent/models/` 找第一个存在的
`smart-turn-v3.2-cpu.onnx`；同样支持 `VOICE_AUTO_DOWNLOAD_MODELS` 的首次下载与
SHA-256 校验。`loadSharedTurnJudge()` 在进程启动时加载一次并用 1 s 低幅正弦预热；
CLI、Web 插件、评测沙盒三端共用。推理默认在独立 Worker 线程（`src/turn-judge-worker.ts`）
里执行，主线程只负责拷最后 8 s PCM、transfer 与收口；`TURN_JUDGE_MODE=inline` 才回退
主线程同步推理（对照 / 紧急回退），缺省或其它值都按 `worker`。
特征提取是纯 TypeScript（`src/whisper-features.ts`，400 点混合基 FFT），推理走
`onnxruntime-node` 动态 `import` —— **不再需要 `TURN_JUDGE_PYTHON` / `TURN_JUDGE_SCRIPT`，
也不需要 Python 运行时**。`TURN_JUDGE=0|off|false`（兼容 `SMART_TURN`）显式关闭；
模型缺失、加载或预热失败都打一行日志并退回固定合并窗口，**不阻断启动**。
接上的日志是 `声学判停  Smart Turn v3.2 进程内 ONNX 已就绪（… ms，Worker 线程，p=…，模型路径）`；
`TURN_JUDGE_MODE=inline` 时同一行写 `主线程 inline`。

自签证书：

```bash
openssl req -x509 -newkey rsa:2048 -nodes -keyout key.pem -out cert.pem -days 1 \
  -subj '/CN=miai-local' -addext 'subjectAltName=IP:127.0.0.1'
MIAI_TLS_KEY=key.pem MIAI_TLS_CERT=cert.pem node src/main.ts --listen 8768
node tools/fake-phone.ts --port 8768 --sbc tmp/voice.sbc --tls --ca cert.pem
```

客户端把 CA 打进包再严格校验，等价于证书 pinning —— 不需要自研应用层加密。

### 证书到期与轮换

服务端**不会因为证书过期而停止启动**：它照常监听，只是每一次 TLS 握手都会失败，
客户端只看到「连不上」。所以到期这件事必须在还能用的时候喊出来：

- `loadTls()` 读证书的 `notAfter`（[`src/tls-cert.ts`](../src/tls-cert.ts)），
  **剩 30 天**起在启动日志里提醒，**剩 7 天**升级成紧急，**过期后**明确写出
  「每一次 TLS 握手都会失败」以及换证书的命令。
- 判据是纯数字逻辑，`tests/tls-cert.test.ts` 钉住了阈值（这类提醒平时看不见，
  写反了不会有任何症状，直到过期当天）。

轮换顺序（**先加新的，再撤旧的**，反过来就是换证当天所有客户端同时连不上）：

```bash
# 1. 新证书与旧证书**并存**：服务端可以只配一张，所以这一步改的是客户端
#    （老仓 scripts/gen_server_pin.py --append，把新公钥追加进 server-pin.txt）
# 2. 发布带新旧两个 pin 的客户端，等旧客户端退场
# 3. 服务端换证书文件，重启（同一把私钥的话客户端 pin 不用动）
# 4. 客户端收尾：只留新 pin
```

自签模式下**换证书必须同步换客户端的 `local-ca.pem`** —— pin 只钉公钥，
不提供 CA 锚。仅续期、复用同一把私钥时，pin 不变。

证书文件权限应当是 `600`：`chmod 600 key.pem cert.pem`。

**公网可及就必须要鉴权。** 没有 `MIAI_TOKENS` 等于谁都能往这个端口推音频。配了之后，
`Hello` 里不带 token 会收到 `Control: auth_required` 并被断开。

## 本机控制口

**控制口是服务级的**：进程起来时建一次（`--listen + 2`，`PHOTO_CTL_PORT` 可覆盖，只绑
`127.0.0.1`），到进程退出才 `close()`。设备重连**不重开端口**，靠热切换 handlers：

- 连接上来 → `setHandlers(handlers, token)` 接管路由；
- 连接断开 → `setHandlers(null, 自己)` 摘回「没有设备」，**必须带令牌** —— 旧连接迟到的
  收尾不许把已经接管的新连接清掉（弱网重连时「旧断开晚于新接管」是常态）；
- 早先「每条连接建一个」的写法会在重连时 `EADDRINUSE`，而且还在监听的旧 server 会把
  `/say`、`/take_photo` 路由给**上一条已经关闭的连接** —— 现场表现是「手机重连一次之后，
  MCP 拍照就全都没反应了」（原委见 [`src/tool-control.ts`](../src/tool-control.ts) 顶部）。

`--serve`（或 `MIAI_SERVE=1`）下允许多条连接并存，但**同一时间只有一个活跃连接**：新连接
完成鉴权就 `evict()` 掉旧的（断开旧 TCP，共享槽整体交给新连接；旧连接迟到的收尾只收自己
的 TTS / ASR / 档案，不许再动控制口与播报）。

| 路由 | 作用 |
|---|---|
| `POST /say`（body = 一句话） | 当作"用户说了这句"，走正常轮次 → agent → TTS → 下发 |
| `POST /take_photo` | 让设备拍一张，返回 JPEG |
| `POST /end_session` | 按"说完这句就挂断"处理 |

```bash
curl -X POST --data '你好，介绍一下你自己' http://127.0.0.1:8770/say
```

**安全面**：这条口子没有鉴权，本机任何进程都能往里塞话。只绑 `127.0.0.1`、别转发出去。
插件形态里它应该被删掉 —— 直接给 agent 注册工具（`ctx.tools.register`）比绕 HTTP 更窄。

`mcp/mcp-camera.mjs` / `mcp/mcp-session.mjs` 读 `PHOTO_CTL_URL` / `PHOTO_CTL_HQ_URL` /
`PHOTO_CAPS_URL` / `SESSION_CTL_URL`。不显式设这些 URL 时，它们按 `PHOTO_CTL_PORT` 拼
`127.0.0.1` 地址；`src/main.ts` 在启动 dsh **之前**用 `--listen + 2` 把 `PHOTO_CTL_PORT`
写回环境，所以改 `--listen` 不需要手改脚本。反过来，一旦在 `.env` 里显式写了这些 URL，
就必须和当前 `--listen` / `PHOTO_CTL_PORT` 对齐，否则拍照、挂断会静默打到空端口。

## 事后排障：原始档案

出问题之后不能靠猜。`MIAI_ARCHIVE_DIR` 一开，**每条连接**都留一份完整档案：

```text
<root>/<时间戳>-<对端地址>_<端口>/
  meta.json      当时的增益、门限、采样率、provider、模型（档案必须自解释）
  events.jsonl   时间线，每条都带三条流当时的字节偏移
  uplink.sbc     手机发来的原始 mSBC，未解码（可换增益重新解码）
  uplink.pcm     解码后 PCM16 16 kHz，**放大前**（可任意重算增益/门限）
  downlink.pcm   下行 TTS PCM16 24 kHz
```

```bash
MIAI_ARCHIVE_DIR=/var/lib/miai/archive   # 空 = 关（默认）
MIAI_ARCHIVE_MAX_MB=80                   # 单段上限，到顶另起 `…--2`
MIAI_ARCHIVE_KEEP=20                     # 保留多少个会话目录
```

**为什么必须留"放大前"的 PCM**：像"小声说话识别不出来"这种问题，事后必须能在不同增益 /
门限下重放判断，而不是拿已经放大的波形去猜原始电平。旧的 `DUMP_DIR`（`up/down_<turn>.pcm`）
已被取代 —— 那套只覆盖播放期，恰好漏掉"用户说话但没成句"，而且同名文件会被下一条连接覆盖。

## 延迟报告

```bash
node scripts/observe.ts <会话目录>               # 一把梭：事实源清单 + 分段 + 审计 + dsh 对齐 + 模型行为
node scripts/latency-report.ts <会话目录>        # 逐轮"用户说完 → 听到第一个字"分解
node scripts/latency-report.ts <root> --all     # 每个会话各出一份
node scripts/said-audit.ts <会话目录>            # 逐轮「用户说了什么 → 被问了什么 → 答了什么 → 听到多少」
```

纯读，不改档案。`p50` / `p90` 在本项目**只有一个意思**：闭嘴 → 出声（用户停止说话到第一块
音频下发），别拿它和单段数字并列。分段口径与缺仪表语义见
[`src/latency-report.ts`](../src/latency-report.ts)，字段级说明见
[TOOLS.md](TOOLS.md) §12.1。

## 诊断探针

[`scripts/probe-omni-inject-speak.mjs`](../scripts/probe-omni-inject-speak.mjs)
在一条 DashScope Realtime 连接上检查 Pure Live 的空窗汇报：dangling `tool_call`
（故意不回 `function_call_output`）之后，`conversation.item.create`（`role: user`）
紧接着 `response.create` 还能不能出声，以及下一轮还记不记得注入的事实。
这就是 `OmniShadow.speakFromText` 的在线复现。`session.update` 的 instructions
以 `src/persona.ts` 为准，工具描述以 `src/omni/protocol.ts` 的 `DELEGATE_TOOL` 为准
（车道时序在 `src/omni/shadow.ts`；`src/omni-shadow.ts` 只重导出）。
探针脚本自己嵌了一份副本，不 import `.ts`，不会跟着源码自动变。口径见
[OMNI-LANE.md](./OMNI-LANE.md) §10.1 与 §12.5。

```bash
DASHSCOPE_API_KEY=<key> node scripts/probe-omni-inject-speak.mjs
```

没有 key 时打印用法并以退出码 2 结束，不发起连接。三轮共用一条连接：

1. 用户让查设备数据。看有没有 `tool_call`，并且不回 `function_call_output`。
2. 回到 ready 后立刻 `conversation.item.create` + `response.create`，量 `audio_ms`、输出字节、转写、协议错误、有没有再次委派。
3. 追问第 2 轮注入的事实，看转写里还在不在。

可选环境变量：`OMNI_MODEL`（默认 `qwen3.8-omni-flash-realtime`）、`OMNI_PROBE_PCM`
（16 kHz / s16le / 单声道裸 PCM，用来代替第 1 轮的文本）。脚本不 import `.ts`，只用已安装的 `ws`。

## 后台任务账本与待补播（Schema v2）

后台任务执行态与离线待补播已合并进同一份 Schema v2 单文件账本（`FileBackgroundTaskLedgerV2` + 账本内的 `AnnouncementOutbox`，详见 [ADR-0006](adr/0006-ledger-v2-outbox-correlation-compaction.md)），默认路径 `~/.voice-agent/background-tasks.jsonl`（`MIAI_TASK_LEDGER_FILE` 可改；**显式设为空串 `""` 时不写盘、不拿锁**，构造 `InMemoryBackgroundTaskLedgerV2`，Outbox 仍是这份账本自己的那一份）。路径按**进程的 `homedir()`** 算，不读 `DEPLOY_DSH_HOME`；服务用户与 SSH 用户不同时，要确认写的是服务用户的目录。旧 `announce.jsonl`、`MIAI_ANNOUNCE_FILE` 与 `MIAI_ANNOUNCE_MAX` 已退役。Web 插件的空串分支与独立进程相同（`packages/dsh-voice-web/src/boot-voice-stack.ts`）。

现行语义是 **单文件追加 WAL + 统一 Outbox 唯一真相源**：

- **严格版本与单写者锁**：只接受 `schema: 2`（遇到旧 v1 账本文件立即抛 `LedgerSchemaMismatchError`，不做静默迁移或跳行）；打开时通过同目录硬链接锁防止双进程并发写同一账本；
- **执行与投递解耦**：宿主原生 `job/settled` / `subagent.finished` 到达时按策略 A1 立即落执行终态（`completed`/`failed`，`enqueue: false`），后续自发轮正文到达再按真实 `sourceRefs` 与宿主 `noticeId` 幂等键入队 Outbox；正常直结路径通过单次 `tx` 事务批写原子提交 `[attempt.result, announce.enqueued]`，崩溃尾部不完整事务会在重启打开时自动截断回滚；
- **断连与重连补播**：断连 `dispose()` 不把未播条目判成 `dropped`，也不再回灌第二份文件——所有未确认播报的条目始终以 `pending` 留在 `ledger.outbox`（完整保真 `speech` / `verbatim` / `emotion` / `needsConfirm` / `query` / `sourceRefs`），下一次连接建立时从 `outbox.listPending()` 恢复，所有播报出口统一经 `outbox.recordAttempt` 回写（`spoken` / `interrupted` 分级早断重播或转 `partially_delivered` / `dismissed`）；
- **崩溃安全压缩**：账本支持 `compact()` 原子压缩（先写临时快照再 `fsync` + 原子 `rename`），始终保留所有 `pending` Outbox 条目、所有非终态任务及被公告引用的任务。

排障先看权限与锁文件：文件或目录对服务用户不可写、或同机另一进程仍持有 `.lock` 时，会在启动期打账本打开失败日志；清理残留锁前先确认没有第二个进程正在使用同一账本文件。

正常启动会打一行摘要：`账本      <路径>（epoch=…，seq=…，任务 N 条，待播 M 条，启动恢复 K 条）`。
显式空串（`MIAI_TASK_LEDGER_FILE=""`）时是
`账本      内存模式（MIAI_TASK_LEDGER_FILE=""，不写盘、不拿锁，epoch=…）`；打不开是
`任务账本打开失败: …` 并以退出码 2 结束（锁冲突不退化成第二个写者）。

只读体检（不改 WAL）：`node scripts/check-ledger-wal.ts [--strict] <wal 路径>`。
默认只打印 `src/ledger-health.ts` 的 `checkLedgerWalHealth` 报告，退出码恒为 0；
`--strict` 且报告 `ok === false` 时退出码 1；缺路径、未知选项或给了两个路径时退出码 2。

## 会话指针与恢复

`DshSession` 只用一份指针判断「会话历史还在不在」：`~/.voice-agent/session.json`
（`VOICE_AGENT_SESSION` 可改；空串/纯空白按未设处理）。文件内容是
`{"id":"<session-id>","at":"<ISO 时间>"}`；读取时只认 `id`。dsh 的会话正文在
`~/.dsh/sessions/<workspace>/<id>/`，**指针和会话目录必须同时存在**才算能续；
默认两者都在进程的 `homedir()` 下（dsh 自己实际用哪个 sessions 根，取决于它继承的
HOME/DSH_HOME），`DEPLOY_DSH_HOME` 不参与。

### 指针怎么写

- **SDK 模式**的新会话：先生成 `session-<uuid>` 并**先把指针落盘**，再发第一轮 prompt；
  headless 模式是拿到结果之后再保存（两种模式都用同一份指针文件）；
- 续会话：`session/resume` 失败时，打一行
  `恢复 <id> 失败，改开新会话`，换新 id 并**尝试**覆盖指针（覆盖失败时旧指针仍原样）；
  headless 模式续会话失败会先 `reset()` 再开新会话，指针同样只有保存成功才更新；
- 写指针：同目录临时文件 → `write` → `fsync` → `close` → 原子 `rename`。任何一步失败
  都删临时文件、返回 false，**旧指针逐字节不变**，只打
  `会话 id 保存失败`。这一轮不会因此失败；但如果新会话的指针没写上，下一轮还会从旧
  指针恢复，或者开出另一个新会话。

**不要就地 truncate 或直接写 `session.json`**：它是历史还在不在的唯一指针，写坏一次
就找不回来。手工恢复时也走临时文件 + `mv`。

### 撤不回 / 结果未知（SDK 的 `session/fork`）

用户插话后，上一轮如果已经答完，会用 `session/fork` 把那一轮从历史里切掉。结果分五种，
`takeRollbackOutcome()` 取一次就清：

| 结果 | 指针 | 后续 |
|---|---|---|
| `ok` | 先落盘子会话 id，再切 `openSessionId` | 旧会话目录找得到才登记进 `<指针目录>/superseded.jsonl`；至少保留 7 天，下一次有会话被透明化时才清理到期项；下一轮续子会话 |
| `failed` | 不动 | 明确收到 RPC 错误，或 host 不支持 fork；继续旧会话，不自动重试；host 不支持时日志会提示 `scripts/patch-sdk-fork.mjs` |
| `unknown` | 不动 | fork 超时 / 断线，可能已生效也可能没有；**保留切点**，普通下一轮仍续旧会话，只有同一张票据显式再试才重放 |
| `pending` | 不动 | 还在做；不能当成功 |
| `none` | 不动 | 没有撤回请求 |

要点：

- `unknown` / `pending` **不是成功**，不能据此换指针、不能自动重试，也不能把切点丢掉；
- 普通下一轮不会消费保留的切点；只有显式 `rollbackTurn(同一张票据)` 才重试；
- fork 与 `ask` 共用一条串行队列：fork 没回时新 `ask` 不会在旧会话上抢跑；同一张票据
  重复调用不会并发第二次 fork；
- fork 超时是 2 s（`FORK_TIMEOUT_MS`）；成功才会清撤回账本并登记 `superseded`；
- `superseded` 清理只删 `~/.dsh/sessions` 根下、目录名正好等于 id 的那一层，且绝不删
  当前 `openSessionId`。目录找不到就跳过，不会误删别处。**没有定时清理**：只有下一次
  `retire` 顺手做一次。

### 恢复步骤（手工，不新增自动化）

1. **先停进程**，避免它在你看指针时又写一次。
2. 只读确认指针：`cat ~/.voice-agent/session.json`（或 `$VOICE_AGENT_SESSION`）。
3. 在 dsh 的 sessions 根下找对应目录：
   `find ~/.dsh/sessions -maxdepth 2 -type d -name '<session-id>'`。
4. 指针指向的 id 还在、目录也在：直接重启即可，代码会 `session/resume`。
5. 指针坏成非 JSON、或指向已不存在的 id：旧会话目录若还在，把指针原子写回那个 id
   （临时文件 + `mv`）；若目录也不在，只能接受开新会话。**不要**为了「清干净」删除
   `~/.dsh/sessions`，那是在删历史。
6. 指针写失败但进程还活着：看日志里的 `会话 id 保存失败`；修目录权限后下一轮保存会恢复，
   旧指针在此期间仍然有效。
7. dsh 拒绝续会话（「was recorded in X, not Y」）时，是 `--work-dir` 变了。固定
   `--work-dir`，或接受新会话；不要靠改指针绕过 cwd 绑定。

### 同机第二实例

默认指针是**按用户**算的，不是按实例：两个进程共用 `~/.voice-agent/session.json` 时，
后写的会把先写的会话 id 盖掉；会话又绑定创建目录，被盖的那个下一轮恢复失败、静默开新
会话，历史就这么丢了。bench、探针、第二个 harness 必须：

```bash
VOICE_AGENT_SESSION=<另一份指针路径> ...
```

并把 `MIAI_TASK_LEDGER_FILE` 也指到别处（或设为空串改用内存账本），否则双实例会因单写者锁冲突或后台账本互相串。

## 播放进度：估算 + 设备回执

设备在 `Hello` 里声明了 `played` 能力时，`turn-runner` 等设备的回执再离开 `speaking`；
**估算是下限，回执只能延后**（真机上见过设备在「最后一批字节收到」就回执，比真实播完早
1–3 s，按它收尾会把尾音那段插话窗口关掉）。没有这个能力的设备仍按时长估算
（`audioSeconds + playbackTailMs`）。

回执（委派轮那句「我看看。」）虽然也占 `speaking`，但**不走这条**：它只要播完就
`receiptEnded()` 回到 `thinking`，不等设备回执（`audioDone` 在 `receiptOnly` 为真时直接
忽略）。这个字段在共享内核 [`src/kernel.ts`](../src/kernel.ts) 的 `dialog` 区域里，
`DialogFsm` 现在只是 `KernelRuntime` 的薄门面，读的是 `runtime.state.dialog.receiptOnly`。

两种情况的上限都是「估算 + 余量」，事件丢了不会把一轮挂死。改这块之前先看
`src/turn-runner.ts` 里等待环的注释。

## 上行增益与能量门（成对调，别单动一个）

`MIAI_MIC_GAIN` 和 `VOICE_PEAK_DBFS` 是**一对**：门限按**放大后**的电平算
（`uplink-pipeline.ts`），所以改增益必须同步改门限，否则「用户开口」的触发点会平移。

标定口径：**放大前**的门限 = `VOICE_PEAK_DBFS − 20·log10(MIAI_MIC_GAIN)`。
这个值才是「多大声算开口」，换增益时保持它不变。

**代码默认值不是历史部署值**：三端共用 `src/voice-config.ts`，默认上行 `4×`、门限 `−30` dBFS
（放大前 −42.0 dBFS）。`src/main.ts` 与 `bench/eval/server.ts` 不再自写这份默认。
web 插件 `packages/dsh-voice-web/src/driver.ts` 只把增益盖成 `1×`（浏览器已开 AGC），
门限仍是这份 `−30`（放大前 −30.0 dBFS）。**历史部署（2026-11-23）**的 `.env` 用的是下面
这对 `2 / −46`（放大前仍是 −52.0 dBFS）—— 别把源码默认值当成线上配置，也别把这段历史
当成当前部署状态。

2026-11-23 从 `4 / −40`（放大前 −52.0 dBFS）改成 `2 / −46`（放大前 −52.0 dBFS）：

| | 改前 | 改后 |
|:---|:---|:---|
| 增益 | 4×（+12 dB） | 2×（+6 dB） |
| 门限（放大后） | −40 dBFS | −46 dBFS |
| 触发点（放大前） | −52.0 dBFS | −52.0 dBFS（不变） |
| 真机峰值落点 | **+5.4 … +0.5 dBFS → 每场都硬削波** | −0.6 … −5.5 dBFS |

起因：7 份真机档案的**放大前**峰值是 −6.6 … −11.5 dBFS，乘 4 之后全部越过 0 dBFS，
日志里 `电平 峰值` 频繁报 `-0.0 dBFS`。削波发生在辅音和重音上，mSBC 窄带下
生僻词/书名识别率会雪崩（`20261123-051448` 第 6 轮把《其主之声》听成《基础之森》）。

`电平 峰值` 报的是**放大后**。再出现 `-0.0` 就说明还有人声比这批更响，
下一档是 `1.5 / −48.5`（放大前同样是 −52.0）。
