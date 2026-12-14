# CD 流水线（Release / npm / 服务器部署）

> **版本说明**：本文按当前工作区的 `.github/workflows/release.yml`、
> `.github/workflows/deploy.yml`、`scripts/pack-server-bundle.mjs`、
> `scripts/remote-deploy.sh` 与 `scripts/install-profile-patch.mjs` 对齐。
> 它说明**仓库里的配置怎么工作**，不代表这些修改已经部署到线上；线上状态以实际部署
> 记录、`systemctl cat` 和服务器上的文件为准。
>
> 真实主机、SSH key、known_hosts 与服务器绝对路径只存在于 GitHub Environment、
> 部署机本机或私有运维台账，**不要写进本文、工作流或任何示例**。下面只有占位符。

打一个 tag，Release 工作流依次做五件事：跑全套闸门 → 打两份包 → 发 npm →
建 GitHub Release → 部署到云端。本文只写「怎么配、怎么用、怎么回滚」；机制细节在
脚本注释里。

```
git push origin v1.2.3
        │
        ▼
┌─ release.yml ───────────────────────────────────────────────────┐
│ gate      版本一致 + verify:secrets + 根/web typecheck           │
│           + time-knobs + formal + mutate + test:all             │
│ pack      verify-release-pack：web .tgz + server .tar.gz        │
│           + SHA256SUMS；真包安装冒烟                            │
│ publish   npm（Trusted Publishing 或 NPM_TOKEN，带 provenance）  │
│ release   GitHub Release + 附件 + 自动 Release Notes            │
│ deploy    → deploy.yml（只在 tag、非 dry_run、未 skip 时）       │
└─────────────────────────────────────────────────────────────────┘
```

Release gate 里的 `test:all` 覆盖根 TS + `bench/eval` + `bench/replay` + web 四套；Python 的 `bench/jio/test_jio_bench.py`（J1 漂移 / `assert_installed_profile_synced` 守卫）不在其中，单独 `python -m unittest bench.jio.test_jio_bench`。

Release 附件是六项：`dsh-voice-web-<ver>.tgz`、`dsh-pet-wearable-server-<ver>.tar.gz`、
`SHA256SUMS.txt`、`silero_vad.onnx`、`smart-turn-v3.2-cpu.onnx`、
`THIRD-PARTY-NOTICES.md`。两个 ONNX 附件由 `scripts/fetch-onnx-models.mjs` 下载并校验
SHA-256；它们是运行资产，不属于 npm 包，但 Release 作业要求它们存在，缺失时该作业失败。

`deploy.yml` 也可以单独触发：指定任意 ref 做热部署，或填历史 tag 做回滚。

## 一、GitHub Environments

在 **Settings → Environments** 建两个环境。

### `npm`

| 项 | 值 |
|---|---|
| Deployment branches and tags | 只允许 tag：`v*`（或 `Selected tags` 里加 `v*.*.*`） |
| Required reviewers | 可选；想给发版加人工闸门就勾上 |
| Secrets | `NPM_TOKEN`（**可选**，见下一节） |

### `production`

| 项 | 值 |
|---|---|
| Deployment branches and tags | 只允许 tag `v*`（若常做 `main` 热部署，再加 `main`） |
| Required reviewers | **建议开启**：部署会重启线上服务 |
| Secrets | `DEPLOY_HOST`、`DEPLOY_USER`、`DEPLOY_SSH_KEY`、`DEPLOY_KNOWN_HOSTS` |
| Variables | `DEPLOY_PATH`、`DEPLOY_SERVICE`、`DEPLOY_PORT`（可选）、`DEPLOY_HEALTH_PORT`（可选）、`DEPLOY_KEEP_RELEASES`（可选）、`DEPLOY_EXTRA_SERVICES`（可选）、`DEPLOY_DSH_HOME`（可选） |

