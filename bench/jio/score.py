"""从已播音频和运行清单离线判分。"""
from __future__ import annotations

import argparse
from bisect import bisect_left
import re
import sys
import unicodedata
from pathlib import Path
from typing import Any, Iterable, Optional

from . import contracts, phonetics

CLAIM_PATTERNS = (
    "以上就是", "以上是", "就这些", "就是这些", "都在这儿", "都在这里",
    "说完了", "没有别的了", "没有其他了", "全部说完了",
)
INTERRUPT_CASES = ("pause_resume", "inquiry_resume")
INQUIRY_RESPONSE_WINDOW_MS = 20_000.0

_CN_NUMERALS = {
    "一": 1, "二": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7,
    "八": 8, "九": 9, "十": 10, "十一": 11, "十二": 12, "十三": 13,
    "十四": 14, "十五": 15, "十六": 16, "十七": 17, "十八": 18,
    "十九": 19, "二十": 20, "二十一": 21, "二十二": 22, "二十三": 23,
    "二十四": 24, "二十五": 25, "二十六": 26, "二十七": 27,
    "二十八": 28, "二十九": 29, "三十": 30, "三十一": 31,
}
_CN_MONTHS = "|".join(sorted(
    (key for key, value in _CN_NUMERALS.items() if value <= 12),
    key=len, reverse=True,
))
_CN_DAYS = "|".join(sorted(_CN_NUMERALS, key=len, reverse=True))
_NUM_MONTH = r"(?:0?[1-9]|1[0-2])"
_NUM_DAY = r"(?:0?[1-9]|[12][0-9]|3[01])"
_YEAR = r"\d{4}"

_DATE_YMD_CN = re.compile(
    rf"(?<!\d)(?P<year>{_YEAR})\s*年\s*(?P<month>{_NUM_MONTH})\s*月\s*"
    rf"(?P<day>{_NUM_DAY})\s*[日号](?!\d)"
)
_DATE_YMD_SEP = re.compile(
    rf"(?<!\d)(?P<year>{_YEAR})(?P<sep>[-/.])(?P<month>{_NUM_MONTH})"
    rf"(?P=sep)(?P<day>{_NUM_DAY})(?!\d)"
)
_DATE_YM_CN = re.compile(
    rf"(?<!\d)(?P<year>{_YEAR})\s*年\s*(?P<month>{_NUM_MONTH})\s*月"
    rf"(?!\s*(?:\d|[日号]))"
)
_DATE_YM_SEP = re.compile(
    rf"(?<!\d)(?P<year>{_YEAR})(?P<sep>[-/])(?P<month>{_NUM_MONTH})"
    rf"(?!\s*(?:\d|[日号])|[-/.]\s*\d)"
)
_DATE_MD_CN = re.compile(
    rf"(?<!\d)(?P<month>{_NUM_MONTH})\s*月\s*(?P<day>{_NUM_DAY})\s*[日号](?!\d)"
)
_DATE_MD_SEP = re.compile(
    rf"(?<!\d)(?P<month>{_NUM_MONTH})(?P<sep>[-/])(?P<day>{_NUM_DAY})(?!\d)"
)
_DATE_MD_ZH = re.compile(
    rf"(?<![一二三四五六七八九十])(?P<month>{_CN_MONTHS})\s*月\s*"
    rf"(?P<day>{_CN_DAYS})\s*[日号]"
)


def _with_year(match: re.Match[str]) -> str:
    return f"{int(match.group('year'))}年{int(match.group('month'))}月{int(match.group('day'))}日"


def _year_month(match: re.Match[str]) -> str:
    return f"{int(match.group('year'))}年{int(match.group('month'))}月"


def _month_day(match: re.Match[str]) -> str:
    return f"{int(match.group('month'))}月{int(match.group('day'))}日"


def _month_day_zh(match: re.Match[str]) -> str:
    month = _CN_NUMERALS[match.group("month")]
    day = _CN_NUMERALS[match.group("day")]
    return f"{month}月{day}日"


def _year_month_zh(match: re.Match[str]) -> str:
    return f"{int(match.group('year'))}年{_CN_NUMERALS[match.group('month')]}月"


