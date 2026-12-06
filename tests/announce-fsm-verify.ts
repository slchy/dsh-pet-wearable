/**
 * `AnnounceFsm` 的可达状态空间，以及 `decideAnnounceFlush` /
 * `decideAnnounceFinish` 决策表的穷尽验证。
 *
 * <h2>方法</h2>
 *
 * 1. 从全新的 `AnnounceFsm` 出发，对「事件序列」做深度受限的 DFS
 *    （{@link MAX_DEPTH}）；
 * 2. 配置用抽象签名 `phase|disposed|bucket(generation)|bucket(clearGeneration)`
 *    去重，代次只保留 0 / 1 / 2+，保证空间有限；
 * 3. 每条边都通过在新实例上重放整段序列得到，不反射、不读私有字段；
 * 4. 在全部可达配置与边上检查相位可达性以及 INV-A6 / A7 / A8 / A9；
 * 5. 对两个决策函数遍历含 hold / 优先门控的完整笛卡尔积，检查 INV-A1..A9、
 *    INV-S1-5、INV-S7-1..3 与决策表规则。
 *
 * <h2>怎么跑</h2>
 *
 * ```bash
 * node tests/announce-fsm-verify.ts
 * ```
 *
 * 退出码 0 = 全部通过；1 = 有反例（打印事件序列 / 决策输入与返回值）。
 */
import {
  AnnounceFsm,
  canTransitionAnnouncePhase,
  decideAnnounceFinish,
  decideAnnounceFlush,
  type AnnounceFlushDecision,
  type AnnouncePhase,
  type WearGateState,
} from '../src/app/announce-scheduler.ts';

const PHASES: readonly AnnouncePhase[] = [
  'empty',
  'queued',
  'opening_mic',
  'speaking',
  'deferred',
];

const MAX_DEPTH = 6;

const EVENTS = [
  'enter:empty',
  'enter:queued',
  'enter:opening_mic',
  'enter:speaking',
  'enter:deferred',
  'beginClear',
  'beginDrain',
  'dispose',
] as const;

type EventKind = (typeof EVENTS)[number];

interface Config {
  readonly phase: AnnouncePhase;
  readonly disposed: boolean;
  readonly generation: number;
  readonly clearGeneration: number;
}

interface ReplayResult {
  readonly fsm: AnnounceFsm;
  readonly config: Config;
  /** 序列最后一个事件是 enter 时，它的返回值。 */
  readonly lastEnterAccepted: boolean;
}

interface Transition {
  readonly from: Config;
  readonly to: Config;
  readonly event: EventKind;
  readonly accepted: boolean;
  /** 走到 `to` 的完整事件序列。 */
  readonly path: readonly EventKind[];
}

function isBusyPhase(phase: AnnouncePhase): boolean {
  return phase === 'opening_mic' || phase === 'speaking';
}

function snapshot(fsm: AnnounceFsm): Config {
  return {
    phase: fsm.phase,
    disposed: fsm.disposed,
    generation: fsm.generation,
    clearGeneration: fsm.clearGeneration,
  };
}

/** 代次只保留 0 / 1 / ≥2 三档，否则 DFS 的空间无界。 */
function bucket(n: number): string {
  if (n <= 0) return '0';
  if (n === 1) return '1';
  return '2+';
}

/** 抽象签名：同一签名下的未来行为（就本状态机而言）等价。 */
function signature(c: Config): string {
  return [
    c.phase,
    c.disposed ? 'disposed' : 'active',
    bucket(c.generation),
    bucket(c.clearGeneration),
  ].join('|');
}

function enterTarget(event: EventKind): AnnouncePhase | null {
  switch (event) {
    case 'enter:empty':
      return 'empty';
    case 'enter:queued':
      return 'queued';
    case 'enter:opening_mic':
      return 'opening_mic';
    case 'enter:speaking':
      return 'speaking';
    case 'enter:deferred':
      return 'deferred';
    default:
      return null;
  }
}

/**
 * 用全新实例重放事件序列。
 *
 * 黑盒：只调用公开方法与访问器，不读私有字段、不做反射。
 */
function replay(events: readonly EventKind[]): ReplayResult {
  const fsm = new AnnounceFsm();
  let lastEnterAccepted = false;

  for (const event of events) {
    const target = enterTarget(event);
    if (target !== null) {
      lastEnterAccepted = fsm.enter(target);
      continue;
    }
    lastEnterAccepted = false;
    switch (event) {
      case 'beginClear':
        fsm.beginClear();
        break;
      case 'beginDrain':
        fsm.beginDrain();
        break;
      case 'dispose':
        fsm.dispose();
        break;
      default:
        break;
    }
  }

  return { fsm, config: snapshot(fsm), lastEnterAccepted };
}

