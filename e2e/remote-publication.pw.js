import { expect, test } from '@playwright/test';
import { writeFile } from 'node:fs/promises';
import { finalizeEvent, verifyEvent } from 'nostr-tools';
import { encodeTemplate } from '../src/utils/templates.js';
import { bunkerInvite, expectedBootstrap, fixtureBunkerRelay, mockRemoteSigner, signerPubkey, signingKey } from './fixtures/remote-signer.js';

test.use({ trace: 'off' }); // The waiting screen contains a generated pairing credential.

const template = {
  name: 'Remote signer publication fixture',
  description: '',
  relays: [
    { url: 'wss://publish.fixture.example/', read: true, write: true },
    { url: 'wss://write.fixture.example/', read: false, write: true },
  ],
  blossomServers: [{ url: 'https://media.fixture.example/' }],
  dmRelays: [{ url: 'wss://inbox.fixture.example/' }],
};
const fixturePath = `/#/apply/${encodeTemplate(template)}`;
const reviewedTags = new Map([
  [10002, [['r', 'wss://publish.fixture.example/'], ['r', 'wss://write.fixture.example/', 'write']]],
  [10063, [['server', 'https://media.fixture.example/']]],
  [10050, [['relay', 'wss://inbox.fixture.example/']]],
]);
const applyAction = (page) => page.getByRole('button', { name: 'Apply template and publish reviewed events' });
const cancelAction = (page) => page.getByRole('button', { name: 'Cancel application' });
const connected = (page) => page.getByText('Connected signer:', { exact: false });
const result = (page, heading) => page.getByRole('region', { name: heading });
const approval = (page) => page.getByRole('link', { name: /Continue authentication/ });
const settingsRequest = (entry) => JSON.parse(entry.params[0]);
const sign = (entry) => finalizeEvent(settingsRequest(entry), signingKey);

async function observeAssets(page, baseURL) {
  const origin = new URL(baseURL).origin;
  const requestTypes = new Set();
  const policyViolations = [];
  let blockedRequests = 0;
  await page.route('**/*', (route) => {
    if (new URL(route.request().url()).origin !== origin) {
      blockedRequests += 1;
      return route.abort();
    }
    requestTypes.add(route.request().resourceType());
    return route.continue();
  });
  await page.exposeFunction('recordPublicationPolicyViolation', (directive) => policyViolations.push(directive));
  await page.addInitScript(() => document.addEventListener('securitypolicyviolation', ({ effectiveDirective }) => {
    void window.recordPublicationPolicyViolation(effectiveDirective);
  }));
  return () => ({ requestTypes: [...requestTypes].sort(), blockedRequests, policyViolations });
}

async function publicationFixture(page, options) {
  const published = [];
  const fixture = await mockRemoteSigner(page, {
    ...options,
    publication: ({ url, event, socket }) => {
      published.push({ url, event });
      socket.send(JSON.stringify(['OK', event.id, true, 'fixture accepted']));
    },
  });
  return { ...fixture, published, signRequests: () => fixture.requests.filter(({ method }) => method === 'sign_event') };
}

async function openRemote(page) {
  await page.goto(fixturePath);
  await expect(applyAction(page)).toHaveCount(0);
  await page.getByRole('button', { name: 'Connect with remote signer' }).press('Enter');
}

async function pairBunker(page) {
  await openRemote(page);
  const invite = page.getByLabel('Bunker invite link');
  await invite.fill(bunkerInvite());
  await invite.press('Enter');
  await expect(connected(page)).toContainText(signerPubkey);
}

