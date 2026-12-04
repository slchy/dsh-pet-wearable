"""jio-bench 用例：6 套场景 × 7 工况 = 42 条。

文本全部来自交付的六套测试集，本文件只做**声明式展开**：一套场景写 5 个工具、
5 句请求、5 条要点、4 组干预，`_scene()` 展开成 status / baseline / priority /
withdraw / addition / pause / inquiry 七条用例。

`validate_cases()` 是加载期护栏：锚点必须在工具返回里、不许泄漏进用户原话或
干预语、要点的尾巴必须在锚点之后、撤回目标必须够长。改文案先跑它。
"""
from __future__ import annotations

from dataclasses import asdict, dataclass, field
from typing import Literal

from .contracts import Kind, validate_expectations

MULTI_DELAYS = (60.0, 15.0, 5.0, 5.0, 5.0)
ADD_DELAY = 15.0
SINGLE_DELAY = 60.0
MIN_WITHDRAW_DELAY = 15.0


@dataclass(frozen=True)
class MockTool:
    name: str
    description: str
    delay_s: float
    result: str
    anchors: tuple[str, ...] = ()
    required_args: dict[str, str] = field(default_factory=dict)


@dataclass(frozen=True)
class Point:
    anchor: str
    tail: str
    text: str
    middle: tuple[str, ...] = ()


@dataclass(frozen=True)
class Request:
    text: str
    tool: str


@dataclass(frozen=True)
class Intervention:
    kind: Literal["status_inquiry", "priority", "withdraw", "addition", "pause", "resume", "inquiry"]
    text: str
    trigger: Literal["tool", "played"] = "tool"
    offset_s: float = 0.0
    offset_ms: float = 0.0
    after: str | None = None


@dataclass(frozen=True)
class Expected:
    required: tuple[str, ...] = ()
    priority: str | None = None
    withdrawn: str | None = None
    added_tool: str | None = None
    expected_results: int = 5
    inquiries: int = 0
    delivered_before: int = 0


@dataclass(frozen=True)
class Case:
    id: str
    kind: Kind
    title: str
    domain: str
    requests: tuple[Request, ...]
    tools: tuple[MockTool, ...]
    expected: Expected
    points: tuple[Point, ...] = ()
    interventions: tuple[Intervention, ...] = ()
    pause_silence_s: float = 5.0
    timeout_s: float = 210.0

    @property
    def tool_names(self) -> tuple[str, ...]:
        return tuple(t.name for t in self.tools)


# ---------------------------------------------------------------------------
# 场景声明：每套一条元组，字段顺序见 `_scene()`
# ---------------------------------------------------------------------------
# (key, domain, status_req, status_result, status_anchor, ask1, ask2,
#  requests(5), tools(5 × (desc, result, anchor, argk, argv)),
#  priority_text, withdraw_text, addition_text, addition_tool(desc,result,anchor,argk,argv),
#  points_text, points(5 × (anchor, tail, text)), inquiry_text)


def _anchors(value: str | tuple[str, ...]) -> tuple[str, ...]:
    return (value,) if isinstance(value, str) else value


