//! Offline acceptance probe for Lekis JS plugins.
//!
//! Loads a plugin directory with the *real* `lekis-plugin-host` QuickJS runtime
//! (same manifest parsing, permission checks, memory limits and event loop as
//! the app) and invokes capabilities. By default network access is restricted
//! to a local mock HTTP server on 127.0.0.1 so nothing leaves the machine.
//! With `--live` the transport is opened up: every host the plugin's manifest
//! permits is really contacted (the host-side permission check still applies).
//!
//! Usage:
//!   lekis-probe globals
//!   lekis-probe <plugin_dir> [search:QUERY] [stream:ID:QUALITY] [browse:PATH] [lyrics:ID]
//!                  [--port=N] [--timeout=SECS] [--repeat=N] [--dump-storage] [--json] [--live]
//!
//! With --json a single JSON document is written to stdout: plugin info, one
//! entry per call (result or error), every URL the plugin tried to request
//! (hits) and everything the plugin passed to host.log (logs). Diagnostics go
//! to stderr either way.
use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::OnceLock;
use std::time::Duration;

use lekis_plugin_host::{
    Capability, HostError, HttpRequest, HttpResponse, HttpTransport, JsRuntime, Permissions,
    PluginManifest, PluginRuntime, ReqwestTransport,
};
use serde_json::{json, Value};
use tracing::field::{Field, Visit};
use tracing_subscriber::{layer::Context, layer::SubscriberExt, util::SubscriberInitExt, Layer};

const GLOBALS_PROBE: &str = r#"
async function search() {
  return { items: [{ id: "globals", title: "globals", artists: [], durationMs: 1,
    album: JSON.stringify(Object.getOwnPropertyNames(globalThis).sort()) }] };
}
"#;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");
    match rt.block_on(run(&args)) {
        Ok(()) => {}
        Err(message) => {
            eprintln!("ERROR: {message}");
            std::process::exit(1);
        }
    }
}

struct Opts {
    plugin_dir: Option<PathBuf>,
    calls: Vec<(String, Value)>,
    port: u16,
    timeout: Duration,
    repeat: usize,
    dump_storage: bool,
    json: bool,
    live: bool,
}

// ---- host.log capture -------------------------------------------------------

type LogLine = (String, String, String); // (level, plugin id, message)

fn logs() -> &'static std::sync::Mutex<Vec<LogLine>> {
    static LOGS: OnceLock<std::sync::Mutex<Vec<LogLine>>> = OnceLock::new();
    LOGS.get_or_init(|| std::sync::Mutex::new(Vec::new()))
}

/// Collects the events the plugin host emits for `host.log.*` calls
/// (target "plugin", fields `plugin` and `message`).
struct LogCollector;

struct MessageVisitor {
    plugin: String,
    message: String,
}

impl Visit for MessageVisitor {
    fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
        match field.name() {
            "plugin" => self.plugin = format!("{value:?}"),
            "message" => self.message = format!("{value:?}"),
            _ => {}
        }
    }
}

impl<S> Layer<S> for LogCollector
where
    S: tracing::Subscriber + for<'a> tracing_subscriber::registry::LookupSpan<'a>,
{
    fn on_event(&self, event: &tracing::Event<'_>, _ctx: Context<'_, S>) {
        if event.metadata().target() != "plugin" {
            return;
        }
        let mut visitor = MessageVisitor {
            plugin: String::new(),
            message: String::new(),
        };
        event.record(&mut visitor);
        logs().lock().unwrap().push((
            event.metadata().level().to_string(),
            visitor.plugin,
            visitor.message,
        ));
    }
}

