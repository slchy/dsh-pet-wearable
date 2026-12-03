# 线协议

手机 ↔ 本进程之间的最小协议。**写手机端 / SDK 的人看这一份**；改对话逻辑不需要它。

```
[type:u8][len:u32 LE][payload]
```

| 方向 | type | 名字 | payload |
|---|---|---|---|
| 上行 | 1 | `Audio` | mSBC 或 PCM（由设备档位决定） |
| 上行 | 2 | `Image` | JPEG（用户自己拍的图，不带请求 id） |
| 上行 | 3 | `Wake` | 唤醒事件 |
| 上行 | 4 | `Ping` | — |
| 上行 | 5 | `Status` | v1 状态帧，**已退役**（2026-12-03 起不再解析） |
| 上行 | 6 | `Hello` | 首帧，**任何情况下都必需**：UTF-8 JSON `{proto, deviceId, token, capabilities, resumed?}`（`resumed` 仅为向后兼容解析，不再影响开麦） |
| 上行 | 7 | `Event` | v2：UTF-8 JSON `DeviceEvent` |
| 上行 | 8 | `CaptureImage` | v2：`[idLen:u8][id:UTF-8][JPEG]` |
| 下行 | 1 | `Audio` | PCM16 单声道小端 |
| 下行 | 2 | `Control` | 现役只剩握手期鉴权失败串，见下 |
| 下行 | 3 | `Call` | v2：UTF-8 JSON `DeviceCall` |
| 下行 | 4 | `Welcome` | v2：UTF-8 JSON `{"proto":2}` |
| 下行 | 5 | `Pong` | — |

`Hello` **在任何情况下都必需**：无论是否配置鉴权，首帧都必须是 `Hello`（配了鉴权
还要带合法 token）；没 `Hello`、`proto<2` 或能力不合法都会断开（仅未配鉴权时，
握手前收到 `Ping` 会回 `Pong` 并继续等待 `Hello` 至超时；配了鉴权时握手前 `Ping`
直接回 `auth_required` 并断开）。最小实现见
[`tools/fake-phone.ts`](../tools/fake-phone.ts)。v2 的新增帧见下方「v2」一节。

## 下行控制串（`Control=2`）

现役只剩握手期鉴权失败两条：

| 串 | 什么时候发 | 客户端该做什么 |
|---|---|---|
| `auth_required` / `auth_failed` | 握手期鉴权失败 | 检查 token，别重试同一份凭据 |

> **v1 业务控制串已退役**（2026-12-03）：`stop`、`stop_capture`、`take_photo`、
> `take_photo_hq`、`hq_cancel`、`end_session` 与上行 `Status=5` 均不再解析。
> 业务操作统一走 v2 的 `Call` / `Event` / `CaptureImage`：插话
> `Call{op:'audio.stop'}`、停采集 `Call{op:'listen.stop'}`、拍照 `Call{op:'capture'}`、
> 结束 `Call{op:'session.end'}`（见下方「设备原语」）。`Control` 帧本身只保留鉴权
> 失败（握手期，那时还没有 `Call`）和调试口 `POST /control`（联调用）两条路。

## 上行状态帧（`Status=5`，已退役）

v1 的 `hq_armed` / `hq_image` / `hq_failed` 状态帧随 2026-12-03 v1 协议退役，服务端
不再解析。拍照进度改由 v2 `Event` 上报（`capture.waiting` / `capture.failed`）；
高清原图直接走带请求 id 的 `CaptureImage`，不再需要「下一张算高清」的公告。

## 拍照的时间预算

| 段 | 典型 | 兜底（手机侧 / 本进程） |
|---|---|---|
| 建组 + 入组 + 连相册 | 5.4 s | 15 s / — |
| 提示语 | 1.5 s | — |
| 等用户按快门 + 落盘 | 5–9 s | 20 s / 25 s |
| 下载 + 缩图 + 上行 | 2 s | 20 + 10 + 5 s / — |

本进程只有一个兜底总时长：`MIAI_CONFIRM_TIMEOUT_MS`（默认 40000）。旧的
`MIAI_HQ_ARM_TIMEOUT_MS` / `MIAI_HQ_SHUTTER_TIMEOUT_MS` 已退役，不再读取。
手机侧分段放弃得更早（20 s）并主动上报，所以正常情况下永远是**手机的原因先到**，
这个兜底只管"手机也没消息"。

## 设备原语

判定核只产出 `DeviceCall`，线上就是 `Call` 帧里的那份 JSON（`encodeV2Call`），
所以换设备不用改 `session-core.ts`。

| 下行原语 | 语义 |
|---|---|
| `audio.stop` | 立即停播并清空队列（插话） |
| `listen.stop` | 停采集，不断会话 |
| `listen.start{maxMs}` | 主动开麦听回应，见下方「开麦」 |
| `capture{id,intent}` | 按 `id` 关联、at-most-once、可取消 |
| `capture.cancel{id}` | 幂等 |
| `session.end` | 幂等终态 |

| 上行事件 | 语义 |
|---|---|
| `capture.waiting{id,say?}` | 设备在等用户动手 |
| `capture.failed{id,code,say?}` | 立刻收尾 |
| `presence` / `power` / `summon` / `played` | 宠物环用；`null` = 未知 |

