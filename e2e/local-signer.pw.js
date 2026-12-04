import { expect, test } from '@playwright/test';
import { getPublicKey, nip19, verifyEvent } from 'nostr-tools';
import { writeFile } from 'node:fs/promises';
import { BLAST_RELAYS, decodeTemplate, encodeTemplate } from '../src/utils/templates.js';

const fixtureKey = Uint8Array.from({ length: 32 }, (_, index) => index === 31 ? 7 : 0);
const secondKey = Uint8Array.from({ length: 32 }, (_, index) => index === 31 ? 8 : 0);
const nsec = nip19.nsecEncode(fixtureKey);
const pubkey = getPublicKey(fixtureKey);
const fixtureTemplate = {
  name: 'Local signer fixture',
  description: 'A template for a browser-local session',
  relays: [{ url: 'wss://local-fixture.example', read: true, write: true }],
  blossomServers: [],
  dmRelays: [],
};
const fixtureUrl = `/#/apply/${encodeTemplate(fixtureTemplate)}`;
const localInput = (page) => page.getByLabel('Local private key (nsec)');
const applyAction = (page) => page.getByRole('button', { name: 'Apply template and publish reviewed events' });
const disconnectAction = (page) => page.getByRole('button', { name: 'Disconnect' });
const connected = (page) => page.getByText('Connected signer:', { exact: false });
const importKey = async (page, input = nsec) => {
  await localInput(page).fill(input);
  await localInput(page).press('Enter');
};

async function observeAssets(page, baseURL) {
  const origin = new URL(baseURL).origin;
  const requests = [];
  const consoleMessages = [];
  page.on('request', (request) => requests.push({ url: request.url(), type: request.resourceType() }));
  page.on('console', (message) => consoleMessages.push(message.text()));
  page.on('pageerror', (error) => consoleMessages.push(error.message));
  await page.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  return { origin, requests, consoleMessages };
}

async function mockPublication(page, { stalled = false } = {}) {
  const events = [];
  const sockets = [];
  await page.routeWebSocket('**/*', (socket) => {
    sockets.push(socket.url());
    socket.onMessage((frame) => {
      const [type, event] = JSON.parse(String(frame));
      events.push({ type, event, url: socket.url() });
      if (!stalled) socket.send(JSON.stringify(['OK', event.id, true, 'fixture accepted']));
    });
  });
  return { events, sockets };
}

test('signs and acknowledges the reviewed events from home with third-party assets blocked', async ({ page, baseURL }, testInfo) => {
  const { origin, requests, consoleMessages } = await observeAssets(page, baseURL);
  const { events, sockets } = await mockPublication(page);
  const cspViolations = [];
  await page.exposeFunction('recordAssetPolicyViolation', (violation) => { cspViolations.push(violation); });
  await page.addInitScript(() => document.addEventListener('securitypolicyviolation', ({ effectiveDirective, blockedURI }) => {
    void window.recordAssetPolicyViolation({ effectiveDirective, blockedURI });
  }));
  await page.goto('/#/');
  await page.getByRole('button', { name: /^Planet Dyne / }).click();
  await page.getByRole('button', { name: 'Generate shareable template' }).click();
  const shareUrl = await page.getByLabel('Shareable template link').inputValue();
  const template = decodeTemplate(new URL(shareUrl).hash.slice('#/apply/'.length));
  await page.goto(shareUrl);
  await expect(page.getByText('Planet Dyne', { exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: /Template relay destinations/ })).toContainText('wss://relay.dyne.org/');
  await expect(applyAction(page)).toHaveCount(0);
  expect(sockets).toHaveLength(0);

  expect(await page.evaluate(() => typeof globalThis.nostr)).toBe('undefined');
  await importKey(page);
  await expect(connected(page)).toContainText(pubkey);
  expect(sockets).toHaveLength(0);

  await applyAction(page).click();
  await expect(page.getByRole('heading', { name: 'Template applied successfully' })).toBeVisible();
  const destinations = [...new Set([...BLAST_RELAYS, ...template.relays].map(({ url }) => url))].sort();
  const tagsByKind = new Map([
    [10002, [
      ['r', 'wss://relay.dyne.org/', 'write'], ['r', 'wss://relay.dyne.org/inbox', 'read'], ['r', 'wss://relay.ditto.pub/'],
    ]],
    [10063, [
      ['server', 'https://relay.dyne.org/'], ['server', 'https://blossom.ditto.pub/'], ['server', 'https://blossom.primal.net/'],
    ]],
    [10050, [['relay', 'wss://relay.dyne.org/inbox']]],
  ]);
  expect(events).toHaveLength(tagsByKind.size * destinations.length);
  for (const [kind, tags] of tagsByKind) {
    const kindEvents = events.filter(({ event }) => event.kind === kind);
    expect(kindEvents.map(({ url }) => url).sort()).toEqual(destinations);
    for (const { type, event } of kindEvents) {
      expect(type).toBe('EVENT');
      expect(event).toMatchObject({ kind, tags, pubkey, content: '', created_at: expect.any(Number) });
      expect(verifyEvent(event)).toBe(true);
    }
  }
  expect(new Set(events.map(({ event }) => event.created_at)).size).toBe(1);
  const acknowledgements = page.getByText(`Accepted by ${destinations.length} of ${destinations.length} destinations.`);
  await expect(acknowledgements).toHaveCount(3);

  await disconnectAction(page).click();
  await expect(localInput(page)).toHaveValue('');
  await expect(connected(page)).toHaveCount(0);
  expect(await page.evaluate(() => ({ local: localStorage.length, session: sessionStorage.length }))).toEqual({ local: 0, session: 0 });
  expect(page.url()).toBe(shareUrl);
  expect(JSON.stringify({ requests, consoleMessages, events })).not.toContain(nsec);
  expect(requests.filter(({ url }) => new URL(url).origin !== origin)).toEqual([]);
  expect(cspViolations).toEqual([]);
  expect([...new Set(requests.map(({ type }) => type))]).toEqual(expect.arrayContaining(['document', 'script', 'stylesheet', 'image']));
  expect(requests.filter(({ type }) => type === 'font')).toEqual([]);
  await writeFile(testInfo.outputPath('local-signer-assets.json'), JSON.stringify({ requests, cspViolations }, null, 2));
});

