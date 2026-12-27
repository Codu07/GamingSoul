use base64::{engine::general_purpose::STANDARD, Engine};
use image::{codecs::jpeg::JpegEncoder, ExtendedColorType};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    sync::{mpsc, OnceLock},
    time::{Duration, Instant},
};
use windows::{
    core::{factory, Interface, BOOL},
    Foundation::TypedEventHandler,
    Graphics::{
        Capture::*,
        DirectX::{Direct3D11::IDirect3DDevice, DirectXPixelFormat},
    },
    Win32::{
        Foundation::{HMODULE, HWND, LPARAM},
        Graphics::{
            Direct3D::{D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_WARP},
            Direct3D11::*,
            Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED},
            Dxgi::IDXGIDevice,
        },
        System::WinRT::{
            Direct3D11::*, Graphics::Capture::IGraphicsCaptureItemInterop, RoInitialize,
            RoUninitialize, RO_INIT_MULTITHREADED,
        },
        UI::WindowsAndMessaging::*,
    },
};

#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Source {
    None,
    #[cfg(test)]
    Sample {
        panel: char,
    },
    Window {
        id: isize,
        pid: u32,
        title: String,
    },
}

const CLOSED: &str = "游戏窗口已关闭，请重新选择窗口";
const UNAVAILABLE: &str = "无法捕获该窗口，请检查系统录屏权限或改用窗口化模式";

fn owner(hwnd: HWND) -> u32 {
    let mut pid = 0;
    unsafe {
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
    }
    pid
}

fn visible(hwnd: HWND) -> bool {
    unsafe {
        let mut cloaked = 0u32;
        let _ = DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, (&mut cloaked as *mut u32).cast(), 4);
        IsWindowVisible(hwnd).as_bool() && cloaked == 0
    }
}

pub fn windows() -> Result<Vec<Source>, String> {
    unsafe extern "system" fn collect(hwnd: HWND, data: LPARAM) -> BOOL {
        let pid = owner(hwnd);
        if pid != 0
            && pid != std::process::id()
            && visible(hwnd)
            && GetWindowLongW(hwnd, GWL_EXSTYLE) as u32 & WS_EX_TOOLWINDOW.0 == 0
        {
            let mut buf = [0u16; 512];
            let n = GetWindowTextW(hwnd, &mut buf);
            if n > 0 {
                let title = String::from_utf16_lossy(&buf[..n as usize]);
                let list = &mut *(data.0 as *mut Vec<Source>);
                list.push(Source::Window {
                    id: hwnd.0 as isize,
                    pid,
                    title,
                });
            }
        }
        BOOL(1)
    }
    let mut list = Vec::<Source>::new();
    // EnumWindows invokes the callback synchronously on this thread.
    unsafe { EnumWindows(Some(collect), LPARAM(&mut list as *mut _ as isize)) }
        .map_err(|_| "无法列出窗口，请重试")?;
    Ok(list)
}

impl Source {
    pub fn validate(self) -> Result<Self, String> {
        match self {
            Self::Window { id, pid, .. } => windows()?
                .into_iter()
                .find(|w| matches!(w, Self::Window { id: i, pid: p, .. } if *i == id && *p == pid))
                .ok_or_else(|| CLOSED.into()),
            Self::None => Ok(self),
            #[cfg(test)]
            Self::Sample { .. } => Ok(self),
        }
    }

    pub fn closed(&self) -> bool {
        matches!(self, Self::Window { id, pid, .. } if owner(HWND(*id as _)) != *pid)
    }

    pub fn frame(&self) -> Result<Value, &'static str> {
        match self {
            Self::None => Err("尚未选择游戏窗口，请选择窗口或口述装备属性"),
            #[cfg(test)]
            Self::Sample { panel } => {
                let data: &[u8] = match panel {
                    'A' => include_bytes!("../../fixtures/A.png"),
                    'B' => include_bytes!("../../fixtures/B.png"),
                    'C' => include_bytes!("../../fixtures/C.png"),
                    _ => return Err("样图不可用"),
                };
                Ok(json!({"mimeType":"image/png","data":STANDARD.encode(data)}))
            }
            Self::Window { id, .. } => {
                let hwnd = HWND(*id as _);
                self.check(hwnd)?;
                let (pixels, width, height) = capture_once(self.clone())?;
                self.check(hwnd)?;
                encode(&pixels, width, height)
            }
        }
    }

    fn check(&self, hwnd: HWND) -> Result<(), &'static str> {
        if self.closed() {
            return Err(CLOSED);
        }
        if unsafe { IsIconic(hwnd) }.as_bool() {
            return Err("窗口已最小化，请还原游戏后重新提问");
        }
        if !visible(hwnd) {
            return Err("窗口不可见，请将游戏移回当前桌面");
        }
        Ok(())
    }
}

type Pixels = (Vec<u8>, u32, u32);
struct Request {
    source: Source,
    issued: Instant,
    reply: mpsc::Sender<Result<Pixels, &'static str>>,
}

// WGC can still be releasing objects asynchronously after Close. Keep one WinRT
// apartment for the process lifetime, but no frame pool, texture or session between requests.
fn capture_once(source: Source) -> Result<Pixels, &'static str> {
    static WORKER: OnceLock<mpsc::SyncSender<Request>> = OnceLock::new();
    let worker = WORKER.get_or_init(|| {
        let (tx, requests) = mpsc::sync_channel::<Request>(1);
        std::thread::spawn(move || {
            if unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.is_err() {
                return;
            }
            for req in requests {
                let Source::Window { id, .. } = req.source else {
                    continue;
                };
                let hwnd = HWND(id as _);
                if req.issued.elapsed() > Duration::from_millis(500) {
                    let _ = req.reply.send(Err("截图超时，请重新提问"));
                    continue;
                }
                let result = req
                    .source
                    .check(hwnd)
                    .and_then(|()| unsafe { read_window(hwnd) }.map_err(|_| UNAVAILABLE));
                let _ = req.reply.send(result);
            }
            unsafe {
                RoUninitialize();
            }
        });
        tx
    });
    let (reply, rx) = mpsc::channel();
    worker
        .try_send(Request {
            source,
            issued: Instant::now(),
            reply,
        })
        .map_err(|_| UNAVAILABLE)?;
    rx.recv_timeout(Duration::from_millis(3200))
        .map_err(|_| "截图超时，请重新提问")?
}

