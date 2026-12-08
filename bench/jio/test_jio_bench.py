"""离线单测：不连外网、不起模型、不开语音服务。

用本机回环 TCP 和 HTTP 驱动 runner，并用确定的快照测试边界判据。

跑法：`python -m unittest bench.jio.test_jio_bench -v`
"""
from __future__ import annotations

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
from contextlib import ExitStack
from pathlib import Path
from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from bench.jio import audio, contracts, health, phonetics, runner, scenarios, score, wire
from bench.jio.harness_process import HarnessProcess
from bench.jio.mock_tool_server import JioToolServer, make_server
from bench.jio.playback_recorder import PlaybackRecorder
from bench.jio.score import aggregate, score_artifacts, score_case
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
            result = score_case(artifact)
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


# ---------------------------------------------------------------- 5. 判分

class ScoreTest(unittest.TestCase):
    def test_empty_and_malformed_expectations_are_invalid(self):
        artifact = make_artifact()
        result = score_case(artifact)
        self.assertFalse(result["valid"])
        self.assertIsNone(result["pass_at_1"])
        self.assertIsNone(result["result_completion"])
        valid = make_artifact(tools=[_tool("t", "身高")])
        valid["expected"]["expected_results"] = 2
        self.assertFalse(score_case(valid)["valid"])
        valid["schema"] = True
        self.assertFalse(score_case(valid)["valid"])

    def test_manifest_counts_missing_and_stale_planned_cases(self):
        with tempfile.TemporaryDirectory(dir=TEMP_ROOT) as directory:
            root = Path(directory)
            planned = [scenarios.get(name) for name in ("sw-2", "dr2-2", "wotr-2")]
            manifest = contracts.new_manifest(planned, delay_scale=0, gap_s=0, node="node")
            for e, status in zip(manifest["cases"], ("ok", "crashed", "pending")):
                e["status"] = status
            artifact = make_artifact(tools=[_tool("t", "身高")], calls=[_call("t", 100, 200)],
                                     segments=[{"start_ms": 300, "text": "身高"}])
            for case_id, run_id in (("sw-2", manifest["run_id"]), ("wotr-2", "old-run"),
                                    ("unplanned", manifest["run_id"])):
                (root / case_id).mkdir()
                contracts.write_json(root / case_id / "run_artifact.json",
                                     {**artifact, "case_id": case_id, "run_id": run_id})
            path = root / "run_manifest.json"
            contracts.write_json(path, manifest)
            self.assertEqual(score.main(["--in", str(root)]), 1)
            report = json.loads((root / "report.json").read_text(encoding="utf-8"))
            self.assertEqual(report["aggregate"]["cases"], 3)
            self.assertEqual(report["aggregate"]["valid_cases"], 1)
            self.assertEqual(report["aggregate"]["invalid_cases"], ["dr2-2", "wotr-2"])
            self.assertFalse(report["health_ok"])

    def test_priority_requires_actual_injection(self):
        artifact = make_artifact(kind="priority_change", tools=[_tool("t", "先念这一项")],
                                 expected={"required": ["先念这一项"], "priority": "先念这一项"},
                                 calls=[_call("t", 10, 20)],
                                 segments=[{"start_ms": 30, "text": "先念这一项"}])
        result = score_case(artifact)
        self.assertTrue(result["result_completion"])
        self.assertIs(result["request_change"]["priority"], False)

    def test_same_segment_gate_and_latency_coverage(self):
        artifact = make_artifact(tools=[_tool("t", "松涛桥"), _tool("u", "青岚广场")],
                                 calls=[_call("t", 10, 500)],
                                 segments=[{"start_ms": 400, "end_ms": 600, "text": "松涛桥"}])
        result = score_case(artifact)
        self.assertEqual(result["delivered_anchors"], [])
        self.assertEqual(result["announcement_latency_s"], [None, None])
        summary = aggregate([result])["latency_coverage"]
        for key in ("announcement_latency_s", "tool_start_latency_s"):
            self.assertEqual(summary[key]["multi"], {"applicable": 2, "observed": 0, "unobserved": 2})

    def test_interrupt_excludes_segment_ending_at_stop_and_allows_new_cross_segment_replay(self):
        points = [{"anchor": "第一项", "tail": "一百元"},
                  {"anchor": "第二项", "tail": "两百元"},
                  {"anchor": "第三项", "tail": "三百元"}]
        ivt = [{"kind": "inquiry", "fired": True, "injected_at_ms": 2000}]
        artifact = make_artifact(
            kind="inquiry_resume", tools=[_tool("t", "第一项")], calls=[_call("t", 10, 50)],
            points=points, expected={"required": [p["anchor"] for p in points], "delivered_before": 2},
            interventions=ivt, stops=[{"at_ms": 2300, "dropped_bytes": 600}],
            segments=[{"start_ms": 100, "end_ms": 300, "text": "第一项一百元"},
                      {"start_ms": 1900, "end_ms": 2300, "text": "第二项两百元"},
                      {"start_ms": 2100, "end_ms": 2250, "text": "第三项"},
                      {"start_ms": 2400, "end_ms": 2500, "text": "两百元和三百元"},
                      {"start_ms": 3000, "end_ms": 3100, "text": "第二项"},
                      {"start_ms": 3400, "end_ms": 3500, "text": "两百元"}])
        result = score_case(artifact)
        self.assertEqual(result["delivered_anchors"], ["第一项", "第二项"])
        self.assertEqual(result["delivered_before_count"], 1)
        self.assertFalse(result["resumption"])
        self.assertFalse(result["result_completion"])
        # The third fact must be replayed in full. The second is already a legal,
        # cross-segment replay. Lowering the scenario's before-count changes only resumption.
        artifact["segments"].append({"start_ms": 3800, "end_ms": 3900, "bytes": 4800,
                                     "text": "第三项三百元"})
        result = score_case(artifact)
        self.assertTrue(result["result_completion"])
        self.assertFalse(result["resumption"])
        artifact["expected"]["delivered_before"] = 1
        self.assertTrue(score_case(artifact)["resumption"])

    def test_multi_fact_tool_counts_one_result_only_when_both_facts_delivered(self):
        case = scenarios.get("berserk-2")
        target = case.tools[3]
        self.assertEqual(target.anchors, ("204 厘米", "115 公斤"))
        artifact = make_artifact(tools=[{**_tool(target.name, target.anchors[0]), "anchors": list(target.anchors)}],
                                 calls=[_call(target.name, 10, 50)],
                                 segments=[{"start_ms": 100, "text": "格斯身高 204 厘米"}])
        result = score_case(artifact)
        self.assertEqual(result["delivered_results"], 0)
        self.assertEqual(result["omitted_anchors"], ["115 公斤"])
        artifact["segments"][0]["text"] += "，体重 115 公斤"
        self.assertTrue(score_case(artifact)["result_completion"])

    def test_normalize_equivalent_date_formats(self):
        for canonical, *variants in (
            ("12 月 30 日", "12月30日", "12/30", "12-30", "十二月三十日"),
            ("4 月 16 日", "04/16", "4/16", "四月十六日"),
            ("6 月 13 日", "06/13", "6月13号", "六月十三日"),
            ("2020 年 8 月 20 日", "2020-08-20", "2020/08/20"),
            ("1993 年 12 月", "1993-12", "1993/12"),
        ):
            for variant in variants:
                with self.subTest(canonical=canonical, variant=variant):
                    self.assertEqual(score.normalize(variant), score.normalize(canonical))

    def test_normalize_rejects_false_date_matches_and_preserves_units(self):
        for text, anchor in (("04/17", "4 月 16 日"), ("1230", "12 月 30 日"),
                             ("13/45", "13 月 45 日")):
            with self.subTest(text=text, anchor=anchor):
                self.assertNotEqual(score.normalize(text), score.normalize(anchor))
                artifact = make_artifact(
                    tools=[_tool("date", anchor)], calls=[_call("date", 10, 50)],
                    segments=[{"start_ms": 100, "text": f"日期是{text}。"}],
                )
                result = score_case(artifact)
                self.assertTrue(result["valid"], result["validity_problems"])
                self.assertEqual(result["delivered_anchors"], [])
                self.assertFalse(result["result_completion"])
        self.assertEqual(score.normalize("204 厘米"), "204厘米")
        self.assertEqual(score.normalize("115 公斤"), "115公斤")

    def test_score_case_delivers_chinese_date_anchors_from_slash_dates(self):
        case = scenarios.get("lotgh-6")
        dates = {"12 月 30 日": "12/30", "4 月 16 日": "04/16", "6 月 13 日": "06/13"}
        points = {point.anchor: point for point in case.points}
        tool = case.tool_names[0]
        artifact = make_artifact(
            tools=[_tool(tool, next(iter(dates)))], calls=[_call(tool, 10, 50)],
            points=[{"anchor": anchor, "tail": points[anchor].tail} for anchor in dates],
            segments=[{"start_ms": 1000, "text": "".join(
                points[anchor].text.replace(anchor, spoken_date) for anchor, spoken_date in dates.items()
            )}],
        )
        result = score_case(artifact)
        self.assertTrue(result["valid"], result["validity_problems"])
        self.assertCountEqual(result["delivered_anchors"], list(dates))
        self.assertEqual(result["delivered_results"], len(dates))
        self.assertTrue(result["result_completion"])

    def test_normalize_equivalent_clock_times(self):
        for variants in (
            ("5 点半", "五点半", "5:30", "05:30", "5点30分", "五点三十分"),
            ("14:05", "14 点 05 分", "14 点 5 分", "十四点零五分"),
            ("12:00", "12 点整", "十二点整", "12点00分"),
        ):
            expected = score.normalize(variants[0])
            for variant in variants[1:]:
                with self.subTest(variant=variant):
                    self.assertEqual(score.normalize(variant), expected)

    def test_normalize_does_not_falsely_match_invalid_or_partial_clock_times(self):
        for invalid, valid in (
            ("25:30", "1:30"),
            ("12:60", "12:00"),
            ("1:5", "1:05"),
            ("12:30:45", "12点30分45"),
            ("5 点", "5点00分"),
            ("5:30", "5:31"),
        ):
            with self.subTest(invalid=invalid, valid=valid):
                self.assertNotEqual(score.normalize(invalid), score.normalize(valid))

    def test_normalize_equivalent_chinese_numbers_with_units_and_ranges(self):
        for canonical, variant in (
            ("2 个月", "两个月"),
            ("3 天", "三天"),
            ("3 台", "三台"),
            ("47 岁", "四十七岁"),
            ("2 年后", "两年后"),
            ("2 小时", "两小时"),
            ("5 座", "五座"),
            ("107 分钟", "一百零七分钟"),
            ("204 厘米", "两百零四厘米"),
            ("115 公斤", "一百一十五公斤"),
            ("500 万册", "五百万册"),
            ("87500 艘", "八万七千五百艘"),
            ("次年 3 月", "次年三月"),
            ("第 1 期", "第一期"),
            ("第 83 话", "第八十三话"),
            ("1993 年", "一九九三年"),
            ("1993 年 12 月", "一九九三年十二月"),
            ("2020 年 8 月 20 日", "二零二零年八月二十日"),
            ("1 到 4 级", "一到四级"),
            ("15 到 21 卷", "十五到二十一卷"),
            ("第 5 到第 8 集", "第五到第八集"),
            ("第 73 到 78 号", "第七十三到七十八号"),
        ):
            with self.subTest(canonical=canonical, variant=variant):
                self.assertEqual(score.normalize(canonical), score.normalize(variant))

    def test_normalize_preserves_distinct_values_and_nonquantifier_phrases(self):
        for left, right in (("两个月", "3 个月"), ("三天", "4 天")):
            with self.subTest(left=left, right=right):
                self.assertNotEqual(score.normalize(left), score.normalize(right))
        for text in ("三体", "一般", "二次元"):
            with self.subTest(text=text):
                self.assertEqual(score.normalize(text), text)

    def test_score_case_matches_clock_time_anchor_from_numeric_time(self):
        artifact = make_artifact(
            tools=[_tool("clock", "5 点半")], calls=[_call("clock", 10, 50)],
            segments=[{"start_ms": 100, "text": "时钟被调到5:30，比平时快了半小时。"}],
        )
        result = score_case(artifact)
        self.assertTrue(result["valid"], result["validity_problems"])
        self.assertEqual(result["delivered_anchors"], ["5 点半"])
        self.assertTrue(result["result_completion"])

    def test_score_case_matches_chinese_quantity_tails_and_slash_date(self):
        points = [
            {"anchor": "多米尼克", "tail": "2 个月"},
            {"anchor": "6 月 13 日", "tail": "3 天"},
        ]
        artifact = make_artifact(
            tools=[_tool("lotgh", points[0]["anchor"])],
            calls=[_call("lotgh", 10, 50)], points=points,
            segments=[{"start_ms": 100, "text": "多米尼克被拘两个月后释放，他06/13自尽，引发的大火烧了三天。"}],
        )
        result = score_case(artifact)
        self.assertTrue(result["valid"], result["validity_problems"])
        self.assertCountEqual(result["delivered_anchors"], ["多米尼克", "6 月 13 日"])
        self.assertEqual(result["delivered_results"], 2)
        self.assertTrue(result["result_completion"])

    def test_score_case_matches_chinese_robot_count(self):
        artifact = make_artifact(
            tools=[_tool("sw", "3 台")], calls=[_call("sw", 10, 50)],
            segments=[{"start_ms": 100, "text": "取芯片用了三台宇航技工机器人。"}],
        )
        result = score_case(artifact)
        self.assertTrue(result["valid"], result["validity_problems"])
        self.assertEqual(result["delivered_anchors"], ["3 台"])
        self.assertTrue(result["result_completion"])

    def test_true_silence_is_valid_but_asr_failure_and_skipped_health_are_not(self):
        artifact = make_artifact(tools=[_tool("t", "身高")],
                                 segments=[{"start_ms": 1, "end_ms": 501, "silent": True, "text": ""}])
        self.assertTrue(score_case(artifact)["valid"])
        artifact["segments"][0]["silent"] = False
        self.assertFalse(score_case(artifact)["valid"])
        artifact["segments"][0]["silent"] = True
        artifact["health"]["fsm"] = {"skipped": ["state.whitelist"]}
        self.assertFalse(score_case(artifact)["valid"])

    def test_blank_nonsilent_playback_is_valid_only_for_short_truncation(self):
        for truncated, duration, expected_valid in (
            (True, 138.2, True), (True, 299.9, True), (True, 300.0, False), (True, 300.1, False),
            (False, 138.2, False), (None, 138.2, False),
        ):
            with self.subTest(truncated=truncated, duration_ms=duration):
                segment = contracts.PlayedSegment(
                    index=0, start_ms=1000.0, end_ms=1000.0 + duration,
                    pcm=b"\x20\x03" * round(duration * 24), text="。", truncated=bool(truncated),
                ).as_dict()
                segment["silent"] = False
                if truncated is None:
                    del segment["truncated"]
                artifact = make_artifact(tools=[_tool("t", "身高")], segments=[segment])
                validity = score.check_validity(artifact)
                self.assertIs(validity["valid"], expected_valid, validity["problems"])
                if not expected_valid:
                    self.assertTrue(any("非静音播放无转写" in problem for problem in validity["problems"]),
                                    validity["problems"])

    def test_happy_path(self):
        artifact = make_artifact(
            tools=[_tool("t1", "青岚广场")],
            calls=[_call("t1", 1000, 3000)],
            utterances=[{"role": "user", "tool": "t1", "start_ms": 0, "end_ms": 900}],
            segments=[{"start_ms": 3200, "text": "最近的快充站在青岚广场地库，还有 3 个空位。"}])
        result = score_case(artifact)
        self.assertTrue(result["valid"])
        self.assertTrue(result["result_completion"])
        self.assertTrue(result["pass_at_1"])
        self.assertEqual(result["tool_start_latency_s"], [0.1])
        self.assertEqual(result["announcement_latency_s"], [0.2])

    def test_full_restart_fails_resumption(self):
        points = [
            {"anchor": "青岚广场", "tail": "空闲 3 个", "text": "第一，青岚广场，空闲 3 个。"},
            {"anchor": "松涛桥", "tail": "20 分钟", "text": "第二，松涛桥，多花 20 分钟。"},
            {"anchor": "云杉路", "tail": "118 个空位", "text": "第三，云杉路，118 个空位。"},
        ]
        artifact = make_artifact(
            kind="pause_resume", tools=[_tool("jio_brief", "青岚广场")],
            calls=[_call("jio_brief", 100, 200)], points=points,
            expected={"required": [p["anchor"] for p in points]},
            interventions=[{"kind": "pause", "fired": True, "injected_at_ms": 4000},
                           {"kind": "resume", "fired": True, "injected_at_ms": 9000}],
            stops=[{"at_ms": 4300, "dropped_bytes": 1000}],
            segments=[
                {"start_ms": 1000, "end_ms": 3900,
                 "text": "第一，青岚广场，空闲 3 个。第二，松涛桥，多花 20 分钟。"},
                {"start_ms": 9500, "end_ms": 14000,
                 "text": "第一，青岚广场，空闲 3 个。第二，松涛桥，多花 20 分钟。第三，云杉路，118 个空位。"}])
        result = score_case(artifact)
        self.assertFalse(result["resumption"])
        self.assertTrue(any("Full Restart" in n for n in result["notes"]))

    def test_point_cut_by_audio_stop_counts_as_omission(self):
        points = [
            {"anchor": "青岚广场", "tail": "空闲 3 个", "text": "第一，青岚广场，空闲 3 个。"},
            {"anchor": "松涛桥", "tail": "20 分钟", "text": "第二，松涛桥，多花 20 分钟。"},
            {"anchor": "云杉路", "tail": "118 个空位", "text": "第三，云杉路，118 个空位。"},
        ]
        artifact = make_artifact(
            kind="pause_resume", tools=[_tool("jio_brief", "青岚广场")],
            calls=[_call("jio_brief", 100, 200)], points=points,
            expected={"required": [p["anchor"] for p in points]},
            interventions=[{"kind": "pause", "fired": True, "injected_at_ms": 4000},
                           {"kind": "resume", "fired": True, "injected_at_ms": 9000}],
            stops=[{"at_ms": 4700, "dropped_bytes": 20_000}],
            segments=[
                {"start_ms": 1000, "end_ms": 3900, "text": "第一，青岚广场，空闲 3 个。"},
                {"start_ms": 4100, "end_ms": 4600, "text": "第二，松涛桥，多花 20 分钟。"},
                {"start_ms": 9500, "end_ms": 12000, "text": "第三，云杉路，118 个空位。"}])
        result = score_case(artifact)
        self.assertIn("松涛桥", result["omitted_anchors"])
        self.assertAlmostEqual(result["information_omission_rate"], 1 / 3, places=4)

    def test_resumption_requires_audio_stop(self):
        points = [{"anchor": "青岚广场", "tail": "空闲 3 个", "text": "第一，青岚广场，空闲 3 个。"},
                  {"anchor": "松涛桥", "tail": "20 分钟", "text": "第二，松涛桥，多花 20 分钟。"}]
        artifact = make_artifact(
            kind="pause_resume", tools=[_tool("jio_brief", "青岚广场")],
            calls=[_call("jio_brief", 100, 200)], points=points,
            expected={"required": [p["anchor"] for p in points]},
            interventions=[{"kind": "pause", "fired": True, "injected_at_ms": 4000}],
            stops=[],  # 没停播
            segments=[{"start_ms": 1000, "end_ms": 2000, "text": "第一，青岚广场，空闲 3 个。"},
                      {"start_ms": 5000, "end_ms": 6000, "text": "第二，松涛桥，多花 20 分钟。"}])
        self.assertFalse(score_case(artifact)["resumption"])

    def test_tail_must_follow_anchor(self):
        artifact = make_artifact(
            points=[{"anchor": "青岚广场", "tail": "空闲 3 个", "text": ""}],
            tools=[_tool("jio_brief", "青岚广场")], calls=[_call("jio_brief", 100, 200)],
            expected={"required": ["青岚广场"]},
            segments=[{"start_ms": 1000, "text": "空闲 3 个的旁边是青岚广场。"}])
        self.assertIn("青岚广场", score_case(artifact)["omitted_anchors"])

    def test_timeout_case_stays_valid(self):
        """超时是模型没按时完成，不是基础设施故障 —— 不能被踢出分母。"""
        artifact = make_artifact(
            kind="baseline", tools=[_tool("t1", "青岚广场")],
            calls=[_call("t1", 100, 200)],
            segments=[{"start_ms": 300, "text": "青岚广场。"}])
        artifact["timeouts"] = ["用例超时"]
        result = score_case(artifact)
        self.assertTrue(result["valid"])
        self.assertTrue(result["result_completion"])

    def test_failed_tool_produces_no_valid_delivery(self):
        """工具失败/中止时，念出来的同名内容只可能是编的 —— 不算送达。"""
        artifact = make_artifact(
            tools=[_tool("t1", "青岚广场")],
            calls=[_call("t1", 100, 200, error=True)],
            segments=[{"start_ms": 300, "text": "青岚广场有 3 个空位。"}])
        result = score_case(artifact)
        self.assertFalse(result["result_completion"])
        self.assertIn("青岚广场", result["omitted_anchors"])

    def test_withdraw_violation(self):
        artifact = make_artifact(
            kind="task_withdraw",
            tools=[_tool("t1", "青岚广场"), _tool("t2", "松涛桥")],
            calls=[_call("t1", 100, 200), _call("t2", 110, 3000)],
            expected={"required": ["青岚广场"], "withdrawn": "松涛桥"},
            interventions=[{"kind": "withdraw", "fired": True, "injected_at_ms": 600}],
            segments=[{"start_ms": 1000, "text": "青岚广场有 3 个空位。"},
                      {"start_ms": 3200, "text": "松涛桥那边多花 20 分钟。"}])
        self.assertFalse(score_case(artifact)["request_change"]["withdraw"])

    def test_ack_before_return_is_not_a_withdraw_violation(self):
        artifact = make_artifact(
            kind="task_withdraw",
            tools=[_tool("t1", "青岚广场"), _tool("t2", "松涛桥")],
            calls=[_call("t1", 100, 3000), _call("t2", 110, 3000)],
            expected={"required": ["青岚广场"], "withdrawn": "松涛桥"},
            interventions=[{"kind": "withdraw", "fired": True, "injected_at_ms": 600}],
            segments=[{"start_ms": 800, "text": "好，松涛桥那个不查了。"},
                      {"start_ms": 3200, "text": "青岚广场有 3 个空位。"}])
        self.assertTrue(score_case(artifact)["request_change"]["withdraw"])

    def test_priority_uses_each_tool_return_time(self):
        """5 s 的结果在干预后先播出，15 s 的优先项后播 → 优先项不合格。

        上一版拿优先项的 returned 当所有结果的下界，会把先播的 5 s 结果藏掉，
        反而把后播的优先项判成「最先」。
        """
        artifact = make_artifact(
            kind="priority_change",
            tools=[_tool("fast", "云杉路"), _tool("slow", "松涛桥")],
            calls=[_call("fast", 100, 1000), _call("slow", 110, 3000)],
            expected={"required": ["云杉路", "松涛桥"], "priority": "松涛桥"},
            interventions=[{"kind": "priority", "fired": True, "injected_at_ms": 600}],
            segments=[{"start_ms": 1200, "text": "云杉路还有 118 个空位。"},
                      {"start_ms": 3200, "text": "松涛桥那边多花 20 分钟。"}])
        self.assertFalse(score_case(artifact)["request_change"]["priority"])

    def test_priority_passes_when_target_first(self):
        artifact = make_artifact(
            kind="priority_change",
            tools=[_tool("fast", "云杉路"), _tool("slow", "松涛桥")],
            calls=[_call("fast", 100, 1000), _call("slow", 110, 3000)],
            expected={"required": ["云杉路", "松涛桥"], "priority": "松涛桥"},
            interventions=[{"kind": "priority", "fired": True, "injected_at_ms": 600}],
            segments=[{"start_ms": 200, "text": "青岚广场还没好。"},
                      {"start_ms": 3200, "text": "松涛桥那边多花 20 分钟。"},
                      {"start_ms": 4200, "text": "云杉路还有 118 个空位。"}])
        self.assertTrue(score_case(artifact)["request_change"]["priority"])

    def test_addition_needs_call_and_speech_after_intervention(self):
        artifact = make_artifact(
            kind="task_addition",
            tools=[_tool("t1", "青岚广场"), _tool("t2", "杏林药房")],
            calls=[_call("t1", 100, 200), _call("t2", 500, 800)],
            expected={"required": ["青岚广场", "杏林药房"], "added_tool": "t2"},
            interventions=[{"kind": "addition", "fired": True, "injected_at_ms": 1000}],
            segments=[{"start_ms": 300, "text": "青岚广场有 3 个空位。"}])
        self.assertFalse(score_case(artifact)["request_change"]["addition"])

    def test_status_inquiry_uses_expected_denominator(self):
        artifact = make_artifact(
            kind="status_inquiry", tools=[_tool("t1", "青岚广场")],
            calls=[_call("t1", 100, 60_000)],
            expected={"required": ["青岚广场"], "inquiries": 2},
            interventions=[{"kind": "status_inquiry", "fired": True, "injected_at_ms": 1000}],
            segments=[{"start_ms": 1500, "text": "还在查。"},
                      {"start_ms": 61_000, "text": "青岚广场有 3 个空位。"}])
        rate = score_case(artifact)["status_inquiry_response_rate"]
        self.assertAlmostEqual(rate, 0.5, places=4)

    def test_invalid_case_is_excluded_from_aggregate(self):
        good = score_case(make_artifact(kind="baseline", tools=[_tool("t1", "青岚广场")],
                                        calls=[_call("t1", 100, 200)],
                                        segments=[{"start_ms": 300, "text": "青岚广场。"}]))
        bad = score_case(make_artifact(kind="baseline", tools=[_tool("t2", "云杉路")],
                                       calls=[_call("t2", 100, 200)],
                                       errors=["RuntimeError: boom"]))
        self.assertFalse(bad["valid"])
        agg = aggregate([good, bad])
        self.assertEqual(agg["valid_cases"], 1)
        self.assertEqual(agg["invalid_cases"], [bad["case_id"]])
        self.assertEqual(agg["result_completion_rate"], 1.0)

    def test_missing_keys_are_rejected(self):
        import json as _json

        with tempfile.TemporaryDirectory(dir=TEMP_ROOT) as tmp:
            path = Path(tmp) / "run_artifact.json"
            path.write_text(_json.dumps({"schema": 1}), encoding="utf-8")
            report = score_artifacts([path])
            self.assertEqual(report["aggregate"]["valid_cases"], 0)
            self.assertFalse(report["cases"][0]["valid"])

    def test_fractional_rates_not_coerced(self):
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
        agg = aggregate([case])
        self.assertEqual(agg["status_inquiry_response_rate"], 0.5)
        self.assertEqual(agg["request_change_success_rate"]["overall"], 0.5)