fn parse(args: &[String]) -> Result<Opts, String> {
    let mut opts = Opts {
        plugin_dir: None,
        calls: vec![],
        port: 3719,
        timeout: Duration::from_secs(60),
        repeat: 1,
        dump_storage: false,
        json: false,
        live: false,
    };
    for arg in args {
        if let Some(v) = arg.strip_prefix("--port=") {
            opts.port = v.parse().map_err(|_| "bad --port")?;
        } else if let Some(v) = arg.strip_prefix("--timeout=") {
            let secs: u64 = v.parse().map_err(|_| "bad --timeout")?;
            opts.timeout = Duration::from_secs(secs);
        } else if let Some(v) = arg.strip_prefix("--repeat=") {
            opts.repeat = v.parse().map_err(|_| "bad --repeat")?;
        } else if arg == "--dump-storage" {
            opts.dump_storage = true;
        } else if arg == "--json" {
            opts.json = true;
        } else if arg == "--live" {
            opts.live = true;
        } else if arg == "globals" {
            opts.calls.push(("globals".into(), Value::Null));
        } else if arg.starts_with("search:") {
            let q = &arg["search:".len()..];
            opts.calls.push((
                "search".into(),
                json!({"query": q, "type": "track", "limit": 20}),
            ));
        } else if arg.starts_with("stream:") {
            let rest = &arg["stream:".len()..];
            let (id, quality) = rest.rsplit_once(':').ok_or("stream:ID:QUALITY")?;
            opts.calls.push((
                "stream".into(),
                json!({"id": id, "quality": quality}),
            ));
        } else if arg.starts_with("browse:") {
            let path = &arg["browse:".len()..];
            opts.calls.push((
                "browse".into(),
                json!({"path": path, "limit": 100}),
            ));
        } else if arg.starts_with("lyrics:") {
            let id = &arg["lyrics:".len()..];
            opts.calls.push((
                "lyrics".into(),
                json!({"id": id, "track": {"title": "", "artists": []}}),
            ));
        } else if arg.starts_with("--") {
            return Err(format!("unknown option {arg}"));
        } else {
            opts.plugin_dir = Some(PathBuf::from(arg));
        }
    }
    Ok(opts)
}

/// Offline (default): only the mock server may be reached; everything else is
/// refused by the transport before any socket is opened. Live (`--live`):
/// `allowed` is `None` and requests really go out; the plugin host's own
/// permission check (manifest whitelist, HTTPS only) still runs first.
///
/// Every attempt is recorded as `METHOD URL -> outcome`.
struct GuardedTransport {
    allowed: Option<Vec<String>>,
    inner: ReqwestTransport,
    hits: Arc<std::sync::Mutex<Vec<String>>>,
    mock_port: u16,
}

/// The five platforms' search endpoints exactly as lx-music-mobile's musicSdk
/// (and therefore the adapter's built-in search) calls them. In offline mode
/// they are answered by the mock server with canned data in the same response
/// shape LX parses; the host's permission check has already validated the real URL.
const PLATFORM_SEARCH_ENDPOINTS: [(&str, &str); 5] = [
    ("https://interface.music.163.com/eapi/batch", "wy"),
    ("https://u.y.qq.com/cgi-bin/musics.fcg", "tx"),
    ("https://songsearch.kugou.com/song_search_v2", "kg"),
    ("https://search.kuwo.cn/r.s", "kw"),
    ("https://jadeite.migu.cn/music_search/v3/search/searchAll", "mg"),
];

impl HttpTransport for GuardedTransport {
    fn fetch(&self, mut request: HttpRequest) -> Result<HttpResponse, HostError> {
        let host = host_of(&request.url);
        let line = format!("{} {}", request.method, request.url);
        if self.allowed.is_some() {
            if let Some((prefix, name)) = PLATFORM_SEARCH_ENDPOINTS
                .iter()
                .find(|(prefix, _)| request.url.starts_with(prefix))
            {
                request.url = format!(
                    "http://127.0.0.1:{}/platform/{}{}",
                    self.mock_port,
                    name,
                    &request.url[prefix.len()..]
                );
            }
        }
        let effective_host = host_of(&request.url);
        if self
            .allowed
            .as_ref()
            .is_some_and(|allowed| !allowed.iter().any(|a| a == &effective_host))
        {
            self.hits
                .lock()
                .unwrap()
                .push(format!("{line} -> blocked"));
            return Err(HostError::unsupported(format!(
                "probe blocks non-mock host {host}"
            )));
        }
        let result = self.inner.fetch(request);
        let outcome = match &result {
            Ok(response) => format!("{} ({} B)", response.status, response.body.len()),
            Err(error) => format!("ERR {}", error.message),
        };
        self.hits
            .lock()
            .unwrap()
            .push(format!("{line} -> {outcome}"));
        result
    }
}

fn host_of(url: &str) -> String {
    let rest = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))
        .unwrap_or(url);
    rest.split(['/', '?', '#']).next().unwrap_or("").to_ascii_lowercase()
}

