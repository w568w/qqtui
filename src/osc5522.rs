use crate::media::{Clipboard, attachment};
use anyhow::{Context, Result, bail};
use base64::Engine;
use std::{
    collections::HashMap,
    io::Write,
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::sync::{mpsc, oneshot};

#[cfg(target_os = "linux")]
use std::sync::atomic::AtomicI32;

const PREFIX: &[u8] = b"\x1b]5522;";
const MAX_PACKET_BYTES: usize = 64 * 1024;
const MAX_IMAGE_BYTES: usize = 32 * 1024 * 1024;
const MAX_TEXT_BYTES: usize = 1024 * 1024;
const APP_NAME_B64: &str = "cXF0dWk="; // base64("qqtui")

#[cfg(target_os = "linux")]
static REAL_STDIN: AtomicI32 = AtomicI32::new(-1);

pub fn use_terminal_clipboard() -> bool {
    #[cfg(target_os = "linux")]
    {
        std::env::var_os("SSH_CONNECTION").is_some()
            || std::env::var_os("SSH_TTY").is_some()
            || (std::env::var_os("WAYLAND_DISPLAY").is_none()
                && std::env::var_os("DISPLAY").is_none())
    }
    #[cfg(not(target_os = "linux"))]
    {
        false
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Osc5522Packet {
    pub op: String,
    pub status: String,
    pub id: String,
    pub mime: Option<String>,
    pub pw_b64: Option<String>,
    pub primary: bool,
    pub payload: Vec<u8>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PasteOffer {
    pub pw_b64: String,
    pub mimes: Vec<String>,
    pub primary: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChosenMime {
    Image {
        mime: &'static str,
        ext: &'static str,
    },
    Text(&'static str),
}

pub fn choose_mime(mimes: &[String], allow_image: bool) -> Option<ChosenMime> {
    if allow_image {
        const IMAGES: [(&str, &str); 5] = [
            ("image/png", "png"),
            ("image/webp", "webp"),
            ("image/jpeg", "jpg"),
            ("image/gif", "gif"),
            ("image/bmp", "bmp"),
        ];
        for (mime, ext) in IMAGES {
            if mimes.iter().any(|m| m.eq_ignore_ascii_case(mime)) {
                return Some(ChosenMime::Image { mime, ext });
            }
        }
    }
    for mime in ["text/plain;charset=utf-8", "text/plain"] {
        if mimes.iter().any(|m| m.eq_ignore_ascii_case(mime)) {
            return Some(ChosenMime::Text(mime));
        }
    }
    None
}

pub fn encode_read_request(id: &str, mime: &str, pw_b64: Option<&str>, primary: bool) -> String {
    let b64 = base64::engine::general_purpose::STANDARD;
    let mut seq = format!("\x1b]5522;type=read:id={id}:name={APP_NAME_B64}");
    if primary {
        seq.push_str(":loc=primary");
    }
    if let Some(pw) = pw_b64 {
        seq.push_str(":pw=");
        seq.push_str(pw);
    }
    seq.push(';');
    seq.push_str(&b64.encode(mime.as_bytes()));
    seq.push_str("\x1b\\");
    seq
}

pub fn format_osc52(text: &str, in_tmux: bool) -> String {
    let encoded = base64::engine::general_purpose::STANDARD.encode(text.as_bytes());
    if in_tmux {
        format!("\x1bPtmux;\x1b\x1b]52;c;{encoded}\x07\x1b\\")
    } else {
        format!("\x1b]52;c;{encoded}\x07")
    }
}

pub fn osc52_copy(text: &str) -> Result<()> {
    if text.len() > 512 * 1024 {
        bail!("复制文本超过 OSC 52 上限（512 KiB）");
    }
    let sequence = format_osc52(text, std::env::var_os("TMUX").is_some());
    let mut stdout = std::io::stdout().lock();
    stdout.write_all(sequence.as_bytes())?;
    stdout.flush()?;
    Ok(())
}

pub fn parse_packet(raw: &[u8]) -> Option<Osc5522Packet> {
    let text = std::str::from_utf8(raw).ok()?;
    let (meta, payload_b64) = match text.split_once(';') {
        Some((m, p)) => (m, Some(p)),
        None => (text, None),
    };
    let b64 = base64::engine::general_purpose::STANDARD;
    let mut op = String::new();
    let mut status = String::new();
    let mut id = String::new();
    let mut mime = None;
    let mut pw_b64 = None;
    let mut primary = false;
    for part in meta.split(':') {
        let (k, v) = part.split_once('=')?;
        match k {
            "type" => op = v.to_owned(),
            "status" => status = v.to_owned(),
            "id" => id = v.to_owned(),
            "loc" => primary = v == "primary",
            "mime" => {
                let decoded = b64.decode(v).ok()?;
                mime = Some(String::from_utf8(decoded).ok()?);
            }
            "pw" if !v.is_empty() => {
                // Keep base64 verbatim so random non-UTF-8 OTP bytes are preserved.
                b64.decode(v).ok()?;
                pw_b64 = Some(v.to_owned());
            }
            _ => {}
        }
    }
    if op.is_empty() || status.is_empty() {
        return None;
    }
    let payload = match payload_b64 {
        Some(p) if !p.is_empty() => b64.decode(p).ok()?,
        _ => Vec::new(),
    };
    Some(Osc5522Packet {
        op,
        status,
        id,
        mime,
        pw_b64,
        primary,
        payload,
    })
}

enum DemuxState {
    Normal,
    Prefix(Vec<u8>),
    Capturing { payload: Vec<u8>, esc: bool },
}

pub struct Osc5522Demux {
    state: DemuxState,
}

impl Default for Osc5522Demux {
    fn default() -> Self {
        Self {
            state: DemuxState::Normal,
        }
    }
}

impl Osc5522Demux {
    pub fn has_pending_prefix(&self) -> bool {
        matches!(self.state, DemuxState::Prefix(_))
    }

    pub fn flush_prefix(&mut self, passthrough: &mut Vec<u8>) {
        if let DemuxState::Prefix(buf) = std::mem::replace(&mut self.state, DemuxState::Normal) {
            passthrough.extend_from_slice(&buf);
        }
    }

    pub fn feed(
        &mut self,
        input: &[u8],
        passthrough: &mut Vec<u8>,
        packets: &mut Vec<Osc5522Packet>,
    ) {
        for &b in input {
            self.push_byte(b, passthrough, packets);
        }
    }

    fn push_byte(&mut self, b: u8, passthrough: &mut Vec<u8>, packets: &mut Vec<Osc5522Packet>) {
        let state = std::mem::replace(&mut self.state, DemuxState::Normal);
        match state {
            DemuxState::Normal => {
                if b == PREFIX[0] {
                    self.state = DemuxState::Prefix(vec![b]);
                } else {
                    passthrough.push(b);
                }
            }
            DemuxState::Prefix(mut buf) => {
                if b == PREFIX[buf.len()] {
                    buf.push(b);
                    if buf.len() == PREFIX.len() {
                        self.state = DemuxState::Capturing {
                            payload: Vec::new(),
                            esc: false,
                        };
                    } else {
                        self.state = DemuxState::Prefix(buf);
                    }
                } else {
                    passthrough.extend_from_slice(&buf);
                    if b == PREFIX[0] {
                        self.state = DemuxState::Prefix(vec![b]);
                    } else {
                        passthrough.push(b);
                    }
                }
            }
            DemuxState::Capturing { mut payload, esc } => {
                if esc {
                    if b == b'\\' {
                        if let Some(pkt) = parse_packet(&payload) {
                            packets.push(pkt);
                        }
                        self.state = DemuxState::Normal;
                    } else {
                        passthrough.push(0x1b);
                        if b == PREFIX[0] {
                            self.state = DemuxState::Prefix(vec![b]);
                        } else {
                            passthrough.push(b);
                        }
                    }
                } else if b == 0x07 {
                    if let Some(pkt) = parse_packet(&payload) {
                        packets.push(pkt);
                    }
                    self.state = DemuxState::Normal;
                } else if b == 0x1b {
                    self.state = DemuxState::Capturing { payload, esc: true };
                } else if payload.len() < MAX_PACKET_BYTES {
                    payload.push(b);
                    self.state = DemuxState::Capturing {
                        payload,
                        esc: false,
                    };
                } else {
                    self.state = DemuxState::Normal;
                }
            }
        }
    }
}

type ReadResponse = Result<(Option<String>, Vec<u8>)>;
type SeqWriter = Arc<dyn Fn(&str) -> std::io::Result<()> + Send + Sync>;

struct PendingRead {
    mime: Option<String>,
    data: Vec<u8>,
    max_bytes: usize,
    tx: Option<oneshot::Sender<ReadResponse>>,
}

#[derive(Default)]
struct UnsolicitedOffer {
    pw_b64: Option<String>,
    primary: bool,
    listing: Vec<u8>,
}

#[derive(Clone)]
pub struct Osc5522Client {
    pending: Arc<Mutex<HashMap<String, PendingRead>>>,
    next_id: Arc<AtomicU64>,
    write_fn: SeqWriter,
}

impl Osc5522Client {
    fn new_with_writer(
        mut rx: mpsc::UnboundedReceiver<Osc5522Packet>,
        paste_tx: mpsc::UnboundedSender<PasteOffer>,
        write_fn: SeqWriter,
    ) -> Self {
        let pending: Arc<Mutex<HashMap<String, PendingRead>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let pending_bg = pending.clone();
        tokio::spawn(async move {
            let mut unsolicited: Option<UnsolicitedOffer> = None;
            while let Some(pkt) = rx.recv().await {
                if pkt.op != "read" {
                    continue;
                }
                if pkt.id.is_empty() {
                    match pkt.status.as_str() {
                        "OK" => {
                            unsolicited = Some(UnsolicitedOffer {
                                pw_b64: pkt.pw_b64,
                                primary: pkt.primary,
                                listing: Vec::new(),
                            });
                        }
                        "DATA" => {
                            if let Some(offer) = unsolicited.as_mut() {
                                if pkt.pw_b64.is_some() {
                                    offer.pw_b64 = pkt.pw_b64;
                                }
                                if pkt.mime.as_deref().is_none_or(|m| m == ".")
                                    && offer.listing.len().saturating_add(pkt.payload.len())
                                        <= MAX_PACKET_BYTES
                                {
                                    offer.listing.extend_from_slice(&pkt.payload);
                                }
                            }
                        }
                        "DONE" => {
                            if let Some(mut offer) = unsolicited.take() {
                                if pkt.pw_b64.is_some() {
                                    offer.pw_b64 = pkt.pw_b64;
                                }
                                if let Some(pw_b64) = offer.pw_b64 {
                                    let mimes = std::str::from_utf8(&offer.listing)
                                        .unwrap_or("")
                                        .split_whitespace()
                                        .map(str::to_owned)
                                        .collect::<Vec<_>>();
                                    if !mimes.is_empty() {
                                        let _ = paste_tx.send(PasteOffer {
                                            pw_b64,
                                            mimes,
                                            primary: offer.primary,
                                        });
                                    }
                                }
                            }
                        }
                        _ => {
                            unsolicited = None;
                        }
                    }
                    continue;
                }
                let mut map = pending_bg.lock().unwrap();
                match pkt.status.as_str() {
                    "OK" => {}
                    "DATA" => {
                        let mut overflowed = false;
                        if let Some(entry) = map.get_mut(&pkt.id) {
                            if entry.mime.is_none() {
                                entry.mime = pkt.mime;
                            }
                            if entry.data.len().saturating_add(pkt.payload.len()) > entry.max_bytes
                            {
                                overflowed = true;
                            } else {
                                entry.data.extend_from_slice(&pkt.payload);
                            }
                        }
                        if overflowed
                            && let Some(mut entry) = map.remove(&pkt.id)
                            && let Some(tx) = entry.tx.take()
                        {
                            let _ = tx.send(Err(anyhow::anyhow!("终端剪贴板数据超过上限")));
                        }
                    }
                    "DONE" => {
                        if let Some(mut entry) = map.remove(&pkt.id)
                            && let Some(tx) = entry.tx.take()
                        {
                            let _ = tx.send(Ok((entry.mime, entry.data)));
                        }
                    }
                    status => {
                        if let Some(mut entry) = map.remove(&pkt.id)
                            && let Some(tx) = entry.tx.take()
                        {
                            let message = match status {
                                "EPERM" => {
                                    "终端拒绝读取剪贴板（请在 Ghostty 中允许 clipboard-read）"
                                }
                                "ENOSYS" => "当前终端不支持 OSC 5522 剪贴板读取",
                                "EBUSY" => "终端剪贴板正忙，请重试",
                                _ => "读取终端剪贴板失败",
                            };
                            let _ = tx.send(Err(anyhow::anyhow!("{message} ({status})")));
                        }
                    }
                }
            }
            let mut map = pending_bg.lock().unwrap();
            for (_, mut entry) in map.drain() {
                if let Some(tx) = entry.tx.take() {
                    let _ = tx.send(Err(anyhow::anyhow!("终端剪贴板通道已关闭")));
                }
            }
        });
        Self {
            pending,
            next_id: Arc::new(AtomicU64::new(1)),
            write_fn,
        }
    }

    async fn read_mime(
        &self,
        mime: &str,
        pw_b64: Option<&str>,
        primary: bool,
        max_bytes: usize,
        timeout: Duration,
    ) -> Result<(Option<String>, Vec<u8>)> {
        let id = format!("qqtui-{}", self.next_id.fetch_add(1, Ordering::Relaxed));
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(
            id.clone(),
            PendingRead {
                mime: None,
                data: Vec::new(),
                max_bytes,
                tx: Some(tx),
            },
        );
        let seq = encode_read_request(&id, mime, pw_b64, primary);
        if let Err(err) = (self.write_fn)(&seq) {
            self.pending.lock().unwrap().remove(&id);
            return Err(err.into());
        }
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => {
                self.pending.lock().unwrap().remove(&id);
                bail!("终端剪贴板请求已取消")
            }
            Err(_) => {
                self.pending.lock().unwrap().remove(&id);
                bail!("终端未响应 OSC 5522 剪贴板请求")
            }
        }
    }

    pub async fn paste_offer(
        &self,
        cache: &Path,
        offer: &PasteOffer,
        allow_image: bool,
    ) -> Result<Option<Clipboard>> {
        let Some(chosen) = choose_mime(&offer.mimes, allow_image) else {
            if allow_image
                && offer
                    .mimes
                    .iter()
                    .any(|m| m.eq_ignore_ascii_case("text/uri-list"))
            {
                bail!("剪贴板仅包含本机文件引用（SSH 下 Ghostty 不传输文件本体）");
            }
            return Ok(None);
        };
        self.fetch_chosen(cache, chosen, Some(&offer.pw_b64), offer.primary)
            .await
            .map(Some)
    }

    pub async fn paste(&self, cache: &Path) -> Result<Clipboard> {
        let (_, raw_targets) = self
            .read_mime(".", None, false, MAX_PACKET_BYTES, Duration::from_secs(3))
            .await
            .context("读取远程终端剪贴板类型失败")?;
        let mimes = std::str::from_utf8(&raw_targets)
            .unwrap_or("")
            .split_whitespace()
            .map(str::to_owned)
            .collect::<Vec<_>>();
        if mimes.is_empty() {
            bail!("终端剪贴板为空");
        }
        let Some(chosen) = choose_mime(&mimes, true) else {
            if mimes
                .iter()
                .any(|m| m.eq_ignore_ascii_case("text/uri-list"))
            {
                bail!("剪贴板仅包含本机文件引用（SSH 下 Ghostty 不传输文件本体）");
            }
            bail!("终端剪贴板不包含支持的图片或文本格式");
        };
        self.fetch_chosen(cache, chosen, None, false).await
    }

    async fn fetch_chosen(
        &self,
        cache: &Path,
        chosen: ChosenMime,
        pw_b64: Option<&str>,
        primary: bool,
    ) -> Result<Clipboard> {
        match chosen {
            ChosenMime::Image { mime, ext } => {
                let (_, bytes) = self
                    .read_mime(
                        mime,
                        pw_b64,
                        primary,
                        MAX_IMAGE_BYTES,
                        Duration::from_secs(30),
                    )
                    .await?;
                if bytes.is_empty() {
                    bail!("终端剪贴板图片为空");
                }
                let file = cache.join(format!("clipboard-{}.{ext}", uuid::Uuid::new_v4()));
                crate::runtime::private_write(&file, bytes)?;
                Ok(Clipboard::Attachments(vec![
                    attachment(&file).await?.pin_cached(cache)?,
                ]))
            }
            ChosenMime::Text(mime) => {
                let (_, bytes) = self
                    .read_mime(
                        mime,
                        pw_b64,
                        primary,
                        MAX_TEXT_BYTES,
                        Duration::from_secs(10),
                    )
                    .await?;
                let text = String::from_utf8(bytes).context("剪贴板文本不是有效的 UTF-8")?;
                Ok(Clipboard::Text(crate::model::safe_text(&text)))
            }
        }
    }
}

pub struct Osc5522Proxy {
    pub client: Osc5522Client,
    pub paste_rx: mpsc::UnboundedReceiver<PasteOffer>,
    pub guard: Osc5522Guard,
}

pub struct Osc5522Guard {
    #[cfg(target_os = "linux")]
    _inner: LinuxPtyGuard,
}

pub struct RawModeGuard {
    #[cfg(target_os = "linux")]
    saved: Option<(std::os::fd::RawFd, nix::libc::termios)>,
}

#[cfg(target_os = "linux")]
impl Drop for RawModeGuard {
    fn drop(&mut self) {
        if let Some((fd, termios)) = self.saved.take() {
            unsafe {
                let _ = nix::libc::tcsetattr(fd, nix::libc::TCSANOW, &termios);
            }
        }
    }
}

pub fn enter_raw_mode() -> RawModeGuard {
    #[cfg(target_os = "linux")]
    {
        let fd = REAL_STDIN.load(Ordering::Acquire);
        if fd >= 0 {
            unsafe {
                let mut orig: nix::libc::termios = std::mem::zeroed();
                if nix::libc::tcgetattr(fd, &mut orig) == 0 {
                    let mut raw = orig;
                    nix::libc::cfmakeraw(&mut raw);
                    if nix::libc::tcsetattr(fd, nix::libc::TCSANOW, &raw) == 0 {
                        return RawModeGuard {
                            saved: Some((fd, orig)),
                        };
                    }
                }
            }
        }
        RawModeGuard { saved: None }
    }
    #[cfg(not(target_os = "linux"))]
    {
        RawModeGuard {}
    }
}

pub struct Mode5522Guard;

impl Drop for Mode5522Guard {
    fn drop(&mut self) {
        let mut stdout = std::io::stdout().lock();
        let _ = stdout.write_all(b"\x1b[?5522l");
        let _ = stdout.flush();
    }
}

pub fn enable_mode_5522() -> Mode5522Guard {
    let mut stdout = std::io::stdout().lock();
    let _ = stdout.write_all(b"\x1b[?5522h");
    let _ = stdout.flush();
    Mode5522Guard
}

#[cfg(target_os = "linux")]
struct LinuxPtyGuard {
    real_stdin: std::os::fd::RawFd,
    orig_termios: Option<nix::libc::termios>,
    master: std::os::fd::RawFd,
    slave: std::os::fd::RawFd,
    stop_write: std::os::fd::RawFd,
    thread: Option<std::thread::JoinHandle<()>>,
}

#[cfg(target_os = "linux")]
impl Drop for LinuxPtyGuard {
    fn drop(&mut self) {
        REAL_STDIN.store(-1, Ordering::Release);
        unsafe {
            let byte = 1u8;
            let _ = nix::libc::write(self.stop_write, &byte as *const u8 as *const _, 1);
        }
        if let Some(handle) = self.thread.take() {
            let _ = handle.join();
        }
        unsafe {
            if let Some(termios) = &self.orig_termios {
                let _ = nix::libc::tcsetattr(self.real_stdin, nix::libc::TCSANOW, termios);
            }
            let _ = nix::libc::dup2(self.real_stdin, nix::libc::STDIN_FILENO);
            let _ = nix::libc::close(self.real_stdin);
            let _ = nix::libc::close(self.master);
            let _ = nix::libc::close(self.slave);
            let _ = nix::libc::close(self.stop_write);
        }
    }
}

#[cfg(target_os = "linux")]
pub fn start_proxy() -> Option<Osc5522Proxy> {
    use nix::libc;
    use std::ffi::CStr;

    if !use_terminal_clipboard() || unsafe { libc::isatty(libc::STDIN_FILENO) } != 1 {
        return None;
    }
    let real_stdin = unsafe { libc::fcntl(libc::STDIN_FILENO, libc::F_DUPFD_CLOEXEC, 3) };
    if real_stdin < 0 {
        return None;
    }
    let orig_termios = unsafe {
        let mut t: libc::termios = std::mem::zeroed();
        (libc::tcgetattr(real_stdin, &mut t) == 0).then_some(t)
    };
    let master = unsafe { libc::posix_openpt(libc::O_RDWR | libc::O_NOCTTY | libc::O_CLOEXEC) };
    if master < 0 {
        unsafe { libc::close(real_stdin) };
        return None;
    }
    if unsafe { libc::grantpt(master) != 0 || libc::unlockpt(master) != 0 } {
        unsafe {
            libc::close(master);
            libc::close(real_stdin);
        }
        return None;
    }
    let mut name_buf = [0i8; 128];
    if unsafe { libc::ptsname_r(master, name_buf.as_mut_ptr(), name_buf.len()) } != 0 {
        unsafe {
            libc::close(master);
            libc::close(real_stdin);
        }
        return None;
    }
    let slave = unsafe {
        libc::open(
            CStr::from_ptr(name_buf.as_ptr()).as_ptr(),
            libc::O_RDWR | libc::O_NOCTTY | libc::O_CLOEXEC,
        )
    };
    if slave < 0 {
        unsafe {
            libc::close(master);
            libc::close(real_stdin);
        }
        return None;
    }
    unsafe {
        let mut termios: libc::termios = std::mem::zeroed();
        if libc::tcgetattr(slave, &mut termios) == 0 {
            libc::cfmakeraw(&mut termios);
            let _ = libc::tcsetattr(slave, libc::TCSANOW, &termios);
        }
    }
    let mut stop_fds = [-1; 2];
    if unsafe { libc::pipe2(stop_fds.as_mut_ptr(), libc::O_CLOEXEC | libc::O_NONBLOCK) } != 0 {
        unsafe {
            libc::close(slave);
            libc::close(master);
            libc::close(real_stdin);
        }
        return None;
    }
    let (stop_read, stop_write) = (stop_fds[0], stop_fds[1]);
    if unsafe { libc::dup2(slave, libc::STDIN_FILENO) } < 0 {
        unsafe {
            libc::close(stop_read);
            libc::close(stop_write);
            libc::close(slave);
            libc::close(master);
            libc::close(real_stdin);
        }
        return None;
    }
    REAL_STDIN.store(real_stdin, Ordering::Release);

    let (pkt_tx, pkt_rx) = mpsc::unbounded_channel();
    let (paste_tx, paste_rx) = mpsc::unbounded_channel();
    let thread = std::thread::spawn(move || {
        let mut demux = Osc5522Demux::default();
        let mut read_buf = [0u8; 8192];
        let mut passthrough = Vec::with_capacity(8192);
        let mut packets = Vec::new();
        loop {
            let mut fds = [
                libc::pollfd {
                    fd: real_stdin,
                    events: libc::POLLIN,
                    revents: 0,
                },
                libc::pollfd {
                    fd: stop_read,
                    events: libc::POLLIN,
                    revents: 0,
                },
            ];
            let timeout_ms = if demux.has_pending_prefix() { 15 } else { -1 };
            let ready = unsafe { libc::poll(fds.as_mut_ptr(), 2, timeout_ms) };
            if ready < 0 {
                let err = std::io::Error::last_os_error();
                if err.kind() == std::io::ErrorKind::Interrupted {
                    continue;
                }
                break;
            }
            if ready == 0 {
                demux.flush_prefix(&mut passthrough);
                if !write_all_fd(master, &passthrough) {
                    break;
                }
                passthrough.clear();
                continue;
            }
            if fds[1].revents != 0 {
                break;
            }
            if (fds[0].revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR)) != 0 {
                let n = unsafe {
                    libc::read(real_stdin, read_buf.as_mut_ptr() as *mut _, read_buf.len())
                };
                if n <= 0 {
                    if n < 0
                        && std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted
                    {
                        continue;
                    }
                    break;
                }
                demux.feed(&read_buf[..n as usize], &mut passthrough, &mut packets);
                if !passthrough.is_empty() {
                    if !write_all_fd(master, &passthrough) {
                        break;
                    }
                    passthrough.clear();
                }
                for pkt in packets.drain(..) {
                    if pkt_tx.send(pkt).is_err() {
                        break;
                    }
                }
            }
        }
        unsafe {
            let _ = libc::close(stop_read);
        }
    });

    let write_fn: SeqWriter = Arc::new(|seq: &str| {
        let mut stdout = std::io::stdout().lock();
        stdout.write_all(seq.as_bytes())?;
        stdout.flush()
    });
    let client = Osc5522Client::new_with_writer(pkt_rx, paste_tx, write_fn);
    Some(Osc5522Proxy {
        client,
        paste_rx,
        guard: Osc5522Guard {
            _inner: LinuxPtyGuard {
                real_stdin,
                orig_termios,
                master,
                slave,
                stop_write,
                thread: Some(thread),
            },
        },
    })
}

#[cfg(target_os = "linux")]
fn write_all_fd(fd: std::os::fd::RawFd, mut data: &[u8]) -> bool {
    while !data.is_empty() {
        let written = unsafe { nix::libc::write(fd, data.as_ptr() as *const _, data.len()) };
        if written < 0 {
            if std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted {
                continue;
            }
            return false;
        }
        data = &data[written as usize..];
    }
    true
}

#[cfg(not(target_os = "linux"))]
pub fn start_proxy() -> Option<Osc5522Proxy> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn demux_separates_osc5522_packets_from_normal_keys_across_chunks() {
        let mut demux = Osc5522Demux::default();
        let mut pass = Vec::new();
        let mut pkts = Vec::new();
        let b64 = base64::engine::general_purpose::STANDARD;
        let seq = format!(
            "ab\x1b]5522;type=read:status=DATA:id=r1:mime={};{}\x1b\\cd\x1b]x",
            b64.encode("text/plain"),
            b64.encode("hello")
        );
        for chunk in seq.as_bytes().chunks(3) {
            demux.feed(chunk, &mut pass, &mut pkts);
        }
        demux.flush_prefix(&mut pass);
        assert_eq!(pass, b"abcd\x1b]x");
        assert_eq!(pkts.len(), 1);
        assert_eq!(pkts[0].id, "r1");
        assert_eq!(pkts[0].status, "DATA");
        assert_eq!(pkts[0].mime.as_deref(), Some("text/plain"));
        assert_eq!(pkts[0].payload, b"hello");
    }

    #[test]
    fn demux_flushes_standalone_escape_without_eating_it() {
        let mut demux = Osc5522Demux::default();
        let mut pass = Vec::new();
        let mut pkts = Vec::new();
        demux.feed(b"\x1b", &mut pass, &mut pkts);
        assert!(demux.has_pending_prefix());
        assert!(pass.is_empty());
        demux.flush_prefix(&mut pass);
        assert_eq!(pass, b"\x1b");
        assert!(pkts.is_empty());
    }

    #[test]
    fn parse_packet_preserves_binary_pw_b64() {
        let raw = b"type=read:status=OK:pw=///+AA==";
        let pkt = parse_packet(raw).unwrap();
        assert_eq!(pkt.op, "read");
        assert_eq!(pkt.status, "OK");
        assert_eq!(pkt.pw_b64.as_deref(), Some("///+AA=="));
    }

    #[tokio::test]
    async fn client_handles_active_paste_and_unsolicited_paste_events() {
        let temp = tempfile::tempdir().unwrap();
        let cache = temp.path().join("cache");
        std::fs::create_dir(&cache).unwrap();

        let mut png = std::io::Cursor::new(Vec::new());
        image::RgbaImage::from_pixel(3, 2, image::Rgba([0, 255, 0, 255]))
            .write_to(&mut png, image::ImageFormat::Png)
            .unwrap();
        let png_bytes = png.into_inner();

        let (pkt_tx, pkt_rx) = mpsc::unbounded_channel();
        let (paste_tx, mut paste_rx) = mpsc::unbounded_channel();
        let sent = Arc::new(Mutex::new(Vec::<String>::new()));
        let sent_clone = sent.clone();
        let tx_for_writer = pkt_tx.clone();
        let png_for_writer = png_bytes.clone();
        let writer: SeqWriter = Arc::new(move |seq: &str| {
            sent_clone.lock().unwrap().push(seq.to_owned());
            let body = seq
                .strip_prefix("\x1b]5522;")
                .unwrap()
                .strip_suffix("\x1b\\")
                .unwrap();
            let (meta, payload_b64) = body.split_once(';').unwrap();
            let id = meta
                .split(':')
                .find_map(|p| p.strip_prefix("id="))
                .unwrap()
                .to_owned();
            let b64 = base64::engine::general_purpose::STANDARD;
            let req_mime = String::from_utf8(b64.decode(payload_b64).unwrap()).unwrap();
            let _ = tx_for_writer.send(Osc5522Packet {
                op: "read".into(),
                status: "OK".into(),
                id: id.clone(),
                mime: None,
                pw_b64: None,
                primary: false,
                payload: vec![],
            });
            if req_mime == "." {
                let _ = tx_for_writer.send(Osc5522Packet {
                    op: "read".into(),
                    status: "DATA".into(),
                    id: id.clone(),
                    mime: Some(".".into()),
                    pw_b64: None,
                    primary: false,
                    payload: b"image/png text/plain\n".to_vec(),
                });
            } else if req_mime == "image/png" {
                let mid = png_for_writer.len() / 2;
                for chunk in [&png_for_writer[..mid], &png_for_writer[mid..]] {
                    let _ = tx_for_writer.send(Osc5522Packet {
                        op: "read".into(),
                        status: "DATA".into(),
                        id: id.clone(),
                        mime: Some("image/png".into()),
                        pw_b64: None,
                        primary: false,
                        payload: chunk.to_vec(),
                    });
                }
            } else if req_mime == "text/plain" {
                let _ = tx_for_writer.send(Osc5522Packet {
                    op: "read".into(),
                    status: "DATA".into(),
                    id: id.clone(),
                    mime: Some("text/plain".into()),
                    pw_b64: None,
                    primary: false,
                    payload: "远程文本".as_bytes().to_vec(),
                });
            }
            let _ = tx_for_writer.send(Osc5522Packet {
                op: "read".into(),
                status: "DONE".into(),
                id,
                mime: None,
                pw_b64: None,
                primary: false,
                payload: vec![],
            });
            Ok(())
        });

        let client = Osc5522Client::new_with_writer(pkt_rx, paste_tx, writer);

        // 1. Active Ctrl+V paste reads targets then fetches PNG image.
        match client.paste(&cache).await.unwrap() {
            Clipboard::Attachments(items) => {
                assert_eq!(items.len(), 1);
                assert_eq!(items[0].kind, "image");
                assert_eq!((items[0].width, items[0].height), (3, 2));
                assert!(items[0].lease.is_some());
            }
            _ => panic!("expected image attachment"),
        }

        // 2. Unsolicited mode 5522 paste event (Cmd+V) where pw only appears on OK.
        let _ = pkt_tx.send(Osc5522Packet {
            op: "read".into(),
            status: "OK".into(),
            id: String::new(),
            mime: None,
            pw_b64: Some("///+AA==".into()),
            primary: false,
            payload: vec![],
        });
        let _ = pkt_tx.send(Osc5522Packet {
            op: "read".into(),
            status: "DATA".into(),
            id: String::new(),
            mime: Some(".".into()),
            pw_b64: None,
            primary: false,
            payload: b"text/plain image/png\n".to_vec(),
        });
        let _ = pkt_tx.send(Osc5522Packet {
            op: "read".into(),
            status: "DONE".into(),
            id: String::new(),
            mime: None,
            pw_b64: None,
            primary: false,
            payload: vec![],
        });
        let offer = paste_rx.recv().await.unwrap();
        assert_eq!(offer.pw_b64, "///+AA==");
        match client.paste_offer(&cache, &offer, false).await.unwrap() {
            Some(Clipboard::Text(text)) => assert_eq!(text, "远程文本"),
            _ => panic!("expected text"),
        }
        let last_req = sent.lock().unwrap().last().unwrap().clone();
        assert!(last_req.contains("name=cXF0dWk="));
        assert!(last_req.contains("pw=///+AA=="));
        assert_eq!(format_osc52("hi", false), "\x1b]52;c;aGk=\x07");
        assert_eq!(
            format_osc52("hi", true),
            "\x1bPtmux;\x1b\x1b]52;c;aGk=\x07\x1b\\"
        );
    }
}
