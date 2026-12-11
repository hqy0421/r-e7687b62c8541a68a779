
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createFolioServer, listenLocal } from '../origin/http.mjs';
import { browserExecutable } from './browser-env.mjs';

const built = (relative) => fileURLToPath(new URL('../dist/' + relative, import.meta.url));
let browser;
let server;
let site;

before(async () => {
  server = await createFolioServer({ siteRoot: built('site/'), dataRoot: built('data/') });
  site = await listenLocal(server);
  browser = await chromium.launch({ executablePath: browserExecutable(), headless: true });
  console.log('Chromium ' + browser.version());
});

after(async () => {
  await browser?.close();
  server?.closeAllConnections();
  if (server) await new Promise((resolve) => server.close(resolve));
});

async function workbench(scenario, hash = '') {
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    await page.goto(site + '/' + hash);
    await page.locator('.sheet[data-state="ready"]').first().waitFor();
    await scenario(page);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}

test('real Chromium requests the indexed range, draws a sheet and reopens its downloaded handoff', async () => {
  await workbench(async (page) => {
    await page.locator('.sheet[data-sheet="N-02"][data-state="ready"] figure canvas').waitFor();
    const body = await page.locator('.sheet[data-sheet="N-02"] .sheet-details').textContent();
    assert.match(body, /潮尺横断两岸同时复测/);

    const trace = await page.locator('#trace-rows tr[data-source="卷 HTTP"]').allTextContents();
    assert.equal(trace.length, 3);
    assert.ok(trace.every((row) => row.includes('206')));
    assert.match(await page.locator('#available').textContent(), /N01–N03/);

    const download = page.waitForEvent('download');
    await page.locator('#handoff-window').click();
    const file = await download;
    const path = await file.path();
    const packet = JSON.parse(await readFile(path, 'utf8'));
    assert.equal(packet.count.included, 3);
    await page.locator('#check-file').setInputFiles({ name: file.suggestedFilename(), mimeType: 'application/json', buffer: await readFile(path) });
    await page.locator('#handoff-check [data-check="checked"]').first().waitFor();
    assert.equal(await page.locator('#handoff-check [data-check="checked"]').count(), 3);
  });
});

test('real Chromium opens a native local volume and renders a changed edition’s alias choices', async () => {
  await workbench(async (page) => {
    const file = page.waitForEvent('download');
    await page.locator('#download-volume').click();
    const artifact = await file;
    await page.locator('#volume-file').setInputFiles({
      name: artifact.suggestedFilename(), mimeType: 'application/octet-stream', buffer: await readFile(await artifact.path()),
    });
    await page.locator('#trace-rows tr[data-source="本地文件"]').waitFor();
    assert.match(await page.locator('#edition-summary').textContent(), /range-folio-spring.rfv/);

    await page.locator('#edition').selectOption('autumn');
    await page.getByText(/北湾测绘卷 · 秋测复核版/).first().waitFor();
    await page.locator('#label-input').fill('N02');
    await page.locator('#label-form button').click();
    await page.locator('#label-matches button').first().waitFor();
    assert.equal(await page.locator('#label-matches button').count(), 2);
  });
});

test('real Chromium observes a short response and the user recovers through the existing retry', async () => {
  await workbench(async (page) => {
    await page.locator('#line').selectOption('short');
    const failure = page.locator('.sheet[data-sheet="N-02"][data-state="error"]');
    await failure.waitFor();
    assert.match(await failure.textContent(), /交付连接提前关闭/);
    await failure.getByRole('button', { name: '重读该页' }).click();
    await page.locator('.sheet[data-sheet="N-02"][data-state="ready"]').waitFor();
    assert.match(await page.locator('#available').textContent(), /N01–N03/);
  });
});

test('slow line: a quick jump aborts the abandoned window’s preview-only reads', async () => {
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    await page.goto(site + '/');
    await page.locator('#line').selectOption('slow');
    await page.locator('#window-length').selectOption('8');
    await page.locator('.sheet[data-state="ready"]').first().waitFor();
    await page.locator('#ordinal').fill('17');
    await page.locator('#jump').click();
    await page.locator('.sheet[data-sheet="S-01"][data-state="ready"]').waitFor();

    const aborted = await page.locator('#trace-rows tr[data-state="aborted"]').count();
    assert.ok(aborted >= 1, 'abandoned preview reads are aborted');
    const abandonedReading = await page.locator('#trace-rows tr[data-state="reading"]')
      .evaluateAll((rows) => rows.filter((row) => row.title === '' && row.dataset.source === '卷 HTTP'
        && row.firstElementChild.textContent.startsWith('N-')).length);
    assert.equal(abandonedReading, 0, 'no abandoned window read keeps running');
    assert.equal(await page.locator('.sheet[data-sheet="S-01"][data-state="ready"]').count(), 1);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test('slow line: an export pressed before a jump delivers that window only', async () => {
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    await page.goto(site + '/');
    await page.locator('#line').selectOption('slow');
    await page.locator('#window-length').selectOption('8');
    await page.locator('.sheet[data-state="ready"]').first().waitFor();

    const download = page.waitForEvent('download');
    await page.locator('#handoff-window').click();
    await page.locator('#ordinal').fill('17');
    await page.locator('#jump').click();
    await page.locator('.sheet[data-sheet="S-01"][data-state="ready"]').waitFor();

    const file = await download;
    const packet = JSON.parse(await readFile(await file.path(), 'utf8'));
    assert.equal(packet.count.requested, 8);
    assert.equal(packet.count.included + packet.count.missing, 8);
    assert.ok(packet.sheets.every((sheet) => sheet.id.startsWith('N-') && sheet.position <= 8));
    assert.ok(packet.missing.every((sheet) => sheet.id.startsWith('N-') && sheet.position <= 8));
    assert.deepEqual(packet.sheets.map((sheet) => sheet.position), [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});
