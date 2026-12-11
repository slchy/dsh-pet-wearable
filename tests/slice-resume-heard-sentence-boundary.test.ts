import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import type { LiveAudioLane } from '../src/engines/live-voice-engine.ts';
import { LiveOrchestrator } from '../src/pipelines/live-orchestrator.ts';
import {
  SHORT_HEARD_SENTENCE_MAX_CHARS,
  clipTranscriptByPlayback,
  splitSpeechSentences,
  trimHeardToSentenceBoundary,
} from '../src/speech-residue.ts';

/** 切点（码点数）取到 `marker` 之后第 `extra` 个字符处。 */
function cutAfter(text: string, marker: string, extra = 0): number {
  const at = text.indexOf(marker);
  assert.notEqual(at, -1, marker);
  return [...text.slice(0, at + marker.length)].length + extra;
}

test('R-A.1 句中打断：退回上一个整句句末', () => {
  const text = '第一句话内容已经讲完了。第二句话内容还很长很长没讲完。';
  assert.equal(trimHeardToSentenceBoundary(text, cutAfter(text, '第二', 0)), '第一句话内容已经讲完了。');
  assert.equal(trimHeardToSentenceBoundary(text, cutAfter(text, '内容还很长', 0)), '第一句话内容已经讲完了。');
});

test('R-A.2 切点恰好落在句末：这一句算已听到', () => {
  const text = '第一句话内容已经讲完了。第二句话内容还很长很长没讲完。第三句话还有更多内容。';
  assert.equal(
    trimHeardToSentenceBoundary(text, cutAfter(text, '没讲完。')),
    '第一句话内容已经讲完了。第二句话内容还很长很长没讲完。',
  );
  // 差一个字（句号还没念到）就还不算整句。
  assert.equal(
    trimHeardToSentenceBoundary(text, cutAfter(text, '没讲完。', -1)),
    '第一句话内容已经讲完了。',
  );
});

test('R-A.3 第 1 句中打断：退成空串（调用方走从头播报）', () => {
  const text = '第一句话内容已经讲完了。第二句话内容还很长。';
  assert.equal(trimHeardToSentenceBoundary(text, 6), '');
  assert.equal(trimHeardToSentenceBoundary(text, 0), '');
  assert.equal(trimHeardToSentenceBoundary(text, Number.NaN), '');
});

test('R-A.4 只对完整转写切句：被截断的残串没有句末标点，不会被当成一句', () => {
  const text = '前面这一句话很完整。后面这一句没有被念完就被打断了';
  const clipped = clipTranscriptByPlayback({ transcript: text, spokenMs: 3_000, totalMs: 4_000 });
  // 残串本身切句会把「后面这一句…」当成一句，这正是要避免的。
  assert.ok(splitSpeechSentences(clipped).length >= 2, clipped);
  assert.equal(trimHeardToSentenceBoundary(text, [...clipped].length), '前面这一句话很完整。');
});

test('R-A.5 最后一个完整句 ≤ 6 个字：多退 1 句', () => {
  assert.equal(SHORT_HEARD_SENTENCE_MAX_CHARS, 6);
  for (const short of ['已完成。', '失败了。', '第2项。', '一二三四五六。']) {
    const text = `这是前面一句比较长的话。${short}后面还有很长很长的内容没有说完。`;
    assert.equal(
      trimHeardToSentenceBoundary(text, cutAfter(text, short, 2)),
      '这是前面一句比较长的话。',
      short,
    );
  }
  // 半角句点不是句末：用换行分开的「OK.」才是独立一句，同样多退一次。
  const english = '这是前面一句比较长的话。\nOK.\n后面还有很长很长的内容没有说完。';
  assert.equal(trimHeardToSentenceBoundary(english, cutAfter(english, 'OK.\n', 2)), '这是前面一句比较长的话。');
});

test('R-A.6 刚好 7 个字的句子不多退', () => {
  const text = '这是前面一句比较长的话。一二三四五六七。后面还有很长很长的内容没有说完。';
  assert.equal(
    trimHeardToSentenceBoundary(text, cutAfter(text, '一二三四五六七。', 2)),
    '这是前面一句比较长的话。一二三四五六七。',
  );
});

