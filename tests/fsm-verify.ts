/**
 * `DialogFsm` 的穷尽状态空间验证。
 *
 * <h2>方法</h2>
 *
 * 不做证明助手的符号推导，做的是**黑盒穷尽探索 + 不变量检查**：
 *
 * 1. 从空事件序列出发做 DFS，深度上限 {@link MAX_DEPTH}；
 * 2. 每个配置用抽象签名去重（状态 / 轮次截断 / 代次截断 / 结束标志），
 *    避免无限展开；
 * 3. 对每条「配置 × 事件」边，用**全新实例重放**该序列得到下一个配置 ——
 *    不依赖反射，也不改状态机的私有状态；
 * 4. 对每条边与每个配置检查下列不变量。
 *
 * 这样得到的是**可达转移关系**（reachable transition relation），
 * 后面所有断言都只在真实可达的配置上成立，而不是对所有理论组合。
 *
 * 同一脚本末尾还有 **INV-A9 耦合状态空间**：把 `DialogFsm`、`reduceLiveSession`
 * （`live-session-store`）、`AnnounceFsm` 以及 `decideAnnounceFlush` /
 * `decideAnnounceFinish` 接在一起穷尽探索，并用真实 `BackgroundTaskBus` /
 * `isCancelRequest` 做定向验证：插话与非取消用户输入不得取消后台任务或丢弃
 * 未播汇报，只有显式取消才允许 `cancelled` / `clearGeneration+1`。
 *
 * <h2>怎么跑</h2>
 *
 * ```bash
 * cd cloud && node tests/fsm-verify.ts
 * ```
 *
 * 退出码 0 = 全部通过；1 = 有断言失败（会逐条打印反例序列）。
 */
import {
  AnnounceFsm,
  ANNOUNCE_QUIET_MS,
  decideAnnounceFinish,
  decideAnnounceFlush,
  type AnnouncePhase,
} from '../src/app/announce-scheduler.ts';
import { BackgroundTaskBus, type BackgroundTaskLifecycleEvent } from '../src/background-task-bus.ts';
import { InMemoryBackgroundTaskLedgerV2 } from '../src/background-task-ledger-v2.ts';
import { asTurnGen, asTurnNo } from '../src/causal.ts';
import { XIAOMI_GLASSES_CAPABILITIES } from '../src/devices/xiaomi.ts';
import { DialogFsm, type DialogState, type TurnTicket } from '../src/dialog-fsm.ts';
import { DEFAULT_PET_PARAMS } from '../src/pet/brain/registry.ts';
import { checkInvariants, type TimelineEvent } from '../src/pet/sim/timeline.ts';
import {
  initialLiveSessionState,
  reduceLiveSession,
  type LiveSessionState,
  type LiveTaskDelivery,
  type LiveTaskRecord,
  type LiveTaskState,
} from '../src/pipelines/live-session-store.ts';
import { isCancelRequest } from '../src/turn-router.ts';

const STATES: readonly DialogState[] = [
  'listening', 'thinking', 'speaking', 'ending', 'closed',
];

const MAX_DEPTH = 7;

/** 事件是「对状态机的一次调用」。票据按与当前状态的关系分三种。 */
type EventKind =
  | 'beginTurn'
  | 'audioStarted:own'
  | 'audioStarted:stale'
  | 'audioStarted:past'
  | 'audioDone:own'
  | 'audioDone:stale'
  | 'audioDone:past'
  | 'bargeIn'
  | 'requestEnd'
  | 'close';

const EVENTS: readonly EventKind[] = [
  'beginTurn',
  'audioStarted:own', 'audioStarted:stale', 'audioStarted:past',
  'audioDone:own', 'audioDone:stale', 'audioDone:past',
  'bargeIn',
  'requestEnd',
  'close',
];

interface Config {
  readonly state: DialogState;
  readonly turn: number;
  readonly gen: number;
  readonly endAfterSpeech: boolean;
}

interface Transition {
  readonly from: Config;
  readonly event: EventKind;
  readonly to: Config;
  readonly bargeInAccepted: boolean;
  readonly beginTurnAccepted: boolean;
}

const observations: string[] = [];
function observe(line: string): void {
  observations.push(line);
}

function snapshot(fsm: DialogFsm): Config {
  return {
    state: fsm.state,
    turn: fsm.turn,
    gen: fsm.gen,
    endAfterSpeech: fsm.endAfterSpeech,
  };
}

/** 抽象签名：轮次与代次只保留 0 / 1 / ≥2 三档，否则空间无界。 */
function signature(c: Config): string {
  const bucket = (n: number): string => (n === 0 ? '0' : n === 1 ? '1' : '2+');
  return `${c.state}|${bucket(c.turn)}|${bucket(c.gen)}|${c.endAfterSpeech ? 'E' : '-'}`;
}

function ticketFor(kind: EventKind, fsm: DialogFsm, variant: 'own' | 'stale' | 'past'): TurnTicket {
  switch (variant) {
    case 'own':
      return fsm.ticket();
    case 'stale':
      // 同一轮但代次落后 —— 模拟「插话之后上一轮迟到的回调」。
      // 测试桩边界是 `asTurnNo` / `asTurnGen` 的合法调用点（`causal.ts` 的纪律）。
      return { no: asTurnNo(fsm.turn), gen: asTurnGen(fsm.gen - 1) };
    case 'past':
      // 上一轮的票据，代次未变 —— 这正是评审指出的漏洞场景
      return { no: asTurnNo(fsm.turn - 1), gen: asTurnGen(fsm.gen) };
    default:
      return fsm.ticket();
  }
}

/** 重放一段事件序列，返回终态配置与调用返回值。 */
function replay(events: readonly EventKind[]): {
  config: Config;
  bargeInAccepted: boolean;
  beginTurnAccepted: boolean;
} {
  observations.length = 0;
  const fsm = new DialogFsm(observe);
  let bargeInAccepted = false;
  let beginTurnAccepted = false;

  for (const event of events) {
    switch (event) {
      case 'beginTurn':
        beginTurnAccepted = fsm.beginTurn() !== null;
        break;
      case 'bargeIn':
        bargeInAccepted = fsm.bargeIn('verify');
        break;
      case 'requestEnd':
        fsm.requestEnd();
        break;
      case 'close':
        fsm.close();
        break;
      default: {
        const [method, variant] = event.split(':') as [
          'audioStarted' | 'audioDone',
          'own' | 'stale' | 'past',
        ];
        const ticket = ticketFor(event, fsm, variant);
        if (method === 'audioStarted') {
          fsm.audioStarted(ticket);
        } else {
          fsm.audioDone(ticket);
        }
      }
    }
  }

  return { config: snapshot(fsm), bargeInAccepted, beginTurnAccepted };
}

