"""Playback-ASR CJK homophone and near-homophone matching (stdlib only)."""
from __future__ import annotations

from typing import Optional

_CN_NUMERAL_CHARS = frozenset("零〇一二三四五六七八九十百千万两")
_INITIALS = ("zh", "ch", "sh", "b", "p", "m", "f", "d", "t", "n", "l",
             "g", "k", "h", "j", "q", "x", "r", "z", "c", "s")
_FLAT = {"zh": "z", "ch": "c", "sh": "s"}
_ZERO = {
    "yi": "i", "ya": "ia", "ye": "ie", "yao": "iao", "you": "iu",
    "yan": "ian", "yin": "in", "yang": "iang", "ying": "ing", "yong": "iong",
    "yu": "v", "yue": "ve", "yuan": "van", "yun": "vn",
    "wu": "u", "wa": "ua", "wo": "uo", "wai": "uai", "wei": "ui",
    "wan": "uan", "wen": "un", "wang": "uang", "weng": "ueng",
}
_NASAL_PAIRS = {("an", "ang"), ("en", "eng"), ("in", "ing"),
                ("ian", "iang"), ("uan", "uang")}
_DRIFT_PAIRS = {frozenset(("ao", "ang")), frozenset(("a", "an"))}

_SYLLABLES = {
    "a": "阿啊", "ai": "艾爱哎唉哀挨癌矮碍",
    "an": "安按暗岸案氨鞍俺", "ao": "奥傲熬澳懊凹袄",
    "ba": "八巴吧把爸拔霸罢疤", "bao": "暴鲍剥包宝报抱保饱薄",
    "bei": "贝北被背杯悲碑辈倍", "bing": "丙并兵冰病饼秉柄",
    "bo": "剥波播博伯勃搏薄玻", "bu": "不布步部补捕卜哺",
    "cai": "猜才财材菜采彩踩裁", "cao": "草操曹槽糙嘈",
    "cha": "查茶差插叉察岔诧", "chang": "长常场厂唱昌畅尝肠",
    "chao": "朝超潮吵炒抄巢嘲", "cheng": "城成程称承诚呈乘橙",
    "chong": "重冲充虫崇宠", "chu": "出除初处础楚储触厨",
    "chuan": "传川穿船串喘", "ci": "赐次此词辞慈磁瓷雌",
    "cong": "从丛聪葱匆囱", "da": "大达打答搭",
    "dan": "诞但单担蛋淡弹胆丹", "dao": "岛到道倒刀导盗稻悼",
    "de": "德得地的", "deng": "灯等登邓凳瞪",
    "di": "帝底地迪的第低敌弟", "diao": "掉调钓吊雕凋刁",
    "ding": "丁定顶订钉盯鼎", "dong": "动东冬懂洞董栋",
    "dou": "都斗豆逗兜抖陡", "du": "都读度独毒杜肚堵", "duo": "多夺朵躲舵",
    "e": "厄俄鹅额恶饿鄂娥", "en": "恩嗯",
    "er": "二儿尔而耳饵洱", "fang": "放方房防访仿芳妨",
    "feng": "风封峰蜂疯丰逢缝", "fu": "复夫弗芙辅福服府父付附",
    "gang": "冈刚钢港岗纲缸", "gao": "高告搞稿糕膏",
    "ge": "各割戈格个歌哥革葛", "geng": "庚更耕耿梗羹",
    "gong": "公工功攻供共宫弓", "gu": "谷古故顾骨鼓固姑",
    "guan": "官关观管馆惯灌罐", "guang": "广光逛",
    "gui": "贵归桂鬼规轨柜跪", "guo": "国过果锅郭裹",
    "hao": "好号毫豪耗浩", "he": "河和合何喝盒贺鹤",
    "heng": "亨恒横衡哼", "hong": "弘红洪宏轰哄虹",
    "hua": "话花化华画划滑", "huang": "荒黄皇慌晃谎煌",
    "hui": "惠恢晦绘会回灰挥慧辉汇毁悔", "huo": "获活火或货霍祸",
    "ji": "吉己急机祭记及极级", "jia": "加嘉家佳甲价假架",
    "jian": "建健剑见件间简减", "jiao": "角教交叫脚焦胶觉",
    "jie": "杰揭界结接解街节", "jin": "金今近进尽紧仅斤",
    "ju": "剧局举句巨具据居", "juan": "卷捐娟倦圈眷",
    "jue": "角决绝觉掘崛爵", "ka": "卡咖喀",
    "kang": "康抗扛炕亢", "ke": "克科可课客刻颗",
    "la": "拉啦辣腊蜡喇", "lai": "来赖莱睐",
    "lan": "蓝岚兰栏烂懒览", "lang": "狼郎浪朗廊琅",
    "le": "乐了勒", "lei": "类雷累泪垒磊",
    "li": "利莉理里丽离力立李", "liang": "良两亮量凉梁",
    "liao": "了料疗聊辽撩", "lin": "林临邻琳淋霖",
    "ling": "令灵铃领零龄岭", "lou": "露楼漏搂",
    "lu": "露路鲁陆录鹿炉掳", "luo": "洛罗落络骆萝",
    "ma": "马妈麻码骂嘛", "mai": "脉买卖麦迈埋",
    "man": "曼满慢漫蛮瞒", "mei": "梅每美妹没眉",
    "mi": "米弥迷密秘蜜", "mie": "灭蔑咩",
    "ming": "名明命鸣铭冥", "mo": "魔莫墨模磨摩",
    "mu": "姆木目母幕墓", "na": "拿纳娜那哪呐",
    "nai": "奈奶耐乃", "nan": "南男难楠",
    "nei": "内馁", "ni": "尼妮你泥呢逆",
    "nian": "年念黏捻碾", "nv": "女",
    "nuan": "暖", "pa": "怕爬帕趴耙",
    "pei": "佩配培陪赔", "pian": "篇片偏骗翩",
    "pin": "品拼贫频聘", "ping": "平评瓶凭屏",
    "pu": "普谱扑铺朴", "qi": "奇器崎齐棋其起气",
    "qian": "前钱千铅牵迁签", "qiang": "抢强墙枪腔",
    "qiao": "桥巧敲悄瞧", "qin": "亲琴秦勤芹",
    "qing": "清情青轻请晴", "qiu": "丘球秋求囚",
    "qu": "取去区曲趣", "quan": "拳全权泉圈",
    "ren": "人仁任认忍", "rui": "瑞锐蕊芮",
    "sa": "萨撒洒仨", "san": "三散伞叁",
    "sen": "森", "shan": "山珊善闪衫杉",
    "shang": "伤上商尚赏", "shen": "神身深什甚",
    "sheng": "生圣声升胜", "shi": "世史是室士事实释时石诗师失施识食使始十拾示势适视试式市",
    "shou": "手首受收守", "shu": "属输书数树",
    "shuai": "衰帅摔甩率", "shui": "睡水税谁", "shuo": "朔说硕烁",
    "si": "丝斯死四思", "song": "松送宋颂诵",
    "suo": "索所锁缩", "ta": "塔他她它踏",
    "tan": "坦谈探炭弹", "tang": "堂唐汤糖躺塘烫趟",
    "tao": "桃讨套逃淘陶涛滔", "te": "特忑",
    "tian": "田天甜填", "tiao": "调条跳挑",
    "tuan": "团", "wa": "瓦挖娃哇蛙",
    "wang": "王亡网往望", "wei": "未味为位委尾维伟卫威微围唯伪胃谓",
    "wen": "文问闻稳温", "wo": "沃我握窝",
    "wu": "午五无武物", "xi": "西希息溪吸析惜夕昔悉稀锡席习袭洗喜戏细",
    "xian": "现限先线县", "xiao": "孝小笑校效晓消销肖",
    "xin": "新心信辛欣", "xing": "兴性星行形杏姓幸",
    "xiong": "雄熊胸兄凶", "xiu": "秀修休袖",
    "xu": "须需许续序", "ya": "雅娅呀压牙",
    "yan": "严岩延彦言炎颜研盐沿烟燕演眼艳验", "yang": "洋扬阳样养杨羊央氧",
    "yao": "谣要药摇腰", "ye": "野也夜业叶",
    "yi": "一义伊意乙以已易衣艺亿益异议译翼医依仪宜移遗疑", "yin": "引因音印银",
    "ying": "樱鹰赢应英", "yong": "永用勇涌拥",
    "you": "幽由有又右", "yu": "育于与语雨",
    "yuan": "原园圆缘元远院愿员源援袁", "yue": "乐越月约悦",
    "yun": "运云允晕韵", "zai": "在再载灾栽",
    "zao": "早造遭糟燥", "ze": "则责泽择",
    "zhan": "战詹站占展", "zhang": "彰章长张掌",
    "zhao": "昭招照找赵", "zheng": "征正政整证",
    "zhi": "之制只志置治职智知直指纸枝织执值致", "zhong": "中冢终钟种",
    "zhu": "主住注祝猪", "zhuan": "传专转砖",
    "zhun": "准", "zi": "子自字资姿",
    "zou": "走奏揍邹", "zui": "最嘴罪醉",
    "zuo": "作做坐左座",
}