test('R-A.7 多退后变成空串', () => {
  const text = '已完成。后面还有很长很长的内容没有说完。';
  assert.equal(trimHeardToSentenceBoundary(text, cutAfter(text, '已完成。', 2)), '');
  const exact = '失败了。后面还有很长很长的内容没有说完。';
  assert.equal(trimHeardToSentenceBoundary(exact, cutAfter(exact, '失败了。')), '');
});

test('R-A.8 最多多退 1 次：连续短句只弹最后一个', () => {
  const text = '好的。已完成。收到了。后面还有很长很长的内容没有说完。';
  assert.equal(trimHeardToSentenceBoundary(text, cutAfter(text, '收到了。', 2)), '好的。已完成。');
});

test('R-A.9 小数点和编号点不是句末，不会被误切', () => {
  assert.deepEqual(splitSpeechSentences('温度是12.5度。第2项。2. 第三条'), ['温度是12.5度。', '第2项。', '2. 第三条']);
  const text = '当前温度是12.5度而且很稳定。第二句话内容还很长很长。';
  // 切点落在「12」和「.5」之间：整句还没念完，不能因为小数点就当成已听整句。
  assert.equal(trimHeardToSentenceBoundary(text, cutAfter(text, '是12')), '');
  // 句子后面的整句边界正确。
  assert.equal(trimHeardToSentenceBoundary(text, cutAfter(text, '第二句话', 0)), '当前温度是12.5度而且很稳定。');
  // 编号句「第2项。」按短句多退，而不是被切在「2」后面。
  const numbered = '前面这一句话已经念完了。第2项。后面还有很长很长的内容没有说完。';
  assert.equal(trimHeardToSentenceBoundary(numbered, cutAfter(numbered, '第2项。', 2)), '前面这一句话已经念完了。');
});

test('R-A.10 转写没有句末标点：整段念完才算一整句', () => {
  const text = '第一句话很长很长。第二句没有句号结尾';
  assert.equal(trimHeardToSentenceBoundary(text, [...text].length), text);
  assert.equal(trimHeardToSentenceBoundary(text, [...text].length - 1), '第一句话很长很长。');
});

test('R-A.11 CRLF 与代理对字符不错位', () => {
  const text = '𠮷编号很长的第一行内容。\r\n第二行内容也不短。\r\n第三行。';
  assert.equal(trimHeardToSentenceBoundary(text, cutAfter(text, '第二行内', 0)), '𠮷编号很长的第一行内容。');
  assert.equal(
    trimHeardToSentenceBoundary(text, cutAfter(text, '不短。')),
    '𠮷编号很长的第一行内容。\n第二行内容也不短。',
  );
});

// ---- 编排器续播提示词：只调整「已听到」，账本里的估算前缀不动 ----

function harness(transcripts: readonly string[]) {
  const prompts: string[] = [];
  const host = new LiveOrchestrator({
    inner: { name: 'resume-sentence-boundary', reply: async () => assert.fail('汇报不应重新调用后台') },
  });
  const lane: LiveAudioLane = {
    willServe: () => false,
    claim: () => null,
    discard: () => {},
    canSpeakBackground: () => true,
    enqueueSpeech(prompt) {
      const transcript = transcripts[prompts.length];
      prompts.push(prompt);
      assert.ok(transcript !== undefined, '出现未安排的 Omni 播报');
      return {
        chunks: (async function* () { yield Buffer.alloc(2); })(),
        sampleRate: 24_000,
        transcript: () => transcript,
      };
    },
  };
  host.attachAudioLane(lane);
  return { host, prompts };
}

const FULL = '第一句话内容已经讲完了。第二句话内容还很长很长没讲完。';

