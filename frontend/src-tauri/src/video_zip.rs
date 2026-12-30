//! 分镜视频打包下载（ZIP）。
//!
//! 仅负责把分镜生成产物（本地文件优先，其次是可下载 URL）打包成 ZIP 并让用户选择保存位置，
//! 不涉及视频剪辑/合成导出。

use serde::Deserialize;
use tauri::AppHandle;

/// 一段待打包视频：本地路径优先，其次是可直接下载的 URL
#[derive(Debug, Clone, Deserialize)]
pub struct VideoZipEntry {
    pub name: String,
    pub path: Option<String>,
    pub url: Option<String>,
}

/// 把分镜视频打包成 ZIP 并让用户选择保存位置。
/// 文件名由前端按分镜内容生成；视频已是压缩格式，条目用 Stored 打包，速度快。
#[tauri::command]
pub async fn export_videos_zip(
    app: AppHandle,
    entries: Vec<VideoZipEntry>,
    default_name: String,
) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    if entries.is_empty() {
        return Err("没有可导出的视频".to_string());
    }
    let picked = app
        .dialog()
        .file()
        .set_file_name(&default_name)
        .add_filter("ZIP", &["zip"])
        .blocking_save_file();
    let Some(target) = picked else { return Ok(None) };
    let target = target.into_path().map_err(|e| format!("无效保存路径: {}", e))?;

    let file = std::fs::File::create(&target).map_err(|e| format!("创建压缩包失败: {}", e))?;
    let mut zip = zip::ZipWriter::new(file);
    let options = zip::write::FileOptions::default()
        .compression_method(zip::CompressionMethod::Stored)
        .large_file(true);
    let mut added = 0usize;
    for entry in entries {
        let name = sanitize_zip_entry_name(&entry.name);
        if name.is_empty() {
            continue;
        }
        let bytes: Vec<u8> = if let Some(path) = entry.path.as_deref().map(str::trim).filter(|p| !p.is_empty()) {
            std::fs::read(path).map_err(|e| format!("读取视频失败 {}: {}", path, e))?
        } else if let Some(url) = entry.url.as_deref().map(str::trim).filter(|u| !u.is_empty()) {
            let (bytes, _) = crate::commands::download_http_bytes(url).await?;
            bytes
        } else {
            continue;
        };
        use std::io::Write;
        zip.start_file(&name, options)
            .map_err(|e| format!("写入压缩包条目失败: {}", e))?;
        zip.write_all(&bytes)
            .map_err(|e| format!("写入视频内容失败: {}", e))?;
        added += 1;
    }
    zip.finish().map_err(|e| format!("完成压缩包失败: {}", e))?;
    if added == 0 {
        let _ = std::fs::remove_file(&target);
        return Err("没有可导出的视频文件".to_string());
    }
    Ok(Some(target.to_string_lossy().to_string()))
}

fn sanitize_zip_entry_name(name: &str) -> String {
    let cleaned = name
        .replace(['\\', '/'], "_")
        .replace("..", "_")
        .trim()
        .to_string();
    cleaned
}
