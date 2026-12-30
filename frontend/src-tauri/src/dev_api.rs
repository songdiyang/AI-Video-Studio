// 开发者 API 桥（dev_api）
//
// 目的：让外部 AI 开发工具（MCP 服务、脚本、其它语言客户端）不经过 UI 也能调用应用全部能力。
// 实现：Rust 在本机回环地址起一个 HTTP 服务，把请求以事件 payload 交给 WebView 里的本地路由
// （前端 localApiRouter.routeToResponse）执行，再把响应回传给 HTTP 客户端。
// 之所以走「事件 → 前端」而不是在 Rust 重写业务：剧本生成、资产门禁、工作流编排等逻辑都在
// 前端服务层，且模型密钥由 DPAPI 解密后只存在于应用进程内；复用同一实现可避免两套口径漂移。
//
// 安全边界：
//  - 只绑定 127.0.0.1；
//  - 除 /__aivs__/health、/__aivs__/capabilities 外必须携带 Bearer token；
//  - token 每次启动随机生成，写入 <app_data>/AI-Video-Studio/dev_api.json 供本机客户端读取；
//  - 仅放行 /api/* 与 /__aivs__/*，不暴露任意 Tauri 命令（如密钥读写）；
//  - 请求只投递给主窗口，避免多窗口重复执行产生两倍副作用。
//
// 前端未就绪时返回 503；前端超过上限（15 分钟）未回执返回 504。

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::io;
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;

const MAX_HEADER_BYTES: usize = 64 * 1024;
const MAX_BODY_BYTES: usize = 16 * 1024 * 1024;
/// 同步类接口（剧本生成/拆分）最长可达厂商代理的 180s；留足余量到 15 分钟。
const REQUEST_TIMEOUT_SECS: u64 = 15 * 60;

pub struct DevApiState {
    pub token: String,
    pub port: AtomicU16,
    /// 前端桥接监听器注册完成后置真；此前 /api 请求返回 503 而不是挂起
    pub ready: AtomicBool,
    pending: Mutex<HashMap<String, oneshot::Sender<BridgeResponse>>>,
}

pub fn create_state() -> DevApiState {
    DevApiState {
        token: uuid::Uuid::new_v4().to_string(),
        port: AtomicU16::new(0),
        ready: AtomicBool::new(false),
        pending: Mutex::new(HashMap::new()),
    }
}

#[derive(Clone, Serialize)]
struct BridgeRequestPayload {
    id: String,
    url: String,
    method: String,
    body: Option<Value>,
}

#[derive(Clone, Deserialize)]
pub struct BridgeResponse {
    #[serde(default)]
    pub status: Option<u16>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub headers: Option<HashMap<String, String>>,
}

// ==================== 命令（前端调用） ====================

#[tauri::command]
pub fn bridge_ready(state: State<'_, DevApiState>) {
    state.ready.store(true, Ordering::SeqCst);
    log::info!("[devApi] 前端桥已就绪");
}

#[tauri::command]
pub fn bridge_respond(
    state: State<'_, DevApiState>,
    id: String,
    status: Option<u16>,
    body: Option<String>,
    headers: Option<HashMap<String, String>>,
) -> Result<(), String> {
    let sender = state
        .pending
        .lock()
        .map_err(|_| "内部锁失败".to_string())?
        .remove(&id);
    match sender {
        Some(tx) => {
            let _ = tx.send(BridgeResponse { status, body, headers });
            Ok(())
        }
        // 超时后前端才回执属正常竞态，前端忽略即可
        None => Err("请求已超时或不存在".to_string()),
    }
}

// ==================== 服务生命周期 ====================

pub fn spawn(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        if let Err(err) = serve(app).await {
            log::warn!("[devApi] 未启动: {}", err);
        }
    });
}

