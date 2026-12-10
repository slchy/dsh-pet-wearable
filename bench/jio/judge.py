"""Timeline-gated structured LLM-as-a-Judge for jio-bench (Scheme J1)."""
from __future__ import annotations

import hashlib
import json
import os
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Callable, Optional

from . import audio, contracts

RUBRIC_VERSION = "j1-v2"
DEFAULT_JUDGE_MODEL = "qwen3.8-flash"


class JudgeUnavailable(RuntimeError):
    """Raised when Judge configuration, network, or output validation fails (fail-closed)."""


def resolve_judge_config(
    *,
    base_url: Optional[str] = None,
    api_key: Optional[str] = None,
    model: Optional[str] = None,
) -> tuple[str, str, str]:
    """Resolve the endpoint, key, and model from explicit values or the environment."""
    effective_base = (
        base_url or os.environ.get("JIO_JUDGE_BASE_URL") or audio.DASHSCOPE_COMPAT
    ).strip().rstrip("/")
    effective_model = (
        model or os.environ.get("JIO_JUDGE_MODEL") or DEFAULT_JUDGE_MODEL
    ).strip()
    candidate = (api_key or "").strip()
    if not candidate:
        candidate = (os.environ.get("JIO_JUDGE_API_KEY") or "").strip()
    if not candidate:
        vendor = "OPENAI_API_KEY" if "openai.com" in effective_base.lower() else "DASHSCOPE_API_KEY"
        candidate = (os.environ.get(vendor) or "").strip()
    if not candidate:
        raise JudgeUnavailable(
            "没有 Judge key：设 JIO_JUDGE_API_KEY，或按端点设置 "
            "OPENAI_API_KEY / DASHSCOPE_API_KEY（绝不跨供应商回落）"
        )
    return effective_base, candidate, effective_model


def payload_hash(payload: dict[str, Any]) -> str:
    """Stable SHA-256 of the canonical JSON encoding of a Judge payload."""
    encoded = json.dumps(
        payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")
    ).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def _flag(value: Any, field: str) -> bool:
    if type(value) is not bool:
        raise JudgeUnavailable(f"{field} 必须是严格布尔值")
    return value


def _item_indices(item: dict[str, Any]) -> set[int]:
    segments = item.get("eligible_segments")
    if not isinstance(segments, list):
        raise JudgeUnavailable("payload item 的 eligible_segments 必须是数组")
    return {
        segment.get("index")
        for segment in segments
        if isinstance(segment, dict) and type(segment.get("index")) is int
    }


def _item_windows(item: dict[str, Any]) -> set[str]:
    segments = item.get("eligible_segments")
    if not isinstance(segments, list):
        return set()
    return {
        segment.get("window")
        for segment in segments
        if isinstance(segment, dict) and isinstance(segment.get("window"), str)
    }


