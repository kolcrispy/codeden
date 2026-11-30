import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agentEventToNewEvent,
  type ItemOf,
  type RawEventEnvelope,
  type Session,
} from "@codeden/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Database, openDatabase } from "../src/db/client";
import { requestInboxId } from "../src/events/reducer/items";
import { EventStore } from "../src/events/store";
import { ToolError } from "../src/mcp/define";
import { answerQuestion } from "../src/mcp/tools/pm/questions";
import { InboxService } from "../src/services/inbox-service";
import { renderNotices } from "../src/services/orchestration/digest";
import { deriveNotices, NoticeStore } from "../src/services/orchestration/notices";
import { SessionRepo } from "../src/services/sessions/repo";
import { sampleSession } from "./helpers";
import { removeTree } from "./support/remove-tree";

/**
 * Issue #13: a needs-input notice must carry the question's options, must go quiet once its
 * inbox item is closed, and `answer_question` must use the labels when the question has them
 * (free text makes the agent ask again). Answering a resolved item is a no-op, not an error.
 */
describe("needs-input notices (#13)", () => {
  let dir: string;
  let database: Database;
  let store: EventStore;
  let repo: SessionRepo;
  let inbox: InboxService;
  let notices: NoticeStore;
  let events: RawEventEnvelope[];
  const respond = vi.fn(async () => undefined);

  const session: Session = {
    ...sampleSession,
    id: "s-needs-input",
    projectId: "p1",
    scope: { projectId: "p1" },
    startedBy: { kind: "pm", id: "pm-1" },
    rootThreadId: "t1",
  };

  const approval: ItemOf<"user_question"> = {
    id: "ask-options",
    kind: "user_question",
    status: "in_progress",
    requestId: "req-options",
    deferred: true,
    questions: [
      {
        id: "q1",
        header: "Deploy",
        question: "Deploy the build to production?",
        options: [{ label: "Approve" }, { label: "Deny" }],
        multiSelect: false,
        allowFreeText: false,
      },
    ],
  };

  /** Raise a transcript question, which the projection mirrors into the inbox. */
  const ask = (item: ItemOf<"user_question"> = approval): string => {
    events = [];
    store.append([
      agentEventToNewEvent(session.id, {
        type: "item.started",
        threadId: "t1",
        turnId: "u1",
        item,
      }),
    ]);
    return requestInboxId(session.id, item.id);
  };

  const lookup = {
    session: (id: string) => (id === session.id ? session : undefined),
    finalMessage: () => null,
    question: (sessionId: string, itemId: string) =>
      sessionId === session.id && itemId === approval.id ? approval : undefined,
  };

  const answer = (inboxItemId: string, text: string) =>
    answerQuestion.handler({ inboxItemId, answer: text }, {
      services: { inbox, sessionRepo: repo, db: database.db, sessions: { respond } },
      projectId: "p1",
      sessionId: "pm-1",
      role: "pm",
      caller: "mcp",
      signal: new AbortController().signal,
    } as never);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "codeden-needs-input-"));
    database = openDatabase(join(dir, "codeden.db"));
    store = new EventStore(database.db);
    repo = new SessionRepo(database.db, store);
    inbox = new InboxService(database.db, store, () => async () => {});
    notices = new NoticeStore(database.db, store);
    respond.mockClear();
    store.append([
      { type: "session.created", sessionId: session.id, payload: { session } },
      agentEventToNewEvent(session.id, { type: "thread.started", thread: { id: "t1" } }),
      agentEventToNewEvent(session.id, { type: "turn.started", threadId: "t1", turnId: "u1" }),
    ]);
    events = [];
    store.subscribe((batch) => events.push(...batch));
  });

  afterEach(async () => {
    database.close();
    await removeTree(dir);
  });

  it("carries the question's options, and the digest shows them", () => {
    ask();
    const [draft] = deriveNotices(events, lookup).filter(
      (d) => d.notice.type === "session.needs_input",
    );
    if (draft?.notice.type !== "session.needs_input") throw new Error("no needs-input notice");
    expect(draft.notice.data).toMatchObject({ kind: "question" });
    expect(draft.notice.data.options).toEqual(["Approve", "Deny"]);
    const text = renderNotices([{ ...draft.notice, createdAt: "", deliveredAt: null }]);
    expect(text).toContain("Approve");
    expect(text).toContain("Deny");
  });

  it("stops notifying once its item is closed", () => {
    const inboxItemId = ask();
    const [draft] = deriveNotices(events, lookup).filter(
      (d) => d.notice.type === "session.needs_input",
    );
    if (!draft) throw new Error("no needs-input notice");
    notices.create(draft.notice);
    expect(notices.undelivered("pm", "p1").map((n) => n.id)).toContain(draft.notice.id);

    inbox.close(inbox.get(inboxItemId), "resolved", { answers: { q1: ["Approve"] } });
    expect(notices.undelivered("pm", "p1").map((n) => n.id)).not.toContain(draft.notice.id);
  });

  it("rejects free text on an option question, listing its labels", async () => {
    const inboxItemId = ask();
    const error = await answer(inboxItemId, "Looks fine to me").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ToolError);
    expect((error as Error).message).toContain("Approve");
    expect((error as Error).message).toContain("Deny");
    expect(respond).not.toHaveBeenCalled();
  });

  it("treats a second answer to a resolved item as a no-op success", async () => {
    const inboxItemId = ask();
    await answer(inboxItemId, "Approve");
    expect(respond).toHaveBeenCalledTimes(1);
    const resolved = inbox.close(inbox.get(inboxItemId), "resolved", {
      answers: { q1: ["Approve"] },
    });

    const again = await answer(inboxItemId, "Deny");
    expect(again).toMatch(/already/i);
    expect(respond).toHaveBeenCalledTimes(1);
    expect(inbox.get(inboxItemId)).toEqual(resolved);
  });
});
