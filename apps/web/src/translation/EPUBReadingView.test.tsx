// @vitest-environment jsdom
import { act, useEffect, useMemo, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  defaultTheme,
  type Document,
  type ReaderAdapter,
  type ReaderEvents,
  type ReaderTheme,
  type TOCItem,
  type TranslationBlock,
} from "@neoread/core";
const fixture = vi.hoisted(() => ({
  events: undefined as ReaderEvents | undefined,
  ready: undefined as ReaderAdapter | undefined,
  translations: [] as TranslationBlock[],
  chapterStatus: undefined as
    | {
        key: string;
        title: string;
        total: number;
        idle: number;
        pending: number;
        running: number;
        complete: number;
        failed: number;
        unparsed: number;
        parsing: boolean;
        chapterProgress?: number;
        bookProgress?: number;
      }
    | undefined,
  push: undefined as
    | ((
        event:
          | { event: "snapshot"; data: TranslationBlock[] }
          | { event: "translation"; data: TranslationBlock },
      ) => void)
    | undefined,
  signal: undefined as AbortSignal | undefined,
}));
vi.mock("@neoread/api", () => ({
  api: {
    epubBlocks: vi.fn(async () => blocks),
    assistance: vi.fn(async () => undefined),
    setAssistance: vi.fn(),
    chapterTranslationStatus: vi.fn(async () => fixture.chapterStatus),
    translateEPUBChapter: vi.fn(),
    translationStream: vi.fn(
      async (
        _id: string,
        signal: AbortSignal,
        onEvent: NonNullable<typeof fixture.push>,
      ) => {
        fixture.push = onEvent;
        fixture.signal = signal;
        onEvent({ event: "snapshot", data: fixture.translations });
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
      },
    ),
    translate: vi.fn(async () => ({ queued: true })),
  },
  blockImageURL: () => "",
  publicationURL: (_id: string, path: string) => `/publication/${path}`,
}));
vi.mock("../chat/MessageMarkdown", () => ({
  MessageMarkdown: ({ content }: { content: string }) => <p>{content}</p>,
}));
const toc: TOCItem[] = [
  {
    id: "a",
    label: "序章",
    location: { type: "epub", href: "a.xhtml" },
    children: [],
  },
  {
    id: "b",
    label: "第二章 这是一个超过十字符的标题",
    location: { type: "epub", href: "b.xhtml#part" },
    children: [],
  },
];
const adapter = {
  open: vi.fn(async () => {}),
  getTOC: vi.fn(async () => toc),
  getLocation: () => ({ type: "epub", href: "a.xhtml" }),
  goTo: vi.fn(async () => {}),
  next: vi.fn(async () => {}),
  previous: vi.fn(async () => {}),
  search: vi.fn(async () => []),
  getSelection: () => null,
  clearSelection: vi.fn(),
  highlight: vi.fn(async () => {}),
  setTheme: vi.fn(async () => {}),
  getContext: vi.fn(async () => ""),
  destroy: vi.fn(async () => {}),
  setEPUBBlocks: vi.fn(),
  getEPUBChapters: () =>
    ["a.xhtml", "b.xhtml"].map((href, index) => ({
      href,
      index,
      title: href,
      characters: 32,
      blocks: [],
    })),
  fitColumn: vi.fn(async () => {}),
  stopColumnFit: vi.fn(),
  followBlock: vi.fn(async () => {}),
  focusSentences: vi.fn(async () => {}),
  focusEPUBLocations: vi.fn(async () => {}),
  hoverBlock: vi.fn(),
  focusBlock: vi.fn(async () => {}),
  cancelBlockFocus: vi.fn(),
} as unknown as ReaderAdapter;
vi.mock("../ReaderView", () => ({
  ReaderView: ({
    events,
    onReady,
    theme,
  }: {
    events: ReaderEvents;
    onReady: (a: ReaderAdapter, toc: TOCItem[]) => void;
    theme: ReaderTheme;
  }) => {
    fixture.events = events;
    useEffect(() => {
      events.epubBlocksChanged?.(blocks);
      onReady(adapter, toc);
    }, []);
    return theme.textReflow ? (
      <div className="epub-web-reader">
        {blocks.map((block) => (
          <p key={block.id} data-epub-block={block.id}>
            <span data-epub-run={block.id}>{block.text}</span>
          </p>
        ))}
      </div>
    ) : (
      <div>EPUB 原文</div>
    );
  },
}));
import { useReaderStore } from "../store";
import { EPUBReadingView } from "./EPUBReadingView";
import { truncateChapterTitle } from "./EpubReadingIndicator";
import type { ReadingMode } from "./reading-mode";
const blocks: import("@neoread/core").EPUBReadingBlock[] = [
  "a.xhtml",
  "b.xhtml",
].map((href, i) => ({
  id: i ? "e-b" : "p1-b1",
  label: "text",
  text: "First sentence. Second sentence.",
  location: {
    type: "epub",
    href,
    quote: "First sentence. Second sentence.",
    blockId: i ? "e-b" : "p1-b1",
    start: 0,
    end: 32,
  },
}));
let root: Root, host: HTMLDivElement;
const events = { location: vi.fn(), selection: vi.fn() };
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  fixture.translations = [
    {
      blockId: "p1-b1",
      sourceHash: "hash",
      status: "complete",
      sentences: [
        { source: "First sentence.", target: "第一句。" },
        { source: "Second sentence.", target: "第二句。" },
      ],
    },
  ];
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.clearAllMocks();
  await renderView();
});
function ControlledView({ theme }: { theme: ReaderTheme }) {
  const [readingMode, setReadingMode] = useState<ReadingMode>("source");
  const effectiveTheme = useMemo(
    () => ({ ...theme, textReflow: readingMode === "reflow" }),
    [theme, readingMode],
  );
  return (
    <EPUBReadingView
      document={{ id: "doc", type: "epub" } as Document}
      theme={effectiveTheme}
      readingMode={readingMode}
      onReadingModeChange={setReadingMode}
      annotations={[]}
      events={events}
      onReady={(a) => {
        fixture.ready = a;
      }}
    />
  );
}
async function renderView(theme: ReaderTheme = defaultTheme) {
  await act(async () => root.render(<ControlledView theme={theme} />));
}

