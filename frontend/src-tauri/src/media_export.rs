//! 剪辑拼接导出（原生 ffmpeg）。
//!
//! 智能体/前端把时间线片段（本地文件 + 可选裁剪区间）交给本模块，由原生 ffmpeg
//! 统一编码（缩放补边 / 30fps / H.264 + AAC），拼接为单个 MP4 落入工程 exports/。
//! 片段缺音轨时自动补静音轨，保证 concat 滤镜输入对齐；ffmpeg stderr 的 time= 换算为
//! 进度事件 `edit-export-progress` 回传前端。
//!
//! ffmpeg 解析顺序：环境变量 AIVS_FFMPEG → 资源目录（sidecar）→
//! 应用数据目录 bin/ffmpeg.exe → 开发态 node_modules/ffmpeg-static → PATH。

use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use tauri::{AppHandle, Emitter, Manager};

/// 导出进度事件（payload: { percent, timeSec }）
pub const EDIT_EXPORT_PROGRESS_EVENT: &str = "edit-export-progress";

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditExportClip {
    /// 片段本机绝对路径
    pub path: String,
    #[serde(default)]
    pub in_sec: f64,
    #[serde(default)]
    pub out_sec: Option<f64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditExportRequest {
    /// 工程目录（含 project.json）；导出物落在 <project>/exports/
    pub project_path: String,
    /// 输出文件名（平铺在 exports/ 下，自动清洗并强制 .mp4）
    pub output_name: String,
    pub clips: Vec<EditExportClip>,
    pub width: u32,
    pub height: u32,
    #[serde(default = "default_fps")]
    pub fps: u32,
    #[serde(default = "default_crf")]
    pub crf: u32,
    #[serde(default = "default_preset")]
    pub preset: String,
}

fn default_fps() -> u32 {
    30
}
fn default_crf() -> u32 {
    23
}
fn default_preset() -> String {
    "veryfast".to_string()
}

#[derive(Debug, Clone, Serialize)]
pub struct EditExportOutcome {
    pub output_path: String,
    pub bytes: u64,
    pub duration_sec: f64,
    pub ffmpeg: String,
    pub log_tail: Vec<String>,
}

/// 解析 ffmpeg 可执行文件：环境变量 → 资源目录 → 应用数据目录 → 开发态 node_modules → PATH
fn resolve_ffmpeg(app: &AppHandle) -> PathBuf {
    let names: [&str; 2] = if cfg!(windows) {
        ["ffmpeg.exe", "ffmpeg"]
    } else {
        ["ffmpeg", "ffmpeg.exe"]
    };

    if let Ok(p) = std::env::var("AIVS_FFMPEG") {
        let pb = PathBuf::from(p.trim());
        if pb.is_file() {
            return pb;
        }
    }

    // 打包资源目录（sidecar）：<resource_dir>/ffmpeg(.exe) 或 <resource_dir>/bin/ffmpeg(.exe)
    if let Ok(res) = app.path().resource_dir() {
        for name in names {
            let direct = res.join(name);
            if direct.is_file() {
                return direct;
            }
            let in_bin = res.join("bin").join(name);
            if in_bin.is_file() {
                return in_bin;
            }
        }
    }

    // 应用数据目录：<app_data>/AI-Video-Studio/bin/ffmpeg(.exe)
    if let Some(local) = dirs::data_local_dir() {
        for name in names {
            let p = local.join("AI-Video-Studio").join("bin").join(name);
            if p.is_file() {
                return p;
            }
        }
    }

    // 开发态：cwd 及其父级、可执行文件各级祖先下的 node_modules/ffmpeg-static
    let mut bases: Vec<PathBuf> = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        bases.push(cwd.clone());
        if let Some(parent) = cwd.parent() {
            bases.push(parent.to_path_buf());
            if let Some(grand) = parent.parent() {
                bases.push(grand.to_path_buf());
            }
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        for anc in exe.ancestors() {
            bases.push(anc.to_path_buf());
        }
    }
    for base in bases {
        for rel in [
            "node_modules/ffmpeg-static/ffmpeg.exe",
            "node_modules/ffmpeg-static/ffmpeg",
            "frontend/node_modules/ffmpeg-static/ffmpeg.exe",
            "frontend/node_modules/ffmpeg-static/ffmpeg",
            "src-tauri/node_modules/ffmpeg-static/ffmpeg.exe",
        ] {
            let p = base.join(rel);
            if p.is_file() {
                return p;
            }
        }
    }

    // 回退 PATH
    PathBuf::from("ffmpeg")
}

/// 探测原生 ffmpeg 是否可用，返回版本首行
#[tauri::command]
pub async fn native_ffmpeg_probe(app: AppHandle) -> Result<String, String> {
    let bin = resolve_ffmpeg(&app);
    let out = Command::new(&bin)
        .arg("-version")
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .map_err(|e| {
            format!(
                "未找到可用的 ffmpeg（{}）。请安装 ffmpeg 并加入 PATH，或把 ffmpeg.exe 放到 {}，也可设置环境变量 AIVS_FFMPEG",
                e,
                dirs::data_local_dir()
                    .map(|d| d.join("AI-Video-Studio").join("bin").to_string_lossy().to_string())
                    .unwrap_or_else(|| "<app_data>/AI-Video-Studio/bin".to_string())
            )
        })?;
    if !out.status.success() {
        return Err("ffmpeg 返回非零退出码".to_string());
    }
    let text = String::from_utf8_lossy(&out.stdout);
    Ok(text.lines().next().unwrap_or("ffmpeg").to_string())
}

struct ClipProbe {
    duration: f64,
    has_audio: bool,
}

/// 用 `ffmpeg -i` 读取媒体信息：时长（秒）与是否带音轨
fn probe_clip(bin: &Path, path: &str) -> Result<ClipProbe, String> {
    let out = Command::new(bin)
        .args(["-hide_banner", "-i", path])
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| format!("无法启动 ffmpeg 探测片段（{}）: {}", path, e))?;
    let text = String::from_utf8_lossy(&out.stderr);
    let has_audio = text
        .lines()
        .any(|line| line.contains("Stream #") && line.contains("Audio:"));
    let duration = parse_duration(&text).unwrap_or(0.0);
    Ok(ClipProbe { duration, has_audio })
}

