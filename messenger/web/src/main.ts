import "@fontsource-variable/instrument-sans/wght.css";
import "./style.css";
import {
  ClientEvent, EventStatus, EventType, HttpApiEvent, KnownMembership, MatrixEventEvent, MsgType, NotificationCountType, RoomEvent,
  RoomMemberEvent, RoomStateEvent, SyncState, type MatrixClient, type MatrixEvent, type Room,
} from "matrix-js-sdk";
import { CryptoEvent, type VerificationRequest } from "matrix-js-sdk/lib/crypto-api";
import type { EncryptedFile } from "matrix-js-sdk/lib/types";
import { action, confirmDialog, describe, dialog, h, linkify, toast } from "./dom";
import { downloadAndDecrypt, isSafeImage } from "./media";
import * as rooms from "./rooms";
import * as session from "./session";
import { showVerification, verifyPerson } from "./verify";

const app = document.getElementById("app")!;
let client: MatrixClient;
let current: string | null = null;
let filesOnly = false;
const images = new Map<string, Promise<string>>();

/* ---------- Getting in ---------- */

const card = (...children: Parameters<typeof app.append>) => {
  app.replaceChildren(h("main", { className: "gate" }, h("div", { className: "mark" }, "Burrow"), h("section", { className: "card" }, ...children)));
};
const field = (label: string, props: Record<string, unknown>) => {
  const input = h("input", { required: true, ...props });
  return { input, el: h("label", {}, label, input) };
};

function loginScreen(mode: "in" | "up" = location.hash.startsWith("#invite=") ? "up" : "in", message = ""): void {
  const up = mode === "up";
  const user = field("Username", { name: "username", autocomplete: "username", autocapitalize: "none", spellcheck: false });
  const pass = field("Password", { name: "password", type: "password", autocomplete: up ? "new-password" : "current-password", minLength: up ? 10 : 1 });
  const invite = field("Invite code", { name: "invite", autocomplete: "off", spellcheck: false, value: decodeURIComponent(location.hash.replace("#invite=", "")) });
  card(
    h("h1", {}, up ? "Create your account" : "Sign in"),
    message && h("p", { className: "note" }, message),
    h("form", { className: "stack", onsubmit: action(async () => {
      const s = up
        ? await session.register(user.input.value.trim().toLowerCase(), pass.input.value, invite.input.value.trim())
        : await session.login(user.input.value.trim().toLowerCase(), pass.input.value);
      history.replaceState(null, "", "/");
      await open(s, pass.input.value);
    }) },
      user.el, pass.el, up && invite.el,
      up && h("p", { className: "hint" }, "At least 10 characters. No phone number or email needed."),
      h("button", { type: "submit" }, up ? "Create account" : "Sign in")),
    h("button", { className: "link", onclick: () => loginScreen(up ? "in" : "up") }, up ? "I already have an account" : "I have an invite"),
  );
}

async function open(s: session.Session, password?: string): Promise<void> {
  card(h("p", {}, "Opening your chats…"));
  client = await session.start(s);
  client.on(HttpApiEvent.SessionLoggedOut, () => { void session.signOut(client); });
  const state = await session.keyState(client);
  if (state === "ready") return home();
  if (state === "locked") return unlockScreen();
  if (state === "unsaved") return showRecoveryKey(await session.newRecoveryKey(client));
  if (password) return showRecoveryKey(await session.createKeys(client, password));
  passwordScreen("Finish setting up", "Your encryption keys haven't been created yet.", (p) => session.createKeys(client, p));
}

function passwordScreen(title: string, text: string, run: (password: string) => Promise<string>): void {
  const pass = field("Password", { type: "password", autocomplete: "current-password" });
  card(h("h1", {}, title), h("p", {}, text),
    h("form", { className: "stack", onsubmit: action(async () => showRecoveryKey(await run(pass.input.value))) },
      pass.el, h("button", { type: "submit" }, "Continue")));
}

