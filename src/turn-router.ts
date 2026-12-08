/**
 * 路由：这一轮**先由谁答**。四层架构里的 `Router`（第 4 层），纯函数。
 *
 * 为什么必须收成一个函数：重构前有三处判据各自决定「谁答」——
 * `FrontedAgent.willServeAudio`（omni 能不能答）、`takePrefetch`（快车道认不认领）、
 * `TurnRunner` 里的 `reply.audio.delegateReason()`（模型自述要转交）。三处不同源，
 * 真机上的表现是：omni 该答的被拒、不该答的进去编了 10.4 s、qwen-flash 白跑两份。
 *
 * **最要命的一条**：omni 的准入原来是拿 qwen-flash 的判据算的
 * （`isFastCandidate` 的 14 字上限 + `apiKey !== ''` + 快车道历史深度）。
 * 后果是「把 qwen-flash 的 key 删掉，omni 也跟着不答了」，而 14 字上限本来是
 * qwen-flash 文本窗的限制——omni 吃的是整段音频，这个上限对它没有物理依据。
 *
 * 所以这里的分工是：
 * - **内核**（本文件）只判「这一轮属于哪条车道」，判据全部与引擎实现无关；
 * - **引擎**自己判「我答不答得了」（`isHealthy()` + 模型自己的 `tool_call`）。
 *   引擎说答不了 → 回来转 dsh，那是引擎的事，不是路由的事。
 *
 * <h2>依赖方向</h2>
 *
 * 这一层是**内核**，不许 import 任何引擎（`fronted-agent.ts` 曾反过来 import 本文件、
 * 本文件又 import 它 —— 循环依赖在 ESM 下能跑，但谁先初始化谁就踩 TDZ）。
 * 三个「这句话是什么形态」的判据因此住在这里（路由要用它们），由引擎原样转出。
 */

/** 先由谁答。`dsh` 不是「另一个引擎」，它是慢车道，路由可以直接指定它 */
export type Lane = 'live' | 'cascade' | 'dsh';

/**
 * 「这一轮只能交给 dsh」的动词。
 *
 * 判据刻意**只看动作，不看引擎**：这些话说出去就要有副作用（建提醒、删文件、
 * 发消息、查真实数据），而快车道两条都只是"会说"，没有工具。路由把它们直接
 * 交给 dsh，省掉的不是延迟，是**静默失败**——模型自信地答"好的，记下了"，
 * 而提醒根本没建。
 *
 * 曾经有一个等价的 `TASK_WORDS` 列表在 `isFastCandidate` 里，后来只留下字数与
 * 阿拉伯数字。字数那条对 omni 没有物理依据（它吃整段音频），阿拉伯数字那条
 * 也不该当判据（"3 点"omni 听得很清楚）；真正该留下的是这份动词表。
 *
 * 2026-11-27 补了「工具/工作/核查」这一类（真机日志驱动的收口）：
 * 「去看看那个任务还在跑没有」「帮我核实一下」「查一下本机活跃开发的项目」
 * 「跑一下单测」「改一下这个配置」—— 这些话说出去要么动真东西、要么必须看真数据，
 * 只能由带工具的 dsh 接。**动作词仍然受 `NARRATIVE_CONTEXT` 保护**：
 * 「电影里主角把门关掉那段真紧张」继续放行给 Live。
 */
const ACTION_CUES =
  /(记一下|记下来|提醒我|定个|订一下|预约|开个|打开|关掉|关闭|删除|删掉|清掉|发个|发一条|查一下|搜一下|查查|搜搜|读一下|念一下|去看看|帮我看|帮我查|帮我找|检查一下|核实一下|确认一下|查查看|搜一搜|找一下|跑一下|运行一下|执行一下|编译一下|构建一下|测试一下|提交一下|推送一下|改一下|修一下|写一个|写一下|新建一个|创建一个|分析一下|总结一下|翻译一下|挂断|挂了吧|挂电话|挂机|退出对话|退出语音|结束对话|结束语音|结束通话|不聊了|关掉语音|拍张照|拍一张|拍照|拍个照|拍高清|看看前面|看看这是什么|帮我认一下|你查吧|去查吧|帮我办|办一下|处理一下)/u;

/**
 * 显式核对 / 查证动作词（独立于 `ACTION_CUES`，便于单独做情绪抱怨过滤，
 * 避免「核对这个清单好累」误派单，同时不干扰「挂断吧我太累了」这类设备/会话控制指令）。
 */
const VERIFICATION_ACTION_CUES =
  /(核对一下|帮我核对|按顺序核对|逐项核对|逐条核对|核对这|查证一下|去查证|顺便查)/u;

/**
 * 叙述/评论里也会出现「关掉」「打开」。
 * 真机「电影里主角把门关掉那段真紧张」被 `关掉` 错派 dsh。
 * 这些记号在、且没有对助手的请求前缀时，动作表让开。
 */
const NARRATIVE_CONTEXT =
  /(电影里|小说里|书里|故事里|剧情|主角|那段|那一幕|演的)/u;

/** 对着助手下令。有它，句子里夹着「电影里 / 那段」仍是真请求 */
const ASSISTANT_REQUEST =
  /(帮我|给我|请|替我|把我|把刚才)/u;

