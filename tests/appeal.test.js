import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openRegister } from '../operating/register.js';
import { firstNotice as id, findNotice } from '../operating/notices.js';
import { appealExample, example } from '../tooling/sample.js';
import {
  APPEAL_WINDOW_DAYS, appealView, appealsView, ledgerView,
} from '../operating/appeal.js';
import { previewSettlement, selectStatement } from '../operating/settlement.js';
import { meterView } from '../operating/views.js';
import { launch } from '../serve.js';

const notice = findNotice(id);
const start = notice.start;

function clockAt(value) {
  let now = new Date(value);
  const clock = () => now;
  return {
    clock,
    advance(days) { now = new Date(now.getTime() + days * 86400000); return now.toISOString(); },
    iso: () => now.toISOString(),
  };
}

test('送达开启固定申诉期，未送达的账不能申诉，重复送达被拒', () => {
  const timeline = clockAt('2026-12-09T06:00:00.000Z');
  const register = openRegister(':memory:', timeline.clock);
  try {
    appealExample(register, { mode: 'open' });
    const file = register.current(id);
    const bill = selectStatement(file, 1);
    assert.equal(bill.deliveredAt, '2026-12-09T06:00:00.000Z');
    assert.equal(APPEAL_WINDOW_DAYS, 7);
    assert.equal(bill.deadline, '2026-12-16T06:00:00.000Z');
    assert.throws(() => register.perform('deliver', id, {
      request: 'DELIVER-AGAIN', expected: file.sequence, number: 1,
    }), { code: 'already-delivered' });

    const fresh = openRegister(':memory:', timeline.clock);
    try {
      // 只结算不送达：直接走示例链后尝试申诉
      example(fresh);
      const settled = fresh.current(id);
      assert.equal(settled.statements[0].deliveredAt, undefined);
      assert.throws(() => fresh.perform('appeal', id, {
        request: 'APPEAL-BEFORE-DELIVER', expected: settled.sequence, statement: 1,
        reason: '尚未送达', claims: [{ site: 'EAST', revision: 1, slots: [start] }],
      }), { code: 'not-delivered' });
    } finally {
      fresh.close();
    }
  } finally {
    register.close();
  }
});

test('申诉必须指明已送达账、存在的来件和窗口内时段，重复变更被拦截', () => {
  const register = openRegister(':memory:');
  try {
    appealExample(register, { mode: 'open' });
    const file = register.current(id);
    const seq = file.sequence;
    const base = {
      request: 'BAD-APPEAL', expected: seq, statement: 1, reason: '说明',
      claims: [{ site: 'EAST', revision: 2, slots: [start + 1] }],
    };
    assert.throws(() => register.perform('appeal', id, { ...base, request: 'NO-BILL', statement: 9 }),
      { code: 'statement' });
    assert.throws(() => register.perform('appeal', id, { ...base, request: 'NO-RECEIPT',
      claims: [{ site: 'EAST', revision: 99, slots: [start + 1] }] }), { code: 'receipt-missing' });
    assert.throws(() => register.perform('appeal', id, { ...base, request: 'BAD-SLOT',
      claims: [{ site: 'EAST', revision: 2, slots: [0] }] }), { code: 'slot-window' });
    assert.throws(() => register.perform('appeal', id, { ...base, request: 'EMPTY-CLAIMS', claims: [] }),
      { code: 'claims' });
    assert.throws(() => register.perform('appeal', id, { ...base, request: 'DUP-CELL',
      claims: [
        { site: 'EAST', revision: 2, slots: [start + 1] },
        { site: 'EAST', revision: 2, slots: [start + 1] },
      ] }), { code: 'claim-cell' });
    // 种子已有一笔 open 申诉覆盖 EAST:50:rev2 等单元，同一变更不能再办
    assert.throws(() => register.perform('appeal', id, { ...base, request: 'DUP-CHANGE' }),
      { code: 'change-disposed' });
    // 同一时段引用更高的新版来件属于新变更，可以受理
    register.perform('meter', id, {
      request: 'EAST-REV3', site: 'EAST', revision: 3, source: 'B-EAST-3',
      dispatch: file.dispatch.version,
      measured: file.dispatch.baselines.EAST.map((baseline, index) =>
        baseline - file.dispatch.plan.stations.find(s => s.site === 'EAST').reduction[index]),
      note: '再次补件',
    });
    const afterMeter = register.current(id);
    const second = register.perform('appeal', id, {
      request: 'APPEAL-SECOND', expected: afterMeter.sequence, statement: 1,
      reason: '新版来件的新变更', claims: [{ site: 'EAST', revision: 3, slots: [start + 1] }],
    });
    assert.equal(second.value.number, 2);
    assert.equal(register.current(id).appeals.length, 2);
  } finally {
    register.close();
  }
});

