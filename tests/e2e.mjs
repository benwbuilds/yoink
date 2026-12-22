// Usage: node tests/e2e.mjs [--url URL] [--image FILE] [--real] [--device cpu|gpu]
//
// By default the model is replaced with a stand-in and the model host is never
// contacted. Pass --real to use the real model, ideally with a photo as --image.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright-core';
import { serveFakeModel } from './fake-model.mjs';

const { values: args } = parseArgs({
  options: {
    url: { type: 'string', default: 'http://localhost:4173' },
    image: { type: 'string' },
    real: { type: 'boolean', default: false },
    device: { type: 'string', default: 'cpu' },
    channel: { type: 'string', default: 'msedge' },
  },
});
const out = `test-output/${args.device}${args.real ? '-real' : ''}`;
mkdirSync(out, { recursive: true });

const browser = await chromium.launch({ channel: args.channel });
const context = await browser.newContext({ viewport: { width: 1100, height: 900 } });
if (!args.real) await context.route('https://staticimgly.com/**', serveFakeModel);
if (args.device === 'cpu') {
  await context.addInitScript(() => Object.defineProperty(navigator, 'gpu', { value: undefined }));
}
const page = await context.newPage();
page.setDefaultTimeout(args.real ? 300_000 : 30_000);

const limit = setTimeout(() => {
  console.error('\nFAILED: time limit reached');
  process.exitCode = 1;
  void browser.close();
}, args.real ? 600_000 : 75_000);

const requests = [];
const problems = [];
context.on('request', (r) => requests.push(r));
page.on('pageerror', (e) => problems.push(String(e)));
page.on('console', (m) => {
  // The browser's tip about reading canvases often is advice, not a fault.
  if (['error', 'warning'].includes(m.type()) && !m.text().includes('willReadFrequently')) problems.push(m.text());
});

const pass = (text) => console.log(`ok  ${text}`);
const errorText = () => page.locator('#error').innerText();

/** Draws a test picture in the page: a red disc on blue. */
const draw = (width, height, type = 'image/png', leftover = false) =>
  page.evaluate(async ([w, h, t, extra]) => {
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#1030c0';
    ctx.fillRect(0, 0, w, h);
    if (extra) {
      // Something the stand-in model wrongly keeps, touching the disc.
      ctx.fillStyle = '#80c818';
      ctx.fillRect(w * 0.3, h * 0.75, w * 0.4, h * 0.25);
    }
    ctx.fillStyle = '#e02010';
    ctx.arc(w / 2, h / 2, Math.min(w, h) / 3, 0, 7);
    ctx.fill();
    return [...new Uint8Array(await (await canvas.convertToBlob({ type: t })).arrayBuffer())];
  }, [width, height, type, leftover]).then((bytes) => Buffer.from(bytes));

const choose = (name, mimeType, buffer) => page.setInputFiles('#file', { name, mimeType, buffer });

async function save(name) {
  const editing = await page.locator('#done').isVisible();
  if (editing) await page.click('#done');
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#download')]);
  await download.saveAs(`${out}/${name}`);
  if (editing) await page.click('#edit');
  const png = readFileSync(`${out}/${name}`);
  assert.equal(png.toString('latin1', 1, 4), 'PNG');
  const info = await page.evaluate(async (b64) => {
    const data = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([data], { type: 'image/png' }));
    const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
    ctx.drawImage(bitmap, 0, 0);
    const { data: px } = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
    let clear = 0;
    let solid = 0;
    for (let i = 3; i < px.length; i += 4) { if (px[i] === 0) clear++; if (px[i] > 250) solid++; }
    const at = (x, y) => [...px.slice((y * bitmap.width + x) * 4, (y * bitmap.width + x) * 4 + 4)];
    const total = px.length / 4;
    return {
      corner: at(2, 2),
      middle: at(bitmap.width >> 1, bitmap.height >> 1),
      clear: clear / total,
      solid: solid / total,
      partial: total - clear - solid,
    };
  }, png.toString('base64'));
  return { file: download.suggestedFilename(), width: png.readUInt32BE(16), height: png.readUInt32BE(20), colourType: png[25], ...info };
}

