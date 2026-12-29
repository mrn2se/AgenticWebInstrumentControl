// Single and Live, back and forth, against a running AWIC server: each mode
// keeps its own data on screen, and Start and Stop do what they say in both.
const { chromium } = require('playwright');

const URL = process.env.URL || 'http://127.0.0.1:8080/';
let failures = 0;
const check = (ok, what) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`); if (!ok) failures++; };

(async () => {
  const browser = await chromium.launch();
  const open = async () => {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    await page.goto(URL, { waitUntil: 'networkidle' });
    await page.locator('nav button', { hasText: 'Graph' }).click();
    const g = page.locator('awic-module-graph');
    await page.waitForFunction(() => document.querySelector('awic-module-graph #device')?.options.length > 0);
    const digital = await g.locator('#device option[data-capability="digital"]').first().getAttribute('value');
    await g.locator('#device').selectOption(digital);
    await page.waitForTimeout(300);
    return { page, g };
  };
  const { page, g } = await open();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  const status = async () => (await g.locator('#acq-status').textContent()).trim();
  const waitStatus = async (re, ms = 15000) => {
    for (const end = Date.now() + ms; Date.now() < end; await page.waitForTimeout(100)) if (re.test(await status())) break;
    return status();
  };
  const tab = (name) => page.locator('nav button', { hasText: name }).click();
  const view = async () => [Number(await g.locator('#view-start').inputValue()), Number(await g.locator('#view-end').inputValue())];
  // Lanes as drawn: pixels of the traces' canvas that differ from its corner.
  const drawn = () => page.evaluate(() => {
    const canvas = document.querySelector('awic-module-graph canvas[data-role="webgl2-gl"]');
    const gl = canvas.getContext('webgl2');
    const px = new Uint8Array(canvas.width * canvas.height * 4);
    gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, px);
    let n = 0;
    for (let i = 4; i < px.length; i += 4) if (px[i] !== px[0] || px[i + 1] !== px[1] || px[i + 2] !== px[2]) n++;
    return n;
  });
  const same = (a, b) => Math.abs(a[0] - b[0]) < 1e-6 && Math.abs(a[1] - b[1]) < 1e-6;

  // A Single capture lasts the time it says.
  check((await g.locator('#capture-ms').inputValue()) === '200', 'an analyzer captures 200 ms by default');
  await g.locator('#start').click();
  let line = await waitStatus(/complete|error/);
  check(line === 'Capture complete, 200 ms', `the status says how long the capture is ("${line}")`);
  await page.waitForTimeout(500);
  const single = await view();
  check(Math.abs(single[1] - single[0] - 0.2) < 0.02, `the whole capture is on screen (${single})`);
  check((await drawn()) > 1000, 'the capture is drawn');

  // Live, stopped, left and come back to.
  await g.locator('#mode-live').click();
  await g.locator('#start').click();
  // Past the first window, so that data from the recording has moved the view.
  for (let i = 0; i < 150 && (await view())[0] < 0.5; i++) await page.waitForTimeout(100);
  await g.locator('#stop').click();
  await waitStatus(/^stopped$/);
  await page.waitForTimeout(1000);
  const live = await view();
  check((await drawn()) > 1000, 'a stopped recording stays on screen');
  await g.locator('#mode-single').click();
  await page.waitForTimeout(500);
  check((await drawn()) > 1000, 'Single shows its capture again');
  await g.locator('#mode-live').click();
  await page.waitForTimeout(1000);
  check((await drawn()) > 1000 && same(await view(), live), `Live shows the stopped recording again, at the same place (${live} -> ${await view()}, ${await drawn()} pixels)`);
  await tab('USB');
  await page.waitForTimeout(300);
  await tab('Graph');
  await page.waitForTimeout(1000);
  check((await drawn()) > 1000 && same(await view(), live), `and after a visit to another tab (${live} -> ${await view()}, ${await drawn()} pixels)`);

  // Stop from Single leaves the capture alone.
  await g.locator('#start').click();
  await page.waitForTimeout(1500);
  await g.locator('#mode-single').click();
  await page.waitForTimeout(300);
  const before = await view();
  await g.locator('#stop').click();
  await page.waitForTimeout(1000);
  check((await drawn()) > 1000 && same(await view(), before), `Stop in Single leaves the capture on screen (${before} -> ${await view()})`);

  // Start in Single takes over from this tab's own recording.
  await g.locator('#mode-live').click();
  await g.locator('#start').click();
  await page.waitForTimeout(1500);
  await g.locator('#mode-single').click();
  await page.waitForTimeout(300);
  line = await status();
  check(/Start ends it/.test(line), `Single says what Start will do ("${line}")`);
  await g.locator('#start').click();
  line = await waitStatus(/complete|error/);
  check(/^Capture complete/.test(line), `Start in Single ends the recording and captures ("${line}")`);
  await g.locator('#mode-live').click();
  await page.waitForTimeout(1000);
  check((await status()) === 'stopped' && (await drawn()) > 1000, `the recording is still there, stopped ("${await status()}")`);

  // Another tab's recording is not this tab's to end that way.
  await g.locator('#start').click();
  await page.waitForTimeout(1000);
  const other = await open();
  await other.page.waitForTimeout(500);
  const otherLine = (await other.g.locator('#acq-status').textContent()).trim();
  check(/^in use/.test(otherLine) && (await other.g.locator('#start').isDisabled()), `another tab's recording is protected ("${otherLine}")`);

  // Single on another device leaves a running recording alone.
  const others = await g.locator('#device option').evaluateAll((os, id) => os.map((o) => o.value).filter((v) => v !== id), await g.locator('#device').inputValue());
  if (others.length > 0) {
    await g.locator('#mode-single').click();
    await g.locator('#device').selectOption(others[0]);
    await page.waitForTimeout(300);
    line = await status();
    check(!/recording|in use/.test(line), `a recording on another device does not hold this one ("${line}")`);
    await g.locator('#start').click();
    await page.waitForTimeout(500);
    line = await waitStatus(/complete|error/);
    await g.locator('#mode-live').click();
    await page.waitForTimeout(300);
    check(/^Capture complete/.test(line) && /^recording/.test(await status()), `and goes on during a capture there ("${line}", "${await status()}")`);
  } else {
    console.log('SKIP  a recording on another device: only one device here');
  }
  await g.locator('#stop').click();
  await page.waitForTimeout(500);

  check(errors.length === 0, `no page errors (${JSON.stringify(errors.slice(0, 3))})`);
  await browser.close();
  console.log(failures === 0 ? '\nall checks passed' : `\n${failures} check(s) failed`);
  process.exit(failures === 0 ? 0 : 1);
})();
