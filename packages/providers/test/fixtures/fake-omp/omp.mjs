// A scripted stand-in for oh-my-pi (OMP): `omp --version`, `omp models --json` and `omp acp`
// in the shapes OMP 18.12.6 uses. No model is ever called.
//   omp.mjs --version                 prints FAKE_OMP_VERSION (default 18.12.6)
//   omp.mjs models --json             prints the model list; FAKE_OMP_MODELS_FAIL=1 fails
//   omp.mjs acp [flags]               serves ACP on stdio
// FAKE_OMP_LOG: every invocation's args, every client message and every answer to the agent's
// requests (`{ method: "answer:<method>", params }`), one JSON line each.
// FAKE_OMP_AUTH=start makes session/new fail with OMP's "No API key found" error;
// FAKE_OMP_AUTH=turn makes session/prompt fail with it.
// FAKE_OMP_SCRIPT: a JSON file of steps each session/prompt runs in order:
//   { "update": {...} }                   a session/update notification
//   { "request": "<method>", "params" }   an agent request, waiting for the client's answer
//   { "hang": true }                      wait for session/cancel (the prompt ends cancelled)
//   { "switchModel": "..." }              the agent switches its model and announces it
//   { "switchEffort": "..." }             the agent switches its thought level and announces it
//   { "error": {...} }                    end the prompt with a JSON-RPC error
//   { "stopReason": "...", "usage": {} }  how the prompt ends (default end_turn)
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const env = process.env;
const record = (entry) => {
  if (env.FAKE_OMP_LOG) appendFileSync(env.FAKE_OMP_LOG, `${JSON.stringify(entry)}\n`);
};

record({ method: "args", params: { args } });

if (args[0] === "--version") {
  console.log(env.FAKE_OMP_VERSION ?? "18.12.6");
  process.exit(0);
}

if (args[0] === "models") {
  if (env.FAKE_OMP_MODELS_FAIL === "1") {
    console.error("models unavailable");
    process.exit(1);
  }
  console.log(
    env.FAKE_OMP_MODELS_JSON ??
      JSON.stringify({
        models: [
          {
            provider: "anthropic",
            kind: "chat",
            id: "claude-sonnet-4-5",
            selector: "anthropic/claude-sonnet-4-5",
            name: "Claude Sonnet 4.5",
            contextWindow: 200000,
            reasoning: true,
            thinking: ["minimal", "low", "medium", "high"],
          },
          {
            provider: "openai",
            kind: "chat",
            id: "gpt-5.2",
            selector: "openai/gpt-5.2",
            name: "GPT-5.2",
            contextWindow: 400000,
            reasoning: true,
            thinking: ["low", "medium", "high", "xhigh"],
          },
          {
            provider: "local",
            kind: "chat",
            id: "llama-3.3-70b",
            selector: "local/llama-3.3-70b",
            name: "Llama 3.3 70B",
            contextWindow: 128000,
            reasoning: false,
            thinking: null,
          },
        ],
      }),
  );
  process.exit(0);
}

if (args[0] !== "acp") {
  console.error(`Unknown argument: ${args[0] ?? ""}`);
  process.exit(1);
}

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const configured = env.FAKE_OMP_SCRIPT
  ? JSON.parse(readFileSync(env.FAKE_OMP_SCRIPT, "utf8"))
  : [{ update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } } }];
/** A single script for every prompt, or one script per prompt (the last one repeats). */
const scripts = Array.isArray(configured[0]) ? configured : undefined;
const scriptFor = (index) => scripts?.[Math.min(index, scripts.length - 1)] ?? configured;
let promptCount = 0;
const waiting = new Map();
let nextId = 1000;
let session = "omp-1";
let cancel = () => {};
let promptRunning = false;
let currentModel = "anthropic/claude-sonnet-4-5";
let currentThinking = "medium";
let currentMode = "default";

const modelOption = () => ({
  id: "model",
  name: "Model",
  category: "model",
  type: "select",
  currentValue: currentModel,
  options: [
    { value: "anthropic/claude-sonnet-4-5", name: "Claude Sonnet 4.5" },
    { value: "openai/gpt-5.2", name: "GPT-5.2" },
    { value: "local/llama-3.3-70b", name: "Llama 3.3 70B" },
  ],
});
const thinkingOption = () => ({
  id: "thinking",
  name: "Thinking",
  category: "thought_level",
  type: "select",
  currentValue: currentThinking,
  options: [
    { value: "off", name: "Off" },
    { value: "auto", name: "Auto" },
    { value: "minimal", name: "minimal" },
    { value: "low", name: "low" },
    { value: "medium", name: "medium" },
    { value: "high", name: "high" },
    { value: "xhigh", name: "xhigh" },
    { value: "max", name: "max" },
  ],
});
const modeOption = () => ({
  id: "mode",
  name: "Mode",
  category: "mode",
  type: "select",
  currentValue: currentMode,
  options: [
    { value: "default", name: "Default" },
    { value: "plan", name: "Plan" },
  ],
});
const setup = () => ({
  modes: {
    currentModeId: currentMode,
    availableModes: [
      { id: "default", name: "Default" },
      { id: "plan", name: "Plan" },
    ],
  },
  configOptions: [modeOption(), modelOption(), thinkingOption()],
});