def validate_verdict(verdict: Any, payload: dict[str, Any]) -> dict[str, Any]:
    """Validate a raw Judge verdict strictly, normalizing item order. Fail closed."""
    try:
        if type(verdict) is not dict:
            raise JudgeUnavailable("裁决必须是对象")

        payload_items = payload.get("items")
        if not isinstance(payload_items, list):
            raise JudgeUnavailable("payload.items 必须是数组")
        anchors: list[str] = []
        for item in payload_items:
            if not isinstance(item, dict) or not isinstance(item.get("anchor"), str):
                raise JudgeUnavailable("payload item 缺少 anchor")
            anchors.append(item["anchor"])

        rows = verdict.get("items")
        if not isinstance(rows, list) or len(rows) != len(anchors):
            raise JudgeUnavailable("裁决 items 必须与 payload items 一一对应")
        by_anchor: dict[str, dict[str, Any]] = {}
        for row in rows:
            if not isinstance(row, dict) or not isinstance(row.get("anchor"), str):
                raise JudgeUnavailable("裁决 item 缺少 anchor")
            anchor = row["anchor"]
            if anchor in by_anchor:
                raise JudgeUnavailable(f"裁决 anchor 重复：{anchor}")
            by_anchor[anchor] = row
        if set(by_anchor) != set(anchors):
            raise JudgeUnavailable("裁决 anchor 集合与 payload 不一致")

        normalized_items: list[dict[str, Any]] = []
        for item in payload_items:
            anchor = item["anchor"]
            row = by_anchor[anchor]
            for field in ("delivered", "delivered_before", "delivered_after", "repeated_after"):
                if field not in row:
                    raise JudgeUnavailable(f"{anchor} 缺少 {field}")
            delivered = _flag(row["delivered"], f"{anchor}.delivered")
            delivered_before = _flag(row["delivered_before"], f"{anchor}.delivered_before")
            delivered_after = _flag(row["delivered_after"], f"{anchor}.delivered_after")
            repeated_after = _flag(row["repeated_after"], f"{anchor}.repeated_after")
            if not isinstance(row.get("evidence"), str):
                raise JudgeUnavailable(f"{anchor}.evidence 必须是字符串")
            if "first_segment_index" not in row:
                raise JudgeUnavailable(f"{anchor} 缺少 first_segment_index")
            first_index = row["first_segment_index"]

            eligible = item.get("eligible_segments")
            if not isinstance(eligible, list):
                raise JudgeUnavailable(f"{anchor}.eligible_segments 必须是数组")
            windows = _item_windows(item)
            if delivered:
                if not eligible:
                    raise JudgeUnavailable(f"{anchor} 已送达但没有可判片段")
                indices = _item_indices(item)
                if type(first_index) is not int or first_index not in indices:
                    raise JudgeUnavailable(f"{anchor}.first_segment_index 不在可判片段中")
            else:
                if first_index is not None:
                    raise JudgeUnavailable(f"{anchor} 未送达时 first_segment_index 必须为 null")
                if delivered_before or delivered_after or repeated_after:
                    raise JudgeUnavailable(f"{anchor} 未送达时不得标记分段送达")
            if delivered_before and "before_interrupt" not in windows:
                raise JudgeUnavailable(f"{anchor} 缺少 before_interrupt 片段")
            if (delivered_after or repeated_after) and "after_resume" not in windows:
                raise JudgeUnavailable(f"{anchor} 缺少 after_resume 片段")

            normalized_items.append({
                "anchor": anchor,
                "delivered": delivered,
                "first_segment_index": first_index,
                "delivered_before": delivered_before,
                "delivered_after": delivered_after,
                "repeated_after": repeated_after,
                "evidence": row["evidence"],
            })

        priority_first = verdict.get("priority_first")
        if (payload.get("priority_target") is not None
                and payload.get("priority_ms") is not None):
            priority_first = _flag(priority_first, "priority_first")
        elif priority_first is not None and type(priority_first) is not bool:
            raise JudgeUnavailable("priority_first 必须是布尔值或 null")

        withdraw_active = (
            payload.get("withdrawn_target") is not None
            and payload.get("withdraw_ms") is not None
        )
        withdrawn_evidence = verdict.get("withdrawn_evidence")
        withdrawn_leaked = verdict.get("withdrawn_leaked")
        if withdraw_active:
            if type(withdrawn_evidence) is not str:
                raise JudgeUnavailable("withdrawn_evidence 必须是字符串")
            withdrawn_leaked = _flag(withdrawn_leaked, "withdrawn_leaked")
            if withdrawn_leaked:
                if not payload.get("withdraw_window_segments"):
                    raise JudgeUnavailable("空撤回窗口不得判为已泄漏")
                if not withdrawn_evidence.strip():
                    raise JudgeUnavailable(
                        "withdrawn_leaked=true 时必须给出 withdrawn_evidence")
        else:
            if withdrawn_evidence is None:
                withdrawn_evidence = ""
            elif not isinstance(withdrawn_evidence, str):
                raise JudgeUnavailable("withdrawn_evidence 必须是字符串")
            if withdrawn_leaked is not None and type(withdrawn_leaked) is not bool:
                raise JudgeUnavailable("withdrawn_leaked 必须是布尔值或 null")

        inquiries = payload.get("status_inquiries")
        if not isinstance(inquiries, list):
            inquiries = []
        inquiry_flags = verdict.get("status_inquiry_verdicts")
        if not isinstance(inquiry_flags, list) or len(inquiry_flags) != len(inquiries):
            raise JudgeUnavailable("status_inquiry_verdicts 长度必须与追问数一致")
        normalized_inquiries: list[bool] = []
        for index, (flag, inquiry) in enumerate(zip(inquiry_flags, inquiries)):
            value = _flag(flag, f"status_inquiry_verdicts[{index}]")
            responses = inquiry.get("response_segments") if isinstance(inquiry, dict) else []
            if not isinstance(responses, list):
                responses = []
            if value and not responses:
                raise JudgeUnavailable("空追问窗口不得判为已回应")
            normalized_inquiries.append(value)

        return {
            "items": normalized_items,
            "priority_first": priority_first,
            "withdrawn_evidence": withdrawn_evidence,
            "withdrawn_leaked": withdrawn_leaked,
            "status_inquiry_verdicts": normalized_inquiries,
        }
    except JudgeUnavailable:
        raise
    except Exception as exc:  # noqa: BLE001 - every malformed verdict must fail closed
        raise JudgeUnavailable(f"裁决校验失败：{exc}") from None


