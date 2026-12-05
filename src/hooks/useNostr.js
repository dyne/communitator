// @ts-check
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { verifyEvent } from 'nostr-tools';
import { buildKind10002, buildKind10050, buildKind10063, canonicalizeEndpoint, canonicalizeTemplate, publicationDestinations } from '../utils/templates.js';

/** @typedef {import('../types/operation-result').CanonicalTemplate} CanonicalTemplate */
/** @typedef {import('../types/operation-result').DestinationInput} DestinationInput */
/** @typedef {import('../types/operation-result').NostrSession} NostrSession */
/** @typedef {import('../types/operation-result').OperationEventResult} OperationEventResult */
/** @typedef {import('../types/operation-result').OperationResult} OperationResult */
/** @typedef {import('../types/operation-result').RelayPublisher} RelayPublisher */
/** @typedef {import('../types/operation-result').RelayResult} RelayResult */
/** @typedef {import('../types/operation-result').SignedNostrEvent} SignedNostrEvent */
/** @typedef {import('../types/operation-result').SignerAdapter} SignerAdapter */
/** @typedef {import('../types/operation-result').SignerState} SignerState */
/** @typedef {import('../types/operation-result').SignerStatus} SignerStatus */
/** @typedef {import('../types/operation-result').TransportResult} TransportResult */
/** @typedef {import('../types/operation-result').UnsignedNostrEvent} UnsignedNostrEvent */
/** @typedef {{ WebSocketImpl?: typeof WebSocket, signal?: AbortSignal }} RelayTransportOptions */
/** @typedef {RelayTransportOptions & { publishRelay?: RelayPublisher }} RelaySetOptions */
/** @typedef {{ event: SignedNostrEvent | UnsignedNostrEvent, signer: SignerState, results: RelayResult[] }} MutableOperationEvent */
/** @typedef {Omit<OperationResult, 'retry'>} OperationSummary */
/** @typedef {{ adapter: SignerAdapter | null, controller: AbortController, identity: string | null }} SignerSession */

const PUBKEY = /^[0-9a-f]{64}$/u;
const RELAY_LIMIT = 32;
const CONCURRENCY = 4;
const RELAY_TIMEOUT = 10_000;
const MESSAGE_LIMIT = 1024;
// eslint-disable-next-line no-control-regex -- relay control characters are stripped before rendering.
const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/gu;
/** @param {unknown} value */
const safeMessage = (value) => typeof value === 'string' ? value.replace(CONTROL_CHARS, ' ').slice(0, 240) : 'Relay rejected the event.';
/** @param {unknown} value */
const publicKey = (value) => typeof value === 'string' && PUBKEY.test(value) ? value : null;
/** Fail closed: a signer may only return the exact reviewed event for the connected identity. */
/** @param {UnsignedNostrEvent} unsigned @param {unknown} signed @param {string} identity @returns {SignedNostrEvent} */
export const verifySignedEvent = (unsigned, signed, identity) => {
  if (!signed || typeof signed !== 'object') throw new Error('The signer returned an invalid event.');
  const { id, sig, pubkey, kind, created_at, content, tags } = /** @type {Record<string, unknown>} */ (signed);
  if (typeof id !== 'string' || typeof sig !== 'string' || pubkey !== identity
    || kind !== unsigned.kind || created_at !== unsigned.created_at || content !== unsigned.content
    || JSON.stringify(tags) !== JSON.stringify(unsigned.tags)) throw new Error('The signer returned an invalid event.');

  const reviewedTags = unsigned.tags.map((tag) => [...tag]);
  const event = { id, sig, pubkey, kind, created_at, content, tags: reviewedTags };
  // Verify a fresh copy so neither side's cached verification flag crosses the trust boundary.
  if (!verifyEvent({ ...event })) throw new Error('The signer returned an invalid event.');
  return Object.freeze({ ...event, tags: Object.freeze(reviewedTags.map((tag) => Object.freeze(tag))) });
};