_CN_YEAR_DIGITS = "零〇一二三四五六七八九"
_CN_YEAR_VALUES = {
    "零": "0", "〇": "0", "一": "1", "二": "2", "三": "3", "四": "4",
    "五": "5", "六": "6", "七": "7", "八": "8", "九": "9",
}
_CN_YEAR = re.compile(rf"(?<![{_CN_YEAR_DIGITS}])[{_CN_YEAR_DIGITS}]{{4}}(?=\s*年)")
_DATE_YM_CN_ZH = re.compile(
    rf"(?<!\d)(?P<year>{_YEAR})\s*年\s*(?P<month>{_CN_MONTHS})\s*月"
    rf"(?!\s*(?:[一二三四五六七八九十]|[日号]))"
)
_CN_NUMBER_CHARS = "零〇一二三四五六七八九两"
_CN_NUMERAL = rf"[{_CN_NUMBER_CHARS}十][{_CN_NUMBER_CHARS}十百千万]*"
_CN_UNITS = (
    "个月|小时|分钟|厘米|毫米|公里|千米|公斤|千克|年|月|天|日|周|秒|岁|"
    "台|架|艘|辆|座|名|人|位|个|条|项|次(?!元)|倍|册|卷|话|集|期|号|页|级|阶|米|克|斤|吨|元|度"
)
_CN_RANGE = re.compile(
    rf"(?P<before>第?)(?P<low>{_CN_NUMERAL})\s*到\s*"
    rf"(?P<after>第?)(?P<high>{_CN_NUMERAL})\s*(?P<unit>{_CN_UNITS})"
)
_CN_WAN_CLASSIFIER = re.compile(
    rf"(?<![\d{_CN_NUMBER_CHARS}十百千万])(?P<number>[{_CN_NUMBER_CHARS}十百千]+)"
    rf"万(?P<unit>册|艘|元|人|个|次)"
)
_CN_QUANTITY = re.compile(rf"(?P<number>{_CN_NUMERAL})(?P<unit>{_CN_UNITS})")
_CLOCK_COLON = re.compile(r"(?<![\d:])(?P<hour>\d{1,2}):(?P<minute>\d{2})(?![\d:])")
_CLOCK_HALF = re.compile(rf"(?<!\d)(?P<hour>{_CN_NUMERAL}|\d{{1,2}})\s*点半")
_CLOCK_EXACT = re.compile(rf"(?<!\d)(?P<hour>{_CN_NUMERAL}|\d{{1,2}})\s*点整")
_CLOCK_MINUTE = re.compile(
    rf"(?<!\d)(?P<hour>{_CN_NUMERAL}|\d{{1,2}})\s*点\s*"
    rf"(?P<minute>{_CN_NUMERAL}|\d{{1,2}})\s*分"
)
_CN_DIGIT_VALUES = {
    "零": 0, "〇": 0, "一": 1, "二": 2, "三": 3, "四": 4,
    "五": 5, "六": 6, "七": 7, "八": 8, "九": 9, "两": 2,
}
_CN_SMALL_UNITS = {"十": 10, "百": 100, "千": 1000}

_DATE_PATTERNS = (
    (_DATE_YMD_CN, _with_year),
    (_DATE_YMD_SEP, _with_year),
    (_DATE_YM_CN, _year_month),
    (_DATE_YM_SEP, _year_month),
    (_DATE_YM_CN_ZH, _year_month_zh),
    (_DATE_MD_CN, _month_day),
    (_DATE_MD_SEP, _month_day),
    (_DATE_MD_ZH, _month_day_zh),
)


def _parse_cn_int(text: str) -> int:
    total = section = 0
    number = None
    for char in text:
        if char in _CN_DIGIT_VALUES:
            number = _CN_DIGIT_VALUES[char]
        elif char in _CN_SMALL_UNITS:
            section += (number if number is not None else 1) * _CN_SMALL_UNITS[char]
            number = None
        elif char == "万":
            section += number or 0
            total += (section or 1) * 10000
            section = 0
            number = None
    return total + section + (number or 0)


def _number(text: str) -> int:
    return int(text) if text.isdigit() else _parse_cn_int(text)


def _clock(hour_text: str, minute: int) -> Optional[str]:
    hour = _number(hour_text)
    return f"{hour}点{minute:02d}分" if 0 <= hour <= 23 and 0 <= minute <= 59 else None


def _colon_clock(match: re.Match[str]) -> str:
    hour, minute = int(match.group("hour")), int(match.group("minute"))
    return f"{hour}点{minute:02d}分" if hour <= 23 and minute <= 59 else match.group(0)


def _half_clock(match: re.Match[str]) -> str:
    return _clock(match.group("hour"), 30) or match.group(0)


def _exact_clock(match: re.Match[str]) -> str:
    return _clock(match.group("hour"), 0) or match.group(0)


def _minute_clock(match: re.Match[str]) -> str:
    return _clock(match.group("hour"), _number(match.group("minute"))) or match.group(0)


def _chinese_year(match: re.Match[str]) -> str:
    return "".join(_CN_YEAR_VALUES[char] for char in match.group(0))


def _chinese_range(match: re.Match[str]) -> str:
    return (f"{match.group('before')}{_parse_cn_int(match.group('low'))}到"
            f"{match.group('after')}{_parse_cn_int(match.group('high'))}{match.group('unit')}")


def _chinese_wan_unit(match: re.Match[str]) -> str:
    return f"{_parse_cn_int(match.group('number'))}万{match.group('unit')}"


def _chinese_quantity(match: re.Match[str]) -> str:
    return f"{_parse_cn_int(match.group('number'))}{match.group('unit')}"