/**
 * 外部业务 / 订单 / 账户的写操作与变更请求。
 *
 * 这一类「话很生活、后果很实在」：改收货地址、取消订单、退货退款、改签、重新下单。
 * 快车道两条都只是"会说"，接住的后果不是慢，是**静默失败**——用户听到「好的，
 * 已经帮你改了」，而订单根本没动。所以和 {@link ACTION_CUES} 一样直接交给 dsh。
 *
 * 判据刻意绑在**交易对象或变更动词**上，不写裸「查」「确认」「取消」：
 * 「查好没？」「还没好吗」「姓名朱娜，邮编430074，确认」都是进度查询或补参，
 * 不能因为两个字就被派去后台。叙述句仍由 `NARRATIVE_CONTEXT` 挡住。
 */
const BUSINESS_WRITE_CUES =
  /(改(?:一下)?(?:我的)?(?:收货)?地址|(?:修改|更改|变更|更新)(?:一下)?(?:收货地址|收货信息|地址|订单|账户|账号|资料|信息|手机号|电话|密码|设置)|(?:帮我|给我|请|替我)(?:修改|更改|变更|更新|取消|退掉|退订|退票|退货|退款|换货|改签|下单|停掉|关闭|暂停)|取消(?:这个|那个|一下|掉|我的)?(?:订单|预订|预约|机票|航班|酒店|订阅|业务|账户|账号|服务)|(?:退货|退款|换货|退换|退票|改签|退订)(?!.{0,4}(?:进度|状态|到账|到哪|怎么样|了吗|了没))|(?:重新)?下单|查(?:询|一下)?(?:订单|物流|快递|账单|发票))/u;

/**
 * 对象在前、动词在后的「把/将」句式。
 *
 * 真机：「帮我把这个订单取消掉」「把这个预约退掉」「把订单W8665881的地址改成641室」——
 * 旧表只认「取消订单」这种动词在前，全部漏判。这里要求「把/将」之后先出现
 * **交易/业务对象**，再出现变更动词；因此「把牛奶换成豆浆会影响蛋糕口感吗？」
 * 这类没有业务对象的烹饪/假设问答不会命中。
 */
const OBJECT_FIRST_WRITE =
  /(?:把|将)[^，。！？,.!?]{0,24}?(?:订单|预约|预订|收货地址|收货信息|地址|账户|账号|机票|航班|酒店|订阅|业务|服务|物流|快递|账单|发票)[^，。！？,.!?]{0,24}?(?:取消|退掉|退订|退票|退货|退款|换货|改签|改成|改到|改为|修改|更改|变更|更新|换掉|下单|停掉|关闭|暂停)/u;

/**
 * 过去时陈述：时间词或第一人称完成体「了」且不带请求/祈使语气。
 *
 * 「我昨天已经退货了」「我退货了」是在讲已经发生的事，不是让助手现在去办；
 * 祈使句尾「吧」（「把昨天的订单取消了吧」）或明确请求词（帮我/给我/请/替我/我要/我想/申请/麻烦）
 * 优先视为当前请求。
 */
const PAST_TIME_CONTEXT =
  /(?:昨天|前天|上周|上个月|去年|上次|之前|刚才|刚刚|已经|早就|早已|曾经|那次|那时)/u;

const ACTIVE_REQUEST_INTENT =
  /(?:帮我|给我|请|替我|把我|把刚才|我要|我想|麻烦|申请|吧$)/u;

const SELF_COMPLETED_TRADE =
  /^我[^，。！？,.!?]{0,8}(?:退货|退款|换货|退换|退票|改签|退订|下单)了$/u;

function isPastStatement(clause: string): boolean {
  const trimmed = clause.replace(/[。！!？?…\s]+$/u, '');
  if (ACTIVE_REQUEST_INTENT.test(trimmed)) {
    return false;
  }
  if (SELF_COMPLETED_TRADE.test(trimmed)) {
    return true;
  }
  return PAST_TIME_CONTEXT.test(trimmed) && /了/u.test(trimmed);
}

function matchesActionClause(clause: string): boolean {
  if (
    ACTION_CUES.test(clause)
    || BUSINESS_WRITE_CUES.test(clause)
    || OBJECT_FIRST_WRITE.test(clause)
  ) {
    return true;
  }
  // 情绪抱怨里的核对词不是指令：「核对这个清单好累」不该派单；
  // 同一从句带「帮我 / 给我 / 请」等明确请求前缀时仍是动作请求。
  if (MOOD_COMPLAINT.test(clause) && !ASSISTANT_REQUEST.test(clause)) {
    return false;
  }
  return VERIFICATION_ACTION_CUES.test(clause);
}

/** 这句是不是「有副作用」的动作请求。路由与早规则竞速共用这一份动词表 */
export function isActionRequest(text: string): boolean {
  if (NARRATIVE_CONTEXT.test(text) && !ASSISTANT_REQUEST.test(text)) {
    return false;
  }
  const clauses = text
    .split(/[，,；;。！？!?\n]+/u)
    .map((part) => part.trim())
    .filter((part) => part !== '');
  if (clauses.length === 0) {
    return false;
  }
  return clauses.some((clause) => !isPastStatement(clause) && matchesActionClause(clause));
}

/**
 * 问的是此刻钟点，或今天的日期/星期。
 *
 * 不进 `routeTurn`（车道规则不变）。Omni 实测「现在几点了」编成「晚上八点半」、
 * 「今天是几月几号星期几」编成「2026年7月25日」——调用方据此在开口前派出去。
 * 「是」可有可无。陈述（「三点开会」「今天心情不错」「现在停下来想想」）不认。
 */
