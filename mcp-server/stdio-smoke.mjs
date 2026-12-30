#!/usr/bin/env node
// MCP 协议级冒烟：以真实 stdio 客户端连本服务，走一遍 initialize → tools/list → tools/call。
// 证明外部智能体（Claude Desktop / Cursor / Cline）拿到的就是可用的 MCP 服务。
//
// 用法：node stdio-smoke.mjs（需要先 npm install）

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'aivs-mcp-smoke-'));
const projectDir = join(root, '冒烟工程');
mkdirSync(join(projectDir, 'data'), { recursive: true });
writeFileSync(join(projectDir, 'project.json'), JSON.stringify({ schema_version: 1, id: 'p-smoke', name: '冒烟工程', project_type: 'comic_drama', updated_at: new Date().toISOString() }));
writeFileSync(join(projectDir, 'data', 'storyboards.json'), JSON.stringify({
  nextId: 2,
  scenes: [{ id: 1, index: 0, description: '雨夜巷口', variables: { duration: 5, dialogues: [] } }],
}));
writeFileSync(join(projectDir, 'data', 'character_states.json'), JSON.stringify({
  nextId: 2,
  items: [{
    id: 1, character_id: 1, name: '初始状态', is_base_model: true, is_active: false,
    appearance: '粗糙皮肤，深色眉毛', personality: '沉默寡言',
    front_view_url: 'front.png', side_view_url: 'side.png', back_view_url: 'back.png',
    generation_status: 'completed', tags: '[]', custom_attributes: '[]',
  }],
}));

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [join(here, 'server.mjs')],
  env: { ...process.env, AIVS_PROJECTS_ROOT: root, AIVS_DEV_API_FILE: join(root, 'no-dev-api.json') },
  stderr: 'pipe',
});
const client = new Client({ name: 'aivs-mcp-smoke', version: '0.0.0' });
await client.connect(transport);

