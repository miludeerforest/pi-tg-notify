import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { hostname } from "node:os";
import { brief, Checklist, duration, followUp, render, safePiCommand } from "./cards.ts";
import { loadEnv, outbox, type Sink, type Slot } from "./telegram.ts";

const heartBeat = 300000;
const tick = (fn: () => void, ms: number) => setTimeout(fn, ms).unref();
type Timer = ReturnType<typeof setTimeout>;
type WaitKind = "plan" | "dialog" | "goal" | "until" | "question" | "background";
type Wait = { kind: WaitKind; slot: Slot; heading: string; note: string; since: number };
type Options = { env?: Record<string, string>; sink?: Sink };
function newRun() {
  return {
    start: Date.now(),
    running: true,
    board: {} as Slot,
    tasks: new Checklist(),
    calls: new Map<string, any>(),
    lastActivity: Date.now(),
    effort: "",
    summary: "",
    step: "",
    answer: "",
    stop: "",
    goal: "",
    failure: "",
    model: "",
    wait: undefined as Wait | undefined,
    prompt: undefined as Timer | undefined,
    progress: undefined as Timer | undefined,
    settle: undefined as Timer | undefined,
    heartbeat: undefined as Timer | undefined,
    planId: "",
    standalone: false,
  };
}
type Run = ReturnType<typeof newRun>;
function cancelTimers(r: Run) {
  clearTimeout(r.settle);
  r.settle = undefined;
  clearTimeout(r.progress);
  clearTimeout(r.prompt);
  clearTimeout(r.heartbeat);
  r.progress = r.prompt = r.heartbeat = undefined;
}

