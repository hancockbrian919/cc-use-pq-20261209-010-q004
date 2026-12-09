import { createHash } from 'node:crypto';
import { integer, object, requireFact, word } from './contract.js';
import { plantOf, timeLabel } from './notices.js';
import { selectStatement } from './settlement.js';
import { slotRow } from './delivery.js';

// 送达后的申诉期：自送达时刻起 7 个自然日。期限以账本时钟为准，
// 截止时刻写入送达账，之后只受理补件存档，不再产生改账处置。
export const APPEAL_WINDOW_DAYS = 7;
export const APPEAL_WINDOW_MS = APPEAL_WINDOW_DAYS * 24 * 60 * 60 * 1000;

export function appealDeadline(deliveredAt) {
  return new Date(Date.parse(deliveredAt) + APPEAL_WINDOW_MS).toISOString();
}

function versionOf(file, payload) {
  integer(payload.expected, 0, 999999, '当前操作版本');
  requireFact(payload.expected === file.sequence, 'stale', '另一位经办已更新演练，请刷新', 409);
}

function optionalNote(payload, label, limit = 200) {
  const value = payload.note;
  if (value === undefined || value === null || value === '') return '';
  return word(value, label, limit);
}

function cellKey(cell) {
  return cell.site + ':' + cell.slot + ':' + cell.revision;
}

function cleanCell(cell) {
  return { site: cell.site, slot: cell.slot, revision: cell.revision, source: cell.source };
}

export function selectAppeal(file, number) {
  integer(number, 1, 9999, '申诉编号');
  const appeal = (file.appeals ?? []).find(item => item.number === number);
  requireFact(appeal, 'appeal', '申诉不存在', 404);
  return appeal;
}

// 送达一张已确认的结算账，开启申诉期。
export function deliverStatement(file, _notice, payload, at) {
  object(payload, '送达请求');
  versionOf(file, payload);
  const number = integer(payload.number, 1, 9999, '送达账编号');
  const statement = selectStatement(file, number);
  requireFact(!statement.deliveredAt, 'already-delivered', '该结算账已经送达', 409);
  statement.deliveredAt = at;
  statement.deadline = appealDeadline(at);
  statement.deliverySeq = file.sequence + 1;
  statement.deliverNote = optionalNote(payload, '送达说明', 160);
  return statement;
}

// 提交送达后申诉：必须指明哪张已送达账，以及涉及的站点来件与时段。
export function fileAppeal(file, notice, payload, at) {
  object(payload, '申诉请求');
  versionOf(file, payload);
  const statementNumber = integer(payload.statement, 1, 9999, '申诉账编号');
  const target = selectStatement(file, statementNumber);
  requireFact(target.deliveredAt, 'not-delivered', '该账尚未送达，送达后才能发起申诉', 409);
  requireFact(Date.parse(at) <= Date.parse(target.deadline), 'appeal-closed',
    '申诉期已过，补件仅保存供追查，不能作为改账依据', 409);
  const reason = word(payload.reason, '申诉说明', 200);

  requireFact(Array.isArray(payload.claims) && payload.claims.length > 0 && payload.claims.length <= 6,
    'claims', '请至少指明一条涉及的站点来件与时段');
  const dispatch = file.dispatch;
  const windowStart = dispatch.start;
  const windowEnd = dispatch.end;
  const assigned = new Map(dispatch.plan.stations.map(row => [row.site, row]));

  const claims = [];
  const cells = [];
  const seen = new Set();
  for (const rawClaim of payload.claims) {
    object(rawClaim, '申诉来件');
    const site = rawClaim.site;
    plantOf(site);
    requireFact(assigned.has(site), 'unassigned', '该站点没有正式调度承诺', 409);
    const revision = integer(rawClaim.revision, 1, 9999, '计量版本');
    const receipt = (file.meters[site] ?? []).find(row => row.revision === revision);
    requireFact(receipt, 'receipt-missing', '申诉引用的第 ' + revision + ' 版计量尚未收录', 409);
    requireFact(Array.isArray(rawClaim.slots) && rawClaim.slots.length > 0 && rawClaim.slots.length <= 96,
      'slots', '每条来件至少选择一个涉及时段');
    const slots = Array.from(new Set(rawClaim.slots.map(slot => integer(slot, 0, 95, '时段'))))
      .sort((a, b) => a - b);
    for (const slot of slots) {
      requireFact(slot >= windowStart && slot < windowEnd, 'slot-window',
        '时段 ' + timeLabel(slot) + ' 不在该调度窗口内', 422);
      const cell = { site, slot, revision, source: receipt.source };
      const key = cellKey(cell);
      requireFact(!seen.has(key), 'claim-cell', '申诉内时段与来件重复');
      seen.add(key);
      cells.push(cell);
    }
    claims.push({ site, revision, source: receipt.source, slots });
  }

  // 同一变更（同账、同站点、同时段、同来件版本）已有在办申诉或已经正式
  // 处置的，不再受理第二份；获准/驳回范围都随该次处置定格，新版来件才算新变更。
  const claimedKeys = new Set();
  for (const prior of file.appeals ?? []) {
    if (prior.statement !== target.number) continue;
    for (const cell of prior.cells) claimedKeys.add(cellKey(cell));
  }
  for (const cell of cells) {
    requireFact(!claimedKeys.has(cellKey(cell)), 'change-disposed',
      '该来件在此时段的变更已有申诉在办或已正式处置，不能就同一变更再出差额');
  }

  const number = (file.appeals ?? []).length + 1;
  const appeal = {
    number,
    id: 'AP-' + String(number).padStart(3, '0'),
    statement: target.number,
    reason,
    claims,
    cells,
    status: 'open',
    filedAt: at,
    deadline: target.deadline,
    seq: file.sequence + 1,
    decision: null,
    adjustment: null,
  };
  file.appeals.push(appeal);
  return appeal;
}

