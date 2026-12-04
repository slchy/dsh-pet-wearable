"""Wire v2 客户端：5 字节头 + 20 ms/640 B 的按墙钟上行。

不 import `bench/tau2/harness_adapter.py`（它依赖 tau2 包），但常量与节拍与它一致：

```
[type:u8][len:u32 LE][payload]
上行 Audio=1 / Hello=6      下行 Audio=1 / Control=2 / Call=3 / Welcome=4 / Pong=5
上行 16 kHz mono PCM16，一帧 640 B = 20 ms；下行 24 kHz mono PCM16
```

上行是**连续**的：没有用户语音时推静音。真机就是这么干的（设备一直在推流），
间歇性断流会让服务端的能量门 / 判停看到不存在的"用户走了"。
"""
from __future__ import annotations

from collections import deque
import json
import socket
import struct
import threading
import time
from dataclasses import dataclass
from typing import Any, Callable, Optional

HEADER = 5
UP_AUDIO = 1
UP_HELLO = 6
DOWN_AUDIO = 1
DOWN_CONTROL = 2
DOWN_CALL = 3
DOWN_WELCOME = 4
DOWN_PONG = 5

CHUNK_BYTES = 640
CHUNK_MS = 20
UPLINK_RATE = 16_000

CAPABILITIES: dict[str, Any] = {
    "audioIn": "pcm16",
    "capture": {},
    "presence": False,
    "power": False,
    "summon": False,
    "listenStart": False,
    "played": False,
    "ignorePhrases": [],
}

SILENCE = b"\x00" * CHUNK_BYTES


def encode_frame(kind: int, payload: bytes) -> bytes:
    return struct.pack("<BI", kind, len(payload)) + payload


class FrameDecoder:
    """增量解帧；一次 recv 可能给半帧，也可能给三帧。"""

    def __init__(self) -> None:
        self._buf = bytearray()

    def feed(self, chunk: bytes) -> list[tuple[int, bytes]]:
        self._buf.extend(chunk)
        out: list[tuple[int, bytes]] = []
        while len(self._buf) >= HEADER:
            kind, length = struct.unpack("<BI", bytes(self._buf[:HEADER]))
            end = HEADER + length
            if len(self._buf) < end:
                break
            out.append((kind, bytes(self._buf[HEADER:end])))
            del self._buf[:end]
        return out


class WireClient:
    """帧按解码顺序进入运行态。Socket I/O 在状态锁之外。"""

    def __init__(self, host: str = "127.0.0.1", port: int = 0, *,
                 on_frame: Callable[[int, bytes], None],
                 on_failure: Callable[[str], None],
                 lock: threading.RLock) -> None:
        self.host = host
        self.port = port
        self._on_frame = on_frame
        self._on_failure = on_failure
        self._lock = lock
        self._sock: Optional[socket.socket] = None
        self._reader: Optional[threading.Thread] = None
        self._ready = threading.Event()
        self._closing = False
        self._welcomed = False
        self._failure: Optional[str] = None

    def connect(self, *, welcome_timeout: float = 45.0) -> None:
        self._sock = socket.create_connection((self.host, self.port), timeout=15.0)
        self._sock.settimeout(None)
        self._sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        self._reader = threading.Thread(target=self._read_loop, args=(self._sock,),
                                        name="jio-wire-reader", daemon=True)
        self._reader.start()
        hello = {"proto": 2, "deviceId": "jio-bench", "capabilities": CAPABILITIES}
        try:
            self.send(UP_HELLO, json.dumps(hello).encode("utf-8"))
        except OSError as exc:
            self.fail(f"Wire Hello 发送失败：{exc}")
        if not self._ready.wait(welcome_timeout):
            raise TimeoutError(f"{welcome_timeout:g}s 内没收到 Welcome")
        with self._lock:
            if self._failure is not None:
                raise ConnectionError(self._failure)

    def close(self) -> None:
        with self._lock:
            self._closing = True
            sock, self._sock = self._sock, None
        if sock is not None:
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            finally:
                sock.close()
        if self._reader is not None:
            self._reader.join(timeout=2.0)
            if self._reader.is_alive():
                raise RuntimeError("Wire reader 未退出")

    def send(self, kind: int, payload: bytes) -> None:
        # Hello 由 connect 同步发送，此后只有上行线程写 socket。
        sock = self._sock
        if sock is None:
            raise ConnectionError("Wire 未连接")
        sock.sendall(encode_frame(kind, payload))

    def fail(self, reason: str) -> None:
        with self._lock:
            if not self._closing and self._failure is None:
                self._failure = reason
                self._on_failure(reason)
                self._ready.set()

    def _read_loop(self, sock: socket.socket) -> None:
        decoder = FrameDecoder()
        try:
            while chunk := sock.recv(65536):
                frames = decoder.feed(chunk)
                with self._lock:
                    if self._closing:
                        return
                    for kind, payload in frames:
                        self._on_frame(kind, payload)
                        if kind == DOWN_WELCOME:
                            self._welcomed = True
                    # 先提交整批帧，再放行等待握手的线程。
                    if self._welcomed:
                        self._ready.set()
            self.fail("Wire 远端 EOF")
        except Exception as exc:
            self.fail(f"Wire 读线程失败：{exc}")


