豆包 CLI 插件将字节跳动官方 `doubao` 编程代理 CLI 接入 Paseo 作为原生 provider（`doubao`）。对话直接在 Paseo 常规 agent 界面中进行，支持流式回复、原生会话续聊、动态模型与推理档位发现以及工具调用卡片。本插件为社区作品，与字节跳动或 Paseo 官方无隶属关系。

## 工作原理

插件内置两种零额外运行依赖的传输模式，在 daemon 所在主机上通过本地 stdio 子进程驱动 `doubao`：

- **`acp`（默认）**：直接以双向 JSON-RPC 2.0 对接 `doubao acp serve`，按会话维护常驻 stdio 运行时，默认空闲 5 分钟后自动回收，下次发消息或修改配置时通过 `session/load` 透明恢复已绑定的云端会话。
- **`stream-json`（通过 `DOUBAO_PASEO_TRANSPORT=stream-json` 启用）**：每轮启动一个 `doubao -p - --output-format stream-json` 进程，通过标准输入传递提示词，使用 `--resume` 续聊已有会话；空闲时不常驻 CLI 进程。

模型列表、各模型推理档位及默认值通过 `doubao model list --output-format json` 动态发现，按启动环境与工作目录缓存 5 分钟；已有会话通过 `doubao --list --output-format json` 或 ACP `session/list` 发现。

## 配置前提

- 在 Paseo daemon 主机上安装并登录官方 `doubao` CLI，确保 `doubao auth status` 返回退出码 0（未登录时先运行 `doubao login`）。
- 确保 `doubao` 位于 daemon 的 `PATH` 中，或在 Paseo 的 provider 命令覆盖项中指定路径。
- 环境要求：daemon 主机需 Paseo `>=0.15.0`、Node.js `>=22`。已在 Linux 与 macOS 上基于豆包 CLI `2.38.4` 及 Paseo `0.15.0`、`0.17.6`、`0.18.1` 验证。
- 可通过 daemon 环境变量调整传输与资源上限：`DOUBAO_PASEO_TRANSPORT`（默认 `acp`，或 `stream-json`）、`DOUBAO_PASEO_MAX_TURNS`（默认 `4`）、`DOUBAO_PASEO_MAX_TURN_MS`（默认 `1800000`）、`DOUBAO_PASEO_STALL_MS`（默认 `600000`）、`DOUBAO_PASEO_IDLE_MS`（仅 ACP，默认 `300000`）、`DOUBAO_PASEO_MAX_TEXT_BYTES`（默认 `4194304`）、`DOUBAO_PASEO_MAX_STDERR_BYTES`（默认 `65536`）、`DOUBAO_PASEO_MAX_PROMPT_BYTES`（默认 `1048576`）、`DOUBAO_PASEO_MIN_FREE_DISK_MB`（默认 `512`）以及 `DOUBAO_PASEO_SUPPRESS_NOTICES=1`。
- 插件在运行期间不会自动下载或安装任何外部软件。

## 主要能力

- 流式文本合并输出与结构化工具卡片（`shell`、`read`、`write`、`edit`、`search`、`fetch`、`think`、`switch_mode`）。
- 跨传输原生会话续聊：只要云端仍保留会话，两种传输均可读取对方的持久化豆包会话 ID 继续对话。
- 默认 ACP 模式支持交互式工具审批（`session/request_permission`）、结构化提问表单（`elicitation/create`）、以会话私有临时文件（`0700`/`0600`）交给豆包原生 Read 工具识别的图片输入、限定在工作区内的 `fs/read_text_file` 回调（单轮 `resource_link` 累计上限 64 KiB）、思考流、计划/待办更新、斜杠命令与云端 Skills、首轮 `systemPrompt` 注入、`stdio` MCP 服务透传以及按需历史回放。
- 内置资源护栏：并发上限、单轮超时与停滞看门狗、UTF-8 边界截断、发轮前磁盘余量检查，以及 POSIX 进程组清理与孤儿进程回收。

## 数据流向、权限与限制

- 插件以 daemon 当前系统用户身份和环境启动 `doubao`，自身不提供沙箱隔离。提示词、选定的工作区文本片段、图片附件及工具执行输出会交给本地 `doubao` CLI，并由其按你的豆包账号配置发送至豆包云端服务；插件自身不直接发起任何外部网络请求。
- 默认 ACP 模式下，工具审批请求会直接交由 Paseo 界面交互确认。若显式切换至无头 `stream-json` 模式（`DOUBAO_PASEO_TRANSPORT=stream-json`），Paseo 无法拦截交互式工具审批：工作区内的常规操作会直接执行，而触发服务端交互审批的操作会被 CLI 自动拒绝；如需隔离请将 daemon 或工作区放入容器或独立用户运行。
- 豆包 CLI `2.38.4` 上游 ACP 协议边界：仅输出纯文本内容块（生成的图片与文件以链接或路径送达）、未开放 `auto` 审批模式、自动过滤 HTTP/SSE MCP 仅支持 `stdio`，且上游暂未实现 `usage_update`、回合中插话、`session/revert` 与 `session/archive`。
- 本地开发与手动配置细节请参阅仓库 README。
