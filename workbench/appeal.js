import { button, cash, el, field, paragraph, table, time } from './elements.js';

const dt = value => value ? String(value).replace('T', ' ').slice(0, 16) : '—';
const statusText = { open: '待审批', approved: '全部通过', partial: '部分通过', rejected: '已驳回' };
const verdictText = { approve: '全部通过', reject: '驳回', partial: '部分通过' };
const pad3 = value => String(value).padStart(3, '0');

function money(value) {
  return value === null || value === undefined ? '—' : cash(value);
}

function lineTable(lines, plants, label) {
  return table(['站点', '时段', '凭据版本', '认可 kW', '收益', '扣减'], lines.map(row => [
    plants[row.site].title, time(row.slot), (row.source ?? '待回执') + ' · 第' + (row.revision ?? '?') + '版',
    row.eligible === null ? '—' : row.eligible,
    row.rewardQuarters === null ? '—' : cash(row.rewardQuarters),
    row.penaltyQuarters === null ? '—' : cash(row.penaltyQuarters),
  ]), label);
}

function cellTable(rows, plants) {
  return table(['站点', '时段', '申诉来件', '原账净额', '来件测算净额', '差额'], rows.map(row => [
    plants[row.site].title, row.time, row.source + ' · 第' + row.revision + '版',
    money(row.target?.net), money(row.claimed?.net),
    row.deltaNet === null ? '—' : (row.deltaNet > 0 ? '+' : '') + cash(row.deltaNet),
  ]), '获准范围金额解释');
}

function decisionForm(data, progress, write, report) {
  const cells = data.rows;
  const checks = cells.map((row, index) => {
    const input = el('input', {
      type: 'checkbox', name: 'grant', value: row.site + ':' + row.slot, checked: '',
      id: 'grant-' + data.appeal.number + '-' + index,
    });
    return el('label', { class: 'grant-check' }, input,
      plantsName(data, row.site) + ' ' + row.time + ' · ' + row.source + ' 第' + row.revision + '版');
  });
  const note = field('审批意见', 'note', { maxlength: 200 });
  const form = el('form', { class: 'work appeal-decide', 'data-decide-form': data.appeal.number },
    el('fieldset', {}, el('legend', {}, '逐项核定获准时段（取消勾选即不获准）'), ...checks),
    note,
    el('div', { class: 'form-row' },
      el('button', { type: 'submit', 'data-verdict': 'approve' }, '全部通过'),
      el('button', { type: 'submit', 'data-verdict': 'partial' }, '按勾选部分通过'),
      el('button', { type: 'submit', 'data-verdict': 'reject' }, '驳回申诉')),
  );
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const verdict = event.submitter?.dataset.verdict ?? 'partial';
    const grants = Array.from(form.querySelectorAll('input[name=grant]:checked')).map(input => {
      const [site, slot] = input.value.split(':');
      return { site, slot: Number(slot) };
    });
    const values = Object.fromEntries(new FormData(form));
    await write('decide', {
      number: data.appeal.number, expected: progress.sequence, verdict, grants, note: values.note,
    }, result => {
      const a = result.appeal;
      const label = verdictText[a.decision?.verdict] ?? statusText[a.status] ?? a.status;
      return a.id + ' 已处置为「' + label + '」' +
        (result.adjustment ? '，差额调整单第 ' + result.adjustment.number + ' 版已生成' : '，原账继续有效');
    });
  });
  return form;
}

function plantsName(data, site) {
  return data.plants?.[site]?.title ?? site;
}

