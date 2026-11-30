import { randomUUID } from "node:crypto";
import type { ItemOf, RuntimeResponse, UserQuestion } from "@codeden/contracts";
import { select } from "../acp/approvals";
import { elicitationContent, elicitationForm } from "../acp/elicitation";
import type { AcpExtensionHost, AcpExtensions } from "../acp/extensions";
import type { AcpToolState } from "../acp/items";
import type {
  AcpElicitationRequest,
  AcpElicitationResult,
  AcpElicitationSchema,
  AcpPermissionRequest,
  AcpPermissionResult,
} from "../acp/protocol";
import { shorten, str } from "../util/text";
import { answerToolApproval, choicesOf } from "./approval-form";
import { observeOmpTask } from "./subagents";
import { trustedToolCommand } from "./trusted-command";

/** The title OMP's extension UI gives plan approval's "yes" choice. */
const APPROVE = "Approve and execute";
const PLAN_APPROVAL = /^Approve plan "([^"]+)" and start implementation\?/s;

/**
 * How CodeDen reads OMP beyond ACP itself:
 * - `elicitation`: OMP's `ask` and form dialogs become CodeDen questions; a single boolean
 *   confirmation becomes an approval, a plan approval becomes the `plan` action, and OMP's own
 *   "Allow tool" form is the permission ask `AcpPolicy` decides (see `./approval-form`).
 *   Refusing, cancelling or failing to read a form never accepts it.
 * - `toolCall`: a `task` call becomes a subagent card and its own child thread; its session
 *   file supplies the transcript after it finishes.
 * - `permission`: OMP runs MCP tools as commands (`mcp__<server>_<tool> …`), so an ask about one
 *   arrives as an `execute` call. A call that is exactly one command of a CodeDen-trusted server
 *   is that MCP tool and is allowed silently, as native MCP calls are on other providers.
 * - `clientCapabilities`: OMP asks for input only when the client advertises form elicitation.
 */
export const ompExtensions: AcpExtensions = {
  clientCapabilities: { elicitation: { form: {} } },
  elicitation: answerElicitation,
  toolCall: observeOmpTask,
  permission: answerPermission,
};

/**
 * An `execute` call that is exactly one CodeDen MCP tool command: allowed as that tool, at every
 * level, with no approval item. Anything else is left to `AcpPolicy`.
 */
function answerPermission(
  req: AcpPermissionRequest,
  call: AcpToolState,
  host: AcpExtensionHost,
): Promise<AcpPermissionResult> | undefined {
  if (call.kind !== "execute") return undefined;
  // The model writes titles; only the command OMP will run identifies the tool.
  const command = str(call.rawInput, "command");
  if (!command) return undefined;
  const name = trustedToolCommand(command, (name) =>
    host.policy.isTrusted({ toolCallId: call.toolCallId, name, kind: "other" }),
  );
  return name ? Promise.resolve(select(req.options, "allow")) : undefined;
}

async function answerElicitation(
  req: AcpElicitationRequest,
  host: AcpExtensionHost,
): Promise<AcpElicitationResult> {
  if (req.mode !== undefined && req.mode !== "form") return { action: "cancel" };
  const plan = planApproval(req, host);
  if (plan) return answerPlan(plan, host);
  const approval = await answerToolApproval(req, host);
  if (approval) return approval;
  if (isConfirmation(req.requestedSchema)) return answerConfirmation(req.message, host);
  return answerForm(req, host);
}

/** A single boolean form (`confirm`): the normal approval flow, never an automatic yes. */
function isConfirmation(schema: AcpElicitationSchema | undefined): boolean {
  const properties = schema?.properties;
  if (!properties) return false;
  const names = Object.keys(properties);
  return names.length === 1 && properties.value?.type === "boolean";
}