/** A bounded one-event-per-destination transport with a single terminal result. */
/** @param {string} url @param {SignedNostrEvent} event @param {RelayTransportOptions} [options] @returns {Promise<TransportResult>} */
export const publishRelayEvent = (url, event, { WebSocketImpl = globalThis.WebSocket, signal } = {}) => new Promise((resolve) => {
  if (signal?.aborted) { resolve({ url, status: 'cancelled' }); return; }
  if (typeof WebSocketImpl !== 'function') { resolve({ url, status: 'network-error', error: 'Relay transport is unavailable.' }); return; }
  /** @type {WebSocket | undefined} */ let socket;
  let settled = false;
  /** @type {string | undefined} */ let notice;
  const abort = () => settle({ status: 'cancelled' });
  const timer = setTimeout(() => settle({ status: 'timeout', error: 'Relay timed out.' }), RELAY_TIMEOUT);
  /** @param {Omit<TransportResult, 'url'>} result */
  const settle = (result) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    if (socket) {
      socket.onopen = null;
      socket.onerror = null;
      socket.onclose = null;
      socket.onmessage = null;
    }
    try { socket?.close(); } catch { /* cleanup */ }
    resolve(Object.freeze({ url, ...result }));
  };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    const connectedSocket = new WebSocketImpl(url);
    socket = connectedSocket;
    connectedSocket.onopen = () => { try { connectedSocket.send(JSON.stringify(['EVENT', event])); } catch { settle({ status: 'network-error', error: 'Relay send failed.' }); } };
    connectedSocket.onerror = () => settle({ status: 'network-error', error: 'Relay connection failed.' });
    connectedSocket.onclose = (closeEvent) => { if (!settled) settle({ status: 'network-error', error: safeMessage(closeEvent?.reason || notice || 'Relay closed the connection.') }); };
    connectedSocket.onmessage = ({ data }) => { if (typeof data !== 'string' || data.length > MESSAGE_LIMIT) return; try { const message = JSON.parse(data); if (!Array.isArray(message)) return; if (message[0] === 'NOTICE') { notice = safeMessage(message[1]); return; } if (message[0] === 'OK' && message[1] === event.id && typeof message[2] === 'boolean') settle(message[2] ? { status: 'accepted' } : { status: 'rejected', error: safeMessage(message[3]) }); } catch { /* malformed frame */ } };
  } catch { settle({ status: 'network-error', error: 'Relay setup failed.' }); }
});

/** Shares the operation-wide connection cap across every event kind. */
/** @param {RelayTransportOptions} [options] @returns {RelayPublisher} */
export const createRelayQueue = (options = {}) => {
  /** @type {Array<{ url: string, event: SignedNostrEvent, resolve: (value: TransportResult) => void }>} */
  const queued = []; let active = 0;
  const drain = () => {
    while (active < CONCURRENCY && queued.length) {
      const item = queued.shift();
      if (!item) break;
      const { url, event, resolve } = item;
      active += 1;
      publishRelayEvent(url, event, options).then(resolve).finally(() => { active -= 1; drain(); });
    }
  };
  /** @type {RelayPublisher} */
  const publish = (url, event) => new Promise((resolve) => { queued.push({ url, event, resolve }); drain(); });
  return publish;
};