const CLOCK_TIME_CUES =
  /(?:现在(?:是)?几点|几点了|几点钟|现在(?:是)?什么时间|今天(?:是)?几月几号|今天(?:是)?几号|今天(?:是)?星期几|今天(?:是)?周几|今天(?:是)?礼拜几|现在(?:是)?几号)/u;

/** 这句是不是在问当前钟点，或今天的日期/星期 */
export function isClockTimeRequest(text: string): boolean {
  return CLOCK_TIME_CUES.test(text);
}

/**
 * 没有动作动词、但答案会过期、只能查外部的问句：钟点/日期、天气、行情、路况。
 * 同样不进 `routeTurn`。常识（沸点）和闲聊（心情、加班、作品）不进这里。
 */
const REALTIME_WEATHER =
  /(?:今天|明天|后天|现在|外面).{0,6}(?:天气|下雨|下雪|气温|温度|空气质量)|天气怎么样|下不下雨|会下雨吗/u;

/**
 * 条件假设里顺口提到下雨，不是在问天气。
 * 「如果明天下午不下雨的话我们就去公园走一圈。」不该进守卫轮。
 * 假设后面又显式发问（「如果今天下雨的话，明天天气怎么样？」）仍要查。
 */
const CONDITIONAL_WEATHER_ASIDE = /(?:如果|要是|假如).*(?:的话|就)/u;

const EXPLICIT_WEATHER_QUESTION =
  /天气怎么样|下不下雨|会下雨吗|多少度|气温|空气质量|[？?]/u;

function isConditionalWeatherAside(text: string): boolean {
  return CONDITIONAL_WEATHER_ASIDE.test(text) && !EXPLICIT_WEATHER_QUESTION.test(text);
}

const REALTIME_MARKET =
  /(?:股价|股票|汇率|比分|金价|油价).{0,4}(?:多少|怎么样|涨|跌)|今天.{0,6}(?:股价|汇率|比分)/u;

const REALTIME_TRAFFIC =
  /堵不堵|堵车吗|路况|开过去要多久|开车去.{1,10}(?:堵|多久)/u;

/** 这句是不是必须查实时外部信息（含钟点/日期） */
export function isRealtimeFactRequest(text: string): boolean {
  const weather = REALTIME_WEATHER.test(text) && !isConditionalWeatherAside(text);
  return isClockTimeRequest(text)
    || weather
    || REALTIME_MARKET.test(text)
    || REALTIME_TRAFFIC.test(text);
}

// ------------------------------------------------------------ 超出 Live 能力的轮次
//
// 真机档案 2026-11-26：Live 模型连着两次越权 ——
//   1. ASR 把「Bangumi」听成「班固密」，它自信讲了 14.5 秒东汉班固《汉书》；
//      用户纠正「我说的是本古迷」，它仍不转交，接着猜「喜欢班固的人吧」。
//   2. 用户明说「你不是有工具能力吗？去看看那个任务还在跑没有」，它不转交，
//      直接编「我看了一下，确实已经失败了」。
//
// `isActionRequest` 只认「动词」；这两类是**语义上必须查证**，动词表抓不住
// （「我说的是…」根本没有动作词）。所以单独一条判据，供 `LiveOrchestrator`
// 把这类轮次强收进 `live_with_bg_guard`：先拦下它的音频，再保底派给 dsh。
//
// 判据刻意保守：**宁可漏判，也不要误判**。漏判有 `detectSubjectHallucination`
// 那道复核兜底；误判则是把「你看过星球大战没」这种纯闲聊硬塞给后台，
// 用户要多等十几秒、还听到一句本可以自己答的话。

/** 用户纠正 / 质疑上一句，或要求换工具去核 —— 真机最高频的翻车点 */
const CORRECTION_CUES =
  /(我说的是|你听错了|你搞错了|你答错了|你说错了|别瞎编|别编了|你编的|不是这个|用工具|调工具|调用工具|有工具调用|去看看那个|重新查|再查一次|再搜一次|去核实|去查证|帮我核实)/u;

/** 「不对，我说的是……」「错了，重新查」这类带后文的否定 */
const NEGATED_CORRECTION = /不对[，,！!。]?.*(?:我说|应该|重新|查|看)/u;

/** 明确属于「本机 / 工作区 / 代码」的对象。**不含**裸「代码」：那是情绪抱怨的常见词 */
const LOCAL_WORK_OBJECTS =
  /(本机|本地|电脑上|工作区|代码库|仓库|活跃开发|\bgit\b|分支|提交记录|报错|日志里|端口|进程|编译|构建|单元测试|插件生态)/iu;

/** 新闻 / 热搜 / 头条：只能查，不能凭印象 */
const NEWS_CUES =
  /今天.*新闻|最新新闻|有什么新闻|发生了(?:哪些|什么)新闻|本地新闻|热搜|头条/u;

/** 模型 / 框架 / 接口的版本、能力、参数类提问 —— 参数会变，必须检索 */
const TECH_PARAM_CUES =
  /(?:模型|插件|框架|接口|API|SDK|版本).{0,10}(?:支持|兼容|区别|对比|参数|限制|怎么用|怎么配|如何)/iu;

