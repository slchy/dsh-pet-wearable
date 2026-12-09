import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../', import.meta.url));
const tau2Dir = join(repo, 'bench/tau2');
const benchOnly = { skip: !existsSync(tau2Dir) && '部署清单不包含 τ² bench' };
const runVoicePath = join(tau2Dir, 'run_voice.py');

// 用真实模块执行 bench 编排，外部依赖留在 Python 子进程内。
const importRunVoice = String.raw`
import importlib.util
import json
import os
import sys
from pathlib import Path
from types import ModuleType, SimpleNamespace
from unittest.mock import Mock, patch

def stub_module(name, **attributes):
    module = ModuleType(name)
    module.__path__ = []
    module.__dict__.update(attributes)
    sys.modules[name] = module
    parent, _, child = name.rpartition('.')
    if parent:
        setattr(sys.modules[parent], child, module)
    return module

stub_module('tau2')
stub_module('tau2.data_model')
stub_module('tau2.data_model.run_config', AudioNativeConfig=SimpleNamespace)
stub_module('tau2.data_model.simulation', VoiceRunConfig=SimpleNamespace)
stub_module('tau2.runner')
stub_module('tau2.runner.simulation', run_simulation=Mock())
builder = stub_module('tau2.runner.build')
stub_module('tau2.agent')
stub_module('tau2.agent.discrete_time_audio_native_agent', DiscreteTimeAudioNativeAgent=object)
stub_module('tau2.multilingual')
stub_module('tau2.multilingual.runtime', pin_language_artifacts=lambda config: None)
stub_module('tau2.runner.helpers', select_run_tasks=lambda config, pins: [
    SimpleNamespace(id=config.task_ids[0]),
])
stub_module('bridge_server', ToolBridge=Mock(), make_bridge_server=Mock())
stub_module('harness_adapter', HarnessAdapter=object, HarnessConfig=object)
stub_module('qwen_realtime_user', QwenRealtimeUser=object)

run_voice_path = Path(sys.argv[1])
spec = importlib.util.spec_from_file_location('run_voice', run_voice_path)
run_voice = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = run_voice
spec.loader.exec_module(run_voice)
`;

let python: string | undefined;

