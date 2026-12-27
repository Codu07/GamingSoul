use super::*;
use host::Turn;
use settings::Provider;
use std::{path::Path, time::Instant};
mod window;

fn unconfigured() -> Shared {
    Host::create(Store::open(Path::new(":memory:")).unwrap(), |_| {}).unwrap()
}

pub(crate) fn start() -> Shared {
    let host = unconfigured();
    let mut draft = host.lock().unwrap().view.settings.draft();
    host.lock().unwrap().entry = "test/desktop-sidecar.ts";
    draft.key = "local-mock-deepseek".into();
    apply(&host, Action::Save { draft });
    host
}

#[test]
fn fresh_install_requires_key_and_never_auto_selects_a_window() {
    let host = unconfigured();
    let mut h = host.lock().unwrap();
    assert!(!h.view.settings.ready());
    assert!(matches!(h.view.source, Source::None));
    assert!(h
        .action(Action::Submit {
            text: "你好".into()
        })
        .unwrap_err()
        .contains("API Key"));
    let draft = h.view.settings.draft();
    assert!(h.test(draft).is_err());
    assert!(h.view.turns.is_empty());
}

fn apply(host: &Shared, action: Action) {
    host.lock().unwrap().action(action).unwrap()
}

fn submit(host: &Shared, text: &str) {
    apply(host, Action::Submit { text: text.into() });
}

fn wait(host: &Shared) -> Turn {
    let start = Instant::now();
    loop {
        let turn = host.lock().unwrap().view.turns.last().unwrap().clone();
        if matches!(turn.phase, "done" | "stopped" | "error") {
            return turn;
        }
        assert!(
            start.elapsed() < Duration::from_secs(125),
            "response timed out"
        );
        thread::sleep(Duration::from_millis(20));
    }
}

fn ask(host: &Shared, text: &str) -> Turn {
    submit(host, text);
    let turn = wait(host);
    assert_eq!(turn.phase, "done", "{:?}", turn.error);
    turn
}

#[test]
fn settings_survive_restart_without_exposing_a_removed_key() {
    let path = std::env::temp_dir().join(format!(
        "gaming-soul-{}-settings.sqlite3",
        std::process::id()
    ));
    let mut db = Store::open(&path).unwrap();
    let mut p = db.preferences().unwrap().draft();
    p.provider = Provider::Kimi;
    p.model = "my-text-model".into();
    p.key = "test-key-1".into();
    p.vision = false;
    db.save(p).unwrap();
    db.shortcut(false).unwrap();
    let mut p = db.preferences().unwrap().draft();
    assert_eq!(
        db.resolve(db.preferences().unwrap().draft()).unwrap().key,
        "test-key-1"
    );
    p.key = "test-key-2".into();
    db.save(p).unwrap();
    drop(db);
    // Reproduce an earlier installation with a saved key and offline mode selected.
    let legacy = rusqlite::Connection::open(&path).unwrap();
    legacy
        .execute(
            "ALTER TABLE app ADD COLUMN demo INTEGER NOT NULL DEFAULT 1",
            [],
        )
        .unwrap();
    drop(legacy);
    let db = Store::open(&path).unwrap();
    let prefs = db.preferences().unwrap();
    assert!(
        prefs.kimi.has_key && !prefs.deepseek.has_key && !prefs.enter_send && !prefs.kimi.vision
    );
    assert_eq!(prefs.kimi.model, "my-text-model");
    assert!(!serde_json::to_string(&prefs).unwrap().contains("test-key"));
    assert!(!String::from_utf8_lossy(&std::fs::read(&path).unwrap()).contains("test-key"));
    assert_eq!(db.resolve(prefs.draft()).unwrap().key, "test-key-2");
    db.remove(Provider::Kimi).unwrap();
    drop(db);
    let host = Host::create(Store::open(&path).unwrap(), |_| {}).unwrap();
    assert!(!host.lock().unwrap().view.settings.ready());
    assert!(host
        .lock()
        .unwrap()
        .action(Action::Submit {
            text: "不得发送".into()
        })
        .is_err());
    drop(host);
    std::fs::remove_file(path).unwrap();
}

