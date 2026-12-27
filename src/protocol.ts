import { randomUUID } from "node:crypto";
import { CaptureFailure, emptyMetrics, type Answer, type BotCore, type Capture, type Frame } from "./core.ts";

type Event =
  | ({ messageId: string } & Answer)
  | { type: "protocol.error"; error: string; messageId?: string }
  | { type: "tool.request"; messageId: string; callId: string; name: "capture_screen"; args: object }
  | { type: "session.ended" };

type Pending = { messageId: string; callId: string; resolve: (image: Frame) => void; reject: (error: Error) => void };
type Job = { id: string; text: string; capture?: Capture };

/** Read tool results and cancellations immediately even while the agent is awaiting I/O. */
export class Session {
  #core: BotCore;
  #send: (event: Event) => void;
  #active?: Job;
  #pending?: Pending;
  #seen = new Set<string>();
  #queue: Job[] = [];
  #running?: Promise<void>;

  constructor(core: BotCore, send: (event: Event) => void) {
    this.#core = core;
    this.#send = send;
  }

  submit(job: Job) {
    if (this.#seen.has(job.id)) {
      this.#send({ type: "protocol.error", messageId: job.id, error: "重复的 messageId" });
      return;
    }
    this.#seen.add(job.id);
    this.#queue.push(job);
    if (!this.#running) this.#running = this.#drain();
  }

  async #drain() {
    let next;
    while ((next = this.#queue.shift())) {
      const job = next;
      this.#active = job;
      try {
        const answer = await this.#core.ask(job.text, job.capture ?? (signal => this.#request(job.id, signal)));
        if (this.#active === job) this.#send({ messageId: job.id, ...answer });
      } catch {
        if (this.#active === job) this.#send({ type: "protocol.error", messageId: job.id, error: "处理消息失败" });
      } finally {
        this.#active = undefined;
      }
    }
    this.#running = undefined;
  }

  #request(messageId: string, signal: AbortSignal) {
    const callId = randomUUID();
    return new Promise<Frame>((resolve, reject) => {
      const abort = () => {
        this.#pending = undefined;
        reject(new Error("截图已取消或超时"));
      };
      if (signal.aborted) return abort();
      signal.addEventListener("abort", abort, { once: true });
      const clear = () => {
        this.#pending = undefined;
        signal.removeEventListener("abort", abort);
      };
      this.#pending = {
        messageId, callId,
        resolve: image => { clear(); resolve(image); },
        reject: error => { clear(); reject(error); },
      };
      this.#send({ type: "tool.request", messageId, callId, name: "capture_screen", args: {} });
    });
  }

  cancel(id = this.#active?.id) {
    if (id && this.#active?.id === id) this.#core.cancel();
    else if (id) {
      const index = this.#queue.findIndex(job => job.id === id);
      if (index < 0) return;
      this.#queue.splice(index, 1);
      this.#send({ type: "reply.cancelled", messageId: id, metrics: emptyMetrics() });
    }
  }

  end() {
    this.#active = undefined;
    this.#queue.length = 0;
    this.#seen.clear();
    this.#core.end();
    this.#send({ type: "session.ended" });
  }

  async idle() { await this.#running; }

  receive(line: string) {
    let msg;
    try { msg = JSON.parse(line); } catch {
      this.#send({ type: "protocol.error", error: "无效的 JSON" });
      return;
    }
    if (msg?.type === "session.end") return this.end();
    const id = msg?.messageId;
    if (typeof id !== "string" || !id.trim()) {
      this.#send({ type: "protocol.error", error: "缺少 messageId" });
      return;
    }
    switch (msg.type) {
      case "message.submit":
        if (typeof msg.text === "string" && msg.text.trim()) return this.submit({ id, text: msg.text });
        break;
      case "message.cancel":
        return this.cancel(id);
      case "tool.result": {
        const call = this.#pending;
        if (!call || call.messageId !== id || call.callId !== msg.callId) return;
        if (msg.error || !msg.image) call.reject(new CaptureFailure(
          typeof msg.error === "string" ? msg.error.slice(0, 160) : "截图失败"));
        else call.resolve(msg.image);
        return;
      }
    }
    this.#send({ type: "protocol.error", messageId: id, error: "未知消息或空文本" });
  }
}
