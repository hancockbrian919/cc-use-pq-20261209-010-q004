import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { browserRun } from './observe.js';
import { appealExample, example } from './sample.js';

export async function openTab(page, tab) {
  await page.locator('[data-tab="' + tab + '"]').click();
  const view = page.locator('#stage[data-ready="' + tab + '"]');
  await view.waitFor();
  return view;
}

export async function intake(page, view, site, revision = 1, correction = 0, tweaks = {}) {
  const card = view.locator('fieldset[data-site="' + site + '"]');
  await card.getByLabel('计量版本').fill(String(revision));
  await card.getByLabel('计量凭据').fill('B-' + site + '-' + revision);
  const values = card.getByLabel('各时段实测负荷（kW）');
  if (correction || Object.keys(tweaks).length) {
    const current = (await values.inputValue()).split(' ').map(Number);
    current[0] += correction;
    for (const [index, delta] of Object.entries(tweaks)) current[Number(index)] += delta;
    await values.fill(current.join(' '));
  }
  await card.getByLabel('回执说明').fill('柜台收录该站来件');
  const notice = page.waitForResponse(reply => reply.request().method() === 'POST' && new URL(reply.url()).pathname === '/api/meter');
  const sequence = Number(await page.locator('[data-sequence]').getAttribute('data-sequence'));
  await card.getByRole('button', { name: /^收录/ }).click();
  assert.equal((await notice).status(), 201);
  await page.locator('[data-sequence="' + (sequence + 1) + '"]').waitFor();
  await view.waitFor();
}

export async function complete(page) {
  const plan = await openTab(page, 'plan');
  await plan.getByRole('button', { name: '核对减载' }).click();
  await plan.locator('[data-feasible="true"]').waitFor();
  await plan.getByLabel('草案说明').fill('按示例安排站点');
  await plan.getByRole('button', { name: '保存草案' }).click();
  await plan.getByLabel('发出说明').fill('已复核邀约目标');
  await plan.getByRole('button', { name: '发出调度' }).click();
  await page.getByRole('status').filter({ hasText: '调度 2 已发出' }).waitFor();
  const emptyBill = await openTab(page, 'bill');
  assert.equal(await emptyBill.locator('[data-missing]').getAttribute('data-missing'), '3');
  const reports = await openTab(page, 'meter');
  for (const site of ['EAST', 'ROLL', 'WEST']) await intake(page, reports, site);
  const bills = await openTab(page, 'bill');
  const available = Number(await bills.locator('[data-net]').getAttribute('data-net'));
  await bills.getByLabel('结算说明').fill('确认真实回执');
  await bills.getByRole('button', { name: '确认结算' }).click();
  await bills.getByRole('button', { name: '查看结算第 1 版' }).click();
  await bills.locator('[data-statement="1"]').waitFor();
  const oldText = await bills.getByRole('region', { name: '冻结结算明细' }).innerText();
  assert.match(oldText, /B-EAST-1/);
  await intake(page, await openTab(page, 'meter'), 'EAST', 2, 15);
  await openTab(page, 'bill');
  await bills.getByLabel('结算说明').fill('补计量后的复核');
  await bills.getByRole('button', { name: '确认结算' }).click();
  await bills.getByRole('button', { name: '比较两份结算' }).click();
  await bills.locator('[data-compare-slot]').getByRole('button', { name: '比较结算' }).click();
  const difference = await bills.getByRole('region', { name: '结算比较' }).innerText();
  assert.match(difference, /B-EAST-2/);
  return { available, difference, retained: oldText.includes('B-EAST-1') };
}

export async function graph(page) {
  const view = await openTab(page, 'trace');
  const output = view.locator('[data-chart]');
  const begin = Number(await output.getAttribute('data-selected'));
  const slider = view.getByRole('slider', { name: '曲线时点' });
  await slider.press('ArrowRight');
  assert.equal(Number(await output.getAttribute('data-selected')), begin + 1);
  const remote = await view.getByRole('region', { name: '所选时段实测依据' }).innerText();
  assert.match(remote, /M-1-EAST/);
  await slider.press('Home');
  assert.match(await output.innerText(), /邀约之外/);
  await view.getByRole('button', { name: '回到邀约起点' }).click();
  assert.equal(Number(await output.getAttribute('data-selected')), begin);
  return { begin, remote };
}

export const APPEAL_DEEP_ENTRY = '/?notice=LX-017&view=bill&statement=1';
export const COLD_SCRIPT_LIMIT = 14 * 1024;

