// @ts-check

/** @returns {import('../types/operation-result').SignerAdapter | null} */
export function createExtensionSigner() {
  const extension = window.nostr;
  const getPublicKey = extension?.getPublicKey;
  const signEvent = extension?.signEvent;
  if (!extension || typeof getPublicKey !== 'function' || typeof signEvent !== 'function') return null;

  return {
    getPublicKey: getPublicKey.bind(extension),
    signEvent: (event) => signEvent.call(extension, event),
    isCurrent: () => window.nostr === extension
      && extension.getPublicKey === getPublicKey && extension.signEvent === signEvent,
  };
}
