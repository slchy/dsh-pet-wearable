"""jio-bench CLI、单场资源生命周期和运行产物。"""
from __future__ import annotations

import argparse
from dataclasses import asdict
import math
import os
import re
import sys
import time
from pathlib import Path
from typing import Any, Callable, Optional, TypeVar

from . import audio as audio_mod
from . import contracts, scenarios
from . import health as health_mod
from .harness_process import HarnessProcess, clean_case_dir
from .mock_tool_server import make_server
from .runstate import RunState
from .timeline import Finish, TimelineController
from .wire import UPLINK_RATE

BENCH_DIR = Path(__file__).resolve().parent
T = TypeVar("T")


class RunConfig:
    def __init__(self, out_dir: Path = BENCH_DIR / "out", *, delay_scale: float = 1.0,
                 node: Optional[str] = None, gap_s: float = 0.6,
                 tts_cache_dir: Optional[Path] = None) -> None:
        if not (math.isfinite(delay_scale) and delay_scale >= 0
                and math.isfinite(gap_s) and gap_s >= 0):
            raise ValueError("delay_scale 和 gap_s 必须是有限的非负数")
        self.out_dir = Path(out_dir).resolve()
        self.delay_scale = delay_scale
        self.node = node or os.environ.get("JIO_NODE") or "node"
        self.gap_s = gap_s
        self.tts_cache_dir = (Path(tts_cache_dir).resolve() if tts_cache_dir is not None
                              else (self.out_dir / "_audio" / "tts"))


#: 上游配额/余额告警：服务进程可能**正常退出**，但整场其实没跑起来。
_BILLING_MARKERS = ("insufficient balance", "arrearage", "billing_quota")


def _classify_service_failure(service: dict[str, Any], log_path: Path) -> Optional[str]:
    """把「服务看起来正常退出」的场次归因到进程崩溃或上游计费失败。"""
    if service.get("forced") or service.get("returncode") not in (0, None):
        return "service_crashed"
    try:
        if not log_path.is_file():
            return None
        text = log_path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    lowered = text.lower()
    if any(marker in lowered for marker in _BILLING_MARKERS):
        return "upstream_billing_402"
    if re.search(r"\b402\b", text):
        return "upstream_billing_402"
    return None