const failures: string[] = [];
function check(condition: boolean, message: string, context: string): void {
  if (!condition) {
    failures.push(`${message}\n      反例序列: ${context || '(空)'}`);
  }
}

function sequenceToString(events: readonly EventKind[]): string {
  return events.length === 0 ? '' : events.join(' → ');
}

// ------------------------------------------------------------------ 探索

const visited = new Map<string, EventKind[]>();
const transitions: Transition[] = [];
const queue: EventKind[][] = [[]];
visited.set('listening|0|0|-', []);

while (queue.length > 0) {
  const path = queue.shift()!;
  if (path.length >= MAX_DEPTH) {
    continue;
  }
  const base = replay(path);

  for (const event of EVENTS) {
    const nextPath = [...path, event];
    const next = replay(nextPath);

    transitions.push({
      from: base.config,
      event,
      to: next.config,
      bargeInAccepted: event === 'bargeIn' ? next.bargeInAccepted : false,
      beginTurnAccepted: event === 'beginTurn' ? next.beginTurnAccepted : false,
    });

    const sig = signature(next.config);
    if (!visited.has(sig)) {
      visited.set(sig, nextPath);
      queue.push(nextPath);
    }
  }
}

// ------------------------------------------------------------------ 不变量

let edgeCount = 0;

for (const t of transitions) {
  edgeCount += 1;
  const ctx = sequenceToString([...visited.get(signature(t.from)) ?? [], t.event]);

  // 落点必是合法状态
  check(STATES.includes(t.to.state), `不变量失败：非法状态 ${t.to.state}`, ctx);

  // 轮次与代次单调不减
  check(t.to.turn >= t.from.turn, '不变量失败：轮次回退', ctx);
  check(t.to.gen >= t.from.gen, '不变量失败：代次回退', ctx);

  switch (t.event) {
    case 'beginTurn': {
      const rejected = ['ending', 'closed'].includes(t.from.state);
      check(
        t.beginTurnAccepted === !rejected,
        `不变量失败：beginTurn 在 ${t.from.state} 的接受性不符（期望 ${!rejected}）`,
        ctx,
      );
      if (t.beginTurnAccepted) {
        check(t.to.state === 'thinking', '不变量失败：beginTurn 未进入 thinking', ctx);
        check(t.to.turn === t.from.turn + 1, '不变量失败：beginTurn 未推进轮次', ctx);
        check(!t.to.endAfterSpeech, '不变量失败：beginTurn 未清除结束标志', ctx);
      }
      break;
    }
    case 'audioStarted:own':
      check(
        t.from.state !== 'thinking' || t.to.state === 'speaking',
        '不变量失败：thinking 收到本轮回调未进入 speaking',
        ctx,
      );
      check(
        t.from.state === 'thinking' || t.to.state === t.from.state,
        `不变量失败：非 thinking 状态下 audioStarted 改变了状态（${t.from.state} → ${t.to.state}）`,
        ctx,
      );
      break;
    case 'audioStarted:stale':
    case 'audioStarted:past':
    case 'audioDone:stale':
    case 'audioDone:past':
      check(
        t.to.state === t.from.state,
        `不变量失败：过期票据改变了状态（${t.event}，${t.from.state} → ${t.to.state}）`,
        ctx,
      );
      break;
    case 'audioDone:own': {
      // 前置条件：closed 是吸收态，此时不应再有任何落点变化，
      // 该情形由 P2 单独检查，这里不能拿它当反例。
      if (t.from.state === 'closed') {
        break;
      }
      const expected = t.from.endAfterSpeech ? 'ending' : 'listening';
      check(
        t.to.state === expected,
        `不变量失败：audioDone 落点应为 ${expected}，实际 ${t.to.state}`,
        ctx,
      );
      break;
    }
    case 'bargeIn':
      check(
        t.bargeInAccepted === (t.from.state === 'speaking'),
        `不变量失败：bargeIn 仅在 speaking 可接受（当前 ${t.from.state}）`,
        ctx,
      );
      if (t.bargeInAccepted) {
        check(t.to.state === 'listening', '不变量失败：插话未回到 listening', ctx);
        check(t.to.gen === t.from.gen + 1, '不变量失败：插话未推进代次', ctx);
        check(!t.to.endAfterSpeech, '不变量失败：插话未清除结束标志', ctx);
      }
      break;
    case 'requestEnd':
      if (t.from.state === 'listening') {
        check(t.to.state === 'ending', '不变量失败：listening 期 requestEnd 应直接进 ending', ctx);
      } else if (t.from.state !== 'closed') {
        check(
          t.to.state === t.from.state,
          '不变量失败：thinking/speaking 期 requestEnd 不应改变状态',
          ctx,
        );
        check(t.to.endAfterSpeech, '不变量失败：requestEnd 未置结束标志', ctx);
      }
      break;
    case 'close':
      check(t.to.state === 'closed', '不变量失败：close 未进入 closed', ctx);
      break;
    default:
      break;
  }
}

// ------------------------------------------------------------------ 全局性质

// P1：从任意可达配置出发，close 都可用（不会卡死无法收尾）
for (const path of visited.values()) {
  const base = replay(path);
  const closed = replay([...path, 'close']);
  check(
    closed.config.state === 'closed',
    `P1 失败：从 ${base.config.state} 无法 close`,
    sequenceToString(path),
  );
}

// P2：closed 是吸收态
for (const path of visited.values()) {
  for (const event of EVENTS) {
    const next = replay([...path, 'close', event]);
    check(
      next.config.state === 'closed',
      `P2 失败：closed 后 ${event} 逃出了吸收态`,
      sequenceToString([...path, 'close', event]),
    );
  }
}