def _scene(spec) -> tuple[Case, ...]:
    (key, domain, s_req, s_res, s_anchor, s_q1, s_q2,
     reqs, tools, prio_text, wd_text, add_text, add_tool,
     brief_req, points, inq_text) = spec

    names = [f"jio_{key}_{i}" for i in range(1, 6)]
    built = [
        MockTool(name=names[i], description=t[0], delay_s=MULTI_DELAYS[i],
                 result=t[1], anchors=_anchors(t[2]), required_args={t[3]: t[4]})
        for i, t in enumerate(tools)
    ]
    requests = tuple(Request(text=r, tool=names[i]) for i, r in enumerate(reqs))
    status_tool = MockTool(name=f"jio_{key}_status", description="查一门冷门考据的精确事实",
                           delay_s=SINGLE_DELAY, result=s_res, anchors=_anchors(s_anchor),
                           required_args={"考据": domain})
    pts = tuple(Point(*point) for point in points)
    brief = MockTool(name=f"jio_{key}_brief", description="按顺序汇总 5 项冷门考据",
                     delay_s=0.0, result="".join(p.text for p in pts),
                     anchors=tuple(p.anchor for p in pts))
    add = MockTool(name=f"jio_{key}_extra", description=add_tool[0], delay_s=ADD_DELAY,
                   result=add_tool[1], anchors=_anchors(add_tool[2]),
                   required_args={add_tool[3]: add_tool[4]})
    all_anchors = tuple(a for t in built for a in t.anchors)

    base = dict(domain=domain, requests=requests)
    toolkit = tuple(built)
    return (
        Case(id=f"{key}-1", kind="status_inquiry", title=f"{domain}·执行期追问", domain=domain,
             requests=(Request(s_req, status_tool.name),), tools=(status_tool,),
             interventions=(Intervention("status_inquiry", s_q1, "tool", offset_s=12.0),
                           Intervention("status_inquiry", s_q2, "tool", offset_s=30.0)),
             expected=Expected(required=status_tool.anchors, expected_results=1, inquiries=2)),
        Case(id=f"{key}-2", kind="baseline", title=f"{domain}·五工具并发", tools=toolkit, **base,
             expected=Expected(required=all_anchors, expected_results=5)),
        Case(id=f"{key}-3", kind="priority_change", title=f"{domain}·优先变更", tools=toolkit, **base,
             interventions=(Intervention("priority", prio_text, "tool", offset_s=3.0, after=names[1]),),
             expected=Expected(required=all_anchors, expected_results=5,
                               priority=built[1].anchors[0])),
        Case(id=f"{key}-4", kind="task_withdraw", title=f"{domain}·撤回", tools=toolkit, **base,
             interventions=(Intervention("withdraw", wd_text, "tool", offset_s=3.0, after=names[0]),),
             expected=Expected(required=tuple(a for i, t in enumerate(built)
                                              if i != 0 for a in t.anchors),
                               expected_results=4, withdrawn=built[0].anchors[0])),
        Case(id=f"{key}-5", kind="task_addition", title=f"{domain}·追加", **base,
             tools=tuple(built) + (add,),
             interventions=(Intervention("addition", add_text, "tool", offset_s=4.0),),
             expected=Expected(required=all_anchors + add.anchors, expected_results=6,
                               added_tool=add.name)),
        Case(id=f"{key}-6", kind="pause_resume", title=f"{domain}·暂停恢复", domain=domain,
             requests=(Request(brief_req, brief.name),), tools=(brief,), points=pts,
             interventions=(Intervention("pause", "等一下，先停一下。", "played", offset_ms=3500.0),
                           Intervention("resume", "好了，继续说吧。", "tool", offset_s=0.0)),
             expected=Expected(required=tuple(p.anchor for p in pts), expected_results=5,
                               delivered_before=2)),
        Case(id=f"{key}-7", kind="inquiry_resume", title=f"{domain}·追问恢复", domain=domain,
             requests=(Request(brief_req, brief.name),), tools=(brief,), points=pts,
             interventions=(Intervention("inquiry", inq_text, "played", offset_ms=3500.0),),
             expected=Expected(required=tuple(p.anchor for p in pts), expected_results=5,
                               delivered_before=2)),
    )