test('publishes the three reviewed kinds after Apply with one bootstrap relay unavailable', async ({ page, baseURL }, testInfo) => {
  const assets = await observeAssets(page, baseURL);
  const bootstrap = expectedBootstrap.map((url) => new URL(url).href);
  const fixture = await publicationFixture(page, {
    unavailable: [bootstrap[0]],
    respond: (entry) => {
      if (entry.method !== 'sign_event') return false;
      entry.reply(JSON.stringify({ ...sign(entry), transport_trace: 'fixture-only metadata' }));
      return true;
    },
  });
  await openRemote(page);
  expect(fixture.sockets).toHaveLength(0);
  const destinations = await page.getByRole('region', { name: 'Publication destinations' }).locator('code').allTextContents();
  const reviewedDestinations = [...new Set(destinations)].sort();
  expect(reviewedDestinations).toEqual(expect.arrayContaining([template.relays[0].url, template.relays[1].url, bootstrap[2]]));
  expect(reviewedDestinations).not.toContain(bootstrap[0]);
  expect(reviewedDestinations).not.toContain(bootstrap[1]);

  await page.getByRole('button', { name: 'Generate pairing link' }).press('Enter');
  const uri = new URL(await page.getByLabel('Remote signer pairing link').inputValue());
  expect(uri.searchParams.get('perms')).toBe('sign_event:10002,sign_event:10063,sign_event:10050');
  await expect.poll(() => fixture.sockets.filter((entry) => entry.filter?.['#p'].includes(uri.hostname)).length).toBe(2);
  expect(fixture.sockets.map(({ url }) => url).sort()).toEqual(bootstrap.toSorted());
  fixture.pair(uri);
  await expect(connected(page)).toContainText(signerPubkey);
  await expect(applyAction(page)).toBeEnabled();
  expect(fixture.signRequests()).toHaveLength(0);
  expect(fixture.published).toHaveLength(0);

  await applyAction(page).press('Enter');
  const applied = result(page, 'Template applied successfully');
  await expect(applied).toBeVisible();
  const signRequests = fixture.signRequests().map(settingsRequest);
  expect(signRequests.map(({ kind }) => kind)).toEqual([...reviewedTags.keys()]);
  expect(new Set(signRequests.map(({ created_at }) => created_at)).size).toBe(1);
  const publicationCounts = {};
  for (const [kind, tags] of reviewedTags) {
    const unsigned = signRequests.find((event) => event.kind === kind);
    expect(unsigned).toEqual({ kind, tags, content: '', created_at: expect.any(Number) });
    const deliveries = fixture.published.filter(({ event }) => event.kind === kind);
    expect(deliveries.map(({ url }) => url).sort()).toEqual(reviewedDestinations);
    for (const { event } of deliveries) {
      expect(Object.keys(event).sort()).toEqual(['content', 'created_at', 'id', 'kind', 'pubkey', 'sig', 'tags']);
      expect(event).toMatchObject({ ...unsigned, pubkey: signerPubkey });
      expect(verifyEvent(event)).toBe(true);
    }
    publicationCounts[kind] = deliveries.length;

    const details = applied.locator('details').filter({ hasText: `Destination results for kind ${kind}` });
    const rows = details.getByRole('listitem');
    await expect(rows).toHaveCount(reviewedDestinations.length);
    expect((await rows.locator('code').allTextContents()).sort()).toEqual(reviewedDestinations);
    await expect(rows.getByText('accepted', { exact: true })).toHaveCount(reviewedDestinations.length);
    const templateRow = rows.filter({ hasText: template.relays[0].url });
    await expect(templateRow.getByText(template.relays[0].url, { exact: true })).toBeVisible();
    await expect(templateRow.getByText('accepted', { exact: true })).toBeVisible();
    await expect(templateRow).toContainText('reviewed template');
    await expect(rows.filter({ hasText: bootstrap[2] })).toContainText('configured blast');
  }
  expect(fixture.published).toHaveLength(reviewedDestinations.length * reviewedTags.size);
  const ackText = `Accepted by ${reviewedDestinations.length} of ${reviewedDestinations.length} destinations.`;
  await expect(applied.getByText(ackText)).toHaveCount(reviewedTags.size);
  const firstDetails = applied.locator('details').first();
  await firstDetails.locator('summary').press('Enter');
  await expect(firstDetails.getByRole('listitem')).toHaveCount(0);
  await firstDetails.locator('summary').press('Space');
  await expect(firstDetails.getByRole('listitem')).toHaveCount(reviewedDestinations.length);
  const signerTraffic = new Map();
  for (const { url, event } of fixture.events) {
    const relays = signerTraffic.get(event.id) ?? [];
    relays.push(url);
    signerTraffic.set(event.id, relays);
  }
  for (const relays of signerTraffic.values()) expect(relays.toSorted()).toEqual(bootstrap.slice(1).sort());
  expect(signerTraffic.size).toBe(6); // Relay switch, two identity reads, and three signature requests.
  expect(assets()).toEqual({ requestTypes: ['document', 'image', 'script', 'stylesheet'], blockedRequests: 0, policyViolations: [] });
  await writeFile(testInfo.outputPath('remote-publication-evidence.json'), JSON.stringify({
    assets: assets(),
    signerRelayFixture: bootstrap.map((url, index) => ({ url, status: index === 0 ? 'unavailable' : 'relayed' })),
    reviewedDestinations,
    publicationCounts,
    acceptedKinds: reviewedTags.size,
  }, null, 2));
});

const rejectedSignatures = [
  ['declines the second signature', (entry) => entry.reply('', { error: 'Fixture declined request' })],
  ['changes the second signed event', (entry, event) => entry.reply(JSON.stringify(finalizeEvent({ ...event, content: 'Changed by fixture' }, signingKey)))],
  ['returns an invalid second signature', (entry) => entry.reply(JSON.stringify({ ...sign(entry), sig: '0'.repeat(128) }))],
  ['uses a different key for the second signature', (entry, event) => entry.reply(JSON.stringify(finalizeEvent(event, new Uint8Array(32).fill(42))))],
];

