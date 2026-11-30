import { homedir } from "node:os";
import path from "node:path";

/**
 * OMP's local memory store, outside the worktree. Its `learn`, `retain` and `memory_edit` tools
 * write there (the Mnemopi database, or the local backend's summary, memory and learned files),
 * so OMP sessions treat it like an agent's own notes: Auto and Full don't ask for the agent's
 * memory writes, and everything else outside the worktree still does.
 */
export function ompMemoryRoots(): string[] {
  return [path.join(homedir(), ".omp", "agent", "memories")];
}