async fn serve(app: AppHandle) -> Result<(), String> {
    let port_env = std::env::var("AIVS_DEV_API_PORT")
        .ok()
        .and_then(|v| v.trim().parse::<u16>().ok());
    let addr = format!("127.0.0.1:{}", port_env.unwrap_or(0));
    let listener = TcpListener::bind(&addr)
        .await
        .map_err(|e| format!("bind {}: {}", addr, e))?;
    let port = listener
        .local_addr()
        .map_err(|e| e.to_string())?
        .port();

    let (token, root) = {
        let state = app.state::<DevApiState>();
        state.port.store(port, Ordering::SeqCst);
        let storage_root = app.state::<crate::commands::AppState>().storage.root.clone();
        (state.token.clone(), storage_root)
    };

    let discovery = serde_json::json!({
        "service": "aivs-dev-api",
        "version": 1,
        "baseUrl": format!("http://127.0.0.1:{}", port),
        "port": port,
        "token": token,
        "pid": std::process::id(),
        "startedAt": chrono::Utc::now().to_rfc3339(),
    });
    let path = root.join("dev_api.json");
    match serde_json::to_string_pretty(&discovery) {
        Ok(text) => {
            if let Err(e) = std::fs::write(&path, text) {
                log::warn!("[devApi] 写发现文件失败 {:?}: {}", path, e);
            }
        }
        Err(e) => log::warn!("[devApi] 序列化发现信息失败: {}", e),
    }
    log::info!("[devApi] listening http://127.0.0.1:{} · discovery {:?}", port, path);

    loop {
        match listener.accept().await {
            Ok((stream, _)) => {
                let app = app.clone();
                tokio::spawn(async move {
                    if let Err(e) = handle_conn(app, stream).await {
                        log::debug!("[devApi] 连接结束: {}", e);
                    }
                });
            }
            Err(e) => {
                log::warn!("[devApi] accept 失败: {}", e);
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
        }
    }
}

// ==================== 请求处理 ====================

async fn handle_conn(app: AppHandle, mut stream: TcpStream) -> io::Result<()> {
    let (head, body_bytes) = match read_request(&mut stream).await {
        Ok(v) => v,
        Err(_) => {
            return write_response(&mut stream, 400, &HashMap::new(), "{\"message\":\"无法解析请求\"}").await;
        }
    };

    let mut lines = head.split("\r\n");
    let request_line = lines.next().unwrap_or("");
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("GET").to_uppercase();
    let target = parts.next().unwrap_or("/").to_string();
    let mut headers: HashMap<String, String> = HashMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }

    let (path, query) = match target.split_once('?') {
        Some((p, q)) => (p.to_string(), format!("?{}", q)),
        None => (target.clone(), String::new()),
    };
    let state = app.state::<DevApiState>();

    if method == "GET" && path == "/__aivs__/health" {
        let body = serde_json::json!({
            "ok": true,
            "service": "aivs-dev-api",
            "port": state.port.load(Ordering::SeqCst),
            "ready": state.ready.load(Ordering::SeqCst),
            "time": chrono::Utc::now().to_rfc3339(),
        });
        return write_response(&mut stream, 200, &HashMap::new(), &body.to_string()).await;
    }
    if method == "GET" && path == "/__aivs__/capabilities" {
        return write_response(&mut stream, 200, &HashMap::new(), &capabilities_body()).await;
    }

    if !authorized(&headers, &state.token) {
        return write_response(
            &mut stream,
            401,
            &HashMap::new(),
            "{\"message\":\"缺少或错误的 Bearer token（见 <app_data>/AI-Video-Studio/dev_api.json）\"}",
        )
        .await;
    }
    if !(path.starts_with("/api/") || path.starts_with("/__aivs__/")) {
        return write_response(
            &mut stream,
            404,
            &HashMap::new(),
            "{\"message\":\"仅开放 /api/* 与 /__aivs__/*\"}",
        )
        .await;
    }
    if app.get_webview_window("main").is_none() {
        return write_response(
            &mut stream,
            503,
            &HashMap::new(),
            "{\"message\":\"主窗口未打开，前端无法执行请求\"}",
        )
        .await;
    }

    let body_json: Option<Value> = if body_bytes.is_empty() {
        None
    } else {
        match serde_json::from_slice(&body_bytes) {
            Ok(v) => Some(v),
            Err(e) => {
                let msg = serde_json::json!({ "message": format!("请求体必须是 JSON: {}", e) });
                return write_response(&mut stream, 400, &HashMap::new(), &msg.to_string()).await;
            }
        }
    };

    // UI 自动化中依赖 WebView2 CDP 的两个动作由 Rust 直接执行；
// 其余 /__aivs__/ui/*（如 reload / open-scene）继续转发给前端路由。
    if matches!(
        (method.as_str(), path.as_str()),
        ("POST", "/__aivs__/ui/click")
            | ("POST", "/__aivs__/ui/move")
            | ("POST", "/__aivs__/ui/screenshot")
            | ("GET", "/__aivs__/ui/screenshot")
    ) {
        return handle_ui_request(&app, &mut stream, &path, &method, body_json).await;
    }

    if !state.ready.load(Ordering::SeqCst) {
        return write_response(
            &mut stream,
            503,
            &HashMap::new(),
            "{\"message\":\"应用尚未就绪（前端桥未注册）\"}",
        )
        .await;
    }

    let id = uuid::Uuid::new_v4().to_string();
    let (tx, rx) = oneshot::channel::<BridgeResponse>();
    // 锁只在同步语句内持有：MutexGuard 不跨 await（否则 future 不是 Send）
    let registered = match state.pending.lock() {
        Ok(mut map) => {
            map.insert(id.clone(), tx);
            true
        }
        Err(_) => false,
    };
    if !registered {
        return write_response(&mut stream, 500, &HashMap::new(), "{\"message\":\"内部锁失败\"}").await;
    }

    let payload = BridgeRequestPayload {
        id: id.clone(),
        url: format!("{}{}", path, query),
        method,
        body: body_json,
    };
    if let Err(e) = app.emit_to("main", "bridge:request", payload) {
        if let Ok(mut map) = state.pending.lock() {
            map.remove(&id);
        }
        let msg = serde_json::json!({ "message": format!("事件投递失败: {}", e) });
        return write_response(&mut stream, 503, &HashMap::new(), &msg.to_string()).await;
    }

    match tokio::time::timeout(Duration::from_secs(REQUEST_TIMEOUT_SECS), rx).await {
        Ok(Ok(resp)) => {
            let mut hs = resp.headers.unwrap_or_default();
            hs.entry("Cache-Control".to_string()).or_insert_with(|| "no-store".to_string());
            write_response(
                &mut stream,
                resp.status.unwrap_or(200),
                &hs,
                &resp.body.unwrap_or_default(),
            )
            .await
        }
        Ok(Err(_)) => {
            write_response(&mut stream, 500, &HashMap::new(), "{\"message\":\"前端响应通道中断\"}").await
        }
        Err(_) => {
            if let Ok(mut map) = state.pending.lock() {
                map.remove(&id);
            }
            write_response(&mut stream, 504, &HashMap::new(), "{\"message\":\"前端超时未响应\"}").await
        }
    }
}