test('cancels local publication and requires a fresh key after refresh', async ({ page, baseURL }) => {
  await observeAssets(page, baseURL);
  const { events, sockets } = await mockPublication(page, { stalled: true });
  await page.goto(fixtureUrl);
  await importKey(page);
  await expect(connected(page)).toContainText(pubkey);
  await applyAction(page).click();
  await expect.poll(() => events.length).toBe(4);
  await page.getByRole('button', { name: 'Cancel application' }).press('Enter');
  await expect(page.getByRole('heading', { name: 'Template application cancelled' })).toBeVisible();
  expect(sockets).toHaveLength(4);

  await page.reload();
  await expect(localInput(page)).toHaveValue('');
  await expect(connected(page)).toHaveCount(0);
  await expect(applyAction(page)).toHaveCount(0);
  await importKey(page, nip19.nsecEncode(secondKey));
  await expect(connected(page)).toContainText(getPublicKey(secondKey));
  await expect(applyAction(page)).toBeEnabled();
  expect(events).toHaveLength(4);
});

test('clears invalid input and revokes local signing on pagehide', async ({ page, baseURL }) => {
  await observeAssets(page, baseURL);
  const { sockets } = await mockPublication(page);
  await page.goto(fixtureUrl);
  await importKey(page, 'invalid-key-fixture');
  await expect(page.getByRole('alert')).toHaveText('Enter a valid nsec private key.');
  await expect(localInput(page)).toBeFocused();
  await expect(localInput(page)).toHaveValue('');
  await expect(page.locator('body')).not.toContainText('invalid-key-fixture');

  const cacheDocument = () => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
  await localInput(page).fill(nsec);
  await page.evaluate(cacheDocument);
  await expect(localInput(page)).toHaveValue('');
  await importKey(page);
  await expect(connected(page)).toContainText(pubkey);
  await page.evaluate(cacheDocument);
  await expect(connected(page)).toHaveCount(0);
  await expect(applyAction(page)).toHaveCount(0);
  await expect(localInput(page)).toHaveValue('');
  expect(sockets).toHaveLength(0);
});

for (const viewport of [{ width: 390, height: 844 }, { width: 1280, height: 800 }]) {
  for (const scale of [100, 200]) {
    const label = `${viewport.width}x${viewport.height}-text-${scale}`;
    test(`local Connect and keyboard focus at ${label}`, async ({ page, baseURL }, testInfo) => {
      await observeAssets(page, baseURL);
      const { sockets } = await mockPublication(page);
      await page.setViewportSize(viewport);
      await page.emulateMedia({ colorScheme: 'light' });
      await page.goto(fixtureUrl);
      if (scale === 200) await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
      const auth = page.getByRole('region', { name: '1. Connect your Nostr signer' });
      const localForm = auth.locator('form');
      const connectedState = auth.locator('.nostr-connected');
      const center = (target) => target.evaluate((element) => element.scrollIntoView({ block: 'center' }));
      const visibleFocus = (target) => target.evaluate((element) => element.matches(':focus-visible') && getComputedStyle(element).outlineStyle === 'solid');
      const noHorizontalOverflow = () => page.locator('html').evaluate((element) => element.scrollWidth <= element.clientWidth);

      await auth.getByRole('button', { name: 'Connect with extension' }).focus();
      await page.keyboard.press('Tab');
      await expect(localInput(page)).toBeFocused();
      expect(await visibleFocus(localInput(page))).toBe(true);
      expect(await localInput(page).evaluate((element) => getComputedStyle(element).fontSize)).toBe(`${16 * scale / 100}px`);
      expect(await noHorizontalOverflow()).toBe(true);
      await center(localForm);
      await expect(localForm).toBeInViewport({ ratio: 1 });
      await page.screenshot({ path: testInfo.outputPath(`local-connect-${label}.png`), animations: 'disabled' });

      await importKey(page);
      await expect(connected(page)).toBeFocused();
      await page.keyboard.press('Tab');
      const copy = auth.getByRole('button', { name: 'Copy signer fingerprint' });
      await expect(copy).toBeFocused();
      expect(await visibleFocus(copy)).toBe(true);
      expect(await noHorizontalOverflow()).toBe(true);
      await center(connectedState);
      await expect(connectedState).toBeInViewport({ ratio: 1 });
      await page.screenshot({ path: testInfo.outputPath(`local-connected-${label}.png`), animations: 'disabled' });
      await page.keyboard.press('Tab');
      await expect(disconnectAction(page)).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(localInput(page)).toBeFocused();
      await expect(localInput(page)).toHaveValue('');
      expect(sockets).toHaveLength(0);
    });
  }
}
