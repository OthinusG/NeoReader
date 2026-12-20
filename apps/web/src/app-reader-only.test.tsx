// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { toast } from "sonner";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "@neoread/api";
import { defaultTheme, type Document, type Processing } from "@neoread/core";
import { App } from "./App";
import { useReaderStore } from "./store";
import { paper } from "./papers/fixtures";
import { readEmptyOCRStatus } from "./ocr-test-fixture";

vi.mock("./reader-only", () => ({ readerOnly: true }));
vi.mock("@neoread/api", () => ({
  RequestError: class extends Error {},
  api: {
    ocr: () => readEmptyOCRStatus(),
    gpu: async () => ({ supported: true, enabled: true, notice: false }),
    documents: vi.fn(),
    libraryPreferences: vi.fn(),
    saveLibraryPreferences: vi.fn(async (value) => value),
    trash: vi.fn(async () => []),
    settings: vi.fn(),
    saveSettings: vi.fn(async () => {}),
    processing: vi.fn(async () => []),
    update: vi.fn(async () => ({})),
  },
}));
vi.mock("./shortcuts/shortcuts", () => ({
  isMac: () => false,
  useShortcut: vi.fn(),
  loadBindings: vi.fn().mockResolvedValue(undefined),
  useBindings: () => ({ libraryLeft: { key: "l" } }),
  label: () => "Ctrl + L",
}));
vi.mock("./ProcessingStatus", () => ({
  useProcessing: () => ({ jobs: [], error: null }),
}));
vi.mock("./update-progress", () => ({ useUpdateProgress: vi.fn() }));
vi.mock("./reparse-document", () => ({
  observeReparsedLayouts: vi.fn(() => () => {}),
}));
vi.mock("./appearance", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./appearance")>()),
  useResolvedTheme: () => defaultTheme,
}));
vi.mock("./Settings", () => ({
  Settings: ({ open }: { open: boolean }) =>
    open ? <div data-testid="settings" /> : null,
}));
vi.mock("./Workspace", () => ({
  Workspace: ({ document }: { document: Document }) => (
    <div data-testid={`workspace-${document.id}`}>{document.title}</div>
  ),
}));
vi.mock("./guide/GuideHost", () => ({ GuideHost: () => null }));
vi.mock("./OCRHost", () => ({ OCRHost: () => null }));
vi.mock("./cite/CiteHost", () => ({ CiteHost: () => null }));
vi.mock("./NoteImage", () => ({ NoteImagePreviewHost: () => null }));
vi.mock("./PrimaryLanguageDialog", () => ({
  PrimaryLanguageDialog: () => null,
}));
vi.mock("./LargePaperDialog", () => ({
  LargePaperConfirmation: () => null,
  LargePaperDialog: ({
    papers,
    onChoose,
  }: {
    papers: Array<{ name: string }>;
    onChoose: (library: "papers" | "books") => void;
  }) =>
    papers.length ? (
      <div data-testid="large-dialog">
        <span>{papers.map((item) => item.name).join(",")}</span>
        <button type="button" onClick={() => onChoose("papers")}>
          导入长文档
        </button>
      </div>
    ) : null,
}));
vi.mock("sonner", async (importOriginal) => {
  const original = await importOriginal<typeof import("sonner")>();
  return {
    ...original,
    toast: Object.assign(vi.fn(), original.toast, {
      error: vi.fn(),
      success: vi.fn(),
      info: vi.fn(),
    }),
  };
});

type OpenedBatch = {
  documents: string[];
  large: Array<{ id: string; name: string; pages: number }>;
  errors?: string[];
};
const ready = (documentId: string): Processing => ({
  documentId,
  phase: "ready",
  status: "complete",
  pagesDone: 1,
  pagesTotal: 1,
  translationsDone: 0,
  translationsTotal: 0,
  detail: "",
  updatedAt: "",
});
const p1 = paper({ id: "p1", title: "Alpha.pdf" });
const p2 = paper({ id: "p2", title: "Beta.pdf" });
let root: Root;
let host: HTMLDivElement;
let openFiles: ((batch: OpenedBatch) => void) | undefined;

