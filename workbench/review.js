import { button, cash, disclosure, el, field, number, paragraph, table, tasks, time } from './elements.js';
import { statementNodes } from './bill-detail.js';

const dt = value => value ? String(value).replace('T', ' ').slice(0, 16) : '—';

function lineTable(data, plants, label) {
  return table(['站点', '时段', '实测凭据', '认可 kW', '缺额 kW', '收益', '扣减'], data.map(row => [
    plants[row.site].title, time(row.slot), row.source ?? '待回执', number(row.eligible),
    number(row.missed), row.rewardQuarters === null ? '—' : cash(row.rewardQuarters),
    row.penaltyQuarters === null ? '—' : cash(row.penaltyQuarters),
  ]), label);
}

export async function render({ notice, progress, read, write, report, params, go }) {
  const title = el('h3', {}, '结算复核');
  if (!progress.dispatch) return { content: [title, paragraph('调度发出后才能结算。')] };
  const estimate = await read('settlement');
  const delivered = progress.statements.some(item => item.deliveredAt);
  const content = [title, paragraph('当前估算 ' + cash(estimate.net) + ' · 收益 ' + cash(estimate.reward) +
    ' · 扣减 ' + cash(estimate.penalty), { 'data-net': estimate.net })];
  if (estimate.missing.length) {
    content.push(paragraph('待回执：' + estimate.missing.map(site => notice.plants[site].title).join('、'),
      { 'data-missing': estimate.missing.length }));
  } else if (!delivered && (!progress.number || progress.changed)) {
    const form = tasks('确认结算', [field('结算说明', 'note', { maxlength: 160 })], values =>
      write('settle', { ...values, stamp: estimate.stamp, expected: estimate.number },
        statement => '第 ' + statement.number + ' 版结算已经确认'));
    form.dataset.settleForm = '1';
    content.push(form);
  }
  if (delivered) {
    const latest = progress.statements.filter(item => item.deliveredAt).at(-1);
    content.push(paragraph('第 ' + latest.number + ' 版已送达（' + dt(latest.deliveredAt) +
      '）。高版计量仅存档追查，不能凭最高版改账；改动请到「送达申诉」指明账与时段。',
      { 'data-delivered-notice': latest.number }));
    content.push(button('前往送达申诉办理', () => go('appeal'), { 'data-goto-appeal': '1' }));
  }
  content.push(disclosure('查看当前核算明细', lineTable(estimate.lines, notice.plants, '核算明细')));
  if (!progress.statements.length) return { content };

  const ticket = el('div', { 'aria-live': 'polite', 'data-statement-ticket': '1' });
  const openStatement = number => {
    read('statement', { number }).then(entry =>
      ticket.replaceChildren(...statementNodes(entry, notice.plants))).catch(report);
  };
  content.push(el('h4', {}, '已确认结算账（原账逐笔可查）'));
  for (const entry of progress.statements.slice().reverse()) {
    const row = el('div', { class: 'bill-entry', 'data-statement-entry': entry.number });
    row.append(button('查看结算第 ' + entry.number + ' 版' + (entry.kind === 'adjustment' ? '差额单' : '原账') +
      (entry.deliveredAt ? ' · 已送达' : ' · 未送达'), () => openStatement(entry.number)));
    if (entry.deliveredAt) {
      row.append(el('span', { class: 'badge', 'data-delivered-badge': entry.number }, '已送达'));
    } else {
      row.append(button('送达第 ' + entry.number + ' 版', () =>
        write('deliver', { number: entry.number, expected: progress.sequence },
          result => '第 ' + result.number + ' 版已送达，申诉期至 ' + dt(result.deadline)),
      { 'data-deliver': entry.number }));
    }
    content.push(row);
  }
  if (progress.statements.length > 1) {
    const compareSlot = el('div', { 'data-compare-slot': '1' });
    content.push(button('比较两份结算', async () => {
      const { mountCompare } = await import('./compare.js');
      compareSlot.replaceChildren();
      mountCompare({
        read, report, slot: compareSlot, plants: notice.plants,
        versions: progress.statements.map(item => [item.number, '第 ' + item.number + ' 版']),
      });
    }, { 'data-compare-open': '1' }), compareSlot);
  }
  content.push(ticket);
  const deep = Number(params.get('statement') ?? 0);
  if (deep) openStatement(deep);
  return { content };
}