/**
 * 纯情绪感叹。「今天写代码好累」「加班改代码好烦」不该因为出现工作词就被派单。
 * `好慢 / 好卡` 同理：那是在吐槽机器，不是在让你去查。
 */
const MOOD_COMPLAINT =
  /(好累|太累|累死|好烦|太烦|烦死|好难|难受|崩溃|心累|好困|好慢|太慢|好卡|太卡)/u;

/**
 * 多项考据 / 档案 / 资料清单的核对请求。
 *
 * 这类句子的共同形状是「核对类动词 + 多项量词/清单词」，或「按顺序/逐项 + 核对类动词」，
 * 或明确点名的「冷门考据 / 档案 / 资料」。它们不是问一个事实，而是让后台逐项查表，
 * Live 没有工具，凭印象列清单只会编。单项闲聊与进度问句（「查好没」「核对好了吗」）
 * 没有多项标记，仍走原路径。
 */
const MULTI_ITEM_VERIFICATION =
  /(?:核对|核实|查证|考据|核查).{0,20}(?:项|条|个|点|清单|考据|档案|资料)/u;

const ORDERED_VERIFICATION =
  /(?:按顺序|逐项|逐条|分别)(?:核对|核实|查证|核查|列出|考据)/u;

const NICHE_RESEARCH =
  /(?:查|搜|核对|核实|查证|核查|列|汇总|整理|帮|提供|找|给|考证|有哪些|有什么|哪些|什么).{0,16}冷门(?:考据|档案|资料)|冷门(?:考据|档案|资料).{0,10}(?:核对|核实|查证|核查|查|列|清单|出处|来源|考证)/u;

/** 看法 / 兴趣闲聊（「你觉得核对清单有意思吗？」「你喜欢冷门档案吗？」）不是查证请求。 */
const OPINION_CHAT_CUES =
  /(?:你觉得|你认为|你喜欢|你爱|有意思吗|好玩吗|有趣吗|讨厌)/u;

function hasFreshVerificationClause(text: string): boolean {
  if (NARRATIVE_CONTEXT.test(text) && !ASSISTANT_REQUEST.test(text)) {
    return false;
  }
  const clauses = text
    .split(/[，,；;。！？!?\n]+/u)
    .map((clause) => clause.trim())
    .filter((clause) => clause !== '');
  return clauses.some((clause) => {
    if (isPastStatement(clause)) return false;
    if (PROGRESS_STATUS_CUE.test(clause) && !ASSISTANT_REQUEST.test(clause)) return false;
    if (OPINION_CHAT_CUES.test(clause) && !ASSISTANT_REQUEST.test(clause)) return false;
    if (MOOD_COMPLAINT.test(clause) && !ASSISTANT_REQUEST.test(clause)) return false;
    return MULTI_ITEM_VERIFICATION.test(clause)
      || ORDERED_VERIFICATION.test(clause)
      || NICHE_RESEARCH.test(clause);
  });
}

/** 提问或请求的语气。只有配上「工作/本机」实词才算查证请求 */
const QUERY_TONE =
  /[？?]|帮|查|搜|看下|看一下|看看|找|核实|确认|列|哪些|哪个|在哪|什么|多少|怎么|如何|有没有|是否|谁|能不能|可不可以|可以|给我|跑|运行|执行|编译|构建|测试|提交|推送|改|修|写|新建|创建|翻译|分析|总结|说说|讲/u;

/**
 * 这一轮是不是**明确超出 Live 的能力**、必须由后台核实。
 *
 * 两类：A. 用户纠正/质疑/要求用工具核查；B. 本机开发、系统、项目、新闻、技术参数查证。
 *
 * **必须返回 false 的**（留给 Live 直答）：
 * - 寒暄闲聊、「讲个笑话」、条件假设句（「如果明天不下雨我们就去公园」）；
 * - 看法与常识（「你看过星球大战没」「水在标准大气压下多少度沸腾」「他还写过哪些作品」）；
 * - 泛问专名（「你知道波兰作家莱姆吗」「奇耻之身是什么」「索拉里斯星是什么」）——
 *   由编排器的 `hasEntityQuery` 统一收进守卫轮，本函数不重复判断；
 * - 随口问任务进度（「查好没」「还没好吗」「还在跑吗」「好了吗」）—— Live 读单槽快照就能答。
 *
 * 调用方（Wave 2 的 `LiveOrchestrator.decideLiveTurn`）据此改判
 * `live_with_bg_guard`；本函数只回答「该不该查」，不管怎么查。
 */
export function needsBackendVerification(text: string): boolean {
  const t = text.trim();
  if (t === '') {
    return false;
  }
  // 进度询问问的是已在跑的任务，不是让后台再核对一遍：
  // 「核对资料的任务好了吗？」必须留给 Live 读快照。
  if (isProgressInquiry(t)) {
    return false;
  }
  if (CORRECTION_CUES.test(t) || NEGATED_CORRECTION.test(t)) {
    return true;
  }
  if (NEWS_CUES.test(t)) {
    return true;
  }
  if (TECH_PARAM_CUES.test(t)) {
    return true;
  }
  // 多项资料清单 / 逐项考据：Live 只能凭印象列，必须交后台逐项核对。
  // 叙述句、过去陈述、看法闲聊、纯进度询问与情绪抱怨从句均自动排除。
  if (hasFreshVerificationClause(t)) {
    return true;
  }
  return LOCAL_WORK_OBJECTS.test(t)
    && !MOOD_COMPLAINT.test(t)
    && QUERY_TONE.test(t);
}