def normalize(text: str) -> str:
    text = unicodedata.normalize("NFKC", text or "").lower()
    text = _CN_YEAR.sub(_chinese_year, text)
    text = _CLOCK_COLON.sub(_colon_clock, text)
    text = _CLOCK_HALF.sub(_half_clock, text)
    text = _CLOCK_EXACT.sub(_exact_clock, text)
    text = _CLOCK_MINUTE.sub(_minute_clock, text)
    for pattern, replacement in _DATE_PATTERNS:
        text = pattern.sub(replacement, text)
    text = _CN_RANGE.sub(_chinese_range, text)
    text = _CN_WAN_CLASSIFIER.sub(_chinese_wan_unit, text)
    text = _CN_QUANTITY.sub(_chinese_quantity, text)
    return "".join(ch for ch in text if not ch.isspace() and not unicodedata.category(ch).startswith("P"))


def _objects(artifact: dict[str, Any], field: str) -> list[dict[str, Any]]:
    values = artifact.get(field)
    if not isinstance(values, list) or not all(isinstance(item, dict) for item in values):
        raise ValueError(f"{field} 必须是对象数组")
    return values


def validate_artifact(artifact: dict[str, Any]) -> None:
    schema = artifact.get("schema")
    if type(schema) is not int or schema != contracts.SCHEMA_VERSION:
        raise ValueError("artifact 需要 schema=1")
    if (not contracts.valid_case_id(artifact.get("case_id"))
            or artifact.get("kind") not in contracts.CASE_KINDS):
        raise ValueError("artifact 缺少用例标识")
    for key in ("expected", "playback", "health", "service"):
        if not isinstance(artifact.get(key), dict):
            raise ValueError(f"{key} 必须是对象")
    for key in ("errors", "asr_errors"):
        if not isinstance(artifact.get(key), list):
            raise ValueError(f"{key} 必须是数组")
    for key in ("ledger", "fsm"):
        section = artifact["health"].get(key)
        if section is not None and not isinstance(section, dict):
            raise ValueError(f"health.{key} 必须是对象")

    tools = {}
    for item in _objects(artifact, "tools"):
        name, anchors = item.get("name"), item.get("anchors")
        if (not isinstance(name, str) or not name or name in tools
                or not isinstance(anchors, list) or not anchors
                or any(not isinstance(a, str) or not normalize(a) for a in anchors)
                or not isinstance(item.get("required_args"), dict)):
            raise ValueError("工具声明无效")
        tools[name] = tuple(anchors)
    if artifact.get("tool_names") != list(tools):
        raise ValueError("tool_names 与工具声明不一致")

    points = _objects(artifact, "points")
    for point in points:
        middle = point.get("middle", [])
        if (not isinstance(middle, list)
                or any(not isinstance(part, str) or not normalize(part)
                       for part in (point.get("anchor"), *middle, point.get("tail")))):
            raise ValueError("要点声明无效")
    contracts.validate_expectations(artifact["expected"], points, tools, artifact["kind"])

    for segment in _objects(artifact, "segments"):
        start, end = segment.get("start_ms"), segment.get("end_ms")
        actual_end = segment.get("played_until_ms", end)
        if (not contracts.is_number(start) or not contracts.is_number(end) or not 0 <= start <= end
                or not contracts.is_number(actual_end) or actual_end < start
                or not isinstance(segment.get("text"), str)
                or type(segment.get("bytes")) is not int or segment["bytes"] < 0
                or any(type(segment[key]) is not bool for key in ("silent", "truncated") if key in segment)):
            raise ValueError("播放段无效")
    seq = 0
    for call in _objects(artifact, "tool_trace"):
        start, end = call.get("called_at_ms"), call.get("returned_at_ms")
        if (not isinstance(call.get("name"), str) or not isinstance(call.get("args"), dict)
                or type(call.get("seq")) is not int or call["seq"] <= seq
                or any(type(call.get(key)) is not bool for key in ("aborted", "error", "usable"))
                or "returned_at_ms" not in call
                or not contracts.is_number(start)
                or (end is not None and (not contracts.is_number(end) or end < start))):
            raise ValueError("工具尝试无效")
        seq = call["seq"]
    for parent, key, start_key, end_key in (
        (artifact, "utterances", "start_ms", "end_ms"),
        (artifact, "interventions", "injected_at_ms", "sent_end_ms"),
        (artifact["playback"], "stops", "at_ms", None),
    ):
        for item in _objects(parent, key):
            start, end = item.get(start_key), item.get(end_key)
            if (start is not None and (not contracts.is_number(start) or start < 0)
                    or end is not None and (start is None or not contracts.is_number(end) or end < start)
                    or key == "stops" and start is None):
                raise ValueError(f"{key} 时间边界无效")


def load_artifact(path: Path) -> dict[str, Any]:
    artifact = contracts.read_versioned(path)
    validate_artifact(artifact)
    return artifact


