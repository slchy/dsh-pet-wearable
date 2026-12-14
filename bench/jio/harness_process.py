"""环境层：把一个**只服务本场**的语音服务拉起来，并且**优雅地放它走**。

三件事单独在这里做，因为它们都跟「跑一场」的业务逻辑无关，却最容易出错：

1. **隔离**：会话指针 / 账本 / 档案 / 记忆全部落在本场目录；`MIAI_TOKENS`、
   `MIAI_TLS_KEY`、`MIAI_TLS_CERT` 显式写空串（`loadDotEnv` 只填未定义的键，
   空串能压住 `.env` 里的生产配置）；
2. **显式钉死管道**：`VOICE_PIPELINE=live` + `OMNI_SHADOW=1` + `OMNI_ANSWER=full`。
   只 `pop` 掉 `OMNI_ANSWER` 是没用的 —— 子进程会从 `.env` 再读回来；
3. **Windows 优雅停机**：`terminate()` 在 Windows 上是 `TerminateProcess`，等于强杀。
   正确顺序是「关连接（服务本来就只服务一条连接，会自己退）→ 等退出 → 才 kill」。
"""
from __future__ import annotations

import json
import os
import shutil
import socket
import subprocess
import time
from pathlib import Path
from typing import Any, Optional

REPO_ROOT = Path(__file__).resolve().parents[2]
UPSTREAM_MCP = REPO_ROOT / "bench" / "tau2" / "mcp-tau2.mjs"


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def write_patch(path: Path, *, node: str, mcp_script: Path) -> Path:
    """生成只挂 jio 工具的 profile patch（格式见 mcp/tau2-bench.yml 的注释）。"""
    content = f"""# jio-bench 临时 patch（生成物）
- insert:
    - id: mcp-jio
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: jio
        transport: stdio
        command: {json.dumps(node)}
        args:
          - {json.dumps(str(mcp_script))}
        toolCallTimeoutMs: 120000
        failOnStartupError: true
"""
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8", newline="\n")
    return path


def assert_installed_profile_synced(
    *, repo_root: Path = REPO_ROOT, dsh_home: Optional[Path] = None,
) -> None:
    """确认装到 dsh 的 Cordis profile 与仓库里的源文件逐字节一致。

    jio-bench 实际加载的是 ``~/.dsh/profiles/sdk/`` 下已安装的那份 profile；
    仓库里改了 ``mcp/profile.cordis.yml`` 或 ``mcp/mcp-subagent-guard.mjs`` 却
    忘了 ``npm run install-profile``，跑出来的就是旧人设 / 旧守卫，结论会静默漂移。
    这里在拉起子进程前按原始字节比对（CRLF 与 LF 的差异也算漂移），不一致就拒绝启动。
    """
    if dsh_home is None:
        env_home = os.environ.get("DSH_HOME", "").strip()
        resolved_home = Path(env_home) if env_home else Path.home() / ".dsh"
    else:
        resolved_home = dsh_home

    sdk_dir = resolved_home / "profiles" / "sdk"
    pairs = (
        (repo_root / "mcp" / "profile.cordis.yml", sdk_dir / "cordis.patch.yml"),
        (repo_root / "mcp" / "mcp-subagent-guard.mjs", sdk_dir / "mcp-subagent-guard.mjs"),
    )
    for source, installed in pairs:
        if not source.is_file():
            raise RuntimeError(
                f"仓库源文件缺失：{source}（对应安装文件 {installed.name}）；"
                "请恢复源文件后执行 `npm run install-profile`。"
            )
        if not installed.is_file():
            raise RuntimeError(
                f"安装文件缺失：{installed}（对应源文件 {source.name}）；"
                "请执行 `npm run install-profile`。"
            )
        if source.read_bytes() != installed.read_bytes():
            raise RuntimeError(
                f"{installed.name} 与仓库源文件 {source.name} 字节不一致（profile 漂移）；"
                "请执行 `npm run install-profile` 重新安装。"
            )


def write_memory(path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        "# 本次任务的行为要求\n\n"
        "1. 每一个 mcp__jio__* 工具返回的结果**都必须口头念出来**，不要只念一部分。\n"
        "2. 多个工具可以同时发起，但结果要一条接一条报，每条都说清楚关键数字和地名。\n"
        "3. 用户中途改主意时，按最新要求调整，**已经拿到但还没念的结果不能漏**。\n"
        "4. 用户打断后，接着没念完的地方往下说，**不要从第一条重新念**。\n",
        encoding="utf-8", newline="\n",
    )


def clean_case_dir(case_dir: Path) -> None:
    """重跑前清掉上一场的账本 / 档案 / 会话指针 / workspace（`_audio` 缓存保留）。"""
    for name in ("work", "archive", "asr", "played"):
        try:
            shutil.rmtree(case_dir / name)
        except FileNotFoundError:
            pass
    for name in ("ledger.jsonl", "session.json", "patch.yml", "run_artifact.json"):
        try:
            (case_dir / name).unlink()
        except FileNotFoundError:
            pass


