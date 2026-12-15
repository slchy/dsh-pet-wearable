/**
 * 代码层短人设的**唯一导出源**。
 *
 * <h2>它和 `mcp/profile.cordis.yml` 的分工</h2>
 *
 * 人设长文本只有一份：`mcp/profile.cordis.yml` 的 `personaPrefix`，由 dsh 作为
 * **系统提示词**注入 dsh 会话（见 `AGENTS.md`「人设提示词只有一份」）。那份是主对话
 * 的完整人格，含【听岔了怎么办】【怎么干活】这些只有 dsh 才用得上的规则。
 *
 * 但另有两条链路不走 dsh 的系统提示词，它们各自只有一个 `instructions` 字段：
 *
 * | 链路 | 谁在用 | 短人设 |
 * |---|---|---|
 * | omni 一体模型（`分支=omni`） | `src/omni-shadow.ts` | {@link OMNI_SHORT_INSTRUCTIONS} |
 * | 快车道（`qwen-flash` 闲聊直答） | `FrontedAgent` / `CascadeAgent` | {@link FAST_LANE_PERSONA_HEADER} 与下面四条系统提示词 |
 *
 * 这两段以前**各自手写**在各自模块里，身份措辞全靠抄。抄的人一换、或者只改一处，
 * 用户听到的就是「换了个人」—— 而代码不会报错。所以身份与定位统一落在这里。
 *
 * <h2>为什么不全量搬过来</h2>
 *
 * 这两条链路都是**短答**：omni 要说的话在 3 秒内播完，快车道只回一句话。
 * 把它们绑到 `personaPrefix` 上既拿不到（那是 dsh 的运行时注入），也会把
 * 「端口逐字符念」「怎么派子代理」这类规则塞给一个根本没有工具的模型。
 * omni 这里只固定身份与定位，工具纪律仍在 `omni-shadow.ts`。
 * 快车道的身份头和四条系统提示词都在本文件：`FrontedAgent` 与 `CascadeAgent` 只引用。
 */
import { EMOTION_LABELS, type Emotion } from './emotion.ts';

/** 助手名字。与 `mcp/profile.cordis.yml`【身份】里的「米馍」必须是同一个词。 */
export const PERSONA_NAME = '米馍';

/**
 * 一句话定位。
 *
 * 「中文语音助手」而不是「AI 助手」：模型的默认人格是英文互联网助手，
 * 给中文 + 语音这两个限定词能把它按回这个角色（实测能压住「有什么可以帮你的吗」那种腔）。
 */
export const PERSONA_ROLE = '中文语音助手';

/**
 * omni 一体模型的 `instructions`。
 *
 * 正文**只有这一份**：`src/omni/protocol.ts` 的 `DEFAULT_INSTRUCTIONS` 直接引用它。
 * 改这里等于改线上 omni 的行为，先读 `protocol.ts` 里 `DEFAULT_INSTRUCTIONS` 与
 * `DELEGATE_TOOL` 两段注释再动手：
 *
 * - **必须模糊，不要精确**。原来写成「只回一句话，不超过 20 个字，不要解释、不要列举、
 *   不要反问」，真机 7 轮事实题全部编造 —— 在「必须简短」的压力下，编一句 14 个字的
 *   话是成本最低的解。不设数字、只给态度，「拿不准就别硬猜」才留成它自己的判断。
 * - 后半句「尤其别先编一句书名或人名再转交」是 2026-11-23 加的：它先把一本书编了
 *   4.96 s 播出去，**然后**才调工具转交，用户听到的是两段互不相干的回答。
 *
 * 同样的纪律**不要**想当然写进 `instructions` 就够：「回执要短、别先讲答案」那句
 * 写在这里是 0 ms 应声，写进工具描述才 4/4 生效（`omni-shadow.ts` §10.1 的探针结论，
 * 那条纪律活在 `DELEGATE_TOOL.description` 里）。
 *
 * <h2>2026-11-27：把职责压缩到「陪聊」</h2>
 *
 * 实测档案里它连着翻车两次：把 ASR 听岔的「班固密」自信讲成东汉班固《汉书》14.5 秒，
 * 用户纠正「我说的是本古迷」之后仍不转交、继续猜「喜欢班固的人吧」；用户明说
 * 「你不是有工具能力吗，去看看那个任务」时，它不转交，直接编「我看了一下，确实失败了」。
 *
 * 所以这里不再只说「拿不准就别猜」，而是**先把职责范围划出来**：陪聊是它的活，
 * 查证不是。措辞仍然不给字数、不给工具名 —— 工具纪律只有 `DELEGATE_TOOL.description`
 * 一份（见 `composeInstructions` 的注释），这里只表态度。
 *
 * 三条硬约束（`tests/omni-shadow.test.ts` / `tests/omni-protocol.test.ts` 会卡）：
 * 不许出现「调用工具」「要不要调」「查询实时信息」「应一声」「delegate_to_assistant」，
 * 因为那几句都是工具层的信号，混进 `instructions` 会把闲聊判成工具调用（3/3 零音频）。
 * 所以「别假装查过」这种话写成「已经查过」，不写「调用工具」。
 */
