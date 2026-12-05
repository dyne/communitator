import { expect, test } from '@playwright/test';
import QRCode from 'qrcode';
import { encodeTemplate } from '../src/utils/templates.js';
import { bunkerInvite, bunkerPubkey, expectedBootstrap, fixtureBunkerRelay, mockRemoteSigner, signerPubkey } from './fixtures/remote-signer.js';

test.use({ trace: 'off' }); // The waiting screen contains a generated pairing credential.

const switchedRelay = 'wss://replacement.fixture.example/connect';
const alternateRelay = 'wss://alternate.fixture.example/';
const template = {
  name: 'Remote signer fixture',
  description: '',
  relays: [{ url: 'wss://publish.fixture.example', read: true, write: true }],
  blossomServers: [],
  dmRelays: [{ url: 'wss://inbox.fixture.example' }],
};
const fixturePath = `/#/apply/${encodeTemplate(template)}`;
const signerSection = (page) => page.getByRole('region', { name: '1. Connect your Nostr signer' });
const remoteButton = (page) => page.getByRole('button', { name: 'Connect with remote signer' });
const pairingLink = (page) => page.getByLabel('Remote signer pairing link');
const pairingQR = (page) => page.getByRole('img', { name: 'Remote signer pairing QR code' });
const bunkerField = (page) => page.getByLabel('Bunker invite link');
const approvalLink = (page) => page.getByRole('link', { name: /Continue authentication/ });
const cancelButton = (page) => page.getByRole('button', { name: 'Cancel connection' });
const connected = (page) => page.getByText('Connected signer:', { exact: false });
const applyAction = (page) => page.getByRole('button', { name: 'Apply template and publish reviewed events' });
const connectionError = (page) => page.getByText('Unable to connect the signer.');

async function openBunker(page) {
  await page.goto(fixturePath);
  await page.getByRole('button', { name: 'Paste bunker invite' }).press('Enter');
  await expect(bunkerField(page)).toBeFocused();
}

async function startClient(page, fixture) {
  await remoteButton(page).press('Enter');
  await expect(pairingLink(page)).toBeFocused();
  const uri = new URL(await pairingLink(page).inputValue());
  await expect.poll(() => fixture.sockets.filter((entry) => entry.filter?.['#p'].includes(uri.hostname)).length).toBe(3);
  return uri;
}

async function submitBunker(page, uri = bunkerInvite()) {
  await bunkerField(page).fill(uri);
  await bunkerField(page).press('Enter');
}

const allClosed = (fixture) => fixture.sockets.length > 0 && fixture.sockets.every(({ closed }) => closed);

