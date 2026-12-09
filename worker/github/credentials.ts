// ワークスペースごとの GitHub トークンと Webhook の secret の暗号化。
// 鍵は Worker の secret GITHUB_TOKEN_KEY（base64 の 32 バイト）。AES-GCM 256、IV は 12 バイトの乱数、
// AAD はワークスペース ID（別のワークスペースの行へ暗号文を写しても復号できない）。
// ブラウザ内デモからも読み込まれるため、WebCrypto だけを使う。平文・鍵は例外の文言にも出さない。

/** 鍵の版。鍵を入れ替えるときに上げる（今は 1 つだけ） */
export const GITHUB_KEY_VERSION = 1;

export class GitHubKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitHubKeyError";
  }
}

export interface EncryptedSecret {
  /** base64 */
  ciphertext: string;
  /** base64 */
  iv: string;
}

interface KeyEnv {
  GITHUB_TOKEN_KEY?: string;
}

/** 暗号化の鍵が設定されているか（中身の正しさは使うときに確かめる） */
export function githubKeyConfigured(env: KeyEnv): boolean {
  return Boolean(env.GITHUB_TOKEN_KEY?.trim());
}

export async function encryptSecret(env: KeyEnv, workspaceId: string, plain: string): Promise<EncryptedSecret> {
  const key = await importKey(env, "encrypt");
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(workspaceId) },
    key,
    new TextEncoder().encode(plain),
  );
  return { ciphertext: toBase64(new Uint8Array(sealed)), iv: toBase64(iv) };
}

export async function decryptSecret(env: KeyEnv, workspaceId: string, ciphertext: string, iv: string): Promise<string> {
  const key = await importKey(env, "decrypt");
  try {
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64(iv), additionalData: new TextEncoder().encode(workspaceId) },
      key,
      fromBase64(ciphertext),
    );
    return new TextDecoder().decode(plain);
  } catch {
    throw new GitHubKeyError("GitHub の秘密を復号できませんでした（鍵かワークスペースが違います）");
  }
}

async function importKey(env: KeyEnv, usage: "encrypt" | "decrypt"): Promise<CryptoKey> {
  const raw = env.GITHUB_TOKEN_KEY?.trim();
  if (!raw) throw new GitHubKeyError("暗号化の鍵が設定されていません");
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = fromBase64(raw);
  } catch {
    throw new GitHubKeyError("暗号化の鍵が正しくありません（base64 の 32 バイトにしてください）");
  }
  if (bytes.length !== 32) throw new GitHubKeyError("暗号化の鍵が正しくありません（base64 の 32 バイトにしてください）");
  return crypto.subtle.importKey("raw", bytes, { name: "AES-GCM" }, false, [usage]);
}

/** 32 バイトの乱数の hex（Webhook の secret） */
export function randomHex32(): string {
  return [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}