| 类型 | 名称 | 必填 | 说明 |
|---|---|---|---|
| Secret | `DEPLOY_HOST` | 是 | 服务器地址（示例 `<服务器地址>`） |
| Secret | `DEPLOY_USER` | 是 | 部署专用 SSH 用户；**不一定等于** systemd 的服务用户 |
| Secret | `DEPLOY_SSH_KEY` | 是 | 该 SSH 用户的**私钥全文**（含首尾行） |
| Secret | `DEPLOY_KNOWN_HOSTS` | 是 | `ssh-keyscan -H <服务器地址>` 的输出全文 |
| Variable | `DEPLOY_PATH` | 是 | 部署根目录，例如 `/opt/<应用名>` |
| Variable | `DEPLOY_SERVICE` | 是 | systemd 单元名，例如 `<应用名>` |
| Variable | `DEPLOY_PORT` | 否 | SSH 端口，缺省 `22`；必须是 1..65535 的纯数字，非法值在配置检查步骤失败 |
| Variable | `DEPLOY_HEALTH_PORT` | 否 | 本机探活端口，例如 `8766`；必须是 1..65535，不填就只检查 systemd，不做端口探测 |
| Variable | `DEPLOY_KEEP_RELEASES` | 否 | 保留最近几份 release，缺省 `5`；非数字回落 `5`，`0` 关闭清理 |
| Variable | `DEPLOY_EXTRA_SERVICES` | 否 | 逗号或空格分隔的附加服务名；会逐个 `restart` 并检查 `is-active --quiet` |
| Variable | `DEPLOY_DSH_HOME` | 否 | 只用于安装 profile patch 的 `DSH_HOME`，见第三节第 5 小节；**不改变 dsh 进程的 HOME** |

要点：

- 不要把上述任何真实值写进工作流或文档；示例里只有 `<占位符>`。
- `DEPLOY_KNOWN_HOSTS` 固定主机键。换机器/换主机键后必须同步更新，否则部署会以
  `Host key verification failed` 失败 —— 这是有意的，**不要**改成
  `StrictHostKeyChecking=no`。
- 非 dry-run 的配置检查只强制六个必填项（`DEPLOY_HOST`、`DEPLOY_USER`、`DEPLOY_SSH_KEY`、
  `DEPLOY_KNOWN_HOSTS`、`DEPLOY_PATH`、`DEPLOY_SERVICE`），并在非 dry-run 时校验
  `DEPLOY_PORT`。其余可选项由 `remote-deploy.sh` 在服务器上处理：`DEPLOY_HEALTH_PORT`
  和 `DEPLOY_EXTRA_SERVICES` 会校验，`DEPLOY_KEEP_RELEASES` 非法值回落 `5`，
  `DEPLOY_DSH_HOME` 不做存在性检查（装不上只警告）。
- 建议给 `production` 开 Required reviewers：部署会重启线上服务。

## 二、npm 鉴权：二选一

### 方案 A：Trusted Publishing（推荐，无需长期 token）

1. npmjs.com → `dsh-voice-web` → **Settings → Trusted Publisher**；
2. 选 **GitHub Actions**，填写：
   - Organization/User：GitHub 组织或用户名
   - Repository：本仓库名
   - Workflow filename：`release.yml`
   - Environment：`npm`
3. 不配置 `NPM_TOKEN` 即可。工作流会检查 npm 版本，低于 `11.5.1` 时自动
   `npm install -g npm@latest`，然后用 OIDC 发布并附 provenance。

### 方案 B：Automation token

1. npmjs.com → Access Tokens → 生成 **Automation** token（只给这一个包的发权限）；
2. 存进 `npm` environment 的 Secret：`NPM_TOKEN`；
3. 工作流发现它非空就写入临时 `~/.npmrc`（`chmod 600`，退出时由 `trap` 立即删除），
   发布参数完全一致（同样带 `--provenance`）。

两种方案都幂等：`npm view dsh-voice-web@<ver>` 已存在时直接跳过。

> 正式版发到 `latest`，`vX.Y.Z-beta.N` 发到 `next`。这样 beta 不会顶掉
> `npm install dsh-voice-web` 的默认版本。
>
> 根包 `dsh-pet-wearable` 默认不发；Release 手动触发时勾选 `publish_root_npm` 才会
> 一起发布，用于刷新 npm 页面。

## 三、服务器一次性准备

### 1. 专用 SSH 用户 + SSH key

下面 `deploy` 只是示例账号，换成实际的部署用户；**它不是服务用户**（见第 5 小节）。

