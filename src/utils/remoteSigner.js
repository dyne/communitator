// @ts-check
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools';
import { createNostrConnectURI } from 'nostr-tools/nip46';
import { decrypt, encrypt, getConversationKey } from 'nostr-tools/nip44';
import { canonicalizeEndpoint, TEMPLATE_LIMITS } from './templates.js';

/** @typedef {import('nostr-tools').Event} NostrEvent */
/** @typedef {import('nostr-tools/nip46').BunkerPointer} BunkerPointer */
/** @typedef {import('../types/operation-result').SignerAdapter} SignerAdapter */
/** @typedef {import('../types/operation-result').CanonicalTemplate} CanonicalTemplate */
/** @typedef {{ href: string, host: string }} AuthChallenge */
/** @typedef {{ event?: NostrEvent, id?: string, challenge: boolean, finish: (error?: Error, value?: string) => void, waitForAuth: () => void }} PendingRequest */

const BOOTSTRAP_RELAYS = ['wss://relay.dyne.org', 'wss://basspistol.org', 'wss://relay.ditto.pub'];
const RPC_KIND = 24133;
const PAIRING_TIMEOUT = 120_000;
const AUTH_TIMEOUT = 120_000;
const REQUEST_TIMEOUT = 15_000;
const SWITCH_TIMEOUT = 5_000;
const SOCKET_TIMEOUT = 5_000;
const MAX_FRAME = 100_000;
const PUBKEY = /^[0-9a-f]{64}$/u;
// eslint-disable-next-line no-control-regex -- these characters are rejected before URL parsing.
const CONTROL_CHARS = /[\u0000-\u0020\u007F-\u009F\u200E\u200F\u202A-\u202E\u2066-\u2069]/u;
const failure = () => new Error('Remote signer request failed.');
const cancelled = () => new Error('Remote signer request cancelled.');

