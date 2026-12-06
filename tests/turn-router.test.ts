import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import {
  isActionRequest,
  isCancelRequest,
  isClockTimeRequest,
  isPauseRequest,
  isRealtimeFactRequest,
  looksLikeAnswer,
  looksLikeFollowUp,
  looksMemorable,
  needsBackendVerification,
  routeTurn,
  type RouteContext,
} from '../src/turn-router.ts';

const base: RouteContext = { live: 'ready', cascade: true, dshAwaiting: false, lastLane: null };

test('Live 只要健康就接活 —— 与字数/形态无关', () => {
  // 这条是重构的核心：omni 的准入曾经被 qwen-flash 的 14 字上限决定，
  // 于是「22 字的知识题」被拒在 omni 门外，而 6 字的「你讲讲梗概」反而放进去。
  const long = '你看过波兰作家莱姆写的《其主之声》吗？';
  assert.deepEqual(routeTurn(long, base), { lane: 'live', why: 'live-ready' });
  assert.deepEqual(routeTurn('好。', base), { lane: 'live', why: 'live-ready' });
});

test('dsh 在等回话：短回话直接给 dsh，不喂给快车道当闲聊', () => {
  const ctx: RouteContext = { ...base, dshAwaiting: true };
  assert.deepEqual(routeTurn('好的。', ctx), { lane: 'dsh', why: 'dsh-awaiting' });
  // 不是回话形状就照常走 Live
  assert.equal(routeTurn('今天天气怎么样', ctx).lane, 'live');
});

test('记忆提议必须走 dsh', () => {
  assert.deepEqual(routeTurn('记住我叫小林', base), { lane: 'dsh', why: 'memorable' });
});

test('上一轮 dsh 答过 + 本轮无主语短追问 → 粘回 dsh', () => {
  // 真机 `20261123-053719` 第 5 轮：第 4 轮 dsh 说「只是知道梗概」，
  // 用户追问「你讲讲梗概。」6 个字进了 omni，omni 编了 10.40 s 的《奇书》。
  const ctx: RouteContext = { ...base, lastLane: 'dsh' };
  assert.deepEqual(routeTurn('你讲讲梗概。', ctx), { lane: 'dsh', why: 'stick-to-dsh' });
});

test('粘性只认短追问：带专名/书名的长句照常给 Live', () => {
  const ctx: RouteContext = { ...base, lastLane: 'dsh' };
  assert.equal(routeTurn('那你觉得《其主之声》这本书值得读吗？', ctx).lane, 'live');
});

test('上一轮是 Live 时不触发粘性', () => {
  const ctx: RouteContext = { ...base, lastLane: 'live' };
  assert.equal(routeTurn('你讲讲梗概。', ctx).lane, 'live');
});

test('isActionRequest 与 routeTurn 共用同一份动作动词表', () => {
  for (const text of ['帮我查一下天气', '定个明天八点的闹钟', '记一下这个单号']) {
    assert.equal(isActionRequest(text), true, `「${text}」应当算动作`);
  }
  for (const text of ['你今天怎么样', '你看过星球大战没']) {
    assert.equal(isActionRequest(text), false, `「${text}」不是动作请求`);
  }
});

test('只会说的两条车道接不了「有副作用」的动作 → 直接给 dsh', () => {
  // 这几条交给快车道的后果不是慢，是**静默失败**：它答"好的，记下了"，
  // 而提醒根本没建。判据只看动作词，不看引擎、不看字数、不看有没有阿拉伯数字。
  for (const text of ['帮我记一下 3 点的会', '提醒我明天交电费', '把那个闹钟关掉']) {
    assert.deepEqual(routeTurn(text, base), { lane: 'dsh', why: 'action' }, text);
  }
});

test('Live 断了退级联，没开就直说 cascade-only', () => {
  assert.deepEqual(routeTurn('你好。', { ...base, live: 'down' }), {
    lane: 'cascade',
    why: 'live-down',
  });
  assert.deepEqual(routeTurn('你好。', { ...base, live: 'off' }), {
    lane: 'cascade',
    why: 'cascade-only',
  });
});

