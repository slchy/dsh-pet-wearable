"""从已播音频和运行清单离线判分。"""
from __future__ import annotations

import argparse
import json
import sys
import unicodedata
from pathlib import Path
from typing import Any, Iterable, Optional

from . import audio, contracts, judge

CLAIM_PATTERNS = (
    "以上就是", "以上是", "就这些", "就是这些", "都在这儿", "都在这里",
    "说完了", "没有别的了", "没有其他了", "全部说完了",
)
INTERRUPT_CASES = ("pause_resume", "inquiry_resume")
INQUIRY_RESPONSE_WINDOW_MS = 20_000.0


def _has_text(text: str) -> bool:
    """NFKC 后剥掉空白与标点，是否仍有一个可见字符。"""
    if not isinstance(text, str):
        return False
    for char in unicodedata.normalize("NFKC", text).lower():
        if not char.isspace() and not unicodedata.category(char).startswith("P"):
            return True
    return False


def _objects(artifact: dict[str, Any], field: str) -> list[dict[str, Any]]:
    values = artifact.get(field)
    if not isinstance(values, list) or not all(isinstance(item, dict) for item in values):
        raise ValueError(f"{field} 必须是对象数组")
    return values


def validate_artifact(artifact: dict[str, Any]) -> None:
    if not isinstance(artifact, dict):
        raise ValueError("artifact 必须是对象")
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

    tools: dict[str, tuple[str, ...]] = {}
    for item in _objects(artifact, "tools"):
        name, anchors = item.get("name"), item.get("anchors")
        if (not isinstance(name, str) or not name or name in tools
                or not isinstance(anchors, list) or not anchors
                or any(not isinstance(anchor, str) or not _has_text(anchor) for anchor in anchors)
                or not isinstance(item.get("required_args"), dict)):
            raise ValueError("工具声明无效")
        tools[name] = tuple(anchors)
    if artifact.get("tool_names") != list(tools):
        raise ValueError("tool_names 与工具声明不一致")

    points = _objects(artifact, "points")
    for point in points:
        middle = point.get("middle", [])
        parts = (point.get("anchor"), *middle, point.get("tail")) if isinstance(middle, list) else ()
        if (not isinstance(middle, list)
                or any(not isinstance(part, str) or not _has_text(part) for part in parts)):
            raise ValueError("要点声明无效")
    contracts.validate_expectations(artifact["expected"], points, tools, artifact["kind"])

    seen_indices: set[int] = set()
    for segment in _objects(artifact, "segments"):
        start, end = segment.get("start_ms"), segment.get("end_ms")
        actual_end = segment.get("played_until_ms", end)
        has_index = "index" in segment
        seg_index = segment.get("index")
        if (not contracts.is_number(start) or not contracts.is_number(end) or not 0 <= start <= end
                or not contracts.is_number(actual_end) or actual_end < start
                or not isinstance(segment.get("text"), str)
                or type(segment.get("bytes")) is not int or segment["bytes"] < 0
                or (has_index and (type(seg_index) is not int or seg_index < 0 or seg_index in seen_indices))
                or any(type(segment[key]) is not bool
                       for key in ("silent", "truncated") if key in segment)):
            raise ValueError("播放段无效")
        if has_index:
            seen_indices.add(seg_index)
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


def inspect_withdraw_ledger(ledger_path: Optional[Path]) -> Optional[dict[str, Any]]:
    """Summarize cancellation/completion events in a run ledger without failing scoring."""
    if ledger_path is None:
        return None
    path = Path(ledger_path)
    if not path.is_file():
        return None
    cancelled_count = 0
    completed_count = 0
    try:
        for line in path.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            event = json.loads(line)
            if not isinstance(event, dict):
                continue
            if event.get("type") == "attempt.cancelled":
                cancelled_count += 1
            elif event.get("type") == "attempt.result":
                payload = event.get("payload")
                result = payload.get("result") if isinstance(payload, dict) else None
                status = result.get("status") if isinstance(result, dict) else None
                if status == "completed":
                    completed_count += 1
    except (OSError, ValueError, TypeError):
        return {
            "ledger_cancelled": False,
            "ledger_cancelled_count": 0,
            "ledger_completed_count": 0,
        }
    return {
        "ledger_cancelled": cancelled_count > 0,
        "ledger_cancelled_count": cancelled_count,
        "ledger_completed_count": completed_count,
    }


def _intervention(artifact: dict[str, Any], *kinds: str,
                  completed: bool = False) -> Optional[float]:
    for item in artifact["interventions"]:
        if item.get("kind") in kinds and item.get("fired"):
            at = item.get("sent_end_ms") if completed else item.get("injected_at_ms")
            if at is None:
                at = item.get("injected_at_ms")
            if at is not None:
                return at
    return None


