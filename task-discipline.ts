// ─────────────────────────────────────────────────────────────────────────────
// task-discipline — keeps an OpenCode agent honest about its todo list.
//
// Uses the server plugin hooks in OpenCode 1.19.0.
//
// THREE LAYERS
//
//   ANCHOR    `experimental.chat.system.transform` re-states the outstanding
//             todos on every agent turn, so the list stays salient mid-task
//             instead of only being visible when it was written.
//
//   CONTINUE  `session.idle` + `client.session.promptAsync` resumes the SAME
//             session when the agent stops with work left, naming the items.
//
//   REPAIR    `tool.execute.before` re-adds todos that a `todowrite` call
//             silently dropped instead of completing or cancelling them.
//
//   Plus one escalation: after `maxContinuations` continuations that produce
//   no progress, tool calls are blocked until the todo list is honestly
//   updated. `todowrite` always stays allowed — that is the escape hatch.
//
// TWO THINGS THIS DELIBERATELY DOES NOT DO
//   * It does not continue an agent whose last line is a question. An agent
//     waiting for you is not an agent giving up; talking over it would be
//     worse than the drift this is here to prevent.
//   * It does not judge whether a tool call is "off-task". That needs
//     understanding the task, and a wrong guess blocks legitimate work.
//     Instead it keeps the list honest and keeps the work moving.
//
// ONE INTERACTION TO KNOW ABOUT
//   OpenCode has its own doom-loop guard: an agent that repeats the same tool
//   call raises a permission prompt asking a human to approve it. That is
//   OpenCode's guard, not this plugin's, but a continuation can give the agent
//   another turn in which to repeat itself — so expect that prompt to show up
//   if the agent is looping. In the TUI you just answer it; in a headless run
//   there is nobody to answer and the call waits.
//
// MEASURED MECHANICS (probed against the local binary, not assumed)
//   * `todowrite` REPLACES the whole list, so "did item X survive?" can only
//     be answered by diffing against the previous list.
//   * Runtime todo payloads carry NO `id` (the SDK type declares one) — items
//     are tracked by their `content` text.
//   * `permission.ask` is declared in the SDK but never dispatched in 1.19.0
//     (0 call sites in the binary), so it cannot be used to block work.
//     Blocking is done by throwing inside `tool.execute.before`, which aborts
//     the call and surfaces the error to the model.
//   * `body.messageID` IS honoured by promptAsync, so injected continuations
//     can be tagged and told apart from the human's own messages.
//   * An aborted turn reports `session.error` with MessageAbortedError, so the
//     plugin stands down instead of fighting an ESC press.
//
// CONFIG: ~/.config/opencode/task-discipline.json
//   { "enabled": true, "anchor": true, "repair": true, "continue": true,
//     "stallBlock": true, "skipWhenQuestion": true, "maxContinuations": 3,
//     "idleDelayMs": 1200, "logEnabled": true }
//
// LOG: ~/.local/share/opencode/log/task-discipline.log
// ─────────────────────────────────────────────────────────────────────────────

import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const configHome = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
const dataHome = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
const CONFIG_PATH = join(configHome, "opencode", "task-discipline.json");
const LOG_PATH = join(dataHome, "opencode", "log", "task-discipline.log");

const DEFAULTS = {
  enabled: true,
  anchor: true,
  repair: true,
  continue: true,
  stallBlock: true,
  skipWhenQuestion: true,
  maxContinuations: 3,
  idleDelayMs: 1200,
  logEnabled: true,
};

type TodoItem = { content: string; status: string; priority?: string };

type IdleCheck = { dispatching: boolean };

type SessionState = {
  todos: TodoItem[];
  stalls: number; // consecutive continuations that produced no progress
  awaiting: number | null; // open-item count when the last continuation was sent
  continuations: number;
  stalled: boolean; // hard block active
  sawAssistant: boolean; // set once the agent has replied (filters title-gen requests)
  injected: Set<string>; // message ids we injected, so we ignore our own
  humanSeen: Set<string>; // message ids the human sent, so repeat events do not re-arm
  aborted: boolean; // the human pressed ESC
  busy: boolean;
  idleCheck: IdleCheck | null;
  lastText: string; // the agent's most recent text, to spot "waiting for you"
  suppressRepairOnce: boolean; // the human spoke; let the agent re-baseline
};