// Target only the selected HWND. Never fall back to copying the desktop or foreground window.
unsafe fn read_window(hwnd: HWND) -> windows::core::Result<(Vec<u8>, u32, u32)> {
    let factory = factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()?;
    let item: GraphicsCaptureItem = factory.CreateForWindow(hwnd)?;
    let size = item.Size()?;
    let (mut device, mut context) = (None, None);
    let mut create = |driver| {
        D3D11CreateDevice(
            None,
            driver,
            HMODULE::default(),
            D3D11_CREATE_DEVICE_BGRA_SUPPORT,
            None,
            D3D11_SDK_VERSION,
            Some(&mut device),
            None,
            Some(&mut context),
        )
    };
    create(D3D_DRIVER_TYPE_HARDWARE).or_else(|_| create(D3D_DRIVER_TYPE_WARP))?;
    let device = device.unwrap();
    let context = context.unwrap();
    let dxgi: IDXGIDevice = device.cast()?;
    let rt: IDirect3DDevice = CreateDirect3D11DeviceFromDXGIDevice(&dxgi)?.cast()?;
    let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
        &rt,
        DirectXPixelFormat::B8G8R8A8UIntNormalized,
        1,
        size,
    )?;
    let session = pool.CreateCaptureSession(&item)?;
    let _ = session.SetIsCursorCaptureEnabled(false);
    let (tx, rx) = mpsc::sync_channel(1);
    let token = pool.FrameArrived(&TypedEventHandler::new(move |_, _| {
        let _ = tx.try_send(());
        Ok(())
    }))?;
    let result = (|| {
        session.StartCapture()?;
        rx.recv_timeout(Duration::from_millis(1800))
            .map_err(|_| windows::core::Error::empty())?;
        let frame = pool.TryGetNextFrame()?;
        let actual = frame.ContentSize()?;
        let surface: IDirect3DDxgiInterfaceAccess = frame.Surface()?.cast()?;
        let texture: ID3D11Texture2D = surface.GetInterface()?;
        let mut desc = D3D11_TEXTURE2D_DESC::default();
        texture.GetDesc(&mut desc);
        if actual.Width != desc.Width as i32
            || actual.Height != desc.Height as i32
            || desc.Width as u64 * desc.Height as u64 > 34_000_000
        {
            return Err(windows::core::Error::empty());
        }
        desc.Usage = D3D11_USAGE_STAGING;
        desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
        desc.BindFlags = 0;
        desc.MiscFlags = 0;
        let mut staging = None;
        device.CreateTexture2D(&desc, None, Some(&mut staging))?;
        let staging = staging.unwrap();
        context.CopyResource(&staging, &texture);
        let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
        context.Map(&staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))?;
        let mut rgb = Vec::with_capacity((desc.Width * desc.Height * 3) as usize);
        // RowPitch includes padding. The mapped texture is BGRA; JPEG takes RGB.
        for y in 0..desc.Height as usize {
            let row = mapped.pData.cast::<u8>().add(y * mapped.RowPitch as usize);
            for p in std::slice::from_raw_parts(row, desc.Width as usize * 4).chunks_exact(4) {
                rgb.extend_from_slice(&[p[2], p[1], p[0]]);
            }
        }
        context.Unmap(&staging, 0);
        Ok((rgb, desc.Width, desc.Height))
    })();
    let _ = pool.RemoveFrameArrived(token);
    let _ = session.Close();
    let _ = pool.Close();
    result
}

fn encode(rgb: &[u8], width: u32, height: u32) -> Result<Value, &'static str> {
    if width < 320 || height < 180 {
        return Err("画面过小，请放大游戏窗口后重试");
    }
    // Ignore window chrome when checking for black frames from protected/fullscreen games.
    if !rgb
        .chunks_exact((width * 3) as usize)
        .skip(height as usize / 8)
        .take(3 * height as usize / 4)
        .any(|row| {
            row[width as usize / 4..row.len() - width as usize / 4]
                .iter()
                .any(|x| *x > 16)
        })
    {
        return Err("捕获到黑屏，请切换窗口化或无边框模式后重试");
    }
    for quality in [90, 75, 55] {
        let mut bytes = Vec::new();
        JpegEncoder::new_with_quality(&mut bytes, quality)
            .encode(rgb, width, height, ExtendedColorType::Rgb8)
            .map_err(|_| "游戏画面编码失败")?;
        if bytes.len() <= 6_000_000 {
            return Ok(json!({"mimeType":"image/jpeg","data":STANDARD.encode(bytes)}));
        }
    }
    Err("画面文件过大，请降低游戏分辨率后重试")
}

#[test]
fn black_or_tiny_frames_are_rejected() {
    assert!(encode(&vec![124; 960 * 540 * 3], 960, 540).is_ok());
    let black = vec![0; 640 * 360 * 3];
    assert!(encode(&black, 640, 360).unwrap_err().contains("黑屏"));
    assert!(encode(&[], 150, 90).unwrap_err().contains("过小"));
}
