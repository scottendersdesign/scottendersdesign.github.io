import { ClientEvent, createClient, Method, SyncState, type AuthDict, type MatrixClient, type MatrixError } from "matrix-js-sdk";
import { decodeRecoveryKey, OnlySignedDevicesIsolationMode, type BootstrapCrossSigningOpts } from "matrix-js-sdk/lib/crypto-api";

export interface Session { userId: string; deviceId: string; accessToken: string }

type UIAuthCallback = NonNullable<BootstrapCrossSigningOpts["authUploadDeviceSigningKeys"]>;

const SESSION_KEY = "burrow.session";
/** Set until the person confirms they have saved the recovery key they were shown. */
const UNSAVED_KEY = "burrow.recovery-unsaved";
const baseUrl = location.origin;
const deviceName = "Burrow web";

export function savedSession(): Session | null {
  return JSON.parse(localStorage.getItem(SESSION_KEY) ?? "null");
}
function remember(res: { user_id: string; device_id?: string; access_token?: string }): Session {
  const session = { userId: res.user_id, deviceId: res.device_id!, accessToken: res.access_token! };
  localStorage.setItem(SESSION_KEY, JSON.stringify(session));
  return session;
}

export async function register(username: string, password: string, invite: string): Promise<Session> {
  const client = createClient({ baseUrl });
  let auth: AuthDict | undefined;
  // The server lists the steps it wants; we answer them one at a time.
  for (let step = 0; step < 4; step++) {
    try {
      return remember(await client.registerRequest({ username, password, initial_device_display_name: deviceName, auth } as never));
    } catch (error) {
      const { httpStatus, data } = error as MatrixError;
      if (httpStatus !== 401 || !data?.session) throw error;
      const { session, flows, completed = [] } = data as unknown as { session: string; flows: { stages: string[] }[]; completed?: string[] };
      const next = flows[0].stages.find((stage) => !completed.includes(stage));
      if (next === "m.login.registration_token") {
        if (step > 0) throw new Error("That invite isn't valid. It may have expired or been used already.");
        auth = { type: next, token: invite, session };
      } else if (next === "m.login.dummy") auth = { type: next, session };
      else throw new Error("This server asks for a sign-up step Burrow doesn't support.");
    }
  }
  throw new Error("Sign-up didn't finish. Try again.");
}

export async function login(username: string, password: string): Promise<Session> {
  return remember(await createClient({ baseUrl }).loginRequest({
    type: "m.login.password",
    identifier: { type: "m.id.user", user: username },
    password,
    initial_device_display_name: deviceName,
  }));
}

let recoveryKey: Uint8Array<ArrayBuffer> | null = null;

export async function start(session: Session): Promise<MatrixClient> {
  const client = createClient({
    baseUrl, ...session, timelineSupport: true,
    cryptoCallbacks: {
      getSecretStorageKey: async ({ keys }) => (recoveryKey ? [Object.keys(keys)[0], recoveryKey] : null),
      cacheSecretStorageKey: (_id, _info, key) => { recoveryKey = key; },
    },
  });
  await client.initRustCrypto();
  // Never encrypt to, or accept messages from, a device its owner hasn't signed.
  // This is what stops a compromised server from quietly adding a listening device.
  client.getCrypto()!.setDeviceIsolationMode(new OnlySignedDevicesIsolationMode());
  const ready = new Promise<void>((resolve) => {
    const onSync = (state: SyncState) => {
      if (state !== SyncState.Prepared) return;
      client.off(ClientEvent.Sync, onSync);
      resolve();
    };
    client.on(ClientEvent.Sync, onSync);
  });
  await client.startClient({ initialSyncLimit: 30 });
  await ready;
  await catchUp(client);
  return client;
}

/**
 * Synapse may answer the first sync from a cache that is a couple of minutes old. Acting on
 * that could make us think no recovery key exists and replace a good one, so before deciding
 * anything, check that our copy of the account's key records matches the server's.
 */
