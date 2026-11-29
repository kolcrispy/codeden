import { mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { SessionOptions } from "@codeden/contracts";
import { OMP_AGENT } from "./spec";

/**
 * CodeDen's approval pin: OMP's per-tool `allow` rules outrank `--approval-mode always-ask`, so
 * the ACP-gated tools are pinned to `prompt`. CodeDen's broker/policy then decides every edit,
 * delete, move and command. Ordinary edits prompt through OMP's extension UI instead of the
 * ACP gate; `extensions.ts` reads that "Allow tool" form as the same ask. Normal sessions keep
 * their context files, skills and MCP servers.
 */
export const OMP_APPROVAL_OVERLAY = `# CodeDen: OMP's own allow rules must not bypass CodeDen's approvals.
tools:
  approval:
    bash: prompt
    edit: prompt
    delete: prompt
    move: prompt
bash:
  patterns: []
`;

/** Read-only and unattended sessions ignore project-supplied MCP servers. */
export const OMP_RESTRICTED_OVERLAY = `# CodeDen: project-supplied MCP configuration is off for this session.
mcp:
  enableProjectConfig: false
`;

/** True when a session gets OMP's project-extension/MCP gate as well as the approval pin. */
export function isRestrictedOmpSession(
  opts: Pick<SessionOptions, "readOnly" | "autonomy" | "unattended">,
): boolean {
  return opts.readOnly === true || opts.autonomy === "read_only" || opts.unattended === true;
}

let privateDir: string | undefined;

/** A process-private folder for overlays when CodeDen's data folder isn't available. */
function privateTempDir(): string {
  privateDir ??= mkdtempSync(path.join(tmpdir(), "codeden-omp-"));
  return privateDir;
}

/** Write a file unless it already holds `text`; replace it whole so a session never reads half. */
function writeIfChanged(file: string, text: string): string {
  const current = (() => {
    try {
      return readFileSync(file, "utf8");
    } catch {
      return undefined;
    }
  })();
  if (current === text) return file;
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, text, "utf8");
  renameSync(temp, file);
  return file;
}

/** Write the overlays this session needs and return their absolute paths. */
export function writeOmpOverlays(
  codedenHome: string | undefined,
  restricted: boolean,
): { approval: string; restricted?: string } {
  const dir = codedenHome ? path.join(codedenHome, "omp") : privateTempDir();
  return {
    approval: writeIfChanged(path.join(dir, "approval-pin.yml"), OMP_APPROVAL_OVERLAY),
    ...(restricted
      ? { restricted: writeIfChanged(path.join(dir, "restricted.yml"), OMP_RESTRICTED_OVERLAY) }
      : {}),
  };
}

/** Arguments that start `omp acp` under CodeDen's approval gate for this session. */
export function ompSessionArgs(
  opts: Pick<SessionOptions, "codedenHome" | "readOnly" | "autonomy" | "unattended">,
): string[] {
  const restricted = isRestrictedOmpSession(opts);
  const overlays = writeOmpOverlays(opts.codedenHome, restricted);
  return [
    ...OMP_AGENT.args,
    "--approval-mode",
    "always-ask",
    "--config",
    overlays.approval,
    ...(restricted && overlays.restricted
      ? ["--no-extensions", "--config", overlays.restricted]
      : []),
  ];
}
