import type { MatrixClient, Room } from "matrix-js-sdk";
import { VerificationPhase, VerificationRequestEvent, VerifierEvent, type ShowSasCallbacks, type VerificationRequest, type Verifier } from "matrix-js-sdk/lib/crypto-api";
import { action, dialog, h, toast } from "./dom";
import { localpart } from "./rooms";

const SAS = "m.sas.v1";

export async function verifyPerson(client: MatrixClient, room: Room, userId: string): Promise<void> {
  showVerification(await client.getCrypto()!.requestVerificationDM(userId, room.roomId));
}

/** Both people see the same emoji only if no one is sitting between them. */
export function showVerification(request: VerificationRequest): void {
  const name = localpart(request.otherUserId);
  const body = h("div", { className: "stack" });
  const el = dialog(`Verify ${name}`, body);
  let verifier: Verifier | undefined;
  let starting = false;

  const cancel = () => h("button", { className: "quiet", onclick: () => el.close() }, "Cancel");
  const say = (text: string) => body.replaceChildren(h("p", {}, text), h("div", { className: "row end" }, cancel()));
  const compare = (sas: ShowSasCallbacks) => {
    const row = h("ol", { className: "emoji" }, ...(sas.sas.emoji ?? []).map(([symbol, label]) => h("li", {}, h("span", {}, symbol), label)));
    body.replaceChildren(
      h("p", {}, `Call ${name} or meet in person. Do you both see these, in this order?`), row,
      h("div", { className: "row end" },
        h("button", { className: "danger", onclick: () => { sas.mismatch(); } }, "They're different"),
        h("button", { onclick: action(async () => { say(`Waiting for ${name} to confirm…`); await sas.confirm(); }) }, "They match")));
  };
  const attach = (v: Verifier) => {
    if (verifier === v) return;
    verifier = v;
    v.on(VerifierEvent.ShowSas, compare);
    const early = v.getShowSasCallbacks();
    if (early) compare(early);
    v.verify().catch(() => { /* the request reports the outcome */ });
  };
  const update = async () => {
    if (!el.open) return; // finished states can be reported more than once
    switch (request.phase) {
      case VerificationPhase.Requested:
        if (request.initiatedByMe) say(`Ask ${name} to open Burrow and accept.`);
        else body.replaceChildren(
          h("p", {}, `${name} wants to confirm that your chats are private. You'll compare seven emoji.`),
          h("div", { className: "row end" }, cancel(), h("button", { onclick: action(() => request.accept()) }, "Accept")));
        break;
      case VerificationPhase.Ready:
        say("Getting the emoji…");
        if (request.initiatedByMe && !starting) { starting = true; attach(await request.startVerification(SAS)); }
        break;
      case VerificationPhase.Started:
        if (request.verifier) attach(request.verifier);
        break;
      case VerificationPhase.Done:
        el.close();
        toast(`${name} is verified.`);
        break;
      case VerificationPhase.Cancelled:
        body.replaceChildren(
          h("p", {}, `Verification stopped. If the emoji didn't match, don't send ${name} anything sensitive.`),
          h("div", { className: "row end" }, h("button", { onclick: () => el.close() }, "Close")));
    }
  };
  request.on(VerificationRequestEvent.Change, update);
  el.addEventListener("close", () => {
    request.off(VerificationRequestEvent.Change, update);
    if (request.pending) request.cancel().catch(() => {});
  });
  void update();
}
