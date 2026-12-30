import { test, expect, type Page } from '@playwright/test';

const FAKE_BASE = 'https://e2e-fake.local/v1';

const SCRIPT = [
  '第1集《雨夜》',
  '',
  '场景1 内 便利店 夜',
  '阿明推门。风铃响。',
  '阿明：有人吗？',
  '',
  '场景2 外 巷口 夜',
  '雨很大。',
].join('\n');

async function seedInit(page: Page) {
  await page.addInitScript(([base]) => {
    localStorage.setItem('nanostory-onboarding-complete', 'true');
    localStorage.setItem('nanostory-language', 'zh-CN');
    localStorage.setItem('ai_model_configs', JSON.stringify([{
      provider: 'openai', model_name: 'e2e-fake-vl', api_key: 'e2e-fake-key', api_base: base, enabled: true,
    }]));
  }, [FAKE_BASE]);
}

/** 第一次规划返回 update_script 局部编辑；执行后返回纯文本收敛 */
async function fakeVendor(page: Page, actionParams: any) {
  let call = 0;
  const suggestion = `[SUGGESTIONS]${JSON.stringify({ suggestions: [{ action: 'update_script', label: '局部修改', params: actionParams }] })}[/SUGGESTIONS]`;
  await page.route(`${FAKE_BASE}/**`, async (route) => {
    const body = route.request().postDataJSON() ?? {};
    call += 1;
    const reply = call === 1 ? `正在修改这一处。\n${suggestion}` : '已经修改完成，其余内容保持不变。';
    if (body.stream) {
      await route.fulfill({ status: 200, contentType: 'text/event-stream', body: `data: ${JSON.stringify({ delta: reply })}\n\ndata: [DONE]\n\n` });
    } else {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ choices: [{ message: { content: reply } }], usage: { prompt_tokens: 10, completion_tokens: 10 } }),
      });
    }
  });
}

async function createProject(page: Page, name: string) {
  await page.goto('/');
  await page.getByRole('button', { name: '新建工程' }).first().click();
  await page.getByPlaceholder('例如：我的第一部漫剧').fill(name);
  await page.getByRole('button', { name: '创建', exact: true }).click();
  await expect(page.locator('body')).toContainText(name, { timeout: 20_000 });
}

async function openAIPanel(page: Page) {
  await page.locator('button[title*="右侧栏"], button[aria-label*="右侧栏"]').first().click();
  await expect(page.getByPlaceholder(/规划与创作/)).toBeVisible();
}

test('AI 通过 update_script edits 局部修改某段/某行，其余正文保持不变', async ({ page }) => {
  await seedInit(page);
  await fakeVendor(page, {
    scriptId: 1,
    edits: [
      { find: '场景1 内 便利店 夜', replace: '场景1 内 便利店 雨夜' },
      { startLine: 8, text: '雨小了，巷口空无一人。' },
    ],
  });
  await createProject(page, '局部改剧本工程');
  // 预置一本剧本
  const created = await page.evaluate(async (content) => {
    const projectId = Number(localStorage.getItem('nanostory_last_project_id'));
    const res = await fetch('/api/scripts/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId, title: '雨夜', content, episodeNumber: 1 }),
    });
    return res.json();
  }, SCRIPT);
  expect(created.scriptId).toBe(1);
  await page.reload();
  await openAIPanel(page);

  await page.getByPlaceholder(/规划与创作/).fill('把便利店那场的场景头和最后一句雨景改一下');
  await page.getByPlaceholder(/规划与创作/).press('Enter');
  await expect(page.locator('body')).toContainText('已经修改完成', { timeout: 20_000 });

  const getScript = () => page.evaluate(async () => {
    const res = await fetch('/api/scripts/1');
    const data = await res.json();
    return String(data?.script?.content || '');
  });
  await expect.poll(getScript, { timeout: 10_000 }).toContain('场景1 内 便利店 雨夜');
  const content = await getScript();
  const lines = content.split('\n');
  expect(lines.length).toBe(8);
  expect(lines[2]).toBe('场景1 内 便利店 雨夜');
  expect(lines[3]).toBe('阿明推门。风铃响。');
  expect(lines[4]).toBe('阿明：有人吗？');
  expect(lines[6]).toBe('场景2 外 巷口 夜');
  expect(lines[7]).toBe('雨小了，巷口空无一人。');
  // 局部修改不触发“整篇首次定稿”的拆分为分镜追问
  expect(content).not.toContain('拆分为分镜');
});
