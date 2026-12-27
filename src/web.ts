import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Connection } from "./config.ts";

export interface WebMetrics {
  searches: number;
  fetches: number;
  webErrors: number;
  webTrace?: WebTrace[];
}

type Source = { id: number; title: string; url: string };
type WebTrace = {
  tool: "web_search" | "web_fetch";
  target: string;
  elapsedMs: number;
  status?: number;
  resultIds?: number[];
  chars?: number;
  error?: string;
};
type WebRequest = { query: string; count: number; need_content: boolean } | { url: string };
class WebError extends Error {}

function validUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 8192 || !/^https?:\/\//i.test(value)) return false;
  try {
    const u = new URL(value);
    return !!u.hostname && !u.username && !u.password && !/[\s<>]/.test(value);
  } catch {
    return false;
  }
}

function shortText(value: unknown, limit: number) {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, limit) : "";
}

function pageText(content: string) {
  // Strip Markdown link destinations before a result enters the transcript.
  return content.replace(/!?\[([^\[\]\n]*)\]\(https?:\/\/[^\s)]*\)/gi, "$1")
    .replace(/[ \t]{2,}/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

// Prefer consecutive rows over a generic "1–70" title or a table of contents.
function progressionExcerpt(content: unknown, limit: number) {
  if (typeof content !== "string") return;
  const text = pageText(content);
  const row = text.search(/^[ \t]*\|?\s*[12]\s*\|[^\n]*\n[ \t]*\|?\s*[2-5]\s*\|/m);
  if (row >= 0) return { content: text.slice(row, row + limit), table: true };
  const start = text.search(/\blevels?\s+[12]\b|(?:第\s*)?\b[12]\s*(?:[-~～–—至]\s*\d+\s*)?[级級点點]/i);
  if (start < 0) return;
  const excerpt = text.slice(start, start + limit);
  if (/\blevels?\s+[3-9]\b|[3-9]\s*[级級点點]/i.test(excerpt)) {
    return { content: excerpt, table: false };
  }
}

// DeepSeek can return the same page with a trailing numeric passage marker (e.g. #1).
function pageUrl(url: string) {
  return url.replace(/#\d+$/, "");
}

function result(data: object) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }], details: undefined };
}

