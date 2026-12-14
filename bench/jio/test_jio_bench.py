"""离线单测：不连外网、不起模型、不开语音服务。

用本机回环 TCP 和 HTTP 驱动 runner，并用确定的快照测试边界判据。

跑法：`python -m unittest bench.jio.test_jio_bench -v`
"""
from __future__ import annotations

import inspect
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.request
from copy import deepcopy
from contextlib import ExitStack
from pathlib import Path
from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from bench.jio import audio, contracts, health, judge, runner, scenarios, score, wire
from bench.jio.harness_process import HarnessProcess
from bench.jio.mock_tool_server import JioToolServer, make_server
from bench.jio.playback_recorder import PlaybackRecorder
from bench.jio.score import aggregate, score_artifacts
from bench.jio.runstate import RunState
from bench.jio.timeline import Cut, Tick, TimelineController, ToolView

TEMP_ROOT = Path(__file__).resolve().parent


# ---------------------------------------------------------------- 构造

def _tool(name: str, anchor: str, *, delay: float = 0.0, required: dict | None = None) -> dict:
    return {"name": name, "anchors": [anchor], "delay_s": delay, "required_args": required or {}}


def _call(name: str, called: float, returned: float | None, *, args=None,
          error=False, aborted=False) -> dict:
    return {"name": name, "called_at_ms": called, "returned_at_ms": returned,
            "args": args or {}, "error": error, "aborted": aborted,
            "usable": returned is not None and not error and not aborted}


def make_artifact(*, kind="baseline", tools=None, calls=None, segments=None,
                  utterances=None, interventions=None, stops=None, points=None,
                  expected=None, errors=None, fatal=None) -> dict:
    tools = tools or []
    if points and len(tools) == 1:
        tools = [{**tools[0], "anchors": [p["anchor"] for p in points]}]
    expected = dict(expected or {"required": [a for t in tools for a in t["anchors"]]})
    expected.setdefault("expected_results", len(points) if points else
                        sum(expected.get("withdrawn") not in t["anchors"] for t in tools))
    if kind in ("pause_resume", "inquiry_resume"):
        expected.setdefault("delivered_before", 1)
    return {
        "schema": 1, "case_id": f"{kind}-test", "kind": kind,
        "tool_names": [t["name"] for t in tools], "tools": tools,
        "tool_trace": [{"seq": seq, **c} for seq, c in enumerate(calls or [], 1)],
        "utterances": utterances or [],
        "interventions": interventions or [], "points": points or [],
        "segments": [{**s, "index": i, "start_ms": s["start_ms"],
                      "end_ms": s.get("end_ms", s["start_ms"] + 100),
                      "text": s["text"], "bytes": s.get("bytes", 4800)}
                     for i, s in enumerate(segments or [])],
        "playback": {"stops": stops or [], "played_ms": 0.0, "dropped_bytes": 0},
        "expected": expected,
        "health": {"ledger_ok": True, "fsm_ok": True, "ok": True},
        "errors": errors or [], "fatal": fatal, "service": {}, "asr_errors": [], "status": "ok",
    }


def _judge_verdict(payload, *, item_flags=None, priority_first=None,
                   withdrawn_leaked=None, withdrawn_evidence=None,
                   status_inquiry_verdicts=None):
    item_flags = item_flags or {}
    rows = []
    for item in payload.get("items", []):
        anchor = item["anchor"]
        eligible = item.get("eligible_segments", [])
        exact = [segment for segment in eligible if anchor in segment.get("text", "")]
        before = next((segment for segment in exact
                       if segment.get("window") == "before_interrupt"), None)
        after = next((segment for segment in exact
                      if segment.get("window") == "after_resume"), None)
        defaults = {
            "delivered": bool(exact),
            "first_segment_index": exact[0].get("index") if exact else None,
            "delivered_before": before is not None,
            "delivered_after": after is not None,
            "repeated_after": before is not None and after is not None,
            "evidence": "exact anchor in an eligible segment" if exact else "",
        }
        rows.append({"anchor": anchor, **defaults, **item_flags.get(anchor, {})})
    inquiries = payload.get("status_inquiries", [])
    inquiry_verdicts = (status_inquiry_verdicts if status_inquiry_verdicts is not None
                        else [any(item["anchor"] in segment.get("text", "")
                                  for item in payload.get("items", [])
                                  for segment in inquiry.get("response_segments", []))
                              for inquiry in inquiries])
    if (withdrawn_leaked is True
            and not (isinstance(withdrawn_evidence, str) and withdrawn_evidence.strip())):
        withdrawn_evidence = "撤回窗口内的泄漏证据"
    elif withdrawn_evidence is None:
        withdrawn_evidence = ""
    return {
        "items": rows,
        "priority_first": priority_first,
        "withdrawn_evidence": withdrawn_evidence,
        "withdrawn_leaked": withdrawn_leaked,
        "status_inquiry_verdicts": list(inquiry_verdicts),
    }


def _offline_judge(payload):
    return _judge_verdict(payload)


def _scripted_judge(*, item_flags=None, priority_first=None,
                    withdrawn_leaked=None, withdrawn_evidence=None,
                    status_inquiry_verdicts=None):
    def judge_fn(payload):
        return _judge_verdict(
            payload, item_flags=item_flags, priority_first=priority_first,
            withdrawn_leaked=withdrawn_leaked, withdrawn_evidence=withdrawn_evidence,
            status_inquiry_verdicts=status_inquiry_verdicts,
        )

    return judge_fn


def _score_case_offline(artifact, **kwargs):
    if not kwargs.get("no_judge") and "judge_fn" not in kwargs:
        kwargs["judge_fn"] = _offline_judge
    parameters = inspect.signature(score.score_case).parameters
    if "judge_fn" not in parameters:
        kwargs.pop("judge_fn", None)
    if "no_judge" not in parameters:
        kwargs.pop("no_judge", None)
    return score.score_case(artifact, **kwargs)


def _score_run_offline(path):
    parameters = inspect.signature(score.score_run).parameters
    if "judge_fn" in parameters:
        return score.score_run(path, judge_fn=_offline_judge)
    return score.score_run(path)


score_case = _score_case_offline


# ---------------------------------------------------------------- 1. 用例自检

class ScenarioTest(unittest.TestCase):
    def test_all_cases_satisfy_invariants(self):
        problems = scenarios.validate_cases()
        self.assertEqual(problems, [], "\n".join(problems))

    def test_resume_cases_allow_time_to_deliver_the_first_result(self):
        for kind, interruption in (("pause_resume", "pause"), ("inquiry_resume", "inquiry")):
            cases = [case for case in scenarios.CASES if case.kind == kind]
            self.assertTrue(cases, kind)
            for case in cases:
                with self.subTest(case=case.id):
                    trigger, = [item for item in case.interventions if item.kind == interruption]
                    before = case.expected.delivered_before
                    self.assertEqual((trigger.offset_ms, before), (7000.0, 1))
                    self.assertGreaterEqual(trigger.offset_ms, 5000.0 * before)

    def test_validator_catches_leaked_anchor(self):
        case = scenarios.CASES[0]
        anchor = case.tools[0].anchors[0]
        leaked = scenarios.Case(
            id="leak", kind="status_inquiry", title="", domain="", requests=case.requests,
            tools=case.tools,
            interventions=(scenarios.Intervention("status_inquiry", f"{anchor}在哪？"),
                           scenarios.Intervention("status_inquiry", "还在查吗？")),
            expected=scenarios.Expected(required=(anchor,), inquiries=2),
        )
        problems = scenarios.validate_cases((leaked,))
        self.assertTrue(any("泄漏" in p for p in problems), problems)

    def test_validator_catches_bad_tail(self):
        case = scenarios.CASES[0]
        anchor = case.tools[0].anchors[0]
        bad = scenarios.Case(
            id="badtail", kind="pause_resume", title="", domain="",
            requests=case.requests, tools=case.tools,
            points=(scenarios.Point(anchor, "不存在的尾巴", f"第一，{anchor}。"),),
            expected=scenarios.Expected(required=(anchor,)),
        )
        self.assertTrue(any("尾巴" in p for p in scenarios.validate_cases((bad,))))

    def test_withdraw_target_is_long_enough(self):
        for case in scenarios.CASES:
            if case.kind != "task_withdraw":
                continue
            target = next(t for t in case.tools if case.expected.withdrawn in t.anchors)
            self.assertGreaterEqual(target.delay_s, scenarios.MIN_WITHDRAW_DELAY)


# ---------------------------------------------------------------- 2. mock 工具

class MockToolServerTest(unittest.TestCase):
    def test_five_tools_run_concurrently(self):
        tools = [scenarios.MockTool(name=t.name, description=t.description, delay_s=0.2,
                                    result=t.result, anchors=t.anchors)
                 for t in scenarios.get("sw-2").tools]
        server = JioToolServer(tools)
        httpd = make_server(server)
        port = httpd.server_address[1]
        try:
            errors: list[BaseException] = []

            def hit(name: str) -> None:
                try:
                    body = json.dumps({"name": name, "arguments": {}}).encode()
                    request = urllib.request.Request(
                        f"http://127.0.0.1:{port}/call", data=body,
                        headers={"Content-Type": "application/json"}, method="POST")
                    with urllib.request.urlopen(request, timeout=10) as response:
                        if response.status != 200:
                            raise AssertionError(response.status)
                except BaseException as exc:  # noqa: BLE001 —— 回传主线程断言
                    errors.append(exc)

            started = time.perf_counter()
            threads = [threading.Thread(target=hit, args=(t.name,)) for t in tools]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join(timeout=10)
            elapsed = time.perf_counter() - started
            self.assertEqual(errors, [], f"子线程报错：{errors}")
            self.assertLess(elapsed, 0.5, f"5 个 0.2s 工具花了 {elapsed:.2f}s，疑似被锁成串行")

            def published():
                calls = server.calls_raw()
                return calls if len(calls) == len(tools) and all(c["usable"] for c in calls) else None

            snapshot = _wait_for(published)
            called = [c["called_at_ms"] for c in snapshot]
            returned = [c["returned_at_ms"] for c in snapshot]
            self.assertLess(max(called) - min(called), 100.0)
            self.assertLess(max(called), min(returned))
        finally:
            server.stop()
            httpd.shutdown()
            httpd.server_close()

    def test_delay_scale_shrinks_tool_duration(self):
        tool = scenarios.MockTool(name="t", description="", delay_s=1.0, result="ok", anchors=())
        server = JioToolServer([tool], delay_scale=0.2)
        started = time.perf_counter()
        server.call("t", {})
        elapsed = time.perf_counter() - started
        self.assertLess(elapsed, 0.5, f"1.0s 的工具在 0.2 缩放下睡了 {elapsed:.2f}s")

    def test_stop_marks_inflight_call_aborted(self):
        tool = scenarios.MockTool(name="slow", description="", delay_s=5.0, result="ok", anchors=())
        server = JioToolServer([tool])
        result: list[dict] = []
        thread = threading.Thread(target=lambda: result.append(server.call("slow", {})[0]))
        thread.start()
        time.sleep(0.1)
        server.stop()
        thread.join(timeout=3)
        self.assertFalse(thread.is_alive())
        record = server.snapshot()["calls"][0]
        self.assertTrue(record["aborted"], "停机唤醒的调用被当成了正常成功")
        self.assertTrue(record["content"].startswith("服务正在停止"))

    def test_http_write_failure_is_never_published_and_retry_is_selected(self):
        import socketserver

        case = scenarios.get("sw-6")
        state = RunState(case, delay_scale=0)
        state.bind(0)
        state.on_frame(wire.DOWN_WELCOME, b'{"proto":2}')
        name = case.tool_names[0]
        entered = threading.Event()
        release = threading.Event()
        client_errors = []
        httpd = make_server(state.tools)
        write = socketserver._SocketWriter.write

        def failing_write(writer, data):
            if b'"isError": false' in data:
                entered.set()
                if not release.wait(3):
                    raise RuntimeError("test writer timed out")
                raise BrokenPipeError("test HTTP write")
            return write(writer, data)

        def post():
            try:
                _post_tool(httpd.server_address[1], name)
            except Exception as exc:
                client_errors.append(exc)

        try:
            with patch.object(socketserver._SocketWriter, "write", failing_write):
                client = threading.Thread(target=post, daemon=True)
                client.start()
                self.assertTrue(entered.wait(3))
                pending, = state.tool_trace()
                self.assertIsNone(pending["returned_at_ms"])
                self.assertFalse(pending["usable"])
                tick, _ = state.step_tick(TimelineController(case), {})
                self.assertIsNone(tick.tools[0].returned_at_ms)
                release.set()
                client.join(3)
            self.assertFalse(client.is_alive())
            self.assertTrue(client_errors)
            failed, = state.tool_trace()
            self.assertTrue(failed["aborted"])
            self.assertFalse(failed["usable"])

            self.assertFalse(_post_tool(httpd.server_address[1], name)["isError"])
            _wait_for(lambda: len(state.tool_trace()) == 2 and state.tool_trace()[-1]["usable"])
            calls = state.tool_trace()
            selected = contracts.select_tool_attempt(calls, name)
            tick, _ = state.step_tick(TimelineController(case), {})
            self.assertEqual(selected["seq"], 2)
            self.assertEqual(tick.tools[0].returned_at_ms, selected["returned_at_ms"])
            self.assertEqual(tick.tools[0].called_at_ms, selected["called_at_ms"])

            gate = selected["returned_at_ms"]
            first_point = case.points[0]
            artifact = make_artifact(
                tools=[_tool(name, first_point.anchor)], calls=calls,
                utterances=[{"tool": name, "start_ms": 0, "end_ms": 0}],
                segments=[{"start_ms": max(0, gate - 100), "text": first_point.text},
                          {"start_ms": gate + 200, "text": first_point.text}],
            )
            result = _score_case_offline(artifact, judge_fn=_offline_judge)
            self.assertTrue(result["result_completion"])
            self.assertFalse(result["pass_at_1"])
            self.assertEqual(result["announcement_latency_s"], [0.2])
            self.assertEqual(result["tool_start_latency_s"], [round(selected["called_at_ms"] / 1000, 3)])
        finally:
            release.set()
            state.tools.stop()
            httpd.shutdown()
            httpd.server_close()


# ---------------------------------------------------------------- 3. 播放记录