/** @param {SignedNostrEvent} event @param {readonly (string | DestinationInput)[]} destinations @param {RelaySetOptions} [options] @returns {Promise<readonly RelayResult[]>} */
export const publishRelaySet = async (event, destinations, options = {}) => {
  /** @type {Map<string, { url: string, blast: boolean, template: boolean }>} */
  const requested = new Map();
  destinations.forEach((destination) => {
    const value = typeof destination === 'string' ? { url: destination } : destination;
    try {
      const url = canonicalizeEndpoint(value?.url, 'relay');
      const existing = requested.get(url) ?? { url, blast: false, template: false };
      requested.set(url, { ...existing, blast: existing.blast || value?.blast === true, template: existing.template || value?.template === true });
    } catch { /* Canonical template and callers provide validated endpoints. */ }
  });
  const requestedDestinations = [...requested.values()];
  const overflow = requestedDestinations.slice(RELAY_LIMIT).map((destination) => Object.freeze({ ...destination, status: 'rejected', error: 'Relay destination limit exceeded.' }));
  const { publishRelay, ...transportOptions } = options;
  const urls = requestedDestinations.slice(0, RELAY_LIMIT); /** @type {RelayResult[]} */ const results = new Array(urls.length); let next = 0;
  const worker = async () => { while (next < urls.length) { const index = next++; const destination = urls[index]; const result = await (publishRelay ? publishRelay(destination.url, event) : publishRelayEvent(destination.url, event, transportOptions)); results[index] = Object.freeze({ ...result, ...destination }); } };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, urls.length) }, worker));
  return Object.freeze([...results, ...overflow]);
};
const signerMessage = 'The signer declined or failed to sign this event.';
/** @type {SignerState} */
const signedState = Object.freeze({ status: 'signed' });
/** @param {SignerStatus} status @param {string} [error] @returns {SignerState} */
const signerState = (status, error) => Object.freeze({ status, ...(error ? { error } : {}) });
/** @template T @param {Promise<T>} response @param {AbortSignal} signal @returns {Promise<T>} */
const waitForSigner = (response, signal) => new Promise((resolve, reject) => {
  let settled = false;
  /** @param {T} value */
  const finishResolve = (value) => { if (settled) return; settled = true; signal.removeEventListener('abort', abort); resolve(value); };
  /** @param {unknown} reason */
  const finishReject = (reason) => { if (settled) return; settled = true; signal.removeEventListener('abort', abort); reject(reason); };
  const abort = () => finishReject(new Error('Signer request cancelled.'));
  if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true });
  Promise.resolve(response).then(finishResolve, finishReject);
});
/** @param {readonly MutableOperationEvent[]} events @returns {readonly OperationEventResult[]} */
const freezeOperationEvents = (events) => Object.freeze(events.map(({ event, signer, results }) => Object.freeze({ event, signer, results: Object.freeze(results) })));
/** @param {readonly MutableOperationEvent[]} events @returns {OperationSummary} */
const summarize = (events) => {
  const frozenEvents = freezeOperationEvents(events);
  const completed = frozenEvents.filter(({ signer, results }) => signer.status === 'signed' && results.some(({ status }) => status === 'accepted')).length;
  const cancelled = frozenEvents.some(({ signer, results }) => signer.status === 'cancelled' || results.some(({ status }) => status === 'cancelled'));
  return { status: completed === frozenEvents.length ? 'complete' : completed ? 'partial' : cancelled ? 'cancelled' : 'failed', events: frozenEvents, completed };
};

