# NeoRead Memory

长期有效的项目上下文与已确认决策。这里不记录密钥、令牌或个人账号信息；只记录配置位于何处以及为何这样设计。

## 当前基线

- `main` 基线：`974bf0de`（0.14.1）。本任务在独立 worktree `/Users/wqin/workplace/NeoRead-pdf-reader-qodercn`、分支 `feat/pdf-reader-qodercn` 上完成，不推送、不合并、不发布。
- 本地真实书库与用户数据不得用于自动化测试或迁移。测试使用临时目录、合成 PDF/EPUB 和本地 mock 服务。
- 根目录无 `AGENTS.local.md`、无 `MEMORY.md`、`~/.codex/templates` 无模板；本文件即长期记忆入口。

## 架构事实

- `apps/desktop`：Electron 主进程。`entry.ts` 先加载启动窗口并在业务 bundle 就绪前排队 `open-file` / `open-url` / `second-instance` / `activate`，随后 `index.ts` 接管。Go 服务通过 pipeline 启动，stdin EOF 是正常停止信号，超时后才强杀。窗口关闭走两阶段 flush（`neoread:flush` → `neoread:flushed`，10 秒超时），随后设置退出标志并 `app.quit()`；最后窗口关闭（含 macOS）与 Cmd+Q 都先 flush 再停止 Go/子进程，关闭期间所有打开/链接/activate 回调均被退出标志拦截；关闭单个 PDF 标签不退出。
- 外部 PDF 打开链路：`open-file` / `second-instance` / 初始 argv → `openFiles`（100ms 聚合）→ 串行 `flushFiles` → `importPaths`（`POST /api/documents` multipart，沿用 Go 去重与 `large-paper` 确认）→ `neoread:open-files` 或待取队列 `pendingOpened`（`neoread:take-opened-files`）。preload 的 `onOpenFiles` 只订阅事件，渲染进程就绪时通过 `claimOpenedFiles()` 一次性认领并在首帧前缓冲；批内全部文档交给 `openDocumentsWhenParsed` 一次打开，失败/大文件/缺失逐项提示，重复文件复用原 `documentId`。
- 渲染进程：React + Vite，zustand（`apps/web/src/store.ts`）保存文档、标签、主题、AI 配置。`App.tsx` 以 `readerOnly`（`apps/web/src/reader-only.ts`，默认开启，`VITE_NEOREAD_READER_ONLY=0/false/off/no` 恢复管理入口）集中隐藏书库/文库与管理组件；`libraryActive` 在极简模式显示极简空阅读器（`ReaderEmpty.tsx`：打开 PDF 与最多 5 份最近 PDF）。AI 侧栏以 `aiConfig.primary` 创建会话，通过 `ChatSession` 订阅既有 SSE；来源引用与回跳复用 `SourceReference`、`Location` 和 `neoread://open?id=...&page=...`。
- Go 服务：仅回环地址 + Bearer Token。`chat_sessions` 已有 `provider` 列；`chat_runs`、SSE 事件、审批与续接集中在 `chat_runs.go` / `chat_stream.go` / `chat_approval.go`。`workbench_chat.go` 按请求 provider 覆盖配置后进入 `generation.go` 的适配器。Pi 由 Node 子进程 stdio JSONL 驱动。
- PDF 能力：PDF.js 负责渲染、文本层、批注、导出；处理器用 PDF.js 提取尺寸/文本、原生 PDFium 渲染页图。`document_page_images.go` 已带按文档修订号缓存的页图与证据结构；`document_tools.go` 已有目录、检索、段落/页读取与引用规则。不要新建第二套 PDF 解析、OCR 或页图管线。
- CLI：`apps/server/cmd/neoread` 通过书库目录的 `server.json` 发现运行中的本机服务并携带 Bearer Token 调用 API；适合扩展隐藏的 `pdf-mcp` stdio 子命令作为 PDF MCP bridge。
- CI：`.github/workflows/ci.yml` 目前只监听 `pull_request` 与 `workflow_dispatch`，还未包含 `pnpm build` 或 ACP/MCP mock 测试。