function grantedFromPayload(payload, appeal) {
  const verdict = payload.verdict;
  requireFact(['approve', 'reject', 'partial'].includes(verdict), 'verdict', '审批结论无效');
  if (verdict === 'approve') return { verdict, granted: appeal.cells.map(cleanCell) };
  if (verdict === 'reject') return { verdict, granted: [] };
  requireFact(Array.isArray(payload.grants), 'grants', '部分通过须勾选获准时段');
  const wanted = new Set();
  for (const raw of payload.grants) {
    object(raw, '获准范围');
    const site = raw.site;
    const slot = integer(raw.slot, 0, 95, '时段');
    const match = appeal.cells.find(cell => cell.site === site && cell.slot === slot);
    requireFact(match, 'grant-scope', '获准范围超出申诉列明的时段');
    wanted.add(match);
  }
  const granted = appeal.cells.filter(cell => wanted.has(cell));
  requireFact(granted.length > 0, 'grant-empty', '部分通过至少要获准一个时段；全部驳回请选择驳回');
  requireFact(granted.length < appeal.cells.length, 'grant-all',
    '全部时段获准请选择全部通过');
  return { verdict, granted: granted.map(cleanCell) };
}

function buildAdjustment(file, appeal, granted, at, note, seq) {
  const target = selectStatement(file, appeal.statement);
  const dispatch = file.dispatch;
  const grantedMap = new Map(granted.map(cell => [cell.site + ':' + cell.slot, cell]));
  const lines = target.lines.map(original => {
    const grant = grantedMap.get(original.site + ':' + original.slot);
    if (!grant) {
      return {
        ...original,
        disposition: { granted: false, appeal: appeal.number, source: original.source, revision: original.revision },
      };
    }
    const receipt = (file.meters[grant.site] ?? []).find(row => row.revision === grant.revision);
    requireFact(receipt, 'receipt-missing', '获准来件已不在账本中', 409);
    const index = original.slot - dispatch.start;
    const measured = slotRow(dispatch, grant.site, index, receipt);
    return {
      ...original,
      ...measured,
      source: receipt.source,
      revision: receipt.revision,
      disposition: { granted: true, appeal: appeal.number, source: receipt.source, revision: receipt.revision },
    };
  });
  const reward = lines.reduce((sum, line) => sum + (line.rewardQuarters ?? 0), 0);
  const penalty = lines.reduce((sum, line) => sum + (line.penaltyQuarters ?? 0), 0);
  const denied = appeal.cells
    .filter(cell => !grantedMap.has(cell.site + ':' + cell.slot))
    .map(cleanCell);
  const stamp = createHash('sha256').update(JSON.stringify({
    appeal: appeal.number, target: target.number,
    granted: granted.map(cell => cellKey(cell)).sort(), lines,
  })).digest('hex');
  const adjustment = {
    number: file.statements.length + 1,
    previous: file.statements.at(-1)?.number ?? null,
    kind: 'adjustment',
    appeal: appeal.number,
    target: target.number,
    basis: dispatch.version,
    note,
    at,
    seq,
    deliveredAt: null,
    deadline: null,
    missing: [],
    lines,
    reward,
    penalty,
    net: reward - penalty,
    stamp,
    scope: {
      granted: granted.map(cleanCell),
      denied,
    },
  };
  file.statements.push(adjustment);
  return adjustment;
}