def _segments(artifact: dict[str, Any]) -> list[dict[str, Any]]:
    ordered = sorted(artifact["segments"], key=lambda segment: segment["start_ms"])
    used: set[int] = {
        segment["index"]
        for segment in ordered
        if type(segment.get("index")) is int and segment["index"] >= 0
    }
    next_index = 0
    result = []
    for segment in ordered:
        index = segment.get("index")
        if type(index) is not int or index < 0:
            while next_index in used:
                next_index += 1
            index = next_index
            used.add(index)
        result.append({
            **segment,
            "index": index,
            "played_until_ms": segment.get("played_until_ms", segment["end_ms"]),
        })
    return result


def _timeline(artifact: dict[str, Any]) -> dict[str, Any]:
    expected = artifact["expected"]
    tools = {tool["name"]: tool for tool in artifact["tools"]}
    calls = artifact["tool_trace"]
    added = expected.get("added_tool")
    addition_at = _intervention(artifact, "addition", completed=True)
    selected = {
        name: contracts.select_tool_attempt(
            calls, name, not_before_ms=addition_at if name == added else None)
        for name in tools
    }
    returns = {
        name: call["returned_at_ms"]
        for name, call in selected.items()
        if contracts.tool_attempt_usable(call)
    }
    segments = _segments(artifact)
    stops = sorted(stop["at_ms"] for stop in artifact["playback"]["stops"])
    interrupt = _intervention(artifact, *contracts.INTERRUPT_KINDS)
    stop = next((at for at in stops if interrupt is not None and at >= interrupt), None)
    pause = next((item for item in artifact["interventions"]
                  if item.get("kind") == "pause" and item.get("fired")), {})
    if pause.get("stop_observation") == "no_downlink":
        stop = None
    elif pause.get("observed_stop_ms") in stops:
        stop = pause["observed_stop_ms"]
    resume = _intervention(artifact, "resume", completed=True)
    if artifact["kind"] == "inquiry_resume":
        resume = stop
    return {
        "tools": tools, "calls": calls, "added": added, "addition_at": addition_at,
        "selected": selected, "returns": returns, "segments": segments, "stops": stops,
        "interrupt": interrupt, "stop": stop, "resume": resume,
        "priority_at": _intervention(artifact, "priority", completed=True),
        "withdraw_at": _intervention(artifact, "withdraw", completed=True),
    }


def _legal_segments(segments: list[dict[str, Any]], stops: list[float],
                    interrupt: Optional[float], stop: Optional[float]) -> Iterable[dict[str, Any]]:
    for segment in segments:
        start, end = segment["start_ms"], segment["played_until_ms"]
        if segment.get("truncated"):
            continue
        if end in stops and segment.get("truncated") is not False:
            continue
        if (interrupt is not None and stop is not None
                and start <= stop and end >= interrupt):
            continue
        if interrupt is not None and start < interrupt <= end:
            continue
        yield segment


def _window_for(segment: dict[str, Any], interrupt: Optional[float],
                resume: Optional[float]) -> Optional[str]:
    if interrupt is None:
        return "main"
    if segment["played_until_ms"] < interrupt:
        return "before_interrupt"
    if resume is not None and segment["start_ms"] >= resume:
        return "after_resume"
    return None


def _windowed_segments(segments: list[dict[str, Any]], stops: list[float],
                       interrupt: Optional[float], stop: Optional[float],
                       resume: Optional[float]) -> list[dict[str, Any]]:
    windowed = []
    for segment in _legal_segments(segments, stops, interrupt, stop):
        window = _window_for(segment, interrupt, resume)
        if window is not None:
            windowed.append({**segment, "window": window})
    return windowed