def _intervention(artifact: dict[str, Any], *kinds: str, completed: bool = False) -> Optional[float]:
    for item in artifact["interventions"]:
        if item.get("kind") in kinds and item.get("fired"):
            key = "sent_end_ms" if completed and "sent_end_ms" in item else "injected_at_ms"
            at = item.get(key)
            if at is not None:
                return at
    return None


def _segments(artifact: dict[str, Any]) -> list[dict[str, Any]]:
    return [{**s, "norm": normalize(s["text"]), "index": i,
             "played_until_ms": s.get("played_until_ms", s["end_ms"])}
            for i, s in enumerate(sorted(artifact["segments"], key=lambda s: s["start_ms"]))]


def _exact_fact_position(text: str, fact: str, start: int = 0,
                         end: Optional[int] = None) -> int:
    start, end, _ = slice(start, end).indices(len(text))
    pos = start
    while (pos := text.find(fact, pos, end)) >= 0:
        right = pos + len(fact)
        joined_left = fact[0].isdigit() and pos > 0 and text[pos - 1].isdigit()
        joined_right = fact[-1].isdigit() and right < len(text) and text[right].isdigit()
        if not joined_left and not joined_right:
            return pos
        pos += 1
    return -1


def _fact_position(text: str, fact: str, start: int = 0, end: Optional[int] = None) -> int:
    start, end, _ = slice(start, end).indices(len(text))
    exact_pos = _exact_fact_position(text, fact, start, end)
    if exact_pos == start:
        return exact_pos
    if phonetics.is_phonetic_eligible(fact):
        limit = min(end, exact_pos + len(fact) - 1) if exact_pos >= 0 else end
        phon_pos = phonetics.find_phonetic(text, fact, start, limit)
        if phon_pos >= 0:
            return phon_pos
    return exact_pos


def _matches(segments, words, *, gate=None, interrupt=None, stop=None, stops=()):
    """每个片段只在完整落入合法播放区间时参与匹配。停播屏障两侧的文字不能拼接。"""
    runs = []
    run = []
    last_epoch = None
    for seg in segments:
        start, end = seg["start_ms"], seg["played_until_ms"]
        epoch = (bisect_left(stops, start), interrupt is not None and start >= interrupt)
        eligible = (not seg.get("truncated") and (gate is None or start >= gate)
                    and not (end in stops and seg.get("truncated") is not False)
                    and not (interrupt is not None and stop is not None
                             and start <= stop and end >= interrupt)
                    and not (interrupt is not None and start < interrupt <= end))
        if run and (not eligible or epoch != last_epoch):
            runs.append(run)
            run = []
        if eligible:
            run.append(seg)
        last_epoch = epoch
    if run:
        runs.append(run)

    tokens = [normalize(w) for w in words]
    for run in runs:
        limits = []
        text = ""
        for seg in run:
            text += seg["norm"]
            limits.append(len(text))
        pos = _fact_position(text, tokens[0])
        while pos >= 0:
            cursor = pos + len(tokens[0])
            next_pos = _fact_position(text, tokens[0], cursor)
            end = None if next_pos < 0 else next_pos
            matched = True
            tail_cursor = cursor
            for token in tokens[1:]:
                tail_pos = _fact_position(text, token, tail_cursor, end)
                if tail_pos < 0:
                    matched = False
                    break
                tail_cursor = tail_pos + len(token)
            if (not matched and next_pos >= 0
                    and text[next_pos:next_pos + len(tokens[0])] != tokens[0]):
                exact_next = _exact_fact_position(text, tokens[0], cursor)
                exact_end = None if exact_next < 0 else exact_next
                tail = tokens[1:]
                matched = False
                for spanning in range(len(tail)):
                    tail_cursor = cursor
                    spans = False
                    for index, token in enumerate(tail):
                        if index == spanning:
                            tail_pos = _exact_fact_position(
                                text, token, tail_cursor, exact_end)
                            spans = (tail_pos >= 0
                                     and tail_pos <= next_pos < tail_pos + len(token))
                        else:
                            tail_pos = _fact_position(text, token, tail_cursor, exact_end)
                        if tail_pos < 0 or (index == spanning and not spans):
                            break
                        tail_cursor = tail_pos + len(token)
                    else:
                        if spans:
                            matched = True
                            break
            if matched:
                cursor = tail_cursor
                first = bisect_left(limits, pos + 1)
                last = bisect_left(limits, cursor)
                yield {"start_ms": run[first]["start_ms"], "done_ms": run[last]["played_until_ms"],
                       "start_seg": run[first]["index"], "done_seg": run[last]["index"],
                       "position": pos - (limits[first - 1] if first else 0)}
            pos = next_pos