function formatSequence(events: readonly EventKind[]): string {
  return events.length === 0 ? '(初始状态，空序列)' : events.join(' → ');
}

// ------------------------------------------------------------------ 检查记账

interface CheckStat {
  pass: number;
  fail: number;
}

const checksByInvariant = new Map<string, CheckStat>();
const failures: string[] = [];

function check(invariant: string, condition: boolean, message: string, context: string): void {
  let stat = checksByInvariant.get(invariant);
  if (stat === undefined) {
    stat = { pass: 0, fail: 0 };
    checksByInvariant.set(invariant, stat);
  }
  if (condition) {
    stat.pass += 1;
    return;
  }
  stat.fail += 1;
  failures.push(
    `[${invariant}] ${message}\n      反例: ${context.length === 0 ? '(无)' : context}`,
  );
}

function retryAtLeastOne(decision: AnnounceFlushDecision): boolean {
  const retryMs = decision.retryMs;
  return retryMs !== undefined && retryMs >= 1;
}

// ------------------------------------------------------------------ 黑盒 DFS

const visited = new Map<string, readonly EventKind[]>();
const queue: EventKind[][] = [[]];
const transitions: Transition[] = [];

const initial = replay([]);
visited.set(signature(initial.config), []);

while (queue.length > 0) {
  const path = queue.shift();
  if (path === undefined) break;
  if (path.length >= MAX_DEPTH) continue;

  const base = replay(path);
  for (const event of EVENTS) {
    const nextPath = [...path, event];
    const next = replay(nextPath);

    transitions.push({
      from: base.config,
      to: next.config,
      event,
      accepted: next.lastEnterAccepted,
      path: nextPath,
    });

    const sig = signature(next.config);
    if (!visited.has(sig)) {
      visited.set(sig, nextPath);
      queue.push(nextPath);
    }
  }
}

// ------------------------------------------------------------------ 配置级不变量

for (const path of visited.values()) {
  const { config } = replay(path);
  const context = formatSequence(path);

  // INV-A8：清空代次永远不能超过总代次。
  check(
    'INV-A8',
    config.clearGeneration <= config.generation,
    `clearGeneration=${config.clearGeneration} 大于 generation=${config.generation}`,
    context,
  );
}

// 5 个相位必须都能在「未 dispose」的配置中到达。
const reachableActivePhases = new Set<AnnouncePhase>();
for (const path of visited.values()) {
  const { config } = replay(path);
  if (!config.disposed) reachableActivePhases.add(config.phase);
}
for (const phase of PHASES) {
  check(
    'REACH',
    reachableActivePhases.has(phase),
    `非 disposed 下相位 '${phase}' 不可达`,
    '',
  );
}

// ------------------------------------------------------------------ 独立迁移表契约

/**
 * 独立于被测实现的预期相位迁移表（避免用 `canTransitionAnnouncePhase` 自证）：
 * - `empty` 不许直接跳进 `opening_mic` / `speaking`（空队列不能开麦或出声）；
 * - 任何相位不许自环。
 */
const EXPECTED_TRANSITIONS: Readonly<Record<AnnouncePhase, readonly AnnouncePhase[]>> = {
  empty: ['queued', 'deferred'],
  queued: ['empty', 'opening_mic', 'speaking', 'deferred'],
  deferred: ['empty', 'queued', 'opening_mic', 'speaking'],
  opening_mic: ['empty', 'queued', 'speaking', 'deferred'],
  speaking: ['empty', 'queued', 'opening_mic', 'deferred'],
};

for (const from of PHASES) {
  for (const to of PHASES) {
    const expected = EXPECTED_TRANSITIONS[from].includes(to);
    const actual = canTransitionAnnouncePhase(from, to);
    check(
      'INV-A8',
      actual === expected,
      `canTransitionAnnouncePhase('${from}', '${to}')=${actual}，期望 ${expected}`,
      `transition(${from} → ${to})`,
    );
  }
}

// ------------------------------------------------------------------ 转移级不变量

