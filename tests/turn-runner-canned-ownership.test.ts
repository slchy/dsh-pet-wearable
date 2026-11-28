/**
 * 旁白取消的**所有权**竞态：后入队的那条不能把正在播的那条顶出 `canned`。
 *
 * `speakCanned` 目前一入队就把 `this.canned` 指向新令牌。如果上一条还在
 * `speechChain` 上播着，`cancelCanned()` 看到的就会是「尚未出声的排队项」：
 * - 真正在播的音频没有收到 `audio.stop`，设备缓冲里的旧声音会继续放；
 * - 正在合成的那条旁白，后续音频块还会继续下发；
 * - 真正被取消的是还没出声的排队项，轮到它时仍会白调一次 TTS。
 *
 * 这里用受控 TTS + `VirtualClock` 把这三个窗口钉住：没有网络、没有墙钟等待。
 * 另有一组正常 FIFO 对照，防止「只取消活动项」的修法把顺序播报弄坏。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DialogFsm } from '../src/dialog-fsm.ts';
import type { AgentAudioAnswer, AgentProvider, TtsProvider } from '../src/providers.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';
import { TurnRunner } from '../src/turn-runner.ts';

const SAMPLE_RATE = 24_000;
/** 24 kHz 的 1 s PCM：足够让播放等待停在一次 100 ms 轮询上。 */
const ONE_SECOND = Buffer.alloc(SAMPLE_RATE * 2, 1);

/** 手动开闸：测试决定异步步骤何时继续，不靠 sleep。 */
function gate(): { readonly promise: Promise<void>; readonly open: () => void } {
  let open: () => void = () => {};
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}

const idleAgent: AgentProvider = {
  name: 'fake',
  reply: async () => ({ text: '', speech: '' }),
};

interface Rig {
  readonly runner: TurnRunner;
  readonly clock: VirtualClock;
  /** 每次下行音频的字节数（只关心「又发了几块」）。 */
  readonly sent: number[];
  /** 下发给设备的控制指令。 */
  readonly calls: string[];
  /** 真正进入 `tts.synthesize` 的文本，按调用顺序。 */
  readonly synthesized: string[];
  readonly logs: string[];
}

function makeRig(
  tts: TtsProvider & { readonly synthesized: string[] },
): Rig {
  const clock = new VirtualClock();
  const sent: number[] = [];
  const calls: string[] = [];
  const logs: string[] = [];
  const fsm = new DialogFsm(() => {}, { now: () => clock.now() });
  const runner = new TurnRunner({
    clock,
    agent: idleAgent,
    tts,
    downlink: {
      sendAudio: (pcm) => { sent.push(pcm.length); },
      sendControl: () => {},
    },
    sendCall: (call) => { calls.push(call.op); },
    fsm,
    playbackTailMs: 0,
    onTurnFinished: () => {},
    log: (line) => { logs.push(line); },
  });
  return {
    runner,
    clock,
    sent,
    calls,
    synthesized: tts.synthesized,
    logs,
  };
}

/** 残句必须来自正在播的那条，而不是排在后面的那条。 */
function assertResidueBelongsTo(
  residue: { readonly text: string } | null,
  source: string,
  queuedText: string,
): void {
  assert.ok(residue !== null, '已经出声的旁白被取消时必须留下残句');
  const rest = residue.text.replace(/\s+/gu, '');
  assert.ok(rest.length > 0, '残句不能是空串');
  assert.ok(source.includes(rest), `残句应当是「${source}」的后半段，实际「${residue.text}」`);
  assert.ok(!residue.text.includes(queuedText), '排队项不能冒领残句');
}

/** 包一层记录：只有异步生成器真正被 `for await` 拉取时才会进这里。 */
function recordingTts(
  synthesize: (text: string) => AsyncIterable<Buffer>,
): TtsProvider & { readonly synthesized: string[] } {
  const synthesized: string[] = [];
  return {
    name: 'fake',
    sampleRate: SAMPLE_RATE,
    synthesized,
    async *synthesize(text) {
      synthesized.push(text);
      yield* synthesize(text);
    },
  };
}

test('后入队旁白不夺取活动所有权：cancelCanned 停 A、留残句、B 不启动', { timeout: 5_000 }, async () => {
  const tts = recordingTts(async function* oneChunk() {
    yield ONE_SECOND;
  });
  const rig = makeRig(tts);
  const aText = '甲旁白还在播的时候来了乙旁白';
  const bText = '乙旁白只是排队还没轮到我';

  const a = rig.runner.speakCanned(aText);
  await rig.clock.drain();
  assert.equal(rig.sent.length, 1, 'A 应当已经下发首块并进入播放等待');
  assert.deepEqual(tts.synthesized, [aText], 'A 是当前唯一启动的旁白');

  const aFinished: number[] = [];
  const bFinished: number[] = [];
  void a.then(() => { aFinished.push(rig.clock.now()); });

  const b = rig.runner.speakCanned(bText);
  void b.then(() => { bFinished.push(rig.clock.now()); });
  assert.deepEqual(tts.synthesized, [aText], 'B 只是排在 speechChain 上，不能开始合成');

  // 双击/明确「别念了」的取消：必须作用在**真正出声**的 A 上，而不是刚排队的 B。
  rig.runner.cancelCanned();
  rig.runner.cancelCanned();
  assert.deepEqual(
    rig.calls,
    ['audio.stop'],
    'cancelCanned 必须为正在播放的 A 发一次 audio.stop（B 一个字都没发，不该被当成活动票据）',
  );
  assertResidueBelongsTo(rig.runner.takeCannedResidue(), aText, bText);

  // A 正在按 100 ms 轮询播放；取消后应很快退出，而不是把 1 s 音频等完。
  await rig.clock.runUntil(300);
  assert.equal(aFinished.length, 1, 'cancelCanned 后 A 的播放等待必须结束');
  assert.equal(bFinished.length, 1, '被取消的排队项也要收敛，不能把 speechChain 挂住');
  assert.deepEqual(tts.synthesized, [aText], '取消之后 B 不得再启动合成');
  assert.equal(rig.sent.length, 1, '取消之后不得再下发 A 或 B 的音频');

  await rig.clock.runUntil(5_000);
  await Promise.all([a, b]);
  assert.equal(rig.sent.length, 1, '整条链跑完也不得补发被取消的音频');
  assert.deepEqual(rig.calls, ['audio.stop'], '重复 cancelCanned 不能重复发 audio.stop');
});

