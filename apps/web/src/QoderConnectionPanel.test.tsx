// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Provider, QoderCLIStatus } from "@neoread/core";
import { api } from "@neoread/api";
import { QoderConnectionPanel } from "./QoderConnectionPanel";

vi.mock("@neoread/api", () => ({ api: { qoderCLI: vi.fn() } }));

const qoderCLI = vi.mocked(api.qoderCLI);
const status = (value: Partial<QoderCLIStatus> = {}): QoderCLIStatus => ({
  configured: false,
  installed: true,
  path: "/opt/homebrew/bin/qodercn",
  version: "1.2.1",
  source: "detected",
  loginCommand: "qodercn login",
  ...value,
});
const provider = (value: Partial<Provider> = {}): Provider => ({
  id: "qoder",
  installed: true,
  authenticated: false,
  status: "未检测",
  ...value,
});

let root: Root;
let host: HTMLDivElement;
const onBack = vi.fn();
const onSavePath = vi.fn(async () => true);
const onRefresh = vi.fn(async () => {});

const render = async (
  props: Partial<{
    provider: Provider | undefined;
    configuredPath: string;
    onSavePath: (value: string) => Promise<boolean>;
  }> = {},
) =>
  act(async () => {
    root.render(
      <QoderConnectionPanel
        provider={props.provider ?? provider()}
        configuredPath={props.configuredPath ?? ""}
        onBack={onBack}
        onSavePath={props.onSavePath ?? onSavePath}
        onRefresh={onRefresh}
      />,
    );
  });

const button = (label: string) =>
  [...host.querySelectorAll("button")].find(
    (item) =>
      item.getAttribute("aria-label") === label ||
      item.textContent?.trim() === label,
  ) as HTMLButtonElement | undefined;
const input = () => host.querySelector("#qoder-cli-path") as HTMLInputElement;
const type = async (value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!.call(input(), value);
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  root = createRoot(host);
  onBack.mockClear();
  onSavePath.mockReset().mockResolvedValue(true);
  onRefresh.mockReset().mockResolvedValue(undefined);
  qoderCLI.mockReset().mockResolvedValue(status());
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

it("shows the detected CLI and login hint until the provider connects", async () => {
  let resolve: (value: QoderCLIStatus) => void = () => {};
  qoderCLI.mockReturnValueOnce(new Promise((done) => (resolve = done)));
  await render();
  expect(host.textContent).toContain("正在检测 Qoder CN CLI");
  expect(button("重新检测")?.disabled).toBe(true);
  await act(async () => resolve(status()));
  expect(host.textContent).toContain("已找到 Qoder CN CLI");
  expect(host.textContent).toContain("1.2.1");
  expect(host.textContent).toContain("/opt/homebrew/bin/qodercn");
  expect(host.textContent).toContain("登录 Qoder CN CLI");
  expect(host.textContent).toContain("qodercn login");
  expect(host.textContent).toContain("未检测");
  expect(button("复制登录命令")).toBeTruthy();
});

it("hides the login hint for an authenticated provider", async () => {
  await render({ provider: provider({ authenticated: true }) });
  expect(host.textContent).toContain("已连接");
  expect(host.textContent).not.toContain("登录 Qoder CN CLI");
});

it("reports a missing CLI and falls back when the status request fails", async () => {
  qoderCLI.mockResolvedValueOnce(
    status({
      configured: true,
      installed: false,
      path: undefined,
      version: undefined,
      message: "未找到配置的 Qoder CN CLI：/missing/qodercn",
    }),
  );
  await render({
    provider: provider({ installed: false, status: "未安装" }),
  });
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(
    "未找到配置的 Qoder CN CLI：/missing/qodercn",
  );
  expect(host.textContent).toContain("未安装");
  expect(host.textContent).not.toContain("登录 Qoder CN CLI");
  expect(host.textContent).not.toContain("已找到 Qoder CN CLI");
});

it("falls back to the default message when the status request fails", async () => {
  qoderCLI.mockRejectedValueOnce(new Error("offline"));
  await render({ provider: provider({ installed: false }) });
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(
    "未找到 Qoder CN CLI，请安装或在下方填写可执行文件路径",
  );
});

it("saves a trimmed CLI path or restores automatic detection", async () => {
  await render({ configuredPath: "" });
  expect(button("保存")?.disabled).toBe(true);
  await type("  /opt/qoder/qodercn  ");
  expect(button("保存")?.disabled).toBe(false);
  await act(async () => button("保存")?.click());
  expect(onSavePath).toHaveBeenCalledWith("/opt/qoder/qodercn");
  expect(qoderCLI).toHaveBeenCalledTimes(2);
  expect(onRefresh).toHaveBeenCalledTimes(1);

  await render({ configuredPath: "/opt/qoder/qodercn" });
  expect(input().value).toBe("/opt/qoder/qodercn");
  expect(button("保存")?.disabled).toBe(true);
  await act(async () => button("恢复自动检测")?.click());
  expect(onSavePath).toHaveBeenLastCalledWith("");
});

it("keeps the current status when saving the path fails and rechecks on demand", async () => {
  onSavePath.mockResolvedValueOnce(false);
  qoderCLI.mockResolvedValueOnce(
    status({ installed: false, message: "未找到 Qoder CN CLI" }),
  );
  await render({ provider: provider({ installed: false }) });
  await type("/bad/qodercn");
  await act(async () => button("保存")?.click());
  expect(onSavePath).toHaveBeenCalledWith("/bad/qodercn");
  expect(qoderCLI).toHaveBeenCalledTimes(1);
  expect(onRefresh).not.toHaveBeenCalled();

  qoderCLI.mockResolvedValueOnce(status());
  await act(async () => button("重新检测")?.click());
  expect(qoderCLI).toHaveBeenCalledTimes(2);
  expect(onRefresh).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain("已找到 Qoder CN CLI");
});

it("returns to agent settings from the header", async () => {
  await render();
  await act(async () => button("返回 Agent 设置")?.click());
  expect(onBack).toHaveBeenCalledTimes(1);
});