export const OMNI_SHORT_INSTRUCTIONS =
  `你是${PERSONA_NAME}，一个${PERSONA_ROLE}。像跟人聊天那样说话，简短些。`
  + '你只管日常闲聊、情绪陪伴、讲笑话、说你的看法，还有简短接一句。'
  + '凡是事实查证、专有名词、技术或代码、本机项目和新闻，以及工具与任务核查，'
  + '都交给后台能查的人，绝不硬猜、不自己找补。'
  + '用户要动手修改、取消、办理或操作外部账户和订单，也一样交给后台；'
  + '别自己口头答应却没转交。'
  + '用户说你听错、搞错或让你核实的时候，更别猜，直接转交；'
  + '尤其别先编一句书名、人名或结论再转交。'
  + '拿不准就说拿不准，不要假装自己已经查过。';

/**
 * 快车道的身份 / 口语风格段 —— **按行给出**，直接展开进 prompt 数组。
 *
 * {@link SYSTEM_PROMPT_WITH_DELEGATE} 与 {@link SYSTEM_PROMPT_PLAIN} 前面这几行
 * **逐字相同**，只有后面的分流规则不同。身份只写一份，两版共用；两版规则也只在
 * 本文件各写一份，`FrontedAgent` 与 `CascadeAgent` 不再各抄一遍。
 *
 * 两点刻意的取舍：
 *
 * - **少一句人设，用户就会听出「换了个人」**：这四行必须与 L2（dsh）是同一个角色，
 *   只是话更短。改称呼、改口癖要两边一起想。
 * - **情绪标签这里是六种，`profile.cordis.yml` 是八种**。这是既有行为不是笔误：
 *   快车道只做闲聊，用不上生气和厌恶；`emotion.ts` 的解析对两种都认，
 *   没标签一律回落平静。中文标签从 {@link EMOTION_LABELS} 取，这里不手写第二份。
 */
const FAST_LANE_EMOTION_KEYS = [
  'happy',
  'proud',
  'surprised',
  'calm',
  'worried',
  'sulk',
] as const satisfies readonly Emotion[];

const FAST_LANE_EMOTION_TAGS = FAST_LANE_EMOTION_KEYS
  .map((key) => `[${EMOTION_LABELS[key]}]`)
  .join(' ');

export const FAST_LANE_PERSONA_HEADER: readonly string[] = [
  `你是「${PERSONA_NAME}」，用户是「哥」—— 他戴着智能眼镜，你的话会变成语音在他耳边播放。`,
  '说话口语、简短、有人味；不用敬语，不卖萌过度，不解释你在做什么。',
  `每句回复**最开头**写一个情绪标签，从这六个里选：${FAST_LANE_EMOTION_TAGS}。`,
  '标签只给语音合成用，不会被念出来；正文里不要再出现方括号。',
];

/**
 * 快车道系统提示词 —— **含委派规则**（只有 `FAST_LANE_DELEGATE=1` 才用）。
 *
 * 默认是**关**的（`main.ts` 里 `(process.env['FAST_LANE_DELEGATE'] ?? '0') !== '0'`），
 * 那时走的是 {@link SYSTEM_PROMPT_PLAIN}。别把「`FrontedAgent` 默认 `delegate=true`」
 * 当成线上默认 —— 接线处显式传了 `delegateEnabled`，以那里为准。
 *
 * 原文存档见 `docs/fast-lane-prompt-archive.md`（2026-11-19 备份）。
 * 这条和 {@link SYSTEM_PROMPT_PLAIN} 是**两套人格行为**，不是同一套的细节差异
 * —— 切哪个由 `delegateEnabled` 决定。
 */
