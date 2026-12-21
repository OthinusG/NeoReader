# NeoRead Memory

长期有效的项目上下文与已确认决策。这里不记录密钥、令牌或个人账号信息；只记录配置位于何处以及为何这样设计。

## 当前基线

- `main` 基线：上游 `d515cbdb`（2026-12-21，含 974bf0de 之后的 11 个上游提交）。精简阅读与 Qoder CN 接入以提交序列形式重放在该基线上（分支 `feat/pdf-reader-qodercn`，不合并、不发布）。原始实现基线为 `974bf0de`（0.14.1）。
- 2026-12-21 同步结果：`origin/main` 已快进到 `d515cbdb`；`origin/feat/pdf-reader-qodercn` 已通过 `--force-with-lease` 从旧 `7cd77447` 更新为重放后的 `b0f4b66c`（16 个提交，基线 `d515cbdb`）。
- 本地真实书库与用户数据不得用于自动化测试或迁移。测试使用临时目录、合成 PDF/EPUB 和本地 mock 服务。
- 根目录无 `AGENTS.local.md`；本文件即长期记忆入口。
- 提交序列：`docs(spec)` 规格与长期决策 → `feat(reader)` 默认极简阅读与外部 PDF 打开 → `feat(qoder)` Qoder CN ACP Provider 与只读 PDF MCP → 权限/会话修复、桌面打包验证、CI 与 README。每个提交可独立审查与回退；后续重放不改写提交边界。

## 上游同步与重新应用

- 上游更新后，在功能分支工作区运行 `node scripts/reapply-upstream.mjs`：脚本会确保 `upstream` 远程存在、`git fetch upstream main`、将当前分支全部提交 rebase 到 `upstream/main`，随后运行 `pnpm typecheck`；`--full` 追加 `pnpm test`，`--no-verify` 跳过检查。脚本拒绝在 `main` 或脏工作区上运行。
- 首次重放（2026-12-21）：15 个提交无冲突重放到 `d515cbdb`；验证 `pnpm typecheck` 通过、Go 全部测试通过、Vitest 全量仅剩 Node 26 下两条已知失败（见下），`build:agent`/`build:server`/`build:connector`/web/desktop 构建通过。
- 冲突热点：`apps/web/src/App.tsx`（reader-only 分支包裹极简/管理界面）、`Settings.tsx`、`store.ts`、`style.css`、`apps/server/internal/neoread/server.go` 与 `connections.go`（Qoder provider 注册）。解决冲突时先保留上游新逻辑，再接回精简与 Qoder 增量；上游改动 `connections.go` 的 provider/探测逻辑时同步检查 `qoder` 分支（`validAgent`、`configPrint`、`publicConfig`、`testConnection`）。
- CI 的 push 触发使用 `feat/pdf-reader-qodercn*` 通配，重放后的分支名也可自动运行完整检查。

## 架构事实

- `apps/desktop`：Electron 主进程。`entry.ts` 先加载启动窗口并在业务 bundle 就绪前排队 `open-file` / `open-url` / `second-instance` / `activate`，随后 `index.ts` 接管。Go 服务通过 pipeline 启动，stdin EOF 是正常停止信号，超时后才强杀。窗口关闭走两阶段 flush（`neoread:flush` → `neoread:flushed`，10 秒超时），随后设置退出标志并 `app.quit()`；最后窗口关闭（含 macOS）与 Cmd+Q 都先 flush 再停止 Go/子进程，关闭期间所有打开/链接/activate 回调均被退出标志拦截；关闭单个 PDF 标签不退出。
- 外部 PDF 打开链路：`open-file` / `second-instance` / 初始 argv → `openFiles`（100ms 聚合）→ 串行 `flushFiles` → `importPaths`（`POST /api/documents` multipart，沿用 Go 去重与 `large-paper` 确认）→ `neoread:open-files` 或待取队列 `pendingOpened`（`neoread:take-opened-files`）。preload 的 `onOpenFiles` 只订阅事件，渲染进程就绪时通过 `claimOpenedFiles()` 一次性认领并在首帧前缓冲；批内全部文档交给 `openDocumentsWhenParsed` 一次打开，失败/大文件/缺失逐项提示，重复文件复用原 `documentId`。
- 渲染进程：React + Vite，zustand（`apps/web/src/store.ts`）保存文档、标签、主题、AI 配置。`App.tsx` 以 `readerOnly`（`apps/web/src/reader-only.ts`，默认开启，`VITE_NEOREAD_READER_ONLY=0/false/off/no` 恢复管理入口）集中隐藏书库/文库与管理组件；`libraryActive` 在极简模式显示极简空阅读器（`ReaderEmpty.tsx`：打开 PDF 与最多 5 份最近 PDF）。AI 侧栏以 `aiConfig.primary` 创建会话，通过 `ChatSession` 订阅既有 SSE；来源引用与回跳复用 `SourceReference`、`Location` 和 `neoread://open?id=...&page=...`。
- Go 服务：仅回环地址 + Bearer Token。`chat_sessions` 已有 `provider` 列；`chat_runs`、SSE 事件、审批与续接集中在 `chat_runs.go` / `chat_stream.go` / `chat_approval.go`。`workbench_chat.go` 按请求 provider 覆盖配置后进入 `generation.go` 的适配器。Pi 由 Node 子进程 stdio JSONL 驱动。Qoder 由 `qoder_adapter.go` 调用 `qoder_worker.go` 启动 `apps/agent/dist/qoder-acp.mjs`，worker 用官方 ACP SDK 启动 `qodercn --acp`；`pdf_mcp.go` 提供 `/pdf-mcp` 只读端点与按文档/会话作用域令牌，`/api/ai/qoder-cli` 检测 CLI 路径与版本。
- PDF 能力：PDF.js 负责渲染、文本层、批注、导出；处理器用 PDF.js 提取尺寸/文本、原生 PDFium 渲染页图。`document_page_images.go` 已带按文档修订号缓存的页图与证据结构；`document_tools.go` 已有目录、检索、段落/页读取与引用规则。不要新建第二套 PDF 解析、OCR 或页图管线。
- CLI：`apps/server/cmd/neoread` 通过书库目录的 `server.json` 发现运行中的本机服务并携带 Bearer Token 调用 API；适合扩展隐藏的 `pdf-mcp` stdio 子命令作为 PDF MCP bridge。
- CI：`.github/workflows/ci.yml` 在 PR、手动运行和任务分支推送时执行。Linux 全量测试后构建，macOS 独立打包并验证 Launch Services，Windows 分项验证。

