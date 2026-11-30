import { z } from "zod";
import { wakesPm } from "../../../services/orchestration/notices";
import { defineTool, ToolError } from "../../define";
import { agentSessionOf } from "../shared/helpers";
import { questionItem } from "../shared/session-items";

/**
 * `answer_question` (§8.2 step 5): the PM answers a question one of its project's agent
 * sessions asked, so the agent carries on without waiting for the user. Only the agent's own
 * questions from work the PM, the orchestrator or an automation started. Approvals, MCP
 * servers' forms (their answers go to an external tool as data, §11.2) and the questions of
 * sessions the user started stay with the user.
 */
export const answerQuestion = defineTool({
  name: "answer_question",
  description:
    "Answer a question one of this project's agent sessions asked (an open inbox item of kind 'question', named in a 'needs input' update), when its brief, your notes, the vision or a sensible default settles it. When the question offers options, answer with one of their labels: free text makes the agent ask again. The agent gets the answer at once (or as its next message) and the inbox item closes as answered by you. An item that is already resolved is a no-op. Approvals, MCP servers' forms, and questions from sessions the user started, stay with the user.",
  roles: ["pm"],
  scope: "project",
  alwaysLoad: true,
  input: z.object({
    inboxItemId: z.string().min(1),
    answer: z
      .string()
      .min(1)
      .max(10_000)
      .describe(
        "An option's label when the question offers options, else free text; add a short reason",
      ),
  }),
  handler: async ({ inboxItemId, answer }, { services, projectId }) => {
    const item = services.inbox.find(inboxItemId);
    if (!item) throw new ToolError(`No inbox item ${inboxItemId}`);
    // Already closed (the user answered, or the session withdrew it): nothing left to do.
    if (item.status !== "open") {
      return `That question is already ${item.status}; nothing to answer.`;
    }
    if (item.kind !== "question") {
      throw new ToolError(
        item.kind === "approval"
          ? "Approvals stay with the user; you can only answer questions."
          : `Only questions can be answered here (this item is a ${item.kind}).`,
      );
    }
    if (!item.sessionId || !item.requestId) {
      throw new ToolError("This question belongs to no agent session");
    }
    const session = agentSessionOf(services, item.sessionId, projectId);
    if (!wakesPm(session)) {
      throw new ToolError("The user started that session and answers its questions themselves.");
    }
    const asked = questionItem(services.db, session.id, item.requestId);
    if (asked?.mcpServer) {
      throw new ToolError(
        `This is a form from the ${asked.mcpServer} MCP server: its answers go to that server as data, so like an approval it stays with the user. Leave it open; the agent waits for the user.`,
      );
    }
    // A question with options only takes one of them: free text makes the agent ask again.
    const labels = [
      ...new Set(asked?.questions.flatMap((q) => q.options.map((o) => o.label)) ?? []),
    ];
    const chosen = new Map<string, string>();
    const wanted = answer.trim().toLowerCase();
    for (const q of asked?.questions ?? []) {
      if (q.options.length === 0) continue;
      const pick = q.options.find((o) => o.label.trim().toLowerCase() === wanted);
      if (!pick) throw new ToolError(`Answer with one of its options: ${labels.join(", ")}.`);
      chosen.set(q.id, pick.label);
    }
    // Every question of the item gets the answer (an `ask_user` question has one, `q1`).
    const ids = asked?.questions.map((q) => q.id) ?? ["q1"];
    const answers = Object.fromEntries(ids.map((id) => [id, [chosen.get(id) ?? answer]]));
    await services.sessions.respond(
      session.id,
      { requestId: item.requestId, response: { kind: "answer", answers } },
      "pm",
    );
    return `Answered. ${session.title ?? session.purpose} (session ${session.id}) has your answer.`;
  },
});
