import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { osc, stateFor, EVENTS } from "../mods/cursor-status/status.mjs";

const SCRIPT = resolve("mods/cursor-status/status.mjs");
const ESC = "\x1b";

// Runs `status.mjs hook <event>` the way Cursor does: payload on stdin.
// The tty is a plain file in a temp folder, so nothing reaches a real terminal.
function hook(event, payload = {}, { inHerdr = true, tty, tmp } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "cursor-status-hook-"));
  const ttyPath = tty ?? join(dir, "tty");
  const env = { ...process.env, HOME: dir, TMPDIR: tmp ?? dir, HERDR_CURSOR_STATUS_TTY: ttyPath };
  delete env.HC_TERMINAL_ID;
  if (inHerdr) env.HC_TERMINAL_ID = "t1";
  const r = spawnSync(process.execPath, [SCRIPT, "hook", event], {
    input: typeof payload === "string" ? payload : JSON.stringify(payload),
    env,
    encoding: "utf8",
    timeout: 5000,
  });
  const written = existsSync(ttyPath) ? readFileSync(ttyPath, "utf8") : null;
  return { ...r, written };
}

test("the report is the exact OSC 7501 bytes with app=cursor", () => {
  assert.equal(osc("working"), `${ESC}]7501;state=working:app=cursor${ESC}\\`);
  assert.equal(osc("clear"), `${ESC}]7501;state=clear:app=cursor${ESC}\\`);
});

test("each event maps to its state", () => {
  assert.equal(stateFor("sessionStart", {}), "idle");
  assert.equal(stateFor("beforeSubmitPrompt", {}), "working");
  assert.equal(stateFor("postToolUse", {}), "working");
  assert.equal(stateFor("stop", { status: "completed" }), "idle");
  assert.equal(stateFor("stop", { status: "aborted" }), "idle");
  assert.equal(stateFor("stop", { status: "error" }), "error");
  assert.equal(stateFor("stop", {}), "idle");
  assert.equal(stateFor("sessionEnd", {}), "clear");
  assert.equal(stateFor("beforeShellExecution", {}), null, "permission hooks are never used");
  assert.equal(stateFor("nonsense", {}), null);
});

test("no permission-deciding event is installed", () => {
  for (const e of ["preToolUse", "subagentStart", "beforeShellExecution", "beforeMCPExecution", "beforeReadFile", "beforeTabFileRead"]) {
    assert.ok(!EVENTS.includes(e), e);
  }
});

const CASES = [
  ["sessionStart", {}, "idle"],
  ["beforeSubmitPrompt", { prompt: "hi" }, "working"],
  ["postToolUse", { tool_name: "Shell" }, "working"],
  ["stop", { status: "completed" }, "idle"],
  ["stop", { status: "error" }, "error"],
  ["sessionEnd", { reason: "user_close" }, "clear"],
];

for (const [event, payload, state] of CASES) {
  test(`hook ${event} (${JSON.stringify(payload)}) writes ${state} to the tty and nothing to stdout`, () => {
    const r = hook(event, payload);
    assert.equal(r.status, 0);
    assert.equal(r.stdout, "", "stdout stays empty so Cursor sees no decision");
    assert.equal(r.stderr, "");
    assert.equal(r.written, `${ESC}]7501;state=${state}:app=cursor${ESC}\\`);
  });
}

test("outside a Herdr terminal (no HC_TERMINAL_ID) the hook does nothing", () => {
  for (const [event, payload] of CASES) {
    const r = hook(event, payload, { inHerdr: false });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, "");
    assert.equal(r.written, null, event);
  }
});

test("an unknown event writes nothing and exits 0", () => {
  const r = hook("beforeShellExecution", { command: "rm -rf /" });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
  assert.equal(r.written, null);
});

test("a tty that can't be opened is tolerated silently", () => {
  const r = hook("beforeSubmitPrompt", {}, { tty: "/nonexistent-dir/tty" });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
  assert.equal(r.stderr, "");
});

test("malformed or empty stdin still reports and exits 0", () => {
  for (const input of ["", "not json", "[1,2"]) {
    const r = hook("stop", input);
    assert.equal(r.status, 0);
    assert.equal(r.stdout, "");
    assert.equal(r.written, `${ESC}]7501;state=idle:app=cursor${ESC}\\`);
  }
});

// One cursor-agent session as Cursor lays it out on disk and in hook payloads:
// <id>/<id>.jsonl is `transcript_path`, a subagent writes <id>/subagents/<agentId>.jsonl
// (created only some time after it starts) and ends it with a `turn_ended` record.
function session() {
  const root = mkdtempSync(join(tmpdir(), "cursor-status-session-"));
  const dir = join(root, "s1");
  mkdirSync(dir);
  const base = { session_id: "s1", conversation_id: "s1", transcript_path: join(dir, "s1.jsonl") };
  const run = (event, payload = {}) => hook(event, { ...base, ...payload }, { tmp: root }).written;
  return {
    launch: (agentId) => run("postToolUse", {
      tool_name: "Task",
      tool_output: JSON.stringify({ status: "success", agentId, durationMs: 191, isBackground: true }),
    }),
    stop: (status = "completed") => run("stop", { status }),
    end: () => run("sessionEnd", { reason: "user_close" }),
    write: (agentId, ...lines) => {
      mkdirSync(join(dir, "subagents"), { recursive: true });
      writeFileSync(join(dir, "subagents", `${agentId}.jsonl`), lines.map((l) => JSON.stringify(l) + "\n").join(""));
    },
  };
}
const ENDED = { type: "turn_ended", status: "success" };
const TOOL = { role: "assistant", message: { content: [{ type: "tool_use", name: "Shell" }] } };
const report = (state) => `${ESC}]7501;state=${state}:app=cursor${ESC}\\`;

test("stop right after a background subagent starts keeps the terminal working", () => {
  const s = session();
  assert.equal(s.launch("a"), report("working"));
  assert.equal(s.stop(), report("working"), "its transcript doesn't exist yet");
  s.write("a", TOOL);
  assert.equal(s.stop(), report("working"), "its transcript hasn't ended");
});

test("stop once every background subagent has ended reports idle", () => {
  const s = session();
  s.launch("a");
  s.launch("b");
  s.write("a", TOOL, ENDED);
  assert.equal(s.stop(), report("working"), "b is still running");
  s.write("b", TOOL, ENDED);
  assert.equal(s.stop(), report("idle"));
  assert.equal(s.stop(), report("idle"));
});

test("a subagent resumed after it had ended counts as running again", () => {
  const s = session();
  s.launch("a");
  s.write("a", TOOL, ENDED, TOOL);
  assert.equal(s.stop(), report("working"));
});

test("a foreground Task never keeps the terminal working", () => {
  const s = session();
  hook("postToolUse", { session_id: "s1", tool_name: "Task", tool_output: '{"status":"success","agentId":"a"}' });
  assert.equal(s.stop(), report("idle"));
});

test("a failed turn reports error even while a subagent runs", () => {
  const s = session();
  s.launch("a");
  assert.equal(s.stop("error"), report("error"));
});

test("sessionEnd forgets the session's subagents", () => {
  const s = session();
  s.launch("a");
  assert.equal(s.end(), report("clear"));
  assert.equal(s.stop(), report("idle"));
});

test("hook without an event exits 0 quietly", () => {
  const r = spawnSync(process.execPath, [SCRIPT, "hook"], { input: "", encoding: "utf8", env: { ...process.env, HC_TERMINAL_ID: "t1", HERDR_CURSOR_STATUS_TTY: "/nonexistent-dir/tty" } });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
});