function appealWorkspace(data, plants, progress, write, report, go) {
  const appeal = data.appeal;
  const box = el('div', { 'data-appeal': appeal.number });
  box.append(
    el('h4', {}, appeal.id + ' · 针对已送达结算第 ' + appeal.statement + ' 版'),
    paragraph('状态：' + (statusText[appeal.status] ?? appeal.status) +
      ' · 提交于 ' + dt(appeal.filedAt) + ' · 申诉期限至 ' + dt(appeal.deadline),
      { 'data-appeal-status': appeal.status }),
    paragraph('申诉说明：' + appeal.reason, { 'data-appeal-reason': '1' }),
    paragraph('被申诉原账净额 ' + cash(data.target.net) + ' · ' + data.target.note +
      ' · 送达于 ' + dt(data.target.deliveredAt), { 'data-target-bill': data.target.number }),
    cellTable(data.rows, plants),
  );

  if (appeal.status === 'open') {
    if (data.expired) box.append(paragraph('该申诉在申诉期内提交；期限已过，仍可对在办申诉作出审批处置。', { 'data-expired-note': '1' }));
    box.append(decisionForm({ ...data, plants }, progress, write, report));
  } else if (appeal.decision) {
    const d = appeal.decision;
    box.append(paragraph('审批处置：' + (verdictText[d.verdict] ?? d.verdict) + ' · ' + dt(d.at) +
      ' · 意见：' + d.note, { 'data-decision': appeal.number }));
    box.append(paragraph('获准 ' + d.granted.length + ' 项：' +
      (d.granted.map(c => plants[c.site].title + ' ' + time(c.slot) + '（' + c.source + '）').join('；') || '无'),
      { 'data-granted-list': d.granted.length }));
    box.append(paragraph('驳回 ' + d.denied.length + ' 项：' +
      (d.denied.map(c => plants[c.site].title + ' ' + time(c.slot) + '（' + c.source + '）').join('；') || '无'),
      { 'data-denied-list': d.denied.length }));
    if (data.adjustment) {
      const adj = data.adjustment;
      box.append(paragraph('差额调整单第 ' + adj.number + ' 版 · 净额 ' + cash(adj.net) +
        '（原账第 ' + adj.target + ' 版 ' + cash(data.target.net) + '，差额 ' +
        (adj.net - data.target.net > 0 ? '+' : '') + cash(adj.net - data.target.net) + '）',
        { 'data-adjustment': adj.number }));
      box.append(lineTable(adj.lines, plants, '差额调整明细'));
      box.append(button('返回账单查看第 ' + adj.number + ' 版', () => go('bill', { statement: adj.number }),
        { 'data-view-adjustment-bill': adj.number }));
    } else {
      box.append(paragraph('本次驳回不产生差额单，第 ' + appeal.statement + ' 版仍按已确认依据办理。',
        { 'data-no-adjustment': '1' }));
      box.append(button('返回账单查看第 ' + appeal.statement + ' 版', () => go('bill', { statement: appeal.statement })));
    }
  }
  return box;
}

function fileForm(list, meters, progress, write) {
  const delivered = list.statements.filter(s => s.deliveredAt);
  const form = el('form', { class: 'work', 'data-file-appeal': '1' });
  form.append(field('被申诉的已送达账', 'statement', {}, 'select'));
  const select = form.elements.statement;
  select.append(...delivered.map(s => el('option', { value: s.number },
    '第 ' + s.number + ' 版（' + (s.kind === 'adjustment' ? '差额单 ' : '原账 ') + dt(s.deliveredAt) + ' 送达）')));
  if (!delivered.length) {
    select.disabled = true;
    form.append(paragraph('还没有已送达的结算账：请先在「结算复核」送达确认后的账。', { 'data-no-delivered': '1' }));
  }
  const scope = el('div', { class: 'appeal-scope' });
  for (const station of meters.stations) {
    if (!station.history.length) continue;
    const rev = el('select', { name: 'revision-' + station.site });
    rev.append(...station.history.map(item => el('option', { value: item.revision },
      '第 ' + item.revision + ' 版 · ' + item.source + ' · ' + dt(item.at))));
    const slots = el('fieldset', { class: 'slot-picks', 'data-site': station.site },
      el('legend', {}, station.site + ' 涉及时段（可多选）'),
      ...station.rows.map(row => el('label', { class: 'slot-check' },
        el('input', { type: 'checkbox', name: 'slot-' + station.site, value: row.slot }), time(row.slot))));
    scope.append(el('fieldset', { class: 'claim-builder', 'data-claim-site': station.site },
      el('legend', {}, station.site + ' 来件版本'), rev, slots));
  }
  form.append(scope, field('申诉说明（改动内容与依据）', 'reason', { maxlength: 200 }),
    el('button', { type: 'submit' }, '提交送达后申诉'));
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!delivered.length) return;
    const values = new FormData(form);
    const claims = [];
    for (const station of meters.stations) {
      const slots = Array.from(form.querySelectorAll('input[name=slot-' + station.site + ']:checked'))
        .map(input => Number(input.value));
      if (!slots.length) continue;
      claims.push({ site: station.site, revision: Number(values.get('revision-' + station.site)), slots });
    }
    if (!claims.length) {
      form.dataset.invalid = 'slots';
      return;
    }
    await write('appeal', {
      statement: Number(values.get('statement')), reason: values.get('reason'), claims, expected: progress.sequence,
    }, result => result.id + ' 已提交，等待审批');
  });
  return form;
}