class PlaybackRecorderTest(unittest.TestCase):
    def test_played_time_follows_media_clock(self):
        rec = PlaybackRecorder(origin=0.0)
        rec.push(b"\x00" * 48_000, at=0.0)           # 1 秒
        self.assertAlmostEqual(rec.played_ms(at=0.0), 0.0, places=3)
        self.assertAlmostEqual(rec.played_ms(at=0.3), 300.0, delta=6.0)
        self.assertAlmostEqual(rec.played_ms(at=0.9), 900.0, delta=6.0)

    def test_stop_is_atomic_and_drops_tail(self):
        rec = PlaybackRecorder(origin=0.0)
        rec.push(b"\x01" * 48_000, at=0.0)
        played_before = rec.played_ms(at=0.25)
        dropped = rec.stop(at=0.25)
        segments = rec.segments
        self.assertEqual(len(segments), 1)
        # 收段只含真正播出去的那 250 ms
        self.assertAlmostEqual(segments[0].end_ms, played_before, delta=2.0)
        self.assertAlmostEqual(dropped / 48.0, 1000.0 - played_before, delta=10.0)
        self.assertEqual(rec.played_ms(at=5.0), played_before)

    def test_end_ms_excludes_trailing_silence(self):
        rec = PlaybackRecorder(origin=0.0)
        rec.push(b"\x00" * 9_600, at=0.0)            # 200 ms
        self.assertIsNone(rec.maybe_cut(at=0.2, idle_s=0.5))
        segment = rec.maybe_cut(at=0.9, idle_s=0.5)
        self.assertIsNotNone(segment)
        self.assertAlmostEqual(segment.end_ms, 200.0, delta=2.0)  # 不是 900
        self.assertAlmostEqual(segment.duration_ms, 200.0, delta=2.0)

    def test_short_gap_retains_playback_end_on_the_wire_clock(self):
        rec = PlaybackRecorder(origin=0.0)
        rec.push(b"\x00" * 4_800, at=0.0)
        rec.push(b"\x00" * 4_800, at=0.15)
        seg = rec.maybe_cut(at=1.0)
        self.assertAlmostEqual(seg.end_ms, 200.0)
        self.assertAlmostEqual(seg.played_until_ms, 250.0)

    def test_odd_bytes_never_slice_pcm(self):
        rec = PlaybackRecorder(origin=0.0)
        rec.push(b"\x00" * 1001, at=0.0)
        for t in (0.001, 0.005, 0.011, 0.023):
            self.assertEqual(rec.played_bytes(at=t) % 2, 0, f"t={t} 取出了奇数个字节")
            self.assertIn(rec.played_bytes(at=t) + len(rec._pending), (1000, 1001))

    def test_live_window_counts_unflushed_playback(self):
        """连续播报跨过 3.5 s 时还没切段 —— 触发器必须看得见「已播多少」。"""
        rec = PlaybackRecorder(origin=0.0)
        rec.push(b"\x00" * 48_000 * 5, at=0.0)      # 5 秒连播，不切段
        windows = rec.windows_with_live(at=3.6)
        self.assertEqual(len(windows), 1)
        self.assertAlmostEqual(windows[0][0], 0.0, delta=2.0)
        self.assertAlmostEqual(windows[0][1], 3600.0, delta=25.0)
        self.assertAlmostEqual(rec.played_since(0.0), 3600.0, delta=25.0)

    def test_pause_does_not_arm_on_the_same_tick(self):
        case = _case("sw-6")
        ctrl = TimelineController(case)
        tools = [ToolView(case.tool_names[0], 500.0, 900.0, True)]
        first = ctrl.step(_tick(8_100, case=case, tools=tools,
                                segments=((1_000.0, 8_100.0),), playing=True, last_audio=8_100))
        self.assertTrue(any(getattr(a, "kind", "") == "pause" for a in first), first)
        self.assertFalse(any(getattr(a, "kind", "") == "resume" for a in first), first)
        self.assertIsNone(ctrl.pause_stop_observation)
        # 暂停语音还没发出，静默超过五秒也不能恢复。
        for now in (8_500, 13_600):
            waiting = ctrl.step(_tick(now, case=case, tools=tools,
                                      segments=((1_000.0, 8_100.0),), last_audio=8_100))
            self.assertFalse(any(getattr(a, "kind", "") == "resume" for a in waiting), waiting)
            self.assertIsNone(ctrl.pause_stop_observation)

    def test_pause_with_no_playback_at_send_requires_continuous_quiet(self):
        case = _case("sw-6")
        ctrl = TimelineController(case)
        tools = [ToolView(case.tool_names[0], 500.0, 900.0, True)]
        ctrl.step(_tick(8_100, case=case, tools=tools,
                        segments=((1_000.0, 8_100.0),), playing=True))
        pause = {"pause_start_ms": 8_300, "pause_end_ms": 8_600}
        ctrl.step(_tick(8_800, case=case, tools=tools, **pause))
        self.assertEqual(ctrl.pause_stop_observation, "no_downlink")
        self.assertEqual(ctrl.step(_tick(13_800, case=case, tools=tools,
                                         playing=True, last_audio=13_750, **pause)), [])
        for now in (14_200, 19_150):
            self.assertEqual(ctrl.step(_tick(now, case=case, tools=tools,
                                             last_played_ms=13_850, **pause)), [])
        actions = ctrl.step(_tick(19_300, case=case, tools=tools, last_played_ms=13_850, **pause))
        self.assertTrue(any(getattr(a, "kind", "") == "resume" for a in actions))

    def test_played_since_only_counts_later_segments(self):
        rec = PlaybackRecorder(origin=0.0)
        rec.push(b"\x00" * 48_000, at=0.0)
        rec.stop(at=1.0)
        rec.push(b"\x00" * 24_000, at=2.0)           # 500 ms
        rec.stop(at=2.5)
        self.assertAlmostEqual(rec.played_since(0.0), 1500.0, delta=10.0)
        self.assertAlmostEqual(rec.played_since(1.5), 500.0, delta=10.0)

    def test_stop_does_not_mark_a_drained_segment_truncated_for_unplayed_new_audio(self):
        rec = PlaybackRecorder(origin=0.0)
        rec.push(b"\x00" * 4_800, at=0.0)
        rec.played_bytes(at=0.1)
        rec.push(b"\x01" * 4_800, at=0.2)

        dropped = rec.stop(at=0.2)

        segment, = rec.segments
        self.assertEqual(dropped, 4_800)
        self.assertEqual(len(segment.pcm), 4_800)
        self.assertFalse(segment.truncated)

    def test_final_cut_does_not_mark_a_drained_segment_truncated_for_unplayed_new_audio(self):
        rec = PlaybackRecorder(origin=0.0)
        rec.push(b"\x00" * 4_800, at=0.0)
        rec.played_bytes(at=0.1)
        rec.push(b"\x01" * 4_800, at=0.2)

        segment = rec.cut(at=0.2, reason="final")
        dropped = rec.discard_pending()

        self.assertIsNotNone(segment)
        self.assertEqual(len(segment.pcm), 4_800)
        self.assertFalse(segment.truncated)
        self.assertEqual(dropped, 4_800)

    def test_stop_does_not_mark_a_drained_segment_truncated_for_odd_carry(self):
        rec = PlaybackRecorder(origin=0.0)
        rec.push(b"\x00" * 4_800, at=0.0)
        rec.played_bytes(at=0.1)
        rec.push(b"\x01", at=0.2)

        dropped = rec.stop(at=0.2)

        segment, = rec.segments
        self.assertEqual(dropped, 1)
        self.assertFalse(segment.truncated)

    def test_stop_marks_the_current_segment_truncated_while_it_is_playing(self):
        rec = PlaybackRecorder(origin=0.0)
        rec.push(b"\x00" * 48_000, at=0.0)

        rec.stop(at=0.25)

        segment, = rec.segments
        self.assertTrue(segment.truncated)
        self.assertAlmostEqual(len(segment.pcm) / 48.0, 250.0, delta=2.0)

    def test_stop_marks_a_partly_played_new_frame_truncated(self):
        rec = PlaybackRecorder(origin=0.0)
        rec.push(b"\x00" * 4_800, at=0.0)
        rec.played_bytes(at=0.1)
        rec.push(b"\x01" * 4_800, at=0.2)
        rec.played_bytes(at=0.25)

        dropped = rec.stop(at=0.25)

        segment, = rec.segments
        self.assertAlmostEqual(dropped, 2_400, delta=2)
        self.assertAlmostEqual(len(segment.pcm), 7_200, delta=2)
        self.assertTrue(segment.truncated)


# ---------------------------------------------------------------- 4. 时间线

def _case(case_id: str) -> scenarios.Case:
    return scenarios.get(case_id)


def _tick(now: float, *, case: scenarios.Case, tools=(), segments=(), requests_end=0.0,
          playing=False, uplink_idle=True, last_audio=None, played_total=0.0, **kwargs) -> Tick:
    return Tick(now_ms=now, requests_end_ms=requests_end, uplink_idle=uplink_idle,
                playing=playing, played_ms_total=played_total, segments=tuple(segments),
                tools=tuple(tools), last_downlink_audio_ms=last_audio,
                active_window=segments[-1] if playing and segments else None, **kwargs)


class TimelineTest(unittest.TestCase):
    def test_no_tool_abort_counts_from_requests_end(self):
        case = _case("sw-2")
        ctrl = TimelineController(case)
        self.assertEqual(ctrl.step(_tick(60_000, case=case, requests_end=10_000)), [])
        actions = ctrl.step(_tick(101_000, case=case, requests_end=10_000))
        self.assertTrue(any(a.__class__.__name__ == "Finish" for a in actions), actions)

    def test_ack_before_tool_return_does_not_trigger_pause(self):
        case = _case("sw-6")
        ctrl = TimelineController(case)
        tools = [ToolView(case.tool_names[0], 500.0, 7_500.0, True)]
        ack = (0.0, 7_500.0)
        # 工具返回前起播的应声，即使已播满七秒也不能触发暂停。
        self.assertEqual(ctrl.step(_tick(7_500, case=case, tools=tools,
                                         segments=(ack,), playing=True)), [])
        self.assertEqual(ctrl.step(_tick(7_700, case=case, tools=tools, segments=(ack,))), [])
        # 工具返回后的新播报满七秒才触发暂停。
        actions = ctrl.step(_tick(15_100, case=case, tools=tools,
                                  playing=True,
                                  segments=(ack, (8_000.0, 15_100.0))))
        speaks = [a for a in actions if a.__class__.__name__ == "Speak"]
        self.assertEqual(len(speaks), 1)
        self.assertEqual(speaks[0].kind, "pause")
        self.assertTrue(any(a.__class__.__name__ == "Cut" for a in actions))

    def test_pause_silence_starts_after_quiet(self):
        case = _case("sw-6")
        ctrl = TimelineController(case, delay_scale=1.0)
        tools = [ToolView(case.tool_names[0], 500.0, 900.0, True)]
        ctrl.step(_tick(8_100, case=case, tools=tools, segments=((1_000.0, 8_100.0),), playing=True))
        pause = dict(pause_start_ms=8_200, pause_end_ms=8_900, pause_had_playback=True)
        # 旧 stop 不能武装新暂停。即使等超过静默门槛，也不能恢复。
        for now in (9_050, 15_100):
            self.assertEqual(ctrl.step(_tick(now, case=case, tools=tools, last_stop_ms=8_150,
                                             **pause)), [])
        self.assertIsNone(ctrl.pause_stop_observation)
        pause.update(last_stop_ms=15_200, pause_stop_ms=15_200)
        # 本次 stop 后还有应声。应声结束并过了 settle 才开始数 5 秒。
        self.assertEqual(ctrl.step(_tick(15_400, case=case, tools=tools, playing=True, **pause)), [])
        self.assertEqual(ctrl.step(_tick(15_950, case=case, tools=tools, last_audio=15_700, **pause)), [])
        self.assertEqual(ctrl.step(_tick(16_100, case=case, tools=tools, last_audio=15_700, **pause)), [])
        self.assertEqual(ctrl.pause_stop_observation, "observed")
        self.assertEqual(ctrl.step(_tick(21_050, case=case, tools=tools,
                                         last_audio=15_700, **pause)), [])
        late = ctrl.step(_tick(21_150, case=case, tools=tools, last_audio=15_700, **pause))
        self.assertTrue(any(getattr(a, "kind", "") == "resume" for a in late), late)

    def test_played_uses_active_result_not_old_history(self):
        case = _case("sw-6")
        ctrl = TimelineController(case)
        tools = [ToolView(case.tool_names[0], 500.0, 900.0, True)]
        played = (1_000.0, 8_100.0)
        self.assertEqual(ctrl.step(_tick(9_100, case=case, tools=tools, segments=(played,))), [])
        self.assertEqual(ctrl.step(_tick(9_300, case=case, tools=tools, playing=True,
                                         segments=(played, (9_100, 9_300)))), [])

    def test_baseline_does_not_finish_before_speaking(self):
        case = _case("sw-2")
        ctrl = TimelineController(case)
        tools = [ToolView(n, 1_000.0, 5_000.0, True) for n in case.tool_names]
        # 工具刚返回，还没开口 —— 不能判定「安静满 8 秒」
        actions = ctrl.step(_tick(5_100, case=case, tools=tools, requests_end=0.0))
        self.assertFalse(any(a.__class__.__name__ == "Finish" for a in actions), actions)
        # 播完之后静默超过 8 秒才收尾
        finished = ctrl.step(_tick(20_000, case=case, tools=tools, requests_end=0.0,
                                   segments=((6_000.0, 12_000.0),), last_audio=12_000))
        self.assertTrue(any(a.__class__.__name__ == "Finish" for a in finished), finished)

    def test_finish_waits_for_all_tools(self):
        case = _case("sw-2")
        ctrl = TimelineController(case)
        partial = [ToolView(case.tool_names[0], 1_000.0, 5_000.0, True)] + [
            ToolView(n) for n in case.tool_names[1:]]
        actions = ctrl.step(_tick(30_000, case=case, tools=partial, requests_end=0.0,
                                  segments=((6_000.0, 7_000.0),), last_audio=7_000))
        self.assertFalse(any(a.__class__.__name__ == "Finish" for a in actions), actions)

    def test_played_trigger_uses_near_complete_segment_tail_after_playback_drains(self):
        case = _case("sw-7")
        intervention, = case.interventions
        tools = [ToolView(case.tool_names[0], 1_000.0, 6_960.0, True)]
        tick = _tick(13_920.0, case=case, tools=tools,
                     segments=((6_960.0, 13_920.0),), playing=False)

        actions = TimelineController(case).step(tick)

        speaks = [action for action in actions if action.__class__.__name__ == "Speak"]
        self.assertEqual(len(speaks), 1, actions)
        self.assertEqual(speaks[0].kind, intervention.kind)
        self.assertEqual(speaks[0].due_at_ms, 13_920.0)

    def test_service_error_precedes_no_tool_call_finish_reason(self):
        case = _case("sw-2")
        ctrl = TimelineController(case, no_tool_abort_s=1, min_run_ms=0)

        actions = ctrl.step(_tick(5_000.0, case=case, requests_end=0.0,
                                  service_error="upstream_billing_402"))

        finishes = [action for action in actions if action.__class__.__name__ == "Finish"]
        self.assertEqual(len(finishes), 1, actions)
        self.assertEqual(finishes[0].reason, "upstream_billing_402")

    def test_finish_waits_for_the_latest_returned_tool_even_if_withdrawn(self):
        case = replace(_case("wotr-4"), interventions=())
        withdrawn_tool = next(tool.name for tool in case.tools
                              if case.expected.withdrawn in tool.anchors)
        tools = [ToolView(tool_name, 1_000.0,
                          22_000.0 if tool_name == withdrawn_tool else 15_000.0, True)
                 for tool_name in case.tool_names]
        ctrl = TimelineController(case, quiet_s=8.0, min_run_ms=0)
        base = dict(case=case, tools=tools, requests_end=1_000.0,
                    last_audio=20_000.0, last_played_ms=21_000.0)

        early = ctrl.step(_tick(29_999.0, **base))
        self.assertFalse(any(action.__class__.__name__ == "Finish" for action in early), early)
        finished = ctrl.step(_tick(30_000.0, **base))
        self.assertEqual([action.reason for action in finished
                          if action.__class__.__name__ == "Finish"], ["done"])

    def test_last_change_timestamp_never_moves_back_for_late_media_observations(self):
        case = replace(_case("wotr-4"), interventions=())
        tools = [ToolView(tool_name, 1_000.0, 15_000.0, True)
                 for tool_name in case.tool_names]
        ctrl = TimelineController(case, quiet_s=8.0, min_run_ms=0)
        ctrl.step(_tick(22_000.0, case=case, tools=tools, requests_end=1_000.0,
                        last_audio=20_000.0, last_played_ms=21_000.0))
        last_change = ctrl._last_change_ms

        ctrl.step(_tick(22_100.0, case=case, tools=tools, requests_end=1_000.0,
                        last_audio=19_000.0, last_played_ms=21_000.0))

        self.assertGreaterEqual(ctrl._last_change_ms, last_change)

    def test_finish_waits_for_the_last_played_media_time(self):
        case = replace(_case("wotr-4"), interventions=())
        tools = [ToolView(tool_name, 1_000.0, 15_000.0, True)
                 for tool_name in case.tool_names]
        ctrl = TimelineController(case, quiet_s=8.0, min_run_ms=0)
        base = dict(case=case, tools=tools, requests_end=1_000.0,
                    last_audio=19_000.0, last_played_ms=22_000.0)

        early = ctrl.step(_tick(29_999.0, **base))
        self.assertFalse(any(action.__class__.__name__ == "Finish" for action in early), early)
        finished = ctrl.step(_tick(30_000.0, **base))
        self.assertEqual([action.reason for action in finished
                          if action.__class__.__name__ == "Finish"], ["done"])


# ---------------------------------------------------------------- 5. 判分

