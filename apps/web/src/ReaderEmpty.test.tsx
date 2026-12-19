// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ReaderEmpty } from "./ReaderEmpty";
import { paper } from "./papers/fixtures";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function render(props: Partial<ComponentProps<typeof ReaderEmpty>> = {}) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const onOpen = vi.fn();
  const onOpenDocument = vi.fn();
  const onSettings = vi.fn();
  const merged = {
    loading: false,
    error: "",
    busy: false,
    recent: [],
    onOpen,
    onOpenDocument,
    onSettings,
    ...props,
  };
  await act(async () => root.render(<ReaderEmpty {...merged} />));
  return {
    host,
    onOpen,
    onOpenDocument,
    onSettings,
    unmount: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

it("shows an opening status while startup is pending", async () => {
  const view = await render({ loading: true });
  try {
    expect(view.host.querySelector('[role="status"]')?.textContent).toContain(
      "正在打开…",
    );
    expect(view.host.querySelector(".reader-empty-open")).toBeNull();
  } finally {
    await view.unmount();
  }
});

it("reports startup errors with a reload action", async () => {
  const view = await render({ error: "书库不可用" });
  try {
    expect(view.host.querySelector('[role="alert"]')?.textContent).toContain(
      "无法打开 NeoRead",
    );
    expect(view.host.textContent).toContain("书库不可用");
    expect(
      [...view.host.querySelectorAll("button")].some(
        (button) => button.textContent === "重新加载",
      ),
    ).toBe(true);
  } finally {
    await view.unmount();
  }
});

it("offers opening a PDF and lists recent PDFs that open on click", async () => {
  const docs = [
    paper({ id: "a", title: "Alpha" }),
    paper({ id: "b", title: "Beta.pdf" }),
  ];
  const view = await render({ recent: docs });
  try {
    const open = [
      ...view.host.querySelectorAll<HTMLButtonElement>("button"),
    ].find((button) => button.textContent?.includes("打开 PDF"))!;
    await act(async () => open.click());
    expect(view.onOpen).toHaveBeenCalledOnce();

    const settings = view.host.querySelector<HTMLButtonElement>(
      'button[aria-label="设置"]',
    )!;
    await act(async () => settings.click());
    expect(view.onSettings).toHaveBeenCalledOnce();

    const recent = [
      ...view.host.querySelectorAll<HTMLButtonElement>("li button"),
    ];
    expect(recent.map((button) => button.title)).toEqual(["Alpha", "Beta.pdf"]);
    await act(async () => recent[1].click());
    expect(view.onOpenDocument).toHaveBeenCalledWith(docs[1]);
  } finally {
    await view.unmount();
  }
});

it("disables opening while an import is running", async () => {
  const view = await render({ busy: true, recent: [paper()] });
  try {
    const open =
      view.host.querySelector<HTMLButtonElement>(".reader-empty-open")!;
    expect(open.disabled).toBe(true);
    expect(open.textContent).toContain("导入中…");
  } finally {
    await view.unmount();
  }
});