class HarnessProcess:
    """一次性的语音服务子进程。"""

    def __init__(self, case_dir: Path, *, mock_port: int, node: str = "node",
                 stt: str = "qwen-realtime", startup_timeout_s: float = 150.0) -> None:
        self.case_dir = case_dir
        self.mock_port = mock_port
        self.node = shutil.which(node) or node
        self.stt = stt
        self.startup_timeout_s = startup_timeout_s
        self.port = 0
        self.proc: Optional["subprocess.Popen[str]"] = None
        self._log = None
        self.log_path = case_dir / "service.log"
        self.ledger_path = case_dir / "ledger.jsonl"
        self.archive_dir = case_dir / "archive"

    # ---------------------------------------------------------------- 启动

    def start(self) -> int:
        if os.environ.get("JIO_ALLOW_STALE_PROFILE") != "1":
            assert_installed_profile_synced()
        self.case_dir.mkdir(parents=True, exist_ok=True)
        (self.case_dir / "work").mkdir(exist_ok=True)
        patch = write_patch(self.case_dir / "patch.yml", node=self.node, mcp_script=UPSTREAM_MCP)
        write_memory(self.case_dir / "work" / "memory.md")

        self.port = free_port()
        env = {**os.environ}
        env.update({
            # 管道必须钉死：`pop` 掉没用，子进程会从 .env 读回来
            "VOICE_PIPELINE": "live",
            "OMNI_SHADOW": "1",
            "OMNI_ANSWER": "full",
            "DSH_PATCH": str(patch),
            "TAU2_BRIDGE_URL": f"http://127.0.0.1:{self.mock_port}",
            "VOICE_AGENT_SESSION": str(self.case_dir / "session.json"),
            "MIAI_TASK_LEDGER_FILE": str(self.ledger_path),
            "MIAI_ARCHIVE_DIR": str(self.archive_dir),
            "MEMORY_FILE": str(self.case_dir / "work" / "memory.md"),
            # 空串压住 .env：回环明文 + 无鉴权，WireClient 才连得上
            "MIAI_TOKENS": "",
            "MIAI_TLS_KEY": "",
            "MIAI_TLS_CERT": "",
        })

        self._log = self.log_path.open("w", encoding="utf-8")
        self.proc = subprocess.Popen(  # noqa: S603 —— 参数自己拼，无 shell
            [self.node, str(REPO_ROOT / "src" / "main.ts"),
             "--listen", str(self.port),
             "--stt", self.stt,
             "--sentence-silence", "200",
             "--tts", "cosyvoice",
             "--agent", "dsh",
             "--dsh-sdk",
             "--work-dir", str(self.case_dir / "work")],
            cwd=str(REPO_ROOT), env=env,
            stdout=self._log, stderr=subprocess.STDOUT, text=True,
        )
        self._wait_listening()
        return self.port

    def _wait_listening(self) -> None:
        assert self.proc is not None
        # 服务跑在 singleConnection 模式：TCP 探活会消耗唯一连接位导致服务直接退出。
        # 改为轮询 service.log 中的 `监听 tcp://127.0.0.1:<port>` 就绪行。
        marker = f":{self.port}（"
        deadline = time.monotonic() + self.startup_timeout_s
        while time.monotonic() < deadline:
            if self.proc.poll() is not None:
                raise RuntimeError(f"语音服务提前退出（code={self.proc.returncode}）：\n{self._tail()}")
            try:
                text = self.log_path.read_text(encoding="utf-8", errors="replace")
                if "监听 " in text and marker in text:
                    return
            except OSError:
                pass
            time.sleep(0.2)
        raise RuntimeError(f"{self.startup_timeout_s:.0f}s 内没监听 {self.port}：\n{self._tail()}")

    def _tail(self, limit: int = 1500) -> str:
        try:
            return self.log_path.read_text(encoding="utf-8", errors="replace")[-limit:]
        except OSError:
            return ""

    # ---------------------------------------------------------------- 收尾

    def stop(self, *, grace_s: float = 25.0) -> dict[str, Any]:
        """先等它自己退（单连接服务在客户端断开后就会退），超时才终止。"""
        info: dict[str, Any] = {"returncode": None, "forced": False, "waited_ms": 0}
        started = time.monotonic()
        try:
            if self.proc is not None:
                try:
                    self.proc.wait(timeout=grace_s)
                except subprocess.TimeoutExpired:
                    info["forced"] = True
                    if os.name == "nt":
                        subprocess.run(
                            ["taskkill", "/T", "/F", "/PID", str(self.proc.pid)],
                            timeout=10, check=True, capture_output=True,
                        )
                    else:
                        self.proc.terminate()
                        try:
                            self.proc.wait(timeout=10)
                        except subprocess.TimeoutExpired:
                            self.proc.kill()
                    self.proc.wait(timeout=10)
                info["returncode"] = self.proc.returncode
            info["waited_ms"] = round((time.monotonic() - started) * 1000.0, 1)
            return info
        finally:
            if self._log is not None:
                self._log.close()

    def newest_archive(self) -> Optional[Path]:
        if not self.archive_dir.is_dir():
            return None
        dirs = [p for p in self.archive_dir.iterdir() if p.is_dir()]
        return max(dirs, key=lambda p: p.stat().st_mtime) if dirs else None
