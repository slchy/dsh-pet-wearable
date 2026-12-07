import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';

import { ANNOUNCE_QUIET_MS, AnnounceScheduler } from '../src/app/announce-scheduler.ts';
import { DialogRuntime } from '../src/app/dialog.ts';
import { InMemoryBackgroundTaskLedgerV2 } from '../src/background-task-ledger-v2.ts';
import type { DeviceCapabilities } from '../src/devices/primitives.ts';
import type { LiveAudioLane } from '../src/engines/live-voice-engine.ts';
import { EVENTS } from '../src/events.ts';
import { EMOTION_LABELS, emotionTagList } from '../src/emotion.ts';
import { LiveOrchestrator } from '../src/pipelines/live-orchestrator.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';
import type { AgentAudioAnswer, BackgroundTaskReport, TtsProvider } from '../src/providers.ts';
import { classifyStopRequest, isCancelRequest, isPauseRequest, isProgressInquiry, isResumeRequest, type StopIntent } from '../src/turn-router.ts';

const RESUME_UTTERANCES = [
  '好啊。继续说吧。',
  '好的，继续说',
  '好呀，接着说吧',
  '好吧。继续播。',
  '可以了，继续说吧',
  '行，接着说',
  '行吧，继续讲',
  '行啊，继续播',
  '行呀，接着讲',
  '嗯，继续说',
  '哦，继续播吧',
  '没事了，继续说吧',
  '没关系，继续说',
  '知道了，继续播',
  '明白了，接着说',
  '好，继续说',
  '嗯，好啊，继续说吧',
] as const;

const STANDALONE_SOFTENERS = [
  '好啊', '好的', '好呀', '好吧', '行', '行吧', '嗯', '嗯。', '哦', '可以',
  '可以了', '没事', '没事了', '没关系', '知道了', '明白了', '嗯，好啊', '好，完美',
] as const;

const ORDINARY_SENTENCES = [
  '好啊，你继续帮我查一下天气',
  '嗯，继续这样写挺好的',
  '可以继续吗',
  '好的，为什么不继续说了？',
  '行，恢复出厂设置',
] as const;

function assertIntent(text: string, expected: StopIntent): void {
  assert.deepEqual(
    {
      intent: classifyStopRequest(text),
      resume: isResumeRequest(text),
      pause: isPauseRequest(text),
      cancel: isCancelRequest(text),
      progressInquiry: isProgressInquiry(text),
    },
    {
      intent: expected,
      resume: expected === 'resume',
      pause: expected === 'pause',
      cancel: expected === 'cancel',
      progressInquiry: false,
    },
    `停控意图应唯一且不与进度查询重叠：${text}`,
  );
}

test('S9.1a ASR 标点软化前缀与续播组合均唯一分类为 resume', () => {
  for (const text of RESUME_UTTERANCES) assertIntent(text, 'resume');

  assertIntent('好的，停一下', 'pause');
  assertIntent('行吧。等一下。', 'pause');
  assertIntent('好吧，取消任务', 'cancel');
  assertIntent('嗯，算了', 'cancel');
  assertIntent('没事了，不用查了', 'cancel');
  assertIntent('好的，算了，继续', 'cancel');
  assertIntent('好啊，停一下，继续说', 'pause');
});

test('S9.1b 单独软化前缀、普通语义句与超长句不触发停控', () => {
  for (const text of STANDALONE_SOFTENERS) assertIntent(text, null);
  for (const text of ORDINARY_SENTENCES) assertIntent(text, null);

  assertIntent('继续'.repeat(8), 'resume');
  assertIntent('继续'.repeat(9), null);
  assertIntent('好啊。继续说吧。请你把剩下的都完整念出来。', null);
});

const CAPS: DeviceCapabilities = {
  audioIn: 'pcm16', capture: {}, presence: false, power: false, summon: false,
  listenStart: false, played: false, ignorePhrases: [],
};

const TTS: TtsProvider = {
  name: 'r9-tts',
  sampleRate: 24_000,
  async *synthesize() {
    assert.fail('Pure Live 的续播不能走外部 TTS');
  },
};

const REPORT = '北京海拔105米。仓库盘点完成。备份文件已安全转存到归档目录。';
const FIRST = '北京海拔105米。';
const TAIL = '仓库盘点完成。备份文件已安全转存到归档目录。';

function audioAnswer(transcript: string): AgentAudioAnswer {
  return {
    chunks: (async function* () { yield Buffer.from([1, 2]); })(),
    sampleRate: 24_000,
    transcript: () => transcript,
  };
}