async function pauseAndResume(
  transcript: string,
  spokenMs: number,
  totalMs: number,
  speech = FULL,
) {
  const { host, prompts } = harness([transcript, speech]);
  const { announceId } = host.outbox.enqueue({ payload: { speech, query: '核对报告' }, maxEarlyRetries: 3 });
  const item = { announceId, speech, query: '核对报告' };
  await host.speakBackgroundReport(item, async (answer) => ({
    spokenBytes: 38_400, spokenMs, totalMs, interrupted: true, explicitPause: true, transcript: answer.transcript(),
  }));
  assert.equal(host.outbox.get(announceId)?.status, 'partially_delivered');
  assert.ok(host.resumePartialAnnouncement('user_resume'));
  await host.speakBackgroundReport(item, async (answer) => ({
    spokenBytes: 192_000, spokenMs: 4_000, totalMs: 4_000, interrupted: false, transcript: answer.transcript(),
  }));
  const attempt = host.outbox.get(announceId)?.attempts.find((a) => a.outcome.kind === 'interrupted')?.outcome;
  assert.ok(attempt?.kind === 'interrupted');
  return { host, prompt: prompts[1] ?? '', attempt, announceId };
}

test('R-A.12 句中打断：续播提示词的已听到退回整句，账本里的估算前缀保持原样', async (t) => {
  const { host, prompt, attempt } = await pauseAndResume(FULL, 3_000, 5_500);
  t.after(() => host.dispose());
  assert.equal(attempt.spokenText, '第一句话内容已经讲完了。第'); // 估算前缀，账本不动
  assert.equal(attempt.remainingText, FULL);
  assert.ok(prompt.includes('接着刚才说'));
  assert.ok(prompt.includes('已经听过（禁止重说）：第一句话内容已经讲完了。\n'), prompt);
  assert.ok(!prompt.includes('已经听过（禁止重说）：第一句话内容已经讲完了。第'));
  assert.ok(prompt.includes(`完整待汇报内容：${FULL}`));
});

test('R-A.13 第 1 句中打断：退成空串，续播分支从头播报且不出现空的已听到占位', async (t) => {
  const { host, prompt, attempt } = await pauseAndResume(FULL, 1_500, 5_500);
  t.after(() => host.dispose());
  assert.equal(attempt.spokenText, '第一句话内容'); // 账本仍记估算前缀
  assert.ok(!prompt.includes('接着刚才说'), prompt);
  assert.ok(!prompt.includes('已经听过'), prompt);
  assert.ok(prompt.includes(`结果：${FULL}`));
});

test('R-A.14 最后一个完整句 ≤ 6 字：续播提示词多退一句', async (t) => {
  const transcript = '已经完整播报了这件事。已完成。后面还有很长的内容没有说完。';
  const { host, prompt, attempt } = await pauseAndResume(transcript, 3_500, 5_000);
  t.after(() => host.dispose());
  assert.equal(attempt.spokenText, '已经完整播报了这件事。已完成。');
  assert.ok(prompt.includes('已经听过（禁止重说）：已经完整播报了这件事。\n'), prompt);
  assert.ok(!prompt.includes('已经听过（禁止重说）：已经完整播报了这件事。已完成。'));
});

test('R-A.15 红线：按时长估算的整句回退只出现在续播提示词的两个文件里，不进认领与账本路径', () => {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.ts')) files.push(full);
    }
  };
  walk('src');
  const users = files
    .filter((file) => readFileSync(file, 'utf8').includes('trimHeardToSentenceBoundary'))
    .map((file) => file.replace(/\\/gu, '/'))
    .sort();
  assert.deepEqual(users, ['src/pipelines/live-orchestrator.ts', 'src/speech-residue.ts']);
  const orchestrator = readFileSync('src/pipelines/live-orchestrator.ts', 'utf8');
  const uses = orchestrator.split('\n').filter((line) => line.includes('trimHeardToSentenceBoundary(')).length;
  assert.equal(uses, 1, '只允许在打断记录点算一次，供续播提示词查表');
  for (const forbidden of ['confirmForegroundClaim', 'attempt.speech_claimed', 'claimAttemptSpeech']) {
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      if (source.includes(forbidden)) {
        assert.ok(!source.includes('trimHeardToSentenceBoundary'), `${file} 同时引用 ${forbidden}`);
      }
    }
  }
});