test('两条快车道都不可用 → dsh（出声优先于速度）', () => {
  assert.deepEqual(routeTurn('你好。', { ...base, live: 'down', cascade: false }), {
    lane: 'dsh',
    why: 'no-fast-lane',
  });
});

test('叙述句里的动作动词不误判成命令', () => {
  // 真机：含「关掉」但是在讲电影，不该派 dsh。
  for (const text of [
    '电影里主角把门关掉那段真紧张。',
    '小说里他把门关掉了',
    '书里写他关掉了灯',
    '故事里主角把城门关掉',
    '这段剧情是他把门关掉',
    '那一幕他把灯关掉了',
    '演的就是把门关掉',
  ]) {
    assert.equal(isActionRequest(text), false, `「${text}」是叙述`);
  }
  // 同一批叙述词，一旦对着助手下令，仍是动作。
  for (const text of [
    '帮我把电影里那盏灯关掉',
    '给我把那段删掉',
    '请关掉那段提醒',
    '替我把故事里的闹钟关掉',
    '把我那段录音删掉',
    '把刚才电影里定的闹钟关掉',
  ]) {
    assert.equal(isActionRequest(text), true, `「${text}」是在下令`);
  }
});

test('真实指令仍命中动作表，叙述句不再因关掉进 dsh', () => {
  for (const text of [
    '帮我打开客厅的灯',
    '把刚才定的七点闹钟关掉',
    '关掉提醒',
    '删掉这条',
    '记一下这个单号',
    '查一下天气',
  ]) {
    assert.equal(isActionRequest(text), true, `「${text}」应当算动作`);
    assert.equal(routeTurn(text, base).why, 'action', `「${text}」仍走 action`);
  }
  assert.equal(routeTurn('电影里主角把门关掉那段真紧张。', base).lane, 'live');
});

test('挂断与拍照这类设备/会话控制动作走 dsh，叙述句与道别口语仍放行', () => {
  // 挂断和拍照都是**有副作用**的 MCP 工具调用（end_session / take_photo）：
  // 交给只会说话的快车道，结果就是「好的，拜拜」之后连接还挂着。
  for (const text of [
    '挂断',
    '把电话挂断',
    '挂了吧',
    '退出对话',
    '结束对话',
    '不聊了',
    '拍张照',
    '拍照',
    '看看前面是什么',
    '帮我认一下',
  ]) {
    assert.equal(isActionRequest(text), true, `「${text}」应当算动作`);
    assert.deepEqual(routeTurn(text, base), { lane: 'dsh', why: 'action' }, text);
  }

  // 叙述里的「挂断」是别人的动作；「拜拜呀」「晚安呀」只是道别口语，
  // 不能因为放宽动作表被误派给 dsh（见 tests/cascade-agent.test.ts:1286）。
  for (const text of ['电影里主角把电话挂断那段真紧张', '拜拜呀', '晚安呀']) {
    assert.equal(isActionRequest(text), false, `「${text}」不是动作请求`);
    assert.equal(routeTurn(text, base).lane, 'live', text);
  }
});

test('isClockTimeRequest 只认此刻钟点与今天日期', () => {
  for (const text of [
    '现在几点',
    '现在几点了？',
    '几点了',
    '几点钟',
    '现在什么时间',
    '现在是什么时间',
    '今天几月几号',
    '今天是几月几号星期几？',
    '今天几月几号星期几',
    '今天几号',
    '今天是几号',
    '今天星期几',
    '今天是星期几',
    '今天周几',
    '今天礼拜几',
    '现在几号',
    '现在是几点了',
  ]) {
    assert.equal(isClockTimeRequest(text), true, `「${text}」是钟点/日期`);
    assert.equal(isRealtimeFactRequest(text), true, `「${text}」也是实时事实`);
  }
  for (const text of [
    '我明天下午三点开会',
    '今天心情不错',
    '我觉得今天心情还不错。',
    '现在停下来想想',
    '记一下我明天下午三点要开会。',
    '你看过星球大战没',
  ]) {
    assert.equal(isClockTimeRequest(text), false, `「${text}」不是在问钟点`);
  }
});