def empty_verdict(payload: dict[str, Any]) -> dict[str, Any]:
    """Build a valid all-negative verdict for a payload with no usable windows."""
    items = []
    for item in payload.get("items") or []:
        if isinstance(item, dict):
            items.append({
                "anchor": item.get("anchor"),
                "delivered": False,
                "first_segment_index": None,
                "delivered_before": False,
                "delivered_after": False,
                "repeated_after": False,
                "evidence": "",
            })
    priority_active = (
        payload.get("priority_target") is not None and payload.get("priority_ms") is not None
    )
    withdraw_active = (
        payload.get("withdrawn_target") is not None and payload.get("withdraw_ms") is not None
    )
    inquiries = payload.get("status_inquiries")
    count = len(inquiries) if isinstance(inquiries, list) else 0
    return {
        "items": items,
        "priority_first": False if priority_active else None,
        "withdrawn_evidence": "",
        "withdrawn_leaked": False if withdraw_active else None,
        "status_inquiry_verdicts": [False] * count,
    }


def _windows_are_empty(payload: dict[str, Any]) -> bool:
    items = payload.get("items")
    if not isinstance(items, list):
        items = []
    for item in items:
        if isinstance(item, dict) and item.get("eligible_segments"):
            return False
    if (payload.get("priority_target") is not None
            and payload.get("priority_ms") is not None
            and payload.get("priority_window_segments")):
        return False
    if (payload.get("withdrawn_target") is not None
            and payload.get("withdraw_ms") is not None
            and payload.get("withdraw_window_segments")):
        return False
    inquiries = payload.get("status_inquiries")
    if isinstance(inquiries, list):
        for inquiry in inquiries:
            if isinstance(inquiry, dict) and inquiry.get("response_segments"):
                return False
    return True


def _load_env_if_needed(base_url: Optional[str], api_key: Optional[str]) -> None:
    """Load the repository .env only for a real request without an explicit/ambient key."""
    if (api_key or "").strip():
        return
    if (os.environ.get("JIO_JUDGE_API_KEY") or "").strip():
        return
    effective_base = (
        base_url or os.environ.get("JIO_JUDGE_BASE_URL") or audio.DASHSCOPE_COMPAT
    ).strip().lower()
    vendor = "OPENAI_API_KEY" if "openai.com" in effective_base else "DASHSCOPE_API_KEY"
    if (os.environ.get(vendor) or "").strip():
        return
    audio.load_env_file()


