import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assemble } from '../tooling/assemble.js';

test('拆包与整包都生成可加载入口，指纹目录与输出吻合', async t => {
  const root = await mkdtemp(join(tmpdir(), 'drill-assemble-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'production');
  const split = await assemble('split', path);
  assert.equal(split.chunks.length, 8);
  assert.equal(split.chunks.filter(chunk => chunk.entry).length, 1);
  const entry = split.chunks.find(chunk => chunk.entry);
  assert.equal(entry.loads.length, 6);
  const referenced = new Set(split.chunks.flatMap(chunk => chunk.loads.map(route => route.split('/').at(-1))));
  for (const chunk of split.chunks) {
    const bytes = await readFile(join(path, chunk.route));
    assert.equal(bytes.length, chunk.liveBytes);
    assert.ok(chunk.compressedBytes < chunk.liveBytes);
    if (!chunk.entry) assert.ok(referenced.has(chunk.route.split('/').at(-1)),
      chunk.id + ' 未被任何入口动态引用');
  }
  const coldDetail = split.chunks.find(chunk => chunk.id === 'bill-detail');
  assert.ok(entry.loads.includes(coldDetail.route.split('/').at(-1)));
  assert.ok(entry.liveBytes + coldDetail.liveBytes <= 14 * 1024, '旧账冷开脚本体超过 14 KiB');
  const doc = await readFile(join(path, 'index.html'), 'utf8');
  assert.ok(doc.includes(entry.route));
  assert.deepEqual(JSON.parse(await readFile(join(path, 'footprint.json'), 'utf8')), split);
  const inline = await assemble('inline', path);
  assert.equal(inline.chunks.length, 1);
  assert.equal(inline.chunks[0].loads.length, 0);
  assert.ok(inline.chunks[0].liveBytes > entry.liveBytes);
  assert.notEqual(entry.route, inline.chunks[0].route);
  await assert.rejects(readFile(join(path, entry.route)), { code: 'ENOENT' });
  await assert.rejects(assemble('incorrect', path), /构建仅支持/);
});