fn parse_duration(text: &str) -> Option<f64> {
    for line in text.lines() {
        if let Some(idx) = line.find("Duration:") {
            let rest = line[idx + "Duration:".len()..].trim_start();
            let token: String = rest
                .chars()
                .take_while(|c| c.is_ascii_digit() || *c == ':' || *c == '.')
                .collect();
            let parts: Vec<&str> = token.split(':').collect();
            if parts.len() == 3 {
                let h: f64 = parts[0].parse().ok()?;
                let m: f64 = parts[1].parse().ok()?;
                let s: f64 = parts[2].parse().ok()?;
                let total = h * 3600.0 + m * 60.0 + s;
                if total > 0.0 {
                    return Some(total);
                }
            }
        }
    }
    None
}

fn parse_time_sec(line: &str) -> Option<f64> {
    let idx = line.find("time=")?;
    let rest = &line[idx + 5..];
    let token: String = rest
        .chars()
        .take_while(|c| c.is_ascii_digit() || *c == ':' || *c == '.')
        .collect();
    let parts: Vec<&str> = token.split(':').collect();
    if parts.len() != 3 {
        return None;
    }
    let h: f64 = parts[0].parse().ok()?;
    let m: f64 = parts[1].parse().ok()?;
    let s: f64 = parts[2].parse().ok()?;
    Some(h * 3600.0 + m * 60.0 + s)
}

fn fmt_sec(v: f64) -> String {
    format!("{:.3}", v.max(0.0))
}

/// 输出文件名清洗：禁止路径分隔与穿越，强制 .mp4 后缀
fn sanitize_output_name(raw: &str) -> String {
    let base = raw.trim().trim_end_matches(".mp4");
    let cleaned: String = base
        .chars()
        .map(|c| match c {
            '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\r' | '\n' | '\t' => '_',
            _ => c,
        })
        .collect();
    let cleaned = cleaned.replace("..", "_");
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() {
        "edit.mp4".to_string()
    } else {
        let limited: String = trimmed.chars().take(80).collect();
        format!("{}.mp4", limited)
    }
}