/** Send an agent request and wait for the answer. */
function ask(method, params) {
  const id = nextId++;
  return new Promise((resolve) => {
    waiting.set(id, (answer) => {
      record({ method: `answer:${method}`, params: answer });
      resolve(answer);
    });
    send({ id, method, params: { sessionId: session, ...params } });
  });
}

const update = (u) => send({ method: "session/update", params: { sessionId: session, update: u } });

async function prompt(msg) {
  if (env.FAKE_OMP_AUTH === "turn") {
    send({ id: msg.id, error: { code: -32000, message: 'No API key found for "anthropic"' } });
    return;
  }
  promptRunning = true;
  const script = scriptFor(promptCount++);
  let cancelled = false;
  const hang = new Promise((resolve) => {
    cancel = () => {
      cancelled = true;
      resolve();
    };
  });
  let end = { stopReason: "end_turn" };
  try {
    for (const step of script) {
      if (cancelled) break;
      if (step.update) update(step.update);
      else if (step.notify) {
        send({
          method: step.notify.method,
          params: { sessionId: session, ...(step.notify.params ?? {}) },
        });
      } else if (step.request) await ask(step.request, step.params ?? {});
      else if (step.switchModel) {
        currentModel = step.switchModel;
        update({ sessionUpdate: "config_option_update", configOptions: setup().configOptions });
      } else if (step.switchEffort) {
        currentThinking = step.switchEffort;
        update({ sessionUpdate: "config_option_update", configOptions: setup().configOptions });
      } else if (step.hang) await hang;
      else if (step.error) {
        send({ id: msg.id, error: step.error });
        return;
      } else if (step.stopReason) {
        end = {
          stopReason: step.stopReason,
          ...(step.usage ? { usage: step.usage } : {}),
        };
      }
    }
    send({ id: msg.id, result: cancelled ? { stopReason: "cancelled" } : end });
  } finally {
    promptRunning = false;
  }
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    const resolve = waiting.get(msg.id);
    waiting.delete(msg.id);
    return resolve?.(msg.result ?? { error: msg.error });
  }
  record({ method: msg.method, params: msg.params });
  switch (msg.method) {
    case "initialize":
      return send({
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: "omp", title: "omp", version: "18.12.6" },
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: true, embeddedContext: true },
            mcpCapabilities: { http: true, sse: true },
            sessionCapabilities: { list: {}, fork: {}, resume: {}, close: {} },
          },
          authMethods: [{ id: "agent", name: "Use existing local credentials" }],
          _meta: { steering: { supported: true } },
        },
      });
    case "authenticate":
      return send({ id: msg.id, error: { code: -32000, message: "authenticate is not expected" } });
    case "session/new":
      if (env.FAKE_OMP_AUTH === "start") {
        return send({ id: msg.id, error: { code: -32000, message: 'No API key found for "anthropic"' } });
      }
      return send({ id: msg.id, result: { sessionId: session, ...setup() } });
    case "session/load":
      session = msg.params.sessionId;
      update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "old question" } });
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "old answer" } });
      return send({ id: msg.id, result: setup() });
    case "session/set_config_option": {
      if (msg.params.configId === "model") {
        currentModel = msg.params.value;
        // OMP announces a model change before it answers the request that made it.
        update({ sessionUpdate: "config_option_update", configOptions: setup().configOptions });
        return send({ id: msg.id, result: { configOptions: setup().configOptions } });
      }
      if (msg.params.configId === "thinking") {
        currentThinking = msg.params.value;
        // OMP announces the new thinking level before it answers, like the model option.
        update({ sessionUpdate: "config_option_update", configOptions: setup().configOptions });
        return send({ id: msg.id, result: { configOptions: setup().configOptions } });
      }
      if (msg.params.configId === "mode") currentMode = msg.params.value;
      return send({ id: msg.id, result: { configOptions: setup().configOptions } });
    }
    case "session/set_mode":
      currentMode = msg.params.modeId;
      send({ id: msg.id, result: {} });
      return update({ sessionUpdate: "current_mode_update", currentModeId: currentMode });
    case "session/prompt":
      return void prompt(msg);
    case "session/cancel":
      return cancel();
    case "_session/steering": {
      const queue = msg.params?._meta?.steering?.queue ?? "steering";
      if (env.FAKE_OMP_STEER_FAIL === "1") {
        return send({ id: msg.id, result: { outcome: "failed", reason: "steer refused" } });
      }
      if (!promptRunning || env.FAKE_OMP_STEER_REFUSE === "1") {
        return send({ id: msg.id, result: { outcome: "promptRequired", queue } });
      }
      return send({ id: msg.id, result: { outcome: "injected", queue } });
    }
    default:
      if (msg.id !== undefined) {
        send({ id: msg.id, error: { code: -32601, message: "Method not found" } });
      }
  }
});