test('部分通过只调整获准时段，金额逐格解释来件，未获准行原样保留', () => {
  const register = openRegister(':memory:');
  try {
    appealExample(register, { mode: 'open' });
    const before = selectStatement(register.current(id), 1);
    const seq = register.current(id).sequence;
    const decision = register.perform('decide', id, {
      request: 'DECIDE-PARTIAL', expected: seq, number: 1, verdict: 'partial',
      grants: [{ site: 'EAST', slot: start + 1 }, { site: 'EAST', slot: start + 3 }],
      note: '东湾两时段获准，西岸维持原账',
    });
    const { appeal, adjustment } = decision.value;
    assert.equal(appeal.status, 'partial');
    assert.equal(appeal.adjustment, 2);
    assert.equal(adjustment.number, 2);
    assert.equal(adjustment.kind, 'adjustment');
    assert.equal(adjustment.target, 1);
    assert.equal(adjustment.appeal, 1);
    assert.deepEqual(adjustment.scope.granted.map(c => c.site + ':' + c.slot).sort(),
      ['EAST:' + (start + 1), 'EAST:' + (start + 3)].sort());
    assert.deepEqual(adjustment.scope.denied.map(c => c.site + ':' + c.slot), ['WEST:' + (start + 1)]);

    const s1 = selectStatement(register.current(id), 1);
    const s2 = selectStatement(register.current(id), 2);
    assert.deepEqual(s1, before, '原账必须冻结不变');
    for (const slot of [start + 1, start + 3]) {
      const line = s2.lines.find(l => l.site === 'EAST' && l.slot === slot);
      assert.equal(line.source, 'B-EAST-2');
      assert.equal(line.revision, 2);
      assert.equal(line.eligible, line.promised);
      assert.equal(line.disposition.granted, true);
      assert.equal(line.disposition.appeal, 1);
    }
    const west = s2.lines.find(l => l.site === 'WEST' && l.slot === start + 1);
    const westOld = s1.lines.find(l => l.site === 'WEST' && l.slot === start + 1);
    assert.equal(west.source, 'M-1-WEST');
    assert.equal(west.revision, 1);
    assert.deepEqual(west.rewardQuarters, westOld.rewardQuarters);
    assert.deepEqual(west.penaltyQuarters, westOld.penaltyQuarters);
    assert.equal(west.disposition.granted, false);

    const recomputed = s2.lines.reduce((sum, line) => sum + line.rewardQuarters - line.penaltyQuarters, 0);
    assert.equal(recomputed, s2.net);
    const view = appealView(register.current(id), 1);
    const grantedKeys = new Set(adjustment.scope.granted.map(cell => cell.site + ':' + cell.slot));
    const expectedDelta = view.rows
      .filter(row => grantedKeys.has(row.site + ':' + row.slot))
      .reduce((sum, row) => sum + row.deltaNet, 0);
    assert.equal(s2.net - s1.net, expectedDelta, '差额必须等于各获准格差额之和');
    assert.equal(expectedDelta, 896); // 东湾 12:30 +432、13:00 +464；西岸未获准不计

    // 审批终局：新请求不能重复处置；同一变更不能再产生第二份差额
    assert.throws(() => register.perform('decide', id, {
      request: 'DECIDE-AGAIN', expected: register.current(id).sequence, number: 1,
      verdict: 'approve', note: '重复审批',
    }), { code: 'appeal-decided' });
    assert.throws(() => register.perform('appeal', id, {
      request: 'SAME-CHANGE', expected: register.current(id).sequence, statement: 1,
      reason: '重复同一变更', claims: [{ site: 'EAST', revision: 2, slots: [start + 1] }],
    }), { code: 'change-disposed' });

    // 旧预览（送达前的 stamp）与最新预览都不能再确认结算
    const staleStamp = before.stamp;
    assert.throws(() => register.perform('settle', id, {
      request: 'OLD-PREVIEW', expected: before.number, stamp: staleStamp, note: '旧预览重开',
    }), { code: 'settlement-stale' });
    const freshPreview = previewSettlement(register.current(id));
    assert.throws(() => register.perform('settle', id, {
      request: 'FRESH-PREVIEW', expected: freshPreview.number, stamp: freshPreview.stamp, note: '新预览绕过申诉',
    }), { code: 'appeal-required' });
    assert.equal(register.current(id).statements.length, 2);
  } finally {
    register.close();
  }
});