```bash
# 本地生成（不要设 passphrase，CI 无法交互）
ssh-keygen -t ed25519 -C 'dsh-cd' -f ./dsh_cd -N ''

# 服务器上为部署用户安装公钥
DEPLOY_USER=deploy
sudo useradd -m -s /bin/bash "${DEPLOY_USER}"
sudo install -d -m 700 -o "${DEPLOY_USER}" -g "${DEPLOY_USER}" "/home/${DEPLOY_USER}/.ssh"
sudo sh -c "cat dsh_cd.pub >> /home/${DEPLOY_USER}/.ssh/authorized_keys"
sudo chmod 600 "/home/${DEPLOY_USER}/.ssh/authorized_keys"
sudo chown "${DEPLOY_USER}:${DEPLOY_USER}" "/home/${DEPLOY_USER}/.ssh/authorized_keys"
```

把 `dsh_cd` 私钥全文存进 `DEPLOY_SSH_KEY`。本地那份用完删掉。

### 2. known_hosts

```bash
ssh-keyscan -H <服务器地址> > known_hosts
# 如果 SSH 不在默认 22 端口：ssh-keyscan -H -p <端口> <服务器地址> > known_hosts
```

内容存进 `DEPLOY_KNOWN_HOSTS`。**不要**把这文件提交进仓库。

### 3. 最小 sudoers

部署脚本需要重启服务、查状态、看最近日志。只放行这几条，别给全量 sudo：

```bash
sudo visudo -f /etc/sudoers.d/dsh-deploy
```

```sudoers
# 路径以服务器上 `command -v systemctl` / `command -v journalctl` 为准
deploy ALL=(root) NOPASSWD: /bin/systemctl restart <服务名>, \
                            /bin/systemctl is-active <服务名>, \
                            /bin/systemctl is-active --quiet <服务名>, \
                            /usr/bin/journalctl -u <服务名> *
```

有 `DEPLOY_EXTRA_SERVICES` 时，为**每个**附加服务补上 `restart` 和
`is-active --quiet` 两项：

```sudoers
deploy ALL=(root) NOPASSWD: /bin/systemctl restart <附加服务>, \
                            /bin/systemctl is-active --quiet <附加服务>
```

注意 `sudo` 是**按参数精确匹配**的：少写 `--quiet` 就会在探活那一步失败。
`remote-deploy.sh` 使用 `sudo -n`，没有免密配置时会直接失败并触发回滚。

### 4. 目录形态、部署包与 systemd

部署脚本维护这个结构：

```
<DEPLOY_PATH>/
├── releases/<release-id>/   # 每次部署一份完整代码
├── shared/                  # 持久资产，部署永不覆盖
│   ├── .env
│   ├── models/
│   ├── tokens.txt
│   ├── MEMORY.md
│   ├── archives/
│   ├── certs/
│   ├── tls/                 # 可选
│   ├── plugins/             # 可选
│   ├── camera.yml           # 可选；有就覆盖模板
│   ├── camera.delegate.yml  # 可选；有就链进 release
│   └── background-tasks.jsonl
└── current -> releases/<release-id>
```

`remote-deploy.sh` 会把 `shared/` 里存在的 `.env`、`models`、`tokens.txt`、`MEMORY.md`、
`archives`、`certs`、`tls`、`plugins`、`background-tasks.jsonl` **软链**到新 release；`camera.yml`
和 `camera.delegate.yml` 有 shared 版本就用 shared，否则把部署包模板里的
`/path/to/dsh-pet-wearable` 字面替换成 `<DEPLOY_PATH>/current`。它**不会**创建
`shared/.env`、`shared/models/`、`tokens.txt` 等资产；首次部署前要自己放好。

`remote-deploy.sh` 是**以 SSH 用户身份**跑的：它要在 `<DEPLOY_PATH>` 下创建
`releases/<release-id>` 和 `current.tmp`，还要能删除旧 release。用 `sudo` 建完目录后，
确认 `DEPLOY_USER` 对 `<DEPLOY_PATH>` 和 `releases/` 有写权限（`chown` / ACL 都行）；
否则部署会在解压前失败，`current` 不动，但也不会自动回滚。

