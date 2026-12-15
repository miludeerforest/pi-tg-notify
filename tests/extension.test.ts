import { test } from "node:test";
import assert from "node:assert/strict";
import { registerTelegramNotify } from "../index.ts";
import { brief, Checklist, followUp, progressBar, render, stripHtml } from "../cards.ts";
import { outbox, type Delivery, type Slot } from "../telegram.ts";

const env = { PI_TG_BOT_TOKEN: "mock", PI_TG_CHAT_ID: "mock", PI_TG_HOST_LABEL: "demo" };
function harness(t: any, extra = {}) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.UTC(2025, 0, 1) });
  const handlers: Record<string, Function> = {},
    jobs: Delivery[] = [],
    branch: any[] = [];
  const pi: any = {
    getThinkingLevel: () => "medium",
    on: (event: string, fn: Function) => {
      handlers[event] = fn;
    },
  };
  const ctx: any = {
    hasUI: true,
    model: { id: "model" },
    sessionManager: { getSessionId: () => "example1", getSessionFile: () => "mock", getBranch: () => branch },
  };
  registerTelegramNotify(pi, {
    env: { ...env, ...extra },
    sink: { put: (job) => jobs.push(job), flush: async () => {} },
  });
  const fire = (type: string, props = {}) => handlers[type]?.({ type, ...props }, ctx);
  const start = (toolName: string, args = {}) =>
    fire("tool_execution_start", { toolName, toolCallId: toolName, args });
  const end = (toolName: string, details: any, isError = false) =>
    fire("tool_execution_end", { toolCallId: toolName, toolName, result: { details }, isError });
  const settle = (text = "", stopReason = "stop", aborted = false) => {
    fire("agent_end", {
      messages: [
        {
          role: "assistant",
          stopReason,
          content: [
            { type: "thinking", thinking: "hidden" },
            { type: "text", text },
          ],
        },
      ],
    });
    fire("agent_settled", { aborted });
    t.mock.timers.tick(700);
  };
  return {
    fire,
    start,
    end,
    settle,
    jobs,
    ctx,
    branch,
    alerts: () => jobs.filter((j) => j.alert),
    tick: (ms: number) => t.mock.timers.tick(ms),
  };
}
const task = (id: number, status: import("../cards.ts").TodoStatus = "pending") => ({
  id,
  status,
  subject: `task ${id}`,
  activeForm: `doing ${id}`,
});
test("current checklist excludes old items, survives delete and clear, tracks explicit resumption", () => {
  const c = new Checklist();
  const tasks = [task(1, "completed"), task(2), task(3), task(4)];
  c.update("create", { tasks: [{}, {}] }, tasks);
  assert.deepEqual(
    c.items.map((t) => t.id),
    [3, 4],
  );
  c.update("list", {}, tasks);
  assert.equal(c.items.length, 2);
  c.update("update", { id: 2, status: "in_progress" }, [
    task(1, "completed"),
    task(2, "in_progress"),
    ...tasks.slice(2),
  ]);
  assert.equal(c.items.length, 3);
  c.update("delete", { id: 4 }, [...tasks.slice(0, 3), task(4, "deleted")]);
  assert.equal(c.items.length, 2);
  c.update("clear", {}, []);
  assert.equal(c.items.length, 0);
  c.update("create", {}, [task(1)]);
  assert.equal(c.items[0].status, "pending");
});
test("current run edits one board, 100% is not completion, settled sends once", (t) => {
  const h = harness(t);
  h.fire("agent_start");
  h.end("todo", { action: "create", tasks: [task(1, "completed"), task(2)] });
  h.end("todo", {
    action: "update",
    params: { id: 2, status: "completed" },
    tasks: [task(1, "completed"), task(2, "completed")],
  });
  h.tick(1400);
  assert.equal(h.jobs.length, 2);
  assert.equal(h.jobs[0].slot, h.jobs[1].slot);
  assert.match(h.jobs[1].text, /1\/1/);
  assert.doesNotMatch(h.jobs[1].text, /doing|task 1/);
  assert.equal(h.alerts().length, 0);
  h.settle("已验证通过。");
  h.fire("agent_settled");
  h.tick(300000);
  assert.deepEqual(
    h.alerts().map((j) => j.event),
    ["result"],
  );
  assert.match(h.alerts()[0].text, /已验证通过/);
});
test("final direct question, not an arbitrary question mark; later run resolves alert", (t) => {
  const h = harness(t);
  h.fire("agent_start");
  h.settle("已处理。是否需要我继续部署？");
  const alert = h.alerts()[0];
  assert.equal(alert.event, "question");
  h.fire("agent_start");
  assert.ok(h.jobs.some((j) => j.close && j.slot === alert.slot));
  h.settle("这是为什么？");
  assert.equal(h.alerts().at(-1)?.event, "result");
  assert.equal(followUp("```\n请确认\n```"), "");
  assert.equal(followUp("无需回复。"), "");
  assert.ok(followUp("Please confirm."));
});
test("Plan needs a real dialog, deduplicates prompts and marks cancellation accurately", (t) => {
  const h = harness(t);
  h.fire("agent_start");
  const name = "plan_mode_question";
  h.start(name, { questions: [{ question: "选哪个？", options: [{ label: "一" }, { label: "二" }] }] });
  h.tick(1500);
  assert.equal(h.alerts().length, 0);
  h.fire("ui_prompt_start", { kind: "custom" });
  h.tick(1300);
  h.fire("ui_prompt_end");
  h.end(name, { cancelled: true });
  assert.equal(h.alerts().length, 1);
  assert.match(h.alerts()[0].text, /一 \/ 二/);
  assert.match(h.jobs.at(-1)!.text, /问卷已关闭/);
  h.settle();
});
test("short-lived, noninteractive and standalone dialogs", (t) => {
  const h = harness(t);
  h.fire("ui_prompt_start", { kind: "select" });
  h.fire("ui_prompt_end");
  h.tick(3000);
  assert.equal(h.jobs.length, 0);
  h.ctx.hasUI = false;
  h.fire("ui_prompt_start", { kind: "input" });
  h.tick(1400);
  assert.equal(h.jobs.length, 0);
  h.ctx.hasUI = true;
  h.fire("ui_prompt_start", { kind: "confirm" });
  h.tick(1300);
  assert.equal(h.alerts()[0].event, "dialog");
  h.fire("ui_prompt_end");
  assert.match(h.jobs.at(-1)!.text, /已关闭/);
});
test("goal waiting stays silent; goal blocked requires actual resume, not arbitrary input", (t) => {
  const h = harness(t);
  h.fire("agent_start");
  h.end("update_goal", { goal: { status: "waiting" } });
  h.settle("请确认");
  assert.equal(h.alerts().length, 0);
  assert.match(h.jobs.at(-1)!.text, /无需回复/);
  h.fire("agent_start");
  h.end("update_goal", { goal: { status: "blocked" } });
  h.settle();
  assert.match(h.alerts()[0].text, /goal resume/);
  const n = h.jobs.length;
  h.fire("agent_start");
  assert.equal(h.jobs.length, n);
  h.branch.push({
    type: "custom",
    customType: "pi-codex-goal",
    data: { kind: "set", goal: { status: "active" } },
  });
  h.fire("agent_start");
  assert.ok(h.jobs.some((j) => j.event === "closed"));
  h.end("update_goal", { goal: { status: "complete" } });
  h.settle();
  assert.match(h.alerts().at(-1)!.text, /目标已达成/);
});
test("until done uses confirmed transitions, rejects judge failure", (t) => {
  const h = harness(t);
  h.fire("agent_start");
  h.start("until_done_complete", { summary: "invalid" });
  h.end("until_done_complete", { ok: false }, true);
  h.start("until_done_block", { question: "需要确认" });
  h.end("until_done_block", { status: "blocked", ok: true });
  h.settle();
  assert.deepEqual(
    h.alerts().map((j) => j.event),
    ["until"],
  );
  h.branch.push({ type: "custom", customType: "until-done.state", data: { patch: { status: "active" } } });
  h.fire("agent_start");
  h.start("until_done_complete", { summary: "已完成" });
  h.end("until_done_complete", { ok: true, status: "done" });
  h.settle();
  assert.match(h.alerts().at(-1)!.text, /目标已达成/);
});
test("settled grace absorbs continuations; final errors alert, abort silent", (t) => {
  const h = harness(t);
  h.fire("agent_start");
  h.fire("agent_settled");
  h.fire("agent_start");
  h.tick(900);
  assert.equal(h.alerts().length, 0);
  h.settle("", "error");
  assert.equal(h.alerts()[0].event, "error");
  h.fire("agent_start");
  h.settle("", "aborted", true);
  assert.equal(h.alerts().length, 1);
});
test("heartbeat is not a question, separate sessions and teardown", async (t) => {
  const h = harness(t);
  h.fire("agent_start");
  h.tick(300000);
  assert.match(h.jobs.at(-1)!.text, /暂无新进度/);
  assert.equal(h.alerts().length, 0);
  h.ctx.sessionManager.getSessionId = () => "example2";
  h.fire("agent_start");
  assert.notEqual(h.jobs[0].slot, h.jobs.at(-1)?.slot);
  h.fire("session_tree");
  h.ctx.sessionManager.getSessionId = () => "example1";
  await h.fire("session_shutdown");
  const n = h.jobs.length;
  h.tick(600000);
  assert.equal(h.jobs.length, n);
});
test("ignore ephemeral sessions, no content in private mode", (t) => {
  const h = harness(t, { PI_TG_PRIVATE: "1" });
  h.ctx.sessionManager.getSessionFile = () => undefined;
  h.fire("agent_start");
  assert.equal(h.jobs.length, 0);
  h.ctx.sessionManager.getSessionFile = () => "mock";
  h.fire("agent_start");
  h.end("todo", { action: "create", tasks: [task(1)] });
  h.settle("请确认敏感内容");
  assert.doesNotMatch(JSON.stringify(h.jobs), /task 1|敏感内容|hidden/);
});
test("escape, timezone, length budget, no full bar before completion and scrubbing", () => {
  const text = render({
    heading: "进度",
    host: "<&>",
    model: "demo",
    now: 0,
    start: 0,
    tasks: Array.from({ length: 30 }, (_, n) => ({ ...task(n), subject: "&".repeat(40) })),
  });
  assert.ok(text.length < 4096);
  assert.match(text, /08:00:00/);
  assert.match(stripHtml(text), /<&>/);
  assert.notEqual(progressBar(99, 100), progressBar(100, 100));
  for (const x of [
    "Bearer unsafe",
    "password=unsafe",
    "https://invalid.example/unsafe",
    "api_key: unsafe",
    "密钥：unsafe",
    "```unsafe```",
  ])
    assert.doesNotMatch(brief(x), /unsafe/);
});
function transport(replies: any[]) {
  const calls: any[] = [],
    logs: any[] = [],
    delays: number[] = [];
  const sink = outbox(env, "demo", () => {}, {
    fetch: async (url, opts) => {
      calls.push({ op: String(url).split("/").at(-1), body: JSON.parse(String(opts?.body)) });
      const r = replies.shift();
      if (r instanceof Error) throw r;
      return Response.json(r, { status: r.error_code || 200 });
    },
    sleep: async (n) => {
      delays.push(n);
    },
    record: (x) => logs.push(x),
  });
  const put = (slot: Slot, text: string, alert = false, close = false) =>
    sink.put({ event: "test", slot, text, alert, close });
  return { calls, logs, delays, sink, put };
}
const ok = { ok: true, result: { message_id: 7 } };
test("outbox serializes, coalesces, edits by id and separates loud alerts", async () => {
  const h = transport([ok, ok, ok]);
  const slot = {};
  h.put(slot, "first");
  h.put(slot, "second");
  h.put(slot, "third");
  h.put({}, "alert", true);
  await h.sink.flush();
  assert.deepEqual(
    h.calls.map((c) => c.body.text),
    ["first", "alert", "third"],
  );
  assert.equal(h.calls[0].body.disable_notification, true);
  assert.equal(h.calls[1].body.disable_notification, false);
  assert.equal(h.calls[2].op, "editMessageText");
  assert.equal(h.calls[2].body.message_id, 7);
});
test("deleted message, entity fallback, unchanged, terminal 403 and timeout", async () => {
  const h = transport([
    { error_code: 400, description: "message to edit not found" },
    ok,
    { error_code: 400, description: "cannot parse entities" },
    ok,
    { error_code: 400, description: "message is not modified" },
    { error_code: 403 },
    new Error("private"),
  ]);
  h.put({ id: 5 }, "recreate");
  h.put({}, "<b>plain</b>");
  h.put({ id: 6 }, "unchanged");
  h.put({}, "fail");
  h.put({}, "timeout");
  await h.sink.flush();
  assert.equal(h.calls[1].op, "sendMessage");
  assert.equal(h.calls[3].body.text, "plain");
  assert.deepEqual(
    h.logs.map((l) => l.status),
    ["sent", "sent", "sent", "failed", "failed"],
  );
  assert.doesNotMatch(JSON.stringify(h.logs), /private|plain|unchanged/);
});
test("rate limit, retry transient errors and do not reopen closed alert", async () => {
  const h = transport([{ error_code: 429, parameters: { retry_after: 2 } }, { error_code: 503 }, ok]);
  h.put({}, "try");
  h.put({}, "closed", false, true);
  await h.sink.flush();
  assert.equal(h.calls.length, 3);
  assert.equal(h.logs[0].attempts, 3);
  assert.ok(h.delays[0] >= 1900);
});
test("plan submission closes the alert; UI answers and original input are never forwarded", (t) => {
  const h = harness(t);
  h.fire("agent_start");
  h.fire("input", { text: "private raw prompt" });
  h.start("plan_mode_question", { questions: [{ question: "Select", options: [{ label: "option" }] }] });
  h.fire("ui_prompt_start", { kind: "custom" });
  h.tick(1250);
  h.fire("ui_prompt_end");
  h.end("plan_mode_question", { cancelled: false, answers: ["private answer"] });
  h.tick(1150);
  h.settle("完成");
  assert.ok(h.jobs.some((j) => j.event === "closed" && j.text.includes("已收到选择")));
  assert.doesNotMatch(JSON.stringify(h.jobs), /private raw prompt|private answer/);
});
test("overlapping edits: a just-closed alert is not sent late", async () => {
  const h = transport([ok]);
  const slot = {};
  h.put({}, "start");
  h.put(slot, "interact", true);
  h.put(slot, "idle", false, true);
  await h.sink.flush();
  assert.deepEqual(
    h.calls.map((c) => c.body.text),
    ["start"],
  );
});