async function loadedChunks(page) {
  return page.evaluate(() => performance.getEntriesByType('resource')
    .filter(resource => new URL(resource.name).pathname.startsWith('/chunks/'))
    .map(resource => ({ path: new URL(resource.name).pathname, bytes: resource.encodedBodySize || 0 })));
}

// 窄屏降速冷开历史送达账 → 普通查账 → 打开实际申诉 → 部分审批 → 返回账单仍见原账。
export async function appealJourney(page) {
  const detail = page.locator('#stage [data-statement="1"]');
  await detail.waitFor();
  const detailRegion = page.getByRole('region', { name: '冻结结算明细' });
  await detailRegion.waitFor();
  const chunksAtDetail = await loadedChunks(page);
  const coldBody = chunksAtDetail.reduce((sum, chunk) => sum + chunk.bytes, 0);
  const oldText = await detailRegion.innerText();
  const deliveredLine = await page.locator('[data-delivered="1"]').innerText();
  assert.match(oldText, /M-1-EAST/);
  assert.match(deliveredLine, /送达 · 申诉期至/);
  assert.ok(coldBody <= COLD_SCRIPT_LIMIT, '冷开旧账脚本 ' + coldBody + ' 字节超过 14 KiB：' +
    chunksAtDetail.map(chunk => chunk.path + '=' + chunk.bytes).join(','));

  await page.locator('[data-tab="appeal"]').click();
  const appealView = page.locator('#stage[data-ready="appeal"]');
  await appealView.waitFor();
  await appealView.locator('[data-appeal-entry="1"]').click();
  const workspace = appealView.locator('[data-appeal="1"]');
  await workspace.waitFor();
  const explanation = await workspace.getByRole('region', { name: '获准范围金额解释' }).innerText();
  assert.match(explanation, /B-EAST-2/);
  assert.match(explanation, /B-WEST-2/);

  // 第三个勾选项是西岸 12:30 来件；取消它，形成东湾获准、西岸驳回的部分通过。
  const grants = workspace.locator('input[name=grant]');
  assert.equal(await grants.count(), 3);
  await grants.nth(2).uncheck();
  await workspace.getByLabel('审批意见').fill('东湾两时段来件获准，西岸时段证据不足维持原账');
  const decideResponse = page.waitForResponse(reply =>
    reply.request().method() === 'POST' && new URL(reply.url()).pathname === '/api/decide');
  await workspace.getByRole('button', { name: '按勾选部分通过' }).click();
  assert.equal((await decideResponse).status(), 201);

  await appealView.locator('[data-appeal-status="partial"]').waitFor();
  const adjustment = appealView.locator('[data-adjustment="2"]');
  await adjustment.waitFor();
  const adjustmentRegion = appealView.getByRole('region', { name: '差额调整明细' });
  await adjustmentRegion.waitFor();
  const adjustmentText = await adjustmentRegion.innerText();
  assert.match(adjustmentText, /B-EAST-2/);
  assert.match(adjustmentText, /M-1-WEST/);
  assert.equal(await appealView.locator('[data-granted-list]').getAttribute('data-granted-list'), '2');
  assert.equal(await appealView.locator('[data-denied-list]').getAttribute('data-denied-list'), '1');

  await page.locator('[data-tab="bill"]').click();
  const bills = page.locator('#stage[data-ready="bill"]');
  await bills.waitFor();
  const deliveredEntry = bills.locator('[data-statement-entry="1"]');
  await deliveredEntry.waitFor();
  assert.match(await deliveredEntry.innerText(), /已送达/);
  await bills.locator('[data-statement-entry="2"]').waitFor();
  assert.equal(await bills.locator('[data-settle-form]').count(), 0, '送达后不应再出现直接确认结算表单');
  await deliveredEntry.first().getByRole('button', { name: /查看结算第 1 版/ }).click();
  await bills.locator('[data-statement="1"]').waitFor();
  const returnedText = await bills.getByRole('region', { name: '冻结结算明细' }).first().innerText();
  assert.match(returnedText, /M-1-EAST/);

  return {
    coldBody,
    coldChunks: chunksAtDetail,
    coldWithinLimit: coldBody <= COLD_SCRIPT_LIMIT,
    originalKept: oldText.includes('M-1-EAST'),
    appealOpened: true,
    explanationHasIncoming: explanation.includes('B-EAST-2') && explanation.includes('B-WEST-2'),
    decision: 'partial',
    adjustmentNumber: 2,
    adjustmentExplainsGranted: adjustmentText.includes('B-EAST-2') && adjustmentText.includes('M-1-WEST'),
    returnedBillSeesDelivered: (await deliveredEntry.innerText()).includes('已送达'),
    returnedOriginalIntact: returnedText.includes('M-1-EAST'),
  };
}

