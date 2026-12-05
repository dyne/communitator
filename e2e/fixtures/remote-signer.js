import { expect } from '@playwright/test';
import { finalizeEvent, getPublicKey, verifyEvent } from 'nostr-tools';
import { decrypt, encrypt, getConversationKey } from 'nostr-tools/nip44';

const testKey = (value) => Uint8Array.from({ length: 32 }, (_, index) => index === 31 ? value : 0);
const bunkerKey = testKey(21);
export const signingKey = testKey(22);
const foreignKey = testKey(23);
export const bunkerPubkey = getPublicKey(bunkerKey);
export const signerPubkey = getPublicKey(signingKey);
export const expectedBootstrap = ['wss://relay.dyne.org', 'wss://basspistol.org', 'wss://relay.ditto.pub'];
export const fixtureBunkerRelay = 'wss://signer.fixture.example/';

export const bunkerInvite = (relays = [fixtureBunkerRelay], secret = 'fixture-bunker-invitation') => {
  const search = new URLSearchParams({ secret });
  relays.forEach((url) => search.append('relay', url));
  return `bunker://${bunkerPubkey}?${search}`;
};

export async function mockRemoteSigner(page, { respond, unavailable = [], publication } = {}) {
  const sockets = [];
  const requests = [];
  const events = [];
  const seen = new Set();
  const send = (relay, clientPubkey, response, { wrongAuthor = false, wrongRecipient = false, badSignature = false } = {}) => {
    const key = wrongAuthor ? foreignKey : bunkerKey;
    const content = encrypt(JSON.stringify(response), getConversationKey(key, clientPubkey));
    const event = finalizeEvent({
      kind: 24133,
      created_at: Math.floor(Date.now() / 1000),
      tags: [['p', wrongRecipient ? getPublicKey(foreignKey) : clientPubkey]],
      content,
    }, key);
    relay.socket.send(JSON.stringify(['EVENT', relay.id, badSignature ? { ...event, sig: '0'.repeat(128) } : event]));
  };

  await page.routeWebSocket('**/*', (socket) => {
    const url = socket.url();
    if (unavailable.includes(url)) {
      sockets.push({ url, closed: true });
      return socket.close({ code: 1011, reason: 'fixture unavailable' });
    }
    const relay = { socket, url, id: null, filter: null, unsubscribed: false, closed: false };
    sockets.push(relay);
    socket.onClose(() => { relay.closed = true; });
    socket.onMessage((frame) => {
      const [type, argument, filter] = JSON.parse(String(frame));
      if (type === 'REQ') {
        relay.id = argument;
        relay.filter = filter;
        socket.send(JSON.stringify(['EOSE', argument]));
      } else if (type === 'CLOSE') {
        expect(argument).toBe(relay.id);
        relay.unsubscribed = true;
      } else if (type === 'EVENT' && argument.kind === 24133) {
        const event = argument;
        expect(relay.filter?.kinds).toEqual([24133]);
        expect(relay.filter?.['#p']).toEqual([event.pubkey]);
        expect(event.tags).toEqual([['p', bunkerPubkey]]);
        expect(verifyEvent(event)).toBe(true);
        socket.send(JSON.stringify(['OK', event.id, true, 'fixture accepted']));
        events.push({ url, event });
        if (seen.has(event.id)) return;
        seen.add(event.id);

        const request = JSON.parse(decrypt(event.content, getConversationKey(bunkerKey, event.pubkey)));
        const reply = (result, options = {}) => {
          const { error, replyId = request.id, ...eventOptions } = options;
          send(relay, event.pubkey, { id: replyId, result, ...(error === undefined ? {} : { error }) }, eventOptions);
        };
        const entry = { ...request, url, reply, relay };
        requests.push(entry);
        if (respond?.(entry)) return;
        if (request.method === 'connect') reply('ack');
        if (request.method === 'switch_relays') reply('null');
        if (request.method === 'get_public_key') reply(signerPubkey);
      } else if (type === 'EVENT' && publication) {
        publication({ url, event: argument, socket });
      }
    });
  });

  const pair = (uri, { result = uri.searchParams.get('secret'), invalidJSON = false, ...eventOptions } = {}) => {
    const clientPubkey = uri.hostname;
    const relay = sockets.find((entry) => !entry.closed && entry.filter?.['#p'].includes(clientPubkey));
    expect(relay).toBeDefined();
    send(relay, clientPubkey, invalidJSON ? null : { id: 'connect-fixture', result }, eventOptions);
  };
  return { sockets, requests, events, pair };
}
