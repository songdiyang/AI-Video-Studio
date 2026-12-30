import { test, expect, type Page } from '@playwright/test';

async function seedInit(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem('nanostory-onboarding-complete', 'true');
    localStorage.setItem('nanostory-language', 'zh-CN');
    localStorage.setItem('settings_active_section', 'ai_models');
    localStorage.setItem('pending_open_settings', '1');
    localStorage.setItem('ai_model_configs', JSON.stringify([
      { provider: 'deepseek', model_name: 'deepseek-flash', api_key: 'old-key-11111111', api_base: 'https://api.deepseek.com/v1', enabled: true, is_default: true },
      { provider: 'qianwenai', model_name: 'auto', api_key: 'old-key-22222222', api_base: 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1', enabled: true },
      { provider: 'qianwenai', model_name: 'qwen4-max', api_key: 'old-key-33333333', api_base: 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1', enabled: true },
    ]));
  });
}

test('批量修改密钥与批量删除模型', async ({ page }) => {
  await seedInit(page);
  await page.goto('/');
  await page.locator('button[title="设置"], button[aria-label="设置"]').first().click();
  await expect(page.getByText('使用自有 API Key 管理自定义模型')).toBeVisible({ timeout: 20_000 });

  // 选中两个千问模型
  await page.getByRole('checkbox', { name: '选择 auto' }).click();
  await page.getByRole('checkbox', { name: '选择 qwen4-max' }).click();
  await expect(page.getByText('已选 2 项')).toBeVisible();

  // 批量修改密钥
  await page.getByRole('button', { name: '修改密钥' }).click();
  const keyInput = page.getByPlaceholder('粘贴新的 API 密钥');
  await expect(keyInput).toBeVisible();
  await keyInput.fill('new-batch-key-999999');
  await page.getByRole('button', { name: '应用到 2 个模型' }).click();
  await expect(keyInput).toBeHidden({ timeout: 10_000 });
  await expect.poll(async () => {
    const list = await page.evaluate(() => JSON.parse(localStorage.getItem('ai_model_configs') || '[]'));
    return list.find((c: any) => c.model_name === 'auto')?.api_key;
  }, { timeout: 10_000 }).toBe('new-batch-key-999999');
  const afterKey = await page.evaluate(() => JSON.parse(localStorage.getItem('ai_model_configs') || '[]'));
  expect(afterKey.find((c: any) => c.model_name === 'auto').api_key).toBe('new-batch-key-999999');
  expect(afterKey.find((c: any) => c.model_name === 'qwen4-max').api_key).toBe('new-batch-key-999999');
  expect(afterKey.find((c: any) => c.model_name === 'deepseek-flash').api_key).toBe('old-key-11111111');
  // 保存后选中项已清空
  await expect(page.getByText('已选 2 项')).toBeHidden();

  // 全选并批量删除
  await page.getByRole('checkbox', { name: '选择 deepseek-flash' }).click();
  await page.getByRole('checkbox', { name: '选择 auto' }).click();
  await page.getByRole('checkbox', { name: '选择 qwen4-max' }).click();
  await expect(page.getByText('已选 3 项')).toBeVisible();
  await page.getByRole('button', { name: '批量删除' }).click();
  await expect(page.getByText('确认批量删除')).toBeVisible();
  await page.getByRole('button', { name: '删除 3 个模型' }).click();
  await expect(page.getByText('还没有配置任何 AI 模型')).toBeVisible({ timeout: 10_000 });
  const afterDel = await page.evaluate(() => JSON.parse(localStorage.getItem('ai_model_configs') || '[]'));
  expect(afterDel.length).toBe(0);
});