fn authorized(headers: &HashMap<String, String>, token: &str) -> bool {
    if let Some(v) = headers.get("x-aivs-token") {
        if v == token {
            return true;
        }
    }
    if let Some(v) = headers.get("authorization") {
        if let Some(rest) = v.strip_prefix("Bearer ") {
            return rest.trim() == token;
        }
    }
    false
}

async fn read_request(stream: &mut TcpStream) -> io::Result<(String, Vec<u8>)> {
    let mut buf: Vec<u8> = Vec::with_capacity(8192);
    let mut tmp = [0u8; 8192];
    let header_end = loop {
        let n = stream.read(&mut tmp).await?;
        if n == 0 {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "连接被关闭"));
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = find_subsequence(&buf, b"\r\n\r\n") {
            break pos + 4;
        }
        if buf.len() > MAX_HEADER_BYTES {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "请求头过大"));
        }
    };

    let head = String::from_utf8_lossy(&buf[..header_end]).to_string();
    let content_length = head
        .split("\r\n")
        .find_map(|line| {
            let (k, v) = line.split_once(':')?;
            if k.trim().eq_ignore_ascii_case("content-length") {
                v.trim().parse::<usize>().ok()
            } else {
                None
            }
        })
        .unwrap_or(0);
    if content_length > MAX_BODY_BYTES {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "请求体过大"));
    }

    let mut body = buf[header_end..].to_vec();
    while body.len() < content_length {
        let n = stream.read(&mut tmp).await?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&tmp[..n]);
        if body.len() > MAX_BODY_BYTES {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "请求体过大"));
        }
    }
    body.truncate(content_length);
    Ok((head, body))
}