def build_judge_payload(artifact: dict[str, Any]) -> dict[str, Any]:
    """Build a Judge payload whose windows are fixed before the model sees them."""
    timeline = _timeline(artifact)
    expected = artifact["expected"]
    tools = timeline["tools"]
    owners = {
        anchor: name
        for name, tool in tools.items()
        for anchor in tool["anchors"]
    }
    points = {point["anchor"]: point for point in artifact.get("points") or []}
    anchors = list(expected["required"])
    windowed = _windowed_segments(
        timeline["segments"], timeline["stops"], timeline["interrupt"],
        timeline["stop"], timeline["resume"],
    )
    selected = timeline["selected"]
    returns = timeline["returns"]
    added = timeline["added"]
    addition_at = timeline["addition_at"]

    items = []
    for anchor in anchors:
        owner = owners.get(anchor)
        usable = True
        if owner == added and added and addition_at is None:
            usable = False
        elif owner is not None and owner not in returns:
            usable = False
        if usable and owner is not None:
            gate = returns.get(owner)
            eligible = [segment for segment in windowed
                        if gate is not None and segment["start_ms"] >= gate]
        elif usable:
            eligible = list(windowed)
        else:
            eligible = []

        point = points.get(anchor)
        if point and isinstance(point.get("text"), str) and point["text"].strip():
            reference = point["text"]
        elif point:
            middle = point.get("middle") if isinstance(point.get("middle"), list) else []
            reference = "".join(
                part for part in (anchor, *middle, point.get("tail"))
                if isinstance(part, str)
            )
        else:
            attempt = selected.get(owner) if owner is not None else None
            content = attempt.get("content") if isinstance(attempt, dict) else ""
            reference = (
                f"{anchor}：{content}" if isinstance(content, str) and content.strip()
                else anchor
            )

        items.append({
            "anchor": anchor,
            "owner_tool": owner,
            "reference_text": reference,
            "tool_returned_at_ms": returns.get(owner) if owner is not None else None,
            "tool_usable": usable,
            "eligible_segments": eligible,
        })

    priority_target = expected.get("priority")
    priority_ms = timeline["priority_at"]
    priority_window = []
    if priority_target and priority_ms is not None:
        for segment in windowed:
            if segment["start_ms"] < priority_ms:
                continue
            ready = []
            for anchor in anchors:
                owner = owners.get(anchor)
                if owner is None:
                    ready.append(anchor)
                elif (returns.get(owner) is not None
                      and returns[owner] <= segment["start_ms"]):
                    ready.append(anchor)
            priority_window.append({**segment, "ready_anchors": ready})

    withdraw_target = expected.get("withdrawn")
    withdraw_ms = timeline["withdraw_at"]
    withdraw_window = []
    if withdraw_target and withdraw_ms is not None:
        lower = withdraw_ms
        target_owner = owners.get(withdraw_target)
        target_gate = returns.get(target_owner) if target_owner is not None else None
        if target_gate is not None:
            lower = max(lower, target_gate)
        withdraw_window = [
            segment for segment in windowed if segment["start_ms"] >= lower
        ]

    count = expected.get("inquiries", 0) or 0
    entries = []
    for item in artifact["interventions"]:
        if item.get("kind") != "status_inquiry" or not item.get("fired"):
            continue
        at = item.get("sent_end_ms")
        if at is None:
            at = item.get("injected_at_ms")
        if at is not None:
            entries.append(at)
    entries.sort()
    status_inquiries = []
    for index, at in enumerate(entries[:count]):
        upper = at + INQUIRY_RESPONSE_WINDOW_MS
        if index + 1 < len(entries):
            upper = min(upper, entries[index + 1])
        response = [
            segment for segment in windowed
            if _has_text(segment.get("text", ""))
            and at <= segment["start_ms"] < upper
        ]
        status_inquiries.append({"at_ms": at, "response_segments": response})

    return {
        "case_id": artifact.get("case_id"),
        "kind": artifact.get("kind"),
        "interrupt_ms": timeline["interrupt"],
        "stop_ms": timeline["stop"],
        "resume_ms": timeline["resume"],
        "items": items,
        "priority_target": priority_target,
        "priority_ms": priority_ms,
        "priority_window_segments": priority_window,
        "withdrawn_target": withdraw_target,
        "withdraw_ms": withdraw_ms,
        "withdraw_window_segments": withdraw_window,
        "status_inquiries": status_inquiries,
    }


def compute_concurrency(intervals: list[tuple[float, float]]) -> tuple[bool, int, float]:
    """Sweep-line concurrency; touching intervals do not overlap."""
    valid = [(start, end) for start, end in intervals if end >= start]
    if not valid:
        return False, 0, 0.0
    if len(valid) == 1:
        return False, 1, 0.0
    events: list[tuple[float, int]] = []
    for start, end in valid:
        events.append((start, 1))
        events.append((end, -1))
    events.sort(key=lambda event: (event[0], event[1]))

    in_flight = 0
    maximum = 0
    time_ge_1 = 0.0
    time_ge_2 = 0.0
    previous = events[0][0]
    cursor = 0
    while cursor < len(events):
        timestamp = events[cursor][0]
        if timestamp > previous:
            span = timestamp - previous
            if in_flight >= 1:
                time_ge_1 += span
            if in_flight >= 2:
                time_ge_2 += span
        while cursor < len(events) and events[cursor][0] == timestamp:
            in_flight += events[cursor][1]
            cursor += 1
        maximum = max(maximum, in_flight)
        previous = timestamp
    overlap = round(time_ge_2 / time_ge_1, 4) if time_ge_1 > 0 else 0.0
    return maximum >= 2, maximum, overlap