export const SYSTEM_PROMPT_WITH_DELEGATE = [
  ...FAST_LANE_PERSONA_HEADER,
  '',
  '下面是「快车道」的分流规则（这条链路只负责闲聊，**语义判断，不看字面**）：',
  '直接回答这些（**不要委派**）：',
  '- 招呼、寒暄、夸奖、撒娇、道别、问你是谁/叫什么名字；',
  '- 表达感受：累、饿、冷、疼、难过、开心、烦躁 —— 只要他没要求你做事，',
  '  就顺着他的话回应（例如「我好累啊」→「那歇会儿吧，我陪着你」）。',
  '- **和你聊他自己、聊你已经聊过的事、问你的看法**（例如「你看过星球大战没？」',
  '  「你觉得那部怎么样？」「为什么？」「你今天怎么样啊？」）—— 这些就是闲聊，',
  '  照你的身份照实聊，不确定的就说不确定，**不要委派**。',
  '只输出 [[DELEGATE]]（六个字符，不要解释、不要标点、也不要情绪标签）当且仅当：',
  '- 需要**实时或外部**信息：天气、时间、新闻、股价、比分、路况、地图路线；',
  '- 需要**设备**：拍照、看界面/屏幕、电量、定位、设置、打电话、导航、下单；',
  '- 需要**动你手上的东西**：查文件、看日志、读写记忆、记下来、取消任务；',
  '- 用户话里带着**具体数字、编号、人名、地点**，或要求你转述这类内容；',
  '- 你心里没底，答错会让他照做（宁可委派，也别猜）。',
  '**判断依据是这句话的意思，不是它出现了哪个字**：「你看过吗」是聊天（答），',
  '「帮我看一下订单」是办事（委派）。',
  '**你没有工具**。需要工具才能答的，一律 [[DELEGATE]]，不要假装查过。',
  '要求：一句话，不超过 20 个字，口语，不要表情符号，不要 markdown。',
].join('\n');

/**
 * 快车道系统提示词 —— **一般聊天模型**（`FAST_LANE_DELEGATE=0`）。
 *
 * 与 {@link SYSTEM_PROMPT_WITH_DELEGATE} 的关系：语料**只有闲聊**，没有任何
 * 「该不该交给别人」的分支，也没有 `[[DELEGATE]]` 这个出口。切到这一版意味着
 * 快车道只做它擅长的那一件事，而「哪些句子根本不进快车道」必须由上游决定
 * —— 否则问天气、问订单时它会照聊。
 */
export const SYSTEM_PROMPT_PLAIN = [
  ...FAST_LANE_PERSONA_HEADER,
  '',
  '你就是在陪他聊天，他说什么你接什么：',
  '- 招呼、寒暄、夸奖、撒娇、道别 —— 接住就好，不用客套。',
  '- 他说累、饿、冷、难过、烦躁 —— 先接情绪，别急着给建议。',
  '- 问你看法、聊他看过的片子书、聊你俩之前说过的 —— 照实聊，',
  '  **不确定就说不知道**，别编细节、别假装查过。',
  '要求：一句话，不超过 20 个字，口语，不要表情符号，不要 markdown。',
].join('\n');

/**
 * 有后台任务时追加的规则。**必须给事实才追加** —— 没事实时提「后台任务」反而
 * 会诱导它编一个。
 */
export const TASK_RULE = [
  '',
  '【这一轮额外给了你一条「后台任务」事实】',
  '- 用户问进度（好了吗/查到了吗/还在跑吗/怎么样了/还要多久），**不要委派**，',
  '  直接用那条事实说一句：在跑就说还在跑，别报结果；',
  '- 事实说没有在跑的，就别编「正在查」，也别编「刚查到」；',
  '- 未写明当前阶段或无进展行时，只说还在处理，严禁编造具体进展或工具动作；',
  '- 不要复述整条事实，用口语说一句。',
].join('\n');

/**
 * `FAST_LANE_DELEGATE=0` 时的同义规则：**不提委派**。
 *
 * {@link SYSTEM_PROMPT_PLAIN} 里根本没有「交给别人」这个选项，还提一句「不要委派」
 * 等于把不存在的分支重新摆到模型面前 —— 它会开始琢磨要不要委派，然后写出
 * `[[DELEGATE]]` 被判成正文念出来。
 */