function showRecoveryKey(key: string): void {
  const saved = h("input", { type: "checkbox", required: true });
  card(
    h("h1", {}, "Save your recovery key"),
    h("p", {}, "This opens your messages on a new device. Nobody can reset it for you, including whoever runs this server."),
    h("output", { className: "key" }, key),
    h("div", { className: "row" },
      h("button", { className: "quiet", onclick: action(async () => { await navigator.clipboard.writeText(key); toast("Recovery key copied."); }) }, "Copy"),
      h("button", { className: "quiet", onclick: () => saveBlob(new Blob([key + "\n"]), "burrow-recovery-key.txt") }, "Download")),
    h("form", { className: "stack", onsubmit: action(async () => { session.recoveryKeySaved(); await home(); }) },
      h("label", { className: "check" }, saved, "I've stored it somewhere safe"),
      h("button", { type: "submit" }, "Open Burrow")),
  );
}

function unlockScreen(): void {
  const key = field("Recovery key", { autocomplete: "off", spellcheck: false, className: "mono" });
  card(
    h("h1", {}, "Unlock your messages"),
    h("p", {}, "Enter the recovery key you saved when you created your account."),
    h("form", { className: "stack", onsubmit: action(async () => { await session.unlock(client, key.input.value); await home(); }) },
      key.el, h("button", { type: "submit" }, "Unlock")),
    h("button", { className: "link", onclick: async () => {
      if (await confirmDialog("Start over without your key?", "Your old messages and saved files will be permanently unreadable, and your contacts will be told your security keys changed.", "Erase and start over"))
        passwordScreen("Start over", "Enter your password to create new keys.", (p) => session.resetKeys(client, p));
    } }, "I lost my recovery key"),
    h("button", { className: "link", onclick: () => session.signOut(client) }, "Sign out"),
  );
}

/* ---------- Main window ---------- */

const list = h("nav", { "aria-label": "Chats" });
const pane = h("section", { className: "pane" });
const offline = h("div", { className: "offline", hidden: true, role: "status" }, "Reconnecting…");

async function home(): Promise<void> {
  await rooms.ensureSaved(client);
  app.replaceChildren(h("div", { className: "shell" },
    h("aside", {},
      h("header", {}, h("span", { className: "mark" }, "Burrow"),
        h("button", { className: "quiet", onclick: newChat }, "New chat"),
        h("button", { className: "quiet", onclick: settings }, "Settings")),
      offline, list),
    pane));
  let timer = 0;
  const refresh = () => { timer ||= window.setTimeout(() => { timer = 0; drawList(); drawMessages(); }, 40); };
  client.on(RoomEvent.Timeline, (event, room, toStart, _removed, data) => {
    refresh();
    if (!toStart && data.liveEvent && room) notify(event, room);
  });
  for (const e of [RoomEvent.LocalEchoUpdated, RoomEvent.Redaction, RoomEvent.Receipt, RoomEvent.MyMembership, RoomEvent.Name,
    RoomEvent.UnreadNotifications, RoomStateEvent.Events, RoomMemberEvent.Typing, MatrixEventEvent.Decrypted, ClientEvent.AccountData,
    ClientEvent.DeleteRoom, CryptoEvent.UserTrustStatusChanged] as const) client.on(e as RoomEvent.Name, refresh);
  client.on(CryptoEvent.UserTrustStatusChanged, () => void drawTrust());
  client.on(RoomStateEvent.Members, () => void drawTrust());
  client.on(CryptoEvent.VerificationRequestReceived, (r: VerificationRequest) => { if (!r.isSelfVerification) showVerification(r); });
  client.on(ClientEvent.Sync, (state) => { offline.hidden = state !== SyncState.Error && state !== SyncState.Reconnecting; });
  window.addEventListener("focus", () => { markRead(); });
  void retryUnreadable();
  show(null);
}

/** A key can reach the backup a little after its message arrives here, so keep asking for a while. */
async function retryUnreadable(): Promise<void> {
  let wait = 6000;
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, wait));
    const stuck = visibleRooms().flatMap((room) => room.getLiveTimeline().getEvents()).filter((e) => e.isDecryptionFailure());
    for (const event of stuck) await client.decryptEventIfNeeded(event, { isRetry: true }).catch(() => {});
    wait = stuck.length ? Math.min(wait * 1.5, 60000) : 6000;
  }
}

