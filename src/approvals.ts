import type { ApprovalMode } from "@windline/sdk";

export type ApprovalTarget = {
  source: "native" | "windline";
  provider: string;
  tool?: string;
};

export function isApprovalMode(value: unknown): value is ApprovalMode {
  return value === "manual" || value === "auto" || value === "bypass" || value === "restricted";
}

// Use the initiating identity, not the effective user, which can be the session
// owner even for a shared writer. Never elevate old queued work or external input.
export function runApprovalMode(mode: ApprovalMode = "manual", ownerInitiated: boolean): ApprovalMode {
  return ownerInitiated || mode === "restricted" ? mode : "manual";
}

// A send may be uploading attachments while the owner changes the mode.
// Do not upgrade work submitted under a different policy, including legacy rows.
export function queuedApprovalMode(current: ApprovalMode = "manual", queued?: ApprovalMode): ApprovalMode {
  if (current === "restricted" || queued === "restricted") return "restricted";
  return current === queued ? current : "manual";
}

// Only the two internal dispatch paths supply a target. Public interaction
// metadata, display text and hook edits cannot opt a request into automation.
export function approvalDecision(
  mode: ApprovalMode,
  target: ApprovalTarget | undefined,
  rules: unknown,
): "ask" | "allow" | "deny" {
  if (mode === "restricted") return "deny";
  if (!target) return "ask";
  if (mode === "bypass") return "allow";
  if (mode === "auto" && target.tool && Array.isArray(rules) && rules.some(rule =>
    rule?.source === target.source && rule.provider === target.provider && rule.tool === target.tool
  )) return "allow";
  return "ask";
}