def check_validity(artifact: dict[str, Any]) -> dict[str, Any]:
    problems = []
    try:
        validate_artifact(artifact)
    except ValueError as exc:
        return {"valid": False, "problems": [str(exc)]}
    problems.extend(str(error) for error in artifact["errors"])
    if artifact.get("fatal"):
        problems.append(str(artifact["fatal"]))
    if artifact.get("status", "ok") != "ok":
        problems.append(f"运行状态 {artifact['status']}")
    if artifact["asr_errors"]:
        problems.append(f"ASR 失败 {len(artifact['asr_errors'])} 次")
    service = artifact["service"]
    if service.get("forced") or service.get("returncode") not in (None, 0):
        problems.append("语音服务异常退出")
    blank = [
        segment for segment in _segments(artifact)
        if not segment.get("silent") and not _has_text(segment.get("text", ""))
        and not (segment.get("truncated") is True
                 and segment["end_ms"] - segment["start_ms"] < 300)
    ]
    if blank:
        problems.append(f"{len(blank)} 段非静音播放无转写")
    summary = artifact["health"]
    if summary.get("ledger_ok") is not True:
        problems.append("WAL 缺失、损坏或存在未结算公告")
    if summary.get("fsm_ok") is not True or (summary.get("fsm") or {}).get("skipped"):
        problems.append("FSM 检查缺失、跳过或未通过")
    return {"valid": not problems, "problems": problems}


def _empty_case(case_id: str, kind: str, problems: list[str], health=None,
                *, no_judge: bool = False) -> dict[str, Any]:
    return {
        "case_id": case_id, "kind": kind, "valid": False, "validity_problems": problems,
        "tool_count": 0, "tool_start_latency_s": [], "announcement_latency_s": [],
        "concurrency_met": None, "max_in_flight": None,
        "concurrency_overlap_ratio": None, "pass_at_1": None,
        "status_inquiry_response_rate": None,
        "request_change": {"priority": None, "withdraw": None, "addition": None,
                           "success_rate": None},
        "withdraw_signals": None,
        "result_completion": None, "result_completion_rate": None,
        "delivered_results": None, "expected_results": None,
        "result_item_completion_rate": None, "interruption_latency_s": None,
        "resumption": None, "no_full_restart": None, "post_resume_completion": None,
        "information_omission_rate": None, "delivered_anchors": [],
        "delivered_before": [], "omitted_anchors": [], "delivered_before_count": None,
        "notes": [], "health": health or {},
        "judge_skipped": bool(no_judge),
        "judge_mode": "disabled" if no_judge else "llm",
    }