try {
  await page.goto(args.url);
  assert.equal(await page.evaluate(() => crossOriginIsolated), true);
  pass('page is cross-origin isolated');
  await page.screenshot({ path: `${out}/1-empty.png`, fullPage: true });

  // Friendly errors
  await choose('notes.png', 'image/png', Buffer.from('not really an image'));
  await page.waitForSelector('#error:visible');
  assert.match(await errorText(), /isn't supported/);
  await page.evaluate(() => {
    const files = new DataTransfer();
    files.items.add(new File([new Uint8Array(41 * 1024 * 1024)], 'huge.png', { type: 'image/png' }));
    dispatchEvent(new DragEvent('drop', { dataTransfer: files, cancelable: true }));
  });
  await page.waitForFunction(() => document.getElementById('error').textContent.includes('41 MB'));
  await choose('wide.png', 'image/png', await draw(16_500, 20));
  await page.waitForFunction(() => document.getElementById('error').textContent.includes('too large'));
  const good = await draw(300, 200);
  await choose('broken.png', 'image/png', good.subarray(0, 20));
  await page.waitForFunction(() => document.getElementById('error').textContent.includes('damaged'));
  pass('friendly errors: wrong type, 41 MB, too many pixels, damaged');

  // Paste, drop and each file type
  for (const [event, type] of [['paste', 'image/webp'], ['drop', 'image/jpeg']]) {
    await page.evaluate(([e, t, bytes]) => {
      const files = new DataTransfer();
      files.items.add(new File([new Uint8Array(bytes)], 'x', { type: t }));
      dispatchEvent(e === 'paste'
        ? new ClipboardEvent('paste', { clipboardData: files, cancelable: true })
        : new DragEvent('drop', { dataTransfer: files, cancelable: true }));
    }, [event, type, [...(await draw(300, 200, type))]]);
    await page.waitForSelector('#yoink:visible');
    assert.equal(await page.locator('#error').isVisible(), false);
    if (event === 'paste') {
      await page.reload();
    }
  }
  pass('paste (WebP) and drop (JPG)');

  // The main flow
  const [width, height] = [1637, 1091];
  const input = args.image ? readFileSync(args.image) : await draw(width, height);
  await choose('holiday.photo.png', 'image/png', input);
  await page.waitForFunction(() => document.getElementById('before').naturalWidth > 300);
  const size = await page.evaluate(() => {
    const img = document.getElementById('before');
    return [img.naturalWidth, img.naturalHeight];
  });
  await page.evaluate(() => {
    window.steps = [];
    new MutationObserver(() => window.steps.push(document.getElementById('stepText').textContent))
      .observe(document.getElementById('stepText'), { childList: true });
  });
  const started = Date.now();
  await page.click('#yoink');
  await Promise.race([
    page.waitForSelector('#download:visible'),
    page.waitForSelector('#error:visible').then(async () => { throw new Error(await errorText()); }),
  ]);
  const meta = await page.locator('#meta').innerText();
  assert.match(meta, args.device === 'gpu' ? /graphics card/ : /processor/);
  pass(`background removed in ${Date.now() - started} ms: ${meta}`);
  const steps = await page.evaluate(() => window.steps);
  assert.ok(steps.some((s) => s.startsWith('Downloading')) && steps.includes('Finding the subject'), String(steps));
  pass(`progress steps: ${[...new Set(steps)].join(' > ')}`);

  const png = await save('transparent.png');
  assert.deepEqual([png.width, png.height], size);
  assert.equal(png.colourType, 6);
  assert.ok(png.clear > 0.02 && png.solid > 0.02, JSON.stringify(png));
  assert.equal(png.file, 'holiday.photo-yoinked.png');
  if (!args.image) {
    assert.equal(png.corner[3], 0);
    assert.equal(png.middle[3], 255);
    const softness = png.partial / (2 * Math.PI * (height / 3));
    const area = png.solid * width * height / (Math.PI * (height / 3) ** 2);
    console.log(`    edge softness ${softness.toFixed(2)} px, solid area ${(area * 100).toFixed(1)}% of the true shape`);
    assert.ok(softness < 2.5 && Math.abs(area - 1) < 0.02);
  }
  pass(`PNG is ${png.width} x ${png.height} RGBA, ${Math.round(png.clear * 100)}% fully transparent`);

  // Slider
  await page.locator('#slider').fill('25');
  assert.equal(await page.evaluate(() => document.getElementById('stage').style.getPropertyValue('--split')), '25%');
  await page.screenshot({ path: `${out}/2-result.png`, fullPage: true });
  pass('before/after slider');

  // Touch-up brush
  await page.click('#edit');
  const box = await page.locator('#cutout').boundingBox();
  const dab = async (x, y) => {
    await page.mouse.move(box.x + x, box.y + y);
    await page.mouse.down();
    await page.mouse.move(box.x + x + 12, box.y + y);
    await page.mouse.up();
  };
  await page.uncheck('#smart');
  await page.check('input[value="restore"]');
  await dab(4, 4);
  await page.check('input[value="erase"]');
  await dab(box.width / 2, box.height / 2);
  await page.screenshot({ path: `${out}/4-touchup.png`, fullPage: true });
  const touched = await save('touched.png');
  assert.deepEqual([touched.width, touched.height, touched.corner[3], touched.middle[3]], [...size, 255, 0]);
  if (!args.image) assert.deepEqual(touched.corner, [16, 48, 192, 255]);
  await page.click('#undo');
  await page.click('#undo');
  const undone = await save('undone.png');
  assert.deepEqual([undone.corner[3], undone.middle[3]], [png.corner[3], png.middle[3]]);
  await page.click('#done');
  pass('touch-up brush restores, erases and undoes');

  // Backgrounds
  await page.check('input[value="color"]');
  await page.locator('#color').fill('#ffcc00');
  const coloured = await save('colour.png');
  assert.deepEqual([coloured.width, coloured.height, coloured.clear], [...size, 0]);
  if (!args.image) assert.deepEqual(coloured.corner, [255, 204, 0, 255]);
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.check('input[value="image"]')]);
  await chooser.setFiles({ name: 'bg.png', mimeType: 'image/png', buffer: await draw(400, 400) });
  await page.waitForFunction(() => document.getElementById('after').style.backgroundImage.includes('blob:'));
  const pictured = await save('picture.png');
  assert.deepEqual([pictured.width, pictured.height, pictured.clear], [...size, 0]);
  if (!args.image) assert.deepEqual(pictured.corner, [16, 48, 192, 255]);
  pass('solid colour and image backgrounds');

  // Phone layout
  await page.setViewportSize({ width: 360, height: 740 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.screenshot({ path: `${out}/3-phone.png`, fullPage: true });
  pass('no sideways scrolling at 360 px');

  // Privacy: every network request is a body-less GET to this site or the model host
  const network = requests.filter((r) => /^https?:/.test(r.url()));
  const allowed = new Set([new URL(args.url).host, 'staticimgly.com']);
  for (const r of network) {
    assert.equal(r.method(), 'GET', r.url());
    assert.equal(r.postData(), null, r.url());
    assert.ok(allowed.has(new URL(r.url()).host), r.url());
  }
  assert.ok(network.some((r) => r.url().startsWith('https://staticimgly.com/')), 'worker requests were not observed');
  pass(`${network.length} network requests, all GET with no body, hosts: ${[...new Set(network.map((r) => new URL(r.url()).host))].join(', ')}`);

  assert.deepEqual(problems, []);
  pass('no console errors or warnings');

  // Small pictures: smooth, enlarged edges, and the original size on request
  if (!args.image) {
    await page.setViewportSize({ width: 1100, height: 900 });
    await page.check('input[value="none"]');
    await page.click('#again');
    await choose('small.jpg', 'image/jpeg', await draw(400, 300, 'image/jpeg'));
    await page.click('#yoink');
    await page.waitForSelector('#download:visible');
    const large = await save('small-large.png');
    assert.deepEqual([large.width, large.height], [1600, 1200]);
    const soft = large.partial / (2 * Math.PI * 400);
    const area = (large.solid * 1600 * 1200) / (Math.PI * 400 ** 2);
    assert.ok(soft > 0.8 && soft < 4 && Math.abs(area - 1) < 0.02, `softness ${soft}, area ${area}`);
    await page.selectOption('#outSize', 'original');
    const small = await save('small-original.png');
    assert.deepEqual([small.width, small.height, small.corner[3], small.middle[3]], [400, 300, 0, 255]);
    pass(`small picture enlarged with a smooth ${soft.toFixed(1)} px edge, or saved at its original size`);
  }

  // Smart touch-up: a rough highlight removes all of a leftover, and only that
  if (!args.image) {
    await page.setViewportSize({ width: 1100, height: 900 });
    await page.check('input[value="none"]');
    await page.click('#again');
    await choose('leftover.png', 'image/png', await draw(1200, 900, 'image/png', true));
    await page.click('#yoink');
    await page.waitForSelector('#download:visible');
    const dirty = await save('leftover.png');
    await page.click('#edit');
    await page.check('#smart');
    await page.check('input[value="erase"]');
    await page.locator('#cutout').scrollIntoViewIfNeeded();
    const area = await page.locator('#cutout').boundingBox();
    // This also strays onto the disc.
    await page.mouse.move(area.x + area.width * 0.4, area.y + area.height * 0.8);
    await page.mouse.down();
    await page.mouse.move(area.x + area.width * 0.6, area.y + area.height * 0.9, { steps: 6 });
    await page.mouse.up();
    const swiped = Date.now();
    await page.waitForSelector('#stage.thinking');
    await page.waitForTimeout(150);
    await page.screenshot({ path: `${out}/5-thinking.png` });
    await page.waitForSelector('#stage:not(.thinking)');
    console.log(`    first highlight took ${Date.now() - swiped} ms, including loading the model`);
    await page.screenshot({ path: `${out}/6-smart.png` });
    const clean = await save('smart.png');
    const disc = Math.PI * 300 ** 2 / (1200 * 900);
    assert.ok(dirty.solid > disc + 0.05, `the leftover was missing: ${dirty.solid}`);
    assert.ok(Math.abs(clean.solid - disc) < 0.006, `${clean.solid} is solid, but the disc is ${disc}`);
    // Bringing it back needs only a rough highlight too
    await page.check('input[value="restore"]');
    await page.mouse.move(area.x + area.width * 0.36, area.y + area.height * 0.93);
    await page.mouse.down();
    await page.mouse.move(area.x + area.width * 0.64, area.y + area.height * 0.93, { steps: 6 });
    await page.mouse.up();
    const second = Date.now();
    await page.waitForSelector('#stage:not(.thinking)');
    console.log(`    second highlight took ${Date.now() - second} ms`);
    const back = await save('smart-restored.png');
    assert.ok(Math.abs(back.solid - dirty.solid) < 0.01, `${back.solid} is solid, but it was ${dirty.solid}`);
    // Only brushing the disc must not change it
    await page.check('input[value="erase"]');
    await page.mouse.move(area.x + area.width * 0.42, area.y + area.height * 0.3);
    await page.mouse.down();
    await page.mouse.move(area.x + area.width * 0.46, area.y + area.height * 0.27, { steps: 3 });
    await page.mouse.up();
    await page.waitForSelector('#stage:not(.thinking)');
    assert.match(await page.locator('#hint').innerText(), /Nothing changed/);
    const same = await save('smart-brushed.png');
    assert.ok(Math.abs(same.solid - back.solid) < 0.0005);
    await page.click('#undo');
    await page.click('#undo');
    const again = await save('smart-undone.png');
    assert.ok(Math.abs(again.solid - dirty.solid) < 0.001);
    assert.deepEqual(problems, []);
    pass(`smart touch-up: solid area ${(dirty.solid * 100).toFixed(1)}% to ${(clean.solid * 100).toFixed(1)}%, true disc ${(disc * 100).toFixed(1)}%`);
  }

  // Failed download, then a retry that works
  if (!args.real) {
    const fresh = await context.newPage();
    let offline = true;
    await fresh.route('https://staticimgly.com/**', (r) =>
      offline ? r.fulfill({ contentType: 'text/html', body: 'blocked', headers: { 'access-control-allow-origin': '*' } }) : serveFakeModel(r));
    await fresh.goto(args.url);
    await fresh.setInputFiles('#file', { name: 'a.png', mimeType: 'image/png', buffer: good });
    await fresh.click('#yoink');
    await fresh.waitForSelector('#error:visible');
    assert.match(await fresh.locator('#error').innerText(), /couldn't be downloaded/);
    offline = false;
    await fresh.click('#yoink');
    await fresh.waitForSelector('#download:visible');
    pass('failed model download is explained, and retrying works');
  }
  console.log(`\nPASSED (${args.real ? 'real model' : 'STAND-IN model'}, ${args.device})`);
} catch (error) {
  await page.screenshot({ path: `${out}/failure.png`, fullPage: true }).catch(() => {});
  console.error('\nFAILED', error, '\nConsole:', problems.slice(0, 8).map((p) => p.slice(0, 400)));
  process.exitCode = 1;
} finally {
  clearTimeout(limit);
  await browser.close();
}
