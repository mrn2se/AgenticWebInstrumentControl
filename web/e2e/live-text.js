// Live decoded text in the Terminal tab: opening errors, waiting for a
// recording, automatic speed, going on after Stop/Start, a wrong speed in
// colour, and none of that with diagnostics off.
//
// Needs a digital device with a UART on one line, by default the fake
// backend's (D5, "AWIC").
// Env: URL, DEVICE (its id), RX (channel), TEXT (what it says), WRONG (a speed it does not have).
const { chromium } = require('playwright');

const env = process.env;
const URL = env.URL || 'http://127.0.0.1:8080/';
const RX = env.RX || '5';
const TEXT = env.TEXT || 'AWIC';
const WRONG = env.WRONG || '1200';
let failures = 0;
const check = (ok, what) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`); if (!ok) failures++; };

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(URL, { waitUntil: 'networkidle' });
  const tab = (name) => page.locator('nav button', { hasText: name }).click();
  const g = page.locator('awic-module-graph');
  const t = page.locator('awic-module-terminal');
  const shot = async (name) => { if (env.SHOTS) await page.screenshot({ path: `${env.SHOTS}/${name}.png` }); };

  /** The visible pane's text, and what of it is red (xterm colour 1) or yellow (3). */
  const pane = () => page.evaluate(() => {
    const p = [...document.querySelectorAll('awic-module-terminal #panes > div')].find((e) => !e.hidden);
    const colour = (n) => [...(p?.querySelectorAll(`.xterm-rows .xterm-fg-${n}`) ?? [])].map((e) => e.textContent).join('');
    return { text: [...(p?.querySelectorAll('.xterm-rows > div') ?? [])].map((e) => e.textContent).join('\n'), red: colour(1), yellow: colour(3) };
  });
  const until = async (test, ms = 15000) => {
    let p = await pane();
    for (const end = Date.now() + ms; Date.now() < end && !test(p); p = await pane()) await page.waitForTimeout(100);
    return p;
  };
  const tail = (p) => JSON.stringify(p.text.replace(/\n+/g, '\n').slice(-240));

  await tab('Graph');
  await page.waitForFunction(() => document.querySelector('awic-module-graph #device')?.options.length > 0);
  const device = env.DEVICE || (await g.locator('#device option[data-capability="digital"]').first().getAttribute('value'));
  await g.locator('#device').selectOption(device);
  await g.locator('#mode-live').click();

  await tab('Terminal');
  await t.locator('#source').selectOption('decode');
  check(await t.locator('#popover').isVisible(), 'choosing the decode source opens its settings');
  await t.locator('#decode-device').selectOption(device);
  await t.locator('#decode-decoder').selectOption('uart');
  check(await t.locator('[data-auto-rate="baud"]').isChecked(), 'the speed is automatic by default');
  await t.locator('#open').click();
  check(/RX must be bound/.test(await t.locator('#decode-form-error').textContent()) && await t.locator('#decode-form-error').isVisible(), 'opening without a line says what is missing');

  const open = async ({ baud, diagnostics = true } = {}) => {
    if (!(await t.locator('#popover').isVisible())) await t.locator('#settings').click();
    await t.locator('[data-role="rx"]').selectOption(RX);
    await t.locator('[data-auto-rate="baud"]').setChecked(baud === undefined);
    if (baud) { const n = t.locator('#decode-options input[type="number"]').first(); await n.fill(baud); await n.dispatchEvent('change'); }
    await t.locator('#decode-diagnostics').setChecked(diagnostics);
    await t.locator('#open').click();
    await page.waitForTimeout(400);
  };
  const tabs = () => t.locator('#tabs > div > span:first-child').allTextContents();

  await open();
  check(!(await t.locator('#popover').isVisible()), 'Open closes the settings');
  check((await tabs()).join() === `UART D${RX}`, `the tab names protocol and line (${await tabs()})`);
  check(await page.evaluate(() => !!document.activeElement?.closest('awic-module-terminal .xterm')), 'the terminal has the keyboard');
  let p = await until((x) => /start a Live recording/.test(x.text.replace(/\n/g, '')));
  check(/start a Live\s+recording/.test(p.text), `without a recording it says how to get one (${tail(p)})`);
  await shot('live-text-waiting');

  const run = async (button) => { await tab('Graph'); await g.locator(button).click(); await page.waitForTimeout(300); await tab('Terminal'); };
  await run('#start');
  p = await until((x) => /detected \d+ baud/.test(x.text) && x.text.includes(TEXT));
  check(/detected \d+ baud/.test(p.text) && p.text.includes(TEXT), `the speed is found and the text read (${tail(p)})`);
  check(p.red === '', `and nothing is red (${JSON.stringify(p.red.slice(0, 80))})`);
  await shot('live-text-auto');

  await run('#stop');
  p = await until((x) => /goes on with the next/.test(x.text));
  check(/goes on with the next/.test(p.text), `Stop leaves it waiting (${tail(p)})`);
  await run('#start');
  p = await until((x) => { const after = x.text.split('goes on with the next').pop(); return /detected/.test(after) && after.includes(TEXT); });
  check(p.text.split('goes on with the next').pop().includes(TEXT) || !p.text.includes('goes on') && p.text.includes(TEXT), `Start continues it (${tail(p)})`);

  await open({ baud: WRONG });
  p = await until((x) => /speed mismatch/.test(x.text) || /speed mismatch/.test(x.yellow));
  check(/speed mismatch: set to \d+ baud, the line looks like \d+/.test(p.yellow.replace(/\n/g, '')), `a wrong speed is said in yellow (${JSON.stringify(p.yellow.slice(0, 120))})`);
  p = await until((x) => x.red.length > 0);
  check(p.red.length > 0, `and what it misreads is red (${JSON.stringify(p.red.slice(0, 60))})`);
  check((await tabs()).pop() === `UART D${RX} ${WRONG}`, `its tab names the speed (${(await tabs()).pop()})`);
  await shot('live-text-mismatch');

  await open({ baud: WRONG, diagnostics: false });
  await page.waitForTimeout(3000);
  p = await pane();
  check(p.red === '' && p.yellow === '' && !/mismatch/.test(p.text), `without diagnostics nothing is coloured (${tail(p)})`);

  await run('#stop');
  check(errors.length === 0, `no page errors (${JSON.stringify(errors.slice(0, 3))})`);
  await browser.close();
  console.log(failures === 0 ? '\nall checks passed' : `\n${failures} check(s) failed`);
  process.exit(failures === 0 ? 0 : 1);
})();