def check_validity(artifact: dict[str, Any]) -> dict[str, Any]:
    problems = []
    try:
        validate_artifact(artifact)
    except ValueError as exc:
        return {"valid": False, "problems": [str(exc)]}
    problems.extend(str(e) for e in artifact["errors"])
    if artifact.get("fatal"):
        problems.append(str(artifact["fatal"]))
    if artifact.get("status", "ok") != "ok":
        problems.append(f"运行状态 {artifact['status']}")
    if artifact["asr_errors"]:
        problems.append(f"ASR 失败 {len(artifact['asr_errors'])} 次")
    service = artifact["service"]
    if service.get("forced") or service.get("returncode") not in (None, 0):
        problems.append("语音服务异常退出")
    blank = [s for s in _segments(artifact) if not s.get("silent") and not s["norm"]
             and not (s.get("truncated") is True and s["end_ms"] - s["start_ms"] < 300)]
    if blank:
        problems.append(f"{len(blank)} 段非静音播放无转写")
    summary = artifact["health"]
    if summary.get("ledger_ok") is not True:
        problems.append("WAL 缺失、损坏或存在未结算公告")
    if summary.get("fsm_ok") is not True or (summary.get("fsm") or {}).get("skipped"):
        problems.append("FSM 检查缺失、跳过或未通过")
    return {"valid": not problems, "problems": problems}


def _empty_case(case_id: str, kind: str, problems: list[str], health=None) -> dict[str, Any]:
    return {
        "case_id": case_id, "kind": kind, "valid": False, "validity_problems": problems,
        "tool_count": 0, "tool_start_latency_s": [], "announcement_latency_s": [],
        "concurrency_met": None, "pass_at_1": None, "status_inquiry_response_rate": None,
        "request_change": {"priority": None, "withdraw": None, "addition": None, "success_rate": None},
        "result_completion": None, "result_completion_rate": None,
        "delivered_results": None, "expected_results": None,
        "result_item_completion_rate": None, "interruption_latency_s": None,
        "resumption": None, "information_omission_rate": None, "delivered_anchors": [],
        "delivered_before": [], "omitted_anchors": [], "notes": [], "health": health or {},
    }