async fn run(args: &[String]) -> Result<(), String> {
    let opts = parse(args)?;
    tracing_subscriber::registry().with(LogCollector).init();
    let port = spawn_mock(opts.port).map_err(|e| format!("mock server: {e}"))?;
    eprintln!("[probe] mock server on http://127.0.0.1:{port}");
    let hits = Arc::new(std::sync::Mutex::new(Vec::new()));

    let (manifest, source) = match &opts.plugin_dir {
        Some(dir) => {
            let manifest_raw = std::fs::read_to_string(dir.join("plugin.json"))
                .map_err(|e| format!("read plugin.json: {e}"))?;
            let manifest = PluginManifest::parse(&manifest_raw)
                .map_err(|e| format!("manifest rejected: {}", e.to_string()))?;
            let entry = manifest
                .entry
                .clone()
                .ok_or("manifest has no entry")?;
            let source = std::fs::read_to_string(dir.join(&entry))
                .map_err(|e| format!("read entry {entry}: {e}"))?;
            (manifest, source)
        }
        None => (
            PluginManifest::parse(
                r#"{"id":"dev.probe.globals","name":"probe","version":"0.1.0","apiVersion":"1.3",
                "minAppVersion":"1.3.0","runtime":"js","entry":"index.js","kinds":["source"],
                "permissions":{"network":["127.0.0.1","localhost"]}}"#,
            )
            .map_err(|e| e.to_string())?,
            GLOBALS_PROBE.to_string(),
        ),
    };

    let permissions = Permissions::new(&manifest.permissions, &[]);
    let mut runtime = JsRuntime::load_with_transport(
        manifest.clone(),
        permissions,
        &source,
        Arc::new(GuardedTransport {
            allowed: if opts.live {
                None
            } else {
                Some(vec![format!("127.0.0.1:{port}"), format!("localhost:{port}")])
            },
            inner: ReqwestTransport::new(),
            hits: hits.clone(),
            mock_port: port,
        }),
    )
    .map_err(|e| format!("load failed: {}", e.to_string()))?;
    runtime.set_call_timeout(opts.timeout);
    eprintln!(
        "[probe] plugin {} loaded in {:?}; capabilities: {:?}",
        manifest.id,
        opts.timeout,
        runtime
            .capabilities()
            .iter()
            .map(|c| format!("{c:?}"))
            .collect::<Vec<_>>()
    );

    let mut failed = false;
    let mut results: Vec<Value> = Vec::new();
    for round in 0..opts.repeat {
        for (name, params) in &opts.calls {
            if name == "globals" {
                continue;
            }
            let capability = match name.as_str() {
                "search" => Capability::Search,
                "stream" => Capability::Stream,
                "browse" => Capability::Browse,
                "lyrics" => Capability::Lyrics,
                _ => return Err(format!("unknown call {name}")),
            };
            let started = std::time::Instant::now();
            match runtime.call(capability, params.clone()).await {
                Ok(value) => {
                    eprintln!(
                        "[probe] round {round} {name} ok in {} ms",
                        started.elapsed().as_millis()
                    );
                    let entry = json!({
                        "call": name, "round": round, "params": params,
                        "ms": started.elapsed().as_millis() as u64, "ok": value
                    });
                    if opts.json {
                        results.push(entry);
                    } else {
                        println!("{}", serde_json::to_string_pretty(&entry).unwrap());
                    }
                }
                Err(error) => {
                    failed = true;
                    eprintln!(
                        "[probe] round {round} {name} FAILED in {} ms: {} ({:?})",
                        started.elapsed().as_millis(),
                        error.message,
                        error.code
                    );
                    let entry = json!({
                        "call": name, "round": round, "params": params,
                        "ms": started.elapsed().as_millis() as u64,
                        "error": {"code": format!("{:?}", error.code), "message": error.message}
                    });
                    if opts.json {
                        results.push(entry);
                    } else {
                        println!("{}", serde_json::to_string_pretty(&entry).unwrap());
                    }
                }
            }
        }
    }

    let mut globals: Vec<String> = Vec::new();
    if opts.calls.iter().any(|(n, _)| n == "globals") {
        let value = runtime
            .call(Capability::Search, json!({"query": "x", "type": "track"}))
            .await
            .map_err(|e| format!("globals probe failed: {}", e.to_string()))?;
        globals = serde_json::from_str(value["items"][0]["album"].as_str().unwrap_or("[]"))
            .unwrap_or_default();
        if !opts.json {
            println!("[probe] base context globals ({}):", globals.len());
            for chunk in globals.chunks(6) {
                println!("  {}", chunk.join("  "));
            }
        }
    }

    let hits = hits.lock().unwrap().clone();
    eprintln!("[probe] transport hits ({}):", hits.len());
    for hit in hits.iter() {
        eprintln!("[probe]   {hit}");
    }
    let storage = if opts.dump_storage {
        Some(runtime.storage_snapshot().map_err(|e| e.to_string())?)
    } else {
        None
    };
    if opts.json {
        let logs = logs()
            .lock()
            .unwrap()
            .iter()
            .map(|(level, plugin, message)| json!({"level": level, "plugin": plugin, "message": message}))
            .collect::<Vec<_>>();
        println!(
            "{}",
            serde_json::to_string_pretty(&json!({
                "plugin": {
                    "id": manifest.id, "name": manifest.name, "version": manifest.version,
                    "capabilities": runtime.capabilities().iter().map(|c| format!("{c:?}")).collect::<Vec<_>>(),
                },
                "mockPort": port,
                "results": results,
                "globals": globals,
                "hits": hits,
                "logs": logs,
                "storage": storage,
            }))
            .unwrap()
        );
    } else if let Some(snapshot) = storage {
        println!(
            "{}",
            serde_json::to_string_pretty(&json!({"storage": snapshot})).unwrap()
        );
    }
    if failed {
        std::process::exit(2);
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Mock HTTP server (127.0.0.1 only)
// ---------------------------------------------------------------------------

fn wav() -> Vec<u8> {
    let samples = 800usize; // 8 kHz mono, 16-bit, 100 ms
    let mut body = Vec::with_capacity(44 + samples * 2);
    body.extend_from_slice(b"RIFF");
    body.extend_from_slice(&u32::to_le_bytes(36 + (samples * 2) as u32));
    body.extend_from_slice(b"WAVEfmt ");
    body.extend_from_slice(&u32::to_le_bytes(16));
    body.extend_from_slice(&u16::to_le_bytes(1));
    body.extend_from_slice(&u16::to_le_bytes(1));
    body.extend_from_slice(&u32::to_le_bytes(8000));
    body.extend_from_slice(&u32::to_le_bytes(16000));
    body.extend_from_slice(&u16::to_le_bytes(2));
    body.extend_from_slice(&u16::to_le_bytes(16));
    body.extend_from_slice(b"data");
    body.extend_from_slice(&u32::to_le_bytes((samples * 2) as u32));
    for n in 0..samples {
        let v = ((n as f32) * 0.1).sin() * 8000.0;
        body.extend_from_slice(&(v as i16).to_le_bytes());
    }
    body
}

fn spawn_mock(port: u16) -> std::io::Result<u16> {
    let listener = TcpListener::bind(("127.0.0.1", port))?;
    let actual = listener.local_addr()?.port();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(stream) = stream else { break };
            std::thread::spawn(move || {
                let _ = handle(stream, actual);
            });
        }
    });
    Ok(actual)
}

