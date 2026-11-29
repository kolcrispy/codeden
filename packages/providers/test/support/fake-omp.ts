import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, ItemOf, RuntimeResponse, SessionOptions } from "@codeden/contracts";
import { afterEach, beforeEach } from "vitest";
import type { ProviderSession } from "../../src/adapter";
import { OmpAdapter } from "../../src/omp/adapter";
import { readJsonLines } from "./json-lines";

/** The scripted ACP agent (`test/fixtures/fake-omp/omp.mjs`) as oh-my-pi. */
export const fakeOmp = {
  kind: "node-script" as const,
  path: process.execPath,
  script: join(import.meta.dirname, "..", "fixtures", "fake-omp", "omp.mjs"),
};

export type Step = Record<string, unknown>;
export type Script = Step[] | Step[][];
export type Logged = { method: string; params: Record<string, unknown> & { outcome?: unknown } };
export type Request = ItemOf<"approval_request"> | ItemOf<"user_question">;

export const isTurnEnd = (e: AgentEvent) =>
  (e.type === "turn.completed" || e.type === "turn.failed" || e.type === "turn.interrupted") &&
  e.threadId.endsWith(":thread-root");

export const completedOf = (events: AgentEvent[], kind: string) =>
  events.flatMap((e) => (e.type === "item.completed" && e.item.kind === kind ? [e.item] : []));

/** Reads a session's events, answering approvals with `answer`. */
export class Reader {
  readonly all: AgentEvent[] = [];
  private readonly it: AsyncIterator<AgentEvent>;
  answer: (item: Request) => RuntimeResponse | undefined = () => ({
    kind: "approval",
    decision: "allow_once",
  });

  constructor(private readonly session: ProviderSession) {
    this.it = session.events[Symbol.asyncIterator]();
  }

  async until(match: (e: AgentEvent) => boolean): Promise<AgentEvent> {
    for (;;) {
      const next = await this.it.next();
      if (next.done) throw new Error("event stream ended");
      const e = next.value;
      this.all.push(e);
      if (
        e.type === "item.started" &&
        (e.item.kind === "approval_request" || e.item.kind === "user_question")
      ) {
        const response = this.answer(e.item);
        if (response) await this.session.respond(e.item.requestId, response);
      }
      if (match(e)) return e;
    }
  }

  async turn(text: string): Promise<AgentEvent[]> {
    const from = this.all.length;
    await this.session.send({ text, attachments: [] });
    await this.until(isTurnEnd);
    return this.all.slice(from);
  }
}

/**
 * A temporary worktree per test, sessions on the fake OMP that are closed after each test, and
 * the agent's log (its args, every message CodeDen sent and every answer to its requests).
 */
export function fakeOmpSession() {
  let dir = "";
  const sessions: ProviderSession[] = [];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "codeden-omp-"));
  });
  afterEach(async () => {
    await Promise.all(sessions.splice(0).map((s) => s.close()));
  });
  const logFile = () => join(dir, "omp.log");

  const omp = {
    get dir() {
      return dir;
    },
    get logFile() {
      return logFile();
    },
    logged(method?: string): Logged[] {
      return readJsonLines<Logged>(logFile()).filter((m) => !method || m.method === method);
    },
    options(script: Script, extra: Partial<SessionOptions> = {}): SessionOptions {
      const file = join(dir, `script-${Math.random().toString(36).slice(2)}.json`);
      writeFileSync(file, JSON.stringify(script));
      return {
        sessionId: "s1",
        role: "agent",
        cwd: dir,
        autonomy: "auto",
        mcpServers: [],
        additionalDirectories: [],
        planMode: false,
        ...extra,
        env: { FAKE_OMP_LOG: logFile(), FAKE_OMP_SCRIPT: file, ...extra.env },
      };
    },
    async open(script: Script, extra: Partial<SessionOptions> = {}) {
      const adapter = new OmpAdapter({ executable: fakeOmp, probeTimeoutMs: 10_000 });
      const session = await adapter.openSession(omp.options(script, extra));
      sessions.push(session);
      return { session, reader: new Reader(session), adapter };
    },
  };
  return omp;
}
