# app-server2mcp

将本机运行的 `codex app-server` 转换为远程 MCP 工具。程序负责启动 Codex、转发诊断日志到 stdout、管理 Cloudflare Tunnel，并让上游客户端通过工具执行开发任务和处理双向协议交互。

```mermaid
flowchart LR
    A[上游 MCP 客户端] -->|HTTPS + OAuth 或访问密钥| B[Cloudflare Tunnel]
    B -->|本机 HTTP| C[app-server2mcp]
    C <-->|stdio JSONL| D[codex app-server]
    D --> E[本地项目、命令与 Codex 会话]
```

## 启动

需要 Node.js **22.15+**、pnpm、Codex CLI 和 cloudflared。`codex` 必须支持 `app-server generate-json-schema`；程序直接使用本机版本生成工具，不维护一份容易过期的静态方法清单。Codex 应已通过 `codex login` 或自身配置完成认证。桥接继承本机 Codex 的登录、模型、沙箱和审批配置。

安装公开 npm 包后直接运行：

```bash
pnpm add -g app-server2mcp
app-server2mcp --cwd /absolute/path/to/project
```

也可以免全局安装运行：

```bash
pnpm dlx app-server2mcp --cwd /absolute/path/to/project
```

包中包含编译好的程序；Codex CLI 和 cloudflared 需要单独安装，并通过 `PATH` 或对应的 `--codex-bin` / `--cloudflared-bin` 参数指定。已安装版本的固定隧道配置命令为：

```bash
app-server2mcp tunnel configure --token 'YOUR_CLOUDFLARE_TUNNEL_TOKEN' --public-url https://codex.example.com
app-server2mcp tunnel show
app-server2mcp --port 3000 --cwd /absolute/path/to/project
```

从源码运行时，使用以下命令。后文的 `pnpm dev` 示例也都可以替换为已安装的 `app-server2mcp`：

```bash
pnpm install
pnpm dev --cwd /absolute/path/to/project
```

工作目录、可执行文件路径和监听端口可以分别指定：

```bash
pnpm dev --codex-bin /absolute/path/to/codex --cwd /absolute/path/to/project --port 8787
```

`--cwd` 是 Codex 要操作的项目目录；`--codex-bin` 是可执行文件本身，不是它所在的文件夹。未指定时从 `PATH` 查找 `codex`。带路径的相对值（例如 `./tools/codex`）按程序启动目录解析，不受 `--cwd` 影响。

未配置固定隧道时，默认启动临时 trycloudflare 隧道。就绪后终端会单独显示可复制的完整 MCP 地址和授权凭据，普通启动日志默认隐藏，警告和错误保留。不要只复制域名，入口需要包含 `/mcp`。

**从 0.2.0 开始默认使用 OAuth。** 继续使用原有 Header token 客户端时，增加 `--auth-mode bearer`。

### 默认 OAuth

```bash
app-server2mcp --cwd /absolute/path/to/project
```

在 Gemini Web 等客户端填入终端显示的完整 MCP 地址。客户端发起 OAuth 后，在本服务授权页输入终端显示的“OAuth 授权凭据”，检查客户端和回调地址，再确认授权。授权页会允许表单提交至本服务及经过校验的回调域名，兼容浏览器发送 `Origin: null` 的情况；服务端仍会校验一次性事务、会话 cookie 和本机授权凭据，其他不匹配的来源仍会拒绝。该凭据是本机访问凭据，不是 Google 密码，也不是 OAuth 客户端密钥。