for (const t of transitions) {
  const context = formatSequence(t.path);

  // INV-A8：任何一步，两个代次都单调不减；且始终有 clear ≤ total。
  check(
    'INV-A8',
    t.to.generation >= t.from.generation,
    `generation 回退：${t.from.generation} → ${t.to.generation}`,
    context,
  );
  check(
    'INV-A8',
    t.to.clearGeneration >= t.from.clearGeneration,
    `clearGeneration 回退：${t.from.clearGeneration} → ${t.to.clearGeneration}`,
    context,
  );
  check(
    'INV-A8',
    t.to.clearGeneration <= t.to.generation,
    `clearGeneration=${t.to.clearGeneration} 大于 generation=${t.to.generation}`,
    context,
  );

  const target = enterTarget(t.event);
  if (target !== null) {
    // INV-A8：enter 的接受性由独立迁移表与「销毁后只准收敛至 empty」共同决定。
    const allowed = EXPECTED_TRANSITIONS[t.from.phase].includes(target)
      && !(t.from.disposed && target !== 'empty');

    check(
      'INV-A8',
      t.accepted === allowed,
      `enter('${target}') 从 phase='${t.from.phase}'、disposed=${t.from.disposed} `
        + `返回 ${t.accepted}，期望 ${allowed}`,
      context,
    );

    if (allowed) {
      check(
        'INV-A8',
        t.to.phase === target,
        `enter('${target}') 被接受，但落点 phase='${t.to.phase}'`,
        context,
      );
    } else {
      check(
        'INV-A8',
        t.to.phase === t.from.phase,
        `enter('${target}') 被拒绝，但 phase 从 '${t.from.phase}' 变成了 '${t.to.phase}'`,
        context,
      );
    }
    continue;
  }

  switch (t.event) {
    case 'beginClear':
      // INV-A6：未销毁时清空同时推进两个代次；已销毁后吸收（无操作，防断连后误结算 dropped）。
      if (t.from.disposed) {
        check(
          'INV-A6',
          t.to.generation === t.from.generation
            && t.to.clearGeneration === t.from.clearGeneration,
          `disposed 后 beginClear 仍改动了代次`
            + `（gen: ${t.from.generation}→${t.to.generation}, `
            + `clear: ${t.from.clearGeneration}→${t.to.clearGeneration}）`,
          context,
        );
      } else {
        check(
          'INV-A6',
          t.to.generation === t.from.generation + 1,
          `beginClear 未恰增 1 次 generation（${t.from.generation} → ${t.to.generation}）`,
          context,
        );
        check(
          'INV-A6',
          t.to.clearGeneration === t.from.clearGeneration + 1,
          `beginClear 未恰增 1 次 clearGeneration`
            + `（${t.from.clearGeneration} → ${t.to.clearGeneration}）`,
          context,
        );
      }
      break;

    case 'beginDrain':
      // INV-A6：排空只作废在途尝试，绝不是用户主动清空；已销毁后吸收。
      if (t.from.disposed) {
        check(
          'INV-A6',
          t.to.generation === t.from.generation
            && t.to.clearGeneration === t.from.clearGeneration,
          `disposed 后 beginDrain 仍改动了代次`,
          context,
        );
      } else {
        check(
          'INV-A6',
          t.to.generation === t.from.generation + 1,
          `beginDrain 未恰增 1 次 generation（${t.from.generation} → ${t.to.generation}）`,
          context,
        );
        check(
          'INV-A6',
          t.to.clearGeneration === t.from.clearGeneration,
          `beginDrain 递增了 clearGeneration`
            + `（${t.from.clearGeneration} → ${t.to.clearGeneration}）`,
          context,
        );
      }
      break;

    case 'dispose':
      // INV-A6：首次销毁推进总代次、绝不冒充 beginClear；重复销毁幂等无副作用。
      if (t.from.disposed) {
        check(
          'INV-A6',
          t.to.generation === t.from.generation
            && t.to.clearGeneration === t.from.clearGeneration,
          `重复 dispose 非幂等（gen: ${t.from.generation}→${t.to.generation}, `
            + `clear: ${t.from.clearGeneration}→${t.to.clearGeneration}）`,
          context,
        );
      } else {
        check(
          'INV-A6',
          t.to.generation === t.from.generation + 1,
          `首次 dispose 未恰增 1 次 generation（${t.from.generation} → ${t.to.generation}）`,
          context,
        );
        check(
          'INV-A6',
          t.to.clearGeneration === t.from.clearGeneration,
          `dispose 递增了 clearGeneration`
            + `（${t.from.clearGeneration} → ${t.to.clearGeneration}）`,
          context,
        );
      }
      check('INV-A6', t.to.disposed, 'dispose 后 disposed 仍为 false', context);
      break;

    default:
      break;
  }
}

// 显式把「disposed 后只能收敛至 empty，且 (disposed=true, phase='empty') 是真吸收态」钉死。
for (const path of visited.values()) {
  const { config } = replay(path);
  if (!config.disposed) continue;
  for (const target of ['queued', 'deferred', 'opening_mic', 'speaking'] as const) {
    const attempt = replay(path);
    const accepted = attempt.fsm.enter(target);
    check(
      'INV-A8',
      accepted === false,
      `disposed=true、phase='${config.phase}' 时仍能 enter('${target}')`,
      formatSequence([...path, `enter:${target}`]),
    );
  }
  if (config.phase === 'empty') {
    for (const event of EVENTS) {
      const after = replay([...path, event]).config;
      check(
        'INV-A8',
        after.phase === 'empty'
          && after.disposed === true
          && after.generation === config.generation
          && after.clearGeneration === config.clearGeneration,
        `吸收态 (disposed, empty) 在 ${event} 后发生漂移：${JSON.stringify(after)}`,
        formatSequence([...path, event]),
      );
    }
  }
}