function installDesktop(overrides: Record<string, unknown> = {}) {
  const desktop = {
    platform: "darwin",
    setAppearance: vi.fn(async () => {}),
    onOpenLink: vi.fn(() => () => {}),
    onLibraryChanged: vi.fn(() => () => {}),
    onOpenFiles: vi.fn((callback: (batch: OpenedBatch) => void) => {
      openFiles = callback;
      return () => {
        openFiles = undefined;
      };
    }),
    claimOpenedFiles: vi.fn(async () => [] as OpenedBatch[]),
    openPDFFiles: vi.fn(async () => ({
      documents: [] as string[],
      large: [] as Array<{ id: string; name: string; pages: number }>,
      errors: [] as string[],
    })),
    importFiles: vi.fn(async () => []),
    importLargePapers: vi.fn(async () => [] as string[]),
    ...overrides,
  };
  Object.defineProperty(window, "neoreadDesktop", {
    value: desktop,
    configurable: true,
    writable: true,
  });
  return desktop;
}

async function waitFor(check: () => void, timeout = 2000) {
  const started = Date.now();
  let last: unknown;
  while (Date.now() - started < timeout) {
    try {
      check();
      return;
    } catch (error) {
      last = error;
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    }
  }
  throw last;
}

async function mount() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(<App />));
}

beforeEach(() => {
  vi.mocked(api.documents).mockResolvedValue([]);
  vi.mocked(api.libraryPreferences).mockResolvedValue({
    mode: "papers",
    primaryMode: "papers",
  });
  vi.mocked(api.settings).mockResolvedValue({
    ...defaultTheme,
    primaryLanguage: "en",
  });
  vi.mocked(api.processing).mockResolvedValue([]);
  useReaderStore.setState({
    theme: defaultTheme,
    documents: [],
    active: null,
    tabIds: [],
    visitedTabs: [],
    workbench: null,
    closedTabGroups: [],
    linkTarget: null,
    libraryPreferences: {},
    sessionReady: false,
    trash: [],
  });
  openFiles = undefined;
});

