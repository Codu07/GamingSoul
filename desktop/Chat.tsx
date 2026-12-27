import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ArrowUp, ArrowUpRight, ChartNoAxesColumn, Check, ChevronDown, ChevronRight, CircleAlert,
  Copy, LoaderCircle, MessageCircle, Monitor, Power, RefreshCw, ScanLine, Shield, Square, Swords,
} from "lucide-react";
import soul from "./soul.svg";
import { type View, type Turn, type Dispatch, type Confirm, sourceName, recommendations } from "./api";

const prompts = [
  { icon: Swords, title: "比较装备", text: "帮我看看，这件换吗？", color: "lilac" },
  { icon: Shield, title: "聊聊配装", text: "今天我想玩稳一点。", color: "mint" },
  { icon: MessageCircle, title: "了解机制", text: "暴击率和暴击伤害有什么区别？", color: "amber" },
];
const waiting = { waiting: "正在等待模型回答", capturing: "正在获取画面", reading: "正在分析画面" };
export function isBusy(view: View) {
  const last = view.turns.at(-1);
  return !!last && last.phase in waiting;
}

function Welcome({ suggest }: { suggest: (s: string) => void }) {
  return <div className="welcome">
    <section className="hero">
      <span><i className="star" /> 你好，玩家</span>
      <h1>今天想怎么玩？</h1>
      <p>我是你的游戏伙伴，一起看装备、聊攻略。</p>
    </section>
    <h3>试试这样问</h3>
    <div className="suggestions">
      {prompts.map(({ icon: Icon, title, text, color }) =>
        <button key={title} onClick={() => suggest(text)}>
          <span><Icon className={color} size={18} />{title}<ArrowUpRight size={16} /></span>
          <span>{text}</span>
        </button>)}
    </div>
  </div>;
}

function Reply({ turn, retry }: { turn: Turn; retry?: () => void }) {
  const [copied, setCopied] = useState(false);
  const m = turn.metrics;
  return <div className="turn">
    <div className="question">{turn.question}</div>
    <div className="reply">
      <img src={soul} alt="" />
      <div>
        <strong>Gaming Soul</strong>
        {turn.captureError && <p className="warning"><CircleAlert size={15} /> {turn.captureError}</p>}
        {turn.answer && <p className="answer">{turn.answer.split(/(\*\*[^*\n]+\*\*)/g).map((part, i) =>
          i % 2 ? <b key={i}>{part.slice(2, -2)}</b> : part)}</p>}
        {turn.phase === "error" && <div className="negative">{turn.error} {retry &&
          <button className="link" onClick={retry}><RefreshCw size={14} />重试</button>}</div>}
        {turn.phase === "stopped" && <div className="muted">已停止回答</div>}
        {(turn.phase === "waiting" || turn.phase === "capturing" || turn.phase === "reading") &&
          <div className="progress"><LoaderCircle className="spin" /> {waiting[turn.phase]}…</div>}
        {m && <div className="meta">
          {!!m.captures && <span><ScanLine size={14} /> 已获取画面</span>}
          <details><summary title="查看本题统计"><ChartNoAxesColumn size={14} /> {m.elapsedMs < 1000 ? m.elapsedMs + " 毫秒" : (m.elapsedMs / 1000).toFixed(1) + " 秒"}</summary>
            <div>{turn.id} · 模型请求 {m.requests} · 调用工具 {m.toolCalls} · 新截图 {m.captures} · 传图 {m.imagesSent} · 最终回复 {m.finalReplies} · {m.tokens} tokens</div>
          </details>
          {turn.answer && <button title={copied ? "已复制" : "复制回答"} aria-label="复制回答" onClick={async () => {
            await navigator.clipboard.writeText(turn.answer!);
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1600);
          }}>{copied ? <Check size={14} /> : <Copy size={14} />}</button>}
        </div>}
      </div>
    </div>
  </div>;
}

type ChatProps = {
  view: View;
  dispatch: Dispatch;
  confirm: Confirm;
  openSettings: () => void;
  openPicker: () => void;
  visible: boolean;
};