// 审批申诉：全部通过、驳回或部分通过。只有获准的来件时段进入差额调整单，
// 其余行原样沿用被申诉送达账的已确认依据。
export function decideAppeal(file, _notice, payload, at) {
  object(payload, '审批请求');
  versionOf(file, payload);
  const number = integer(payload.number, 1, 9999, '申诉编号');
  const appeal = selectAppeal(file, number);
  requireFact(appeal.status === 'open', 'appeal-decided', '该申诉已经正式处置，不能重复审批', 409);
  const note = word(payload.note, '审批意见', 200);
  const { verdict, granted } = grantedFromPayload(payload, appeal);
  const seq = file.sequence + 1;
  const denied = appeal.cells
    .filter(cell => !granted.some(g => g.site === cell.site && g.slot === cell.slot))
    .map(cleanCell);
  appeal.status = verdict === 'approve' ? 'approved' : verdict === 'reject' ? 'rejected' : 'partial';
  appeal.decision = { verdict, at, seq, note, granted, denied };
  let adjustment = null;
  if (granted.length) {
    adjustment = buildAdjustment(file, appeal, granted, at, note, seq);
    appeal.adjustment = adjustment.number;
  }
  return { appeal, adjustment };
}

function appealSummary(appeal, now) {
  return {
    number: appeal.number,
    id: appeal.id,
    statement: appeal.statement,
    status: appeal.status,
    reason: appeal.reason,
    filedAt: appeal.filedAt,
    deadline: appeal.deadline,
    adjustment: appeal.adjustment ?? null,
    cellCount: appeal.cells.length,
    open: appeal.status === 'open' && Date.parse(now) <= Date.parse(appeal.deadline),
  };
}

export function appealsView(file, now = new Date().toISOString()) {
  return {
    windowDays: APPEAL_WINDOW_DAYS,
    now,
    statements: file.statements.map(statement => ({
      number: statement.number,
      kind: statement.kind ?? 'original',
      net: statement.net,
      at: statement.at,
      note: statement.note,
      deliveredAt: statement.deliveredAt ?? null,
      deadline: statement.deadline ?? null,
      appeal: statement.appeal ?? null,
      target: statement.target ?? null,
    })),
    appeals: (file.appeals ?? []).map(appeal => appealSummary(appeal, now)),
  };
}

function cellExplanation(file, appeal, cell) {
  const target = selectStatement(file, appeal.statement);
  const dispatch = file.dispatch;
  const targetLine = target.lines.find(line => line.site === cell.site && line.slot === cell.slot) ?? null;
  const receipt = (file.meters[cell.site] ?? []).find(row => row.revision === cell.revision) ?? null;
  const index = cell.slot - dispatch.start;
  const claimed = receipt ? slotRow(dispatch, cell.site, index, receipt) : null;
  const money = line => line ? {
    source: line.source ?? null,
    revision: line.revision ?? null,
    actual: line.actual ?? null,
    eligible: line.eligible ?? null,
    missed: line.missed ?? null,
    rewardQuarters: line.rewardQuarters ?? null,
    penaltyQuarters: line.penaltyQuarters ?? null,
    net: (line.rewardQuarters ?? 0) - (line.penaltyQuarters ?? 0),
  } : null;
  const before = money(targetLine);
  const after = claimed ? money({ ...claimed, source: receipt.source, revision: receipt.revision }) : null;
  return {
    ...cleanCell(cell),
    time: timeLabel(cell.slot),
    target: before,
    claimed: after,
    deltaNet: before && after ? after.net - before.net : null,
  };
}

