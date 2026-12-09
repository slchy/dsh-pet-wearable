/**
 * 对话环在虚拟时间上跑通（ADR-0002 §10.7）。
 *
 * 全量场景遍历在 `tb-s5-runtime-evidence.test.ts`；这里只留一条确定性冒烟：
 * 同一条 `DIALOG_SCENARIOS` 场景跑两遍，下发时刻必须完全一致。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { GLASSES_CAPABILITIES } from '../src/devices/presets.ts';
import { DIALOG_SCENARIOS } from '../src/pet/sim/dialog-scenarios.ts';
import { DialogSim } from '../src/pet/sim/dialog.ts';

const CAPS = {
  ...GLASSES_CAPABILITIES,
  presence: true,
  power: true,
  summon: true,
  listenStart: true,
  // 场景里不认播放回执（`played` 的真机值由手机自报，仿真档要保持可控）。
  played: false,
};

test('DIALOG_SCENARIOS：同一场景在虚拟时间里可复现（时间戳稳定）', async () => {
  const scenario = DIALOG_SCENARIOS[0];
  assert.ok(scenario !== undefined, '至少要有一条对话场景');
  const first = new DialogSim({ caps: CAPS, ...scenario.sim });
  const second = new DialogSim({ caps: CAPS, ...scenario.sim });
  try {
    await scenario.run(first);
    await scenario.run(second);
    assert.deepEqual(first.downlink.sent, second.downlink.sent, '同一输入必须给出同一串下发时刻');
  } finally {
    await first.close();
    first.dispose();
    await second.close();
    second.dispose();
  }
});
