/**
 * 设备原语出口 + 握手决策。
 *
 * 能力只有一个来源：设备在 `Hello` 里自报（{@link negotiateV2}）。报不出来就**不服务** ——
 * 没有「按型号猜」，也没有 v1 兜底。v1 垫片（`Control` 控制串 / `Status` 状态帧）
 * 在手机端改说 v2 之后（2026-12-03）删掉了，见 `docs/device-protocol.md`。
 */
import type { DeviceCapabilities } from './primitives.ts';
import { negotiateV2 } from './wire-v2.ts';

export * from './primitives.ts';
export {
  encodeV2CaptureImage,
  encodeV2Call,
  negotiateV2,
  parseV2CaptureImage,
  parseV2Event,
  V2_PROTO,
  V2_WELCOME,
} from './wire-v2.ts';

/** 一条连接最终用什么能力。 */
export interface DeviceLink {
  /** 日志与档案里显示的名字（设备自报的 `deviceId`） */
  readonly label: string;
  readonly capabilities: DeviceCapabilities;
}

/**
 * 握手决策：`Hello` 里自报了合法的能力就建链，否则回 `null`。
 *
 * 回 `null` 时**必须断开**（`handshake.ts` 记一行原因再 `destroy()`）。
 * 以前这里是「能力不合法就降级成 v1」——那是个静默陷阱：手机收到的控制串它未必认识，
 * 每条原语各自失效，日志里还看不出是哪一步坏的。能力说不清，就别开始。
 */
export function resolveDeviceLink(
  hello: { readonly proto?: number; readonly deviceId?: string; readonly capabilities?: unknown } | null,
): DeviceLink | null {
  const capabilities = negotiateV2(hello);
  if (capabilities === null) {
    return null;
  }
  return {
    label: hello?.deviceId === undefined || hello.deviceId === '' ? 'v2-device' : hello.deviceId,
    capabilities,
  };
}

/** 启动横幅里的一行能力摘要。 */
export function describeCapabilities(caps: DeviceCapabilities): string {
  const capture = (['glance', 'detail'] as const)
    .filter((intent) => caps.capture[intent] !== undefined)
    .map((intent) => `${intent}${caps.capture[intent]?.needsUser === true ? '(等用户)' : ''}`)
    .join('/') || '无';
  const flags = (['presence', 'power', 'summon', 'listenStart', 'played'] as const)
    .filter((key) => caps[key])
    .join(' ') || '无';
  return `上行 ${caps.audioIn}；拍照 ${capture}；上报 ${flags}；忽略短语 ${caps.ignorePhrases.length} 条`;
}