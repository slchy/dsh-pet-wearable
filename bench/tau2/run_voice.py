"""跑一题中文语音 τ²-bench：**被测方是 dsh**，顾客是 Qwen realtime。

<h2>装配方式</h2>

不自己拼环境/多语种绑定 —— 那些在 `build_voice_orchestrator` 里和在制品校验（artifact
pins）绑得很紧，重写一遍很容易静默跑成英文。做法是**只换两个零件**：

```python
B.build_agent = ...   # → DiscreteTimeAudioNativeAgent(adapter=HarnessAdapter(...))
B.build_voice_user = ...  # → QwenRealtimeUser(...)
```

其余（任务的 zh 译文、Environment、CallContext、tick 参数、判分）全走 tau2 自己的路径。

<h2>三个进程/线程的关系</h2>

```
run_voice.py
 ├─ ToolBridge + HTTP 8799        ← dsh 的 mcp__tau2__* 工具回程
 ├─ QwenRealtimeUser              ← 顾客（自带 VAD，会插话）
 ├─ HarnessAdapter ──TCP──▶ dsh   ← 被测方（另起进程，见 README）
 └─ FullDuplexOrchestrator         ← tick 调度 + 最后按环境状态判分
```

前置：dsh 必须先起来，并且只挂 tau2 的 MCP：

```bash
DSH_PATCH=<repo>/mcp/tau2-bench.yml TAU2_BRIDGE_URL=http://127.0.0.1:8799 \\
  node src/main.ts --listen 8766 --stt aliyun --tts mimo --agent dsh --dsh-sdk
```
"""
from __future__ import annotations

import argparse
import json
import logging
import os
import sys
from pathlib import Path

from tau2.data_model.run_config import AudioNativeConfig
from tau2.data_model.simulation import VoiceRunConfig
from tau2.runner.simulation import run_simulation
import tau2.runner.build as builder

from bridge_server import ToolBridge, make_bridge_server
from harness_adapter import HarnessAdapter, HarnessConfig
from qwen_realtime_user import QwenRealtimeUser

#: 工具桥默认端口；dsh 那边靠 `TAU2_BRIDGE_URL` 找过来，两边要一致
DEFAULT_BRIDGE_PORT = 8799
DEFAULT_DSH_PORT = 8766

log = logging.getLogger("run-voice")


def patch_builders(tick_ms: int, dsh_port: int, dsh_token: str | None) -> None:
    """把 tau2 的 agent/user 工厂换成我们的两件。"""
    from tau2.agent.discrete_time_audio_native_agent import DiscreteTimeAudioNativeAgent

    def build_agent(name: str, environment, **kwargs):  # noqa: ANN001, ANN202 —— 签名要对齐 tau2
        del name, kwargs
        adapter = HarnessAdapter(
            HarnessConfig(port=dsh_port, token=dsh_token),
            tick_duration_ms=tick_ms,
        )
        return DiscreteTimeAudioNativeAgent(
            tools=environment.get_tools(),
            domain_policy=environment.get_policy(),
            tick_duration_ms=tick_ms,
            adapter=adapter,
        )

    def build_voice_user(environment, prompt, config, **kwargs):  # noqa: ANN001, ANN202
        del environment, config, kwargs
        return QwenRealtimeUser(instructions=prompt, log=lambda line: log.info("%s", line))

    builder.build_agent = build_agent
    builder.build_voice_user = build_voice_user