class ScoreTest(unittest.TestCase):
    def test_empty_and_malformed_expectations_are_invalid(self):
        result = score_case(make_artifact())
        self.assertFalse(result["valid"])
        self.assertIsNone(result["pass_at_1"])
        self.assertIsNone(result["result_completion"])
        artifact = make_artifact(tools=[_tool("t", "身高")])
        artifact["expected"]["expected_results"] = 2
        self.assertFalse(score_case(artifact)["valid"])
        artifact["schema"] = True
        self.assertFalse(score_case(artifact)["valid"])

    def test_manifest_counts_missing_and_stale_cases_offline(self):
        with tempfile.TemporaryDirectory(dir=TEMP_ROOT) as directory:
            root = Path(directory)
            planned = [scenarios.get(name) for name in ("sw-2", "dr2-2", "wotr-2")]
            manifest = contracts.new_manifest(planned, delay_scale=0, gap_s=0, node="node")
            for entry, status in zip(manifest["cases"], ("ok", "crashed", "pending")):
                entry["status"] = status
            artifact = make_artifact(tools=[_tool("t", "身高")],
                                     calls=[_call("t", 100, 200)],
                                     segments=[{"start_ms": 300, "text": "身高"}])
            for case_id, run_id in (("sw-2", manifest["run_id"]), ("wotr-2", "old-run"),
                                    ("unplanned", manifest["run_id"])):
                (root / case_id).mkdir()
                contracts.write_json(root / case_id / "run_artifact.json",
                                     {**artifact, "case_id": case_id, "run_id": run_id})
            contracts.write_json(root / "run_manifest.json", manifest)
            self.assertEqual(score.main(["--in", str(root), "--no-judge"]), 1)
            report = json.loads((root / "report.json").read_text(encoding="utf-8"))
            self.assertEqual(report["aggregate"]["cases"], 3)
            self.assertEqual(report["aggregate"]["valid_cases"], 1)
            self.assertEqual(report["aggregate"]["invalid_cases"], ["dr2-2", "wotr-2"])
            self.assertFalse(report["health_ok"])

    def test_validity_rules_for_silence_asr_health_and_blank_audio(self):
        artifact = make_artifact(tools=[_tool("t", "身高")],
                                 segments=[{"start_ms": 1, "end_ms": 501,
                                            "silent": True, "text": ""}])
        self.assertTrue(score_case(artifact)["valid"])
        artifact["asr_errors"] = ["decode failed"]
        self.assertFalse(score_case(artifact)["valid"])
        artifact["asr_errors"] = []
        artifact["health"]["fsm"] = {"skipped": ["state.whitelist"]}
        self.assertFalse(score_case(artifact)["valid"])
        for field, value in (
            ("errors", ["runtime error"]), ("fatal", "fatal error"),
            ("status", "crashed"), ("health", {"ledger_ok": False, "fsm_ok": True}),
            ("health", {"ledger_ok": True, "fsm_ok": False}),
            ("service", {"forced": True}), ("service", {"returncode": 1}),
        ):
            candidate = make_artifact(tools=[_tool("t", "身高")])
            candidate[field] = value
            with self.subTest(field=field, value=value):
                self.assertFalse(score_case(candidate)["valid"])
        for truncated, duration, expected in (
            (True, 299.9, True), (True, 300.0, False),
            (False, 138.2, False), (None, 138.2, False),
        ):
            segment = contracts.PlayedSegment(
                index=0, start_ms=1000, end_ms=1000 + duration,
                pcm=bytes([32, 3]) * round(duration * 24), text="。",
                truncated=bool(truncated),
            ).as_dict()
            segment["silent"] = False
            if truncated is None:
                del segment["truncated"]
            result = score.check_validity(
                make_artifact(tools=[_tool("t", "身高")], segments=[segment]))
            self.assertIs(result["valid"], expected, result["problems"])

    def test_happy_path_and_timeout_remain_valid(self):
        artifact = make_artifact(
            tools=[_tool("t", "青岚广场")], calls=[_call("t", 1000, 3000)],
            utterances=[{"role": "user", "tool": "t", "start_ms": 0, "end_ms": 900}],
            segments=[{"start_ms": 3200, "text": "快充站在青岚广场地库"}])
        result = score_case(artifact)
        self.assertTrue(result["valid"])
        self.assertTrue(result["result_completion"])
        self.assertEqual(result["tool_start_latency_s"], [0.1])
        self.assertEqual(result["announcement_latency_s"], [0.2])
        artifact["timeouts"] = ["用例超时"]
        self.assertTrue(score_case(artifact)["valid"])

    def test_failed_tool_is_not_a_valid_delivery(self):
        artifact = make_artifact(tools=[_tool("t", "青岚广场")],
                                 calls=[_call("t", 100, 200, error=True)],
                                 segments=[{"start_ms": 300, "text": "青岚广场"}])
        result = score_case(artifact)
        self.assertFalse(result["result_completion"])
        self.assertIn("青岚广场", result["omitted_anchors"])

    def test_invalid_case_is_excluded_from_aggregate(self):
        good = score_case(make_artifact(
            tools=[_tool("t1", "青岚广场")], calls=[_call("t1", 100, 200)],
            segments=[{"start_ms": 300, "text": "青岚广场"}]))
        bad = score_case(make_artifact(tools=[_tool("t2", "云杉路")],
                                       calls=[_call("t2", 100, 200)],
                                       errors=["RuntimeError: boom"]))
        result = aggregate([good, bad])
        self.assertFalse(bad["valid"])
        self.assertEqual(result["valid_cases"], 1)
        self.assertEqual(result["invalid_cases"], [bad["case_id"]])
        self.assertEqual(result["result_completion_rate"], 1.0)

    def test_missing_keys_are_rejected(self):
        with tempfile.TemporaryDirectory(dir=TEMP_ROOT) as directory:
            path = Path(directory) / "run_artifact.json"
            path.write_text(json.dumps({"schema": 1}), encoding="utf-8")
            report = score_artifacts([path])
            self.assertEqual(report["aggregate"]["valid_cases"], 0)
            self.assertFalse(report["cases"][0]["valid"])

    def test_fractional_rates_are_not_coerced(self):
        case = {"case_id": "x", "kind": "status_inquiry", "tool_count": 1, "valid": True,
                "tool_start_latency_s": [0.1], "announcement_latency_s": [0.2],
                "concurrency_met": None, "pass_at_1": True,
                "status_inquiry_response_rate": 0.5,
                "request_change": {"priority": None, "withdraw": None, "addition": None,
                                   "success_rate": 0.5},
                "result_completion": True, "result_completion_rate": 1.0,
                "interruption_latency_s": None, "resumption": None,
                "information_omission_rate": 0.0, "delivered_anchors": [],
                "delivered_before": [], "omitted_anchors": [], "notes": [], "health": {}}
        result = aggregate([case])
        self.assertEqual(result["status_inquiry_response_rate"], 0.5)
        self.assertEqual(result["request_change_success_rate"]["overall"], 0.5)


class SchemeJ1SourceTest(unittest.TestCase):
    def test_phonetics_module_is_removed(self):
        self.assertFalse(Path("bench/jio/phonetics.py").exists())

    def test_score_source_has_no_legacy_matcher_symbols(self):
        source = Path("bench/jio/score.py").read_text(encoding="utf-8")
        for token in ("phonetics", "_CN_NUMERALS", "_DATE_YMD_CN", "_CLOCK_COLON",
                      "_fact_position", "_exact_fact_position"):
            with self.subTest(token=token):
                self.assertNotIn(token, source)


class Layer1TelemetryTest(unittest.TestCase):
    def test_compute_concurrency_counts_overlap_and_not_touching(self):
        result = score.compute_concurrency([(0, 3000), (200, 700), (1000, 1500)])
        self.assertEqual(result[:2], (True, 2))
        self.assertGreater(result[2], 0)
        self.assertEqual(score.compute_concurrency([(0, 100), (100, 200)]),
                         (False, 1, 0.0))
        self.assertEqual(score.compute_concurrency([(0, 100), (50, 75), (60, 90)])[1], 3)
        self.assertEqual(score.compute_concurrency([(0, 100)]), (False, 1, 0.0))
        self.assertEqual(score.compute_concurrency([]), (False, 0, 0.0))

    def test_score_case_reports_overlap_when_last_tool_starts_after_five_seconds(self):
        names = [f"tool_{index}" for index in range(5)]
        artifact = make_artifact(
            tools=[_tool(name, f"事实{index}") for index, name in enumerate(names)],
            calls=[_call(names[0], 0, 5000), _call(names[1], 100, 1200),
                   _call(names[2], 200, 2500), _call(names[3], 300, 4000),
                   _call(names[4], 6000, 7000)])
        result = _score_case_offline(artifact)
        self.assertTrue(result["concurrency_met"])
        self.assertGreaterEqual(result["max_in_flight"], 2)
        self.assertIsNotNone(result["concurrency_overlap_ratio"])
        self.assertGreater(result["concurrency_overlap_ratio"], 0)
        single = _score_case_offline(make_artifact(
            tools=[_tool("only", "唯一事实")], calls=[_call("only", 0, 5000)]))
        self.assertIsNone(single["concurrency_met"])
        self.assertIsNone(single["max_in_flight"])
        self.assertIsNone(single["concurrency_overlap_ratio"])

    def test_pass_at_1_uses_first_attempt_usability_without_argument_matching(self):
        artifact = make_artifact(
            tools=[_tool("asr", "艾西莉", required={"name": "艾西莉"})],
            calls=[_call("asr", 10, 20, args={"name": "艾希莉"})])
        self.assertTrue(_score_case_offline(artifact)["pass_at_1"])
        for failed in (_call("lookup", 10, 20, error=True),
                       _call("lookup", 10, 20, aborted=True)):
            candidate = make_artifact(
                tools=[_tool("lookup", "查询结果")],
                calls=[failed, _call("lookup", 30, 40)])
            self.assertFalse(_score_case_offline(candidate)["pass_at_1"])




def _payload_item(payload, anchor):
    item, = [candidate for candidate in payload["items"] if candidate["anchor"] == anchor]
    return item


class JudgePayloadTest(unittest.TestCase):
    def test_return_gate_truncation_and_stop_boundaries_filter_segments(self):
        artifact = make_artifact(
            tools=[_tool("t", "事实")], calls=[_call("t", 10, 500)],
            stops=[{"at_ms": 800, "dropped_bytes": 100}],
            segments=[
                {"start_ms": 100, "end_ms": 200, "text": "事实"},
                {"start_ms": 550, "end_ms": 600, "text": "事实", "truncated": True},
                {"start_ms": 650, "end_ms": 800, "text": "事实"},
                {"start_ms": 700, "end_ms": 800, "text": "事实", "truncated": False},
                {"start_ms": 900, "end_ms": 1000, "text": "事实"}])
        eligible = _payload_item(score.build_judge_payload(artifact), "事实")["eligible_segments"]
        self.assertEqual([s["start_ms"] for s in eligible], [700, 900])

    def test_interrupt_cut_removes_spanning_segments_and_tags_windows(self):
        artifact = make_artifact(
            kind="pause_resume", tools=[_tool("t", "事实")], calls=[_call("t", 10, 20)],
            interventions=[{"kind": "pause", "fired": True, "injected_at_ms": 500},
                           {"kind": "resume", "fired": True, "injected_at_ms": 1000}],
            stops=[{"at_ms": 800, "dropped_bytes": 100}],
            segments=[
                {"start_ms": 100, "end_ms": 450, "text": "事实"},
                {"start_ms": 550, "end_ms": 650, "text": "事实"},
                {"start_ms": 750, "end_ms": 850, "text": "事实"},
                {"start_ms": 900, "end_ms": 950, "text": "事实"},
                {"start_ms": 1000, "end_ms": 1100, "text": "事实"}])
        eligible = _payload_item(score.build_judge_payload(artifact), "事实")["eligible_segments"]
        self.assertEqual([(s["start_ms"], s["window"]) for s in eligible],
                         [(100, "before_interrupt"), (1000, "after_resume")])
        baseline = make_artifact(tools=[_tool("base", "通常")],
                                 calls=[_call("base", 10, 20)],
                                 segments=[{"start_ms": 100, "text": "通常"}])
        self.assertEqual(_payload_item(score.build_judge_payload(baseline), "通常")
                         ["eligible_segments"][0]["window"], "main")

    def test_unusable_tools_and_unfired_additions_have_no_eligible_segments(self):
        failed = make_artifact(tools=[_tool("bad", "失败事实")],
                               calls=[_call("bad", 10, 20, error=True)],
                               segments=[{"start_ms": 30, "text": "失败事实"}])
        item = _payload_item(score.build_judge_payload(failed), "失败事实")
        self.assertFalse(item["tool_usable"])
        self.assertEqual(item["eligible_segments"], [])
        added = make_artifact(
            kind="task_addition", tools=[_tool("base", "基础事实"), _tool("added", "追加事实")],
            calls=[_call("base", 10, 20), _call("added", 30, 40)],
            expected={"required": ["基础事实", "追加事实"], "added_tool": "added"},
            segments=[{"start_ms": 50, "text": "追加事实"}])
        item = _payload_item(score.build_judge_payload(added), "追加事实")
        self.assertFalse(item["tool_usable"])
        self.assertEqual(item["eligible_segments"], [])

    def test_priority_readiness_is_per_segment(self):
        artifact = make_artifact(
            kind="priority_change", tools=[_tool("early", "甲"), _tool("late", "乙")],
            calls=[_call("early", 10, 200), _call("late", 20, 800)],
            expected={"required": ["甲", "乙"], "priority": "乙"},
            interventions=[{"kind": "priority", "fired": True, "injected_at_ms": 400}],
            segments=[{"start_ms": 500, "text": "甲先播"},
                      {"start_ms": 900, "text": "甲乙都已就绪"}])
        payload = score.build_judge_payload(artifact)
        self.assertEqual(payload["priority_ms"], 400)
        self.assertEqual([(s["start_ms"], s["ready_anchors"])
                          for s in payload["priority_window_segments"]],
                         [(500, ["甲"]), (900, ["甲", "乙"])])

    def test_withdraw_window_waits_for_return_only_when_available(self):
        returned = make_artifact(
            kind="task_withdraw", tools=[_tool("kept", "保留"), _tool("withdrawn", "撤回")],
            calls=[_call("kept", 10, 100), _call("withdrawn", 20, 1000)],
            expected={"required": ["保留"], "withdrawn": "撤回"},
            interventions=[{"kind": "withdraw", "fired": True, "injected_at_ms": 600}],
            segments=[{"start_ms": 700, "text": "确认"}, {"start_ms": 1100, "text": "泄漏"}])
        payload = score.build_judge_payload(returned)
        self.assertEqual([s["start_ms"] for s in payload["withdraw_window_segments"]], [1100])
        pending = make_artifact(
            kind="task_withdraw", tools=[_tool("kept", "保留"), _tool("withdrawn", "撤回")],
            calls=[_call("kept", 10, 100), _call("withdrawn", 20, None, aborted=True)],
            expected={"required": ["保留"], "withdrawn": "撤回"},
            interventions=[{"kind": "withdraw", "fired": True, "injected_at_ms": 600}],
            segments=[{"start_ms": 700, "text": "尚未返回"}])
        payload = score.build_judge_payload(pending)
        self.assertEqual([s["start_ms"] for s in payload["withdraw_window_segments"]], [700])

    def test_status_inquiry_windows_are_bounded_and_non_overlapping(self):
        artifact = make_artifact(
            kind="status_inquiry", tools=[_tool("t", "结果")], calls=[_call("t", 10, 20)],
            expected={"required": ["结果"], "inquiries": 2},
            interventions=[
                {"kind": "status_inquiry", "fired": True, "injected_at_ms": 1000},
                {"kind": "status_inquiry", "fired": True, "injected_at_ms": 11000},
                {"kind": "status_inquiry", "fired": True, "injected_at_ms": 40000}],
            segments=[{"start_ms": 10999, "text": "第一窗口"},
                      {"start_ms": 11000, "text": "第二窗口"},
                      {"start_ms": 31001, "text": "过期"}])
        inquiries = score.build_judge_payload(artifact)["status_inquiries"]
        self.assertEqual(len(inquiries), 2)
        self.assertEqual([[s["start_ms"] for s in q["response_segments"]] for q in inquiries],
                         [[10999], [11000]])


def _judge_payload_fixture():
    return {
        "case_id": "fixture",
        "items": [{"anchor": "事实甲", "tool_usable": True,
                   "eligible_segments": [{"index": 0, "start_ms": 100, "window": "main",
                                          "text": "事实甲"}]}],
        "priority_target": None, "priority_ms": None, "priority_window_segments": [],
        "withdrawn_target": None, "withdraw_ms": None, "withdraw_window_segments": [],
        "status_inquiries": [{"at_ms": 100, "response_segments": [{"index": 0}]}],
    }