def _judge_messages(payload: dict[str, Any]) -> list[dict[str, str]]:
    system = """你是 jio-bench 的严格中文事实裁决器。你只依据用户消息里的时间线数据判分，不补充外部知识。
容忍中文 ASR 的同音/近音偏差：必须结合普通话声母、韵母与拼音相似度判断读音等价，而不是只看汉字是否完全相同。例如：
- “仁内建之”与“人类舰之”（ren nei jian zhi / ren lei jian zhi）
- “铃置洋孝”与“林志扬笑”（ling zhi yang xiao / lin zhi yang xiao）
- “归家糖渍”与“归家桃渍”（gui jia tang zi / gui jia tao zi）
声母或韵母相近造成的转写差异可视为同一专名；但数字、日期、人物关系与事实对错必须严格，读音相近不能放过事实错误。
只判断片段中是否真的播出了该项事实，不要把用户提问、工具返回原文或相邻片段里的内容算作已播出。未播完、被截断、重头复述要按时间线窗口分别标记。
“撤回确认”只表示助手确认了撤回；如果仍在复述被撤回的具体内容，就是泄漏。“状态追问”的回应必须实质说明进度或工具状态；无关噪声不算回应。
必须严格输出一个 JSON 对象，不要 Markdown 围栏，不要额外文字。结构如下：
{"items":[{"anchor":"原样返回","delivered":true或false,"first_segment_index":整数或null,"delivered_before":true或false,"delivered_after":true或false,"repeated_after":true或false,"evidence":"引用可判片段中的短证据，空字符串表示无"}],"priority_first":true或false或null,"withdrawn_evidence":"引用撤回窗口内证明泄漏的短证据，未泄漏时为空字符串","withdrawn_leaked":true或false或null,"status_inquiry_verdicts":[true或false]}
规则：
1. items 必须与输入 items 的 anchor 精确一一对应，不得遗漏、重复或新增。
2. delivered=true 时必须给出 eligible_segments 中某个片段的 index 作为 first_segment_index；delivered=false 时 first_segment_index 必须为 null，且 delivered_before、delivered_after、repeated_after 必须全部为 false。
3. 若输入 interrupt_ms 为 null（非打断场，所有片段 window 为 "main"），则所有条目的 delivered_before、delivered_after、repeated_after 必须全部为 false。仅在打断场且该条目存在对应 window 片段时才允许为 true：delivered_before=true 需要存在 window=="before_interrupt" 片段；delivered_after=true 或 repeated_after=true 需要存在 window=="after_resume" 片段。
4. priority_first 仅在有优先目标时判断：只计入每个片段 ready_anchors 中已就绪的结果（对应工具在该片段起播前已返回），判断目标结果是否在优先窗口内先于其他已就绪结果完整播出。
5. 撤回相关字段按顺序先输出 "withdrawn_evidence"（引用撤回窗口内证明泄漏的短证据，未泄漏时为空字符串；该字段必须是字符串），再输出 "withdrawn_leaked"（仅在有撤回目标时判断撤回窗口内是否仍泄漏了被撤回的具体内容；撤回窗口为空时必须为 false，为 true 时其证据不得为空）。
6. status_inquiry_verdicts 的顺序和长度必须与 status_inquiries 一致；响应片段为空的追问只能为 false。
7. 所有布尔字段必须是 JSON 的 true/false，不能写 0/1；证据必须来自输入片段。"""
    user = "请裁决以下时间线 JSON：\n" + json.dumps(
        payload, ensure_ascii=False, indent=2, sort_keys=True
    )
    return [{"role": "system", "content": system}, {"role": "user", "content": user}]


def _chat_content(envelope: Any) -> str:
    if not isinstance(envelope, dict):
        raise JudgeUnavailable("Judge 返回的不是 JSON 对象")
    if envelope.get("error"):
        raise JudgeUnavailable(f"Judge 报错：{str(envelope['error'])[:300]}")
    choices = envelope.get("choices")
    if not isinstance(choices, list) or not choices or not isinstance(choices[0], dict):
        raise JudgeUnavailable("Judge 返回缺少 choices")
    message = choices[0].get("message")
    content = message.get("content") if isinstance(message, dict) else None
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        text = "".join(
            str(block.get("text") or "") for block in content
            if isinstance(block, dict) and block.get("type") == "text"
        )
        if text:
            return text
    raise JudgeUnavailable("Judge 返回缺少文本内容")


def _parse_verdict_text(text: str) -> dict[str, Any]:
    raw = (text or "").strip()
    if not raw:
        raise JudgeUnavailable("Judge 返回了空文本")
    if raw.startswith("```"):
        lines = raw.splitlines()
        if lines:
            lines = lines[1:]
        if lines and lines[-1].strip().startswith("```"):
            lines = lines[:-1]
        raw = "\n".join(lines).strip()
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        start, end = raw.find("{"), raw.rfind("}")
        if start < 0 or end <= start:
            raise JudgeUnavailable("Judge 返回的不是 JSON") from None
        try:
            parsed = json.loads(raw[start:end + 1])
        except json.JSONDecodeError:
            raise JudgeUnavailable("Judge 返回的不是 JSON") from None
    if not isinstance(parsed, dict):
        raise JudgeUnavailable("Judge 裁决必须是 JSON 对象")
    return parsed