#[test]
fn cancellation_reset_and_probe_are_isolated() {
    let host = start();
    submit(&host, "这件换吗？");
    apply(&host, Action::Stop);
    assert_eq!(
        ask(&host, "今天优先生存").answer.unwrap(),
        "记住了，今天优先生存。"
    );
    let draft = host.lock().unwrap().view.settings.draft();
    let (_, rx) = host.lock().unwrap().test(draft).unwrap();
    let result = rx.recv_timeout(Duration::from_secs(15)).unwrap();
    assert_eq!(result["vision"], true);
    let t = ask(&host, "刚才我想优先什么？");
    assert!(t.answer.unwrap().contains("生存"));
    assert_eq!(t.metrics.unwrap()["imagesSent"], 0);
    let snapshot = host.lock().unwrap().view.clone();
    assert_eq!(snapshot.turns.len(), 3);
    assert_eq!(snapshot.turns[0].phase, "stopped");
    apply(&host, Action::End);
    assert!(ask(&host, "刚才我想优先什么？")
        .answer
        .unwrap()
        .contains("还没有"));
    apply(
        &host,
        Action::Select {
            source: Source::None,
        },
    );
    let t = ask(&host, "这件换吗？");
    assert!(t.capture_error.unwrap().contains("尚未选择"));
    assert_eq!(t.metrics.unwrap()["imagesSent"], 0);
}

const SCRIPT: [(&str, char, i32); 6] = [
    ("今天我想玩稳一点。", 'A', 0),
    ("暴击率和暴击伤害有什么区别？", 'A', 0),
    ("这件换吗？", 'A', 1),
    ("那我只刷小怪呢？", 'A', 0),
    ("再看这件，还是求稳。", 'B', 1),
    ("现在这件呢？", 'C', 1),
];

fn script(host: &Shared, mut prepare: impl FnMut(char)) {
    let mut prior = 0;
    for (text, panel, count) in SCRIPT {
        if panel == 'C' {
            apply(host, Action::End);
            prior = 0;
        }
        prepare(panel);
        let t = ask(host, text);
        let m = t.metrics.unwrap();
        println!("{} {} {} {}", t.id, text, t.answer.unwrap(), m);
        assert_eq!(m["captures"], count, "{text} {:?}", t.capture_error);
        assert_eq!(m["finalReplies"], 1);
        assert_eq!(
            m["imagesSent"],
            prior * m["requests"].as_i64().unwrap() + count as i64
        );
        prior += count as i64;
    }
}

#[test]
fn sample_script() {
    let host = start();
    script(&host, |panel| {
        apply(
            &host,
            Action::Select {
                source: Source::Sample { panel },
            },
        )
    });
}

#[test]
#[ignore = "uses the real DeepSeek account and sends project samples, incurs charges"]
fn live_deepseek() {
    let host = unconfigured();
    let keys: serde_json::Value = serde_json::from_slice(
        &std::fs::read("../config/keys.local.json").expect("missing CLI test key"),
    )
    .unwrap();
    let mut profile = host.lock().unwrap().view.settings.draft();
    profile.key = keys["deepseek"].as_str().expect("no test key").to_owned();
    apply(&host, Action::Save { draft: profile });
    let draft = host.lock().unwrap().view.settings.draft();
    let (_, rx) = host.lock().unwrap().test(draft).unwrap();
    let result = rx.recv_timeout(Duration::from_secs(70)).unwrap();
    println!("DeepSeek test {result}");
    assert_eq!(result["connected"], true);
    script(&host, |panel| {
        apply(
            &host,
            Action::Select {
                source: Source::Sample { panel },
            },
        )
    });
    assert_eq!(result["vision"], true);
}