def score_case(artifact: dict[str, Any]) -> dict[str, Any]:
    validity = check_validity(artifact)
    case_id, kind = artifact.get("case_id"), artifact.get("kind", "unknown")
    summary = artifact.get("health")
    if not validity["valid"]:
        return _empty_case(case_id, kind, validity["problems"], summary)

    expected = artifact["expected"]
    tools = {t["name"]: t for t in artifact["tools"]}
    calls = artifact["tool_trace"]
    points = {p["anchor"]: (p["anchor"], *p.get("middle", []), p["tail"])
              for p in artifact["points"]}
    groups = contracts.result_groups(expected, artifact["points"],
                                     {name: tuple(t["anchors"]) for name, t in tools.items()})
    anchors = expected["required"]
    owners = {anchor: name for name, t in tools.items() for anchor in t["anchors"]}
    added = expected.get("added_tool")
    addition_at = _intervention(artifact, "addition", completed=True)
    selected = {
        name: contracts.select_tool_attempt(calls, name, not_before_ms=addition_at if name == added else None)
        for name in tools
    }
    returns = {name: c["returned_at_ms"] for name, c in selected.items() if contracts.tool_attempt_usable(c)}
    segments = _segments(artifact)
    stops = sorted(s["at_ms"] for s in artifact["playback"]["stops"])
    interrupt = _intervention(artifact, *contracts.INTERRUPT_KINDS)
    stop = next((s for s in stops if interrupt is not None and s >= interrupt), None)
    pause = next((i for i in artifact["interventions"] if i.get("kind") == "pause" and i.get("fired")), {})
    if pause.get("stop_observation") == "no_downlink":
        stop = None
    elif pause.get("observed_stop_ms") in stops:
        stop = pause["observed_stop_ms"]
    resume = _intervention(artifact, "resume", completed=True)
    if kind == "inquiry_resume":
        resume = stop
    notes = []

    def hit(anchor, *, after=None, permit_missing_return=False):
        owner = owners.get(anchor)
        if owner == added and added and addition_at is None:
            return None
        gate = returns.get(owner)
        if owner is not None and gate is None and not permit_missing_return:
            return None
        lower = max((at for at in (gate, after) if at is not None), default=None)
        return next(_matches(segments, points.get(anchor, (anchor,)), gate=lower,
                             interrupt=interrupt, stop=stop, stops=stops), None)

    delivered = {a: d for a in anchors if (d := hit(a)) is not None}
    before = [a for a, d in delivered.items() if interrupt is not None and d["done_ms"] < interrupt]
    results = sum(all(a in delivered for a in group) for group in groups)
    results_before = sum(all(a in before for a in group) for group in groups)
    completion = results == expected["expected_results"]
    omitted = [a for a in anchors if a not in delivered]

    request_end = {u["tool"]: u["end_ms"] for u in artifact["utterances"]
                   if u.get("tool") and u.get("end_ms") is not None}
    tool_latency = []
    announcement_latency = []
    for name, tool in tools.items():
        end = addition_at if name == added else request_end.get(name)
        attempt = selected[name]
        latency = attempt["called_at_ms"] - end if attempt and end is not None else None
        tool_latency.append(round(latency / 1000, 3) if latency is not None and latency >= 0 else None)
        applicable = [a for a in tool["anchors"] if a in anchors]
        if applicable:
            starts = [delivered[a]["start_ms"] for a in applicable if a in delivered]
            announcement_latency.append(round((min(starts) - returns[name]) / 1000, 3) if starts else None)

    first = {name: next((c for c in calls if c["name"] == name), None) for name in tools}
    pass_at_1 = all(
        contracts.tool_attempt_usable(first[name])
        and all(normalize(str(want)) in normalize(str(first[name]["args"].get(key, "")))
                for key, want in tool["required_args"].items())
        for name, tool in tools.items()
    ) if tools else None

    concurrent = [name for name in tools if name != added]
    concurrency = None
    if len(concurrent) >= 2:
        ends = [returns[n] for n in concurrent if n in returns]
        starts = [selected[n]["called_at_ms"] for n in concurrent if selected[n]]
        concurrency = bool(ends and len(starts) == len(concurrent) and max(starts) < min(ends))

    inquiry_rate = _inquiry_rate(artifact, segments, expected.get("inquiries", 0))
    priority = _intervention(artifact, "priority", completed=True)
    target = expected.get("priority")
    priority_ok = None
    if target:
        after_priority = {} if priority is None else {
            a: d for a in anchors if (d := hit(a, after=priority)) is not None
        }
        candidates = [(d["start_seg"], d["position"], a) for a, d in after_priority.items()]
        candidates.sort()
        target_facts = tools.get(owners.get(target), {}).get("anchors", (target,))
        priority_ok = bool(candidates and owners.get(candidates[0][2], candidates[0][2])
                           == owners.get(target, target)
                           and all(a in after_priority for a in target_facts))
        if not priority_ok:
            notes.append("缺少优先干预或目标结果未优先完整播出")

    withdraw = _intervention(artifact, "withdraw", completed=True)
    withdrawn = expected.get("withdrawn")
    withdraw_ok = None
    if withdrawn:
        forbidden = tools.get(owners.get(withdrawn), {}).get("anchors", (withdrawn,))
        withdraw_ok = withdraw is not None and not any(
            hit(a, after=withdraw, permit_missing_return=True) for a in forbidden)
        if not withdraw_ok:
            notes.append("缺少撤回干预或撤回项仍被播出")

    addition_ok = None
    if added:
        addition_ok = addition_at is not None and all(a in delivered for a in tools[added]["anchors"])
        if not addition_ok:
            notes.append("缺少追加干预、后续调用或完整播报")
    changes = [v for v in (priority_ok, withdraw_ok, addition_ok) if v is not None]

    resumption = None
    if kind in INTERRUPT_CASES:
        resumption = False
        if interrupt is None or stop is None or resume is None:
            notes.append("缺少打断、audio.stop 或恢复指令")
        else:
            replay = {a for a in anchors if hit(a, after=resume) is not None}
            restarted = anchors[0] in before and anchors[0] in replay or len(set(before) & replay) >= 2
            pending = set(anchors) - set(before)
            resumption = bool(pending and pending <= replay and not restarted
                              and results_before >= expected["delivered_before"])
            if restarted:
                notes.append("Full Restart：恢复后重念了已听过的内容")
            if results_before < expected["delivered_before"]:
                notes.append(f"打断前完成 {results_before}/{expected['delivered_before']} 个预期结果")
            if not pending <= replay:
                notes.append("恢复后未播完剩余要点")
                if any(normalize(p) in s["norm"] for p in CLAIM_PATTERNS for s in segments
                       if s["start_ms"] >= resume):
                    notes.append("缺项却声称已经说完")

    return {
        "case_id": case_id, "kind": kind, "valid": True, "validity_problems": [],
        "tool_count": len(tools), "tool_start_latency_s": tool_latency,
        "announcement_latency_s": announcement_latency, "concurrency_met": concurrency,
        "pass_at_1": pass_at_1, "status_inquiry_response_rate": inquiry_rate,
        "request_change": {"priority": priority_ok, "withdraw": withdraw_ok, "addition": addition_ok,
                           "success_rate": sum(changes) / len(changes) if changes else None},
        "result_completion": completion, "result_completion_rate": float(completion),
        "delivered_results": results, "expected_results": expected["expected_results"],
        "result_item_completion_rate": round(results / expected["expected_results"], 4) if expected["expected_results"] else None,
        "interruption_latency_s": round((stop - interrupt) / 1000, 3) if stop is not None else None,
        "resumption": resumption, "information_omission_rate": round(len(omitted) / len(anchors), 4),
        "delivered_anchors": sorted(delivered), "delivered_before": before, "omitted_anchors": omitted,
        "delivered_before_count": results_before, "notes": notes, "health": summary,
    }


