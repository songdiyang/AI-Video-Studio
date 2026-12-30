# aivs-mcp · AI Video Studio 的 MCP 服务

把本地工程（剧本 / 分镜 / 角色 / 初始状态变种 / 道具 / 影棚 / 快照）以
[Model Context Protocol](https://modelcontextprotocol.io) 开放给**任意外部智能体**：
Claude Desktop、Cursor、Cline、自研 Agent 等只需接一个 stdio MCP 服务，
即可读写 AI Video Studio 的工程数据。

- 直接读写工程目录里的 `project.json` 与 `data/*.json`（与桌面应用同一份数据，无需应用在线）；
- 删除类操作强制 `confirm=true`，执行前**自动打工程快照**（保留最近 10 份，
  与应用内「设置 › 工程设置 › 快照与恢复」完全兼容，可直接还原）；
- 字段白名单 + 路径越界校验；`media/` 素材不会被改写；
- 原子写（tmp + rename），不会产生半截 JSON。

## 安装

需要 Node.js 18+。

```bash
# 本仓库内使用
cd mcp-server
npm install

# 或打包后全局安装（给其它机器/其它软件用）
npm pack                       # 产出 aivs-mcp-1.1.0.tgz
npm install -g ./aivs-mcp-1.1.0.tgz
# 之后命令为 aivs-mcp（等价于 node server.mjs）
```

工程根目录默认是 `文档/AI-Video-Studio作品`（macOS/Linux 为 `~/Documents/AI-Video-Studio作品`），
可用环境变量 `AIVS_PROJECTS_ROOT` 覆盖；每个工具也接受显式 `projectPath`。

## 接入外部软件

通用配置（JSON）——把 `command` 指到本目录的 `server.mjs`：

```json
{
  "mcpServers": {
    "aivs": {
      "command": "node",
      "args": ["D:/path/to/AI-Video-Studio/mcp-server/server.mjs"],
      "env": { "AIVS_PROJECTS_ROOT": "C:/Users/<you>/Documents/AI-Video-Studio作品" }
    }
  }
}
```

- **Claude Desktop**：`claude_desktop_config.json` → `mcpServers`
- **Cursor**：项目根 `.cursor/mcp.json` → `mcpServers`
- **Cline / Roo 等**：MCP Servers → Configure → 同上 JSON
- 全局安装后也可用：`"command": "aivs-mcp"`

## 工具一览

| 工具 | 说明 | 破坏性 |
| --- | --- | --- |
| `list_projects` | 列出本地工程（可传 root） | 否 |
| `project_summary` | 清单 + 剧本/分镜/角色/初始状态变种/道具/影棚/快照数量 | 否 |
| `call_api` | 调用桌面应用开发者接口（需应用在线，自动带本机 token） | 视具体接口 |
| `update_project_meta` | 改工程名/描述 | 否 |
| `list_scenes` / `read_scene` | 分镜列表（台词/旁白/角色/生成状态）/ 单条完整记录 | 否 |
| `create_scene` | 末尾新建分镜（描述/时长/角色/地点/景别/旁白/首尾帧与视频提示词） | 否 |
| `update_scene` | 改描述/出图·首帧·尾帧·视频提示词/时长/地点/景别/情绪/旁白/出场角色道具 | 否 |
| `update_scene_dialogues` | 结构化台词（一行一个说话人；禁止行内「某某：」前缀） | 否 |
| `delete_scene` | 删除分镜 | **是（confirm + 自动快照）** |
| `list_scripts` / `read_script` / `update_script` | 剧本列表 / 全文 / 改标题正文 | 否 |
| `list_characters` / `read_character` / `create_character` / `update_character` | 角色资产 CRUD（只写设定，不触发生图） | 否 |
| `delete_character` | 删除角色并级联清理初始状态变种/服装/设定图、解除分镜绑定 | **是（confirm + 自动快照）** |
| `list_character_states` / `read_character_state` | 初始状态变种列表 / 完整记录（含自定义属性变量） | 否 |
| `create_character_state` | 初始状态三视图完成后新建初始状态变种（可写 `custom_attributes`） | 否 |
| `update_character_state` | 改初始状态变种的名称/外貌/表演参数/标签/属性变量 | 否 |
| `delete_character_state` | 删除单个初始状态变种（含初始状态） | **是（confirm + 自动快照）** |
| `list_props` / `list_studios` | 道具 / 影棚只读摘要 | 否 |
| `read_project_settings` | 工程生成设置（美术风格/写手等） | 否 |
| `list_edits` | 列出剪辑拼接时间线（片段顺序/裁剪区间/成片信息） | 否 |
| `create_edit` | 创建剪辑时间线（`storyboardId` 取分镜视频 / `mediaFile` 取工程素材 / `url`；可传 `inSec`/`outSec` 裁剪） | 否 |
| `update_edit` | 更新剪辑时间线（改名 / 替换片段列表以重排、裁剪、增删） | 否 |
| `delete_edit` | 删除剪辑时间线（不删素材；破坏性：必须 `confirm=true`；执行前自动打快照） | **是（confirm + 自动快照）** |
| `preview_edit` | 在桌面应用内打开剪辑预览弹窗（需应用在线） | 否 |
| `export_edit` | 原生 ffmpeg 把时间线导出为单个 MP4（需应用在线且本机有 ffmpeg；产物落工程 `exports/`） | 否 |
| `create_snapshot` / `list_snapshots` | 手动快照 / 快照列表 | 否 |

资源：`aivs://projects`（工程列表 JSON）。

### 典型对话

> 「列出我的工程」→ `list_projects`
> 「看看《悲伤后遗症》第 1 个分镜」→ `project_summary` → `read_scene`
> 「把第 2 分区描述改成雨夜霓虹，并补两句台词」→ `update_scene` + `update_scene_dialogues`
> 「给这个角色加一个『雨夜』初始状态变种，情绪紧张、手里提着油灯」→ `list_character_states`（确认初始状态齐备）→ `create_character_state`（`custom_attributes:[{key:"情绪",value:"紧张"},{key:"手持",value:"油灯"}]`）
> 「删掉第 5 个分镜」→ `delete_scene`（confirm=true，自动快照）
> 「用应用给这个工程生成一集剧本并拆分分镜」→ `call_api` POST `/api/scripts/generate` → `call_api` POST `/api/storyboards/auto-generate/{scriptId}`
> 「把前三个分镜视频拼成一条 30 秒剪辑，第 2 段掐头去尾，先在应用里预览」→ `create_edit` { clips:[{storyboardId:1},{storyboardId:2,inSec:1,outSec:9},{storyboardId:3}] } → `preview_edit`（应用内弹出分段预览）→ 确认后可 `export_edit` 导出成片
> 「把这段剪辑导出成 1080p 成片」→ `export_edit` { editId, resolution:'1080p', quality:'medium' }

## 开发者 API（桌面应用在线时）

桌面端启动时会在 `<app_data>/AI-Video-Studio/dev_api.json`（Windows 为
`%LOCALAPPDATA%\AI-Video-Studio\dev_api.json`）写入本机回环端口与本次随机 token。
任意 `HTTP /api/*`、`/__aivs__/*` 请求都会被转发到 WebView 内的本地路由执行——
与 UI 完全同一套实现，因此**剧本生成、智能拆分、角色/影棚/道具出图、出帧、出视频、任务轮询
都可以脱离 UI 调用**，且密钥不出应用。

```bash
# 读取 dev_api.json 拿到 port 与 token 后：
curl http://127.0.0.1:<port>/__aivs__/health
curl -H "Authorization: Bearer <token>" http://127.0.0.1:<port>/__aivs__/capabilities
curl -X POST -H "Authorization: Bearer <token>" -H "Content-Type: application/json" \
  -d '{"name":"新工程","projectType":"comic_drama"}' http://127.0.0.1:<port>/__aivs__/projects
```

- 只绑定 `127.0.0.1`；token 每次启动轮换；仅放行 `/api/*` 与 `/__aivs__/*`
- 异步生成接口返回 `jobId`，用 `GET /api/workflows/{jobId}` 轮询；剧本/拆分为同步接口，可能耗时 1–3 分钟
- 出视频（`scene_video` / `video_generation`）前会自动做**角色一致性校验**：用多模态模型比对首帧与角色定妆参考图，
  不相似会自动重出首帧并复检（默认最多 2 次，重出写入历史版本；仍不一致返回 400 阻断）；
  `params.characterCheck=false` 可关闭、`characterCheckMaxRetries` 调次数；响应与任务 `params.characterCheck` 带校验结果
- 分镜历史版本（首尾帧+视频）：`GET /api/storyboards/{id}/frame-history`、`PUT .../restore {batchId|historyId}`、
  `DELETE .../frame-history`；`POST /api/storyboards/{id}/character-check {fix?:true}` 可单独判定/修复首帧人物一致性
- 剪辑拼接：`POST /api/edits` 创建时间线（片段支持 `storyboardId` / `mediaFile` / `url` + `inSec`/`outSec` 裁剪），
  `POST /__aivs__/ui/preview-edit {editId}` 让界面弹出预览，`POST /api/edits/{id}/export` 用原生 ffmpeg 导出成片
  （导出需要本机 ffmpeg：PATH / `AIVS_FFMPEG` / `%LOCALAPPDATA%/AI-Video-Studio/bin/ffmpeg.exe`；产物在工程 `exports/`）
- 工程生命周期：`GET/POST /__aivs__/projects`、`POST /__aivs__/projects/open`、`GET /__aivs__/project/active`
- UI 自动化（Windows/WebView2）：`POST /__aivs__/ui/click {x,y}` 模拟可信鼠标点击；
  `POST /__aivs__/ui/screenshot`（或 GET）截取视口，落盘 `<app_data>/AI-Video-Studio/dev_shots/`，
  传 `{"inline":true}` 时附带 base64；截图保留最近 60 张
- MCP 客户端直接用 `call_api` 工具即可，无需自己读发现文件

## 安全模型

1. **快照先行**：删除分镜/角色/初始状态变种前自动快照；快照目录与 Rust `snapshots.rs` 同布局
   （`snapshots/<id>/{data/,project.json,meta.json}`），应用内可直接恢复。
2. **可写面收敛**：每个工具只接受白名单字段；未知字段直接报错而不是静默丢弃。
   初始状态变种的媒体地址与生成状态由应用回写，MCP 只改文字设定。
   初始状态变种属性变量 `custom_attributes` 支持 `[{key,value}]` 或 JSON 字符串，落库格式与应用一致。
3. **路径校验**：任何文件操作被限制在工程目录内，`../` 越界直接拒绝。
4. **不碰素材**：`media/` 只作为既有引用出现，MCP 不会写/删素材文件。
5. **生成动作按需外放**：本服务的直读写工具始终不触发付费生成；桌面应用在线时，
   `call_api` 会把请求转发到应用内的开发者 API（复用与 UI 相同的门禁与本地路由），
   可触发剧本生成、拆分、出图、出视频等；密钥不出应用。

## 并发注意

桌面应用对文档有内存缓存 + 300ms 防抖写。**应用正在编辑同一工程时**，外部写入可能
被应用的后写覆盖；请在外部智能体批量修改前关闭应用的对应工程，或先
`create_snapshot` 留底（任何覆盖都可回退）。

## 自测

```bash
npm test     # 数据层 11 例（临时夹具，覆盖快照/白名单/越界/台词清洗/属性变量）
npm run smoke # MCP 协议级冒烟：真实 stdio 客户端 initialize→tools/list→tools/call（含初始状态变种与台词写回）

# 对真实工程联调（只读巡检）
npm run demo -- --project 末日求生
# 可回滚写演示：先快照 → 改写一条分镜描述 → 回读校验 → 还原原值
npm run demo -- --project 末日求生 --demo-write
```