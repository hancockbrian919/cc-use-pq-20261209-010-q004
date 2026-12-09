import { cash, choices, paragraph, table, tasks } from './elements.js';

// 结算比较按需加载：冷开历史账明细不需要这份代码。
export function mountCompare({ read, plants, versions, slot, report }) {
  const form = tasks('比较结算', [
    choices('原结算', 'from', versions),
    choices('对照结算', 'to', versions.slice().reverse()),
  ], values => read('compare', values).then(result => {
    slot.replaceChildren(
      paragraph('净额变化 ' + cash(result.netDifference)),
      table(['站点', '原凭据', '对照凭据', '当前净额'], result.stations.map(row =>
        [plants[row.site].title, row.before.basis, row.after.basis, cash(row.nowNet)]), '结算比较'),
    );
  }).catch(report));
  slot.append(form);
}