// ------------------------------------------------------------------ 结算谓词

const COMBOS: readonly boolean[] = [false, true];

for (const path of visited.values()) {
  const { fsm, config } = replay(path);
  const sequence = formatSequence(path);

  // INV-A6：没有经历过 beginClear（attemptClearGen 就是当前 clearGeneration）时，
  // 无论尝试代次多旧、三个结果标志如何组合，都不能结算成 dropped。
  const attemptGenerations = config.generation > 0
    ? [config.generation, config.generation - 1]
    : [config.generation];
  for (const attemptGen of attemptGenerations) {
    for (const failed of COMBOS) {
      for (const deferred of COMBOS) {
        for (const spoke of COMBOS) {
          const actual = fsm.shouldSettleActiveDropped(
            attemptGen,
            config.clearGeneration,
            failed,
            deferred,
            spoke,
          );
          check(
            'INV-A6',
            actual === false,
            `未经 beginClear 仍结算 dropped（attemptGen=${attemptGen}, `
              + `attemptClearGen=${config.clearGeneration}, failed=${failed}, `
              + `deferred=${deferred}, spoke=${spoke}）`,
            sequence,
          );
        }
      }
    }
  }

  // INV-A7：经历过 beginClear 且尝试代次已落后时，穷举 8 组标志。
  // 期望只有「没失败 且（被推迟 或 从未出声）」才结算 dropped。
  if (config.clearGeneration === 0 || config.generation === 0) continue;
  const staleAttemptGen = config.generation - 1;
  const staleAttemptClearGen = config.clearGeneration - 1;
  for (const failed of COMBOS) {
    for (const deferred of COMBOS) {
      for (const spoke of COMBOS) {
        const expected = !failed && (deferred || !spoke);
        const actual = fsm.shouldSettleActiveDropped(
          staleAttemptGen,
          staleAttemptClearGen,
          failed,
          deferred,
          spoke,
        );
        check(
          'INV-A7',
          actual === expected,
          `结算判断错误（attemptGen=${staleAttemptGen}≠generation=${config.generation}, `
            + `attemptClearGen=${staleAttemptClearGen}, failed=${failed}, `
            + `deferred=${deferred}, spoke=${spoke}）：期望 ${expected}，实际 ${actual}`,
          sequence,
        );
      }
    }
  }
}

// ------------------------------------------------------------------ flush 决策表

const WEAR_GATES: readonly WearGateState[] = ['allow', 'not_wearing', 'grace'];
const GRACE_REMAINING_MS: readonly number[] = [0, 250, 500];
const QUIET_REMAINING_MS: readonly number[] = [0, 400];
const BACKOFF_REMAINING_MS: readonly number[] = [0, 500];
const PRIORITY_REMAINING_MS: readonly number[] = [0, 5_000];
const HEAD_MATCHES_PRIORITY: readonly boolean[] = [false, true];
const DISPOSED_AND_HOLD = COMBOS.flatMap((disposed) => COMBOS.map((hold) => [disposed, hold] as const));

let flushCombos = 0;
const heldFlushPhases = new Set<AnnouncePhase>();