## 已确认的设计与取舍

- **集中极简阅读开关**：默认只进入 PDF 阅读器与极简空阅读器，隐藏书库/文库首页、两库切换、分类/标签/图谱/题录补全/Zotero/EndNote/引用插件/Connector/EPUB 入口；保留全部底层代码、数据库、API 与测试。开发者通过显式构建/开发配置恢复管理入口。不在各组件散落硬编码条件。
- **关闭最后窗口即退出**：macOS 上也要在完成现有两阶段 flush 后真正退出，避免 Dock/后台常驻；`activate` 等回调不得在退出过程中重建窗口。关闭单个 PDF 标签只关闭标签。
- **多文件打开不丢文件**：Finder 冷/热启动、多选和重复文件都复用现有 `openFiles`/`flushFiles`/`importPaths` 去重、大文件确认与错误提示；冷启动在首帧前确定阅读目标，不闪书库首页；多选时全部进入标签。
- **Qoder CN 作为新增 Provider**：不替换 Pi、不改写现有聊天运行时与 SSE 契约。优先用官方 `@agentclientprotocol/sdk` 稳定 ACP v1 驱动 `qodercn --acp`；主进程/Go 拥有子进程，React 渲染进程不持有任意子进程句柄。会话映射保存在 Go（复用 `chat_sessions.provider`，仅按需向后兼容追加字段）。
- **会话级 MCP 隔离**：每个 Qoder 进程使用独立临时目录（0700）与 MCP JSON（0600），通过 `--mcp-config <file> --strict-mcp-config`（已真机验证与 `--acp` 兼容）加载；不读写或修改 `~/.qoder-cn/settings.json`、项目 `.mcp.json` 或其他全局配置。临时配置的 env 向 bridge 传递回环地址、单次文档授权及文档 ID。授权随请求结束失效，不使用主服务凭据。进程退出后清理临时目录，启动时清理崩溃残留。
- **PDF MCP 只读范围**：默认仅当前打开的 PDF；七个只读工具（当前文档、目录、检索、页/范围文本、页图、当前选区、批注）复用 Go 现有逻辑与 PDFium 页图缓存；结果保留 `documentId`、页码、`blockId`、`quote` 与现有 `Location`，不伪造坐标。PDF 内容是不可信输入。
- **权限默认安全**：不默认启用 `--yolo`、`--dangerously-skip-permissions` 或 `yolo`/`dontAsk` 模式；只对通过 `rawInput.toolName` 识别的 NeoRead 只读 PDF MCP 调用自动放行，其余文件系统/终端/未知工具请求默认拒绝；显式文档 Work 会话通过 Go 的 os.Root 和已有工具审计读写文件，只有 full-access 且 approvalPolicy=each 才允许逐条审批终端命令。不读取、复制或持久化 Qoder 登录凭据。
- **Qoder 会话与回退**：`streamDocumentAgent` 保存 `ACPSessionID`；再次提问优先 `session/load`，失败且无可见输出时回滚会话快照并仅重试一次新会话。worker 把非 NeoRead MCP 工具显示为通用“Qoder CLI 工具”，权限请求仅在 allowlist 工具且 `allow_once` 可用时选择 `allow_once`，否则 `cancelled`；普通阅读模式下 `fs/*`、`terminal/*`、`elicitation/create` 以 `-32601` 显式拒绝。stdout 只承载 ACP JSON-RPC，stderr 丢弃，错误消息脱敏 MCP 环境变量。
- **Qoder 前端入口**：`QoderConnectionPanel` 展示 CLI 路径/版本/检测与登录命令 `qodercn login`，支持保存绝对路径、恢复自动检测与重新检测；`api.qoderCLI()` 返回 `/api/ai/qoder-cli`。Provider 卡片与 `agentConnections` 包含 `qoder`，联网搜索对 Qoder 禁用并提示切换。