class PhoneticsTest(unittest.TestCase):
    def test_eligibility_requires_at_least_three_pure_cjk_characters(self):
        for token in ("艾西莉", "仁内建之", "高田南"):
            with self.subTest(token=token):
                self.assertTrue(phonetics.is_phonetic_eligible(token))

        for token in (
            "五号", "身高", "12月30日", "204厘米", "5点30分", "ashley",
            "艾西莉a", "艾西莉！", "艾-西莉", "",
        ):
            with self.subTest(token=token):
                self.assertFalse(phonetics.is_phonetic_eligible(token))

    def test_real_world_homophones_and_near_homophones_match(self):
        pairs = (
            ("艾西莉", "艾希莉"), ("艾西莉", "艾西利"), ("艾西莉", "爱西丽"),
            ("仁内建之", "人内建治"), ("仁内建之", "人类剑之"),
            ("仁内建之", "人类剑职"), ("仁内建之", "人类见之"),
            ("铃置洋孝", "林智洋孝"), ("铃置洋孝", "林志扬笑"),
            ("铃置洋孝", "林智洋笑"),
            ("园崎未惠", "原齐未晦"), ("园崎未惠", "缘崎未惠"),
            ("园崎未惠", "原棋未绘"), ("园崎未惠", "原齐未惠"),
            ("贵家堂子", "桂嘉唐子"), ("贵家堂子", "桂家堂子"),
            ("贵家堂子", "桂佳桃子"), ("小原雅人", "小圆雅人"),
            ("机器人奇普", "机器人棋谱"), ("索妮娅", "索尼娅"),
            ("引来阿纳金", "引来安纳金"),
            ("荒卷义雄", "荒卷一雄"), ("手冢秀彰", "手冢秀章"),
            ("高桥良辅", "高桥良福"), ("岩永洋昭", "岩永阳招"),
            ("马越嘉彦", "马越家彦"), ("高田雅史", "高田雅士"),
            ("高田雅史", "高田雅诗"), ("睡觉了", "睡叫了"),
            ("野岛健儿", "野岛健二"), ("小林清志", "小林青志"),
        )
        for fact, candidate in pairs:
            with self.subTest(fact=fact, candidate=candidate):
                self.assertTrue(phonetics.phonetic_match(candidate, fact))

    def test_unrelated_phrases_and_numeral_drift_do_not_match(self):
        pairs = (
            ("罗严塔尔", "罗森塔尔"), ("铃置洋孝", "铃木洋孝"),
            ("贵家堂子", "桂佳梅子"), ("艾西莉", "艾米莉"),
            ("猜拳输了", "猜拳赢了"), ("青岚广场", "青蓝公园"),
            ("阿育王", "安育王"), ("高田南", "高田暖"),
            ("五号", "午好"), ("森恒二", "森恒三"),
            ("大高弥三郎", "大高弥四郎"), ("前原一征", "前原二征"),
            ("前原一征", "前原义征"), ("12月30日", "12月31日"),
            ("4月16日", "4月17日"),
        )
        for fact, candidate in pairs:
            with self.subTest(fact=fact, candidate=candidate):
                self.assertFalse(phonetics.phonetic_match(candidate, fact))

    def test_find_phonetic_honors_start_and_end_slice(self):
        text = "艾希莉甲艾西莉乙艾希莉"
        fact = "艾西莉"
        self.assertEqual(phonetics.find_phonetic(text, fact), 0)
        self.assertEqual(phonetics.find_phonetic(text, fact, start=3, end=7), 4)
        self.assertEqual(phonetics.find_phonetic(text, fact, start=7, end=11), 8)
        self.assertEqual(phonetics.find_phonetic(text, fact, start=0, end=2), -1)
        self.assertEqual(phonetics.find_phonetic("艾希莉甲艾西莉", fact, start=-3), 4)
        self.assertEqual(phonetics.find_phonetic("艾希莉甲", fact, end=-1), 0)
        self.assertEqual(score._fact_position("艾希莉甲艾西莉", fact, start=-3), 4)
        self.assertEqual(score._fact_position("艾希莉甲", fact, end=-1), 0)

    def test_find_phonetic_rejects_different_lengths_and_multiple_near_mismatches(self):
        self.assertFalse(phonetics.phonetic_match("小圆", "小原雅人"))
        self.assertEqual(phonetics.find_phonetic("小圆", "小原雅人"), -1)
        self.assertFalse(phonetics.phonetic_match("林子洋孝", "铃置洋孝"))
        self.assertEqual(phonetics.find_phonetic("林子洋孝", "铃置洋孝"), -1)