function visibleRooms(): Room[] {
  const ignored = client.getIgnoredUsers();
  const saved = rooms.savedId(client);
  return client.getVisibleRooms()
    .filter((r) => r.getMyMembership() === KnownMembership.Join
      || (r.getMyMembership() === KnownMembership.Invite && !ignored.includes(inviter(r) ?? "")))
    .sort((a, b) => Number(b.roomId === saved) - Number(a.roomId === saved) || b.getLastActiveTimestamp() - a.getLastActiveTimestamp());
}
const inviter = (room: Room) => room.getMember(client.getUserId()!)?.events.member?.getSender();

const messagesIn = (room: Room) => room.getLiveTimeline().getEvents().filter((e) =>
  !e.isRedacted() && (e.getType() === EventType.RoomMessage || e.isDecryptionFailure()) && e.getContent().msgtype !== MsgType.KeyVerificationRequest);

function preview(room: Room): string {
  if (room.getMyMembership() === KnownMembership.Invite) return room.getDMInviter() ? "Wants to chat" : "Invited you to this group";
  const last = messagesIn(room).at(-1);
  if (!last) return room.roomId === rooms.savedId(client) ? "Notes and files for yourself" : "No messages yet";
  if (last.isDecryptionFailure()) return "Can't be read on this device yet";
  return (last.getSender() === client.getUserId() && room.roomId !== rooms.savedId(client) ? "You: " : "") + String(last.getContent().body ?? "");
}

function avatar(name: string, saved: boolean): HTMLElement {
  const hue = [...name].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 5, 0);
  return h("span", { className: `avatar ${saved ? "saved" : `tone${hue}`}`, "aria-hidden": "true" }, saved ? "↓" : name[0]?.toUpperCase());
}

function drawList(): void {
  const focused = (document.activeElement as HTMLElement | null)?.dataset?.room;
  list.replaceChildren(...visibleRooms().map((room) => {
    const name = rooms.title(client, room);
    const unread = room.getMyMembership() === KnownMembership.Invite ? 1 : room.getUnreadNotificationCount(NotificationCountType.Total);
    const button = h("button", { className: "chat", "aria-current": room.roomId === current ? "true" : null, onclick: () => show(room.roomId) },
      avatar(name, room.roomId === rooms.savedId(client)),
      h("span", { className: "who" }, h("b", {}, name), h("small", {}, preview(room))),
      unread > 0 && h("span", { className: "badge", "aria-label": `${unread} unread` }, String(unread)));
    button.dataset.room = room.roomId;
    return button;
  }));
  if (focused) list.querySelector<HTMLElement>(`[data-room="${CSS.escape(focused)}"]`)?.focus();
  const total = list.querySelectorAll(".badge").length;
  document.title = total ? `(${total}) Burrow` : "Burrow";
}

/* ---------- A chat ---------- */

let log: HTMLElement | null = null;
let typing: HTMLElement | null = null;
let trust: HTMLElement | null = null;

function show(roomId: string | null): void {
  current = roomId;
  filesOnly = false;
  log = typing = trust = null;
  const room = roomId ? client.getRoom(roomId) : null;
  document.querySelector(".shell")?.classList.toggle("open", !!room);
  if (!room) pane.replaceChildren(h("div", { className: "empty" }, h("p", {}, "Pick a chat, or start a new one."), h("button", { onclick: newChat }, "New chat")));
  else if (room.getMyMembership() === KnownMembership.Invite) drawRequest(room);
  else drawChat(room);
  drawList();
}

function subtitle(room: Room): string {
  if (room.getMyMembership() === KnownMembership.Invite) return "Invitation";
  if (room.roomId === rooms.savedId(client)) return "Only you can open these";
  return rooms.dmPartner(client, room) ? "End-to-end encrypted" : `${rooms.people(room).length} people, end-to-end encrypted`;
}

function chatHeader(room: Room, ...actions: Parameters<typeof pane.append>): HTMLElement {
  return h("header", {}, h("button", { className: "quiet back", onclick: () => show(null), "aria-label": "Back to chats" }, "‹"),
    h("div", { className: "who" }, h("h1", {}, rooms.title(client, room)), h("small", { className: "sub" }, subtitle(room))), ...actions);
}