`DEPLOY_PATH` 必须是绝对路径、不能含 `..`，且不能是 `/`、`/root`、`/etc`、`/usr`
等系统目录；`DEPLOY_SERVICE` 与 `DEPLOY_EXTRA_SERVICES` 只允许 `A-Za-z0-9@._-`，
`RELEASE_ID` 只允许 `A-Za-z0-9._-`（没有 `@`）。这些校验都在解压前完成，非法值不会
留下半成品 release。

**部署包里有什么**（`scripts/pack-server-bundle.mjs` 的白名单）：

- 目录：`src/`、`mcp/`
- 文件：`package.json`、`package-lock.json`、`LICENSE`、`README.md`、
  `models/README.md`、`scripts/install-profile-patch.mjs`

因此部署包**不含** `.env`、`tokens.txt`、证书/私钥、`models/*.onnx`、`docs/`、
`tests/`、`bench/`、`packages/`、`node_modules/`、`tmp/`。打包时命中禁区会直接失败
（`isForbiddenBundleEntry`），不要靠「先打进去再删」。

部署 workflow 只做 `verify:secrets` + 打包；**它不会跑测试**。Release 的 gate 才跑
`test:all`，服务器的部署包也没有 `tests/` 可跑。不要把「部署成功」当成「测试通过」。

服务器解压后执行：

```bash
ONNXRUNTIME_NODE_INSTALL=skip npm ci --omit=dev --no-audit --no-fund
```

`node_modules/` 不在包里。默认会设 `ONNXRUNTIME_NODE_INSTALL=skip`，避免
`onnxruntime-node` 去拉 CUDA/TensorRT；需要 GPU 时在服务器上显式覆盖。依赖没变时，
手动 Deploy 可以勾 `skip_npm_ci` 省掉这一步；Release 自动部署不传这个输入，所以总会跑。

systemd 单元把工作目录指向 `current`，环境文件指向 `shared/.env`（不随版本切换）。
下面尖括号是占位符，`User=` / `Group=` 按服务器实际账号替换：

```ini
[Service]
# 不写 User= 时服务按 root 跑；要降权就写实际服务用户
User=<服务用户>
Group=<服务组>
WorkingDirectory=<DEPLOY_PATH>/current
EnvironmentFile=<DEPLOY_PATH>/shared/.env
ExecStart=/usr/bin/env node src/main.ts --listen 8766 --host 0.0.0.0 --agent dsh --dsh-sdk \
  --stt qwen-realtime --tts omni
Restart=always
RestartSec=3
```

几个要点：

- `--agent dsh` 和 `--dsh-sdk` 缺一不可；缺 `--dsh-sdk` 时 dsh 不挂 MCP 工具和
  `--patch`，模型只会说「工具不可用」。`--stt` / `--tts` 也可由 `shared/.env` 的
  `MIAI_STT` / `MIAI_TTS` 提供，但要与 unit 保持一致。
- 监听非本机地址（例如 `--host 0.0.0.0`）时，`src/bind-policy.ts` 要求同时配好
  `MIAI_TLS_KEY` / `MIAI_TLS_CERT` 与 `MIAI_TOKENS`，否则拒绝监听（退出码 2）。
- `DSH_PATCH` 必须指向切换后仍有效的路径，例如
  `<DEPLOY_PATH>/current/mcp/camera.yml`，不要写死某个 `releases/<id>`。
  `DSH_BIN` / `DSH_PATCH` 这类 dsh 启动环境键不要只写进 `shared/.env`：某些 dsh
  版本会拒绝 `only the launching environment may set` 的键，放 systemd unit 或显式
  `export`（见 [OPERATIONS.md](./OPERATIONS.md) 的环境变量表）。
- `--work-dir` 一旦确定就不要改：dsh 会话绑定创建目录，换目录后旧会话无法续。
  `MEMORY.md` 在 `--work-dir` 下；`mcp/mcp-memory.mjs` 的 `MEMORY_FILE` 也要指到同一处。
- `package.json` 要求 Node `>=22.18.0`；Workflow 用 Node 24 打包。服务器上的 node
  版本要满足这个下限。
- 改完 unit 要 `sudo systemctl daemon-reload`；改 `.env` 后重启服务。
- `shared/.env` 不存在时 `EnvironmentFile=` 会让 unit 启动失败，先放好再首次部署。

### 5. 服务用户、SSH 用户与 dsh 目录（`DEPLOY_DSH_HOME`）