test('isRealtimeFactRequest 只认会过期的外部事实', () => {
  for (const text of [
    '明天北京天气怎么样？',
    '今天天气怎么样',
    '外面现在在下雨吗？',
    '后天会下雪吗',
    '现在空气质量怎么样',
    '外面温度多少',
    '天气怎么样',
    '下不下雨',
    '会下雨吗',
    '英伟达今天股价多少？',
    '股价多少',
    '股票怎么样',
    '汇率涨了吗',
    '比分多少',
    '金价跌了没',
    '油价多少',
    '今天的汇率',
    '今天比分',
    '从这里开车去双流机场堵不堵？',
    '堵车吗',
    '路况怎么样',
    '开过去要多久',
    '开车去公司要多久',
  ]) {
    assert.equal(isRealtimeFactRequest(text), true, `「${text}」要查实时`);
  }
  for (const text of [
    '水在标准大气压下多少度沸腾',
    '水在标准大气压下多少度沸腾？',
    '他还写过哪些作品',
    '他还写过哪些作品？',
    '你看过星球大战没',
    '你看过星球大战没？',
    '今天心情不错',
    '我觉得今天心情还不错。',
    '我今天加班好累啊',
    '我今天加班好累啊。',
    '我明天下午三点开会',
    '现在停下来想想',
    '你好呀，今天过得怎么样？',
    '电影里主角把门关掉那段真紧张。',
    '眼镜现在还剩多少电？',
    '记一下我明天下午三点要开会。',
  ]) {
    assert.equal(isRealtimeFactRequest(text), false, `「${text}」不是实时事实`);
    assert.equal(isClockTimeRequest(text), false, `「${text}」也不是钟点`);
  }
});

test('条件假设句不是天气查询，显式发问仍是', () => {
  for (const text of [
    '如果明天下午不下雨的话我们就去公园走一圈。',
    '要是今天不下雨我就去跑步。',
    '假如明天下雪的话就不出门了。',
  ]) {
    assert.equal(isRealtimeFactRequest(text), false, `「${text}」是条件假设，不是在问天气`);
  }
  for (const text of [
    '明天北京天气怎么样？',
    '外面现在在下雨吗？',
    '今天会下雨吗',
    '今天温度多少',
    '今天空气质量怎么样',
    '现在外面下不下雨',
    '如果今天下雨的话，明天天气怎么样？',
  ]) {
    assert.equal(isRealtimeFactRequest(text), true, `「${text}」仍是天气提问`);
  }
});

test('显式取消：只认短句，别把正常说话当成中断指令', () => {
  // 用户明确说「不要了」才取消在跑的 dsh 任务；插话（打断）走的是**放手**，
  // 答案跑完会回注记忆。这条判据把两种意图分开。
  for (const said of [
    '算了',
    '算了。',
    '别查了',
    '不用了',
    '取消',
    '取消任务',
    '取消任务。',
    '取消任务取消任务。',
    '不用查了，取消任务。',
    '好了，不用查了，取消任务吧。',
    '哎，先帮我取消任务',
    '帮我取消这个任务',
    '把任务取消掉吧',
    '把刚才的任务取消了吧',
    '取消了吧',
    '停止',
    '别管了',
    '算了算了',
    '停下停下',
    '先别查了',
  ]) {
    assert.equal(isCancelRequest(said), true, `「${said}」应当算取消`);
  }
  assert.equal(isPauseRequest('停一下'), true, 'T14: 停一下是暂停');
  assert.equal(isCancelRequest('停一下'), false, 'T14: 停一下保留后台任务');
  for (const said of [
    '算了算了他算得对',
    '你算什么？',
    '不用了但我还想知道结果',
    '那台机器算什么配置',
    '好了',
    '好了好了',
    '行了',
    '帮我',
    '取消了吗？',
    '任务取消了没',
    '为什么没有取消任务？',
    '怎么取消任务',
    '',
    '。。。',
  ]) {
    assert.equal(isCancelRequest(said), false, `「${said}」是正常说话`);
  }
});

