/**
 * 对话环的场景：用户说话 → agent → TTS → 下发 → 插话，全部在虚拟时间上。
 *
 * 对应 ADR-0002 §10.7。**零网络、零密钥、零 ffmpeg、不用真等音频播完。**
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BackgroundTaskBus, type BackgroundTaskLifecycleEvent } from '../../background-task-bus.ts';
import { FileBackgroundTaskLedgerV2, InMemoryBackgroundTaskLedgerV2 } from '../../background-task-ledger-v2.ts';
import { asCommitSeq, asTurnNo } from '../../causal.ts';
import { GLASSES_CAPABILITIES } from '../../devices/presets.ts';
import type { DeviceCapabilities } from '../../devices/primitives.ts';
import type { LiveAudioLane } from '../../engines/live-voice-engine.ts';
import { checkLedgerWalHealth } from '../../ledger-health.ts';
import { LiveOrchestrator } from '../../pipelines/live-orchestrator.ts';
import type {
  AgentAnnouncer,
  AgentProvider,
  AgentReplyView,
  AnnounceMeta,
} from '../../providers.ts';
import type { HostSettledEvent } from '../../session/types.ts';
import { isCancelRequest } from '../../turn-router.ts';
import { DialogSim, type DialogSimOptions } from '../sim/dialog.ts';

export interface DialogScenario {
  readonly name: string;
  /** 这个场景要用特别的 sim 配置时给（不给自己用默认的） */
  readonly sim?: Partial<DialogSimOptions>;
  readonly run: (sim: DialogSim) => Promise<void>;
}