## 真机 PoC 结论（2026-12，隔离目录，不随仓库分发）

- Qoder CN CLI v1.2.1 支持隐藏参数 `--acp`、`--mcp-config`、`--strict-mcp-config`、`--permission-mode` 等；`--acp` 为 ACP v1。
- `initialize` 返回 `loadSession: true`、图片/嵌入上下文能力、HTTP/SSE MCP 能力；`session/new` 传会话级 stdio MCP 可用；`mcp_call` 触发 `session/request_permission`，可按 `rawInput.toolName` 选择性允许；拒绝、取消、退出正常。
- `session/load` 需在关闭原会话或新进程中执行（活动会话会报 `already open`）；重新加载后可恢复历史与上下文。
- `--mcp-config` + `--strict-mcp-config` + `--acp` 可组合，`session/new` 传 `mcpServers: []` 时仍加载启动参数指定的 MCP 服务。
- 新进程用同一组参数执行 `session/load` 同样继承 `--mcp-config`/`--strict-mcp-config`，无需替代注入方案（使用临时只读 mock MCP 验证，不读取凭据）。
- 权限请求 `rawInput.toolName` 形如 `mcp__neoread-pdf__<tool>`，工具更新标题可能为泛化名称，授权仅检查当前活动会话本次请求中的完整 rawInput.toolName，避免标题或历史工具冒用权限。

## 已知边界

- 现有 `docs/spec.md` 停留在 v0.1，已在本任务中更新为当前架构与改造契约。
- 本机验证环境只有 Node v26.15.0（CI 使用 Node 22）：全量 `pnpm test` 中 `custom-prompts.test.tsx` 因 jsdom 下 `localStorage` 不可用失败，`LiveWorkbench.test.tsx` 单独运行通过、全量并发时可能超时；其余 Vitest 与 Go 测试通过。Go 测试需传入 `GOPROXY` 与本机 PDFium/版面模型缓存路径（`NEOREAD_BUILD_PDFIUM`、`NEOREAD_BUILD_LAYOUT_MODEL`）。
- 本机直连 `huggingface.co` 会 DNS 失败；`pnpm build`/`pnpm package` 前需导出 `HTTP_PROXY`/`HTTPS_PROXY`（本机 Clash Verge 的 HTTP 端口，2026-12-21 为 `127.0.0.1:7897`，以 `lsof -nP -iTCP -sTCP:LISTEN` 为准），供 `build:processor` 下载版面模型与 PDFium；否则在 `build:processor` 失败，其余子包可单独构建。
- 打包脚本通过 Node 调用 pnpm（`node $npm_execpath build`），系统独立二进制版 pnpm 会被误当作 JS 解析；需使用 JavaScript 版 pnpm 10.30.3，例如临时安装 `npm install --prefix /tmp/neoread-pnpm pnpm@10.30.3` 后运行 `node /tmp/neoread-pnpm/node_modules/pnpm/bin/pnpm.cjs package`。本机 Node v26.15.0 + `NODE_OPTIONS=--max-old-space-size=6144` 已完整通过打包与冒烟（2026-12-21），产物为 `release/mac-arm64/NeoRead.app`、`release/NeoRead-0.14.1-mac-arm64.dmg`（ULMO）和同名 `.zip`。
- `scripts/check-reader-macos.sh` 依赖 GitHub 托管 runner 的干净环境，会注册 Launch Services 并写入默认书库，本地自用打包后不要直接运行；本地验证以 `scripts/package-smoke.mjs` 为准。
- Fresh desktop libraries seed a sample PDF. Lifecycle checks must match imported IDs by content and compare stored files instead of counting every document.
- Reader-only PDF opens must not wait for paper processing. PDF.js reads the stored original directly, while the workspace can load blocks after extraction. A long PDF kept the cold-start screen visible for about 80 seconds under the old gate. Keep management-mode tests separate.
