/**
 * 对话环的场景：用户说话 → agent → TTS → 下发 → 插话，全部在虚拟时间上。
 *
 * 对应 ADR-0002 §10.7。**零网络、零密钥、零 ffmpeg、不用真等音频播完。**
 */
import assert from 'node:assert/strict';

import { BackgroundTaskBus, type BackgroundTaskLifecycleEvent } from '../../background-task-bus.ts';
import { XIAOMI_GLASSES_CAPABILITIES } from '../../devices/xiaomi.ts';
import { isCancelRequest } from '../../turn-router.ts';
import { DialogSim, type DialogSimOptions } from '../sim/dialog.ts';

export interface DialogScenario {
  readonly name: string;
  /** 这个场景要用特别的 sim 配置时给（不给自己用默认的） */
  readonly sim?: Partial<DialogSimOptions>;
  readonly run: (sim: DialogSim) => Promise<void>;
}

const CAPS = {
  ...XIAOMI_GLASSES_CAPABILITIES,
  presence: true,
  power: true,
  summon: true,
  listenStart: true,
};

/** 一小段假 JPEG（只要非空，内容不影响判定）。 */
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

export const DIALOG_SCENARIOS: readonly DialogScenario[] = [
  {
    name: '对话：用户说完 → agent → TTS → 下发',
    async run(sim) {
      await sim.utterance('你好');
      await sim.until(10_000);

      assert.equal(sim.asked.length, 1, 'agent 应当被问过一次');
      assert.equal(sim.asked[0]?.text, '你好');
      assert.ok(sim.audioBytes > 0, '应当有下行音频');
      assert.equal(sim.core.turn, 1, '应当跑完一轮');
      assert.equal(sim.turnsStarted, 1, '一轮只该开始一次');
      assert.equal(sim.turnsEnded, sim.turnsStarted, '每一轮都要收尾（否则话筒永远被占着）');
    },
  },
  {
    name: '对话：播放中用户插话 → 立刻 stop',
    async run(sim) {
      await sim.utterance('讲个长一点的故事');
      // 播放还没结束时插话（音频约 2.5 s，500 ms 处打断）
      await sim.until(500);
      await sim.partial('等等');
      await sim.until(10_000);

      assert.ok(
        sim.calls.some((call) => call.op === 'audio.stop'),
        `应当下发 audio.stop，实际：${JSON.stringify(sim.calls)}`,
      );
      assert.equal(sim.core.turn, 1, '被插话之后不该再开新的一轮');
    },
  },
  {
    name: '对话：要看清细节 → 拍照 → 图交给 agent',
    async run(sim) {
      await sim.utterance('帮我看看这张纸上写的什么细节');
      await sim.flush();
      // 状态机应当发了一次 capture
      assert.ok(
        sim.calls.some((call) => call.op === 'capture'),
        `应当下发 capture，实际：${JSON.stringify(sim.calls)}`,
      );
      const capture = sim.calls.find((call) => call.op === 'capture');
      assert.ok(capture !== undefined && capture.op === 'capture');

      // 设备回图（在兜底超时之前）
      await sim.captureResult(capture.id, JPEG);
      await sim.until(20_000);

      const withImage = sim.asked.filter((ask) => ask.image);
      assert.equal(withImage.length, 1, '带图的那一轮应当交给 agent');
      assert.ok(sim.audioBytes > 0, '应当有下行音频');
    },
  },
  {
    name: '对话：拍照超时 → 不卡死，照常收尾',
    async run(sim) {
      await sim.utterance('帮我看看这张纸上写的什么细节');
      await sim.flush();
      // 不回图，让它自己超时
      await sim.until(sooner(sim));
      assert.ok(sim.photos !== undefined);
      // 超时后状态机回到可听状态，不会永远卡在 awaiting_shot
      assert.notEqual(sim.core.phase, 'awaiting_shot', '超时后不该还卡在等图');
    },
  },
  {
    name: '对话：播报排队 → 等本轮说完才播，且先开麦',
    async run(sim) {
      await sim.utterance('讲个长一点的故事');
      // 播放到一半：后台任务汇报来了，不能抢话
      await sim.until(500);
      sim.announce('后台任务跑完了');
      await sim.flush();
      assert.equal(
        sim.calls.some((call) => call.op === 'listen.start'),
        false,
        `本轮还没说完，播报不该开口（也不该开麦）：${JSON.stringify(sim.calls)}`,
      );
      assert.equal(
        sim.calls.some((call) => call.op === 'audio.stop'),
        false,
        '播报不该打断本轮',
      );

      await sim.until(20_000);
      const openAt = sim.calls.findIndex((call) => call.op === 'listen.start');
      assert.ok(openAt >= 0, `本轮结束后播报应当先开麦：${JSON.stringify(sim.calls)}`);
      const stopAt = sim.calls.findIndex((call, index) => index > openAt && call.op === 'listen.stop');
      assert.ok(stopAt > openAt, '播完之后应当关麦');
    },
  },
  {
    name: '对话：回答被打断 → 下一轮带上「没说完的那段」',
    sim: {
      reply: { text: '这件事我分成三点来说，第一点是先看清楚需求，第二点是确认边界条件。' },
    },
    async run(sim) {
      await sim.utterance('你解释一下');
      // 播到一半插话（这句约 6 s 音频，2.5 s 处打断：前面两点已经念出来了）
      await sim.until(2_500);
      await sim.partial('等等');
      await sim.until(4_000);

      await sim.utterance('你刚才想说什么');
      await sim.until(12_000);

      const last = sim.asked.at(-1);
      assert.ok(last !== undefined, '应当问过 agent');
      assert.ok(
        last.note !== undefined && last.note.includes('打断'),
        `第二轮应当带上被打断的注记，实际：${JSON.stringify(last.note ?? null)}`,
      );
      assert.ok(
        last.note?.includes('第二点') === true,
        `注记里该有没念出口的部分（第二点），实际：${last.note ?? ''}`,
      );
    },
  },
  {
    name: '对话：INV-A9 插话不取消后台任务且推迟播报，仅显式取消才取消',
    async run(sim) {
      const announceText = '后台一号查到了：明天下午有阵雨，出门记得带伞。';
      const lifecycle: BackgroundTaskLifecycleEvent[] = [];
      const reports: string[] = [];
      const releasers: { task1?: () => void; task2?: () => void } = {};
      type RunnerReply = { text: string; speech?: string; emotion?: string };

      /** 可挂起的 fake runner：任务 1 在 100 ms 后完成，任务 2 一直挂到清理。 */
      const bus = new BackgroundTaskBus({
        runner: {
          execute: (req) => new Promise<RunnerReply>((resolve) => {
            const finish = (text: string): void => {
              resolve({ text, speech: text, emotion: 'calm' });
            };
            if (req.taskId === 'bg-1') {
              releasers.task1 = () => { finish(announceText); };
              // 完成时前台还在播第一轮：汇报只能排队，绝不能抢话。
              sim.clock.after(100, () => { releasers.task1?.(); });
              return;
            }
            // 任务 2 故意挂起：只有显式取消（或场景清理）才让它结束。
            releasers.task2 = () => { finish('后台二号不该被念出来。'); };
          }),
          cancelRunning: () => {},
        },
        onReport: (report) => {
          reports.push(report.taskId);
          // 真实播报通道：走 `DialogRuntime` 的 AnnounceScheduler。
          sim.announce(report.summary);
        },
        onLifecycle: (event) => { lifecycle.push(event); },
        log: () => {},
      });

      try {
        // 1) 前台正在播长回复；中途同时派发两条后台任务：
        //    - 任务 1 在 400 ms 完成，使汇报在 t=500 ms 插话前进入排队待播；
        //    - 任务 2 保持在途（queued/running），直接承受 t=500 ms 的 partial（bargeIn）与非取消 userSpeech。
        await sim.utterance('讲个长一点的故事');
        await sim.until(300);
        assert.equal(sim.core.phase, 'speaking', '前台应当正在播音（bargeIn 的前提）');

        const task1 = bus.dispatch({ query: '查一下明天天气', source: 'tool_call' });
        const task2 = bus.dispatch({ query: '查一下后天的航班', source: 'tool_call' });
        await sim.flush();
        assert.notEqual(task1.state(), 'cancelled', '刚派发的任务 1 不该是 cancelled');
        assert.notEqual(task2.state(), 'cancelled', '刚派发的任务 2 不该是 cancelled');

        // 2) 任务 1 在 400 ms 完成 → 汇报排队；任务 2 处于在途态；此时前台仍 speaking。
        await sim.until(500);
        assert.equal(
          lifecycle.some((event) => event.type === 'completed' && event.taskId === task1.taskId),
          true,
          `任务 1 应当完成，实际生命周期：${JSON.stringify(lifecycle.map((event) => event.type))}`,
        );
        assert.ok(
          task2.state() === 'queued' || task2.state() === 'running',
          `插话前任务 2 必须处于在途态（queued/running），实际：${task2.state()}`,
        );
        assert.deepEqual(reports, [task1.taskId], '任务 1 的汇报应当进入播报通道');
        assert.equal(
          sim.calls.some((call) => call.op === 'listen.start'),
          false,
          `前台还没说完，播报不得开麦：${JSON.stringify(sim.calls)}`,
        );
        const callsBeforeBarge = sim.calls.length;
        const bytesBeforeBarge = sim.audioBytes;

        // 3) t=500ms：partial（bargeIn）+ 非取消用户输入，验证在途任务 2 存活且任务 1 汇报只推迟不丢弃。
        const nonCancelText = '换个问题聊聊';
        assert.equal(
          isCancelRequest(nonCancelText),
          false,
          `真实 isCancelRequest('${nonCancelText}') 必须判为非取消`,
        );
        await sim.partial('等等');
        await sim.utterance(nonCancelText);

        assert.notEqual(task1.state(), 'cancelled', '插话 / 非取消输入不得取消已完成的后台任务 1');
        assert.ok(
          task2.state() === 'queued' || task2.state() === 'running',
          `插话 / 非取消输入不得取消在途后台任务 2，实际：${task2.state()}`,
        );
        assert.equal(
          lifecycle.some((event) => event.type === 'cancelled'),
          false,
          '插话 / 非取消输入不得发出任何 cancelled 生命周期',
        );
        assert.equal(
          sim.calls.slice(callsBeforeBarge).some((call) => call.op === 'listen.start'),
          false,
          '插话时播报仍应处于推迟状态（不得提前开麦）',
        );

        // 4) 安静窗后：汇报必须完整开麦播完（listen.start → 下行音频 → listen.stop），在途任务 2 仍未被取消。
        await sim.until(20_000);
        const openAt = sim.calls.findIndex(
          (call, index) => index >= callsBeforeBarge && call.op === 'listen.start',
        );
        assert.ok(
          openAt >= callsBeforeBarge,
          `安静窗后播报应当开麦：${JSON.stringify(sim.calls.slice(callsBeforeBarge))}`,
        );
        const closeAt = sim.calls.findIndex(
          (call, index) => index > openAt && call.op === 'listen.stop',
        );
        assert.ok(closeAt > openAt, '播完之后必须关麦');
        assert.ok(
          sim.audioBytes > bytesBeforeBarge,
          `播报必须真的出声（下行字节 ${bytesBeforeBarge} → ${sim.audioBytes}）`,
        );
        assert.equal(task1.state(), 'completed', '任务 1 播完后仍是 completed，不是 cancelled');
        assert.ok(
          task2.state() === 'queued' || task2.state() === 'running',
          `安静窗播完后未取消的在途任务 2 仍应存活，实际：${task2.state()}`,
        );

        // 5) 显式取消词命中才 cancelAll，使在途任务 2 进入 cancelled。
        assert.equal(
          isCancelRequest('别查了'),
          true,
          "真实 isCancelRequest('别查了') 必须判为显式取消",
        );
        assert.equal(bus.cancelAll(), true, '显式取消应当真的取消在途任务 2');
        assert.equal(task2.state(), 'cancelled', '只有显式取消后任务 2 才进入 cancelled');
        assert.equal(
          lifecycle.some((event) => event.type === 'cancelled' && event.taskId === task2.taskId),
          true,
          '显式取消应当发出任务 2 的 cancelled 生命周期',
        );
      } finally {
        // 关键清理：execute 的 Promise 必须 resolve，再 dispose；否则工人循环
        // 一直 await 一份永远不会来的结果，`npm run sim` 结束不了。
        releasers.task1?.();
        releasers.task2?.();
        await sim.flush();
        bus.dispose();
        await sim.flush();
      }
    },
  },
];

/** 找一个比兜底超时更晚的时刻。 */
function sooner(sim: DialogSim): number {
  return sim.clock.now() + 60_000;
}

/** 跑全部对话场景。 */
export async function runDialogScenarios(): Promise<Array<{ name: string; ok: boolean; error?: string }>> {
  const results: Array<{ name: string; ok: boolean; error?: string }> = [];
  for (const scenario of DIALOG_SCENARIOS) {
    const sim = new DialogSim({
      caps: CAPS,
      reply: { text: '嗯，看到了。' },
      ...scenario.sim,
    });
    try {
      await scenario.run(sim);
      results.push({ name: scenario.name, ok: true });
    } catch (error) {
      results.push({ name: scenario.name, ok: false, error: (error as Error).message });
    } finally {
      await sim.close();
      sim.dispose();
    }
  }
  return results;
}