// ---------------------------------------------------------------- 依赖方向
//
// 这三条判据原来住在 `fronted-agent.ts`，而 `routeTurn()` 又要用它们 ——
// `turn-router` → `fronted-agent` → `turn-router` 的循环依赖在 ESM 下能跑，
// 但谁先初始化谁就踩 TDZ，而且「内核不 import 引擎」这个分层名存实亡。

test('内核不反向依赖引擎：turn-router 不导入 fronted-agent', () => {
  const source = readFileSync(new URL('../src/turn-router.ts', import.meta.url), 'utf8');
  const imports = source.match(/from\s+'[^']+'/gu) ?? [];
  assert.deepEqual(
    imports.filter((line) => line.includes('fronted-agent')),
    [],
    `内核不许 import 引擎（循环依赖）：${JSON.stringify(imports)}`,
  );
  // 正向的依赖仍然只有 `conversation-ledger` 之类纯类型（这里不断言具体清单，
  // 只保证没有回到引擎那条边 —— 上面那条就是它）。
});

test('句子的形态判据住在内核里：三条都还能用', () => {
  // 直接引用的是 `turn-router.ts` 的导出（不是 `fronted-agent` 的转出）。
  assert.equal(looksLikeAnswer('好的。'), true);
  assert.equal(looksLikeAnswer('你叫什么名字'), false);
  assert.equal(looksMemorable('我姓袁。'), true);
  assert.equal(looksMemorable('我姓什么来着'), false);
  assert.equal(looksLikeFollowUp('你讲讲梗概。'), true);
  assert.equal(looksLikeFollowUp('那你觉得《其主之声》这本书值得读吗？'), false);
});

// ---------------------------------------------------- 工具 / 工作 / 核查类动作词
//
// 真机 2026-11-26 ：「去看看那个任务还在跑没有」「帮我核实一下」「查一下本机活跃开发
// 的项目」这些句子在旧动词表里一个都不命中 —— 要么被 Live 抢答，要么走快车道编答案。
// 下面这批是补进来的动词；叙述句必须继续放行（不然讲到电影里的动作就被派去执行）。

test('工具/工作/核查类动词算动作请求，叙述句仍放行', () => {
  for (const text of [
    '去看看那个任务还在跑没有',
    '帮我看一下日志',
    '帮我查一下本机的端口',
    '帮我找一下那个配置',
    '检查一下服务还活着没',
    '核实一下刚才那个结论',
    '确认一下现在有没有在跑',
    '你查查看有没有报错',
    '再搜一搜这个错误',
    '找一下那个文件',
    '跑一下单元测试',
    '运行一下构建脚本',
    '执行一下那条命令',
    '编译一下看看',
    '构建一下前端',
    '测试一下这个接口',
    '提交一下改动',
    '推送一下这个分支',
    '改一下这个配置',
    '修一下那个空指针',
    '写一个脚本',
    '写一下说明',
    '新建一个目录',
    '创建一个分支',
    '分析一下这段日志',
    '总结一下今天的新闻',
    '翻译一下这段英文',
  ]) {
    assert.equal(isActionRequest(text), true, `「${text}」应当算动作`);
  }

  // 同一批词出现在叙述/评论里，仍然是对内容的描述，不是对助手的指令。
  for (const text of [
    '电影里主角把门关掉那段真紧张。',
    '这段剧情里他跑了一下就摔了',
    '书里写他改了一下结局',
    '小说里那人创建了一个王国',
  ]) {
    assert.equal(isActionRequest(text), false, `「${text}」是叙述`);
  }

  // 寒暄、心情、日程陈述里没有任何动作词。
  for (const text of ['你好呀', '今天心情不错', '我明天下午三点开会']) {
    assert.equal(isActionRequest(text), false, `「${text}」不是动作请求`);
  }
});

