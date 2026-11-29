import type { AcpAgentSpec, AcpExtensions } from "../acp/extensions";

export const OMP_PROVIDER_ID = "omp";

/**
 * Where the follow-up (questions, plan approval, steering and subagent cards) plugs its vendor
 * methods and tool facts in. This PR leaves it empty: OMP's core ACP surface needs no dialect.
 */
export const ompExtensions: AcpExtensions = {};

/**
 * How CodeDen drives `omp acp`: OMP's own login (no `authenticate`; OMP can start its browser
 * login, which CodeDen never triggers), its `default`/`plan` modes, and its `thinking` config
 * option. Plan mode stays capability-false until the follow-up.
 */
export const OMP_AGENT: AcpAgentSpec = {
  label: "oh-my-pi (OMP)",
  args: ["acp"],
  modes: { agent: "default", plan: "plan" },
  effortOption: "thought_level",
  effortDefault: "auto",
  extensions: ompExtensions,
};