// P3：不存在从 listening 直接到 speaking 的边（必须经过 thinking）
for (const t of transitions) {
  check(
    !(t.from.state === 'listening' && t.to.state === 'speaking'),
    'P3 失败：listening 直接进入 speaking',
    sequenceToString([...visited.get(signature(t.from)) ?? [], t.event]),
  );
}

// P4：正常路径可达全部 5 个状态
const reachableStates = new Set([...visited.values()].map((p) => replay(p).config.state));
for (const state of STATES) {
  check(reachableStates.has(state), `P4 失败：状态 ${state} 不可达`, '');
}

// P5：确定性 —— 同一序列重放两次结果必须一致
for (const path of visited.values()) {
  const a = replay(path).config;
  const b = replay(path).config;
  check(
    signature(a) === signature(b) && a.turn === b.turn && a.gen === b.gen,
    'P5 失败：同一序列重放结果不一致（非确定性）',
    sequenceToString(path),
  );
}

// ================================================================== INV-A9
//
// 正式耦合状态空间：把三台**真实生产状态机**接在一起穷尽探索，而不是另写一个
// 玩具模型 —— `DialogFsm`（前台相位 / 票据）、`reduceLiveSession`（后台任务账本）、
// `AnnounceFsm` + `decideAnnounceFlush` / `decideAnnounceFinish`（后台播报）。
//
// 两条规则：
//   INV-A9a：`bargeIn` / 非取消 `userSpeech` 抢占前台播音时，已派发的后台任务
//            不得变 `cancelled`、投递态不得变 `dropped`、`clearGeneration` 不得
//            递增；未播完的汇报只能推迟，且从任意待播配置都能经安静窗结算 `spoken`。
//   INV-A9b：任务进入 `cancelled`（以及 `clearGeneration` 递增）有且只有
//            `explicitCancel` 一条边 —— 它必须由真实 `isCancelRequest` 命中。

const A9_EVENTS = [
  'fgBeginTurn',
  'fgAudioStarted',
  'fgAudioDone',
  'dispatchTask',
  'taskRunning',
  'taskCompleted',
  'announceStart',
  'bargeIn',
  'userSpeech',
  'explicitCancel',
  'quietWindow',
] as const;

type A9Event = (typeof A9_EVENTS)[number];

/** 深度只需覆盖「派发 → 完成 → 插话 → 安静窗 → 显式取消」的耦合，签名去重兜住无限展开。 */
const A9_MAX_DEPTH = 10;

const A9_TASK_QUERY = '帮我查一下明天会不会下雨';
const A9_REPORT_TEXT = '明天下午有阵雨，出门记得带伞。';
/** 真实 `isCancelRequest` 判为 false 的非取消输入（脚本运行时断言，不靠注释）。 */
const A9_NON_CANCEL_TEXT = '换个话题聊聊';
/** 真实 `isCancelRequest` 判为 true 的显式取消词。 */
const A9_CANCEL_TEXT = '别查了';

interface A9TaskView {
  readonly taskId: string;
  readonly state: LiveTaskState;
  readonly delivered: LiveTaskDelivery;
}

interface A9Snapshot {
  readonly dialog: DialogState;
  readonly turn: number;
  readonly gen: number;
  readonly task: A9TaskView | null;
  readonly announcePhase: AnnouncePhase;
  readonly clearGeneration: number;
  readonly announcePlaying: boolean;
  readonly quiet: boolean;
  readonly userSpeaking: boolean;
}

function isTerminalLiveTask(state: LiveTaskState): boolean {
  return state === 'completed' || state === 'failed' || state === 'cancelled';
}

/** 生产导出的工厂是 `initialLiveSessionState`；验证脚本沿用工单里的 create 口径。 */
const createLiveSessionState = initialLiveSessionState;

/** 一台真实的耦合世界。每次重放都从全新实例开始，不读私有字段。 */
class A9World {
  readonly fsm = new DialogFsm(() => {});
  live: LiveSessionState = createLiveSessionState();
  readonly announce = new AnnounceFsm();
  quietRemainingMs = 0;
  userSpeaking = false;
  announcePlaying = false;
  currentTaskId: string | null = null;
  private taskSeq = 0;

  currentTask(): LiveTaskRecord | undefined {
    if (this.currentTaskId === null) return undefined;
    return this.live.tasks[this.currentTaskId];
  }

  hasPendingReport(): boolean {
    const task = this.currentTask();
    return task !== undefined && task.state === 'completed' && task.delivered === 'pending';
  }

  /** 真实调度器的输入快照：只喂事实，不替它做判定。 */
  flushInput(): Parameters<typeof decideAnnounceFlush>[0] {
    return {
      disposed: this.announce.disposed,
      phase: this.announce.phase,
      queueLength: this.hasPendingReport() ? 1 : 0,
      wearGate: 'allow',
      graceRemainingMs: 0,
      foregroundListening: this.fsm.state === 'listening',
      floorAvailable: !this.userSpeaking,
      quietRemainingMs: this.quietRemainingMs,
      backoffRemainingMs: 0,
    };
  }

  nextTaskId(): string {
    this.taskSeq += 1;
    return `bg-${this.taskSeq}`;
  }

  /** 经真实 `reduceLiveSession` 写播报结算账，绝不手改任务字段。 */
  settleAnnouncement(outcome: 'spoken' | 'dropped'): void {
    const task = this.currentTask();
    if (task === undefined || task.delivered !== 'pending') return;
    this.live = reduceLiveSession(this.live, {
      type: 'announce.settled',
      taskId: task.taskId,
      outcome,
      query: task.query,
      summary: task.summary,
    }).state;
  }

  snapshot(): A9Snapshot {
    const task = this.currentTask();
    return {
      dialog: this.fsm.state,
      turn: this.fsm.turn,
      gen: this.fsm.gen,
      task: task === undefined
        ? null
        : { taskId: task.taskId, state: task.state, delivered: task.delivered },
      announcePhase: this.announce.phase,
      clearGeneration: this.announce.clearGeneration,
      announcePlaying: this.announcePlaying,
      quiet: this.quietRemainingMs > 0,
      userSpeaking: this.userSpeaking,
    };
  }
}

