import { useSyncExternalStore, useState } from "react";
import { t } from "../i18n";

export type EPUBReadingIndicatorState = {
  chapterTitle: string;
  chapterPercent: number;
  bookPercent: number;
};

export type EPUBReadingIndicatorStore = {
  getSnapshot: () => EPUBReadingIndicatorState;
  subscribe: (listener: () => void) => () => void;
  set: (state: EPUBReadingIndicatorState) => void;
};

const empty: EPUBReadingIndicatorState = {
  chapterTitle: "",
  chapterPercent: 0,
  bookPercent: 0,
};

export const MAX_CHAPTER_TITLE_LENGTH = 10;

export function truncateChapterTitle(title: string): string {
  const characters = Array.from(title);
  return characters.length > MAX_CHAPTER_TITLE_LENGTH
    ? `${characters.slice(0, MAX_CHAPTER_TITLE_LENGTH).join("")}...`
    : title;
}

export function createEPUBReadingIndicatorStore(): EPUBReadingIndicatorStore {
  let snapshot = empty;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set: (next) => {
      if (
        next.chapterTitle === snapshot.chapterTitle &&
        next.chapterPercent === snapshot.chapterPercent &&
        next.bookPercent === snapshot.bookPercent
      )
        return;
      snapshot = next;
      for (const listener of listeners) listener();
    },
  };
}

export function EPUBReadingIndicator({
  store,
}: {
  store: EPUBReadingIndicatorStore;
}) {
  const state = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot,
  );
  const [scope, setScope] = useState<"chapter" | "book">("chapter");
  if (!state.chapterTitle) return null;
  const chapter = scope === "chapter";
  const progress = chapter
    ? t("本章 {{percent}}%", { percent: state.chapterPercent })
    : t("全书 {{percent}}%", { percent: state.bookPercent });
  const label = chapter
    ? t("本章阅读进度，点击切换为全书阅读进度")
    : t("全书阅读进度，点击切换为本章阅读进度");
  return (
    <div className="epub-reading-indicator" data-scope={scope}>
      <span
        className="epub-reading-indicator-capsule epub-reading-indicator-chapter"
        title={state.chapterTitle}
      >
        {truncateChapterTitle(state.chapterTitle)}
      </span>
      <button
        type="button"
        className="epub-reading-indicator-capsule epub-reading-indicator-progress"
        aria-label={`${progress} · ${label}`}
        title={label}
        onClick={() =>
          setScope((current) => (current === "chapter" ? "book" : "chapter"))
        }
      >
        {progress}
      </button>
    </div>
  );
}