test('取消正在合成的活动旁白：后续音频块和排队项都不得下发', { timeout: 5_000 }, async () => {
  const secondChunk = gate();
  const tts = recordingTts(async function* twoChunks(text) {
    yield ONE_SECOND;
    if (text === '甲旁白正在合成第二块') {
      await secondChunk.promise;
      yield ONE_SECOND;
    }
  });
  const rig = makeRig(tts);
  const aText = '甲旁白正在合成第二块';
  const bText = '乙旁白排在后面';

  const a = rig.runner.speakCanned(aText);
  await rig.clock.drain();
  assert.equal(rig.sent.length, 1, 'A 的第一块已经下发，正在等第二块');

  const b = rig.runner.speakCanned(bText);
  assert.deepEqual(tts.synthesized, [aText], 'B 还在等待 speechChain');

  rig.runner.cancelCanned();
  assert.deepEqual(
    rig.calls,
    ['audio.stop'],
    '活动票据是 A：必须先清掉设备里已经排进去的旧音频',
  );
  assertResidueBelongsTo(rig.runner.takeCannedResidue(), aText, bText);

  // 放行 A 的第二个音频块：取消标记必须让它停在生成器出口，而不是继续下发。
  secondChunk.open();
  await rig.clock.drain();
  assert.equal(rig.sent.length, 1, '取消后 A 的后续块不得再下发');
  assert.deepEqual(tts.synthesized, [aText], '取消后 B 不得启动合成');

  await rig.clock.runUntil(5_000);
  await Promise.all([a, b]);
  assert.equal(rig.sent.length, 1, '整条链跑完也不得有迟到音频');
  assert.deepEqual(tts.synthesized, [aText], '排队项在整个链结束后都不能被启动');
  assert.deepEqual(rig.calls, ['audio.stop']);
});

test('speakAudioAnswer 的活动票据同样不被后入队旁白顶掉', { timeout: 5_000 }, async () => {
  // A 走实时音频流（Pure Live 的后台汇报），B 走 TTS 旁白；两者共用同一个 `canned`。
  const tts = recordingTts(async function* oneChunk() {
    yield ONE_SECOND;
  });
  const rig = makeRig(tts);
  const aText = '甲音频流旁白';
  const bText = '乙旁白排在后面';
  let said = '';
  const answer: AgentAudioAnswer = {
    sampleRate: SAMPLE_RATE,
    transcript: () => said,
    chunks: (async function* generate() {
      said = aText;
      yield ONE_SECOND;
    })(),
  };

  const a = rig.runner.speakAudioAnswer(answer);
  await rig.clock.drain();
  assert.equal(rig.sent.length, 1, 'A 应当已经下发首块并进入播放等待');

  const b = rig.runner.speakCanned(bText);
  assert.deepEqual(tts.synthesized, [], 'B 还在等待 speechChain，不能启动 TTS');

  rig.runner.cancelCanned();
  assert.deepEqual(
    rig.calls,
    ['audio.stop'],
    'speakAudioAnswer 的活动票据也必须收到 audio.stop',
  );
  assertResidueBelongsTo(rig.runner.takeCannedResidue(), aText, bText);

  await rig.clock.runUntil(5_000);
  const result = await a;
  await b;
  assert.equal(result.interrupted, true, 'A 必须知道这次取消');
  assert.equal(result.spokenBytes, ONE_SECOND.length, '取消后不得再发 A 的后续字节');
  assert.equal(result.transcript, aText);
  assert.deepEqual(tts.synthesized, [], '取消后 B 不得启动 TTS');
  assert.equal(rig.sent.length, 1, '取消后不得再下发 A 或 B 的音频');
  assert.deepEqual(rig.calls, ['audio.stop']);
});

test('正常 FIFO 不回归：A 播完才起 B，两块音频按顺序各发一次', { timeout: 5_000 }, async () => {
  const tts = recordingTts(async function* oneChunk() {
    yield ONE_SECOND;
  });
  const rig = makeRig(tts);
  const aText = '第一条正常旁白';
  const bText = '第二条正常旁白';

  const a = rig.runner.speakCanned(aText);
  const b = rig.runner.speakCanned(bText);
  await rig.clock.drain();
  assert.deepEqual(tts.synthesized, [aText], 'B 要等 A 的播放窗口结束才启动');
  assert.equal(rig.sent.length, 1, 'A 先出声');

  await rig.clock.runUntil(1_000);
  assert.deepEqual(tts.synthesized, [aText, bText], 'A 播完后 B 才启动');
  assert.equal(rig.sent.length, 2, 'B 的音频在 A 之后下发');
  assert.deepEqual(rig.calls, [], '正常 FIFO 不该发 audio.stop');

  await rig.clock.runUntil(2_000);
  await Promise.all([a, b]);
  assert.equal(rig.sent.length, 2, '两条旁白各下发一次，不重不漏');
  assert.deepEqual(rig.calls, []);
  assert.equal(rig.runner.takeCannedResidue(), null, '正常播完不留残句');
});