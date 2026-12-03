/**
 * 设备状态：能力不够不能推进开麦相位；电量 / 佩戴只在字段有值时合并。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { AppDeviceEvent } from '../src/app/session.ts';
import type { DeviceCapabilities, DeviceLink } from '../src/devices/index.ts';
import type { DeviceCall } from '../src/devices/primitives.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';
import {
  DeviceReading,
  type DeviceReadingPorts,
} from '../src/voice/device-io.ts';
import { MicController } from '../src/voice/mic-phase.ts';
import type { Connection } from '../src/transport.ts';

const BASE_CAPS: DeviceCapabilities = {
  audioIn: 'pcm16',
  capture: {},
  presence: true,
  power: true,
  summon: false,
  listenStart: false,
  played: false,
  ignorePhrases: [],
};

function reading(link: DeviceLink, caps: DeviceCapabilities = link.capabilities): {
  readonly device: DeviceReading;
  readonly mic: MicController;
  readonly app: AppDeviceEvent[];
  readonly calls: string[];
  readonly controls: string[];
} {
  const app: AppDeviceEvent[] = [];
  const calls: string[] = [];
  const controls: string[] = [];
  const conn = {
    sendCall: (json: string) => { calls.push(json); },
    sendControl: (text: string) => { controls.push(text); },
  } as Connection;
  const mic = new MicController({
    clock: new VirtualClock(),
    connClosed: () => false,
    onOpened: () => {},
  });
  const ports: DeviceReadingPorts = {
    conn,
    link,
    caps,
    mic,
    pipelineMode: () => undefined,
    archive: () => {},
    onCapture: () => null,
    appDevice: (event) => { app.push(event); },
    enqueueAnnounce: () => {},
    speakCanned: () => {},
    devicePlayed: () => {},
    requestPhoto: () => Promise.resolve({ ok: false, failure: { code: 'unsupported' } }),
  };
  return { device: new DeviceReading(ports), mic, app, calls, controls };
}

test('supportsCall 不支持时不推进 MicPhase', () => {
  const link: DeviceLink = { label: 'no-listen', capabilities: BASE_CAPS };
  const { device, mic, calls } = reading(link);
  const call: DeviceCall = { op: 'listen.start', maxMs: 1_000 };
  assert.equal(device.sendCall(call), false);
  assert.equal(mic.phase, 'idle');
  assert.equal(calls.length, 0);
});

test('Event 的电量/佩戴合并：缺字段不盖掉上一次', () => {
  const v2: DeviceLink = { label: 'glasses', capabilities: BASE_CAPS };
  const live = reading(v2);
  live.device.onV2Event(Buffer.from(JSON.stringify({ kind: 'presence', wearing: true })));
  live.device.onV2Event(Buffer.from(JSON.stringify({
    kind: 'power',
    percent: 77,
    charging: true,
  })));
  // 缺字段被解析成 null，不能盖掉上一次的 77% / 充电中
  live.device.onV2Event(Buffer.from(JSON.stringify({ kind: 'power' })));
  assert.equal(live.device.deviceNote(), '设备现状：用户正戴着；电量 77%，充电中');
  assert.deepEqual(
    live.app.filter((event) => event.kind === 'power'),
    [
      { kind: 'power', percent: 77 },
      { kind: 'power', percent: 77 },
    ],
  );

});

test('deviceNote 格式化', () => {
  const link: DeviceLink = { label: 'glasses', capabilities: BASE_CAPS };
  const { device } = reading(link);
  assert.equal(device.deviceNote(), undefined);

  device.onDeviceEvent({ kind: 'presence', wearing: false });
  assert.equal(device.deviceNote(), '设备现状：用户摘下了');

  device.onDeviceEvent({ kind: 'presence', wearing: true });
  device.onDeviceEvent({ kind: 'power', percent: 40, charging: false });
  assert.equal(device.deviceNote(), '设备现状：用户正戴着；电量 40%');

  device.onDeviceEvent({ kind: 'power', percent: 12, charging: true });
  assert.equal(device.deviceNote(), '设备现状：用户正戴着；电量 12%，充电中');

  device.onDeviceEvent({ kind: 'power', percent: 0, charging: null });
  assert.equal(device.deviceNote(), '设备现状：用户正戴着；电量 0%，充电中');
});
