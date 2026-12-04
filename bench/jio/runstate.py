"""运行态在一把构造期共享锁内提交 Wire、上行、工具和调度事件。"""
from __future__ import annotations

import json
import threading
import time
from typing import Any, Callable, Optional

from . import contracts
from .mock_tool_server import JioToolServer
from .playback_recorder import PlaybackRecorder
from .scenarios import Case
from .timeline import Action, Cut, Speak, Tick, TimelineController, ToolView
from .wire import (
    DOWN_AUDIO, DOWN_CALL, DOWN_CONTROL, DOWN_WELCOME,
    Transmission, UplinkPacer, WireClient,
)


class RunState:
    def __init__(self, case: Case, *, delay_scale: float,
                 clock: Callable[[], float] = time.monotonic) -> None:
        self.case = case
        self.clock = clock
        self.lock = threading.RLock()
        self.tools = JioToolServer(case.tools, delay_scale=delay_scale, lock=self.lock, clock=clock)
        self.recorder = PlaybackRecorder(None, lock=self.lock, clock=clock)
        self.t0: Optional[float] = None
        self.failure: Optional[str] = None
        self.failure_at_ms: Optional[float] = None
        self.controls: list[dict[str, Any]] = []
        self.requests: list[tuple[str, str, Transmission]] = []
        self.interventions: list[tuple[Speak, Transmission]] = []
        self._pause_send: Optional[Transmission] = None
        self._pause_had_playback = False
        self._addition_send: Optional[Transmission] = None

    def bind(self, port: int) -> tuple[WireClient, UplinkPacer]:
        client = WireClient("127.0.0.1", port, on_frame=self.on_frame,
                            on_failure=self.on_failure, lock=self.lock)
        self.pacer = UplinkPacer(client, lock=self.lock, clock=self.clock)
        return client, self.pacer

    def to_ms(self, at: Optional[float]) -> Optional[float]:
        return None if at is None or self.t0 is None else (at - self.t0) * 1000.0

    def on_frame(self, kind: int, payload: bytes) -> None:
        with self.lock:
            at = self.clock()
            if kind == DOWN_WELCOME:
                if json.loads(payload).get("proto") != 2:
                    raise ConnectionError("Wire Welcome 协议版本无效")
                if self.t0 is None:
                    self.t0 = at
                    self.recorder.welcome(at)
            elif kind in (DOWN_AUDIO, DOWN_CALL, DOWN_CONTROL) and self.t0 is None:
                raise ConnectionError("Wire 媒体或控制帧先于 Welcome")
            elif kind == DOWN_AUDIO:
                self.recorder.push(payload, at=at)
            elif kind == DOWN_CALL:
                call = json.loads(payload)
                if call.get("op") == "audio.stop":
                    self.recorder.stop(at=at)
            elif kind == DOWN_CONTROL:
                self.controls.append({"at_ms": self.to_ms(at),
                                      "payload": payload.decode("utf-8", "replace")})

    def on_failure(self, reason: str) -> None:
        with self.lock:
            if self.failure is None:
                self.failure = reason
                self.failure_at_ms = self.to_ms(self.clock())

    def enqueue_requests(self, audio: dict[str, bytes], gap: bytes) -> None:
        with self.lock:
            for request in self.case.requests:
                sent = self.pacer.speak(audio[request.text])
                self.requests.append((request.text, request.tool, sent))
                self.pacer.speak(gap)

    def _record_pause_start(self, at: float) -> None:
        self._pause_had_playback = self.recorder.is_playing(at=at)

    def tool_trace(self) -> list[dict[str, Any]]:
        with self.lock:
            return self.tools.calls_raw(origin=self.t0)

    def step_tick(self, controller: TimelineController,
                  audio: dict[str, bytes]) -> tuple[Tick, tuple[Action, ...]]:
        with self.lock:
            if self.failure is not None:
                raise ConnectionError(self.failure)
            if self.t0 is None:
                raise RuntimeError("调度先于 Wire Welcome")
            now = self.clock()
            self.recorder.maybe_cut(at=now)
            play = self.recorder.snapshot(at=now)
            calls = self.tool_trace()
            tools = []
            for name in self.case.tool_names:
                after = None
                if name == self.case.expected.added_tool and self._addition_send:
                    after = self.to_ms(self._addition_send.ended_at)
                attempt = contracts.select_tool_attempt(calls, name, not_before_ms=after)
                usable = contracts.tool_attempt_usable(attempt)
                tools.append(ToolView(
                    name=name,
                    called_at_ms=attempt["called_at_ms"] if attempt else None,
                    returned_at_ms=attempt["returned_at_ms"] if usable else None,
                    usable=usable,
                ))
            pause = self._pause_send
            pause_start = self.to_ms(pause.started_at) if pause else None
            pause_stop = (next((s["at_ms"] for s in self.recorder.stops
                               if s["at_ms"] >= pause_start), None)
                          if pause_start is not None else None)
            tick = Tick(
                now_ms=self.to_ms(now),
                requests_end_ms=self.to_ms(self.requests[-1][2].ended_at) if self.requests else 0.0,
                uplink_idle=self.pacer.is_idle(),
                playing=play["playing"],
                played_ms_total=play["played_ms"],
                segments=play["windows"],
                tools=tuple(tools),
                last_downlink_audio_ms=play["last_push_ms"],
                last_stop_ms=play["last_stop_ms"],
                active_window=play["active_window"],
                last_played_ms=play["last_played_ms"],
                pause_start_ms=pause_start,
                pause_end_ms=self.to_ms(pause.ended_at) if pause else None,
                pause_had_playback=self._pause_had_playback,
                pause_stop_ms=pause_stop,
            )
            if tick.now_ms >= self.case.timeout_s * 1000.0:
                return tick, ()
            actions = tuple(controller.step(tick))
            for action in actions:
                if isinstance(action, Cut):
                    self.recorder.cut(at=now, reason=action.reason)
                elif isinstance(action, Speak):
                    on_start = self._record_pause_start if action.kind == "pause" else None
                    sent = self.pacer.speak(audio[action.text], on_start=on_start)
                    self.interventions.append((action, sent))
                    if action.kind == "pause":
                        self._pause_send = sent
                    elif action.kind == "addition":
                        self._addition_send = sent
            return tick, actions

    def finalize_playback(self) -> None:
        with self.lock:
            try:
                self.recorder.cut(at=self.clock(), reason="final")
            finally:
                self.recorder.discard_pending()
