"""回环 mock 工具服务。工具等待和 HTTP 写回在共享状态锁之外。"""
from __future__ import annotations

import json
import threading
import time
from dataclasses import replace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable, Iterable, Optional

from .contracts import ToolCallRecord, select_tool_attempt, tool_attempt_usable

from .scenarios import MockTool


class JioToolServer:
    """进程内持有的工具实现 + 调用台账。HTTP 只是它的一层壳。

    调用记录保留原始单调时钟，读出记录时换算到调用方指定的原点。
    """

    def __init__(self, tools: Iterable[MockTool], *, start: Optional[float] = None,
                 delay_scale: float = 1.0, lock: Optional[threading.RLock] = None,
                 clock: Callable[[], float] = time.monotonic) -> None:
        self._tools = {t.name: t for t in tools}
        self._lock = lock or threading.RLock()
        self._changed = threading.Condition(self._lock)
        self._clock = clock
        self._calls: list[ToolCallRecord] = []
        self._stop = threading.Event()
        with self._lock:
            self._t0 = self._clock() if start is None else start
        #: `--delay-scale` 必须一路传到这里 —— 只缩干预偏移、不缩工具时长，
        #: 干预就会落在工具已经返回之后（缩时冒烟直接失效）
        self._delay_scale = max(0.0, float(delay_scale))

    # ---------------------------------------------------------------- 时钟

    def now_ms(self) -> float:
        """相对**本服务构造时刻**的毫秒数。相对 T0 的换算在 `RunState` 里做。"""
        return (self._clock() - self._t0) * 1000.0

    def calls_raw(self, *, origin: Optional[float] = None) -> list[dict[str, Any]]:
        with self._lock:
            return [c.as_dict(origin=self._t0 if origin is None else origin) for c in self._calls]

    # ---------------------------------------------------------------- 工具表

    def tools_payload(self) -> dict[str, Any]:
        return {
            "tools": [
                {
                    "name": t.name,
                    "description": t.description,
                    "inputSchema": {
                        "type": "object",
                        "properties": {k: {"type": "string"} for k in t.required_args},
                        "required": list(t.required_args),
                    },
                }
                for t in self._tools.values()
            ]
        }

    # ---------------------------------------------------------------- 调用

    def call(self, name: str, arguments: dict[str, Any], *,
             send: Optional[Callable[[dict[str, Any]], None]] = None) -> tuple[dict[str, Any], int]:
        tool = self._tools.get(name)
        with self._lock:
            index = len(self._calls)
            record = ToolCallRecord(seq=index + 1, name=name, args=dict(arguments),
                                    called_at=self._clock())
            self._calls.append(record)

        interrupted = self._stop.wait(tool.delay_s * self._delay_scale if tool else 0.0)
        if interrupted:
            content = "服务正在停止，调用被中断"
        elif tool is None:
            content = f"错误：没有名为 {name} 的工具"
        else:
            content = tool.result
        result = {"content": content, "isError": interrupted or tool is None}

        written = False
        try:
            if send is not None:
                send(result)
            written = True
        except OSError:
            pass
        finally:
            with self._changed:
                self._calls[index] = replace(
                    record, returned_at=self._clock(), content=content,
                    error=tool is None, aborted=interrupted or not written or self._stop.is_set(),
                )
                self._changed.notify_all()
        return result, record.seq

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            calls = self.calls_raw()
            chosen = {name: select_tool_attempt(calls, name) for name in self._tools}
            return {
                "now_ms": self.now_ms(),
                "tools": [{"name": t.name, "delay_s": t.delay_s, "anchors": list(t.anchors)}
                          for t in self._tools.values()],
                "calls": calls,
                "first_call_at_ms": {
                    name: next((c["called_at_ms"] for c in calls if c["name"] == name), None)
                    for name in self._tools
                },
                "first_return_at_ms": {
                    name: call["returned_at_ms"] if tool_attempt_usable(call) else None
                    for name, call in chosen.items()
                },
            }

    def stop(self, timeout: float = 5.0) -> None:
        with self._changed:
            self._stop.set()
            if not self._changed.wait_for(
                lambda: all(c.returned_at is not None for c in self._calls), timeout
            ):
                raise TimeoutError("Mock HTTP 在途调用未退出")


def make_server(
    tool_server: JioToolServer,
    host: str = "127.0.0.1",
    port: int = 0,
) -> ThreadingHTTPServer:
    """起一个后台线程的 HTTP 服务；端口 0 = 让内核分配。"""

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def setup(self) -> None:
            self.request.settimeout(4.0)
            super().setup()

        def log_message(self, fmt: str, *args: Any) -> None:  # noqa: A003
            # 一句一行会把 60 秒的场景刷成几千行；runner 有自己的事件流
            return

        def _send(self, status: int, payload: Any) -> None:
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self) -> None:  # noqa: N802
            if self.path == "/health":
                self._send(200, {"ok": True, "calls": len(tool_server.snapshot()["calls"])})
            elif self.path == "/tools":
                self._send(200, tool_server.tools_payload())
            elif self.path == "/trace":
                self._send(200, tool_server.snapshot())
            else:
                self._send(404, {"error": f"未知路径 {self.path}"})

        def do_POST(self) -> None:  # noqa: N802
            if self.path != "/call":
                self._send(404, {"error": f"未知路径 {self.path}"})
                return
            length = int(self.headers.get("Content-Length") or "0")
            raw = self.rfile.read(length) or b"{}"
            try:
                payload = json.loads(raw)
                name = str(payload["name"])
                arguments = payload.get("arguments") or {}
                if not isinstance(arguments, dict):
                    raise ValueError("arguments 必须是对象")
            except Exception as exc:  # noqa: BLE001 —— 坏请求要让模型看见
                self._send(200, {"content": f"错误：{exc}", "isError": True})
                return
            tool_server.call(name, arguments, send=lambda result: self._send(200, result))

    server = ThreadingHTTPServer((host, port), Handler)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, name="jio-tool-server", daemon=True).start()
    return server
