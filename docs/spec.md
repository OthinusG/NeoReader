# NeoRead 规格说明

NeoRead 是本地优先的 PDF / EPUB 阅读器。Electron 负责窗口、文件关联与子进程生命周期，React 渲染阅读界面，Go 在本机回环地址提供带令牌鉴权的 HTTP 服务与 SQLite 存储，Pi/ACP Agent 以独立 Node 子进程运行。原文件、阅读位置、批注与笔记保存在本机书库，不上传云端；需要模型时由用户选择连接。

## 架构

- `apps/desktop`：Electron 主进程与 preload。`entry.ts` 在业务 bundle 就绪前排队 `open-file` / `open-url` / `second-instance` / `activate`；`index.ts` 管理主窗口、单实例、两阶段关闭 flush、Go 服务与文件打开导入。打包配置注册 `com.adobe.pdf` 与 `org.idpf.epub-container`（`LSHandlerRank: Alternate`），不强制抢占默认阅读器。
- `apps/web`：React + Vite，zustand 保存文档、标签、主题与 AI 配置。PDF 使用 PDF.js（文本层、批注、导出），EPUB 使用净化后的 epub-web；位置、选区、批注与引用回跳统一使用 `@neoread/core` 的 `DocumentLocation` 与 `neoread://open` 链接。
- `apps/server`：Go 回环服务与 `neoread` CLI（通过书库 `server.json` 发现服务）。SQLite 保存文档、会话、运行、批注与设置；Pi worker 与处理器通过私有 stdio 调用，环境与依赖由 `NEOREAD_NODE` / `NEOREAD_AGENT` / `NEOREAD_PROCESSOR` 提供。
- `apps/agent`：打包后的 Pi Agent 运行时（`dist/main.mjs`）与 Qoder ACP worker（`dist/qoder-acp.mjs`）。Pi 模型事件经现有聊天 SSE 增量输出，模型完成后才保存回答；Qoder 会话由独立 Node worker 经官方 `@agentclientprotocol/sdk` 驱动 `qodercn --acp`，标准化为相同的 Provider 事件。
- `apps/processor`：PDF.js 尺寸/文本提取与原生 PDFium 页图渲染；`document_page_images.go` 按文档修订缓存页图并复用为证据。
- `packages/neoread-core`：文档、位置、批注、来源引用与 `neoread://` 解析。`packages/api-client`：OpenAPI 生成类型。`packages/ui`：shadcn Base Nova 组件。

## 启动与退出

- 单实例锁；第二个实例或 Finder 打开文件通过 `open-file` / `second-instance` 进入 `openFiles`，100ms 聚合后 `flushFiles` 调用 `importPaths`（`POST /api/documents`，沿用现有去重与大文件确认）。已就绪时发送 `neoread:open-files`，否则存入待取队列并在窗口就绪后交付。
- 窗口关闭先执行两阶段 flush（`neoread:flush` → `neoread:flushed`，10 秒超时），再退出；`before-quit` 停止 Go 服务（stdin EOF，超时强杀）并清理子进程。关闭单个标签只关闭标签，不退出应用。
- 极简阅读模式（默认开启）：只保留 PDF 阅读、多标签、翻译/对照/重排/OCR/搜索/批注/笔记/导出、AI 对话与设置；隐藏书库/文库首页、两库切换、分类/标签/图谱、题录补全、Zotero/EndNote、引用插件、Connector 与 EPUB 入口。底层代码、存储与 API 保留。开发者可通过显式开发/构建配置恢复管理入口。
- 外部 PDF 打开：冷启动在首帧前确定阅读目标，直接进入该 PDF，不闪现书库首页；无文件启动显示极简空阅读器（打开 PDF 与少量最近 PDF）；多选 PDF 全部进入标签；重复文件复用原 `documentId` 与阅读状态；无法读取/损坏/超出大小限制的文件给出明确提示或沿用大文件确认，不静默丢失。

## AI 与外部 Agent

- 现有 Provider（ChatGPT / Claude / Kimi Code / API）与 Pi 运行时、SSE 事件、会话、审批、Work 模式保持兼容；旧会话默认仍归 Pi。
- 新增 Qoder CN CLI Provider：以官方 `@agentclientprotocol/sdk` 稳定 ACP v1 驱动 `qodercn --acp`，复用 CLI 登录态，不读取或持久化其凭据，不修改其全局配置。首次版本默认禁用 YOLO/Bypass 权限模式。
- 每个 Qoder 进程使用独立临时目录（0700）与会话 MCP 配置（0600），`--strict-mcp-config` 仅加载 NeoRead PDF MCP；Token、服务地址与当前文档 ID 仅经子进程环境传入，日志不含凭据与正文。
- 会话优先按 `ACPSessionID` 调用 `session/load` 并继续使用会话级 MCP 配置；加载失败或 CLI 不支持恢复且尚未产生可见输出时，仅回退一次为新 ACP 会话，保留 NeoRead 侧消息与来源状态。
- PDF MCP 为只读 stdio bridge，默认仅访问当前文档，提供七个工具：当前文档信息、目录、全文检索、页/范围文本、页图、当前选区、批注。结果携带现有 `Location`/`blockId`/`quote` 并以 `neoread://` 支持回跳；页图复用既有 PDFium 渲染缓存。
- 权限：默认拒绝文件系统、终端与未知工具；仅 NeoRead 只读 PDF MCP 调用可放行；文档 Work 会话按显式目录及权限提供受限文件操作，默认目录为空受限目录，不默认使用用户主目录。用户明确选择的工作区可复用现有 Work 授权、审批与审计。

## 数据兼容与验证

- 不迁移或清空既有 SQLite 与用户书库；不删除旧表、旧会话、书库/文库数据或原始文件。仅允许小的、向后兼容的增量字段，并保证旧记录可读。
- 不记录 PDF 全文、Bearer Token、Qoder 凭据或敏感完整路径；退出前先 flush 状态再停止后台服务。
- 验证命令：`pnpm typecheck`、`pnpm test`、`pnpm build`。自动化测试使用临时目录、合成文档、本地 mock 模型/ACP 服务，不读取真实凭据或用户数据。禁止浏览器自动化做视觉验收；提供可访问预览与人工验收步骤。

## Phase 3–4 acceptance

- Use a private directory for ordinary reading and the selected root for document Work sessions. Only an active session's exact, current rawInput.toolName may select allow_once. Never infer authority from cached metadata or display titles.
- Test spoofed titles, wrong sessions, denied requests and cancellation using mock ACP. Check the existing Go PDF MCP scope tests and run typecheck, tests and a full build in CI without a CLI login.
- For explicit Work sessions, broker ACP fs requests over the private worker pipe through Go's scoped workspace and existing tool audit. Reject paths outside the root, partial files and unapproved writes. Do not grant shell execution without a usable approval flow.
- Advertise one terminal only for a trusted full-access document workspace and a run requesting per-command approval (each). Reuse chatRun.approve, Work audit and Pi process group cleanup. Restrict cwd to the selected root, reject environment overrides, cap output and cancel children on exit. Test denial and approved execution with an isolated process.
- On a hosted macOS runner, package the app, inspect the PDF handler, use Launch Services to import synthetic PDFs cold and warm, check deduplication in an isolated SQLite library, then request quit and verify the app and descendants exit. This is a lifecycle test, not visual acceptance.

## Reader startup regression

The reader-only PDF path must mount the original PDF while layout extraction is pending, missing or failed. Cover cold and warm Finder opens and recent files with processing unavailable. Keep the existing paper gate in management mode and leave the PDF.js error path and background processing intact. Validate both modes with focused tests and package separately from any running build.