/** Source IDs are stable for the session. Only the request budget resets per question. */
export function webTools(connection: Connection) {
  const { apiKey, model, provider, settings: { web } } = connection;
  const sources = new Map<string, Source>();
  const visited = new Set<string>();
  const tools: AgentTool[] = [];
  let metrics: WebMetrics;
  let stopped = false;
  const remaining = () => stopped ? 0 : web.maxCalls - visited.size;
  function lowTrust(url: string) {
    const host = new URL(url).hostname;
    return web.lowTrustDomains?.some(d => host === d.toLowerCase() || host.endsWith("." + d.toLowerCase())) ?? false;
  }

  function begin(turn: WebMetrics) {
    metrics = turn;
    stopped = false;
    visited.clear();
  }

  function source(url: string, title: unknown) {
    const ref = sources.get(url) ?? { id: sources.size + 1, url, title: shortText(title, 160) || new URL(url).hostname };
    if (!sources.has(url)) sources.set(url, ref);
    return ref;
  }

  async function post(body: WebRequest, signal: AbortSignal | undefined,
    decode: (data: Record<string, unknown>, trace: WebTrace) => ReturnType<typeof result>) {
    signal?.throwIfAborted();
    const method = "query" in body ? "search" : "fetch";
    const key = "query" in body ? body.query.replace(/\s+/g, " ").toLowerCase() : body.url;
    if (visited.has(method + key)) throw new Error("本题已经请求过相同内容，请使用已有结果。");
    if (remaining() <= 0) throw new Error("本题联网次数已用完，请用已有资料作答。");
    visited.add(method + key);
    if (method === "search") metrics.searches++;
    else metrics.fetches++;
    const start = performance.now();
    const target = "query" in body ? body.query : body.url.split(/[?#]/, 1)[0]!;
    const trace: WebTrace = { tool: `web_${method}`, elapsedMs: 0,
      target: shortText(target.replaceAll(apiKey, "***"), 220) };
    (metrics.webTrace ??= []).push(trace);
    const timeout = AbortSignal.timeout(web.timeoutMs);
    const base = model.baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
    try {
      // The target page URL is data for DeepSeek Fetch, never an HTTP destination for this process.
      const response = await fetch(base + "/v1/tools/" + method, {
        method: "POST", redirect: "error",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + apiKey },
        body: JSON.stringify(body), signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      trace.status = response.status;
      if (!response.ok) {
        if ([401, 402, 429].includes(response.status)) stopped = true;
        await response.body?.cancel();
        const reason = response.status === 429 ? "请求过于频繁" :
          response.status === 402 ? "余额不足" :
          response.status === 401 ? "API Key 无效" :
          response.status === 404 && method === "fetch" ? "抓取服务未能读取网页" : "请求失败";
        throw new WebError("DeepSeek " + method + " " + reason + " (HTTP " + response.status + ")");
      }
      return decode(await response.json() as Record<string, unknown>, trace);
    } catch (err) {
      trace.error = signal?.aborted ? "已取消" : timeout.aborted ? "联网工具超时" :
        err instanceof WebError ? err.message : "联网工具连接失败或响应无效";
      signal?.throwIfAborted();
      const hint = remaining() > 0
        ? "还可联网 " + remaining() + " 次。若玩家未限定来源，可换匹配的来源核对，不要重试同一请求。"
        : "请用已有资料作答，说明未能核实的部分。";
      throw new Error(trace.error + "。" + hint);
    } finally {
      trace.elapsedMs = Math.round(performance.now() - start);
    }
  }

  const search: AgentTool = {
    name: "web_search", label: "搜索网页",
    description: "查证游戏攻略、赛季、补丁。返回来源编号、站点、标题、日期和摘要。用 site: 限定官网。",
    parameters: {
      type: "object", additionalProperties: false, required: ["query"],
      properties: {
        query: { type: "string", minLength: 1, maxLength: 10000, description: "游戏名、版本和要查询的具体问题" },
        count: { type: "integer", minimum: 1, maximum: 50, description: "需要的结果条数，可省略" },
      },
    },
    async execute(_id, args, signal) {
      const { query, count } = args as { query: string; count?: number };
      if (!query.trim()) throw new Error("搜索词不能为空");
      const limit = Math.min(count ?? web.resultCount, web.resultCount);
      const leveling = /加点|加點|开荒|练级|技能顺序|levell?ing|skill (?:points?|order)/i.test(query);
      return post({ query: query.trim(), count: limit, need_content: leveling }, signal, (data, trace) => {
        if (!Array.isArray(data?.results)) throw new WebError("搜索服务返回的结果格式无效");
        const results = [];
        let passage;
        const urls = new Set<string>();
        const hits = data.results.filter(hit => validUrl(hit?.url))
          .map(hit => ({ hit, demoted: lowTrust(hit.url) }))
          .sort((a, b) => Number(a.demoted) - Number(b.demoted));
        for (const { hit, demoted } of hits) {
          const url = pageUrl(hit.url);
          if (urls.has(url)) continue;
          urls.add(url);
          const { id, title } = source(url, hit.title);
          if (leveling && !demoted && !passage?.table) {
            const excerpt = progressionExcerpt(hit.content, Math.min(1250, web.maxPageChars));
            if (excerpt && (!passage || excerpt.table)) {
              passage = { id, type: "正文节选", ...excerpt };
              trace.chars = passage.content.length;
            }
          }
          results.push({ id, title, site: new URL(url).hostname, ...(demoted ? { lowTrust: true } : {}),
            date: shortText(hit.date, 40),
            summary: shortText(hit.summary, web.maxSummaryChars) || shortText(hit.snippet, web.maxSummaryChars) });
          if (results.length >= limit) break;
        }
        trace.resultIds = results.map(r => r.id);
        if (passage) {
          // Retain alternative titles and IDs for verification without duplicating long abstracts.
          for (const r of results) r.summary = r.id === passage.id ? "" : r.summary.slice(0, 80);
        }
        return result({ results, passage, remainingWebCalls: remaining() });
      });
    },
  };

  const read: AgentTool = {
    name: "web_fetch", label: "读取网页",
    description: "读原文。搜索结果传 sourceId，玩家给的链接传 url，二选一。用 keyword 定位加点表等正文。",
    parameters: {
      type: "object", additionalProperties: false,
      properties: {
        sourceId: { type: "integer", minimum: 1, description: "本会话 web_search 返回的 id" },
        url: { type: "string", minLength: 1, maxLength: 8192, description: "完整的 HTTP 或 HTTPS 网页地址" },
        keyword: { type: "string", maxLength: 160, description: "在长文中定位的词语，可省略" },
      },
    },
    async execute(_id, args, signal) {
      const { url: direct, sourceId, keyword } = args as { url?: string; sourceId?: number; keyword?: string };
      if (sourceId !== undefined && direct !== undefined) throw new Error("请只提供 sourceId 或 url 之一。");
      const rawUrl = sourceId === undefined ? direct : [...sources.values()].find(s => s.id === sourceId)?.url;
      if (!rawUrl) throw new Error("请提供本次会话有效的搜索编号 sourceId 或玩家给出的 url。");
      if (!validUrl(rawUrl)) throw new Error("请提供有效的 HTTP 或 HTTPS 网页地址");
      const url = pageUrl(rawUrl);
      return post({ url }, signal, (data, trace) => {
        if (typeof data?.content !== "string" || !data.content.trim()) throw new WebError("网页没有可读正文");
        const page = pageText(data.content);
        if (!page) throw new WebError("网页没有可读正文");
        const match = keyword ? page.toLowerCase().indexOf(keyword.toLowerCase()) : 0;
        const start = Math.max(0, Math.min(match - Math.floor(web.maxPageChars / 4), page.length - web.maxPageChars));
        const { id, title } = source(url, data.title);
        const content = page.slice(start, start + web.maxPageChars);
        trace.resultIds = [id];
        trace.chars = content.length;
        return result({ id, title, ...(lowTrust(url) ? { lowTrust: true } : {}),
          type: "正文", content, truncated: page.length > content.length, remainingWebCalls: remaining() });
      });
    },
  };

  if (web.enabled && provider === "deepseek") tools.push(search, read);

  return { tools, remaining, begin };
}