export function Chat({ view, dispatch, confirm, openSettings, openPicker, visible }: ChatProps) {
  const [text, setText] = useState("");
  const sending = useRef(false);
  const entry = useRef<HTMLTextAreaElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const { turns, settings, source } = view;
  const { demo, provider, enterSend } = settings;
  const { hasKey, vision } = settings[provider];
  const busy = isBusy(view);
  const ready = hasKey || demo;
  const latest = turns.at(-1);
  useEffect(() => {
    if (visible) entry.current?.focus();
  }, [visible]);
  useLayoutEffect(() => {
    const node = entry.current;
    if (!node) return;
    node.style.height = "auto";
    node.style.height = node.scrollHeight + "px";
  }, [text, visible, ready]);
  useLayoutEffect(() => {
    if (scroll.current && visible) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [latest?.phase, latest?.id, visible]);

  async function send() {
    if (!ready || !text.trim() || busy || sending.current) return;
    sending.current = true;
    const sent = await dispatch({ type: "submit", text });
    if (sent) setText(current => current === text ? "" : current);
    sending.current = false;
    entry.current?.focus();
  }

  return <main hidden={!visible}>
    <header>
      <h2>伙伴对话</h2>
      <span className={'status ' + (ready ? "" : "inactive")}>
        <i />{!ready ? "待配置" : busy ? "回答中" : demo ? "离线演示" : "已就绪"}
      </span>
      <button className="quiet" disabled={!turns.length} onClick={() =>
        confirm("结束会话？", "将停止当前回答并清空本次聊天记录、目标和历史画面。", "结束会话", async () => {
          if (await dispatch({ type: "end" })) setText("");
        })}><Power size={16} />结束会话</button>
    </header>
    <div className="scroll" ref={scroll}>
      <div className="content">
        {view.notice && <p role="status" className="warning">{view.notice}</p>}
        {!turns.length ? <Welcome suggest={s => { setText(s); entry.current?.focus(); }} /> :
          <div role="log" aria-live="polite">{turns.map(turn =>
            <Reply key={turn.id} turn={turn} retry={turn.id === latest?.id && ready ?
              () => void dispatch({ type: "retry", id: turn.id }) : undefined} />)}</div>}
      </div>
    </div>
    <div className="content bottom">
      {ready ? <div className="composer">
        <textarea ref={entry} aria-label="聊天消息" maxLength={8000} rows={1}
          placeholder="和你的游戏伙伴聊聊…" value={text} onChange={e => setText(e.target.value)}
          onKeyDown={e => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing && !e.shiftKey &&
              (enterSend || e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              void send();
            }
          }} />
        <div className="tools">
          <button className="source" disabled={busy || !vision} onClick={openPicker} title={vision ? sourceName(source) : ""}>
            <Monitor size={16} /><span className="ellipsis">{!vision ? "纯文本" : source.kind === "none" ? "选择游戏窗口" : "按需看图"}</span>
            {vision && <ChevronDown size={14} />}
          </button>
          <small>{enterSend ? "Enter 发送 · Shift + Enter 换行" : "Ctrl + Enter 发送"}</small>
          {busy ? <button className="stop" onClick={() => dispatch({ type: "stop" })}><Square size={13} fill="currentColor" />停止回答</button>
            : <button className="send" aria-label="发送" title="发送" disabled={!text.trim()} onClick={send}><ArrowUp size={21} strokeWidth={2.4} /></button>}
        </div>
      </div> : <div className="no-key"><span>请添加 API Key 或使用离线演示。</span>
        <button className="primary" onClick={openSettings}>前往设置</button></div>}
      <div className="footnote">{!ready ? "当前未连接模型。" : !vision ?
        <>纯文本模式下可口述属性。看图推荐 {recommendations[provider].model}。<button onClick={openSettings}>设置</button></> :
        demo ? <>演示回复为预设内容，仅识别内置样图。<button onClick={openSettings}>配置模型 <ChevronRight size={13} /></button></> :
          "按需截取一帧，历史图片会随本次对话发给模型。结束会话后清空。"}</div>
    </div>
  </main>;
}
