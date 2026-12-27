import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  CircleAlert, LoaderCircle, MessageSquareText, Settings as Gear, X,
} from "lucide-react";
import { api, type Confirm, type Dispatch, type View } from "./api";
import { Chat } from "./Chat";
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
  const back = () => setSettingsOpen(false);
  const openSettings = () => setSettingsOpen(true);
  const openPicker = () => setPicker(true);

  return <>
    <aside>
      <div className="brand"><img src={soul} alt="" />Gaming Soul</div>
      <nav>
        <button aria-current={!settingsOpen && "page"} onClick={back}><MessageSquareText />伙伴对话</button>
      </nav>
      <button className="gear" aria-label="设置" title="设置" aria-current={settingsOpen && "page"}
        onClick={openSettings}><Gear size={22} /></button>
    </aside>
    <Chat {...{ view, dispatch, openPicker }} visible={!settingsOpen} />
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
