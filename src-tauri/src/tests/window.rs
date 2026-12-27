// Only capture a child we launched ourselves. No desktop, game or third-party service is needed.
use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use std::{
    io::{Read, Write},
    process::{Child, Command, Stdio},
};
use windows::{
    core::w,
    Win32::{
        Foundation::{HWND, LPARAM, LRESULT, WPARAM},
        Graphics::Gdi::CreateBitmap,
        UI::WindowsAndMessaging::*,
    },
};

struct Panel(Child);

impl Drop for Panel {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn show_panel(picture: HWND, input: &[u8]) {
    let mut png = png::Decoder::new(input).read_info().unwrap();
    let mut pixels = vec![0; png.output_buffer_size()];
    let frame = png.next_frame(&mut pixels).unwrap();
    let bitmap = pixels
        .chunks_exact(frame.color_type.samples())
        .flat_map(|p| [p[2], p[1], p[0], 0])
        .collect::<Vec<_>>();
    unsafe {
        let image = CreateBitmap(
            frame.width as i32,
            frame.height as i32,
            1,
            32,
            Some(bitmap.as_ptr().cast()),
        );
        SendMessageW(picture, STM_SETIMAGE, None, Some(LPARAM(image.0 as isize)));
    }
}

#[test]
#[ignore = "child fixture for capture_fixture"]
fn panel() {
    let Ok(mode) = std::env::var("GAMING_SOUL_TEST_PANEL") else {
        return;
    };
    let style = if mode == "borderless" {
        WS_POPUP
    } else {
        WS_OVERLAPPEDWINDOW
    };
    // A native STATIC child with SS_BITMAP. Its parent owns the caption and window state.
    unsafe {
        let class = w!("GamingSoulFixture");
        unsafe extern "system" fn proc(hwnd: HWND, msg: u32, w: WPARAM, l: LPARAM) -> LRESULT {
            DefWindowProcW(hwnd, msg, w, l)
        }
        let wc = WNDCLASSW {
            lpszClassName: class,
            lpfnWndProc: Some(proc),
            ..Default::default()
        };
        assert_ne!(RegisterClassW(&wc), 0);
        let h = CreateWindowExW(
            WS_EX_APPWINDOW,
            class,
            w!("Gaming Soul Test Panel"),
            style,
            60,
            60,
            960,
            540,
            None,
            None,
            None,
            None,
        )
        .unwrap();
        let picture = CreateWindowExW(
            WINDOW_EX_STYLE::default(),
            w!("STATIC"),
            None,
            WS_VISIBLE | WS_CHILD | WINDOW_STYLE(0x0e),
            0,
            0,
            960,
            540,
            Some(h),
            None,
            None,
            None,
        )
        .unwrap();
        show_panel(picture, include_bytes!("../../../fixtures/A.png"));
        let _ = ShowWindow(h, SW_SHOWNOACTIVATE);
        let (tx, rx) = std::sync::mpsc::channel();
        thread::spawn(move || {
            let mut command = [0u8];
            while std::io::stdin().read_exact(&mut command).is_ok() {
                if tx.send(command[0]).is_err() {
                    break;
                }
            }
        });
        let mut message = MSG::default();
        loop {
            if PeekMessageW(&mut message, None, 0, 0, PM_REMOVE).as_bool() {
                DispatchMessageW(&message);
            }
            match rx.recv_timeout(Duration::from_millis(10)) {
                Ok(b'B') => show_panel(picture, include_bytes!("../../../fixtures/B.png")),
                Ok(b'M') => {
                    let _ = ShowWindow(h, SW_MINIMIZE);
                    assert!(IsIconic(h).as_bool());
                }
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
                _ => {}
            }
        }
        DestroyWindow(h).unwrap();
    }
}

#[test]
#[ignore = "opens two test windows, requires an interactive Windows session"]
fn capture_fixture() {
    for mode in ["windowed", "borderless"] {
        let mut panel = Panel(
            Command::new(std::env::current_exe().unwrap())
                .args([
                    "tests::window::panel",
                    "--exact",
                    "--ignored",
                    "--nocapture",
                ])
                .env("GAMING_SOUL_TEST_PANEL", mode)
                .stdin(Stdio::piped())
                .spawn()
                .unwrap(),
        );
        let child = &mut panel.0;
        let start = Instant::now();
        let source = loop {
            if let Some(source) = capture::windows().unwrap().into_iter().find(|s| {
                matches!(s, Source::Window {pid,title,..}
                        if *pid == child.id() && title == "Gaming Soul Test Panel")
            }) {
                break source;
            }
            assert!(
                start.elapsed() < Duration::from_secs(5),
                "test window did not appear"
            );
            thread::sleep(Duration::from_millis(50));
        };
        thread::sleep(Duration::from_millis(300));
        let frame = source.frame().unwrap();
        assert_eq!(frame["mimeType"], "image/jpeg");
        let jpeg = STANDARD.decode(frame["data"].as_str().unwrap()).unwrap();
        let rgb = image::load_from_memory(&jpeg).unwrap().into_rgb8();
        println!("{mode}: {:?}, {} bytes", rgb.dimensions(), jpeg.len());
        // The left equipment card is blue and the right one is brown.
        let left = rgb.get_pixel(rgb.width() / 4, rgb.height() / 2);
        let right = rgb.get_pixel(rgb.width() * 3 / 4, rgb.height() / 2);
        assert!(
            left[2] > left[0] && right[0] > right[2],
            "unexpected pixels {left:?}, {right:?}"
        );
        let host = start_host(&source);
        let general = ask(&host, "暴击率和暴击伤害有什么区别？").metrics.unwrap();
        assert_eq!(general["captures"], 0);
        assert_eq!(general["imagesSent"], 0);
        let t = ask(&host, "这件换吗？");
        assert_eq!(t.metrics.unwrap()["captures"], 1, "{:?}", t.capture_error);
        assert_eq!(
            ask(&host, "那我只刷小怪呢？").metrics.unwrap()["captures"],
            0
        );
        child.stdin.as_mut().unwrap().write_all(b"B").unwrap();
        thread::sleep(Duration::from_millis(400));
        let changed = ask(&host, "再看这件，还是求稳。").metrics.unwrap();
        assert_eq!(changed["captures"], 1);
        assert_eq!(changed["imagesSent"], 3);
        child.stdin.as_mut().unwrap().write_all(b"M").unwrap();
        thread::sleep(Duration::from_millis(400));
        let t = ask(&host, "再看这件");
        assert_eq!(t.metrics.unwrap()["captures"], 0);
        assert!(t.capture_error.unwrap().contains("最小化"));
        assert!(ask(&host, "生命更多，想稳一点").answer.is_some());
        drop(panel);
        let mut h = host.lock().unwrap();
        h.tick();
        assert!(
            h.view.turns.is_empty() && h.view.notice.as_deref().unwrap().contains("窗口已关闭")
        );
    }
}

fn start_host(source: &Source) -> Shared {
    let host = start();
    apply(
        &host,
        Action::Select {
            source: source.clone(),
        },
    );
    host
}