const CAPS: DeviceCapabilities = {
  ...GLASSES_CAPABILITIES,
  presence: true,
  power: true,
  summon: true,
  listenStart: true,
  // 场景里不认播放回执（`played` 的真机值由手机自报，仿真档要保持可控）。
  played: false,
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
      let executedCount = 0;
      const bus = new BackgroundTaskBus({
        ledger: new InMemoryBackgroundTaskLedgerV2(),
        runner: {
          execute: () => new Promise<RunnerReply>((resolve) => {
            const finish = (text: string): void => {
              resolve({ text, speech: text, emotion: 'calm' });
            };
            // 账本生成的 taskId 是 `task-<uuid>`，按执行顺序区分两条任务。
            const index = executedCount;
            executedCount += 1;
            if (index === 0) {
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
  {
    name: '对话+账本：播报排队期间重启后可冷恢复补播并过 WAL 体检',
    async run() {
      const { directory, walFile } = createTempLedgerDir();
      let ledger: FileBackgroundTaskLedgerV2 | null = null;
      let reopened: FileBackgroundTaskLedgerV2 | null = null;
      let sim1: DialogSim | null = null;
      let sim2: DialogSim | null = null;
      try {
        const firstLedger = FileBackgroundTaskLedgerV2.open({
          file: walFile,
          processEpoch: 'epoch-sim-restart-1',
        });
        ledger = firstLedger;
        const firstSim = new DialogSim({
          caps: CAPS,
          reply: {
            text: '这件事我分成三点来说，第一点是先看清楚需求，第二点是确认边界条件。',
          },
          onAnnounceOutcome: (item, outcome) => item.announceId === undefined
            ? undefined
            : firstLedger.outbox.recordAttempt(item.announceId, outcome),
        });
        sim1 = firstSim;

        // 前台正在播长回答：此时播报只能排队，不能抢话。
        await firstSim.utterance('讲个长一点的故事');
        await firstSim.until(500);
        assert.equal(firstSim.core.phase, 'speaking', '前台应当正在播长回答');

        const query = '查一下明天的天气';
        const speech = '明天下午有阵雨，出门记得带伞。';
        const task = firstLedger.create({ query, source: 'tool_call', silent: false });
        firstLedger.start(task.taskId, task.attemptId);
        const recorded = firstLedger.recordResult(task.taskId, task.attemptId, {
          attemptId: task.attemptId,
          status: 'completed',
          summary: speech,
          speech,
          query,
        });
        assert.equal(recorded.outcome, 'recorded', '任务结果应当落账');

        const pending = firstLedger.outbox.listPending();
        assert.equal(pending.length, 1, '任务结果应当自动入队 1 条待播公告');
        const announcement = pending[0];
        assert.ok(announcement !== undefined);

        firstSim.announceItem({
          speech: announcement.payload.speech,
          announceId: announcement.announceId,
          sourceRefs: announcement.sourceRefs,
          taskId: task.taskId,
          attemptId: task.attemptId,
          query: announcement.payload.query ?? query,
          ...(announcement.payload.emotion === undefined
            ? {}
            : { emotion: announcement.payload.emotion }),
        });
        await firstSim.flush();
        assert.equal(
          firstSim.calls.some((call) => call.op === 'listen.start'),
          false,
          `前台还没说完，公告不得提前开麦：${JSON.stringify(firstSim.calls)}`,
        );

        // 播报开口前模拟进程重启：先收掉 sim，再收掉账本。
        await closeDialogSim(firstSim);
        sim1 = null;
        closeLedger(firstLedger);
        ledger = null;

        const secondLedger = FileBackgroundTaskLedgerV2.open({
          file: walFile,
          processEpoch: 'epoch-sim-restart-2',
        });
        reopened = secondLedger;
        const recovered = secondLedger.outbox.listPending();
        assert.equal(recovered.length, 1, '重启后待播公告必须还在 WAL 里');

        const secondSim = new DialogSim({
          caps: CAPS,
          onAnnounceOutcome: (item, outcome) => item.announceId === undefined
            ? undefined
            : secondLedger.outbox.recordAttempt(item.announceId, outcome),
        });
        sim2 = secondSim;
        for (const item of recovered) {
          const ref = item.sourceRefs[0];
          secondSim.announceItem({
            speech: item.payload.speech,
            announceId: item.announceId,
            sourceRefs: item.sourceRefs,
            ...(ref === undefined ? {} : { taskId: ref.taskId, attemptId: ref.attemptId }),
            ...(item.payload.query === undefined ? {} : { query: item.payload.query }),
            ...(item.payload.emotion === undefined ? {} : { emotion: item.payload.emotion }),
          });
        }
        await secondSim.until(20_000);

        assert.ok(secondSim.audioBytes > 0, '重启补播必须真的出声');
        assert.equal(secondLedger.outbox.listPending().length, 0, '补播完成后 Outbox 必须清零');
        assert.equal(
          secondLedger.outbox.get(announcement.announceId)?.status,
          'delivered',
          '补播公告应当结算为 delivered',
        );

        await closeDialogSim(secondSim);
        sim2 = null;
        closeLedger(secondLedger);
        reopened = null;

        const report = checkLedgerWalHealth(walFile);
        assert.equal(report.ok, true, `WAL 体检应当通过：${JSON.stringify(report.findings)}`);
        assert.equal(report.summary.coldReplayEquivalent, true, '两次冷回放必须等价');
      } finally {
        await closeDialogSim(sim2);
        await closeDialogSim(sim1);
        closeLedger(reopened);
        closeLedger(ledger);
        rmSync(directory, { recursive: true, force: true });
      }
    },
  },
  {
    name: '对话+账本：clearAnnounce 清空在播条目永不复活并过 WAL 体检',
    async run() {
      const { directory, walFile } = createTempLedgerDir();
      let ledger: FileBackgroundTaskLedgerV2 | null = null;
      let reopened: FileBackgroundTaskLedgerV2 | null = null;
      let sim1: DialogSim | null = null;
      let sim2: DialogSim | null = null;
      try {
        const firstLedger = FileBackgroundTaskLedgerV2.open({
          file: walFile,
          processEpoch: 'epoch-sim-clear-1',
        });
        ledger = firstLedger;
        const firstSim = new DialogSim({
          caps: CAPS,
          onAnnounceOutcome: (item, outcome) => item.announceId === undefined
            ? undefined
            : firstLedger.outbox.recordAttempt(item.announceId, outcome),
          onAnnounceDropped: (item) => {
            if (item.announceId === undefined) return;
            firstLedger.outbox.recordAttempt(
              item.announceId,
              { kind: 'dismissed', reason: 'dropped' },
            );
          },
        });
        sim1 = firstSim;

        const query = '查一下后天的天气';
        const speech = '后台查到的结论是后天下午有阵雨，出门记得带伞。';
        const task = firstLedger.create({ query, source: 'tool_call', silent: false });
        firstLedger.start(task.taskId, task.attemptId);
        const recorded = firstLedger.recordResult(task.taskId, task.attemptId, {
          attemptId: task.attemptId,
          status: 'completed',
          summary: speech,
          speech,
          query,
        });
        assert.equal(recorded.outcome, 'recorded', '任务结果应当落账');

        const pending = firstLedger.outbox.listPending();
        assert.equal(pending.length, 1, '任务结果应当自动入队 1 条待播公告');
        const announcement = pending[0];
        assert.ok(announcement !== undefined);

        firstSim.announceItem({
          speech: announcement.payload.speech,
          announceId: announcement.announceId,
          sourceRefs: announcement.sourceRefs,
          taskId: task.taskId,
          attemptId: task.attemptId,
          query: announcement.payload.query ?? query,
          ...(announcement.payload.emotion === undefined
            ? {}
            : { emotion: announcement.payload.emotion }),
        });

        // 长播报已经进入播报期（开麦 300 ms、整段约 4 s）。
        await firstSim.until(600);
        assert.ok(firstSim.audioBytes > 0, '清空前这条长播报应当已经开始出声');
        assert.equal(
          firstLedger.outbox.get(announcement.announceId)?.status,
          'pending',
          '清空前公告仍应是待播状态',
        );

        firstSim.clearAnnounce();
        await firstSim.until(5_000);

        assert.equal(firstLedger.outbox.listPending().length, 0, '清空后不该还有待播条目');
        assert.equal(
          firstLedger.outbox.get(announcement.announceId)?.status,
          'dismissed',
          '被 clear 的在播条目必须结算为 dismissed',
        );

        await closeDialogSim(firstSim);
        sim1 = null;
        closeLedger(firstLedger);
        ledger = null;

        const secondLedger = FileBackgroundTaskLedgerV2.open({
          file: walFile,
          processEpoch: 'epoch-sim-clear-2',
        });
        reopened = secondLedger;
        const recoveredPending = secondLedger.outbox.listPending();
        assert.equal(
          recoveredPending.length,
          0,
          '重启后已清空的公告绝不能复活',
        );
        const secondSim = new DialogSim({
          caps: CAPS,
          onAnnounceOutcome: (item, outcome) => item.announceId === undefined
            ? undefined
            : secondLedger.outbox.recordAttempt(item.announceId, outcome),
          onAnnounceDropped: (item) => {
            if (item.announceId === undefined) return;
            secondLedger.outbox.recordAttempt(
              item.announceId,
              { kind: 'dismissed', reason: 'dropped' },
            );
          },
        });
        sim2 = secondSim;
        for (const item of recoveredPending) {
          secondSim.announceItem({
            speech: item.payload.speech,
            announceId: item.announceId,
            sourceRefs: item.sourceRefs,
            ...(item.payload.query === undefined ? {} : { query: item.payload.query }),
            ...(item.payload.emotion === undefined ? {} : { emotion: item.payload.emotion }),
          });
        }
        await secondSim.until(10_000);
        assert.equal(secondSim.audioBytes, 0, '重启后已清空的公告必须零播报出声');
        await closeDialogSim(secondSim);
        sim2 = null;
        closeLedger(secondLedger);
        reopened = null;

        const report = checkLedgerWalHealth(walFile);
        assert.equal(report.ok, true, `WAL 体检应当通过：${JSON.stringify(report.findings)}`);
        assert.equal(report.summary.coldReplayEquivalent, true, '两次冷回放必须等价');
      } finally {
        await closeDialogSim(sim2);
        await closeDialogSim(sim1);
        closeLedger(reopened);
        closeLedger(ledger);
        rmSync(directory, { recursive: true, force: true });
      }
    },
  },
  {
    name: '对话+账本：原生 settled 先到、自发轮正文后到只播一次且不停在 silent',
    async run() {
      const { directory, walFile } = createTempLedgerDir();
      let ledger: FileBackgroundTaskLedgerV2 | null = null;
      let orchestrator: LiveOrchestrator | null = null;
      let sim2: DialogSim | null = null;
      try {
        const currentLedger = FileBackgroundTaskLedgerV2.open({
          file: walFile,
          processEpoch: 'epoch-sim-native-1',
        });
        ledger = currentLedger;

        const host: {
          settledHandler: ((event: HostSettledEvent) => void) | null;
          announceHandler: AgentAnnouncer | null;
        } = { settledHandler: null, announceHandler: null };
        const inner: AgentProvider = {
          name: 'sim-live-inner',
          async reply(): Promise<AgentReplyView> {
            return {
              text: '[ASYNC]',
              speech: '',
              asyncDispatched: true,
              asyncKind: 'job',
              asyncTargetId: 'sim-job-1',
            };
          },
          setNativeSettledHandler: (cb) => {
            host.settledHandler = cb;
          },
          setAnnouncer: (cb) => {
            host.announceHandler = cb;
          },
        };
        const live = new LiveOrchestrator({
          inner,
          ledger: currentLedger,
          log: () => {},
        });
        orchestrator = live;

        const snapshots: string[] = [];
        const lane: LiveAudioLane = {
          willServe: () => false,
          claim: () => null,
          discard: () => {},
          updateDynamicContext: (snapshot) => {
            snapshots.push(snapshot);
          },
        };
        live.attachAudioLane(lane);

        const sim = new DialogSim({
          caps: CAPS,
          shouldSkipAnnounce: (item) => live.shouldSkipBackgroundReport(item),
          onAnnounceOutcome: (item, outcome) => {
            const kind = outcome.kind === 'spoken'
              ? 'spoken'
              : outcome.kind === 'interrupted'
                ? 'interrupted'
                : 'dropped';
            live.settleAnnounceOutcome(
              {
                announceId: item.announceId,
                sourceRefs: item.sourceRefs,
                taskId: item.taskId,
                attemptId: item.attemptId,
                speech: item.speech,
              },
              kind,
            );
          },
        });
        sim2 = sim;
        live.setTaskReporter((report) => {
          sim.announceItem({
            speech: report.summary,
            query: report.query,
            taskId: report.taskId,
            attemptId: report.attemptId,
            announceId: report.announceId,
            sourceRefs: report.sourceRefs,
            ...(report.emotion === undefined ? {} : { emotion: report.emotion }),
          });
        });

        // 派发一个异步 job：宿主 reply() 直接把任务移交后台。
        for await (const _event of live.toEngine().respond({
          text: '查一下后台构建的进度怎么样了',
          no: asTurnNo(1),
          baseCommitSeq: asCommitSeq(0),
          startedAtMs: 0,
          hasImage: false,
        }, new AbortController().signal)) {
          // 只需把这一轮跑完：异步任务会在 respond 返回前落账并挂上 handoff。
        }
        assert.equal(currentLedger.list().length, 1, '应当有 1 条异步后台任务落账');

        // Phase A：原生 settled 先到，只有执行终态，没有正文。
        const settled = host.settledHandler;
        assert.ok(settled !== null, 'LiveOrchestrator 应当挂上原生 settled 回调');
        settled({
          targetId: 'sim-job-1',
          kind: 'job',
          status: 'completed',
          detail: 'done',
        });

        assert.equal(currentLedger.outbox.listPending().length, 0, '原生预结算不得提前入队公告');
        assert.equal(sim.audioBytes, 0, '原生预结算不得提前出声');
        assert.ok(
          snapshots.some((snapshot) => snapshot.includes('等待回传正文')),
          `Live 快照应当显示等待回传正文，实际：${JSON.stringify(snapshots)}`,
        );

        // Phase B：自发轮正文后到，经同一条 Outbox / 播报口说一次。
        const announce = host.announceHandler;
        assert.ok(announce !== null, 'LiveOrchestrator 应当挂上 announcer');
        const notice: AnnounceMeta = {
          targetId: 'sim-job-1',
          noticeId: 'sim-notice-1',
          status: 'completed',
          evidences: [{
            targetId: 'sim-job-1',
            kind: 'job',
            sourceKind: 'tool-jobs',
            noticeId: 'sim-notice-1',
            isProgress: false,
            status: 'completed',
          }],
        };
        announce('原生预结算后的正文结论已经查到了', 'calm', notice);

        const announcements = currentLedger.outbox.listAll();
        assert.equal(announcements.length, 1, '自发轮正文应当只入队 1 条公告');
        const announcement = announcements[0];
        assert.ok(announcement !== undefined);

        await sim.until(20_000);

        assert.ok(sim.audioBytes > 0, '正文到达后必须真的出声');
        assert.equal(currentLedger.outbox.listPending().length, 0, '播完 Outbox 应当清零');
        assert.equal(
          currentLedger.outbox.get(announcement.announceId)?.status,
          'delivered',
          '公告应当结算为 delivered',
        );
        const lastSnapshot = snapshots.at(-1);
        assert.ok(lastSnapshot !== undefined);
        assert.ok(
          lastSnapshot.includes('已口头告知哥'),
          `最终快照应当显示已口头告知，实际：${lastSnapshot}`,
        );
        assert.ok(
          lastSnapshot.includes('原生预结算后的正文结论'),
          `最终快照应当带上正文结论，实际：${lastSnapshot}`,
        );

        // 同一条自发轮正文重复到达：不得二次入队，更不能二次出声。
        const audioBytesBeforeDuplicate = sim.audioBytes;
        announce('原生预结算后的正文结论已经查到了', 'calm', notice);
        await sim.until(25_000);
        assert.equal(currentLedger.outbox.listAll().length, 1, '重复正文不得二次入队');
        assert.equal(sim.audioBytes, audioBytesBeforeDuplicate, '重复正文到达后音频字节数不得增加');

        await closeDialogSim(sim);
        sim2 = null;
        disposeOrchestrator(live);
        orchestrator = null;
        closeLedger(currentLedger);
        ledger = null;

        const report = checkLedgerWalHealth(walFile);
        assert.equal(report.ok, true, `WAL 体检应当通过：${JSON.stringify(report.findings)}`);
        assert.equal(report.summary.coldReplayEquivalent, true, '两次冷回放必须等价');
      } finally {
        await closeDialogSim(sim2);
        disposeOrchestrator(orchestrator);
        closeLedger(ledger);
        rmSync(directory, { recursive: true, force: true });
      }
    },
  },
];

/** 建一个只属于当前场景的临时账本目录；绝不触碰生产账本。 */
function createTempLedgerDir(): { directory: string; walFile: string } {
  const directory = mkdtempSync(join(tmpdir(), 'sim-ledger-'));
  return { directory, walFile: join(directory, 'ledger.jsonl') };
}

/** 关闭并释放一条模拟对话；清理阶段不抛错掩盖场景本身的失败。 */
async function closeDialogSim(sim: DialogSim | null): Promise<void> {
  if (sim === null) return;
  try {
    await sim.close();
  } catch {
    // 场景失败时 close 也可能失败；清理不能掩盖第一条异常。
  }
  try {
    sim.dispose();
  } catch {
    // dispose 幂等，失败同样不再抛出。
  }
}

function closeLedger(ledger: FileBackgroundTaskLedgerV2 | null): void {
  if (ledger === null) return;
  try {
    ledger.close();
  } catch {
    // 清理失败不掩盖场景本身的失败。
  }
}

function disposeOrchestrator(orchestrator: LiveOrchestrator | null): void {
  if (orchestrator === null) return;
  try {
    orchestrator.dispose();
  } catch {
    // 清理失败不掩盖场景本身的失败。
  }
}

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