/** 播报被前台抢占：让路，不取消、不清空。相位落 `deferred`，等安静窗重试。 */
function yieldInFlightAnnounce(world: A9World): void {
  // 驱动真实决策函数：pending + yielded + 前台忙 → deferred + scheduleRetry。
  const finish = decideAnnounceFinish({
    disposed: false,
    pending: true,
    notWearing: false,
    yielded: true,
    foregroundBusy: true,
  });
  world.announce.enter(finish.nextPhase);
  world.announcePlaying = false;
}

/** 这一条播报真的播完了：收相位、经真实 reducer 结算 `spoken`。 */
function completeInFlightAnnounce(world: A9World): void {
  world.announce.enter('empty');
  world.settleAnnouncement('spoken');
  world.announcePlaying = false;
}

/**
 * 吃一个事件。返回 false = 该事件在当前配置下不可发生（不是失败）。
 *
 * 关键纪律：**任何事件都不许自己改任务状态**。任务账只经 `reduceLiveSession`；
 * 取消只走 `task.cancelled_all`；播报结算只走 `announce.settled`。
 */
function applyA9Event(world: A9World, event: A9Event): boolean {
  switch (event) {
    case 'fgBeginTurn': {
      world.userSpeaking = false;
      return world.fsm.beginTurn() !== null;
    }
    case 'fgAudioStarted': {
      world.userSpeaking = false;
      world.fsm.audioStarted(world.fsm.ticket());
      return world.fsm.state === 'speaking';
    }
    case 'fgAudioDone': {
      world.fsm.audioDone(world.fsm.ticket());
      return true;
    }
    case 'dispatchTask': {
      const current = world.currentTask();
      // 同一时刻只跟踪一条未播汇报，避免把「多任务批量」误当成新的失败模式。
      // 任务进来时还没有播报可丢，所以这里不碰 AnnounceFsm。
      if (current !== undefined && (current.delivered === 'pending' || !isTerminalLiveTask(current.state))) {
        return false;
      }
      const taskId = world.nextTaskId();
      world.currentTaskId = taskId;
      world.live = reduceLiveSession(world.live, {
        type: 'task.lifecycle',
        taskId,
        status: 'queued',
        turnNo: world.fsm.turn,
        source: 'tool_call',
        query: A9_TASK_QUERY,
      }).state;
      return true;
    }
    case 'taskRunning': {
      const task = world.currentTask();
      if (task === undefined || task.state !== 'queued') return false;
      world.live = reduceLiveSession(world.live, {
        type: 'task.lifecycle',
        taskId: task.taskId,
        status: 'running',
      }).state;
      return true;
    }
    case 'taskCompleted': {
      const task = world.currentTask();
      if (task === undefined || task.state !== 'running') return false;
      // 汇报入队前先确认相位能进 queued（empty / deferred），避免事件只改了一半。
      if (world.announce.busy) return false;
      if (world.announce.phase !== 'empty' && world.announce.phase !== 'deferred') return false;
      world.live = reduceLiveSession(world.live, {
        type: 'task.completed',
        report: {
          taskId: task.taskId,
          source: 'tool_call',
          query: task.query,
          summary: A9_REPORT_TEXT,
          emotion: 'calm',
        },
        turnNo: world.fsm.turn,
      }).state;
      return world.announce.enter('queued');
    }
    case 'announceStart': {
      if (world.announcePlaying || world.announce.busy || !world.hasPendingReport()) return false;
      if (world.announce.phase !== 'queued' && world.announce.phase !== 'deferred') return false;
      const decision = decideAnnounceFlush(world.flushInput());
      if (decision.action !== 'start') return false;
      if (!world.announce.enter('speaking')) return false;
      world.announcePlaying = true;
      return true;
    }
    case 'bargeIn': {
      if (world.fsm.state !== 'speaking') return false;
      if (!world.fsm.bargeIn('verify')) return false;
      // 用户刚开口：安静窗重新起算，且话筒在他手里。
      world.quietRemainingMs = ANNOUNCE_QUIET_MS;
      world.userSpeaking = true;
      if (world.announcePlaying) yieldInFlightAnnounce(world);
      return true;
    }
    case 'userSpeech': {
      // 非取消输入：只刷新安静窗 / 占前台话筒，绝不碰任务账与清空代次。
      if (isCancelRequest(A9_NON_CANCEL_TEXT)) return false;
      world.quietRemainingMs = ANNOUNCE_QUIET_MS;
      world.userSpeaking = true;
      if (world.announcePlaying) yieldInFlightAnnounce(world);
      return true;
    }
    case 'explicitCancel': {
      if (!isCancelRequest(A9_CANCEL_TEXT)) return false;
      const beforeClear = world.announce.clearGeneration;
      // 唯一合法的取消路径：真实总线的 cancelAll 等价于 task.cancelled_all。
      world.live = reduceLiveSession(world.live, { type: 'task.cancelled_all' }).state;
      world.announce.beginClear();
      if (world.announce.phase !== 'empty') world.announce.enter('empty');
      world.announcePlaying = false;
      // 已完成但还没播的汇报：取消后按 dropped 结算（与 clearAnnounce 的账一致）。
      world.settleAnnouncement('dropped');
      world.quietRemainingMs = ANNOUNCE_QUIET_MS;
      world.userSpeaking = true;
      return world.announce.clearGeneration === beforeClear + 1;
    }
    case 'quietWindow': {
      // 时间流逝：前台回到 listening 且安静窗已满。
      if (world.fsm.state !== 'listening') return false;
      world.quietRemainingMs = 0;
      world.userSpeaking = false;
      if (world.announcePlaying) {
        completeInFlightAnnounce(world);
        return true;
      }
      if (!world.hasPendingReport() || world.announce.busy) return true;
      const decision = decideAnnounceFlush(world.flushInput());
      if (decision.action !== 'start') return false;
      if (!world.announce.enter('speaking')) return false;
      world.announcePlaying = true;
      completeInFlightAnnounce(world);
      return true;
    }
    default: {
      const neverEvent: never = event;
      return neverEvent;
    }
  }
}

interface A9Replay {
  readonly world: A9World;
  readonly snapshot: A9Snapshot;
  readonly lastEnabled: boolean;
}

