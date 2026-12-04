"""冻结的数据结构与**唯一时间基线**。

T0 在读线程处理 Wire Welcome 时建立。所有时间字段以该单调时刻为原点，
语音发送边界取自实际 socket 写入。
"""
from __future__ import annotations

import json
import math
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal, Optional, get_args
from uuid import uuid4

#: artifact 的 schema 版本（与账本的 `schema: 2` 无关，别混）
SCHEMA_VERSION = 1

#: 打断类干预的 kind（score / timeline 共用一个集合，避免两边漂）
INTERRUPT_KINDS = ("pause", "inquiry")
Kind = Literal["status_inquiry", "baseline", "priority_change", "task_withdraw",
               "task_addition", "pause_resume", "inquiry_resume"]
CASE_KINDS = get_args(Kind)


@dataclass(frozen=True)
class Utterance:
    """一段用户语音。`tool` 只对「请求句」有值，用来归属工具启动时延。"""

    role: str
    text: str
    start_ms: Optional[float]
    end_ms: Optional[float]
    tool: Optional[str] = None

    def as_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "role": self.role,
            "text": self.text,
            "start_ms": self.start_ms,
            "end_ms": self.end_ms,
        }
        if self.tool is not None:
            out["tool"] = self.tool
        return out


@dataclass(frozen=True)
class ToolCallRecord:
    """一次 mock 工具调用。`aborted` = 客户端走了 / 停机唤醒，结果不可用。"""

    seq: int
    name: str
    args: dict[str, Any]
    called_at: float
    returned_at: Optional[float] = None
    aborted: bool = False
    error: bool = False
    content: str = ""

    @property
    def usable(self) -> bool:
        """能不能拿它当「结果已就绪」的证据。"""
        return not self.aborted and not self.error and self.returned_at is not None

    def as_dict(self, *, origin: float) -> dict[str, Any]:
        return {
            "seq": self.seq,
            "name": self.name,
            "args": dict(self.args),
            "called_at_ms": (self.called_at - origin) * 1000.0,
            "returned_at_ms": None if self.returned_at is None
            else (self.returned_at - origin) * 1000.0,
            "aborted": self.aborted,
            "error": self.error,
            "content": self.content,
            "usable": self.usable,
        }


@dataclass(frozen=True)
class PlayedSegment:
    """**真正播出去**的一段音频。`end_ms` 是媒体时间，不含尾静默。"""

    index: int
    start_ms: float
    end_ms: float
    pcm: bytes = field(repr=False, default=b"")
    text: str = ""
    truncated: bool = False
    played_until_ms: Optional[float] = None

    @property
    def duration_ms(self) -> float:
        return self.end_ms - self.start_ms

    def as_dict(self) -> dict[str, Any]:
        return {
            "index": self.index,
            "start_ms": self.start_ms,
            "end_ms": self.end_ms,
            "bytes": len(self.pcm),
            "duration_ms": round(self.duration_ms, 1),
            "text": self.text,
            "truncated": self.truncated,
            "played_until_ms": self.played_until_ms if self.played_until_ms is not None else self.end_ms,
        }


@dataclass(frozen=True)
class InterventionRecord:
    kind: str
    text: str
    trigger: str
    fired: bool
    due_at_ms: float
    injected_at_ms: Optional[float] = None
    sent_end_ms: Optional[float] = None
    stop_observation: Optional[str] = None
    observed_stop_ms: Optional[float] = None

    def as_dict(self) -> dict[str, Any]:
        return {
            "kind": self.kind,
            "text": self.text,
            "trigger": self.trigger,
            "fired": self.fired,
            "due_at_ms": self.due_at_ms,
            "injected_at_ms": self.injected_at_ms,
            "sent_end_ms": self.sent_end_ms,
            "stop_observation": self.stop_observation,
            "observed_stop_ms": self.observed_stop_ms,
        }


def artifact_skeleton(case_id: str, kind: str) -> dict[str, Any]:
    """保证每一场都有同样的键（缺字段是上一版最常见的判分静默失败）。"""
    return {
        "schema": SCHEMA_VERSION,
        "case_id": case_id,
        "kind": kind,
        "t0": "wire-welcome",
        "errors": [],
        "asr_errors": [],
        "service": {},
        "fatal": None,
        "tool_trace": [],
        "segments": [],
        "interventions": [],
        "utterances": [],
        "expected": {},
        "points": [],
        "tools": [],
        "tool_names": [],
        "playback": {"stops": [], "played_ms": 0.0, "dropped_bytes": 0},
        "paths": {},
        "health": {},
    }

def tool_attempt_usable(call: Optional[dict[str, Any]]) -> bool:
    return bool(call and call.get("returned_at_ms") is not None
                and not call.get("error") and not call.get("aborted")
                and call.get("usable", True))


def select_tool_attempt(calls: list[dict[str, Any]], name: str, *,
                        not_before_ms: Optional[float] = None) -> Optional[dict[str, Any]]:
    """首个已发布的可用返回。等待期间取首个仍在途的尝试供调用触发器使用。"""
    attempts = [c for c in calls if c["name"] == name and
                (not_before_ms is None or c["called_at_ms"] >= not_before_ms)]
    return (min((c for c in attempts if tool_attempt_usable(c)),
                key=lambda c: (c["returned_at_ms"], c.get("seq", 0)), default=None)
            or next((c for c in attempts if c["returned_at_ms"] is None
                     and not c.get("aborted") and not c.get("error")), None))


