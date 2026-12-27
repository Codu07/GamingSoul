import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ArrowUp, ArrowUpRight, ChartNoAxesColumn, Check, CircleAlert,
  Copy, Download, LoaderCircle, Plus, Puzzle, RefreshCw, ScanLine, Square, Swords,
} from "lucide-react";
import soul from "./soul.svg";
import { type View, type Turn, type Dispatch, recommendations } from "./api";

const prompts = [
  { icon: Download, title: "平台安装", text: "帮我安装个 Steam", color: "lilac" },
  { icon: Puzzle, title: "模组安装", text: "帮我安装个Mod", color: "mint" },
  { icon: Swords, title: "职业加点", text: "暗黑四野蛮人怎么加点", color: "amber" },
];
const waiting = { waiting: "正在等待模型回答", capturing: "正在获取画面", reading: "正在分析画面" };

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
  openPicker: () => void;
  visible: boolean;
};

export function Chat({ view, dispatch, openPicker, visible }: ChatProps) {
  const [text, setText] = useState("");
  const sending = useRef(false);
  const entry = useRef<HTMLTextAreaElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const { turns, settings, source } = view;
  const { provider, enterSend } = settings;
  const { hasKey: ready, vision } = settings[provider];
  const pickerLabel = !vision ? "在设置中开启按需看图" :
    source.kind === "window" ? `选择游戏窗口（当前为 ${source.title}）` : "选择游戏窗口";
  const latest = turns.at(-1);
  const busy = !!latest && latest.phase in waiting;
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

  return <main hidden={!visible} aria-label="伙伴对话">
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
      {!ready ? <small className="composer-hint lilac">点击左下角的齿轮，填写 API Key 后即可发送消息。</small> :
        !vision && <small className="composer-hint">纯文本模式下可口述属性。看图推荐 {recommendations[provider].model}。</small>}
      <div className="composer">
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
          <button className="source" disabled={busy || !vision} onClick={openPicker}
            aria-label={pickerLabel} title={pickerLabel} aria-haspopup="dialog">
            <Plus size={20} />
          </button>
          {busy ? <button className="stop" onClick={() => dispatch({ type: "stop" })}><Square size={13} fill="currentColor" />停止回答</button>
            : <div className="send-control">
              <button className="send" aria-label="发送" aria-describedby="send-hint"
                disabled={!ready || !text.trim()} onClick={send}><ArrowUp size={18} strokeWidth={2.4} /></button>
              <span id="send-hint" role="tooltip">
                {enterSend ? "Enter 发送 · Shift + Enter 换行" : "Ctrl + Enter 发送 · Enter 换行"}
              </span>
            </div>}
        </div>
      </div>
    </div>
  </main>;
}