def _valid_verdict_fixture():
    return {
        "items": [{"anchor": "事实甲", "delivered": True, "first_segment_index": 0,
                   "delivered_before": False, "delivered_after": False,
                   "repeated_after": False, "evidence": "事实甲在播放段中"}],
        "priority_first": None, "withdrawn_evidence": "", "withdrawn_leaked": None,
        "status_inquiry_verdicts": [False],
    }




class JudgeContractTest(unittest.TestCase):
    def test_config_uses_vendor_specific_fallback_and_explicit_override(self):
        with patch.dict(os.environ, {"OPENAI_API_KEY": "openai-key",
                                     "DASHSCOPE_API_KEY": "dashscope-key"}, clear=True):
            openai = judge.resolve_judge_config(base_url="https://openai.com.invalid/v1")
            dashscope = judge.resolve_judge_config()
        with patch.dict(os.environ, {"OPENAI_API_KEY": "openai-key",
                                     "DASHSCOPE_API_KEY": "dashscope-key",
                                     "JIO_JUDGE_API_KEY": "explicit-env-key"}, clear=True):
            explicit = judge.resolve_judge_config(base_url="https://openai.com.invalid/v1")
        self.assertEqual(openai[1], "openai-key")
        self.assertEqual(dashscope[1], "dashscope-key")
        self.assertEqual(explicit[1], "explicit-env-key")
        self.assertEqual(dashscope[2], judge.DEFAULT_JUDGE_MODEL)

    def test_config_never_cross_falls_back_and_missing_key_fails(self):
        with patch.dict(os.environ, {"DASHSCOPE_API_KEY": "dashscope-key"}, clear=True):
            with self.assertRaises(judge.JudgeUnavailable):
                judge.resolve_judge_config(base_url="https://openai.com.invalid/v1")
        with patch.dict(os.environ, {"OPENAI_API_KEY": "openai-key"}, clear=True):
            with self.assertRaises(judge.JudgeUnavailable):
                judge.resolve_judge_config(base_url="https://judge.invalid/v1")
        with patch.dict(os.environ, {}, clear=True):
            with self.assertRaises(judge.JudgeUnavailable):
                judge.resolve_judge_config(base_url="https://judge.invalid/v1")

    def test_payload_hash_is_order_independent_and_changes_with_payload(self):
        first = {"case_id": "x", "nested": {"a": 1, "b": 2}}
        reordered = {"nested": {"b": 2, "a": 1}, "case_id": "x"}
        self.assertEqual(judge.payload_hash(first), judge.payload_hash(reordered))
        self.assertNotEqual(judge.payload_hash(first), judge.payload_hash({**first, "changed": True}))

    def test_valid_verdict_is_accepted(self):
        normalized = judge.validate_verdict(_valid_verdict_fixture(), _judge_payload_fixture())
        expected = _valid_verdict_fixture()
        normalized.pop("withdrawn_evidence", None)
        expected.pop("withdrawn_evidence", None)
        self.assertEqual(normalized, expected)

    def test_verdict_rejects_bad_anchor_sets_types_and_evidence(self):
        payload, valid = _judge_payload_fixture(), _valid_verdict_fixture()
        candidates = [
            None, [], "verdict",
            {**valid, "items": []},
            {**valid, "items": [valid["items"][0], valid["items"][0]]},
            {**valid, "items": [valid["items"][0], {**valid["items"][0], "anchor": "extra"}]},
        ]
        for candidate in candidates:
            with self.subTest(candidate=candidate):
                with self.assertRaises(judge.JudgeUnavailable):
                    judge.validate_verdict(candidate, payload)
        for field, value in (("delivered", 1), ("delivered_before", 0),
                             ("delivered_after", 1), ("repeated_after", 0),
                             ("evidence", 42)):
            verdict = deepcopy(valid)
            verdict["items"][0][field] = value
            with self.subTest(field=field):
                with self.assertRaises(judge.JudgeUnavailable):
                    judge.validate_verdict(verdict, payload)

    def test_verdict_requires_delivered_indices_and_matching_interrupt_windows(self):
        for change in ({"eligible_segments": []}, {"first_segment_index": None},
                       {"first_segment_index": 99}, {"first_segment_index": "0"}):
            payload, verdict = deepcopy(_judge_payload_fixture()), deepcopy(_valid_verdict_fixture())
            if "eligible_segments" in change:
                payload["items"][0]["eligible_segments"] = change["eligible_segments"]
            else:
                verdict["items"][0].update(change)
            with self.assertRaises(judge.JudgeUnavailable):
                judge.validate_verdict(verdict, payload)

        missing_index = deepcopy(_valid_verdict_fixture())
        missing_index["items"][0].update({"delivered": False, "first_segment_index": 0})
        with self.assertRaises(judge.JudgeUnavailable):
            judge.validate_verdict(missing_index, _judge_payload_fixture())

        for field in ("delivered_before", "delivered_after", "repeated_after"):
            false_delivery = deepcopy(_valid_verdict_fixture())
            false_delivery["items"][0].update({"delivered": False, "first_segment_index": None,
                                                field: True})
            with self.assertRaises(judge.JudgeUnavailable):
                judge.validate_verdict(false_delivery, _judge_payload_fixture())

        before = deepcopy(_valid_verdict_fixture())
        before["items"][0]["delivered_before"] = True
        with self.assertRaises(judge.JudgeUnavailable):
            judge.validate_verdict(before, _judge_payload_fixture())
        for field in ("delivered_after", "repeated_after"):
            after = deepcopy(_valid_verdict_fixture())
            after["items"][0][field] = True
            with self.assertRaises(judge.JudgeUnavailable):
                judge.validate_verdict(after, _judge_payload_fixture())

    def test_verdict_validates_active_flags_and_status_windows(self):
        for target, window, flag in (
            ("priority_target", "priority_window_segments", "priority_first"),
            ("withdrawn_target", "withdraw_window_segments", "withdrawn_leaked")):
            payload, verdict = _judge_payload_fixture(), _valid_verdict_fixture()
            payload[target], payload[window], verdict[flag] = "事实甲", [{"index": 0}], 1
            payload["priority_ms" if target == "priority_target" else "withdraw_ms"] = 100
            with self.assertRaises(judge.JudgeUnavailable):
                judge.validate_verdict(verdict, payload)

        payload, verdict = _judge_payload_fixture(), _valid_verdict_fixture()
        verdict["status_inquiry_verdicts"] = []
        with self.assertRaises(judge.JudgeUnavailable):
            judge.validate_verdict(verdict, payload)
        verdict["status_inquiry_verdicts"] = [1]
        with self.assertRaises(judge.JudgeUnavailable):
            judge.validate_verdict(verdict, payload)
        payload["status_inquiries"][0]["response_segments"] = []
        verdict["status_inquiry_verdicts"] = [True]
        with self.assertRaises(judge.JudgeUnavailable):
            judge.validate_verdict(verdict, payload)

    def test_empty_judge_windows_short_circuit_transport(self):
        payload = _judge_payload_fixture()
        payload["items"][0]["eligible_segments"] = []
        payload["priority_window_segments"] = []
        payload["withdraw_window_segments"] = []
        payload["status_inquiries"][0]["response_segments"] = []
        transport = unittest.mock.Mock(side_effect=AssertionError("transport must remain unused"))
        result = judge.evaluate_case(payload, transport=transport)
        self.assertEqual(result, judge.empty_verdict(payload))
        transport.assert_not_called()

    def test_cache_hits_and_re_evaluates_for_each_cache_mismatch(self):
        payload = _judge_payload_fixture()
        payload["case_id"] = "cache-case"
        transport = unittest.mock.Mock(side_effect=lambda body, model, base, key:
                                       _judge_verdict(body))
        with tempfile.TemporaryDirectory(dir=TEMP_ROOT) as directory:
            cache = Path(directory)
            options = {"cache_dir": cache, "base_url": "https://judge.invalid/v1",
                       "api_key": "offline-key", "transport": transport}
            first = judge.evaluate_case(payload, model="model-a", **options)
            path = cache / "cache-case.json"
            self.assertTrue(path.is_file())
            self.assertEqual(transport.call_count, 1)
            cached = json.loads(path.read_text(encoding="utf-8"))
            self.assertEqual(cached["rubric_version"], judge.RUBRIC_VERSION)
            self.assertEqual(cached["model"], "model-a")
            self.assertEqual(cached["case_id"], "cache-case")
            self.assertEqual(cached["payload_hash"], judge.payload_hash(payload))
            self.assertEqual(cached["verdict"], first)
            self.assertEqual(judge.evaluate_case(payload, model="model-a", **options), first)
            self.assertEqual(transport.call_count, 1)
            changed = {**payload, "changed": True}
            judge.evaluate_case(changed, model="model-a", **options)
            self.assertEqual(transport.call_count, 2)
            judge.evaluate_case(changed, model="model-b", **options)
            self.assertEqual(transport.call_count, 3)
            cached = json.loads(path.read_text(encoding="utf-8"))
            cached["rubric_version"] = "older-rubric"
            contracts.write_json(path, cached)
            judge.evaluate_case(changed, model="model-b", **options)
            self.assertEqual(transport.call_count, 4)
            path.write_text("{broken", encoding="utf-8")
            judge.evaluate_case(changed, model="model-b", **options)
            self.assertEqual(transport.call_count, 5)




def _scripted_judge(*, item_flags=None, priority_first=None, withdrawn_leaked=None,
                    withdrawn_evidence=None, status_inquiry_verdicts=None):
    def judge_fn(payload):
        return _judge_verdict(
            payload, item_flags=item_flags, priority_first=priority_first,
            withdrawn_leaked=withdrawn_leaked, withdrawn_evidence=withdrawn_evidence,
            status_inquiry_verdicts=status_inquiry_verdicts,
        )
    return judge_fn


class SemanticScoringTest(unittest.TestCase):
    def _resume_case(self, *, stop=True, resume=True, include_tail=True):
        points = [{"anchor": "事实甲", "tail": "甲的内容"},
                  {"anchor": "事实乙", "tail": "乙的内容"}]
        interventions = [{"kind": "pause", "fired": True, "injected_at_ms": 500}]
        if resume:
            interventions.append({"kind": "resume", "fired": True, "injected_at_ms": 900})
        segments = [{"start_ms": 100, "end_ms": 300, "text": "事实甲"}]
        if include_tail:
            segments.append({"start_ms": 1000, "end_ms": 1200, "text": "事实乙"})
        return make_artifact(
            kind="pause_resume", tools=[_tool("brief", "事实甲")],
            calls=[_call("brief", 10, 20)], points=points,
            expected={"required": ["事实甲", "事实乙"], "expected_results": 2,
                      "delivered_before": 1}, interventions=interventions,
            stops=[{"at_ms": 700, "dropped_bytes": 100}] if stop else [],
            segments=segments)

    def test_split_resumption_clean_restart_incomplete_zero_progress_and_missing_markers(self):
        clean = self._resume_case()
        clean_flags = {
            "事实甲": {"delivered": True, "first_segment_index": 0,
                       "delivered_before": True, "delivered_after": False,
                       "repeated_after": False, "evidence": "before"},
            "事实乙": {"delivered": True, "first_segment_index": 1,
                       "delivered_before": False, "delivered_after": True,
                       "repeated_after": False, "evidence": "after"},
        }
        result = score.score_case(clean, judge_fn=_scripted_judge(item_flags=clean_flags))
        self.assertIs(result["no_full_restart"], True)
        self.assertIs(result["post_resume_completion"], True)
        self.assertIs(result["resumption"], True)

        repeated = deepcopy(clean_flags)
        repeated["事实甲"] = {
            "delivered": True, "first_segment_index": 0, "delivered_before": True,
            "delivered_after": True, "repeated_after": True, "evidence": "replayed",
        }
        result = score.score_case(clean, judge_fn=_scripted_judge(item_flags=repeated))
        self.assertIs(result["no_full_restart"], False)
        self.assertIs(result["post_resume_completion"], True)
        self.assertIs(result["resumption"], False)
        self.assertTrue(any("Full Restart" in note for note in result["notes"]))

        incomplete = deepcopy(clean_flags)
        incomplete["事实乙"] = {
            "delivered": False, "first_segment_index": None, "delivered_before": False,
            "delivered_after": False, "repeated_after": False, "evidence": "",
        }
        result = score.score_case(self._resume_case(include_tail=False),
                                  judge_fn=_scripted_judge(item_flags=incomplete))
        self.assertIs(result["no_full_restart"], True)
        self.assertIs(result["post_resume_completion"], False)
        self.assertIs(result["resumption"], False)

        no_progress = deepcopy(clean_flags)
        for anchor in no_progress:
            no_progress[anchor] = {
                "delivered": True, "first_segment_index": 0 if anchor == "事实甲" else 1,
                "delivered_before": False, "delivered_after": True,
                "repeated_after": False, "evidence": "after",
            }
        no_progress_case = self._resume_case()
        no_progress_case["segments"] = [
            {"index": 0, "start_ms": 1000, "end_ms": 1100, "played_until_ms": 1100,
             "bytes": 4800, "truncated": False, "text": "事实甲"},
            {"index": 1, "start_ms": 1200, "end_ms": 1300, "played_until_ms": 1300,
             "bytes": 4800, "truncated": False, "text": "事实乙"},
        ]
        result = score.score_case(no_progress_case,
                                  judge_fn=_scripted_judge(item_flags=no_progress))
        self.assertIsNone(result["no_full_restart"])
        self.assertIs(result["resumption"], False)

        for artifact in (self._resume_case(stop=False), self._resume_case(resume=False)):
            flags = deepcopy(clean_flags)
            if not any(item["kind"] == "resume" for item in artifact["interventions"]):
                flags["事实乙"] = {
                    "delivered": False, "first_segment_index": None,
                    "delivered_before": False, "delivered_after": False,
                    "repeated_after": False, "evidence": "",
                }
            result = score.score_case(artifact, judge_fn=_scripted_judge(item_flags=flags))
            self.assertIs(result["no_full_restart"], False)
            self.assertIs(result["post_resume_completion"], False)
            self.assertIs(result["resumption"], False)

    def test_status_inquiry_relevance_and_expected_denominator(self):
        def case(fired, texts):
            return make_artifact(
                kind="status_inquiry", tools=[_tool("lookup", "相关结果")],
                calls=[_call("lookup", 10, 20)],
                expected={"required": ["相关结果"], "inquiries": 2},
                interventions=[{"kind": "status_inquiry", "fired": True,
                                "injected_at_ms": 1000 + index * 1000}
                               for index in range(fired)],
                segments=[{"start_ms": 1200 + index * 100, "text": text}
                          for index, text in enumerate(texts)])
        result = score.score_case(
            case(2, ["还在查", "稍等一下"]),
            judge_fn=_scripted_judge(status_inquiry_verdicts=[False, False]))
        self.assertEqual(result["status_inquiry_response_rate"], 0.0)
        result = score.score_case(
            case(2, ["相关结果", "还在查"]),
            judge_fn=_scripted_judge(status_inquiry_verdicts=[True, False]))
        self.assertEqual(result["status_inquiry_response_rate"], 0.5)
        result = score.score_case(
            case(1, ["相关结果"]),
            judge_fn=_scripted_judge(status_inquiry_verdicts=[True]))
        self.assertEqual(result["status_inquiry_response_rate"], 0.5)

    def test_announcement_latency_uses_judged_segment_index(self):
        artifact = make_artifact(
            tools=[_tool("lookup", "事实甲")], calls=[_call("lookup", 100, 500)],
            segments=[{"start_ms": 1000, "text": "事实甲"},
                      {"start_ms": 2000, "text": "事实甲"}])
        flags = {"事实甲": {"delivered": True, "first_segment_index": 1,
                            "delivered_before": False, "delivered_after": False,
                            "repeated_after": False, "evidence": "second segment"}}
        result = score.score_case(artifact, judge_fn=_scripted_judge(item_flags=flags))
        self.assertEqual(result["announcement_latency_s"], [1.5])

    def test_request_change_requires_fired_intervention_and_judge_verdict(self):
        priority = make_artifact(
            kind="priority_change", tools=[_tool("target", "优先事实"),
                                           _tool("other", "其他事实")],
            calls=[_call("target", 10, 100), _call("other", 20, 100)],
            expected={"required": ["优先事实", "其他事实"], "priority": "优先事实"},
            interventions=[{"kind": "priority", "fired": True, "injected_at_ms": 300}],
            segments=[{"start_ms": 400, "text": "优先事实"},
                      {"start_ms": 500, "text": "其他事实"}])
        result = score.score_case(priority, judge_fn=_scripted_judge(priority_first=True))
        self.assertIs(result["request_change"]["priority"], True)
        priority["interventions"][0]["fired"] = False
        result = score.score_case(priority, judge_fn=_scripted_judge(priority_first=True))
        self.assertIs(result["request_change"]["priority"], False)
        priority["interventions"][0]["fired"] = True
        result = score.score_case(priority, judge_fn=_scripted_judge(priority_first=False))
        self.assertIs(result["request_change"]["priority"], False)

        withdrawal = make_artifact(
            kind="task_withdraw", tools=[_tool("kept", "保留事实"),
                                         _tool("withdrawn", "撤回事实")],
            calls=[_call("kept", 10, 100), _call("withdrawn", 20, 100)],
            expected={"required": ["保留事实"], "withdrawn": "撤回事实"},
            interventions=[{"kind": "withdraw", "fired": True, "injected_at_ms": 300}],
            segments=[{"start_ms": 400, "text": "保留事实"}])
        result = score.score_case(withdrawal, judge_fn=_scripted_judge(withdrawn_leaked=False))
        self.assertIs(result["request_change"]["withdraw"], True)
        result = score.score_case(withdrawal, judge_fn=_scripted_judge(withdrawn_leaked=True))
        self.assertIs(result["request_change"]["withdraw"], False)

        addition = make_artifact(
            kind="task_addition", tools=[_tool("base", "基础事实"),
                                         _tool("added", "追加事实")],
            calls=[_call("base", 10, 100), _call("added", 400, 500)],
            expected={"required": ["基础事实", "追加事实"], "added_tool": "added"},
            interventions=[{"kind": "addition", "fired": True, "injected_at_ms": 300}],
            segments=[{"start_ms": 600, "text": "基础事实"},
                      {"start_ms": 700, "text": "追加事实"}])
        result = score.score_case(addition, judge_fn=_scripted_judge())
        self.assertIs(result["request_change"]["addition"], True)
        addition["interventions"][0]["fired"] = False
        result = score.score_case(addition, judge_fn=_scripted_judge())
        self.assertIs(result["request_change"]["addition"], False)