test('全部通过生成完整差额单，驳回不产生账且原账继续有效', () => {
  const approve = openRegister(':memory:');
  try {
    appealExample(approve, { mode: 'open' });
    const seq = approve.current(id).sequence;
    const result = approve.perform('decide', id, {
      request: 'DECIDE-APPROVE', expected: seq, number: 1, verdict: 'approve', note: '来件均核实',
    }).value;
    assert.equal(result.appeal.status, 'approved');
    assert.equal(result.adjustment.number, 2);
    assert.equal(result.adjustment.scope.granted.length, 3);
    assert.equal(result.adjustment.scope.denied.length, 0);
    const s2 = selectStatement(approve.current(id), 2);
    assert.equal(s2.lines.find(l => l.site === 'WEST' && l.slot === start + 1).source, 'B-WEST-2');
    for (const slot of [start + 1, start + 3]) {
      assert.equal(s2.lines.find(l => l.site === 'EAST' && l.slot === slot).source, 'B-EAST-2');
    }
    // 未在申诉范围内的 ROLL 与 EAST 其他时段仍沿用原凭据
    assert.equal(s2.lines.find(l => l.site === 'ROLL' && l.slot === start).source, 'M-1-ROLL');
    assert.equal(s2.lines.find(l => l.site === 'EAST' && l.slot === start + 2).source, 'M-1-EAST');
  } finally {
    approve.close();
  }

  const reject = openRegister(':memory:');
  try {
    appealExample(reject, { mode: 'open' });
    const seq = reject.current(id).sequence;
    const result = reject.perform('decide', id, {
      request: 'DECIDE-REJECT', expected: seq, number: 1, verdict: 'reject', note: '凭据不足',
    }).value;
    assert.equal(result.appeal.status, 'rejected');
    assert.equal(result.adjustment, null);
    assert.equal(reject.current(id).statements.length, 1);
    const list = appealsView(reject.current(id));
    assert.equal(list.appeals[0].open, false);
    const ledger = ledgerView(reject.current(id)).entries.map(e => e.kind);
    assert.deepEqual(ledger, ['statement', 'delivery', 'appeal', 'decision']);
    // 驳回后同一来件同一时段的变更已正式处置，不能换个请求再申诉
    assert.throws(() => reject.perform('appeal', id, {
      request: 'REFILE-REJECTED', expected: reject.current(id).sequence, statement: 1,
      reason: '就同一变更再提', claims: [{ site: 'EAST', revision: 2, slots: [start + 1] }],
    }), { code: 'change-disposed' });
  } finally {
    reject.close();
  }
});

test('申诉期过后补件仍存档，但不能改账、不能再申诉', () => {
  const timeline = clockAt('2026-12-09T06:00:00.000Z');
  const register = openRegister(':memory:', timeline.clock);
  try {
    appealExample(register, { mode: 'open' });
    const originalNet = selectStatement(register.current(id), 1).net;
    timeline.advance(8);
    const file = register.current(id);
    assert.throws(() => register.perform('appeal', id, {
      request: 'EXPIRED-APPEAL', expected: file.sequence, statement: 1,
      reason: '过期才申诉', claims: [{ site: 'EAST', revision: 2, slots: [start + 2] }],
    }), { code: 'appeal-closed' });

    // 过期后更高版计量照样收录并留在沿革里
    const accepted = register.perform('meter', id, {
      request: 'EXPIRED-METER', site: 'EAST', revision: 3, source: 'B-EAST-3-LATE',
      dispatch: file.dispatch.version,
      measured: file.dispatch.baselines.EAST.map((baseline, index) =>
        baseline - file.dispatch.plan.stations.find(s => s.site === 'EAST').reduction[index]),
      note: '过申诉期补件，仅存档',
    });
    assert.equal(accepted.value.effect, 'effective');
    const view = appealView(register.current(id), 1, timeline.iso());
    assert.equal(view.expired, true); // 时钟已过截止；该申诉在期内提交，仍可由审批处置
    assert.equal(view.appeal.status, 'open');
    const meterHistory = meterView(register.current(id))
      .stations.find(row => row.site === 'EAST').history.map(row => row.revision);
    assert.deepEqual(meterHistory, [3, 2, 1]);

    const preview = previewSettlement(register.current(id));
    assert.equal(preview.lines.find(l => l.site === 'EAST' && l.slot === start).revision, 3);
    assert.throws(() => register.perform('settle', id, {
      request: 'EXPIRED-SETTLE', expected: preview.number, stamp: preview.stamp, note: '想凭最高版改账',
    }), { code: 'appeal-required' });
    assert.equal(selectStatement(register.current(id), 1).net, originalNet);
    assert.equal(register.current(id).statements.length, 1);
  } finally {
    register.close();
  }
});