afterEach(async () => {
  await act(async () => root.unmount());
  useReaderStore.getState().setTheme({ reducedMotion: false });
  host.remove();
  window.getSelection()?.removeAllRanges();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});
async function click(label: string) {
  const button = Array.from(
    host.querySelectorAll<HTMLButtonElement>("button"),
  ).find(
    (b) => b.textContent === label || b.getAttribute("aria-label") === label,
  )!;
  expect(button).toBeTruthy();
  await act(async () => button.click());
}

it("shows the chapter title and toggles chapter or book progress", async () => {
  const waitForStatus = () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 520));
    });
  fixture.chapterStatus = {
    key: "p1-b1",
    title: "序章",
    total: 1,
    idle: 1,
    pending: 0,
    running: 0,
    complete: 0,
    failed: 0,
    unparsed: 0,
    parsing: false,
    chapterProgress: 0,
    bookProgress: 0,
  };
  await waitForStatus();
  const chapterElement = () =>
    host.querySelector<HTMLElement>(".epub-reading-indicator-chapter");
  const chapter = () => chapterElement()?.textContent;
  const progress = () =>
    host.querySelector<HTMLButtonElement>(".epub-reading-indicator-progress")!;
  expect(chapter()).toBe("序章");
  expect(chapterElement()?.title).toBe("序章");
  expect(progress().textContent).toBe("本章 0%");
  await act(async () => progress().click());
  expect(progress().textContent).toBe("全书 0%");

  fixture.chapterStatus = {
    ...fixture.chapterStatus,
    chapterProgress: 0.5,
    bookProgress: 0.25,
  };
  await act(async () => {
    fixture.events!.location(
      { type: "epub", href: "a.xhtml", progression: 0.5 },
      0.25,
    );
  });
  await waitForStatus();
  expect(progress().textContent).toBe("全书 25%");
  await act(async () => progress().click());
  expect(progress().textContent).toBe("本章 50%");

  fixture.chapterStatus = {
    ...fixture.chapterStatus,
    key: "e-b",
    title: "第二章 这是一个超过十字符的标题",
    chapterProgress: 0.5,
    bookProgress: 0.75,
  };
  await act(async () => {
    await fixture.ready!.goTo({
      type: "epub",
      href: "b.xhtml",
      progression: 0.5,
    });
  });
  await waitForStatus();
  expect(chapter()).toBe("第二章 这是一个超过...");
  expect(chapterElement()?.title).toBe("第二章 这是一个超过十字符的标题");
  expect(progress().textContent).toBe("本章 50%");
  expect(progress().getAttribute("aria-label")).toContain(
    "本章阅读进度，点击切换为全书阅读进度",
  );
  fixture.chapterStatus = undefined;
});

