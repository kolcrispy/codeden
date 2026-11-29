import type { ProviderIssue, ProviderStatus } from "@codeden/contracts";
import { brokenInstallMessage, type DetectExeOptions, lookupForDetect } from "../util/detect-exe";
import { compareVersions } from "../util/version";

/** The oldest OMP CodeDen runs: its ACP config option for thinking and session/load. */
export const OMP_MIN_VERSION = "18.12.6";
export const OMP_UPGRADE_COMMAND = "omp update";
/** OMP's own terminal login, for the setup guidance (CodeDen never starts it). */
export const OMP_LOGIN_COMMAND = "omp login";

/** OMP's installer, per platform. */
export function ompInstallCommand(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32"
    ? "irm https://omp.sh/install.ps1 | iex"
    : "curl -fsSL https://omp.sh/install | sh";
}

/** Whether an OMP version is one CodeDen supports (prerelease tags count by their number). */
export function isSupportedOmpVersion(version: string | null | undefined): boolean {
  return !!version && compareVersions(version, OMP_MIN_VERSION) >= 0;
}

/** "oh-my-pi (OMP) 18.12.5 is too old (needs 18.12.6+)": detection, setup and a refused open. */
export function ompTooOldMessage(version: string | null | undefined): string {
  return `oh-my-pi (OMP) ${version || "(unknown version)"} is too old (needs ${OMP_MIN_VERSION}+)`;
}

export interface OmpDetectOptions extends DetectExeOptions {}

/**
 * Find a working `omp` (PATH, then its installer's folders), run `omp --version` and enforce
 * CodeDen's minimum. OMP's own login is not read: it stays in `~/.omp`, and a signed-out OMP
 * reports an `auth` error when its first model call runs. Never throws.
 */
export async function detectOmp(opts: OmpDetectOptions = {}): Promise<ProviderStatus> {
  const status: ProviderStatus = {
    providerId: "omp",
    installed: false,
    version: null,
    executablePath: null,
    loggedIn: null,
    authMethod: null,
    account: null,
    loginExpiresAt: null,
    supported: false,
    issues: [],
    checkedAt: new Date().toISOString(),
  };
  const issues: ProviderIssue[] = [];
  const install = {
    kind: "install" as const,
    command: ompInstallCommand(opts.locate?.platform ?? process.platform),
  };
  const upgrade = { kind: "upgrade" as const, command: OMP_UPGRADE_COMMAND };
  const lookup = await lookupForDetect("omp", {
    ...opts,
    timeoutMs: opts.timeoutMs ?? 15_000,
    minVersion: OMP_MIN_VERSION,
  });
  const broken = lookup.broken.length > 0 ? { broken: lookup.broken } : {};
  const exe = lookup.command;
  if (!exe) {
    issues.push(
      lookup.broken.length > 0
        ? {
            code: "broken_install",
            message: brokenInstallMessage("oh-my-pi (OMP)", lookup.broken),
            fix: install,
          }
        : {
            code: "not_installed",
            message: "oh-my-pi (OMP) is not installed (no `omp` on PATH).",
            fix: install,
          },
    );
    return { ...status, ...broken, issues };
  }
  const found = {
    ...status,
    ...broken,
    installed: true,
    version: lookup.version,
    executablePath: exe.kind === "node-script" ? exe.script : exe.path,
  };
  if (!isSupportedOmpVersion(lookup.version)) {
    // Sessions refuse to open on it (`OmpAdapter.openSession`): `minVersion` makes it unavailable.
    issues.push({
      code: "version_unsupported",
      message: `${ompTooOldMessage(lookup.version)}. Update it.`,
      fix: upgrade,
      minVersion: OMP_MIN_VERSION,
    });
    return { ...found, issues };
  }
  return { ...found, supported: true, issues };
}