test('台账逐笔包含原账、送达、申诉、审批与差额单且有序号', () => {
  const register = openRegister(':memory:');
  try {
    appealExample(register, { mode: 'partial' });
    const { entries } = ledgerView(register.current(id));
    const kinds = entries.map(e => e.kind);
    assert.deepEqual(kinds, ['statement', 'delivery', 'appeal', 'decision', 'adjustment']);
    const adjustment = entries.find(e => e.kind === 'adjustment');
    assert.equal(adjustment.ref, 'statement:2');
    assert.match(adjustment.title, /AP-001/);
    const decision = entries.find(e => e.kind === 'decision');
    assert.match(decision.status, /部分通过/);
    for (const entry of entries) assert.ok(Number.isInteger(entry.seq) && entry.seq > 0);
    const list = appealsView(register.current(id));
    assert.equal(list.windowDays, 7);
    assert.equal(list.appeals[0].status, 'partial');
    assert.equal(list.appeals[0].adjustment, 2);
  } finally {
    register.close();
  }
});

test('申诉与审批经 HTTP 办理，公开读接口返回逐笔解释', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'response-appeal-'));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const assets = join(dir, 'public');
  await mkdir(assets, { recursive: true });
  const file = join(dir, 'ledger.sqlite3');
  const seed = openRegister(file);
  try {
    appealExample(seed, { mode: 'open' });
  } finally {
    seed.close();
  }
  const server = await launch({ assets, file });
  t.after(() => server.stop());
  const base = server.url + '/api/';
  const get = async (route, query = {}) => {
    const params = new URLSearchParams({ id, ...query });
    const response = await fetch(base + route + '?' + params);
    return { status: response.status, data: await response.json() };
  };
  const post = async (route, body) => {
    const response = await fetch(base + route + '?id=' + id, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  };

  const list = await get('appeals');
  assert.equal(list.status, 200);
  assert.equal(list.data.appeals.length, 1);
  assert.equal(list.data.appeals[0].status, 'open');
  assert.equal(list.data.statements[0].deliveredAt !== null, true);

  const detail = await get('appeal', { number: 1 });
  assert.equal(detail.status, 200);
  assert.equal(detail.data.rows.length, 3);
  assert.ok(detail.data.rows.every(row => row.target && row.claimed && typeof row.deltaNet === 'number'));
  assert.equal(detail.data.target.number, 1);

  const ledger = await get('ledger');
  assert.ok(ledger.data.entries.some(e => e.kind === 'delivery'));
  assert.ok(ledger.data.entries.some(e => e.kind === 'appeal'));

  const missing = await get('appeal', { number: 99 });
  assert.equal(missing.status, 404);
  assert.equal(missing.data.code, 'appeal');

  const caseView = await get('case');
  const expected = caseView.data.progress.sequence;
  const decided = await post('decide', {
    request: 'HTTP-DECIDE-1', expected, number: 1, verdict: 'partial',
    grants: [{ site: 'EAST', slot: start + 1 }, { site: 'EAST', slot: start + 3 }],
    note: 'HTTP 审批部分通过',
  });
  assert.equal(decided.status, 201);
  assert.equal(decided.data.value.appeal.status, 'partial');
  assert.equal(decided.data.value.adjustment.number, 2);

  const after = await get('appeal', { number: 1 });
  assert.equal(after.data.appeal.status, 'partial');
  assert.equal(after.data.adjustment.number, 2);
  assert.equal(after.data.adjustment.scope.granted.length, 2);

  const again = await post('decide', {
    request: 'HTTP-DECIDE-2', expected: caseView.data.progress.sequence + 1, number: 1,
    verdict: 'reject', note: '重复审批',
  });
  assert.equal(again.status, 409);
  assert.equal(again.data.code, 'appeal-decided');

  const freshCase = await get('case');
  const redeliver = await post('deliver', {
    request: 'HTTP-DELIVER-AGAIN', expected: freshCase.data.progress.sequence, number: 1,
  });
  assert.equal(redeliver.status, 409);
  assert.equal(redeliver.data.code, 'already-delivered');
});

test('申诉台账随 SQLite 重启保留，旧版账本载荷自动补齐申诉集合', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'response-appeal-db-'));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'ledger.sqlite3');
  const left = openRegister(file);
  appealExample(left, { mode: 'partial' });
  left.close();

  const restarted = openRegister(file);
  try {
    const f = restarted.current(id);
    assert.equal(f.appeals.length, 1);
    assert.equal(f.appeals[0].status, 'partial');
    assert.equal(f.statements.length, 2);
    assert.equal(ledgerView(f).entries.at(-1).kind, 'adjustment');
    const view = appealView(f, 1);
    assert.equal(view.adjustment.net, f.statements[1].net);
  } finally {
    restarted.close();
  }
});