fn find_subsequence(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

async fn write_response(
    stream: &mut TcpStream,
    status: u16,
    headers: &HashMap<String, String>,
    body: &str,
) -> io::Result<()> {
    let reason = match status {
        200 => "OK",
        201 => "Created",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        409 => "Conflict",
        500 => "Internal Server Error",
        503 => "Service Unavailable",
        504 => "Gateway Timeout",
        _ => "OK",
    };
    let mut head = format!(
        "HTTP/1.1 {} {}\r\nContent-Length: {}\r\nConnection: close\r\n",
        status,
        reason,
        body.as_bytes().len()
    );
    let mut has_content_type = false;
    for (k, v) in headers {
        if k.eq_ignore_ascii_case("content-type") {
            has_content_type = true;
        }
        head.push_str(&format!("{}: {}\r\n", k, v));
    }
    if !has_content_type {
        head.push_str("Content-Type: application/json; charset=utf-8\r\n");
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes()).await?;
    stream.write_all(body.as_bytes()).await?;
    stream.flush().await?;
    Ok(())
}

// ==================== 代理光标可视化 ====================
// 智能体（内置动作或外部开发者接口）执行鼠标操作时向前端广播落点，
// 前端绘制一个 pointer-events:none 的光标覆盖层，让用户看见“谁在点哪里”。

#[derive(Clone, Serialize)]
struct AgentMouseEvent {
    kind: String,
    x: f64,
    y: f64,
    button: Option<String>,
    source: String,
}

fn emit_agent_mouse(app: &AppHandle, kind: &str, x: f64, y: f64, button: Option<&str>, source: &str) {
    let _ = app.emit_to(
        "main",
        "agent-mouse:action",
        AgentMouseEvent {
            kind: kind.to_string(),
            x,
            y,
            button: button.map(|s| s.to_string()),
            source: source.to_string(),
        },
    );
}

// ==================== UI 自动化（WebView2 CDP） ====================
//
// 通过 WebView2 DevTools 协议执行「可信」鼠标事件与页面截图：
//  - Input.dispatchMouseEvent 产生的是浏览器级真实输入（触发 hover/focus/click），
//    而不是 JS 合成事件，适合验证依赖原生行为的交互；
//  - Page.captureScreenshot 捕获当前视口（CSS 像素）。
// with_webview 是异步投递到主线程执行，这里用 std channel 等待回调，避免阻塞 UI 线程。

#[cfg(windows)]
async fn handle_ui_request(
    app: &AppHandle,
    stream: &mut TcpStream,
    path: &str,
    method: &str,
    body: Option<Value>,
) -> io::Result<()> {
    let window = match app.get_webview_window("main") {
        Some(w) => w,
        None => {
            return write_response(stream, 503, &HashMap::new(), "{\"message\":\"主窗口未打开\"}").await;
        }
    };

    let result: Result<Value, String> = match (method, path) {
        ("POST", "/__aivs__/ui/click") => {
            let x = body.as_ref().and_then(|v| v.get("x")).and_then(Value::as_f64);
            let y = body.as_ref().and_then(|v| v.get("y")).and_then(Value::as_f64);
            let button = body
                .as_ref()
                .and_then(|v| v.get("button"))
                .and_then(Value::as_str)
                .unwrap_or("left")
                .to_string();
            let result = ui_click(window, body).await;
            if result.is_ok() {
                if let (Some(x), Some(y)) = (x, y) {
                    emit_agent_mouse(app, "click", x, y, Some(&button), "dev-api");
                }
            }
            result
        }
        ("POST", "/__aivs__/ui/move") => {
            let x = body.as_ref().and_then(|v| v.get("x")).and_then(Value::as_f64);
            let y = body.as_ref().and_then(|v| v.get("y")).and_then(Value::as_f64);
            match (x, y) {
                (Some(x), Some(y)) => cdp_call(
                    window,
                    "Input.dispatchMouseEvent",
                    serde_json::json!({ "type": "mouseMoved", "x": x, "y": y, "button": "none", "buttons": 0 }),
                )
                .await
                .map(|_| {
                    emit_agent_mouse(app, "move", x, y, None, "dev-api");
                    serde_json::json!({ "ok": true, "x": x, "y": y })
                }),
                _ => Err("缺少 x/y".to_string()),
            }
        }
        ("POST", "/__aivs__/ui/screenshot") => {
            let inline = body
                .as_ref()
                .and_then(|v| v.get("inline"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            ui_screenshot(app, window, inline).await
        }
        ("GET", "/__aivs__/ui/screenshot") => ui_screenshot(app, window, false).await,
        _ => {
            let msg = serde_json::json!({ "message": format!("未知的 UI 接口：{} {}", method, path) });
            return write_response(stream, 404, &HashMap::new(), &msg.to_string()).await;
        }
    };

    match result {
        Ok(v) => write_response(stream, 200, &HashMap::new(), &v.to_string()).await,
        Err(e) => {
            let msg = serde_json::json!({ "message": e });
            write_response(stream, 500, &HashMap::new(), &msg.to_string()).await
        }
    }
}

#[cfg(not(windows))]
async fn handle_ui_request(
    _app: &AppHandle,
    stream: &mut TcpStream,
    _path: &str,
    _method: &str,
    _body: Option<Value>,
) -> io::Result<()> {
    write_response(
        stream,
        501,
        &HashMap::new(),
        "{\"message\":\"UI 自动化仅支持 Windows（WebView2 CDP）\"}",
    )
    .await
}

#[cfg(windows)]
async fn cdp_call(
    window: tauri::WebviewWindow,
    method: &'static str,
    params: Value,
) -> Result<Value, String> {
    let params_text = params.to_string();
    let raw = tokio::task::spawn_blocking(move || cdp_call_blocking(window, method, params_text))
        .await
        .map_err(|e| format!("CDP 任务失败: {}", e))??;
    serde_json::from_str(&raw).map_err(|e| {
        format!(
            "CDP 返回非 JSON: {}（{}）",
            e,
            raw.chars().take(200).collect::<String>()
        )
    })
}

#[cfg(windows)]
fn cdp_call_blocking(
    window: tauri::WebviewWindow,
    method: &'static str,
    params: String,
) -> Result<String, String> {
    use webview2_com::CallDevToolsProtocolMethodCompletedHandler;
    use windows::core::HSTRING;

    let (tx, rx) = std::sync::mpsc::channel::<Result<String, String>>();
    let tx_fail = tx.clone();
    window
        .with_webview(move |pw| {
            let controller = pw.controller();
            let core = match unsafe { controller.CoreWebView2() } {
                Ok(c) => c,
                Err(e) => {
                    let _ = tx.send(Err(format!("获取 CoreWebView2 失败: {}", e)));
                    return;
                }
            };
            let handler = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(
                move |status, result| {
                    let _ = tx.send(match status {
                        Ok(()) => Ok(result),
                        Err(e) => Err(format!("CDP {} 失败: {}", method, e)),
                    });
                    Ok(())
                },
            ));
            let method_h = HSTRING::from(method);
            let params_h = HSTRING::from(params);
            if let Err(e) = unsafe { core.CallDevToolsProtocolMethod(&method_h, &params_h, &handler) } {
                let _ = tx_fail.send(Err(format!("调用 CDP 失败: {}", e)));
            }
        })
        .map_err(|e| format!("WebView 调度失败: {}", e))?;

    rx.recv_timeout(Duration::from_secs(30))
        .map_err(|_| "CDP 响应超时".to_string())?
}

#[cfg(windows)]
async fn ui_click(window: tauri::WebviewWindow, body: Option<Value>) -> Result<Value, String> {
    let v = body.ok_or_else(|| "请求体缺少 {x, y}".to_string())?;
    let x = v.get("x").and_then(Value::as_f64).ok_or("缺少数值 x（CSS 像素）")?;
    let y = v.get("y").and_then(Value::as_f64).ok_or("缺少数值 y（CSS 像素）")?;
    let button = v.get("button").and_then(Value::as_str).unwrap_or("left").to_string();
    if !matches!(button.as_str(), "left" | "right" | "middle") {
        return Err("button 仅支持 left/right/middle".to_string());
    }
    let click_count = v
        .get("clickCount")
        .and_then(Value::as_i64)
        .unwrap_or(1)
        .clamp(1, 3);

    cdp_call(
        window.clone(),
        "Input.dispatchMouseEvent",
        serde_json::json!({ "type": "mouseMoved", "x": x, "y": y, "button": "none", "buttons": 0 }),
    )
    .await?;
    cdp_call(
        window.clone(),
        "Input.dispatchMouseEvent",
        serde_json::json!({
            "type": "mousePressed", "x": x, "y": y,
            "button": button.clone(), "buttons": 1, "clickCount": click_count
        }),
    )
    .await?;
    cdp_call(
        window.clone(),
        "Input.dispatchMouseEvent",
        serde_json::json!({
            "type": "mouseReleased", "x": x, "y": y,
            "button": button.clone(), "buttons": 0, "clickCount": click_count
        }),
    )
    .await?;

    // 回读坐标下的元素，便于调用方确认点中了什么
    let expr = format!(
        "(() => {{ const el = document.elementFromPoint({x}, {y}); if (!el) return null; \
return {{ tag: el.tagName, id: el.id || '', className: String(el.className || '').slice(0, 120), \
text: String(el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 120) }}; }})()"
    );
    let (target, target_error) = match cdp_call(
        window,
        "Runtime.evaluate",
        serde_json::json!({ "expression": expr, "returnByValue": true }),
    )
    .await
    {
        // Runtime.evaluate 的返回体即 { result: RemoteObject }，对象值在 /result/value
        Ok(v) => (v.pointer("/result/value").cloned().unwrap_or(Value::Null), Value::Null),
        Err(e) => (Value::Null, Value::String(e)),
    };

    Ok(serde_json::json!({
        "ok": true,
        "x": x,
        "y": y,
        "button": button,
        "clickCount": click_count,
        "target": target,
        "targetError": target_error,
    }))
}

#[cfg(windows)]
async fn ui_screenshot(
    app: &AppHandle,
    window: tauri::WebviewWindow,
    inline: bool,
) -> Result<Value, String> {
    use base64::Engine as _;

    let shot = cdp_call(
        window.clone(),
        "Page.captureScreenshot",
        serde_json::json!({ "format": "png", "fromSurface": true, "captureBeyondViewport": false }),
    )
    .await?;
    let data = shot
        .get("data")
        .and_then(Value::as_str)
        .ok_or("截图返回缺少 data")?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|e| format!("截图 base64 解码失败: {}", e))?;

    let root = app.state::<crate::commands::AppState>().storage.root.clone();
    let dir = root.join("dev_shots");
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建截图目录失败: {}", e))?;
    let name = format!("shot-{}.png", chrono::Local::now().format("%Y%m%d-%H%M%S-%3f"));
    let path = dir.join(name);
    std::fs::write(&path, &bytes).map_err(|e| format!("写入截图失败: {}", e))?;
    prune_shots(&dir, 60);

    let (width, height) = png_size(&bytes);
    // 截图是设备像素（DPR 缩放），点击坐标是 CSS 像素；把视口与 DPR 一并返回，便于换算
    let viewport = cdp_call(
        window,
        "Runtime.evaluate",
        serde_json::json!({
            "expression": "({ dpr: window.devicePixelRatio, width: window.innerWidth, height: window.innerHeight })",
            "returnByValue": true
        }),
    )
    .await
    .ok()
    .and_then(|v| v.pointer("/result/value").cloned())
    .unwrap_or(Value::Null);

    let mut out = serde_json::json!({
        "ok": true,
        "path": path.to_string_lossy(),
        "bytes": bytes.len(),
        "width": width,
        "height": height,
        "viewport": viewport,
    });
    if inline {
        if let Value::Object(map) = &mut out {
            map.insert("base64".to_string(), Value::String(data.to_string()));
        }
    }
    Ok(out)
}

// ==================== 智能体鼠标动作（Tauri 命令） ====================
// 与应用内动作系统对接：智能体先 ui_find 拿坐标，再 ui_click/ui_move 执行真实鼠标操作。
// 与 /__aivs__/ui/* 共用 WebView2 CDP 的可信输入实现。

#[tauri::command]
pub async fn ui_agent_move(app: AppHandle, x: f64, y: f64) -> Result<Value, String> {
    #[cfg(windows)]
    {
        let window = app.get_webview_window("main").ok_or("主窗口未打开")?;
        cdp_call(
            window,
            "Input.dispatchMouseEvent",
            serde_json::json!({ "type": "mouseMoved", "x": x, "y": y, "button": "none", "buttons": 0 }),
        )
        .await?;
        emit_agent_mouse(&app, "move", x, y, None, "agent");
        return Ok(serde_json::json!({ "success": true, "x": x, "y": y }));
    }
    #[cfg(not(windows))]
    {
        let _ = (app, x, y);
        Err("鼠标模拟仅支持 Windows（WebView2）".to_string())
    }
}

/// 危险按钮关键词：命中时默认拦截，需调用方显式 confirm=true。
const DESTRUCTIVE_LABELS: [&str; 9] = [
    "删除", "清空", "重置", "覆盖", "卸载", "退出", "支付", "购买", "恢复默认",
];

#[tauri::command]
pub async fn ui_agent_click(
    app: AppHandle,
    x: f64,
    y: f64,
    button: Option<String>,
    click_count: Option<i64>,
    confirm: Option<bool>,
) -> Result<Value, String> {
    #[cfg(windows)]
    {
        let window = app.get_webview_window("main").ok_or("主窗口未打开")?;
        // 预检落点元素：危险按钮默认不点，避免智能体误触删除/覆盖类操作。
        let probe = format!(
            "(() => {{ const el = document.elementFromPoint({x}, {y}); if (!el) return null; \
const t = el.closest('button,a,[role=\\\"button\\\"],label,[role=\\\"menuitem\\\"]') || el; \
return {{ text: String(t.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80), \
aria: t.getAttribute('aria-label') || '', title: t.getAttribute('title') || '' }}; }})()"
        );
        if let Ok(evaluated) = cdp_call(
            window.clone(),
            "Runtime.evaluate",
            serde_json::json!({ "expression": probe, "returnByValue": true }),
        )
        .await
        {
            if let Some(target) = evaluated.pointer("/result/value") {
                let label = format!(
                    "{} {} {}",
                    target.get("text").and_then(Value::as_str).unwrap_or(""),
                    target.get("aria").and_then(Value::as_str).unwrap_or(""),
                    target.get("title").and_then(Value::as_str).unwrap_or(""),
                );
                if confirm != Some(true) && DESTRUCTIVE_LABELS.iter().any(|word| label.contains(word)) {
                    let shown = label.split_whitespace().collect::<Vec<_>>().join(" ");
                    return Err(format!(
                        "目标按钮疑似破坏性操作（{}），已拦截。若用户已明确要求执行，请带 confirm=true 重试",
                        if shown.is_empty() { "无文本".to_string() } else { shown.chars().take(60).collect() }
                    ));
                }
            }
        }
        let btn = button.unwrap_or_else(|| "left".to_string());
        let body = serde_json::json!({
            "x": x,
            "y": y,
            "button": btn.clone(),
            "clickCount": click_count.unwrap_or(1),
        });
        let result = ui_click(window, Some(body)).await;
        if result.is_ok() {
            emit_agent_mouse(&app, "click", x, y, Some(&btn), "agent");
        }
        return result;
    }
    #[cfg(not(windows))]
    {
        let _ = (app, x, y, button, click_count, confirm);
        Err("鼠标模拟仅支持 Windows（WebView2）".to_string())
    }
}

/// 在界面查找可点击元素：优先交互元素（按钮/链接/输入框/带 role 的控件），
/// 找不到再用普通文本节点兜底。返回视口 CSS 像素的中心坐标与禁用状态。
#[tauri::command]
pub async fn ui_agent_find(
    app: AppHandle,
    text: Option<String>,
    selector: Option<String>,
    limit: Option<usize>,
) -> Result<Value, String> {
    #[cfg(windows)]
    {
        let query = text.unwrap_or_default();
        let sel = selector.unwrap_or_default();
        if query.trim().is_empty() && sel.trim().is_empty() {
            return Err("text 或 selector 至少提供一个".to_string());
        }
        let lim = limit.unwrap_or(8).clamp(1, 20);
        let template = r#"(() => {
  const q = __Q__; const sel = __SEL__; const lim = __LIM__;
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const collect = (nodes, fallback) => {
    const hits = [];
    for (const el of nodes) {
      const rect = el.getBoundingClientRect();
      if (rect.width < 2 || rect.height < 2) continue;
      if (rect.bottom < 0 || rect.right < 0 || rect.top > innerHeight || rect.left > innerWidth) continue;
      const style = getComputedStyle(el);
      if (style.visibility === 'hidden' || style.display === 'none' || style.pointerEvents === 'none') continue;
      const text = norm(el.textContent);
      const aria = norm(el.getAttribute('aria-label'));
      const title = norm(el.getAttribute('title'));
      const textHit = !!q && text.includes(q);
      const labelHit = !!q && (aria.includes(q) || title.includes(q));
      if (!sel && !textHit && !labelHit) continue;
      if (fallback && !labelHit && text.length > 200) continue;
      hits.push({
        tag: el.tagName,
        text: text.slice(0, 100),
        aria,
        title,
        x: Math.round(rect.left + rect.width / 2),
        y: Math.round(rect.top + rect.height / 2),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        disabled: !!(el.disabled || el.getAttribute('aria-disabled') === 'true'),
        _score: sel ? 0 : (labelHit ? 0 : text.length),
      });
      if (hits.length >= 200) break;
    }
    hits.sort((a, b) => a._score - b._score || a.text.length - b.text.length);
    const seen = new Set();
    const out = [];
    for (const hit of hits) {
      const key = hit.x + ':' + hit.y + ':' + hit.tag;
      if (seen.has(key)) continue;
      seen.add(key);
      delete hit._score;
      out.push(hit);
      if (out.length >= lim) break;
    }
    return out;
  };
  if (sel) return collect(Array.from(document.querySelectorAll(sel)), false);
  const interactive = collect(Array.from(document.querySelectorAll(
    'button,a,input,textarea,select,label,[role="button"],[role="tab"],[role="menuitem"],[role="option"],[aria-label],[title]'
  )), false);
  if (interactive.length) return interactive;
  return collect(Array.from(document.querySelectorAll('div,span,h1,h2,h3,p')), true);
})()"#;
        let q_json = serde_json::to_string(&query).map_err(|e| e.to_string())?;
        let sel_json = serde_json::to_string(&sel).map_err(|e| e.to_string())?;
        let expr = template
            .replace("__Q__", &q_json)
            .replace("__SEL__", &sel_json)
            .replace("__LIM__", &lim.to_string());
        let window = app.get_webview_window("main").ok_or("主窗口未打开")?;
        let evaluated = cdp_call(
            window,
            "Runtime.evaluate",
            serde_json::json!({ "expression": expr, "returnByValue": true }),
        )
        .await?;
        return Ok(evaluated
            .pointer("/result/value")
            .cloned()
            .unwrap_or(Value::Array(Vec::new())));
    }
    #[cfg(not(windows))]
    {
        let _ = (app, text, selector, limit);
        Err("鼠标模拟仅支持 Windows（WebView2）".to_string())
    }
}