fn handle(mut stream: TcpStream, port: u16) -> std::io::Result<()> {
    stream.set_read_timeout(Some(Duration::from_secs(10)))?;
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    let header_end;
    loop {
        let n = stream.read(&mut chunk)?;
        if n == 0 {
            return Ok(());
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(pos) = find(&buf, b"\r\n\r\n") {
            header_end = pos;
            break;
        }
        if buf.len() > 64 * 1024 {
            return Ok(());
        }
    }
    let head = String::from_utf8_lossy(&buf[..header_end]).to_string();
    let mut lines = head.split("\r\n");
    let request_line = lines.next().unwrap_or_default().to_string();
    let mut parts = request_line.split(' ');
    let method = parts.next().unwrap_or("").to_string();
    let target = parts.next().unwrap_or("/").to_string();
    let mut headers = BTreeMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }
    let content_length: usize = headers
        .get("content-length")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    while buf.len() < header_end + 4 + content_length {
        let n = stream.read(&mut chunk)?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
    }
    let body = buf[header_end + 4..].to_vec();
    eprintln!(
        "[mock] {method} {target} | {} | body({})={}",
        headers
            .iter()
            .map(|(k, v)| format!("{k}={v}"))
            .collect::<Vec<_>>()
            .join(" ; "),
        body.len(),
        String::from_utf8_lossy(&body[..body.len().min(200)])
    );

    let (path, query) = target.split_once('?').unwrap_or((&target, ""));
    let q: BTreeMap<&str, &str> = query
        .split('&')
        .filter(|s| !s.is_empty())
        .map(|kv| kv.split_once('=').unwrap_or((kv, "")))
        .collect();
    let json_headers = |extra: &[(&str, &str)]| {
        let mut h: BTreeMap<String, String> = BTreeMap::new();
        h.insert("content-type".into(), "application/json; charset=utf-8".into());
        for (k, v) in extra {
            h.insert((*k).to_string(), (*v).to_string());
        }
        h
    };
    let base = format!("http://127.0.0.1:{port}");
    let range = headers.get("range").cloned();

    let (status, resp_headers, resp_body): (u16, BTreeMap<String, String>, Vec<u8>) = match (method.as_str(), path) {
        ("/", "/") => (
            200,
            json_headers(&[]),
            json!({"ok": true, "server": "lekis-probe-mock"}).to_string().into_bytes(),
        ),
        ("GET", "/api/search") => {
            let keyword = *q.get("q").or_else(|| q.get("keyword")).unwrap_or(&"");
            let keyword = percent_decode(keyword);
            let items: Vec<Value> = (1..=3)
                .map(|n| {
                    json!({
                        "id": format!("{keyword}-{n}"),
                        "name": format!("歌曲 {keyword} {n}"),
                        "singer": format!("歌手{n}"),
                        "albumName": format!("专辑{n}"),
                        "interval": format!("{}:{}", 200 + n, 30 + n * 10),
                        "albumId": format!("al{n}"),
                        "img": format!("{base}/img/{n}.jpg"),
                    })
                })
                .collect();
            (
                200,
                json_headers(&[]),
                json!({"code": 0, "data": items}).to_string().into_bytes(),
            )
        }
        ("GET", "/api/url") => {
            let id = q.get("id").copied().unwrap_or("");
            let quality = q.get("quality").copied().unwrap_or("128k");
            if id.is_empty() {
                (400, json_headers(&[]), json!({"code": 400, "msg": "missing id"}).to_string().into_bytes())
            } else {
                (
                    200,
                    json_headers(&[("x-quality", quality)]),
                    json!({"code": 0, "url": format!("{base}/audio/{id}.wav"), "quality": quality,
                           "expires_in": 3600}).to_string().into_bytes(),
                )
            }
        }
        ("POST", "/api/echo") | ("PUT", "/api/echo") | ("GET", "/api/echo") => (
            200,
            json_headers(&[("set-cookie", "sid=abc123; Path=/; HttpOnly")]),
            json!({"method": method, "path": path, "query": query,
                   "headers": headers, "body": String::from_utf8_lossy(&body),
                   "bodyIsUtf8": std::str::from_utf8(&body).is_ok()})
            .to_string()
            .into_bytes(),
        ),
        // 各平台搜索接口的假数据：返回结构与 LX musicSearch.js 解析的一致。
        // 网易云 eapi 的参数是密文、QQ 的关键词在签名过的请求体里，这里不校验签名（Node 测试里校验）。
        ("POST", "/platform/wy") if headers.get("origin").map(String::as_str) != Some("https://music.163.com") => (
            400,
            json_headers(&[]),
            json!({"mockFailure": "网易云 eapi 应带 origin: https://music.163.com"}).to_string().into_bytes(),
        ),
        ("POST", "/platform/wy") if !headers.get("user-agent").map(|ua| ua.contains("Chrome/60")).unwrap_or(false) => (
            400,
            json_headers(&[]),
            json!({"mockFailure": "网易云 eapi 应带 LX 用的 UA"}).to_string().into_bytes(),
        ),
        ("POST", "/platform/wy") if !(headers.get("content-type").map(String::as_str) == Some("application/x-www-form-urlencoded")
            && String::from_utf8_lossy(&body).strip_prefix("params=").is_some_and(|rest| {
                rest.len() % 32 == 0 && rest.bytes().all(|b| b.is_ascii_digit() || (b'A'..=b'F').contains(&b))
            })) =>
        (
            400,
            json_headers(&[]),
            json!({"mockFailure": "网易云 eapi 的 params 应是大写十六进制密文"}).to_string().into_bytes(),
        ),
        ("POST", "/platform/wy") => (
            200,
            json_headers(&[]),
            json!({ "code": 200, "data": { "totalCount": 1, "resources": [
                { "baseInfo": { "simpleSongData": {
                    "id": 1110001, "name": "晴天 周杰伦", "ar": [{ "id": 1, "name": "歌手甲" }, { "id": 2, "name": "歌手乙" }],
                    "al": { "id": 90001, "name": "专辑甲", "picUrl": "http://p3.music.126.net/x==/1.jpg" }, "dt": 269000,
                    "privilege": { "maxbr": 999000, "maxBrLevel": "hires" },
                    "l": { "size": 4317292 }, "h": { "size": 10792943 }, "sq": { "size": 31633244 }, "hr": { "size": 47185529 }
                } } }
            ] } })
            .to_string()
            .into_bytes(),
        ),
        ("POST", "/platform/tx")
            if headers.get("user-agent").map(String::as_str) != Some("QQMusic 14090508(android 12)")
                || headers.get("content-type").map(String::as_str) != Some("application/json") =>
        (
            400,
            json_headers(&[]),
            json!({"mockFailure": "QQ 音乐 musics.fcg 应带 QQMusic 客户端 UA 和 JSON 类型"}).to_string().into_bytes(),
        ),
        ("POST", "/platform/tx") if {
            let expected = zzc_sign(&body);
            let got = q.get("sign").copied().unwrap_or("");
            expected != got
        } => (
            400,
            json_headers(&[]),
            json!({"mockFailure": "QQ 音乐 sign 与请求体的 zzc 签名不匹配", "expected": zzc_sign(&body), "got": q.get("sign")}).to_string().into_bytes(),
        ),
        ("POST", "/platform/tx") => {
            let kw = json_string_field(&String::from_utf8_lossy(&body), "query");
            (
                200,
                json_headers(&[]),
                json!({ "code": 0, "music.search.SearchCgiService": { "code": 0, "data": { "body": { "song": { "list": [
                    { "id": 222001, "mid": "00AAAA1111BBBBBB", "title": kw, "interval": 269,
                      "singer": [{ "id": 1, "mid": "0025NhlN", "name": "歌手甲" }],
                      "album": { "id": 5, "mid": "003CCCC2222DDDDD", "name": "专辑甲" },
                      "file": { "media_mid": "003ZZZZ1111CCCCCC", "size_128mp3": 4317292, "size_320mp3": 10792943,
                                "size_flac": 55397039, "size_hires": 0 } }
                ] } } } } })
                .to_string()
                .into_bytes(),
            )
        }
        ("GET", "/platform/kg")
            if q.get("platform").copied() != Some("WebFilter") || q.get("filter").copied() != Some("2") || q.get("area_code").copied() != Some("1") =>
        (
            400,
            json_headers(&[]),
            json!({"mockFailure": "酷狗搜索参数与 LX 不一致"}).to_string().into_bytes(),
        ),
        ("GET", "/platform/kg") => {
            let kw = q.get("keyword").map(|v| percent_decode(v)).unwrap_or_default();
            (
                200,
                json_headers(&[]),
                json!({ "status": 1, "error_code": 0, "data": { "lists": [
                    { "Audioid": 333001, "MixSongID": "333001", "OriSongName": kw, "Suffix": "", "Singers": [{ "name": "歌手甲" }],
                      "AlbumID": "70001", "AlbumName": "专辑甲", "Duration": 269, "Image": "http://imge.kugou.com/stdmusic/{size}/a.jpg", "Grp": [],
                      "FileHash": "AAAA1111AAAA1111AAAA1111AAAA1111", "FileSize": 4317292,
                      "HQFileHash": "BBBB2222BBBB2222BBBB2222BBBB2222", "HQFileSize": 10792943,
                      "SQFileHash": "CCCC3333CCCC3333CCCC3333CCCC3333", "SQFileSize": 31633244, "ResFileSize": 0 }
                ] } })
                .to_string()
                .into_bytes(),
            )
        }
        // 酷我的 r.s 可能回 JS 对象字面量；N_MINFO 照真实数据的顺序（码率从高到低）
        ("GET", "/platform/kw") if q.get("client").copied() != Some("kt") || q.get("ft").copied() != Some("music") => (
            400,
            json_headers(&[]),
            json!({"mockFailure": "酷我搜索参数与 LX 不一致"}).to_string().into_bytes(),
        ),
        ("GET", "/platform/kw") => {
            let kw = q.get("all").map(|v| percent_decode(v)).unwrap_or_default();
            let literal = r#"{'abslist':[{'DC_TARGETID':'444001','SONGNAME':'{kw}&nbsp;(Live)','ARTIST':'歌手甲&歌手乙','ALBUM':'专辑甲','ALBUMID':'60001','DURATION':'269','MUSICRID':'MUSIC_444001','N_MINFO':'level:bcms,bitrate:22000,format:mgg,size:22.11Mb;level:ff,bitrate:2000,format:flac,size:21.25Mb;level:p,bitrate:320,format:mp3,size:10.3Mb;level:e,bitrate:128,format:mp3,size:4.12Mb','web_albumpic_short':'120/1/2/abc.jpg','bitSwitch':0,'payInfo':{'cannotDownload':'0','cannotOnlinePlay':'0'}}]}"#;
            (
                200,
                BTreeMap::from([("content-type".into(), "text/plain; charset=utf-8".into())]),
                literal.replace("{kw}", &kw).into_bytes(),
            )
        }
        ("GET", "/platform/mg") if headers.get("uiversion").map(String::as_str) != Some("A_music_3.6.1") || headers.get("channel").map(String::as_str) != Some("0146921") => (
            400,
            json_headers(&[]),
            json!({"mockFailure": "咪咕应带 uiVersion / channel 头"}).to_string().into_bytes(),
        ),
        ("GET", "/platform/mg") if {
            let keyword = q.get("text").map(|v| percent_decode(v)).unwrap_or_default();
            let expected = md5_hex(&format!("{keyword}6cdc72a439cef99a3418d2a78aa28c73yyapp2d16148780a1dcc7408e06336b98cfd50{}{}", headers.get("deviceid").cloned().unwrap_or_default(), headers.get("timestamp").cloned().unwrap_or_default()));
            headers.get("sign").map(String::as_str) != Some(expected.as_str()) || headers.get("deviceid").map(String::as_str) != Some("963B7AA0D21511ED807EE5846EC87D20")
        } =>
        (
            400,
            json_headers(&[]),
            json!({"mockFailure": "咪咕 sign 头与 MD5 签名不匹配"}).to_string().into_bytes(),
        ),
        ("GET", "/platform/mg") => {
            let kw = q.get("text").map(|v| percent_decode(v)).unwrap_or_default();
            (
                200,
                json_headers(&[]),
                json!({ "code": "000000", "songResultData": { "totalCount": 1, "resultList": [[
                    { "id": "3790007", "songId": "3790007", "contentId": "600902000006889366", "copyrightId": "60054701923",
                      "name": kw, "album": "专辑甲", "albumId": "8592", "duration": 269,
                      "lrcUrl": "https://d.musicapp.migu.cn/l.lrc", "mrcurl": "https://d.musicapp.migu.cn/m.mrc", "trcUrl": "",
                      "img1": "/data/oss/1.webp", "singerList": [{ "id": "112", "name": "歌手甲" }],
                      "audioFormats": [{ "formatType": "PQ", "asize": 4317311 }, { "formatType": "HQ", "isize": 10792962 },
                                       { "formatType": "SQ", "asize": 31529675 }] }
                ]] } })
                .to_string()
                .into_bytes(),
            )
        }
        ("GET", "/redirect") => {
            let to = q
                .get("to")
                .map(|value| percent_decode(value))
                .unwrap_or_else(|| "/api/url?id=redirected".to_string());
            (302, BTreeMap::from([("location".into(), to)]), Vec::new())
        }
        ("GET", "/redirect-loop") => (
            302,
            BTreeMap::from([("location".into(), "/redirect-loop".into())]),
            Vec::new(),
        ),
        ("GET", "/slow") => {
            std::thread::sleep(Duration::from_millis(2500));
            (200, json_headers(&[]), json!({"slow": true}).to_string().into_bytes())
        }
        ("GET", "/status/403") => (403, json_headers(&[]), json!({"code": 403}).to_string().into_bytes()),
        ("GET", "/status/500") => (500, json_headers(&[]), json!({"code": 500}).to_string().into_bytes()),
        ("GET", "/text") => (
            200,
            BTreeMap::from([("content-type".into(), "text/plain; charset=gbk".into())]),
            b"plain text body".to_vec(),
        ),
        ("GET", "/binary") => (
            200,
            BTreeMap::from([("content-type".into(), "application/octet-stream".into())]),
            (0u8..=255).collect::<Vec<u8>>(),
        ),
        ("GET", "/audio/_health.wav") if range.is_none() => (200, json_headers(&[]), json!({"status":"ok"}).to_string().into_bytes()),
        (_, p) if p.starts_with("/audio/") => {
            let full = wav();
            match range.and_then(|r| r.strip_prefix("bytes=").map(|s| s.to_string())) {
                Some(spec) => {
                    let mut ends = spec.split('-');
                    let start: usize = ends.next().unwrap_or("0").trim().parse().unwrap_or(0);
                    let end: usize = ends
                        .next()
                        .unwrap_or("")
                        .trim()
                        .parse()
                        .unwrap_or(full.len().saturating_sub(1));
                    let end = end.min(full.len().saturating_sub(1));
                    let slice = if start <= end { full[start..=end].to_vec() } else { Vec::new() };
                    (
                        206,
                        BTreeMap::from([
                            ("content-type".into(), "audio/wav".into()),
                            ("content-range".into(), format!("bytes {start}-{end}/{}", full.len())),
                        ]),
                        slice,
                    )
                }
                None => (
                    200,
                    BTreeMap::from([
                        ("content-type".into(), "audio/wav".into()),
                        ("accept-ranges".into(), "bytes".into()),
                    ]),
                    full,
                ),
            }
        }
        _ => (404, json_headers(&[]), json!({"code": 404, "path": path}).to_string().into_bytes()),
    };

    let mut head = format!(
        "HTTP/1.1 {status} {}\r\nContent-Length: {}\r\nConnection: close\r\n",
        if status == 200 { "OK" } else { "Status" },
        resp_body.len()
    );
    for (k, v) in &resp_headers {
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes())?;
    stream.write_all(&resp_body)?;
    stream.flush()
}

