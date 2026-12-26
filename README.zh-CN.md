<div align="center">
  <img src="icon.png" width="112" alt="Doubao CLI provider for Paseo">
  <h1>Doubao CLI for Paseo</h1>

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](https://github.com/the-shop/mitnc/blob/v1.1/LICENSE)
  <p><strong>把字节跳动官方 <code>doubao</code> CLI 接入 Paseo</strong>：流式输出、原生会话续聊、动态模型发现，以及零运行依赖的自研 ACP v1 驱动。</p>
  <p>
    <a href="https://paseo.sh/plugins/exposir/doubao-cli"><img alt="Paseo 官方插件市场：已收录" src="https://img.shields.io/badge/Paseo_Registry-已收录-16a34a"></a>
    <a href="https://github.com/exposir/doubao-cli-paseo-provider/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/exposir/doubao-cli-paseo-provider/actions/workflows/ci.yml/badge.svg"></a>
    <img alt="Paseo 0.15+" src="https://img.shields.io/badge/paseo-%3E%3D0.15-6f42c1.svg">
    <img alt="Node 22+" src="https://img.shields.io/badge/node-%3E%3D22-5fa04e.svg">
    <img alt="零运行依赖" src="https://img.shields.io/badge/runtime_deps-0-0ea5e9.svg">
    <img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue.svg">
  </p>
  <p>
    <a href="https://paseo.sh/plugins/exposir/doubao-cli"><strong>Paseo 官方插件市场</strong></a> ·
    <a href="https://github.com/getpaseo/paseo/discussions/11458">社区讨论</a> ·
    <a href="README.md">English</a> ·
    <a href="docs/PRODUCTION.md">生产说明</a> ·
    <a href="docs/TESTING.md">测试文档</a> ·
    <a href="CHANGELOG.md">更新日志</a>
  </p>
</div>

> [!TIP]
> **已通过审核并上架 [Paseo 官方插件市场](https://paseo.sh/plugins/exposir/doubao-cli)**（`exposir/doubao-cli`）。可直接在 Paseo 客户端的 **设置 → 插件** 中安装，或一行命令安装：`paseo plugin add exposir/doubao-cli`。

<p align="center">
  <img src="docs/assets/demo.gif" width="860" alt="在 Paseo 中以 ACP 模式运行豆包 CLI：流式定位问题、交互式 Edit Diff 与 Bash 审批及验证结果">
  <br>
  <sub><em>在 Paseo（ACP 模式）中运行 Doubao 2.1 Pro：流式定位 bug、弹出 Edit Diff 与 Bash 交互审批、执行并验证修复。</em></sub>
</p>

## 快速开始

确保 Paseo daemon 主机上已安装并登录官方 `doubao` CLI（`doubao auth status` 返回 `0`），然后从 [Paseo 官方插件市场](https://paseo.sh/plugins/exposir/doubao-cli) 一行安装：

```bash
paseo plugin add exposir/doubao-cli
paseo plugin ls
paseo run --provider doubao "只回复：PONG"
```

默认使用内置 **ACP** 驱动（`doubao acp serve`），开箱即支持交互式 Edit / Bash 工具审批、提问表单、视觉读图、斜杠命令、思考流和 `stdio` MCP 透传。如果需要空闲零常驻进程的无头模式，可在 daemon 环境变量中切换回 `stream-json`：

```bash
export DOUBAO_PASEO_TRANSPORT=stream-json
```

<details>
<summary>从源码安装（本地开发）</summary>

```bash
git clone https://github.com/exposir/doubao-cli-paseo-provider.git
cd doubao-cli-paseo-provider
npm install
paseo plugin install .
```

</details>

---

## 为什么做这个

这个插件将豆包 CLI 接入 Paseo。默认的原生 **ACP** 驱动连接 `doubao acp serve`，提供交互式审批、斜杠命令、
云端 Skills、思考流、计划、视觉读图和历史回放；可选的 `stream-json` 模式每轮启动一个无头进程，使用豆包分配的会话 ID 续聊。

## 特性

| | |
| --- | --- |
| **流式输出** | `stream_event` 增量合并为少量时间线更新，而不是每个 token 一条。 |
| **原生续聊** | ACP 使用 `session/load` 恢复已绑定的云端会话；`stream-json` 使用 `--resume`。 |
| **原生 ACP 能力** | 默认 ACP 支持交互式工具审批、图片文件供豆包 Read 视觉读取、交互问题、工作区文本回调和 `systemPrompt`。 |
| **动态目录** | 模型、每个模型的 effort 档位和默认值来自 `doubao model list --output-format json`，不硬编码、不依赖中英文文案。 |
| **会话发现** | Paseo 通过 `doubao --list --output-format json` 或 ACP `session/list` 获取会话。 |
| **工具卡片** | `tool_use` / `tool_result` 映射为 Paseo 的 shell、read、write、edit、search、fetch 卡片，带 running/completed/failed 状态。 |
| **无全局队列** | 一个长任务不会阻塞目录读取、配置修改或其它会话。 |
| **资源护栏** | 并发上限、单轮时限、停滞看门狗、输出字节上限、磁盘余量下限。 |
| **探测有超时** | CLI 卡死不会拖住 Paseo 的 provider 目录。 |
| **干净退出** | 子进程被登记、退出时回收；daemon 被硬杀后，下次启动会扫掉残留。 |

## 工作原理

```mermaid
flowchart LR
    A[Paseo 客户端] -->|WebSocket| B[Paseo daemon]
    B --> C[豆包 provider 插件]
    C -->|stream-json 每轮拉起 或 ACP stdio| D[doubao CLI]
    D -->|NDJSON / JSON-RPC 2.0| C
    C -->|时间线与审批事件| B
    B --> A
```

内置两种传输模式（零额外运行依赖）：

- **`acp`（默认）**：直接通过双向 JSON-RPC 2.0 对接 `doubao acp serve`，空闲自动回收进程，下次交互通过 `session/load` 透明热重载云端会话。

- **`stream-json`（通过 `DOUBAO_PASEO_TRANSPORT=stream-json` 启用）**：每轮启动一个 CLI 进程，提示词通过标准输入（`-p -`）传入，续聊走 `--resume <原生id>`：

```bash
doubao --resume <原生id> -p - --output-format stream-json \
       -C <工作区> --model <模型id> --effort <档位> --permission-mode <模式>
```

| 能力 | `acp`（默认） | `stream-json`（`DOUBAO_PASEO_TRANSPORT=stream-json`） |
| --- | --- | --- |
| 进程模型 | 常驻 stdio 会话，默认空闲 5 分钟自动回收 | 每轮一个进程，空闲 0 RSS |
| 原生续聊 | `session/load`（透明热重载） | `--resume <原生id>` |
| 交互式工具审批 | 支持（`session/request_permission` → `paseo permit`） | 不支持（无头模式服务端审批会被自动拒绝） |
| 交互式提问表单 | 支持（`elicitation/create` → Paseo `question`） | 不支持 |
| 图片输入 | 通过会话私有临时文件交给豆包 Read 真视觉识别 | 文本摘要 |
| 工作区文本与 `systemPrompt` | `resource_link` + `fs/read_text_file`（64 KiB 上限）与干净首轮 `systemPrompt` | 提示词文本拼接 |
| 斜杠命令、Skills、计划、思考流 | 支持（`command` / `skill` 分类、思考流、计划更新） | 不支持 |
| `stdio` MCP 透传 | 支持 | 不支持 |

## 前置要求

| 项 | 版本 |
| --- | --- |
| Paseo | >= 0.15.0（已对 0.15.0、0.17.6 和 0.18.1 做类型检查） |
| Node | >= 22 |
| 豆包 CLI | 已安装并登录（`doubao auth status` 退出码为 0） |

## 使用

```bash
# 单次任务
paseo run --provider doubao "解释一下这个仓库的架构"

# 指定模型和推理档位
paseo run --provider doubao --model <模型id> --thinking max "重构数据层"

# 继续已有 agent
paseo send <agent-id> "给这次改动补测试"
```

模型 id 和档位以你账号下 CLI 返回的为准：

```bash
doubao model list --output-format json
```

## 资源护栏

所有限制都在 provider 内强制执行，避免失控任务拖垮 daemon 的内存或主机的磁盘。

| 限制 | 默认 | 触发后 |
| --- | --- | --- |
| `maxConcurrentTurns` | 4 | 两种传输及所有连接共用的活跃轮次上限，超出时返回 `TOO_MANY_TURNS` |
| `maxTurnMs` | 30 分钟 | 终止本轮，`TURN_TIMEOUT` |
| `stallTimeoutMs` | 10 分钟 | 无输出则终止，返回 `TURN_STALLED`（高于豆包自身 5 分钟工具等待上限）。ACP 等待审批时暂停停滞计时 |
| `idleRuntimeMs`（ACP） | 5 分钟 | 回收空闲 CLI 进程，下次发消息或改配置时自动恢复 |
| `maxAssistantBytes` | 4 MiB | 回复按整轮累计，工具调用前后共用预算。ACP 思考使用同样大小的独立预算。截断保留完整的 UTF-8 字符，并加标记 |
| `maxStderrBytes` | 64 KiB | 错误详情截断并标记 |
| `maxPromptBytes` | 1 MiB / 262,144 码点 | 启动前拒绝，`PROMPT_TOO_LARGE` |
| `minFreeDiskBytes` | 512 MiB | 拒绝本轮，`DISK_LOW` |

单次工具调用的卡片输出上限为 64 KiB，避免一条命令把 daemon 撑大。
两种传输都可以取消磁盘探测等待。若 `statfs` 超过五秒，provider 记录告警并继续本轮。

无需重新构建即可调整：

```bash
export DOUBAO_PASEO_MAX_TURNS=1
export DOUBAO_PASEO_MIN_FREE_DISK_MB=1024
```

| 环境变量 | 对应限制 |
| --- | --- |
| `DOUBAO_PASEO_TRANSPORT` | `acp`（默认，`doubao acp serve`）或 `stream-json` |
| `DOUBAO_PASEO_MAX_TURNS` | `maxConcurrentTurns` |
| `DOUBAO_PASEO_MAX_TURN_MS` | `maxTurnMs` |
| `DOUBAO_PASEO_STALL_MS` | `stallTimeoutMs` |
| `DOUBAO_PASEO_IDLE_MS` | `idleRuntimeMs`（仅 ACP，`0` 禁用空闲回收） |
| `DOUBAO_PASEO_MAX_TEXT_BYTES` | `maxAssistantBytes` |
| `DOUBAO_PASEO_MAX_STDERR_BYTES` | `maxStderrBytes` |
| `DOUBAO_PASEO_MAX_PROMPT_BYTES` | `maxPromptBytes` |
| `DOUBAO_PASEO_MIN_FREE_DISK_MB` | `minFreeDiskBytes` |

### ACP 模式（默认）

默认（或显式设置 `DOUBAO_PASEO_TRANSPORT=acp` / `createDoubaoProvider({ transport: "acp" })`）即使用自研豆包原生 ACP v1 驱动。它零新增运行依赖，直接通过 JSON-RPC 2.0 对接 `doubao acp serve`（2.38.4+），兼容 Paseo **0.15.0**、**0.17.6** 和 **0.18.1**。宿主提供 `session.launch_wrap` 时可包装会话启动命令。如需回退至无头每轮进程模式，设置 `DOUBAO_PASEO_TRANSPORT=stream-json`。

<p align="center">
  <img src="docs/assets/acp-approval.png" width="760" alt="Paseo ACP 模式下的交互式 Edit Diff 审批界面">
  <br>
  <sub><em>ACP 模式下在 Paseo 中原生渲染的交互式 Edit Diff 审批卡片。</em></sub>
</p>

```bash
# 用 ACP 模式跑临时 daemon 端到端验证
DOUBAO_PASEO_TRANSPORT=acp npm run e2e

# 在另一终端查看并放行交互式工具审批
paseo permit ls
paseo permit allow <agent-id>
```

- 新会话就绪时即可看到 `/compact` 等命令和账号 Skills。ACP 同时支持 `stdio` MCP 透传、交互式工具审批（`paseo permit ls` 展示实际命令/路径摘要）、思考流、计划和完整工具卡片（`shell`、`read`、`write`、`edit`、`search`、`fetch`、`think`、`switch_mode`）。
- 默认空闲五分钟后回收进程（典型 RSS 约 150 MB）。下次发消息或改配置时，已绑定云端的会话自动加载，恢复服务端仍提供的配置选项，跳过历史回放。零轮会话会重建，豆包在首轮完成后才持久化原生 ID。
- 中断、超时和关闭会话时，先结束待审批请求与待答表单并发送 `session/cancel`。若五秒内仍无回包，驱动会强杀本地 POSIX 进程组，并保留已绑定的会话 ID 供下次加载。启动失败和异常退出会附上有字节上限的 stderr。
- 协商 `prompt.image` 后，图片附件会写入会话私有临时文件（单图解码上限 20 MiB，目录权限 `0700`、文件权限 `0600`，会话关闭及进程退出自动清理），以文本路径交给豆包原生 Read 工具。写入任何图片前先按系统提示头和附件路径上界校验，发送前再校验实际提示词。
- `elicitation/create` 映射为 Paseo 原生交互问题（`kind: "question"`），支持单选、多选、自由文本和自定义 `:text` 回答。`fs/read_text_file` 在 64 KiB 内读取工作区文本，多个 `resource_link` 共用同一轮 64 KiB 累计预算，超限、二进制或工作区外文件自动安全回退为文本摘要。
- `init`、`review`、`compact`、`agent-new` 与云端 Skills 会分别标记为 `command` 和 `skill`。新未绑定会话的首条普通消息注入一次 `systemPrompt`（保持用户时间线干净），斜杠命令和续聊会话会跳过注入。
- provider 元数据提供文档 URL、安装 URL 和可识别版本号的 `installation.inspect`。

### 回复展示与会话恢复

- 没有工具调用隔开的连续回复块会合成一条消息。Paseo 折叠回合时，正文和免责声明仍一起显示。
  两种传输的实时回复和 ACP 的 `history: "replay"` 都适用。`stream-json` 收到覆盖旧内容的修订时使用新的消息 ID。
- 混入回复的 `<interaction_ask>` 会流式转换成 Markdown，保留围栏代码块、行内代码和缩进代码块。
  每次更新只在已显示的文本后追加。
- ACP 历史回放给每条文本单独分配额度，总预算用满时优先保留近期内容。回放会移除与当前系统提示词
  精确匹配的 `[System instructions]` 包装。未来 CLI 若输出非文本块，资源和带 URI 的图片会转成可读文本或链接，
  音频和无 URI 的图片会显示文本占位。
- 两种传输都识别两种持久化会话 ID 字段。只要 CLI 仍能加载该 ID，切换传输也能续聊同一个原生会话。
- ACP 工具卡识别网页抓取 URL，保留搜索结果、创建文件的内容或 diff，并把审批帧里的命令信息带到后续更新。
  通用 Shell 标题改用命令首行摘要。

## 安全边界

插件不提供沙箱。无头 `-p` 模式下，Paseo 无法拦截工具审批：工作区内的常规操作会在没有确认的
情况下直接执行（实测 doubao 2.38.4 无 TTY 时 `ask_risky` 和 `ask_always` 都会直接写工作区文件），
而触发服务端交互审批的操作会被 CLI 自动拒绝并在结果中返回 `permission_denials`。

需要隔离时，把 daemon 或工作区放进容器、沙箱或独立用户下运行；不要把它指向不能接受无人值守
写入的目录。`stream-json` 在工具调用试图启动嵌套的豆包或 Paseo 轮次时终止当前轮次并取消工具卡。
新会话会有一条可关闭的警告说明审批行为。受控环境可用
`DOUBAO_PASEO_SUPPRESS_NOTICES=1` 关掉。

## 开发

```bash
npm install
npm run typecheck
npm test          # 单元测试，不需要 CLI
npm run test:live # 单元测试 + 5 个真实 CLI 用例
npm run e2e       # 临时 daemon：安装、运行、续聊
npm run e2e:draw  # 三轮绘画流程
npm run soak      # 20 轮真实任务：RSS、孤儿进程、重启续聊
npm run scenarios # 日常任务、图片、长任务、并发上限
```

| 测试 | 覆盖 |
| --- | --- |
| `stream.test.ts` | NDJSON 拆包、CRLF、UTF-8 跨包、增量、result 优先级、截断 |
| `sanitize.test.ts` | 流式问题标签清洗、代码保护、128 组 UTF-8 切分下的单调追加 |
| `catalog.test.ts` | 模型列表映射、重复 id、TTL、并发合并、失败回退 |
| `sessions.test.ts` | `--list` 映射、持久化 id |
| `args.test.ts` | 新会话与续聊的参数顺序 |
| `prompt.test.ts` | 文本、图片、文件、PR/Issue、Review 格式化 |
| `errors.test.ts` | stderr 清理、错误码 |
| `session.test.ts` | 假 CLI 驱动的状态机：续聊、中断、超时、关闭 |
| `provider.test.ts` | 注册、能力协商、分发、并发、异常分支 |
| `cli.test.ts` | 协议行提取、ACP 参数剥离、版本与 `installation.inspect` 探测 |
| `limits.test.ts` | 环境变量、非法值、UTF-8 截断 |
| `performance.test.ts` | 2 万 delta 保持线性 |
| `reaper.test.ts` | 只回收带标记的孤儿进程 |
| `tools.test.ts` | tool_use/tool_result 提取、工具卡片详情、输出封顶 |
| `acp.test.ts` | 原生 JSON-RPC、stdio 生命周期、图片、问题、文件系统回调、命令分类、系统提示词、安装元数据、资源护栏和进程回收 |

完整矩阵和环境变量见 [docs/TESTING.md](docs/TESTING.md)。

## 能力现状与边界

本插件已针对 **豆包 CLI 2.38.4** 与 **Paseo SDK 0.15.0 / 0.17.6 / 0.18.1** 完成 Linux 与 macOS 双端实网验证，可用于日常主力工作流。

### 已实现并验证（插件侧）

| 维度 | 状态 | 说明 |
| --- | --- | --- |
| **流式展示与清洗** | 已验证 | 连续回复块（含免责声明）在实时流与 ACP `history: "replay"` 中合并为单条消息，适配 Paseo 回合折叠；偶发泄露的 `<interaction_ask>` 流式转为 Markdown 且保护代码块；`stream-json` 非前缀覆盖修订切换新消息 ID，避免重复拼接 |
| **审批与交互提问** | 已验证（ACP） | `session/request_permission` → `paseo permit`（带实际命令/路径摘要）；`elicitation/create` 支持单选、含逗号选项多选、自由文本及 `:text` 自定义回答 |
| **工具卡片与命令** | 已验证（ACP） | 支持 `shell`（泛化标题取命令首行、审批帧命令透传后续更新）、`read`、`write`（保留内容/diff）、`edit`、`search`（保留候选链接）、`fetch`（URL 准确归类）、`think`、`switch_mode`；支持 `plan` 更新、`command`/`skill` 分类与 `stdio` MCP 透传 |
| **多模态与附件** | 已验证（ACP） | 通过 `prompt.image` 支持单图/多图真视觉识别（`0700`/`0600` 私有临时文件、写盘前准入校验、退出自动清理）；`resource_link` + `fs/read_text_file` 共享 64 KiB 累计预算；二进制附件安全降级；内置面向未来 CLI 版本的非文本 ACP 块降级渲染 |
| **会话恢复与资源护栏** | 已验证（双传输） | ACP 与 `stream-json` 跨传输续聊（双向识别 `sessionId` / `doubaoSessionId`）；回放按条独立预算、优先保留近期内容并精准剥离 `[System instructions]`；回复与思考独立 4 MiB 预算、`stream-json` 跨工具整轮上限；全局默认 4 并发；可取消 5 秒磁盘探测；空闲回收 + 透明 `session/load`；POSIX 进程组零孤儿清理 |
| **测试与覆盖率** | 已验证 | SDK `0.17.6`/`0.18.1` 通过 **317** 个单测，含 **92** 个 ACP 用例。此前 Linux（`swas`）真机套件 **309/309** 通过，Linux 和 macOS（`menglingyu`，Paseo `0.18.1`）均验证过 daemon 和 ACP，另有 `stream-json` 8/8 场景、20 轮长跑（RSS 峰值 166 MB、增长 0 MB）和中途取消验证。 |

### 豆包 CLI 2.38.4 上游边界（插件层无法绕过）

| 边界项 | 当前表现 | 原因 |
| --- | --- | --- |
| **富媒体与业务卡片** | 生图、HTML/PDF 文件交付、行情/车次/门店卡片只能以文本、链接或路径送达，无原生输出附件或结构化卡片 | 豆包 CLI `2.38.4` 的 ACP 协议层只输出 `text` 内容块（内部 85 种 `BLOCK_*` 中有 54 种未映射给 ACP）。若上游未来输出非文本块，插件已具备降级渲染能力 |
| **`auto` 审批模式** | ACP 下不可用，仅暴露 `default`、`plan`、`bypass_permissions` | 豆包 CLI `2.38.4` 的 ACP `availableModes` 未开放独立 CLI 的 `auto` 模式 |
| **缺失的 ACP 协议能力** | 不支持 token/上下文用量条（`usage_update`）、回合中插话（`prompt.steer` 返回 `-32901 busy`）、`session/revert` 与 `session/archive` | 豆包 CLI `2.38.4` ACP 服务端尚未实现 |
| **HTTP / SSE MCP** | 插件自动过滤，仅透传 `stdio` MCP 服务 | 豆包 CLI `2.38.4` 声明 `mcpCapabilities: {}` |
| **云端与工作流上限** | 单个过大请求约 90–100 秒会被云端切断；`planReview` 与双子代理并发未在 ACP 打通 | 豆包云端服务与 CLI `2.38.4` 运行时限制，大分析请拆分提示词 |

### 传输模式与验证范围边界

- **`stream-json` 无头模式**：无法经 Paseo 拦截交互式审批（需要审批请使用 ACP）；图片附件仍以文本摘要传入；中断先发 `SIGINT`，3 秒后升级为 `SIGKILL`。
- **模型目录缓存**：按启动参数与工作区缓存 5 分钟，账号侧模型变更存在最多 5 分钟延迟。
- **前端 UI 回归边界**：自动化测试覆盖真实 daemon、三版 Paseo SDK 及字节级模拟 Paseo `0.18.1` 的 delta 投影与 `collapseTurns` 规则，但**不包含** Paseo iOS/Web 客户端界面的像素级自动化截图回归。

## 排错

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `plugin ls` 显示 `disabled` | 插件全局关闭 | 配置 `pluginsEnabled: true` |
| `Expected a relative path to a PNG` | 图标用了 SVG | 指向 `icon.png`（`node scripts/make-icon.mjs`） |
| `Unrecognized key: "listen"` | 配置层级错误 | 应为 `daemon.listen` |
| 续聊丢上下文 | 原生 id 没持久化 | 检查是否出现 `session.persistence` 事件 |
| `Workspace not found` | 工作区 id 过期 | 在新项目里用 `--new-workspace local` |
| 报 `DISK_LOW` | 低于磁盘余量下限 | 清理空间或调低 `DOUBAO_PASEO_MIN_FREE_DISK_MB` |
| 长分析报 `SIGNAL_SIGKILL` | 单个请求超过 CLI 服务时限 | 拆分提示词分步执行 |
| `stream-json` 失败中包含 `log_id` | 豆包返回了云端请求追踪 ID | 排查时附上此 ID |

## 许可证

[MITNC-1.1](LICENSE)