`DEPLOY_USER` 只决定 **SSH 怎么登录**；systemd 里的 `User=` 才决定**服务以谁的身份跑**。
两者可以不同，但 dsh 的人设、会话指针、待补播和会话搜索都按**服务进程的 HOME**定位，
不是按 SSH 用户的 HOME。

现行规则（逐条对应代码）：

1. `scripts/install-profile-patch.mjs` 先把 `mcp/mcp-subagent-guard.mjs` 原子写到
   `<DSH_HOME>/profiles/sdk/mcp-subagent-guard.mjs`，再把 `mcp/profile.cordis.yml`
   原子写到 `<DSH_HOME>/profiles/sdk/cordis.patch.yml`。`DSH_HOME` 缺省 `~/.dsh`，
   空串/纯空白按未设处理。只看到 patch、没有守卫模块时，profile 里的插件会加载失败。
2. `remote-deploy.sh` 只在调用安装脚本的那一行把 `DEPLOY_DSH_HOME` 映射成 `DSH_HOME`：
   `DSH_HOME="${DEPLOY_DSH_HOME}" node .../install-profile-patch.mjs`。
   **它不修改 systemd，也不把 `DEPLOY_DSH_HOME` 传给 dsh 子进程。**
3. `src/session/sdk-process.ts` 用 `process.env` 启动 dsh，dsh 继承 systemd 的环境；
   本仓没有任何代码替 dsh 设 `HOME` 或 `DSH_HOME`。若 dsh 版本用 `DSH_HOME` 定位配置，
   必须在 systemd 里显式设成同一目录；只设 `DEPLOY_DSH_HOME` 不够。
4. 不设 `DEPLOY_DSH_HOME` 时，安装脚本写到**执行 `remote-deploy.sh` 的 SSH 用户的**
   `~/.dsh`。如果服务和 SSH 用户不同，服务读不到这份 patch —— 部署仍然成功，人设没上。
5. `mcp/mcp-sessions.mjs` 缺省扫 `SESSION_SEARCH_ROOT ?? ~/.dsh/sessions`；
   `src/session.ts` 的 superseded 清理也只看进程的 `~/.dsh/sessions`。它们都不读
   `DEPLOY_DSH_HOME`。dsh 的会话若放在别处，搜索根和清理根都会错位。
6. 会话指针 `~/.voice-agent/session.json`、后台任务账本 `~/.voice-agent/background-tasks.jsonl`
   同样按进程的 `homedir()` 定位；需要换位置时用 `VOICE_AGENT_SESSION` /
   `MIAI_TASK_LEDGER_FILE`，不是 `DEPLOY_DSH_HOME`。

**所以规则只有一句：`DEPLOY_DSH_HOME` 必须等于服务用户实际读取的 dsh 目录。
现行脚本不会因为不一致而失败**：安装失败只是一行警告，部署照样切版本。发现不一致必须
人工修正，不要让它静默写到 SSH 用户家里。

服务用户不同时：

```bash
# 1) 看服务实际用哪个用户、什么环境
systemctl show <服务名> -p User -p Environment

# 2) 看服务进程实际的 HOME / DSH_HOME
pid=$(systemctl show -p MainPID --value <服务名>)
sudo cat "/proc/${pid}/environ" | tr '\0' '\n' | grep -E '^(HOME|DSH_HOME)='

# 3) 把 GitHub Variable 设为该用户实际读取的 dsh 目录，例如
#    DEPLOY_DSH_HOME=<服务用户 HOME>/.dsh

# 4) 部署后核对 patch 的落点和时间
ls -l "<服务用户 HOME>/.dsh/profiles/sdk/cordis.patch.yml" "<服务用户 HOME>/.dsh/profiles/sdk/mcp-subagent-guard.mjs"
```

还要保证执行 `remote-deploy.sh` 的 SSH 用户**能进入并写入**这个目录。服务用户 HOME
可能只有属主可进入（例如 `700`）；如果不放开，安装脚本会报错，`remote-deploy.sh`
只把它吞成一行警告
（`安装 profile patch 失败（忽略，不影响主部署）`），然后继续切版本。没有自动校验，
部署日志出现这行警告就要当失败处理。