#[cfg(windows)]
fn png_size(bytes: &[u8]) -> (u32, u32) {
    if bytes.len() >= 24 && &bytes[..8] == b"\x89PNG\r\n\x1a\n" {
        let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
        let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
        (w, h)
    } else {
        (0, 0)
    }
}

#[cfg(windows)]
fn prune_shots(dir: &std::path::Path, keep: usize) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<(std::time::SystemTime, std::path::PathBuf)> = entries
        .flatten()
        .filter_map(|e| {
            let p = e.path();
            if p.extension().and_then(|s| s.to_str()) != Some("png") {
                return None;
            }
            let t = e.metadata().ok().and_then(|m| m.modified().ok())?;
            Some((t, p))
        })
        .collect();
    if files.len() <= keep {
        return;
    }
    files.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, p) in files.into_iter().skip(keep) {
        let _ = std::fs::remove_file(p);
    }
}

/// 对外能力清单：给 AI 开发工具做发现用，与前端实际路由一一对应。
fn capabilities_body() -> String {
    serde_json::json!({
        "service": "aivs-dev-api",
        "version": 1,
        "auth": "Authorization: Bearer <token>（<app_data>/AI-Video-Studio/dev_api.json）",
        "transport": "HTTP/1.1，JSON 请求体；耗时任务统一返回 jobId，再用 /api/workflows/:jobId 轮询",
        "features": [
            {
                "id": "projects",
                "description": "工程生命周期（建工程并自动激活、打开、当前工程）",
                "endpoints": [
                    "GET  /__aivs__/projects",
                    "POST /__aivs__/projects {name, projectType?, parentDir?, description?, open?}",
                    "POST /__aivs__/projects/open {path}",
                    "GET  /__aivs__/project/active"
                ]
            },
            {
                "id": "scripts",
                "description": "剧本生成/优化/分析/导入（同步调用，最长约 3 分钟）",
                "endpoints": [
                    "POST /api/scripts/generate {projectId, title?, description, length?, textModel, episodeNumber?}",
                    "POST /api/scripts/optimize {content|scriptId, instruction, projectId?, textModel?, saveMode?}",
                    "POST /api/scripts/analyze {content|scriptId, projectId?, textModel?}",
                    "POST /api/scripts/upload {projectId, content, title?, episodeNumber?, mode?}",
                    "GET  /api/scripts/library?projectId="
                ]
            },
            {
                "id": "storyboards",
                "description": "智能拆分与分镜 CRUD；拆分同步落库后返回完成态 jobId",
                "endpoints": [
                    "POST /api/storyboards/auto-generate/{scriptId} {textModel?, appendMode?, conflictStrategy?}",
                    "GET  /api/storyboards/{scriptId}",
                    "GET  /api/storyboards/project/{projectId}/standalone?episode=",
                    "POST /api/storyboards/add {projectId, episodeNumber?, ...scene}",
                    "PATCH /api/storyboards/{id}/content {projectId, description?, first_frame_prompt?, video_prompt?, location?, characters?, ...}",
                    "PATCH /api/storyboards/{id}/media {projectId, imageUrl?, startFrame?, endFrame?, videoUrl?}（媒体变化自动记录历史版本；传 null 可清空）",
                    "GET  /api/storyboards/{id}/frame-history（首尾帧+视频历史版本列表，旧工程自动补录当前版本）",
                    "PUT  /api/storyboards/{id}/frame-history/restore {batchId?|historyId?}（恢复某历史版本到分镜当前）",
                    "DELETE /api/storyboards/{id}/frame-history {batchId?|historyId?}（删除非当前历史版本）",
                    "POST /api/storyboards/{id}/character-check {projectId?, frameUrl?, modelName?}（只判定首帧与角色定妆参考图是否相似）",
                    "POST /api/storyboards/{id}/character-check {projectId?, fix:true, maxRegenerations?=2, imageModel?, modelName?}（不一致自动重出首帧并复检，重出记入历史）"
                ]
            },
            {
                "id": "assets",
                "description": "角色/场景/影棚/道具等资产 CRUD 与出图（异步 jobId）",
                "endpoints": [
                    "GET  /api/characters?projectId=",
                    "POST /api/characters/{id}/generate-views {projectId, imageModel}",
                    "GET  /api/scenes?projectId=",
                    "POST /api/scenes/{id}/generate-image {projectId, imageModel, aspectRatio?}",
                    "GET  /api/studios?projectId=",
                    "POST /api/studios/{id}/generate-nine-grid {projectId, imageModel}",
                    "GET  /api/props",
                    "POST /api/props/{id}/generate-image {projectId, imageModel}"
                ]
            },
            {
                "id": "generation",
                "description": "出帧/出视频/提示词优化等付费工作流（异步 jobId；出帧前有资产就绪门禁；出视频前自动做角色一致性校验：首帧与角色定妆参考图不相似会自动重出首帧并复检，默认最多 2 次，仍不一致则 400 阻断；params.characterCheck=false 可关闭，characterCheckMaxRetries 可调次数；响应与任务 params.characterCheck 带校验结果）",
                "endpoints": [
                    "POST /api/workflows {workflowType, projectId, params}",
                    "GET  /api/workflows/{jobId}",
                    "GET  /api/workflows/active?projectId=",
                    "POST /api/workflows/{jobId}/cancel|resume|consume"
                ]
            },
            {
                "id": "models",
                "description": "已配置的模型目录（含能力类别；密钥不出应用）",
                "endpoints": [
                    "GET /api/ai-models"
                ]
            },
            {
                "id": "edits",
                "description": "剪辑拼接时间线：按分镜/工程素材/URL 拼接片段并裁剪区间，应用内预览，原生 ffmpeg 导出成片",
                "endpoints": [
                    "GET  /api/edits?projectId=|projectPath=（列出时间线）",
                    "POST /api/edits {projectId|projectPath, name?, clips:[{storyboardId|mediaFile|url, inSec?, outSec?, name?, durationSec?}]}",
                    "GET  /api/edits/{id}",
                    "PATCH /api/edits/{id} {projectId|projectPath, name?, clips?}（改名/重排/裁剪/增删片段）",
                    "DELETE /api/edits/{id} {projectId|projectPath}",
                    "POST /api/edits/{id}/export {projectId|projectPath, resolution?=480p|720p|1080p, quality?=low|medium|high, fps?, outputName?}（同步执行，产物落 <project>/exports/；需本机可用 ffmpeg）",
                    "POST /__aivs__/ui/preview-edit {editId, projectPath?, autoplay?}（界面打开剪辑预览弹窗）",
                    "POST /__aivs__/ui/close-preview（关闭剪辑预览弹窗）"
                ]
            },
            {
                "id": "ui-automation",
                "description": "模拟可信鼠标点击与页面截图（Windows/WebView2，走 DevTools 协议；坐标为视口 CSS 像素）",
                "endpoints": [
                    "POST /__aivs__/ui/click {x, y, button?=left|right|middle, clickCount?}",
                    "POST /__aivs__/ui/move {x, y}（移动代理光标）",
                    "POST /__aivs__/ui/screenshot {inline?}",
                    "GET  /__aivs__/ui/screenshot",
                    "POST /__aivs__/ui/open-scene {sceneId}（前端执行：工作台已加载该分镜时打开标签页）",
                    "POST /__aivs__/ui/navigate {hash}（前端执行：路由级导航，如 #/storyboard?scriptId=1）",
                    "POST /__aivs__/ui/reload（前端执行：整页重载，用于让 UI 切到当前工程）"
                ]
            }
        ],
        "notes": [
            "付费生成需要设置中已配置有效模型密钥；具体费用由厂商计费。",
            "出帧/出视频受资产就绪门禁：角色三视图齐、影棚有图、视频需首帧。",
            "截图保存于 <app_data>/AI-Video-Studio/dev_shots（保留最近 60 张）；inline=true 时额外返回 base64。",
            "截图是设备像素（含 DPR 缩放），点击坐标 x/y 是 CSS 像素；截图响应里的 viewport 给出 dpr 与视口尺寸，便于换算。",
            "点击为浏览器级可信输入，会真实触发 hover/focus/click；响应 target 为点击位置元素摘要，请用截图核验结果。",
            "应用主窗口关闭后接口不可用；/__aivs__/health 可探活。"
        ]
    })
    .to_string()
}