/* 端到端冒烟：需要先启动 API(3001) 与前端(5173)，并安装 Playwright（本地或全局）。
 * 运行：node scripts/e2e-smoke.cjs
 * 可用环境变量：QW_BASE（默认 http://127.0.0.1:5173）、QW_SHOTS_DIR（截图目录）。
 * 脚本会创建一张草稿副本，用于验证「正式报价单 PDF → 生成版本 → 签发 PI → 作废 → 派生新版本 → 删除」，
 * 最后把副本连同其历史版本 / 已作废 PI 一并删除，不改动演示报价本体。
 */
const { chromium } = require('playwright');
const fs = require('fs');
const os = require('os');
const path = require('path');

const BASE = process.env.QW_BASE || 'http://127.0.0.1:5173';
const SHOTS = process.env.QW_SHOTS_DIR || path.join(os.tmpdir(), 'qw-shots');
fs.mkdirSync(SHOTS, { recursive: true });

const errors = [];
const log = (...args) => console.log(...args);
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};

async function shot(page, name) {
  const file = path.join(SHOTS, name + '.png');
  await page.screenshot({ path: file, fullPage: false });
  log('[shot]', file);
}

async function fetchJson(page, url) {
  return page.evaluate(async (u) => {
    const r = await fetch(u, { headers: { Accept: 'application/json' } });
    return { status: r.status, body: await r.json() };
  }, url);
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'zh-CN' });
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push('console: ' + m.text());
  });
  page.on('dialog', (d) => d.accept());

  // 生产干净库（QW_SEED_DEMO=0）专项冒烟：保持演示库原有断言完全不变。
  const authMe = await (await context.request.get(BASE + '/api/auth/me')).json();
  if (authMe.demoEnabled === false) {
    await page.goto(BASE + '/');
    await page.waitForURL('**/login');
    await page.getByPlaceholder('请输入用户名或邮箱').fill(process.env.QW_E2E_EMAIL || 'bootstrap@test.local');
    await page.getByPlaceholder('请输入密码').fill(process.env.QW_E2E_PASSWORD || 'Bootstrap123!');
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.waitForURL(BASE + '/');
    await page.waitForSelector('text=数据概览');
    await shot(page, 'clean-01-dashboard');

    await page.goto(BASE + '/settings');
    await page.waitForSelector('text=基础资料');
    await page.getByRole('button', { name: /AI 引擎/ }).click();
    await page.waitForSelector('text=文本 AI（Text AI）');
    await page.waitForFunction(() => document.body.innerText.includes('尚未配置文本 AI'));
    await shot(page, 'clean-02-ai-empty');
    const settingsAi = await fetchJson(page, '/api/ai/settings');
    assert(settingsAi.status === 200 && settingsAi.body.settings.inboundAutoTranslate === false && settingsAi.body.settings.draftTranslate === false, '干净库 AI 设置应默认为关闭');

    const cfg = await fetchJson(page, '/api/inbox/config');
    assert(cfg.status === 200 && cfg.body.token, '干净库应能获取独立站询盘表单 token');
    const submitted = await context.request.post(BASE + '/api/public/inquiries/' + cfg.body.token, {
      data: { name: 'Clean Buyer', company: 'Clean Trade', email: 'clean@example.com', subject: 'Clean DB inquiry', message: 'Need solar pump quotation.' },
      headers: { 'X-Forwarded-For': '203.0.113.230' },
    });
    assert(submitted.status() === 201, '干净库入站询盘应落库返回 201');
    const ticket = (await submitted.json()).ticket;
    const convId = Number(String(ticket).replace('INQ-', ''));
    const chat = await context.request.post(BASE + '/api/inbox/conversations/' + convId + '/ai/chat', { data: { question: 'hello', scope: 20, productIds: [], includeDraft: true } });
    assert(chat.status() === 409 && (await chat.json()).error === 'AI_NOT_CONFIGURED', '干净库零配置 AI 助手应返回 409 AI_NOT_CONFIGURED');
    const extract = await context.request.post(BASE + '/api/inbox/conversations/' + convId + '/ai/extract', { data: {} });
    assert(extract.status() === 409 && (await extract.json()).error === 'AI_NOT_CONFIGURED', '干净库零配置需求提取应返回 409 AI_NOT_CONFIGURED');

    await page.goto(BASE + '/inbox');
    await page.waitForSelector('text=消息中心');
    await page.waitForFunction(() => document.body.innerText.includes('Clean Trade') && document.body.innerText.includes('Clean DB inquiry'));
    await shot(page, 'clean-03-inbox');
    assert(errors.length === 0, '干净库浏览器报错: ' + errors.join('; '));
    console.log('[clean] zero-config cold start OK, inquiry=' + ticket + ', console errors=' + errors.length);
    console.log('E2E CLEAN OK');
    await context.close();
    await browser.close();
    return;
  }

  // 1. 登录页（新玻璃拟态风格）
  await page.goto(BASE + '/');
  await page.waitForURL('**/login');
  await page.waitForSelector('text=欢迎回来');
  await shot(page, '01-login');

  // 2. 管理员登录 → 数据概览
  await page.getByRole('button', { name: /管理员/ }).click();
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.waitForURL(BASE + '/');
  await page.waitForSelector('text=最近报价');
  await page.waitForSelector('text=太阳能深潜泵样机报价');
  await shot(page, '02-dashboard');
  const baselineApproval = await context.request.put(BASE + '/api/quote-approval-settings', {
    data: { minGrossMarginPct: 10, blockSelfApproval: false },
  });
  assert(baselineApproval.status() === 200, '重置审批规则基线失败');

  // 3. 报价列表
  await page.goto(BASE + '/quotes');
  await page.waitForSelector('text=共 2 张报价单');
  await shot(page, '03-quotes-list');

  // 4. 演示报价 001 明细页
  await page.goto(BASE + '/quotes/1');
  await page.waitForSelector('text=内部毛利测算');
  const text1 = await page.textContent('body');
  assert(text1.includes('USD 4.98'), '报价 001 总额应为 USD 4.98');
  assert(text1.includes('USD 0.83'), '报价 001 利润应为 USD 0.83');
  assert(text1.includes('16.7%'), '报价 001 毛利率应为 16.7%');
  await shot(page, '04-editor-items');

  // 5. 复制 → 添加产品 → 数量改 10 → 刷新底价命中 9.60 档
  const beforeUrl = page.url();
  await page.getByRole('button', { name: '复制报价' }).click();
  await page.waitForURL((url) => url.toString() !== beforeUrl && /quotes\/[0-9]+$/.test(url.toString()));
  const copyId = Number(page.url().split('/').pop());
  log('[copy] quote id =', copyId);
  await page.waitForSelector('text=内部毛利测算');

  await page.getByRole('button', { name: '添加产品' }).first().click();
  await page.waitForSelector('text=添加产品到报价');
  await page.getByRole('button', { name: '添加', exact: true }).first().click();
  await page.waitForSelector('text=添加产品到报价', { state: 'detached' });
  await page.waitForFunction(() => document.querySelectorAll('input[aria-label="明细数量"]').length === 4);

  const qtyInputs = page.locator('input[aria-label="明细数量"]');
  await qtyInputs.nth(3).fill('10');
  await qtyInputs.nth(3).press('Enter');
  await page.waitForFunction(() => !document.body.innerText.includes('USD 6.64'));

  const rows = page.locator('tbody tr');
  await rows.nth(3).getByRole('button', { name: '刷新底价' }).click();
  await rows.nth(3).getByText('¥9.60').waitFor({ timeout: 8000 });
  const copyData = await fetchJson(page, '/api/quotes/' + copyId);
  log('[copy totals]', JSON.stringify(copyData.body.quote.totals));
  assert(copyData.body.quote.items.length === 4, '副本应有 4 行明细');
  assert(Math.abs(copyData.body.quote.items[3].unitCost - 9.6) < 1e-9, '数量 10 刷新底价后应命中 9.60 档');
  assert(copyData.body.quote.items[3].unitPrice === 1.59, '9.60 / 7.235 * 1.20 应舍入为 1.59');

  // 删掉第 4 行，让副本回到与演示 001 一致的 3 行 USD 4.98
  await rows.nth(3).getByRole('button', { name: '删除该明细行' }).click();
  await page.waitForFunction(() => document.querySelectorAll('input[aria-label="明细数量"]').length === 3);

  // 6. 正式报价单预览与 PDF（iframe 服务端模板）
  await page.getByRole('button', { name: /预览与导出/ }).click();
  await page.waitForSelector('iframe[title="正式报价单预览"]');
  await page.evaluate(() => {
    const main = document.querySelector('main');
    if (main) main.scrollTop = 0;
  });
  const quoteFrame = page.frameLocator('iframe[title="正式报价单预览"]');
  await quoteFrame.locator('text=QUOTATION').first().waitFor({ timeout: 12000 });
  let frameText = await quoteFrame.locator('body').innerText();
  assert(frameText.includes('USD 4.98'), '英文预览应显示 USD 4.98');
  assert(frameText.includes('Elite Pump Industry Co., Ltd.'), '预览应显示公司抬头');
  for (const forbidden of ['采购底价', '预估总成本', '内部毛利测算', '成本加成率', '毛利率']) {
    assert(!frameText.includes(forbidden), '客户预览不应出现内部字段：' + forbidden);
  }

  // 切换 modern 模板并验证 PDF 下载（沿用登录 Cookie）
  await page.getByLabel('单据模板').selectOption('modern');
  await quoteFrame.locator('.tpl-modern').first().waitFor({ timeout: 12000 });
  await shot(page, '05-editor-preview');
  const pdfRes = await context.request.get(BASE + '/api/quotes/' + copyId + '/pdf?lang=en&template=modern');
  assert(pdfRes.status() === 200, '草稿 PDF 应返回 200');
  assert((pdfRes.headers()['content-type'] || '').includes('application/pdf'), '草稿 PDF Content-Type 应为 application/pdf');
  const pdfBody = await pdfRes.body();
  assert(pdfBody.subarray(0, 5).toString() === '%PDF-', '草稿 PDF 应为合法 PDF 字节');
  assert(pdfBody.length > 15000, '草稿 PDF 体积应大于 15KB');
  log('[pdf] draft bytes =', pdfBody.length);

  // 7. 生成正式版本 v1 并标记已发送
  await page.getByRole('button', { name: /生成正式版本 v1 并标记已发送/ }).click();
  await page.getByRole('button', { name: /签发形式发票 PI/ }).waitFor({ timeout: 12000 });
  await quoteFrame.locator('text=v1').first().waitFor({ timeout: 12000 });
  frameText = await quoteFrame.locator('body').innerText();
  assert(frameText.includes('v1'), '发出后预览应显示版本 v1');
  assert(frameText.includes('USD 4.98'), 'v1 快照金额应为 USD 4.98');
  await shot(page, '06-editor-sent-version');
  const versionsData = await fetchJson(page, '/api/quotes/' + copyId + '/versions');
  assert(versionsData.body.versions.length === 1 && versionsData.body.versions[0].versionNo === 1, '应生成版本 v1');

  // 8. 签发 PI → 自动跳到 PI 页并打开预览
  await page.getByRole('button', { name: /签发形式发票 PI/ }).click();
  await page.waitForURL('**/quotes/pi**');
  await page.waitForSelector('iframe[title="形式发票预览"]');
  const piFrame = page.frameLocator('iframe[title="形式发票预览"]');
  await piFrame.locator('text=PROFORMA INVOICE').first().waitFor({ timeout: 12000 });
  const piFrameText = await piFrame.locator('body').innerText();
  assert(piFrameText.includes('Agro Solar Solutions LLC'), 'PI 应显示客户名称');
  assert(piFrameText.includes('USD 4.98'), 'PI 应显示 USD 4.98');
  assert(piFrameText.includes('v1'), 'PI 应标注来源版本 v1');
  for (const forbidden of ['采购底价', '预估总成本', '内部毛利测算', '成本加成率', 'unitCost']) {
    assert(!piFrameText.includes(forbidden), 'PI 预览不应出现内部字段：' + forbidden);
  }
  await shot(page, '07-pi-preview');

  // 关闭预览（Esc），拿到当前 PI 编号
  await page.keyboard.press('Escape');
  await page.waitForSelector('iframe[title="形式发票预览"]', { state: 'detached' });
  const piListBefore = await fetchJson(page, '/api/proforma-invoices');
  const myPi = piListBefore.body.pis.find((p) => p.quoteId === copyId);
  assert(myPi && myPi.status === 'issued', 'PI 列表中应有本副本签发的待赢单 PI');
  log('[pi]', myPi.piNo);
  const piRow = page.locator('tbody tr').filter({ hasText: 'Agro Solar Solutions LLC' }).first();
  await piRow.waitFor();
  await shot(page, '08-pi-list');

  // 9. 作废 PI → 原报价回到已发送
  await piRow.getByRole('button', { name: '作废' }).click();
  await page.waitForSelector('div[role="dialog"] textarea');
  await page.locator('div[role="dialog"] textarea').fill('E2E 冒烟：客户要求调整后重报');
  await page.getByRole('button', { name: '确认作废' }).click();
  await piRow.getByText('已作废 · Cancelled').waitFor({ timeout: 10000 });
  const afterCancel = await fetchJson(page, '/api/quotes/' + copyId);
  assert(afterCancel.body.quote.status === 'sent', '作废 PI 后报价应回到 sent');

  // 10. 回到副本 → 派生新版本 v2 → 确认进入可编辑草稿
  await page.goto(BASE + '/quotes/' + copyId);
  await page.waitForSelector('text=内部毛利测算');
  await page.getByRole('button', { name: /预览与导出/ }).click();
  await page.waitForSelector('iframe[title="正式报价单预览"]');
  await page.getByRole('button', { name: /派生新版本 v2/ }).click();
  await page.waitForSelector('text=内部毛利测算');
  await page.waitForFunction(() => document.querySelectorAll('input[aria-label="明细数量"]').length === 3);
  const afterRevise = await fetchJson(page, '/api/quotes/' + copyId);
  assert(afterRevise.body.quote.status === 'draft', '派生新版本后报价应回到 draft');
  assert(afterRevise.body.quote.items.length === 3, '派生后明细应保留 3 行');
  await shot(page, '09-editor-revised-draft');

  // 11. 删除副本（级联删除其版本与已作废 PI），清理演示库
  await page.getByRole('button', { name: '删除报价' }).click();
  await page.waitForURL('**/quotes');
  const gone = await context.request.get(BASE + '/api/quotes/' + copyId);
  assert(gone.status() === 404, '清理后副本应已删除');
  log('[cleanup] copy quote + versions + cancelled PI removed');

  // 12. 正式单据截图：报价单（演示 001 草稿，英文 modern / 中文 classic 由模板渲染）
  await page.goto(BASE + '/quotes/1');
  await page.waitForSelector('text=内部毛利测算');
  await page.getByRole('button', { name: /预览与导出/ }).click();
  await page.waitForSelector('iframe[title="正式报价单预览"]');
  const quoteFrame1 = page.frameLocator('iframe[title="正式报价单预览"]');
  await quoteFrame1.locator('text=QUOTATION').first().waitFor({ timeout: 12000 });
  await shot(page, '10-quote-preview-en');
  await page.getByRole('button', { name: /客户与条款/ }).click();
  await page.waitForSelector('text=当前条款模板');
  await shot(page, '11-editor-header');

  // 12b. 配单暂存栏：从产品目录加入 → 实时算柜对比 → 生成报价草稿 → 清理
  await page.goto(BASE + '/quotes/staging');
  await page.waitForSelector('text=待报单配单暂存栏');
  await page.waitForSelector('text=标准柜型对比');
  const addSku = async (sku) => {
    await page
      .locator('li')
      .filter({ hasText: sku })
      .getByRole('button', { name: /加入待报单/ })
      .click();
    await page.waitForTimeout(300);
  };
  await addSku('3SP1.8-65-D24');
  await addSku('3SP1.8-65-D24');
  await addSku('MPPT-CTRL-60A');
  const stagingText = await page.textContent('body');
  assert(stagingText.includes('总包装数'), '暂存栏应展示总包装数');
  assert(stagingText.includes('0.115'), '暂存栏总体积应约 0.115 m³');
  assert(stagingText.includes('40.9'), '暂存栏总毛重应约 40.9 kg');
  assert(stagingText.includes('体积先到上限'), '小货应按体积先到上限');
  await shot(page, '12b-staging-deck');

  await page.getByRole('button', { name: '生成商业报价单', exact: true }).click();
  await page.waitForSelector('#staging-quote-form');
  await page.getByPlaceholder(/肯尼亚灌溉项目/).fill('暂存栏混装测试');
  await page.getByRole('button', { name: '生成报价单草稿', exact: true }).click();
  await page.waitForURL(/quotes\/[0-9]+$/);
  const stagedQuoteId = Number(page.url().split('/').pop());
  await page.waitForSelector('text=内部毛利测算');
  const stagedQuote = await fetchJson(page, '/api/quotes/' + stagedQuoteId);
  assert(stagedQuote.body.quote.status === 'draft', '暂存栏生成的应为草稿');
  assert(stagedQuote.body.quote.items.length === 2, '暂存栏生成的报价应有 2 行明细');
  assert(stagedQuote.body.quote.items[0].qty === 2, '同一产品累加数量应为 2');
  assert(stagedQuote.body.quote.items[0].unitCost === 10 && stagedQuote.body.quote.items[0].unitPrice === 1.66, '暂存栏生成报价默认成本加成 20%');
  const delStaged = await context.request.delete(BASE + '/api/quotes/' + stagedQuoteId);
  assert(delStaged.status() === 200, '清理暂存栏生成的草稿失败');
  await page.goto(BASE + '/quotes/staging');
  await page.waitForSelector('text=暂存栏还是空的');
  log('[staging] add x3 -> quote draft -> cleaned');

  // 13. 演示报价 002：装柜试算（若已被签发为 PI，仍可查看内容/版本）
  await page.goto(BASE + '/quotes/2');
  await page.waitForSelector('text=报价总金额');
  const q2Text = await page.textContent('body');
  if (q2Text.includes('产品与价格')) {
    const itemsTab = page.getByRole('button', { name: /产品与价格/ });
    if (await itemsTab.count()) {
      await itemsTab.click();
    }
  }
  await page.getByRole('button', { name: /装柜试算/ }).click();
  await page.waitForSelector('text=需要柜数');
  await page.waitForSelector('text=重量先到上限');
  const loadText = await page.textContent('body');
  assert(loadText.includes('54.24%'), '容积利用率应约 54.24%');
  assert(loadText.includes('59.13%'), '载重利用率应约 59.13%');
  await shot(page, '12-editor-loading');

  // 14. 产品 / 客户 / 基础资料
  await page.goto(BASE + '/products');
  await page.waitForSelector('text=3SP1.8-65-D24');
  await shot(page, '13-products');
  await page.goto(BASE + '/customers');
  await page.waitForSelector('text=Agro Solar Solutions LLC');
  await page.waitForSelector('text=跟进记录');
  await shot(page, '14-customers');

  // 14b. 客户跟进看板：6 阶段列、移动阶段、拖拽/选择、新建查重提醒、清理临时客户
  await page.goto(BASE + '/customers/board');
  await page.waitForSelector('text=客户跟进看板');
  await page.waitForSelector('text=Pacific Home Goods Inc.');
  await page.waitForSelector('text=Andes Energy SpA');
  const boardText = await page.textContent('body');
  for (const label of ['新询盘', '需求确认', '已报价', '打样 / PI', '已赢单', '沉睡']) {
    assert(boardText.includes(label), '看板应包含阶段：' + label);
  }
  assert(boardText.includes('0.115') === false, '看板不应混入暂存栏内容');
  await shot(page, '12c-customer-board');

  const tempCustomerRes = await context.request.post(BASE + '/api/customers', {
    data: {
      name: 'E2E 看板临时客户',
      country: 'Canada',
      contacts: [{ name: 'Board Tester', email: 'board.tester@example.test', phone: '+1-604-555-0199' }],
      language: 'en',
      defaultCurrency: 'USD',
      defaultTradeTerm: 'FOB',
      defaultPaymentTerms: 'T/T',
      note: '用于验证跟进看板阶段移动，测试结束后删除。',
    },
  });
  assert(tempCustomerRes.status() === 201, '创建看板临时客户失败');
  const tempCustomer = (await tempCustomerRes.json()).customer;
  assert(tempCustomer.stage === 'new_inquiry', '新客户默认应在新询盘阶段');
  await page.reload();
  await page.waitForSelector('text=E2E 看板临时客户');
  const tempCard = page.locator('article').filter({ hasText: 'E2E 看板临时客户' }).first();
  const stageSelect = tempCard.getByLabel('移动阶段');
  assert((await stageSelect.inputValue()) === 'new_inquiry', '临时客户初始阶段应为 new_inquiry');
  const patchDone = page.waitForResponse(
    (resp) => resp.url().includes('/api/customers/' + tempCustomer.id + '/stage') && resp.request().method() === 'PATCH',
  );
  await stageSelect.selectOption('qualifying');
  const patchResp = await patchDone;
  assert(patchResp.status() === 200, '更新客户阶段应返回 200');
  const boardAfter = await fetchJson(page, '/api/customers/board');
  const movedCard = boardAfter.body.stages.find((s) => s.key === 'qualifying').customers.find((c) => c.id === tempCustomer.id);
  assert(movedCard && movedCard.stage === 'qualifying', '看板接口应反映客户已移到需求确认阶段');
  await page.waitForSelector('article:has-text("E2E 看板临时客户")');
  await shot(page, '12c-board-stage-moved');
  const delTemp = await context.request.delete(BASE + '/api/customers/' + tempCustomer.id);
  assert(delTemp.status() === 200, '清理看板临时客户失败');
  await page.reload();
  await page.waitForSelector('text=Pacific Home Goods Inc.');
  assert(!(await page.textContent('body')).includes('E2E 看板临时客户'), '清理后看板不应再显示临时客户');

  // 14c. 新建客户查重提醒（不保存）
  await page.goto(BASE + '/customers?new=1');
  await page.waitForSelector('#customer-form');
  await page.getByPlaceholder('Agro Solar Solutions LLC').fill('重复客户测试（不保存）');
  await page.getByPlaceholder('john@example.com').fill('  JOHN@AgroSolar.example ');
  await page.getByPlaceholder('+1-555-0142').fill('+1 (555) 0142');
  await page.getByPlaceholder('+1-555-0142').blur();
  await page.waitForSelector('text=疑似撞单提醒');
  const dupText = await page.textContent('body');
  assert(dupText.includes('Agro Solar Solutions LLC') && dupText.includes('邮箱相同') && dupText.includes('手机号后 7 位相同'), '查重提醒应列出命中客户与原因');
  await shot(page, '12d-customer-duplicate');
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await page.waitForSelector('#customer-form', { state: 'detached' });

  await page.goto(BASE + '/settings');
  await page.waitForSelector('text=收款银行信息');
  await shot(page, '15-settings');
  await page.getByRole('button', { name: /飞书通知/ }).click();
  await page.waitForSelector('text=飞书群机器人通知');
  await page.waitForSelector('input[placeholder^="https://open.feishu.cn"]');
  await shot(page, '15-settings-feishu');
  await page.getByRole('button', { name: /开放接口/ }).click();
  await page.waitForSelector('text=开放接口 API Key');
  await shot(page, '15-settings-api');
  await page.getByRole('button', { name: /系统邮箱/ }).click();
  await page.waitForSelector('text=系统发件邮箱');
  await shot(page, '15-settings-system-email');
  await page.goto(BASE + '/me/email');
  await page.waitForSelector('text=个人发件邮箱绑定');
  await shot(page, '15-settings-personal-email');
  await page.goto(BASE + '/inbox');
  await page.waitForSelector('text=未分配公海');
  await shot(page, '15n-inbox-empty');

  // 14d. 供应商（工厂 / 货代）
  await page.goto(BASE + '/suppliers');
  await page.waitForSelector('text=供货工厂与物流货代');
  await page.waitForSelector('text=台州恒力机电有限公司（演示）');
  await shot(page, '15a-suppliers-factory');
  await page.getByRole('button', { name: /新增供货工厂/ }).click();
  await page.getByPlaceholder('台州恒力机电有限公司').fill('E2E 临时工厂');
  await page.getByRole('button', { name: '保存供应商', exact: true }).click();
  await page.waitForSelector('text=E2E 临时工厂');
  const tmpSupCard = page.locator('article').filter({ hasText: 'E2E 临时工厂' }).first();
  await tmpSupCard.getByRole('button', { name: '删除供应商' }).click();
  await page.waitForFunction(() => !document.body.innerText.includes('E2E 临时工厂'));
  await page.getByRole('button', { name: /物流货代/ }).first().click();
  await page.waitForSelector('text=宁波远洋国际物流有限公司（演示）');
  await shot(page, '15b-suppliers-forwarder');

  // 14e. 企业云盘：上传 → 列表 → 下载校验 → 删除
  await page.goto(BASE + '/assets/drive');
  await page.waitForSelector('text=企业云盘');
  await page.waitForSelector('text=公共空间');
  await page.locator('input[type=file]').setInputFiles({ name: 'E2E 产品画册.txt', mimeType: 'text/plain', buffer: Buffer.from('hello e2e drive') });
  await page.waitForSelector('text=E2E 产品画册.txt');
  const driveList = await (await context.request.get(BASE + '/api/drive/files?space=public')).json();
  const driveFile = driveList.files.find((f) => f.name === 'E2E 产品画册.txt');
  assert(driveFile, '上传后云盘列表应包含测试文件');
  const driveDl = await context.request.get(BASE + '/api/drive/files/' + driveFile.id + '/download');
  assert(driveDl.status() === 200 && (await driveDl.text()) === 'hello e2e drive', '云盘下载内容应与上传一致');
  await shot(page, '15c-enterprise-drive');
  await page.locator('tr').filter({ hasText: 'E2E 产品画册.txt' }).getByRole('button', { name: '删除' }).click();
  await page.locator('tr').filter({ hasText: 'E2E 产品画册.txt' }).waitFor({ state: 'detached' });
  const purgeDrive = await context.request.delete(BASE + '/api/drive/files/' + driveFile.id + '/purge');
  assert(purgeDrive.status() === 200, '清理云盘测试文件失败（彻底删除）');

  // 14f. 账号与团队：成员列表 / 审计日志
  await page.goto(BASE + '/team');
  await page.waitForSelector('text=成员管理');
  await page.waitForSelector('text=销售小林');
  await shot(page, '15d-team');
  await page.getByRole('button', { name: /审计日志/ }).click();
  await page.waitForSelector('text=上传云盘文件');
  await shot(page, '15e-audit-logs');

  // 14f-2. 部门 / 自定义角色 / 数据范围：组织管理 UI → 成员分配 → 受限账号验证 → 恢复并清理
  const rbacSuffix = Date.now().toString(36);
  const tempDeptName = 'E2E 测试部 ' + rbacSuffix;
  const tempRoleName = 'E2E 只读专员 ' + rbacSuffix;
  await page.goto(BASE + '/rbac');
  await page.waitForSelector('text=组织部门');
  await page.waitForSelector('text=角色与权限');
  await page.waitForSelector('text=超级管理员');
  const rolesBeforeTemp = (await (await context.request.get(BASE + '/api/rbac/roles')).json()).roles;
  const deptsBeforeTemp = (await (await context.request.get(BASE + '/api/rbac/departments')).json()).departments;

  await page.getByRole('button', { name: '新增部门', exact: true }).click();
  let modal = page.getByRole('dialog');
  await modal.locator('#dept-form input').nth(0).fill(tempDeptName);
  await modal.locator('#dept-form select').nth(0).selectOption({ label: '外贸二部' });
  await modal.getByRole('button', { name: '保存部门' }).click();
  await modal.waitFor({ state: 'hidden' });
  await page.waitForSelector('text=' + tempDeptName);
  const deptsAfterCreate = await (await context.request.get(BASE + '/api/rbac/departments')).json();
  const tempDept = deptsAfterCreate.departments.find((d) => d.name === tempDeptName);
  assert(tempDept && tempDept.parentId === deptsAfterCreate.departments.find((d) => d.name === '外贸二部').id, '新增部门应挂在外贸二部下');

  await page.getByRole('button', { name: '新增角色', exact: true }).click();
  modal = page.getByRole('dialog');
  await modal.locator('#role-form input').nth(0).fill(tempRoleName);
  await modal.locator('#role-form select').selectOption('self');
  await modal.locator('#role-form textarea').fill('E2E 临时角色：仅可查看本人负责的客户与报价');
  await modal.locator('#role-form label').filter({ hasText: '查看客户列表 / 详情 / 跟进看板' }).locator('input[type=checkbox]').check();
  await modal.locator('#role-form label').filter({ hasText: '查看报价单 / PI、预览与下载 PDF' }).locator('input[type=checkbox]').check();
  await modal.getByRole('button', { name: '保存角色' }).click();
  await modal.waitFor({ state: 'hidden' });
  await page.waitForSelector('text=' + tempRoleName);
  await shot(page, '15f-rbac');

  const rolesAfterCreate = await (await context.request.get(BASE + '/api/rbac/roles')).json();
  const tempRole = rolesAfterCreate.roles.find((r) => r.name === tempRoleName);
  assert(tempRole && tempRole.dataScope === 'self' && tempRole.permissions.length === 2, '自定义角色应保存为本人范围且仅含两项只读权限');

  // 新增系统账号弹窗应带出部门与角色下拉（取消创建，保持演示库成员数不变）
  await page.goto(BASE + '/team');
  await page.waitForSelector('text=成员管理');
  await page.waitForSelector('text=销售小林');
  await page.getByRole('button', { name: '新增系统账号', exact: true }).click();
  modal = page.getByRole('dialog');
  const memberModalText = await modal.locator('#user-create-form').innerText();
  assert(memberModalText.includes(tempDeptName), '新增系统账号弹窗应包含新建部门');
  assert(memberModalText.includes(tempRoleName), '新增系统账号弹窗应包含新建角色');
  await modal.getByRole('button', { name: '取消', exact: true }).click();
  await modal.waitFor({ state: 'hidden' });

  const usersBefore = await (await context.request.get(BASE + '/api/users')).json();
  assert(usersBefore.users.length === 2, '演示库应只有 2 个成员');
  const salesUser = usersBefore.users.find((u) => u.email === 'sales@demo.local');
  assert(salesUser && salesUser.roleId && salesUser.departmentId, '销售演示账号应已绑定角色与部门');
  const originalSalesRoleId = salesUser.roleId;
  const originalSalesDeptId = salesUser.departmentId;

  // 临时把销售演示账号切到「自定义角色 + 新部门 + 仅本人范围」
  const assign = await context.request.put(BASE + '/api/users/' + salesUser.id, {
    data: { roleId: tempRole.id, departmentId: tempDept.id },
  });
  assert(assign.status() === 200, '临时分配部门 / 角色失败');

  const viewerContext = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'zh-CN' });
  const viewerPage = await viewerContext.newPage();
  viewerPage.on('pageerror', (e) => errors.push('viewer pageerror: ' + e.message));
  viewerPage.on('console', (m) => {
    // 下面会主动请求两个 403 越权用例，浏览器会把 403 资源失败打印到 console；只忽略这两条由用例产生的 403。
    if (m.type() === 'error' && !m.text().includes('403 (Forbidden)')) errors.push('viewer console: ' + m.text());
  });
  await viewerPage.goto(BASE + '/login');
  await viewerPage.locator('input[autocomplete="username"]').fill('sales@demo.local');
  await viewerPage.locator('input[type=password]').fill('sales123');
  await viewerPage.getByRole('button', { name: '登录', exact: true }).click();
  await viewerPage.waitForURL(BASE + '/');
  await viewerPage.waitForSelector('text=最近报价');

  const viewerMe = await fetchJson(viewerPage, '/api/auth/me');
  assert(viewerMe.status === 200 && viewerMe.body.user.roleName === tempRoleName, '受限账号应返回新角色名');
  assert(viewerMe.body.user.dataScope === 'self' && viewerMe.body.user.permissions.length === 2, '受限账号应为仅本人范围、两项权限');
  const viewerNav = await viewerPage.locator('aside').innerText();
  for (const visible of ['数据概览', '报价管理', '形式发票 PI', '客户管理', '客户跟进看板']) {
    assert(viewerNav.includes(visible), '受限账号侧栏应显示：' + visible);
  }
  for (const hidden of ['配单暂存栏', '报价审批', '安全短链', '产品与底价', '供货工厂与货代', '企业云盘', '基础资料', '账号与团队', '部门与角色']) {
    assert(!viewerNav.includes(hidden), '受限账号侧栏不应显示：' + hidden);
  }
  const viewerDash = await fetchJson(viewerPage, '/api/dashboard');
  assert(viewerDash.body.stats.customers === 0 && viewerDash.body.stats.quotes === 0 && viewerDash.body.stats.products === 0, '仅本人范围且无归属数据时，概览计数应为 0');
  assert(viewerDash.body.recentQuotes.length === 0 && !('monthProfit' in viewerDash.body.stats), '受限账号不应看到他人报价或利润');
  const viewerCustomers = await fetchJson(viewerPage, '/api/customers');
  const viewerQuotes = await fetchJson(viewerPage, '/api/quotes');
  assert(viewerCustomers.body.customers.length === 0 && viewerQuotes.body.quotes.length === 0, '仅本人范围不应看到管理员的演示客户 / 报价');
  const deniedCreate = await viewerPage.evaluate(async () => {
    const r = await fetch('/api/customers', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: '越权客户' }) });
    return r.status;
  });
  assert(deniedCreate === 403, '只读角色新建客户应返回 403');
  const deniedEdit = await viewerPage.evaluate(async () => {
    const r = await fetch('/api/quotes/1', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: '越权' }) });
    return r.status;
  });
  assert(deniedEdit === 403, '只读角色修改报价应返回 403');
  await viewerPage.goto(BASE + '/rbac');
  await viewerPage.waitForSelector('text=当前角色没有组织与权限管理权限');
  await shot(viewerPage, '15g-rbac-limited-view');
  await viewerContext.close();

  // 恢复销售演示账号，再通过 UI 删除临时角色与部门
  const restore = await context.request.put(BASE + '/api/users/' + salesUser.id, {
    data: { roleId: originalSalesRoleId, departmentId: originalSalesDeptId },
  });
  assert(restore.status() === 200, '恢复销售演示账号失败');
  await page.goto(BASE + '/rbac');
  await page.waitForSelector('[data-role-id="' + tempRole.id + '"]');
  await page.locator('[data-role-id="' + tempRole.id + '"]').getByRole('button', { name: '删除', exact: true }).click();
  await page.waitForFunction((id) => !document.querySelector('[data-role-id="' + id + '"]'), tempRole.id);
  await page.locator('[data-dept-id="' + tempDept.id + '"]').getByRole('button', { name: '删除部门' }).click();
  await page.waitForFunction((id) => !document.querySelector('[data-dept-id="' + id + '"]'), tempDept.id);

  const rolesAfterCleanup = await (await context.request.get(BASE + '/api/rbac/roles')).json();
  const deptsAfterCleanup = await (await context.request.get(BASE + '/api/rbac/departments')).json();
  const usersAfterCleanup = await (await context.request.get(BASE + '/api/users')).json();
  assert(
    rolesAfterCleanup.roles.length === rolesBeforeTemp.length &&
      deptsAfterCleanup.departments.length === deptsBeforeTemp.length &&
      !rolesAfterCleanup.roles.some((r) => r.id === tempRole.id) &&
      !deptsAfterCleanup.departments.some((d) => d.id === tempDept.id),
    '临时角色与部门应从当前库清理干净（恢复至测试前基线）',
  );
  assert(usersAfterCleanup.users.length === 2 && usersAfterCleanup.users.find((u) => u.email === 'sales@demo.local').roleCode === 'sales', '销售演示账号应恢复为内置销售角色');
  log('[rbac] custom dept/role create -> assign -> self-scope checks -> restore & cleanup OK');

  // 14f-3. 报价审批流：低毛利自动触发 → 提交审批锁定 → 审批队列通过 → 可生成正式版本 → 删除清理
  const approvalCustomers = await (await context.request.get(BASE + '/api/customers')).json();
  const approvalCustomer = approvalCustomers.customers.find((c) => c.name.includes('Agro'));
  assert(approvalCustomer, '审批流测试需要演示客户 Agro');
  const approvalQuoteRes = await context.request.post(BASE + '/api/quotes', {
    data: { customerId: approvalCustomer.id, title: 'E2E 审批流测试' },
  });
  assert(approvalQuoteRes.status() === 201, '创建审批流测试报价失败');
  const approvalQuoteId = (await approvalQuoteRes.json()).quote.id;
  const approvalLineRes = await context.request.post(BASE + '/api/quotes/' + approvalQuoteId + '/items', {
    data: { productId: 1, qty: 1, priceMode: 'manual', manualUnitPrice: 0.1 },
  });
  assert(approvalLineRes.status() === 201, '添加低价明细失败');
  await page.goto(BASE + '/quotes/' + approvalQuoteId);
  await page.waitForSelector('text=该报价触发审批规则');
  await page.waitForSelector('text=预估总利润为负');
  await shot(page, '15h-approval-required');
  await page.getByRole('button', { name: '提交审批', exact: true }).click();
  await page.waitForSelector('text=审批中：');
  assert((await page.getByRole('button', { name: '添加产品' }).count()) === 0, '待审批报价不应允许继续编辑明细');

  await page.goto(BASE + '/approvals');
  await page.waitForSelector('text=报价审批');
  const approvalCard = page.locator('article').filter({ hasText: 'E2E 审批流测试' }).first();
  await approvalCard.waitFor();
  assert((await approvalCard.innerText()).includes('预估总利润为负'), '审批队列应显示触发原因');
  await shot(page, '15i-approval-queue');
  await approvalCard.getByRole('button', { name: '通过', exact: true }).click();
  const approvalModal = page.getByRole('dialog');
  await approvalModal.locator('textarea').fill('E2E 审批通过：同意特批');
  await approvalModal.getByRole('button', { name: '确认通过', exact: true }).click();
  await approvalModal.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => !document.body.innerText.includes('E2E 审批流测试'));
  await shot(page, '15j-approval-queue-empty');

  await page.goto(BASE + '/quotes/' + approvalQuoteId);
  await page.waitForSelector('text=已通过审批：');
  await page.waitForSelector('text=E2E 审批通过：同意特批');
  await page.getByRole('button', { name: /预览与导出/ }).click();
  await page.waitForSelector('iframe[title="正式报价单预览"]');
  await page.waitForSelector('text=生成正式版本 v1 并标记已发送');
  await shot(page, '15k-approval-passed');
  const deleteApprovalQuote = await context.request.delete(BASE + '/api/quotes/' + approvalQuoteId);
  assert(deleteApprovalQuote.status() === 200, '清理审批流测试报价失败');
  const approvalsAfterCleanup = await (await context.request.get(BASE + '/api/quote-approvals')).json();
  assert(![...approvalsAfterCleanup.pending, ...approvalsAfterCleanup.history].some((a) => a.quoteId === approvalQuoteId), '删除报价后审批记录应级联清理');
  log('[approval] low-margin required -> submit -> approve -> issue-ready -> cleanup OK');

  // 14f-4. 审批规则页面配置 + 提交人不可自审开关
  await page.goto(BASE + '/approvals');
  await page.waitForSelector('text=配置规则');
  await page.getByRole('button', { name: '配置规则', exact: true }).click();
  let settingsModal = page.getByRole('dialog');
  await settingsModal.locator('input[type=number]').fill('25');
  await settingsModal.locator('input[type=checkbox]').check();
  await settingsModal.getByRole('button', { name: '保存规则', exact: true }).click();
  await settingsModal.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => {
    const t = document.body.innerText;
    return t.includes('25.0%') && t.includes('提交人不可自审：已开启');
  });

  const selfQuoteRes = await context.request.post(BASE + '/api/quotes', {
    data: { customerId: approvalCustomer.id, title: 'E2E 自审拦截测试' },
  });
  assert(selfQuoteRes.status() === 201, '创建自审开关测试报价失败');
  const selfQuoteId = (await selfQuoteRes.json()).quote.id;
  const selfLineRes = await context.request.post(BASE + '/api/quotes/' + selfQuoteId + '/items', {
    data: { productId: 1, qty: 10 },
  });
  assert(selfLineRes.status() === 201, '添加自审开关测试明细失败');
  await page.goto(BASE + '/quotes/' + selfQuoteId);
  await page.waitForSelector('text=该报价触发审批规则');
  await page.waitForSelector('text=25%');
  await page.getByRole('button', { name: '提交审批', exact: true }).click();
  await page.waitForSelector('text=已开启提交人不可自审');
  await shot(page, '15l-self-approval-blocked');

  await page.goto(BASE + '/approvals');
  let selfCard = page.locator('article').filter({ hasText: 'E2E 自审拦截测试' }).first();
  await selfCard.waitFor();
  assert((await selfCard.innerText()).includes('本人提交 · 不可自审'), '审批队列应标记本人提交不可自审');
  assert((await selfCard.getByRole('button', { name: '通过', exact: true }).count()) === 0, '提交人不可自审时不应显示通过按钮');
  await shot(page, '15m-self-approval-queue');

  // 关闭自审限制并恢复 10% 阈值后，同一个提交人可以正常审批（单管理员自用路径）
  await page.getByRole('button', { name: '配置规则', exact: true }).click();
  settingsModal = page.getByRole('dialog');
  await settingsModal.locator('input[type=number]').fill('10');
  await settingsModal.locator('input[type=checkbox]').uncheck();
  await settingsModal.getByRole('button', { name: '保存规则', exact: true }).click();
  await settingsModal.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => {
    const t = document.body.innerText;
    return t.includes('10.0%') && t.includes('提交人不可自审：关闭');
  });
  selfCard = page.locator('article').filter({ hasText: 'E2E 自审拦截测试' }).first();
  await selfCard.getByRole('button', { name: '通过', exact: true }).click();
  const selfDecisionModal = page.getByRole('dialog');
  await selfDecisionModal.locator('textarea').fill('关闭自审开关后审批通过');
  await selfDecisionModal.getByRole('button', { name: '确认通过', exact: true }).click();
  await selfDecisionModal.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => !document.body.innerText.includes('E2E 自审拦截测试'));

  const delSelfQuote = await context.request.delete(BASE + '/api/quotes/' + selfQuoteId);
  assert(delSelfQuote.status() === 200, '清理自审开关测试报价失败');
  const resetApproval = await context.request.put(BASE + '/api/quote-approval-settings', {
    data: { minGrossMarginPct: 10, blockSelfApproval: false },
  });
  assert(resetApproval.status() === 200, '恢复默认审批规则失败');
  const finalApprovalSettings = await (await context.request.get(BASE + '/api/quote-approval-settings')).json();
  assert(finalApprovalSettings.settings.minGrossMarginPct === 10 && finalApprovalSettings.settings.blockSelfApproval === false, '演示库审批规则应恢复默认 10% / 关闭自审');
  log('[approval-settings] threshold 25% -> block self approval -> restore 10% / allow self -> cleanup OK');

  // 14g. 客户 CSV 导出 + 客户专属文档上传 / 删除
  const csvRes = await context.request.get(BASE + '/api/customers/export');
  assert(csvRes.status() === 200 && (await csvRes.text()).includes('客户名称,国家,跟进阶段'), '客户 CSV 导出应返回正确表头');
  await page.goto(BASE + '/customers');
  await page.waitForSelector('text=跟进记录');
  await page.waitForSelector('text=客户专属文档（私密）');
  const custFileInput = page.locator('input[type=file]').first();
  await custFileInput.setInputFiles({ name: 'E2E 保密协议.txt', mimeType: 'text/plain', buffer: Buffer.from('customer doc e2e') });
  await page.waitForSelector('text=E2E 保密协议.txt');
  await page.locator('li').filter({ hasText: 'E2E 保密协议.txt' }).getByRole('button', { name: '删除' }).click();
  await page.waitForFunction(() => !document.body.innerText.includes('E2E 保密协议.txt'));
  const custAll = (await (await context.request.get(BASE + '/api/customers')).json()).customers || [];
  for (const cu of custAll) {
    const tr = await (await context.request.get(BASE + '/api/drive/files?space=customer&customerId=' + cu.id + '&trash=1')).json();
    for (const f of tr.files || []) {
      if (f.name === 'E2E 保密协议.txt') await context.request.delete(BASE + '/api/drive/files/' + f.id + '/purge');
    }
  }

  // 15b 自给自足：全新演示库没有预置 PI 时，临时复制 Sunrise 报价并签发一张 PI，用后作废并删除临时报价。
  let temporarySunriseQuoteId = null;
  let temporarySunrisePiId = null;
  let sunrisePiNo = '';
  const piNowRes = await fetchJson(page, '/api/proforma-invoices');
  const existingSunrisePi = (piNowRes.body.pis || []).find((p) => p.status === 'issued' && p.customerName === 'Sunrise Irrigation Ltd.');
  if (existingSunrisePi) {
    sunrisePiNo = existingSunrisePi.piNo;
  } else {
    const dupRes = await context.request.post(BASE + '/api/quotes/2/duplicate');
    assert(dupRes.status() === 201, '临时复制 Sunrise 演示报价失败');
    temporarySunriseQuoteId = (await dupRes.json()).quote.id;
    const versionRes = await context.request.post(BASE + '/api/quotes/' + temporarySunriseQuoteId + '/issue-version', { data: { language: 'en' } });
    assert(versionRes.status() === 201, '临时 Sunrise 报价生成正式版本失败');
    const piRes = await context.request.post(BASE + '/api/quotes/' + temporarySunriseQuoteId + '/proforma-invoices', { data: {} });
    assert(piRes.status() === 201, '临时 Sunrise 报价签发 PI 失败');
    const tempPi = (await piRes.json()).pi;
    temporarySunrisePiId = tempPi.id;
    sunrisePiNo = tempPi.piNo;
    log('[pi] temporary Sunrise PI', sunrisePiNo);
  }

  // 15. PI 列表（最终界面）
  await page.goto(BASE + '/quotes/pi');
  await page.waitForSelector('text=形式发票（PI）');
  await page.waitForFunction(() => !document.body.innerText.includes('加载形式发票'));
  await shot(page, '16-pi-list-final');

  // 15b. 安全短链：从 PI 预览生成带密码的分享链接 → 买家解锁查看 / 下载 → 撤回并清理
  await page.goto(BASE + '/quotes/pi');
  await page.waitForSelector('text=形式发票（PI）');
  await page.waitForFunction(() => !document.body.innerText.includes('加载形式发票'));
  const sunriseRow = page.locator('tbody tr').filter({ hasText: 'Sunrise Irrigation Ltd.' }).filter({ hasText: sunrisePiNo }).first();
  await sunriseRow.getByRole('button', { name: '预览' }).click();
  await page.waitForSelector('iframe[title="形式发票预览"]');
  await page.getByRole('button', { name: /生成分享链接/ }).click();
  await page.waitForURL('**/share-links**');
  await page.waitForSelector('div[role="dialog"] form#share-create-form');
  await page.getByPlaceholder(/Pump-2026/).fill('Buyer-2026');
  await page.getByRole('button', { name: '生成分享链接', exact: true }).last().click();
  await page.waitForSelector('text=分享链接已生成');
  const shareUrl = await page.locator('div[role="dialog"] input[readonly]').inputValue();
  assert(shareUrl.includes('/s/'), '分享链接应包含 /s/ 路径');
  await shot(page, '18-share-created');
  await page.getByRole('button', { name: '完成', exact: true }).click();
  await page.waitForSelector('div[role="dialog"]', { state: 'detached' });
  await page.waitForSelector('text=密码保护');
  await shot(page, '19-share-links');

  // 买家视角（无登录 Cookie，普通浏览器 UA 以便计入浏览统计）
  const buyerContext = await browser.newContext({
    viewport: { width: 1280, height: 1000 },
    locale: 'zh-CN',
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
  });
  const buyerPage = await buyerContext.newPage();
  buyerPage.on('pageerror', (e) => errors.push('buyer pageerror: ' + e.message));
  buyerPage.on('console', (m) => {
    if (m.type() === 'error') errors.push('buyer console: ' + m.text());
  });
  await buyerPage.goto(shareUrl);
  await buyerPage.waitForSelector('text=该文件受密码保护');
  await shot(buyerPage, '20-share-password');
  await buyerPage.getByLabel('访问密码 / Access password').fill('Buyer-2026');
  await buyerPage.getByRole('button', { name: /查看文件/ }).click();
  await buyerPage.waitForSelector('text=PROFORMA INVOICE', { timeout: 12000 });
  const buyerText = await buyerPage.textContent('body');
  assert(
    buyerText.includes('PROFORMA INVOICE') && buyerText.includes('Sunrise Irrigation Ltd.') && buyerText.includes('USD 2,315.00'),
    '公开分享页应展示 PI 内容',
  );
  for (const forbidden of ['采购底价', '预估总成本', '内部毛利测算', 'unitCost', 'markupPct']) {
    assert(!buyerText.includes(forbidden), '公开分享页不应出现内部字段：' + forbidden);
  }
  await shot(buyerPage, '21-share-public-pi');
  const buyerPdf = await buyerContext.request.get(shareUrl + '/pdf');
  assert(buyerPdf.status() === 200, '买家下载 PDF 应返回 200');
  assert((await buyerPdf.body()).subarray(0, 5).toString() === '%PDF-', '买家下载的应为合法 PDF');
  await buyerPage.waitForTimeout(400);

  // 管理员核对统计：买家浏览 + 下载已计入
  const linksAfter = await (await context.request.get(BASE + '/api/share-links')).json();
  const myLink = linksAfter.shareLinks.find((l) => shareUrl.endsWith(l.path));
  assert(myLink, '分享链接应在列表中');
  assert(myLink.stats.views >= 1 && myLink.stats.uniqueVisitors >= 1, '买家浏览应计入统计');
  assert(myLink.stats.downloads === 1, '买家下载 PDF 应计入统计');

  // 管理员撤回 → 买家只能看到中性失效页 → 清理测试链接
  await page.reload();
  await page.waitForSelector('text=密码保护');
  const shareRow = page.locator('tbody tr').filter({ hasText: sunrisePiNo }).first();
  await shareRow.getByRole('button', { name: '撤回' }).click();
  await shareRow.getByText('已撤回').waitFor({ timeout: 10000 });
  await buyerPage.goto(shareUrl);
  const revokedText = await buyerPage.textContent('body');
  assert(revokedText.includes('链接已失效或暂不可用') && !revokedText.includes('PROFORMA INVOICE'), '撤回后买家应只看到中性失效页');
  await shot(buyerPage, '22-share-revoked');
  const delLink = await context.request.delete(BASE + '/api/share-links/' + myLink.id);
  assert(delLink.status() === 200, '清理测试分享链接失败');
  await buyerContext.close();
  if (temporarySunriseQuoteId !== null && temporarySunrisePiId !== null) {
    const cancelled = await context.request.post(BASE + '/api/proforma-invoices/' + temporarySunrisePiId + '/cancel', { data: { reason: 'E2E cleanup' } });
    assert(cancelled.status() === 200, '清理临时 Sunrise PI 失败');
    const deleted = await context.request.delete(BASE + '/api/quotes/' + temporarySunriseQuoteId);
    assert(deleted.status() === 200, '清理临时 Sunrise 报价失败');
    log('[cleanup] temporary Sunrise PI + quote removed');
  }

  // 15c. 云盘升级（目录 / ZIP / 回收站）与短链扩展（分组 / 外部 URL / 二维码 / 规格书）
  const e2eFolderRes = await context.request.post(BASE + '/api/drive/folders', { data: { space: 'public', name: 'E2E 目录' } });
  assert(e2eFolderRes.status() === 201, '创建云盘文件夹失败');
  const e2eFolder = (await e2eFolderRes.json()).folder;
  const e2eUp = await context.request.post(BASE + '/api/drive/files', {
    multipart: {
      space: 'public',
      folderId: String(e2eFolder.id),
      file: { name: 'E2E 目录文件.txt', mimeType: 'text/plain', buffer: Buffer.from('zip-content-e2e') },
    },
  });
  assert(e2eUp.status() === 201, '上传文件到文件夹失败');
  const e2eFile = (await e2eUp.json()).file;
  assert(e2eFile.folderId === e2eFolder.id, '上传文件应归属目标文件夹');
  const e2eZip = await context.request.get(BASE + '/api/drive/download-zip?space=public&folderId=' + e2eFolder.id);
  assert(e2eZip.status() === 200, '目录打包应返回 200');
  assert((await e2eZip.body()).includes(Buffer.from('zip-content-e2e')), 'ZIP 应包含目录内文件内容');
  const e2ePreview = await context.request.get(BASE + '/api/drive/files/' + e2eFile.id + '/preview');
  assert(e2ePreview.status() === 200 && (e2ePreview.headers()['content-disposition'] || '').includes('inline'), '文本预览应以 inline 返回');

  await page.goto(BASE + '/assets/drive');
  await page.waitForSelector('text=企业云盘');
  await page.waitForSelector('text=E2E 目录');
  await page.waitForSelector('button:has-text("新建文件夹")');
  await page.waitForSelector('button:has-text("打包当前目录")');
  await page.getByRole('button', { name: '网格视图' }).click();
  await page.waitForSelector('text=E2E 目录');
  await shot(page, '15c2-drive-grid');
  await page.getByRole('button', { name: '列表视图' }).click();
  await shot(page, '15c2-drive-upgraded');

  // 文件夹回收站：删除含文件文件夹 → 子文件隐藏不可下载 → 恢复后回来 → 彻底清理
  assert((await context.request.delete(BASE + '/api/drive/folders/' + e2eFolder.id)).status() === 200, '文件夹移入回收站失败');
  assert((await context.request.get(BASE + '/api/drive/files/' + e2eFile.id + '/download')).status() === 404, '文件夹删除后子文件应不可下载');
  const e2eTrashFolders = await (await context.request.get(BASE + '/api/drive/folders?space=public&trash=1')).json();
  assert(e2eTrashFolders.folders.some((f) => f.id === e2eFolder.id), '回收站应包含已删除文件夹');
  assert((await context.request.post(BASE + '/api/drive/folders/' + e2eFolder.id + '/restore')).status() === 200, '恢复文件夹失败');
  assert((await context.request.get(BASE + '/api/drive/files/' + e2eFile.id + '/download')).status() === 200, '恢复文件夹后子文件应可下载');
  assert((await context.request.delete(BASE + '/api/drive/files/' + e2eFile.id)).status() === 200, '移入回收站失败');
  const e2eTrash = await (await context.request.get(BASE + '/api/drive/files?space=public&trash=1')).json();
  assert(e2eTrash.files.some((f) => f.id === e2eFile.id), '回收站应包含已删除文件');
  assert((await context.request.post(BASE + '/api/drive/files/' + e2eFile.id + '/restore')).status() === 200, '从回收站恢复失败');
  assert((await context.request.get(BASE + '/api/drive/files/' + e2eFile.id + '/download')).status() === 200, '恢复后应可下载');
  assert((await context.request.delete(BASE + '/api/drive/files/' + e2eFile.id)).status() === 200, '再次移入回收站失败');
  assert((await context.request.delete(BASE + '/api/drive/files/' + e2eFile.id + '/purge')).status() === 200, '彻底删除失败');
  assert((await context.request.delete(BASE + '/api/drive/folders/' + e2eFolder.id)).status() === 200, '删除空文件夹失败');
  assert((await context.request.delete(BASE + '/api/drive/folders/' + e2eFolder.id + '/purge')).status() === 200, '彻底删除文件夹失败');

  const e2eGroupName = 'E2E 分组 ' + Date.now().toString(36);
  const e2eGroupRes = await context.request.post(BASE + '/api/share-groups', { data: { name: e2eGroupName } });
  assert(e2eGroupRes.status() === 201, '创建短链分组失败');
  const e2eGroup = (await e2eGroupRes.json()).group;

  await page.goto(BASE + '/share-links');
  await page.waitForSelector('text=安全短链');
  await page.waitForSelector('button:has-text("新建分享链接")');
  await page.getByRole('button', { name: '新建分享链接' }).first().click();
  let e2eModal = page.getByRole('dialog');
  await e2eModal.locator('form#share-create-form select').first().selectOption('external_url');
  await e2eModal.getByPlaceholder('https://example.com/catalog').fill('https://example.com/e2e-' + Date.now().toString(36));
  await e2eModal.getByPlaceholder('如：2026 产品目录在线版').fill('E2E 外部目录');
  await e2eModal.locator('form#share-create-form select').nth(1).selectOption(String(e2eGroup.id));
  await e2eModal.getByRole('button', { name: '生成分享链接', exact: true }).last().click();
  await page.waitForSelector('text=分享链接已生成');
  const externalShareUrl = await e2eModal.locator('input[readonly]').inputValue();
  assert(externalShareUrl.includes('/s/'), '外部 URL 短链应生成');
  await e2eModal.getByRole('button', { name: '二维码' }).click();
  await page.waitForSelector('img[alt="分享链接二维码"]');
  await shot(page, '23-share-qr');
  await page.getByRole('button', { name: '关闭', exact: true }).last().click();
  await e2eModal.getByRole('button', { name: '完成', exact: true }).click();
  await page.waitForSelector('div[role="dialog"]', { state: 'detached' });
  const linksExt = await (await context.request.get(BASE + '/api/share-links')).json();
  const extLink = linksExt.shareLinks.find((l) => externalShareUrl.endsWith(l.path));
  assert(extLink && extLink.docType === 'external_url' && extLink.groupId === e2eGroup.id, '外部短链应保存类型与分组');
  const extJump = await context.request.get(externalShareUrl, { maxRedirects: 0 });
  assert(extJump.status() === 302 && (extJump.headers()['location'] || '').startsWith('https://example.com/'), '外部短链应 302 跳转到目标 URL');
  assert((await context.request.delete(BASE + '/api/share-links/' + extLink.id)).status() === 200, '清理外部短链失败');
  assert((await context.request.delete(BASE + '/api/share-groups/' + e2eGroup.id)).status() === 200, '清理分组失败');

  await page.goto(BASE + '/datasheets');
  await page.waitForSelector('text=规格书工作台');
  await page.waitForFunction(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => (b.textContent || '').includes('生成分享短链'));
    return Boolean(btn && !btn.disabled);
  });
  await page.getByRole('button', { name: '生成分享短链' }).click();
  await page.waitForSelector('div[role="dialog"] form#share-create-form');
  e2eModal = page.getByRole('dialog');
  assert((await e2eModal.innerText()).includes('产品规格书'), '规格书跳转应预选规格书来源');
  await e2eModal.getByRole('button', { name: '生成分享链接', exact: true }).last().click();
  await page.waitForSelector('text=分享链接已生成');
  const dsShareUrl = await e2eModal.locator('input[readonly]').inputValue();
  const dsPage = await context.request.get(dsShareUrl);
  const dsHtml = await dsPage.text();
  assert(dsPage.status() === 200 && dsHtml.includes('TECHNICAL DATASHEET') || dsHtml.includes('产品技术规格书'), '规格书公开页应正常渲染');
  assert(!dsHtml.includes('采购底价') && !dsHtml.includes('unitCost'), '规格书公开页不应包含成本字段');
  await shot(page, '24-datasheet-share-created');
  await e2eModal.getByRole('button', { name: '完成', exact: true }).click();
  await page.waitForSelector('div[role="dialog"]', { state: 'detached' });
  const linksDs = await (await context.request.get(BASE + '/api/share-links')).json();
  const dsLink = linksDs.shareLinks.find((l) => dsShareUrl.endsWith(l.path));
  assert(dsLink && dsLink.docType === 'datasheet', '规格书短链应保存');
  assert((await context.request.delete(BASE + '/api/share-links/' + dsLink.id)).status() === 200, '清理规格书短链失败');

  // 16. 销售角色只读视图：明细无底价/利润；预览与下载可用
  const salesContext = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'zh-CN' });
  const salesPage = await salesContext.newPage();
  salesPage.on('pageerror', (e) => errors.push('sales pageerror: ' + e.message));
  salesPage.on('console', (m) => {
    if (m.type() === 'error') errors.push('sales console: ' + m.text());
  });
  await salesPage.goto(BASE + '/login');
  await salesPage.getByRole('button', { name: /销售/ }).click();
  await salesPage.getByRole('button', { name: '登录', exact: true }).click();
  await salesPage.waitForURL(BASE + '/');
  await salesPage.goto(BASE + '/quotes/1');
  await salesPage.waitForSelector('text=当前角色对报价只读');
  await salesPage.waitForSelector('text=USD 4.98');
  const salesText = await salesPage.textContent('body');
  for (const forbidden of ['采购底价', '内部毛利测算', '预估总成本', '成本加成率', '刷新底价', '添加产品']) {
    assert(!salesText.includes(forbidden), '销售视图不应出现：' + forbidden);
  }
  await shot(salesPage, '17-sales-readonly');

  // 销售也可预览正式报价单并下载 PDF（模板无内部字段）
  await salesPage.getByRole('button', { name: /预览与导出/ }).click();
  await salesPage.waitForSelector('iframe[title="正式报价单预览"]');
  const salesFrame = salesPage.frameLocator('iframe[title="正式报价单预览"]');
  await salesFrame.locator('text=QUOTATION').first().waitFor({ timeout: 12000 });
  const salesFrameText = await salesFrame.locator('body').innerText();
  assert(salesFrameText.includes('USD 4.98'), '销售预览应显示 USD 4.98');
  for (const forbidden of ['采购底价', '预估总成本', '内部毛利测算', '成本加成率', '毛利率']) {
    assert(!salesFrameText.includes(forbidden), '销售预览不应出现内部字段：' + forbidden);
  }
  const salesPdf = await salesContext.request.get(BASE + '/api/quotes/1/pdf?lang=zh&template=classic');
  assert(salesPdf.status() === 200 && (await salesPdf.body()).subarray(0, 5).toString() === '%PDF-', '销售应可下载合法 PDF');
  await salesContext.close();

  await context.close();
  await browser.close();

  log('[console errors]', JSON.stringify(errors));
  if (errors.length > 0) {
    process.exitCode = 2;
    return;
  }
  log('E2E SMOKE OK');
})().catch((err) => {
  console.error('E2E FAILED:', err);
  process.exit(1);
});
