// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { defaultTheme } from "@neoread/core";
import type { Document } from "@neoread/core";
import { TooltipProvider } from "@neoread/ui/components/tooltip";
import { DocumentTabs, ReadingWorkspaces } from "./DocumentTabs";
import { useReaderStore } from "./store";
import { paper } from "./papers/fixtures";

vi.mock("./reader-only", () => ({ readerOnly: true }));
vi.mock("@neoread/api", () => ({
  api: { documents: vi.fn(async () => []) },
}));
vi.mock("./Workspace", () => ({
  Workspace: ({ document }: { document: Document }) => (
    <div data-testid={`workspace-${document.id}`}>{document.title}</div>
  ),
}));
vi.mock("./workbench/LiveWorkbench", () => ({
  LiveWorkbench: () => <div data-testid="workbench" />,
}));

const docs = [
  paper({ id: "a", title: "Alpha.pdf" }),
  paper({ id: "b", title: "Beta.pdf" }),
];
let host: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useReaderStore.setState({
    documents: docs,
    tabIds: ["a", "b"],
    visitedTabs: ["a"],
    active: docs[0],
    workbench: { active: true },
    closedTabGroups: [],
    sessionReady: true,
    theme: { ...defaultTheme, reducedMotion: true },
    libraryPreferences: { mode: "papers", primaryMode: "papers" },
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root.render(
      <TooltipProvider>
        <DocumentTabs
          onSelect={(doc) => useReaderStore.getState().open(doc)}
          onLibrary={() => useReaderStore.getState().open(null)}
          onNew={() => {}}
        />
        <ReadingWorkspaces
          theme={defaultTheme}
          jobs={[]}
          onLibrary={() => useReaderStore.getState().open(null)}
          onSettings={() => {}}
          onAbout={() => {}}
          onQuickFind={() => {}}
        />
      </TooltipProvider>,
    ),
  );
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it("keeps document tabs and readers while hiding management surfaces", () => {
  expect(host.querySelector("#reader-library-tab")).toBeNull();
  expect(host.querySelector("#reader-workbench-tab")).toBeNull();
  expect(host.querySelector("#reader-library-panel")).toBeNull();
  expect(host.querySelector("#reader-workbench-panel")).toBeNull();
  expect(host.querySelector('[data-testid="workbench"]')).toBeNull();
  expect(
    [...host.querySelectorAll(".document-tab-trigger")].map(
      (tab) => tab.textContent,
    ),
  ).toEqual(["Alpha.pdf", "Beta.pdf"]);
  expect(host.querySelector('[data-testid="workspace-a"]')).not.toBeNull();
  expect(
    host.querySelector('button[aria-label="打开其他文档"]'),
  ).not.toBeNull();
});
