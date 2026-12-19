import { expect, it } from "vitest";
import { parseReaderOnlyFlag } from "./reader-only";

it.each([undefined, null, "", "1", "true", "on", "yes", "anything"])(
  "keeps reader-only enabled by default for %s",
  (value) => {
    expect(parseReaderOnlyFlag(value)).toBe(true);
  },
);

it.each(["0", "false", "FALSE", "off", "No", " false "])(
  "restores management entries for explicit opt-out %s",
  (value) => {
    expect(parseReaderOnlyFlag(value)).toBe(false);
  },
);