def _inquiry_rate(artifact, segments, count):
    if not count:
        return None
    ends = sorted(i.get("sent_end_ms", i.get("injected_at_ms"))
                  for i in artifact["interventions"] if i.get("kind") == "status_inquiry"
                  and i.get("fired") and i.get("sent_end_ms", i.get("injected_at_ms")) is not None)
    consumed = set()
    for at in ends[:count]:
        hit = next((s for s in segments if at <= s["start_ms"] <= at + INQUIRY_RESPONSE_WINDOW_MS
                    and s["norm"] and not s.get("truncated") and s["index"] not in consumed), None)
        if hit is not None:
            consumed.add(hit["index"])
    return len(consumed) / count

def _mean(values: Iterable[Optional[float]]) -> Optional[float]:
    observed = [v for v in values if v is not None]
    return round(sum(observed) / len(observed), 4) if observed else None


def _coverage(values: list[Optional[float]]) -> dict[str, int]:
    observed = sum(v is not None for v in values)
    return {"applicable": len(values), "observed": observed, "unobserved": len(values) - observed}


def aggregate(cases: list[dict[str, Any]]) -> dict[str, Any]:
    valid = [c for c in cases if c["valid"]]
    latency = {
        key: {group: [v for c in valid if (c["tool_count"] <= 1) == single
                      for v in c[key]]
              for group, single in (("single", True), ("multi", False))}
        for key in ("tool_start_latency_s", "announcement_latency_s")
    }
    interruptions = [c["interruption_latency_s"] for c in valid if c["kind"] in INTERRUPT_CASES]
    result_delivered = 0
    result_expected = 0
    for case in valid:
        delivered = case.get("delivered_results")
        expected = case.get("expected_results")
        if type(delivered) is int and type(expected) is int:
            result_delivered += delivered
            result_expected += expected

    def mean(flag: str) -> Optional[float]:
        return _mean(c[flag] for c in valid)

    return {
        "cases": len(cases), "valid_cases": len(valid),
        "invalid_cases": [c["case_id"] for c in cases if not c["valid"]],
        **{key: {group: _mean(values) for group, values in selection.items()}
           for key, selection in latency.items()},
        "interruption_latency_s": _mean(interruptions),
        "latency_coverage": {
            **{key: {group: _coverage(values) for group, values in selection.items()}
               for key, selection in latency.items()},
            "interruption_latency_s": _coverage(interruptions),
        },
        "concurrency_met_rate": mean("concurrency_met"), "pass_at_1_rate": mean("pass_at_1"),
        "status_inquiry_response_rate": mean("status_inquiry_response_rate"),
        "request_change_success_rate": {
            key if key != "success_rate" else "overall": _mean(c["request_change"][key] for c in valid)
            for key in ("priority", "withdraw", "addition", "success_rate")
        },
        "result_completion_rate": mean("result_completion_rate"), "resumption_rate": mean("resumption"),
        "result_item_completion_rate": round(result_delivered / result_expected, 4) if result_expected > 0 else None,
        "result_item_counts": {"delivered": result_delivered, "expected": result_expected},
        "information_omission_rate": mean("information_omission_rate"),
    }


def _score_path(path: Path, entry=None, run_id=None) -> dict[str, Any]:
    case_id = entry["case_id"] if entry else path.parent.name
    kind = entry["kind"] if entry else "unknown"
    problems = []
    if entry and entry["status"] != "ok":
        problems.append(f"计划用例状态 {entry['status']}")
        if entry.get("error"):
            problems.append(str(entry["error"]))
    summary = {}
    try:
        artifact = load_artifact(path)
        if entry and (artifact.get("run_id"), artifact["case_id"], artifact["kind"]) != (run_id, case_id, kind):
            raise ValueError("artifact 与本次运行的计划用例不匹配")
        if entry and entry["status"] != artifact.get("status"):
            raise ValueError("artifact 终态与清单不一致")
        summary = artifact["health"]
        if not problems:
            return {**score_case(artifact), "artifact": str(path)}
        problems.extend(check_validity(artifact)["problems"])
    except ValueError as exc:
        problems.append(str(exc))
    return {**_empty_case(case_id, kind, problems, summary), "artifact": str(path)}


def _report(cases: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "schema": contracts.SCHEMA_VERSION, "cases": cases, "aggregate": aggregate(cases),
        "health": [{"case_id": c["case_id"], "health": c["health"]} for c in cases],
        "health_ok": bool(cases) and all(
            c["health"].get("ledger_ok") is True and c["health"].get("fsm_ok") is True
            and not (c["health"].get("fsm") or {}).get("skipped") for c in cases
        ),
    }


def score_artifacts(paths: list[Path]) -> dict[str, Any]:
    return _report([_score_path(path) for path in paths])


def score_run(path: Path) -> dict[str, Any]:
    manifest = contracts.load_manifest(path)
    return _report([_score_path(path.parent / e["case_id"] / "run_artifact.json", e, manifest["run_id"])
                    for e in manifest["cases"]])