test("final board and alert each include the actual answer, even without a status prefix", (t) => {
  const h = harness(t);
  h.fire("agent_start");
  h.settle("## 结论\n\n**自动备份仍在运行**，邮件投递尚未启用。\n- 云端保留 27 份。");
  const board = h.jobs.find((j) => j.event === "result_board")!;
  assert.equal(board.slot, h.jobs[0].slot);
  for (const j of [board, h.alerts()[0]]) {
    assert.match(j.text, /自动备份仍在运行/);
    assert.match(j.text, /云端保留 27 份/);
    assert.doesNotMatch(j.text, /单独提醒|hidden/);
  }
});
test("empty, private and sensitive responses do not leak through the board", (t) => {
  const h = harness(t);
  for (const s of [
    "",
    "```\nprivate body\n```",
    "密码：private body",
    "> private body",
    "-----BEGIN PRIVATE KEY-----\nprivate body\n-----END PRIVATE KEY-----",
  ]) {
    h.fire("agent_start");
    h.settle(s);
    assert.doesNotMatch(h.jobs.at(-1)!.text, /private body|单独提醒/i);
    assert.match(h.jobs.at(-1)!.text, /没有可展示的文字结论/);
  }
});
test("error details and pending question remain readable on original card", (t) => {
  const h = harness(t);
  h.fire("agent_start");
  h.settle("", "error");
  assert.match(h.jobs.at(-1)!.text, /请求未完成/);
  h.fire("agent_start");
  h.settle("请确认是否继续部署？");
  assert.match(h.jobs.at(-1)!.text, /继续部署/);
});
test("model shows actual thinking instead of session suffix on every card", (t) => {
  const h = harness(t);
  h.fire("agent_start");
  h.fire("thinking_level_select", { level: "high" });
  h.settle("操作完成");
  assert.match(h.jobs[0].text, /model · Medium/);
  assert.match(h.jobs.at(-1)!.text, /model · High/);
  for (const j of h.jobs) assert.doesNotMatch(j.text, /xample1/);
});
test("safe summary survives credentials, status table and heading-only replies", (t) => {
  const h = harness(t);
  for (const s of [
    "## 备份运行正常",
    "密码：fake-value\n备份运行正常。",
    "| 项目 | 状态 |\n|---|---|\n| 云端 | 备份运行正常 |\n| 密码 | fake-value |",
    "备份运行正常。\n密钥：\nfake-value",
    "备份运行正常。\n-----BEGIN PRIVATE KEY-----\nfake-value\n-----END PRIVATE KEY-----",
  ]) {
    h.fire("agent_start");
    h.settle(s);
    for (const j of h.jobs.slice(-2)) {
      assert.match(j.text, /备份运行正常/);
      assert.doesNotMatch(j.text, /fake-value|回 Pi|xample1/);
    }
  }
});
test("sensitive table columns are not displayed; empty result uses task facts", (t) => {
  const h = harness(t);
  h.fire("agent_start");
  h.end("todo", {
    action: "create",
    params: { tasks: [{}, {}] },
    tasks: [task(11, "completed"), task(12, "pending")],
  });
  h.settle("| 服务 | 密码 |\n|---|---|\n| web | fake-value |");
  const text = h.jobs.at(-1)!.text;
  assert.match(text, /task 11/);
  assert.match(text, /还剩 1 项/);
  assert.doesNotMatch(text, /fake-value|回 Pi/);
});
test("message_end fallback only for current final text, not tool commentary or stale replies", (t) => {
  const h = harness(t);
  h.fire("agent_start");
  h.fire("message_end", {
    message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "本轮结论" }] },
  });
  h.fire("agent_end", { messages: [] });
  h.fire("agent_settled");
  h.tick(700);
  assert.match(h.jobs.at(-1)!.text, /本轮结论/);
  h.fire("agent_start");
  h.fire("message_end", {
    message: { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "中间步骤" }] },
  });
  h.settle("");
  assert.doesNotMatch(h.jobs.at(-1)!.text, /中间步骤|本轮结论/);
});

