import type { AcpAgentSpec } from "../acp/extensions";
import { ompExtensions } from "./extensions";

export { ompExtensions };
export const OMP_PROVIDER_ID = "omp";

/**
 * How CodeDen drives `omp acp`: OMP's own login (no `authenticate`; OMP can start its browser
 * login, which CodeDen never triggers), its `default`/`plan` modes, its `thinking` config
 * option, and the dialect extensions (elicitation questions, plan approval, steering and
 * subagent cards).
 */
export const OMP_AGENT: AcpAgentSpec = {
  label: "oh-my-pi (OMP)",
  args: ["acp"],
  modes: { agent: "default", plan: "plan" },
  modeSet: "set_mode",
  effortOption: "thought_level",
  effortDefault: "auto",
  steering: { method: "_session/steering" },
  compact: {
    command: "/compact",
    startNotification: "_omp/compaction/start",
    endNotification: "_omp/compaction/end",
  },
  extensions: ompExtensions,
};