如果确实要让服务用非默认的 dsh 目录，正确顺序是：systemd 里设好 `HOME`/`DSH_HOME` →
把 `DEPLOY_DSH_HOME` 指到同一个目录 → 部署 → 用上面第 4 条核对文件时间 → 重启服务。
不要通过改 `DEPLOY_DSH_HOME` 去「修」一个服务根本没读的目录。

### 6. 从「原地部署」迁移到 shared/ + current

旧形态是代码、`.env`、`models` 全在 `<DEPLOY_PATH>` 根下。**部署脚本检测到
「没有 `shared/` 但根下有 `.env`」会直接拒绝（退出码 2）**，不会覆盖任何东西。
只认这个条件；根下没有 `.env` 的旧目录不会被拦。

一次性迁移（尖括号都是占位符，换成实际目录名；不要原样粘贴）：

```bash
APP_NAME=<应用名>
sudo systemctl stop <服务名>

cd "<DEPLOY_PATH>/.."
sudo mv "${APP_NAME}" "${APP_NAME}-inplace"
sudo mkdir -p "<DEPLOY_PATH>/releases" "<DEPLOY_PATH>/shared"

# 持久资产搬进 shared/
cd "${APP_NAME}-inplace"
for item in .env models tokens.txt MEMORY.md archives certs tls plugins \
            camera.yml camera.delegate.yml background-tasks.jsonl; do
  [ -e "$item" ] && sudo mv "$item" "<DEPLOY_PATH>/shared/"
done
cd ..

# 旧代码整体成为第一份 release，并让 current 指向它
sudo mv "${APP_NAME}-inplace" "<DEPLOY_PATH>/releases/legacy"
sudo ln -sfn "<DEPLOY_PATH>/releases/legacy" "<DEPLOY_PATH>/current"

# 旧 release 里补上软链，保证迁移后立刻能启动
cd "<DEPLOY_PATH>/releases/legacy"
for item in .env models tokens.txt MEMORY.md archives certs tls plugins \
            camera.yml camera.delegate.yml background-tasks.jsonl; do
  [ -e "<DEPLOY_PATH>/shared/$item" ] && sudo ln -sfn "<DEPLOY_PATH>/shared/$item" "$item"
done

sudo systemctl start <服务名>
```

确认服务正常后，手动触发一次 `Deploy`（ref 填 `main`）切到新布局。第一次部署成功后，
`releases/legacy` 会在清理旧版本时被保留到超出 `DEPLOY_KEEP_RELEASES` 为止。

> 迁移不会删除 `.env` / `models/*.onnx` / `tokens.txt` / 证书 / `MEMORY.md` /
> `archives/` / `background-tasks.jsonl`；它们只在 `shared/` 里存在，部署包本身也**禁止**
> 包含这些文件（打包时就会失败）。

## 四、日常操作

### 发一个正式版

```bash
npm run version:bump 1.2.3     # 改两份 package.json + 两份 lockfile
npm run verify:release         # 本地打一次包并做清单/安装冒烟（可选但推荐）
git add package.json package-lock.json packages/dsh-voice-web/package.json \
        packages/dsh-voice-web/package-lock.json
git commit -m "release: v1.2.3"
git tag v1.2.3
git push origin main --follow-tags
```

预发布同理，版本写 `1.2.3-beta.1`，tag 写 `v1.2.3-beta.1`。

只想验证流程、不发布：Actions → Release → Run workflow，`dry_run` 保持 `true`。
它会跑完 gate 与 pack（含真包安装冒烟），然后停。Release 的 `dry_run` 默认就是 `true`。

### 只部署服务端

Actions → **Deploy** → Run workflow：

| 输入 | 默认 | 说明 |
|---|---|---|
| `ref` | `main`（必填） | 要部署的 tag / 分支 / SHA；填历史 tag 就是回滚 |
| `dry_run` | `false` | 只打包并打印配置摘要（只报有/无，不打印值），不连服务器 |
| `skip_npm_ci` | `false` | 跳过服务器上的 `npm ci`；依赖没变时用 |

它不会发 npm，也不建 Release。Release 自动调用 Deploy 时只传 `ref`，所以
`dry_run=false`、`skip_npm_ci=false`，**每次自动部署都会在服务器上跑 `npm ci`**。