function summaries(h: ReturnType<typeof harness>, input: string) {
  h.fire("agent_start");
  h.settle(input);
  const [alert, board] = h.jobs.slice(-2);
  assert.equal(alert.event, "result");
  assert.equal(board.event, "result_board");
  assert.equal(board.text, alert.text);
  assert.ok(board.text.length < 4096);
  return stripHtml(board.text).split("\n\n")[0].split("\n").slice(1).join("\n");
}
test("notification example: keep reload, skip empty lead-in, include list", (t) => {
  const h = harness(t);
  const out = summaries(
    h,
    "✅ Telegram 通知插件测试\n当前已完成 `/reload`，请观察本轮结束后的通知卡片。\n**预期显示：**\n- 模型名称：测试模型\n- 思考等级：当前实际等级\n- 正常显示运行耗时及北京时间",
  );
  assert.match(out, /已完成 \/reload/);
  assert.match(out, /正常显示运行耗时/);
  assert.doesNotMatch(out, /详情|预期显示|…/);
});
test("inline Pi command exceptions are exact and never expose arguments or code", (t) => {
  const h = harness(t);
  for (const c of ["/reload", "/advisor", "/model", "/help"]) {
    assert.equal(brief("`" + c + "`"), c);
    assert.equal(summaries(h, c), c);
  }
  for (const c of ["/reload extra", "/help/other", "echo hello", "/model:other", "/some/file"])
    assert.equal(brief("`" + c + "`"), "[详情]");
  assert.doesNotMatch(brief("`/reload private-data"), /private-data/);
  assert.equal(brief("``/reload private-data``"), "[详情]");
});
test("six lines and 500 Unicode code points including newlines and truncation", (t) => {
  const h = harness(t);
  const six = "一\n二\n三\n四\n五\n六";
  assert.equal(summaries(h, six), six);
  const out = summaries(h, six + "\n结论：上传失败。");
  assert.equal(out, "结论：上传失败。\n一\n二\n三\n四\n五…");
  const exact = "测".repeat(249) + "\n" + "🍏".repeat(250);
  assert.equal(summaries(h, exact), exact);
  assert.equal(summaries(h, exact + "字"), [...exact].slice(0, 499).join("") + "…");
  assert.equal(summaries(h, "&".repeat(520)), "&".repeat(499) + "…");
  assert.equal(summaries(h, "字".repeat(499) + "\n第二行"), "字".repeat(499) + "…");
});
test("prefer conclusion headings and failure reasons without exposing credentials or code", (t) => {
  const h = harness(t);
  const out = summaries(
    h,
    "我先检查一下。\n## 结论：本地正常\n失败原因：服务超时\n密码：\nprivate-value\n\n```\n/reload\n```\n更新时间：11:20:30",
  );
  assert.equal(out, "结论：本地正常\n失败原因：服务超时\n我先检查一下。\n更新时间：11:20:30");
});