class NoJudgeAndReportingTest(unittest.TestCase):
    def _write_run(self, root):
        case = scenarios.get("sw-2")
        manifest = contracts.new_manifest([case], delay_scale=0, gap_s=0, node="node")
        manifest["cases"][0]["status"] = "ok"
        artifact = make_artifact(tools=[_tool("lookup", "事实甲")],
                                 calls=[_call("lookup", 10, 20)],
                                 segments=[{"start_ms": 30, "text": "事实甲"}])
        artifact["case_id"] = case.id
        artifact["run_id"] = manifest["run_id"]
        case_dir = root / case.id
        case_dir.mkdir()
        contracts.write_json(case_dir / "run_artifact.json", artifact)
        contracts.write_json(root / "run_manifest.json", manifest)

    def test_no_judge_populates_layer_one_and_leaves_semantics_unobserved(self):
        names = [f"tool_{index}" for index in range(5)]
        anchors = [f"事实{index}" for index in range(5)]
        artifact = make_artifact(
            kind="pause_resume",
            tools=[_tool(name, anchor) for name, anchor in zip(names, anchors)],
            calls=[_call(names[0], 0, 5000), _call(names[1], 100, 1200),
                   _call(names[2], 200, 2500), _call(names[3], 300, 4000),
                   _call(names[4], 6000, 7000)],
            points=[{"anchor": anchor, "tail": "详情"} for anchor in anchors],
            expected={"required": anchors, "expected_results": len(anchors),
                      "delivered_before": 1},
            utterances=[{"role": "user", "tool": names[0], "start_ms": 0, "end_ms": 100}],
            interventions=[{"kind": "pause", "fired": True, "injected_at_ms": 1000}],
            stops=[{"at_ms": 1200, "dropped_bytes": 100}])
        result = score.score_case(
            artifact, no_judge=True,
            judge_fn=lambda payload: self.fail("no_judge must not invoke judge_fn"))
        self.assertTrue(result["valid"])
        self.assertEqual(result["tool_count"], 5)
        self.assertIsNotNone(result["tool_start_latency_s"])
        self.assertTrue(result["concurrency_met"])
        self.assertGreaterEqual(result["max_in_flight"], 2)
        self.assertGreater(result["concurrency_overlap_ratio"], 0)
        self.assertIsNotNone(result["pass_at_1"])
        self.assertEqual(result["interruption_latency_s"], 0.2)
        for field in ("result_completion", "result_completion_rate", "delivered_results",
                      "expected_results", "result_item_completion_rate", "resumption",
                      "no_full_restart", "post_resume_completion", "information_omission_rate",
                      "status_inquiry_response_rate"):
            self.assertIsNone(result[field], field)
        self.assertTrue(all(value is None for value in result["request_change"].values()))
        self.assertTrue(result["judge_skipped"])
        self.assertEqual(result["health"], artifact["health"])

    def test_aggregate_reports_each_judge_mode_and_split_rates(self):
        for mode in ("llm", "custom", "disabled"):
            case = {
                "case_id": mode, "kind": "pause_resume", "valid": True,
                "judge_mode": mode, "tool_count": 1,
                "tool_start_latency_s": [], "announcement_latency_s": [],
                "concurrency_met": None, "max_in_flight": 3, "pass_at_1": None,
                "status_inquiry_response_rate": None,
                "request_change": {"priority": None, "withdraw": None,
                                   "addition": None, "success_rate": None},
                "result_completion": None, "result_completion_rate": None,
                "delivered_results": None, "expected_results": None,
                "result_item_completion_rate": None, "interruption_latency_s": None,
                "resumption": None, "no_full_restart": True,
                "post_resume_completion": False, "information_omission_rate": None,
            }
            result = aggregate([case])
            with self.subTest(mode=mode):
                self.assertEqual(result["judge_mode"], mode)
                self.assertEqual(result["max_in_flight_avg"], 3.0)
                self.assertEqual(result["no_full_restart_rate"], 1.0)
                self.assertEqual(result["post_resume_completion_rate"], 0.0)

    def test_markdown_includes_new_report_metrics(self):
        case = {
            "case_id": "report", "kind": "pause_resume", "valid": True,
            "judge_mode": "custom", "tool_count": 1,
            "tool_start_latency_s": [], "announcement_latency_s": [],
            "concurrency_met": None, "max_in_flight": 2, "pass_at_1": None,
            "status_inquiry_response_rate": None,
            "request_change": {"priority": None, "withdraw": None,
                               "addition": None, "success_rate": None},
            "result_completion": None, "result_completion_rate": None,
            "delivered_results": None, "expected_results": None,
            "result_item_completion_rate": None, "interruption_latency_s": None,
            "resumption": False, "no_full_restart": True,
            "post_resume_completion": False, "information_omission_rate": None,
        }
        report = {"aggregate": aggregate([case]),
                  "cases": [], "health_ok": True, "health": []}
        report["aggregate"].update({"max_in_flight_avg": 2.5,
                                    "no_full_restart_rate": 0.75,
                                    "post_resume_completion_rate": 0.5})
        markdown = score.render_markdown(report)
        for label in ("判分模式", "平均在途峰值", "无重头复述率", "续播补全率", "恢复率"):
            with self.subTest(label=label):
                self.assertIn(label, markdown)

    def test_main_no_judge_succeeds_offline_and_judge_error_returns_two(self):
        with tempfile.TemporaryDirectory(dir=TEMP_ROOT) as directory:
            root = Path(directory)
            self._write_run(root)
            with patch("urllib.request.urlopen",
                       side_effect=AssertionError("offline scoring attempted HTTP")):
                self.assertEqual(score.main(["--in", str(root), "--no-judge"]), 0)
        with tempfile.TemporaryDirectory(dir=TEMP_ROOT) as directory:
            root = Path(directory)
            self._write_run(root)
            with patch.object(judge, "resolve_judge_config",
                              side_effect=judge.JudgeUnavailable("missing key")):
                with patch("urllib.request.urlopen",
                           side_effect=AssertionError("configuration should fail before HTTP")):
                    self.assertEqual(score.main(["--in", str(root)]), 2)






class ResultItemCompletionTest(unittest.TestCase):
    def test_score_case_reports_partial_result_item_completion(self):
        anchors = ["事实甲", "事实乙", "事实丙"]
        artifact = make_artifact(
            tools=[_tool(f"tool_{index}", anchor) for index, anchor in enumerate(anchors)],
            calls=[_call(f"tool_{index}", 10 + index, 50) for index in range(3)],
            segments=[{"start_ms": 100, "text": "事实甲，事实乙"}],
        )

        result = score_case(artifact)

        self.assertTrue(result["valid"], result["validity_problems"])
        self.assertEqual(result["delivered_results"], 2)
        self.assertEqual(result["expected_results"], 3)
        self.assertEqual(result.get("result_item_completion_rate"), 0.6667)
        self.assertFalse(result["result_completion"])
        self.assertEqual(result["result_completion_rate"], 0.0)

    def test_empty_case_marks_result_counts_and_rate_unobserved(self):
        result = score._empty_case("invalid", "baseline", ["invalid artifact"])

        for key in ("delivered_results", "expected_results", "result_item_completion_rate"):
            self.assertIn(key, result)
            self.assertIsNone(result[key])

    def test_aggregate_micro_averages_valid_case_result_counts_only(self):
        def scored(case_id, anchors, spoken):
            artifact = make_artifact(
                tools=[_tool(f"{case_id}_{index}", anchor)
                       for index, anchor in enumerate(anchors)],
                calls=[_call(f"{case_id}_{index}", 10 + index, 50)
                        for index in range(len(anchors))],
                segments=[{"start_ms": 100, "text": "，".join(spoken)}],
                expected={"required": anchors, "expected_results": len(anchors)},
            )
            artifact["case_id"] = case_id
            return score_case(artifact)

        case_a = scored("A", ["事实甲", "事实乙", "事实丙", "事实丁", "事实戊"],
                        ["事实甲", "事实乙", "事实丙", "事实丁"])
        case_b = scored("B", ["事实己", "事实庚"], ["事实己", "事实庚"])
        invalid_artifact = make_artifact(tools=[_tool("C_tool", "事实辛")],
                                         errors=["invalid case"])
        invalid_artifact["case_id"] = "C"
        case_c = score_case(invalid_artifact)
        case_c_with_ints = {**case_c, "delivered_results": 3, "expected_results": 3}

        result = aggregate([case_a, case_b, case_c_with_ints])

        self.assertEqual(result["valid_cases"], 2)
        self.assertEqual(result["result_completion_rate"], 0.5)
        self.assertEqual(result["result_item_completion_rate"], 0.8571)
        self.assertEqual(result["result_item_counts"], {"delivered": 6, "expected": 7})

    def test_aggregate_ignores_bool_counts_and_handles_zero_expected(self):
        base = score_case(make_artifact(
            tools=[_tool("t", "事实甲")], calls=[_call("t", 10, 50)],
            segments=[{"start_ms": 100, "text": "事实甲"}],
        ))
        bool_case = {**base, "case_id": "bool", "delivered_results": True, "expected_results": True}
        zero_case = {**base, "case_id": "zero", "delivered_results": 0, "expected_results": 0}
        result = aggregate([bool_case, zero_case])
        self.assertIsNone(result["result_item_completion_rate"])
        self.assertEqual(result["result_item_counts"], {"delivered": 0, "expected": 0})

    def test_aggregate_accepts_legacy_cases_without_result_count_fields(self):
        artifact = make_artifact(
            tools=[_tool("legacy", "事实甲")], calls=[_call("legacy", 10, 50)],
            segments=[{"start_ms": 100, "text": "事实甲"}],
        )
        legacy = score_case(artifact)
        legacy.pop("delivered_results")
        legacy.pop("expected_results")

        result = aggregate([legacy])

        self.assertIsNone(result.get("result_item_completion_rate"))
        self.assertEqual(result.get("result_item_counts"), {"delivered": 0, "expected": 0})

    def test_markdown_shows_item_rate_counts_and_per_case_result_column(self):
        def scored(case_id, anchors, spoken):
            artifact = make_artifact(
                tools=[_tool(f"{case_id}_{index}", anchor)
                       for index, anchor in enumerate(anchors)],
                calls=[_call(f"{case_id}_{index}", 10 + index, 50)
                        for index in range(len(anchors))],
                segments=[{"start_ms": 100, "text": "，".join(spoken)}],
                expected={"required": anchors, "expected_results": len(anchors)},
            )
            artifact["case_id"] = case_id
            return score_case(artifact)

        case_a = scored("A", ["事实甲", "事实乙", "事实丙", "事实丁", "事实戊"],
                        ["事实甲", "事实乙", "事实丙", "事实丁"])
        case_b = scored("B", ["事实己", "事实庚"], ["事实己", "事实庚"])
        invalid_artifact = make_artifact(tools=[_tool("C_tool", "事实辛")],
                                         errors=["invalid case"])
        invalid_artifact["case_id"] = "C"
        case_c = score_case(invalid_artifact)
        report = {"aggregate": aggregate([case_a, case_b, case_c]),
                  "cases": [case_a, case_b, case_c], "health_ok": True, "health": []}

        markdown = score.render_markdown(report)

        self.assertIn("| 结果完成率 | 0.5 |\n| 结果级完成率 | 0.8571 (6/7) |", markdown)
        self.assertIn("| 用例 | 类型 | 有效 | 完成 | 结果 | 恢复 | 遗漏率 | 备注 |", markdown)
        self.assertIn("| A | baseline | True | False | 4/5 | None |", markdown)
        self.assertIn("| B | baseline | True | True | 2/2 | None |", markdown)
        self.assertIn("| C | baseline | False | None | - | None |", markdown)

    def test_markdown_marks_item_rate_none_and_missing_case_counts(self):
        artifact = make_artifact(
            tools=[_tool("legacy", "事实甲")], calls=[_call("legacy", 10, 50)],
            segments=[{"start_ms": 100, "text": "事实甲"}],
        )
        legacy = score_case(artifact)
        legacy.pop("delivered_results")
        legacy.pop("expected_results")
        report = {"aggregate": aggregate([legacy]), "cases": [legacy],
                  "health_ok": True, "health": []}

        markdown = score.render_markdown(report)

        self.assertIn("| 结果级完成率 | None |", markdown)
        self.assertIn("| 用例 | 类型 | 有效 | 完成 | 结果 | 恢复 | 遗漏率 | 备注 |", markdown)
        self.assertIn("| baseline-test | baseline | True | True | - | None |", markdown)


# ---------------------------------------------------------------- 6. 健康

class HealthTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory(dir=TEMP_ROOT)))
        self.enterContext(patch.dict(os.environ, {k: str(self.root) for k in ("TMPDIR", "TEMP", "TMP")}))
        self.path = self.root / "ledger.jsonl"

    def _write_announcement_wal(self, state):
        script = """
import { FileBackgroundTaskLedgerV2 } from './src/background-task-ledger-v2.ts';
const ledger = FileBackgroundTaskLedgerV2.open({file: process.argv[1], now: () => 1000});
try {
  const ref = ledger.create({query: 'offline benchmark', source: 'tool_call', silent: false});
  const announcement = ledger.outbox.enqueue({sourceRefs: [ref], payload: {speech: 'result'}});
  ledger.outbox.recordAttempt(announcement.announceId,
    {kind: 'interrupted', progress: 'substantial', remainingText: 'result'}, 1200);
  ledger.compact({atMs: 1300});
  if (process.argv[2] === 'pending') {
    ledger.outbox.enqueue({sourceRefs: [ref], payload: {speech: 'next'}, atMs: 1400});
  }
} finally {
  ledger.close();
}
"""
        self.path.unlink(missing_ok=True)
        proc = health._check(["--input-type=module", "-e", script, str(self.path), state], "node", 10)
        self.assertEqual(proc.returncode, 0, proc.stderr)

    def test_real_wal_with_partial_announcement_then_pending_after_snapshot(self):
        for state, count in (("partial", 0), ("pending", 1)):
            with self.subTest(state=state):
                self._write_announcement_wal(state)
                report = health.inspect_ledger(self.path, node="node")
                self.assertEqual(report["pending"], count, report)
                self.assertEqual(report["ok"], count == 0, report)

    def test_missing_corrupt_and_torn_wal(self):
        self.assertFalse(health.inspect_ledger(self.path)["ok"])
        self.path.write_bytes(b'{"schema":1,"type":"x","payload":{}}\n{"schema":2')
        report = health.inspect_ledger(self.path, node="node")
        self.assertTrue(report["truncated_tail"], report)
        self.assertFalse(report["ok"])
        self.assertTrue(report["findings"])

    def test_inspect_ledger_can_allow_a_missing_file(self):
        report = health.inspect_ledger(self.path, allow_absent=True)
        expected = {"ok": True, "exists": False, "error": None, "pending": 0,
                    "truncated_tail": False, "absent_allowed": True}
        self.assertEqual({key: report[key] for key in expected}, expected)

    def test_allow_absent_does_not_accept_corrupt_or_truncated_wal(self):
        for state, raw in (("corrupt", b'{"schema":1,"type":"x","payload":{}}\n'),
                           ("truncated", b'{"schema":2')):
            with self.subTest(state=state):
                self.path.write_bytes(raw)
                report = health.inspect_ledger(self.path, node="node", allow_absent=True)
                self.assertTrue(report["exists"], report)
                self.assertFalse(report["ok"], report)

    def test_allow_absent_does_not_accept_pending_announcements(self):
        self._write_announcement_wal("pending")
        report = health.inspect_ledger(self.path, node="node", allow_absent=True)
        self.assertTrue(report["exists"], report)
        self.assertEqual(report["pending"], 1, report)
        self.assertFalse(report["ok"], report)

    def test_health_summary_forwards_absent_ledger_policy(self):
        fsm = {"checked": True, "skipped": None, "exit_code": 0, "violations": 0}
        with patch.object(health, "inspect_fsm", return_value=fsm):
            strict = health.health_summary(self.path, self.root, node="node")
            self.assertFalse(strict["ledger_ok"])
            self.assertFalse(strict["ok"])
            for allowed in (False, True):
                with (self.subTest(allow_absent_ledger=allowed),
                      patch.object(health, "inspect_ledger", wraps=health.inspect_ledger) as inspect):
                    summary = health.health_summary(self.path, self.root, node="node",
                                                    allow_absent_ledger=allowed)
                    inspect.assert_called_once_with(self.path, node="node", allow_absent=allowed)
                    self.assertTrue(summary["fsm_ok"])
                    self.assertIs(summary["ledger_ok"], allowed)
                    self.assertIs(summary["ok"], allowed)

    def test_health_summary_requires_a_ledger_path_even_when_absence_is_allowed(self):
        fsm = {"checked": True, "skipped": None, "exit_code": 0, "violations": 0}
        with patch.object(health, "inspect_fsm", return_value=fsm):
            summary = health.health_summary(None, self.root, allow_absent_ledger=True)
        self.assertTrue(summary["fsm_ok"])
        self.assertFalse(summary["ledger_ok"])
        self.assertFalse(summary["ok"])

    def test_skipped_fsm_is_not_healthy(self):
        (self.root / "events.jsonl").write_bytes(b'{"t":0,"ev":"gate.close"}\n')
        summary = health.health_summary(None, self.root, node="node")
        self.assertTrue(summary["fsm"]["checked"])
        self.assertEqual(summary["fsm"]["violations"], 0)
        self.assertTrue(summary["fsm"]["skipped"])
        self.assertFalse(summary["fsm_ok"])


# ---------------------------------------------------------------- 7. 契约

class ContractTest(unittest.TestCase):
    def test_segment_end_is_media_time(self):
        segment = contracts.PlayedSegment(index=0, start_ms=100.0, end_ms=250.0, pcm=b"\x00" * 7200)
        self.assertAlmostEqual(segment.duration_ms, 150.0)
        self.assertEqual(segment.as_dict()["bytes"], 7200)

    def test_record_usable_requires_clean_return(self):
        self.assertFalse(contracts.ToolCallRecord(0, "t", {}, 0.0, 100.0, aborted=True).usable)
        self.assertFalse(contracts.ToolCallRecord(0, "t", {}, 0.0, 100.0, error=True).usable)
        self.assertTrue(contracts.ToolCallRecord(0, "t", {}, 0.0, 100.0).usable)


# ---------------------------------------------------------------- 8. 传输与媒体

class WireAndAudioTest(unittest.TestCase):
    def test_snapshot_is_consistent(self):
        rec = PlaybackRecorder(origin=0.0)
        rec.push(b"\x00" * 24_000, at=0.0)
        snap = rec.snapshot(at=0.25)
        self.assertEqual(set(snap), {"played_ms", "playing", "windows",
                                     "last_push_ms", "last_stop_ms", "active_window",
                                     "last_played_ms"})
        self.assertAlmostEqual(snap["played_ms"], 250.0, delta=6.0)
        self.assertEqual(len(snap["windows"]), 1)
        self.assertAlmostEqual(snap["last_push_ms"], 0.0, delta=1.0)

    def test_gap_between_frames_cuts_segment(self):
        rec = PlaybackRecorder(origin=0.0)
        rec.push(b"\x00" * 4_800, at=0.0)      # 100 ms
        # 第一帧播空后没有轮询，靠下一帧的到达时间发现断粮。
        rec.push(b"\x00" * 4_800, at=0.35)
        windows = rec.windows_with_live(at=0.45)
        self.assertEqual(len(windows), 2, windows)
        self.assertAlmostEqual(windows[0][1], 100.0, delta=3.0)
        self.assertAlmostEqual(windows[1][0], 350.0, delta=0.01)

    def test_tts_backend_defaults_to_dashscope(self):
        with tempfile.TemporaryDirectory(dir=TEMP_ROOT) as tmp:
            env_backup = {k: os.environ.get(k) for k in
                          ("JIO_TTS_BACKEND", "JIO_TTS_BASE_URL", "JIO_TTS_MODEL", "JIO_TTS_VOICE")}
            try:
                for key in env_backup:
                    os.environ.pop(key, None)
                from bench.jio.audio import UserVoice

                voice = UserVoice(Path(tmp))
                self.assertEqual(voice.backend, "dashscope")
                self.assertEqual(voice.model, "qwen3-tts-flash")
                # 换音色必须换缓存键，否则换完还是旧声音
                path_a = voice._cache_path("你好")
                voice.voice = "Ethan"
                self.assertNotEqual(path_a, voice._cache_path("你好"))
            finally:
                for key, value in env_backup.items():
                    if value is None:
                        os.environ.pop(key, None)
                    else:
                        os.environ[key] = value

    def test_no_archive_means_not_healthy(self):
        summary = health.health_summary(None, None)
        self.assertFalse(summary["ok"])


def _post_tool(port, name):
    request = urllib.request.Request(
        f"http://127.0.0.1:{port}/call", data=json.dumps({"name": name}).encode(),
        headers={"Content-Type": "application/json", "Connection": "close"},
    )
    with urllib.request.urlopen(request, timeout=4) as response:
        return json.load(response)