Deploy 工作流本身的实际参数：

- `environment: production`；`permissions: contents: read`；
- `concurrency: deploy-production`，`cancel-in-progress: false`；超时 15 分钟；
- checkout `inputs.ref || 'main'`，Node 24；
- 先 `npm run verify:secrets`，再 `pack-server-bundle.mjs --out .../dsh-server.tar.gz`；
- SSH 选项：`-o Port=<DEPLOY_PORT|22>`、`StrictHostKeyChecking=yes`、
  `UserKnownHostsFile=<临时 known_hosts>`、`BatchMode=yes`、`IdentitiesOnly=yes`、
  `ConnectTimeout=20`；
- 远端临时目录 `/tmp/dsh-deploy-<run-id>-<run-attempt>`；远端执行脚本时用 `trap` 删除。
  上传/建立目录阶段就失败时 trap 还没设上，可能留下一个空临时目录，可手工清理；
- `RELEASE_ID=<run-id>-<run-attempt>-<短 SHA>`，一眼能对上本次部署的 commit；
- 远端环境变量：`DEPLOY_PATH`、`DEPLOY_SERVICE`、`RELEASE_ID`、`BUNDLE_PATH`、
  `DEPLOY_HEALTH_PORT`、`DEPLOY_KEEP_RELEASES`、`DEPLOY_EXTRA_SERVICES`、
  `DEPLOY_DSH_HOME`、`SKIP_NPM_CI`。

### 探活与自动回滚

`remote-deploy.sh` 在切 `current` 之前先记下旧的 `current` 解析路径，然后：

1. 解压到 `releases/<release-id>`，`chmod -R u+rwX,go+rX,go-w`，链 shared 资产；
2. 视 `SKIP_NPM_CI` 跑 `npm ci --omit=dev`；
3. 安装 camera 模板/共享配置与 profile patch；
4. `ln -sfn` 到 `current.tmp` + `mv -Tf` 原子切换；
5. `sudo -n systemctl restart <服务名>`；
6. 等 2 秒（`HEALTH_WAIT_SEC` 小于 2 时按较小值）后查 `is-active --quiet`，
   再等到总共 6 秒（`HEALTH_WAIT_SEC` 缺省 6）复查一次；
7. 若配置了 `DEPLOY_HEALTH_PORT`，再探 `127.0.0.1:<port>`：优先 `ss -ltn`，
   其次 `nc -z`，最后用 node 建一条 TCP 连接。**这是 TCP 监听探活，不是 HTTP
   健康检查端点**；
8. 逐个重启 `DEPLOY_EXTRA_SERVICES` 并查 `is-active --quiet`；
9. 成功后才按 `DEPLOY_KEEP_RELEASES` 清理旧 release。

**切换 `current` 之后**任何一步失败都会 `rollback`：

- 有可回滚的旧 `current`（且不是本次 release）时，原子切回旧目录，再
  `sudo -n systemctl restart`；
- 打印最近 40 行 `journalctl -u <服务名> --no-pager`（不含 `.env`）；
- 以退出码 1 结束。

切换**之前**的失败（解压、`npm ci`、camera 模板）不叫回滚：`trap cleanup_pre_switch`
会删掉半成品 release，`current` 和正在跑的服务都不动，旧版本继续服务。camera/profile
安装里 profile 那段是尽力而为，失败只警告，不会让整次部署失败。

**首次部署没有旧 `current` 时不会自动回滚**：`current` 会留在新 release，脚本只打印
「没有可回滚的历史版本（首次部署）」并退出 1。这时要人工判断是修配置还是手工切回。

自动回滚只恢复 `current` 软链并重启旧版本；它**不会**回滚 `shared/` 资产（部署本来
就不写它们），也**不会**恢复被迁移改过的目录形态。`DEPLOY_EXTRA_SERVICES` 失败时，
回滚也只处理主服务，不会把附加服务重启回旧状态。回滚后仍要看日志确认旧版本真的起来了。

`DEPLOY_KEEP_RELEASES` 的清理按目录 mtime 保留最近 N 份，并且**永不删当前 release
和上一个 `current` 目标**；即使它们排在 N 之外也会保留。`0` 关闭清理。

### 手动回滚（服务器上，仅紧急）