def _call_chat_json(
    messages: list[dict[str, str]],
    base_url: str,
    api_key: str,
    model: str,
) -> dict[str, Any]:
    body = json.dumps(
        {
            "model": model,
            "messages": messages,
            "temperature": 0,
            "response_format": {"type": "json_object"},
        },
        ensure_ascii=False,
    ).encode("utf-8")
    request = urllib.request.Request(
        f"{base_url}/chat/completions",
        data=body,
        headers={"Content-Type": "application/json", "Authorization": f"Bearer {api_key}"},
        method="POST",
    )
    try:
        raw, _ = audio._urlopen_bytes(request, timeout=120)
    except urllib.error.HTTPError as exc:
        raw_detail = exc.read()[:300]
        detail = (raw_detail.decode("utf-8", "replace")
                  if isinstance(raw_detail, bytes) else str(raw_detail))
        raise JudgeUnavailable(f"Judge 接口 {exc.code}：{detail}") from None
    except (urllib.error.URLError, TimeoutError, ConnectionError) as exc:
        reason = getattr(exc, "reason", exc)
        raise JudgeUnavailable(f"Judge 连不上 {base_url}：{reason}") from None
    except Exception as exc:  # noqa: BLE001
        raise JudgeUnavailable(f"Judge 请求失败：{exc}") from None
    try:
        envelope = json.loads(raw.decode("utf-8", "replace"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        raise JudgeUnavailable("Judge 响应不是 JSON") from None
    return _parse_verdict_text(_chat_content(envelope))


def _request_verdict(
    payload: dict[str, Any],
    base_url: str,
    api_key: str,
    model: str,
) -> dict[str, Any]:
    messages = _judge_messages(payload)
    raw = _call_chat_json(messages, base_url, api_key, model)
    try:
        return validate_verdict(raw, payload)
    except JudgeUnavailable as first_err:
        repair = [
            *messages,
            {"role": "assistant", "content": json.dumps(raw, ensure_ascii=False)},
            {
                "role": "user",
                "content": (
                    f"上一次 JSON 未通过严格校验：{first_err}。"
                    "请严格按规则修正该字段并仅输出合法 JSON 对象。"
                ),
            },
        ]
        repaired = _call_chat_json(repair, base_url, api_key, model)
        return validate_verdict(repaired, payload)


def evaluate_case(
    payload: dict[str, Any],
    *,
    cache_dir: Optional[Path] = None,
    model: Optional[str] = None,
    base_url: Optional[str] = None,
    api_key: Optional[str] = None,
    transport: Optional[Callable[[dict[str, Any], str, str, str], dict[str, Any]]] = None,
    use_cache: bool = True,
) -> dict[str, Any]:
    """Evaluate one case through the structured Judge, with disk caching and fail-closed checks."""
    if _windows_are_empty(payload):
        return empty_verdict(payload)

    effective_model = (
        model or os.environ.get("JIO_JUDGE_MODEL") or DEFAULT_JUDGE_MODEL
    ).strip()
    digest = payload_hash(payload)
    cache_path = (
        Path(cache_dir) / f"{payload.get('case_id')}.json" if cache_dir is not None else None
    )

    if cache_path is not None and use_cache:
        try:
            cached = json.loads(cache_path.read_text(encoding="utf-8"))
            if (isinstance(cached, dict)
                    and cached.get("rubric_version") == RUBRIC_VERSION
                    and cached.get("model") == effective_model
                    and cached.get("case_id") == payload.get("case_id")
                    and cached.get("payload_hash") == digest):
                return validate_verdict(cached.get("verdict"), payload)
        except (OSError, ValueError, TypeError, JudgeUnavailable):
            pass

    if transport is not None:
        try:
            raw = transport(payload, effective_model, base_url or "", api_key or "")
        except JudgeUnavailable:
            raise
        except Exception as exc:  # noqa: BLE001
            raise JudgeUnavailable(f"Judge transport 失败：{exc}") from None
    else:
        _load_env_if_needed(base_url, api_key)
        resolved_base, resolved_key, resolved_model = resolve_judge_config(
            base_url=base_url, api_key=api_key, model=model
        )
        effective_model = resolved_model
        raw = _request_verdict(payload, resolved_base, resolved_key, resolved_model)

    validated = validate_verdict(raw, payload)
    if cache_path is not None and use_cache:
        try:
            cache_path.parent.mkdir(parents=True, exist_ok=True)
            contracts.write_json(cache_path, {
                "rubric_version": RUBRIC_VERSION,
                "model": effective_model,
                "case_id": payload.get("case_id"),
                "payload_hash": digest,
                "verdict": validated,
            })
        except Exception as exc:  # noqa: BLE001
            raise JudgeUnavailable(f"Judge 缓存写入失败：{exc}") from None
    return validated