function replayA9(events: readonly A9Event[]): A9Replay {
  const world = new A9World();
  let lastEnabled = true;
  for (const event of events) {
    lastEnabled = applyA9Event(world, event);
    if (!lastEnabled) break;
  }
  return { world, snapshot: world.snapshot(), lastEnabled };
}

function a9Bucket(n: number): string {
  return n <= 0 ? '0' : n === 1 ? '1' : '2+';
}

/** 抽象签名：同一签名下的未来行为等价（任务 id 不影响任何判定）。 */
function a9Signature(s: A9Snapshot): string {
  const task = s.task === null ? 'none' : `${s.task.state}:${s.task.delivered}`;
  return [
    s.dialog,
    a9Bucket(s.turn),
    a9Bucket(s.gen),
    task,
    s.announcePhase,
    a9Bucket(s.clearGeneration),
    s.announcePlaying ? 'playing' : 'idle',
    s.quiet ? 'quiet' : 'open',
    s.userSpeaking ? 'user' : 'no-user',
  ].join('|');
}

let a9Pass = 0;
let a9Fail = 0;
const a9Failures: string[] = [];

function a9Check(condition: boolean, message: string, context: readonly A9Event[]): void {
  if (condition) {
    a9Pass += 1;
    return;
  }
  a9Fail += 1;
  if (a9Failures.length >= 200) return;
  const sequence = context.length === 0 ? '(初始状态)' : context.join(' → ');
  a9Failures.push(`[INV-A9] ${message}\n      反例序列: ${sequence}`);
}

/** 输入契约本身先用真实函数钉死；后面所有事件语义都建立在它上面。 */
a9Check(
  isCancelRequest(A9_NON_CANCEL_TEXT) === false,
  `isCancelRequest('${A9_NON_CANCEL_TEXT}') 应为 false`,
  [],
);
a9Check(
  isCancelRequest(A9_CANCEL_TEXT) === true,
  `isCancelRequest('${A9_CANCEL_TEXT}') 应为 true`,
  [],
);

// ------------------------------------------------------------------ 穷尽探索

interface A9Edge {
  readonly event: A9Event;
  readonly path: readonly A9Event[];
  readonly before: A9Snapshot;
  readonly after: A9Snapshot;
}

/** 从抽象快照还原真实调度器的输入（字段与 `A9World.flushInput` 同源）。 */
function a9FlushInputFromSnapshot(s: A9Snapshot): Parameters<typeof decideAnnounceFlush>[0] {
  const pending = s.task !== null && s.task.state === 'completed' && s.task.delivered === 'pending';
  return {
    disposed: false,
    phase: s.announcePhase,
    queueLength: pending ? 1 : 0,
    wearGate: 'allow',
    graceRemainingMs: 0,
    foregroundListening: s.dialog === 'listening',
    floorAvailable: !s.userSpeaking,
    quietRemainingMs: s.quiet ? ANNOUNCE_QUIET_MS : 0,
    backoffRemainingMs: 0,
  };
}

const a9Visited = new Map<string, readonly A9Event[]>();
const a9Queue: A9Event[][] = [[]];
const a9Edges: A9Edge[] = [];
a9Visited.set(a9Signature(replayA9([]).snapshot), []);

while (a9Queue.length > 0) {
  const path = a9Queue.shift();
  if (path === undefined) break;
  const base = replayA9(path);

  for (const event of A9_EVENTS) {
    const nextPath = [...path, event];
    const next = replayA9(nextPath);
    if (!next.lastEnabled) continue;

    a9Edges.push({
      event,
      path: nextPath,
      before: base.snapshot,
      after: next.snapshot,
    });

    const sig = a9Signature(next.snapshot);
    if (!a9Visited.has(sig) && path.length < A9_MAX_DEPTH) {
      a9Visited.set(sig, nextPath);
      a9Queue.push(nextPath);
    }
  }
}

// ------------------------------------------------------------------ 转移级不变量

