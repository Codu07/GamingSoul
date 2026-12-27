use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::path::Path;
use windows::Win32::{
    Foundation::{LocalFree, HLOCAL},
    Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    },
};

const DB_ERROR: &str = "无法读写本机设置，请检查应用数据目录";
const KEY_ERROR: &str = "无法使用当前 Windows 账户解密，请重新填写或移除 API Key";

#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Provider {
    Deepseek,
    Kimi,
}

impl Provider {
    fn name(self) -> &'static str {
        match self {
            Self::Deepseek => "deepseek",
            Self::Kimi => "kimi",
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    pub model: String,
    pub vision: bool,
    pub has_key: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preferences {
    pub provider: Provider,
    pub demo: bool,
    pub deepseek: Profile,
    pub kimi: Profile,
    pub enter_send: bool,
}

impl Preferences {
    pub fn current(&self) -> &Profile {
        match self.provider {
            Provider::Deepseek => &self.deepseek,
            Provider::Kimi => &self.kimi,
        }
    }

    pub fn ready(&self) -> bool {
        self.demo || self.current().has_key
    }

    pub fn draft(&self) -> Draft {
        Draft {
            provider: self.provider,
            model: self.current().model.clone(),
            vision: self.current().vision,
            demo: self.demo,
            key: String::new(),
        }
    }
}

// A credential is only accepted as command input or sent to the child's private stdin.
// Snapshots and Tauri events use Preferences, never Draft.
#[derive(Deserialize, Serialize)]
pub struct Draft {
    pub provider: Provider,
    pub model: String,
    pub vision: bool,
    pub demo: bool,
    #[serde(default)]
    pub key: String,
}

pub struct Store(Connection);

impl Store {
    pub fn open(path: &Path) -> rusqlite::Result<Self> {
        let db = Connection::open(path)?;
        db.execute_batch("
            PRAGMA secure_delete=ON;
            CREATE TABLE IF NOT EXISTS model (
                provider TEXT PRIMARY KEY, model TEXT NOT NULL, vision INTEGER NOT NULL, secret BLOB
            );
            CREATE TABLE IF NOT EXISTS app (
                id INTEGER PRIMARY KEY CHECK(id=1), provider TEXT NOT NULL, demo INTEGER NOT NULL, enter_send INTEGER NOT NULL
            );
            INSERT OR IGNORE INTO app VALUES (1, 'deepseek', 1, 1);
        ")?;
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../../config/models.json")).unwrap();
        for provider in ["deepseek", "kimi"] {
            let model = config["providers"][provider]["model"].as_str().unwrap();
            db.execute(
                "INSERT OR IGNORE INTO model VALUES (?1, ?2, 1, NULL)",
                [provider, model],
            )?;
        }
        Ok(Self(db))
    }

    pub fn preferences(&self) -> Result<Preferences, String> {
        let profile = |p: &str| {
            self.0.query_row(
                "SELECT model, vision, secret IS NOT NULL FROM model WHERE provider=?1",
                [p],
                |row| {
                    Ok(Profile {
                        model: row.get(0)?,
                        vision: row.get(1)?,
                        has_key: row.get(2)?,
                    })
                },
            )
        };
        self.0
            .query_row(
                "SELECT provider, demo, enter_send FROM app WHERE id=1",
                [],
                |row| {
                    Ok(Preferences {
                        provider: if row.get::<_, String>(0)? == "kimi" {
                            Provider::Kimi
                        } else {
                            Provider::Deepseek
                        },
                        demo: row.get(1)?,
                        enter_send: row.get(2)?,
                        deepseek: profile("deepseek")?,
                        kimi: profile("kimi")?,
                    })
                },
            )
            .map_err(|_| DB_ERROR.into())
    }

    pub fn resolve(&self, mut draft: Draft) -> Result<Draft, String> {
        draft.model = draft.model.trim().to_owned();
        if draft.model.is_empty()
            || draft.model.len() > 128
            || !draft
                .model
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"-_.:/".contains(&c))
        {
            return Err("请填写有效的模型 ID".into());
        }
        draft.key = draft.key.trim().to_owned();
        if draft.demo {
            draft.key.clear();
        } else if draft.key.is_empty() {
            let encrypted: Option<Vec<u8>> = self
                .0
                .query_row(
                    "SELECT secret FROM model WHERE provider=?1",
                    [draft.provider.name()],
                    |r| r.get(0),
                )
                .map_err(|_| DB_ERROR)?;
            draft.key = String::from_utf8(dpapi(encrypted.ok_or("请填写 API Key")?, false)?)
                .map_err(|_| KEY_ERROR)?;
        }
        if !draft.demo
            && (draft.key.is_empty()
                || draft.key.len() > 4096
                || !draft.key.bytes().all(|c| c.is_ascii_graphic()))
        {
            return Err("请检查 API Key，密钥不能包含空格或换行".into());
        }
        Ok(draft)
    }

    pub fn save(&mut self, draft: Draft) -> Result<(), String> {
        let draft = self.resolve(draft)?;
        let secret = if draft.demo {
            None
        } else {
            Some(dpapi(draft.key.into_bytes(), true)?)
        };
        let tx = self.0.transaction().map_err(|_| DB_ERROR)?;
        tx.execute(
            "UPDATE model SET model=?1, vision=?2, secret=COALESCE(?3, secret) WHERE provider=?4",
            params![draft.model, draft.vision, secret, draft.provider.name()],
        )
        .map_err(|_| DB_ERROR)?;
        tx.execute(
            "UPDATE app SET provider=?1, demo=?2 WHERE id=1",
            params![draft.provider.name(), draft.demo],
        )
        .map_err(|_| DB_ERROR)?;
        tx.commit().map_err(|_| DB_ERROR.into())
    }

    pub fn remove(&self, provider: Provider) -> Result<(), String> {
        self.0
            .execute(
                "UPDATE model SET secret=NULL WHERE provider=?1",
                [provider.name()],
            )
            .map(|_| ())
            .map_err(|_| DB_ERROR.into())
    }

    pub fn shortcut(&self, enter: bool) -> Result<(), String> {
        self.0
            .execute("UPDATE app SET enter_send=?1 WHERE id=1", [enter])
            .map(|_| ())
            .map_err(|_| DB_ERROR.into())
    }
}

fn dpapi(mut input: Vec<u8>, protect: bool) -> Result<Vec<u8>, String> {
    let data = CRYPT_INTEGER_BLOB {
        cbData: input.len() as u32,
        pbData: input.as_mut_ptr(),
    };
    let mut out = CRYPT_INTEGER_BLOB::default();
    // The input vec lives across the call. DPAPI allocates the output with LocalAlloc.
    unsafe {
        if protect {
            CryptProtectData(
                &data,
                None,
                None,
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
            .map_err(|_| "Windows 无法加密密钥")?;
        } else {
            CryptUnprotectData(
                &data,
                None,
                None,
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
            .map_err(|_| KEY_ERROR)?;
        }
        let bytes = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
        let _ = LocalFree(Some(HLOCAL(out.pbData.cast())));
        Ok(bytes)
    }
}
