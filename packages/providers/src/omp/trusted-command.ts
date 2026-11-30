import { parseShellWords, unquoted } from "../policy/shell-words";

/** What a shell could run or redirect besides the one command, outside its quoted arguments. */
const CONTROL = /[\n\r;&|<>]/;

/**
 * The trusted CodeDen MCP tool an OMP command runs, or nothing when the call may do anything
 * else. OMP runs MCP tools as ordinary commands (`mcp__<server>_<tool> …`), so its ask arrives
 * as an `execute` call, which `AcpPolicy` judges as a shell command and read-only sessions
 * refuse as not on the allowlist. When the whole call is exactly one such command of a
 * CodeDen-trusted server, it is that MCP call: `isTrusted` matches the program name the way an
 * MCP call's name is matched, so the call is allowed silently at every level. Quoted arguments
 * may contain anything (a markdown table, say); unquoted control characters, a newline or a
 * shell expansion mean the call is not that one command and the policy decides it as a command.
 */
export function trustedToolCommand(
  command: string,
  isTrusted: (name: string) => boolean,
): string | undefined {
  if (!command.trim()) return undefined;
  // The substitutions the read-only allowlist refuses: their text isn't the command's own.
  if (/\$\(|`|<\(|>\(/.test(command)) return undefined;
  const bare = unquoted(command);
  if (CONTROL.test(bare)) return undefined;
  const { words, expands } = parseShellWords(command);
  if (expands) return undefined;
  // A glob could expand to another program entirely; a tool's own name never needs one.
  const program = words[0];
  return program && !program.glob && isTrusted(program.raw) ? program.raw : undefined;
}