/** @param {unknown} values @returns {string[]} */
function secureRelays(values) {
  if (!Array.isArray(values) || !values.length || values.length > TEMPLATE_LIMITS.relays) throw failure();
  return [...new Set(values.map((value) => {
    if (typeof value !== 'string' || !/^wss:\/\//iu.test(value) || CONTROL_CHARS.test(value) || value.includes('#')) throw failure();
    return canonicalizeEndpoint(value, 'relay');
  }))];
}

/** @param {string} input @returns {BunkerPointer | null} */
function parseInvite(input) {
  const uri = input.trim();
  if (uri.length > 16_384 || !/^bunker:\/\/[0-9a-f]{64}\?/u.test(uri) || CONTROL_CHARS.test(uri) || uri.includes('#')) return null;
  try {
    const { hostname, searchParams } = new URL(uri);
    if (!PUBKEY.test(hostname) || searchParams.getAll('secret').length > 1) return null;
    return { pubkey: hostname, relays: secureRelays(searchParams.getAll('relay')), secret: searchParams.get('secret') };
  } catch { return null; }
}

/** @param {unknown} input @returns {AuthChallenge} */
function parseAuthChallenge(input) {
  if (typeof input !== 'string' || input.length > TEMPLATE_LIMITS.url || !/^https:\/\//iu.test(input) || CONTROL_CHARS.test(input)) throw failure();
  const url = new URL(input);
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) throw failure();
  return { href: url.href, host: url.host };
}

/** @param {CanonicalTemplate} template */
function requestedPermissions(template) {
  return [
    ...(template.relays.length ? ['sign_event:10002'] : []),
    ...(template.blossomServers.length ? ['sign_event:10063'] : []),
    ...(template.dmRelays.length ? ['sign_event:10050'] : []),
  ];
}

/**
 * One disposable NIP-46 client. The application owns the relay and request
 * lifetimes so it can validate relay changes before connecting and cancel waits.
 * @param {CanonicalTemplate} template
 * @param {(challenge: AuthChallenge | null) => void} onAuth
 * @param {string} [bunkerInvite]
 * @returns {{ adapter: SignerAdapter, uri: string } | null}
 */
export function createRemoteSigner(template, onAuth, bunkerInvite) {
  const invite = bunkerInvite === undefined ? null : parseInvite(bunkerInvite);
  if (bunkerInvite !== undefined && !invite) return null;

  const key = generateSecretKey();
  const clientPubkey = getPublicKey(key);
  const permissions = requestedPermissions(template);
  let secret = invite ? invite.secret : Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
  const uri = invite ? '' : createNostrConnectURI({ clientPubkey, secret: /** @type {string} */ (secret), relays: BOOTSTRAP_RELAYS, perms: permissions, name: 'Communitator' });
  let relays = invite ? invite.relays : secureRelays(BOOTSTRAP_RELAYS);
  let bunkerPubkey = invite?.pubkey ?? null;
  // The parsed invite only contributes its public routing data after this point.
  if (invite) invite.secret = null;
  let conversationKey = /** @type {Uint8Array | undefined} */ (undefined);
  let paired = false;
  let closed = false;
  let pending = /** @type {PendingRequest | null} */ (null);
  /** @type {Map<string, { socket: WebSocket, close: () => void, sent: string | null }>} */
  const sockets = new Map();

  const closeSockets = () => {
    for (const relay of sockets.values()) relay.close();
    sockets.clear();
  };
  const close = () => {
    if (closed) return;
    closed = true;
    pending?.finish(cancelled());
    closeSockets();
    key.fill(0);
    conversationKey?.fill(0);
    conversationKey = undefined;
    secret = null;
  };

  /** @param {unknown} candidate */
  function receiveEvent(candidate) {
    const request = pending;
    if (!request || !candidate || typeof candidate !== 'object') return;
    const event = /** @type {NostrEvent} */ (candidate);
    if (event.kind !== RPC_KIND || typeof event.pubkey !== 'string' || !PUBKEY.test(event.pubkey) || (bunkerPubkey && event.pubkey !== bunkerPubkey)) return;
    if (!Array.isArray(event.tags) || !event.tags.some((tag) => Array.isArray(tag) && tag[0] === 'p' && tag[1] === clientPubkey)) return;

    let response;
    let temporaryKey;
    try {
      if (!verifyEvent(event)) return;
      const decryptionKey = conversationKey ?? (temporaryKey = getConversationKey(key, event.pubkey));
      response = JSON.parse(decrypt(event.content, decryptionKey));
    } catch { return; }
    finally { temporaryKey?.fill(0); }
    if (!response || typeof response !== 'object' || typeof response.id !== 'string' || !response.id) return;

    if (!request.id) {
      if (response.error != null || response.result !== secret) return;
      bunkerPubkey = event.pubkey;
      request.finish(undefined, response.result);
      return;
    }
    if (response.id !== request.id) return;
    if (response.result === 'auth_url') {
      if (request.challenge) return;
      try {
        const challenge = parseAuthChallenge(response.error);
        request.waitForAuth();
        onAuth(challenge);
      } catch { request.finish(failure()); }
      return;
    }
    if (response.error != null || typeof response.result !== 'string') request.finish(failure());
    else request.finish(undefined, response.result);
  }

  /** @param {string} url */
  function openSocket(url) {
    let socket;
    try { socket = new WebSocket(url); } catch { return; }
    const subscription = 'signer';
    const disconnectRelay = () => {
      relay.close();
      sockets.delete(url);
      if (!sockets.size) pending?.finish(failure());
    };
    const timer = setTimeout(disconnectRelay, SOCKET_TIMEOUT);
    const relay = {
      socket,
      sent: /** @type {string | null} */ (null),
      close() {
        clearTimeout(timer);
        socket.onopen = null;
        socket.onmessage = null;
        socket.onclose = null;
        socket.onerror = null;
        try { if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(['CLOSE', subscription])); } catch { /* The socket is already closing. */ }
        try { socket.close(); } catch { /* The socket is already closed. */ }
      },
    };
    sockets.set(url, relay);
    socket.onopen = () => {
      clearTimeout(timer);
      try {
        socket.send(JSON.stringify(['REQ', subscription, {
          kinds: [RPC_KIND], '#p': [clientPubkey], limit: 0, ...(bunkerPubkey && { authors: [bunkerPubkey] }),
        }]));
        sendPending(relay);
      } catch { disconnectRelay(); }
    };
    socket.onclose = disconnectRelay;
    socket.onerror = disconnectRelay;
    socket.onmessage = ({ data }) => {
      if (typeof data !== 'string' || data.length > MAX_FRAME) return;
      let frame;
      try { frame = JSON.parse(data); } catch { return; }
      if (!Array.isArray(frame)) return;
      if (frame[0] === 'EVENT' && frame[1] === subscription) receiveEvent(frame[2]);
      if (frame[0] === 'CLOSED' && frame[1] === subscription) disconnectRelay();
    };
  }

  /** @param {{socket: WebSocket, sent: string | null}} relay */
  function sendPending(relay) {
    const event = pending?.event;
    if (!event || relay.socket.readyState !== WebSocket.OPEN || relay.sent === event.id) return;
    relay.socket.send(JSON.stringify(['EVENT', event]));
    relay.sent = event.id;
  }

  /** @param {AbortSignal} signal @param {number} timeout @param {{ event: NostrEvent, id: string }} [message] @returns {Promise<string>} */
  function wait(signal, timeout, message) {
    signal.throwIfAborted();
    if (closed || pending) throw failure();
    return new Promise((resolve, reject) => {
      const request = /** @type {PendingRequest} */ ({
        ...message,
        challenge: false,
        finish(error, value) {
          if (pending !== request) return;
          pending = null;
          clearTimeout(timer);
          signal.removeEventListener('abort', abort);
          if (request.challenge) onAuth(null);
          if (error) {
            // End the transport for a cancelled/failed request. A paired signer
            // can open fresh sockets for a later explicit application.
            closeSockets();
            reject(error);
          } else resolve(/** @type {string} */ (value));
        },
        waitForAuth() {
          request.challenge = true;
          clearTimeout(timer);
          timer = setTimeout(expire, AUTH_TIMEOUT);
        },
      });
      const abort = () => request.finish(cancelled());
      const expire = () => request.finish(failure());
      let timer = setTimeout(expire, timeout);
      pending = request;
      signal.addEventListener('abort', abort, { once: true });

      if (!sockets.size) relays.forEach(openSocket);
      if (!sockets.size) { request.finish(failure()); return; }
      for (const relay of sockets.values()) {
        try { sendPending(relay); } catch { /* The other destinations or the timeout settle this request. */ }
      }
    });
  }

  /** @param {string} method @param {string[]} params @param {AbortSignal} signal @param {number} [timeout] */
  function rpc(method, params, signal, timeout = REQUEST_TIMEOUT) {
    if (closed || !bunkerPubkey || !conversationKey) throw failure();
    const id = crypto.randomUUID();
    const event = finalizeEvent({
      kind: RPC_KIND,
      tags: [['p', bunkerPubkey]],
      content: encrypt(JSON.stringify({ id, method, params }), conversationKey),
      created_at: Math.floor(Date.now() / 1000),
    }, key);
    return wait(signal, timeout, { event, id });
  }

  /** @param {AbortSignal} signal */
  async function switchRelays(signal) {
    let response;
    try { response = await rpc('switch_relays', [], signal, SWITCH_TIMEOUT); }
    catch { signal.throwIfAborted(); return; } // Older signers can omit this method.
    const updated = JSON.parse(response);
    if (updated === null) return;
    const updatedRelays = secureRelays(updated);
    if (updatedRelays.length === relays.length && updatedRelays.every((url) => relays.includes(url))) return;
    closeSockets();
    relays = updatedRelays;
  }

  /** @type {SignerAdapter} */
  const adapter = {
    async getPublicKey(signal) {
      if (paired) return rpc('get_public_key', [], signal);
      try {
        if (!bunkerPubkey) await wait(signal, PAIRING_TIMEOUT);
        signal.throwIfAborted();
        if (closed || !bunkerPubkey) throw failure();
        conversationKey = getConversationKey(key, bunkerPubkey);
        if (invite) {
          const result = await rpc('connect', [bunkerPubkey, secret ?? '', permissions.join(','), JSON.stringify({ name: 'Communitator' })], signal);
          if (result !== 'ack' && (!secret || result !== secret)) throw failure();
        }
        secret = null;
        await switchRelays(signal);
        const identity = await rpc('get_public_key', [], signal);
        if (!PUBKEY.test(identity)) throw failure();
        paired = true;
        return identity;
      } catch { close(); throw failure(); }
    },
    async signEvent(event, signal) {
      if (!paired) throw failure();
      try { return JSON.parse(await rpc('sign_event', [JSON.stringify(event)], signal)); }
      catch { throw failure(); }
    },
    isCurrent: () => !closed,
    close,
  };
  return { adapter, uri };
}