/**
 * 停控三种意图：暂停只按住播报、取消停掉在跑的任务、续播让被暂停的播报继续说。
 *
 * 语义边界保持不变：暂停只置 `DialogRuntime` 的调度器内存 hold，不写 Outbox / 账本；
 * 取消只作废下游输出，跑完的答案仍回注记忆，和「插话」严格分开；混合句优先级固定为
 * **取消 > 暂停 > 续播**。语法规格与解析统一归 `classifyStopRequest`。
 */

/** 这句是不是"取消在跑的任务"。调用方还要自己确认真有活儿在跑 */
export function isCancelRequest(text: string): boolean {
  return classifyStopRequest(text) === 'cancel';
}

/** Stop intent of a whole utterance: cancel background work, pause announcements, resume paused announcements, or neither. */
export type StopIntent = 'cancel' | 'pause' | 'resume' | null;

/** 停控分句按标点/空白切分；问号在入口整句拒绝，这里用 Unicode 标点切开实义分句（含省略号、括号等）。 */
const STOP_CLAUSE_SEPARATOR = /[\s\p{P}~～]+/u;

/** 整句 1..16 码点；再长是叙述，不是停控。 */
const STOP_MAX_CODE_POINTS = 16;

/** 前置口语分句：单句 1..4 码点、总计 <= 6，只做过渡，不承载实义。 */
const PREAMBLE_MAX_CLAUSE_CODE_POINTS = 4;
const PREAMBLE_MAX_TOTAL_CODE_POINTS = 6;

/** 疑问、否定拒绝、人称、转折与常见实义动作/主题词：这些不是口语过渡，不得跳过。 */
const PREAMBLE_FORBIDDEN =
  /为什么|为何|怎么|不|没(?!(?:事|关系|问题))|别|我|你|他|她|它|如果|要是|但是|不过|查|搜|找|删|改|修|写|发|订|定|买|开|跑|建|拍|听|读|念|打|退|换|转|去|来|给|带|拿|做|办|记|聊|说|讲|看|天气|文件|邮件|闹钟|订单|任务|电影|音乐|代码/u;

/** 指令项前的可重复短引导；`那就` 必须排在 `那` 前。 */
const COMMAND_DIRECTIVE_LEAD = '(?:那就|帮我|请|先|那)';

/** 无标点紧贴指令项的短口语前导（如「好的取消任务」「好啦继续」「没关系继续说」），不吞名词主语（如「车停了」）。 */
const COMMAND_INTERJECTION_LEAD =
  '(?:[好行嗯哦哎诶唉][的了啦嘞咯吧啊呀嘛呗哈]*|可以[的了啦]?|没事[了啦]?|没关系|知道了|明白了)';

/** 每个指令项都允许前置引导，于是「先帮我取消任务」「好啦继续」都能整句消费。 */
const COMMAND_LEAD = `(?:${COMMAND_DIRECTIVE_LEAD}|${COMMAND_INTERJECTION_LEAD})*`;

/** 指令后的语气尾（「停一下吧」「继续咯」）。 */
const COMMAND_TRAILING_PARTICLES = '[了吧啊呀嘛呗哈啦嘞咯]*';

/**
 * 取消语法。长词在前：`取消任务` 必须先于 `取消`，`停了` 必须先于暂停的单字 `停`。
 */
const CANCEL_CORE =
  '把(?:刚才的|这个|那个|当前的?)?任务(?:取消掉?|停掉|停了)'
  + '|取消(?:刚才的|这个|那个|当前)?任务'
  + '|任务取消'
  + '|(?:停止|终止|中止|中断|撤销|撤回)任务'
  + '|(?:不要|不用|别|不)(?:执行|查|弄|做|管|跑|搜|看)了'
  + '|停止执行'
  + '|取消掉?'
  + '|不要了'
  + '|不用了'
  + '|算了'
  + '|停止'
  + '|终止'
  + '|中止'
  + '|中断'
  + '|撤销'
  + '|停下'
  + '|停掉'
  + '|停了';

/**
 * 暂停语法。`停(?:一下|一停)` 必须先于单字 `停`；`停` 又排在取消的
 * `停下 / 停掉 / 停了` 之后（匹配器顺序），所以「停了」不会被读成暂停。
 */
const PAUSE_CORE =
  '暂停(?:一下)?'
  + '|停(?:一下|一停)'
  + '|等(?:一下|会儿|等)'
  + '|停';

/** 续播语法。`(?:接着|继续)刚才…` 覆盖「接着刚才继续说」等长组合。 */
const RESUME_CORE =
  '(?:接着|继续)刚才(?:继续)?(?:说|播|讲|的)?'
  + '|(?:接着|继续)(?:往下说|说下去|播报|说完|说|播|讲)'
  + '|(?:可以|现在)继续(?:说|播|讲)?'
  + '|把剩下的说完'
  + '|剩下的继续说'
  + '|恢复播报'
  + '|往下说'
  + '|说下去'
  + '|继续'
  + '|接着'
  + '|恢复';

type CommandIntent = Exclude<StopIntent, null>;

interface StopCommandMatcher {
  readonly intent: CommandIntent;
  readonly pattern: RegExp;
}