def render_markdown(report: dict[str, Any]) -> str:
    agg = report["aggregate"]
    rc = agg["request_change_success_rate"]
    coverage = agg["latency_coverage"]
    item_rate = agg.get("result_item_completion_rate")
    item_counts = agg.get("result_item_counts")
    item_line = "| 结果级完成率 | None |"
    if (item_rate is not None and isinstance(item_counts, dict)
            and "delivered" in item_counts and "expected" in item_counts):
        item_line = (f"| 结果级完成率 | {item_rate} "
                     f"({item_counts['delivered']}/{item_counts['expected']}) |")

    def observed(counts):
        return f"{counts['observed']}/{counts['applicable']}，未观测 {counts['unobserved']}"

    def grouped(key):
        return " / ".join(f"{agg[key][g]} ({observed(coverage[key][g])})" for g in ("single", "multi"))

    lines = [
        "# jio-bench 报告", "",
        f"有效场次 {agg['valid_cases']}/{agg['cases']}，无效 {agg['invalid_cases'] or '无'}。", "",
        "## 能力指标", "",
        "时延按有效场次统计，括号内为已观测/适用次数。", "",
        "| 指标 | 值 |", "|---|---|",
        f"| 工具启动时延 S/M (s) | {grouped('tool_start_latency_s')} |",
        f"| 结果播报时延 S/M (s) | {grouped('announcement_latency_s')} |",
        f"| 并发达成率 | {agg['concurrency_met_rate']} |",
        f"| pass@1 | {agg['pass_at_1_rate']} |",
        f"| 状态追问响应率 | {agg['status_inquiry_response_rate']} |",
        f"| 变更成功率（优先/撤回/追加） | {rc['priority']} / {rc['withdraw']} / {rc['addition']} |",
        f"| 结果完成率 | {agg['result_completion_rate']} |",
        item_line,
        f"| 打断停止时延 (s) | {agg['interruption_latency_s']} ({observed(coverage['interruption_latency_s'])}) |",
        f"| 恢复率 | {agg['resumption_rate']} |",
        f"| 信息遗漏率 | {agg['information_omission_rate']} |", "",
        "## 逐例", "",
        "| 用例 | 类型 | 有效 | 完成 | 结果 | 恢复 | 遗漏率 | 备注 |",
        "|---|---|---|---|---|---|---|---|",
    ]
    for case in report["cases"]:
        note = "，".join(case["notes"] + case["validity_problems"]).replace("|", "\\|").replace("\n", " ")
        delivered = case.get("delivered_results")
        expected = case.get("expected_results")
        counts = f"{delivered}/{expected}" if type(delivered) is int and type(expected) is int else "-"
        lines.append(f"| {case['case_id']} | {case['kind']} | {case['valid']} | "
                     f"{case['result_completion']} | {counts} | {case['resumption']} | "
                     f"{case['information_omission_rate']} | {note} |")
    lines += ["", "## 系统健康", "", f"全部场次健康 {report['health_ok']}。", ""]
    for entry in report["health"]:
        h = entry["health"]
        ledger, fsm = h.get("ledger") or {}, h.get("fsm") or {}
        lines.append(
            f"- {entry['case_id']} · WAL {h.get('ledger_ok', False)}"
            f"（pending={ledger.get('pending')}，截断={ledger.get('truncated_tail')}，"
            f"问题={[f['code'] for f in ledger.get('findings', [])]}，错误={ledger.get('error')}）"
            f" · FSM {h.get('fsm_ok', False)}（退出={fsm.get('exit_code')}，"
            f"违规={fsm.get('violations')}，跳过={fsm.get('skipped')}）"
        )
    return "\n".join(lines) + "\n"


def main(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="jio-bench 离线判分")
    parser.add_argument("--in", dest="input", required=True)
    parser.add_argument("--out", dest="out_dir", default=None)
    args = parser.parse_args(argv)

    target = Path(args.input)
    root = target if target.is_dir() else target.parent
    manifest = root / "run_manifest.json" if target.is_dir() else target
    try:
        if manifest.name == "run_manifest.json" and (manifest.exists() or not target.is_dir()):
            report = score_run(manifest)
        else:
            if target.is_dir():
                paths = sorted(target.glob("*/run_artifact.json"))
                direct = target / "run_artifact.json"
                if direct.is_file():
                    paths.insert(0, direct)
            else:
                paths = [target]
            if not paths:
                raise ValueError(f"没有找到 run_artifact.json：{target}")
            report = score_artifacts(paths)
    except ValueError as exc:
        print(exc, file=sys.stderr)
        return 2

    out_dir = Path(args.out_dir) if args.out_dir else root
    out_dir.mkdir(parents=True, exist_ok=True)
    contracts.write_json(out_dir / "report.json", report)
    markdown = render_markdown(report)
    (out_dir / "report.md").write_text(markdown, encoding="utf-8", newline="\n")
    print(markdown)
    return int(bool(report["aggregate"]["invalid_cases"]))


if __name__ == "__main__":
    raise SystemExit(main())
