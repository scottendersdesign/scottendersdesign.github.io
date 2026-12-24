import { EventType, KnownMembership, MsgType, Preset, ClientEvent, type MatrixClient, type MatrixEvent, type Room } from "matrix-js-sdk";
import { encryptAndUpload, isSafeImage } from "./media";

const SAVED = "app.burrow.saved";
type Loose = { getAccountData(t: string): MatrixEvent | undefined; setAccountData(t: string, c: object): Promise<unknown>; getAccountDataFromServer(t: string): Promise<Record<string, string> | null> };
const loose = (client: MatrixClient) => client as unknown as Loose;

const encryption = { type: EventType.RoomEncryption, state_key: "", content: { algorithm: "m.megolm.v1.aes-sha2" } };
// New members see nothing from before they were invited.
const history = { type: EventType.RoomHistoryVisibility, state_key: "", content: { history_visibility: "invited" } };

export const localpart = (userId: string) => userId.slice(1).split(":")[0];
export const savedId = (client: MatrixClient): string | undefined => loose(client).getAccountData(SAVED)?.getContent().room_id;

export function toUserId(client: MatrixClient, name: string): string {
  const user = name.trim().toLowerCase().replace(/^@/, "").split(":")[0];
  if (!/^[a-z0-9._=/+-]+$/.test(user)) throw new Error("Enter a username, such as sam.");
  return `@${user}:${client.getDomain()}`;
}

function direct(client: MatrixClient): Record<string, string[]> {
  return structuredClone(client.getAccountData(EventType.Direct)?.getContent() ?? {}) as Record<string, string[]>;
}
/** The other person, if this is a one-to-one chat. */
export function dmPartner(client: MatrixClient, room: Room): string | undefined {
  for (const [user, rooms] of Object.entries(direct(client))) if (rooms.includes(room.roomId)) return user;
  return room.getMyMembership() === KnownMembership.Invite ? room.getDMInviter() : undefined;
}
async function markDirect(client: MatrixClient, userId: string, roomId: string) {
  const map = direct(client);
  map[userId] = [...new Set([roomId, ...(map[userId] ?? [])])];
  await client.setAccountData(EventType.Direct, map);
}

export function title(client: MatrixClient, room: Room): string {
  if (room.roomId === savedId(client)) return "Saved Messages";
  const partner = dmPartner(client, room);
  return partner ? localpart(partner) : room.name;
}

/**
 * Wait until sync has delivered the room with encryption on and everyone invited.
 * Sending sooner would leave late arrivals without the key to the first message.
 */
function waitForRoom(client: MatrixClient, roomId: string, invited: string[] = []): Promise<Room> {
  return new Promise((resolve, reject) => {
    const done = () => { client.off(ClientEvent.Sync, check); clearTimeout(timer); };
    const check = () => {
      const room = client.getRoom(roomId);
      if (room?.getMyMembership() === KnownMembership.Join && room.hasEncryptionStateEvent()
        && invited.every((id) => room.getMember(id)?.membership)) { done(); resolve(room); }
    };
    const timer = setTimeout(() => { done(); reject(new Error("The chat is taking a while to open. Try again.")); }, 20000);
    client.on(ClientEvent.Sync, check); // fires once a sync is fully applied
    check();
  });
}

async function requireUser(client: MatrixClient, userId: string) {
  if (userId === client.getUserId()) throw new Error("That's you. Use Saved Messages for notes to yourself.");
  await client.getProfileInfo(userId).catch((e) => {
    if (e.httpStatus === 404) throw new Error(`There's no one here called ${localpart(userId)}.`);
    throw e;
  });
}

export async function openDirect(client: MatrixClient, name: string): Promise<Room> {
  const userId = toUserId(client, name);
  for (const id of direct(client)[userId] ?? []) {
    const room = client.getRoom(id);
    const theirs = room?.getMember(userId)?.membership;
    if (room?.getMyMembership() === KnownMembership.Join && (theirs === KnownMembership.Join || theirs === KnownMembership.Invite)) return room;
  }
  await requireUser(client, userId);
  const { room_id } = await client.createRoom({ preset: Preset.TrustedPrivateChat, is_direct: true, invite: [userId], initial_state: [encryption, history] });
  await markDirect(client, userId, room_id);
  return waitForRoom(client, room_id, [userId]);
}

