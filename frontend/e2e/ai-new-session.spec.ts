import { test, expect, type Page } from '@playwright/test';

const FAKE_BASE = 'https://e2e-fake.local/v1';
const FAKE_REPLY = '你好！我是 E2E 离线假模型，用于冒烟验证。';

async function seedInit(page: Page) {
  await page.addInitScript(([base]) => {
    localStorage.setItem('nanostory-onboarding-complete', 'true');
    localStorage.setItem('nanostory-language', 'zh-CN');
    localStorage.setItem('ai_model_configs', JSON.stringify([{
      provider: 'openai', model_name: 'e2e-fake-vl', api_key: 'e2e-fake-key', api_base: base, enabled: true,
    }]));
  }, [FAKE_BASE]);
}

async function fakeVendor(page: Page) {
  await page.route(`${FAKE_BASE}/**`, async (route) => {
    const body = route.request().postDataJSON() ?? {};
    if (body.stream) {
      await route.fulfill({ status: 200, contentType: 'text/event-stream', body: `data: ${JSON.stringify({ delta: FAKE_REPLY })}\n\ndata: [DONE]\n\n` });
    } else {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ choices: [{ message: { content: FAKE_REPLY } }], usage: { prompt_tokens: 10, completion_tokens: 10 } }) });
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

const panelState = (page: Page) => page.evaluate(() => {
  const scroller = document.querySelector('.ai-tabs-scroll')?.parentElement?.parentElement?.parentElement?.querySelector('.flex-1.overflow-y-auto > .px-3');
  const pid = localStorage.getItem('nanostory_last_project_id');
  return {
    text: (scroller as HTMLElement | null)?.innerText || '',
    active: localStorage.getItem(`ai_active_session_${pid}`),
    openTabs: localStorage.getItem(`ai_open_tabs_${pid}`),
  };
});

const delayMessageGet = (ms: number) => (page: Page) => page.evaluate((delay) => {
  const orig = window.fetch.bind(window);
  window.fetch = async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input?.url || '';
    const method = (init?.method || 'GET').toUpperCase();
    if (method === 'GET' && /\/api\/ai-assistant\/sessions\/\d+\/messages$/.test(url)) {
      await new Promise((r) => setTimeout(r, delay));
    }
    return orig(input, init);
  };
}, ms);

test('场景B：慢水合迟到不得覆盖新建会话', async ({ page }) => {
  await seedInit(page);
  await fakeVendor(page);
  await createProject(page, '水合竞态工程');
  await openAIPanel(page);
  await page.getByPlaceholder(/规划与创作/).fill('帮我写一个剧本');
  await page.getByPlaceholder(/规划与创作/).press('Enter');
  await expect(page.locator('body')).toContainText('E2E 离线假模型', { timeout: 15_000 });
  await page.waitForTimeout(400);

  // 关闭重开侧边栏，并让旧会话消息水合延迟 1.5s
  await page.locator('header button[title*="右侧栏"]').first().click();
  await page.waitForTimeout(500);
  await delayMessageGet(1500)(page);
  await openAIPanel(page);
  await page.waitForTimeout(120);
  await page.locator('button[title="新建对话"]').click();
  await page.waitForTimeout(300);
  const before = await panelState(page);
  await page.waitForTimeout(1800);
  const after = await panelState(page);
  console.log('before:', JSON.stringify(before));
  console.log('after:', JSON.stringify(after));
  expect(before.text).not.toContain('E2E 离线假模型');
  expect(after.text).not.toContain('E2E 离线假模型');
  expect(after.active).not.toBe(before.openTabs?.replace(/^\[|\]$/g, '').split(',')[1] ?? '');
  // 新会话标签应仍在打开集里
  expect(after.openTabs).toContain(before.active!);
});

test('场景C：重复消息 id 归档加载后去重、切换新会话不残留', async ({ page }) => {
  const warnings: string[] = [];
  page.on('console', (m) => { if (m.type() === 'warning' || m.type() === 'error') warnings.push(m.text()); });
  await seedInit(page);
  await createProject(page, '重复ID工程');
  await page.evaluate(() => {
    const pid = localStorage.getItem('nanostory_last_project_id');
    const hashId = (path: string) => { let h = 5381; for (let i = 0; i < path.length; i++) h = ((h << 5) + h + path.charCodeAt(i)) >>> 0; return 2_000_000_000 + (h % 1_000_000_000); };
    const metas = JSON.parse(localStorage.getItem('local_projects') || '[]');
    const meta = metas.find((m: any) => String(hashId(m.path)) === pid);
    const now = new Date().toISOString();
    const doc = {
      nextId: 2, nextMsgId: 10,
      sessions: [{ id: 1, project_id: Number(pid), title: '旧任务会话', model_name: null, message_count: 3, last_message_at: now, created_at: now, updated_at: now }],
      messages: [
        { id: 1, session_id: 1, role: 'user', content: '写个剧本', created_at: now },
        { id: 2, session_id: 1, role: 'assistant', content: '', task: { kind: 'script', status: 'completed', title: '剧本 · 最后一单', scriptId: 1 }, created_at: now },
        { id: 2, session_id: 1, role: 'assistant', content: '', created_at: now },
      ],
    };
    localStorage.setItem(`local_project_data:${meta.path}:ai_sessions.json`, JSON.stringify(doc));
    localStorage.setItem(`ai_active_session_${pid}`, '1');
    localStorage.setItem(`ai_open_tabs_${pid}`, '[1]');
  });
  await page.reload();
  await openAIPanel(page);
  await page.waitForTimeout(900);
  const s1 = await panelState(page);
  console.log('s1:', JSON.stringify(s1));
  // 卡片只出现一次
  expect((s1.text.match(/剧本 · 最后一单/g) || []).length).toBe(1);
  expect(warnings.filter((w) => /same key/i.test(w)).length).toBe(0);

  await page.locator('button[title="新建对话"]').click();
  await page.waitForTimeout(600);
  const s2 = await panelState(page);
  console.log('s2:', JSON.stringify(s2));
  expect(s2.text).toBe('');
});
