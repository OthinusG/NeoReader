import { beforeEach, expect, it, vi } from "vitest";
import { api } from "@neoread/api";
import type { Processing } from "@neoread/core";
import { openDocumentsWhenParsed, useReaderStore } from "./store";
import { paper } from "./papers/fixtures";

vi.mock("./reader-only", () => ({ readerOnly: false }));
vi.mock("@neoread/api", () => ({
  api: {
    documents: vi.fn(),
    processing: vi.fn(),
    saveLibraryPreferences: vi.fn(async (value) => value),
  },
}));

const ready = (documentId: string): Processing => ({
  documentId,
  phase: "ready",
  status: "complete",
  pagesDone: 2,
  pagesTotal: 2,
  translationsDone: 0,
  translationsTotal: 0,
  detail: "",
  updatedAt: "",
});
const learning = (documentId: string): Processing => ({
  ...ready(documentId),
  phase: "learning",
  status: "running",
  pagesDone: 0,
});
const p1 = paper({ id: "p1", title: "First.pdf" });
const p2 = paper({ id: "p2", title: "Second.pdf" });

beforeEach(() => {
  vi.resetAllMocks();
  useReaderStore.setState({
    documents: [p1, p2],
    active: null,
    tabIds: [],
    visitedTabs: [],
    linkTarget: null,
    closedTabGroups: [],
    sessionReady: true,
    libraryPreferences: { mode: "books", primaryMode: "books" },
  });
});

it("opens every parsed document as tabs in one pass and switches library", async () => {
  vi.mocked(api.processing).mockResolvedValue([ready("p1"), ready("p2")]);
  const result = await openDocumentsWhenParsed(["p1", "p2", "p1"], vi.fn());
  expect(result).toEqual({
    documents: [p1, p2],
    missing: [],
    errors: [],
    stale: false,
  });
  expect(api.processing).toHaveBeenCalledTimes(2);
  const state = useReaderStore.getState();
  expect(state.tabIds).toEqual(["p1", "p2"]);
  expect(state.active).toEqual(p1);
  expect(state.linkTarget).toEqual({ id: "p1" });
  expect(state.libraryPreferences.mode).toBe("papers");
  await vi.waitFor(() =>
    expect(api.saveLibraryPreferences).toHaveBeenCalledWith(
      expect.objectContaining({ mode: "papers" }),
    ),
  );
});

it("notifies once while waiting for a slow paper and still opens the batch", async () => {
  vi.useFakeTimers();
  try {
    vi.mocked(api.processing)
      .mockResolvedValueOnce([learning("p1"), ready("p2")])
      .mockResolvedValue([ready("p1"), ready("p2")]);
    const waiting = vi.fn();
    const pending = openDocumentsWhenParsed(["p1", "p2"], waiting);
    await vi.advanceTimersByTimeAsync(0);
    expect(waiting).toHaveBeenCalledOnce();
    expect(useReaderStore.getState().active).toBeNull();
    await vi.advanceTimersByTimeAsync(1200);
    const result = await pending;
    expect(waiting).toHaveBeenCalledOnce();
    expect(result.documents).toEqual([p1, p2]);
    expect(useReaderStore.getState().tabIds).toEqual(["p1", "p2"]);
    expect(useReaderStore.getState().active).toEqual(p1);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps the readable documents when another file failed", async () => {
  vi.mocked(api.processing).mockResolvedValue([
    {
      ...learning("p1"),
      status: "failed",
      detail: "解析失败",
    },
    ready("p2"),
  ]);
  const result = await openDocumentsWhenParsed(["p1", "p2"], vi.fn());
  expect(result.documents).toEqual([p2]);
  expect(result.missing).toEqual([]);
  expect(result.errors).toHaveLength(1);
  expect(result.errors[0].id).toBe("p1");
  expect((result.errors[0].error as Error).message).toBe("解析失败");
  expect(useReaderStore.getState().active).toEqual(p2);
  expect(useReaderStore.getState().tabIds).toEqual(["p2"]);
});

it("refreshes once for unknown IDs and reports those still missing", async () => {
  vi.mocked(api.documents).mockResolvedValue([p1]);
  vi.mocked(api.processing).mockResolvedValue([ready("p1")]);
  const result = await openDocumentsWhenParsed(["p1", "gone"], vi.fn());
  expect(api.documents).toHaveBeenCalledOnce();
  expect(result.documents).toEqual([p1]);
  expect(result.missing).toEqual(["gone"]);
  expect(useReaderStore.getState().tabIds).toEqual(["p1"]);
});

it("drops a superseded batch without stealing the newer selection", async () => {
  vi.useFakeTimers();
  try {
    const book = paper({ id: "book", title: "Book.pdf", library: "books" });
    useReaderStore.setState({ documents: [p1, book] });
    vi.mocked(api.processing).mockResolvedValue([learning("p1")]);
    const first = openDocumentsWhenParsed(["p1"], vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    const second = await openDocumentsWhenParsed(["book"], vi.fn());
    expect(second.documents).toEqual([book]);
    expect(useReaderStore.getState().active).toEqual(book);
    await vi.advanceTimersByTimeAsync(1200);
    expect(await first).toEqual({
      documents: [],
      missing: [],
      errors: [],
      stale: true,
    });
    expect(useReaderStore.getState().active).toEqual(book);
    expect(useReaderStore.getState().tabIds).toEqual(["book"]);
  } finally {
    vi.useRealTimers();
  }
});
