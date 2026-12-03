/**
 * 设备能力：`describeCapabilities` 的输出形状 + 「能力只有一个来源」的边界。
 *
 * 型号提示与 v1 基线随 v1 垫片一起删了（2026-12-03）：能力只从 `Hello` 自报来，
 * 所以这里不再有「按型号猜」的断言。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { describeCapabilities, type DeviceCapabilities } from '../src/devices/index.ts';
import { GLASSES_CAPABILITIES } from '../src/devices/presets.ts';
import { capabilitiesOf } from '../src/pet/sim/world.ts';

/** 什么都不会的设备：能推 mSBC、不能拍照、什么都不上报 */
const MINIMAL: DeviceCapabilities = {
  audioIn: 'msbc',
  capture: {},
  presence: false,
  power: false,
  summon: false,
  listenStart: false,
  played: false,
  ignorePhrases: [],
};

test('describeCapabilities：真实档位（小米眼镜 + 我们的 App）', () => {
  assert.equal(
    describeCapabilities(GLASSES_CAPABILITIES),
    '上行 msbc；拍照 glance/detail(等用户)；上报 presence power listenStart played；忽略短语 1 条',
  );
});

test('describeCapabilities：什么都不会的设备', () => {
  assert.equal(describeCapabilities(MINIMAL), '上行 msbc；拍照 无；上报 无；忽略短语 0 条');
});

test('describeCapabilities：同一档会被标成 (等用户)', () => {
  assert.equal(
    describeCapabilities({ ...MINIMAL, capture: { glance: { needsUser: false }, detail: { needsUser: true } } }),
    '上行 msbc；拍照 glance/detail(等用户)；上报 无；忽略短语 0 条',
  );
});

test('capabilitiesOf：v2-generic 保持设备预设能力', () => {
  assert.deepEqual(capabilitiesOf('v2-generic'), {
    audioIn: 'pcm16',
    capture: { glance: { needsUser: false }, detail: { needsUser: false } },
    presence: true,
    power: true,
    summon: true,
    listenStart: true,
    played: true,
    ignorePhrases: [],
  });
});

test('capabilitiesOf：no-camera 仍可 summon 且不支持拍照', () => {
  const noCamera = capabilitiesOf('no-camera');
  assert.equal(noCamera.summon, true);
  assert.deepEqual(noCamera.capture, {});
});
