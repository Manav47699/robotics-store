/*
 * Browser end-to-end test: drives the real site against the real database.
 * Uses its own "__test__" components and removes them afterwards.
 *
 *   npm i --no-save playwright@1.64.1      (once, anywhere; or set NODE_PATH)
 *   node tests/e2e.cjs                     (serves the repo files itself, no web server needed)
 *   SITE=https://… node tests/e2e.cjs      (or test a deployed copy)
 *
 * Credentials come from .env (APP_LOGIN_USERNAME / APP_LOGIN_PASSWORD).
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const env = { ...process.env };
if (fs.existsSync(path.join(ROOT, '.env'))) {
  for (const line of fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split('\n')) {
    const m = line.match(/^([A-Z_]+)=(.*)$/);
    if (m && !(m[1] in env)) env[m[1]] = m[2];
  }
}
const SITE = env.SITE || 'http://localhost:8765';
const SERVE_LOCAL = !env.SITE; // answer requests for SITE straight from the repo files
const USER = env.APP_LOGIN_USERNAME;
const PASS = env.APP_LOGIN_PASSWORD;
const SHOTS = env.SHOTS || path.join(ROOT, 'test-results');
const T = '__test__ ';

let passed = 0, failed = 0;
const problems = [];
function check(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✖ ${name} ${detail}`); }
}
const cleanup = () => execFileSync('python3', [path.join(ROOT, 'tests/api_test.py'), '--cleanup'], { stdio: 'ignore' });

async function newPage(browser, viewport = { width: 1366, height: 900 }) {
  const ctx = await browser.newContext({ viewport, acceptDownloads: true });
  if (SERVE_LOCAL) {
    const types = { html: 'text/html', js: 'text/javascript', css: 'text/css', png: 'image/png' };
    await ctx.route(`${SITE}/**`, (r) => {
      let p = decodeURIComponent(new URL(r.request().url()).pathname);
      if (p === '/') p = '/index.html';
      const f = path.join(ROOT, path.normalize(p));
      if (!f.startsWith(ROOT + path.sep) || !fs.existsSync(f) || !fs.statSync(f).isFile()) return r.fulfill({ status: 404, body: '' });
      return r.fulfill({ body: fs.readFileSync(f), contentType: types[path.extname(f).slice(1)] || 'application/octet-stream' });
    });
  }
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error') problems.push(`console: ${m.text()}`); });
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => console.error(`CSP violation: ${e.violatedDirective} ${e.blockedURI}`));
  });
  return { ctx, page };
}

async function login(page, user = USER, pass = PASS) {
  await page.goto(SITE);
  await page.waitForSelector('#login-page:not(.hidden-section), #app:not(.hidden-section)');
  if (await page.isVisible('#app')) return;
  await page.fill('#username', user);
  await page.fill('#password', pass);
  await page.click('#login-submit');
}

const compRow = (page, name) => page.locator('#comp-list .row', { hasText: name });
const goHome = async (page) => {
  await page.click('[data-go-home]');
  await page.waitForSelector('#screen-home:not(.hidden-section)');
};
const openComponent = async (page, name) => {
  await goHome(page);
  await compRow(page, name).click();
  await page.waitForSelector('#screen-component:not(.hidden-section)');
};
const num = async (page, id) => (await page.innerText(id)).trim();
const waitText = (page, sel, text) => page.waitForFunction(([s, t]) => document.querySelector(s)?.textContent.trim() === t, [sel, text]);
const closed = (page, id) => page.waitForFunction((m) => document.querySelector(m).classList.contains('hidden-section'), id);
const toastText = (page) => page.locator('#toasts').innerText();

let mainPage = null; // screenshot on crash
async function main() {
  fs.mkdirSync(SHOTS, { recursive: true });
  const browser = await chromium.launch();
  const { ctx, page } = await newPage(browser);
  mainPage = page;
  const A = `${T}Arduino Uno`, S = `${T}Servo`;

  console.log('Login');
  await page.goto(SITE);
  await page.waitForSelector('#login-page:not(.hidden-section)');
  check('logged-out visitor sees only the login page', !(await page.isVisible('#app')));
  await page.screenshot({ path: `${SHOTS}/01-login.png` });
  await login(page, USER, PASS + 'wrong');
  await page.waitForSelector('#login-error:not(.hidden-section)');
  check('wrong password shows an error', (await page.innerText('#login-error')).includes('Incorrect username or password'));
  await login(page, USER.toUpperCase(), PASS);
  await page.waitForSelector('#app:not(.hidden-section)', { timeout: 15000 });
  check('correct login opens the store (username not case-sensitive)', true);
  await page.waitForSelector('body[data-realtime=live]', { state: 'attached', timeout: 20000 }).catch(() => {});
  check('realtime connection is live', (await page.getAttribute('body', 'data-realtime')) === 'live');
  check('home shows the component list', await page.isVisible('#screen-home'));

  console.log('Add a component');
  await page.click('#open-add');
  await page.fill('#add-name', A);
  await page.fill('#add-units', '5');
  check('"Today" is the default date', (await page.innerText('[data-date-field=add] .date-mode.active')) === 'Today');
  await page.screenshot({ path: `${SHOTS}/02-add-modal.png` });
  await page.click('#form-add button[type=submit]');
  await page.waitForSelector('#screen-component:not(.hidden-section)');
  await waitText(page, '#c-name', A);
  check('after adding, its page opens with 5 in store', (await num(page, '#c-available')) === '5' && (await num(page, '#c-total')) === '5');

  await page.click('#c-add');
  check('"Add more" hides the name field and names the component', !(await page.isVisible('#add-name')) && (await page.innerText('#modal-add-title')).includes(A));
  await page.fill('#add-units', '3');
  await page.click('[data-date-field=add] [data-mode=custom]');
  await page.fill('[data-date-field=add] input[type=date]', '2026-01-15');
  await page.click('#form-add button[type=submit]');
  await waitText(page, '#c-total', '8');
  check('"Add more" adds to the total (8) and keeps the earliest date', (await page.innerText('#c-added')).includes('15 Jan 2026'));
  check('stock history lists both additions', (await page.locator('#c-stock-list li').count()) === 2);

  await goHome(page);
  await page.click('#open-add');
  await page.fill('#add-name', `${T.toUpperCase()}arduino uno`);
  check('typing an existing name says it adds to it', (await page.innerText('#add-name-hint')).includes('Already in the list'));
  await page.fill('#add-name', S);
  await page.fill('#add-units', '0');
  await page.click('#form-add button[type=submit]');
  check('zero units rejected with a message', (await page.innerText('#form-add .form-error')).includes('at least 1'));
  await page.click('[data-date-field=add] [data-mode=custom]');
  await page.fill('#add-units', '2');
  await page.fill('[data-date-field=add] input[type=date]', '2099-01-01');
  await page.click('#form-add button[type=submit]');
  check('future date rejected', (await page.innerText('#form-add .form-error')).includes('future'));
  await page.click('[data-date-field=add] [data-mode=today]');
  await page.click('#form-add button[type=submit]');
  await waitText(page, '#c-name', S);
  await goHome(page);
  check('home lists the components with "x of y in store"', (await compRow(page, A).innerText()).includes('8 of 8 in store'));
  await page.screenshot({ path: `${SHOTS}/03-home.png`, fullPage: true });

  console.log('Lend');
  await openComponent(page, A);
  await page.click('#c-lend');
  check('lend form is titled with the component', (await page.innerText('#modal-issue-title')) === `Lend ${A}`);
  await page.fill('#issue-units', '9');
  await page.fill('#issue-name', 'Test Borrower');
  await page.fill('#issue-roll', '080bei013');
  await page.fill('#issue-lender', '');
  await page.click('#form-issue button[type=submit]');
  check('cannot lend more than in store', (await page.innerText('#form-issue .form-error')).includes('Only 8'));
  await page.fill('#issue-units', '2');
  await page.click('#form-issue button[type=submit]');
  check('"Given by" is required', (await page.innerText('#form-issue .form-error')).includes('Given by'));
  await page.fill('#issue-lender', 'Test Lender');
  await page.screenshot({ path: `${SHOTS}/04-lend-modal.png` });
  await page.click('#form-issue button[type=submit]');
  await closed(page, '#modal-issue');
  await waitText(page, '#c-available', '6');
  check('numbers update: 6 in store, 2 taken', (await num(page, '#c-loaned')) === '2');
  const out1 = await page.locator('#c-out-list .row').first().innerText();
  check('"Who has it now" shows borrower, roll (uppercased) and units', out1.includes('Test Borrower') && out1.includes('080BEI013') && out1.includes('2 units'), out1);

  await page.locator('#c-out-list .row', { hasText: 'Test Borrower' }).click();
  await page.waitForSelector('#modal-loan:not(.hidden-section)');
  const det = await page.innerText('#loan-details');
  check('loan details show who took it, who gave it, and status', det.includes('Test Borrower') && det.includes('Test Lender') && det.includes('Still out'), det);
  await page.screenshot({ path: `${SHOTS}/05-loan-details.png` });
  await page.keyboard.press('Escape');

  await openComponent(page, S);
  await page.click('#c-lend');
  check('"Given by" remembers the last name used', (await page.inputValue('#issue-lender')) === 'Test Lender');
  await page.fill('#issue-name', 'Odd Roll');
  await page.fill('#issue-roll', 'staff-1');
  await page.click('#form-issue button[type=submit]');
  check('unusual roll number asks for confirmation', (await page.innerText('#issue-roll-hint')).includes("doesn't look like"));
  await page.click('#form-issue button[type=submit]');
  await closed(page, '#modal-issue');
  check('second press saves it anyway', true);

  console.log('Return');
  await openComponent(page, A);
  await page.locator('#c-out-list .row', { hasText: 'Test Borrower' }).click();
  await page.click('#loan-return');
  check('"Today" is the default return date', (await page.innerText('[data-date-field=return] .date-mode.active')).includes('Today'));
  await page.click('[data-date-field=return] [data-mode=custom]');
  await page.fill('[data-date-field=return] input[type=date]', '2020-01-01');
  await page.click('#form-return button[type=submit]');
  check('return before the lend date rejected', (await page.innerText('#form-return .form-error')).includes("can't be before"));
  await page.click('[data-date-field=return] [data-mode=today]');
  await page.click('#form-return button[type=submit]');
  await closed(page, '#modal-return');
  await waitText(page, '#c-available', '8');
  check('loan moves to "Returned" and units are back in store',
    (await page.locator('#c-out-list .row').count()) === 0 && (await page.locator('#c-ret-list .row', { hasText: 'Test Borrower' }).count()) === 1);
  await page.screenshot({ path: `${SHOTS}/06-component.png`, fullPage: true });

  console.log('Search');
  await goHome(page);
  await page.fill('#search', 'servo');
  await page.waitForTimeout(250);
  check('search filters the component list', (await page.locator('#comp-list .row').count()) === 1);
  await page.fill('#search', 'odd roll');
  await page.waitForTimeout(250);
  check('searching a person shows what they borrowed', (await page.locator('#people-list .row', { hasText: S }).count()) === 1);
  await page.fill('#search', '');
  await page.waitForTimeout(250);

  console.log('Bin');
  await openComponent(page, S);
  await page.click('#c-bin');
  await page.waitForTimeout(300);
  check('binning a component with units out is blocked', (await toastText(page)).includes('Mark them returned'));
  const binBefore = Number(await page.textContent('#bin-count')) || 0; // the real bin may already hold items
  await page.locator('#c-out-list .row', { hasText: 'Odd Roll' }).click();
  await page.click('#loan-bin');
  await page.click('#confirm-ok');
  await page.waitForFunction((n) => Number(document.querySelector('#bin-count').textContent) === n + 1, binBefore);
  await waitText(page, '#c-loaned', '0');
  const bin0 = binBefore + 1;
  await page.click('#c-bin');
  await page.click('#confirm-ok');
  await page.waitForSelector('#screen-home:not(.hidden-section)');
  check('binned component disappears and you are back home', (await compRow(page, S).count()) === 0);
  await page.waitForFunction((n) => Number(document.querySelector('#bin-count').textContent) === n + 1, bin0);
  await page.click('#open-bin');
  await page.waitForSelector('#screen-bin:not(.hidden-section)');
  check('bin lists the component', (await page.locator('#bin-comp-list li', { hasText: S }).count()) === 1);
  check('bin lists the loan', (await page.locator('#bin-loan-list li', { hasText: 'Odd Roll' }).count()) === 1);
  await page.screenshot({ path: `${SHOTS}/07-bin.png`, fullPage: true });
  await page.locator('#bin-comp-list li', { hasText: S }).locator('.act-restore').click();
  await page.waitForFunction((t) => ![...document.querySelectorAll('#bin-comp-list li')].some((l) => l.textContent.includes(t)), S);
  check('"Put back" restores the component', true);
  await page.locator('#bin-loan-list li', { hasText: 'Odd Roll' }).locator('.act-delete').click();
  check('permanent delete asks for confirmation', (await page.innerText('#confirm-title')).includes('permanently'));
  await page.click('#modal-confirm [data-close].btn');
  check('cancel keeps the record', (await page.locator('#bin-loan-list li', { hasText: 'Odd Roll' }).count()) === 1);
  await page.locator('#bin-loan-list li', { hasText: 'Odd Roll' }).locator('.act-delete').click();
  await page.click('#confirm-ok');
  await page.waitForFunction(() => ![...document.querySelectorAll('#bin-loan-list li')].some((l) => l.textContent.includes('Odd Roll')));
  check('record permanently deleted', true);

  console.log('Back button');
  await page.goBack();
  await page.waitForSelector('#screen-component:not(.hidden-section), #screen-home:not(.hidden-section)');
  check('browser back leaves the bin', !(await page.isVisible('#screen-bin')));

  console.log('Live sync between two devices');
  const second = await newPage(browser, { width: 390, height: 844 });
  await login(second.page);
  await second.page.waitForSelector('#app:not(.hidden-section)');
  await second.page.waitForSelector('body[data-realtime=live]', { state: 'attached', timeout: 20000 }).catch(() => {});
  await goHome(page);
  await page.click('#open-add');
  await page.fill('#add-name', `${T}Live Sync Part`);
  await page.fill('#add-units', '4');
  await page.click('#form-add button[type=submit]');
  const t0 = Date.now();
  const seen = await compRow(second.page, `${T}Live Sync Part`).waitFor({ timeout: 20000 }).then(() => true, () => false);
  check(`other device sees the new component without refreshing (${Date.now() - t0} ms)`, seen);
  await second.page.screenshot({ path: `${SHOTS}/08-mobile-home.png`, fullPage: true });
  await openComponent(second.page, A);
  await second.page.screenshot({ path: `${SHOTS}/09-mobile-component.png`, fullPage: true });
  const overflow = await second.page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  check('no sideways page scroll on a phone', !overflow);

  console.log('Export');
  await page.click('#export-btn');
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('[data-export=xlsx]')]);
  const file = path.join(SHOTS, dl.suggestedFilename());
  await dl.saveAs(file);
  check('Excel export downloads a workbook', fs.statSync(file).size > 1000 && file.endsWith('.xlsx'), file);
  await page.click('#export-btn');
  const [dl2] = await Promise.all([page.waitForEvent('download'), page.click('[data-export=json]')]);
  const jfile = path.join(SHOTS, dl2.suggestedFilename());
  await dl2.saveAs(jfile);
  const json = JSON.parse(fs.readFileSync(jfile, 'utf8'));
  check('JSON export contains the data, including "Given by"',
    json.components.some((c) => c.name === A) && json.issues.some((i) => i.lent_by === 'Test Lender'));

  console.log('Offline fallback');
  await goHome(page);
  await page.route('**/rest/v1/**', (r) => r.abort('internetdisconnected'));
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.waitForSelector('#conn-banner:not(.hidden-section)', { timeout: 10000 });
  check('offline banner appears and data stays visible', (await compRow(page, A).count()) === 1);
  check('write buttons are hidden while offline', !(await page.isVisible('#open-add')));
  await page.unroute('**/rest/v1/**');
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  // supabase-js retries failed reads (1s, 2s, 4s), so recovery can take a few seconds.
  await page.waitForSelector('#conn-banner.hidden-section', { state: 'attached', timeout: 25000 });
  check('recovers automatically when back online', await page.isVisible('#open-add'));

  console.log('Session');
  await openComponent(page, A);
  await page.reload();
  await page.waitForSelector('#screen-component:not(.hidden-section)', { timeout: 15000 });
  check('stays logged in and on the same component after refresh', (await page.innerText('#c-name')) === A);
  await page.click('#logout-btn');
  await page.waitForSelector('#login-page:not(.hidden-section)');
  const cache = await page.evaluate(() => localStorage.getItem('robostore-cache-v1'));
  check('log out returns to login and clears cached data', cache === null);
  await page.reload();
  await page.waitForSelector('#login-page:not(.hidden-section)');
  check('still logged out after refresh', !(await page.isVisible('#app')));

  await second.ctx.close();
  await ctx.close();
  await browser.close();

  const real = problems.filter((p) => !/Failed to load resource.*(net::ERR_INTERNET_DISCONNECTED|net::ERR_FAILED)|status of 400|internetdisconnected|Failed to fetch/i.test(p));
  check('no JavaScript errors or CSP violations', real.length === 0, '\n    ' + real.join('\n    '));
}

(async () => {
  try { cleanup(); await main(); }
  catch (e) {
    failed++; console.log(`  ✖ crashed: ${e.stack}`);
    if (mainPage) {
      await mainPage.screenshot({ path: `${SHOTS}/crash.png`, fullPage: true }).catch(() => {});
      const errs = await mainPage.evaluate(() => [...document.querySelectorAll('.form-error:not(.hidden-section), #toasts')].map((n) => n.textContent).join(' | ')).catch(() => '');
      console.log(`    page messages: ${errs}`);
      if (problems.length) console.log(`    console: ${problems.join('\n    ')}`);
    }
  }
  finally {
    cleanup();
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  }
})();
