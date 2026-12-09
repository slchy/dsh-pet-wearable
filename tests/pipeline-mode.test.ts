/**
 * 语音主管道的启动期选择：`live` 与 `cascade` 必须互斥，不能装成开了其实没开。
 *
 * 这些用例防的是同一类静默降级：
 * - 显式 `live` 缺 key 或 STT 不对，却照样启动（用户听不到声音）
 * - 显式 `live` 仍把文本快车道的 key 留下，两条管道混跑
 * - 显式 `cascade` 被旧的 `OMNI_ANSWER=full` 偷偷改成发声
 * - 只读探针在不该挂的时候挂上，或者 cascade 下该挂的测量被关掉
 * - `VOICE_PIPELINE` 没写时，旧环境变量推断错边
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { resolveVoicePipeline, resolveVoicePipelineFromEnv } from '../src/pipeline-mode.ts';
import type { PipelinePlan, ResolvePipelineInput } from '../src/pipeline-mode.ts';

const LIVE_NOTE = '纯 live 模式：不加载文本级联快车道（FastLlmClient / PrefetchSlot 已禁用）';
const CASCADE_NOTE = '显式 VOICE_PIPELINE=cascade：忽略 OMNI_ANSWER，不接管发声';
const LIVE_KEY_ERROR = /VOICE_PIPELINE=live 需要 OMNI_API_KEY 或 DASHSCOPE_API_KEY/;

const EMPTY_CASCADE: PipelinePlan = {
  mode: 'cascade',
  useOmniPlayback: false,
  useOmniProbeOnly: false,
  useCascadeFastLane: false,
  cascadeKey: '',
  explicit: false,
  notes: [],
};

test('显式 live：DashScope key + qwen-realtime 得到完整计划', () => {
  const plan = resolveVoicePipeline({
    explicit: 'live',
    omniKey: 'dash-test-key',
    sttName: 'qwen-realtime',
  });
  assert.deepEqual(plan, {
    mode: 'live',
    useOmniPlayback: true,
    useOmniProbeOnly: false,
    useCascadeFastLane: false,
    cascadeKey: '',
    explicit: true,
    notes: [],
  });
});

test('显式 live 与快车道互斥：开着记说明，关着不记', () => {
  const withFast = resolveVoicePipeline({
    explicit: 'live',
    omniKey: 'dash-test-key',
    sttName: 'qwen-realtime',
    fastKey: 'fast-test-key',
    omniShadow: true,
    omniAnswer: 'full',
  });
  assert.equal(withFast.mode, 'live');
  assert.equal(withFast.useOmniPlayback, true);
  assert.equal(withFast.useOmniProbeOnly, false);
  assert.equal(withFast.useCascadeFastLane, false);
  assert.equal(withFast.cascadeKey, '');
  assert.equal(withFast.explicit, true);
  assert.deepEqual(withFast.notes, [LIVE_NOTE]);

  const fastOff = resolveVoicePipeline({
    explicit: 'live',
    omniKey: 'dash-test-key',
    sttName: 'qwen-realtime',
    fastOff: true,
    fastKey: 'fast-test-key',
  });
  assert.equal(fastOff.useCascadeFastLane, false);
  assert.equal(fastOff.cascadeKey, '');
  assert.deepEqual(fastOff.notes, []);
});

test('显式 live 缺 key 或空白 key 一律先报 key 错误', () => {
  const cases: ReadonlyArray<{ readonly label: string; readonly run: () => unknown }> = [
    {
      label: '显式 live 缺 key',
      run: () => resolveVoicePipeline({ explicit: 'live', sttName: 'qwen-realtime' }),
    },
    {
      label: '显式 live 空白 key',
      run: () => resolveVoicePipeline({ explicit: 'live', omniKey: '   ', sttName: 'qwen-realtime' }),
    },
    {
      label: '显式 live 缺 key 且 STT 不支持',
      run: () => resolveVoicePipeline({ explicit: 'live', sttName: 'aliyun' }),
    },
    {
      label: '推断 live 缺 key',
      run: () => resolveVoicePipeline({ omniShadow: true, omniAnswer: 'full' }),
    },
    {
      label: '环境显式 live 只有空白 DashScope key',
      run: () => resolveVoicePipelineFromEnv({
        VOICE_PIPELINE: 'live',
        DASHSCOPE_API_KEY: '   ',
      }),
    },
    {
      label: '环境显式 live 只有空白 OMNI_API_KEY',
      run: () => resolveVoicePipelineFromEnv({
        VOICE_PIPELINE: 'LIVE',
        OMNI_API_KEY: '   ',
        DASHSCOPE_API_KEY: 'dash-key',
      }, { sttName: 'qwen-realtime' }),
    },
    {
      label: '环境推断 live 缺 key',
      run: () => resolveVoicePipelineFromEnv({
        OMNI_SHADOW: '1',
        OMNI_ANSWER: 'full',
      }),
    },
  ];
  for (const { label, run } of cases) {
    assert.throws(run, LIVE_KEY_ERROR, label);
  }
});

test('显式 live 的 STT 必须支持手动封段，插件能力位优先于名字', () => {
  assert.throws(
    () => resolveVoicePipeline({
      explicit: 'live',
      omniKey: 'dash-test-key',
      sttName: 'aliyun',
    }),
    /VOICE_PIPELINE=live 需要支持手动封段的 STT.*当前是 aliyun/,
  );

  const accepted: ReadonlyArray<{ readonly label: string; readonly input: ResolvePipelineInput }> = [
    {
      label: '内置 openai-realtime',
      input: { explicit: 'live', omniKey: 'openai-test-key', sttName: 'openai-realtime' },
    },
    {
      label: '插件能力位 true',
      input: {
        explicit: 'live',
        omniKey: 'custom-key',
        sttName: './my-manual-asr.mjs',
        sttSupportsManualEndpoint: true,
      },
    },
    {
      label: '未传 sttName',
      input: { explicit: 'live', omniKey: 'dash-test-key' },
    },
  ];
  for (const { label, input } of accepted) {
    const plan = resolveVoicePipeline(input);
    assert.equal(plan.mode, 'live', label);
    assert.equal(plan.useOmniPlayback, true, label);
  }

  assert.throws(
    () => resolveVoicePipeline({
      explicit: 'live',
      omniKey: 'dash-test-key',
      sttName: 'qwen-realtime',
      sttSupportsManualEndpoint: false,
    }),
    /当前是 qwen-realtime/,
  );
});

test('strict: false 允许离线测试在没有 key 或 STT 不合规时走 live', () => {
  const plan = resolveVoicePipeline({ explicit: 'live', strict: false });
  assert.deepEqual(plan, {
    mode: 'live',
    useOmniPlayback: true,
    useOmniProbeOnly: false,
    useCascadeFastLane: false,
    cascadeKey: '',
    explicit: true,
    notes: [],
  });

  const wrongStt = resolveVoicePipeline({
    explicit: 'live',
    strict: false,
    sttName: 'aliyun',
  });
  assert.equal(wrongStt.mode, 'live');
  assert.equal(wrongStt.useOmniPlayback, true);
  assert.equal(wrongStt.explicit, true);
});

test('显式 cascade：有 fastKey 且未关闭时启用快车道', () => {
  const plan = resolveVoicePipeline({
    explicit: 'cascade',
    fastKey: 'fast-test-key',
  });
  assert.deepEqual(plan, {
    mode: 'cascade',
    useOmniPlayback: false,
    useOmniProbeOnly: false,
    useCascadeFastLane: true,
    cascadeKey: 'fast-test-key',
    explicit: true,
    notes: [],
  });
});

test('显式 cascade 忽略 OMNI_ANSWER=full，不接管发声', () => {
  const plan = resolveVoicePipeline({
    explicit: 'cascade',
    omniShadow: true,
    omniAnswer: 'full',
    omniKey: 'dash-test-key',
    sttName: 'qwen-realtime',
    fastKey: 'fast-test-key',
  });
  assert.deepEqual(plan, {
    mode: 'cascade',
    useOmniPlayback: false,
    useOmniProbeOnly: false,
    useCascadeFastLane: true,
    cascadeKey: 'fast-test-key',
    explicit: true,
    notes: [CASCADE_NOTE],
  });
});

test('显式 cascade 在 OMNI_ANSWER=off 时仍可挂只读探针', () => {
  const plan = resolveVoicePipeline({
    explicit: 'cascade',
    omniShadow: true,
    omniAnswer: 'off',
    omniKey: 'dash-test-key',
    sttName: 'qwen-realtime',
    fastKey: 'fast-test-key',
  });
  assert.deepEqual(plan, {
    mode: 'cascade',
    useOmniPlayback: false,
    useOmniProbeOnly: true,
    useCascadeFastLane: true,
    cascadeKey: 'fast-test-key',
    explicit: true,
    notes: [],
  });
});

test('只读探针缺影子、缺 key，或 STT 不是 qwen-realtime 时不挂', () => {
  const noShadow = resolveVoicePipeline({
    explicit: 'cascade',
    omniAnswer: 'off',
    omniKey: 'dash-test-key',
    sttName: 'qwen-realtime',
  });
  assert.equal(noShadow.useOmniProbeOnly, false);

  const noKey = resolveVoicePipeline({
    explicit: 'cascade',
    omniShadow: true,
    omniAnswer: 'off',
    sttName: 'qwen-realtime',
  });
  assert.equal(noKey.useOmniProbeOnly, false);

  const blankKey = resolveVoicePipeline({
    explicit: 'cascade',
    omniShadow: true,
    omniAnswer: 'off',
    omniKey: '   ',
    sttName: 'qwen-realtime',
  });
  assert.equal(blankKey.useOmniProbeOnly, false);

  const wrongStt = resolveVoicePipeline({
    explicit: 'cascade',
    omniShadow: true,
    omniAnswer: 'off',
    omniKey: 'dash-test-key',
    sttName: 'aliyun',
  });
  assert.equal(wrongStt.useOmniProbeOnly, false);
  assert.equal(wrongStt.useOmniPlayback, false);
});

test('cascade 在 fastOff、空 key 或空白 key 时不开快车道，key 会 trim', () => {
  const closed = resolveVoicePipeline({
    explicit: 'cascade',
    fastOff: true,
    fastKey: 'fast-test-key',
  });
  assert.equal(closed.mode, 'cascade');
  assert.equal(closed.useOmniPlayback, false);
  assert.equal(closed.useCascadeFastLane, false);
  assert.equal(closed.cascadeKey, '');

  for (const fastKey of ['', '   ']) {
    const plan = resolveVoicePipeline({ explicit: 'cascade', fastKey });
    assert.equal(plan.useCascadeFastLane, false, fastKey);
    assert.equal(plan.cascadeKey, '', fastKey);
  }

  const trimmed = resolveVoicePipeline({
    explicit: 'cascade',
    fastKey: '  fast-test-key  ',
  });
  assert.equal(trimmed.useCascadeFastLane, true);
  assert.equal(trimmed.cascadeKey, 'fast-test-key');
});

test('无效的 VOICE_PIPELINE 直接失败', () => {
  for (const explicit of ['hybrid', 'omni', ' hybrid ']) {
    assert.throws(
      () => resolveVoicePipeline({ explicit, omniKey: 'dash-test-key', fastKey: 'fast-test-key' }),
      new RegExp(`VOICE_PIPELINE 无效值 "${explicit}"：只允许 "live" 或 "cascade"`),
      explicit,
    );
  }
});

test('未设 VOICE_PIPELINE：影子 + full 推断 live，clip 是 full 的向后兼容别名', () => {
  const expected: PipelinePlan = {
    mode: 'live',
    useOmniPlayback: true,
    useOmniProbeOnly: false,
    useCascadeFastLane: false,
    cascadeKey: '',
    explicit: false,
    notes: [],
  };
  for (const omniAnswer of ['full', 'clip'] as const) {
    const plan = resolveVoicePipeline({
      omniShadow: true,
      omniAnswer,
      omniKey: 'dash-test-key',
      sttName: 'qwen-realtime',
    });
    assert.deepEqual(plan, expected, omniAnswer);
  }
});

test('推断出来的 live 同样不加载快车道', () => {
  const plan = resolveVoicePipeline({
    omniShadow: true,
    omniAnswer: 'full',
    omniKey: 'dash-test-key',
    sttName: 'qwen-realtime',
    fastKey: 'fast-test-key',
  });
  assert.equal(plan.mode, 'live');
  assert.equal(plan.explicit, false);
  assert.equal(plan.useCascadeFastLane, false);
  assert.equal(plan.cascadeKey, '');
  assert.deepEqual(plan.notes, [LIVE_NOTE]);
});

test('未设 VOICE_PIPELINE：影子 + off（或没写）推断 cascade，并挂只读探针', () => {
  const off = resolveVoicePipeline({
    omniShadow: true,
    omniAnswer: 'off',
    omniKey: 'dash-test-key',
    sttName: 'qwen-realtime',
  });
  assert.deepEqual(off, {
    mode: 'cascade',
    useOmniPlayback: false,
    useOmniProbeOnly: true,
    useCascadeFastLane: false,
    cascadeKey: '',
    explicit: false,
    notes: [],
  });

  const missingAnswer = resolveVoicePipeline({
    omniShadow: true,
    omniKey: 'dash-test-key',
  });
  assert.equal(missingAnswer.mode, 'cascade');
  assert.equal(missingAnswer.explicit, false);
  assert.equal(missingAnswer.useOmniPlayback, false);
  assert.equal(missingAnswer.useOmniProbeOnly, true);

  assert.deepEqual(resolveVoicePipeline({}), EMPTY_CASCADE);
  assert.deepEqual(resolveVoicePipeline({ explicit: '' }), EMPTY_CASCADE);
  assert.deepEqual(resolveVoicePipeline({ explicit: '   ' }), EMPTY_CASCADE);
});

test('resolveVoicePipelineFromEnv：显式 live 吃大小写、空白，并丢掉快车道 key', () => {
  const plan = resolveVoicePipelineFromEnv({
    VOICE_PIPELINE: '  LiVe ',
    DASHSCOPE_API_KEY: '  dash-key  ',
    FAST_LANE_API_KEY: '  fast-key  ',
    DEEPSEEK_API_KEY: 'deep-key',
    OMNI_SHADOW: '1',
    OMNI_ANSWER: 'full',
  }, { sttName: 'qwen-realtime' });
  assert.deepEqual(plan, {
    mode: 'live',
    useOmniPlayback: true,
    useOmniProbeOnly: false,
    useCascadeFastLane: false,
    cascadeKey: '',
    explicit: true,
    notes: [LIVE_NOTE],
  });
});

test('resolveVoicePipelineFromEnv：未写 VOICE_PIPELINE 时按旧档位推断', () => {
  const live = resolveVoicePipelineFromEnv({
    OMNI_SHADOW: '1',
    OMNI_ANSWER: '  FuLl ',
    DASHSCOPE_API_KEY: '  dash-key  ',
    FAST_LANE_API_KEY: ' fast-key ',
  }, { sttName: 'qwen-realtime' });
  assert.equal(live.mode, 'live');
  assert.equal(live.explicit, false);
  assert.equal(live.useOmniPlayback, true);
  assert.equal(live.useOmniProbeOnly, false);
  assert.equal(live.useCascadeFastLane, false);
  assert.equal(live.cascadeKey, '');
  assert.deepEqual(live.notes, [LIVE_NOTE]);

  const probe = resolveVoicePipelineFromEnv({
    OMNI_SHADOW: '1',
    OMNI_ANSWER: '  OFF ',
    OMNI_API_KEY: '  omni-key  ',
    DEEPSEEK_API_KEY: '  deep-key  ',
  }, { sttName: 'qwen-realtime' });
  assert.deepEqual(probe, {
    mode: 'cascade',
    useOmniPlayback: false,
    useOmniProbeOnly: true,
    useCascadeFastLane: true,
    cascadeKey: 'deep-key',
    explicit: false,
    notes: [],
  });

  assert.deepEqual(resolveVoicePipelineFromEnv({}), EMPTY_CASCADE);
  assert.deepEqual(resolveVoicePipelineFromEnv({ VOICE_PIPELINE: '   ' }), EMPTY_CASCADE);
});

test('resolveVoicePipelineFromEnv：live key 支持 OMNI/DASH、LIVE_API_KEY 与 OpenAI 方言', () => {
  const omni = resolveVoicePipelineFromEnv({
    VOICE_PIPELINE: 'live',
    OMNI_API_KEY: 'omni-key',
  }, { sttName: 'qwen-realtime' });
  assert.equal(omni.mode, 'live');
  assert.equal(omni.useOmniPlayback, true);

  const dash = resolveVoicePipelineFromEnv({
    VOICE_PIPELINE: 'live',
    DASHSCOPE_API_KEY: 'dash-key',
  }, { sttName: 'qwen-realtime' });
  assert.equal(dash.mode, 'live');
  assert.equal(dash.useOmniPlayback, true);

  const neutral = resolveVoicePipelineFromEnv(
    { VOICE_PIPELINE: 'live', LIVE_API_KEY: '  live-key  ' },
    { sttName: 'openai-realtime' },
  );
  assert.equal(neutral.mode, 'live');
  assert.equal(neutral.useOmniPlayback, true);

  const openAi = resolveVoicePipelineFromEnv(
    { VOICE_PIPELINE: 'live', LIVE_DIALECT: 'openai-ga', OPENAI_API_KEY: 'sk-openai-test' },
    { sttName: 'openai-realtime' },
  );
  assert.equal(openAi.mode, 'live');
  assert.equal(openAi.useOmniPlayback, true);

  assert.throws(
    () => resolveVoicePipelineFromEnv(
      { VOICE_PIPELINE: 'live', OPENAI_API_KEY: 'sk-openai-test' },
      { sttName: 'qwen-realtime' },
    ),
    LIVE_KEY_ERROR,
  );

  const probe = resolveVoicePipelineFromEnv(
    { OMNI_SHADOW: '1', OMNI_ANSWER: 'off', LIVE_API_KEY: 'k' },
    { sttName: './custom-asr.mjs', sttSupportsManualEndpoint: true },
  );
  assert.equal(probe.useOmniProbeOnly, true);
});

test('resolveVoicePipelineFromEnv：快车道 key 优先级与 FAST_LANE 开关', () => {
  const preferred = resolveVoicePipelineFromEnv({
    VOICE_PIPELINE: 'cascade',
    FAST_LANE_API_KEY: '  fast-key  ',
    DEEPSEEK_API_KEY: 'deep-key',
  });
  assert.equal(preferred.useCascadeFastLane, true);
  assert.equal(preferred.cascadeKey, 'fast-key');

  const fallback = resolveVoicePipelineFromEnv({
    VOICE_PIPELINE: 'CASCADE',
    DEEPSEEK_API_KEY: '  deep-key  ',
  });
  assert.equal(fallback.mode, 'cascade');
  assert.equal(fallback.explicit, true);
  assert.equal(fallback.cascadeKey, 'deep-key');

  const blank = resolveVoicePipelineFromEnv({
    VOICE_PIPELINE: 'cascade',
    FAST_LANE_API_KEY: '   ',
    DEEPSEEK_API_KEY: 'deep-key',
  });
  assert.equal(blank.useCascadeFastLane, false);
  assert.equal(blank.cascadeKey, '');

  const off = resolveVoicePipelineFromEnv({
    VOICE_PIPELINE: 'cascade',
    FAST_LANE: '0',
    FAST_LANE_API_KEY: 'fast-key',
    OMNI_SHADOW: '1',
    OMNI_ANSWER: 'off',
    DASHSCOPE_API_KEY: 'dash-key',
  }, { sttName: 'qwen-realtime' });
  assert.equal(off.mode, 'cascade');
  assert.equal(off.useCascadeFastLane, false);
  assert.equal(off.cascadeKey, '');
  assert.equal(off.useOmniProbeOnly, true);
  assert.equal(off.useOmniPlayback, false);

  const on = resolveVoicePipelineFromEnv({
    VOICE_PIPELINE: 'cascade',
    FAST_LANE: 'false',
    FAST_LANE_API_KEY: 'fast-key',
  });
  assert.equal(on.useCascadeFastLane, true);
  assert.equal(on.cascadeKey, 'fast-key');
});

test('resolveVoicePipelineFromEnv：OMNI_SHADOW 只有精确的 1 才算开', () => {
  const ignored = resolveVoicePipelineFromEnv({
    OMNI_SHADOW: 'true',
    OMNI_ANSWER: 'full',
    DASHSCOPE_API_KEY: 'dash-key',
  }, { sttName: 'qwen-realtime' });
  assert.equal(ignored.mode, 'cascade');
  assert.equal(ignored.explicit, false);
  assert.equal(ignored.useOmniPlayback, false);
  assert.equal(ignored.useOmniProbeOnly, false);

  const spaced = resolveVoicePipelineFromEnv({
    OMNI_SHADOW: ' 1',
    OMNI_ANSWER: 'off',
    OMNI_API_KEY: 'omni-key',
  }, { sttName: 'qwen-realtime' });
  assert.equal(spaced.useOmniProbeOnly, false);
});

test('resolveVoicePipelineFromEnv：无效值、strict 与 sttName 照原样往下传', () => {
  assert.throws(
    () => resolveVoicePipelineFromEnv({ VOICE_PIPELINE: 'hybrid' }),
    /VOICE_PIPELINE 无效值 "hybrid"：只允许 "live" 或 "cascade"/,
  );
  assert.throws(
    () => resolveVoicePipelineFromEnv({ VOICE_PIPELINE: 'omni' }),
    /VOICE_PIPELINE 无效值 "omni"/,
  );

  const offline = resolveVoicePipelineFromEnv(
    { VOICE_PIPELINE: 'live' },
    { strict: false, sttName: 'aliyun' },
  );
  assert.equal(offline.mode, 'live');
  assert.equal(offline.explicit, true);
  assert.equal(offline.useOmniPlayback, true);

  assert.throws(
    () => resolveVoicePipelineFromEnv(
      { VOICE_PIPELINE: 'live', DASHSCOPE_API_KEY: 'dash-key' },
      { sttName: 'aliyun' },
    ),
    /当前是 aliyun/,
  );
});
