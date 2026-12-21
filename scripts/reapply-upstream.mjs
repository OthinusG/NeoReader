#!/usr/bin/env node
// Rebase the Lite reader-only and Qoder CN commits onto the latest upstream main.
import { spawnSync } from "node:child_process";
import process from "node:process";

const UPSTREAM_REMOTE = process.env.UPSTREAM_REMOTE || "upstream";
const UPSTREAM_URL = "https://github.com/cynicalight/NeoRead.git";
const args = new Set(process.argv.slice(2));
const skipVerify = args.has("--no-verify");
const fullVerify = args.has("--full");

function git(argv, { capture = true } = {}) {
  const result = spawnSync("git", argv, {
    stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  return result;
}
function output(argv) {
  const result = git(argv);
  if (result.status !== 0) process.exit(result.status ?? 1);
  return result.stdout.trim();
}
function run(command, argv) {
  const result = spawnSync(command, argv, { stdio: "inherit" });
  if (result.error) throw result.error;
  return result.status ?? 1;
}
function fail(message) {
  console.error(message);
  process.exit(1);
}

process.chdir(output(["rev-parse", "--show-toplevel"]));
const branchResult = git(["symbolic-ref", "--quiet", "--short", "HEAD"]);
if (branchResult.status !== 0)
  fail("当前处于游离 HEAD，请先切到需要重放的功能分支。");
const branch = branchResult.stdout.trim();
if (branch === "main" || branch === "master")
  fail(`当前在 ${branch} 分支；请在功能分支上运行，避免改写 main。`);
if (output(["status", "--porcelain"]))
  fail("工作区有未提交改动，请先提交或暂存后再重放。");

const remotes = output(["remote"]).split(/\s+/);
if (!remotes.includes(UPSTREAM_REMOTE)) {
  console.log(`添加 ${UPSTREAM_REMOTE} 远程：${UPSTREAM_URL}`);
  const added = git(["remote", "add", UPSTREAM_REMOTE, UPSTREAM_URL], {
    capture: false,
  });
  if (added.status !== 0) process.exit(added.status ?? 1);
}
console.log(`获取 ${UPSTREAM_REMOTE}/main…`);
const fetched = git(["fetch", UPSTREAM_REMOTE, "main"], { capture: false });
if (fetched.status !== 0) process.exit(fetched.status ?? 1);

const base = `${UPSTREAM_REMOTE}/main`;
const commits = output(["rev-list", "--count", `${base}..HEAD`]);
const baseShort = output(["rev-parse", "--short", base]);
console.log(`将 ${branch} 的 ${commits} 个提交重放到 ${base} (${baseShort})`);
const rebased = git(["rebase", base], { capture: false });
if (rebased.status !== 0) {
  console.error(`
重放停在冲突处。处理步骤：
  1. 解决冲突：优先保留上游逻辑，再接回 reader-only / Qoder 增量。
  2. git add <已解决文件> && git rebase --continue
  3. 需要放弃时运行：git rebase --abort

常见冲突文件：apps/web/src/App.tsx、Settings.tsx、store.ts、style.css、
apps/server/internal/neoread/server.go、connections.go。
`);
  process.exit(rebased.status ?? 1);
}

if (!skipVerify) {
  console.log("运行 pnpm typecheck…");
  if (run("pnpm", ["typecheck"]) !== 0)
    fail("类型检查失败；修复并提交后重新运行本脚本。");
  if (fullVerify) {
    console.log("运行 pnpm test…");
    if (run("pnpm", ["test"]) !== 0) fail("完整测试失败；推送前必须通过 CI。");
  }
}
console.log(
  `完成：${branch} 已重放到 ${baseShort}（${output([
    "rev-parse",
    "--short",
    "HEAD",
  ])}）。`,
);
console.log("完整验证：node scripts/reapply-upstream.mjs --full");