it("caps chapter titles at ten characters before adding an ellipsis", () => {
  expect(truncateChapterTitle("1234567890")).toBe("1234567890");
  expect(truncateChapterTitle("12345678901")).toBe("1234567890...");
  expect(truncateChapterTitle("😀".repeat(11))).toBe(`${"😀".repeat(10)}...`);
});

it("shows a temporary link return button, preserves first origin, returns, and dismisses after scrolling a viewport per pane", async () => {
  await click("重排");
  const origin: import("@neoread/core").EPUBLocation = {
    type: "epub",
    href: "a.xhtml",
    blockId: "p1-b1",
    progression: 0.25,
  };
  const secondOrigin: import("@neoread/core").EPUBLocation = {
    type: "epub",
    href: "b.xhtml",
    blockId: "e-b",
    progression: 0.5,
  };
  const returnButton = () =>
    host.querySelector<HTMLButtonElement>(".epub-link-return");
  expect(returnButton()).toBeNull();

  await act(async () => fixture.events!.internalLink?.(origin));
  expect(returnButton()).not.toBeNull();
  // Chained jump keeps the first origin.
  await act(async () => fixture.events!.internalLink?.(secondOrigin));
  await act(async () => returnButton()!.click());
  expect(adapter.goTo).toHaveBeenLastCalledWith(
    expect.objectContaining({
      type: "epub",
      href: "a.xhtml",
      blockId: "p1-b1",
    }),
  );
  expect(returnButton()).toBeNull();

  // Dismisses only after scrolling >= clientHeight inside a single pane.
  await act(async () => fixture.events!.internalLink?.(origin));
  const sourceScroller = host.querySelector<HTMLElement>(".epub-web-reader")!;
  const translationScroller = host.querySelector<HTMLElement>(
    ".translation-document",
  )!;
  Object.defineProperty(sourceScroller, "clientHeight", {
    value: 400,
    configurable: true,
  });
  Object.defineProperty(translationScroller, "clientHeight", {
    value: 400,
    configurable: true,
  });
  sourceScroller.scrollTop = 100;
  translationScroller.scrollTop = 100;
  await act(async () =>
    fixture.events!.location(
      { type: "epub", href: "b.xhtml", progression: 0 },
      0.5,
    ),
  );
  // 250px in each pane (500px combined) must not dismiss because neither pane scrolled 400px.
  await act(async () => {
    sourceScroller.scrollTop = 350;
    sourceScroller.dispatchEvent(new Event("scroll", { bubbles: true }));
    translationScroller.scrollTop = 350;
    translationScroller.dispatchEvent(new Event("scroll", { bubbles: true }));
  });
  expect(returnButton()).not.toBeNull();
  await act(async () => {
    sourceScroller.scrollTop = 520;
    sourceScroller.dispatchEvent(new Event("scroll", { bubbles: true }));
  });
  expect(returnButton()).toBeNull();

  // Explicit navigation clears the return button.
  await act(async () => fixture.events!.internalLink?.(origin));
  expect(returnButton()).not.toBeNull();
  await act(async () => fixture.ready!.goTo({ type: "epub", href: "b.xhtml" }));
  expect(returnButton()).toBeNull();
});

it("keeps full mixed selection text for chat and independent annotation parts", async () => {
  await click("重排");
  const source = host.querySelector('[data-epub-run="p1-b1"]')!;
  const target = host.querySelector(
    '[data-translation-block="p1-b1"] [data-sentence="0"]',
  )!;
  expect(target).toBeTruthy();
  const range = document.createRange();
  range.selectNodeContents(target);
  range.setStart(source.firstChild!, 0);
  Object.assign(range, {
    getBoundingClientRect: () => new DOMRect(0, 0, 100, 20),
  });
  window.getSelection()!.addRange(range);
  await act(async () =>
    target.dispatchEvent(new MouseEvent("pointerup", { bubbles: true })),
  );
  const selected = fixture.ready!.getSelection()!;
  expect(selected.text).toContain(blocks[0].text);
  expect(selected.text).toContain("第一句。");
  expect(selected.text).not.toContain("第二句。");
  expect(selected.parts?.map((part) => part.text)).toEqual([
    blocks[0].text,
    "第一句。",
  ]);
  expect(selected.parts?.[0].location).not.toHaveProperty("translation");
  expect(selected.parts?.[1].location.translation?.sentenceIndexes).toEqual([
    0,
  ]);
  expect(events.selection).toHaveBeenLastCalledWith(selected);
});