function errorHint(msg: unknown) {
  const text = typeof msg === "string" ? msg : "";
  if (/429|rate limit|too many requests/i.test(text)) return "服务限流";
  if (/401|403|unauthorized/i.test(text)) return "身份验证或授权失败";
  if (/timeout|timed out|ETIMEDOUT/i.test(text)) return "请求超时";
  if (/network|fetch failed|ECONN/i.test(text)) return "网络异常";
  return "请求未完成";
}
function levelLabel(level: string) {
  return level ? level[0].toUpperCase() + level.slice(1) : "";
}
// Preserve order within each group; question detection uses the original order.
function isOutcome(line: string) {
  return /^(?:[✅❌⚠️🎉🔴🟢\s]*)(?:(?:结论|结果|检查结果|执行结果|原因|失败原因|错误原因|总结|result|conclusion|root cause)\s*[:：]|已(?:完成|成功|修复|通过|恢复|验证|部署)|未(?:完成|通过|启用)|失败|成功|验证通过|测试通过|failed\b|completed\b)/i.test(
    line,
  );
}
function resultSummary(lines: string[]) {
  const ranked = [...lines.filter(isOutcome), ...lines.filter((line) => !isOutcome(line))];
  const chars = [...ranked.slice(0, 6).join("\n")];
  if (ranked.length <= 6 && chars.length <= 500) return chars.join("");
  return chars.slice(0, 499).join("").trimEnd().replace(/…+$/, "") + "…";
}
// Filter sensitive material before either question detection or summarization.
// A credential heading can cover multiple rows; fail closed until a blank line.
function safeProse(text: string) {
  const rows = text.split(/\r?\n/),
    lines: string[] = [],
    headings: string[] = [];
  const sensitive =
    /(?:密码|口令|私钥|密钥|验证码|令牌|pass(?:word|wd)|secret|token|api[_ -]?key|authorization|cookie|credential|bearer\s|private key)/i;
  let pem = false,
    fence = "",
    block = false,
    tableSecret = false;
  for (let i = 0; i < rows.length; i++) {
    const raw = rows[i],
      line = raw.trim();
    if (/-----BEGIN .*KEY/.test(line)) pem = true;
    if (pem) {
      if (/-----END .*KEY/.test(line)) pem = false;
      continue;
    }
    const marker = line.match(/^(`{3,}|~{3,})/)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence)) fence = "";
      continue;
    }
    if (fence) continue;
    if (!line) {
      block = false;
      tableSecret = false;
      continue;
    }
    const table = line.includes("|");
    if (!table) tableSecret = false;
    if (
      block ||
      (line.startsWith("/") && !safePiCommand(line)) ||
      /^(?:>|---|\$ |[{}\[]|<)/.test(line) ||
      /^(?: {4}|\t)/.test(raw)
    )
      continue;
    if (table && /^\s*\|?\s*:?-{2,}:?\s*\|/.test(rows[i + 1] ?? "")) {
      tableSecret = sensitive.test(line);
      continue;
    }
    if (tableSecret || /^\|?[\s:|-]+$/.test(line)) continue;
    if (sensitive.test(line)) {
      if (
        !table &&
        (/(?:[:：=]|密码|口令|私钥|密钥|令牌|token|secret|password|key)\s*$/i.test(
          line.replace(/[*`]/g, ""),
        ) ||
          line.startsWith("#"))
      )
        block = true;
      continue;
    }
    const heading = /^#{1,6}\s/.test(line);
    const clean = line
      .replace(/^#{1,6}\s+|^[-*+]\s+/, "")
      .replace(/\*\*/g, "")
      .replace(/^\||\|$/g, "")
      .replace(/\s*\|\s*/g, " · ");
    const value = brief(clean, 501);
    if (
      !value ||
      /\[.*已隐藏\]/.test(value) ||
      /^(?:结论|总结|结果|检查结果|执行结果|摘要|预期显示|显示效果|预期效果|具体如下|如下|详情|主要变化|改动如下|测试结果|验证结果|下一步|注意事项|原因|失败原因|说明)\s*[:：]?$/.test(
        value,
      ) ||
      /^(?:\[详情\]\s*)+$/.test(value)
    )
      continue;
    (heading && !isOutcome(value) ? headings : lines).push(value);
  }
  return lines.length ? lines : headings;
}
function checklistSummary(r: Run) {
  const items = r.tasks.items,
    done = items.filter((t) => t.status === "completed");
  if (!items.length) return "本轮没有可展示的文字结论（回复为空、仅含代码或已脱敏）";
  return `本轮清单已完成 ${done.length} 项，还剩 ${items.length - done.length} 项`;
}
// A new user message alone cannot unblock a /goal. Only acknowledge an
// actual persisted goal transition (or an explicit successful tool result).
function stillBlocked(ctx: ExtensionContext, kind: WaitKind) {
  const branch = ctx.sessionManager.getBranch();
  for (let i = branch.length - 1; i >= 0; i--) {
    const e = branch[i];
    if (e.type !== "custom") continue;
    const data = e.data as any;
    if (kind === "goal" && e.customType === "pi-codex-goal") {
      if (data?.kind === "clear") return false;
      if (data?.kind === "set") return data.goal?.status === "blocked";
    }
    if (kind === "until" && e.customType === "until-done.state" && data?.patch?.status)
      return data.patch.status === "blocked";
  }
  return true;
}

