// 开发者 API 扩展路由（/__aivs__/*）
//
// Rust 侧 dev_api 把 HTTP 请求转发进来，普通 /api/* 直接走既有本地路由；
// 这里补齐不隶属于 /api 的工程生命周期能力：列表 / 新建（可自动激活）/ 打开 / 当前工程。
// 与 UI 共用 localApi 的同一实现，返回形状与 ProjectMetadata 一致。

import { createProject, listProjects, openProject } from './localApi';
import { getActiveProjectId, getActiveProjectPath, setActiveProject } from './localStore';
import { localProjectId } from './projects';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

export async function handleDevRoutes(url: URL, method: string, body: any): Promise<Response | null> {
  if (!url.pathname.startsWith('/__aivs__/')) return null;
  const m = method.toUpperCase();

  if (url.pathname === '/__aivs__/projects' && m === 'GET') {
    return json({ projects: await listProjects() });
  }

  if (url.pathname === '/__aivs__/projects' && m === 'POST') {
    const name = str(body?.name);
    if (!name) return json({ message: '缺少工程名 name' }, 400);
    const meta = await createProject({
      name,
      description: str(body?.description) || undefined,
      project_type: str(body?.projectType) || str(body?.project_type) || 'comic_drama',
      parent_dir: str(body?.parentDir) || str(body?.parent_dir) || null,
    });
    const path = meta.path || '';
    const activated = body?.open !== false && !!path;
    if (activated) {
      const opened = await openProject(path);
      const id = localProjectId(path);
      setActiveProject({ id, local_path: path });
      // 供 /__aivs__/ui/reload 后由 WorkbenchProvider 恢复该工程
      localStorage.setItem('nanostory_last_project_id', String(id));
      return json({ ok: true, projectId: id, project: opened, activated: true });
    }
    return json({ ok: true, projectId: path ? localProjectId(path) : null, project: meta, activated: false });
  }

  if (url.pathname === '/__aivs__/projects/open' && m === 'POST') {
    const path = str(body?.path);
    if (!path) return json({ message: '缺少工程路径 path' }, 400);
    const opened = await openProject(path);
    const id = localProjectId(path);
    setActiveProject({ id, local_path: path });
    localStorage.setItem('nanostory_last_project_id', String(id));
    return json({ ok: true, projectId: id, project: opened, activated: true });
  }

  if (url.pathname === '/__aivs__/project/active' && m === 'GET') {
    const path = getActiveProjectPath();
    return json({ path, projectId: path ? (getActiveProjectId() ?? localProjectId(path)) : null });
  }

  // 整页重载：让 WorkbenchProvider 按 nanostory_last_project_id 恢复当前工程。
  // 先回包再刷新，避免调用方拿到网络错误。
  if (url.pathname === '/__aivs__/ui/reload' && m === 'POST') {
    setTimeout(() => window.location.reload(), 150);
    return json({ ok: true, reloading: true });
  }

  // 打开指定分镜标签页（等价于用户在分镜列表点击该分镜）。
// 仅当当前工作台已加载该分镜时生效；否则请改用 /__aivs__/ui/navigate 切到分镜页。
  if (url.pathname === '/__aivs__/ui/open-scene' && m === 'POST') {
    const sceneId = Number(body?.sceneId);
    if (!Number.isFinite(sceneId) || sceneId <= 0) return json({ message: '缺少有效的 sceneId' }, 400);
    window.dispatchEvent(new CustomEvent('openSceneTab', { detail: { sceneId } }));
    return json({
      ok: true,
      sceneId,
      note: '仅当当前工作台已加载该分镜时才会打开标签页；可先 POST /__aivs__/ui/navigate {"hash":"#/storyboard?scriptId=…"}',
    });
  }

  // 路由级导航（HashRouter）：用于让界面稳定切到指定页面后再截图，例如剧本分镜页
  if (url.pathname === '/__aivs__/ui/navigate' && m === 'POST') {
    const hash = str(body?.hash);
    if (!hash.startsWith('#/')) return json({ message: 'hash 必须以 #/ 开头，例如 #/storyboard?scriptId=1' }, 400);
    location.hash = hash;
    return json({ ok: true, hash });
  }

  // 打开剪辑拼接预览弹窗：由全局 EditPreviewHost 监听事件后拉取时间线并播放
  if (url.pathname === '/__aivs__/ui/preview-edit' && m === 'POST') {
    const editId = Number(body?.editId ?? body?.edit_id);
    if (!Number.isFinite(editId) || editId <= 0) return json({ message: '缺少有效的 editId' }, 400);
    const projectPath = str(body?.projectPath) || str(body?.project_path) || getActiveProjectPath() || '';
    const autoplay = body?.autoplay !== false;
    window.dispatchEvent(new CustomEvent('aivs:preview-edit', {
      detail: { editId, projectPath, autoplay },
    }));
    return json({
      ok: true,
      editId,
      projectPath: projectPath || null,
      autoplay,
      note: '已请求界面打开剪辑预览；若弹窗未出现，请确认应用主窗口处于前台',
    });
  }

  if (url.pathname === '/__aivs__/ui/close-preview' && m === 'POST') {
    window.dispatchEvent(new CustomEvent('aivs:close-preview'));
    return json({ ok: true });
  }

  return json({ message: `未知的开发者接口：${method} ${url.pathname}` }, 404);
}