it("supports all modes and chapter navigation without PDF page locations", async () => {
  await click("译文");
  expect(host.querySelector('[data-mode="translation"]')).toBeTruthy();
  vi.mocked(adapter.goTo).mockClear();
  await act(async () => fixture.ready!.next());
  expect(events.location).toHaveBeenLastCalledWith(
    expect.objectContaining({ type: "epub", href: "b.xhtml" }),
    expect.any(Number),
  );
  expect(adapter.goTo).toHaveBeenCalledWith({ type: "epub", href: "b.xhtml" });
  expect(await fixture.ready!.getContext()).toBe(blocks[1].text);
  expect(adapter.getContext).not.toHaveBeenCalled();
  await click("对照");
  await act(async () => new Promise((resolve) => setTimeout(resolve, 30)));
  expect(adapter.goTo).toHaveBeenLastCalledWith(
    expect.objectContaining({ type: "epub", href: "b.xhtml" }),
  );
});
it("keeps translated selection while source navigation emits selection resets", async () => {
  await click("对照");
  await act(async () => new Promise((resolve) => setTimeout(resolve, 30)));
  const sentence = host.querySelector('[data-sentence="1"]')!;
  const range = document.createRange();
  range.selectNodeContents(sentence);
  Object.assign(range, {
    getBoundingClientRect: () => new DOMRect(0, 0, 100, 20),
  });
  window.getSelection()!.addRange(range);
  await act(async () =>
    sentence.dispatchEvent(new MouseEvent("pointerup", { bubbles: true })),
  );
  const selected = fixture.ready!.getSelection()!;
  expect(selected.location.type).toBe("epub");
  expect(selected.location.translation?.sentenceIndexes).toEqual([1]);
  await act(async () => fixture.events!.selection(null));
  expect(fixture.ready!.getSelection()).toBe(selected);
  await act(async () => fixture.ready!.clearSelection());
  expect(window.getSelection()!.rangeCount).toBe(0);
  expect(events.selection).toHaveBeenLastCalledWith(null);
});
it("restores an original interaction after following the translated pane", async () => {
  await click("译文");
  await click("对照");
  await act(async () => fixture.events!.epubInteraction?.());
  await act(async () =>
    fixture.events!.selection({
      text: "Second",
      location: {
        ...blocks[0].location,
        blockId: blocks[0].id,
        start: 16,
        end: 22,
      },
    }),
  );
  expect(
    host.querySelector('[data-sentence="0"]')?.hasAttribute("data-linked"),
  ).toBe(false);
  expect(
    host.querySelector('[data-sentence="1"]')?.hasAttribute("data-linked"),
  ).toBe(false);
});
it("keeps the translation subscription alive across modes and aborts on close", async () => {
  await click("对照");
  await click("译文");
  expect(fixture.signal?.aborted).toBe(false);
  await act(async () => root.unmount());
  expect(fixture.signal?.aborted).toBe(true);
});

it("renders successive chapters together without chapter-turn buttons", async () => {
  await click("译文");
  expect(
    Array.from(host.querySelectorAll("[data-chapter]")).map((n) =>
      n.getAttribute("data-chapter"),
    ),
  ).toEqual(["a.xhtml", "b.xhtml"]);
  expect(host.textContent).not.toContain("下一章");
  expect(host.textContent).not.toContain("上一章");
});

