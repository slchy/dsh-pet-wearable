"""设备播放游标和已播 PCM。时间戳在共享锁内采样。"""
from __future__ import annotations

import threading
import time
from typing import Any, Callable, Optional

from .contracts import PlayedSegment

DOWNLINK_RATE = 24_000
BYTES_PER_MS = DOWNLINK_RATE * 2 / 1000.0      # 48.0
BYTES_PER_SECOND = DOWNLINK_RATE * 2           # 48_000
#: 缓冲播空到新帧到达之间的空隙超过这么久，就先切段（不把空隙算进同一段）
GAP_CUT_S = 0.15


class PlaybackRecorder:
    """从「下行收到」到「真的播出去」的唯一真相源。"""

    def __init__(self, origin: Optional[float], *, clock: Optional[Callable[[], float]] = None,
                 lock: Optional[threading.RLock] = None) -> None:
        self.origin = origin
        self._clock = clock or time.monotonic
        #: 运行态可以注入**同一把**锁，让播放/上行/工具三个视图同拍
        self._lock = lock or threading.RLock()
        self._pending = bytearray()
        #: 奇数长度的尾巴：进出永远 2 字节对齐，绝不切出半个采样
        self._carry = b""
        self._play_from: Optional[float] = None
        self._played_total = 0
        self._dropped_total = 0
        self._cur = bytearray()
        self._cur_start_wall: Optional[float] = None
        self._cur_drained = False
        self._drained_at: Optional[float] = None
        self._segments: list[PlayedSegment] = []
        self._stops: list[dict[str, float]] = []
        self._last_push_wall: Optional[float] = None
        self._last_played_wall: Optional[float] = None

    def welcome(self, at: float) -> None:
        with self._lock:
            if self.origin is None:
                self.origin = at

    # ---------------------------------------------------------------- 内部

    def _ms(self, wall: float) -> float:
        assert self.origin is not None
        return (wall - self.origin) * 1000.0

    def _advance_locked(self, now: float) -> None:
        if self._play_from is None:
            return
        if len(self._pending) < 2:
            self._pending.clear()
            self._play_from = None
            return
        elapsed = now - self._play_from
        if elapsed <= 0:
            return
        consumable = int(elapsed * BYTES_PER_SECOND) & ~1
        if consumable <= 0:
            return
        take = min(consumable, len(self._pending)) & ~1
        if take <= 0:
            return
        if not self._cur:
            self._cur_start_wall = self._play_from
        self._cur.extend(self._pending[:take])
        del self._pending[:take]
        self._played_total += take
        self._last_played_wall = self._play_from + take / BYTES_PER_SECOND
        if self._pending:
            self._cur_drained = False
            self._play_from = self._last_played_wall
        else:
            self._drained_at = self._last_played_wall
            self._cur_drained = True
            self._play_from = None

    def _close_locked(self, *, truncated: bool = False) -> Optional[PlayedSegment]:
        self._cur_drained = False
        if not self._cur or self._cur_start_wall is None:
            self._cur = bytearray()
            self._cur_start_wall = None
            return None
        start_ms = self._ms(self._cur_start_wall)
        # 媒体时间：不包含切段时的那段静默
        end_ms = start_ms + len(self._cur) / BYTES_PER_MS
        assert self._last_played_wall is not None
        segment = PlayedSegment(index=len(self._segments), start_ms=start_ms,
                                end_ms=end_ms, pcm=bytes(self._cur), truncated=truncated,
                                played_until_ms=self._ms(self._last_played_wall))
        self._segments.append(segment)
        self._cur = bytearray()
        self._cur_start_wall = None
        self._drained_at = None
        return segment

    # ---------------------------------------------------------------- 外部

    def push(self, pcm: bytes, *, at: Optional[float] = None) -> None:
        if not pcm:
            return
        with self._lock:
            now = self._clock() if at is None else at
            self._last_push_wall = now
            data = self._carry + pcm if self._carry else pcm
            if len(data) % 2:
                self._carry = data[-1:]
                data = data[:-1]
            else:
                self._carry = b""
            self._advance_locked(now)
            if not data:
                return
            if not self._pending:
                # 上一段已经播完、中间有明显空隙：先切段，别让新帧把空隙吞进同一段
                if (self._cur and self._drained_at is not None
                        and (now - self._drained_at) >= GAP_CUT_S):
                    self._close_locked()
                self._play_from = now
            self._pending.extend(data)
            self._drained_at = None

    def cut(self, *, at: Optional[float] = None, reason: str = "") -> Optional[PlayedSegment]:
        with self._lock:
            now = self._clock() if at is None else at
            self._advance_locked(now)
            return self._close_locked(
                truncated=(reason == "final") and (not self._cur_drained) and bool(self._pending))

    def maybe_cut(self, *, at: Optional[float] = None, idle_s: float = GAP_CUT_S) -> Optional[PlayedSegment]:
        """播空满静默阈值就收段，与下一帧到达时使用同一个边界。"""
        with self._lock:
            now = self._clock() if at is None else at
            self._advance_locked(now)
            if self._drained_at is not None and now - self._drained_at >= idle_s:
                return self._close_locked()
            return None

    def stop(self, *, at: Optional[float] = None) -> int:
        """`audio.stop`：一把锁内「推进 → 收段 → 丢未播」。返回丢掉的字节数。"""
        with self._lock:
            now = self._clock() if at is None else at
            self._advance_locked(now)
            dropped = len(self._pending) + len(self._carry)
            self._close_locked(truncated=(not self._cur_drained) and bool(dropped))
            self._drained_at = None
            self._pending.clear()
            self._carry = b""
            self._play_from = None
            self._dropped_total += dropped
            self._stops.append({"at_ms": self._ms(now), "dropped_bytes": dropped})
            return dropped

    def played_ms(self, *, at: Optional[float] = None) -> float:
        with self._lock:
            now = self._clock() if at is None else at
            self._advance_locked(now)
            return self._played_total / BYTES_PER_MS

    def played_bytes(self, *, at: Optional[float] = None) -> int:
        with self._lock:
            now = self._clock() if at is None else at
            self._advance_locked(now)
            return self._played_total

    def is_playing(self, *, at: Optional[float] = None) -> bool:
        with self._lock:
            now = self._clock() if at is None else at
            self._advance_locked(now)
            return bool(self._pending)

    def snapshot(self, *, at: Optional[float] = None) -> dict[str, Any]:
        """**一把锁**里取这个 tick 的全部播放态（多次分别读会读到撕裂的状态）。"""
        with self._lock:
            now = self._clock() if at is None else at
            self._advance_locked(now)
            windows = [(s.start_ms, s.end_ms) for s in self._segments]
            if self._cur and self._cur_start_wall is not None:
                start = self._ms(self._cur_start_wall)
                windows.append((start, start + len(self._cur) / BYTES_PER_MS))
            return {
                "played_ms": self._played_total / BYTES_PER_MS,
                "playing": bool(self._pending),
                "active_window": ((self._ms(self._cur_start_wall),
                                   self._ms(self._cur_start_wall) + len(self._cur) / BYTES_PER_MS)
                                  if self._pending and self._cur_start_wall is not None else None),
                "last_played_ms": (None if self._last_played_wall is None
                                   else self._ms(self._last_played_wall)),
                "windows": tuple(windows),
                "last_push_ms": None if self._last_push_wall is None
                else self._ms(self._last_push_wall),
                "last_stop_ms": self._stops[-1]["at_ms"] if self._stops else None,
            }

    # ---------------------------------------------------------------- 只读视图

    @property
    def segments(self) -> list[PlayedSegment]:
        with self._lock:
            return list(self._segments)

    @property
    def stops(self) -> list[dict[str, float]]:
        with self._lock:
            return list(self._stops)

    @property
    def dropped_bytes(self) -> int:
        with self._lock:
            return self._dropped_total

    def segment_windows(self) -> tuple[tuple[float, float], ...]:
        """已完成的段 `(start_ms, end_ms)`。"""
        with self._lock:
            return tuple((s.start_ms, s.end_ms) for s in self._segments)

    def windows_with_live(self, *, at: Optional[float] = None) -> tuple[tuple[float, float], ...]:
        """已完成段 + **正在播、尚未切段**的那一截。

        连续播报会一口气播十几秒都不切段；只数已完成段的话，播报期触发器永远
        看不到「已播 3.5 秒」，只能等播完静默才插话 —— 那测的就不是「播到一半打断」了。
        """
        with self._lock:
            now = self._clock() if at is None else at
            self._advance_locked(now)
            windows = [(s.start_ms, s.end_ms) for s in self._segments]
            if self._cur and self._cur_start_wall is not None:
                start = self._ms(self._cur_start_wall)
                windows.append((start, start + len(self._cur) / BYTES_PER_MS))
            return tuple(windows)

    def last_push_ms(self) -> Optional[float]:
        """最后一帧下行音频到达的时间（相对 T0），用于判「安静」。"""
        with self._lock:
            return None if self._last_push_wall is None else self._ms(self._last_push_wall)

    def discard_pending(self) -> int:
        """收尾时丢掉还没播的尾巴（不记 `audio.stop`，那不是设备发来的）。"""
        with self._lock:
            self._cur_drained = False
            dropped = len(self._pending) + len(self._carry)
            self._pending.clear()
            self._carry = b""
            self._play_from = None
            self._cur = bytearray()
            self._cur_start_wall = None
            self._drained_at = None
            self._dropped_total += dropped
            return dropped

    def played_since(self, anchor_ms: float) -> float:
        """锚点**之后**起播的（含正在播的）一共播了多久。**不推进时钟**。"""
        with self._lock:
            windows = [(s.start_ms, s.end_ms) for s in self._segments]
            if self._cur and self._cur_start_wall is not None:
                start = self._ms(self._cur_start_wall)
                windows.append((start, start + len(self._cur) / BYTES_PER_MS))
            return sum(end - start for start, end in windows if start >= anchor_ms)