_READINGS: dict[str, set[str]] = {}
for _syllable, _chars in _SYLLABLES.items():
    for _char in _chars:
        _READINGS.setdefault(_char, set()).add(_syllable)
_CHAR_SYLLABLES = {char: frozenset(values) for char, values in _READINGS.items()}


def _split(syllable: str) -> tuple[str, str]:
    if syllable in _ZERO:
        return "", _ZERO[syllable]
    for initial in _INITIALS:
        if syllable.startswith(initial):
            return initial, syllable[len(initial):]
    return "", syllable


def _near(one: str, other: str, length: int) -> bool:
    initial, final = _split(one)
    other_initial, other_final = _split(other)
    if final == other_final:
        if (initial != other_initial
                and _FLAT.get(initial, initial) == _FLAT.get(other_initial, other_initial)):
            return True
        if {initial, other_initial} == {"n", "l"}:
            return True
    if (final, other_final) in _NASAL_PAIRS or (other_final, final) in _NASAL_PAIRS:
        if initial == other_initial or _FLAT.get(initial, initial) == _FLAT.get(other_initial, other_initial):
            return True
    if (length >= 4 and initial == other_initial
            and frozenset((final, other_final)) in _DRIFT_PAIRS):
        return True
    return False


def is_phonetic_eligible(token: str) -> bool:
    return len(token) >= 3 and all("\u4e00" <= char <= "\u9fff" for char in token)


def phonetic_match(candidate: str, fact: str) -> bool:
    if (len(candidate) != len(fact) or not is_phonetic_eligible(candidate)
            or not is_phonetic_eligible(fact)):
        return False
    if candidate == fact:
        return True
    near = 0
    for candidate_char, fact_char in zip(candidate, fact):
        if candidate_char == fact_char:
            continue
        if fact_char in _CN_NUMERAL_CHARS:
            return False
        candidate_readings = _CHAR_SYLLABLES.get(candidate_char)
        fact_readings = _CHAR_SYLLABLES.get(fact_char)
        if not candidate_readings or not fact_readings:
            return False
        if candidate_readings & fact_readings:
            continue
        if not any(_near(one, other, len(fact))
                   for one in candidate_readings for other in fact_readings):
            return False
        near += 1
        if near > 1:
            return False
    return True


def find_phonetic(text: str, fact: str, start: int = 0, end: Optional[int] = None) -> int:
    start, end, _ = slice(start, end).indices(len(text))
    if not is_phonetic_eligible(fact) or end - start < len(fact):
        return -1
    for index in range(start, end - len(fact) + 1):
        if phonetic_match(text[index:index + len(fact)], fact):
            return index
    return -1
