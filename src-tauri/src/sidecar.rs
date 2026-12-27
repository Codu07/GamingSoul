use serde_json::Value;
use std::{
    io::{BufRead, BufReader, Write},
    os::windows::{
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
        process::CommandExt,
    },
    path::Path,
    process::{Child, Command, Stdio},
    sync::mpsc,
    thread,
};
use windows::Win32::{
    Foundation::HANDLE,
    System::{JobObjects::*, Threading::CREATE_NO_WINDOW},
};

pub struct Sidecar {
    child: Child,
    input: mpsc::Sender<Value>,
    _job: OwnedHandle,
}

impl Sidecar {
    pub fn start(
        entry: &str,
        mut receive: impl FnMut(Option<Value>) + Send + 'static,
    ) -> Result<Self, String> {
        // M3–M5 builds can be run directly from src-tauri/target/{debug,release}.
        // Integration tests and custom Cargo target directories use the build-time project root.
        let executable = std::env::current_exe().map_err(|_| "无法定位桌面应用程序")?;
        let root = executable
            .ancestors()
            .nth(4)
            .filter(|dir| {
                dir.join("src/desktop.ts").is_file()
                    && dir.join("src-tauri/tauri.conf.json").is_file()
            })
            .unwrap_or_else(|| Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap());
        if !root.join("src/desktop.ts").is_file()
            || !root
                .join("node_modules/@earendil-works/pi-agent-core")
                .is_dir()
        {
            return Err("没有找到 Bot Core，请保留项目目录并运行 npm ci 安装依赖".into());
        }
        let mut child = Command::new("node")
            .arg(entry)
            .current_dir(root)
            .creation_flags(CREATE_NO_WINDOW.0)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| "无法启动 Bot Core，请检查 Node.js 24 和项目依赖")?;
        let job = match job_for(&child) {
            Ok(job) => job,
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("Windows 无法管理 Bot Core 进程，请重新启动应用".into());
            }
        };
        let mut stdin = child.stdin.take().unwrap();
        let stdout = BufReader::new(child.stdout.take().unwrap());
        // A multi-megabyte frame must never block the UI or hold the session lock on a full pipe.
        let (input, lines) = mpsc::channel::<Value>();
        thread::spawn(move || {
            for message in lines {
                if serde_json::to_writer(&mut stdin, &message).is_err()
                    || stdin.write_all(b"\n").is_err()
                {
                    break;
                }
            }
        });
        thread::spawn(move || {
            for line in stdout.lines() {
                let Ok(line) = line else { break };
                let Ok(event) = serde_json::from_str(&line) else {
                    break;
                };
                receive(Some(event));
            }
            receive(None);
        });
        Ok(Self {
            child,
            input,
            _job: job,
        })
    }

    pub fn send(&self, value: Value) -> Result<(), String> {
        self.input
            .send(value)
            .map_err(|_| "Bot Core 连接已断开，请重试".into())
    }

    #[cfg(test)]
    pub fn terminate(&mut self) {
        self.child.kill().unwrap();
    }
}

impl Drop for Sidecar {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

// Closing the last job handle also covers a forced exit of the desktop process.
fn job_for(child: &Child) -> windows::core::Result<OwnedHandle> {
    unsafe {
        let handle = CreateJobObjectW(None, None)?;
        let job = OwnedHandle::from_raw_handle(handle.0);
        let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        SetInformationJobObject(
            handle,
            JobObjectExtendedLimitInformation,
            (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            size_of_val(&info) as u32,
        )?;
        AssignProcessToJobObject(handle, HANDLE(child.as_raw_handle()))?;
        Ok(job)
    }
}