for (const [disposed, hold] of DISPOSED_AND_HOLD) {
  for (const phase of PHASES) {
    for (const queueLength of [0, 1] as const) {
      for (const wearGate of WEAR_GATES) {
        for (const graceRemainingMs of GRACE_REMAINING_MS) {
          for (const foregroundListening of COMBOS) {
            for (const floorAvailable of COMBOS) {
              for (const quietRemainingMs of QUIET_REMAINING_MS) {
                for (const backoffRemainingMs of BACKOFF_REMAINING_MS) {
                  for (const priorityRemainingMs of PRIORITY_REMAINING_MS) {
                    for (const headMatchesPriority of HEAD_MATCHES_PRIORITY) {
                  flushCombos += 1;

                  const input = {
                    disposed,
                    hold,
                    phase,
                    queueLength,
                    wearGate,
                    graceRemainingMs,
                    foregroundListening,
                    floorAvailable,
                    quietRemainingMs,
                    backoffRemainingMs,
                    priorityRemainingMs,
                    headMatchesPriority,
                  };
                  const decision = decideAnnounceFlush(input);
                  const context = `flush(${JSON.stringify(input)}) → ${JSON.stringify(decision)}`;
                  const busy = isBusyPhase(phase);
                  const queueHasItem = queueLength > 0;
                  const gateOpen = !disposed
                    && !busy
                    && queueHasItem
                    && wearGate === 'allow'
                    && foregroundListening
                    && floorAvailable;

                // INV-A1：销毁后一律 noop，且不得再带重试时间。
                if (disposed) {
                  check(
                    'INV-A1',
                    decision.action === 'noop',
                    `disposed=true 时返回 '${decision.action}'，应为 'noop'`,
                    context,
                  );
                  check(
                    'INV-A1',
                    decision.retryMs === undefined,
                    `disposed=true 时仍返回 retryMs=${String(decision.retryMs)}`,
                    context,
                  );
                }

                // INV-A5：单协程互斥。
                if (busy) {
                  check(
                    'INV-A5',
                    decision.action === 'noop',
                    `phase='${phase}' 正忙，返回 '${decision.action}'，应为 'noop'`,
                    context,
                  );
                }

                // 队列空：即使佩戴/前台状态不理想，也应先落回 empty。
                if (!disposed && !busy && !queueHasItem) {
                  check(
                    'FLUSH-EMPTY',
                    decision.action === 'empty',
                    `队列为空，返回 '${decision.action}'，应为 'empty'`,
                    context,
                  );
                  check(
                    'FLUSH-EMPTY',
                    decision.nextPhase === 'empty',
                    `队列为空，nextPhase='${decision.nextPhase}'，应为 'empty'`,
                    context,
                  );
                }

                // INV-S7-1：优先门控是最后一道闸门，绝不覆盖更高优先级的
                // disposed / busy / empty / hold / 佩戴 / 前台 / 话筒 / 安静窗 / 退避。
                if (
                  disposed
                  || busy
                  || !queueHasItem
                  || hold
                  || wearGate !== 'allow'
                  || !foregroundListening
                  || !floorAvailable
                  || quietRemainingMs > 0
                  || backoffRemainingMs > 0
                ) {
                  check(
                    'INV-S7-1',
                    decision.action !== 'defer_priority',
                    `高优先级闸门未通过时仍返回 'defer_priority'（优先级 ${String(priorityRemainingMs)}，`
                      + `队首命中 ${String(headMatchesPriority)}）`,
                    context,
                  );
                }

                if (hold) {
                  check('INV-S1-5', decision.retryMs === undefined, 'hold 时仍排 flush 重试', context);
                  if (disposed || busy) {
                    check('INV-S1-5', decision.nextPhase === phase, 'hold 时 noop 改动了相位', context);
                  } else {
                    if (queueHasItem) {
                      check(
                        'INV-S1-5',
                        decision.action === 'defer_hold' && decision.nextPhase === 'deferred'
                          && decision.cancelRetry === true,
                        'hold 时仍有待播条目，应暂缓并撤掉重试',
                        context,
                      );
                    }
                    check('INV-S1-5', !isBusyPhase(decision.nextPhase), 'hold 时进入忙相位', context);
                    check(
                      'INV-S1-5',
                      decision.nextPhase === phase || EXPECTED_TRANSITIONS[phase].includes(decision.nextPhase),
                      `hold 时非法迁移 ${phase} → ${decision.nextPhase}`,
                      context,
                    );
                    heldFlushPhases.add(decision.nextPhase);
                  }
                  continue;
                }

                // INV-A2：明确未佩戴：暂缓、撤重试、绝不开麦，也绝不空转。
                if (!disposed && !busy && queueHasItem && wearGate === 'not_wearing') {
                  check(
                    'INV-A2',
                    decision.action === 'defer_not_wearing',
                    `未佩戴时返回 '${decision.action}'，应为 'defer_not_wearing'`,
                    context,
                  );
                  check(
                    'INV-A2',
                    decision.nextPhase === 'deferred',
                    `未佩戴时 nextPhase='${decision.nextPhase}'，应为 'deferred'`,
                    context,
                  );
                  check(
                    'INV-A2',
                    decision.cancelRetry === true,
                    `未佩戴时 cancelRetry=${String(decision.cancelRetry)}，应为 true`,
                    context,
                  );
                  check(
                    'INV-A2',
                    decision.retryMs === undefined,
                    `未佩戴时仍返回 retryMs=${String(decision.retryMs)}，不应空转`,
                    context,
                  );
                }

                // INV-A3：首帧佩戴未知的静候窗：暂缓并至少等 1 ms。
                if (!disposed && !busy && queueHasItem && wearGate === 'grace') {
                  check(
                    'INV-A3',
                    decision.action === 'defer_grace',
                    `静候窗内返回 '${decision.action}'，应为 'defer_grace'`,
                    context,
                  );
                  check(
                    'INV-A3',
                    decision.nextPhase === 'deferred',
                    `静候窗内 nextPhase='${decision.nextPhase}'，应为 'deferred'`,
                    context,
                  );
                  check(
                    'INV-A3',
                    retryAtLeastOne(decision),
                    `静候窗内 retryMs=${String(decision.retryMs)}，应 ≥ 1`,
                    context,
                  );
                }

                // INV-A4：前台不是 listening 时绝不 start。
                if (
                  !disposed
                  && !busy
                  && queueHasItem
                  && wearGate === 'allow'
                  && !foregroundListening
                ) {
                  check(
                    'INV-A4',
                    decision.action === 'wait_foreground',
                    `前台未 listening 时返回 '${decision.action}'，应为 'wait_foreground'`,
                    context,
                  );
                }

                // INV-A4-FLOOR：前台在听，但话筒被宠物 / 用户 / 应答占着 ——
                // 只能等放麦，相位落到 deferred，且不占用重试时间。
                if (
                  !disposed
                  && !busy
                  && queueHasItem
                  && wearGate === 'allow'
                  && foregroundListening
                  && !floorAvailable
                ) {
                  check(
                    'INV-A4-FLOOR',
                    decision.action === 'wait_foreground',
                    `话筒不可用时返回 '${decision.action}'，应为 'wait_foreground'`,
                    context,
                  );
                  check(
                    'INV-A4-FLOOR',
                    decision.nextPhase === 'deferred',
                    `话筒不可用时 nextPhase='${decision.nextPhase}'，应为 'deferred'`,
                    context,
                  );
                  check(
                    'INV-A4-FLOOR',
                    decision.retryMs === undefined,
                    `话筒不可用时仍返回 retryMs=${String(decision.retryMs)}，不应空转`,
                    context,
                  );
                }

                // 静默窗未满：等，且重试时间必须为正数。
                if (gateOpen && quietRemainingMs > 0) {
                  check(
                    'FLUSH-QUIET',
                    decision.action === 'wait_quiet',
                    `静默未满时返回 '${decision.action}'，应为 'wait_quiet'`,
                    context,
                  );
                  check(
                    'FLUSH-QUIET',
                    retryAtLeastOne(decision),
                    `静默未满时 retryMs=${String(decision.retryMs)}，应 ≥ 1`,
                    context,
                  );
                }

                // 失败退避未满（且静默已满）：暂缓并带正数重试时间。
                if (gateOpen && quietRemainingMs === 0 && backoffRemainingMs > 0) {
                  check(
                    'FLUSH-BACKOFF',
                    decision.action === 'wait_backoff',
                    `退避未满时返回 '${decision.action}'，应为 'wait_backoff'`,
                    context,
                  );
                  check(
                    'FLUSH-BACKOFF',
                    decision.nextPhase === 'deferred',
                    `退避未满时 nextPhase='${decision.nextPhase}'，应为 'deferred'`,
                    context,
                  );
                  check(
                    'FLUSH-BACKOFF',
                    retryAtLeastOne(decision),
                    `退避未满时 retryMs=${String(decision.retryMs)}，应 ≥ 1`,
                    context,
                  );
                }

                // INV-S7-2 / INV-S7-3：优先门控只在其余闸门全通过后生效；门控生效时
                // 必须 `defer_priority` + `deferred` + 正数重试，TTL 到期或队首命中
                // 目标时必须放行 `start`（零饿死）。这里已排除 hold（上面 continue）。
                if (gateOpen && quietRemainingMs === 0 && backoffRemainingMs === 0) {
                  if (priorityRemainingMs > 0 && !headMatchesPriority) {
                    check(
                      'INV-S7-2',
                      decision.action === 'defer_priority',
                      `优先门控生效时返回 '${decision.action}'，应为 'defer_priority'`,
                      context,
                    );
                    check(
                      'INV-S7-2',
                      decision.nextPhase === 'deferred',
                      `优先门控生效时 nextPhase='${decision.nextPhase}'，应为 'deferred'`,
                      context,
                    );
                    check(
                      'INV-S7-2',
                      retryAtLeastOne(decision) && decision.retryMs === Math.max(1, priorityRemainingMs),
                      `优先门控生效时 retryMs=${String(decision.retryMs)}，应为 ${Math.max(1, priorityRemainingMs)}`,
                      context,
                    );
                  } else {
                    check(
                      'INV-S7-3',
                      decision.action === 'start',
                      `优先门控放行时返回 '${decision.action}'，应为 'start'（无饿死）`,
                      context,
                    );
                  }
                }

                // 所有闸门都通过：可以开播。优先门控生效时由 INV-S7-2 断言 defer_priority。
                if (
                  gateOpen
                  && quietRemainingMs === 0
                  && backoffRemainingMs === 0
                  && (priorityRemainingMs === 0 || headMatchesPriority)
                ) {
                  check(
                    'FLUSH-START',
                    decision.action === 'start',
                    `所有闸门通过时返回 '${decision.action}'，应为 'start'`,
                    context,
                  );
                }

                // INV-A9：未播完的后台汇报只允许被**推迟**，绝不允许静默落 empty。
                // 前台被 bargeIn / 非取消 userSpeech 占用（不在 listening 或话筒不可用），
                // 或用户还没安静够时，flush 必须给出 wait_foreground / wait_quiet。
                if (
                  !disposed
                  && !busy
                  && queueHasItem
                  && wearGate === 'allow'
                  && (!foregroundListening || !floorAvailable || quietRemainingMs > 0)
                ) {
                  check(
                    'INV-A9',
                    decision.action !== 'empty',
                    `有待播汇报且前台被占 / 安静窗未满，flush 却返回 '${decision.action}'（静默丢弃）`,
                    context,
                  );
                  check(
                    'INV-A9',
                    decision.action === 'wait_foreground' || decision.action === 'wait_quiet',
                    `有待播汇报且前台被占 / 安静窗未满，flush 返回 '${decision.action}'`
                      + '（应为 wait_foreground / wait_quiet）',
                    context,
                  );
                  if (phase === 'deferred') {
                    // 已经让过路的播报只能继续 deferred：这是 bargeIn / userSpeech
                    // 抢占后 `decideAnnounceFinish(yielded: true)` 留下的相位。
                    check(
                      'INV-A9',
                      decision.nextPhase === 'deferred',
                      `已 deferred 时 flush 把 nextPhase 改成 '${decision.nextPhase}'，应为 'deferred'`,
                      context,
                    );
                  }
                  if (!foregroundListening) {
                    // 生产在 queued / deferred 之间保留等待相位：queued 只是"还没拿到
                    // 话筒"，轮到前台结束时会有一次 flush；deferred 则是已经让过路。
                    check(
                      'INV-A9',
                      decision.nextPhase === 'deferred' || decision.nextPhase === 'queued',
                      `前台未 listening 时 nextPhase='${decision.nextPhase}'，应为 deferred / queued`,
                      context,
                    );
                  } else if (!floorAvailable) {
                    // 话筒被别人拿着：只能等放麦，相位必须是 deferred。
                    check(
                      'INV-A9',
                      decision.nextPhase === 'deferred',
                      `话筒不可用时 nextPhase='${decision.nextPhase}'，应为 'deferred'`,
                      context,
                    );
                  } else {
                    // 安静窗未满：已经 deferred 的继续保持；queued 保留等待相位，
                    // wait_quiet 会带正数 retryMs（见下一项），所以不会丢。
                    check(
                      'INV-A9',
                      decision.nextPhase === 'deferred' || decision.nextPhase === 'queued',
                      `安静窗未满时 nextPhase='${decision.nextPhase}'，应为 deferred / queued`,
                      context,
                    );
                    check(
                      'INV-A9',
                      decision.action !== 'wait_quiet' || retryAtLeastOne(decision),
                      `安静窗未满时 retryMs=${String(decision.retryMs)}，应 ≥ 1`,
                      context,
                    );
                  }
                }
              }
              }
              }
            }
            }
          }
        }
      }
    }
  }
}