def bench_env(
    work_dir: Path,
    *,
    patch: Path,
    bridge_port: int,
    session_file: Path,
    pipeline: str = "cascade",
) -> dict[str, str]:
    """本次 bench 专用的子进程环境。

    **每一条隔离项都别删**。这些都是「不隔离就写进生产目录」的地方，而且每一条都
    真的踩过：

    - `VOICE_AGENT_SESSION`：不隔离会把生产的会话 id 盖掉（生产和 bench 共用
      `~/.voice-agent/session.json`）
    - `MIAI_TASK_LEDGER_FILE=""`：不置空，bench 攒的后台汇报会被生产连上时补播出去
    - `MIAI_ARCHIVE_DIR`：不隔离就落进生产的 `miai-archive/`，而 `archive.prune()`
      只留最近 `keepSessions`（默认 20）个 —— **bench 每跑一场就挤掉一份真实档案**
      （2026-11-17 实测：21 个目录里 13 个是 bench/回放，真实设备只剩 8 份）
    - `MEMORY_FILE`：不隔离，快车道会读到生产的 `MEMORY.md`，同一题跑两次结果不一样
    - `VOICE_PIPELINE`：不钉死就会继承 `$DSH_DIR/.env`。生产常写
      `VOICE_PIPELINE=live`，或者只写 `OMNI_SHADOW=1` + `OMNI_ANSWER=full`
      （没写管道时会推断成 live）。tau2 默认 `--stt aliyun`，live 配 aliyun
      在 `src/main.ts` 里直接退出，bench 一场都起不来。这里显式写成传入的
      `pipeline`（默认 `cascade`）。`cascade` 时同时把 `OMNI_SHADOW=""`、
      `OMNI_ANSWER=off`，免得 .env 里的 live 播放漏进来；只有调用方故意设
      `TAU2_KEEP_OMNI_PROBE=1` 才保留原来的 `OMNI_*`（cascade 上的只读探针）。
    - `FAST_LANE_DELEGATE`：`cascade` 时显式设为 `"1"`，否则会继承生产
      `.env` 里的 `FAST_LANE_DELEGATE=0`，整场 bench 都走不到委派路径。
      调用方显式给了非空 `TAU2_FAST_LANE_DELEGATE` 时以它为准（空串视同没给），
      这样既能测到默认委派，也能故意关掉委派做对照。

    将来把这个框架单独发布时，这一组就是「产物不许落到别人生产目录、管道不许继承别人的 .env」的最小要求。
    """
    env = {
        **os.environ,
        "DSH_PATCH": str(patch),
        "TAU2_BRIDGE_URL": f"http://127.0.0.1:{bridge_port}",
        "VOICE_AGENT_SESSION": str(session_file),
        "MIAI_TASK_LEDGER_FILE": "",
        "MIAI_ARCHIVE_DIR": str(work_dir / "archive"),
        "MEMORY_FILE": str(work_dir / "fastlane-memory.md"),
        "VOICE_PIPELINE": pipeline,
    }
    # cascade 的默认是「别把生产的 omni 播放带进来」。只读探针要调用方显式留下。
    if pipeline == "cascade" and os.environ.get("TAU2_KEEP_OMNI_PROBE") != "1":
        env["OMNI_SHADOW"] = ""
        env["OMNI_ANSWER"] = "off"
    # 生产 .env 里常见 FAST_LANE_DELEGATE=0；cascade 不显式打开就整场测不到委派。
    # 调用方的 TAU2_FAST_LANE_DELEGATE 是显式覆盖（空串视同没给），优先于默认值。
    if pipeline == "cascade":
        env["FAST_LANE_DELEGATE"] = "1"
    delegate_override = os.environ.get("TAU2_FAST_LANE_DELEGATE")
    if delegate_override:
        env["FAST_LANE_DELEGATE"] = delegate_override
    return env


def _atomic_write_text(path: Path, content: str) -> None:
    """同目录独占临时文件 + os.replace 原子落盘，避免超时强杀留下半截 JSON 或撞符号链接。"""
    import tempfile

    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path: str | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=path.parent,
            prefix=f".{path.name}.",
            suffix=".tmp",
            delete=False,
        ) as handle:
            tmp_path = handle.name
            handle.write(content)
        os.replace(tmp_path, path)
        tmp_path = None
    finally:
        if tmp_path is not None:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


