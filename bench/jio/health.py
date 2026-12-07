"""通过仓库的 WAL 冷回放和 FSM 审计器取得健康证据。"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path
from typing import Any, Optional

REPO_ROOT = Path(__file__).resolve().parents[2]

LEDGER_CHECK = """
import { checkLedgerWalHealth } from './src/ledger-health.ts';
console.log(JSON.stringify(checkLedgerWalHealth(process.argv[1])));
"""


def _check(args: list[str], node: Optional[str], timeout: float) -> subprocess.CompletedProcess:
    executable = shutil.which(node or os.environ.get("JIO_NODE", "node"))
    if executable is None:
        raise FileNotFoundError("找不到 node")
    return subprocess.run(
        [executable, "--experimental-strip-types", *args],
        capture_output=True, text=True, encoding="utf-8", errors="replace",
        timeout=timeout, check=False, cwd=REPO_ROOT,
    )


def inspect_ledger(path: Path, *, node: Optional[str] = None, timeout: float = 60,
                   allow_absent: bool = False) -> dict[str, Any]:
    out: dict[str, Any] = {
        "path": str(path), "exists": path.is_file(), "ok": False, "pending": None,
        "truncated_tail": None, "error": None, "findings": [],
        "absent_allowed": bool(allow_absent),
    }
    if not out["exists"]:
        if allow_absent:
            out.update(ok=True, pending=0, truncated_tail=False, findings=[])
        else:
            out["error"] = "账本文件不存在"
        return out
    try:
        proc = _check(["--input-type=module", "-e", LEDGER_CHECK, str(path.resolve())], node, timeout)
        report = json.loads(proc.stdout)
        summary = report["summary"]
        raw = path.read_bytes()
        out.update(
            pending=summary["pendingAnnouncements"],
            truncated_tail=bool(raw) and not raw.endswith(b"\n"),
            findings=report["findings"],
        )
        out["ok"] = (proc.returncode == 0 and report["ok"] is True
                     and summary["tornTailLines"] == 0 and not out["truncated_tail"]
                     and out["pending"] == 0)
    except (OSError, subprocess.TimeoutExpired, TypeError, ValueError, KeyError) as exc:
        out["error"] = str(exc)
    return out


def inspect_fsm(archive_dir: Path, *, timeout: float = 60, node: Optional[str] = None) -> dict[str, Any]:
    out: dict[str, Any] = {"checked": False, "violations": None, "exit_code": None,
                           "output": "", "skipped": None}
    checker = REPO_ROOT / "scripts" / "fsm-trace-check.ts"
    if not (archive_dir / "events.jsonl").is_file():
        out["skipped"] = "会话事件文件不存在"
        return out
    try:
        proc = _check([str(checker), "--json", str(archive_dir.resolve())], node, timeout)
        out.update(exit_code=proc.returncode, output=(proc.stdout + proc.stderr)[-4000:])
        [report] = json.loads(proc.stdout)
        violations = report["violations"]
        skipped = report["skipped"]
        if not isinstance(violations, list) or not isinstance(skipped, list):
            raise ValueError("FSM 结果缺少数组")
    except (OSError, subprocess.TimeoutExpired, TypeError, ValueError, KeyError) as exc:
        out["skipped"] = f"FSM 结果不可读：{exc}"
        return out
    out.update(checked=True, violations=len(violations), skipped=skipped or None)
    return out


def health_summary(ledger_path: Optional[Path], archive_dir: Optional[Path], *,
                   node: Optional[str] = None,
                   allow_absent_ledger: bool = False) -> dict[str, Any]:
    ledger = (inspect_ledger(Path(ledger_path), node=node, allow_absent=allow_absent_ledger)
              if ledger_path else None)
    fsm = inspect_fsm(Path(archive_dir), node=node) if archive_dir else None
    ledger_ok = bool(ledger and ledger["ok"])
    fsm_ok = bool(fsm and fsm["checked"] and not fsm["skipped"] and fsm["exit_code"] == 0
                  and fsm["violations"] == 0)
    return {"ledger": ledger, "fsm": fsm, "ledger_ok": ledger_ok, "fsm_ok": fsm_ok,
            "ok": ledger_ok and fsm_ok}