test('starts QR pairing in one action and accepts only a verified secret on the exact bootstrap relays', async ({ page }) => {
  const consoleMessages = [];
  page.on('console', (message) => consoleMessages.push(message.text()));
  page.on('pageerror', (error) => consoleMessages.push(error.message));
  const fixture = await mockRemoteSigner(page, { respond: ({ method, reply }) => {
    if (method !== 'get_public_key') return false;
    reply(bunkerPubkey, { replyId: 'unrelated-request' });
    reply(bunkerPubkey, { wrongAuthor: true });
    reply(bunkerPubkey, { wrongRecipient: true });
    return true;
  } });
  await page.addInitScript(() => {
    let clipboard = '';
    Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: async (value) => { clipboard = value; },
      readText: async () => clipboard,
    } });
  });
  await page.goto(fixturePath);
  expect(fixture.sockets).toHaveLength(0);
  await expect(applyAction(page)).toHaveCount(0);
  await expect(pairingQR(page)).toHaveCount(0);
  const uri = await startClient(page, fixture);
  expect(uri.protocol).toBe('nostrconnect:');
  expect(uri.hostname).toMatch(/^[0-9a-f]{64}$/);
  expect(uri.searchParams.getAll('relay')).toEqual(expectedBootstrap);
  expect(/^[0-9a-f]{32}$/.test(uri.searchParams.get('secret'))).toBe(true);
  expect(uri.searchParams.get('perms')).toBe('sign_event:10002,sign_event:10050');
  expect(fixture.sockets.map(({ url }) => url).sort()).toEqual(expectedBootstrap.map((url) => new URL(url).href).sort());

  const { modules } = QRCode.create(uri.toString(), { errorCorrectionLevel: 'M' });
  const matchesQR = await pairingQR(page).evaluate((canvas, { size, data }) => {
    const pixelSize = canvas.width / (size + 8);
    if (!Number.isInteger(pixelSize) || pixelSize < 2 || canvas.width !== canvas.height) return false;
    const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    for (let y = 0; y < canvas.height; y += 1) {
      for (let x = 0; x < canvas.width; x += 1) {
        const row = Math.floor(y / pixelSize) - 4;
        const column = Math.floor(x / pixelSize) - 4;
        const inside = row >= 0 && row < size && column >= 0 && column < size;
        const expected = inside && data[row * size + column] ? 0 : 255;
        const offset = (y * canvas.width + x) * 4;
        if (pixels[offset] !== expected || pixels[offset + 1] !== expected || pixels[offset + 2] !== expected || pixels[offset + 3] !== 255) return false;
      }
    }
    return true;
  }, { size: modules.size, data: Array.from(modules.data) });
  expect(matchesQR).toBe(true);

  await page.keyboard.press('Tab');
  const copy = page.getByRole('button', { name: 'Copy pairing link' });
  await expect(copy).toBeFocused();
  await copy.press('Space');
  await expect(page.getByText('Pairing link copied.')).toBeAttached();
  expect(await page.evaluate(() => navigator.clipboard.readText()) === uri.toString()).toBe(true);

  fixture.pair(uri, { result: 'wrong-secret' });
  fixture.pair(uri, { badSignature: true });
  fixture.pair(uri, { wrongRecipient: true });
  fixture.pair(uri, { invalidJSON: true });
  await expect(page.getByText(/Waiting for your remote signer/)).toBeVisible();
  expect(fixture.requests).toHaveLength(0);
  fixture.pair(uri);

  await expect.poll(() => fixture.requests.map(({ method }) => method)).toEqual(['switch_relays', 'get_public_key']);
  await expect(connected(page)).toHaveCount(0);
  await expect(applyAction(page)).toHaveCount(0);
  fixture.requests[1].reply(signerPubkey);
  await expect(connected(page)).toContainText(signerPubkey);
  await expect(connected(page)).toBeFocused();
  await expect(pairingLink(page)).toHaveCount(0);
  await expect(pairingQR(page)).toHaveCount(0);
  expect(signerPubkey).not.toBe(bunkerPubkey);
  const locationAndStorage = await page.evaluate(() => ({ url: location.href, local: { ...localStorage }, session: { ...sessionStorage } }));
  expect(locationAndStorage.local).toEqual({});
  expect(locationAndStorage.session).toEqual({});
  expect(JSON.stringify({ locationAndStorage, consoleMessages }).includes(uri.searchParams.get('secret'))).toBe(false);
  expect(consoleMessages).toEqual([]);
  await page.getByRole('button', { name: 'Disconnect' }).press('Enter');
  await expect(remoteButton(page)).toBeFocused();
  await expect.poll(() => allClosed(fixture)).toBe(true);
  expect(fixture.sockets.every(({ unsubscribed }) => unsubscribed)).toBe(true);
  await expect(applyAction(page)).toHaveCount(0);
});

test('uses the invite relays and follows a secure signer-directed relay switch before reading the signing identity', async ({ page }) => {
  const secret = 'fixture-bunker-invitation';
  const fixture = await mockRemoteSigner(page, { respond: ({ method, reply }) => {
    if (method !== 'switch_relays') return false;
    reply(JSON.stringify([switchedRelay]));
    return true;
  } });
  await openBunker(page);
  expect(fixture.sockets).toHaveLength(0);
  await expect(pairingQR(page)).toHaveCount(0);
  await submitBunker(page, bunkerInvite([fixtureBunkerRelay, alternateRelay], secret));
  await expect(connected(page)).toContainText(signerPubkey);
  expect(fixture.sockets.map(({ url }) => url).sort()).toEqual([fixtureBunkerRelay, alternateRelay, switchedRelay].sort());
  expect(fixture.requests.map(({ method }) => method)).toEqual(['connect', 'switch_relays', 'get_public_key']);
  expect(fixture.requests[0].params).toEqual([bunkerPubkey, secret, 'sign_event:10002,sign_event:10050', '{"name":"Communitator"}']);
  expect(fixture.requests.slice(0, 2).every(({ url }) => [fixtureBunkerRelay, alternateRelay].includes(url))).toBe(true);
  expect(fixture.requests[2].url).toBe(switchedRelay);
  expect(fixture.requests[2].relay.filter.authors).toEqual([bunkerPubkey]);
  await expect.poll(() => fixture.sockets.filter(({ url, closed }) => url !== switchedRelay && closed).length).toBe(2);
  await page.getByRole('button', { name: 'Disconnect' }).press('Enter');
  await expect.poll(() => allClosed(fixture)).toBe(true);
});