失败码只有 5 个：`unsupported` `busy` `timeout` `cancelled` `failed`。
设备的原因（如没按快门、P2P 没建起来）放在 `say` 里，是给用户听的一句人话，不参与判定。

> **v1 协议已退役**（2026-12-03）：`Control` 业务控制串 / `Status` 状态帧那一套垫片
> （`wire-v1.ts` + `xiaomi.ts`）随手机端只报 v2 一起删了。握手只有一个答案：
> 能力说不清就断开。

## 开麦（`listen.start`）

`listen.start` 只在 v2 里有，而且**只负责把麦克风打开**，不负责出声。小米没有语音会话时
下行 PCM 照样能播（`AudioTrack` 走 A2DP，与会话无关），所以"能不能说"不依赖这条命令。

"麦开了"的信号是**命令发出之后到达的第一帧上行 `Audio`**，服务端自己就能看到，
设备不用另报事件。手机侧的回执（排队成功、SAR ACK）只证明命令进了队列或到了传输层，
不证明设备在采集，不能拿来当这个信号。

小米手机端把 `listen.start` 翻成 `Aivs` id=10（容器字段是 `f11`，不是 `f1`）。
实测从发出到第一帧上行约 0.62 s。`listen.stop` 只停采集、不结束会话，会话留给下一次
开口复用；结束会话是 `session.end`，小米侧对应 `Aivs` id=5（六字段全零，只写 f1 无效）。
这段时间里麦克风没开，用户插话听不到，所以服务端先等首帧再开口；1.5 s 还等不到就照样开口，
宁可听不见插话，也不能沉默。

`maxMs` 是兜底，不是窗口：服务端在回应窗口过期时会主动发 `listen.stop`。
眼镜自己的空闲超时如果比 `maxMs` 更短，会把还没结束的回应窗口截断，所以手机端应把
设备侧的空闲超时设得不短于 `maxMs`。

能力位 `listenStart: false` 的设备（雷鸟能装自己的 APK，麦克风随开随用）不会收到这条命令，
服务端直接开口。

### `Hello.resumed`：向后兼容，不再影响开麦

连接就绪后服务端**不再自动发** `listen.start`；开麦只由播报 / 宠物显式发起（见上）。
所以 `resumed` 已经不影响任何开麦行为。服务端仍按原语义解析这个字段（合法布尔值才采信），
老 App 带着它不会出错；新 App 也不必再为「自动重连」单独计数。

| 情况 | `resumed` | 服务端 |
|---|---|---|
| 用户点开通道 / App 启动后第一次连 | 不带（或 `false`） | 照常解析，不开麦 |
| supervisor 自动重连 | `true` | 照常解析，不开麦 |
| 老 App（不认识这个字段） | 不带 | 按 `false` 解析，不影响握手 |

设备上报 `presence: false`（未佩戴）时，后台播报不自动开麦也不出声，条目留在队列里；
收到 `presence: true`（戴回）后补播。

## v2（向下兼容）

握手只有一个答案：`Hello` 自报合法能力就建链，否则断开。

```text
设备 ── Hello{proto:2, capabilities} ──▶ 服务端
     ◀── Welcome{"proto":2} ────────── 认了：之后用 Call / Event / CaptureImage
     （直接断开）                       没 Hello / proto<2 / 能力不合法
```

- **没有 v1 兜底**：能力说不清时继续服务只会让每条原语各自静默失效
- `proto` 更高也按 2 说：`Welcome` 里回 2，设备据此降到 2
- 服务端只在发过 `Welcome` 之后才发 `Call`

`capabilities` 的字段见下方原语表与
[`devices/RAYNEO-X3-PRO.md`](devices/RAYNEO-X3-PRO.md) 的示例。

| 帧 | payload |
|---|---|
| `Call` | 一个原语操作，如 `{"op":"listen.start","maxMs":8000}` |
| `Event` | 一条原语事件，如 `{"kind":"presence","wearing":true}` |
| `CaptureImage` | 带请求 id 的图：`[idLen:u8][id][JPEG]` |

用户自己拍的图（不属于任何请求）仍走 `Image`（type 2，不带 id）。

## 鉴权

`MIAI_TOKENS` 指向一个文件，每行 `token` 或 `token:deviceId`。配了就在握手期校验
`Hello` 里的 token；没配只是不校验 token —— `Hello` 仍是必需的首帧。没配等于谁都能
往这个端口推音频，**所以对公网监听时必须配**（判据见 `bind-policy.ts`：非本机地址
没有 token 直接不监听）。

**token 由部署方生成，不要复用眼镜的 token。** 现场产一个：

```bash
npm run pair -- new --device pixel-9 --host 203.0.113.10 --port 8766 --tls
```

它会追加写入（不覆盖已有设备）并打印一条 `dshpet://pair?...` 配对串，直接贴进手机。

| 值 | 结果 |
|---|---|
| 长度 ≥ 32 字节（hex 形式 ≥ 64 字符） | 接受 |
| 更短 | 启动即失败，指向 `pair new` |
| 32 位 hex（眼镜 token 的形态） | 启动即失败，并说明两者为何不能共用 |

`token:deviceId` 是**真绑定**：`Hello.deviceId` 对不上同样拒绝。
文件改动会被热读 —— 吊销不必重启；已建立的连接不会被踢。

`null` 不等于 `false`：拿不到佩戴状态 ≠ 没戴，拿不到电量 ≠ 没电。协议层不填默认值冒充已知值。