CASE_STATUSES = frozenset(("pending", "ok", "infra_failed", "crashed"))


def new_manifest(cases, *, delay_scale: float, gap_s: float, node: str) -> dict[str, Any]:
    return {
        "schema": SCHEMA_VERSION,
        "run_id": uuid4().hex,
        "config": {"delay_scale": delay_scale, "gap_s": gap_s, "node": node},
        "cases": [{"case_id": c.id, "kind": c.kind, "status": "pending"} for c in cases],
    }


def write_json(path: Path, data: dict[str, Any]) -> None:
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(data, ensure_ascii=False, indent=2, allow_nan=False) + "\n",
                         encoding="utf-8", newline="\n")
    temporary.replace(path)



def is_number(value: Any) -> bool:
    return (type(value) is int and abs(value) <= 2**53 - 1
            or type(value) is float and math.isfinite(value))


def read_versioned(path: Path) -> dict[str, Any]:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise ValueError(f"{path.name} 不可读：{exc}") from None
    if not isinstance(data, dict) or type(data.get("schema")) is not int or data["schema"] != SCHEMA_VERSION:
        raise ValueError(f"{path.name} 需要 schema={SCHEMA_VERSION} 的对象")
    return data


def valid_case_id(value: Any) -> bool:
    return isinstance(value, str) and re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]*", value) is not None


def load_manifest(path: Path) -> dict[str, Any]:
    data = read_versioned(path)
    run_id, config, cases = (data.get(k) for k in ("run_id", "config", "cases"))
    if not isinstance(run_id, str) or not run_id or not isinstance(config, dict):
        raise ValueError("manifest 缺少 run_id 或 config")
    if (not isinstance(config.get("node"), str) or not config["node"]
            or any(not is_number(config.get(k)) or config[k] < 0 for k in ("delay_scale", "gap_s"))):
        raise ValueError("manifest 配置摘要无效")
    if not isinstance(cases, list) or not cases:
        raise ValueError("manifest 缺少计划用例")
    ids = set()
    for case in cases:
        if (not isinstance(case, dict) or not valid_case_id(case.get("case_id"))
                or case.get("kind") not in CASE_KINDS
                or not isinstance(case.get("status"), str) or case["status"] not in CASE_STATUSES
                or case["case_id"] in ids):
            raise ValueError("manifest 用例声明无效或重复")
        ids.add(case["case_id"])
    return data


def result_groups(expected: dict[str, Any], points: list[dict[str, Any]],
                  tool_anchors: dict[str, tuple[str, ...]]) -> list[tuple[str, ...]]:
    """播报场按要点计结果，工具场按工具计结果。一个结果可要求多个事实。"""
    required = expected["required"]
    if points or not tool_anchors:
        return [(anchor,) for anchor in required]
    withdrawn = expected.get("withdrawn")
    return [tuple(anchors) for anchors in tool_anchors.values() if withdrawn not in anchors]


def validate_expectations(expected: dict[str, Any], points: list[dict[str, Any]],
                          tool_anchors: dict[str, tuple[str, ...]], kind: str) -> None:
    required = expected.get("required")
    if (not isinstance(required, (tuple, list)) or not required
            or any(not isinstance(a, str) or not a.strip() for a in required)
            or len(set(required)) != len(required)):
        raise ValueError("expected.required 必须声明非空且唯一的锚点")
    all_anchors = [a for anchors in tool_anchors.values() for a in anchors]
    if not tool_anchors and not points:
        raise ValueError("缺少工具和要点声明")
    if points:
        point_anchors = [p["anchor"] for p in points]
        if set(point_anchors) != set(required) or len(point_anchors) != len(required):
            raise ValueError("points 与 expected.required 不一致")
        if tool_anchors and not set(required) <= set(all_anchors):
            raise ValueError("要点缺少归属工具")
    if len(set(all_anchors)) != len(all_anchors):
        raise ValueError("工具锚点重复")

    groups = result_groups(expected, points, tool_anchors)
    if set(required) != {a for group in groups for a in group}:
        raise ValueError("expected.required 须覆盖所有应播结果的事实")
    count = expected.get("expected_results")
    if type(count) is not int or count < 1 or count != len(groups):
        raise ValueError("expected_results 与声明的结果组不一致")
    before = expected.get("delivered_before", 0)
    if type(before) is not int or not 0 <= before <= count:
        raise ValueError("delivered_before 超出结果组数量")
    if kind in ("pause_resume", "inquiry_resume") and (not points or not 0 < before < count):
        raise ValueError("恢复场必须声明打断前应完成的要点数量，并留有续播要点")
    inquiries = expected.get("inquiries", 0)
    if type(inquiries) is not int or inquiries < 0 or (kind == "status_inquiry" and inquiries == 0):
        raise ValueError("expected.inquiries 无效")

    for case_kind, key, choices in (
        ("priority_change", "priority", required),
        ("task_withdraw", "withdrawn", all_anchors),
        ("task_addition", "added_tool", tool_anchors),
    ):
        value = expected.get(key)
        if ((value is not None or kind == case_kind)
                and (not isinstance(value, str) or value not in choices)):
            raise ValueError(f"expected.{key} 缺少有效目标")
