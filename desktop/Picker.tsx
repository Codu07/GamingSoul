import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, Monitor, MonitorOff, RefreshCw, X } from "lucide-react";
import { api, type Game, type Dispatch, type View } from "./api";

export function Dialog({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const modal = ref.current!;
    modal.showModal();
    return () => modal.close();
  }, []);
  return <dialog ref={ref} onCancel={close} aria-label={title}>
    <div className="line"><h2>{title}</h2><button className="icon" aria-label="关闭" onClick={close}><X /></button></div>
    {children}
  </dialog>;
}

export function Picker({ view, dispatch, close }: { view: View; dispatch: Dispatch; close: () => void }) {
  const [windows, setWindows] = useState<Game[]>([]);
  const [selection, setSelection] = useState(view.source);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const reset = view.turns.length > 0 && view.source.kind !== "none" &&
    !(view.source.kind === "window" && selection.kind === "window" &&
      view.source.id === selection.id && view.source.pid === selection.pid);
  function refresh() {
    setLoading(true);
    setError("");
    void api.windows().then(setWindows).catch(e => setError(String(e))).finally(() => setLoading(false));
  }
  useEffect(refresh, []);
  return <Dialog title="选择游戏窗口" close={close}>
    <p className="detail">仅在模型请求时截取所选窗口，每个问题最多一张。画面会随本次对话发送给模型服务商。</p>
    <div className="line"><h3>运行中的窗口</h3>
      <button className="link" disabled={loading} onClick={refresh}><RefreshCw size={14} /> 刷新</button></div>
    <div className="windows">
      <button aria-pressed={selection.kind === "none"} onClick={() => setSelection({ kind: "none" })}>
        <MonitorOff />不选择窗口{selection.kind === "none" && <Check />}</button>
      {windows.map(w => <button key={w.id} title={w.title} onClick={() => setSelection(w)}
        aria-pressed={selection.kind === "window" && selection.id === w.id}>
        <Monitor /><span className="ellipsis">{w.title}</span>
        {selection.kind === "window" && selection.id === w.id && <Check />}</button>)}
      {!loading && !windows.length && <p className="detail">未找到可用窗口，请打开游戏后刷新。</p>}
    </div>
    {error && <p className="negative">{error}</p>}
    {reset && <p className="warning">切换画面来源会结束当前会话并清空聊天记录。</p>}
    <div className="actions"><button className="outline" onClick={close}>取消</button>
      <button className="primary" onClick={async () => {
        if (await dispatch({ type: "select", source: selection })) close();
        else setError("选择失败，请刷新窗口列表后再试。");
      }}>{reset ? "结束并切换" : "确认选择"}</button></div>
  </Dialog>;
}
