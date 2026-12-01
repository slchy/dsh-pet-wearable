/**
 * 待补播队列：后台任务完成时**没有连接**，就把那句话存下来，等下次连上再播。
 *
 * <h2>为什么需要它</h2>
 *
 * dsh 的后台作业结算后会自己开一轮汇报（见 `spontaneous.ts`）。但如果用户已经把手机
 * 放下、连接断了，那一轮就没有出口 —— 以前是直接丢弃。任务本身还在 dsh 会话里
 * （下次追问能得到），但"主动告诉用户一声"这件事就丢了。
 *
 * <h2>语义</h2>
 *
 * - **读不是取走**：`claim()` 只返回带稳定 `id` 的条目，不删文件。连接层把条目
 *   成功交给播报队列之后才 `commit(ids)`，只删这些 id。读到一半进程退出、入队抛错、
 *   或者 `commit` 没写成功，条目都还在，下次连上可以重新交接。
 * - **失败不覆盖**：`push` / `commit` 都先写同目录临时文件，再 `rename` 原子替换主文件。
 *   任何一步失败都返回 0（或保持原队列），主文件逐字节不变。**读失败不是空队列**：
 *   主文件存在但读不出来（非 ENOENT）时，`push` 直接返回 0、`commit` 不动文件。
 * - **至少一次**：`commit` 成功但播报中途崩溃会重复播一次 —— 对语音提示来说可以接受
 *   （重复一句比丢一句好）。
 * - **有上限**：legacy 条目只保留最近 `maxItems` 条，防止长时间离线堆成山；
 *   带 `deliveryId` 的 durable 条目由账本结算，不受上限淘汰。
 * - **同步写**：连接断开时进程可能马上退出，异步写会丢。
 */
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';

export interface AnnounceStoreOptions {
  /** 队列文件路径；空串 = 不持久化（回到"丢了就丢了"） */
  readonly file: string;
  /** 上限条数 */
  readonly maxItems?: number;
  readonly log?: (line: string) => void;
}

/**
 * 默认上限条数。
 *
 * 导出而不是各写一份：`main.ts` 读环境变量时要用同一个默认值，
 * 否则「不配环境变量」和「显式配 20」会走到两个不同的数字上。
 */
export const DEFAULT_ANNOUNCE_MAX = 20;

/** 可选的播报语义附加字段（逐字朗读、确认追问、原问题上下文）。 */
export interface AnnounceExtra {
  readonly verbatim?: boolean;
  readonly needsConfirm?: string;
  readonly query?: string;
  readonly attemptId?: string;
  readonly deliveryId?: string;
}

/** 一条待补播。`id` 供交接成功后精确 `commit`，跨重启稳定。 */
export interface AnnounceEntry {
  readonly id: string;
  readonly t: number;
  readonly text: string;
  /** 情绪 key。旧文件没有这个字段，读出来按「没有」处理 */
  readonly emotion?: string;
  /** 后台任务标识；同一 taskId 重放不会变成两条 */
  readonly taskId?: string;
  readonly attemptId?: string;
  readonly deliveryId?: string;
  /** 是否必须逐字朗读（非 Live 路径绕过 speakAnnounce、Live 路径打标） */
  readonly verbatim?: boolean;
  /** 播报完成后需追问用户确认的话术 */
  readonly needsConfirm?: string;
  /** 触发该后台任务的原始提问，供 Live 提示词与结算关联 */
  readonly query?: string;
}

/** `drain()` 的旧返回形状：它保留"取走"语义，只给旧调用方/测试用。 */
export interface DrainedAnnounce {
  readonly text: string;
  readonly emotion?: string;
}

interface Entry extends AnnounceEntry {}

/** 进程内序号只用来避免同一毫秒内生成相同 id；落盘后以文件里的 id 为准。 */
let nextEntrySeq = 0;

/** 旧行没有 id 时用它派生；同一份文件、同一位置、同一内容跨重启得到同一个值。 */
function stableHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

function derivedId(index: number, entry: Omit<Entry, 'id'>): string {
  return `legacy-${index.toString(36)}-${stableHash(JSON.stringify([
    entry.t,
    entry.text,
    entry.emotion ?? '',
    entry.taskId ?? '',
  ]))}`;
}

function serialize(entries: readonly Entry[]): string {
  if (entries.length === 0) {
    return '';
  }
  return `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`;
}

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** 只有 ENOENT 是「文件还没有」；权限、目录、锁都不是空队列。 */
function isEnoent(error: unknown): boolean {
  return typeof error === 'object'
    && error !== null
    && 'code' in error
    && (error as { code: unknown }).code === 'ENOENT';
}

export class AnnounceStore {
  private readonly file: string;
  private readonly maxItems: number;
  private readonly log: (line: string) => void;
  /** 临时文件名序号：同一进程里多次写不能撞上同一个临时文件。 */
  private tmpSeq = 0;

  /** 路径为空时返回 null（调用方按"没有补播能力"处理） */
  static open(options: AnnounceStoreOptions): AnnounceStore | null {
    if (!options.file) {
      return null;
    }
    try {
      mkdirSync(dirname(options.file), { recursive: true });
    } catch {
      // 目录建不出来不影响主流程：push 时会再报
    }
    return new AnnounceStore(options);
  }