/// 剪辑拼接导出：探测每段音轨/时长 → 统一缩放补边/帧率/音频格式 → concat → libx264 + AAC
#[tauri::command]
pub async fn native_edit_export(
    app: AppHandle,
    req: EditExportRequest,
) -> Result<EditExportOutcome, String> {
    if req.clips.is_empty() {
        return Err("没有可导出的片段".to_string());
    }
    let width = req.width.max(16);
    let height = req.height.max(16);
    let fps = req.fps.clamp(12, 60);
    let crf = req.crf.clamp(0, 51);
    let preset = sanitize_preset(&req.preset);

    let bin = resolve_ffmpeg(&app);

    // 输出目录：<project>/exports/ 并授权 asset 协议读取（预览成片用）
    let exports_dir = PathBuf::from(&req.project_path).join("exports");
    std::fs::create_dir_all(&exports_dir)
        .map_err(|e| format!("无法创建导出目录 {}: {}", exports_dir.display(), e))?;
    if let Err(e) = app.asset_protocol_scope().allow_directory(&exports_dir, true) {
        log::warn!("授权 exports 目录 asset 作用域失败（不影响导出文件落盘）: {}", e);
    }
    let output_name = sanitize_output_name(&req.output_name);
    let output_path = exports_dir.join(&output_name);

    // 探测每段：时长与是否带音轨
    let mut probes: Vec<ClipProbe> = Vec::with_capacity(req.clips.len());
    for (i, clip) in req.clips.iter().enumerate() {
        let p = Path::new(&clip.path);
        if !p.is_file() {
            return Err(format!("第 {} 段文件不存在：{}", i + 1, clip.path));
        }
        let probe = probe_clip(&bin, &clip.path)
            .map_err(|e| format!("探测第 {} 段失败（{}）: {}", i + 1, clip.path, e))?;
        if probe.duration <= 0.0 {
            return Err(format!(
                "无法读取第 {} 段媒体时长（{} 可能不是视频文件）",
                i + 1,
                clip.path
            ));
        }
        probes.push(probe);
    }

    // 组织输入：先所有片段，再为缺音轨的片段补 lavfi 静音源
    let mut args: Vec<String> = vec!["-hide_banner".into(), "-y".into()];
    for clip in &req.clips {
        args.push("-i".into());
        args.push(clip.path.clone());
    }

    let mut filter_parts: Vec<String> = Vec::new();
    let mut concat_inputs: Vec<String> = Vec::new();
    let mut extra_input_idx = req.clips.len();
    let mut total_duration = 0.0f64;

    for (i, clip) in req.clips.iter().enumerate() {
        let probe = &probes[i];
        let src_dur = probe.duration;
        let start = clip.in_sec.max(0.0).min(src_dur);
        let raw_end = clip.out_sec.unwrap_or(src_dur);
        let end = raw_end.min(src_dur).max(start);
        let seg_dur = end - start;
        if seg_dur <= 0.05 {
            return Err(format!(
                "第 {} 段裁剪区间无效（有效范围 0–{:.2}s，得到 {:.2}–{:.2}s）",
                i + 1,
                src_dur,
                clip.in_sec,
                raw_end
            ));
        }
        total_duration += seg_dur;

        filter_parts.push(format!(
            "[{i}:v]trim=start={s}:end={e},setpts=PTS-STARTPTS,scale={w}:{h}:force_original_aspect_ratio=decrease,pad={w}:{h}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps={fps},format=yuv420p[v{i}]",
            i = i,
            s = fmt_sec(start),
            e = fmt_sec(end),
            w = width,
            h = height,
            fps = fps,
        ));

        let audio_src_idx = if probe.has_audio {
            i
        } else {
            let idx = extra_input_idx;
            extra_input_idx += 1;
            args.push("-f".into());
            args.push("lavfi".into());
            args.push("-t".into());
            args.push(fmt_sec(seg_dur));
            args.push("-i".into());
            args.push("anullsrc=channel_layout=stereo:sample_rate=44100".into());
            idx
        };

        filter_parts.push(format!(
            "[{a}:a]atrim=start={s}:end={e},asetpts=PTS-STARTPTS,aresample=44100,aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo[a{i}]",
            a = audio_src_idx,
            s = fmt_sec(if probe.has_audio { start } else { 0.0 }),
            e = fmt_sec(if probe.has_audio { end } else { seg_dur }),
            i = i,
        ));

        concat_inputs.push(format!("[v{i}][a{i}]", i = i));
    }

    let n = req.clips.len();
    filter_parts.push(format!(
        "{}concat=n={}:v=1:a=1[vout][aout]",
        concat_inputs.join(""),
        n
    ));

    args.push("-filter_complex".into());
    args.push(filter_parts.join(";"));
    args.push("-map".into());
    args.push("[vout]".into());
    args.push("-map".into());
    args.push("[aout]".into());
    args.push("-c:v".into());
    args.push("libx264".into());
    args.push("-preset".into());
    args.push(preset);
    args.push("-crf".into());
    args.push(crf.to_string());
    args.push("-pix_fmt".into());
    args.push("yuv420p".into());
    args.push("-c:a".into());
    args.push("aac".into());
    args.push("-b:a".into());
    args.push("160k".into());
    args.push("-ar".into());
    args.push("44100".into());
    args.push("-ac".into());
    args.push("2".into());
    args.push("-movflags".into());
    args.push("+faststart".into());
    args.push(output_path.to_string_lossy().to_string());

    let mut child = Command::new(&bin)
        .args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| {
            format!(
                "无法启动 ffmpeg（{}）: {}。请安装 ffmpeg 并加入 PATH，或把 ffmpeg.exe 放到 {}，也可设置环境变量 AIVS_FFMPEG",
                bin.display(),
                e,
                dirs::data_local_dir()
                    .map(|d| d.join("AI-Video-Studio").join("bin").to_string_lossy().to_string())
                    .unwrap_or_else(|| "<app_data>/AI-Video-Studio/bin".to_string())
            )
        })?;

    let stderr = child.stderr.take().ok_or_else(|| "无法读取 ffmpeg stderr".to_string())?;
    let app_emit = app.clone();
    let hint = total_duration;
    let reader = std::thread::spawn(move || {
        let mut tail: Vec<String> = Vec::new();
        for line in BufReader::new(stderr).lines().map_while(|l| l.ok()) {
            if let Some(sec) = parse_time_sec(&line) {
                let percent = if hint > 0.0 {
                    ((sec / hint) * 100.0).clamp(0.0, 99.0)
                } else {
                    0.0
                };
                let _ = app_emit.emit(
                    EDIT_EXPORT_PROGRESS_EVENT,
                    serde_json::json!({ "percent": percent, "timeSec": sec }),
                );
            }
            tail.push(line);
            if tail.len() > 60 {
                tail.remove(0);
            }
        }
        tail
    });

    let status = child.wait().map_err(|e| format!("等待 ffmpeg 失败: {}", e))?;
    let log_tail = reader.join().unwrap_or_default();
    if !status.success() {
        let _ = std::fs::remove_file(&output_path);
        let detail = log_tail
            .iter()
            .rev()
            .take(12)
            .cloned()
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect::<Vec<_>>()
            .join("\n");
        return Err(format!(
            "ffmpeg 导出失败（退出码 {:?}）：\n{}",
            status.code(),
            detail
        ));
    }
    if !output_path.is_file() {
        return Err("ffmpeg 未生成输出文件".to_string());
    }
    let bytes = std::fs::metadata(&output_path).map(|m| m.len()).unwrap_or(0);
    let _ = app.emit(
        EDIT_EXPORT_PROGRESS_EVENT,
        serde_json::json!({ "percent": 100.0, "timeSec": total_duration }),
    );

    Ok(EditExportOutcome {
        output_path: output_path.to_string_lossy().to_string(),
        bytes,
        duration_sec: total_duration,
        ffmpeg: bin.to_string_lossy().to_string(),
        log_tail: log_tail.into_iter().rev().take(8).collect::<Vec<_>>().into_iter().rev().collect(),
    })
}

fn sanitize_preset(raw: &str) -> String {
    let p = raw.trim().to_lowercase();
    match p.as_str() {
        "ultrafast" | "superfast" | "veryfast" | "faster" | "fast" | "medium" | "slow" | "slower" | "veryslow" => p,
        _ => "veryfast".to_string(),
    }
}