def spawn_dsh(
    work_dir: Path,
    port: int,
    bridge_port: int,
    stt: str,
    tts: str,
    sentence_silence_ms: int = 200,
    pipeline: str = "cascade",
) -> "subprocess.Popen[str]":
    """拉起一个**只服务本次 bench** 的 dsh（不动生产那个 63993）。"""
    if pipeline == "live" and stt != "qwen-realtime":
        raise RuntimeError("--pipeline live 需要 --stt qwen-realtime")

    import socket as _socket
    import subprocess
    import time

    repo = Path(os.environ.get("TAU2_DSH_DIR") or Path.home() / "miai-cloud")
    patch = repo / "mcp" / "tau2-bench.yml"
    if not patch.exists():
        raise RuntimeError(f"缺 patch：{patch}")
    work_dir.mkdir(parents=True, exist_ok=True)
    # 会话指针必须是 bench 自己的一份，而且**每场从空会话开始**：
    # - 不隔离：默认路径是 ~/.voice-agent/session.json，和生产共用，bench 会把生产的
    #   会话 id 盖掉（实测踩过）；
    # - 不清空：上一场的对话留在上下文里，模型一开口就接着上一个任务说，reward 不可信。
    # 放在 work_dir **旁边**而不是里面：沙箱允许 agent 写 work_dir 内的一切（见 session.ts）。
    session_file = work_dir.parent / f"{work_dir.name}.session.json"
    session_file.unlink(missing_ok=True)
    log.info(
        "bench 隔离：管道 %s / 会话 %s / 档案 %s / 记忆 %s",
        pipeline, session_file, work_dir / "archive", work_dir / "fastlane-memory.md",
    )
    env = bench_env(
        work_dir, patch=patch, bridge_port=bridge_port, session_file=session_file, pipeline=pipeline,
    )
    log_path = Path("/tmp/dsh-bench.log")
    log_file = log_path.open("w", encoding="utf-8")
    proc: "subprocess.Popen[str] | None" = None
    try:
        proc = subprocess.Popen(  # noqa: S603 —— 参数是我们自己拼的，无 shell
            [
                os.environ.get("TAU2_NODE", "node"),
                str(repo / "src" / "main.ts"),
                "--listen", str(port),
                "--stt", stt,
                "--sentence-silence", str(sentence_silence_ms),
                "--tts", tts,
                "--agent", "dsh",
                "--dsh-sdk",
                "--work-dir", str(work_dir),
            ],
            cwd=str(repo),
            env=env,
            stdout=log_file,
            stderr=subprocess.STDOUT,
            text=True,
        )
        proc.dsh_log = str(log_path)  # type: ignore[attr-defined]
        proc.dsh_log_file = log_file  # type: ignore[attr-defined]
        deadline = time.time() + 90
        while time.time() < deadline:
            if proc.poll() is not None:
                tail = log_path.read_text(encoding="utf-8", errors="replace")[-1200:]
                raise RuntimeError(f"dsh 起不来：\n{tail}")
            try:
                with _socket.create_connection(("127.0.0.1", port), timeout=1):
                    log.info("dsh 已监听 %d", port)
                    return proc
            except OSError:
                time.sleep(1)
        proc.kill()
        raise RuntimeError(f"dsh 90s 内没监听 {port}")
    except BaseException:
        if proc is not None and proc.poll() is None:
            try:
                proc.kill()
            except OSError:
                pass
        try:
            log_file.close()
        except Exception:  # noqa: BLE001
            pass
        raise