  private constructor(options: AnnounceStoreOptions) {
    this.file = options.file;
    this.maxItems = options.maxItems ?? DEFAULT_ANNOUNCE_MAX;
    this.log = options.log ?? (() => {});
  }

  /**
   * 存一条；返回当前积压条数。
   *
   * 带 `deliveryId` 的条目按 `deliveryId` 幂等，且不受 `maxItems` 淘汰；同一逻辑
   * 任务的两次 attempt 因此可以各自补播。旧调用方没有 `deliveryId` 时继续按
   * `taskId` 幂等，只有它们参与上限淘汰。没有 `taskId`/`deliveryId` 的播报仍按次
   * 追加（同一句话可能确实要播两次）。
   *
   * 写失败时这次入队作废（磁盘上的旧队列不动），返回 0。
   * 读失败时同样返回 0 且不写盘：读不出来不等于队列为空，不能拿「只有新条目的
   * 队列」覆盖旧文件。
   * 不能把没写上的条目算进返回值，否则调用方会以为积压里有一条其实不在的汇报。
   */
  push(text: string, emotion?: string, taskId?: string, extra?: AnnounceExtra): number {
    const next = this.read();
    if (next === null) {
      return 0;
    }
    const task = optionalText(taskId);
    const attempt = optionalText(extra?.attemptId);
    const delivery = optionalText(extra?.deliveryId);
    // 账本托管的 durable 投递以 deliveryId 为身份：同一逻辑任务的不同 attempt
    // 各有自己的条目，重放同一个 deliveryId 则只保留第一条。
    // 旧调用方没有 deliveryId，继续按 taskId 幂等（返回积压条数，不虚增）。
    if (delivery !== undefined) {
      if (next.some((entry) => entry.deliveryId === delivery)) {
        return next.length;
      }
    } else if (task !== undefined && next.some((entry) => entry.taskId === task)) {
      return next.length;
    }
    const taken = new Set(next.map((entry) => entry.id));
    let id = '';
    do {
      id = `ann-${Date.now().toString(36)}-${(nextEntrySeq++).toString(36)}`;
    } while (taken.has(id));
    const mood = optionalText(emotion);
    // 只有显式 `true` 才算逐字；`false` / `undefined` 一律不写键，旧行与
    // 旧调用方的 JSONL 形状保持不变。空串同理：`optionalText` 把它归一成「没有」。
    const verbatim = extra?.verbatim === true;
    const needsConfirm = optionalText(extra?.needsConfirm);
    const query = optionalText(extra?.query);
    const entry: Entry = {
      id,
      t: Date.now(),
      text,
      ...(mood === undefined ? {} : { emotion: mood }),
      ...(task === undefined ? {} : { taskId: task }),
      ...(attempt === undefined ? {} : { attemptId: attempt }),
      ...(delivery === undefined ? {} : { deliveryId: delivery }),
      ...(verbatim ? { verbatim: true } : {}),
      ...(needsConfirm === undefined ? {} : { needsConfirm }),
      ...(query === undefined ? {} : { query }),
    };
    next.push(entry);
    // 上限只约束 legacy 条目。durable 条目是账本尚未结算的投递，淘汰它们
    // 等于悄悄丢播；队列增长由账本的 announce.settled 收敛，不靠这里裁剪。
    let legacy = next.reduce((count, row) => count + (row.deliveryId === undefined ? 1 : 0), 0);
    let index = 0;
    while (legacy > this.maxItems && index < next.length) {
      if (next[index]?.deliveryId !== undefined) {
        index += 1;
        continue;
      }
      next.splice(index, 1);
      legacy -= 1;
    }
    if (!this.replace(next)) {
      // `next` 只是这次读出来的副本，随函数返回丢掉，等于撤回这次入队。
      return 0;
    }
    return next.length;
  }

  /**
   * 读取待交接条目（**非破坏**）。
   *
   * 只发租约，不删文件：同一进程重复调用、进程重启后再调用，拿到的 `id` 与内容
   * 都一样。删除只发生在 {@link commit}。
   *
   * 读失败时返回空：调用方因此不会 commit 任何条目，旧文件原样留下，下次重连再读。
   */
  claim(): AnnounceEntry[] {
    return this.read() ?? [];
  }

  /**
   * 成功交接之后按 id 提交：只删这些 id，其余条目原样留下。
   *
   * 幂等：已经不在队列里的 id 再提交一次是 no-op。写盘失败时保持整份旧队列，
   * 条目不会被"先删后写"弄丢。读失败时同样不动文件：认不出哪些 id 还在，
   * 就不能重写，留给下次重连重试。
   */
  commit(ids: readonly string[]): void {
    if (ids.length === 0) {
      return;
    }
    const wanted = new Set(ids);
    const current = this.read();
    if (current === null) {
      return;
    }
    const kept = current.filter((entry) => !wanted.has(entry.id));
    if (kept.length === current.length) {
      return;
    }
    this.replace(kept);
  }

