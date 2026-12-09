import { button, cash, el, paragraph, table, time } from './elements.js';

const dt = value => value ? String(value).replace('T', ' ').slice(0, 16) : '—';
const pad3 = value => String(value).padStart(3, '0');

export function statementNodes(statement, plants) {
  const nodes = [paragraph('结算第 ' + statement.number + ' 版 · ' + cash(statement.net) + ' · ' + statement.note,
    { 'data-statement': statement.number })];
  if (statement.kind === 'adjustment') {
    const granted = statement.scope?.granted ?? [];
    nodes.push(paragraph('差额调整单 · 申诉 AP-' + pad3(statement.appeal) + ' 针对送达的第 ' + statement.target +
      ' 版；实际获准来件：' + (granted.length
        ? granted.map(cell => plants[cell.site].title + ' ' + time(cell.slot) + '（' + cell.source + '）').join('；') : '无') +
      '；其余时段仍按第 ' + statement.target + ' 版已确认依据办理。', { 'data-adjustment-of': statement.appeal }));
  }
  if (statement.deliveredAt) {
    nodes.push(paragraph('已于 ' + dt(statement.deliveredAt) + ' 送达 · 申诉期至 ' + dt(statement.deadline),
      { 'data-delivered': statement.number }));
  }
  nodes.push(table(['站点', '时段', '实测凭据', '认可 kW', '缺额 kW', '收益', '扣减'], statement.lines.map(row => [
    plants[row.site].title, time(row.slot), row.source ?? '待回执',
    row.eligible === null ? '—' : row.eligible.toLocaleString('zh-CN'),
    row.missed === null ? '—' : row.missed.toLocaleString('zh-CN'),
    row.rewardQuarters === null ? '—' : cash(row.rewardQuarters),
    row.penaltyQuarters === null ? '—' : cash(row.penaltyQuarters),
  ]), '冻结结算明细'));
  return nodes;
}

// 手机财务冷开历史旧账的轻量入口：?view=bill&statement=N 由 shell 路由到这里，
// 只加载本模块与外壳，不加载结算复核看板。
export async function render({ notice, read, params, go }) {
  const number = Number(params.get('statement') ?? 0);
  const statement = await read('statement', { number });
  return {
    content: [
      el('h3', {}, '历史结算明细'),
      ...statementNodes(statement, notice.plants),
      button('返回结算复核账单', () => go('bill'), { 'data-back-bill': '1' }),
    ],
  };
}