/// 从 application/x-www-form-urlencoded 的请求体里取一个字段。
/// QQ 音乐 musics.fcg 的 zzc 签名（lx-music-mobile tx/utils/crypto.js）：对请求体做 SHA-1，
/// 十六进制串按下标取字符，前 20 字节与常量异或后 base64。mock 用它校验插件算出来的 sign。
fn zzc_sign(text: &[u8]) -> String {
    let digest = ring::digest::digest(&ring::digest::SHA1_FOR_LEGACY_USE_ONLY, text);
    let bytes = digest.as_ref();
    let hex_text: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    let hex: Vec<char> = hex_text.chars().collect();
    const PART_1: [usize; 8] = [23, 14, 6, 36, 16, 40, 7, 19];
    const PART_2: [usize; 8] = [16, 1, 32, 12, 19, 27, 8, 5];
    const SCRAMBLE: [u8; 20] = [89, 39, 179, 150, 218, 82, 58, 252, 177, 52, 186, 123, 120, 64, 242, 133, 143, 161, 121, 179];
    // 与 JS 一致：LX 的下标表里有 40，对 40 位的十六进制串是越界的，JS 里得到 undefined、join 时被丢掉
    let pick = |indexes: &[usize]| indexes.iter().filter_map(|&i| hex.get(i).copied()).collect::<String>();
    let scrambled: Vec<u8> = SCRAMBLE.iter().enumerate().map(|(i, &v)| v ^ bytes[i]).collect();
    const B64: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut b64 = String::new();
    for chunk in scrambled.chunks(3) {
        let n = [chunk[0] as u32, *chunk.get(1).unwrap_or(&0) as u32, *chunk.get(2).unwrap_or(&0) as u32];
        let triple = (n[0] << 16) | (n[1] << 8) | n[2];
        b64.push(B64[(triple >> 18) as usize & 63] as char);
        b64.push(B64[(triple >> 12) as usize & 63] as char);
        if chunk.len() > 1 {
            b64.push(B64[(triple >> 6) as usize & 63] as char);
        }
        if chunk.len() > 2 {
            b64.push(B64[triple as usize & 63] as char);
        }
    }
    // LX 把 base64 里的 + / = 都去掉（正则 /[\\/+=]/g），所以签名长度不固定
    let b64: String = b64.chars().filter(|c| *c != '+' && *c != '/').collect();
    format!("zzc{}{b64}{}", pick(&PART_1), pick(&PART_2)).to_lowercase()
}

fn md5_hex(text: &str) -> String {
    use md5::Digest;
    let mut hasher = md5::Md5::new();
    hasher.update(text.as_bytes());
    hasher.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

/// 取 JSON 文本里一个字符串字段的值（只处理不带转义的简单值，mock 用）。
fn json_string_field(json: &str, key: &str) -> String {
    let needle = format!("\"{key}\":\"");
    json.split_once(&needle)
        .and_then(|(_, rest)| rest.split_once('"'))
        .map(|(value, _)| value.to_string())
        .unwrap_or_default()
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' if i + 2 < bytes.len() => {
                let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or("");
                match u8::from_str_radix(hex, 16) {
                    Ok(b) => {
                        out.push(b);
                        i += 3;
                    }
                    Err(_) => {
                        out.push(bytes[i]);
                        i += 1;
                    }
                }
            }
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).to_string()
}