  /** 取走全部并清空（至少一次：清不掉就下次再播一次）。旧接口，连接层已改用 claim/commit。 */
  drain(): DrainedAnnounce[] {
    const items = this.read();
    if (items === null || items.length === 0) {
      return [];
    }
    try {
      rmSync(this.file, { force: true });
    } catch (error) {
      this.log(`  ✗ 待补播清理失败（下次可能重复播）：${(error as Error).message}`);
    }
    // 情绪要跟着一起取走：只存文本的话，离线攒下的「[开心]跑完了」补播时
    // 又变回平静语气 —— 和 provider 接口截断 emotion 是同一类漏接。
    return items.map((entry) => (entry.emotion === undefined
      ? { text: entry.text }
      : { text: entry.text, emotion: entry.emotion }));
  }

  /** 当前积压条数（只读）；读失败时按 0 报，不冒充真实条目 */
  get size(): number {
    return this.read()?.length ?? 0;
  }

  /**
   * 用临时文件 + 原子 rename 替换主文件。
   *
   * 主文件只读时显式失败：POSIX 上只要目录可写，rename 就能盖掉一个 0444 文件，
   * 那会让"队列写不进去"悄悄变成"旧队列被新队列替换"。这里保持 push 的
   * 「写失败返回 0、旧队列不动」语义。
   */
  private replace(entries: readonly Entry[]): boolean {
    const tmp = `${this.file}.tmp-${process.pid}-${this.tmpSeq++}`;
    try {
      writeFileSync(tmp, serialize(entries), 'utf8');
      if (existsSync(this.file)) {
        accessSync(this.file, fsConstants.W_OK);
      }
      renameSync(tmp, this.file);
      return true;
    } catch (error) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        // 临时文件清不掉也不影响主文件；下次用新名字。
      }
      this.log(`  ✗ 待补播写入失败：${(error as Error).message}`);
      return false;
    }
  }

  /**
   * 读取队列；`null` = 主文件存在但读不出来（权限/IO 等非 ENOENT）。
   *
   * 必须和真空队列（`[]`）分开：调用方拿到 `null` 时不能写盘，否则会拿一份
   * 读丢了的「空队列」覆盖磁盘上的旧条目。文件不存在、或 `existsSync` 之后
   * 被删掉（ENOENT），才是真正的空队列。
   */
  private read(): Entry[] | null {
    if (!existsSync(this.file)) {
      return [];
    }
    const out: Entry[] = [];
    try {
      for (const line of readFileSync(this.file, 'utf8').split('\n')) {
        const s = line.trim();
        if (!s) {
          continue;
        }
        try {
          const raw = JSON.parse(s) as {
            readonly id?: unknown;
            readonly t?: unknown;
            readonly text?: unknown;
            readonly speech?: unknown;
            readonly emotion?: unknown;
            readonly taskId?: unknown;
            readonly attemptId?: unknown;
            readonly deliveryId?: unknown;
            readonly verbatim?: unknown;
            readonly needsConfirm?: unknown;
            readonly query?: unknown;
          };
          const text = typeof raw.text === 'string' && raw.text !== ''
            ? raw.text
            : typeof raw.speech === 'string' ? raw.speech : '';
          if (!text) {
            continue;
          }
          const emotion = optionalText(raw.emotion);
          const taskId = optionalText(raw.taskId);
          const attemptId = optionalText(raw.attemptId);
          const deliveryId = optionalText(raw.deliveryId);
          // 旧行没有这些键（或带着假值）：读出来统一是「没有」，不凭空造字段。
          const verbatim = raw.verbatim === true;
          const needsConfirm = optionalText(raw.needsConfirm);
          const query = optionalText(raw.query);
          const base = {
            t: typeof raw.t === 'number' ? raw.t : 0,
            text,
            ...(emotion === undefined ? {} : { emotion }),
            ...(taskId === undefined ? {} : { taskId }),
            ...(attemptId === undefined ? {} : { attemptId }),
            ...(deliveryId === undefined ? {} : { deliveryId }),
            ...(verbatim ? { verbatim: true } : {}),
            ...(needsConfirm === undefined ? {} : { needsConfirm }),
            ...(query === undefined ? {} : { query }),
          };
          // 旧行没有 id：按「位置 + 内容」稳定派生。任何一次 push/commit 重写
          // 都会把这个 id 落盘，之后即使前面的条目被删掉也不会漂。
          // 哈希只吃 `[t, text, emotion, taskId]` 四元组（见 `derivedId`），
          // 新增字段不参与 —— 否则旧文件里的无 id 行跨重启会换 id。
          const id = optionalText(raw.id) ?? derivedId(out.length, base);
          out.push({ id, ...base });
        } catch {
          // 坏行直接跳过：一句提示不值得让整个队列失效
        }
      }
    } catch (error) {
      if (isEnoent(error)) {
        // existsSync 与 readFileSync 之间文件被删：就是空队列。
        return [];
      }
      this.log(`  ✗ 待补播读取失败：${(error as Error).message}`);
      return null;
    }
    return out;
  }
}