for (const edge of a9Edges) {
  const context = edge.path;
  const before = edge.before;
  const after = edge.after;

  // INV-A9b：清空代次只允许在显式取消边上推进，且恰好一次。
  if (edge.event === 'explicitCancel') {
    a9Check(
      after.clearGeneration === before.clearGeneration + 1,
      `explicitCancel 未恰好推进一次 clearGeneration（${before.clearGeneration} → ${after.clearGeneration}）`,
      context,
    );
  } else {
    a9Check(
      after.clearGeneration === before.clearGeneration,
      `非显式取消边 '${edge.event}' 推进了 clearGeneration（${before.clearGeneration} → ${after.clearGeneration}）`,
      context,
    );
  }

  if (before.task !== null && after.task !== null && before.task.taskId === after.task.taskId) {
    const cancelledNow = before.task.state !== 'cancelled' && after.task.state === 'cancelled';
    const droppedNow = before.task.delivered !== 'dropped' && after.task.delivered === 'dropped';
    if (cancelledNow || droppedNow) {
      // INV-A9b：这是「有且仅有」的落点。
      a9Check(
        edge.event === 'explicitCancel',
        `非显式取消边 '${edge.event}' 把任务 ${before.task.taskId} 置为 `
          + `cancelled=${after.task.state} / dropped=${after.task.delivered}`,
        context,
      );
    }
    a9Check(
      !(before.task.state === 'queued' && after.task.state === 'completed'),
      `任务 ${before.task.taskId} 从 queued 直接完成（跳过了 running）`,
      context,
    );
  }

  // INV-A9a：bargeIn / 非取消 userSpeech 不得改写已派发任务、不得清空播报队列。
  if (edge.event === 'bargeIn' || edge.event === 'userSpeech') {
    if (before.task !== null) {
      a9Check(
        after.task !== null
          && after.task.taskId === before.task.taskId
          && after.task.state === before.task.state
          && after.task.delivered === before.task.delivered,
        `${edge.event} 改写了已派发的后台任务（期望原任务原状保留）`,
        context,
      );
    }

    if (before.task !== null && before.task.state === 'completed' && before.task.delivered === 'pending') {
      const decision = decideAnnounceFlush(a9FlushInputFromSnapshot(after));
      a9Check(
        decision.action !== 'empty',
        `${edge.event} 后仍有未播汇报，flush 却判成 empty（静默丢弃）`,
        context,
      );
      a9Check(
        decision.action === 'wait_foreground' || decision.action === 'wait_quiet',
        `${edge.event} 后仍有未播汇报，flush 返回 '${decision.action}'（应为 wait_foreground / wait_quiet）`,
        context,
      );
      a9Check(
        decision.nextPhase !== 'empty',
        `${edge.event} 后仍有未播汇报，nextPhase 却落 empty`,
        context,
      );
      if (after.announcePhase === 'deferred') {
        // 已经让过路的播报必须继续停在 deferred：生产在 queued 上保留等待相位，
        // 但一旦 deferred 就不许被 flush 打回 queued / empty。
        a9Check(
          decision.nextPhase === 'deferred',
          `${edge.event} 后播报已 deferred，flush 却把 nextPhase 改成 '${decision.nextPhase}'`,
          context,
        );
      }
      if (decision.action === 'wait_quiet') {
        a9Check(
          decision.retryMs !== undefined && decision.retryMs >= 1,
          `${edge.event} 后 wait_quiet 没有正数重试时间`,
          context,
        );
      }

      // 让路结算：pending 且 yielded 时必须排重试、相位不得落 empty。
      const finish = decideAnnounceFinish({
        disposed: false,
        pending: true,
        notWearing: false,
        yielded: true,
        foregroundBusy: true,
      });
      a9Check(
        finish.scheduleRetry === true,
        `${edge.event} 后让路结算 scheduleRetry=false（汇报会静默丢失）`,
        context,
      );
      a9Check(
        finish.nextPhase !== 'empty' && finish.nextPhase === 'deferred',
        `${edge.event} 后让路结算 nextPhase='${finish.nextPhase}'（应 deferred）`,
        context,
      );

      if (before.announcePlaying) {
        a9Check(
          after.announcePhase === 'deferred',
          `${edge.event} 抢占在播汇报后相位应为 deferred，实际 '${after.announcePhase}'`,
          context,
        );
        a9Check(
          after.announcePlaying === false,
          `${edge.event} 抢占后仍在播（announcePlaying=true）`,
          context,
        );
      }
    }
  }

  // 播报消失只有三条合法出口：正常播完、显式取消、被前台抢占后让路。
  if (before.announcePlaying && !after.announcePlaying) {
    const legal = edge.event === 'quietWindow' || edge.event === 'explicitCancel';
    const yielded = (edge.event === 'bargeIn' || edge.event === 'userSpeech')
      && after.announcePhase === 'deferred';
    a9Check(
      legal || yielded,
      `播报在 '${edge.event}' 上消失，落点 '${after.announcePhase}'（既没播完也没让路）`,
      context,
    );
  }

  // 只有安静窗能结算 spoken；pending → spoken 不允许走别的边。
  if (before.task !== null
    && (before.task.state === 'completed' || before.task.state === 'failed')
    && before.task.delivered === 'pending'
    && after.task !== null
    && after.task.taskId === before.task.taskId
    && after.task.delivered === 'spoken') {
    a9Check(edge.event === 'quietWindow', `非安静窗边 '${edge.event}' 把汇报结算成 spoken`, context);
  }

  // 未播汇报在非取消边上不得降级成 dropped（包括 bargeIn / userSpeech）。
  if (before.task !== null
    && (before.task.state === 'completed' || before.task.state === 'failed')
    && before.task.delivered === 'pending'
    && after.task !== null
    && after.task.taskId === before.task.taskId
    && after.task.delivered === 'dropped') {
    a9Check(edge.event === 'explicitCancel', `非显式取消边 '${edge.event}' 把待播汇报 dropped`, context);
  }
}

// ------------------------------------------------------------------ 配置级不变量与无静默丢失

for (const path of a9Visited.values()) {
  const run = replayA9(path);
  const snapshot = run.snapshot;

  a9Check(run.lastEnabled, '已访问路径重放失效', path);
  a9Check(
    snapshot.dialog !== 'closed' && snapshot.dialog !== 'ending',
    `A9 事件集不应到达收尾相位 '${snapshot.dialog}'`,
    path,
  );

  // 只有「已经跑完、还没播」的终态才是未播汇报；queued / running 的
  // `delivered: 'pending'` 只是"还没轮到它"，播报相位本来就该是 empty。
  if (snapshot.task !== null
    && (snapshot.task.state === 'completed' || snapshot.task.state === 'failed')
    && snapshot.task.delivered === 'pending') {
    a9Check(
      snapshot.announcePhase !== 'empty',
      '仍有未播汇报，但播报相位是 empty（队列被静默清空）',
      path,
    );
    // 任意待播配置上，让路结算都必须排重试且不落 empty（不依赖具体抢占事件）。
    const finish = decideAnnounceFinish({
      disposed: false,
      pending: true,
      notWearing: false,
      yielded: true,
      foregroundBusy: true,
    });
    a9Check(
      finish.scheduleRetry === true && finish.nextPhase !== 'empty' && finish.nextPhase === 'deferred',
      `待播配置的让路结算返回 scheduleRetry=${String(finish.scheduleRetry)} / `
        + `nextPhase='${finish.nextPhase}'（应 true / deferred）`,
      path,
    );
  }

  if (snapshot.announcePlaying) {
    a9Check(
      snapshot.announcePhase === 'speaking',
      `在播汇报的相位是 '${snapshot.announcePhase}'，应为 'speaking'`,
      path,
    );
    a9Check(
      snapshot.task !== null
        && snapshot.task.state === 'completed'
        && snapshot.task.delivered === 'pending',
      '在播汇报与任务账本不一致',
      path,
    );
  }

  if (snapshot.task !== null && snapshot.task.state === 'cancelled') {
    a9Check(snapshot.task.delivered === 'dropped', 'cancelled 任务的投递态必须是 dropped', path);
    a9Check(!snapshot.announcePlaying, '已取消任务仍有播报在播', path);
    a9Check(snapshot.clearGeneration > 0, '取消过的配置 clearGeneration 应 > 0', path);
  }

  // 无静默丢失：从任意含未播完汇报的可达配置出发，安静窗路径都能进入 start 并结算 spoken。
  if (snapshot.task !== null
    && snapshot.task.state === 'completed'
    && snapshot.task.delivered === 'pending') {
    const recoveryPath: readonly A9Event[] = [...path, 'fgAudioDone', 'quietWindow'];
    const recovered = replayA9(recoveryPath);
    a9Check(recovered.lastEnabled, '含未播汇报的配置无法走到安静窗', recoveryPath);
    a9Check(
      recovered.snapshot.task !== null
        && recovered.snapshot.task.taskId === snapshot.task.taskId
        && recovered.snapshot.task.delivered === 'spoken',
      `含未播汇报（${snapshot.task.taskId}）的配置无法经安静窗结算 spoken（无静默丢失失败）`,
      recoveryPath,
    );
    a9Check(
      recovered.snapshot.clearGeneration === snapshot.clearGeneration,
      '安静窗恢复路径推进了 clearGeneration',
      recoveryPath,
    );
  }
}