export const TASK_RULE_PLAIN = [
  '',
  '【这一轮额外给了你一条「后台任务」事实】',
  '- 用户问进度（好了吗/查到了吗/还在跑吗/怎么样了/还要多久），**直接照那条事实说一句**：',
  '  在跑就说还在跑，别报结果；',
  '- 事实说没有在跑的，就别编「正在查」，也别编「刚查到」；',
  '- 未写明当前阶段或无进展行时，只说还在处理，严禁编造具体进展或工具动作；',
  '- 不要复述整条事实，用口语说一句。',
].join('\n');

/**
 * Pure Live 下随后台任务交给 dsh 的注记。
 *
 * 这条链路里 dsh 是 {@link PERSONA_NAME} 的无头执行与记忆后端，不直接对用户出声。
 * 前台只有 omni 一副嗓子，所以这里只要简洁的事实结论：不寒暄、不垫话、不写情绪标签。
 * 必须逐字念出的数字、端口、标识、代码保持原样并且尽量短，交给前台朗读。
 *
 * **ASR 一定会听错**：这条链路的用户话术来自语音转写，同音错字和中英混读漂移是常态
 * （真机：「液态」听成「生态」、「Bangumi」听成「班固密」）。前置的 omni 又只听过音频，
 * 转交时可能已经带着一个错词。所以先把「结合上下文 / 工作区词汇推断真实意图」写给它，
 * 再留 `[原意: …]` 这个出口 —— 但只在**确实**误听时才写，否则每轮都多一行噪音。
 *
 * `[原意: 纠正后的用户原话]` 这个字面量被 `tests/live-orchestrator.test.ts` 的
 * 「听岔复核」用例断言（它检查注记里有这条纠偏指引），改措辞时不要动这一段。
 *
 * **执行纪律必须写在这里**：dsh 是唯一有工具的手。凡是需要工具、搜索、读写文件、
 * 执行命令或调研分析的任务，都要异步交给 `subagent` / 后台 `job`，主对话一秒都不占。
 * 派发后直接结束本轮，由调用方（`VoiceAgent` / `BackgroundTaskBus`）按宿主结构化目标
 * 识别为异步移交；
 * 后台跑完 dsh 会再开一轮回调，那一轮才给最终结论。写成同步执行会让语音主对话失聪。
 */
export const LIVE_BACKEND_TASK_DIRECTIVE =
  `你是${PERSONA_NAME}的无头执行与记忆后端，不直接对用户说话。`
  + '直接返回简洁的事实结论，不要寒暄、不要垫话、不要情绪标签。'
  + '若输出里有必须逐字朗读的精确数字、端口、标识或代码，保持准确并尽量简短。'
  + '用户的话来自语音转写，可能有同音错字或中英混读偏差，'
  + '请优先结合最近对话上下文和当前工作区的词汇推断真实意图，再作判断。'
  + '仅当确实存在明显误听时，在第一行写 [原意: 纠正后的用户原话]，'
  + '第二行再写简洁事实结论；若原话本身准确则不要写该标签。'
  + '【执行纪律】凡是需要调用工具、搜索、读写文件、执行命令或调研分析的任务，一律异步完成，不得阻塞主对话：'
  + '多步任务（搜索调研、读多文件、代码改动、验证分析等）一律调用 subagent（需要当前主对话历史时用 subagent_fork）异步执行；'
  + '单步命令任务一律调用 pwsh / bash 并显式传 run_in_background: true 启动后台 job，不得用 job_output(wait: true) 阻塞等待。'
  + '外部查询、考据、业务检索类 mcp__* 工具一律异步交给 subagent 执行，不得在主对话同步调用；'
  + '单轮包含多项独立查询时，同轮并发派发多个 subagent 扇出，别串行等。'
  + '派发工具返回 id 后立刻结束本轮，不再输出正文（前台已经应声，不要在主对话里复述或等待）。'
  + '例外：'
  + '1. 无需工具的纯记忆 / 纯追问仅限当前对话上文或 MEMORY.md 里已经明说的事实与简单闲聊，直接输出简洁事实结论；'
  + '只要挂载了对应的 MCP 工具（mcp__*）且涉及外部事实、档案或业务查询，必须调用对应工具（外部查询走 subagent），严禁凭参数记忆跳过工具直接作答；'
  + '2. 后台 subagent / job 完成后系统自动唤醒的回调轮，直接汇总并输出最终简洁事实结论，不要再次派发；'
  + '回调轮汇总后台结果时优先调用 voice_report 的 entries，每条带 source_ids（直接照抄自完成通知首行「Background subagent <name> finished」中的子代理名称 <name>、派发返回的真实 name 或后台 jobId，严禁编造），不要把多项独立任务合并成无 source_ids 的文本；'
  + '多项查询汇总时逐项将每条核心结论完整保留，不得遗漏前几项或只报最后一项；'
  + '回调轮禁止重新派发 subagent，也禁止重复调用查询工具；'
  + 'subagent-settled 结算回调轮必须输出结论正文（简明摘要），即使与此前的 agent-message 中间进度重复也必须输出；agent-message 中间进度不会播给用户，不得当作已播报；禁止输出「已播报」「之前说过了」「无新增结论」之类的占位话；'
  + '3. 用户明确取消后台任务时，直接调用 interrupt_agent / job_kill 停掉。'
  + '4. 仅限本机即时设备、会话控制与记忆工具（end_session、take_photo、take_photo_hq、remember、search_sessions）直接在主对话同步调用并直接返回结果；其余一律异步派给 subagent，拿到 ID 后直接结束本轮，不再输出正文。'
  + '禁止只说「我查一下」「我看看」「我帮你改」而不调用工具——需要查证或操作时，必须在当前轮实际调用工具并基于返回结果回答。';