for (const phase of ['empty', 'deferred'] as const) {
  check('INV-S1-5', heldFlushPhases.has(phase), `hold 下相位 '${phase}' 不可达`, 'flush');
}

// ------------------------------------------------------------------ finish 决策表

let finishCombos = 0;

for (const [disposed, hold] of DISPOSED_AND_HOLD) {
  for (const pending of COMBOS) {
    for (const notWearing of COMBOS) {
      for (const yielded of COMBOS) {
        for (const foregroundBusy of COMBOS) {
          finishCombos += 1;

          const input = { disposed, pending, notWearing, yielded, foregroundBusy, hold };
          const decision = decideAnnounceFinish(input);
          const context = `finish(${JSON.stringify(input)}) → ${JSON.stringify(decision)}`;

          // INV-A1：销毁后绝不排重试。
          if (disposed) {
            check(
              'INV-A1',
              decision.scheduleRetry === false,
              'disposed=true 时仍 scheduleRetry=true',
              context,
            );
          }

          // INV-A2：摘下时不排 800 ms 空转；若还有货，应停在 deferred 并撤重试。
          if (notWearing) {
            check(
              'INV-A2',
              decision.scheduleRetry === false,
              'notWearing=true 时仍 scheduleRetry=true',
              context,
            );
            if (pending) {
              check(
                'INV-A2',
                decision.nextPhase === 'deferred',
                `notWearing=true、pending=true 时 nextPhase='${decision.nextPhase}'，`
                  + `应为 'deferred'`,
                context,
              );
              check(
                'INV-A2',
                decision.cancelRetry === true,
                `notWearing=true、pending=true 时 cancelRetry=`
                  + `${String(decision.cancelRetry)}，应为 true`,
                context,
              );
            }
          }

          // 队列已空：收回 empty，不排重试。
          if (!pending) {
            check(
              'FINISH-EMPTY',
              decision.nextPhase === 'empty',
              `pending=false 时 nextPhase='${decision.nextPhase}'，应为 'empty'`,
              context,
            );
            check(
              'FINISH-EMPTY',
              decision.scheduleRetry === false,
              'pending=false 时仍 scheduleRetry=true',
              context,
            );
          }

          if (hold) {
            check('INV-S1-5', !decision.scheduleRetry, 'hold 时仍排 finish 重试', context);
            if (pending) {
              check(
                'INV-S1-5',
                decision.nextPhase === 'deferred' && decision.cancelRetry === true,
                'hold 时结束在途尝试，仍有待播条目，应暂缓并撤掉重试',
                context,
              );
            }
            for (const phase of ['opening_mic', 'speaking'] as const) {
              check(
                'INV-S1-5',
                !isBusyPhase(decision.nextPhase) && EXPECTED_TRANSITIONS[phase].includes(decision.nextPhase),
                `hold 时非法迁移 ${phase} → ${decision.nextPhase}`,
                context,
              );
            }
            continue;
          }

          // 未销毁、还有货、且不是因为未佩戴而暂缓：必须排下一次检查。
          if (!disposed && pending && !notWearing) {
            check(
              'FINISH-RETRY',
              decision.scheduleRetry === true,
              '仍有待播条目且未摘下，却 scheduleRetry=false',
              context,
            );
          }

          // INV-A9：pending 且被推迟（yielded）或前台正忙时，只允许 deferred +
          // scheduleRetry —— 没播完的汇报只推迟，绝不落 empty 静默丢弃。
          if (!disposed && pending && !notWearing && (yielded || foregroundBusy)) {
            check(
              'INV-A9',
              decision.scheduleRetry === true,
              `pending 且 ${yielded ? 'yielded' : 'foregroundBusy'} 时 scheduleRetry=false`,
              context,
            );
            check(
              'INV-A9',
              decision.nextPhase !== 'empty',
              `pending 且 ${yielded ? 'yielded' : 'foregroundBusy'} 时 nextPhase 落 empty`,
              context,
            );
            check(
              'INV-A9',
              decision.nextPhase === 'deferred',
              `pending 且 ${yielded ? 'yielded' : 'foregroundBusy'} 时 nextPhase=`
                + `'${decision.nextPhase}'，应为 'deferred'`,
              context,
            );
          }
        }
      }
    }
  }
}