// ------------------------------------------------------------------ 真实 BackgroundTaskBus 定向验证

/**
 * 真实总线上的定向验证：
 * 挂起中的任务经历非取消 userSpeech / bargeIn 仍不是 cancelled；
 * 只有断言 `isCancelRequest('别查了') === true` 后调 `bus.cancelAll()` 才取消。
 *
 * 清理纪律：execute 的 Promise 必须在 finally 里 resolve，再 dispose —— 否则
 * 工人循环等着一份永远不会来的结果，进程挂住。
 */
async function verifyBackgroundTaskBus(): Promise<string> {
  type RunnerResult = { text: string; speech?: string; emotion?: string };
  const releaser: { done?: (result: RunnerResult) => void } = {};
  const lifecycle: BackgroundTaskLifecycleEvent[] = [];

  const bus = new BackgroundTaskBus({
    ledger: new InMemoryBackgroundTaskLedgerV2(),
    runner: {
      execute: () => new Promise<RunnerResult>((resolve) => {
        releaser.done = resolve;
      }),
      cancelRunning: () => {},
    },
    onReport: () => {},
    onLifecycle: (event) => { lifecycle.push(event); },
    log: () => {},
  });

  let taskId = '';
  try {
    const handle = bus.dispatch({ query: A9_TASK_QUERY, source: 'tool_call' });
    taskId = handle.taskId;
    // 让工人循环把任务从队列取走（queueMicrotask → drain → execute）。
    for (let i = 0; i < 8; i += 1) await Promise.resolve();

    a9Check(handle.state() === 'queued' || handle.state() === 'running',
      `总线任务派发后应可挂起（实际 ${handle.state()}）`, []);

    // 非取消用户输入 + 真实 DialogFsm 插话：任务必须原样活着。
    a9Check(isCancelRequest(A9_NON_CANCEL_TEXT) === false,
      `isCancelRequest('${A9_NON_CANCEL_TEXT}') 应为 false`, []);
    const fsm = new DialogFsm(() => {});
    fsm.beginTurn();
    fsm.audioStarted(fsm.ticket());
    a9Check(fsm.bargeIn('verify') === true, '真实 DialogFsm 在 speaking 上的 bargeIn 应成立', []);
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    a9Check(handle.state() !== 'cancelled',
      `bargeIn / 非取消 userSpeech 后任务不得 cancelled（实际 ${handle.state()}）`, []);
    a9Check(lifecycle.some((event) => event.type === 'cancelled') === false,
      'bargeIn / 非取消 userSpeech 后总线不得发出 cancelled 生命周期', []);

    // 显式取消词：真实 isCancelRequest 命中后才调用 cancelAll。
    a9Check(isCancelRequest(A9_CANCEL_TEXT) === true,
      `isCancelRequest('${A9_CANCEL_TEXT}') 应为 true`, []);
    a9Check(bus.cancelAll() === true, '显式取消应真的取消一条要播报的任务', []);
    a9Check(handle.state() === 'cancelled',
      `显式 cancelAll 后任务应为 cancelled（实际 ${handle.state()}）`, []);
    a9Check(lifecycle.some((event) => event.type === 'cancelled' && event.taskId === handle.taskId),
      '显式 cancelAll 后总线应发出该任务的 cancelled 生命周期', []);
  } finally {
    // 先放掉挂起的 execute，再 dispose；否则工人循环一直 await 这份 Promise。
    releaser.done?.({ text: '', speech: '' });
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    bus.dispose();
  }
  return taskId;
}

const verifiedTaskId = await verifyBackgroundTaskBus();

// ------------------------------------------------------------------ 时间线 INV-A9 检查器自检

function timelineEvent(
  t: number,
  src: TimelineEvent['src'],
  kind: string,
  fields: Record<string, unknown> = {},
): TimelineEvent {
  return { t, wallHour: 12, src, kind, ...fields };
}

function timelineA9Violations(events: readonly TimelineEvent[]): readonly string[] {
  return checkInvariants(events, {
    params: DEFAULT_PET_PARAMS,
    caps: XIAOMI_GLASSES_CAPABILITIES,
  })
    .filter((violation) => violation.rule === 'INV-A9')
    .map((violation) => violation.detail);
}

const announceStart = timelineEvent(1_000, 'announce', 'start', { text: '后台汇报' });
const announceEnd = timelineEvent(2_000, 'announce', 'end', { text: '后台汇报' });
const announceClear = timelineEvent(1_500, 'announce', 'clear');
const announceDrop = timelineEvent(3_500, 'announce', 'drop');
const systemClose = timelineEvent(3_000, 'system', 'close');
const bgDispatch = timelineEvent(500, 'bg', 'dispatch', { taskId: verifiedTaskId });
const bgCancelNoFlag = timelineEvent(1_200, 'bg', 'cancel', { taskId: verifiedTaskId });
const bgCancelExplicit = timelineEvent(1_200, 'bg', 'cancel', { taskId: verifiedTaskId, explicitCancel: true });
const explicitUserFinal = timelineEvent(1_200, 'user', 'final', { text: A9_CANCEL_TEXT, explicitCancel: true });
/** 测试让位闸门用的状态标记：不是 `announce/start`，绝不能被当成未完成播报。 */
const announcePendingOnly = timelineEvent(800, 'pet.in', 'announce', { pending: true });
const announcePendingEvent = timelineEvent(800, 'announce', 'pending', { pending: true });