/** @returns {NostrSession} */
export const useNostr = () => {
  const [pubkey, setPubkey] = useState(/** @type {string | null} */ (null));
  const [error, setError] = useState(/** @type {string | null} */ (null));
  const [isConnecting, setIsConnecting] = useState(false);
  const sessionRef = useRef(/** @type {SignerSession | null} */ (null));
  const activeOperation = useRef(/** @type {AbortController | null} */ (null));
  const operationVersion = useRef(0);

  const cancelOperation = useCallback(() => { operationVersion.current += 1; activeOperation.current?.abort(); }, []);
  const endSession = useCallback(() => {
    const session = sessionRef.current;
    sessionRef.current = null;
    cancelOperation();
    if (!session) return;
    const adapter = session.adapter;
    session.adapter = null;
    session.controller.abort();
    try { adapter?.close?.(); } catch { /* Cleanup must leave the session revoked. */ }
  }, [cancelOperation]);
  const disconnect = useCallback(() => {
    endSession();
    setPubkey(null);
    setError(null);
    setIsConnecting(false);
  }, [endSession]);
  useLayoutEffect(() => {
    window.addEventListener('pagehide', disconnect);
    return () => {
      window.removeEventListener('pagehide', disconnect);
      endSession();
    };
  }, [disconnect, endSession]);
  const cancelConnection = useCallback(() => {
    if (sessionRef.current?.identity === null) disconnect();
  }, [disconnect]);

  const connect = useCallback(/** @param {SignerAdapter | null} adapter */ async (adapter) => {
    disconnect();
    const message = 'Unable to connect the signer.';
    if (!adapter) {
      setError(message);
      throw new Error(message);
    }

    const boundAdapter = {
      getPublicKey: adapter.getPublicKey.bind(adapter),
      signEvent: adapter.signEvent.bind(adapter),
      isCurrent: adapter.isCurrent?.bind(adapter),
      close: adapter.close?.bind(adapter),
    };
    const controller = new AbortController();
    /** @type {SignerSession} */
    const session = { adapter: boundAdapter, controller, identity: null };
    sessionRef.current = session;
    setIsConnecting(true);
    try {
      const identity = publicKey(await waitForSigner(boundAdapter.getPublicKey(controller.signal), controller.signal));
      if (!identity || sessionRef.current !== session || boundAdapter.isCurrent?.() === false) throw new Error(message);
      session.identity = identity;
      setPubkey(identity);
      setIsConnecting(false);
      return identity;
    } catch {
      if (sessionRef.current === session) {
        disconnect();
        setError(message);
      }
      throw new Error(message);
    }
  }, [disconnect]);

  const applyTemplate = useCallback(/** @param {CanonicalTemplate} input @returns {Promise<OperationResult>} */ async (input) => {
    const session = sessionRef.current;
    const identity = session?.identity;
    if (!session || !identity || !session.adapter) throw new Error('Please connect your Nostr signer first.');
    const operation = operationVersion.current + 1; operationVersion.current = operation;
    const template = canonicalizeTemplate(input); const createdAt = Math.floor(Date.now() / 1000);
    const controller = new AbortController(); activeOperation.current?.abort(); activeOperation.current = controller;
    const revokeChangedSigner = () => {
      disconnect();
      setError('The signer changed. Connect again to continue.');
    };
    /** @param {AbortSignal} signal */
    const isCurrent = (signal) => {
      if (signal.aborted || sessionRef.current !== session || operationVersion.current !== operation) return false;
      if (session.adapter?.isCurrent?.() !== false) return true;
      revokeChangedSigner();
      return false;
    };
    /** @param {AbortSignal} signal */
    const confirmsIdentity = async (signal) => {
      const adapter = session.adapter;
      if (!adapter || !isCurrent(signal)) return false;
      try {
        const currentIdentity = await waitForSigner(adapter.getPublicKey(signal), signal);
        if (!isCurrent(signal)) return false;
        if (currentIdentity === identity) return true;
      } catch {
        if (!isCurrent(signal)) return false;
      }
      revokeChangedSigner();
      return false;
    };
    const unsigned = /** @type {UnsignedNostrEvent[]} */ ([[template.relays.length, buildKind10002], [template.blossomServers.length, buildKind10063], [template.dmRelays.length, buildKind10050]].filter(([count]) => count).map(([, build]) => build(template, createdAt)));
    /** @type {MutableOperationEvent[]} */
    const signing = unsigned.map((event) => ({ event, signer: signerState('not-requested'), results: [] }));
    for (let index = 0; index < unsigned.length; index += 1) {
      const event = unsigned[index];
      const adapter = session.adapter;
      if (!adapter || !isCurrent(controller.signal)) {
        for (let remaining = index; remaining < signing.length; remaining += 1) signing[remaining] = { ...signing[remaining], signer: signerState('cancelled') };
        if (activeOperation.current === controller) activeOperation.current = null;
        return Object.freeze(summarize(signing));
      }
      try {
        const signingCopy = { ...event, tags: event.tags.map((tag) => [...tag]) };
        const nextSigned = await waitForSigner(adapter.signEvent(signingCopy, controller.signal), controller.signal);
        if (!isCurrent(controller.signal) || (nextSigned?.pubkey !== identity && !await confirmsIdentity(controller.signal))) {
          for (let remaining = index; remaining < signing.length; remaining += 1) signing[remaining] = { ...signing[remaining], signer: signerState('cancelled') };
          if (activeOperation.current === controller) activeOperation.current = null;
          return Object.freeze(summarize(signing));
        }
        signing[index] = { event: verifySignedEvent(event, nextSigned, identity), signer: signedState, results: [] };
      } catch {
        const cancelled = !isCurrent(controller.signal);
        signing[index] = { ...signing[index], signer: signerState(cancelled ? 'cancelled' : 'rejected', cancelled ? undefined : signerMessage) };
        for (let remaining = index + 1; remaining < signing.length; remaining += 1) signing[remaining] = { ...signing[remaining], signer: signerState(cancelled ? 'cancelled' : 'not-requested') };
        if (activeOperation.current === controller) activeOperation.current = null;
        return Object.freeze(summarize(signing));
      }
    }
    if (!await confirmsIdentity(controller.signal) || !isCurrent(controller.signal)) {
      const cancelled = signing.map((entry) => ({ ...entry, signer: signerState('cancelled') }));
      if (activeOperation.current === controller) activeOperation.current = null;
      return Object.freeze(summarize(cancelled));
    }
    const destinations = publicationDestinations(template);
    const verifiedSigning = /** @type {Array<{ event: SignedNostrEvent, signer: SignerState, results: RelayResult[] }>} */ (signing);
    /** @param {AbortSignal} signal @returns {Promise<MutableOperationEvent[]>} */
    const publishEvents = async (signal) => { const publishRelay = createRelayQueue({ signal }); return Promise.all(verifiedSigning.map(async ({ event, signer }) => ({ event, signer, results: [...await publishRelaySet(event, destinations, { signal, publishRelay })] }))); };
    /** @param {readonly MutableOperationEvent[]} currentEvents @returns {OperationResult} */
    const makeResult = (currentEvents) => {
      const summary = summarize(currentEvents);
      if (summary.status === 'complete' || summary.status === 'cancelled') return Object.freeze(summary);
      const retry = async () => {
        if (!isCurrent(session.controller.signal) || !Object.isFrozen(template) || !Object.isFrozen(destinations) || currentEvents.some(({ event }) => !Object.isFrozen(event))) throw new Error('Retry is no longer valid.');
        const retryController = new AbortController(); activeOperation.current?.abort(); activeOperation.current = retryController;
        try {
          if (!await confirmsIdentity(retryController.signal) || !isCurrent(retryController.signal)) retryController.abort();
          const publishRelay = createRelayQueue({ signal: retryController.signal });
          const retried = await Promise.all(currentEvents.map(async ({ event, signer, results }) => {
            if (!('id' in event)) throw new Error('Retry is no longer valid.');
            const failedDestinations = results.filter(({ status }) => status !== 'accepted').map(({ url, blast, template: templateSource }) => ({ url, blast, template: templateSource }));
            if (!failedDestinations.length) return { event, signer, results };
            const retryResults = await publishRelaySet(event, failedDestinations, { signal: retryController.signal, publishRelay });
            const replacements = new Map(retryResults.map((result) => [result.url, result]));
            return { event, signer, results: results.map((result) => result.status === 'accepted' ? result : replacements.get(result.url) ?? result) };
          }));
          return makeResult(retried);
        } finally { if (activeOperation.current === retryController) activeOperation.current = null; }
      };
      return Object.freeze({ ...summary, retry });
    };
    try { return makeResult(await publishEvents(controller.signal)); }
    finally { if (activeOperation.current === controller) activeOperation.current = null; }
  }, [disconnect]);
  return { pubkey, isConnected: Boolean(pubkey), error, isConnecting, connect, disconnect, cancelConnection, cancelOperation, applyTemplate };
};
export default useNostr;