function drawRequest(room: Room): void {
  const from = inviter(room) ?? "";
  pane.replaceChildren(chatHeader(room), h("div", { className: "empty" },
    h("p", {}, `${rooms.localpart(from)} ${room.getDMInviter() ? "wants to chat with you." : `invited you to ${room.name}.`} They won't see that you've read this until you accept.`),
    h("div", { className: "row" },
      h("button", { className: "danger", onclick: action(async () => { await rooms.block(client, from); await rooms.leave(client, room); show(null); }) }, "Block"),
      h("button", { className: "quiet", onclick: action(async () => { await rooms.leave(client, room); show(null); }) }, "Decline"),
      h("button", { onclick: action(async () => { await rooms.accept(client, room); show(room.roomId); }) }, "Accept"))));
}

function drawChat(room: Room): void {
  const saved = room.roomId === rooms.savedId(client);
  log = h("div", { className: "log", role: "log", tabIndex: 0, "aria-label": "Messages" });
  typing = h("p", { className: "typing" });
  trust = h("div", { className: "trust", hidden: true });
  const uploads = h("div", { className: "uploads" });

  const text = h("textarea", { rows: 1, placeholder: saved ? "Save a note" : "Message", "aria-label": "Message" });
  const fit = () => { text.style.height = "auto"; text.style.height = `${Math.min(text.scrollHeight, 160)}px`; };
  let typingSent = 0;
  const submit = async () => {
    const body = text.value.trim();
    if (!body) return;
    text.value = "";
    fit();
    try {
      await rooms.sendText(client, room, body);
    } catch (error) {
      // A message that reached the timeline keeps its own Retry button; otherwise give the text back.
      if (!messagesIn(room).some((e) => e.status === EventStatus.NOT_SENT && e.getContent().body === body)) { text.value ||= body; fit(); }
      toast(describe(error));
    }
    typingSent = 0;
    if (!saved) client.sendTyping(room.roomId, false, 0).catch(() => {});
  };
  const upload = async (files: Iterable<File>) => {
    for (const file of files) {
      const bar = h("progress", { max: 1, value: 0 });
      const row = h("div", {}, `Encrypting and sending ${file.name}`, bar);
      uploads.append(row);
      try {
        await rooms.sendFile(client, room, file, (f) => { bar.value = f; });
      } catch (error) {
        toast(describe(error));
      }
      row.remove();
    }
  };
  text.addEventListener("input", () => {
    fit();
    if (!saved && Date.now() - typingSent > 4000) { typingSent = Date.now(); client.sendTyping(room.roomId, true, 6000).catch(() => {}); }
  });
  text.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); void submit(); } });
  text.addEventListener("paste", (e) => { if (e.clipboardData?.files.length) { e.preventDefault(); void upload([...e.clipboardData.files]); } });
  const picker = h("input", { type: "file", multiple: true, hidden: true, onchange: () => { void upload([...picker.files!]); picker.value = ""; } });

  const filter = h("button", { className: "quiet", "aria-pressed": "false", onclick: () => {
    filesOnly = !filesOnly;
    filter.setAttribute("aria-pressed", String(filesOnly));
    drawMessages(true);
  } }, "Files");
  const body = h("div", { className: "chat-body" }, trust, log, typing, uploads,
    h("form", { className: "composer", onsubmit: (e: Event) => { e.preventDefault(); void submit(); } },
      picker, h("button", { type: "button", className: "quiet", onclick: () => picker.click() }, "Attach"), text,
      h("button", { type: "submit" }, saved ? "Save" : "Send")));
  body.addEventListener("dragover", (e) => { e.preventDefault(); body.classList.add("drop"); });
  body.addEventListener("dragleave", () => body.classList.remove("drop"));
  body.addEventListener("drop", (e) => { e.preventDefault(); body.classList.remove("drop"); void upload([...(e.dataTransfer?.files ?? [])]); });

  pane.replaceChildren(chatHeader(room, filter, !saved && h("button", { className: "quiet", onclick: () => details(room) }, "Details") || ""), body);
  drawMessages(true);
  void drawTrust();
  if (matchMedia("(pointer: fine)").matches) text.focus();
}

