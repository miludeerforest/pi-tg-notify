import { stripHtml } from "./cards.ts";
import { appendFileSync, chmodSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const ENV_FILE = process.env.PI_TG_ENV_FILE?.trim() || join(homedir(), ".config", "pi-telegram-notify.env");
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
const DELIVERY_LOG = process.env.PI_TG_LOG_FILE?.trim() || join(AGENT_DIR, "logs", "pi-telegram-notify.log");

type DeliveryLogEntry = {
  status: "sent" | "failed" | "skipped";
  host: string;
  operation?: string;
  eventType?: string;
  reason?: string;
  attempts?: number;
};

export function loadEnv(): Record<string, string> {
  try {
    return Object.fromEntries(
      readFileSync(ENV_FILE, "utf8")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith("#"))
        .flatMap((line) => {
          const index = line.indexOf("=");
          if (index <= 0) return [];
          return [
            [
              line.slice(0, index).trim(),
              line
                .slice(index + 1)
                .trim()
                .replace(/^[\"']|[\"']$/g, ""),
            ],
          ];
        }),
    );
  } catch {
    return {};
  }
}

function recordDelivery(entry: DeliveryLogEntry): void {
  try {
    mkdirSync(join(AGENT_DIR, "logs"), { recursive: true, mode: 0o700 });
    appendFileSync(DELIVERY_LOG, JSON.stringify({ timestamp: new Date().toISOString(), ...entry }) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    chmodSync(DELIVERY_LOG, 0o600);
  } catch {
    // Logging must never affect Pi or notification delivery.
  }
}

export type Slot = { id?: number; last?: string };
export type Delivery = { slot: Slot; event: string; text: string; alert?: boolean; close?: boolean };
export type Sink = { put: (job: Delivery) => void; flush: () => Promise<void> };
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref());

// Each slot is one Telegram message. Pending edits collapse into the most
// recent state. Do not keep an unbounded backlog when Telegram is offline.
export function outbox(
  env: Record<string, string>,
  host: string,
  warn: () => void,
  io = { fetch: globalThis.fetch, record: recordDelivery, sleep },
): Sink {
  const jobs = new Map<Slot, Delivery>();
  let worker: Promise<void> | undefined,
    nextRequest = 0,
    lastWarning = 0;
  async function send(job: Delivery) {
    const { slot, event, text, alert, close } = job;
    if (text === slot.last || (close && !slot.id)) return;
    let plain = false,
      attempts = 0,
      reason = "network";
    while (attempts < 3) {
      const delay = Math.max(0, nextRequest - Date.now());
      if (delay) await io.sleep(delay);
      if (jobs.has(slot)) return;
      const method = slot.id ? "editMessageText" : "sendMessage";
      attempts++;
      nextRequest = Date.now() + 1050;
      try {
        const response = await io.fetch(`https://api.telegram.org/bot${env.PI_TG_BOT_TOKEN}/${method}`, {
          method: "POST",
          redirect: "error",
          headers: { "Content-Type": "application/json" },
          signal: AbortSignal.timeout(5000),
          body: JSON.stringify({
            chat_id: env.PI_TG_CHAT_ID,
            disable_web_page_preview: true,
            ...(slot.id ? { message_id: slot.id } : { disable_notification: !alert }),
            ...(plain ? { text: stripHtml(text) } : { text, parse_mode: "HTML" }),
          }),
        });
        const data: any = await response.json().catch(() => ({}));
        const code = Number(data?.error_code) || response.status;
        const desc = String(data?.description ?? "");
        const unchanged = slot.id && code === 400 && /message is not modified/i.test(desc);
        if (
          unchanged ||
          (response.ok && data?.ok === true && (slot.id || Number.isSafeInteger(data?.result?.message_id)))
        ) {
          slot.id ??= data.result.message_id;
          slot.last = text;
          io.record({ status: "sent", host, eventType: event, operation: method, attempts });
          return;
        }
        reason = `http_${code}`;
        if (code === 400 && slot.id && /message to edit not found|message can't be edited/i.test(desc)) {
          if (close) return;
          slot.id = undefined;
          continue;
        }
        if (code === 400 && !plain && /parse entities|parse mode|unsupported start tag/i.test(desc)) {
          plain = true;
          continue;
        }
        if (code === 429) {
          const seconds = Math.max(1, Number(data?.parameters?.retry_after) || 2);
          nextRequest = Date.now() + Math.min(seconds, 300) * 1000;
          if (seconds > 10) break;
        } else if (code < 500) break;
      } catch {
        reason = "transport";
        // A timed-out send may already have been accepted. Avoid duplicate pushes.
        if (!slot.id) break;
      }
      if (attempts < 3) nextRequest = Math.max(nextRequest, Date.now() + attempts * 1200);
    }
    io.record({ status: "failed", host, eventType: event, reason, attempts });
    if (Date.now() - lastWarning > 60000) {
      lastWarning = Date.now();
      warn();
    }
  }
  async function drain() {
    while (jobs.size) {
      const job = Array.from(jobs.values()).find((x) => x.alert) ?? jobs.values().next().value!;
      jobs.delete(job.slot);
      try {
        await send(job);
      } catch {
        /* Never propagate Telegram failures to Pi. */
      }
    }
  }
  function start() {
    if (!worker)
      worker = drain().finally(() => {
        worker = undefined;
        if (jobs.size) start();
      });
  }
  return {
    put(job) {
      if (jobs.size >= 32 && !jobs.has(job.slot)) {
        const oldest = Array.from(jobs.values()).find((j) => !j.alert) ?? jobs.values().next().value!;
        jobs.delete(oldest.slot);
        io.record({ status: "skipped", eventType: oldest.event, host, reason: "queue_limit" });
      }
      jobs.set(job.slot, job);
      start();
    },
    async flush() {
      while (worker) await worker;
    },
  };
}