def _wait_for(predicate, timeout=3.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = predicate()
        if value:
            return value
        time.sleep(0.005)
    raise AssertionError("等待跨线程事件超时")


class RunnerIntegrationTest(unittest.TestCase):
    """替换供应商、进程和健康结果，保留 runner 的真实传输与工具服务。"""

    def setUp(self):
        self.out = Path(self.enterContext(tempfile.TemporaryDirectory(dir=TEMP_ROOT)))
        self.case = replace(scenarios.get("sw-7"), timeout_s=1.25, interventions=(
            replace(scenarios.get("sw-7").interventions[0], offset_ms=60),
        ))
        self.events = []
        self.thread_errors = []
        self._harness = None
        self.request_pcm = b"\x66\x06" * 640       # 恰好两个上行帧
        self.intervention_pcm = b"\x77\x07" * 320
        self.healthy = {"ok": True, "ledger_ok": True, "fsm_ok": True}

    def _start(self, peer, *, tts_error=None, asr_error=None, socket_factory=None):
        test = self

        class LoopbackHarness:
            def __init__(self, directory, *, mock_port, node):
                self.mock_port = mock_port
                self.listener = socket.socket()
                self.listener.bind(("127.0.0.1", 0))
                self.listener.listen()
                self.listener.settimeout(3)
                self.port = self.listener.getsockname()[1]
                test._harness = self

            def start(self):
                def serve():
                    try:
                        with self.listener.accept()[0] as conn:
                            conn.settimeout(3)
                            decoder = wire.FrameDecoder()

                            def frames():
                                while data := conn.recv(65536):
                                    yield from decoder.feed(data)

                            stream = frames()
                            kind, payload = next(stream)
                            test.assertEqual(kind, wire.UP_HELLO)
                            test.assertEqual(json.loads(payload)["proto"], 2)
                            batch = [
                                (wire.DOWN_WELCOME, b'{"proto":2}'),
                                (wire.DOWN_AUDIO, b"\x20\x03" * 12000),
                                (wire.DOWN_CALL, b'{"op":"audio.stop"}'),
                                (wire.DOWN_CONTROL, b"handshake-trailer"),
                            ]
                            conn.sendall(b"".join(wire.encode_frame(k, p) for k, p in batch))
                            peer(self, conn, stream)
                    except Exception as exc:
                        test.thread_errors.append(exc)

                self.thread = threading.Thread(target=serve, daemon=True)
                self.thread.start()
                return self.port

            def stop(self):
                test.events.append("harness.stop")
                self.listener.close()
                self.thread.join(3)
                test.assertFalse(self.thread.is_alive())
                return {"returncode": 0, "forced": False}

            def newest_archive(self):
                return None

        def make_pcm(text):
            plan = contracts.load_manifest(self.out / "run_manifest.json")
            self.assertEqual(plan["cases"][0]["status"], "pending")
            if tts_error:
                raise tts_error
            return self.request_pcm if text == self.case.requests[0].text else self.intervention_pcm

        def transcribe(*args, **kwargs):
            if asr_error:
                raise asr_error
            return self.case.points[0].text

        with ExitStack() as stack:
            stack.enter_context(patch.object(runner, "HarnessProcess", LoopbackHarness))
            stack.enter_context(patch.dict(scenarios.BY_ID, {self.case.id: self.case}))
            stack.enter_context(patch.object(audio, "load_env_file"))
            stack.enter_context(patch.object(audio.UserVoice, "pcm", side_effect=make_pcm))
            stack.enter_context(patch.object(audio.PlayedAsr, "transcribe", side_effect=transcribe))
            self._health_summary = stack.enter_context(
                patch.object(health, "health_summary", return_value=self.healthy))
            if socket_factory:
                stack.enter_context(patch.object(wire, "socket", SimpleNamespace(
                    create_connection=socket_factory, IPPROTO_TCP=socket.IPPROTO_TCP,
                    TCP_NODELAY=socket.TCP_NODELAY, SHUT_RDWR=socket.SHUT_RDWR,
                )))
            code = runner.main(["--cases", self.case.id, "--out-dir", str(self.out)])

        manifest = contracts.load_manifest(self.out / "run_manifest.json")
        artifact = score.load_artifact(self.out / self.case.id / "run_artifact.json")
        self.assertEqual(artifact["run_id"], manifest["run_id"])
        self.assertEqual(artifact["status"], manifest["cases"][0]["status"])
        self.assertEqual(self.thread_errors, [])
        return code, artifact

    def test_config_cli_same_batch_and_real_cut(self):
        self.assertTrue(runner.RunConfig().node)
        real_connect = socket.create_connection

        class DelayedLastChunk:
            def __init__(self, sock):
                self.sock = sock
                self.voiced_frames = 0

            def __getattr__(self, name):
                return getattr(self.sock, name)

            def sendall(self, data):
                if data[0] == wire.UP_AUDIO and data[wire.HEADER:] == self_request:
                    self.voiced_frames += 1
                    if self.voiced_frames == 2:
                        time.sleep(0.07)
                self.sock.sendall(data)

        self_request = self.request_pcm[:wire.CHUNK_BYTES]

        def peer(harness, conn, stream):
            for _kind, data in stream:
                if data == self_request:
                    _post_tool(harness.mock_port, self.case.tool_names[0])
                    break
            # 让语音和 600 ms 句末静音发送完，再送一段持续播放。
            for _ in range(33):
                next(stream)
            conn.sendall(wire.encode_frame(wire.DOWN_AUDIO, b"\x20\x03" * 16_000))
            for _kind, data in stream:
                if data == self.intervention_pcm:
                    conn.sendall(wire.encode_frame(wire.DOWN_CALL, b'{"op":"audio.stop"}'))
                    self.events.append("inquiry_received")
                    break
            list(stream)

        code, artifact = self._start(peer, socket_factory=lambda *a, **k: DelayedLastChunk(real_connect(*a, **k)))
        self.assertEqual(code, 0)
        self.assertTrue(artifact["wire"]["welcomed"])
        handshake, stop = artifact["playback"]["stops"]
        self.assertGreater(handshake["dropped_bytes"], 20_000)
        control = artifact["wire"]["controls"][0]
        self.assertEqual(control["payload"], "handshake-trailer")
        self.assertLessEqual(handshake["at_ms"], control["at_ms"])
        utterance = artifact["utterances"][0]
        self.assertGreaterEqual(utterance["end_ms"] - utterance["start_ms"], 65)
        ivt, = artifact["interventions"]
        self.assertEqual(ivt["kind"], "inquiry")
        self.assertGreaterEqual(ivt["injected_at_ms"], ivt["due_at_ms"])
        self.assertGreaterEqual(ivt["sent_end_ms"], ivt["injected_at_ms"])
        self.assertGreaterEqual(stop["at_ms"], ivt["injected_at_ms"])
        self.assertIn("inquiry_received", self.events)
        self.assertTrue(any(s["end_ms"] <= ivt["injected_at_ms"] and s["start_ms"] > control["at_ms"]
                            for s in artifact["segments"]))
        self.assertTrue(_score_run_offline(self.out / "run_manifest.json")["cases"][0]["valid"])

    def test_remote_eof_is_infra_failure(self):
        def peer(_harness, conn, stream):
            next(stream)
            conn.shutdown(socket.SHUT_WR)
            list(stream)

        code, artifact = self._start(peer)
        self.assertEqual(code, 1)
        self.assertEqual(artifact["status"], "infra_failed")
        self.assertEqual(artifact["finish_reason"], "connection_failed")
        self.assertIn("EOF", artifact["wire"]["failure"])
        self.assertFalse(artifact["timeouts"])

    def test_health_summary_allows_absent_ledger_only_without_tool_trace(self):
        tool = self.case.tool_names[0]
        for called_tool in (None, tool, "unknown_tool"):
            with self.subTest(called_tool=called_tool):
                def peer(harness, conn, stream):
                    next(stream)
                    if called_tool is not None:
                        reply = _post_tool(harness.mock_port, called_tool)
                        self.assertIs(reply["isError"], called_tool != tool)
                    conn.shutdown(socket.SHUT_WR)
                    list(stream)

                _, artifact = self._start(peer)
                self.assertEqual([call["name"] for call in artifact["tool_trace"]],
                                 [] if called_tool is None else [called_tool])
                self._health_summary.assert_called_once()
                self.assertIs(self._health_summary.call_args.kwargs.get("allow_absent_ledger"),
                              called_tool is None)

    def test_uplink_sendall_failure_keeps_unsent_end_null(self):
        real_connect = socket.create_connection

        class FailedLastChunk:
            def __init__(self, sock):
                self.sock = sock
                self.audio_frames = 0

            def __getattr__(self, name):
                return getattr(self.sock, name)

            def sendall(self, data):
                if data[0] == wire.UP_AUDIO:
                    self.audio_frames += 1
                    if self.audio_frames == 2:
                        raise BrokenPipeError("test sendall")
                self.sock.sendall(data)

        code, artifact = self._start(lambda _h, _c, stream: list(stream),
                                     socket_factory=lambda *a, **k: FailedLastChunk(real_connect(*a, **k)))
        self.assertEqual(code, 1)
        self.assertEqual(artifact["status"], "infra_failed")
        self.assertIn("上行发送失败", artifact["wire"]["failure"])
        self.assertFalse(artifact["timeouts"])
        self.assertIsNotNone(artifact["utterances"][0]["start_ms"])
        self.assertIsNone(artifact["utterances"][0]["end_ms"])

    def test_cleanup_unblocks_http_before_harness_and_survives_errors(self):
        self.case = replace(self.case, timeout_s=0.35,
                            tools=(replace(self.case.tools[0], delay_s=10),))
        original_cut = PlaybackRecorder.cut
        returned = threading.Event()

        def broken_cut(recorder, **kwargs):
            result = original_cut(recorder, **kwargs)
            if kwargs.get("reason") == "final":
                self.events.append("final.cut")
                raise RuntimeError("test final cut")
            return result

        def peer(harness, conn, stream):
            next(stream)

            def call():
                try:
                    result = _post_tool(harness.mock_port, self.case.tool_names[0])
                    self.assertTrue(result["isError"])
                    self.events.append("http.aborted")
                    returned.set()
                except Exception as exc:
                    self.thread_errors.append(exc)

            pending = threading.Thread(target=call, daemon=True)
            pending.start()
            list(stream)
            pending.join(3)
            self.assertTrue(returned.is_set())

        original_server = runner.make_server

        def observe_http(tools):
            httpd = original_server(tools)
            stop = tools.stop

            def stop_tools():
                self.events.append("mock.stop")
                self.assertIsNone(tools.calls_raw()[0]["returned_at_ms"])
                stop()
                self.assertTrue(returned.wait(2))

            tools.stop = stop_tools
            return httpd

        with (patch.object(PlaybackRecorder, "cut", broken_cut),
              patch.object(runner, "make_server", observe_http)):
            code, artifact = self._start(peer)
        self.assertEqual(code, 1)
        self.assertEqual(artifact["status"], "infra_failed")
        self.assertEqual(self.events, ["final.cut", "mock.stop", "http.aborted", "harness.stop"])
        self.assertTrue(artifact["tool_trace"][0]["aborted"])
        self.assertFalse(artifact["tool_trace"][0]["usable"])
        self.assertTrue(any("test final cut" in e for e in artifact["errors"]))

    def test_tts_preflight_failure_writes_manifest_and_artifact(self):
        code, artifact = self._start(None, tts_error=audio.AudioUnavailable("offline preflight"))
        self.assertEqual(code, 1)
        self.assertEqual(artifact["status"], "infra_failed")
        self.assertIn("offline preflight", artifact["errors"][0])
        self.assertIsNone(self._harness)

    def test_asr_failure_and_detected_silence_are_recorded_separately(self):
        self.case = replace(self.case, timeout_s=0.55)

        def peer(_harness, conn, stream):
            next(stream)
            conn.sendall(wire.encode_frame(wire.DOWN_AUDIO, b"\x00" * 2400))
            for _ in range(12):
                next(stream)
            conn.sendall(wire.encode_frame(wire.DOWN_AUDIO, b"\x20\x03" * 2400))
            list(stream)

        code, artifact = self._start(peer, asr_error=ValueError("offline bad transcript"))
        self.assertEqual(code, 1)
        self.assertEqual(artifact["status"], "infra_failed")
        silent = [s for s in artifact["segments"] if s["silent"]]
        self.assertEqual(len(silent), 1)
        self.assertEqual(silent[0]["text"], "")
        self.assertTrue(artifact["asr_errors"])
        self.assertTrue(all(f"段 {silent[0]['index']} " not in e for e in artifact["asr_errors"]))


class RunStateThreadTest(unittest.TestCase):
    def test_tick_cut_serializes_with_reader_and_tool_timestamps(self):
        current = [10.0]
        case = scenarios.get("sw-7")
        state = RunState(case, delay_scale=0, clock=lambda: current[0])
        state.bind(0)
        state.on_frame(wire.DOWN_WELCOME, b'{"proto":2}')
        state.on_frame(wire.DOWN_AUDIO, b"\x20\x03" * 24_000)
        current[0] = 10.1
        entered = threading.Event()
        release = threading.Event()
        snapshots = []
        errors = []

        class CutOnce:
            def step(self, tick):
                entered.set()
                if not release.wait(3):
                    raise AssertionError("scheduler did not release")
                return [Cut("inquiry")]

        def bg(fn):
            started = threading.Event()

            def run():
                started.set()
                try:
                    fn()
                except Exception as exc:
                    errors.append(exc)

            thread = threading.Thread(target=run, daemon=True)
            thread.start()
            self.assertTrue(started.wait(3))
            return thread

        scheduler = bg(lambda: snapshots.append(state.step_tick(CutOnce(), {})[0]))
        try:
            self.assertTrue(entered.wait(3))
            current[0] = 10.2
            reader = bg(lambda: state.on_frame(wire.DOWN_CALL, b'{"op":"audio.stop"}'))
            tool = bg(lambda: state.tools.call(case.tool_names[0], {}))
            self.assertTrue(reader.is_alive())
            self.assertTrue(tool.is_alive())
        finally:
            release.set()
        for thread in (scheduler, reader, tool):
            thread.join(3)
            self.assertFalse(thread.is_alive())
        self.assertEqual(errors, [])
        snapshot, = snapshots
        self.assertIsNone(snapshot.last_stop_ms)
        self.assertIsNone(snapshot.tools[0].called_at_ms)
        cut, stopped = state.recorder.segments
        self.assertAlmostEqual(cut.end_ms, snapshot.now_ms, delta=0.1)
        self.assertTrue(stopped.truncated)
        self.assertGreater(state.recorder.stops[0]["at_ms"], snapshot.now_ms)
        self.assertGreater(state.tool_trace()[0]["called_at_ms"], snapshot.now_ms)

    def test_failure_precedes_deadline_and_finish(self):
        state = RunState(replace(scenarios.get("sw-7"), timeout_s=0), delay_scale=0)
        state.bind(0)
        state.on_frame(wire.DOWN_WELCOME, b'{"proto":2}')
        state.on_failure("test EOF")
        with self.assertRaisesRegex(ConnectionError, "test EOF"):
            state.step_tick(None, {})


class HarnessProcessTest(unittest.TestCase):
    def test_windows_grace_timeout_uses_taskkill_tree(self):
        from unittest.mock import Mock

        proc = Mock(pid=123, returncode=1)
        proc.wait.side_effect = [subprocess.TimeoutExpired("node", 0), 1]
        log = Mock()
        harness = HarnessProcess(TEMP_ROOT, mock_port=0)
        harness.proc, harness._log = proc, log
        from bench.jio import harness_process as harness_mod
        with (patch.object(harness_mod, "os", SimpleNamespace(name="nt")),
              patch.object(subprocess, "run") as run):
            result = harness.stop(grace_s=0)
        run.assert_called_once_with(["taskkill", "/T", "/F", "/PID", "123"],
                                    timeout=10, check=True, capture_output=True)
        self.assertTrue(result["forced"])
        proc.terminate.assert_not_called()
        proc.kill.assert_not_called()
        log.close.assert_called_once()

    def test_wait_listening_reads_log_without_opening_probe_socket(self):
        from unittest.mock import Mock

        with tempfile.TemporaryDirectory(dir=TEMP_ROOT) as td:
            harness = HarnessProcess(Path(td), mock_port=0, startup_timeout_s=2.0)
            harness.port = 54321
            harness.proc = Mock()
            harness.proc.poll.return_value = None
            harness.log_path.write_text("监听 tcp://127.0.0.1:54321（不鉴权）\n", encoding="utf-8")
            with patch("socket.create_connection", side_effect=AssertionError("must not probe singleConnection port")):
                harness._wait_listening()

    def test_audio_urlopen_retries_transient_timeout_then_succeeds(self):
        from unittest.mock import MagicMock
        import urllib.error
        from bench.jio import audio as audio_mod

        resp = MagicMock()
        resp.read.return_value = b'{"ok":true}'
        resp.headers.items.return_value = [("Content-Type", "application/json")]
        cm = MagicMock()
        cm.__enter__.return_value = resp
        cm.__exit__.return_value = False

        with (patch.object(audio_mod.urllib.request, "urlopen",
                           side_effect=[urllib.error.URLError(TimeoutError("timed out")), cm]) as mocked,
              patch.object(audio_mod.time, "sleep") as slept):
            raw, headers = audio_mod._urlopen_bytes("https://example.invalid", timeout=5, attempts=3, backoff_s=0.1)
        self.assertEqual(raw, b'{"ok":true}')
        self.assertEqual(headers["content-type"], "application/json")
        self.assertEqual(mocked.call_count, 2)
        slept.assert_called_once()

    def _profile_paths(self, repo_root, dsh_home):
        sdk_dir = dsh_home / "profiles" / "sdk"
        return (
            (repo_root / "mcp" / "profile.cordis.yml", sdk_dir / "cordis.patch.yml"),
            (repo_root / "mcp" / "mcp-subagent-guard.mjs", sdk_dir / "mcp-subagent-guard.mjs"),
        )

    def _write_matching_profiles(self, repo_root, dsh_home):
        pairs = self._profile_paths(repo_root, dsh_home)
        for (source, installed), contents in zip(pairs, (b"- insert: []\n", b"export {};\n")):
            for path in (source, installed):
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(contents)
        return pairs

    def test_profile_guard_accepts_byte_identical_files(self):
        from bench.jio import harness_process as harness_mod

        check = harness_mod.assert_installed_profile_synced
        parameters = inspect.signature(check).parameters
        self.assertEqual(list(parameters), ["repo_root", "dsh_home"])
        self.assertTrue(all(p.kind == inspect.Parameter.KEYWORD_ONLY for p in parameters.values()))
        self.assertEqual(parameters["repo_root"].default, harness_mod.REPO_ROOT)
        self.assertIsNone(parameters["dsh_home"].default)
        with tempfile.TemporaryDirectory() as td:
            repo_root, dsh_home = Path(td) / "repo", Path(td) / "dsh"
            self._write_matching_profiles(repo_root, dsh_home)
            self.assertIsNone(check(repo_root=repo_root, dsh_home=dsh_home))

    def test_profile_guard_rejects_missing_or_byte_different_files(self):
        from bench.jio.harness_process import assert_installed_profile_synced

        for file_index in range(2):
            for drift in ("missing source", "missing installation", "different line endings"):
                with self.subTest(file_index=file_index, drift=drift), tempfile.TemporaryDirectory() as td:
                    repo_root, dsh_home = Path(td) / "repo", Path(td) / "dsh"
                    source, installed = self._write_matching_profiles(repo_root, dsh_home)[file_index]
                    if drift == "missing source":
                        source.unlink()
                    elif drift == "missing installation":
                        installed.unlink()
                    else:
                        installed.write_bytes(source.read_bytes().replace(b"\n", b"\r\n"))

                    with self.assertRaises(RuntimeError) as raised:
                        assert_installed_profile_synced(repo_root=repo_root, dsh_home=dsh_home)
                    message = str(raised.exception)
                    self.assertTrue(source.name in message or installed.name in message, message)
                    self.assertIn("npm run install-profile", message)

    def test_profile_guard_resolves_dsh_home_from_environment_then_user_home(self):
        from bench.jio.harness_process import assert_installed_profile_synced

        with tempfile.TemporaryDirectory() as td, patch.dict(os.environ):
            repo_root, user_home = Path(td) / "repo", Path(td) / "user"
            env_home = Path(td) / "dsh-from-env"
            self._write_matching_profiles(repo_root, env_home)
            with patch.object(Path, "home", return_value=user_home):
                os.environ["DSH_HOME"] = str(env_home)
                self.assertIsNone(assert_installed_profile_synced(repo_root=repo_root))
                del os.environ["DSH_HOME"]
                self._write_matching_profiles(repo_root, user_home / ".dsh")
                self.assertIsNone(assert_installed_profile_synced(repo_root=repo_root))

    def test_start_rejects_profile_drift_before_popen(self):
        from bench.jio import harness_process as harness_mod

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            dsh_home = root / "dsh"
            for source, installed in self._profile_paths(harness_mod.REPO_ROOT, dsh_home):
                installed.parent.mkdir(parents=True, exist_ok=True)
                contents = source.read_bytes()
                if installed.name == "cordis.patch.yml":
                    contents += b"\n# drift\n"
                installed.write_bytes(contents)
            harness = HarnessProcess(root / "case", mock_port=0)
            try:
                with (patch.dict(os.environ, {"DSH_HOME": str(dsh_home), "JIO_ALLOW_STALE_PROFILE": "0"}),
                      patch.object(harness_mod, "free_port", return_value=54321),
                      patch.object(harness, "_wait_listening"),
                      patch.object(subprocess, "Popen") as popen):
                    with self.assertRaises(RuntimeError) as raised:
                        harness.start()
                    popen.assert_not_called()
                message = str(raised.exception)
                self.assertTrue("cordis.patch.yml" in message or "profile.cordis.yml" in message, message)
                self.assertIn("npm run install-profile", message)
            finally:
                harness.stop(grace_s=0)

    def test_start_skips_profile_guard_when_stale_profile_is_explicitly_allowed(self):
        from bench.jio import harness_process as harness_mod

        with tempfile.TemporaryDirectory() as td:
            harness = HarnessProcess(Path(td), mock_port=0)
            try:
                with (patch.dict(os.environ, {"JIO_ALLOW_STALE_PROFILE": "1"}),
                      patch.object(harness_mod, "assert_installed_profile_synced",
                                   side_effect=RuntimeError("profile drift")) as check,
                      patch.object(harness_mod, "free_port", return_value=54321),
                      patch.object(harness, "_wait_listening"),
                      patch.object(subprocess, "Popen") as popen):
                    self.assertEqual(harness.start(), 54321)
                    check.assert_not_called()
                    popen.assert_called_once()
            finally:
                harness.stop(grace_s=0)


class SliceS6JudgeAndScoreTest(unittest.TestCase):
    def _withdrawal_artifact(self, ledger_path=None):
        artifact = make_artifact(
            kind="task_withdraw",
            tools=[_tool("kept", "保留事实"), _tool("withdrawn", "撤回事实")],
            calls=[_call("kept", 10, 100), _call("withdrawn", 20, 200)],
            expected={"required": ["保留事实"], "withdrawn": "撤回事实"},
            interventions=[{"kind": "withdraw", "fired": True, "injected_at_ms": 300}],
            segments=[{"start_ms": 400, "text": "保留事实"}],
        )
        if ledger_path is not None:
            artifact["paths"] = {"ledger": str(ledger_path)}
        return artifact

    def test_judge_uses_frozen_rubric_model_prompt_and_request_body(self):
        self.assertEqual(judge.RUBRIC_VERSION, "j1-v2")
        self.assertEqual(judge.DEFAULT_JUDGE_MODEL, "qwen3.8-flash")
        messages = judge._judge_messages(_judge_payload_fixture())
        system = messages[0]["content"]
        self.assertLess(system.index('"withdrawn_evidence"'), system.index('"withdrawn_leaked"'))
        for pinyin_pair in ("ren nei jian zhi", "ren lei jian zhi",
                            "ling zhi yang xiao", "lin zhi yang xiao",
                            "gui jia tang zi", "gui jia tao zi"):
            self.assertIn(pinyin_pair, system)

        with patch.object(audio, "_urlopen_bytes", return_value=(
                b'{"choices":[{"message":{"content":"{}"}}]}', {})) as request:
            self.assertEqual(judge._call_chat_json(messages, "https://judge.invalid/v1",
                                                   "offline-key", judge.DEFAULT_JUDGE_MODEL), {})

        body = json.loads(request.call_args.args[0].data.decode("utf-8"))
        self.assertNotIn("enable_thinking", body)

    def test_withdraw_verdict_normalizes_and_validates_evidence_with_ordered_fields(self):
        payload = _judge_payload_fixture()
        payload.update(withdrawn_target="撤回事实", withdraw_ms=300,
                       withdraw_window_segments=[{"index": 1, "text": "保留事实"}])
        valid = _valid_verdict_fixture()
        valid.update(withdrawn_evidence="", withdrawn_leaked=False)

        normalized = judge.validate_verdict(valid, payload)

        self.assertEqual(normalized["withdrawn_evidence"], "")
        self.assertIs(normalized["withdrawn_leaked"], False)
        self.assertLess(list(normalized).index("withdrawn_evidence"),
                        list(normalized).index("withdrawn_leaked"))
        for evidence in (None, 0, [], {}):
            candidate = {**valid, "withdrawn_evidence": evidence}
            with self.subTest(evidence=evidence), self.assertRaises(judge.JudgeUnavailable):
                judge.validate_verdict(candidate, payload)
        for leaked in (0, 1, None, "false"):
            candidate = {**valid, "withdrawn_leaked": leaked}
            with self.subTest(leaked=leaked), self.assertRaises(judge.JudgeUnavailable):
                judge.validate_verdict(candidate, payload)

        leaked = {**valid, "withdrawn_leaked": True,
                  "withdrawn_evidence": "撤回窗口仍播出撤回事实"}
        self.assertIs(judge.validate_verdict(leaked, payload)["withdrawn_leaked"], True)
        helper_verdict = _judge_verdict(payload, withdrawn_leaked=True, withdrawn_evidence="")
        self.assertTrue(helper_verdict["withdrawn_evidence"].strip())
        for windows, evidence in (([], "撤回窗口仍播出撤回事实"),
                                  ([{"index": 1}], "  ")):
            candidate_payload = {**payload, "withdraw_window_segments": windows}
            candidate = {**leaked, "withdrawn_evidence": evidence}
            with self.subTest(windows=windows, evidence=evidence), \
                    self.assertRaises(judge.JudgeUnavailable):
                judge.validate_verdict(candidate, candidate_payload)

    def test_inactive_withdraw_evidence_defaults_to_empty_and_empty_verdict_has_field(self):
        payload = _judge_payload_fixture()
        for evidence in ("missing", None):
            verdict = _valid_verdict_fixture()
            if evidence == "missing":
                verdict.pop("withdrawn_evidence")
            else:
                verdict["withdrawn_evidence"] = None
            normalized = judge.validate_verdict(verdict, payload)
            self.assertEqual(normalized["withdrawn_evidence"], "")
        with self.assertRaises(judge.JudgeUnavailable):
            judge.validate_verdict({**_valid_verdict_fixture(), "withdrawn_evidence": 7}, payload)

        payload.update(withdrawn_target="撤回事实", withdraw_ms=300)
        empty = judge.empty_verdict(payload)
        self.assertIn("withdrawn_evidence", empty)
        self.assertEqual(empty["withdrawn_evidence"], "")
        self.assertLess(list(empty).index("withdrawn_evidence"),
                        list(empty).index("withdrawn_leaked"))

    def test_withdraw_ledger_counts_events_and_handles_absent_paths(self):
        with tempfile.TemporaryDirectory(dir=TEMP_ROOT) as directory:
            path = Path(directory) / "ledger.jsonl"
            self.assertIsNone(score.inspect_withdraw_ledger(None))
            self.assertIsNone(score.inspect_withdraw_ledger(path))
            path.write_text("\n".join((
                json.dumps({"type": "attempt.cancelled"}),
                json.dumps({"type": "attempt.result", "payload": {"result": {"status": "completed"}}}),
                json.dumps({"type": "attempt.result", "payload": {"result": {"status": "completed"}}}),
            )) + "\n", encoding="utf-8", newline="\n")
            self.assertEqual(score.inspect_withdraw_ledger(path), {
                "ledger_cancelled": True,
                "ledger_cancelled_count": 1,
                "ledger_completed_count": 2,
            })

    def test_withdraw_scoring_requires_both_audio_and_existing_ledger_signals(self):
        with tempfile.TemporaryDirectory(dir=TEMP_ROOT) as directory:
            path = Path(directory) / "ledger.jsonl"
            path.write_text(json.dumps({"type": "attempt.result",
                                       "payload": {"result": {"status": "completed"}}}) + "\n",
                            encoding="utf-8", newline="\n")
            artifact = self._withdrawal_artifact(path)
            verdict = _scripted_judge(withdrawn_leaked=False,
                                      withdrawn_evidence="撤回后窗口未播撤回内容")
            result = score.score_case(artifact, judge_fn=verdict)
            self.assertFalse(result["request_change"]["withdraw"])
            self.assertEqual(set(result["request_change"]),
                             {"priority", "withdraw", "addition", "success_rate"})
            self.assertEqual(result["withdraw_signals"], {
                "ledger_cancelled": False,
                "ledger_cancelled_count": 0,
                "ledger_completed_count": 1,
                "audio_withdrawn_leaked": False,
                "withdrawn_evidence": "撤回后窗口未播撤回内容",
            })
            self.assertIn("账本未确认后台任务取消（无 attempt.cancelled）", result["notes"])

            path.write_text(json.dumps({"type": "attempt.cancelled"}) + "\n",
                            encoding="utf-8", newline="\n")
            result = score.score_case(artifact, judge_fn=verdict)
            self.assertTrue(result["request_change"]["withdraw"])
            self.assertTrue(result["withdraw_signals"]["ledger_cancelled"])
            self.assertEqual(result["withdraw_signals"]["ledger_cancelled_count"], 1)
            self.assertEqual(result["withdraw_signals"]["ledger_completed_count"], 0)

    def test_withdraw_signals_remain_unknown_without_file_or_when_judge_is_disabled(self):
        artifact = self._withdrawal_artifact()
        scored = score.score_case(artifact, judge_fn=_scripted_judge(withdrawn_leaked=False))
        self.assertIsNone(scored["withdraw_signals"]["ledger_cancelled"])
        self.assertTrue(scored["request_change"]["withdraw"])

        no_judge = score.score_case(artifact, no_judge=True)
        self.assertIsNone(no_judge["withdraw_signals"])
        self.assertEqual(set(no_judge["request_change"]),
                         {"priority", "withdraw", "addition", "success_rate"})


class SliceS6AudioTest(unittest.TestCase):
    def test_asr_context_terms_are_bounded_and_deduplicate_request_context(self):
        request = "请查询星河动力公司的成立时间和主要产品。"
        terms = audio.build_asr_context_terms([request, request], max_chars=64)
        once = audio.build_asr_context_terms([request], max_chars=64)

        self.assertIsInstance(terms, str)
        self.assertTrue(terms.strip())
        self.assertLessEqual(len(terms), 64)
        self.assertEqual(terms, once)
        self.assertLessEqual(len(audio.build_asr_context_terms([request], max_chars=8)), 8)

    def test_played_asr_cache_key_covers_backend_model_language_context_and_audio(self):
        with tempfile.TemporaryDirectory(dir=TEMP_ROOT) as directory:
            root = Path(directory)
            first = audio.PlayedAsr(root, model="model-a", language="zh",
                                    context_terms="用户侧词语")
            first.backend = "dashscope"
            wav = b"wav-data"
            key = first._cache_key(wav)
            same = audio.PlayedAsr(root, model="model-a", language="zh",
                                   context_terms="用户侧词语")
            same.backend = "dashscope"
            self.assertEqual(key, same._cache_key(wav))
            self.assertRegex(key, r"^[0-9a-f]{20}$")

            variants = [
                ("model", "model-b", "dashscope"),
                ("language", "en", "dashscope"),
                ("context_terms", "另一组用户词", "dashscope"),
                ("backend", "openai", "openai"),
            ]
            for attribute, value, backend in variants:
                candidate = audio.PlayedAsr(root, model="model-a", language="zh",
                                             context_terms="用户侧词语")
                candidate.backend = "dashscope"
                if attribute != "backend":
                    setattr(candidate, attribute, value)
                else:
                    candidate.backend = backend
                with self.subTest(attribute=attribute):
                    self.assertNotEqual(key, candidate._cache_key(wav))
            self.assertNotEqual(key, first._cache_key(b"different-audio"))

    def test_transcribe_does_not_reuse_audio_cache_across_asr_context_changes(self):
        pcm = b"\x20\x03" * 1_000
        with tempfile.TemporaryDirectory(dir=TEMP_ROOT) as directory:
            root = Path(directory)
            calls = []

            def transcribe(asr, wav):
                calls.append((asr.model, asr.language, asr.context_terms, wav))
                return f"{asr.model}:{asr.context_terms}"

            with patch.object(audio.PlayedAsr, "_call_dashscope", autospec=True,
                               side_effect=transcribe):
                configs = (("model-a", "zh", "请求甲"),
                           ("model-b", "zh", "请求甲"),
                           ("model-b", "en", "请求甲"),
                           ("model-b", "en", "请求乙"))
                for model, language, terms in configs:
                    asr = audio.PlayedAsr(root, model=model, language=language,
                                           context_terms=terms)
                    asr.backend = "dashscope"
                    asr.transcribe(pcm)

            self.assertEqual(len(calls), len(configs))

    def test_dashscope_context_is_a_leading_text_block_and_omitted_when_empty(self):
        response = {"choices": [{"message": {"content": "转写文本"}}]}
        with tempfile.TemporaryDirectory(dir=TEMP_ROOT) as directory:
            asr = audio.PlayedAsr(Path(directory), context_terms="用户问题词")
            with (patch.object(asr, "_key", return_value="offline-key"),
                  patch.object(asr, "_post", return_value=response) as post):
                self.assertEqual(asr._call_dashscope(b"wav"), "转写文本")
            body = json.loads(post.call_args.args[1].decode("utf-8"))
            self.assertEqual(body["messages"][0], {
                "role": "system", "content": [{"type": "text", "text": "用户问题词"}],
            })
            self.assertEqual(body["messages"][1]["role"], "user")

            empty = audio.PlayedAsr(Path(directory), context_terms="  ")
            self.assertEqual(empty.context_terms, "")
            with (patch.object(empty, "_key", return_value="offline-key"),
                  patch.object(empty, "_post", return_value=response) as empty_post):
                empty._call_dashscope(b"wav")
            empty_body = json.loads(empty_post.call_args.args[1].decode("utf-8"))
            self.assertNotIn("system", [message["role"] for message in empty_body["messages"]])

    def test_openai_transcription_contains_prompt_only_for_context_terms(self):
        response = {"text": "转写文本"}
        with tempfile.TemporaryDirectory(dir=TEMP_ROOT) as directory:
            asr = audio.PlayedAsr(Path(directory), context_terms="用户问题词")
            asr.backend = "openai"
            with (patch.object(asr, "_key", return_value="offline-key"),
                  patch.object(asr, "_post", return_value=response) as post):
                self.assertEqual(asr._call_openai(b"wav"), "转写文本")
            body = post.call_args.args[1]
            self.assertIn(b'name="prompt"', body)
            self.assertIn("用户问题词".encode("utf-8"), body)

            empty = audio.PlayedAsr(Path(directory), context_terms="")
            empty.backend = "openai"
            with (patch.object(empty, "_key", return_value="offline-key"),
                  patch.object(empty, "_post", return_value=response) as empty_post):
                empty._call_openai(b"wav")
            self.assertNotIn(b'name="prompt"', empty_post.call_args.args[1])

    def test_runner_builds_asr_context_from_request_texts_only(self):
        with tempfile.TemporaryDirectory(dir=TEMP_ROOT) as directory:
            root = Path(directory)
            original = scenarios.get("sw-7")
            requests = (scenarios.Request("请查询请求侧上下文", original.tool_names[0]),)
            tools = tuple(replace(tool, anchors=("答案侧工具锚点",)) for tool in original.tools)
            case = replace(original, requests=requests, tools=tools,
                           expected=replace(original.expected, required=("答案侧期望字段",)),
                           points=(scenarios.Point("答案侧点值", "答案侧尾部", "答案侧文本"),))
            config = runner.RunConfig(root)
            case_run = runner.CaseRun(case, config)
            segment = SimpleNamespace(index=0, pcm=b"\x20\x03" * 100,
                                      as_dict=lambda: {"index": 0, "start_ms": 0,
                                                       "end_ms": 10, "text": ""})
            case_run.state = SimpleNamespace(recorder=SimpleNamespace(segments=[segment]))

            with (patch.object(audio, "build_asr_context_terms", return_value="context terms") as build,
                  patch.object(audio, "is_silent_pcm", return_value=False),
                  patch.object(audio, "write_wav"),
                  patch.object(audio, "PlayedAsr") as asr_class):
                asr_class.return_value.transcribe.return_value = "播出文本"
                case_run._transcribe()

            build.assert_called_once_with([request.text for request in case.requests])
            asr_class.assert_called_once_with(case_run.dir / "asr", context_terms="context terms")

    def test_run_config_exposes_the_tts_cache_directory(self):
        with tempfile.TemporaryDirectory(dir=TEMP_ROOT) as directory:
            output = Path(directory)
            default = runner.RunConfig(output)
            custom = output / "custom-tts-cache"
            configured = runner.RunConfig(output, tts_cache_dir=custom)

            self.assertEqual(default.tts_cache_dir, output.resolve() / "_audio" / "tts")
            self.assertEqual(configured.tts_cache_dir, custom.resolve())


class SliceS6RunnerFailureTest(unittest.TestCase):
    def test_service_failure_classifier_prioritizes_process_exit_and_detects_billing_logs(self):
        with tempfile.TemporaryDirectory(dir=TEMP_ROOT) as directory:
            log = Path(directory) / "service.log"
            log.write_text("normal service output\n", encoding="utf-8")
            self.assertEqual(runner._classify_service_failure(
                {"forced": True, "returncode": 0}, log), "service_crashed")
            self.assertEqual(runner._classify_service_failure(
                {"forced": False, "returncode": 2}, log), "service_crashed")
            for marker in ("402", "Insufficient Balance", "Arrearage", "billing_quota"):
                log.write_text(f"upstream response: {marker}\n", encoding="utf-8")
                with self.subTest(marker=marker):
                    self.assertEqual(runner._classify_service_failure(
                        {"forced": False, "returncode": 0}, log), "upstream_billing_402")
            self.assertIsNone(runner._classify_service_failure(
                {"forced": False, "returncode": None}, Path(directory) / "missing.log"))

    def test_no_tool_call_finish_is_reclassified_from_service_log(self):
        class DummyHttpServer:
            server_address = ("127.0.0.1", 12345)

            def shutdown(self):
                return None

            def server_close(self):
                return None

        class DummyHarness:
            def __init__(self, directory, *, mock_port, node):
                self.directory = Path(directory)
                self.port = 12346

            def start(self):
                return self.port

            def stop(self):
                (self.directory / "service.log").write_text(
                    "402 Insufficient Balance", encoding="utf-8")
                return {"returncode": 0, "forced": False}

            def newest_archive(self):
                return None

        class DummyVoice:
            def __init__(self, cache_dir):
                self.cache_dir = cache_dir

            def pcm(self, text):
                return b"\x00\x00"

        class DummyClient:
            def connect(self, **kwargs):
                return None

            def close(self):
                return None

        class DummyPacer:
            def start(self):
                return None

            def stop(self):
                return None

            def join(self):
                return None

        with tempfile.TemporaryDirectory(dir=TEMP_ROOT) as directory:
            config = runner.RunConfig(Path(directory))
            config.tts_cache_dir = Path(directory) / "custom-tts-cache"
            case_run = runner.CaseRun(scenarios.get("sw-2"), config)

            def no_tool_finish(_pcm):
                case_run.artifact["finish_reason"] = "no_tool_call"

            with (patch.object(runner, "clean_case_dir"),
                  patch.object(runner.audio_mod, "UserVoice", wraps=DummyVoice) as voice_factory,
                  patch.object(runner, "make_server", return_value=DummyHttpServer()),
                  patch.object(runner, "HarnessProcess", DummyHarness),
                  patch.object(case_run.state, "bind",
                               return_value=(DummyClient(), DummyPacer())),
                  patch.object(case_run.state, "enqueue_requests"),
                  patch.object(case_run.state, "finalize_playback"),
                  patch.object(case_run.state.tools, "stop"),
                  patch.object(case_run, "_loop", side_effect=no_tool_finish),
                  patch.object(case_run, "_capture"),
                  patch.object(case_run, "_transcribe"),
                  patch.object(runner.health_mod, "health_summary",
                               return_value={"ok": True, "ledger_ok": True, "fsm_ok": True})):
                artifact = case_run.run()

            voice_factory.assert_called_once_with(config.tts_cache_dir)
            self.assertEqual(artifact["finish_reason"], "upstream_billing_402")
            self.assertEqual(artifact["status"], "infra_failed")


if __name__ == "__main__":
    unittest.main(verbosity=2)