class CaseRun:
    def __init__(self, case: scenarios.Case, cfg: RunConfig, *, run_id: Optional[str] = None) -> None:
        self.case = case
        self.cfg = cfg
        self.dir = cfg.out_dir / case.id
        self.state = RunState(case, delay_scale=cfg.delay_scale)
        self.controller = TimelineController(case, delay_scale=cfg.delay_scale)
        self.artifact = contracts.artifact_skeleton(case.id, case.kind)
        expected = {**asdict(case.expected), "required": list(case.expected.required)}
        self.artifact.update(
            run_id=run_id, title=case.title, domain=case.domain,
            finish_reason=None, delay_scale=cfg.delay_scale, timeouts=[],
            expected=expected,
            points=[{**asdict(p), "middle": list(p.middle)} for p in case.points],
            tools=[{"name": t.name, "delay_s": t.delay_s, "anchors": list(t.anchors),
                    "required_args": dict(t.required_args)} for t in case.tools],
            tool_names=list(case.tool_names),
            paths={"ledger": str(self.dir / "ledger.jsonl"),
                   "archive": str(self.dir / "archive"), "case_dir": str(self.dir)},
        )
        self.status = "ok"

    def _error(self, stage: str, exc: Exception, *, status: str = "infra_failed") -> None:
        if self.status != "crashed":
            self.status = status
        self.artifact["errors"].append(f"{stage} {type(exc).__name__}: {exc}")

    def _try(self, stage: str, fn: Callable[[], T]) -> Optional[T]:
        try:
            return fn()
        except Exception as exc:
            self._error(stage, exc)
            return None

    def run(self) -> dict[str, Any]:
        httpd = harness = client = pacer = None
        service: Optional[dict[str, Any]] = None
        phase = "TTS 预检"
        try:
            self.dir.mkdir(parents=True, exist_ok=True)
            clean_case_dir(self.dir)
            voice = audio_mod.UserVoice(self.cfg.tts_cache_dir)
            texts = dict.fromkeys([r.text for r in self.case.requests]
                                  + [i.text for i in self.case.interventions])
            pcm = {text: voice.pcm(text) for text in texts}
            if any(not data or len(data) % 2 for data in pcm.values()):
                raise audio_mod.AudioUnavailable("TTS 返回了空音频或不完整 PCM16 采样")

            phase = "启动与握手"
            httpd = make_server(self.state.tools)
            harness = HarnessProcess(self.dir, mock_port=httpd.server_address[1], node=self.cfg.node)
            harness.start()
            client, pacer = self.state.bind(harness.port)
            client.connect(welcome_timeout=60.0)
            gap = b"\x00\x00" * int(self.cfg.gap_s * UPLINK_RATE)
            self.state.enqueue_requests(pcm, gap)
            pacer.start()
            phase = "主循环"
            self._loop(pcm)
        except Exception as exc:
            status = ("infra_failed" if phase != "主循环" or isinstance(exc, OSError)
                      else "crashed")
            self._error(phase, exc, status=status)
        except BaseException:
            self.status = "crashed"
            self.artifact["errors"].append(f"{phase} 被中止")
            raise
        finally:
            try:
                if pacer is not None:
                    self._try("停上行", pacer.stop)
                if client is not None:
                    self._try("关闭 Wire", client.close)
                if pacer is not None:
                    self._try("回收上行线程", pacer.join)
                self._try("结束播放", self.state.finalize_playback)
                self._try("唤醒 Mock 工具", self.state.tools.stop)
                if httpd is not None:
                    self._try("停止 Mock HTTP", httpd.shutdown)
                    self._try("关闭 Mock HTTP", httpd.server_close)
                if harness is not None:
                    service = self._try("停止语音服务", harness.stop)
                    if service is not None:
                        self.artifact["service"] = {**service, "log": str(self.dir / "service.log")}
                        if service.get("forced") or service.get("returncode") not in (0, None):
                            self._error("停止语音服务", RuntimeError("进程异常退出"))
                    archive = self._try("查找会话档案", harness.newest_archive)
                    if archive is not None:
                        self.artifact["paths"]["archive"] = str(archive)
                if self.artifact.get("finish_reason") == "no_tool_call":
                    classified = _classify_service_failure(
                        service or {}, self.dir / "service.log")
                    if classified is not None:
                        self.artifact["finish_reason"] = classified
                        self._error("服务异常归因", RuntimeError(classified),
                                    status="infra_failed")
                failure = self.state.failure
                if failure:
                    self.artifact["finish_reason"] = "connection_failed"
                    if not any(failure in error for error in self.artifact["errors"]):
                        self._error("连接终态", ConnectionError(failure))
                self._try("整理运行事实", self._capture)
                self._try("后置 ASR", self._transcribe)
                paths = self.artifact["paths"]
                summary = self._try("健康检查", lambda: health_mod.health_summary(
                    Path(paths["ledger"]), Path(paths["archive"]), node=self.cfg.node,
                    allow_absent_ledger=(len(self.artifact.get("tool_trace") or []) == 0)))
                if summary is not None:
                    self.artifact["health"] = summary
                    if not summary["ok"] and self.status == "ok":
                        self.status = "infra_failed"
            finally:
                self.artifact["status"] = self.status
                self.dir.mkdir(parents=True, exist_ok=True)
                contracts.write_json(self.dir / "run_artifact.json", self.artifact)

        print(f"[{self.case.id}] {self.status} → {self.dir / 'run_artifact.json'}")
        return self.artifact

    def _loop(self, audio: dict[str, bytes]) -> None:
        while True:
            tick, actions = self.state.step_tick(self.controller, audio)
            finish = next((a for a in actions if isinstance(a, Finish)), None)
            if finish is not None:
                self.artifact["finish_reason"] = finish.reason
                return
            if tick.now_ms >= self.case.timeout_s * 1000.0:
                self.artifact["finish_reason"] = "timeout"
                self.artifact["timeouts"].append("用例超时")
                return
            time.sleep(0.02)

    def _capture(self) -> None:
        state = self.state
        with state.lock:
            recorder = state.recorder
            self.artifact.update(
                tool_trace=state.tool_trace(),
                wire={"welcomed": state.t0 is not None, "controls": list(state.controls),
                      "failure": state.failure, "failure_at_ms": state.failure_at_ms},
                utterances=[contracts.Utterance(
                    "user", text, state.to_ms(sent.started_at), state.to_ms(sent.ended_at), tool,
                ).as_dict() for text, tool, sent in state.requests],
                interventions=[contracts.InterventionRecord(
                    action.kind, action.text, "timeline", sent.started_at is not None,
                    action.due_at_ms, state.to_ms(sent.started_at), state.to_ms(sent.ended_at),
                    self.controller.pause_stop_observation if action.kind == "pause" else None,
                    self.controller.observed_pause_stop_ms if action.kind == "pause" else None,
                ).as_dict() for action, sent in state.interventions],
                playback={"stops": recorder.stops, "played_ms": recorder.played_ms(),
                          "dropped_bytes": recorder.dropped_bytes},
            )

    def _transcribe(self) -> None:
        asr = None
        for seg in self.state.recorder.segments:
            path = self.dir / "played" / f"{seg.index:03d}.wav"
            entry = {**seg.as_dict(), "path": str(path), "silent": audio_mod.is_silent_pcm(seg.pcm)}
            self.artifact["segments"].append(entry)
            self._try(f"保存已播段 {seg.index}", lambda: audio_mod.write_wav(path, seg.pcm, 24_000))
            if entry["silent"]:
                continue
            try:
                if asr is None:
                    context_terms = audio_mod.build_asr_context_terms(
                        [request.text for request in self.case.requests])
                    asr = audio_mod.PlayedAsr(self.dir / "asr",
                                              context_terms=context_terms)
                text = asr.transcribe(seg.pcm, rate=24_000)
                if not text.strip():
                    raise audio_mod.AudioUnavailable("非静音音频转写为空")
                entry["text"] = text
            except Exception as exc:
                self.status = "infra_failed" if self.status == "ok" else self.status
                self.artifact["asr_errors"].append(f"段 {seg.index} {type(exc).__name__}: {exc}")


