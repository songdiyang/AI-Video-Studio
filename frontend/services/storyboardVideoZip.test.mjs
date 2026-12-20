/** 分镜视频 ZIP 导出回归：node --test services/storyboardVideoZip.test.mjs */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

// 该模块依赖 localApi / errorMessage / tauri，纯函数测试时替换为最小桩
let source = readFileSync(fileURLToPath(new URL('./storyboardVideoZip.ts', import.meta.url)), 'utf8');
source = source
  .replace(/import \{ isTauri \} from '\.\/localApi';/, 'const isTauri = () => false;')
  .replace(/import \{ toErrorMessage \} from '\.\.\/utils\/errorMessage';/, "const toErrorMessage = (e) => (e && e.message) || String(e);");
const js = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const mod = await import('data:text/javascript;base64,' + Buffer.from(js, 'utf8').toString('base64'));
const { buildVideoZipEntries, sanitizeFileNamePart, videoFileExtension, assetUrlToLocalPath, buildZipFileName } = mod;

test('按分镜内容命名：序号 + 原始描述，扩展名取自视频地址', () => {
  const entries = buildVideoZipEntries([
    { videoUrl: 'http://asset.localhost/x/a.mp4', description: '图片提示词', baseDescription: '雨夜的老旧公寓楼下' },
    { videoUrl: 'http://asset.localhost/x/b.mov', description: '阿明低头看手机' },
  ]);
  assert.equal(entries[0].name, '分镜01_雨夜的老旧公寓楼下.mp4');
  assert.equal(entries[1].name, '分镜02_阿明低头看手机.mov');
});

test('无内容/非法字符/过长描述被清洗与截断，重名自动加序号', () => {
  const long = '一段非常非常长的分镜内容描述用来测试截断与清洗/路径:字符*等'.repeat(3);
  const entries = buildVideoZipEntries([
    { videoUrl: 'a.mp4', baseDescription: '同名内容' },
    { videoUrl: 'b.mp4', baseDescription: '同名内容' },
    { videoUrl: 'c.mp4', baseDescription: long },
    { videoUrl: 'd.mp4' },
    { videoUrl: '', baseDescription: '无视频应跳过' },
  ]);
  assert.equal(entries.length, 4);
  assert.equal(entries[1].name, '分镜02_同名内容.mp4');
  assert.ok(!/[\\/:*?"<>|]/.test(entries[2].name), '文件名不得包含非法字符');
  assert.ok(entries[2].name.length <= '分镜03_'.length + 24 + '.mp4'.length);
  assert.equal(entries[3].name, '分镜04.mp4');
});

test('扩展名推断与清理函数', () => {
  assert.equal(videoFileExtension('x/y.mp4?t=1'), 'mp4');
  assert.equal(videoFileExtension('x/y.MOV'), 'mov');
  assert.equal(videoFileExtension('x/y.bin'), 'mp4');
  assert.equal(sanitizeFileNamePart('  你好 / 世界 : 测试  '), '你好 世界 测试');
  assert.equal(sanitizeFileNamePart('结尾句号。'), '结尾句号');
});

test('asset 地址解码为本地路径，远端地址返回 null', () => {
  const win = 'http://asset.localhost/C%3A%5CUsers%5Ca%5Cmedia%5Cv.mp4';
  assert.equal(assetUrlToLocalPath(win), 'C:\\Users\\a\\media\\v.mp4');
  assert.equal(assetUrlToLocalPath('file:///C:/Users/a/media/v.mp4'), 'C:/Users/a/media/v.mp4');
  assert.equal(assetUrlToLocalPath('C:\\Users\\a\\v.mp4'), 'C:\\Users\\a\\v.mp4');
  assert.equal(assetUrlToLocalPath('https://cdn.example.com/v.mp4'), null);
});

test('ZIP 文件名包含日期且以 .zip 结尾', () => {
  const name = buildZipFileName('诡异录');
  assert.match(name, /^诡异录-分镜视频-\d{8}\.zip$/);
  assert.match(buildZipFileName(null), /^分镜视频-\d{8}\.zip$/);
});