afterEach(async () => {
  if (root) await act(async () => root.unmount());
  host?.remove();
  Reflect.deleteProperty(window, "neoreadDesktop");
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

const tabTitles = () =>
  [...host.querySelectorAll(".document-tab-trigger")].map(
    (tab) => tab.textContent,
  );

it("opens claimed PDFs on cold start without showing library management", async () => {
  let resolveSettings!: (value: typeof defaultTheme) => void;
  vi.mocked(api.settings).mockReturnValue(
    new Promise((resolve) => {
      resolveSettings = resolve;
    }),
  );
  vi.mocked(api.documents).mockResolvedValue([p1, p2]);
  vi.mocked(api.processing).mockResolvedValue([ready("p1"), ready("p2")]);
  const desktop = installDesktop({
    claimOpenedFiles: vi.fn(async () => [
      { documents: ["p1", "p2"], large: [] },
    ]),
  });
  await mount();
  await waitFor(() => {
    expect(host.querySelector(".reader-empty-loading")).not.toBeNull();
    expect(host.textContent).not.toContain("书库");
    expect(host.querySelector("#reader-library-panel")).toBeNull();
  });
  await act(async () => {
    resolveSettings({ ...defaultTheme, primaryLanguage: "en" });
  });
  await waitFor(() => {
    expect(tabTitles()).toEqual(["Alpha.pdf", "Beta.pdf"]);
    expect(host.querySelector('[data-testid="workspace-p1"]')).not.toBeNull();
  });
  expect(host.querySelector(".reader-empty")).toBeNull();
  expect(host.querySelector("#reader-library-tab")).toBeNull();
  expect(host.querySelector("#reader-workbench-tab")).toBeNull();
  expect(host.querySelector("#reader-library-panel")).toBeNull();
  expect(desktop.claimOpenedFiles).toHaveBeenCalledOnce();
  expect(desktop.onOpenFiles).toHaveBeenCalledOnce();
  expect(api.update).toHaveBeenCalledWith("p1", {});
  expect(useReaderStore.getState().active?.id).toBe("p1");
  expect(useReaderStore.getState().linkTarget).toEqual({ id: "p1" });
});

it("buffers live Finder batches until startup finishes and dedupes opened tabs", async () => {
  let resolveSettings!: (value: typeof defaultTheme) => void;
  vi.mocked(api.settings).mockReturnValue(
    new Promise((resolve) => {
      resolveSettings = resolve;
    }),
  );
  vi.mocked(api.documents).mockResolvedValue([p1, p2]);
  vi.mocked(api.processing).mockResolvedValue([ready("p1"), ready("p2")]);
  const desktop = installDesktop({
    claimOpenedFiles: vi.fn(async () => [{ documents: ["p1"], large: [] }]),
  });
  await mount();
  await waitFor(() => expect(openFiles).toBeTypeOf("function"));
  await act(async () => {
    openFiles!({ documents: ["p1", "p2"], large: [] });
  });
  expect(host.querySelector(".reader-empty-loading")).not.toBeNull();
  await act(async () => {
    resolveSettings({ ...defaultTheme, primaryLanguage: "en" });
  });
  await waitFor(() => {
    expect(tabTitles()).toEqual(["Alpha.pdf", "Beta.pdf"]);
  });
  expect(
    host.querySelector('button[aria-label="关闭标签页：Alpha.pdf"]'),
  ).not.toBeNull();
  expect(
    host.querySelector('button[aria-label="关闭标签页：Beta.pdf"]'),
  ).not.toBeNull();
  await act(async () => {
    openFiles!({
      documents: ["p2"],
      large: [],
      errors: ["locked.pdf：没有读取权限"],
    });
  });
  await waitFor(() => {
    expect(host.querySelector('[data-testid="workspace-p2"]')).not.toBeNull();
    expect(toast.error).toHaveBeenCalledWith("locked.pdf：没有读取权限");
  });
  expect(tabTitles()).toEqual(["Alpha.pdf", "Beta.pdf"]);
  expect(desktop.claimOpenedFiles).toHaveBeenCalledOnce();
  expect(desktop.onOpenFiles).toHaveBeenCalledOnce();
});

it("opens cold and live PDFs without waiting for background layout", async () => {
  vi.mocked(api.documents).mockResolvedValue([p1, p2]);
  vi.mocked(api.processing).mockResolvedValue([
    { ...ready("p1"), phase: "learning", status: "running" },
  ]);
  installDesktop({
    claimOpenedFiles: vi.fn(async () => [{ documents: ["p1"], large: [] }]),
  });
  await mount();
  await waitFor(() => {
    expect(host.querySelector('[data-testid="workspace-p1"]')).not.toBeNull();
    expect(host.querySelector(".reader-empty-loading")).toBeNull();
  });
  await act(async () => {
    openFiles!({ documents: ["p2"], large: [] });
  });
  await waitFor(() => {
    expect(tabTitles()).toEqual(["Alpha.pdf", "Beta.pdf"]);
    expect(host.querySelector('[data-testid="workspace-p2"]')).not.toBeNull();
  }, 5000);
  expect(useReaderStore.getState().active?.id).toBe("p2");
  expect(api.processing).not.toHaveBeenCalled();
});

it("lists only the five most recent PDFs and opens one from the empty reader", async () => {
  const recent = [
    paper({
      id: "new",
      title: "New.pdf",
      lastOpenedAt: "2026-12-01T00:00:00Z",
    }),
    paper({
      id: "mid",
      title: "Mid.pdf",
      lastOpenedAt: "2026-06-01T00:00:00Z",
    }),
    paper({
      id: "old1",
      title: "Old1.pdf",
      lastOpenedAt: "2026-01-01T00:00:00Z",
    }),
    paper({
      id: "old2",
      title: "Old2.pdf",
      lastOpenedAt: "2025-01-01T00:00:00Z",
    }),
    paper({
      id: "old3",
      title: "Old3.pdf",
      lastOpenedAt: "2024-01-01T00:00:00Z",
    }),
    paper({
      id: "old4",
      title: "Old4.pdf",
      lastOpenedAt: "2023-01-01T00:00:00Z",
    }),
    paper({
      id: "book",
      title: "Book.epub",
      type: "epub",
      library: "books",
      lastOpenedAt: "2027-01-01T00:00:00Z",
    }),
    paper({
      id: "trashed",
      title: "Deleted.pdf",
      deletedAt: "2026-12-02T00:00:00Z",
      lastOpenedAt: "2027-01-01T00:00:00Z",
    }),
  ];
  vi.mocked(api.documents).mockResolvedValue(recent);
  vi.mocked(api.processing).mockResolvedValue([
    { ...ready("new"), phase: "learning", status: "failed" },
  ]);
  installDesktop();
  await mount();
  await waitFor(() => {
    expect(host.querySelector(".reader-empty")).not.toBeNull();
  });
  expect(
    [...host.querySelectorAll(".reader-empty-recent li button")].map(
      (button) => (button as HTMLButtonElement).title,
    ),
  ).toEqual(["New.pdf", "Mid.pdf", "Old1.pdf", "Old2.pdf", "Old3.pdf"]);
  expect(host.querySelector("#reader-library-panel")).toBeNull();
  await act(async () => {
    host
      .querySelector<HTMLButtonElement>(".reader-empty-recent li button")!
      .click();
  });
  await waitFor(() => {
    expect(host.querySelector('[data-testid="workspace-new"]')).not.toBeNull();
  });
  expect(api.update).toHaveBeenCalledWith("new", {});
  expect(host.querySelector(".reader-empty")).toBeNull();
});

it("reports picker errors without leaving the empty reader", async () => {
  const desktop = installDesktop();
  desktop.openPDFFiles.mockResolvedValueOnce({
    documents: [],
    large: [],
    errors: ["locked.pdf：没有读取权限"],
  });
  await mount();
  await waitFor(() =>
    expect(host.querySelector(".reader-empty")).not.toBeNull(),
  );
  await act(async () => {
    host.querySelector<HTMLButtonElement>(".reader-empty-open")!.click();
  });
  await waitFor(() => {
    expect(toast.error).toHaveBeenCalledWith("locked.pdf：没有读取权限");
  });
  expect(desktop.openPDFFiles).toHaveBeenCalledOnce();
  expect(desktop.importFiles).not.toHaveBeenCalled();
  expect(host.querySelector(".reader-empty")).not.toBeNull();
});

it("routes open shortcuts to the PDF picker and opens confirmed long PDFs", async () => {
  const long = paper({ id: "long", title: "Long.pdf" });
  let library = [] as Document[];
  vi.mocked(api.documents).mockImplementation(async () => library);
  vi.mocked(api.processing).mockResolvedValue([ready("long")]);
  const desktop = installDesktop({
    openPDFFiles: vi.fn(async () => ({
      documents: [],
      large: [{ id: "long", name: "Long.pdf", pages: 1200 }],
      errors: [],
    })),
    importLargePapers: vi.fn(async () => ["long"]),
  });
  await mount();
  await waitFor(() =>
    expect(host.querySelector(".reader-empty")).not.toBeNull(),
  );
  await act(async () => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "o",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  await waitFor(() => {
    expect(
      host.querySelector('[data-testid="large-dialog"]')?.textContent,
    ).toContain("Long.pdf");
  });
  expect(desktop.openPDFFiles).toHaveBeenCalledOnce();
  expect(desktop.importFiles).not.toHaveBeenCalled();
  library = [long];
  await act(async () => {
    [...host.querySelectorAll("button")]
      .find((button) => button.textContent === "导入长文档")!
      .click();
  });
  await waitFor(() => {
    expect(host.querySelector('[data-testid="workspace-long"]')).not.toBeNull();
  });
  expect(desktop.importLargePapers).toHaveBeenCalledWith(
    ["long"],
    "papers",
    "",
  );
  expect(host.querySelector('[data-testid="large-dialog"]')).toBeNull();
  expect(tabTitles()).toEqual(["Long.pdf"]);
});