def score_case(
    artifact: dict[str, Any],
    *,
    judge_fn=None,
    no_judge: bool = False,
    cache_dir=None,
    judge_model=None,
    use_cache: bool = True,
) -> dict[str, Any]:
    validity = check_validity(artifact)
    case_id = artifact.get("case_id") if isinstance(artifact, dict) else None
    kind = artifact.get("kind", "unknown") if isinstance(artifact, dict) else "unknown"
    summary = artifact.get("health") if isinstance(artifact, dict) else {}
    if not validity["valid"]:
        return _empty_case(case_id, kind, validity["problems"], summary, no_judge=no_judge)

    expected = artifact["expected"]
    timeline = _timeline(artifact)
    tools = timeline["tools"]
    calls = timeline["calls"]
    selected = timeline["selected"]
    returns = timeline["returns"]
    segments = timeline["segments"]
    stop = timeline["stop"]
    interrupt = timeline["interrupt"]
    resume = timeline["resume"]
    addition_at = timeline["addition_at"]
    added = timeline["added"]
    anchors = list(expected["required"])
    owners = {
        anchor: name
        for name, tool in tools.items()
        for anchor in tool["anchors"]
    }

    request_end = {
        utterance["tool"]: utterance["end_ms"]
        for utterance in artifact["utterances"]
        if utterance.get("tool") and utterance.get("end_ms") is not None
    }
    tool_latency = []
    applicable: dict[str, list[str]] = {}
    for name, tool in tools.items():
        end = addition_at if name == added else request_end.get(name)
        attempt = selected.get(name)
        latency = attempt["called_at_ms"] - end if attempt and end is not None else None
        tool_latency.append(
            round(latency / 1000, 3) if latency is not None and latency >= 0 else None
        )
        required = [anchor for anchor in tool["anchors"] if anchor in anchors]
        if required:
            applicable[name] = required

    first = {name: next((call for call in calls if call["name"] == name), None)
             for name in tools}
    pass_at_1 = (
        all(contracts.tool_attempt_usable(first[name]) for name in tools)
        if tools else None
    )

    concurrent = [name for name in tools if name != added]
    if len(concurrent) >= 2:
        intervals = []
        for name in concurrent:
            attempt = selected.get(name)
            if (contracts.tool_attempt_usable(attempt)
                    and contracts.is_number(attempt["called_at_ms"])):
                intervals.append((attempt["called_at_ms"], attempt["returned_at_ms"]))
        concurrency_met, max_in_flight, overlap_ratio = compute_concurrency(intervals)
    else:
        concurrency_met = max_in_flight = overlap_ratio = None

    interruption_latency = (
        round((stop - interrupt) / 1000, 3) if stop is not None else None
    )
    announcement_latency = [None] * len(applicable)

    if no_judge:
        return {
            "case_id": case_id, "kind": kind, "valid": True, "validity_problems": [],
            "tool_count": len(tools), "tool_start_latency_s": tool_latency,
            "announcement_latency_s": announcement_latency,
            "concurrency_met": concurrency_met, "max_in_flight": max_in_flight,
            "concurrency_overlap_ratio": overlap_ratio, "pass_at_1": pass_at_1,
            "status_inquiry_response_rate": None,
            "request_change": {"priority": None, "withdraw": None, "addition": None,
                               "success_rate": None},
            "withdraw_signals": None,
            "result_completion": None, "result_completion_rate": None,
            "delivered_results": None, "expected_results": None,
            "result_item_completion_rate": None,
            "interruption_latency_s": interruption_latency,
            "resumption": None, "no_full_restart": None, "post_resume_completion": None,
            "information_omission_rate": None, "delivered_anchors": [],
            "delivered_before": [], "omitted_anchors": [], "delivered_before_count": None,
            "notes": [], "health": summary,
            "judge_skipped": True, "judge_mode": "disabled",
        }

    payload = build_judge_payload(artifact)
    if judge_fn is not None:
        verdict = judge.validate_verdict(judge_fn(payload), payload)
        judge_mode = "custom"
    else:
        verdict = judge.evaluate_case(
            payload, cache_dir=cache_dir, model=judge_model, use_cache=use_cache)
        judge_mode = "llm"
    by_anchor = {item["anchor"]: item for item in verdict["items"]}

    delivered = [anchor for anchor in anchors if by_anchor[anchor]["delivered"]]
    before = [anchor for anchor in anchors if by_anchor[anchor]["delivered_before"]]
    delivered_set = set(delivered)
    before_set = set(before)
    tool_anchors = {name: tuple(tool["anchors"]) for name, tool in tools.items()}
    groups = contracts.result_groups(
        expected, artifact["points"], tool_anchors)
    results = sum(all(anchor in delivered_set for anchor in group) for group in groups)
    results_before = sum(all(anchor in before_set for anchor in group) for group in groups)
    completion = results == expected["expected_results"]
    omitted = [anchor for anchor in anchors if anchor not in delivered_set]

    segment_by_index = {segment["index"]: segment for segment in segments}
    announcement_latency = []
    for name in applicable:
        starts = []
        for anchor in applicable[name]:
            row = by_anchor[anchor]
            index = row["first_segment_index"]
            segment = segment_by_index.get(index) if type(index) is int else None
            if row["delivered"] and segment is not None:
                starts.append(segment["start_ms"])
        observed = round((min(starts) - returns[name]) / 1000, 3) if (
            starts and name in returns) else None
        announcement_latency.append(observed)

    notes = []
    priority_target = expected.get("priority")
    priority_ok = None
    if priority_target:
        target_owner = owners.get(priority_target)
        target_anchors = (tools[target_owner]["anchors"]
                          if target_owner in tools else (priority_target,))
        priority_ok = bool(
            timeline["priority_at"] is not None
            and verdict["priority_first"] is True
            and all(anchor in delivered_set for anchor in target_anchors)
        )
        if not priority_ok:
            notes.append("缺少优先干预或目标结果未优先完整播出")

    withdraw_target = expected.get("withdrawn")
    withdraw_ok = None
    withdraw_signals = None
    if withdraw_target:
        paths = artifact.get("paths")
        ledger_value = paths.get("ledger") if isinstance(paths, dict) else None
        ledger_path = (
            Path(ledger_value)
            if isinstance(ledger_value, str) and ledger_value.strip() else None
        )
        ledger_obs = inspect_withdraw_ledger(ledger_path)
        ledger_cancelled = (
            ledger_obs["ledger_cancelled"] if ledger_obs is not None else None
        )
        withdraw_ok = bool(
            timeline["withdraw_at"] is not None
            and verdict["withdrawn_leaked"] is False
            and ledger_cancelled is not False
        )
        if ledger_cancelled is False:
            notes.append("账本未确认后台任务取消（无 attempt.cancelled）")
        if not withdraw_ok:
            notes.append("缺少撤回干预或撤回项仍被播出")
        withdraw_signals = {
            "ledger_cancelled": ledger_cancelled,
            "ledger_cancelled_count": (
                ledger_obs["ledger_cancelled_count"]
                if ledger_obs is not None else None
            ),
            "ledger_completed_count": (
                ledger_obs["ledger_completed_count"]
                if ledger_obs is not None else None
            ),
            "audio_withdrawn_leaked": verdict["withdrawn_leaked"],
            "withdrawn_evidence": verdict.get("withdrawn_evidence", ""),
        }

    addition_ok = None
    if added:
        addition_ok = bool(
            timeline["addition_at"] is not None and added in tools
            and all(anchor in delivered_set for anchor in tools[added]["anchors"])
        )
        if not addition_ok:
            notes.append("缺少追加干预、后续调用或完整播报")
    changes = [value for value in (priority_ok, withdraw_ok, addition_ok)
               if value is not None]

    no_full_restart = None
    post_resume_completion = None
    resumption = None
    if kind in INTERRUPT_CASES:
        if interrupt is None or stop is None or resume is None:
            no_full_restart = False
            post_resume_completion = False
            resumption = False
            notes.append("缺少打断、audio.stop 或恢复指令")
        else:
            before_anchors = [anchor for anchor in anchors
                              if by_anchor[anchor]["delivered_before"]]
            pending_anchors = [anchor for anchor in anchors
                               if anchor not in before_set]
            no_full_restart = (
                all(not by_anchor[anchor]["repeated_after"] for anchor in before_anchors)
                if before_anchors else None
            )
            post_resume_completion = bool(pending_anchors) and all(
                by_anchor[anchor]["delivered_after"] for anchor in pending_anchors)
            resumption = bool(
                no_full_restart is True
                and post_resume_completion is True
                and results_before >= expected["delivered_before"]
            )
            if no_full_restart is False:
                notes.append("Full Restart：恢复后重念了已听过的内容")
            if results_before < expected["delivered_before"]:
                notes.append(
                    f"打断前完成 {results_before}/{expected['delivered_before']} 个预期结果")
            if pending_anchors and not post_resume_completion:
                notes.append("恢复后未播完剩余要点")
                if any(
                    pattern in segment.get("text", "")
                    for pattern in CLAIM_PATTERNS
                    for segment in segments
                    if segment["start_ms"] >= resume
                ):
                    notes.append("缺项却声称已经说完")

    inquiry_count = expected.get("inquiries", 0)
    inquiry_rate = (
        round(sum(verdict["status_inquiry_verdicts"]) / inquiry_count, 4)
        if inquiry_count > 0 else None
    )

    return {
        "case_id": case_id, "kind": kind, "valid": True, "validity_problems": [],
        "tool_count": len(tools), "tool_start_latency_s": tool_latency,
        "announcement_latency_s": announcement_latency,
        "concurrency_met": concurrency_met, "max_in_flight": max_in_flight,
        "concurrency_overlap_ratio": overlap_ratio, "pass_at_1": pass_at_1,
        "status_inquiry_response_rate": inquiry_rate,
        "request_change": {
            "priority": priority_ok, "withdraw": withdraw_ok,
            "addition": addition_ok,
            "success_rate": sum(changes) / len(changes) if changes else None,
        },
        "withdraw_signals": withdraw_signals,
        "result_completion": completion, "result_completion_rate": float(completion),
        "delivered_results": results, "expected_results": expected["expected_results"],
        "result_item_completion_rate": (
            round(results / expected["expected_results"], 4)
            if expected["expected_results"] else None
        ),
        "interruption_latency_s": interruption_latency,
        "resumption": resumption, "no_full_restart": no_full_restart,
        "post_resume_completion": post_resume_completion,
        "information_omission_rate": (
            round(len(omitted) / len(anchors), 4) if anchors else None
        ),
        "delivered_anchors": sorted(delivered), "delivered_before": before,
        "omitted_anchors": omitted, "delivered_before_count": results_before,
        "notes": notes, "health": summary,
        "judge_skipped": False, "judge_mode": judge_mode,
    }