@dataclass
class Transmission:
    """仅在共享锁内更新，发送线程退出后可直接读取。"""

    started_at: Optional[float] = None
    ended_at: Optional[float] = None


@dataclass
class QueuedAudio:
    pcm: bytes
    transmission: Transmission
    on_start: Optional[Callable[[float], None]] = None
    offset: int = 0


class UplinkPacer:
    """每 20 ms 推一帧。语音发送边界由实际 socket 写入提交。"""

    def __init__(self, client: WireClient, *, clock: Callable[[], float] = time.monotonic,
                 lock: Optional[threading.RLock] = None) -> None:
        self._client = client
        self._clock = clock
        self._lock = lock or threading.RLock()
        self._queue: deque[QueuedAudio] = deque()
        self._closing = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self.failed = False

    def start(self) -> None:
        self._thread = threading.Thread(target=self._run, name="jio-uplink", daemon=True)
        self._thread.start()

    def speak(self, pcm: bytes, *, on_start: Optional[Callable[[float], None]] = None) -> Transmission:
        sent = Transmission()
        if pcm:
            with self._lock:
                self._queue.append(QueuedAudio(pcm, sent, on_start))
        return sent

    def is_idle(self) -> bool:
        with self._lock:
            return not self.failed and not self._queue

    def stop(self) -> None:
        self._closing.set()

    def join(self) -> None:
        if self._thread is not None and self._thread.ident is not None:
            self._thread.join(timeout=2.0)
            if self._thread.is_alive():
                raise RuntimeError("上行发送线程未退出")

    def _run(self) -> None:
        next_at = self._clock()
        while not self._closing.is_set():
            with self._lock:
                if self._closing.is_set():
                    return
                item = self._queue[0] if self._queue else None
                chunk = item.pcm[item.offset:item.offset + CHUNK_BYTES] if item else SILENCE
                started = self._clock()
                if item and item.offset == 0 and item.on_start:
                    item.on_start(started)
            try:
                self._client.send(UP_AUDIO, chunk.ljust(CHUNK_BYTES, b"\x00"))
            except OSError as exc:
                with self._lock:
                    self.failed = True
                    self._client.fail(f"Wire 上行发送失败：{exc}")
                return
            with self._lock:
                if item:
                    if item.offset == 0:
                        item.transmission.started_at = started
                    item.offset += len(chunk)
                    if item.offset == len(item.pcm):
                        item.transmission.ended_at = self._clock()
                        self._queue.popleft()
            next_at = max(next_at + CHUNK_MS / 1000.0, self._clock())
            self._closing.wait(max(0.0, next_at - self._clock()))