const textOf = (res) => JSON.parse(res.content?.[0]?.text || '{}');
let failures = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? '✓' : '✗'} ${name}${cond ? '' : ` ${extra}`}`);
  if (!cond) failures += 1;
};

const tools = await client.listTools();
check('tools/list 暴露齐全', tools.tools.length >= 20, `got ${tools.tools.length}`);
const names = tools.tools.map((t) => t.name);
for (const required of ['list_projects', 'project_summary', 'call_api', 'list_scenes', 'update_scene', 'delete_scene',
  'create_character', 'list_character_states', 'create_character_state', 'update_character_state', 'delete_character_state',
  'create_snapshot', 'list_snapshots', 'list_edits', 'create_edit', 'update_edit', 'delete_edit', 'preview_edit', 'export_edit']) {
  check(`工具存在：${required}`, names.includes(required));
}

const projects = textOf(await client.callTool({ name: 'list_projects', arguments: {} }));
check('list_projects 命中夹具工程', projects.projects?.length === 1 && projects.projects[0].name === '冒烟工程');

const summary = textOf(await client.callTool({ name: 'project_summary', arguments: { projectPath: projectDir } }));
check('project_summary 数量正确', summary.counts?.scenes === 1 && summary.counts?.scripts === 0);

const scene = textOf(await client.callTool({ name: 'read_scene', arguments: { projectPath: projectDir, sceneId: 1 } }));
check('read_scene 返回描述', scene.description === '雨夜巷口');

const updated = textOf(await client.callTool({
  name: 'update_scene',
  arguments: { projectPath: projectDir, sceneId: 1, patch: { description: '雨停后的巷口', duration: 8 } },
}));
check('update_scene 生效', updated.scene?.description === '雨停后的巷口' && updated.scene?.variables?.duration === 8);

const rejected = await client.callTool({ name: 'delete_scene', arguments: { projectPath: projectDir, sceneId: 1, confirm: false } });
check('delete_scene 未确认被拒绝', rejected.isError === true);

const deleted = textOf(await client.callTool({ name: 'delete_scene', arguments: { projectPath: projectDir, sceneId: 1, confirm: true } }));
check('delete_scene 已执行且自动快照', deleted.ok === true && Boolean(deleted.snapshot?.id));

const snapshots = textOf(await client.callTool({ name: 'list_snapshots', arguments: { projectPath: projectDir } }));
check('快照可列出（应用内可恢复）', snapshots.snapshots?.length === 1);

const character = textOf(await client.callTool({ name: 'create_character', arguments: { projectPath: projectDir, name: '外部智能体创建的角色', description: '冒烟' } }));
check('create_character 落盘', character.character?.id === 1);
const charsDoc = JSON.parse(readFileSync(join(projectDir, 'data', 'characters.json'), 'utf8'));
check('characters.json 形状正确', charsDoc.items?.length === 1 && charsDoc.nextId === 2);

// 初始状态变种：初始状态就绪 → 新建初始状态变种（属性变量）→ 更新 → 删除
const stateList = textOf(await client.callTool({ name: 'list_character_states', arguments: { projectPath: projectDir, characterId: 1 } }));
check('list_character_states 命中初始状态', stateList.states?.length === 1 && stateList.states[0].is_base_model === true && stateList.states[0].views_ready === true);
const createdState = textOf(await client.callTool({ name: 'create_character_state', arguments: {
  projectPath: projectDir, characterId: 1, name: '雨夜', pose: '站立',
  custom_attributes: [{ key: '情绪', value: '紧张' }],
} }));
check('create_character_state 写入属性变量', createdState.state?.id === 2 && createdState.state?.custom_attributes?.[0]?.key === '情绪');
const updatedState = textOf(await client.callTool({ name: 'update_character_state', arguments: {
  projectPath: projectDir, stateId: 2, patch: { weather: '雪', custom_attributes: [{ key: '天气', value: '雪' }] },
} }));
check('update_character_state 生效', updatedState.state?.weather === '雪' && updatedState.state?.custom_attributes?.[0]?.value === '雪');
const readState = textOf(await client.callTool({ name: 'read_character_state', arguments: { projectPath: projectDir, stateId: 2 } }));
check('read_character_state 返回完整记录', readState.name === '雨夜' && readState.pose === '站立' && Array.isArray(readState.tags));
const stateDeleteRejected = await client.callTool({ name: 'delete_character_state', arguments: { projectPath: projectDir, stateId: 2, confirm: false } });
check('delete_character_state 未确认被拒绝', stateDeleteRejected.isError === true);
const stateDeleted = textOf(await client.callTool({ name: 'delete_character_state', arguments: { projectPath: projectDir, stateId: 2, confirm: true } }));
check('delete_character_state 执行且快照', stateDeleted.ok === true && Boolean(stateDeleted.snapshot?.id));

// 分镜：旁白 / 运动分镜 / 首尾帧与视频提示词 / 台词前缀校验
const sceneCreated = textOf(await client.callTool({ name: 'create_scene', arguments: {
  projectPath: projectDir, description: '屋檐下', duration: 6, voiceover: '雪还在下', hasAction: true, characters: ['外部智能体创建的角色'],
} }));
check('create_scene 写入旁白与运动分镜', sceneCreated.scene?.variables?.voiceover === '雪还在下' && sceneCreated.scene?.variables?.hasAction === true);
const scenePatched = textOf(await client.callTool({ name: 'update_scene', arguments: {
  projectPath: projectDir, sceneId: sceneCreated.scene.id,
  patch: { first_frame_prompt: '屋檐积雪', video_prompt: '雪夜屋檐', cameraMovement: '缓慢推进' },
} }));
check('update_scene 支持首尾帧/视频提示词与运镜', scenePatched.scene?.first_frame_prompt === '屋檐积雪' && scenePatched.scene?.video_prompt === '雪夜屋檐' && scenePatched.scene?.variables?.cameraMovement === '缓慢推进');
const dialogueOk = textOf(await client.callTool({ name: 'update_scene_dialogues', arguments: {
  projectPath: projectDir, sceneId: sceneCreated.scene.id,
  dialogues: [{ character: '外部智能体创建的角色', line: '他转过身来告诉我：别动。' }],
} }));
check('台词正文中间冒号不被误判', dialogueOk.count === 1);
const dialogueRejected = await client.callTool({ name: 'update_scene_dialogues', arguments: {
  projectPath: projectDir, sceneId: sceneCreated.scene.id,
  dialogues: [{ character: '外部智能体创建的角色', line: '老李：别动。' }],
} });
check('台词行内「某某：」前缀仍被拒绝', dialogueRejected.isError === true);

const characterDeleted = textOf(await client.callTool({ name: 'delete_character', arguments: { projectPath: projectDir, characterId: 1, confirm: true } }));
check('delete_character 级联清理初始状态变种并解除分镜绑定', characterDeleted.statesRemoved === 1 && characterDeleted.unboundScenes === 1);
const afterStates = JSON.parse(readFileSync(join(projectDir, 'data', 'character_states.json'), 'utf8'));
check('character_states.json 已清空', afterStates.items?.length === 0);
const afterChars = JSON.parse(readFileSync(join(projectDir, 'data', 'characters.json'), 'utf8'));
check('characters.json 已清空', afterChars.items?.length === 0);

// 剪辑拼接时间线（离线路径：本冒烟屏蔽了开发者 API 发现文件）
const editCreated = textOf(await client.callTool({ name: 'create_edit', arguments: {
  projectPath: projectDir, name: '冒烟剪辑',
  clips: [{ url: 'C:/fake/clip1.mp4', durationSec: 10 }, { url: 'C:/fake/clip2.mp4', durationSec: 8, inSec: 2, outSec: 6 }],
} }));
check('create_edit 落盘并计裁剪时长', editCreated.edit?.id === 1 && editCreated.edit?.clips?.length === 2 && editCreated.edit?.clips?.[1]?.durationSec === 4);
const editsList = textOf(await client.callTool({ name: 'list_edits', arguments: { projectPath: projectDir } }));
check('list_edits 汇总总时长', editsList.edits?.length === 1 && editsList.edits[0].totalDurationSec === 14);
const editUpdated = textOf(await client.callTool({ name: 'update_edit', arguments: {
  projectPath: projectDir, editId: 1, name: '改名剪辑', clips: [{ url: 'C:/fake/clip3.mp4', durationSec: 6 }],
} }));
check('update_edit 改名与替换片段', editUpdated.edit?.name === '改名剪辑' && editUpdated.edit?.clips?.length === 1);
const editDelRejected = await client.callTool({ name: 'delete_edit', arguments: { projectPath: projectDir, editId: 1, confirm: false } });
check('delete_edit 未确认被拒绝', editDelRejected.isError === true);
const editDeleted = textOf(await client.callTool({ name: 'delete_edit', arguments: { projectPath: projectDir, editId: 1, confirm: true } }));
check('delete_edit 执行且自动快照', editDeleted.ok === true && Boolean(editDeleted.snapshot?.id));

const resource = await client.readResource({ uri: 'aivs://projects' });
check('resource aivs://projects 可读', String(resource.contents?.[0]?.text || '').includes('冒烟工程'));

await client.close();
rmSync(root, { recursive: true, force: true });
check('冒烟结束无失败', failures === 0, `${failures} 项失败`);
console.log(failures ? `\nFAILED: ${failures}` : '\nALL PASS');
process.exit(failures ? 1 : 0);