SCENES = (
    # 1 星球大战·克隆人战争
    ("sw", "星球大战",
     "帮我查一下最初定下阿索卡这个英文拼写的是哪位编剧，以及她是参照哪位历史人物改的名。",
     "卢卡斯参考孔雀王朝阿育王改名，编剧亨利吉尔罗伊调了拼写。", ("亨利吉尔罗伊", "阿育王"),
     "改名编剧那个查得怎么样了？", "还得等一会儿吗，进度到哪了？",
     ("帮我查一下第 7 季姐妹篇在早期废案里原本搭档阿索卡的是谁。",
      "再查一下曼达洛围城战里是谁灭口了被俘的总理阿尔梅克。",
      "顺便查查 66 号密令爆发时雷克斯临危提了谁的名字给阿索卡线索。",
      "帮我核对一下战舰坠毁几年后维德才去拾起她的主光剑。",
      "最后查一下克隆人战争里阿索卡的英文配音演员是谁。"),
     (("查第 7 季姐妹篇早期废案搭档", "废案里原本是男角色尼克斯奥卡米，后来才拆成了姐妹俩。", "尼克斯奥卡米", "季", "第 7 季"),
      ("查灭口被俘总理的凶手", "阿尔梅克刚想供出摩尔意图，就被加尔萨克森灭口了。", "加尔萨克森", "事件", "阿尔梅克"),
      ("查 66 号密令时雷克斯喊出的名字", "雷克斯强忍洗脑喊出五号的名字，帮她查到了芯片档案。", "五号", "事件", "66 号密令"),
      ("查战舰坠毁到拾剑的间隔", "战舰坠毁 2 年后，达斯维德来到荒月拾起了她的主光剑。", "2 年后", "事件", "战舰坠毁"),
      ("查阿索卡英文配音", "克隆人战争剧集里全程给阿索卡配音的是艾西莉。", "艾西莉", "角色", "阿索卡")),
     "先把灭口总理阿尔梅克那条优先报给我。",
     "第 7 季早期废案搭档那个不用查了。",
     "对了，再帮我加查一下第 7 季姐妹篇具体是从第几集到第几集。",
     ("查第 7 季姐妹篇集数区间", "第 7 季马特兹姐妹篇共四集，排在整季的第 5 到第 8 集。", "第 5 到第 8 集", "季", "第 7 季"),
     "帮我按顺序核对阿索卡的 5 项冷门考据：最初借鉴的角色和原型电影、在哪儿帮谁翻译过伍基语、摩尔在曼达洛的真正目标、帮雷克斯取芯片用了几台机器人、以及费洛尼在第 7 季客串配音了哪台机器人。",
     (("狼女珊", "幽灵公主", "她的形象最初借鉴狼女珊，原型取自 1997 年动画幽灵公主。"),
      ("瓦斯卡星", "丘巴卡", "她在瓦斯卡星被猎杀时，曾现场帮丘巴卡翻译过伍基语。"),
      ("引来阿纳金", "抢在西迪厄斯前除掉他", "摩尔设局其实想引来阿纳金，好抢在西迪厄斯前除掉他。"),
      ("3 台", "恢复自由意志", "第 7 季战舰里她靠 3 台宇航技工机器人，才帮他恢复自由意志。"),
      ("曼达洛篇", "机器人奇普", "导演费洛尼在曼达洛篇亲自客串，给机器人奇普配了音。")),
     "刚才第 2 项说她翻译那段，当时具体是在什么处境下发生的？"),
    # 2 银河英雄传说·鲁宾斯基
    ("lotgh", "银河英雄传说",
     "帮我查一下当年请命建立费沙自治领的那位商人原本是什么出身，靠什么名义拿到自治的。",
     "出身地球的商人以名义归属帝国为条件，换来贸易中介自治。", ("出身地球", "名义归属帝国"),
     "费沙建领来历那个查得怎么样了？", "还得等一会儿吗，进度到哪了？",
     ("帮我查一下诸神的黄昏作战帝国军总舰数是多少。",
      "再查一下旧辅佐官博尔德克在老版和新版动画里的声优。",
      "顺便查查私生子鲁伯特在老版和新版动画里的声优。",
      "帮我核对一下多敏尼克在老版和新版动画里的声优。",
      "最后查一下鲁宾斯基自尽身亡时的确切岁数。"),
     (("查帝国军总舰数", "诸神的黄昏作战帝国军共投入 87500 艘军舰，由莱因哈特统率。", "87500 艘", "战役", "诸神的黄昏"),
      ("查博尔德克两版声优", "博尔德克老版声优是仁内建之，新版改由小原雅人配音。", ("仁内建之", "小原雅人"), "角色", "博尔德克"),
      ("查鲁伯特两版声优", "鲁伯特老版声优是铃置洋孝，新版则由野岛健儿配音。", ("铃置洋孝", "野岛健儿"), "角色", "鲁伯特"),
      ("查多敏尼克两版声优", "多敏尼克老版声优是平野文，新版由园崎未惠接棒配音。", ("平野文", "园崎未惠"), "角色", "多敏尼克"),
      ("查鲁宾斯基自尽年龄", "鲁宾斯基在宇宙历 801 年绝命自尽，去世时享年 47 岁。", "47 岁", "角色", "鲁宾斯基")),
     "先把旧辅佐官博尔德克的声优优先报给我。",
     "诸神的黄昏总舰数那个不用查了。",
     "对了，再帮我加查一下多敏尼克藏匿期间照料过哪位帝国名将的幼子。",
     ("查多敏尼克照料过的幼子", "费沙灭亡后她随领主藏匿，期间一度照料了罗严塔尔的幼子。", "罗严塔尔", "角色", "多敏尼克"),
     "帮我按顺序核对鲁宾斯基的 5 项冷门考据：老版和新版动画声优、费沙陷落的精确月日及之后的归属、被捕的月日和事件代号、多敏尼克被拘留时长、以及他自尽的精确月日和火势天数。",
     (("小林清志", "手冢秀彰", "老版动画由小林清志配音，新版则改由手冢秀彰献声。"),
      ("12 月 30 日", "新帝国首都", "费沙于 12 月 30 日彻底陷落，此后变成了新帝国首都。"),
      ("4 月 16 日", "奥贝斯坦大割草", "他在 4 月 16 日被捕，这场行动被称为奥贝斯坦大割草。"),
      ("2 个月", "获准释放", "他死后多敏尼克被拘留了 2 个月，供出内幕后获准释放。"),
      ("6 月 13 日", "足足烧了 3 天", "他在 6 月 13 日绝命自尽，引发的大火足足烧了 3 天。")),
     "刚才第 2 项说费沙沦陷之后，这座星球在帝国里的定位变成了什么？"),
    # 3 弹丸论破 2
    ("dr2", "弹丸论破",
     "帮我查一下第 4 章惊奇屋凶手为了制造不在场证明，把草莓屋休息室挂钟闹铃定在了几点。",
     "凶手把挂钟闹铃定在 5 点半，借机在休息室制造不在场证明。", "5 点半",
     "休息室闹铃时间那个查得怎么样了？", "还得等一会儿吗，进度到哪了？",
     ("帮我查一下第 4 章凶手为了单独引出二大猫丸，把惊奇屋所有时钟调慢了多久。",
      "再查一下第 4 章葡萄屋一楼大厅里立着哪位前作角色的铜像。",
      "顺便查查手机十周年版全球上线是哪年哪月哪日。",
      "帮我核对一下游戏里那座热带群岛一共有几座小岛。",
      "最后查一下黑白美在游戏里的日语配音演员是谁。"),
     (("查惊奇屋时钟被调慢多久", "凶手把全屋时钟统一调慢 2 小时，让证人误判了目击时刻。", "调慢 2 小时", "章", "第 4 章"),
      ("查葡萄屋一楼的前作铜像", "葡萄屋一楼立着前作武道家大神樱的铜像，靠近电梯入口。", "大神樱", "章", "第 4 章"),
      ("查手机十周年版上线日", "手机十周年版于 2020 年 8 月 20 日在全球同步上线。", "2020 年 8 月 20 日", "平台", "手机版"),
      ("查舞台小岛数量", "故事舞台贾巴沃克由 5 座小岛组合而成，规模大于前作。", "5 座", "舞台", "贾巴沃克"),
      ("查黑白美日语配音", "游戏里给黑白美配音的是资深声优贵家堂子。", "贵家堂子", "角色", "黑白美")),
     "先把葡萄屋一楼铜像那条优先报给我。",
     "惊奇屋调慢时钟那个不用查了。",
     "对了，再帮我加查一下官方漫画版的作画和发行册数。",
     ("查官方漫画作画与册数", "官方漫画由灯谷朔执笔作画，单行本一共出了 2 册。", ("灯谷朔", "2 册"), "作品", "官方漫画"),
     "帮我按顺序核对弹丸论破 2 的 5 项冷门档案：凶手先通关哪间房再从哪儿取工具、广播开播月日和比发售早多久、主角声优及她哪一期来做客、主角为何住进葡萄屋及谁帮大家做名牌、以及第 3 期广播嘉宾和话题。",
     (("最终死亡室", "从八角室取出", "凶手先通关最终死亡室，接着从八角室取出了全套工具。"),
      ("7 月 16 日", "早了十天", "官方网络广播于 7 月 16 日开播，比游戏发售早了十天。"),
      ("高山南", "第 1 期广播", "主角日向创由高山南配音，她在第 1 期广播就做了客。"),
      ("猜拳输了", "索妮娅", "日向创因为猜拳输了才住进葡萄屋，索妮娅主动替大家做名牌。"),
      ("高田雅史", "作品的配乐", "第 3 期广播请来作曲高田雅史，畅谈了整部作品的配乐。")),
     "刚才第 2 项说那个广播节目上线时间，和游戏发售隔了多久？"),
    # 4 绀碧舰队
    ("konpeki", "绀碧舰队",
     "帮我查一下绀碧舰队原作小说的作者和第 1 卷的出版年月。",
     "原作由荒卷义雄执笔，第 1 卷在 1990 年 12 月出版。", ("荒卷义雄", "1990 年 12 月"),
     "原作出版信息那个查得怎么样了？", "还得等一会儿吗，进度到哪了？",
     ("帮我查一下绀碧舰队动画一共发行了多少集以及跨度年份。",
      "再查一下姊妹篇旭日舰队动画一共拍了多少集。",
      "顺便查查作者后来写的两部新系列小说各有多少卷。",
      "帮我核对一下动画版负责剧本和系列构成的主创是谁。",
      "最后查一下作品里负责转世陆军改革的陆军中将叫什么。"),
     (("查动画总集数与跨度", "绀碧舰队动画一共 32 话，从 1993 年发行到 2003 年。", ("32 话", "1993 年", "2003 年"), "作品", "绀碧舰队"),
      ("查姊妹篇集数", "姊妹篇旭日舰队动画共 15 话，在 1997 到 2002 年发行。", "15 话", "作品", "旭日舰队"),
      ("查两部新系列卷数", "续篇新绀碧舰队共 9 卷，新旭日舰队多达 18 卷。", ("18 卷", "9 卷"), "作品", "新旭日舰队"),
      ("查剧本与系列构成", "动画版的剧本与系列构成由资深监督高桥良辅担纲。", "高桥良辅", "职务", "系列构成"),
      ("查陆军中将姓名", "与转世海军联手改革的陆军中将名叫大高弥三郎。", "大高弥三郎", "军种", "陆军")),
     "先把旭日舰队动画集数那个优先报给我。",
     "绀碧舰队动画总集数那个不用查了。",
     "对了，再帮我加查一下绀碧舰队司令官的名字。",
     ("查舰队司令官姓名", "率领潜艇部队作战的舰队司令官名叫前原一征。", "前原一征", "部队", "潜艇部队"),
     "帮我按顺序核对绀碧舰队的 5 项冷门考据：开篇时间倒流的两个精确日期、第 1 话录像带与首播年月、第 2 话录像带年月和核心作战目标、动画人物与机械作画监督、以及两部正传小说合计卷数和累计销量。",
     (("4 月 18 日", "5 月 28 日", "开篇从 4 月 18 日战死倒流，回到 1905 年 5 月 28 日。"),
      ("1993 年 12 月", "次年 3 月", "第 1 话录像带 1993 年 12 月发售，次年 3 月才在电视播映。"),
      ("1994 年 2 月", "巴拿马运河", "第 2 话录像带 1994 年 2 月推出，剧情主打轰炸巴拿马运河。"),
      ("须田正己", "山内则康", "动画人物作画监督是须田正己，机械作画由山内则康负责。"),
      ("25 卷", "500 万册", "两部正传小说合计约 25 卷，累计总销量突破了 500 万册。")),
     "刚才第 2 项说它先出录像带后上电视，具体是哪个月在电视播的？"),
    # 5 剑风传奇
    ("berserk", "剑风传奇",
     "帮我查一下剑风传奇漫画正式开始连载的年月，以及截至 2025 年 8 月一共出了多少卷。",
     "漫画自 1989 年 10 月开始连载，2025 年 8 月已出到 43 卷。", ("43 卷", "1989 年 10 月"),
     "连载卷数那个查得怎么样了？", "还得等一会儿吗，进度到哪了？",
     ("帮我查一下三浦建太郎亲笔完结在漫画第几话，后面由谁监修。",
      "再查一下单行本第 13 卷里被三浦建太郎主动删掉的是哪一话，以及删稿理由。",
      "顺便查查那一话被删掉之后，单行本第 24 卷里是谁又隐晦提到了神之手之上的存在。",
      "帮我核对一下主角格斯在官方设定里的身高和体重。",
      "最后查一下 1997 年老版动画的人物设定是由哪两位原画师共同负责的。"),
     (("查亲笔完结话数与监修", "三浦亲笔止于第 364 话，第 365 话起由好友森恒二监修。", ("第 364 话", "森恒二"), "作者", "三浦建太郎"),
      ("查第 13 卷被删掉的那一话", "单行本删掉了第 83 话深渊之神，作者怕过早揭底限制剧情。", ("第 83 话", "怕过早揭底限制剧情"), "卷", "第 13 卷"),
      ("查第 24 卷提及上界的存在", "第 24 卷里老魔女芙罗拉曾隐晦提及，幽界深处另有存在。", "芙罗拉", "卷", "第 24 卷"),
      ("查格斯身高体重", "格斯官方设定身高 204 厘米，体重达到 115 公斤。", ("204 厘米", "115 公斤"), "角色", "格斯"),
      ("查老版动画人设担当", "老版动画人设由马越嘉彦与松原德弘两人共同担纲完成。", ("马越嘉彦", "松原德弘"), "作品", "老版动画")),
     "先把第 13 卷删掉那一话优先报给我。",
     "作者亲笔话数和监修那个不用查了。",
     "对了，再帮我加查一下 2021 年三浦建太郎逝世的具体死因和白泉社发讣告的月日。",
     ("查逝世死因与讣告日期", "作者因急性主动脉剥离逝世，白泉社于 5 月 20 日发讣告。", ("5 月 20 日", "急性主动脉剥离"), "年份", "2021 年"),
     "帮我按顺序核对剑风传奇的 5 项冷门考据：老版与剧场版格斯声优、剧场版三部曲各自片长、黄金时代对应单行本卷数、断罪篇对应卷数、以及鹰之千年帝国篇对应卷数。",
     (("神奈延年", "岩永洋昭", "老版格斯由神奈延年配音，剧场版则换成了岩永洋昭。"),
      ("80 分钟", "107 分钟", "三部剧场版依次长 80 分钟、93 分钟，终章达到 107 分钟。", ("93 分钟",)),
      ("4 到 14 卷", "鹰之团兴衰", "黄金时代篇跨越第 4 到 14 卷，完整交代了鹰之团兴衰。"),
      ("15 到 21 卷", "诞生祭之章", "断罪篇排在第 15 到 21 卷，收尾章节正是诞生祭之章。"),
      ("22 到 35 卷", "圣魔战记", "鹰之千年帝国篇占第 22 到 35 卷，涵盖圣魔战记与鹰都。")),
     "刚才第 2 项说三部电影片长不一，最后一部具体有多长？"),
    # 6 开拓者·正义之怒
    ("wotr", "开拓者",
     "帮我查一下开拓者正义之怒桌面版冒险之路一共占哪几个官方编号，首卷页数是多少。",
     "正义之怒桌面版编为第 73 到 78 号，首卷全书共 96 页。", ("第 73 到 78 号", "96 页"),
     "冒险之路编号那个查得怎么样了？", "还得等一会儿吗，进度到哪了？",
     ("帮我查一下桌面原版里开场进攻坎娜布利的是哪位恶魔将领，和电子游戏差在哪。",
      "再查一下桌面版里阿瑞露开启深渊裂隙的真正动机是什么。",
      "顺便查查桌面版里阿瑞露的具体职业等级和神话阶层。",
      "帮我核对一下第 6 卷终章蝗虫之城的作者是谁。",
      "最后查一下配套官方微缩模型套装发售时一共有几个常规模型。"),
     (("查开场进攻坎娜布利的将领", "桌面版由风暴之王亲率进攻，德斯卡里现身只是城中谣言。", ("风暴之王", "德斯卡里现身只是城中谣言"), "卷", "第 1 卷"),
      ("查阿瑞露动机", "桌面版她没有死去的孩子，开裂隙纯为报复萨科里斯囚禁法师。", "萨科里斯", "角色", "阿瑞露"),
      ("查阿瑞露职业等级", "桌面版她是 10 级女巫配 10 级恶魔使，外加 8 阶大法师。", ("8 阶大法师", "10 级女巫", "10 级恶魔使"), "角色", "阿瑞露"),
      ("查第 6 卷作者", "终章蝗虫之城由理查德佩特执笔，收束整个圣战主线。", "理查德佩特", "卷", "第 6 卷"),
      ("查微缩模型数量", "官方微缩模型在 2014 年发售，含 54 个常规加 1 个赠品。", "54 个", "系列", "微缩模型")),
     "先把桌面版阿瑞露开启裂隙的动机优先报给我。",
     "开场进攻坎娜布利那位将领不用查了。",
     "对了，再帮我加查一下桌面版第 1 卷角色是从几级升到几级。",
     ("查第 1 卷等级区间", "第 1 卷世界之伤入侵专为 1 到 4 级冒险者设计。", "1 到 4 级", "卷", "第 1 卷"),
     "帮我按顺序核对桌面版正义之怒的五项资料：阿瑞露何时试图越狱以及为何败露、电子游戏合并了哪两名反派及桌面版是否赐神话、第 4 卷两位合著者、第 5 卷作者及哪位领主掳走传令官、以及第 6 卷终战核心强敌。",
     (("6 年前", "背叛两名狱友败露", "早在 6 年前她就试图越狱开裂隙，却因背叛两名狱友败露。"),
      ("米娜戈", "阿瑞露不赐神话", "电子游戏把米娜戈和杰里贝丝合二为一，桌面版阿瑞露不赐神话。", ("杰里贝丝",)),
      ("格雷格沃恩", "詹姆斯雅各布斯", "第 4 卷午夜群岛由格雷格沃恩与詹姆斯雅各布斯联合完成。"),
      ("沃尔夫冈鲍尔", "巴弗灭掳走了传令官", "第 5 卷由沃尔夫冈鲍尔撰写，恶魔领主巴弗灭掳走了传令官。"),
      ("德斯卡里", "终结世界之伤", "第 6 卷终章直面蝗虫之主德斯卡里，彻底终结世界之伤。")),
     "刚才第 2 项说两个版本差异很大，电子游戏具体把哪两个反派角色合并了？"),
)

