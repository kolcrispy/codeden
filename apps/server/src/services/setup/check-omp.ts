import {
  isSupportedOmpVersion,
  OMP_LOGIN_COMMAND,
  OMP_MIN_VERSION,
  OMP_UPGRADE_COMMAND,
  ompTooOldMessage,
} from "@codeden/providers";
import { base, type CheckEnv, type CheckResult, installFix } from "./check-base";
import { lookupTool } from "./tool-lookup";

/**
 * oh-my-pi (OMP) (§14): a working `omp` of at least the version CodeDen supports. OMP keeps its
 * own login under `~/.omp`; CodeDen does not read it, so a signed-out install still shows as
 * installed and the first session reports the `auth` error with `omp login` guidance.
 */
export async function checkOmp({ locate, platform }: CheckEnv): Promise<CheckResult> {
  const tool = await lookupTool(
    locate,
    "omp",
    base("omp"),
    {
      message: "oh-my-pi (OMP) is not installed",
      fix: installFix("omp", platform),
    },
    { minVersion: OMP_MIN_VERSION },
  );
  if (!tool.found) return tool.result;
  const installed = {
    ...base("omp"),
    ...tool.extra,
    installed: true,
    version: tool.version,
    executablePath: tool.path,
  };
  if (!isSupportedOmpVersion(tool.version)) {
    return {
      ...installed,
      state: "missing",
      message: ompTooOldMessage(tool.version),
      fix: { kind: "upgrade", command: OMP_UPGRADE_COMMAND },
    };
  }
  return {
    ...installed,
    state: "ok",
    message: `Installed; OMP uses its own login (\`${OMP_LOGIN_COMMAND}\`) when a session needs one`,
  };
}