test('S9.1b DialogRuntime 与 LiveOrchestrator 将暂停续播轮静默消费且只续播后台公告', async (t: TestContext) => {
  const clock = new VirtualClock(10_000);
  const ledger = new InMemoryBackgroundTaskLedgerV2({ now: () => clock.now() });
  const innerReply = t.mock.fn(async (_text: string, _image?: unknown, _note?: string) => ({
    text: '前台不应生成回答。',
    speech: '前台不应生成回答。',
  }));
  const agent = { name: 'r9-agent', reply: innerReply };
  const decisions: Array<{ decision: unknown; awaitingBackend: unknown }> = [];
  const orch = new LiveOrchestrator({
    ledger,
    now: () => clock.now(),
    inner: agent,
    audit: (name, data) => {
      if (name === EVENTS.agentLane) {
        decisions.push({ decision: data.decision, awaitingBackend: data.awaiting_backend });
      }
    },
  });
  t.after(() => {
    dialog.dispose();
    orch.dispose();
  });

  const claim = t.mock.fn(() => audioAnswer('前台 Omni 不应出声。'));
  const answerFromText = t.mock.fn((_text: string) => audioAnswer('前台 Omni 不应出声。'));
  const discard = t.mock.fn();
  const enqueueSpeech = t.mock.fn<NonNullable<LiveAudioLane['enqueueSpeech']>>(() => audioAnswer(TAIL));
  const cancelBackgroundSpeech = t.mock.fn();
  const lane: LiveAudioLane = {
    willServe: () => true,
    claim,
    answerFromText,
    discard,
    enqueueSpeech,
    cancelBackgroundSpeech,
    canSpeakBackground: () => true,
    updateDynamicContext: () => {},
  };
  orch.attachAudioLane(lane);

  const engine = orch.toEngine();
  const hold = t.mock.method(AnnounceScheduler.prototype, 'setHold');
  let finishTurn!: () => void;
  const turnFinished = new Promise<void>((resolve) => { finishTurn = resolve; });
  let foregroundAudioChunks = 0;
  let backgroundAudioChunks = 0;
  let backgroundAudioBytes = 0;
  const reports: BackgroundTaskReport[] = [];
  let backgroundContinuationPlays = 0;
  const pauseAnnounce = t.mock.fn(() => orch.pauseBackgroundSpeech());
  let dialog!: DialogRuntime;
  dialog = new DialogRuntime({
    clock,
    caps: CAPS,
    agent,
    tts: TTS,
    downlink: { sendAudio: () => { foregroundAudioChunks += 1; }, sendControl: () => {} },
    imageQuestion: '',
    photoDir: '',
    photoTimeoutMs: 1_000,
    confirmTimeoutMs: 1_000,
    playbackTailMs: 0,
    allowTtsFallback: false,
    engine,
    speakAnnounce: async (item) => {
      backgroundContinuationPlays += 1;
      return orch.speakBackgroundReport(item, async (answer) => {
        let bytes = 0;
        for await (const chunk of answer.chunks) {
          backgroundAudioChunks += 1;
          bytes += chunk.length;
        }
        backgroundAudioBytes += bytes;
        const transcript = answer.transcript();
        return {
          spokenBytes: bytes,
          interrupted: false,
          transcript,
          spokenMs: bytes > 0 ? 5_000 : 0,
          totalMs: 5_000,
        };
      });
    },
    shouldSkipAnnounce: (item) => orch.shouldSkipBackgroundReport(item),
    pauseAnnounce,
    cancelAnnounce: () => orch.cancelBackgroundSpeech(),
    env: {
      call: () => true,
      assemble: () => {},
      end: () => {},
      onTurnEnd: () => finishTurn(),
    },
    log: () => {},
  });
  orch.setTaskReporter((report) => {
    reports.push(report);
    dialog.enqueueAnnounce({
      announceId: report.announceId,
      sourceRefs: report.sourceRefs,
      taskId: report.taskId,
      attemptId: report.attemptId,
      query: report.query,
      speech: report.summary,
      verbatim: report.verbatim !== undefined,
      emotion: report.emotion,
      needsConfirm: report.needsConfirm,
    });
  });

  const pending = ledger.outbox.enqueue({ payload: { speech: REPORT, query: '仓储汇总' } });
  const pauseOutcome = await orch.speakBackgroundReport({
    announceId: pending.announceId,
    speech: REPORT,
    query: '仓储汇总',
  }, async () => {
    orch.pauseBackgroundSpeech();
    return {
      spokenBytes: 48 * 2_300,
      interrupted: true,
      transcript: FIRST,
      spokenMs: 2_300,
      totalMs: 7_000,
    };
  });
  assert.equal(pauseOutcome, 'spoken', '显式暂停应结算当前 Live 播报');
  const paused = ledger.outbox.get(pending.announceId);
  assert.ok(paused, '暂停中的后台公告必须保留在 Outbox');
  assert.equal(paused.status, 'partially_delivered', '暂停中的后台公告应处于部分投递状态');
  orch.seedRecoveredTasks();
  dialog.dispatch({ type: 'sentence', text: '停一下' });
  assert.equal(pauseAnnounce.mock.callCount(), 1, 'DialogRuntime 应把暂停转交给 LiveOrchestrator');

  dialog.dispatch({ type: 'utterance', text: '好啊。继续说吧。' });
  await clock.runUntil(clock.now() + 100);
  await turnFinished;
  await Promise.resolve();
  await clock.runUntil(clock.now() + ANNOUNCE_QUIET_MS);
  await clock.drain();

  assert.deepEqual(hold.mock.calls.map(({ arguments: args }) => args), [
    [true, 'pause_sentence'],
    [false, 'resume'],
  ]);
  assert.deepEqual(decisions, [{ decision: 'resume_partial', awaitingBackend: false }]);
  assert.equal(discard.mock.callCount(), 1, 'LiveOrchestrator 应丢弃 Omni 对续播轮的推测');
  assert.equal(claim.mock.callCount(), 0, '续播轮不能认领前台 Omni 音频');
  assert.equal(answerFromText.mock.callCount(), 0, '续播轮不能让前台 Omni 文本答复');
  assert.equal(innerReply.mock.callCount(), 0, '续播轮不能转成前台后台代理答复');
  assert.equal(foregroundAudioChunks, 0, '续播轮不应产生任何前台音频事件');
  assert.equal(reports.length, 1, '部分公告只能触发一次后台续播');
  assert.equal(reports[0]?.summary, paused.remainingText, '续播必须使用 Outbox 记录的剩余文本');
  assert.equal(backgroundContinuationPlays, 1, '唯一的续播应由后台公告播放口消费一次');
  assert.ok(backgroundAudioChunks > 0 && backgroundAudioBytes > 0, '后台续播必须实际消费并播出音频块');
  assert.equal(enqueueSpeech.mock.callCount(), 2, '仅首次被打断播报与单次续播各入队一次');
  assert.equal(dialog.idle, true);
});