服务提供 OAuth 元数据发现、授权码与 S256 PKCE、动态客户端注册、访问令牌、刷新和撤销；不依赖第三方登录服务。[Gemini Web 支持动态客户端注册](https://support.google.com/gemini/answer/17209137?hl=en)，连接本服务时可以留空客户端 ID / 密钥。若其他客户端要求手动填写，先复制它提供的**重定向 URI**，用以下参数预注册：

```bash
app-server2mcp \
  --oauth-client-id gemini \
  --oauth-client-secret 'YOUR_RANDOM_CLIENT_SECRET' \
  --oauth-redirect-uri 'https://client.example.com/actual-callback'
```

将相同的 ID / 密钥填入客户端；回调必须替换为客户端提供的实际值，不要使用示例地址。回调仅接受 HTTPS，或用于本地客户端的 HTTP loopback。OAuth 注册和授权保存在进程内存中，重启后需重新连接授权；临时隧道域名改变时也需要更新客户端地址。Gemini Web 的具体界面和接入策略由其自身决定。

### 带密钥的 URL

仅支持粘贴 URL 的客户端可以显式启用：

```bash
app-server2mcp --auth-mode url --cwd /absolute/path/to/project
```

终端会显示形如 `https://random-name.trycloudflare.com/mcp/<密钥>` 的完整入口。整行复制即可，不填 OAuth 客户端 ID / 密钥，不需要 Authorization header。此模式使用路径中的独立访问凭据。

**完整 URL 本身就是访问凭据**，应像密码一样保管；客户端历史、代理访问日志和截图都可能保存它。如果客户端强制发起 OAuth，请使用默认 OAuth 模式。

### Bearer 请求头

```bash
app-server2mcp --auth-mode bearer
```

支持 `url` / `headers` 配置的 MCP 客户端可参考：

```json
{
  "mcpServers": {
    "local-codex": {
      "url": "https://random-name.trycloudflare.com/mcp",
      "headers": { "Authorization": "Bearer <MCP_AUTH_TOKEN>" }
    }
  }
}
```

三种模式独立启用，不会接受其他模式的凭据绕过鉴权。所有成功授权的客户端共享同一个本地 app-server、事件历史和待回复请求，拥有通过 Codex 控制本机的能力。

发布构建与仅本地运行：

```bash
pnpm build
pnpm start -- --cwd /absolute/path/to/project
pnpm start -- --no-tunnel
```

`Ctrl+C` / `SIGTERM` 会关闭 HTTP、隧道与 Codex，也会取消后续隧道重试；POSIX 系统同时终止各自进程组中的子命令。除下述临时隧道创建限流外，子进程异常退出时，整个服务退出并设置非零退出码，不自动重放可能有副作用的开发操作。Windows 使用直接子进程终止，未验证完整子进程树清理；当前验证环境为 Linux。

## 配置

配置优先级为 **CLI 参数 → 环境变量 → 启动目录 `.env` → 保存的隧道配置 → 默认值**。`.env` 读取位置不随 `--cwd` 改变，已加入 `.gitignore`。保存的配置仅包含固定隧道 token 和公网 URL，其余设置由参数或环境提供。

| 命令参数 | 环境变量 | 默认值与含义 |
| --- | --- | --- |
| `--cwd <目录>` | `CODEX_CWD` | 启动目录；Codex 要操作的项目目录 |
| `--codex-bin <路径或命令>` | `CODEX_BIN` | 从 `PATH` 查找 `codex` |
| `--cloudflared-bin <路径或命令>` | `CLOUDFLARED_BIN` | 从 `PATH` 查找 `cloudflared` |
| `--port <端口>` | `PORT` | `3000`；只监听 `127.0.0.1` |
| `--auth-mode <oauth\|url\|bearer>` | `MCP_AUTH_MODE` | 默认 `oauth`；可切换为 URL 密钥或 Bearer 请求头 |
| `--auth-token <token>` | `MCP_AUTH_TOKEN` | 每次随机生成 32 字节；显式值至少 32 个无空格 ASCII 字符；在就绪面板显示，用于所选模式 |
| `--oauth-client-id <ID>` | `OAUTH_CLIENT_ID` | 可选预注册客户端 ID，与密钥、回调配套 |
| `--oauth-client-secret <密钥>` | `OAUTH_CLIENT_SECRET` | 预注册客户端密钥，不作为本机授权凭据使用 |
| `--oauth-redirect-uri <URI>`，可重复 | `OAUTH_REDIRECT_URIS` | 预注册回调；环境值逗号分隔 |
| `--tunnel-token <token>` | `CLOUDFLARE_TUNNEL_TOKEN` | 未设置；与公网 URL 配对使用固定隧道 |
| `--public-url <URL>` | `PUBLIC_URL` | 固定隧道的 HTTPS origin，例如 `https://codex.example.com`，不含 `/mcp` |
| `--tunnel` / `--no-tunnel` | `TUNNEL_ENABLED` | 默认启用；没有固定隧道配置时使用临时隧道 |
| `--tunnel-retries <次数>` | `TUNNEL_RETRIES` | 默认 `10`；临时隧道创建遇 429 时立即重试的次数，不含首次尝试，`0` 关闭重试 |
| `--tunnel-protocol <auto\|quic\|http2>` | `TUNNEL_PROTOCOL` | 默认不指定，使用 cloudflared 自身策略；`http2` 可改用 TCP 连接 Cloudflare |
| `--experimental` / `--no-experimental` | `CODEX_EXPERIMENTAL` | 默认启用实验协议；关闭时只导出稳定接口 |
| `--codex-arg <参数>`，可重复 | `CODEX_ARGS` | 默认 `[]`；环境值为 JSON 字符串数组，CLI 整体覆盖环境数组 |
| `--allowed-origin <origin>`，可重复 | `ALLOWED_ORIGINS` | 默认无额外 origin；环境值逗号分隔，CLI 整体覆盖；本地和实际公网地址自动允许 |
| `--event-capacity <条数>` | `EVENT_CAPACITY` | `10000`；内存事件条数，范围 1–1000000 |
| `--verbose` | `LOG_VERBOSE` | 默认 `false`；输出详细 Codex/cloudflared 日志 |
| `--log-format <pretty\|json>` | `LOG_FORMAT` | 默认 `pretty`；`json` 输出单层 JSONL |

两个相反开关不能同时传入。`--help` 可查看完整命令说明。无 Origin 的原生 MCP 客户端可以正常访问。

Codex 传输固定为 stdio，不能通过 `CODEX_ARGS` 改写 `--listen` / `--stdio`。工作目录不是访问控制边界，实际文件和命令权限由 Codex 的沙箱及审批策略决定。

固定域名可以通过命令配置一次，后续启动自动读取：

```bash
pnpm dev tunnel configure --token 'YOUR_CLOUDFLARE_TUNNEL_TOKEN' --public-url https://codex.example.com
pnpm dev tunnel show
pnpm dev --cwd /absolute/path/to/project
```

`tunnel configure` 原子保存 token 和 URL；`tunnel show` 显示保存位置和域名，隐藏 token 内容；这两个命令以及 `tunnel clear` 都不会启动 Codex、HTTP 服务或隧道。

配置默认保存在用户配置目录中的 `app-server2mcp/config.json`，可用 `APP_SERVER2MCP_CONFIG` 指定文件位置；`tunnel show` 会显示实际路径。POSIX 下新目录权限为 `0700`、配置文件权限为 `0600`，token 以明文保存在该文件中。若想恢复默认临时隧道，清除已保存配置：

```bash
pnpm dev tunnel clear
```

清除命令只删除该配置文件；如果环境变量、`.env` 或本次 CLI 仍指定固定隧道，它们仍会生效。配置损坏时会明确报错，可用 `configure` 重新保存或 `clear` 清除。

只对本次启动指定固定隧道也可以：

```bash
pnpm dev --tunnel-token 'YOUR_CLOUDFLARE_TUNNEL_TOKEN' --public-url https://codex.example.com --port 8787
```

原有 `.env` 配置继续支持：

```dotenv
MCP_AUTH_TOKEN=请替换为至少32个无空格ASCII字符的随机token
CLOUDFLARE_TUNNEL_TOKEN=你的远程托管隧道token
PUBLIC_URL=https://codex.example.com
PORT=3000
```

在 Cloudflare 中创建远程托管隧道，并为它配置 Published application route：hostname 为 `codex.example.com`，service 为 `http://127.0.0.1:3000`。token 只负责连接已有隧道，不能替你创建 DNS 或 ingress；改变 `PORT` 时也要更新 Cloudflare 路由。就绪检查能确认 edge 连接，无法证明控制台中的域名路由正确。

保存固定隧道配置不会保存 MCP 认证 token。通过 `--auth-token` 或 `.env` 的 `MCP_AUTH_TOKEN` 可固定 URL / Bearer 访问凭据或 OAuth 授权页凭据；OAuth 客户端的注册和令牌仍在重启后失效，需要重新连接授权。

临时隧道不需要 Cloudflare 账号。程序通过独立临时配置避免用户现有 cloudflared 配置干扰，并将固定隧道 token 通过子进程环境传递，避免出现在启动参数中。

如果创建临时隧道时返回 `quick tunnel provisioning failed with status 429`，程序会明确提示“Cloudflare 临时隧道创建被限流（HTTP 429，请求过于频繁）”，并**立即重试，默认最多 10 次**，不加入退避等待。终端会显示当前重试次数和上限；每次重试前都会停止旧进程、清理临时配置。重试次数不包含首次尝试，默认最多启动 11 次；全部失败后保留错误详情并退出，可以稍后再试或配置固定隧道。

通过 `app-server2mcp --tunnel-retries 20` 调整次数，或使用环境变量 `TUNNEL_RETRIES=20`；`--tunnel-retries 0` 关闭重试。自动重试仅用于临时隧道创建阶段的明确 429；认证、参数、其他状态码和已经就绪后的退出均不会重新创建隧道。cloudflared 失败时会显示截取且已隐藏密钥的诊断输出，即使原始错误没有日志等级，也不会只剩一个退出码。

如果已经出现 `Registered tunnel connection`，随后反复报告 `failed to accept QUIC stream`、`Application error 0x0 (remote)` 或 `rpc: connection closed`，表示已建立的 Cloudflare 连接发生中断。日志中的 `Retrying connection in up to ...` 来自 cloudflared 自身的连接重试，与上述创建接口的 429 重试次数独立。可以按 [Cloudflare 故障排查建议](https://developers.cloudflare.com/tunnel/troubleshooting/)显式改用 HTTP/2 排查 QUIC 链路：

```bash
app-server2mcp --tunnel-protocol http2
```

该选项适用于临时和固定隧道，只改变本机 cloudflared 到 Cloudflare 的传输协议，MCP 地址和鉴权方式保持原有设置。`quic` 使用 UDP，`http2` 使用 TCP；`auto` 交由 cloudflared 在满足条件时从 QUIC 切换到 HTTP/2。未指定时保留 cloudflared 的默认行为，所核对的 2026.10.2 版本会为临时隧道选择 QUIC。反复断开时可直接指定 `http2`，但是否能恢复仍取决于实际网络和 Cloudflare 服务状态。

## MCP 工具与开发流程

每个 Codex 请求映射为 `codex_<原方法名>`，斜杠等符号替换为下划线，例如 `thread/start` → `codex_thread_start`。工具 schema 来自本机 CLI，内部的枚举、递归引用、必填项与可空类型均保留；调用时把原协议参数放在 `params` 字段中。`initialize` / `initialized` 由桥接管理。

完整能力取决于本机 CLI 版本，包括会话、turn、命令执行与交互、文件系统、模型、配置、skills、MCP 集成及登录接口等；以 `tools/list` 和 `bridge_protocol` 为准。实验 API 默认开启，但对应功能仍可能受 Codex 配置或账号能力限制。工具参数及响应中来自官方 schema 的说明保留原文。

| 桥接工具 | 用法 |
| --- | --- |
| `bridge_status` | 查看运行状态、最新事件游标和待处理数量 |
| `bridge_operation` | 使用 `{ "id": 2, "waitMs": 25000 }` 查询已提交请求的最终结果 |
| `bridge_events` | 使用 `{ "after": 0, "limit": 100, "waitMs": 25000 }` 读取通知、审批和操作完成事件 |
| `bridge_pending_requests` | 获取所有尚待回复的服务端请求，不受事件淘汰影响 |
| `bridge_respond` | 保持原始 ID 类型，提交 `{ "id": ..., "result": ... }` 或 `{ "id": ..., "error": { "code": ..., "message": ... } }` |
| `bridge_protocol` | 不带参数获取目录；`kind=request/notification/response` 与 `name` 获取单个 schema；`kind=server_requests` 获取服务端请求联合 schema |
| `bridge_notify` | 按原方法名发送当前 CLI 支持的额外客户端通知；初始化通知除外 |

一次开发任务的调用顺序：

1. 调用 `codex_thread_start`，例如：

   ```json
   { "params": { "cwd": "/absolute/path/to/project", "approvalPolicy": "on-request", "sandbox": "workspace-write" } }
   ```

   每个 `codex_*` 调用返回 `{ "id": 2, "method": "thread/start", "status": "completed", "result": { ... } }`，或者 `status: "pending"`。若为 pending，用 `bridge_operation` 查询**同一个 id**，不重复提交原请求。失败时 `status: "failed"`，保留 Codex 的 `error.code`、`message` 与 `data`，MCP 同时标记 `isError`。

2. 从最终 `result.thread.id` 取得会话 ID，调用 `codex_turn_start`：

   ```json
   { "params": { "threadId": "会话ID", "input": [{ "type": "text", "text": "检查项目并修复当前问题" }] } }
   ```

3. 使用 `bridge_events` 持续读取事件，每次把 `nextCursor` 用作下一次的 `after`。`turn/start` 的请求完成只表示 turn 已启动；收到对应 thread/turn 的 `turn/completed` 才表示开发任务结束。通知包含文本增量、命令输出、文件变更和状态等原始协议数据。

4. 遇到 `kind: "request"` 时检查原始 `method`、`params`，也可以调用 `bridge_pending_requests`。按该请求的响应 schema 调用 `bridge_respond`。例如用户已同意一条 `item/commandExecution/requestApproval` 请求后：

   ```json
   { "id": 7, "result": { "decision": "accept" } }
   ```

   这里的 `7` 是**服务端请求 ID**，不同于步骤 1 的操作 ID；字符串 ID 必须保持字符串。对于用户提问、动态工具调用、权限审批和凭据刷新，需要分别按对应响应结构回答；用 `bridge_protocol` 查询类型，例如 `{ "kind": "response", "name": "ToolRequestUserInputResponse" }`。桥接不会代替客户端自动批准请求。

5. 中断任务调用 `codex_turn_interrupt`，参数为 `{ "params": { "threadId": "...", "turnId": "..." } }`。HTTP 请求取消或轮询超时不会取消已经提交到本机的开发任务。

无参数的 Codex 方法可以省略 `params` 或显式传 `null`，具体以生成的工具 schema 为准。

## 传输与保留规则

[Cloudflare Quick Tunnels 不支持 SSE](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/)，因此本项目采用 [MCP Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) 的 JSON 响应模式：鉴权成功后，`POST /mcp` 返回 JSON，`GET /mcp` 返回 `405`；URL 模式的端点为 `/mcp/<密钥>`。不实现旧版 HTTP+SSE。客户端请求仍应遵循 MCP 规范发送 `Accept: application/json, text/event-stream`。

每个 HTTP 请求使用独立 MCP transport，底层 Codex 进程和操作记录共享。耗时操作先返回 ID，轮询最多等待 25 秒，因此客户端可以先处理审批再查询结果，不会因单次工具调用一直阻塞而死锁。

- 事件采用固定容量环形数组；`gap: true` 与 `dropped` 明确表示游标之后有历史被覆盖。需要完整消息状态时，可用 `codex_thread_read` 重建；未处理的审批单独保存。
- 最近 **1000 条已完成操作**的结果保留在内存，未完成操作不参与淘汰。请及时获取结果；HTTP 超时不应盲目重试创建会话、执行命令等有副作用的调用。
- 事件与操作记录不持久化，重启后从 `after: 0` 开始；原有 Codex 会话能否恢复由本机 Codex 决定，可使用 `thread/list` / `thread/resume`。
- 单次 HTTP 请求上限 **16 MiB**。事件容量按条数计算，图像、音频和大型命令输出可能占用更多内存。
- stdout 默认使用简洁文本日志，保留警告、错误及独立就绪面板。`--verbose` 转发详细日志；`--log-format json` 输出单层 JSONL，其中 `source: "ready"` 包含连接信息。就绪面板是唯一主动显示访问凭据的输出，普通日志隐藏本机、隧道和预注册客户端密钥。Codex stdout 专用于协议解析。

## 开发与验证

```bash
pnpm check
```

执行 TypeScript 检查、轻量测试和构建。测试覆盖 JSON schema 映射、真实 MCP SDK 客户端与本地 HTTP 的交互、鉴权、事件缓冲、双向审批、子进程退出和隧道就绪逻辑；Codex / cloudflared 使用本地模拟进程，不调用模型、不建立公网隧道。

`pnpm pack` 会自动构建发布产物。npm 包仅包含 `dist`、配置示例、README 和包元数据，不包含本地 `.env`、测试或依赖目录。

实现依据：[Codex app-server 官方协议](https://learn.chatgpt.com/docs/app-server)、[MCP TypeScript SDK](https://ts.sdk.modelcontextprotocol.io/server)、[Cloudflare Tunnel 路由](https://developers.cloudflare.com/tunnel/concepts/routing/)。

喵~