async function drawTrust(): Promise<void> {
  const room = current && client.getRoom(current);
  const box = trust;
  if (!room || !box) return;
  const changed = await rooms.changedIdentities(client, room);
  box.hidden = !changed.length;
  box.replaceChildren(...changed.map((id) => h("div", { className: "row" },
    h("p", {}, `${rooms.localpart(id)}'s security keys changed. They may have reset their account, or someone may be posing as them. Check with them another way before you continue.`),
    h("button", { onclick: action(async () => {
      const crypto = client.getCrypto()!;
      await crypto.withdrawVerificationRequirement(id);
      await crypto.pinCurrentUserIdentity(id);
      await drawTrust();
    }) }, "I've checked"))));
}

function drawMessages(jump = false): void {
  const room = current && client.getRoom(current);
  if (!room || !log) return;
  if (room.getMyMembership() !== KnownMembership.Join) return show(null);
  pane.querySelector(".sub")!.textContent = subtitle(room);
  const atEnd = jump || log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  const top = log.scrollTop;
  const events = messagesIn(room).filter((e) => !filesOnly || e.getContent().file);
  const nodes: HTMLElement[] = [];
  const reachedStart = room.getLiveTimeline().getEvents()[0]?.getType() === EventType.RoomCreate;
  if (!reachedStart && room.getLiveTimeline().getPaginationToken("b" as never)) {
    nodes.push(h("button", { className: "link", onclick: action(async () => { await client.scrollback(room, 50); drawMessages(); }) }, "Load earlier messages"));
  }
  let day = "";
  let sender = "";
  for (const event of events) {
    const date = event.getDate()?.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" }) ?? "";
    if (date !== day) { nodes.push(h("p", { className: "day" }, date)); day = date; sender = ""; }
    nodes.push(bubble(room, event, event.getSender() !== sender));
    sender = event.getSender() ?? "";
  }
  if (!events.length) nodes.push(h("p", { className: "day" }, filesOnly ? "No files here yet." : room.roomId === rooms.savedId(client)
    ? "Drop in notes, links or files. They'll be on every device you sign in to." : "No messages yet. Say hello."));
  log.replaceChildren(...nodes);
  log.scrollTop = atEnd ? log.scrollHeight : top;
  const names = room.getMembers().filter((m) => m.typing && m.userId !== client.getUserId()).map((m) => rooms.localpart(m.userId));
  typing!.textContent = names.length ? `${names.join(", ")} typing…` : "";
  if (atEnd) markRead();
}

function markRead(): void {
  const room = current && client?.getRoom(current);
  if (!room || !document.hasFocus()) return;
  const last = room.getLiveTimeline().getEvents().findLast((e) => !e.status);
  if (last && !room.hasUserReadEvent(client.getUserId()!, last.getId()!)) client.sendReadReceipt(last).catch(() => {});
}

function bubble(room: Room, event: MatrixEvent, first: boolean): HTMLElement {
  const mine = event.getSender() === client.getUserId();
  const saved = room.roomId === rooms.savedId(client);
  const partner = rooms.dmPartner(client, room);
  const failed = event.status === EventStatus.NOT_SENT;
  const state = !mine || saved ? "" : failed ? "Not sent" : event.status ? "Sending" : partner && room.hasUserReadEvent(partner, event.getId()!) ? "Read" : "Sent";
  const readable = !event.isDecryptionFailure();
  const links = [
    readable && !saved && !event.status && h("button", { className: "link", onclick: action(async () => {
      await rooms.forward(client, event, client.getRoom(rooms.savedId(client))!);
      toast("Added to Saved Messages.");
    }) }, "Save"),
    mine && !event.status && h("button", { className: "link", onclick: action(async () => {
      if (await confirmDialog("Delete this message?", saved ? "It will be removed from all your devices." : "It will be removed for everyone, though anyone could already have copied it.", "Delete"))
        await client.redactEvent(room.roomId, event.getId()!);
    }) }, "Delete"),
  ];
  return h("article", { className: `msg ${mine ? "mine" : ""} ${first ? "first" : ""}` },
    first && !mine && !partner && h("b", { className: "from" }, rooms.localpart(event.getSender()!)),
    h("div", { className: "bubble" }, readable ? contents(event) : h("em", {}, "This message can't be read on this device yet.")),
    h("footer", {},
      ...(mine ? links : []),
      h("time", {}, event.getDate()?.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })),
      state && h("span", {}, state),
      failed && h("button", { className: "link", onclick: action(() => client.resendEvent(event, room)) }, "Retry"),
      ...(mine ? [] : links)));
}

