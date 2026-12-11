import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PageStore } from '../delivery/page-store.mjs';
import { Desk } from '../bench/desk.mjs';
import { ReadingWindow } from '../bench/navigation.mjs';
import { makeHandoff } from '../handoff/documents.mjs';
import { buildSurveyVolume } from '../folio/volume.mjs';

function fakeVolume(delays = {}) {
  const built = buildSurveyVolume('spring');
  const reads = [];
  const volume = {
    directory: built.directory,
    bytes: built.bytes,
    kind: 'fake',
    read(entry, owner, { signal } = {}) {
      reads.push({ id: entry.id, owner, signal });
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          resolve(built.bytes.subarray(entry.start, entry.end + 1));
        }, delays[entry.id] ?? 10);
        signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(Object.assign(new Error('读取已取消'), { name: 'AbortError' }));
        }, { once: true });
      });
    },
  };
  return { volume, reads };
}

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

test('a preview-only read is aborted when its window is abandoned', async () => {
  const { volume } = fakeVolume({ 'N-02': 300 });
  const store = new PageStore(volume, () => {});
  const entry = volume.directory.get('N-02');
  const read = store.open(entry, '阅读窗', { use: 'window' });
  assert.equal(store.state(entry.id).state, 'reading');

  store.abortPreview();
  assert.equal(await read, null);
  assert.equal(store.state(entry.id).state, 'aborted');
  assert.equal(store.pending.size, 0);
});

test('reads wanted by comparison or manual retry survive a window change', async () => {
  const { volume } = fakeVolume({ 'N-02': 120 });
  const store = new PageStore(volume, () => {});
  const entry = volume.directory.get('N-02');
  const comparison = store.open(entry, '对照', { use: 'comparison', retry: true });
  store.abortPreview();
  assert.equal(store.state(entry.id).state, 'reading');
  assert.ok(await comparison);

  const retry = store.open(entry, '重读', { use: 'manual', pin: 'manual', retry: true });
  store.abortPreview();
  assert.ok(await retry);
});

test('a read claimed by an export survives the jump and joins the packet', async () => {
  const { volume } = fakeVolume({ 'N-02': 120, N01: 5 });
  const store = new PageStore(volume, () => {});
  const desk = new Desk(() => {});
  desk.volume = volume;
  desk.store = store;
  desk.window = new ReadingWindow(volume.directory, 3);
  desk.openWindow();

  await store.open(volume.directory.get('N-01'), '阅读窗', { use: 'window' });
  const snapshotPromise = desk.handoffWindow();
  desk.window.setAnchor(17);
  desk.openWindow();

  const snapshot = await snapshotPromise;
  const packet = makeHandoff(snapshot.directory, snapshot.entries, snapshot.ready, 'window');
  assert.deepEqual(packet.count, { requested: 3, included: 3, missing: 0 });
  assert.deepEqual(packet.sheets.map((sheet) => sheet.id), ['N-01', 'N-02', 'N-03']);
});

test('pages started by the new window are not part of the settled packet', async () => {
  const { volume } = fakeVolume({ 'S-03': 5 });
  const store = new PageStore(volume, () => {});
  const desk = new Desk(() => {});
  desk.volume = volume;
  desk.store = store;
  desk.window = new ReadingWindow(volume.directory, 3);
  desk.window.setAnchor(1);
  desk.openWindow();
  await store.open(volume.directory.get('N-01'), '阅读窗', { use: 'window' });

  const snapshotPromise = desk.handoffWindow();
  desk.window.setAnchor(17);
  desk.openWindow();
  await store.open(volume.directory.get('S-03'), '阅读窗', { use: 'window' });

  const snapshot = await snapshotPromise;
  assert.ok(snapshot.ready.every((page) => page.entry.ordinal <= 3));
  assert.equal(store.state('N-01').state, 'ready');
  assert.equal(store.state('S-03').state, 'ready');
});

test('concurrent open calls share one delivery', async () => {
  const { volume, reads } = fakeVolume({ 'N-05': 60 });
  const store = new PageStore(volume, () => {});
  const entry = volume.directory.get('N-05');
  const first = store.open(entry, '阅读窗', { use: 'window' });
  const second = store.open(entry, '对照', { use: 'comparison' });
  assert.equal(reads.length, 1);
  assert.deepEqual(await Promise.all([first, second]).then((pages) => pages.map((page) => page.entry.id)), ['N-05', 'N-05']);
});

test('an aborted read never marks the page ready', async () => {
  const { volume } = fakeVolume({ 'W-06': 400 });
  const store = new PageStore(volume, () => {});
  const entry = volume.directory.get('W-06');
  const read = store.open(entry, '阅读窗', { use: 'window' });
  await delay(20);
  store.abortPreview();
  assert.equal(await read, null);
  assert.equal(store.state(entry.id).state, 'aborted');
});

test('a read that errors during a settle stays missing without blocking the packet', async () => {
  const { volume } = fakeVolume({ 'N-03': 20 });
  const store = new PageStore(volume, () => {});
  const failing = {
    ...volume,
    read(entry, owner, options) {
      if (entry.id === 'N-03') {
        return Promise.reject(new Error('交付连接提前关闭'));
      }
      return volume.read(entry, owner, options);
    },
  };
  store.volume = failing;
  const entries = volume.directory.window(1, 3);
  const started = entries.map((entry) => store.open(entry, '阅读窗', { use: 'window' }));
  await store.settle(entries);
  await Promise.all(started);
  assert.equal(store.state('N-03').state, 'error');
  const snapshotReady = entries.map((entry) => store.ready(entry.id)).filter(Boolean);
  assert.deepEqual(snapshotReady.map((page) => page.entry.id), ['N-01', 'N-02']);
  assert.equal(store.pending.size, 0);
});
