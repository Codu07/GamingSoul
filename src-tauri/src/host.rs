use crate::{
    capture::Source,
    settings::{Draft, Preferences, Provider, Store},
    sidecar::Sidecar,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    sync::{mpsc, Arc, Mutex, Weak},
    thread,
    time::{Duration, Instant},
};

pub type Shared = Arc<Mutex<Host>>;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct View {
    pub revision: u64,
    pub settings: Preferences,
    pub source: Source,
    pub turns: Vec<Turn>,
    pub notice: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Turn {
    pub id: String,
    pub question: String,
    pub phase: &'static str,
    pub answer: Option<String>,
    pub error: Option<String>,
    pub capture_error: Option<String>,
    pub metrics: Option<Value>,
    #[serde(skip)]
    requested: bool,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Action {
    Submit { text: String },
    Retry { id: String },
    Stop,
    End,
    Select { source: Source },
    Save { draft: Draft },
    Remove { provider: Provider },
    Shortcut { enter: bool },
}

pub struct Host {
    weak: Weak<Mutex<Host>>,
    notify: Box<dyn Fn(&View) + Send>,
    store: Store,
    pub view: View,
    core: Option<Sidecar>,
    generation: u64,
    seq: u64,
    active: Option<Instant>,
    check: Option<(u64, mpsc::Sender<Value>)>,
}

impl Host {
    pub fn create(store: Store, notify: impl Fn(&View) + Send + 'static) -> Result<Shared, String> {
        let settings = store.preferences()?;
        let source = if settings.demo && settings.current().vision {
            Source::Sample { panel: 'A' }
        } else {
            Source::None
        };
        let view = View {
            revision: 0,
            settings,
            source,
            turns: Vec::new(),
            notice: None,
        };
        Ok(Arc::new_cyclic(|weak| {
            Mutex::new(Self {
                weak: weak.clone(),
                notify: Box::new(notify),
                store,
                view,
                core: None,
                generation: 0,
                seq: 0,
                active: None,
                check: None,
            })
        }))
    }

    fn publish(&mut self) {
        self.view.revision += 1;
        (self.notify)(&self.view);
    }

    fn ensure_core(&mut self) -> Result<&Sidecar, String> {
        if self.core.is_none() {
            let settings = &self.view.settings;
            let profile = if settings.ready() {
                Some(self.store.resolve(settings.draft())?)
            } else {
                None
            };
            self.generation += 1;
            let generation = self.generation;
            let weak = self.weak.clone();
            let core = Sidecar::start(move |event| {
                let Some(shared) = weak.upgrade() else { return };
                let mut host = shared.lock().unwrap();
                if host.generation != generation {
                    return;
                }
                match event {
                    Some(value) => host.receive(value),
                    None => host.disconnected("Bot Core 意外退出"),
                }
            })?;
            if let Some(profile) = profile {
                core.send(json!({"type":"session.start","profile":profile}))?;
            }
            self.core = Some(core);
        }
        Ok(self.core.as_ref().unwrap())
    }

    fn shutdown(&mut self) {
        self.generation += 1;
        self.check = None;
        self.core = None;
    }

    fn disconnected(&mut self, reason: &str) {
        self.shutdown();
        if self.active.take().is_some() {
            let turn = self.view.turns.last_mut().unwrap();
            turn.phase = "error";
            turn.error = Some(format!("{reason}，请重试"));
        }
        self.view.notice = Some(format!("{reason}。上下文已重置，下次提问将开启新会话。"));
        self.publish();
    }

    fn reset(&mut self, notice: Option<&str>) {
        if let Some(core) = &self.core {
            let _ = core.send(json!({"type":"session.end"}));
        }
        self.active = None;
        self.view.turns.clear();
        self.view.notice = notice.map(str::to_owned);
    }

    pub fn tick(&mut self) {
        // Only the window identity is checked here. Image acquisition is exclusively tool-driven.
        if self.view.source.closed() {
            self.view.source = Source::None;
            self.reset(Some(
                "游戏窗口已关闭，本次会话已结束。可选择新窗口或继续文字聊天。",
            ));
            self.publish();
        } else if self
            .active
            .is_some_and(|start| start.elapsed() > Duration::from_secs(330))
        {
            self.disconnected("回答超时");
        }
    }

    pub fn action(&mut self, action: Action) -> Result<(), String> {
        match action {
            Action::Submit { text } => self.submit(text, false)?,
            Action::Retry { id } => {
                let turn = self
                    .view
                    .turns
                    .last()
                    .filter(|turn| turn.id == id && turn.phase == "error")
                    .ok_or("该问题已失效")?;
                self.submit(turn.question.clone(), true)?;
            }
            Action::Stop => {
                if self.active.take().is_some() {
                    let turn = self.view.turns.last_mut().unwrap();
                    turn.phase = "stopped";
                    if let Some(core) = &self.core {
                        let _ = core.send(json!({"type":"message.cancel","messageId":turn.id}));
                    }
                }
            }
            Action::End => {
                self.reset(None);
                if matches!(self.view.source, Source::Window { .. }) {
                    self.view.source = Source::None;
                }
            }
            Action::Select { source } => {
                if self.active.is_some() {
                    return Err("请先停止当前回答".into());
                }
                if !self.view.settings.current().vision {
                    return Err("纯文本模式下无法看屏".into());
                }
                let source = source.validate()?;
                let changed = match (&self.view.source, &source) {
                    (Source::None, _) | (Source::Sample { .. }, Source::Sample { .. }) => false,
                    (
                        Source::Window { id, pid, .. },
                        Source::Window {
                            id: next_id,
                            pid: next_pid,
                            ..
                        },
                    ) => id != next_id || pid != next_pid,
                    _ => true,
                };
                if changed {
                    self.reset(None);
                }
                self.view.source = source;
            }
            Action::Save { draft } => {
                self.store.save(draft)?;
                self.shutdown();
                self.reset(None);
                self.view.settings = self.store.preferences()?;
                self.view.source = if self.view.settings.demo && self.view.settings.current().vision
                {
                    Source::Sample { panel: 'A' }
                } else {
                    Source::None
                };
            }
            Action::Remove { provider } => {
                self.store.remove(provider)?;
                let active = self.view.settings.provider == provider && !self.view.settings.demo;
                if active || self.check.is_some() {
                    self.shutdown();
                    self.reset(None);
                    self.view.source = Source::None;
                }
                self.view.settings = self.store.preferences()?;
            }
            Action::Shortcut { enter } => {
                self.store.shortcut(enter)?;
                self.view.settings.enter_send = enter;
            }
        }
        self.publish();
        Ok(())
    }

    fn submit(&mut self, text: String, retry: bool) -> Result<(), String> {
        if self.active.is_some() {
            return Err("请等待或停止当前回答".into());
        }
        let text = text.trim();
        if text.is_empty() || text.chars().count() > 8000 {
            return Err("请输入 1 到 8000 个字符".into());
        }
        if !self.view.settings.ready() {
            return Err("请先在设置中填写 API Key 或开启离线演示".into());
        }
        if self.view.source.closed() {
            self.tick();
            return Err("请重新选择游戏窗口".into());
        }
        self.seq += 1;
        let id = format!("q{}", self.seq);
        self.ensure_core()?
            .send(json!({"type":"message.submit","messageId":id,"text":text}))?;
        if self.view.notice.is_some() {
            self.view.turns.clear();
        }
        if retry {
            self.view.turns.pop();
        }
        self.active = Some(Instant::now());
        self.view.notice = None;
        self.view.turns.push(Turn {
            id,
            question: text.into(),
            phase: "waiting",
            requested: false,
            answer: None,
            error: None,
            capture_error: None,
            metrics: None,
        });
        Ok(())
    }

    pub fn test(&mut self, draft: Draft) -> Result<(u64, mpsc::Receiver<Value>), String> {
        if self.check.is_some() {
            return Err("正在测试连接".into());
        }
        let profile = self.store.resolve(draft)?;
        self.seq += 1;
        let id = self.seq;
        let (tx, rx) = mpsc::channel();
        self.ensure_core()?
            .send(json!({"type":"settings.test","id":id,"profile":profile}))?;
        self.check = Some((id, tx));
        Ok((id, rx))
    }

    pub fn test_timeout(&mut self, id: u64) {
        if self.check.as_ref().is_some_and(|(n, _)| *n == id) {
            self.check = None;
        }
    }

    fn matches(&self, id: &str) -> bool {
        self.active.is_some() && self.view.turns.last().is_some_and(|t| t.id == id)
    }

    fn receive(&mut self, event: Value) {
        let kind = event["type"].as_str().unwrap_or_default();
        if kind == "settings.result" {
            if self
                .check
                .as_ref()
                .is_some_and(|(id, _)| event["id"] == *id)
            {
                let (_, tx) = self.check.take().unwrap();
                let _ = tx.send(event["result"].clone());
            }
            return;
        }
        let id = event["messageId"].as_str().unwrap_or_default();
        if !self.matches(id) {
            return;
        }
        if self.view.source.closed() {
            self.tick();
            return;
        }
        let turn = self.view.turns.last_mut().unwrap();
        match kind {
            "tool.request" if event["name"] == "capture_screen" && !turn.requested => {
                let Some(call) = event["callId"].as_str() else {
                    return;
                };
                turn.requested = true;
                turn.phase = "capturing";
                let (weak, source) = (self.weak.clone(), self.view.source.clone());
                let (id, call) = (id.to_owned(), call.to_owned());
                thread::spawn(move || {
                    let Some(shared) = weak.upgrade() else { return };
                    if !shared.lock().unwrap().matches(&id) {
                        return;
                    }
                    let frame = source.frame();
                    let mut host = shared.lock().unwrap();
                    if !host.matches(&id) {
                        return;
                    }
                    if source.closed() {
                        host.tick();
                        return;
                    }
                    let mut result = json!({"type":"tool.result","messageId":id,"callId":call});
                    let turn = host.view.turns.last_mut().unwrap();
                    match frame {
                        Ok(image) => {
                            result["image"] = image;
                            turn.phase = "reading";
                        }
                        Err(reason) => {
                            result["error"] = json!(reason);
                            turn.capture_error = Some(reason.into());
                            turn.phase = "waiting";
                        }
                    }
                    if let Some(core) = &host.core {
                        let _ = core.send(result);
                    }
                    host.publish();
                });
            }
            "reply.final" | "reply.error" | "reply.cancelled" | "protocol.error" => {
                self.active = None;
                if let Some(metrics) = event.get("metrics") {
                    turn.metrics = Some(metrics.clone());
                }
                if kind == "reply.final" && event["text"].is_string() {
                    turn.phase = "done";
                    turn.answer = event["text"].as_str().map(str::to_owned);
                } else if kind == "reply.cancelled" {
                    turn.phase = "stopped";
                } else {
                    turn.phase = "error";
                    turn.error = Some(event["error"].as_str().unwrap_or("回答失败，请重试").into());
                }
            }
            _ => return,
        }
        self.publish();
    }
}

#[test]
fn crashed_process_does_not_replay_or_duplicate() {
    let host = Host::create(
        Store::open(std::path::Path::new(":memory:")).unwrap(),
        |_| {},
    )
    .unwrap();
    {
        let mut h = host.lock().unwrap();
        h.submit("这件换吗？".into(), false).unwrap();
        h.core.as_mut().unwrap().terminate();
    }
    let start = Instant::now();
    loop {
        {
            let mut h = host.lock().unwrap();
            if h.active.is_none() {
                assert!(h.core.is_none());
                assert_eq!(h.view.turns.len(), 1);
                assert_eq!(h.view.turns[0].phase, "error");
                let id = h.view.turns[0].id.clone();
                h.action(Action::Retry { id }).unwrap();
                h.receive(json!({"type":"reply.final","messageId":"q1","text":"stale"}));
                assert!(h.view.turns[0].answer.is_none());
                break;
            }
        }
        assert!(start.elapsed() < Duration::from_secs(8));
        thread::sleep(Duration::from_millis(30));
    }
    loop {
        {
            let h = host.lock().unwrap();
            if h.active.is_none() {
                assert_eq!(h.view.turns.len(), 1);
                assert!(h.view.turns[0].answer.as_ref().unwrap().contains("青岩"));
                break;
            }
        }
        assert!(start.elapsed() < Duration::from_secs(15));
        thread::sleep(Duration::from_millis(30));
    }
}