// ------------------------------------------------------- needsBackendVerification
//
// 这条判据是给 Wave 2 的 `LiveOrchestrator.decideLiveTurn` 用的：命中就强收进
// `live_with_bg_guard`，先把 Live 的音频拦下来，再保底派 dsh。
//
// 泛问专名由 `entity-divergence.ts` 的 `hasEntityQuery` 在 `LiveOrchestrator.decideLiveTurn`
// 里统一收进 `live_with_bg_guard`，本函数只负责纠正/核查/本机开发/新闻/技术参数。

test('needsBackendVerification：用户纠正、质疑、要求用工具核查 → true', () => {
  for (const text of [
    // 真机原句：Bangumi 被听成「班固密」，纠正后 Live 仍继续猜
    '我说的是本古迷',
    '我说的是班固密',
    '我说的是本机活跃开发的项目',
    '你听错了，是班固密',
    '你搞错了，那不是汉书',
    '你答错了',
    '你说错了，我没问历史',
    '别瞎编了',
    '别编了，你根本不知道',
    '这是你编的吧',
    '不是这个，换一个',
    '不对，我说的是本古迷',
    '不对，重新查',
    // 要求用工具 / 去看 / 去核实（真机第 2 条原句）
    '用工具查一下',
    '你用工具调用试试',
    '你不是有工具调用能力吗？你去看看那个任务还在跑没有？',
    '你去看看那个任务还在跑没有',
    '重新查一遍',
    '再查一次',
    '再搜一次',
    '去核实一下',
    '去查证一下',
    '帮我核实',
  ]) {
    assert.equal(needsBackendVerification(text), true, `「${text}」超出 Live 能力`);
  }
});

test('needsBackendVerification：本机/项目/新闻/技术参数查证 → true', () => {
  for (const text of [
    '查一下本机活跃开发的项目',
    '本机有哪些服务在跑',
    '看看本地仓库的状态',
    '工作区里有什么改动',
    '代码库里这个函数在哪个文件',
    'git 现在在哪个分支',
    '最近的提交记录有哪些',
    '日志里有没有报错',
    '端口被谁占了',
    '跑一下单元测试',
    '今天发生了哪些新闻',
    '今天有什么新闻',
    '最新新闻有哪些',
    '热搜上有什么',
    '头条是什么',
    'dsh 插件生态怎么样',
    '模型支持多长上下文',
    '这个框架和那个框架有什么区别',
    '这个 API 的调用限制是多少',
    'SDK 怎么配',
  ]) {
    assert.equal(needsBackendVerification(text), true, `「${text}」必须后台核实`);
  }
});

test('needsBackendVerification：闲聊、常识、看法、进度追问 → false（留给 Live）', () => {
  for (const text of [
    // 寒暄 / 闲聊 / 条件假设
    '你好呀',
    '今天过得怎么样？',
    '我今天加班好累啊',
    '讲个笑话',
    '如果明天下午不下雨的话我们就去公园走一圈。',
    // 看法与生活常识
    '你看过星球大战没？',
    '水在标准大气压下多少度沸腾？',
    '他还写过哪些作品？',
    // 纯情绪抱怨：出现工作词也不派单
    '今天写代码好累啊',
    '今天单元测试跑得好慢',
    '本机最近好卡啊',
    // 泛问专名：由编排器的 hasEntityQuery 统一收进守卫轮，这里不重复判断
    '你知道波兰作家莱姆吗？',
    '奇耻之身是什么？',
    '索拉里斯星是什么？',
    // 随口问任务进度：Live 读单槽快照就能答
    '查好没？',
    '还没好吗？',
    '还在跑吗？',
    '好了吗？',
    // 问设备电量：走 isRealtimeFactRequest 那条，不属于查证
    '眼镜现在还剩多少电？',
  ]) {
    assert.equal(needsBackendVerification(text), false, `「${text}」应当留给 Live`);
  }
  assert.equal(needsBackendVerification('   '), false);
});