test('rejects discovery, unsafe invites and mixed unsafe relay switches without contacting an unapproved endpoint', async ({ page }) => {
  const fixture = await mockRemoteSigner(page, { respond: ({ method, reply }) => {
    if (method !== 'switch_relays') return false;
    reply(JSON.stringify([switchedRelay, 'ws://insecure.fixture.example']));
    return true;
  } });
  const requests = [];
  page.on('request', (request) => requests.push(request.url()));
  await openBunker(page);

  for (const invite of ['person@discovery.fixture.example', bunkerInvite([]), bunkerInvite(['ws://insecure.fixture.example']), bunkerInvite(['wss://user:password@credentials.fixture.example'])]) {
    await submitBunker(page, invite);
    await expect(page.getByText('Enter a bunker link with at least one secure relay address.')).toBeVisible();
    await expect(bunkerField(page)).toBeFocused();
    await expect(bunkerField(page)).toHaveValue('');
  }
  expect(requests.some((url) => url.includes('.well-known'))).toBe(false);
  expect(fixture.sockets).toHaveLength(0);
  await submitBunker(page);
  await expect(connectionError(page)).toBeVisible();
  await expect(bunkerField(page)).toBeFocused();
  await expect.poll(() => allClosed(fixture)).toBe(true);
  expect(fixture.sockets.map(({ url }) => url)).toEqual([fixtureBunkerRelay]);
  await expect(applyAction(page)).toHaveCount(0);
});

test('opens a validated authentication challenge only after keyboard activation', async ({ page, context }) => {
  const authURL = 'https://approval.fixture.example/confirm?token=fixture-only';
  const fixture = await mockRemoteSigner(page, { respond: ({ method, reply }) => {
    if (method !== 'connect') return false;
    reply('auth_url', { error: authURL });
    return true;
  } });
  await context.route('https://approval.fixture.example/**', (route) => route.fulfill({ contentType: 'text/plain', body: 'Fixture approval' }));
  await openBunker(page);
  await submitBunker(page);
  const authorize = approvalLink(page);
  await expect(authorize).toBeFocused();
  await expect(authorize).toHaveAttribute('href', authURL);
  await expect(authorize).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(page.getByText('approval.fixture.example', { exact: true })).toBeVisible();
  expect(context.pages()).toHaveLength(1);
  await expect(applyAction(page)).toHaveCount(0);
  const [popup] = await Promise.all([context.waitForEvent('page'), authorize.press('Enter')]);
  await expect(popup.getByText('Fixture approval')).toBeVisible();
  expect(await popup.evaluate(() => Boolean(window.opener))).toBe(false);
  fixture.requests[0].reply('ack');
  await popup.close();
  await expect(connected(page)).toContainText(signerPubkey);
  await expect(connected(page)).toBeFocused();
  await expect(authorize).toHaveCount(0);
});

test('fails closed on an invalid auth challenge and bounds the wait for a valid challenge', async ({ page }) => {
  let valid = false;
  const fixture = await mockRemoteSigner(page, { respond: ({ method, reply }) => {
    if (method !== 'connect') return false;
    reply('auth_url', { error: valid ? 'https://approval.fixture.example/' : 'https://name:secret@approval.fixture.example/' });
    return true;
  } });
  await page.clock.install();
  await openBunker(page);
  await submitBunker(page);
  await expect(connectionError(page)).toBeVisible();
  await expect(approvalLink(page)).toHaveCount(0);
  await expect.poll(() => allClosed(fixture)).toBe(true);

  valid = true;
  await submitBunker(page);
  await expect(approvalLink(page)).toBeFocused();
  await page.clock.fastForward(121_000);
  await expect(connectionError(page)).toBeVisible();
  await expect(approvalLink(page)).toHaveCount(0);
  await expect.poll(() => allClosed(fixture)).toBe(true);
  expect(fixture.requests.map(({ method }) => method)).toEqual(['connect', 'connect']);
});