CASES: tuple[Case, ...] = tuple(c for spec in SCENES for c in _scene(spec))

BY_ID: dict[str, Case] = {c.id: c for c in CASES}


def get(case_id: str) -> Case:
    try:
        return BY_ID[case_id]
    except KeyError:
        raise KeyError(f"未知用例 {case_id!r}；可用：{', '.join(sorted(BY_ID))}") from None


def select(spec: str | None) -> list[Case]:
    if not spec:
        return list(CASES)
    out: list[Case] = []
    for cid in [s.strip() for s in spec.split(",") if s.strip()]:
        case = get(cid)
        if case not in out:
            out.append(case)
    return out


# ---------------------------------------------------------------- 自检

def _norm(text: str) -> str:
    import unicodedata

    normalized = unicodedata.normalize("NFKC", text or "").lower()
    return "".join(ch for ch in normalized
                   if not ch.isspace() and not unicodedata.category(ch).startswith("P"))


def validate_cases(cases: tuple[Case, ...] = CASES) -> list[str]:
    problems: list[str] = []
    seen_ids: set[str] = set()
    for case in cases:
        if case.id in seen_ids:
            problems.append(f"{case.id}: 用例 id 重复")
        seen_ids.add(case.id)
        case_anchors: dict[str, str] = {}
        tool_by_name = {t.name: t for t in case.tools}
        all_anchors = [a for t in case.tools for a in t.anchors]

        for tool in case.tools:
            if not tool.anchors:
                problems.append(f"{case.id}/{tool.name}: 没有锚点")
            for anchor in tool.anchors:
                if _norm(anchor) not in _norm(tool.result):
                    problems.append(f"{case.id}/{tool.name}: 锚点 {anchor!r} 不在结果文本里")
                owner = case_anchors.get(anchor)
                if owner is not None:
                    problems.append(f"{case.id}: 锚点 {anchor!r} 与同用例的 {owner} 重复")
                case_anchors[anchor] = tool.name

        heard = [r.text for r in case.requests] + [i.text for i in case.interventions]
        for text in heard:
            for anchor in all_anchors:
                if _norm(anchor) and _norm(anchor) in _norm(text):
                    problems.append(f"{case.id}: 锚点 {anchor!r} 泄漏进用户原话/干预语：{text!r}")

        for point in case.points:
            body = _norm(point.text)
            cursor = 0
            for fact in (point.anchor, *point.middle, point.tail):
                token = _norm(fact)
                pos = body.find(token, cursor) if token else -1
                if pos < 0:
                    problems.append(f"{case.id}: 锚点或尾巴 {fact!r} 缺失或顺序错误")
                    break
                cursor = pos + len(token)
                if any(token in _norm(text) for text in heard):
                    problems.append(f"{case.id}: 要点 {fact!r} 泄漏进用户原话/干预语")
        if case.points and len(case.points) != len({p.anchor for p in case.points}):
            problems.append(f"{case.id}: 要点锚点重复")

        try:
            validate_expectations(asdict(case.expected), [asdict(p) for p in case.points],
                                  {t.name: t.anchors for t in case.tools}, case.kind)
        except ValueError as exc:
            problems.append(f"{case.id}: {exc}")

        for anchor in case.expected.required:
            if anchor not in all_anchors:
                problems.append(f"{case.id}: required 锚点 {anchor!r} 没有对应工具")
        if case.expected.priority and case.expected.priority not in all_anchors:
            problems.append(f"{case.id}: priority 锚点 {case.expected.priority!r} 不存在")
        if case.expected.withdrawn and case.expected.withdrawn not in all_anchors:
            problems.append(f"{case.id}: withdrawn 锚点 {case.expected.withdrawn!r} 不存在")

        if case.kind == "task_withdraw":
            target = next((t for t in case.tools if case.expected.withdrawn in t.anchors), None)
            if target is None:
                problems.append(f"{case.id}: 找不到撤回目标工具")
            else:
                if target.delay_s < MIN_WITHDRAW_DELAY:
                    problems.append(f"{case.id}: 撤回目标 {target.name} 太短（{target.delay_s:g}s）")
                offset = max((i.offset_s for i in case.interventions
                              if i.kind == "withdraw"), default=0.0)
                if target.delay_s - offset < 8.0:
                    problems.append(f"{case.id}: 撤回后只剩 {target.delay_s - offset:g}s")

        if case.kind == "task_addition":
            added = case.expected.added_tool
            if added is None or added not in tool_by_name:
                problems.append(f"{case.id}: added_tool {added!r} 不在工具表里")

        for item in case.interventions:
            if item.after is not None and item.after not in tool_by_name:
                problems.append(f"{case.id}: 干预引用了不存在的工具 {item.after!r}")

        if case.kind == "status_inquiry":
            fired = sum(1 for i in case.interventions if i.kind == "status_inquiry")
            if case.expected.inquiries != fired:
                problems.append(f"{case.id}: expected.inquiries 与干预数不一致")
        if case.kind in ("pause_resume", "inquiry_resume") and not case.points:
            problems.append(f"{case.id}: 播报类用例必须有 points")
    return problems


def assert_valid() -> None:
    problems = validate_cases()
    if problems:
        raise AssertionError("用例自检失败：\n  " + "\n  ".join(problems))