def audit_archive(
    archive_root: Path,
    *,
    exclude_names: set[str] | frozenset[str] | None = None,
) -> int:
    """跑完审一次时序与状态轮转。

    **这是这个 bench 的主要出口**：reward 说明任务做没做成，审计说明这条链
    （停嘴 → 出句 → 开轮 → 首块 → 播完）和状态轮转有没有一处不符合设计。
    只审**本场新建**的那一场（本次的连接）：`exclude_names` 是开跑前就存在的
    旧目录名，先排除再按 mtime 挑最新；若排除后一个目录都没有，说明本场没产出
    档案（dsh 没连上、仿真提前崩），此时只报告、返回 2，**绝不回退去审旧档案**。
    """
    import shutil
    import subprocess

    excluded = set(exclude_names or ())
    candidates = sorted(
        (p for p in archive_root.glob("*") if p.is_dir() and p.name not in excluded),
        key=lambda p: p.stat().st_mtime,
        reverse=True,
    )
    if not candidates:
        print("    审计     ✗ 未产出新档案（本次没有新建目录，不审旧档案）")
        return 2
    target = candidates[0]
    # 找审计器：部署时它在被测方仓库里（`$TAU2_DSH_DIR`，默认 `~/miai-cloud`）；
    # 从本仓直接跑时就是 `bench/tau2/` 往上两级。**别只靠 parents[2]** ——
    # 脚本被拷到 `~/miai-bench/ours/` 时那会算成 `~`（实测跳过过一次）。
    candidates_repo = [
        os.environ.get("TAU2_DSH_DIR") or "",
        str(Path(__file__).resolve().parents[2]),
        str(Path.home() / "miai-cloud"),
    ]
    checker: Path | None = None
    for candidate in candidates_repo:
        if candidate and (Path(candidate) / "scripts" / "fsm-trace-check.ts").exists():
            checker = Path(candidate) / "scripts" / "fsm-trace-check.ts"
            break
    if checker is None or shutil.which("node") is None:
        print(f"    审计     跳过（找不到 scripts/fsm-trace-check.ts 或 node；试过 {candidates_repo}）")
        return 0
    proc = subprocess.run(  # noqa: S603 —— 参数是我们自己拼的
        ["node", "--experimental-strip-types", str(checker), str(target)],
        capture_output=True, text=True, check=False,
    )
    print(proc.stdout.rstrip() or proc.stderr.rstrip())
    return proc.returncode