export function registerTelegramNotify(pi: ExtensionAPI, options: Options = {}) {
  if (process.env.PI_SUBAGENT_CHILD === "1") return;
  const env = options.env ?? loadEnv();
  if (!env.PI_TG_CHAT_ID || !env.PI_TG_BOT_TOKEN || env.PI_TG_DISABLED === "1") return;
  const host = brief(env.PI_TG_SHORT_LABEL || env.PI_TG_HOST_LABEL || hostname(), 22);
  const hide = env.PI_TG_PRIVATE === "1";
  let context: ExtensionContext | undefined;
  const sink =
    options.sink ??
    outbox(env, host, () => {
      try {
        if (context?.hasUI) context.ui.notify("Telegram 通知发送失败，请检查本地投递日志。", "warning");
      } catch {
        /* stale UI */
      }
    });
  const runs = new Map<string, Run>();
  function id(ctx: ExtensionContext) {
    if (!ctx.sessionManager.getSessionFile?.() && env.PI_TG_EPHEMERAL !== "1") return "";
    return ctx.sessionManager.getSessionId();
  }
  function card(r: Run, heading: string, note = "", compact = false) {
    return render({
      host,
      effort: r.effort,
      model: r.model,
      start: r.start,
      now: Date.now(),
      tasks: r.tasks.items,
      heading,
      note,
      compact,
      hide,
    });
  }
  function board(r: Run, heading: string, note = "", event = "progress", compact = false) {
    sink.put({ slot: r.board, text: card(r, heading, note, compact), event });
  }
  function progress(r: Run, heartbeat = false) {
    clearTimeout(r.progress);
    r.progress = undefined;
    if (!r.running || r.wait) return;
    const gap = Date.now() - r.lastActivity;
    const idle = heartbeat && gap >= heartBeat;
    const checking = r.tasks.items.length > 0 && r.tasks.items.every((t) => t.status === "completed");
    board(
      r,
      idle ? "🕐 暂无新进度" : "🔵 正在执行",
      idle
        ? `最近 ${duration(gap)} 无新步骤，未检测到等待回复`
        : checking
          ? "清单已完成，等待本轮结果"
          : r.step,
      heartbeat ? "heartbeat" : "progress",
    );
  }
  function schedule(r: Run) {
    if (!r.wait && !r.progress && r.running) r.progress = tick(() => progress(r), 1100);
  }
  function heartbeat(r: Run) {
    clearTimeout(r.heartbeat);
    r.heartbeat = tick(() => {
      if (!r.running) return;
      progress(r, true);
      heartbeat(r);
    }, heartBeat);
  }
  function closeWait(r: Run, note: string) {
    const w = r.wait;
    if (!w) return;
    r.wait = undefined;
    if (w.kind !== "background")
      sink.put({
        slot: w.slot,
        event: "closed",
        close: true,
        text: card(r, "⚪ " + note, `等待 ${duration(Date.now() - w.since)}`, true),
      });
    r.lastActivity = Date.now();
  }
  function wait(r: Run, kind: WaitKind, heading: string, note: string) {
    if (r.wait?.kind === kind && r.wait.note === note) return;
    closeWait(r, "状态已更新");
    clearTimeout(r.progress);
    r.progress = undefined;
    const w = (r.wait = { kind, slot: {}, heading, note, since: Date.now() });
    if (kind !== "background")
      sink.put({ slot: w.slot, event: kind, alert: true, text: card(r, heading, note, true) });
    if (!r.standalone) board(r, heading, note, kind + "_board", true);
  }
  function begin(ctx: ExtensionContext, standalone = false) {
    const key = id(ctx);
    if (!key) return;
    context = ctx;
    let r = runs.get(key);
    if (r?.running) return r;
    if (standalone && r?.wait) return;
    if (r?.wait) {
      if ((r.wait.kind === "goal" || r.wait.kind === "until") && stillBlocked(ctx, r.wait.kind)) return;
      closeWait(r, r.wait.kind === "question" ? "会话已继续" : "已恢复执行");
      r.running = true;
      r.stop = r.answer = r.failure = r.step = r.goal = "";
      r.lastActivity = Date.now();
    } else {
      r = newRun();
      r.standalone = standalone;
      runs.set(key, r);
    }
    r.model = brief(ctx.model?.id, 28) || "Pi";
    r.effort = levelLabel(pi.getThinkingLevel());
    if (!standalone) {
      heartbeat(r);
      board(r, "🟢 开始执行", "", "start");
    }
    return r;
  }
  function finish(r: Run, heading: string, note: string, event: string, loud = true) {
    cancelTimers(r);
    r.running = false;
    closeWait(r, "等待已结束");
    const text = card(r, heading, note, true);
    if (loud) sink.put({ slot: {}, event, alert: true, text });
    // An unsent, coalesced board needs no extra copy of the final message.
    sink.put({
      slot: r.board,
      event: event + "_board",
      text,
      close: loud,
    });
  }
  function reset(ctx: ExtensionContext) {
    const key = id(ctx),
      r = runs.get(key);
    if (!r) return;
    if (r.settle) settle(r, false);
    cancelTimers(r);
    if (r.running || r.wait)
      finish(r, "⏹ 已停止跟踪", "会话已切换或关闭，请在 Pi 查看实际状态", "detached", false);
    runs.delete(key);
  }
  pi.on("session_tree", (_e, ctx) => reset(ctx));
  pi.on("session_shutdown", async (_e, ctx) => {
    reset(ctx);
    context = undefined;
    // Bound shutdown latency; normal model/tool events never await HTTP.
    let timer: Timer | undefined;
    await Promise.race([
      sink.flush(),
      new Promise<void>((resolve) => {
        timer = tick(resolve, 2200);
      }),
    ]);
    clearTimeout(timer);
  });
  pi.on("agent_start", (_e, ctx) => {
    const r = begin(ctx);
    if (r) {
      if (r.standalone) {
        r.standalone = false;
        heartbeat(r);
      }
      clearTimeout(r.settle);
      r.settle = undefined;
      r.stop = r.answer = r.failure = r.summary = "";
    }
  });
  pi.on("thinking_level_select", (e, ctx) => {
    const r = runs.get(id(ctx));
    if (r?.running) {
      r.effort = levelLabel(e.level);
      schedule(r);
    }
  });
  pi.on("model_select", (e, ctx) => {
    const r = runs.get(id(ctx));
    if (r?.running) {
      r.model = brief(e.model.id, 28) || "Pi";
      r.effort = levelLabel(pi.getThinkingLevel());
      schedule(r);
    }
  });
  pi.on("ui_prompt_start", (event, ctx) => {
    if (!ctx.hasUI) return;
    const r = runs.get(id(ctx));
    if (!r?.running && event.kind === "custom") return;
    const active = r?.running ? r : begin(ctx, true);
    if (!active || active.wait) return;
    clearTimeout(active.prompt);
    active.prompt = tick(() => {
      if (!active.running || active.wait) return;
      const q = active.calls.get(active.planId)?.questions?.[0];
      const labels = Array.isArray(q?.options)
        ? q.options
            .slice(0, 4)
            .map((o: any) => brief(o?.label, 16))
            .filter(Boolean)
            .join(" / ")
        : "";
      const title = hide ? "" : brief(q?.question || event.title, 90);
      const note = [title, (!hide && labels) || "", "请回到 Pi 处理弹窗"].filter(Boolean).join("\n");
      wait(
        active,
        q ? "plan" : "dialog",
        q ? "🔴 需要你选择" : event.kind === "custom" ? "🟠 交互界面等待操作" : "🔴 需要你操作",
        note,
      );
    }, 1200);
  });
  pi.on("ui_prompt_end", (_e, ctx) => {
    const r = runs.get(id(ctx));
    if (!r) return;
    clearTimeout(r.prompt);
    r.prompt = undefined;
    if (r.wait?.kind === "dialog") {
      closeWait(r, "弹窗已关闭");
      if (r.standalone) cancelTimers(r);
      else schedule(r);
    }
    if (r.standalone) runs.delete(id(ctx));
  });
  pi.on("tool_execution_start", (e, ctx) => {
    const r = runs.get(id(ctx));
    if (!r?.running) return;
    r.lastActivity = Date.now();
    if (
      [
        "plan_mode_question",
        "until_done_block",
        "until_done_complete",
        "until_done_progress",
        "update_goal",
        "todo",
      ].includes(e.toolName)
    )
      r.calls.set(e.toolCallId, e.args);
    if (e.toolName === "plan_mode_question") r.planId = e.toolCallId;
  });
  pi.on("tool_execution_end", (e, ctx) => {
    const r = runs.get(id(ctx));
    if (!r?.running) return;
    const d = e.result?.details,
      a = r.calls.get(e.toolCallId) ?? d?.params ?? {};
    r.calls.delete(e.toolCallId);
    r.lastActivity = Date.now();
    if (e.toolName === "plan_mode_question") {
      r.planId = "";
      clearTimeout(r.prompt);
      r.prompt = undefined;
      if (r.wait?.kind === "plan") {
        closeWait(r, !e.isError && d?.cancelled === false ? "已收到选择" : "问卷已关闭");
        schedule(r);
      }
      return;
    }
    if (e.isError || d?.error || d?.ok === false) return;
    switch (e.toolName) {
      case "todo":
        if (r.tasks.update(d?.action ?? a.action, d?.params ?? a, d?.tasks)) schedule(r);
        break;
      case "until_done_progress":
        r.step = hide ? "" : brief(a.note);
        schedule(r);
        break;
      case "until_done_block":
        if (d?.status === "blocked")
          wait(
            r,
            "until",
            "🔴 等待你确认",
            [hide ? "" : brief(a.question, 100), "请返回 Pi 确认并继续任务"].filter(Boolean).join("\n"),
          );
        break;
      case "until_done_complete":
        if (d?.status === "done") r.goal = hide ? "目标已达成" : brief(a.summary, 90) || "目标已达成";
        break;
      case "update_goal": {
        const goal = d?.goal;
        if (goal?.status === "blocked")
          wait(
            r,
            "goal",
            "🔴 需要你介入",
            [hide ? "" : brief(goal.blockedReason || a.reason, 100), "处理后在 Pi 执行 /goal resume"]
              .filter(Boolean)
              .join("\n"),
          );
        if (goal?.status === "waiting")
          wait(
            r,
            "background",
            "🟣 等待后台结果",
            [hide ? "" : brief(goal.waitingReason || a.reason, 80), "无需回复，等待后台返回"]
              .filter(Boolean)
              .join("\n"),
          );
        if (goal?.status === "complete") r.goal = "目标已达成";
        break;
      }
    }
  });
  function capture(r: Run, m: import("@earendil-works/pi-ai").AssistantMessage) {
    r.stop = m.stopReason;
    r.failure = errorHint(m.errorMessage);
    r.summary = r.answer = "";
    if (m.stopReason !== "stop") return;
    const parts = m.content
      .filter((x) => x.type === "text")
      .filter((x) => !/"phase"\s*:\s*"commentary"/.test(x.textSignature ?? ""));
    const lines = safeProse(parts.map((x) => x.text).join("\n"));
    r.answer = followUp(lines.slice(-3).join("\n"));
    if (!hide) r.summary = resultSummary(lines);
  }
  pi.on("message_end", (e, ctx) => {
    const r = runs.get(id(ctx));
    if (!r?.running) return;
    if (e.message.role === "assistant") capture(r, e.message);
    else if (e.message.role === "user" || e.message.role === "toolResult") r.summary = r.answer = "";
  });
  pi.on("agent_end", (e, ctx) => {
    const r = runs.get(id(ctx));
    if (!r?.running) return;
    const last = e.messages.at(-1);
    if (last?.role === "assistant") capture(r, last);
  });
  function settle(r: Run, aborted: boolean) {
    cancelTimers(r);
    r.running = false;
    r.calls.clear();
    if (aborted || r.stop === "aborted") return finish(r, "⏹ 已中断", "本轮执行已停止", "aborted", false);
    if (r.stop === "error" || r.stop === "length")
      return finish(
        r,
        "🚨 本轮未完成",
        r.stop === "length" ? "达到输出上限" : r.failure + "，请回 Pi 查看",
        "error",
      );
    if (r.wait?.kind === "dialog" || r.wait?.kind === "plan") closeWait(r, "交互已结束");
    if (r.wait) return;
    if (r.answer)
      return wait(
        r,
        "question",
        "🟠 可能需要你回复",
        [hide ? "" : r.answer, "请在 Pi 中回复"].filter(Boolean).join("\n"),
      );
    const incomplete = r.tasks.items.some((t) => t.status !== "completed");
    finish(
      r,
      r.goal ? "✅ 目标已达成" : incomplete ? "🟡 本轮结束 · 清单未完成" : "✅ 本轮结束",
      hide ? "隐私模式已开启，请回 Pi 查看结果" : r.summary || r.goal || checklistSummary(r),
      "result",
    );
  }
  pi.on("agent_settled", (e, ctx) => {
    const r = runs.get(id(ctx));
    if (!r?.running) return;
    clearTimeout(r.settle);
    // Some extensions schedule a new agent_start from an agent_settled hook.
    // Let that continuation supersede this provisional terminal state.
    if (e.aborted || r.wait || !ctx.hasUI) settle(r, e.aborted);
    else r.settle = tick(() => settle(r, false), 650);
  });
}
export default function telegramNotify(pi: ExtensionAPI) {
  registerTelegramNotify(pi);
}
