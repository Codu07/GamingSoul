import { useState } from "react";
import {
  ArrowLeft, Check, CheckCircle2, Circle, CircleAlert, Eye, EyeOff, FlaskConical, Info, KeyRound,
  LoaderCircle, Monitor, PlugZap, Trash2,
} from "lucide-react";
import {
  api, names, recommendations, type Confirm, type Dispatch, type Draft, type Provider, type Result, type View,
} from "./api";

function initial(view: View, provider: Provider, demo: boolean): Draft {
  const { model, vision } = view.settings[provider];
  return { provider, demo, key: "", model, vision };
}

export function Settings({ view, dispatch, confirm, back }: {
  view: View; dispatch: Dispatch; confirm: Confirm; back: () => void;
}) {
  const { settings } = view;
  const [form, setForm] = useState(() => initial(view, settings.provider, false));
  const [shown, setShown] = useState(false);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<Result>();
  const { provider, demo, model, vision, key } = form;
  const saved = settings[provider];
  const recommended = recommendations[provider].model;
  const complete = !!model.trim() && (demo || saved.hasKey || !!key.trim());
  const textFallback = result?.connected && vision && !result.vision;
  const unchanged = demo === settings.demo && settings.provider === provider && !key.trim() &&
    model.trim() === saved.model && vision === saved.vision;
  function update(patch: Partial<Draft>) {
    setResult(undefined);
    setError("");
    setForm(current => ({ ...current, ...patch }));
  }
  function select(p: Provider, mock: boolean) {
    setShown(false);
    update(initial(view, p, mock));
  }
  async function test() {
    setChecking(true);
    setError("");
    setResult(undefined);
    try {
      setResult(await api.test(form));
    } catch (e) {
      setError(String(e));
    } finally { setChecking(false); }
  }
  function save() {
    if (unchanged && !textFallback) return back();
    const draft = textFallback ? { ...form, vision: false } : form;
    const apply = async () => { if (await dispatch({ type: "save", draft })) back(); };
    if (view.turns.length) confirm("应用新配置？", "更换模型或密钥会结束当前会话，并清空聊天记录和历史画面。", "保存并切换", apply);
    else void apply();
  }
  function remove() {
    const ends = provider === settings.provider && !settings.demo;
    confirm("移除 " + names[provider] + " 密钥？", "本机保存的密钥将被删除。" +
      (ends ? "当前会话将结束，重新填写后才能继续使用该服务。" : ""), "移除密钥", async () => {
        if (await dispatch({ type: "remove", provider })) update({ key: "" });
      });
  }

  return <main className="settings">
    <header><h2>设置</h2><button className="quiet" onClick={back}><ArrowLeft size={16} />返回对话</button></header>
    <div className="scroll">
      <div className="content">
        <fieldset disabled={checking}>
          <h3>模型服务</h3>
          <div className="providers">
            {(["deepseek", "kimi"] as const).map(p => <button key={p} aria-pressed={provider === p && !demo}
              onClick={() => { if (provider !== p || demo) select(p, false); }}>
              <b className={p}>{p === "deepseek" ? "D" : "K"}</b>{names[p]}
              {provider === p && !demo && <Check size={16} />}</button>)}
            <button aria-pressed={demo} onClick={() => select(provider, true)}>
              <FlaskConical size={18} />离线演示{demo && <Check size={16} />}</button>
          </div>
          <p className="detail">{demo ? "本机模拟 " + names[provider] + "，使用预设回答和装备样图，不调用线上服务。" :
            provider === "deepseek" ? "推荐型号已通过真实接口测试，支持聊天、工具调用、看图和联网查询。" :
            "推荐型号支持聊天、工具调用和看图流程，目前仅完成模拟验证，实际可用性需测试。"}</p>

          <div className="line field-title"><label htmlFor="model">模型 ID</label>
            {model === recommended && vision ? <span className="detail lilac">推荐型号</span> :
              <button className="link" onClick={() => update({ model: recommended, vision: true })}>使用推荐型号 {recommended}</button>}
          </div>
          <input id="model" spellCheck={false} maxLength={128} value={model} onChange={e => update({ model: e.target.value })} />

          {!demo && <>
            <div className="line field-title"><label htmlFor="key">API Key</label>
              {saved.hasKey && <button className="link negative" onClick={remove}><Trash2 size={14} />移除密钥</button>}</div>
            <div className="key-field">
              <KeyRound size={16} />
              <input id="key" type={shown ? "text" : "password"} autoComplete="off" spellCheck={false} maxLength={4096}
                placeholder={saved.hasKey ? "已加密保存，留空沿用或输入新密钥" : "输入 " + names[provider] + " API Key"}
                value={key} onChange={e => update({ key: e.target.value })} />
              <button className="icon" aria-label={shown ? "隐藏密钥" : "显示密钥"} onClick={() => setShown(!shown)}>
                {shown ? <EyeOff /> : <Eye />}</button>
            </div>
          </>}

          <div className="line option">
            <div><h3><Monitor size={17} />按需看图</h3><p className="detail">
              {vision ? "模型按需查看所选窗口，每个问题最多一张。" : "纯文本模式关闭工具调用，可以口述装备属性。"}
            </p></div>
            <button role="switch" aria-label="按需看图" aria-checked={vision} className="toggle" onClick={() => update({ vision: !vision })} />
          </div>
          {!demo && <div className="info"><Info size={16} /><span>密钥由 Windows 加密保存在本机。测试和对话中的文字、图片与联网请求可能产生费用。历史画面会随本次对话重复发送。</span></div>}
        </fieldset>

        <div className="checks" role="status">
          <div className="line"><h3>{demo ? "模拟测试" : "能力测试"}</h3>
            <button className="outline" disabled={checking || !complete} onClick={test}>
              {checking ? <LoaderCircle className="spin" size={16} /> : <PlugZap size={16} />}{checking ? "测试中…" : "测试连接"}
            </button>
          </div>
          <div className="results">
            {(["connected", "tools", "vision"] as const).map((k, i) => {
              const skip = !vision && i > 0;
              const ok = result?.[k];
              const failed = result && !skip && !ok && (!i || (i === 1 ? result.connected : result.tools));
              const Icon = skip ? Circle : ok ? CheckCircle2 : failed ? CircleAlert : Circle;
              return <span key={k} className={ok ? "mint" : failed ? "negative" : ""}>
                <Icon size={15} />{["文字连接","工具调用","样图识别"][i]} · {skip ? "关闭" : ok ? "通过" : failed ? "未通过" : "待测"}
              </span>;
            })}
          </div>
          <p className={error || result?.error ? "negative" : "detail"}>
            {error || result?.error || (demo ? "模拟结果仅用于验证流程。" : vision ?
              "看图测试使用内置样图 A，不截取游戏窗口。" : "仅测试文字对话。")}
          </p>
        </div>
        <div className="line option preference">
          <div><h3>按 Enter 发送</h3><p className="detail">关闭后使用 Ctrl + Enter 发送，立即生效。</p></div>
          <button role="switch" aria-label="按 Enter 发送" aria-checked={settings.enterSend} className="toggle"
            onClick={() => dispatch({ type: "shortcut", enter: !settings.enterSend })} />
        </div>
      </div>
    </div>
    <footer><div className="content line">
      <span className="detail">{!complete ? "请补全模型和密钥" : textFallback ? "看图未通过，可先口述装备属性" : unchanged ? "正在使用此配置" : "保存后应用到新会话"}</span>
      <button className="primary" disabled={checking || !complete} onClick={save}>
        <Check size={17} />{textFallback ? "按纯文本保存" : unchanged ? "返回对话" : "保存并返回"}</button>
    </div></footer>
  </main>;
}