function runPython(script: string, args: string[] = [], env = process.env): string {
  python ??= ['python', 'python3'].find((command) => {
    const probe = spawnSync(command, ['-I', '-S', '-c', 'import sys; print(sys.version_info.major)'], {
      encoding: 'utf8',
      timeout: 5_000,
      windowsHide: true,
    });
    return probe.status === 0 && probe.stdout.trim() === '3';
  });
  assert.ok(python, '运行 τ² bench 契约测试需要 python 或 python3');
  const result = spawnSync(python, ['-I', '-B', '-S', '-X', 'utf8', '-', runVoicePath, ...args], {
    cwd: repo,
    encoding: 'utf8',
    env,
    input: `${importRunVoice}\n${script}`,
    timeout: 10_000,
    windowsHide: true,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout;
}

function benchEnvironment(pipeline: 'cascade' | 'live', overrides: NodeJS.ProcessEnv = {}) {
  const env = {
    ...process.env,
    DSH_PATCH: 'production-patch',
    TAU2_BRIDGE_URL: 'production-bridge',
    VOICE_AGENT_SESSION: 'production-session',
    MIAI_TASK_LEDGER_FILE: 'production-ledger',
    MIAI_ARCHIVE_DIR: 'production-archive',
    MEMORY_FILE: 'production-memory',
    VOICE_PIPELINE: pipeline === 'cascade' ? 'live' : 'cascade',
    OMNI_SHADOW: '1',
    OMNI_ANSWER: 'full',
    FAST_LANE_DELEGATE: '0',
    TAU2_KEEP_OMNI_PROBE: '',
    TAU2_FAST_LANE_DELEGATE: undefined,
    ...overrides,
  };
  const result = runPython(`
work_dir = Path('bench-work')
env = run_voice.bench_env(
    work_dir, patch=work_dir / 'patch.yml', bridge_port=18800,
    session_file=work_dir / 'session.json', pipeline=sys.argv[2],
)
keys = ('DSH_PATCH', 'TAU2_BRIDGE_URL', 'VOICE_AGENT_SESSION', 'MIAI_TASK_LEDGER_FILE',
        'MIAI_ARCHIVE_DIR', 'MEMORY_FILE', 'VOICE_PIPELINE', 'OMNI_SHADOW', 'OMNI_ANSWER',
        'FAST_LANE_DELEGATE')
print(json.dumps({key: env.get(key) for key in keys}))
`, [pipeline], env);
  return JSON.parse(result) as Record<string, string>;
}

describe('B-BR1 bench_env', benchOnly, () => {
  test('cascade 使用 bench 的委派默认值', () => {
    assert.equal(benchEnvironment('cascade')['FAST_LANE_DELEGATE'], '1');
    assert.equal(benchEnvironment('cascade', { TAU2_FAST_LANE_DELEGATE: '' })['FAST_LANE_DELEGATE'], '1');
  });

  test('cascade 接受调用方显式关闭委派', () => {
    const env = benchEnvironment('cascade', { FAST_LANE_DELEGATE: '1', TAU2_FAST_LANE_DELEGATE: '0' });
    assert.equal(env['FAST_LANE_DELEGATE'], '0');
  });

  test('cascade 和 live 保持文件、桥和管道隔离', () => {
    for (const pipeline of ['cascade', 'live'] as const) {
      const env = benchEnvironment(pipeline);
      assert.equal(env['DSH_PATCH'], join('bench-work', 'patch.yml'));
      assert.equal(new URL(env['TAU2_BRIDGE_URL'] ?? '').port, '18800');
      assert.equal(env['VOICE_AGENT_SESSION'], join('bench-work', 'session.json'));
      assert.equal(env['MIAI_TASK_LEDGER_FILE'], '');
      assert.equal(env['MIAI_ARCHIVE_DIR'], join('bench-work', 'archive'));
      assert.equal(env['MEMORY_FILE'], join('bench-work', 'fastlane-memory.md'));
      assert.equal(env['VOICE_PIPELINE'], pipeline);
      assert.equal(env['OMNI_SHADOW'], pipeline === 'cascade' ? '' : '1');
      assert.equal(env['OMNI_ANSWER'], pipeline === 'cascade' ? 'off' : 'full');
    }
  });

  test('cascade 保留显式开启的 Omni 探针', () => {
    const env = benchEnvironment('cascade', { TAU2_KEEP_OMNI_PROBE: '1' });
    assert.equal(env['OMNI_SHADOW'], '1');
    assert.equal(env['OMNI_ANSWER'], 'full');
  });
});

function auditArchive(withNewRun: boolean) {
  const result = runPython(String.raw`
import io
import subprocess
from contextlib import redirect_stdout
from tempfile import TemporaryDirectory

with TemporaryDirectory() as temp:
    archive_root = Path(temp)
    old_run = archive_root / 'old-run'
    old_run.mkdir()
    (old_run / 'events.jsonl').touch()
    os.utime(old_run, (1600003600, 1600003600))
    if sys.argv[2] == 'new':
        new_run = archive_root / 'new-run'
        new_run.mkdir()
        (new_run / 'events.jsonl').touch()
        os.utime(new_run, (1600000000, 1600000000))

    output = io.StringIO()
    os.environ['TAU2_DSH_DIR'] = str(run_voice_path.parents[2])
    with patch('shutil.which', return_value='node'), patch('subprocess.run') as checker:
        checker.return_value = subprocess.CompletedProcess([], 0, stdout='audit passed', stderr='')
        with redirect_stdout(output):
            code = run_voice.audit_archive(archive_root, exclude_names={'old-run'})
    print(json.dumps({
        'code': code, 'stdout': output.getvalue(),
        'audited': [Path(call.args[0][-1]).relative_to(archive_root).as_posix()
                    for call in checker.call_args_list],
    }))
`, [withNewRun ? 'new' : 'old']);
  return JSON.parse(result) as { code: number; stdout: string; audited: string[] };
}

function runMain(mode: 'success' | 'failure') {
  const result = runPython(String.raw`
import io
from contextlib import redirect_stdout
from tempfile import TemporaryDirectory

def spawn_dsh(*args, **kwargs):
    new_run = archive_root / 'new-run'
    new_run.mkdir()
    (new_run / 'events.jsonl').touch()
    return dsh_proc

with TemporaryDirectory() as temp:
    work_dir = Path(temp)
    archive_root = work_dir / 'archive'
    old_run = archive_root / 'old-run'
    old_run.mkdir(parents=True)
    (old_run / 'events.jsonl').touch()
    (archive_root / 'not-an-archive.txt').touch()
    out = work_dir / 'result' / 'simulation.json'
    os.environ['TAU2_SIM_OUT'] = str(out)
    os.environ['TAU2_DSH_MEMORY'] = str(work_dir / 'MEMORY.md')

    builder.build_voice_orchestrator = Mock(return_value=SimpleNamespace(
        environment=SimpleNamespace(get_policy=lambda: 'test policy'),
        user=SimpleNamespace(kick=Mock(), close=Mock()),
        agent=SimpleNamespace(adapter=SimpleNamespace(disconnect=Mock())),
    ))
    run_voice.ToolBridge.return_value = SimpleNamespace(
        calls=[{'name': 'lookup_order'}], tools=lambda: [],
    )
    run_voice.make_bridge_server.return_value = SimpleNamespace(server_address=('', 18800), shutdown=Mock())
    run_voice.run_simulation.return_value = SimpleNamespace(
        reward_info=SimpleNamespace(reward=1), model_dump_json=lambda **kwargs: '{}',
    )
    failure_message = 'simulation fixture failed'
    if sys.argv[2] == 'failure':
        run_voice.run_simulation.side_effect = RuntimeError(failure_message)
    run_voice.spawn_dsh = spawn_dsh
    run_voice.audit_archive = Mock(return_value=0)
    sys.argv = [str(run_voice_path), '--domain', 'airline', '--task-id', 'probe-task',
                '--spawn-dsh', '--pipeline', 'cascade', '--work-dir', str(work_dir)]

    log_path = work_dir / 'dsh.log'
    with log_path.open('w', encoding='utf-8') as log_file:
        dsh_proc = Mock(dsh_log=str(log_path), dsh_log_file=log_file)
        with redirect_stdout(io.StringIO()):
            try:
                code = run_voice.main()
            except SystemExit as exc:
                code = exc.code
            except RuntimeError as exc:
                if str(exc) != failure_message:
                    raise
                code = 1
        log_closed = log_file.closed

    call = run_voice.audit_archive.call_args
    print(json.dumps({
        'code': code,
        'logClosed': log_closed,
        'auditCount': run_voice.audit_archive.call_count,
        'auditsArchiveRoot': call is not None and call.args[0] == archive_root,
        'excludedNames': sorted(call.kwargs.get('exclude_names') or []) if call else [],
        'result': json.loads(out.read_text(encoding='utf-8')) if out.exists() else None,
    }))
`, [mode]);
  return JSON.parse(result) as {
    code: number;
    logClosed: boolean;
    auditCount: number;
    auditsArchiveRoot: boolean;
    excludedNames: string[];
    result: Record<string, unknown> | null;
  };
}

describe('B-BR2 bench 档案与收尾', benchOnly, () => {
  test('只有旧档案时报告未产出新档案并返回 2', () => {
    const audit = auditArchive(false);
    assert.deepEqual({ code: audit.code, audited: audit.audited }, { code: 2, audited: [] });
    assert.match(audit.stdout, /未产出新档案/);
  });

  test('只审计本场新档案，即使旧档案的 mtime 更晚', () => {
    const audit = auditArchive(true);
    assert.deepEqual(audit.audited, ['new-run']);
    assert.equal(audit.code, 0);
  });

  test('main 将启动 dsh 前的档案目录名交给审计器', () => {
    const run = runMain('success');
    assert.equal(run.code, 0);
    assert.equal(run.auditCount, 1);
    assert.equal(run.auditsArchiveRoot, true);
    assert.deepEqual(run.excludedNames, ['old-run']);
  });

  test('仿真抛异常时 main 关闭 dsh 日志句柄', () => {
    assert.equal(runMain('failure').logClosed, true);
  });

  test('仿真抛异常时 main 落盘结构化结果并以退出码 3 退出', () => {
    const run = runMain('failure');
    assert.equal(run.code, 3);
    assert.ok(run.result, 'TAU2_SIM_OUT 应包含失败 JSON');
    assert.match(JSON.stringify(run.result['error']) ?? '', /simulation fixture failed/);
    assert.equal(run.result['domain'], 'airline');
    assert.equal(run.result['task_id'], 'probe-task');
    assert.deepEqual(run.result['tool_calls'], [{ name: 'lookup_order' }]);
  });
});