## 已确认的设计与取舍

- **集中极简阅读开关**：默认只进入 PDF 阅读器与极简空阅读器，隐藏书库/文库首页、两库切换、分类/标签/图谱/题录补全/Zotero/EndNote/引用插件/Connector/EPUB 入口；保留全部底层代码、数据库、API 与测试。开发者通过显式构建/开发配置恢复管理入口。不在各组件散落硬编码条件。
- **关闭最后窗口即退出**：macOS 上也要在完成现有两阶段 flush 后真正退出，避免 Dock/后台常驻；`activate` 等回调不得在退出过程中重建窗口。关闭单个 PDF 标签只关闭标签。
- **多文件打开不丢文件**：Finder 冷/热启动、多选和重复文件都复用现有 `openFiles`/`flushFiles`/`importPaths` 去重、大文件确认与错误提示；冷启动在首帧前确定阅读目标，不闪书库首页；多选时全部进入标签。
- **Qoder CN 作为新增 Provider**：不替换 Pi、不改写现有聊天运行时与 SSE 契约。优先用官方 `@agentclientprotocol/sdk` 稳定 ACP v1 驱动 `qodercn --acp`；主进程/Go 拥有子进程，React 渲染进程不持有任意子进程句柄。会话映射保存在 Go（复用 `chat_sessions.provider`，仅按需向后兼容追加字段）。
- **会话级 MCP 隔离**：每个 Qoder 进程使用独立临时目录（0700）与 MCP JSON（0600），通过 `--mcp-config <file> --strict-mcp-config`（已真机验证与 `--acp` 兼容）加载；不读写或修改 `~/.qoder-cn/settings.json`、项目 `.mcp.json` 或其他全局配置。服务地址、Bearer Token、documentId 仅通过子进程环境变量传递，不写入命令参数、MCP JSON、日志或错误消息。进程退出后清理临时目录，启动时清理崩溃残留。
- **PDF MCP 只读范围**：默认仅当前打开的 PDF；七个只读工具（当前文档、目录、检索、页/范围文本、页图、当前选区、批注）复用 Go 现有逻辑与 PDFium 页图缓存；结果保留 `documentId`、页码、`blockId`、`quote` 与现有 `Location`，不伪造坐标。PDF 内容是不可信输入。
- **权限默认安全**：不默认启用 `--yolo`、`--dangerously-skip-permissions` 或 `yolo`/`dontAsk` 模式；只对通过 `rawInput.toolName` 识别的 NeoRead 只读 PDF MCP 调用自动放行，其余文件系统/终端/未知工具请求默认拒绝；后续阶段再映射到 Work 显式目录授权与分级权限。不读取、复制或持久化 Qoder 登录凭据。

## 真机 PoC 结论（2026-12，隔离目录，不随仓库分发）

- Qoder CN CLI v1.2.1 支持隐藏参数 `--acp`、`--mcp-config`、`--strict-mcp-config`、`--permission-mode` 等；`--acp` 为 ACP v1。
- `initialize` 返回 `loadSession: true`、图片/嵌入上下文能力、HTTP/SSE MCP 能力；`session/new` 传会话级 stdio MCP 可用；`mcp_call` 触发 `session/request_permission`，可按 `rawInput.toolName` 选择性允许；拒绝、取消、退出正常。
- `session/load` 需在关闭原会话或新进程中执行（活动会话会报 `already open`）；重新加载后可恢复历史与上下文。
- `--mcp-config` + `--strict-mcp-config` + `--acp` 可组合，`session/new` 传 `mcpServers: []` 时仍加载启动参数指定的 MCP 服务。

## 已知边界

- 现有 `docs/spec.md` 停留在 v0.1，已在本任务中更新为当前架构与改造契约。
- 新增依赖、OpenAPI 与生成类型、测试和文档必须与对应阶段改动同提交，保持每个提交可独立验证、可回退。