const TERMINAL = new Set(["completed", "cancelled", "blocked", "deleted"]);

function loadConfig(): typeof DEFAULTS {
  const cfg = { ...DEFAULTS };
  try {
    const raw = readFileSync(CONFIG_PATH, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return cfg;
    for (const key of Object.keys(DEFAULTS) as (keyof typeof DEFAULTS)[]) {
      const value = parsed[key];
      if (key === "maxContinuations" || key === "idleDelayMs") continue;
      if (typeof value === "boolean") cfg[key] = value;
    }
    if (Number.isSafeInteger(parsed.maxContinuations) && parsed.maxContinuations > 0) {
      cfg.maxContinuations = parsed.maxContinuations;
    }
    if (Number.isSafeInteger(parsed.idleDelayMs) && parsed.idleDelayMs >= 0 && parsed.idleDelayMs <= 2_147_483_647) {
      cfg.idleDelayMs = parsed.idleDelayMs;
    }
  } catch {
    // no config file, or it is unreadable — defaults are fine
  }
  return cfg;
}

const config = loadConfig();

function log(message: string) {
  if (!config.logEnabled) return;
  try {
    mkdirSync(dirname(LOG_PATH), { recursive: true });
    appendFileSync(LOG_PATH, `${new Date().toISOString()} ${message}\n`);
  } catch {
    // logging must never break the session
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function normalize(todo: any): TodoItem {
  return {
    content: String(todo?.content ?? "").trim(),
    status: String(todo?.status ?? "pending").toLowerCase(),
    priority: todo?.priority,
  };
}

function normalizeList(list: any): TodoItem[] {
  if (!Array.isArray(list)) return [];
  return list.map(normalize).filter((t) => t.content.length > 0);
}

const isOpen = (todo: TodoItem) => !TERMINAL.has(todo.status);
const openTodos = (list: TodoItem[]) => list.filter(isOpen);

// Two todo strings describe the same task if one contains the other — the agent
// may reword or split a task ("fix the parser" -> "fix the parser and add
// tests"). Short strings are excluded so "a" does not match everything.
function related(a: string, b: string): boolean {
  const x = a.trim().toLowerCase();
  const y = b.trim().toLowerCase();
  if (!x || !y) return false;
  if (x === y) return true;
  if (x.length < 12 || y.length < 12) return false;
  return x.includes(y) || y.includes(x);
}

// Returns the list to actually write, plus the items that had to be rescued.
//
// Rules:
//   * An item that is still open and vanishes from the new list was dropped
//     silently — put it back.
//   * If the new list shares nothing with the old one, that is a deliberate
//     re-plan, not a silent drop — leave it alone.
//   * An empty new list after a non-empty open list is wholesale abandonment
//     — put everything back.
function repair(previous: TodoItem[], next: TodoItem[]) {
  const restored: string[] = [];
  const open = previous.filter(isOpen);
  if (open.length === 0) return { todos: next, restored };

  if (next.length === 0) {
    for (const item of open) restored.push(item.content);
    return { todos: open.slice(), restored };
  }

  const overlaps = next.some((n) => previous.some((p) => related(p.content, n.content)));
  if (!overlaps) return { todos: next, restored };

  const out = next.slice();
  for (const item of open) {
    if (next.some((n) => related(item.content, n.content))) continue;
    out.push({ ...item });
    restored.push(item.content);
  }
  return { todos: out, restored };
}

function renderTodos(list: TodoItem[]): string {
  return list.map((t, i) => `  ${i + 1}. [${t.status}] ${t.content}`).join("\n");
}

// True when the agent's last line is a question — the usual sign that it is
// waiting for an answer rather than giving up.
function endsWithQuestion(text: string): boolean {
  const lines = String(text ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const last = lines[lines.length - 1] ?? "";
  return last.endsWith("?");
}

function anchorText(open: TodoItem[]): string {
  const plural = open.length === 1 ? "item" : "items";
  return [
    "",
    "<task-discipline>",
    `This session has ${open.length} unfinished todo ${plural}:`,
    renderTodos(open),
    "Stay on the list: work the next unfinished item, keep the statuses honest with",
    "todowrite, and do not end your turn with items outstanding unless you are blocked.",
    "</task-discipline>",
  ].join("\n");
}

function continuationText(open: TodoItem[]): string {
  const plural = open.length === 1 ? "item" : "items";
  return [
    `Your todo list still has ${open.length} unfinished ${plural}:`,
    renderTodos(open),
    "",
    "Continue with the next unfinished item now.",
    "- Mark a task completed with todowrite the moment it is actually done.",
    "- Do not delete items to make the list look finished; complete or cancel them explicitly.",
    "- If an item is genuinely blocked, cancel it and say why, then continue with the rest.",
    "- Do not start work that is not on this list.",
  ].join("\n");
}

function reconcileText(open: TodoItem[]): string {
  const plural = open.length === 1 ? "item" : "items";
  return [
    `Your todo list has not moved for ${config.maxContinuations} attempts and still has ${open.length} unfinished ${plural}:`,
    renderTodos(open),
    "",
    "Tool calls are blocked until this list reflects reality.",
    "Call todowrite right now and either:",
    "- mark the items that are genuinely done as completed, or",
    "- cancel the items that are blocked, saying why.",
    "Then carry on with whatever is left.",
  ].join("\n");
}

async function server({ client }: any) {
  const sessions = new Map<string, SessionState>();

  const state = (sessionID: string): SessionState => {
    let s = sessions.get(sessionID);
    if (!s) {
      s = {
        todos: [],
        stalls: 0,
        awaiting: null,
        continuations: 0,
        stalled: false,
        sawAssistant: false,
        injected: new Set<string>(),
        humanSeen: new Set<string>(),
        aborted: false,
        busy: false,
        idleCheck: null,
        lastText: "",
        suppressRepairOnce: false,
      };
      sessions.set(sessionID, s);
    }
    return s;
  };

  const clearStall = (st: SessionState, why: string) => {
    if (st.stalled || st.stalls) log(`stall cleared (${why})`);
    st.stalled = false;
    st.stalls = 0;
    st.awaiting = null;
  };

  const readTodos = async (sessionID: string): Promise<TodoItem[] | null> => {
    try {
      const res = await client.session.todo({ path: { id: sessionID } });
      if (res?.error || res?.response?.ok === false || !Array.isArray(res?.data)) {
        log(`todo fetch rejected (HTTP ${res?.response?.status ?? "unknown"})`);
        return null;
      }
      return normalizeList(res.data);
    } catch (err) {
      log(`todo fetch failed: ${String(err)}`);
      return null;
    }
  };

  // Inject a prompt into the same session. The message id is ours, so the
  // resulting user message is not mistaken for the human speaking.
  const sendPrompt = async (sessionID: string, st: SessionState, text: string) => {
    const messageID = `msg_taskdisc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    st.injected.add(messageID);
    // Keep the set bounded — ids are only needed to recognise our own
    // messages for the lifetime of the session.
    if (st.injected.size > 50) {
      const oldest = st.injected.values().next().value;
      if (oldest) st.injected.delete(oldest);
    }
    try {
      const result = await client.session.promptAsync({
        path: { id: sessionID },
        body: {
          messageID,
          parts: [{ type: "text", text }],
        },
      });
      if (result?.error || result?.response?.ok !== true) {
        st.injected.delete(messageID);
        log(`prompt injection rejected (HTTP ${result?.response?.status ?? "unknown"})`);
        return false;
      }
      st.continuations += 1;
      log(`prompt #${st.continuations} injected (${st.continuations} total)`);
      return true;
    } catch (err) {
      st.injected.delete(messageID);
      log(`prompt injection failed: ${String(err)}`);
      return false;
    }
  };

  const onIdle = async (sessionID: string) => {
    const st = state(sessionID);

    // Two idle events close together must not both fire a continuation.
    if (st.idleCheck || st.aborted || st.busy) return;
    const check: IdleCheck = { dispatching: false };
    st.idleCheck = check;
    try {
      await handleIdle(sessionID, st, check);
    } finally {
      if (st.idleCheck === check) st.idleCheck = null;
    }
  };

  const handleIdle = async (sessionID: string, st: SessionState, check: IdleCheck) => {
    const canContinue = () => st.idleCheck === check && !st.aborted && !st.busy;
    const waitingForAnswer = () => config.skipWhenQuestion && endsWithQuestion(st.lastText);

    // Apply the same grace period to normal and reconciliation prompts.
    if (waitingForAnswer()) return;
    await sleep(config.idleDelayMs);
    if (!canContinue()) return;

    const todos = await readTodos(sessionID);
    if (!todos || !canContinue() || waitingForAnswer()) return;
    st.todos = todos;
    const open = openTodos(todos);
    if (open.length === 0) {
      clearStall(st, "list complete");
      return;
    }

    // Progress check against the count observed when the last continuation was
    // sent. Same count (or worse) means the continuation achieved nothing.
    if (st.awaiting !== null) {
      if (open.length >= st.awaiting) {
        st.stalls += 1;
      } else {
        log(`progress: ${st.awaiting} -> ${open.length} open todo(s)`);
        st.stalls = 0;
      }
    }
    // Consume the result of each accepted continuation once.
    st.awaiting = null;

    check.dispatching = true;
    if (st.stalls >= config.maxContinuations) {
      if (!st.stalled) {
        st.stalled = true;
        log(`STALLED: ${st.stalls} continuations without progress, ${open.length} todo(s) open`);
        if (config.stallBlock && !(await sendPrompt(sessionID, st, reconcileText(open)))) {
          if (st.idleCheck === check) st.stalled = false;
        }
      }
      return;
    }

    if ((await sendPrompt(sessionID, st, continuationText(open))) && st.idleCheck === check) {
      st.awaiting = open.length;
    }
  };

  return {
    event: async ({ event }: any) => {
      if (!config.enabled) return;
      const type = event?.type;
      const props = event?.properties ?? {};

      if (type === "todo.updated") {
        const sessionID = String(props.sessionID ?? "");
        if (!sessionID) return;
        state(sessionID).todos = normalizeList(props.todos);
        return;
      }

      if (type === "message.updated") {
        const info = props.info;
        const sessionID = String(info?.sessionID ?? "");
        if (!sessionID) return;
        const st = state(sessionID);

        if (info?.role === "assistant") {
          st.sawAssistant = true;
          return;
        }
        if (info?.role === "user") {
          const id = String(info.id ?? "");
          if (id && st.injected.has(id)) {
            // our own continuation coming back — not the human.
            // The id is kept in the set: message.updated fires more than once
            // per message, and removing it on first sight would make the
            // second sighting look like a human message.
            return;
          }
          if (id && st.humanSeen.has(id)) return; // repeat sighting of the same message
          if (id) {
            st.humanSeen.add(id);
            if (st.humanSeen.size > 50) {
              const oldest = st.humanSeen.values().next().value;
              if (oldest) st.humanSeen.delete(oldest);
            }
          }
          // The human spoke: they get the final word. Drop any stall and let
          // the next todowrite re-baseline the list without us resurrecting
          // tasks the human has redirected away from.
          clearStall(st, "human message");
          st.idleCheck = null;
          st.suppressRepairOnce = true;
          st.aborted = false;
          st.lastText = "";
        }
        return;
      }

      if (type === "message.part.updated") {
        const part = props.part;
        if (part?.type !== "text") return;
        const sessionID = String(part.sessionID ?? "");
        if (!sessionID) return;
        // The agent's most recent text. Used to tell "stopped and asked you a
        // question" apart from "stopped and gave up".
        state(sessionID).lastText = String(part.text ?? "");
        return;
      }

      if (type === "session.error") {
        const sessionID = String(props.sessionID ?? "");
        const name = props.error?.name;
        if (name === "MessageAbortedError" && sessionID) {
          const st = state(sessionID);
          st.aborted = true;
          st.idleCheck = null;
          clearStall(st, "aborted by user");
          log("session aborted by user — standing down");
        }
        return;
      }

      if (type === "session.status") {
        const sessionID = String(props.sessionID ?? "");
        if (!sessionID) return;
        const st = state(sessionID);
        st.busy = props.status?.type === "busy" || props.status?.type === "retry";
        if (st.busy && !st.idleCheck?.dispatching) st.idleCheck = null;
        return;
      }

      if (type === "session.idle") {
        const sessionID = String(props.sessionID ?? "");
        if (!sessionID) return;
        if (!config.continue) return;
        state(sessionID).busy = false;
        void onIdle(sessionID);
      }
    },

    // Keep the outstanding list in front of the model on every agent turn.
    "experimental.chat.system.transform": async (input: any, output: any) => {
      if (!config.enabled || !config.anchor) return;
      const system = output?.system;
      if (!Array.isArray(system)) return;

      const sessionID = String(input?.sessionID ?? "");
      if (!sessionID) return;
      const st = state(sessionID);

      // The title generator fires on the same hook. It runs before the agent
      // has ever replied, so requiring a prior assistant message filters it
      // out — as well as the first agent turn, which has no todos yet anyway.
      if (!st.sawAssistant) return;
      if (/title generator/i.test(system.join("\n"))) return;

      const open = openTodos(st.todos);
      if (open.length === 0) return;
      system.push(anchorText(open));
    },

    "tool.execute.before": async (input: any, output: any) => {
      if (!config.enabled) return;
      const sessionID = String(input?.sessionID ?? "");
      if (!sessionID) return;
      const st = state(sessionID);
      const tool = String(input?.tool ?? "");

      if (tool === "todowrite") {
        const next = normalizeList(output?.args?.todos);
        const previous = st.todos;

        if (config.repair && !st.suppressRepairOnce && previous.length > 0) {
          const { todos, restored } = repair(previous, next);
          if (restored.length > 0) {
            // Verified: mutating output.args is what the tool actually writes.
            output.args.todos = todos;
            log(`REPAIR: re-added ${restored.length} dropped todo(s)`);
          } else {
            log(`repair check: ${previous.length} -> ${next.length} todo(s), nothing dropped`);
          }
          st.todos = todos;
        } else {
          log(
            `repair skipped (config=${config.repair} suppressOnce=${st.suppressRepairOnce} previous=${previous.length})`,
          );
          st.todos = next;
        }
        st.suppressRepairOnce = false;

        // Honest progress clears a stall.
        if (st.stalled) {
          const before = openTodos(previous).length;
          const after = openTodos(st.todos).length;
          if (after < before) clearStall(st, `todo list shrank ${before} -> ${after}`);
        }
        return;
      }

      if (st.stalled && config.stallBlock) {
        const open = openTodos(st.todos);
        throw new Error(
          `BLOCKED by task-discipline: this session stopped making progress with ${open.length} unfinished ` +
            `todo item(s) after ${st.stalls} continuation attempt(s). Before running more tools, call todowrite ` +
            `to mark what is genuinely done, or cancel what is blocked with a reason. Unfinished: ` +
            `${open.map((t) => t.content).join(" | ")}`,
        );
      }
    },
  };
}

async function setup(_ctx: any) {
  log("setup() invoked. Task Discipline requires OpenCode's server plugin hooks.");
}

export default { id: "task-discipline", setup, server };
