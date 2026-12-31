export const OVPT_UI_PRIMITIVES_CONTRACT_VERSION = "1.0.0" as const;

export type OvptTone = "neutral" | "info" | "success" | "warning" | "danger";

export type OvptSize = "sm" | "md" | "lg";

/**
 * Compile-time mandatory `testId` contract for all OVPT UI primitives (`OVPT-UI-PRIMITIVES-v1`).
 * Omitting `testId` MUST fail TypeScript compilation (`tsc --noEmit`).
 * Format: stable `kebab-case` (`<scope>-<role>-<action>`), zero PII or secrets.
 */
export interface OvptRequiredTestIdProps {
  readonly testId: string;
}

export function ovptCx(...parts: ReadonlyArray<string | false | null | undefined>): string {
  const out: string[] = [];
  for (const part of parts) {
    if (part && part.trim().length > 0) {
      out.push(part.trim());
    }
  }
  return out.join(" ");
}