async function catchUp(client: MatrixClient): Promise<void> {
  const types = ["m.secret_storage.default_key", "m.cross_signing.self_signing", "m.megolm_backup.v1", "app.burrow.saved"];
  const current = async (type: string) => {
    const path = `/user/${encodeURIComponent(client.getUserId()!)}/account_data/${type}`;
    try {
      return JSON.stringify(await client.http.authedRequest(Method.Get, path));
    } catch (error) {
      if ((error as MatrixError).httpStatus === 404) return "null";
      throw error;
    }
  };
  const ours = (type: string) => JSON.stringify(client.getAccountData(type as never)?.getContent() ?? null);
  for (let attempt = 0; attempt < 40; attempt++) {
    const theirs = await Promise.all(types.map(current));
    if (types.every((type, i) => theirs[i] === ours(type))) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("Your account is still syncing. Try again in a moment.");
}

export type KeyState = "ready" | "new-account" | "locked" | "unsaved";

export async function keyState(client: MatrixClient): Promise<KeyState> {
  const status = await client.getCrypto()!.getCrossSigningStatus();
  const cached = status.privateKeysCachedLocally;
  const hasStorage = !!(await client.secretStorage.getDefaultKeyId());
  if (cached.masterKey && cached.selfSigningKey && cached.userSigningKey) {
    return hasStorage && !localStorage.getItem(UNSAVED_KEY) ? "ready" : "unsaved";
  }
  return hasStorage || status.publicKeysOnDevice ? "locked" : "new-account";
}

function passwordAuth(client: MatrixClient, password: string): UIAuthCallback {
  return async (makeRequest) => {
    try {
      await makeRequest(null);
    } catch (error) {
      const { httpStatus, data } = error as MatrixError;
      if (httpStatus !== 401 || !data?.session) throw error;
      await makeRequest({
        type: "m.login.password", session: data.session as string, password,
        identifier: { type: "m.id.user", user: client.getUserId()! },
      });
    }
  };
}

/** Create this account's identity keys. Returns the recovery key to show once. */
export async function createKeys(client: MatrixClient, password: string): Promise<string> {
  localStorage.setItem(UNSAVED_KEY, "1");
  await client.getCrypto()!.bootstrapCrossSigning({ authUploadDeviceSigningKeys: passwordAuth(client, password) });
  return newRecoveryKey(client, true);
}

export async function newRecoveryKey(client: MatrixClient, newBackup = false): Promise<string> {
  const crypto = client.getCrypto()!;
  localStorage.setItem(UNSAVED_KEY, "1");
  const generated = await crypto.createRecoveryKeyFromPassphrase();
  await crypto.bootstrapSecretStorage({
    createSecretStorageKey: async () => generated,
    setupNewSecretStorage: true,
    setupNewKeyBackup: newBackup || !(await crypto.getSessionBackupPrivateKey()),
  });
  recoveryKey = null;
  return generated.encodedPrivateKey!;
}

export function recoveryKeySaved(): void {
  localStorage.removeItem(UNSAVED_KEY);
}

/** On a new device: prove ownership with the recovery key, then bring back identity and history. */
export async function unlock(client: MatrixClient, encoded: string): Promise<void> {
  const crypto = client.getCrypto()!;
  const wrong = new Error("That recovery key doesn't match this account.");
  let key: Uint8Array<ArrayBuffer>;
  try {
    key = decodeRecoveryKey(encoded) as Uint8Array<ArrayBuffer>;
  } catch {
    throw wrong;
  }
  const stored = await client.secretStorage.getKey();
  if (!stored || !(await client.secretStorage.checkKey(key, stored[1]))) throw wrong;
  recoveryKey = key;
  try {
    await crypto.bootstrapCrossSigning({});
    await crypto.loadSessionBackupPrivateKeyFromSecretStorage();
    await crypto.checkKeyBackupAndEnable();
  } finally {
    recoveryKey = null;
  }
}

/** Recovery key lost: start over with a new identity. Old messages stay unreadable. */
export async function resetKeys(client: MatrixClient, password: string): Promise<string> {
  localStorage.setItem(UNSAVED_KEY, "1");
  await client.getCrypto()!.resetEncryption(passwordAuth(client, password));
  return newRecoveryKey(client);
}

/**
 * True once every message key on this device is in the encrypted backup. The SDK uploads new keys
 * after a random delay of up to ten seconds, so signing out straight away could lose them.
 */
export async function backupFinished(client: MatrixClient): Promise<boolean> {
  type Counts = { total: number; backedUp: number };
  // Not a public SDK method; if an update removes it we report "not finished" and the person is warned.
  const machine = (client.getCrypto() as unknown as { olmMachine?: { roomKeyCounts?(): Promise<Counts> } }).olmMachine;
  for (let attempt = 0; attempt < 40; attempt++) {
    const counts = await machine?.roomKeyCounts?.();
    if (!counts) return false;
    if (counts.backedUp >= counts.total) return true;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
}

export async function signOut(client: MatrixClient | null): Promise<void> {
  try {
    await client?.logout(true);
  } catch { /* already signed out, or offline: still wipe this device */ }
  client?.stopClient();
  await client?.clearStores();
  localStorage.clear();
  location.replace("/");
}