it("retains both original chapter locations when selecting across a chapter boundary", async () => {
  await act(async () =>
    fixture.push!({
      event: "snapshot",
      data: [
        ...fixture.translations,
        { ...fixture.translations[0], blockId: "e-b" },
      ],
    }),
  );
  await click("译文");
  const start = host.querySelector(
    '[data-chapter="a.xhtml"] [data-sentence="1"]',
  )!;
  const end = host.querySelector(
    '[data-chapter="b.xhtml"] [data-sentence="0"]',
  )!;
  const range = document.createRange();
  range.setStart(start, 0);
  range.setEnd(end, end.childNodes.length);
  Object.assign(range, {
    getBoundingClientRect: () => new DOMRect(0, 0, 100, 60),
  });
  window.getSelection()!.addRange(range);
  await act(async () =>
    end.dispatchEvent(new MouseEvent("pointerup", { bubbles: true })),
  );
  expect(
    fixture
      .ready!.getSelection()
      ?.location.translation?.ranges?.map((r) => r.location?.href),
  ).toEqual(["a.xhtml", "b.xhtml"]);
});

it("follows the latest translated position after an earlier chapter navigation finishes", async () => {
  await act(async () =>
    fixture.push!({
      event: "snapshot",
      data: [
        ...fixture.translations,
        { ...fixture.translations[0], blockId: "e-b" },
      ],
    }),
  );
  await click("对照");
  await act(async () => new Promise((resolve) => setTimeout(resolve, 30)));
  vi.mocked(adapter.goTo).mockClear();
  let release!: () => void;
  vi.mocked(adapter.goTo).mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  const select = async (href: string) => {
    const node = host.querySelector(
      `[data-chapter="${href}"] [data-sentence="0"]`,
    )!;
    const range = document.createRange();
    range.selectNodeContents(node);
    Object.assign(range, {
      getBoundingClientRect: () => new DOMRect(0, 0, 100, 20),
    });
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    await act(async () =>
      node.dispatchEvent(new MouseEvent("pointerup", { bubbles: true })),
    );
  };
  await select("a.xhtml");
  await select("b.xhtml");
  expect(adapter.goTo).toHaveBeenCalledTimes(1);
  await act(async () => release());
  expect(adapter.goTo).toHaveBeenCalledTimes(2);
  expect(adapter.goTo).toHaveBeenLastCalledWith(
    expect.objectContaining({ href: "b.xhtml" }),
  );
});

