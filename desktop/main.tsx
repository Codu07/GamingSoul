import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  ChevronRight, CircleAlert, Cpu, Gamepad2, LoaderCircle, MessageSquareText, Settings2, X,
} from "lucide-react";
import { api, names, panels, sourceName, type Confirm, type Dispatch, type View } from "./api";
import { Chat, isBusy } from "./Chat";
import { Dialog, Picker } from "./Picker";
import { Settings } from "./Settings";
import soul from "./soul.svg";
import "./style.css";

function App() {
  const [view, update] = useState<View>();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [picker, setPicker] = useState(false);
  const [confirmation, setConfirmation] = useState<Parameters<Confirm>>();
  const [error, setError] = useState("");

  useEffect(() => {
    // Listen first. A late snapshot can never replace a more recent reply or cancellation.
    const sync = (v: View) => update(s => s && s.revision >= v.revision ? s : v);
    const subscription = api.subscribe(sync);
    void subscription.then(api.snapshot).then(sync).catch(() => setError("无法连接桌面宿主，请通过 Gaming Soul 桌面应用打开。"));
    return () => { void subscription.then(stop => stop()); };
  }, []);

  const confirm: Confirm = (...args) => setConfirmation(args);
  const dispatch: Dispatch = async (action) => {
    setError("");
    try {
      await api.dispatch(action);
      return true;
    } catch (e) {
      setError(String(e));
      return false;
    }
  };
  if (!view) return <div className="loading">{error || <LoaderCircle className="spin" />}</div>;
  const { source, settings } = view;
  const profile = settings[settings.provider];
  const back = () => setSettingsOpen(false);
  const openSettings = () => setSettingsOpen(true);
  const openPicker = () => setPicker(true);

  return <>
    <aside>
      <div className="brand"><img src={soul} alt="" />Gaming Soul</div>
      <nav>
        <button aria-current={!settingsOpen && "page"} onClick={back}><MessageSquareText />伙伴对话</button>
        <button aria-current={settingsOpen && "page"} onClick={openSettings}><Settings2 />设置</button>
      </nav>
      <section className="side-source">
        <h4>游戏画面</h4>
        <button title={profile.vision ? sourceName(source) : "在设置中开启按需看图"}
          onClick={profile.vision ? openPicker : openSettings} disabled={isBusy(view)}>
          {profile.vision && source.kind === "sample" && <img src={panels[source.panel]} alt="所选样图" />}
          <span><Gamepad2 size={17} /><span className="ellipsis">{profile.vision ? sourceName(source) : "纯文本模式"}</span>
            <ChevronRight size={14} /></span>
        </button>
        <small>{!profile.vision ? "可口述装备属性" : source.kind === "none" ? "选择窗口后可按需看图" : "仅在提问需要时获取画面"}</small>
      </section>
      <button className="model" onClick={openSettings}>
        <i><Cpu size={19} /></i>
        <span className="ellipsis">{names[settings.provider]}{settings.demo ? " · 模拟" : ""}
          <small className="ellipsis" title={profile.model}>{profile.model}</small></span>
        <ChevronRight size={15} />
      </button>
    </aside>
    <Chat {...{ view, dispatch, confirm, openSettings, openPicker }} visible={!settingsOpen} />
    {settingsOpen && <Settings {...{ view, dispatch, confirm, back }} />}
    {picker && <Picker view={view} dispatch={dispatch} close={() => setPicker(false)} />}
    {confirmation && <Dialog title={confirmation[0]} close={() => setConfirmation(undefined)}>
      <p className="detail">{confirmation[1]}</p>
      <div className="actions">
        <button className="outline" onClick={() => setConfirmation(undefined)}>取消</button>
        <button className="primary" onClick={() => { setConfirmation(undefined); confirmation[3](); }}>{confirmation[2]}</button>
      </div>
    </Dialog>}
    {error && <div className="toast" role="alert"><CircleAlert size={18} />{error}
      <button className="icon" onClick={() => setError("")}><X /></button>
    </div>}
  </>;
}

createRoot(document.getElementById("root")!).render(<App />);