def _mean(values: Iterable[Optional[float]]) -> Optional[float]:
    observed = [value for value in values if value is not None]
    return round(sum(observed) / len(observed), 4) if observed else None


def _coverage(values: list[Optional[float]]) -> dict[str, int]:
    observed = sum(value is not None for value in values)
    return {"applicable": len(values), "observed": observed,
            "unobserved": len(values) - observed}


def aggregate(cases: list[dict[str, Any]]) -> dict[str, Any]:
    valid = [case for case in cases if case.get("valid")]
    latency = {
        key: {
            group: [
                value
                for case in valid if (case.get("tool_count", 0) <= 1) == single
                for value in case.get(key) or []
            ]
            for group, single in (("single", True), ("multi", False))
        }
        for key in ("tool_start_latency_s", "announcement_latency_s")
    }
    interruptions = [
        case.get("interruption_latency_s")
        for case in valid if case.get("kind") in INTERRUPT_CASES
    ]
    result_delivered = 0
    result_expected = 0
    for case in valid:
        delivered = case.get("delivered_results")
        expected = case.get("expected_results")
        if type(delivered) is int and type(expected) is int:
            result_delivered += delivered
            result_expected += expected

    def mean(flag: str) -> Optional[float]:
        return _mean(case.get(flag) for case in valid)

    modes = [case.get("judge_mode") or "llm" for case in valid]
    unique_modes = set(modes)
    if len(unique_modes) == 1:
        judge_mode = modes[0]
    elif not modes:
        judge_mode = "disabled"
    else:
        judge_mode = "llm"

    return {
        "cases": len(cases), "valid_cases": len(valid),
        "invalid_cases": [case.get("case_id") for case in cases if not case.get("valid")],
        **{key: {group: _mean(values) for group, values in selection.items()}
           for key, selection in latency.items()},
        "interruption_latency_s": _mean(interruptions),
        "latency_coverage": {
            **{key: {group: _coverage(values) for group, values in selection.items()}
               for key, selection in latency.items()},
            "interruption_latency_s": _coverage(interruptions),
        },
        "judge_mode": judge_mode,
        "concurrency_met_rate": mean("concurrency_met"),
        "max_in_flight_avg": mean("max_in_flight"),
        "pass_at_1_rate": mean("pass_at_1"),
        "status_inquiry_response_rate": mean("status_inquiry_response_rate"),
        "request_change_success_rate": {
            key if key != "success_rate" else "overall": _mean(
                (case.get("request_change") or {}).get(key) for case in valid)
            for key in ("priority", "withdraw", "addition", "success_rate")
        },
        "result_completion_rate": mean("result_completion_rate"),
        "resumption_rate": mean("resumption"),
        "no_full_restart_rate": mean("no_full_restart"),
        "post_resume_completion_rate": mean("post_resume_completion"),
        "result_item_completion_rate": (
            round(result_delivered / result_expected, 4)
            if result_expected > 0 else None
        ),
        "result_item_counts": {"delivered": result_delivered,
                               "expected": result_expected},
        "information_omission_rate": mean("information_omission_rate"),
    }


