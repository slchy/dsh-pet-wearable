/**
 * 跟服务端说话的纯定义：采样率、截断、人设拼装、唯一工具。
 * 这里没有连接，也没有在途回复。
 */
import { OMNI_SHORT_INSTRUCTIONS } from '../persona.ts';
import {
  buildRealtimeHeaders,
  buildRealtimeResponseCreate,
  buildRealtimeWsUrl,
  realtimeLiveDefaults,
  resolveRealtimeDialect,
  type RealtimeDialect,
} from '../realtime-dialect.ts';

import type { RealtimeResponseDoneEvent } from './types.ts';

export {
  buildRealtimeHeaders,
  buildRealtimeResponseCreate,
  buildRealtimeWsUrl,
  realtimeLiveDefaults,
  resolveRealtimeDialect,
  type RealtimeDialect,
};

/** 上行格式：与 `UplinkPipeline` 一致（16 kHz / 单声道 / s16le） */
export const UPSTREAM_RATE = 16_000;
export const BYTES_PER_MILLISECOND = (UPSTREAM_RATE * 2) / 1000;
/** omni 输出固定按 24 kHz 声明（见 `session.update` 的 `audio.output.format`） */
export const DOWNSTREAM_RATE = 24_000;

export const DEFAULT_URL = 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime';
export const DEFAULT_MODEL = 'qwen3.8-omni-flash-realtime';

/**
 * 输出必须短，而且**必须是助手人格**。
 *
 * 实测：写成「你是一个语音助手的**旁路探针**」时，挂着 tools 的模型会连着 3/3
 * 把闲聊判成工具调用（零音频）—— 措辞里的「探针」比工具描述更能决定它怎么选。
 * 所以这里就是线上助手该说的话，不做调试人格。
 */
export const DEFAULT_INSTRUCTIONS =
  // **模糊，不要精确**。原来是「只回一句话，不超过 20 个字，不要解释、不要列举、不要反问」——
  // 全是形式约束、一句都没提事实。真机 20261122-235949 里 7 轮事实题全部编造
  // （「黄仁勋」被答成「他作品多元，常探讨人性与科技」），而且 0/7 次委派：
  // 在「必须简短」的压力下，编一句 14 个字的话是成本最低的解。
  // 换成不设数字、只给态度的说法，把「拿不准就别硬猜」留成它自己的判断。
  // 后半句是 2026-11-23 05:14 加的：第 9 轮它先把「《骑猪之神》讲个普通人带猪冒险」
  // 编了 4.96 s 播出去，**然后**才调用工具转交 dsh，用户听到的是两段互不相干的回答。
  // 原来的「拿不准就交给能查的人」没挡住这种「先猜一句再转交」。
  //
  // 「回执要短、别先讲答案」**不写在这里**：§10.1 的探针结论是"写哪儿比写什么重要" ——
  // 同一句话写进 `instructions` 照样 0 ms 应声，写进工具描述才 4/4 生效。
  // 那条纪律在 `DELEGATE_TOOL.description` 里。
  // 正文**只有一份**：`persona.ts` 的 `OMNI_SHORT_INSTRUCTIONS`（快车道用同一个身份）。
  // 这里的注释是它为什么长成这样，改正文去 `persona.ts`。
  OMNI_SHORT_INSTRUCTIONS;

/** `seal()` 之后、下一次有声之前，最多留多少音频（防软起音被吞） */
export const DEFAULT_RING_MS = 150;

/** 回注进 omni 上下文的文本上限（字）。委派轮的答案动辄几百字，整段塞进去只是烧 token */
export const MAX_INJECT_CHARS = 200;
/**
 * 建连时写进 `instructions` 的长期记忆上限（字）。
 *
 * 只截这一次：热路径不再读盘。上限就是 600，截断不加省略号，
 * 否则会多出一个字。
 */
export const MAX_STATIC_MEMORY_CHARS = 600;

