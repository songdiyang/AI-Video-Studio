// 模块声明
mod commands;
mod dev_api;
mod media_export;
mod night_light;
mod package;
mod queue;
mod secrets;
mod snapshots;
mod storage;
mod windows;

use commands::*;
use queue::Queue;
use storage::StoragePaths;
use std::sync::Arc;
use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  let builder = tauri::Builder::default();
  // 单实例只在打包版启用：开发版与已安装版共用 identifier，
  // 若 dev 也注册单实例，打开已安装版本后 dev 会直接被拦下退出。
  #[cfg(not(debug_assertions))]
  let builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
    if let Some(path) = commands::package_arg(&argv) {
      commands::handle_open_package(app, path);
    }
  }));

  // 自动更新（桌面端）：前端启动后静默检查 GitHub Release，发现新版提示安装
  #[cfg(desktop)]
  let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());

  builder
    // 窗口销毁时释放它占用的工程（同一工程不允许多窗口重复打开）
    .on_window_event(|window, event| {
      if matches!(event, tauri::WindowEvent::Destroyed) {
        windows::release_window(window.app_handle(), window.label());
      }
    })
    .setup(|app| {
      // 初始化日志
      if cfg!(debug_assertions) {
        app.handle().plugin(
          tauri_plugin_log::Builder::default()
            .level(log::LevelFilter::Info)
            .build(),
        )?;
      }

      // 初始化存储路径
      let storage = StoragePaths::new(&app.handle())
        .expect("Failed to initialize storage paths");

      // 任务队列持久化文件路径（在 storage 被移动前进出）
      let queue_path = storage.root.join("workflow_queue.json");

      // 注册应用状态
      app.manage(AppState { storage, pending_open: std::sync::Mutex::new(None) });

      // 冷启动兜底：批量授予已注册工程的 media/ 目录读取权限。
      // 前端恢复上次工程只读注册表清单、不走 open_project，缺少此步素材会因 asset 协议无权限而裂图
      let registry_root = app.state::<AppState>().storage.root.clone();
      for entry in crate::storage::read_registry(&registry_root) {
        commands::grant_project_media_scope(app.handle(), &entry.path);
      }

      // 打包版启动时自动注册 .jzp 文件关联（指向当前 exe，绿色版同样适用）
      #[cfg(all(target_os = "windows", not(debug_assertions)))]
      {
        if let Err(err) = commands::ensure_jzp_association() {
          log::warn!("自动注册 .jzp 文件关联失败: {}", err);
        }
      }

      // 注册后台任务队列（Rust 托管 worker），并恢复未完成任务
      let queue = Queue::new(app.handle().clone(), queue_path);
      app.manage(Arc::clone(&queue));
      queue.load_and_resume();

      // 开发者 API 桥：本机回环 HTTP → 前端本地路由（全部 /api 能力可脱离 UI 调用）
      app.manage(dev_api::create_state());
      dev_api::spawn(app.handle().clone());

      // 夜间模式监听：主题选“跟随夜间模式”时，前端根据事件切换深/浅色
      night_light::spawn_watcher(app.handle().clone());

      // 多窗口：注册窗口级工程占用表（同一工程只允许一个窗口打开）
      windows::init(app);

      // 注册插件
      app.handle().plugin(tauri_plugin_dialog::init())?;
      app.handle().plugin(tauri_plugin_os::init())?;
      app.handle().plugin(tauri_plugin_process::init())?;
      app.handle().plugin(tauri_plugin_notification::init())?;

      // 通过文件关联/命令行启动（双击 .jzp）：启动后直接导入/打开
      let args: Vec<String> = std::env::args().collect();
      if let Some(path) = commands::package_arg(&args) {
        commands::handle_open_package(app.handle(), path);
      }

      Ok(())
    })
    .invoke_handler(tauri::generate_handler![
      // 项目管理（本地 .jzp 工程）
      create_project,
      list_projects,
      open_project,
      grant_project_scope,
      register_project,
      delete_project,
      update_project_manifest,
      save_project_data,
      load_project_data,
      read_app_doc,
      write_app_doc,
      // 工程快照（不可逆操作前的后悔药）
      snapshots::create_project_snapshot,
      snapshots::list_project_snapshots,
      snapshots::restore_project_snapshot,
      snapshots::delete_project_snapshot,
      // API 密钥保险箱（Windows DPAPI）
      secrets::secret_set,
      secrets::secret_get,
      secrets::secret_delete,
      get_default_projects_root,
      import_project_package,
      export_project_package,
      take_pending_project,
      register_jzp_association,
      night_light::get_night_light_enabled,
      // 原生 ffmpeg 导出（桌面 sidecar/PATH，替代浏览器 wasm 软编码）
      media_export::native_ffmpeg_probe,
      media_export::native_ffmpeg_export,
      media_export::save_export_file,
      media_export::save_media_bytes,
      media_export::export_videos_zip,
      windows::open_project_window,
      windows::claim_project_window,
      
      // 文件操作
      show_in_explorer,
      open_file,
      import_media_file,
      download_media_file,
      read_media_data_url,
      probe_media_file,
      
      // 路径获取
      get_app_data_dir,
      get_project_dir,

      // AI 厂商代理（规避 CORS）与可灵签名
      ai_proxy,
      ai_proxy_stream,
      kling_sign_jwt,

      // 开发者 API 桥（前端注册监听后置 ready；前端回执 HTTP 响应）
      dev_api::bridge_ready,
      dev_api::bridge_respond,
      // 智能体鼠标动作（真实 WebView2 输入）
      dev_api::ui_agent_find,
      dev_api::ui_agent_click,
      dev_api::ui_agent_move,

      // Rust 托管任务队列（提交/查询/列表/取消/续跑/消费）
      queue::queue_submit,
      queue::queue_get,
      queue::queue_list,
      queue::queue_cancel,
      queue::queue_resume,
      queue::queue_consume,
      queue::queue_consume_all_failed,
    ])
    .run(tauri::generate_context!())
    .expect("error while running tauri application");
}