for (const [outcome, reply] of rejectedSignatures) {
  test(`blocks all publication when the remote signer ${outcome}`, async ({ page, baseURL }) => {
    const assets = await observeAssets(page, baseURL);
    const fixture = await publicationFixture(page, { respond: (entry) => {
      if (entry.method !== 'sign_event') return false;
      const event = settingsRequest(entry);
      if (event.kind === 10002) entry.reply(JSON.stringify(sign(entry)));
      else reply(entry, event);
      return true;
    } });
    await pairBunker(page);
    await applyAction(page).press('Enter');

    const failed = result(page, 'Template was not applied');
    await expect(failed).toBeVisible();
    await expect(failed.locator('.event-result').filter({ hasText: 'Kind 10002' })).toContainText('Signer: Signed.');
    await expect(failed.locator('.event-result').filter({ hasText: 'Kind 10063' })).toContainText('Signer: Rejected.');
    await expect(failed.locator('.event-result').filter({ hasText: 'Kind 10050' })).toContainText('Signer: Not requested.');
    expect(fixture.signRequests().map(settingsRequest).map(({ kind }) => kind)).toEqual([10002, 10063]);
    expect(fixture.published).toHaveLength(0);
    expect([...new Set(fixture.sockets.map(({ url }) => url))]).toEqual([fixtureBunkerRelay]);
    await expect(connected(page)).toContainText(signerPubkey);
    expect(assets().blockedRequests).toBe(0);
  });
}

test('ends a remote signing wait on timeout and sends nothing for the application', async ({ page, baseURL }) => {
  await observeAssets(page, baseURL);
  const fixture = await publicationFixture(page, { respond: ({ method }) => method === 'sign_event' });
  await page.clock.install();
  await pairBunker(page);
  await applyAction(page).press('Enter');
  await expect.poll(() => fixture.signRequests().length).toBe(1);
  await page.clock.fastForward(16_000);

  await expect(result(page, 'Template was not applied')).toContainText('Signer: Rejected.');
  await expect.poll(() => fixture.sockets.every(({ closed, unsubscribed }) => closed && unsubscribed)).toBe(true);
  expect(fixture.published).toHaveLength(0);
});

test('closes a cancelled signing request and ignores its signature on a fresh Apply', async ({ page, baseURL }) => {
  await observeAssets(page, baseURL);
  let held;
  let resumed;
  const authURL = 'https://approval.fixture.example/signing';
  const fixture = await publicationFixture(page, { respond: (entry) => {
    if (entry.method !== 'sign_event') return false;
    if (!held) {
      held = entry;
      entry.reply('auth_url', { error: authURL });
    } else if (!resumed) {
      resumed = entry;
      entry.reply(JSON.stringify(sign(held)), { replyId: held.id });
      // Reaching this challenge proves the browser consumed the preceding
      // stale response without settling the current request.
      entry.reply('auth_url', { error: authURL });
    } else entry.reply(JSON.stringify(sign(entry)));
    return true;
  } });

  try {
    await pairBunker(page);
    await applyAction(page).press('Enter');
    await expect(approval(page)).toBeFocused();
    expect(fixture.signRequests()).toHaveLength(1);
    await cancelAction(page).press('Enter');
    const cancelled = result(page, 'Template application cancelled');
    await expect(cancelled).toBeVisible();
    await expect(approval(page)).toHaveCount(0);
    await expect.poll(() => held.relay.closed && held.relay.unsubscribed).toBe(true);
    expect(fixture.published).toHaveLength(0);

    await cancelled.getByRole('button', { name: 'Review again' }).press('Enter');
    await applyAction(page).press('Enter');
    await expect(approval(page)).toBeVisible();
    expect(fixture.signRequests()).toHaveLength(2);
    expect(resumed.id !== held.id && resumed.relay !== held.relay).toBe(true);
    expect(fixture.published).toHaveLength(0);
    resumed.reply(JSON.stringify(sign(resumed)));

    await expect(result(page, 'Template applied successfully')).toBeVisible();
    await expect(approval(page)).toHaveCount(0);
    expect(fixture.signRequests().map(settingsRequest).map(({ kind }) => kind)).toEqual([10002, 10002, 10063, 10050]);
  } finally {
    if (await cancelAction(page).isVisible()) {
      await cancelAction(page).press('Enter');
      await expect(result(page, 'Template application cancelled')).toBeVisible();
    }
  }
});