def write_policy_for_dsh(policy: str, language: str) -> Path | None:
    """把该域的政策写进 dsh 的 `MEMORY.md`。

    dsh 每轮把 `MEMORY.md` 注入系统提示词（见 `mcp/camera.yml` 的
    `agent-instructions`），所以这是给被测方"喂政策"的现成通道 —— 不用改 dsh 代码。
    """
    target = os.environ.get("TAU2_DSH_MEMORY")
    if not target:
        return None
    path = Path(target)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        f"# 本次来电的业务规则（{language}，来自 τ²-bench）\n\n"
        "**每一条事实都必须先用工具查证，不许凭印象回答。**"
        "工具名以 `mcp__tau2__` 开头（如 `mcp__tau2__get_order_details`），"
        "该域的全部工具都在那里；没有调工具就说“已办妥”一律算错。\n\n"
        "**用户给出订单号、邮箱或姓名加邮编后，必须在当前这一轮立刻调用对应的 "
        "`mcp__tau2__*` 查询或修改工具，并基于工具返回结果回答；"
        "严禁只回“我查一下 / 稍等”却不调用工具就结束本轮。**\n\n"
        f"{policy}\n",
        encoding="utf-8",
    )
    return path


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--domain", default="retail", choices=["retail", "airline", "telecom"])
    ap.add_argument("--task-id", default=None)
    ap.add_argument("--language", default="zh")
    ap.add_argument("--tick-ms", type=int, default=250)
    ap.add_argument("--max-steps", type=int, default=120)
    ap.add_argument("--seed", type=int, default=42)
    ap.add_argument("--dsh-port", type=int, default=DEFAULT_DSH_PORT)
    ap.add_argument("--dsh-token", default=os.environ.get("TAU2_DSH_TOKEN"))
    ap.add_argument("--bridge-port", type=int, default=DEFAULT_BRIDGE_PORT)
    ap.add_argument("--list-tasks", action="store_true", help="只列任务，不跑")
    ap.add_argument("--spawn-dsh", action="store_true", help="由本方拉起 dsh（否则连已有的）")
    ap.add_argument("--timeout", type=float, default=150.0, help="整场墙钟上限（秒），到点就收尾判分")
    ap.add_argument("--sentence-silence", type=int, default=200, help="阿里云 max_sentence_silence（200-2000），默认与生产一致")
    ap.add_argument("--stt", default="aliyun")
    ap.add_argument(
        "--pipeline",
        choices=["cascade", "live"],
        default=os.environ.get("TAU2_PIPELINE", "cascade"),
        help="语音主管道（默认 TAU2_PIPELINE，否则 cascade）。live 必须配 --stt qwen-realtime",
    )
    ap.add_argument("--tts", default="cosyvoice")
    ap.add_argument("--work-dir", default=None, help="dsh 工作目录（默认 /tmp/tau2-bench-work）")
    args = ap.parse_args()
    if args.pipeline == "live" and args.stt != "qwen-realtime":
        print("--pipeline live 需要 --stt qwen-realtime", file=sys.stderr)
        return 2

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    # tau2 的 tick 日志走 loguru，一跑就是几千行；我们只看自己的日志
    try:
        from loguru import logger as _loguru

        _loguru.remove()
    except Exception:  # noqa: BLE001 —— 没装 loguru 就算了
        pass
    logging.getLogger("tau2").setLevel(logging.WARNING)

    if args.list_tasks:
        # 中文包有自己的一套任务（id 与英文不是同一套），要走语言绑定后再列
        from tau2.multilingual.runtime import pin_language_artifacts
        from tau2.runner.helpers import select_run_tasks

        bound = VoiceRunConfig(
            domain=args.domain,
            language=args.language,
            task_ids=[args.task_id] if args.task_id else None,
            audio_native_config=AudioNativeConfig(tick_duration_seconds=args.tick_ms / 1000),
        )
        bound_task_list = select_run_tasks(bound, pin_language_artifacts(bound))
        print(f"{args.domain}/{args.language}: {len(bound_task_list)} 题")
        for bound_task in bound_task_list[:8]:
            print(f"  {bound_task.id}: {str(bound_task.user_scenario)[:90]}")
        return 0

    config = VoiceRunConfig(
        domain=args.domain,
        language=args.language,
        task_ids=[args.task_id] if args.task_id else None,
        max_steps=args.max_steps,
        seed=args.seed,
        timeout=args.timeout,
        audio_native_config=AudioNativeConfig(tick_duration_seconds=args.tick_ms / 1000),
    )
    # 任务必须取自**语言绑定后**的那一套，否则 task_context 会报
    # "task does not match published language binding"
    from tau2.multilingual.runtime import pin_language_artifacts
    from tau2.runner.helpers import select_run_tasks

    bound_tasks = select_run_tasks(config, pin_language_artifacts(config))
    if not bound_tasks:
        print("语言绑定后没有任务", file=sys.stderr)
        return 2
    task = bound_tasks[0]

    patch_builders(args.tick_ms, args.dsh_port, args.dsh_token)
    orchestrator = builder.build_voice_orchestrator(config, task, seed=args.seed)
    # τ² 里顾客先开口（现实里也是对方打进来的）。Qwen realtime 不会自己开腔，
    # 必须显式要一轮 —— 否则整场都是静音，只能看着 tick 空转。
    orchestrator.user.kick()
    if hasattr(orchestrator.user, "set_tick_duration"):
        orchestrator.user.set_tick_duration(args.tick_ms / 1000)

    # 政策喂给 dsh；同时把工具桥起起来，让 `mcp__tau2__*` 有落脚点
    work_dir = Path(args.work_dir or "/tmp/tau2-bench-work")
    os.environ.setdefault("TAU2_DSH_MEMORY", str(work_dir / "MEMORY.md"))
    archive_root = work_dir / "archive"
    # 开跑前先记下已有档案目录：跑完只审本场新建的那一个。否则本场没产出档案时，
    # audit_archive 会按 mtime 挑到上一场的旧档案，审出一个和本场无关的假结果。
    existing_archives = (
        {p.name for p in archive_root.glob("*") if p.is_dir()}
        if archive_root.is_dir()
        else set()
    )
    out = Path(os.environ.get("TAU2_SIM_OUT") or f"results/{args.domain}-{task.id}.json")
    policy_path = write_policy_for_dsh(orchestrator.environment.get_policy(), args.language)
    if policy_path is not None:
        log.info("政策已写入 dsh 的 %s", policy_path)
    bridge = ToolBridge(orchestrator.environment)
    server = make_bridge_server(bridge, port=args.bridge_port)
    log.info("工具桥 http://127.0.0.1:%d（%d 个工具）", server.server_address[1], len(bridge.tools()))

    dsh_proc = None
    simulation = None
    sim_failed = False
    try:
        if args.spawn_dsh:
            # 必须先有桥再有 dsh：dsh 的 MCP 在启动时就要拉工具表（failOnStartupError）
            dsh_proc = spawn_dsh(
                work_dir, args.dsh_port, args.bridge_port, args.stt, args.tts, args.sentence_silence, args.pipeline,
            )

        log.info("开始：domain=%s task=%s tick=%dms 顾客=%s", args.domain, task.id, args.tick_ms, args.language)
        simulation = run_simulation(orchestrator)
    except Exception as exc:  # noqa: BLE001 —— dsh 启动失败或仿真异常均原子落盘并以退出码 3 退出
        sim_failed = True
        _atomic_write_text(
            out,
            json.dumps(
                {
                    "error": f"{type(exc).__name__}: {exc}",
                    "domain": args.domain,
                    "task_id": task.id,
                    "tool_calls": list(bridge.calls),
                },
                ensure_ascii=False,
                indent=2,
            ),
        )
        log.error("运行异常（%s），失败结果已写入 %s", exc, out)
    finally:
        agent = orchestrator.agent
        user = orchestrator.user
        for closer in (getattr(user, "close", None), getattr(getattr(agent, "adapter", None), "disconnect", None)):
            if callable(closer):
                try:
                    closer()
                except Exception as exc:  # noqa: BLE001 —— 收尾失败不该盖住结果
                    log.warning("收尾失败：%s", exc)
        try:
            server.shutdown()
        except Exception as exc:  # noqa: BLE001
            log.warning("关闭工具桥失败：%s", exc)
        if dsh_proc is not None:
            try:
                dsh_proc.kill()
            except Exception as exc:  # noqa: BLE001
                log.warning("终止 dsh 失败：%s", exc)
            log_path = Path(getattr(dsh_proc, "dsh_log", "/tmp/dsh-bench.log"))
            try:
                tail = log_path.read_text(encoding="utf-8", errors="replace")[-1500:]
                log.info("dsh 日志尾部：\n%s", tail)
            except OSError as exc:  # noqa: BLE001 —— 日志读不到不该盖住真正的失败
                log.warning("读 dsh 日志失败：%s", exc)
            log_file = getattr(dsh_proc, "dsh_log_file", None)
            if log_file is not None:
                try:
                    log_file.close()
                except Exception as exc:  # noqa: BLE001 —— 已经关了/不是文件对象都算了
                    log.warning("关闭 dsh 日志失败：%s", exc)

    if sim_failed or simulation is None:
        return 3

    reward = simulation.reward_info.reward if simulation.reward_info else None
    print(f"\n=== {args.domain}/{task.id} reward={reward} "
          f"ticks={len(orchestrator.get_ticks()) if hasattr(orchestrator, 'get_ticks') else '?'}")
    print(f"    工具调用 {len(bridge.calls)} 次：{[c['name'] for c in bridge.calls]}")
    _atomic_write_text(out, simulation.model_dump_json(indent=2))
    print(f"    结果写入 {out}")

    # **时序与状态轮转审计**：这才是这个 bench 的主要出口。reward 说明任务做没做成，
    # 但「停嘴 → 出句 → 开轮 → 首块 → 播完」和 `listening → thinking → speaking →
    # listening` 有没有一处不符合设计，只有档案能回答。
    # 不参与退出码：reward=0 且审计干净，是「这题难」；审计有违规才是「链路坏了」。
    audit_rc = audit_archive(archive_root, exclude_names=existing_archives)
    return 0 if reward else 1


if __name__ == "__main__":
    raise SystemExit(main())