function contents(event: MatrixEvent): HTMLElement {
  const { body = "", file, info, msgtype, filename } = event.getContent();
  if (!file) return h("p", {}, ...(linkify(String(body)) as (Node | string)[]));
  const name = String(filename ?? body) || "file";
  const save = action(async () => saveBlob(await downloadAndDecrypt(client, file as EncryptedFile, info?.mimetype), name));
  if (msgtype === MsgType.Image && isSafeImage(info?.mimetype)) {
    const img = h("img", { alt: name });
    let url = images.get(file.url);
    if (!url) {
      url = downloadAndDecrypt(client, file as EncryptedFile, info.mimetype).then((b) => URL.createObjectURL(b));
      images.set(file.url, url);
      url.catch(() => images.delete(file.url));
    }
    url.then((src) => { img.src = src; }, () => img.replaceWith("Couldn't load this image."));
    img.addEventListener("load", () => { if (log && log.scrollHeight - log.scrollTop - log.clientHeight < img.height + 100) log.scrollTop = log.scrollHeight; });
    return h("button", { className: "image", onclick: save, title: `Download ${name}` }, img);
  }
  return h("button", { className: "file", onclick: save }, h("b", {}, name), h("small", {}, `${rooms.formatSize(Number(info?.size) || 0)}, download`));
}