it("uses independent translation typography even when old preferences request pagination", async () => {
  await renderView({
    ...defaultTheme,
    epubFlow: "paginated",
    fontSize: 1.5,
    translationFontSize: 1.1,
    translationFontFamily: "sans-serif",
    translationFontWeight: "bold",
  });
  const pane = host.querySelector<HTMLElement>(".translation-document")!;
  expect(pane.style.fontSize).toBe("1.1rem");
  expect(pane.style.fontFamily).toBe("inherit");
  expect(pane.style.fontWeight).toBe("600");
  expect(host.querySelector(".pdf-page-navigation")).toBeNull();
});
it("keeps selection navigation without highlighting the source counterpart", async () => {
  await click("对照");
  await act(async () => new Promise((resolve) => setTimeout(resolve, 30)));
  const sentence = host.querySelector('[data-sentence="1"]')!;
  const range = document.createRange();
  range.selectNodeContents(sentence);
  Object.assign(range, {
    getBoundingClientRect: () => new DOMRect(0, 0, 100, 20),
  });
  window.getSelection()!.addRange(range);
  await act(async () =>
    sentence.dispatchEvent(new MouseEvent("pointerup", { bubbles: true })),
  );
  expect(adapter.focusEPUBLocations).not.toHaveBeenCalledWith([
    expect.objectContaining({ blockId: "p1-b1", start: 16, end: 32 }),
  ]);
  expect(adapter.goTo).toHaveBeenLastCalledWith(
    expect.objectContaining({
      blockId: "p1-b1",
      start: 16,
      end: 32,
      quote: undefined,
    }),
  );
});
it.each([false, true])(
  "syncs EPUB in both directions with PDF sync set to %s",
  async (pdfSyncScrollByDefault) => {
    await act(async () => root.render(null));
    await renderView({ ...defaultTheme, pdfSyncScrollByDefault });
    useReaderStore.getState().setTheme({ reducedMotion: true });
    await click("对照");
    await act(async () => new Promise((resolve) => setTimeout(resolve, 30)));
    const pane = host.querySelector<HTMLElement>(".translation-document")!;
    Object.defineProperty(pane, "clientHeight", { value: 400 });
    pane.getBoundingClientRect = () => new DOMRect(0, 0, 400, 400);
    const nodes = Array.from(
      pane.querySelectorAll<HTMLElement>("[data-translation-block]"),
    );
    nodes[0].getBoundingClientRect = () => new DOMRect(0, -200, 400, 100);
    nodes[1].getBoundingClientRect = () => new DOMRect(0, 300, 400, 100);
    await act(async () => fixture.events!.epubReadingAnchor?.("e-b"));
    expect(pane.scrollTop).toBe(150);
    vi.mocked(adapter.goTo).mockClear();
    await act(async () => {
      pane.dispatchEvent(new Event("wheel", { bubbles: true }));
      pane.dispatchEvent(new Event("scroll"));
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(adapter.followBlock).toHaveBeenLastCalledWith({
      blockId: "e-b",
      fraction: 0,
    });
    expect(adapter.goTo).not.toHaveBeenCalled();
  },
);

it("links block hover and focuses a clicked block in both panes", async () => {
  await click("对照");
  await act(async () => new Promise((resolve) => setTimeout(resolve, 30)));
  const pane = host.querySelector<HTMLElement>(".translation-document")!;
  Object.defineProperty(pane, "clientHeight", { value: 400 });
  pane.getBoundingClientRect = () => new DOMRect(0, 0, 400, 400);
  const section = () =>
    pane.querySelector<HTMLElement>('[data-translation-block="e-b"]')!;
  section().getBoundingClientRect = () => new DOMRect(0, 600, 400, 100);
  await act(async () => fixture.events!.epubBlockHover?.("e-b"));
  expect(section().dataset.hovered).toBe("true");
  await act(async () => fixture.events!.epubBlockHover?.(null));
  expect(section().dataset.hovered).toBeUndefined();
  await act(async () =>
    section().dispatchEvent(new MouseEvent("pointermove", { bubbles: true })),
  );
  expect(adapter.hoverBlock).toHaveBeenLastCalledWith("e-b");
  vi.mocked(adapter.goTo).mockClear();
  useReaderStore.getState().setTheme({ reducedMotion: true });
  await act(async () => fixture.events!.epubBlockFocus?.("e-b"));
  expect(adapter.focusBlock).toHaveBeenCalledWith("e-b", "parallel");
  // Centered: 600 - (400 - 100) / 2.
  expect(pane.scrollTop).toBe(450);
  expect(events.location).toHaveBeenLastCalledWith(
    expect.objectContaining({ href: "b.xhtml" }),
    expect.any(Number),
  );
  await act(async () => new Promise((resolve) => setTimeout(resolve, 30)));
  expect(section().dataset.focused).toBeUndefined();
  // Programmatic centering never drives the source back.
  expect(adapter.goTo).not.toHaveBeenCalled();
  await act(async () =>
    section().dispatchEvent(
      new MouseEvent("click", { bubbles: true, detail: 0 }),
    ),
  );
  expect(adapter.focusBlock).toHaveBeenCalledTimes(2);
});

it("prioritizes double-click selection over translation block focus", async () => {
  await click("对照");
  await act(async () => new Promise((resolve) => setTimeout(resolve, 30)));
  const section = host.querySelector<HTMLElement>(
    '[data-translation-block="e-b"]',
  )!;
  vi.mocked(adapter.focusBlock!).mockClear();
  const clickBlock = (detail: number) => {
    section.dispatchEvent(
      new MouseEvent("pointerdown", { bubbles: true, button: 0 }),
    );
    section.dispatchEvent(new MouseEvent("click", { bubbles: true, detail }));
  };
  await act(async () => {
    clickBlock(1);
    clickBlock(2);
    await new Promise((resolve) => setTimeout(resolve, 200));
  });
  expect(adapter.focusBlock).not.toHaveBeenCalled();
  await act(async () => {
    clickBlock(1);
    await new Promise((resolve) => setTimeout(resolve, 200));
  });
  expect(adapter.focusBlock).toHaveBeenCalledWith("e-b", "parallel");
});

it("initializes chapter context in memory without saving progress on open", async () => {
  expect(fixture.ready!.getLocation()).toMatchObject({
    type: "epub",
    href: "a.xhtml",
  });
  expect(await fixture.ready!.getContext()).toBe(blocks[0].text);
  expect(events.location).not.toHaveBeenCalled();
});

it("uses only the reader's loaded blocks and subscribes only to their chapters", async () => {
  const { api } = await import("@neoread/api");
  expect(api.epubBlocks).not.toHaveBeenCalled();
  await act(async () => fixture.events!.epubBlocksChanged?.([blocks[1]]));
  expect(host.querySelector('[data-chapter="a.xhtml"]')).toBeNull();
  expect(api.translationStream).toHaveBeenLastCalledWith(
    "doc",
    expect.any(AbortSignal),
    expect.any(Function),
    ["b.xhtml"],
  );
});

it.each(["source", "translation"] as const)(
  "keeps centered EPUB blocks stable after %s focus and resumes from the viewport midpoint",
  async (origin) => {
    await click("对照");
    await act(async () => new Promise((resolve) => setTimeout(resolve, 30)));
    useReaderStore.getState().setTheme({ reducedMotion: true });
    const pane = host.querySelector<HTMLElement>(".translation-document")!;
    Object.defineProperty(pane, "clientHeight", { value: 400 });
    pane.getBoundingClientRect = () => new DOMRect(0, 0, 400, 400);
    const nodes = Array.from(
      pane.querySelectorAll<HTMLElement>("[data-translation-block]"),
    );
    nodes[0].getBoundingClientRect = () =>
      new DOMRect(0, -300 - pane.scrollTop, 400, 100);
    nodes[1].getBoundingClientRect = () =>
      new DOMRect(0, 600 - pane.scrollTop, 400, 100);
    await act(async () => {
      if (origin === "source") fixture.events!.epubBlockFocus?.("e-b");
      else
        nodes[1].dispatchEvent(
          new MouseEvent("click", { bubbles: true, detail: 0 }),
        );
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(pane.scrollTop).toBe(450);
    await act(async () => {
      fixture.events!.epubInteraction?.();
      fixture.events!.epubReadingAnchor?.("e-b");
    });
    // A centered source stays centered: there must be no jump toward the top edge.
    expect(pane.scrollTop).toBe(450);
    vi.mocked(adapter.followBlock!).mockClear();
    vi.mocked(adapter.goTo).mockClear();
    await act(async () => {
      pane.dispatchEvent(new Event("wheel", { bubbles: true }));
      pane.scrollTop += 20;
      pane.dispatchEvent(new Event("scroll"));
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(adapter.followBlock).toHaveBeenLastCalledWith({
      blockId: "e-b",
      fraction: 0.7,
    });
    expect(adapter.goTo).not.toHaveBeenCalled();
  },
);

it("waits for the source scroll to end, then glides to its final midpoint", async () => {
  await click("对照");
  await act(async () => new Promise((resolve) => setTimeout(resolve, 30)));
  const pane = host.querySelector<HTMLElement>(".translation-document")!;
  const source = host.querySelector(".translation-source")!.firstElementChild!;
  Object.defineProperty(pane, "clientHeight", { value: 400 });
  pane.getBoundingClientRect = () => new DOMRect(0, 0, 400, 400);
  const node = pane.querySelector<HTMLElement>(
    '[data-translation-block="p1-b1"]',
  )!;
  node.getBoundingClientRect = () =>
    new DOMRect(0, 600 - pane.scrollTop, 400, 100);
  vi.useFakeTimers();
  try {
    await act(async () => {
      fixture.events!.epubInteraction?.();
      source.dispatchEvent(new Event("scroll"));
      fixture.events!.epubReadingAnchor?.("p1-b1", 0.5);
      await vi.advanceTimersByTimeAsync(50);
      source.dispatchEvent(new Event("scroll"));
      fixture.events!.epubReadingAnchor?.("p1-b1", 0.75);
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(pane.scrollTop).toBe(0);
    await act(async () => {
      source.dispatchEvent(new Event("scrollend"));
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(pane.scrollTop).toBeGreaterThan(0);
    expect(pane.scrollTop).toBeLessThan(475);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(pane.scrollTop).toBe(475);
    await act(async () => {
      source.dispatchEvent(new Event("scroll"));
      fixture.events!.epubReadingAnchor?.("p1-b1", 0.25);
      await vi.advanceTimersByTimeAsync(100);
      pane.dispatchEvent(new Event("wheel", { bubbles: true }));
      source.dispatchEvent(new Event("scrollend"));
    });
    const stopped = pane.scrollTop;
    await act(async () => {
      fixture.events!.epubReadingAnchor?.("e-b", 0.5);
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(pane.scrollTop).toBe(stopped);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["原文", "重排"])(
  "publishes the latest center paragraph in %s instead of a stale top location",
  async (label) => {
    await click(label);
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 40));
    });
    await act(async () => {
      fixture.events!.epubInteraction?.();
      fixture.events!.epubReadingAnchor?.("e-b", 0.8);
      fixture.events!.location(
        { type: "epub", href: "b.xhtml", blockId: "old-top", start: 0 },
        0.2,
      );
    });
    expect(fixture.ready!.getLocation()).toEqual({
      ...blocks[1].location,
      blockId: "e-b",
    });
    expect(events.location).toHaveBeenLastCalledWith(
      { ...blocks[1].location, blockId: "e-b" },
      expect.any(Number),
    );
    const pane = host.querySelector<HTMLElement>(".translation-document")!;
    expect(pane.scrollTop).toBe(0);
  },
);

it("ignores hidden source anchors and interactions while translation owns progress", async () => {
  await click("译文");
  await act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 40));
  });
  const pane = host.querySelector<HTMLElement>(".translation-document")!;
  Object.defineProperty(pane, "clientHeight", { value: 400 });
  pane.getBoundingClientRect = () => new DOMRect(0, 0, 400, 400);
  const nodes = pane.querySelectorAll<HTMLElement>("[data-translation-block]");
  nodes[0].getBoundingClientRect = () => new DOMRect(0, -200, 400, 100);
  nodes[1].getBoundingClientRect = () => new DOMRect(0, 180, 400, 100);
  await act(async () => {
    pane.dispatchEvent(new Event("wheel", { bubbles: true }));
    pane.dispatchEvent(new Event("scroll"));
    await new Promise<void>((resolve) => setTimeout(resolve, 40));
  });
  const current = fixture.ready!.getLocation();
  expect(current).toMatchObject({ href: "b.xhtml", blockId: "e-b" });
  await act(async () => {
    fixture.events!.epubInteraction?.();
    fixture.events!.location(blocks[0].location, 0);
    fixture.events!.epubReadingAnchor?.("p1-b1");
    fixture.events!.selection({
      text: blocks[0].text,
      location: blocks[0].location,
    });
  });
  expect(fixture.ready!.getLocation()).toEqual(current);
});

it.each(["原文", "对照"])(
  "keeps selection ranges separate from paragraph reading progress in %s",
  async (mode) => {
    await click(mode);
    const selected = {
      text: "Second",
      location: {
        ...blocks[0].location,
        blockId: blocks[0].id,
        start: 16,
        end: 22,
        quote: "Second",
      },
    };
    await act(async () => fixture.events!.selection(selected));
    expect(events.selection).toHaveBeenLastCalledWith(selected);
    expect(fixture.ready!.getSelection()).toEqual(selected);
    expect(events.location).toHaveBeenLastCalledWith(
      { ...blocks[0].location, blockId: blocks[0].id },
      expect.any(Number),
    );
  },
);

it("loads a distant annotation's chapter before focusing its paragraph", async () => {
  vi.mocked(adapter.goTo).mockClear();
  vi.mocked(adapter.focusBlock!).mockClear();
  await act(async () =>
    fixture.ready!.focusLocation?.({
      type: "epub",
      href: "b.xhtml",
      blockId: "e-b",
      start: 0,
      end: 3,
    }),
  );
  expect(adapter.goTo).toHaveBeenCalledOnce();
  expect(adapter.focusBlock).toHaveBeenLastCalledWith("e-b", "source");
  expect(vi.mocked(adapter.goTo).mock.invocationCallOrder[0]).toBeLessThan(
    vi.mocked(adapter.focusBlock!).mock.invocationCallOrder.at(-1)!,
  );
});

it("keeps only the original for a first-language book", async () => {
  await act(async () =>
    root.render(
      <EPUBReadingView
        document={{ id: "doc", type: "epub" } as Document}
        nativeLanguage
        theme={defaultTheme}
        readingMode="source"
        onReadingModeChange={() => {}}
        annotations={[]}
        events={events}
        onReady={() => {}}
      />,
    ),
  );
  expect(host.querySelector('[role="tab"]')).toBeNull();
  expect(host.textContent).not.toContain("翻译本章");
  expect(host.textContent).not.toContain("对照");
});