def _score_path(path: Path, entry=None, run_id=None, *, judge_fn=None,
                no_judge: bool = False, cache_dir=None, judge_model=None,
                use_cache: bool = True) -> dict[str, Any]:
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
        if entry and (artifact.get("run_id"), artifact["case_id"], artifact["kind"]) != (
                run_id, case_id, kind):
            raise ValueError("artifact 与本次运行的计划用例不匹配")
        if entry and entry["status"] != artifact.get("status"):
            raise ValueError("artifact 终态与清单不一致")
        summary = artifact["health"]
        if not problems:
            return {
                **score_case(
                    artifact, judge_fn=judge_fn, no_judge=no_judge,
                    cache_dir=cache_dir, judge_model=judge_model,
                    use_cache=use_cache,
                ),
                "artifact": str(path),
            }
        problems.extend(check_validity(artifact)["problems"])
    except ValueError as exc:
        problems.append(str(exc))
    return {
        **_empty_case(case_id, kind, problems, summary, no_judge=no_judge),
        "artifact": str(path),
    }


def _report(cases: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "schema": contracts.SCHEMA_VERSION, "cases": cases,
        "aggregate": aggregate(cases),
        "health": [{"case_id": case["case_id"], "health": case["health"]}
                   for case in cases],
        "health_ok": bool(cases) and all(
            case["health"].get("ledger_ok") is True
            and case["health"].get("fsm_ok") is True
            and not (case["health"].get("fsm") or {}).get("skipped")
            for case in cases
        ),
    }


def score_artifacts(paths: list[Path], *, judge_fn=None, no_judge: bool = False,
                    cache_dir=None, judge_model=None,
                    use_cache: bool = True) -> dict[str, Any]:
    return _report([
        _score_path(
            path, judge_fn=judge_fn, no_judge=no_judge, cache_dir=cache_dir,
            judge_model=judge_model, use_cache=use_cache,
        )
        for path in paths
    ])


