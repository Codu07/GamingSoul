import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import config from "../config/models.json";
export const recommendations = config.providers;
export const names = { deepseek: "DeepSeek", kimi: "Kimi" };
export type Provider = keyof typeof names;
export type Game = { kind: "window"; pid: number; id: number; title: string };
export type Source = Game | { kind: "none" };

type Profile = { model: string; vision: boolean; hasKey: boolean };
export type Preferences = Record<Provider, Profile> & { provider: Provider; enterSend: boolean };
export type Draft = { provider: Provider; model: string; vision: boolean; key: string };
export type Result = { connected: boolean; tools: boolean; vision: boolean; error?: string };
export type Turn = {
  id: string;
  question: string;
  phase: "waiting" | "capturing" | "reading" | "done" | "stopped" | "error";
  answer?: string;
  error?: string;
  captureError?: string;
  metrics?: {
    requests: number; toolCalls: number; captures: number; imagesSent: number;
    finalReplies: number; elapsedMs: number; tokens: number;
  };
};
export type View = { revision: number; settings: Preferences; source: Source; turns: Turn[]; notice?: string };
type Action =
  | { type: "submit"; text: string }
  | { type: "retry"; id: string }
  | { type: "stop" }
  | { type: "select"; source: Source }
  | { type: "save"; draft: Draft }
  | { type: "remove"; provider: Provider }
  | { type: "shortcut"; enter: boolean };
export type Dispatch = (action: Action) => Promise<boolean>;
export type Confirm = (title: string, detail: string, label: string, onConfirm: () => void) => void;

export const api = {
  snapshot: () => invoke<View>("snapshot"),
  subscribe: (update: (s: View) => void) => listen<View>("session-update", event => update(event.payload)),
  dispatch: (action: Action) => invoke<void>("dispatch", { action }),
  windows: () => invoke<Game[]>("list_windows"),
  test: (draft: Draft) => invoke<Result>("test_connection", { draft }),
};
