"""调度层：**纯状态机**，零线程、零 Socket、零 `sleep`。

`TimelineController.step(Tick) -> list[Action]`，调用方把动作翻译成实际副作用。
好处很直接：上一版最难测的时序 bug（90 秒从哪起算、ack 会不会误触发、暂停后
什么时候开始数静默、baseline 会不会提前退出）全部变成「喂假 Tick、断言动作」，
毫秒级跑完，不需要起服务。

它对世界的全部认知来自 `Tick`；对时间的全部认知来自 `tick.now_ms`（相对 `contracts.T0`）。
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Optional

from . import scenarios as scenarios_mod
from .contracts import INTERRUPT_KINDS


@dataclass(frozen=True)
class ToolView:
    name: str
    called_at_ms: Optional[float] = None
    returned_at_ms: Optional[float] = None
    usable: bool = False


@dataclass(frozen=True)
class Tick:
    now_ms: float
    requests_end_ms: Optional[float]
    uplink_idle: bool
    playing: bool
    played_ms_total: float
    #: 已播段 `(start_ms, end_ms)`，媒体时间
    segments: tuple[tuple[float, float], ...] = ()
    tools: tuple[ToolView, ...] = ()
    last_downlink_audio_ms: Optional[float] = None
    #: 最近一次观察到 `audio.stop` 的时刻（设备真的停播了）
    last_stop_ms: Optional[float] = None
    active_window: Optional[tuple[float, float]] = None
    last_played_ms: Optional[float] = None
    pause_start_ms: Optional[float] = None
    pause_end_ms: Optional[float] = None
    pause_had_playback: bool = False
    pause_stop_ms: Optional[float] = None
    #: 服务侧失败（如上游配额 402）；优先于 `no_tool_call`/`done` 成为收尾原因
    service_error: Optional[str] = None


@dataclass(frozen=True)
class Speak:
    kind: str
    text: str
    due_at_ms: float


@dataclass(frozen=True)
class Cut:
    """告诉记录层「在这里切一刀」：此后的音频属于下一段（打断期间的不计入送达）。"""
    reason: str


@dataclass(frozen=True)
class Finish:
    reason: str


Action = Speak | Cut | Finish


class TimelineController:
    def __init__(
        self,
        case: scenarios_mod.Case,
        *,
        delay_scale: float = 1.0,
        quiet_s: float = 8.0,
        settle_ms: float = 300.0,
        min_run_ms: float = 15_000.0,
        no_tool_abort_s: float = 90.0,
    ) -> None:
        self.case = case
        self.delay_scale = max(0.0, float(delay_scale))
        self.quiet_s = quiet_s * 1000.0
        self.settle_ms = settle_ms
        self.min_run_ms = min_run_ms
        #: 参数按秒给，内部一律换算成毫秒（`tick.now_ms` 是毫秒，混用就是 90 ms 超时）
        self.no_tool_abort_ms = no_tool_abort_s * 1000.0
        #: `resume` 只由暂停的计时器放出，不参与通用到点注入
        self._pending: list[scenarios_mod.Intervention] = [
            i for i in case.interventions if i.kind != "resume"
        ]
        self._resume_text: Optional[str] = next(
            (i.text for i in case.interventions if i.kind == "resume"), None)
        self._resume_due_ms: Optional[float] = None
        self._pause_pending = False
        self.pause_stop_observation: Optional[str] = None
        self.observed_pause_stop_ms: Optional[float] = None
        self._quiet_since_ms: Optional[float] = None
        #: `max(3.0, 5.0 × delay_scale)`：缩到 1 秒会把「好，等你」这句应声打断
        self._pause_silence_ms = max(3000.0, case.pause_silence_s * self.delay_scale * 1000.0)
        self._last_change_ms: Optional[float] = None
        self._last_played = 0.0
        self._last_returned = -1
        self._last_audio_ms: Optional[float] = None
        self.finished = False

    # ---------------------------------------------------------------- 观察

    def _tool(self, name: Optional[str]) -> Optional[ToolView]:
        if name is None:
            return None
        return next((t for t in self._tools if t.name == name), None)

    def _quiet(self, tick: Tick) -> bool:
        if tick.playing or not tick.uplink_idle:
            return False
        recent = [at for at in (tick.last_downlink_audio_ms, tick.last_played_ms)
                  if at is not None]
        return not recent or tick.now_ms - max(recent) >= self.settle_ms

    # ---------------------------------------------------------------- 主步

    def step(self, tick: Tick) -> list[Action]:
        self._tools = tick.tools
        if self.finished:
            return []
        actions: list[Action] = []

        # 0) 任何推进都算「有变化」，否则无干预的 baseline 会在开口前被判定安静
        returned = sum(t.usable for t in tick.tools)
        if (tick.played_ms_total - self._last_played > 1.0
                or returned != self._last_returned
                or (tick.last_downlink_audio_ms is not None
                    and tick.last_downlink_audio_ms != self._last_audio_ms)):
            # 音频到达用**它自己的时刻**：否则「12 秒的音频在 20 秒才被看见」
            # 会把安静起点记成 20 秒，收尾永远晚 8 秒。
            # 迟到的媒体观测可能带回更早的时间戳，单调不回退。
            candidate = (tick.last_downlink_audio_ms
                         if tick.last_downlink_audio_ms is not None
                         and tick.last_downlink_audio_ms != self._last_audio_ms
                         else tick.now_ms)
            self._last_change_ms = (candidate if self._last_change_ms is None
                                    else max(self._last_change_ms, candidate))
        self._last_played = tick.played_ms_total
        self._last_returned = returned
        self._last_audio_ms = tick.last_downlink_audio_ms

        # 1) 到点注入
        for item in list(self._pending):
            if tick.requests_end_ms is None or not tick.uplink_idle:
                break
            due = self._due_at(item, tick)
            if due is None or tick.now_ms < due:
                continue
            if item.kind in INTERRUPT_KINDS:
                actions.append(Cut(reason=item.kind))
            actions.append(Speak(kind=item.kind, text=item.text, due_at_ms=due))
            self._pending.remove(item)
            self._last_change_ms = (tick.now_ms if self._last_change_ms is None
                                    else max(self._last_change_ms, tick.now_ms))
            if item.kind == "pause":
                self._pause_pending = True

        if self._pause_pending:
            resumed = self._step_pause(tick)
            if resumed is not None:
                actions.append(resumed)
                self._last_change_ms = (tick.now_ms if self._last_change_ms is None
                                        else max(self._last_change_ms, tick.now_ms))

        # 3) 收尾
        reason = self._finish_reason(tick)
        if reason is not None and not actions:
            self.finished = True
            actions.append(Finish(reason=reason))
        return actions

    def _step_pause(self, tick: Tick) -> Optional[Speak]:
        start = tick.pause_start_ms
        if start is None:
            return None
        if self.observed_pause_stop_ms is None and tick.pause_stop_ms is not None:
            self.pause_stop_observation = "observed"
            self.observed_pause_stop_ms = tick.pause_stop_ms
        if tick.pause_end_ms is None:
            return None
        audio = tick.last_downlink_audio_ms
        during_pause = audio is not None and start <= audio <= tick.pause_end_ms
        if self.pause_stop_observation is None and not tick.pause_had_playback and not during_pause:
            self.pause_stop_observation = "no_downlink"
        if self.pause_stop_observation is None or not self._quiet(tick):
            self._quiet_since_ms = None
            self._resume_due_ms = None
            return None

        latest = max(at for at in (tick.pause_end_ms, tick.last_downlink_audio_ms,
                                   tick.last_played_ms, tick.last_stop_ms) if at is not None)
        if self._quiet_since_ms is None or latest > self._quiet_since_ms:
            self._quiet_since_ms = tick.now_ms
            self._resume_due_ms = tick.now_ms + self._pause_silence_ms
        if tick.now_ms < self._resume_due_ms:
            return None
        due = self._resume_due_ms
        self._resume_due_ms = None
        self._pause_pending = False
        return Speak(kind="resume", text=self._resume_text or "好了，继续说吧。", due_at_ms=due)

    def _due_at(self, item: scenarios_mod.Intervention, tick: Tick) -> Optional[float]:
        if item.trigger == "tool":
            view = self._tool(item.after)
            called = view.called_at_ms if view is not None else None
            if called is None:
                # after=None 表示「第一个被调用的工具」
                firsts = [t.called_at_ms for t in tick.tools if t.called_at_ms is not None]
                if item.after is None and firsts:
                    called = min(firsts)
                else:
                    return None
            return called + item.offset_s * self.delay_scale * 1000.0
        # 只用当前还在播的段，历史完整播报不能触发插话。
        name = item.after or next(iter(self.case.tool_names), None)
        view = self._tool(name)
        if tick.playing and tick.active_window is not None and view and view.usable:
            start, end = tick.active_window
            due = start + item.offset_ms
            if view.returned_at_ms is not None and start >= view.returned_at_ms and end >= due:
                return due
            return None
        # 播报已经播空、切段还没发生时，已完成段可能整段落在最近一次工具返回之后。
        # 只要它几乎够长，就用段尾作为到期点 —— 否则会永远等不到「播到一半」。
        if (not tick.playing and view and view.usable
                and view.returned_at_ms is not None):
            for w_start, w_end in tick.segments:
                if w_start < view.returned_at_ms:
                    continue
                dur = w_end - w_start
                if not 0 < dur < item.offset_ms:
                    continue
                if item.offset_ms - dur > max(2000.0, item.offset_ms * 0.5):
                    continue
                if tick.now_ms >= w_end:
                    return w_end
            return None
        return None

    def _finish_reason(self, tick: Tick) -> Optional[str]:
        if tick.service_error:
            return tick.service_error
        if tick.requests_end_ms is not None:
            called_any = any(t.called_at_ms is not None for t in tick.tools)
            if self.case.tool_names and not called_any and tick.now_ms - tick.requests_end_ms > self.no_tool_abort_ms:
                return "no_tool_call"
        withdrawn = self.case.expected.withdrawn
        ignored = {t.name for t in self.case.tools if withdrawn and withdrawn in t.anchors}
        nothing_left = not self._pending and not self._pause_pending
        all_returned = all(t.usable for t in tick.tools if t.name not in ignored)
        if tick.requests_end_ms is None or not nothing_left or not all_returned:
            return None
        if tick.now_ms < self.min_run_ms:
            return None
        if not self._quiet(tick):
            return None
        # 静默窗要看到**全部**活动：变化点、已播时间、最后一帧下行，
        # 以及所有已返回工具（含撤回后晚返回、没被取消的那个）。
        activity = [self._last_change_ms, tick.last_played_ms,
                    tick.last_downlink_audio_ms]
        activity.extend(t.returned_at_ms for t in tick.tools
                        if t.returned_at_ms is not None)
        latest_activity = max((at for at in activity if at is not None), default=None)
        if latest_activity is None or tick.now_ms - latest_activity < self.quiet_s:
            return None
        return "done"

    # ---------------------------------------------------------------- 观测

    @property
    def pending_kinds(self) -> list[str]:
        return [i.kind for i in self._pending]
