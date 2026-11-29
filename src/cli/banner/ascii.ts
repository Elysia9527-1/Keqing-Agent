/**
 * ANSI Shadow rendering of "KEQUING". Six lines, monospace-only.
 * Committed verbatim so the banner is byte-for-byte deterministic across releases.
 */
export const KEQUING_LOGO = [
  "██████╗██╗   ██╗██████╗ ███████╗███╗   ██╗███████╗",
  "██╔════╝╚██╗ ██╔╝██╔══██╗██╔════╝████╗  ██║██╔════╝",
  "██║      ╚████╔╝ ██████╔╝█████╗  ██╔██╗ ██║█████╗",
  "██║       ╚██╔╝  ██╔══██╗██╔══╝  ██║╚██╗██║██╔══╝",
  "╚██████╗   ██║   ██║  ██║███████╗██║ ╚████║███████╗",
  " ╚═════╝   ╚═╝   ╚═╝  ╚═╝╚══════╝╚═╝  ╚═══╝╚══════╝",
] as const;

export const KEQUING_LOGO_TEXT = KEQUING_LOGO.join("\n");
