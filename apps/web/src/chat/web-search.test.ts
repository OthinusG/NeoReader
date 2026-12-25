import { expect, it } from "vitest";
import type { WebSearchConfig } from "@neoread/core";
import { webSearchEnabled } from "./web-search";

it.each(["api", "codex", "claude", "kimi"])(
  "enables public search for %s unless explicitly turned off after upgrade",
  (provider) => {
    const config: WebSearchConfig = {
      provider: "deepseek",
      url: "https://search.example/v1",
      hasKey: true,
    };
    expect(webSearchEnabled(provider)).toBe(true);
    expect(webSearchEnabled(provider, config)).toBe(true);
    expect(webSearchEnabled(provider, { ...config, provider: "" })).toBe(true);
    for (const fallback of ["auto", "deepseek", "keenable"] as const) {
      expect(
        webSearchEnabled(provider, {
          provider: fallback,
          url: "",
          hasKey: false,
        }),
      ).toBe(true);
    }
    expect(webSearchEnabled(provider, { ...config, provider: "off" })).toBe(
      false,
    );
  },
);

it("does not enable web tools without a chat provider", () => {
  expect(webSearchEnabled("")).toBe(false);
});

it("keeps web tools off for Qoder", () => {
  const config: WebSearchConfig = {
    provider: "keenable",
    url: "https://api.keenable.ai",
    hasKey: false,
  };
  expect(webSearchEnabled("qoder")).toBe(false);
  expect(webSearchEnabled("qoder", config)).toBe(false);
  expect(webSearchEnabled("qoder", { ...config, provider: "off" })).toBe(false);
});
