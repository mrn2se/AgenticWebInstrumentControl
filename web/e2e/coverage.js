// What the plot says about data it does not show: still loading, beyond the
// edge, or never recorded. Against a running AWIC server; the socket is
// proxied so that view frames can be held back.
const { chromium } = require('playwright');

const URL = process.env.URL || 'http://127.0.0.1:8080/';
let failures = 0;
const check = (ok, what) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`); if (!ok) failures++; };

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  let hold = false;
  let held = [];
  let release = () => {};
  let releaseOne = () => {};
  await page.routeWebSocket(/.*/, (ws) => {
    const server = ws.connectToServer();
    // The end of a capture waits its turn behind the data it follows.
    const holds = (m) => typeof m !== 'string' || /"state":"stopped"/.test(m);
    // And "running" comes before the answer that names its stream, as it may.
    let answer = null;
    ws.onMessage((m) => { if (hold && /"op":"acq.start"/.test(m)) answer = { id: JSON.parse(m).id, m: null, ran: false }; server.send(m); });
    server.onMessage((m) => {
      if (!answer || typeof m !== 'string') return pass(m);
      if (JSON.parse(m).id === answer.id) answer.m = m;
      else { pass(m); answer.ran ||= /"state":"running"/.test(m); }
      if (answer.m && answer.ran) { ws.send(answer.m); answer = null; }
    });
    const pass = (m) => { if (hold && holds(m)) held.push(m); else ws.send(m); };
    releaseOne = () => { if (held.length) ws.send(held.shift()); };
    release = () => { hold = false; for (const m of held.splice(0)) ws.send(m); };
  });
  await page.goto(URL, { waitUntil: 'networkidle' });
  await page.locator('nav button', { hasText: 'Graph' }).click();
  const g = page.locator('awic-module-graph');
  await page.waitForFunction(() => document.querySelector('awic-module-graph #device')?.options.length > 0);
  await g.locator('#device').selectOption(await g.locator('#device option[data-capability="digital"]').first().getAttribute('value'));
  await page.waitForTimeout(300);

  const marks = () => page.evaluate(() => {
    const host = document.querySelector('awic-module-graph #plot-coverage');
    const text = (p) => host.querySelector(`[data-part="${p}"]`).textContent;
    return {
      before: text('before'), after: text('after'), note: text('note'),
      busy: !host.querySelector('[data-part="bar"]').hidden,
      regions: [...host.querySelectorAll('[data-kind]')].map((e) => e.dataset.kind),
    };
  });
  const until = async (test, ms = 15000) => {
    let m = await marks();
    for (const end = Date.now() + ms; Date.now() < end && !test(m); m = await marks()) await page.waitForTimeout(50);
    return m;
  };
  const show = (m) => JSON.stringify(m);
  const shot = async (name) => { if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${name}.png` }); };
  const box = await g.locator('#plot').boundingBox();
  const middle = () => page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);

  // Single: everything is here, and the marks say where it ends.
  await g.locator('#start').click();
  await page.waitForFunction(() => /complete/.test(document.querySelector('awic-module-graph #acq-status').textContent), null, { timeout: 20000 });
  let m = await until((x) => !x.busy && x.before === 'start' && x.after === 'end');
  check(!m.busy && m.before === 'start' && m.after === 'end', `a whole capture shows its start and end (${show(m)})`);
  await middle();
  await page.mouse.wheel(0, -400);
  m = await until((x) => /more/.test(x.before));
  check(/^‹ .* more$/.test(m.before) && /more ›$/.test(m.after) && !m.busy, `zoomed in, it says how much more there is (${show(m)})`);

  // A longer capture, held back after its first piece: the rest is still to come.
  await g.locator('#popover-acq-btn').click();
  const captureMs = await g.locator('#capture-ms').inputValue();
  await g.locator('#capture-ms').fill('2000');
  await g.locator('#capture-ms').dispatchEvent('change');
  await page.keyboard.press('Escape');
  hold = true;
  await g.locator('#start').click();
  for (const end = Date.now() + 10000; Date.now() < end && held.length < 1;) await page.waitForTimeout(10);
  releaseOne();
  m = await until((x) => x.busy && /more/.test(x.after));
  check(m.busy && /more ›$/.test(m.after), `while a capture arrives, it says how much is still to come (${show(m)})`);
  release();
  m = await until((x) => !x.busy && x.after === 'end');
  check(!m.busy && m.after === 'end', `and ends when it is complete (${show(m)})`);
  await g.locator('#popover-acq-btn').click();
  await g.locator('#capture-ms').fill(captureMs);
  await g.locator('#capture-ms').dispatchEvent('change');
  await page.keyboard.press('Escape');

  // Live, stopped, with something to go back to.
  await g.locator('#mode-live').click();
  await g.locator('#start').click();
  m = await until((x) => /more/.test(x.before) && !x.busy);
  check(/more/.test(m.before) && m.after === '' && !m.busy, `following shows what is behind, and no loading (${show(m)})`);
  await page.waitForTimeout(1500);
  await g.locator('#stop').click();
  m = await until((x) => x.after === 'end' && !x.busy);
  check(m.after === 'end' && !m.busy, `a stopped recording ends at the right (${show(m)})`);

  // Zoom out with the answer held back.
  hold = true;
  await middle();
  await page.mouse.wheel(0, 600);
  m = await until((x) => x.regions.includes('loading'), 3000);
  check(m.busy && m.regions.includes('loading'), `what a zoom out still loads is marked (${show(m)})`);
  await page.waitForTimeout(700);
  m = await marks();
  check(m.busy, 'and stays marked while the answer is out');
  await shot('coverage-loading');
  release();
  m = await until((x) => !x.busy);
  // The plot allows a little room past the end, marked as empty: not loading.
  check(!m.busy && !m.regions.includes('loading'), `the marks go once the data is in (${show(m)})`);
  await shot('coverage-loaded');

  // Two changes in a row: the first one's answer is not the last word.
  hold = true;
  await middle();
  for (let i = 1; i <= 2; i++) {
    await page.mouse.wheel(0, -300);
    for (const end = Date.now() + 5000; Date.now() < end && held.length < i;) await page.waitForTimeout(20);
  }
  const answers = held.length;
  releaseOne();
  await page.waitForTimeout(200);
  m = await marks();
  check(answers === 2 && m.busy, `an answer to an earlier view does not end the loading (${answers} answers, ${show(m)})`);
  release();
  m = await until((x) => !x.busy);
  check(!m.busy, 'the last answer does');

  // Zooming in keeps the coarse picture up: only the bar says finer data comes.
  hold = true;
  await middle();
  await page.mouse.wheel(0, -600);
  m = await until((x) => x.busy, 3000);
  check(m.busy && m.regions.length === 0, `zooming in shows the bar alone (${show(m)})`);
  release();
  m = await until((x) => !x.busy);
  check(!m.busy, 'until the finer data is in');

  // Past the end there is nothing.
  await g.locator('#popover-display-btn').click();
  const end = Number(await g.locator('#view-end').inputValue());
  await g.locator('#view-end').fill(String(end + 100));
  await g.locator('#view-end').dispatchEvent('change');
  m = await until((x) => x.regions.includes('empty') && !x.busy);
  check(m.regions.includes('empty') && !m.busy && m.after === 'end', `time that was never recorded is marked as such (${show(m)})`);
  await page.keyboard.press('Escape');
  await shot('coverage-empty');

  check(errors.length === 0, `no page errors (${JSON.stringify(errors.slice(0, 3))})`);
  await browser.close();
  console.log(failures === 0 ? '\nall checks passed' : `\n${failures} check(s) failed`);
  process.exit(failures === 0 ? 0 : 1);
})();