/** 每个位置按取消 → 暂停 → 续播尝试；一项消费完继续消费下一项（支持连喊）。 */
const STOP_COMMAND_MATCHERS: readonly StopCommandMatcher[] = [
  {
    intent: 'cancel',
    pattern: new RegExp(
      `^${COMMAND_LEAD}(?:${CANCEL_CORE})${COMMAND_TRAILING_PARTICLES}`,
      'u',
    ),
  },
  {
    intent: 'pause',
    pattern: new RegExp(
      `^${COMMAND_LEAD}(?:${PAUSE_CORE})${COMMAND_TRAILING_PARTICLES}`,
      'u',
    ),
  },
  {
    intent: 'resume',
    pattern: new RegExp(
      `^${COMMAND_LEAD}(?:${RESUME_CORE})${COMMAND_TRAILING_PARTICLES}`,
      'u',
    ),
  },
];

function codePointLength(value: string): number {
  return [...value].length;
}

/**
 * 一条分句必须由 1..n 个指令项完全消费；任何剩余实义都判 `null`。
 * 分句内出现多个意图时按取消 > 暂停 > 续播取最强的一个。
 */
function parseCommandClause(clause: string): StopIntent {
  let rest = clause;
  let cancel = false;
  let pause = false;
  let resume = false;

  while (rest.length > 0) {
    let consumed = '';
    for (const matcher of STOP_COMMAND_MATCHERS) {
      const match = matcher.pattern.exec(rest);
      if (match === null) {
        continue;
      }
      consumed = match[0]!;
      if (matcher.intent === 'cancel') {
        cancel = true;
      } else if (matcher.intent === 'pause') {
        pause = true;
      } else {
        resume = true;
      }
      break;
    }
    if (consumed === '') {
      return null;
    }
    rest = rest.slice(consumed.length);
  }

  if (cancel) {
    return 'cancel';
  }
  if (pause) {
    return 'pause';
  }
  return resume ? 'resume' : null;
}

/**
 * 前置口语分句（零词表）：短、无实义、不是问句/拒绝/人称/转折，也不是新动作。
 * 只用来跳过「收到」「OK」「没问题」这类过渡，不参与意图判定。
 */
function isConversationalPreamble(clause: string): boolean {
  const length = codePointLength(clause);
  return length >= 1
    && length <= PREAMBLE_MAX_CLAUSE_CODE_POINTS
    && !QUESTION_SHAPE.test(clause)
    && !PREAMBLE_FORBIDDEN.test(clause)
    && !LOCAL_WORK_OBJECTS.test(clause)
    && !NEWS_CUES.test(clause)
    && !CORRECTION_CUES.test(clause)
    && !isActionRequest(clause)
    && !isRealtimeFactRequest(clause);
}

/**
 * Classifies a whole utterance as a stop intent (cancel wins over pause, pause over resume).
 *
 * 分句切分 → 跳过前置口语分句 → 余下每条都必须是合法指令分句。
 * 指令后跟非指令（「取消任务，好啦」）、前置分句超长/带实义、问号、超长整句
 * 一律 `null`。
 */
export function classifyStopRequest(text: string): StopIntent {
  if (/[?？]/u.test(text)) {
    return null;
  }

  const clauses = text
    .split(STOP_CLAUSE_SEPARATOR)
    .filter((clause) => clause !== '');
  const joined = clauses.join('');
  const total = codePointLength(joined);
  if (total < 1 || total > STOP_MAX_CODE_POINTS) {
    return null;
  }

  const intents = clauses.map((clause) => parseCommandClause(clause));
  let commandStart = 0;
  while (commandStart < clauses.length && intents[commandStart] === null) {
    commandStart += 1;
  }
  if (commandStart === clauses.length) {
    return null;
  }

  let preambleCodePoints = 0;
  for (let index = 0; index < commandStart; index += 1) {
    preambleCodePoints += codePointLength(clauses[index]!);
    if (
      preambleCodePoints > PREAMBLE_MAX_TOTAL_CODE_POINTS
      || !isConversationalPreamble(clauses[index]!)
    ) {
      return null;
    }
  }

  if (intents.slice(commandStart).some((intent) => intent === null)) {
    return null;
  }
  if (intents.includes('cancel')) {
    return 'cancel';
  }
  if (intents.includes('pause')) {
    return 'pause';
  }
  return 'resume';
}

/** True when the utterance is a pure pause request: `classifyStopRequest(text) === 'pause'`. */
export function isPauseRequest(text: string): boolean {
  return classifyStopRequest(text) === 'pause';
}

/** True when the utterance is a pure resume request: `classifyStopRequest(text) === 'resume'`. */
export function isResumeRequest(text: string): boolean {
  return classifyStopRequest(text) === 'resume';
}

// ---------------------------------------------------------------- 句子的形态
//
// 下面三条原来住在 `fronted-agent.ts`，但 `routeTurn()` 要用它们，于是两个模块
// 互相 import。搬到这里之后依赖只有一个方向：**引擎 → 内核**。
// 外部（含 `tests/fronted-agent.test.ts`）仍从 `fronted-agent.ts` 导入 —— 那边原样转出。

/**
 * 「这句值得长期记住」的本地判据 —— 只用来**提议**，不写。
 *
 * 记忆是 L2 的单一职责（`MEMORY.md` 只有 `remember` 工具能追加）。L1 在这里只做
 * 「这句话像长期事实」的粗筛，把**用户原话**原样带去给 L2，由它决定写不写。
 * 这样提议不可能被模型改写成一句错误的事实，也不需要多一次模型调用。
 */
