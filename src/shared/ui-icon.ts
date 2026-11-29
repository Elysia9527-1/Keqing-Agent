export const UI_ICON_PRESETS = [
  { id: "keqing-pink", label: "绮梦", fileName: "keqing-pink.png", previewPath: "../icons/keqing-pink.png" },
  { id: "keqing-sun", label: "晴光", fileName: "keqing-sun.png", previewPath: "../icons/keqing-sun.png" },
] as const;

export type UiIcon = typeof UI_ICON_PRESETS[number]["id"];

export function normalizeUiIcon(value: unknown): UiIcon {
  return value === "keqing-pink" ? "keqing-pink" : "keqing-sun";
}