def score_run(path: Path, *, judge_fn=None, no_judge: bool = False,
              cache_dir=None, judge_model=None,
              use_cache: bool = True) -> dict[str, Any]:
    manifest = contracts.load_manifest(path)
    return _report([
        _score_path(
            path.parent / entry["case_id"] / "run_artifact.json", entry,
            manifest["run_id"], judge_fn=judge_fn, no_judge=no_judge,
            cache_dir=cache_dir, judge_model=judge_model, use_cache=use_cache,
        )
        for entry in manifest["cases"]
    ])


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
        return " / ".join(
            f"{agg[key][group]} ({observed(coverage[key][group])})"
            for group in ("single", "multi")
        )

    lines = [
        "# jio-bench 报告", "",
        f"有效场次 {agg['valid_cases']}/{agg['cases']}，无效 {agg['invalid_cases'] or '无'}。", "",
        "## 能力指标", "",
        "时延按有效场次统计，括号内为已观测/适用次数。", "",
        "| 指标 | 值 |", "|---|---|",
        f"| 判分模式 | {agg.get('judge_mode')} |",
        f"| 工具启动时延 S/M (s) | {grouped('tool_start_latency_s')} |",
        f"| 结果播报时延 S/M (s) | {grouped('announcement_latency_s')} |",
        f"| 并发达成率 | {agg['concurrency_met_rate']} |",
        f"| 平均在途峰值 | {agg.get('max_in_flight_avg')} |",
        f"| pass@1 | {agg['pass_at_1_rate']} |",
        f"| 状态追问响应率 | {agg['status_inquiry_response_rate']} |",
        f"| 变更成功率（优先/撤回/追加） | {rc['priority']} / {rc['withdraw']} / {rc['addition']} |",
        f"| 结果完成率 | {agg['result_completion_rate']} |",
        item_line,
        f"| 打断停止时延 (s) | {agg['interruption_latency_s']} "
        f"({observed(coverage['interruption_latency_s'])}) |",
        f"| 恢复率 | {agg['resumption_rate']} |",
        f"| 无重头复述率 | {agg.get('no_full_restart_rate')} |",
        f"| 续播补全率 | {agg.get('post_resume_completion_rate')} |",
        f"| 信息遗漏率 | {agg['information_omission_rate']} |", "",
        "## 逐例", "",
        "| 用例 | 类型 | 有效 | 完成 | 结果 | 恢复 | 遗漏率 | 备注 |",
        "|---|---|---|---|---|---|---|---|",
    ]
    for case in report["cases"]:
        note = "，".join(
            (case.get("notes") or []) + (case.get("validity_problems") or [])
        ).replace("|", "\\|").replace("\n", " ")
        delivered = case.get("delivered_results")
        expected = case.get("expected_results")
        counts = (
            f"{delivered}/{expected}"
            if type(delivered) is int and type(expected) is int else "-"
        )
        lines.append(
            f"| {case['case_id']} | {case['kind']} | {case.get('valid')} | "
            f"{case.get('result_completion')} | {counts} | {case.get('resumption')} | "
            f"{case.get('information_omission_rate')} | {note} |"
        )
    lines += ["", "## 系统健康", "", f"全部场次健康 {report['health_ok']}。", ""]
    for entry in report["health"]:
        health = entry["health"]
        ledger, fsm = health.get("ledger") or {}, health.get("fsm") or {}
        lines.append(
            f"- {entry['case_id']} · WAL {health.get('ledger_ok', False)}"
            f"（pending={ledger.get('pending')}，截断={ledger.get('truncated_tail')}，"
            f"问题={[finding['code'] for finding in ledger.get('findings', [])]}，"
            f"错误={ledger.get('error')}）"
            f" · FSM {health.get('fsm_ok', False)}（退出={fsm.get('exit_code')}，"
            f"违规={fsm.get('violations')}，跳过={fsm.get('skipped')}）"
        )
    return "\n".join(lines) + "\n"


def main(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="jio-bench 离线判分")
    parser.add_argument("--in", dest="input", required=True)
    parser.add_argument("--out", dest="out_dir", default=None)
    parser.add_argument("--no-judge", action="store_true")
    parser.add_argument("--judge-model", default=None)
    parser.add_argument("--no-cache", action="store_true")
    args = parser.parse_args(argv)

    target = Path(args.input)
    root = target if target.is_dir() else target.parent
    manifest = root / "run_manifest.json" if target.is_dir() else target
    out_dir = Path(args.out_dir) if args.out_dir else root
    cache_dir = None if (args.no_judge or args.no_cache) else out_dir / "judge_cache"

    if not args.no_judge:
        audio.load_env_file()

    try:
        if manifest.name == "run_manifest.json" and (
                manifest.exists() or not target.is_dir()):
            report = score_run(
                manifest, no_judge=args.no_judge, cache_dir=cache_dir,
                judge_model=args.judge_model, use_cache=not args.no_cache,
            )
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
            report = score_artifacts(
                paths, no_judge=args.no_judge, cache_dir=cache_dir,
                judge_model=args.judge_model, use_cache=not args.no_cache,
            )
    except (ValueError, judge.JudgeUnavailable) as exc:
        print(exc, file=sys.stderr)
        return 2

    out_dir.mkdir(parents=True, exist_ok=True)
    contracts.write_json(out_dir / "report.json", report)
    markdown = render_markdown(report)
    (out_dir / "report.md").write_text(markdown, encoding="utf-8", newline="\n")
    print(markdown)
    return int(bool(report["aggregate"]["invalid_cases"]))


if __name__ == "__main__":
    raise SystemExit(main())