test('cancels the old pairing, times out an unanswered retry and discards late results', async ({ page }) => {
  const fixture = await mockRemoteSigner(page);
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: async () => { throw new Error('Fixture clipboard unavailable'); },
    } });
  });
  await page.clock.install();
  await page.goto(fixturePath);
  const first = await startClient(page, fixture);
  await page.getByRole('button', { name: 'Copy pairing link' }).press('Enter');
  await expect(pairingLink(page)).toBeFocused();
  expect(await pairingLink(page).evaluate((field) => field.selectionStart === 0 && field.selectionEnd === field.value.length)).toBe(true);
  await cancelButton(page).press('Enter');
  await expect(remoteButton(page)).toBeFocused();
  await expect(pairingQR(page)).toHaveCount(0);
  await expect.poll(() => allClosed(fixture)).toBe(true);
  expect(fixture.sockets.every(({ unsubscribed }) => unsubscribed)).toBe(true);
  const retry = await startClient(page, fixture);
  expect(retry.hostname).not.toBe(first.hostname);
  expect(retry.searchParams.get('secret') === first.searchParams.get('secret')).toBe(false);
  fixture.pair(retry, { result: first.searchParams.get('secret') });
  await page.clock.fastForward(121_000);
  await expect(connectionError(page)).toBeVisible();
  await expect(remoteButton(page)).toBeFocused();
  await expect.poll(() => allClosed(fixture)).toBe(true);
  await expect(pairingLink(page)).toHaveCount(0);
  await expect(pairingQR(page)).toHaveCount(0);
  await expect(applyAction(page)).toHaveCount(0);
  expect(fixture.requests).toHaveLength(0);

  const final = await startClient(page, fixture);
  fixture.pair(final);
  await expect(connected(page)).toContainText(signerPubkey);
  expect(fixture.requests.map(({ method }) => method)).toEqual(['switch_relays', 'get_public_key']);
});

test('cancels pending approval when the template route changes', async ({ page }) => {
  const fixture = await mockRemoteSigner(page, { respond: ({ method, reply }) => {
    if (method !== 'connect') return false;
    reply('auth_url', { error: 'https://approval.fixture.example/' });
    return true;
  } });
  await openBunker(page);
  await submitBunker(page);
  await expect(approvalLink(page)).toBeVisible();
  const second = encodeTemplate({ ...template, name: 'Another reviewed template' });
  await page.evaluate((encoded) => { location.hash = `/apply/${encoded}`; }, second);
  await expect(page.getByText('Another reviewed template', { exact: true })).toBeVisible();
  await expect(approvalLink(page)).toHaveCount(0);
  await expect(applyAction(page)).toHaveCount(0);
  await expect.poll(() => allClosed(fixture)).toBe(true);
  expect(fixture.sockets.every(({ unsubscribed }) => unsubscribed)).toBe(true);
});

for (const viewport of [{ width: 390, height: 844 }, { width: 1280, height: 800 }]) {
  for (const scale of [100, 200]) {
    const label = `${viewport.width}x${viewport.height}-text-${scale}`;
    test(`remote pairing states and keyboard focus at ${label}`, async ({ page }, testInfo) => {
      const fixture = await mockRemoteSigner(page);
      await page.clock.install();
      await page.setViewportSize(viewport);
      await page.emulateMedia({ colorScheme: 'light' });
      await page.goto(fixturePath);
      if (scale === 200) await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
      const section = signerSection(page);
      const hasVisibleFocus = (target) => target.evaluate((element) => element.matches(':focus-visible') && getComputedStyle(element).outlineStyle === 'solid');
      const capture = async (state, focus, mask = []) => {
        await expect(focus).toBeFocused();
        expect(await hasVisibleFocus(focus)).toBe(true);
        expect(await page.locator('html').evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
        await section.screenshot({ path: testInfo.outputPath(`remote-${state}-${label}.png`), animations: 'disabled', mask, maskColor: '#f5f6f7' });
      };

      await startClient(page, fixture);
      await expect(pairingQR(page)).toBeVisible();
      expect(await pairingLink(page).evaluate((element) => getComputedStyle(element).fontSize)).toBe(`${12 * scale / 100}px`);
      expect(await pairingLink(page).evaluate((element) => element.scrollHeight <= element.clientHeight)).toBe(true);
      await capture('waiting', pairingLink(page), [pairingQR(page), pairingLink(page)]);
      await page.keyboard.press('Tab');
      await expect(page.getByRole('button', { name: 'Copy pairing link' })).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(cancelButton(page)).toBeFocused();
      await page.clock.fastForward(121_000);
      await expect(connectionError(page)).toBeVisible();
      await capture('error', remoteButton(page));

      const uri = await startClient(page, fixture);
      fixture.pair(uri);
      await expect(connected(page)).toContainText(signerPubkey);
      await capture('connected', connected(page));
      await page.keyboard.press('Tab');
      await expect(page.getByRole('button', { name: 'Copy signer fingerprint' })).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(page.getByRole('button', { name: 'Disconnect' })).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(remoteButton(page)).toBeFocused();
      await expect.poll(() => allClosed(fixture)).toBe(true);
    });
  }
}