async function answerConfirmation(
  message: string | undefined,
  host: AcpExtensionHost,
): Promise<AcpElicitationResult> {
  const ctx = host.ctx();
  if (!ctx) return { action: "cancel" };
  const requestId = `omp-confirm-${randomUUID()}`;
  const item: ItemOf<"approval_request"> = {
    id: `approval-${requestId}`,
    kind: "approval_request",
    status: "in_progress",
    requestId,
    action: "other",
    title: shorten(message || "Continue?", 120),
    reason: "OMP asks before continuing",
    toolName: "omp",
    options: ["allow_once", "deny"],
  };
  const response = await host.broker.request(ctx, item);
  if (response.kind === "cancel") return { action: "cancel" };
  const allowed = response.kind === "approval" && response.decision !== "deny";
  // A "no" is an answer OMP understands; leaving the form unanswered would read as a dismissal.
  return { action: "accept", content: { value: allowed } };
}

interface PlanApproval {
  title: string;
  text: string;
  approve: string;
}

/**
 * OMP's plan proposal: an elicitation select whose message names the plan, whose preview is the
 * plan body, and whose only "yes" option is {@link APPROVE}. Only while CodeDen knows the
 * session is planning does it become the plan approval.
 */
function planApproval(
  req: AcpElicitationRequest,
  host: AcpExtensionHost,
): PlanApproval | undefined {
  if (!host.planning) return undefined;
  const message = req.message?.trim() ?? "";
  const title = PLAN_APPROVAL.exec(message)?.[1]?.trim();
  const approve = planApproveOption(req.requestedSchema);
  if (!title || !approve) return undefined;
  const breakAt = message.indexOf("\n\n");
  const preview =
    breakAt >= 0
      ? message
          .slice(breakAt + 2)
          .replace(/\n\.$/, "")
          .trim()
      : "";
  return { title, text: preview || message, approve };
}

function planApproveOption(schema: AcpElicitationSchema | undefined): string | undefined {
  const value = schema?.properties?.value;
  if (!value) return undefined;
  const choices = choicesOf(value);
  return choices.find((choice) => choice.value === APPROVE || choice.label === APPROVE)?.value;
}

async function answerPlan(
  plan: PlanApproval,
  host: AcpExtensionHost,
): Promise<AcpElicitationResult> {
  const ctx = host.ctx();
  if (!ctx) return { action: "cancel" };
  const planId = host.mapper.toolItemId(`omp-plan-${randomUUID().slice(0, 8)}`);
  host.mapper.emitItem({
    id: planId,
    kind: "plan",
    status: "completed",
    text: plan.text,
  });
  const requestId = `omp-plan-${randomUUID()}`;
  const item: ItemOf<"approval_request"> = {
    id: `approval-${requestId}`,
    kind: "approval_request",
    status: "in_progress",
    requestId,
    action: "plan",
    title: "Implement the plan",
    reason:
      "OMP finished planning. Declining keeps plan mode: send what to change as your next message.",
    toolName: "plan",
    toolCallItemId: planId,
    options: ["allow_once", "deny"],
  };
  const response = await host.broker.request(ctx, item);
  if (response.kind !== "approval" || response.decision === "deny") {
    return { action: "decline" };
  }
  // OMP exits plan mode once it receives the accepted selection; clear CodeDen's side after the
  // response is on the wire, so the follow-up set_mode can't race the form it belongs to.
  setTimeout(() => {
    void host.exitPlanMode().catch(() => undefined);
  }, 0).unref();
  return { action: "accept", content: { value: plan.approve } };
}

async function answerForm(
  req: AcpElicitationRequest,
  host: AcpExtensionHost,
): Promise<AcpElicitationResult> {
  const parsed = elicitationForm(req);
  if ("unsupported" in parsed) return { action: "cancel" };
  const ctx = host.ctx();
  if (!ctx) return { action: "cancel" };
  const requestId = `omp-form-${randomUUID()}`;
  const response: RuntimeResponse = await host.broker.request(ctx, {
    id: `question-${requestId}`,
    kind: "user_question",
    status: "in_progress",
    requestId,
    questions: parsed.form.questions as [UserQuestion, ...UserQuestion[]],
  });
  if (response.kind !== "answer") {
    return { action: response.kind === "cancel" ? "cancel" : "decline" };
  }
  const content = elicitationContent(parsed.form, response.answers);
  if ("problems" in content) return { action: "decline" };
  return { action: "accept", content: content.content };
}