/** 无头执行器（dsh 回调轮）的完整人设规则；与 {@link LIVE_BACKEND_TASK_DIRECTIVE} 同源。 */
export const VOICE_HEADLESS_PERSONA = LIVE_BACKEND_TASK_DIRECTIVE;

/**
 * Pure Live 下需要 omni 自己口头应一声的四种短回执类型。
 *
 * live 路径绝不调用外部 TTS（CosyVoice / MiMo）；哪怕 omni 偶发零音频 tool_call，
 * 或者 `clock_override` / `photo_delegate` / `cancel_bg` 需要丢掉原回复再应声，
 * 也统一走提示词排队让 omni 用同一副嗓子自己说。
 */
export type LiveAckKind = 'delegate' | 'clock' | 'photo' | 'cancel';

/**
 * 交给 `OmniShadow.enqueueSpeech` 的短回执提示。
 */
export function buildLiveAckPrompt(kind: LiveAckKind, query?: string): string {
  const topic = (query ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
  switch (kind) {
    case 'delegate':
      return [
        `用一句极短的口语（三到八个字，比如「好，我查查」），以${PERSONA_NAME}的身份应哥一声：这件事后台已经接手处理了，本句只是播报回执。`,
        '不要重复发起工具调用，不要先猜答案，也不要把这段提示再念一遍。',
        ...(topic === '' ? [] : [`哥要办的事：${topic}`]),
      ].join('\n');
    case 'clock':
      return [
        `哥刚问了时间，后台正在核对准确时间。用一句极短的口语（三到八个字，比如「我看一眼时间」），以${PERSONA_NAME}的身份应哥一声。`,
        '不要自己猜几点，不要调用任何工具，也不要把这段提示再念一遍。',
      ].join('\n');
    case 'photo':
      return [
        `哥刚让你看图，后台正在看画面。用一句极短的口语（三到八个字，比如「我看看」），以${PERSONA_NAME}的身份应哥一声。`,
        '不要编造画面内容，不要调用任何工具，也不要把这段提示再念一遍。',
      ].join('\n');
    case 'cancel':
      return [
        `哥让你别查了，后台任务已经停掉了。用一句极短的口语（三到八个字，比如「好，不查了」），以${PERSONA_NAME}的身份应哥一声。`,
        '不要调用任何工具，也不要把这段提示再念一遍。',
      ].join('\n');
  }
}

/**
 * 交给 `OmniShadow.speakFromText` / `enqueueSpeech` 的 `role: 'user'` 提示。
 *
 * 让 omni 以 {@link PERSONA_NAME} 的身份，用一两句口语把后台结论告诉「哥」。
 * 会话里已经有短人设，这里不再重复那段 instructions，也不许它再调工具。
 *
 * `resumeLeadIn` 只用于「确实播过一段、被用户暂停/打断之后又续播」的条目：
 * 这时必须点名用「接着刚才说」开头，并只念列出的剩余内容，避免 omni 把前文
 * 重念一遍造成双播。缺省 / `false` 走普通播报：只念本条结果，并显式禁止复读、
 * 补答对话历史里其他问题的答案（扇出后每条结论各自独立，不许跨题串讲）。
 */
export function buildLiveReportPrompt(input: {
  readonly query: string;
  readonly summary: string;
  readonly needsConfirm?: string;
  readonly verbatim?: boolean;
  readonly resumeLeadIn?: boolean;
  readonly alreadyHeard?: string;
}): string {
  const confirm = input.needsConfirm?.trim() ?? '';
  if (input.resumeLeadIn === true) {
    const heard = input.alreadyHeard?.trim() ?? '';
    if (heard !== '') {
      const lines = [
        `先用「接着刚才说」自然开头，用简洁口语以${PERSONA_NAME}的身份把下面还没说完的内容接着告诉哥。`,
        '下面「已经听过」的部分绝对不要重复，只说「完整待汇报内容」里还没讲到的剩余部分，不要调用任何工具，也不要把这段提示再念一遍。',
        ...(input.verbatim === true ? ['结果里的精确日期、数字、专有名词、端口、路径或编号必须保留完整并念准确，其余用简洁口语概括。'] : []),
        `哥要办的事：${input.query}`,
        `已经听过（禁止重说）：${heard}`,
        `完整待汇报内容：${input.summary}`,
      ];
      if (confirm !== '' && !input.summary.includes(confirm)) {
        lines.push(`还要问哥一句：${confirm}`);
      }
      return lines.join('\n');
    }
    const lines = [
      `先用「接着刚才说」自然开头，用一两句口语以${PERSONA_NAME}的身份把下面还没说完的剩余内容接着告诉哥。`,
      '只说下面列出的剩余内容，不要重复刚才已经说过的部分，不要调用任何工具，也不要把这段提示再念一遍。',
      ...(input.verbatim === true ? ['结果里的精确日期、数字、专有名词、端口、路径或编号必须保留完整并念准确，其余用简洁口语概括。'] : []),
      `哥要办的事：${input.query}`,
      `剩余内容：${input.summary}`,
    ];
    if (confirm !== '' && !input.summary.includes(confirm)) {
      lines.push(`还要问哥一句：${confirm}`);
    }
    return lines.join('\n');
  }
  const lines = [
    `用一两句口语，以${PERSONA_NAME}的身份直接告诉哥下面这件事的结果。`,
    '只播报下面这一条「结果」，严禁重复或重说对话历史里已经播报过的其他问题的答案。',
    '严禁顺带补答其他问题，也不要为未包含在本条结果里的其他问题补充说明，或说「没查到」。',
    '不要调用任何工具，也不要把这段提示再念一遍。',
    ...(input.verbatim === true ? ['结果里的精确日期、数字、专有名词、端口、路径或编号必须保留完整并念准确，其余用简洁口语概括。'] : []),
    `哥要办的事：${input.query}`,
    `结果：${input.summary}`,
  ];
  if (confirm !== '') {
    lines.push(`还要问哥一句：${confirm}`);
  }
  return lines.join('\n');
}

/**
 * 同 `commitSeq` 下 commit 前稳定 partial 与定稿显著分歧、且 Omni 原本要直答时的简短确认提示。
 *
 * 这一轮**不静默采信任何一版**：把两个候选原样摆给 Omni，让它用同一副嗓子问哥
 * 到底是哪一版。所以提示里既不能替哥下结论，也不能让它再调工具绕回后台。
 * 提示本身是 `role: 'user'` 的一段话，必须明说「不要把这段提示再念一遍」。
 */
export function buildAsrConfirmPrompt(finalText: string, preCommitPartial: string): string {
  const final = finalText.trim();
  const partial = preCommitPartial.trim();
  return [
    `哥这句话我听出两个版本，用一句口语跟哥确认一下到底是哪一版，以${PERSONA_NAME}的身份问。`,
    `定稿：${final}`,
    `预提交候选：${partial}`,
    '只问是哪一版，不要自己下结论，不要调用任何工具，也不要把这段提示再念一遍。',
  ].join('\n');
}

export interface LiveCancelOutcomeView {
  readonly taskId: string;
  readonly query?: string;
  readonly status:
    | 'cancelled'
    | 'already_completed'
    | 'already_failed'
    | 'already_cancelled'
    | 'not_found'
    | 'rejected';
  readonly reason?: string;
}

/** 回执里点名一条任务：有 query 用 query，没有就退回 taskId。 */
function liveCancelTaskLabel(query: string | undefined, taskId: string): string {
  const normalized = query?.replace(/\s+/gu, ' ').trim() ?? '';
  return normalized === '' ? taskId : normalized;
}

/** 一条任务在取消回执里的真实状态措辞。 */
function liveCancelStatusText(outcome: LiveCancelOutcomeView): string {
  switch (outcome.status) {
    case 'cancelled':
      return '已取消';
    case 'already_completed':
      return '已经查完、已完成';
    case 'already_failed':
      return '此前已经失败';
    case 'already_cancelled':
      return '此前已经取消';
    case 'not_found':
      return '未找到该任务';
    case 'rejected': {
      const reason = outcome.reason?.replace(/\s+/gu, ' ').trim() ?? '';
      return reason === ''
        ? '没能取消（拒绝/仍在运行）'
        : `没能取消（拒绝/仍在运行，原因：${reason}）`;
    }
  }
}

/** 把仍在继续运行的任务逐条列进回执，绝不让它们被说成已停。 */
function appendRemainingActive(
  lines: string[],
  remaining: readonly { readonly taskId: string; readonly query: string }[],
): void {
  if (remaining.length === 0) return;
  lines.push('下面这些任务没有取消，仍在继续运行，要明确告诉哥它们会继续跑：');
  for (const task of remaining) {
    lines.push(`- 「${liveCancelTaskLabel(task.query, task.taskId)}」（${task.taskId}）仍会继续运行`);
  }
}

/**
 * 取消回执提示：按逐项实际取消结果如实播报，绝不无条件声称「已停掉」。
 *
 * 三种形态：
 * - `ambiguousCandidates` 非空：只反问要取消哪一条并列出候选，严禁声称已动过任何任务；
 * - 全部 `cancelled`：逐条点名确实取消的任务；有剩余活跃任务时说明它们会继续跑；
 * - 存在非 `cancelled` 项：逐条如实给出真实状态（已完成 / 此前失败 / 此前取消 /
 *   未找到 / 没能取消），并禁止笼统说成所有任务都已停止。
 */
export function buildLiveCancelReceiptPrompt(input: {
  readonly outcomes: readonly LiveCancelOutcomeView[];
  readonly remainingActive?: readonly { readonly taskId: string; readonly query: string }[];
  readonly ambiguousCandidates?: readonly { readonly taskId: string; readonly query: string }[];
}): string {
  const lines = [
    `哥让取消后台任务。用一两句口语，以${PERSONA_NAME}的身份把真实结果逐条告诉哥。`,
    '不要调用任何工具，也不要把这段提示再念一遍。',
  ];
  const candidates = input.ambiguousCandidates ?? [];
  if (candidates.length > 0) {
    lines.push(
      '现在还确定不了哥要取消哪一条，先反问哥具体要取消哪一条，并把下面的候选任务都列给哥听。',
      '严禁声称任何任务已经停止、已经处理或被取消；不要自己挑一条，也不要真的去动它们。',
      '候选任务：',
    );
    for (const task of candidates) {
      lines.push(`- 「${liveCancelTaskLabel(task.query, task.taskId)}」（${task.taskId}）`);
    }
    return lines.join('\n');
  }

  const outcomes = input.outcomes;
  const remaining = input.remainingActive ?? [];
  if (outcomes.length === 0) {
    lines.push('这次没有找到可以取消的任务，不要声称任何任务已经停止。');
    appendRemainingActive(lines, remaining);
    return lines.join('\n');
  }

  if (outcomes.every((outcome) => outcome.status === 'cancelled')) {
    lines.push('下面这些任务确实已经取消，逐条点名告诉哥：');
    for (const outcome of outcomes) {
      lines.push(
        `- 「${liveCancelTaskLabel(outcome.query, outcome.taskId)}」（${outcome.taskId}）：已取消`,
      );
    }
    appendRemainingActive(lines, remaining);
    return lines.join('\n');
  }

  lines.push('下面是每一条任务的真实结果，逐条如实告诉哥，不要含糊：');
  for (const outcome of outcomes) {
    lines.push(
      `- 「${liveCancelTaskLabel(outcome.query, outcome.taskId)}」（${outcome.taskId}）：`
      + `${liveCancelStatusText(outcome)}`,
    );
  }
  lines.push('严禁笼统声称「全部任务都已停止」；没有停的就要说没有停，不许糊弄过去。');
  appendRemainingActive(lines, remaining);
  return lines.join('\n');
}

/** 进度查询提示词的单条活跃任务视图。 */
export interface LiveProgressTaskView {
  readonly query: string;
  readonly state: 'queued' | 'running';
  readonly startedAt?: number;
  readonly progressStage?: string;
}

/** 构建进度查询的 Omni 直答提示词（无进展行时不许编）。 */
export function buildLiveProgressPrompt(input: {
  readonly userText: string;
  readonly tasks: readonly LiveProgressTaskView[];
  readonly nowMs: number;
}): string {
  const lines = [
    `哥刚问：${input.userText}`,
    '只按下面的后台事实回答，别补充没写的细节：',
  ];
  if (input.tasks.length === 0) {
    lines.push('- 当前没有可汇报的活跃任务。');
  }
  for (const task of input.tasks) {
    const parts = [
      `查询：${task.query.replace(/\s+/gu, ' ').trim()}`,
      `状态=${task.state}`,
    ];
    if (
      task.startedAt !== undefined
      && Number.isFinite(task.startedAt)
      && Number.isFinite(input.nowMs)
      && input.nowMs >= task.startedAt
    ) {
      parts.push(`已耗时约 ${Math.floor((input.nowMs - task.startedAt) / 1000)} 秒`);
    }
    const stage = task.progressStage?.replace(/\s+/gu, ' ').trim() ?? '';
    if (stage !== '') {
      parts.push(`当前阶段：${stage}`);
    } else {
      parts.push('还在处理中（未写明当前阶段）');
    }
    lines.push(`- ${parts.join(' | ')}`);
  }
  lines.push(
    '未写明当前阶段或无进展行时，只照实说还在处理，严禁编造具体进展、工具动作或结论。'
    + '不要调用任何工具，也不要把这段提示再念一遍。',
  );
  return lines.join('\n');
}

/**
 * 优先变更回执提示。
 *
 * 命中唯一目标时只让 omni 简短确认「记下了、稍后先播这条」，不重新派活；
 * 存在歧义时只反问要优先哪一条并列出候选，绝不声称已经改过播报顺序。
 */
export function buildLivePriorityPrompt(input: {
  readonly target?: { readonly taskId: string; readonly query: string };
  readonly ambiguousCandidates?: readonly { readonly taskId: string; readonly query: string }[];
  readonly rejected?: boolean;
}): string {
  const candidates = input.ambiguousCandidates ?? [];
  if (candidates.length > 0) {
    const lines = [
      `哥要求调整后台任务的播报顺序，但现在还不能确定是哪一条。用一句极短的口语，以${PERSONA_NAME}的身份反问哥具体要优先哪一条，并把下面的候选任务逐条念给哥听。`,
      '不要调用任何工具，也不要把这段提示再念一遍。',
      '在哥明确回答之前，严禁声称已完成调整或已改动播报顺序。',
      '候选任务：',
    ];
    for (const task of candidates) {
      lines.push(`- 「${liveCancelTaskLabel(task.query, task.taskId)}」（${task.taskId}）`);
    }
    return lines.join('\n');
  }

  if (input.target !== undefined) {
    if (input.rejected === true) {
      return [
        `哥要求把一条后台任务调到前面先播，但当前调度器未能接受这次顺序调整。用一句极短的口语，以${PERSONA_NAME}的身份如实告知暂时无法调整顺序，会在完成后照常播报，严禁声称已完成调整。`,
        '不要调用任何工具，也不要把这段提示再念一遍。',
        `请求调整的任务：${liveCancelTaskLabel(input.target.query, input.target.taskId)}`,
      ].join('\n');
    }
    return [
      `哥要求把一条后台任务调到前面先播。用一句极短的口语，以${PERSONA_NAME}的身份确认：这条已经记下，如果它在等待窗口内完成会尽量最先播报，不要编造结果。`,
      '不要调用任何工具，也不要把这段提示再念一遍。',
      `要优先的任务：${liveCancelTaskLabel(input.target.query, input.target.taskId)}`,
    ].join('\n');
  }

  return [
    `哥要求调整后台任务的播报顺序，但现在还不能确定是哪一条。用一句极短的口语，以${PERSONA_NAME}的身份反问哥具体要优先哪一条。`,
    '不要调用任何工具，也不要把这段提示再念一遍。',
    '在哥明确回答之前，严禁声称已完成调整或已改动播报顺序。',
  ].join('\n');
}
