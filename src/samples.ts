import { readFile } from "node:fs/promises";
import type { Capture } from "./core.ts";

export type Panel = "A" | "B" | "C" | "fail";

export function sample(panel: Panel): Capture {
  return async signal => {
    if (panel === "fail") throw new Error("模拟窗口不可用");
    const data = await readFile("fixtures/" + panel + ".png", { encoding: "base64", signal });
    return { mimeType: "image/png", data };
  };
}