const MEMORY_PROPOSALS: readonly RegExp[] = [
  /^我(叫|姓|住|在|是)/,
  /记住/,
  /别忘了/,
  /我(最)?(喜欢|讨厌|不吃|爱吃)/,
  /我的.{0,8}是/,
];

/** 问句不是事实，绝不能拿去提议（实测「我姓什么来着」被 `^我姓` 误抓过） */
export const QUESTION_SHAPE = /[?？]|什么|哪|吗|呢|来着|多少|怎么|谁/;

/** 像不像值得提议长期记住的一句话（太长的不算：那是叙述，不是事实） */
export function looksMemorable(text: string): boolean {
  const t = text.trim();
  if (t === '' || t.length > 30) {
    return false;
  }
  if (QUESTION_SHAPE.test(t)) {
    return false;
  }
  return MEMORY_PROPOSALS.some((re) => re.test(t));
}

/** 短回话的形状：dsh 在等确认时，这类句子必须交给它，不能当闲聊答掉 */
const CONFIRM_WORDS: readonly string[] = [
  '好的', '好呀', '好啊', '好', '行', '可以', '对', '是', '嗯', '要', '不',
  '确认', '取消', '继续', '没错', '算了', '不用', '不要', '谢谢',
];

/** 这句像不像在回应上一句问话 */
export function looksLikeAnswer(text: string): boolean {
  const t = text.trim().replace(/[。！!，,、？?…\s]/g, '');
  if (t === '' || t.length > 8) return false;
  return CONFIRM_WORDS.some((w) => t.includes(w));
}

/**
 * 承接句的记号：只说「怎么讲」，不说讲什么。
 *
 * 纯机械，不做语义推断（和 `looksLikeAnswer` / `looksUnfinished` 同一条原则）。
 */
const FOLLOW_UP_CUES: readonly string[] = [
  '讲讲', '说说', '讲一下', '说一下', '展开', '详细', '具体', '梗概', '大概',
  '然后呢', '后来呢', '接着', '还有呢', '为什么', '怎么说',
  '你查吧', '查吧', '麻烦你了', '查好了吗', '查到了吗',
];

/**
 * 这句像不像在**接着上一轮追问**（没有主语，全靠上文）。
 *
 * 为什么要它：上一轮由 dsh 答完、用户紧接着说「你讲讲梗概。」——只有 6 个字，
 * 过得了快车道的字数闸，于是被送去 omni 直出。而 omni 那边只听过音频、
 * 不知道 dsh 答了什么，只能**编**（真机 `20261123-053719` 第 5 轮：10.40 s
 * 「人类在宇宙里发现一本神秘的书」）。这类句子必须留在**知道上文的那条路**上。
 *
 * 只认「短 + 有承接记号 + 没带专名」：带了《》「」或者超过 12 个字就是新问题，
 * 不敢拦 —— 拦错了是把能用 omni 的轮次白白扔给 dsh。
 */