function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  h("a", { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

/* ---------- Dialogs ---------- */

function newChat(): void {
  const who = field("Username", { autocapitalize: "none", autocomplete: "off", spellcheck: false });
  const name = field("Group name", { autocomplete: "off", maxLength: 80 });
  const members = field("Usernames, separated by commas", { autocapitalize: "none", autocomplete: "off", spellcheck: false });
  const el = dialog("New chat",
    h("form", { className: "stack", onsubmit: action(async () => { const r = await rooms.openDirect(client, who.input.value); el.close(); show(r.roomId); }) },
      who.el, h("button", { type: "submit" }, "Start chat")),
    h("h3", {}, "Or make a group"),
    h("form", { className: "stack", onsubmit: action(async () => {
      const r = await rooms.createGroup(client, name.input.value.trim(), members.input.value.split(",").filter((s) => s.trim()));
      el.close();
      show(r.roomId);
    }) }, name.el, members.el, h("p", { className: "hint" }, "Messages are encrypted. The group's name and member list are visible to whoever runs the server."),
      h("button", { type: "submit" }, "Create group")),
    h("div", { className: "row end" }, h("button", { className: "quiet", onclick: () => el.close() }, "Close")));
}

async function details(room: Room): Promise<void> {
  const crypto = client.getCrypto()!;
  const me = client.getUserId()!;
  const partner = rooms.dmPartner(client, room);
  const others = rooms.people(room).filter((m) => m.userId !== me);
  const verified = new Set<string>();
  await Promise.all(others.map(async (m) => { if ((await crypto.getUserVerificationStatus(m.userId)).isCrossSigningVerified()) verified.add(m.userId); }));
  const add = field("Add someone by username", { autocapitalize: "none", autocomplete: "off", spellcheck: false });
  const canRemove = !partner && room.getMember(me)!.powerLevel >= 50;
  const el = dialog(rooms.title(client, room),
    h("ul", { className: "people" }, ...others.map((m) => h("li", { className: "row" },
      h("span", { className: "who" }, h("b", {}, rooms.localpart(m.userId)),
        h("small", {}, m.membership === KnownMembership.Invite ? "Invited" : verified.has(m.userId) ? "Verified" : "Not verified")),
      partner && m.membership === KnownMembership.Join && !verified.has(m.userId)
        && h("button", { className: "quiet", onclick: action(async () => { await verifyPerson(client, room, m.userId); el.close(); }) }, "Verify"),
      canRemove && h("button", { className: "quiet", onclick: action(async () => { await client.kick(room.roomId, m.userId); el.close(); }) }, "Remove")))),
    partner && h("p", { className: "hint" }, "Verifying compares seven emoji to prove nobody is intercepting this chat."),
    !partner && h("form", { className: "stack", onsubmit: action(async () => { await rooms.addToGroup(client, room, add.input.value); el.close(); toast("Invited."); }) },
      add.el, h("button", { type: "submit" }, "Add")),
    h("div", { className: "row end" },
      partner && h("button", { className: "danger", onclick: action(async () => {
        if (!(await confirmDialog(`Block ${rooms.localpart(partner)}?`, "You'll leave this chat and won't see anything they send.", "Block"))) return;
        await rooms.block(client, partner); await rooms.leave(client, room); el.close(); show(null);
      }) }, "Block"),
      h("button", { className: "danger", onclick: action(async () => {
        if (!(await confirmDialog("Leave this chat?", "It will be removed from all your devices.", "Leave"))) return;
        await rooms.leave(client, room); el.close(); show(null);
      }) }, "Leave"),
      h("button", { className: "quiet", onclick: () => el.close() }, "Close")));
}

function settings(): void {
  const canNotify = "Notification" in window && Notification.permission === "default";
  const el = dialog("Settings",
    h("p", {}, "Signed in as ", h("b", {}, rooms.localpart(client.getUserId()!)), ". Share this username with people who want to reach you."),
    h("div", { className: "stack" },
      canNotify && h("button", { className: "quiet", onclick: action(async () => { await Notification.requestPermission(); el.close(); }) }, "Turn on notifications"),
      h("button", { className: "quiet", onclick: action(async () => {
        if (!(await confirmDialog("Make a new recovery key?", "Your current recovery key will stop working.", "Make new key"))) return;
        const key = await session.newRecoveryKey(client);
        el.close();
        // The main window's listeners are live already, so reload rather than start it twice.
        showRecoveryKey(key);
        app.querySelector("form")!.addEventListener("submit", (e) => { e.preventDefault(); e.stopImmediatePropagation(); session.recoveryKeySaved(); location.reload(); }, true);
      }) }, "Make a new recovery key"),
      h("button", { className: "danger", onclick: action(async () => {
        if (await confirmDialog("Sign out?", "Messages will be erased from this device. You'll need your recovery key to read them again.", "Sign out")) {
          toast("Backing up your message keys…");
          if (await session.backupFinished(client) || await confirmDialog("Some messages aren't backed up", "If you sign out now, you may not be able to read them again. Check your connection and try later.", "Sign out anyway"))
            await session.signOut(client);
        }
      }) }, "Sign out")),
    h("div", { className: "row end" }, h("button", { className: "quiet", onclick: () => el.close() }, "Close")));
}

/** Says only that something arrived. The content stays out of the system's notification history. */
function notify(event: MatrixEvent, room: Room): void {
  if (document.hasFocus() || event.getSender() === client.getUserId() || !event.isEncrypted()) return;
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  const n = new Notification("Burrow", { body: `New message in ${rooms.title(client, room)}`, tag: room.roomId, icon: "/icon.svg" });
  n.onclick = () => { window.focus(); show(room.roomId); n.close(); };
}

/* ---------- Start ---------- */

// Two tabs writing to one key store would corrupt it, so only one runs at a time.
void navigator.locks.request("burrow", { ifAvailable: true }, async (lock) => {
  if (!lock) return card(h("h1", {}, "Already open"), h("p", {}, "Burrow is open in another tab. Close that one, then reload this page."), h("button", { onclick: () => location.reload() }, "Reload"));
  const s = session.savedSession();
  if (s) {
    open(s).catch((error) => card(h("h1", {}, "Couldn't open your chats"), h("p", {}, describe(error)), h("button", { onclick: () => location.reload() }, "Try again")));
  } else loginScreen();
  await new Promise(() => {}); // hold the lock while this tab lives
});
