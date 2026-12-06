// Athena's terminal colors: teal and gold.
import type { PermissionMode } from "@athena/core";

export const theme = {
  teal: "#2BB3A8",
  tealBright: "#5CD6CB",
  gold: "#D9A62E",
  goldBright: "#F2C75C",
  dim: "#7A8A8C",
  text: "#E6EDEC",
  error: "#E5534B",
  ok: "#57C785",
} as const;

export const modeColor: Record<PermissionMode, string> = {
  ask: theme.teal,
  "auto-edit": theme.gold,
  "full-auto": theme.goldBright,
  plan: theme.tealBright,
};