export async function createGroup(client: MatrixClient, name: string, people: string[]): Promise<Room> {
  const invite = [...new Set(people.map((p) => toUserId(client, p)))];
  await Promise.all(invite.map((id) => requireUser(client, id)));
  const { room_id } = await client.createRoom({ preset: Preset.PrivateChat, name, invite, initial_state: [encryption, history] });
  return waitForRoom(client, room_id, invite);
}
export async function addToGroup(client: MatrixClient, room: Room, name: string) {
  const userId = toUserId(client, name);
  await requireUser(client, userId);
  await client.invite(room.roomId, userId);
}

export async function ensureSaved(client: MatrixClient): Promise<void> {
  const existing = (await loose(client).getAccountDataFromServer(SAVED))?.room_id;
  if (existing) return;
  const { room_id } = await client.createRoom({
    preset: Preset.PrivateChat, name: "Saved Messages",
    initial_state: [encryption, { ...history, content: { history_visibility: "joined" } }],
  });
  await loose(client).setAccountData(SAVED, { room_id });
  await waitForRoom(client, room_id);
}

export async function accept(client: MatrixClient, room: Room): Promise<void> {
  const partner = room.getDMInviter();
  await client.joinRoom(room.roomId);
  if (partner) await markDirect(client, partner, room.roomId);
  await waitForRoom(client, room.roomId);
}
export async function leave(client: MatrixClient, room: Room): Promise<void> {
  await client.leave(room.roomId);
  await client.forget(room.roomId);
}
export async function block(client: MatrixClient, userId: string): Promise<void> {
  await client.setIgnoredUsers([...new Set([...client.getIgnoredUsers(), userId])]);
}

export const people = (room: Room) =>
  room.getMembers().filter((m) => m.membership === KnownMembership.Join || m.membership === KnownMembership.Invite);

/** Members whose identity keys changed since we last saw them. */
export async function changedIdentities(client: MatrixClient, room: Room): Promise<string[]> {
  const crypto = client.getCrypto()!;
  const others = people(room).map((m) => m.userId).filter((id) => id !== client.getUserId());
  const statuses = await Promise.all(others.map(async (id) => [id, await crypto.getUserVerificationStatus(id)] as const));
  return statuses.filter(([, s]) => s.needsUserApproval || (s.wasCrossSigningVerified() && !s.isCrossSigningVerified())).map(([id]) => id);
}

/** Every message goes through here. If a room isn't encrypted, nothing is sent. */
async function send(client: MatrixClient, room: Room, content: object): Promise<void> {
  if (!(await client.getCrypto()!.isEncryptionEnabledInRoom(room.roomId))) throw new Error("This chat isn't encrypted, so nothing was sent.");
  if ((await changedIdentities(client, room)).length) throw new Error("Not sent. Someone's security keys changed; review that first.");
  await client.sendMessage(room.roomId, content as never);
}
export const sendText = (client: MatrixClient, room: Room, body: string) => send(client, room, { msgtype: MsgType.Text, body });

export async function sendFile(client: MatrixClient, room: Room, file: File, onProgress: (f: number) => void): Promise<void> {
  const { "m.upload.size": max } = await client.getMediaConfig(true);
  if (max && file.size > max) throw new Error(`${file.name} is over this server's ${formatSize(max)} limit.`);
  const sealed = await encryptAndUpload(client, file, onProgress);
  await send(client, room, {
    msgtype: isSafeImage(file.type) ? MsgType.Image : MsgType.File,
    body: file.name, filename: file.name, file: sealed,
    info: { size: file.size, mimetype: file.type || "application/octet-stream" },
  });
}

/** Copy a message to another chat. A file isn't re-uploaded: its key travels in the new encrypted message. */
export async function forward(client: MatrixClient, event: MatrixEvent, room: Room): Promise<void> {
  const { msgtype, body, filename, file, info } = event.getContent();
  await send(client, room, JSON.parse(JSON.stringify({ msgtype, body, filename, file, info })));
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let i = -1;
  do { bytes /= 1024; i++; } while (bytes >= 1024 && i < 2);
  return `${bytes < 10 ? bytes.toFixed(1) : Math.round(bytes)} ${units[i]}`;
}