export function appealView(file, number, now = new Date().toISOString()) {
  const appeal = selectAppeal(file, number);
  const target = selectStatement(file, appeal.statement);
  const rows = appeal.cells.map(cell => cellExplanation(file, appeal, cell));
  const adjustment = appeal.adjustment ? selectStatement(file, appeal.adjustment) : null;
  return {
    appeal,
    windowStart: file.dispatch.start,
    windowEnd: file.dispatch.end,
    windowDays: APPEAL_WINDOW_DAYS,
    now,
    expired: appeal.status === 'open' && Date.parse(now) > Date.parse(appeal.deadline),
    target: {
      number: target.number,
      kind: target.kind ?? 'original',
      net: target.net,
      at: target.at,
      note: target.note,
      deliveredAt: target.deliveredAt ?? null,
      deadline: target.deadline ?? null,
    },
    rows,
    adjustment,
  };
}

// 公开办理入口的逐笔台账：原账、送达、申诉、审批处置与差额单按账本序号排列。
export function ledgerView(file) {
  const entries = [];
  for (const statement of file.statements) {
    const isAdjustment = statement.kind === 'adjustment';
    entries.push({
      seq: statement.seq ?? 0, rank: 0,
      kind: isAdjustment ? 'adjustment' : 'statement',
      ref: 'statement:' + statement.number,
      number: statement.number,
      at: statement.at,
      title: isAdjustment
        ? '差额调整单第 ' + statement.number + ' 版（申诉 AP-' + String(statement.appeal).padStart(3, '0') + ' 获准生成）'
        : '结算原账第 ' + statement.number + ' 版确认',
      detail: '净额 ' + statement.net + ' 个四分之一分单位 · ' + statement.note,
      status: statement.deliveredAt ? '已送达' : '已确认',
    });
    if (statement.deliveredAt) {
      entries.push({
        seq: statement.deliverySeq ?? (statement.seq ?? 0), rank: 1,
        kind: 'delivery', ref: 'statement:' + statement.number, number: statement.number,
        at: statement.deliveredAt,
        title: '结算第 ' + statement.number + ' 版送达',
        detail: '申诉期至 ' + statement.deadline + (statement.deliverNote ? ' · ' + statement.deliverNote : ''),
        status: '已送达',
      });
    }
  }
  for (const appeal of file.appeals ?? []) {
    entries.push({
      seq: appeal.seq ?? 0, rank: 0,
      kind: 'appeal', ref: 'appeal:' + appeal.number, number: appeal.number,
      at: appeal.filedAt,
      title: appeal.id + ' 申诉针对结算第 ' + appeal.statement + ' 版（' + appeal.cells.length + ' 个时段）',
      detail: appeal.reason,
      status: { open: '待审批', approved: '全部通过', partial: '部分通过', rejected: '已驳回' }[appeal.status] ?? appeal.status,
    });
    if (appeal.decision) {
      const verdictText = { approve: '全部通过', reject: '驳回', partial: '部分通过' }[appeal.decision.verdict];
      entries.push({
        seq: appeal.decision.seq ?? appeal.seq ?? 0, rank: 0,
        kind: 'decision', ref: 'appeal:' + appeal.number, number: appeal.number,
        at: appeal.decision.at,
        title: appeal.id + ' 审批处置：' + verdictText +
          (appeal.adjustment ? ' · 生成差额单第 ' + appeal.adjustment + ' 版' : ''),
        detail: appeal.decision.note + '（获准 ' + appeal.decision.granted.length + ' 项 / 驳回 ' + appeal.decision.denied.length + ' 项）',
        status: verdictText,
      });
    }
  }
  return {
    entries: entries.sort((a, b) => a.seq - b.seq || a.rank - b.rank || a.ref.localeCompare(b.ref)),
  };
}
