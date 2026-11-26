import { describe, it, expect } from "vitest";

import { normalizeQuery } from "../src/normalize-query.ts";

describe("normalizeQuery", () => {
  it("should remove leading and trailing spaces", () => {
    const result = normalizeQuery("   hello   ");

    expect(result).toBe("hello");
  });

  it("should collapse repeated spaces", () => {
    const result = normalizeQuery("hello     world");

    expect(result).toBe("hello world");
  });

  it("should handle empty strings", () => {
    const result = normalizeQuery("   ");

    expect(result).toBe("");
  });

  it("should support Chinese text", () => {
    const result = normalizeQuery("你好    世界");

    expect(result).toBe("你好 世界");
  });
});