export async function render({ notice, progress, read, write, report, params, go }) {
  const content = [el('h3', {}, '送达申诉办理')];
  if (!progress.dispatch) {
    return { content: [...content, paragraph('调度发出并完成结算送达后才能发起申诉。')] };
  }
  const [list, meters, ledger] = await Promise.all([
    read('appeals'), read('meters'), read('ledger'),
  ]);
  const plants = notice.plants;
  content.push(paragraph('申诉期为送达后 ' + list.windowDays + ' 个自然日；申诉须指明哪张已送达账与哪些时段，审批可全部、部分或驳回。',
    { 'data-window-days': list.windowDays }));

  const listBox = el('div', { class: 'appeal-list' });
  if (!list.appeals.length) {
    listBox.append(paragraph('尚无申诉记录。'));
  } else {
    for (const appeal of list.appeals.slice().reverse()) {
      listBox.append(button(appeal.id + ' · 第 ' + appeal.statement + ' 版 · ' +
        (statusText[appeal.status] ?? appeal.status) + (appeal.adjustment ? ' · 差额单第 ' + appeal.adjustment : ''),
        () => go('appeal', { appeal: appeal.number }),
        { 'data-appeal-entry': appeal.number, 'aria-current': String(params.get('appeal') === String(appeal.number)) }));
    }
  }
  content.push(el('h4', {}, '申诉逐笔记录'), listBox);

  const workspace = el('div', { 'data-appeal-workspace': '1' });
  content.push(workspace);

  content.push(el('h4', {}, '发起新申诉'), fileForm(list, meters, progress, write));

  const ledgerTable = table(['序号', '处置', '时间', '摘要', '状态'], ledger.entries.map(entry => [
    String(entry.seq),
    { statement: '原账确认', adjustment: '差额单', delivery: '送达', appeal: '申诉', decision: '审批处置' }[entry.kind] ?? entry.kind,
    dt(entry.at), entry.title + '｜' + entry.detail, entry.status,
  ]), '公开办理台账');
  content.push(disclosureSafe('公开办理入口逐笔台账', ledgerTable));

  async function openAppeal(number) {
    workspace.replaceChildren(paragraph('正在打开申诉 …'));
    try {
      const data = await read('appeal', { number });
      workspace.replaceChildren(appealWorkspace(data, plants, progress, write, report, go));
    } catch (error) {
      report(error);
      workspace.replaceChildren();
    }
  }

  const deep = Number(params.get('appeal') ?? 0);
  if (deep) void openAppeal(deep);
  return { content };
}

function disclosureSafe(title, node) {
  const details = el('details', {});
  details.append(el('summary', {}, title), node);
  return details;
}