**推荐**仍是用 Deploy 填上一个正常版本的 tag，让脚本做原子切换和探活。
手动只用于 CI/SSH 不可用时：

```bash
cd "<DEPLOY_PATH>"
ls -1dt releases/*/                 # 挑一个要回的 release
sudo ln -sfn "<DEPLOY_PATH>/releases/<旧id>" current.tmp
sudo mv -Tf current.tmp current
sudo systemctl restart <服务名>
sudo systemctl is-active <服务名>
tail -n 40 <(sudo journalctl -u <服务名> --no-pager)
```

不要 `rm -rf current` 再建 —— 中间会有一段时间没有 `current`。手动切换没有自动探活，
`is-active` 绿了也不等于端口已经监听，必要时自己再查 `ss -ltn`。

### 密钥与文件权限

GitHub 侧：

- `DEPLOY_SSH_KEY` 只存 Environment Secret，不写进工作流、不写进日志；
- workflow 把它写到 `${RUNNER_TEMP}/deploy_key` 并 `chmod 600`，known_hosts 同样
  `chmod 600`；`Clean up local credentials` 步骤是 `if: always()`，失败也会删；
- `StrictHostKeyChecking=yes` + 固定的 `DEPLOY_KNOWN_HOSTS`，不要为了省事关掉；
- `npm run verify:secrets` 只扫**已跟踪文件**：拦禁区路径、高置信度密钥形态和真实
  公网 IPv4；它不扫 git 历史，也不替代轮换。命中了先清理再提交，输出不会回显原文。

服务器侧（部署脚本**不会**替你修这些权限）：

- `shared/.env` 通常由 systemd 以 root 读入；`shared/tokens.txt`、TLS 私钥、`certs/`
  下的私钥是**服务进程**要读的，必须对服务用户可读。建议 `600`（属主设成实际读取者），
  或 `640` + 包含服务用户的属组；不要把凭据放成 `644`；
- `shared/` 本身不要让无关用户可写；服务用户与 SSH 用户不同时，用属主/属组解决，
  不要用 `chmod 777`；
- `shared/models/*.onnx` 只需服务用户可读；部署包不带模型；
- 代码 release 由脚本设成 `u+rwX,go+rX,go-w`；`profile patch` 只是人设配置，不是密钥，
  不要求 `600`；
- `DEPLOY_DSH_HOME` 指向的目录必须让 SSH 用户可进入、可写，否则安装静默失败；
- `session.json` / `background-tasks.jsonl` 及其目录要对**服务用户**可写，否则会话指针保存
  失败或后台任务账本与待补播 Outbox 无法落盘。

## 五、失败时看什么

| 现象 | 先看 |
|---|---|
| gate 失败 | `bump-version.mjs --check` 的报错：tag 与仓内版本不一致；再看 `verify:secrets` / typecheck / time-knobs / formal / mutate / tests 哪一步红 |
| pack 失败 | 清单校验输出：缺哪个文件 / 混进哪个禁区文件 |
| npm 403 | 上一节；Trusted Publisher 的 workflow / environment 是否写对 |
| npm 已发布、Release 失败 | 直接重跑工作流：npm 幂等跳过，Release 覆盖附件 |
| 部署 `Host key verification failed` | `DEPLOY_KNOWN_HOSTS` 过期；重新 `ssh-keyscan -H` |
| 部署配置检查失败 | 六个必填 Secret/Variable 是否齐；`DEPLOY_PORT` 是否 1..65535 纯数字 |
| 部署后服务起不来 | 脚本已尝试自动回滚并打印 40 行 journalctl；首次部署不会回滚。再查 `shared/.env` 与 unit 的 `User=`/`HOME` |
| 部署成功但人设不对 | `DEPLOY_DSH_HOME` 是否等于服务用户实际读取的 `~/.dsh`；日志里有没有「安装 profile patch 失败」；patch 的 mtime 是否是本次 |
| 部署成功但 `search_sessions` 空 | `SESSION_SEARCH_ROOT` 是否指向 dsh 实际会话根（默认 `~/.dsh/sessions`），不是 `DEPLOY_DSH_HOME` |
| 迁移被拒绝（退出码 2） | 按第三节第 6 小节迁移到 `shared/` + `current` |
