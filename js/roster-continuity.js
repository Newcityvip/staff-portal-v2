const encoder = new TextEncoder(), decoder = new TextDecoder();
const base64 = value => btoa(Array.from(value, n => String.fromCharCode(n)).join(""));
const bytes = value => Uint8Array.from(atob(value), c => c.charCodeAt(0));

export function draftVault(storage, principal, secret) {
  if (!/^[a-f0-9]{64}$/.test(principal) || !/^[a-f0-9]{64}$/.test(secret)) throw new Error("Invalid draft key");
  const key = crypto.subtle.importKey("raw", Uint8Array.from(secret.match(/../g), part => parseInt(part, 16)), "AES-GCM", false, ["encrypt", "decrypt"]);
  const address = scope => "spv2.roster.encrypted.v2." + principal + "." + scope;
  let queue = Promise.resolve();
  return {
    async read(scope) {
      await queue;
      const id = address(scope), stored = storage.getItem(id);
      if (!stored) return null;
      const { iv, content } = JSON.parse(stored);
      const raw = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes(iv), additionalData: encoder.encode(id) }, await key, bytes(content));
      return JSON.parse(decoder.decode(raw));
    },
    write(scope, draft) {
      const id = address(scope), value = encoder.encode(JSON.stringify(draft));
      const pending = queue.then(async () => {
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const content = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(id) }, await key, value);
        storage.setItem(id, JSON.stringify({ iv: base64(iv), content: base64(new Uint8Array(content)) }));
      });
      queue = pending.catch(() => {});
      return pending;
    }
  };
}