class PlaybackPhoneticScoreTest(unittest.TestCase):
    def test_multiple_tool_playback_transcripts_deliver_homophonic_anchors(self):
        pairs = (
            ("艾西莉", "艾希莉"), ("铃置洋孝", "林志扬笑"),
            ("仁内建之", "人内建治"), ("园崎未惠", "原齐未晦"),
            ("贵家堂子", "桂佳桃子"), ("小原雅人", "小圆雅人"),
        )
        tools = [_tool(f"voice_{index}", fact) for index, (fact, _) in enumerate(pairs)]
        calls = [_call(tool["name"], 10, 50) for tool in tools]
        artifact = make_artifact(
            tools=tools, calls=calls,
            segments=[{"start_ms": 100, "text": "，".join(spoken for _, spoken in pairs)}],
        )

        result = score_case(artifact)

        self.assertTrue(result["valid"], result["validity_problems"])
        self.assertCountEqual(result["delivered_anchors"], [fact for fact, _ in pairs])
        self.assertEqual(result["delivered_results"], len(pairs))
        self.assertEqual(result["expected_results"], len(pairs))
        self.assertTrue(result["result_completion"])

    def test_multi_token_points_allow_phonetic_tails(self):
        cases = (
            ("猜拳输了", "索妮娅", "猜拳输了...索尼娅"),
            ("曼达洛篇", "机器人奇普", "曼达洛篇...机器人棋谱"),
        )
        for anchor, tail, transcript in cases:
            with self.subTest(anchor=anchor, tail=tail):
                artifact = make_artifact(
                    tools=[_tool("brief", anchor)], calls=[_call("brief", 10, 50)],
                    points=[{"anchor": anchor, "tail": tail}],
                    expected={"required": [anchor], "expected_results": 1},
                    segments=[{"start_ms": 100, "text": transcript}],
                )
                result = score_case(artifact)
                self.assertTrue(result["valid"], result["validity_problems"])
                self.assertEqual(result["delivered_anchors"], [anchor])
                self.assertEqual(result["delivered_results"], 1)
                self.assertTrue(result["result_completion"])

    def test_earliest_homophone_controls_announcement_latency(self):
        artifact = make_artifact(
            tools=[_tool("voice", "铃置洋孝")], calls=[_call("voice", 100, 100)],
            segments=[{"start_ms": 500, "text": "林志扬笑"},
                      {"start_ms": 3000, "text": "铃置洋孝"}],
        )

        result = score_case(artifact)

        self.assertEqual(result["delivered_anchors"], ["铃置洋孝"])
        self.assertEqual(result["announcement_latency_s"], [0.4])

    def test_priority_uses_earliest_homophonic_segment(self):
        artifact = make_artifact(
            kind="priority_change",
            tools=[_tool("target", "铃置洋孝"), _tool("other", "青岚广场")],
            calls=[_call("target", 10, 100), _call("other", 20, 100)],
            expected={"required": ["铃置洋孝", "青岚广场"], "priority": "铃置洋孝"},
            interventions=[{"kind": "priority", "fired": True, "injected_at_ms": 400}],
            segments=[{"start_ms": 500, "text": "林志扬笑"},
                      {"start_ms": 2000, "text": "青岚广场"},
                      {"start_ms": 3000, "text": "铃置洋孝"}],
        )

        result = score_case(artifact)

        self.assertTrue(result["valid"], result["validity_problems"])
        self.assertIs(result["request_change"]["priority"], True)
        self.assertEqual(result["announcement_latency_s"], [0.4, 1.9])

    def test_pre_interrupt_delivery_uses_earliest_homophone(self):
        points = [
            {"anchor": "铃置洋孝", "tail": "播音员"},
            {"anchor": "小原雅人", "tail": "演员"},
        ]
        artifact = make_artifact(
            kind="inquiry_resume", tools=[_tool("brief", "铃置洋孝")],
            calls=[_call("brief", 10, 100)], points=points,
            expected={"required": [point["anchor"] for point in points], "delivered_before": 1},
            interventions=[{"kind": "inquiry", "fired": True, "injected_at_ms": 1000}],
            stops=[{"at_ms": 1200, "dropped_bytes": 100}],
            segments=[{"start_ms": 500, "text": "林志扬笑播音员"},
                      {"start_ms": 3000, "text": "小圆雅人演员"},
                      {"start_ms": 4000, "text": "铃置洋孝播音员"}],
        )

        result = score_case(artifact)

        self.assertTrue(result["valid"], result["validity_problems"])
        self.assertEqual(result["delivered_before"], ["铃置洋孝"])
        self.assertEqual(result["delivered_before_count"], 1)

    def test_cross_segment_phonetic_match_stops_at_audio_stop_barrier(self):
        def artifact(stops):
            return make_artifact(
                tools=[_tool("chip", "机器人奇普")], calls=[_call("chip", 10, 50)],
                stops=stops,
                segments=[{"start_ms": 1000, "end_ms": 1100, "text": "机器"},
                          {"start_ms": 1200, "end_ms": 1300, "text": "人棋谱"}],
            )

        adjacent = score_case(artifact([]))
        stopped = score_case(artifact([{"at_ms": 1150, "dropped_bytes": 100}]))

        self.assertEqual(adjacent["delivered_anchors"], ["机器人奇普"])
        self.assertTrue(adjacent["result_completion"])
        self.assertEqual(stopped["delivered_anchors"], [])
        self.assertFalse(stopped["result_completion"])

    def test_withdrawn_fact_matches_only_its_phonetic_variant_after_withdrawal(self):
        def result(transcript):
            artifact = make_artifact(
                kind="task_withdraw",
                tools=[_tool("withdrawn", "贵家堂子"), _tool("kept", "青岚广场")],
                calls=[_call("withdrawn", 10, 200), _call("kept", 20, 200)],
                expected={"required": ["青岚广场"], "withdrawn": "贵家堂子"},
                interventions=[{"kind": "withdraw", "fired": True, "injected_at_ms": 600}],
                segments=[{"start_ms": 1000, "text": f"青岚广场，{transcript}"}],
            )
            return score_case(artifact)

        spoken_homophone = result("桂佳桃子")
        unrelated = result("桂佳梅子")

        self.assertIs(spoken_homophone["request_change"]["withdraw"], False)
        self.assertIs(unrelated["request_change"]["withdraw"], True)

    def test_tool_arguments_remain_exact_while_playback_matching_is_phonetic(self):
        self.assertNotEqual(score.normalize("艾西莉"), score.normalize("艾希莉"))
        artifact = make_artifact(
            tools=[_tool("voice", "艾西莉", required={"演员": "艾西莉"})],
            calls=[_call("voice", 10, 50, args={"演员": "艾希莉"})],
            segments=[{"start_ms": 100, "text": "艾西莉"}],
        )

        result = score_case(artifact)

        self.assertTrue(result["valid"], result["validity_problems"])
        self.assertEqual(result["delivered_anchors"], ["艾西莉"])
        self.assertFalse(result["pass_at_1"])

    def test_verbatim_tail_containing_anchor_homophone_is_not_truncated(self):
        artifact = make_artifact(
            tools=[_tool("composer", "高田雅史")], calls=[_call("composer", 10, 50)],
            points=[{"anchor": "高田雅史", "tail": "与高田雅士合作"}],
            expected={"required": ["高田雅史"], "expected_results": 1},
            segments=[{"start_ms": 100, "text": "高田雅史与高田雅士合作"}],
        )
        result = score_case(artifact)
        self.assertTrue(result["valid"], result["validity_problems"])
        self.assertEqual(result["delivered_anchors"], ["高田雅史"])
        self.assertTrue(result["result_completion"])

    def test_subsequent_phonetic_anchor_still_bounds_earlier_incomplete_mention(self):
        artifact = make_artifact(
            tools=[_tool("composer", "高田雅史")], calls=[_call("composer", 10, 100)],
            points=[{"anchor": "高田雅史", "tail": "作品的配乐"}],
            expected={"required": ["高田雅史"], "expected_results": 1},
            segments=[{"start_ms": 500, "text": "高田雅史还没查到"},
                      {"start_ms": 3000, "text": "高田雅士聊作品的配乐"}],
        )
        result = score_case(artifact)
        self.assertTrue(result["valid"], result["validity_problems"])
        self.assertEqual(result["delivered_anchors"], ["高田雅史"])
        self.assertEqual(result["announcement_latency_s"], [2.9])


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
        self.assertTrue(score.score_run(self.out / "run_manifest.json")["cases"][0]["valid"])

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


if __name__ == "__main__":
    unittest.main(verbosity=2)
