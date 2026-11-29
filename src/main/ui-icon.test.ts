import { describe, expect, it } from "vitest";
import { normalizeUiIcon } from "../shared/ui-icon";

describe("ui icon settings", () => {
  it.each([
    ["keqing-pink", "keqing-pink"],
    ["keqing-sun", "keqing-sun"],
    ["classic", "keqing-sun"],
    ["unknown", "keqing-sun"],
    [undefined, "keqing-sun"],
  ])("normalizes %s to %s", (input, expected) => {
    expect(normalizeUiIcon(input)).toBe(expected);
  });
});
