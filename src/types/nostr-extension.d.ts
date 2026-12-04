export {};

declare global {
  var nostr: import('./operation-result').ExtensionSigner | undefined;

  interface Window {
    nostr?: import('./operation-result').ExtensionSigner;
  }
}