export function looksLikeFollowUp(text: string): boolean {
  const t = text.trim();
  if (t === '' || t.length > 12) return false;
  if (/[《》「」『』"]/.test(t)) return false;
  return FOLLOW_UP_CUES.some((w) => t.includes(w));
}

/**
 * 显式查办进度词。刻意不收裸「好了吗 / 怎么样了」：那两句离开指代就是
 * 家常话（「饭好了吗」「电影怎么样了」），交给 Live 当闲聊答才对。
 */
const EXPLICIT_PROGRESS_CUES =
  /(?:查好了吗|查好了|查好没|查到了吗|查到了|查到没|搜好了吗|搜好了|搜好没|搜到了吗|搜到了|找好了吗|找到了吗|跑完了吗|跑完没|执行完了|办好了吗|办好没|弄好了吗|搞好了吗|做好了吗|还没好吗|还没好|还在跑吗|还在查吗|还在搜吗|还在弄吗|还在找吗|进度怎么样|进展怎么样|什么进度|到哪一步|到哪步|到哪了|还要多久|还得多久|(?:核对|核实|查证|核查)[^，。！？,.!?]{0,6}(?:好了吗|好没|好了没|好了没有|完了吗|完没|有结果了吗|有结果没|出结果了吗|出结果没))/u;

/** 指代前文任务的说法；单独出现不行，必须同时有进度状态词。 */
const PROGRESS_REFERENCE_CUE =
  /(?:刚才|刚刚|前面|之前|那个|这个|那件|这件|那条|这条|那项|这项|任务|后台|事情|事儿|问题|它|你[^，。！？]{0,8}查的)/u;

/** 进度状态词；单独出现也不行（同上，反例是「饭好了吗」）。 */
const PROGRESS_STATUS_CUE =
  /(?:好了吗|好没|好了没|好了没有|完了吗|完没|搞定了吗|搞定没|有结果了吗|有结果没|出结果了吗|出结果没|怎么样了|咋样了|进展|进度|到哪了|到哪一步|还要多久|还得多久|在跑吗|在查吗|在弄吗)/u;

/** 显式发起新查办动作：疑问句里夹着这些就是在下新指令，不是问旧任务。 */
const PROGRESS_NEW_ACTION =
  /(?:帮我查一下|帮我查查|查一下|查一查|搜一下|搜一搜|去查|再查|重新查|再搜|重新搜|拍照|拍张照|拍一张|提醒我|记住|写一个|写一下|改一下|修一下|打开|关掉|关闭|删除|删掉|发个|发一条)/u;

/** 第一人称过去陈述：我昨天查好了。这是讲结果，不是问进度。 */
const PROGRESS_PAST_STATEMENT =
  /^我(?:昨天|前天|刚才|刚刚|已经)?[^，。！？]{0,4}(?:查好了|查到了|搜好了|找到了|弄好了|搞好了|办好了|做好了|跑完了)/u;

/**
 * 窄白名单进度查询：仅在后台有活跃待汇报任务时放行直答进度，
 * 排在 `FOLLOW_UP_CUES`（含「查好了吗」）之前，避免把进度询问误派 dsh。
 *
 * 只认两种形态：显式查办进度问句，或「指代 + 进度状态」组合。
 * 停控、钟点、实时事实、新闻/纠偏/技术参数、写操作、新动作与过去陈述
 * 全部留在原路径；长度上限按码点算，避免长句被半句关键词误放行。
 */
export function isProgressInquiry(text: string): boolean {
  const t = text.trim();
  if (t === '' || [...t].length > 24) return false;
  if (classifyStopRequest(t) !== null) return false;
  if (isRealtimeFactRequest(t)) return false;
  if (
    NEWS_CUES.test(t)
    || TECH_PARAM_CUES.test(t)
    || CORRECTION_CUES.test(t)
    || NEGATED_CORRECTION.test(t)
    || BUSINESS_WRITE_CUES.test(t)
    || OBJECT_FIRST_WRITE.test(t)
  ) {
    return false;
  }
  if (
    PROGRESS_NEW_ACTION.test(t)
    || PROGRESS_PAST_STATEMENT.test(t)
    || hasFreshVerificationClause(t)
    || (!EXPLICIT_PROGRESS_CUES.test(t) && VERIFICATION_ACTION_CUES.test(t))
  ) {
    return false;
  }
  return EXPLICIT_PROGRESS_CUES.test(t)
    || (PROGRESS_REFERENCE_CUE.test(t) && PROGRESS_STATUS_CUE.test(t));
}

export interface RouteContext {
  /** 音频直出车道（Live）现在能不能接活。**只报事实**：off=没开、down=断了 */
  readonly live: 'ready' | 'down' | 'off';
  /** 级联快车道能不能接活（有 key、没超历史窗口） */
  readonly cascade: boolean;
  /** dsh 上一轮末尾在等用户回话（「你要删哪条？」这种） */
  readonly dshAwaiting: boolean;
  /** 上一轮是谁答的（`null` = 还没有过一轮） */
  readonly lastLane: Lane | null;
  /** 后台是否存在活跃待汇报任务；仅在此为真时进度查询白名单生效。 */
  readonly hasActiveReportable?: boolean;
}

export interface RouteDecision {
  readonly lane: Lane;
  /** 为什么这么判。落进 `agent.lane.why` —— 路由错了要能一眼看出是哪条规则 */
  readonly why: string;
}

/**
 * 判这一轮先由谁答。
 *
 * 顺序即优先级。前三条是**硬规则**，它们不省钱、也不图快，是为了不出错：
 *
 * 1. `dsh-awaiting`——dsh 在等一句确认/参数，短回话（「好的」「不用」）交给快车道
 *    会被当成闲聊答掉，业务链直接断。
 * 2. `memorable`——「我叫什么」「记住这个」必须由带记忆的那条路处理。
 * 3. `stick-to-dsh`——上一轮 dsh 答的、这一轮是无主语短追问（「你讲讲梗概」）。
 *    omni 只听过用户的声音，不知道 dsh 答了什么，交给它只能编
 *    （真机 `20261123-053719` 第 5 轮：10.40 s 胡话）。
 *
 * 之后才是「谁有空谁上」，而且 **Live 只看健康度**：
 * 它听得见整段音频、能自己决定要不要转交，实现上没有任何字数/形态前提。
 */
export function routeTurn(text: string, ctx: RouteContext): RouteDecision {
  if (ctx.dshAwaiting && looksLikeAnswer(text)) {
    return { lane: 'dsh', why: 'dsh-awaiting' };
  }
  if (looksMemorable(text)) {
    return { lane: 'dsh', why: 'memorable' };
  }
  // 窄白名单只在后台真有活跃待汇报任务时生效；没有这个事实时，
  // 「查好了吗」仍按原来的 stick-to-dsh 承接规则走。
  if (ctx.hasActiveReportable === true && isProgressInquiry(text)) {
    if (ctx.live === 'ready') return { lane: 'live', why: 'progress-inquiry' };
    if (ctx.cascade) return { lane: 'cascade', why: 'progress-inquiry' };
    return { lane: 'dsh', why: 'no-fast-lane' };
  }
  if (isActionRequest(text)) {
    return { lane: 'dsh', why: 'action' };
  }
  if (ctx.lastLane === 'dsh' && looksLikeFollowUp(text)) {
    return { lane: 'dsh', why: 'stick-to-dsh' };
  }
  if (ctx.live === 'ready') {
    return { lane: 'live', why: 'live-ready' };
  }
  if (ctx.cascade) {
    return { lane: 'cascade', why: ctx.live === 'off' ? 'cascade-only' : 'live-down' };
  }
  return { lane: 'dsh', why: 'no-fast-lane' };
}