export async function acceptance() {
  const clean = await browserRun({ journey: complete });
  const inline = await browserRun({ mode: 'inline', journey: complete });
  const small = await browserRun({ small: true, seed: example, journey: graph });
  const appeal = await browserRun({
    small: true,
    seed: register => appealExample(register, { mode: 'open' }),
    journey: appealJourney,
    entry: APPEAL_DEEP_ENTRY,
  });
  const filing = await browserRun({ seed: example, journey: appealFileJourney });
  assert.deepEqual(clean.observed, inline.observed);
  assert.ok(clean.initial.scripts.body < inline.initial.scripts.body);
  assert.ok(clean.all.scripts.count > clean.initial.scripts.count);
  assert.equal(inline.all.scripts.count, inline.initial.scripts.count);
  assert.equal(small.all.scripts.count, small.initial.scripts.count + 1);
  assert.ok(small.all.scripts.body > small.initial.scripts.body);
  assert.ok(appeal.observed.coldWithinLimit, '窄屏冷开旧账脚本超出 14 KiB');
  assert.equal(appeal.observed.decision, 'partial');
  assert.ok(appeal.observed.appealOpened);
  assert.ok(appeal.observed.adjustmentExplainsGranted);
  assert.ok(appeal.observed.returnedBillSeesDelivered);
  assert.ok(appeal.observed.returnedOriginalIntact);
  assert.equal(filing.observed.filed, true);
  assert.equal(filing.observed.approved, 'approved');
  assert.ok(filing.observed.adjustmentVisible);
  return { clean, inline, small, appeal, filing };
}

// 从普通已结算账出发，在页面上完成送达、补交高版计量、发起申诉并全部通过。
export async function appealFileJourney(page) {
  const bills = await openTab(page, 'bill');
  await bills.locator('[data-deliver="1"]').click();
  await bills.locator('[data-delivered-badge="1"]').waitFor();
  assert.match(await bills.locator('[data-delivered-notice="1"]').innerText(), /送达/);

  const meters = await openTab(page, 'meter');
  await intake(page, meters, 'EAST', 2, 0, { 1: -8, 3: -8 });

  const appeals = await openTab(page, 'appeal');
  await appeals.locator('[data-file-appeal]').waitFor();
  await appeals.locator('[data-file-appeal]').getByLabel('被申诉的已送达账').selectOption('1');
  await appeals.getByLabel('申诉说明（改动内容与依据）').fill('东湾 12:30、13:00 补正凭据，申请按时段复核');
  await appeals.locator('select[name="revision-EAST"]').selectOption('2');
  await appeals.locator('input[name="slot-EAST"][value="50"]').check();
  await appeals.locator('input[name="slot-EAST"][value="52"]').check();
  const fileResponse = page.waitForResponse(reply =>
    reply.request().method() === 'POST' && new URL(reply.url()).pathname === '/api/appeal');
  await appeals.getByRole('button', { name: '提交送达后申诉' }).click();
  assert.equal((await fileResponse).status(), 201);
  await appeals.locator('[data-appeal-entry="1"]').waitFor();

  await appeals.locator('[data-appeal-entry="1"]').click();
  const workspace = appeals.locator('[data-appeal="1"]');
  await workspace.waitFor();
  assert.match(await workspace.getByRole('region', { name: '获准范围金额解释' }).innerText(), /B-EAST-2/);
  await workspace.getByLabel('审批意见').fill('两时段来件核实，全部获准');
  const decideResponse = page.waitForResponse(reply =>
    reply.request().method() === 'POST' && new URL(reply.url()).pathname === '/api/decide');
  await workspace.getByRole('button', { name: '全部通过' }).click();
  assert.equal((await decideResponse).status(), 201);
  await appeals.locator('[data-appeal-status="approved"]').waitFor();
  const adjustment = appeals.locator('[data-adjustment="2"]');
  await adjustment.waitFor();
  const adjustmentText = await appeals.getByRole('region', { name: '差额调整明细' }).innerText();
  assert.match(adjustmentText, /B-EAST-2/);
  const adjustmentVisible = await adjustment.isVisible();

  await page.locator('[data-tab="bill"]').click();
  const back = page.locator('#stage[data-ready="bill"]');
  await back.waitFor();
  await back.locator('[data-statement-entry="1"]').locator('[data-delivered-badge="1"]').waitFor();
  await back.locator('[data-statement-entry="2"]').waitFor();
  return { filed: true, approved: 'approved', adjustmentVisible };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  console.log(JSON.stringify(await acceptance(), null, 2));
}