// ------------------------------------------------------------------ 输出与退出码

let passChecks = 0;
for (const stat of checksByInvariant.values()) passChecks += stat.pass;

const invariantRows = [...checksByInvariant.entries()]
  .sort(([a], [b]) => a.localeCompare(b));
const failedInvariantRows = invariantRows.filter(([, stat]) => stat.fail > 0);
const passedInvariantRows = invariantRows.filter(([, stat]) => stat.fail === 0 && stat.pass > 0);

console.log('=== AnnounceFsm / 播报决策表 穷尽验证 ===');
console.log(`可达配置（签名去重）      ${visited.size}`);
console.log(`转移（含被拒绝的 enter）  ${transitions.length}`);
console.log(`flush 决策表组合          ${flushCombos}`);
console.log(`finish 决策表组合         ${finishCombos}`);
console.log(`检查项                    通过 ${passChecks} / 失败 ${failures.length}`);
console.log(`不变量                    通过 ${passedInvariantRows.length}`
  + ` / 失败 ${failedInvariantRows.length}`);
console.log('');

for (const [id, stat] of invariantRows) {
  const status = stat.fail > 0 ? '✗' : stat.pass > 0 ? '✓' : '·';
  console.log(
    `  ${status} ${id.padEnd(14)} 通过 ${String(stat.pass).padStart(4)} / 失败 ${stat.fail}`,
  );
}
console.log('');

if (failures.length === 0) {
  console.log(
    `✓ 全部通过：${visited.size} 个配置 / ${transitions.length} 条转移 / `
      + `${flushCombos + finishCombos} 组决策输入`,
  );
  console.log('  INV-A1..A9、INV-S1-5、INV-S7-1..3、相位可达性与全部决策表分支均成立');
  process.exit(0);
}

console.log(`✗ ${failures.length} 项检查失败，涉及 ${failedInvariantRows.length} 条不变量`);
console.log('');
console.log('反例（最多打印前 40 条）：');
for (const failure of failures.slice(0, 40)) {
  console.log(`  - ${failure}`);
}
if (failures.length > 40) {
  console.log(`  … 还有 ${failures.length - 40} 条未打印`);
}
process.exit(1);