/** 按**字符**截断（中文一个字一个 token 量级，`String.length` 对代理对也不至于切坏） */
export function clipText(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

/**
 * 静态事实：空白当没有。超长按字符截断，**不加省略号**（上限不能再多一个字）。
 */
export function boundedFact(text: string | undefined, maxChars: number): string {
  const trimmed = text?.trim() ?? '';
  if (trimmed === '') {
    return '';
  }
  return trimmed.length <= maxChars ? trimmed : trimmed.slice(0, maxChars);
}

/**
 * 「先说一句、再调工具」这一句，挂在**工具描述**里而不是 `instructions` 里。
 *
 * 委派轮 dsh 要十几秒，中间必须有个人应一声；而那个声音**只能是 omni 自己**：
 * 换一条链路合成回执就是两句不同的嗓子接在一起。所以不去预录回执，
 * 直接让它在同一个 response 里先说一句、再发 `tool_call`。
 *
 * 实测（`tmp/omni-probe/tool-leadin*.mjs`，真服务 24 格）：
 * - 现状（描述里不提应声）→ `tool_call` + **0 ms 音频**，一整轮没有声音，必须靠回执补
 * - 这句写进 `instructions` → 照样 0 ms。**写哪儿比写什么重要**
 * - 这句写进工具描述 → 4/4 都先出声（1.36 / 1.84 / 1.92 / 2.32 s），再叠上面两轮 = 6/6
 * - 收得更紧（「六个字以内 + 不要说要查什么」）→ 掉到 2/4。**收紧会把应声整个压没**
 *
 * 顺序是 `function_call_arguments` 先到、`audio.delta` 后到，但两者都在同一个
 * `response.done` 里收尾 —— 所以 `claim()` 的读端照常把音频读完，读完再看
 * `delegateReason()`，两边都不缺。
 */
export const LEAD_IN_CLAUSE = '调用之前先用一句话应一声（八个字以内）。';

/**
 * 应声之后**不许先讲答案**。
 *
 * 2026-11-23 15:2x 真机第 8/9 轮：它先念了 2.2 s / 3.4 s 的正文（讲这本书、讲机器配置），
 * **然后**才调工具，于是同一条内容被 dsh 又说了一遍 —— 用户听两遍。
 *
 * 为什么把话说在这里而不是 `instructions`：§10.1 的探针结论是「写哪儿比写什么重要」，
 * 同一句写进 `instructions` 拿到 0 ms 应声（等于没说）。所以纪律跟着
 * {@link LEAD_IN_CLAUSE} 一起活在工具描述里。
 *
 * 只补**内容**约束（讲不讲正文），不收紧**长度**约束 —— 实测「六个字以内」那种收紧会让
 * 应声整个消失（2/4→0）。
 */
export const NO_PREVIEW_CLAUSE = '应声之后不要先讲答案，答案由接手的人回来说。';

/**
 * 从 `function_call_arguments.done` 里取 `request`。
 *
 * 容错到底：参数可能是 JSON 字符串、对象，也可能是半截；取不到就返回 `null`，
 * 调用方退回 ASR 原话。**绝不让一个解析错误把整轮委派搞砸**。
 */
export function parseDelegateRequest(args: unknown): string | null {
  let parsed: unknown = args;
  if (typeof args === 'string') {
    try {
      parsed = JSON.parse(args);
    } catch {
      return null;
    }
  }
  if (parsed === null || typeof parsed !== 'object') {
    return null;
  }
  const request = (parsed as { request?: unknown }).request;
  if (typeof request !== 'string') {
    return null;
  }
  const trimmed = request.trim();
  return trimmed === '' ? null : trimmed;
}

/**
 * 唯一的工具：把这一轮转给 dsh。
 *
 * 边界按问题领域划，不完全靠小模型自己判断「我听没听清」。
 * 动作、读设备、长期记忆，以及用户明确下令的备忘/提醒（「记一下」「提醒我」）走这里。
 * 只是随口提到开会、时间或心情，没有让你记下或提醒，不要调。
 *
 * 专名也必须走这里：用户专门追问某部具体书籍、电影、作品、论文或专有名词是什么、
 * 讲了什么、由谁创作；听不清或不确定的冷门专名；用户指出你说错、需要核实。
 * 真机把《其主之声》听岔后硬编成另一部作品，既不委派也不承认不认识。
 *
 * 本机 / 代码 / 项目 / 新闻这一整片也归这里（2026-11-27 加）：真机问「本机活跃开发的
 * 项目」「今天发生了哪些新闻」「插件生态怎么样」，omni 凭印象硬答；用户明说
 * 「去看看那个任务还在跑没有」，它不调工具，直接编「我看了一下，确实已经失败了」。
 * 所以描述里要同时写清三件事：**哪些必须查**、**用户纠正/质疑必须查**、
 * **不许假装查过**。但「不调用」的范围也要写死，否则会把「你看过星球大战没」
 * 一起卷进去。
 *
 * 普通闲聊、情绪安慰、讲笑话、问你的看法（「你看过星球大战没」）和常见生活常识
 * （水的沸点、日常聊天）是 omni 自己的活。绝不要把听岔的音节脑补成另一部书名来硬答。
 *
 * **仍然不能写成宽泛的「查询实时信息」**：实测那几个字会把
 * 「他还写过哪些作品？」判成检索 → 直接调工具、零音频、整轮报废。
 *
 * 最后两句是委派轮回执的来源。见 {@link LEAD_IN_CLAUSE}、{@link NO_PREVIEW_CLAUSE}。
 */
export const DELEGATE_TOOL = {
  type: 'function',
  name: 'delegate_to_assistant',
  description:
    '在以下情况调用：需要实际动手或读取设备数据（开关设备/拍照/发消息/查电脑文件或跑命令/读电量、位置或已有日程），'
    + '或者用户要挂断、结束对话、退出语音、道别并断开连接（「挂断」「不聊了」「退出对话」「结束吧」「再见」且意思是不再聊了）：'
    + '必须调用本工具，由 dsh 执行 end_session 真正挂断，不要只口头回一句拜拜就把连接留着；'
    + '外部业务、订单和账户的修改、取消、退订、退货、换货、退款、改签，以及订单、物流、快递、账单的查询，也算实际动手：'
    + '必须调用本工具交给 dsh 去办，不要未调用本工具就口头答应「这就帮你改/查/处理」，'
    + '也不要只说「已经处理好了」而其实没有转交；'
    + '或者用户明确要你记住、写下备忘、写入日程、设定提醒（「记一下」「记下来」「提醒我」「定个提醒」这种下令）。'
    + '需要翻查提示词里没有的更早长期记忆；'
    + '凡是需要检索核实的事实都算：本机、电脑、工作区、代码、项目、仓库、日志、构建、测试、命令，'
    + '以及新闻、外部技术动态、技术框架、模型能力或版本参数 —— 这些不许凭印象回答，必须调用。'
    + '用户明确发问追查某部具体书籍、电影、作品、论文或专有名词是什么、讲了什么、由谁创作，'
    + '以及听不清/不确定的冷门书名、影名、人名、专有名词，或用户指出你说错、需要核实查证时，必须调用。'
    + '用户要求按顺序核对多项考据、档案或资料清单时，也必须调用本工具交给 dsh 逐项核实，不要凭印象列清单。'
    + '用户纠正或质疑你（「我说的是…」「不对」「错了」「你听错了」「你搞错了」），'
    + '或者让你用工具去看看、核实任务状态时，必须调用。'
    + '严禁假装已经查过，也不要声称「我看了一下」；拿不准时宁可委派，也不要自信硬答。'
    + '不调用只限这几种：普通闲聊、情绪安慰、讲笑话、问你的看法（例如「你看过星球大战没」）、'
    + '常见生活常识（例如水的沸点、日常聊天），'
    + '以及提示词已有记忆能直接答出的问题（例如用户姓什么/养什么猫）——这些都自己回答；'
    + '用户只是陈述分享买到的书、聊剧情，或随口提到开会、时间或心情，没有让你去查、记下或提醒，也不要调用。'
    + '绝不要把听岔的音节脑补成另一部书名、电影或概念来硬答。'
    + LEAD_IN_CLAUSE
    + NO_PREVIEW_CLAUSE,
  parameters: {
    type: 'object',
    properties: {
      request: {
        type: 'string',
        description:
          '把用户要你做的事**写清楚**（一句话，用他的口吻）：做什么、对象是谁。'
          + '数字、名字、书名、路径、设备名**原样照抄**，不要概括、不要改写、不要补全。'
          + '如果用户是在质疑或纠正刚才的话，如实写清要核实什么，不要擅自换话题；'
          + '他原话里的发音词或争议词也要保留（哪怕听着像听错了），方便后台结合上下文纠偏。',
      },
      reason: { type: 'string', description: '为什么转交（一句话）' },
    },
    required: ['request', 'reason'],
  },
} as const;

/**
 * 建连提示词。基础人设保持原样；日期和长期记忆只在非空时各追加一块事实。
 * 单槽动态事实非空时再追加在最后。它为空时，结果与原来逐字相同。
 *
 * 这里**不放任何「要不要调工具」的暗示**。决定权在 {@link DELEGATE_TOOL}，不在提示词。
 */
export function composeInstructions(input: {
  readonly instructions?: string;
  readonly clock?: string;
  readonly memoryContext?: string;
  readonly dynamicContext?: string;
}): string {
  const base = input.instructions ?? DEFAULT_INSTRUCTIONS;
  const clock = input.clock?.trim() ?? '';
  const memory = boundedFact(input.memoryContext, MAX_STATIC_MEMORY_CHARS);
  let instructions = base;
  if (clock !== '') {
    instructions += `\n\n【当前日期参考】\n${clock}`;
  }
  if (memory !== '') {
    instructions += `\n\n【关于哥的已知长期记忆（仅供如实回答，不要主动复述）】\n${memory}`;
  }
  const dynamic = input.dynamicContext?.trim() ?? '';
  if (dynamic !== '') {
    instructions += `\n\n${dynamic}`;
  }
  return instructions;
}

export const CANCEL_TASK_TOOL = {
  type: 'function',
  name: 'cancel_background_task',
  description:
    '当后台同时有两条及以上正在运行的任务、且用户明确指代要取消其中某一条或某几条（保留其他任务）时调用。'
    + '传入要取消的任务 ID（从动态上下文的「任务 <taskId>」读取）；禁止在只有一个任务或用户说全部取消时调用。',
  parameters: {
    type: 'object',
    properties: {
      task_id: {
        type: 'string',
        description: '要取消的单个后台任务 ID。',
      },
      task_ids: {
        type: 'array',
        items: { type: 'string' },
        description: '需要一次取消多条指定后台任务时的任务 ID 列表。',
      },
      reason: {
        type: 'string',
        description: '取消原因（可选）。',
      },
    },
  },
} as const;

/**
 * 解析 `cancel_background_task` 的参数。
 *
 * 容错与 {@link parseDelegateRequest} 同口径：JSON 字符串、对象都吃；非法输入、
 * 非对象、取不到任何非空任务 ID 返回 `null`。`task_id` 与 `task_ids` 合并，
 * 逐项 `trim()`、过滤空串、保序去重。`reason` 为空串时不带该字段。
 */
export function parseCancelTaskCall(
  raw: unknown,
): { readonly taskIds: readonly string[]; readonly reason?: string } | null {
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as {
    readonly task_id?: unknown;
    readonly task_ids?: unknown;
    readonly reason?: unknown;
  };
  const taskIds: string[] = [];
  const push = (value: unknown): void => {
    if (typeof value !== 'string') {
      return;
    }
    const taskId = value.trim();
    if (taskId !== '' && !taskIds.includes(taskId)) {
      taskIds.push(taskId);
    }
  };
  push(record.task_id);
  if (Array.isArray(record.task_ids)) {
    for (const value of record.task_ids) {
      push(value);
    }
  } else {
    push(record.task_ids);
  }
  if (taskIds.length === 0) {
    return null;
  }
  const reason = typeof record.reason === 'string' ? record.reason.trim() : '';
  return reason === '' ? { taskIds } : { taskIds, reason };
}

export interface SessionUpdateInput {
  readonly instructions: string;
  readonly asrLanguage?: string;
  readonly asrCorpusText?: string;
  readonly serve: boolean;
  /** 仅当显式启用时才向会话下发 `cancel_background_task` 工具；缺省保持仅 `[DELEGATE_TOOL]`。 */
  readonly enableCancelTool?: boolean;
  /** 协议方言；缺省 `'dashscope'`，保证旧报文逐字一致。 */
  readonly dialect?: RealtimeDialect;
  /** 输出音色（如 OpenAI `alloy`/`verse`/`marin` 或 DashScope 自定义音色）；空白不传。 */
  readonly voice?: string;
  /** 覆盖内置输入音频转写模型名；空白用当前方言默认。 */
  readonly asrModel?: string;
}

/**
 * 整份 `session.update`。DashScope 的局部 update 会把 `turn_detection` 或 `tools`
 * 重置掉，所以动态事实刷新也发这一份，不能只补 instructions。
 */
export function buildSessionUpdate(input: SessionUpdateInput): Record<string, unknown> {
  const dialect = input.dialect ?? 'dashscope';
  const defaults = realtimeLiveDefaults(dialect);
  const lang = input.asrLanguage;
  const corpus = input.asrCorpusText;
  const voice = input.voice?.trim() ?? '';
  const asrModel = input.asrModel?.trim() || defaults.asrModel;
  // 缺省 / false 保持与既有报文逐字一致：只有委派工具，长度 1；三种方言同一口径。
  const tools = input.enableCancelTool === true
    ? [DELEGATE_TOOL, CANCEL_TASK_TOOL]
    : [DELEGATE_TOOL];

  if (dialect === 'openai-beta') {
    const transcription: Record<string, unknown> = {
      model: asrModel,
    };
    if (lang) {
      transcription['language'] = lang;
    }
    if (corpus) {
      transcription['prompt'] = corpus;
    }
    const session: Record<string, unknown> = {
      modalities: ['text', 'audio'],
      instructions: input.instructions,
      ...(voice !== '' ? { voice } : {}),
      input_audio_format: 'pcm16',
      output_audio_format: 'pcm16',
      turn_detection: null,
      input_audio_transcription: transcription,
    };
    if (input.serve) {
      session['tools'] = tools;
      session['tool_choice'] = 'auto';
    }
    return { type: 'session.update', session };
  }

  if (dialect === 'openai-ga') {
    const transcription: Record<string, unknown> = {
      model: asrModel,
    };
    if (lang) {
      transcription['language'] = lang;
    }
    if (corpus) {
      transcription['prompt'] = corpus;
    }
    const outputAudio: Record<string, unknown> = {
      format: { type: 'audio/pcm', rate: DOWNSTREAM_RATE },
    };
    if (voice !== '') {
      outputAudio['voice'] = voice;
    }
    const session: Record<string, unknown> = {
      type: 'realtime',
      output_modalities: ['audio'],
      instructions: input.instructions,
      audio: {
        input: {
          format: { type: 'audio/pcm', rate: defaults.inputRate },
          transcription,
          turn_detection: null,
        },
        output: outputAudio,
      },
    };
    if (input.serve) {
      session['tools'] = tools;
      session['tool_choice'] = 'auto';
    }
    return { type: 'session.update', session };
  }

  const transcription: Record<string, unknown> = {
    model: asrModel,
  };
  if (lang) {
    transcription['language'] = lang;
  }
  if (corpus) {
    transcription['corpus'] = { text: corpus };
  }
  const session: Record<string, unknown> = {
    modalities: ['text', 'audio'],
    // **不要**在 instructions 里加任何「要不要调工具」的暗示。实测：多加一句
    // 「如果决定调用工具，直接调用，不要先说任何过渡语」之后，闲聊会 3/3
    // 被判成工具调用（零音频）。决定权在工具描述，不在提示词。
    instructions: input.instructions,
    ...(voice !== '' ? { voice } : {}),
    turn_detection: null,
    audio: {
      input: {
        format: {
          type: 'pcm',
          sample_rate: UPSTREAM_RATE,
          sample_format: 's16le',
          channels: 1,
          packing: 'interleaved',
          channel_layout: 'mono',
        },
      },
      output: { format: { type: 'pcm', sample_rate: DOWNSTREAM_RATE } },
    },
    input_audio_transcription: transcription,
  };
  if (input.serve) {
    session['tools'] = tools;
    session['tool_choice'] = 'auto';
  }
  return { type: 'session.update', session };
}

/** 一条 `response.done` 里所有助手项和 `function_call` 项的 id（`conversation.item.delete` 要它） */
export function assistantItemIds(ev: RealtimeResponseDoneEvent): string[] {
  const output = ev.response?.output ?? [];
  const ids = output
    .filter((it) =>
      (it.role === 'assistant' || it.type === 'function_call')
      && typeof it.id === 'string'
      && it.id !== '')
    .map((it) => it.id as string);
  return [...new Set(ids)];
}

/** base64 长度 → 字节数（不解码，省一次分配） */
export function base64Bytes(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  const pad = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0;
  return Math.floor((text.length * 3) / 4) - pad;
}