const profile = readFileSync(new URL('../mcp/profile.cordis.yml', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

function parseSixSpaceBlock(key: 'personaPrefix' | 'personaSuffix') {
  const lines = profile.split('\n');
  const start = lines.findIndex((line) => line === `    ${key}: |-`);
  assert.ok(start >= 0, `profile.cordis.yml 必须包含 ${key} 字面块`);

  const body: string[] = [];
  let nextNode = -1;
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (line.trim() === '') {
      body.push('');
      continue;
    }
    const indent = line.length - line.trimStart().length;
    if (indent < 6) {
      nextNode = index;
      break;
    }
    if (key === 'personaSuffix') {
      assert.equal(indent, 6, `${key} 每行正文必须严格缩进 6 空格：${line}`);
    } else {
      assert.ok(indent >= 6, `${key} 正文不得跑出字面块缩进：${line}`);
    }
    body.push(line.slice(6));
  }

  assert.ok(body.length > 0, `${key} 字面块正文不能为空`);
  assert.ok(nextNode >= 0, `${key} 字面块后必须存在下一个 YAML 节点`);
  return { text: body.join('\n').trim(), nextNode, lines };
}

test('S9.2 personaSuffix 的六空格 YAML 块含近因 subagent 派发与禁止空口承诺规则', () => {
  const { text, nextNode, lines } = parseSixSpaceBlock('personaSuffix');
  assert.equal(lines[nextNode], '- insert:', 'personaSuffix 结束后应回到外层 YAML 插件节点');

  for (const required of [
    'mcp__*',
    'mcp__camera__*',
    'mcp__session__*',
    '主对话',
    '不得直接调用',
    '第一步',
    'subagent',
    '多项独立查询',
    '同轮并发扇出',
    '目标问题和工具',
    '拿到后台 ID 后立刻只输出 [ASYNC]',
    '我先核对',
    '我帮你查',
    '按顺序核对出来',
    '零工具调用',
  ]) {
    assert.ok(text.includes(required), `personaSuffix 缺少硬规则「${required}」`);
  }
});

test('守护 S9.2 personaPrefix、情绪枚举、MCP 白名单与语音播报自检规则保持完整', () => {
  const { text: prefix } = parseSixSpaceBlock('personaPrefix');
  const { text: suffix, nextNode } = parseSixSpaceBlock('personaSuffix');
  assert.ok(prefix.length < 3200, `personaPrefix 长度必须小于 3200，实际为 ${prefix.length}`);
  for (const section of [
    '【身份】', '【性格】', '【怎么说话】', '【听岔了怎么办】',
    '【场景规则】', '【记忆】', '【情绪标签】', '【怎么干活】',
  ]) assert.ok(prefix.includes(section), `personaPrefix 必须保留 ${section}`);
  assert.ok(profile.includes(emotionTagList()), 'personaPrefix 必须包含 EMOTION_LABELS 的全部八个标签');
  assert.equal(Object.keys(EMOTION_LABELS).length, 8, '情绪枚举应保留八个标签');

  const guardSection = profile.split(/\n(?=- )/).find((section) => section.includes('id: mcp-subagent-guard'));
  assert.ok(guardSection, 'profile 必须保留 mcp-subagent-guard 插件');
  assert.match(guardSection, /allowedServers:\n\s+- camera\n\s+- session/u);
  assert.ok(nextNode < profile.split('\n').findIndex((line) => line.includes('id: mcp-subagent-guard')));

  for (const required of ['输出前自检', '直接念出来', '不要出现 markdown', '逐字符念']) {
    assert.ok(suffix.includes(required), `personaSuffix 必须保留语音播报自检「${required}」`);
  }
});
