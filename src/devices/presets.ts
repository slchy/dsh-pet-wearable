/**
 * 设备能力预设。**纯数据**，只依赖类型 —— 测试可以随便 import，不会拖进仿真那棵树。
 *
 * 云端不再硬编码型号（v1 垫片与 `xiaomi.ts` 2026-12-03 删除），所以「一副小米眼镜 +
 * 我们的手机 App 自报什么」只有这一份。逐字段对应手机端 `Wire.capabilities()`
 * （`sdk/sample/.../Wire.kt`），由主仓 `tests/test_contracts.py` 的
 * `test_glasses_capabilities` 跨仓比对 —— 改一边必挂。
 */
import type { DeviceCapabilities } from './primitives.ts';

export const GLASSES_CAPABILITIES: DeviceCapabilities = {
  audioIn: 'msbc',
  capture: { glance: { needsUser: false }, detail: { needsUser: true } },
  presence: true,
  power: true,
  summon: false,
  listenStart: true,
  played: true,
  ignorePhrases: ['小爱同学'],
};