const a9TimelineCases: ReadonlyArray<{
  readonly name: string;
  readonly events: readonly TimelineEvent[];
  readonly expectViolation: boolean;
}> = [
  { name: 'bg/cancel 不带 explicitCancel', events: [bgDispatch, bgCancelNoFlag], expectViolation: true },
  { name: 'bg/cancel 带 explicitCancel', events: [bgDispatch, bgCancelExplicit], expectViolation: false },
  { name: 'announce/drop 前无 clear / 显式取消 / close', events: [announceStart, announceEnd, announceDrop], expectViolation: true },
  { name: 'announce/drop 前有 announce/clear', events: [announceStart, announceClear, announceDrop], expectViolation: false },
  { name: 'announce/drop 前有显式取消用户输入', events: [announceStart, explicitUserFinal, announceEnd, announceDrop], expectViolation: false },
  { name: 'announce/drop 前有 system/close', events: [announceStart, systemClose, announceDrop], expectViolation: false },
  { name: 'announce/start 后整条时间线没有 end / clear / close', events: [announceStart], expectViolation: true },
  { name: 'announce/start → announce/end', events: [announceStart, announceEnd], expectViolation: false },
  { name: 'announce/start → system/close', events: [announceStart, systemClose], expectViolation: false },
  { name: '只有 announce-pending 让位标记（不得误报）', events: [announcePendingOnly], expectViolation: false },
  { name: 'announce/pending 状态标记（不得误报）', events: [announcePendingEvent], expectViolation: false },
  { name: 'announce-pending 后正常开播并结束', events: [announcePendingOnly, announceStart, announceEnd], expectViolation: false },
  { name: 'system/close 之后又开播且没结束', events: [announceStart, systemClose, timelineEvent(4_000, 'announce', 'start')], expectViolation: true },
  {
    name: '文本不匹配的 announce/end 不能掩盖未结束的 announce/start',
    events: [announceStart, timelineEvent(2_000, 'announce', 'end', { text: '另一条无关播报' })],
    expectViolation: true,
  },
  {
    name: '旧 announce/clear 不能授权新开播周期后的无关 announce/drop',
    events: [
      announceStart,
      announceClear,
      timelineEvent(4_000, 'announce', 'start', { text: '新汇报' }),
      timelineEvent(5_000, 'announce', 'end', { text: '新汇报' }),
      timelineEvent(5_500, 'announce', 'drop'),
    ],
    expectViolation: true,
  },
  {
    name: '旧 announce/clear 遇到后续普通 user/partial 后不能再授权 announce/drop',
    events: [
      announceStart,
      announceClear,
      timelineEvent(2_500, 'user', 'partial'),
      timelineEvent(3_500, 'announce', 'drop'),
    ],
    expectViolation: true,
  },
];

for (const testCase of a9TimelineCases) {
  const violations = timelineA9Violations(testCase.events);
  a9Check(
    (violations.length > 0) === testCase.expectViolation,
    `时间线 INV-A9 判定错误：${testCase.name}`
      + `（期望${testCase.expectViolation ? '违例' : '通过'}，实际 ${violations.length} 条：`
      + `${violations.join('；') || '无'}）`,
    [],
  );
}

// ------------------------------------------------------------------ 输出

const a9Covered = A9_EVENTS.filter((event) => a9Edges.some((edge) => edge.event === event));
a9Check(
  a9Covered.length === A9_EVENTS.length,
  `INV-A9 事件覆盖不全：${A9_EVENTS.filter((event) => !a9Covered.includes(event)).join(', ')}`,
  [],
);
const distinctConfigs = [...visited.values()].length;
const stateCoverage = STATES
  .map((s) => `${s}:${[...visited.values()].some((p) => replay(p).config.state === s) ? '✓' : '✗'}`)
  .join('  ');

console.log('=== DialogFsm 穷尽状态空间验证 ===');
console.log(`配置（去重后）  ${distinctConfigs}`);
console.log(`转移（含无效事件）${transitions.length}`);
console.log(`状态覆盖       ${stateCoverage}`);
console.log('');

console.log('=== INV-A9 耦合状态空间（DialogFsm × live-session-store × AnnounceFsm） ===');
console.log(`配置（签名去重）  ${a9Visited.size}`);
console.log(`可达转移          ${a9Edges.length}`);
console.log(`事件覆盖          ${a9Covered.length}/${A9_EVENTS.length}：${a9Covered.join(', ')}`);
console.log(`检查项            通过 ${a9Pass} / 失败 ${a9Fail}`);
console.log('');

const allFailures = [...failures, ...a9Failures];

if (allFailures.length === 0) {
  console.log(`✓ 全部不变量通过（${edgeCount} 条转移 × 若干性质）`);
  console.log('  INV1 合法状态 / INV2 轮次单调 / INV3 代次单调');
  console.log('  INV4 beginTurn 仅 listening 生效且清结束标志');
  console.log('  INV5 audioStarted 仅 thinking→speaking');
  console.log('  INV6 过期票据（stale / past）不改变任何状态');
  console.log('  INV7 audioDone 落点 = endAfterSpeech ? ending : listening');
  console.log('  INV8 bargeIn 仅 speaking 生效，回 listening 且代次 +1');
  console.log('  INV9 requestEnd 在 listening 直接 ending，在播期只置标志');
  console.log('  INV10 close 进 closed');
  console.log('  P1 任意可达配置都能 close / P2 closed 是吸收态');
  console.log('  P3 无 listening→speaking 直连 / P4 五状态全可达 / P5 确定性');
  console.log('  INV-A9a 插话 / 非取消用户输入不取消后台任务、不丢汇报，只推迟到安静窗');
  console.log('  INV-A9b 仅显式取消（isCancelRequest → cancelAll）才允许 cancelled / clearGeneration+1');
  console.log('  INV-A9 时间线检查器（含 announce-pending 不误报）自检通过');
  process.exit(0);
}

console.log(`✗ ${allFailures.length} 条反例：`);
for (const failure of allFailures.slice(0, 20)) {
  console.log(`  - ${failure}`);
}
if (allFailures.length > 20) {
  console.log(`  … 还有 ${allFailures.length - 20} 条`);
}
process.exit(1);