def main(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="跑 jio-bench（真语音服务）")
    parser.add_argument("--cases", default=None)
    parser.add_argument("--delay-scale", type=float, default=1.0)
    parser.add_argument("--out-dir", default=str(BENCH_DIR / "out"))
    parser.add_argument("--tts-cache-dir", default=None)
    args = parser.parse_args(argv)

    audio_mod.load_env_file()
    scenarios.assert_valid()
    cfg = RunConfig(Path(args.out_dir), delay_scale=args.delay_scale,
                    tts_cache_dir=(Path(args.tts_cache_dir)
                                   if args.tts_cache_dir else None))
    cases = scenarios.select(args.cases)
    if not cases:
        print("没有选中任何用例", file=sys.stderr)
        return 2

    cfg.out_dir.mkdir(parents=True, exist_ok=True)
    path = cfg.out_dir / "run_manifest.json"
    manifest = contracts.new_manifest(cases, delay_scale=cfg.delay_scale, gap_s=cfg.gap_s, node=cfg.node)
    contracts.write_json(path, manifest)
    for case, entry in zip(cases, manifest["cases"]):
        status = "crashed"
        try:
            artifact = CaseRun(case, cfg, run_id=manifest["run_id"]).run()
            status = artifact["status"]
        except Exception as exc:
            entry["error"] = f"{type(exc).__name__}: {exc}"
            print(f"[{case.id}] {entry['error']}", file=sys.stderr)
        finally:
            entry["status"] = status
            contracts.write_json(path, manifest)
    return int(any(entry["status"] != "ok" for entry in manifest["cases"]))


if __name__ == "__main__":
    raise SystemExit(main())
