import { findNotice, firstNotice } from '../operating/notices.js';
import { evaluate } from '../operating/dispatch.js';
import { generatedDraft } from '../operating/capacity.js';
import { previewSettlement } from '../operating/settlement.js';

export function example(register, { id = firstNotice, missing = false, settled = true } = {}) {
  const notice = findNotice(id);
  const stations = generatedDraft(notice);
  const { stamp, version } = evaluate(notice, register.current(id), stations);
  register.perform('draft', id, {
    request: 'SEED-DRAFT-' + id, expected: version, stations, stamp, note: '示例草案',
  });
  const dispatch = register.perform('dispatch', id, {
    request: 'SEED-SEND-' + id, expected: version + 1, note: '示例演练调度',
  }).value;
  for (const { site, reduction } of dispatch.plan.stations) {
    if (missing && site === 'WEST') continue;
    const measured = dispatch.baselines[site].map((baseline, index) => baseline - reduction[index] + (index % 2 ? 8 : 0));
    register.perform('meter', id, {
      site, measured, request: 'SEED-METER-' + site + '-' + id, source: 'M-1-' + site,
      revision: 1, dispatch: dispatch.version, note: '示例时段实测',
    });
  }
  if (settled && !missing) {
    const check = previewSettlement(register.current(id));
    register.perform('settle', id, {
      request: 'SEED-BILL-' + id, note: '示例正式结算', stamp: check.stamp, expected: check.number,
    });
  }
}

// 申诉演练种子：在示例账之后完成送达、补收高版计量，并可留下一笔
// 待审批或已部分通过的申诉。时段按邀约窗口内偏移给出修正量。
// 时间由 openRegister 的时钟决定，领域测试可传入可推进的账本时钟。
export function appealExample(register, { id = firstNotice, mode = 'open' } = {}) {
  example(register, { id });
  let file = register.current(id);
    register.perform('deliver', id, {
      request: 'SEED-DELIVER-' + id, expected: file.sequence, number: 1, note: '送达财务按原账核对',
    });
    file = register.current(id);
    const dispatch = file.dispatch;

    const corrected = (site, tweaks) => dispatch.baselines[site].map((baseline, index) => {
      const promised = dispatch.plan.stations.find(row => row.site === site).reduction[index];
      const oddPenalty = index % 2 ? 8 : 0;
      return baseline - promised + oddPenalty + (tweaks[index] ?? 0);
    });

    register.perform('meter', id, {
      request: 'SEED-METER-EAST-2-' + id, site: 'EAST', revision: 2, source: 'B-EAST-2',
      dispatch: dispatch.version, note: '站点补交东湾修正凭据',
      measured: corrected('EAST', { 1: -8, 3: -8, 5: -8 }),
    });
    register.perform('meter', id, {
      request: 'SEED-METER-WEST-2-' + id, site: 'WEST', revision: 2, source: 'B-WEST-2',
      dispatch: dispatch.version, note: '站点补交西岸修正凭据',
      measured: corrected('WEST', { 1: -8 }),
    });

    file = register.current(id);
    const notice = findNotice(id);
    const s = notice.start;
    const appeal = register.perform('appeal', id, {
      request: 'SEED-APPEAL-1-' + id, expected: file.sequence, statement: 1,
      reason: '东湾 12:30、13:00 与西岸 12:30 实测凭据补正，请求按送达账时段复核',
      claims: [
        { site: 'EAST', revision: 2, slots: [s + 1, s + 3] },
        { site: 'WEST', revision: 2, slots: [s + 1] },
      ],
    }).value;

    if (mode === 'partial') {
      file = register.current(id);
      register.perform('decide', id, {
        request: 'SEED-DECIDE-1-' + id, expected: file.sequence, number: appeal.number,
        verdict: 'partial',
        grants: [
          { site: 'EAST', slot: s + 1 },
          { site: 'EAST', slot: s + 3 },
        ],
        note: '东湾两份时段来件获准，西岸时段证据不足维持原账',
      });
    }
    return { appealNumber: appeal.number, start: s };
}
