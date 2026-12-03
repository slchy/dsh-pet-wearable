/**
 * 测试用的设备能力夹具。
 *
 * 云端不再硬编码型号（v1 垫片随手机端改说 v2 一起删了），所以：
 * - 「真实档位」只有一份，在 `src/devices/presets.ts` 的 `GLASSES_CAPABILITIES`
 * - 这里只放一个「最小设备」和一个把 `Hello` 变成链路的断言助手
 */
import assert from 'node:assert/strict';

import { resolveDeviceLink, type DeviceCapabilities } from '../src/devices/index.ts';
import type { DeviceLink } from '../src/devices/index.ts';

/** 什么都不会的设备：能推 mSBC、不能拍照、什么都不上报 */
export const MINIMAL_CAPABILITIES: DeviceCapabilities = {
  audioIn: 'msbc',
  capture: {},
  presence: false,
  power: false,
  summon: false,
  listenStart: false,
  played: false,
  ignorePhrases: [],
};

/**
 * `resolveDeviceLink` 的**断言版**：测试里写的是合法 `Hello`，拿到的必须是链路。
 *
 * 直接 `resolveDeviceLink(...)` 现在可能是 `null`（能力说不清就断开），
 * 让类型在测试里也如实要求一次非空。
 */
export function mustLink(
  hello: Parameters<typeof resolveDeviceLink>[0],
): DeviceLink {
  const link = resolveDeviceLink(hello);
  assert.ok(link !== null, 'Hello 自报了合法能力，resolveDeviceLink 不该返回 null');
  return link;
}