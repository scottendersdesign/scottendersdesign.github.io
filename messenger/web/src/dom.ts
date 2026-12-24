type Child = Node | string | false | null | undefined;

/** Create an element. Text is always set as text, never parsed as HTML. */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Record<string, unknown> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith("on")) el.addEventListener(key.slice(2), value as EventListener);
    else if (key in el && key !== "list" && key !== "form") (el as unknown as Record<string, unknown>)[key] = value;
    else el.setAttribute(key, value === true ? "" : String(value));
  }
  el.append(...children.filter((c): c is Node | string => !!c || c === ""));
  return el;
}

/** Plain text with http(s) links made clickable. */
export function linkify(text: string): Child[] {
  return text.split(/(https?:\/\/[^\s<>"]+)/g).map((part, i) =>
    i % 2 ? h("a", { href: part, target: "_blank", rel: "noopener noreferrer" }, part) : part,
  );
}

export function toast(message: string): void {
  const el = h("div", { className: "toast", role: "status", popover: "manual" }, message);
  document.body.append(el);
  el.showPopover(); // sits above any open dialog
  setTimeout(() => el.remove(), 5000);
}

/** Run an action from a button: disable it while it works, show what went wrong. */
export function action(fn: () => unknown) {
  return async (event: Event) => {
    event.preventDefault();
    const el = event.currentTarget as HTMLElement;
    const button = (el instanceof HTMLFormElement ? el.querySelector("button[type=submit]") : el) as HTMLButtonElement | null;
    if (button) button.disabled = true;
    try {
      await fn();
    } catch (error) {
      toast(describe(error));
    } finally {
      if (button) button.disabled = false;
    }
  };
}

export function describe(error: unknown): string {
  const e = error as { errcode?: string; data?: { error?: string }; message?: string; name?: string };
  if (e.errcode === "M_FORBIDDEN") return "The server refused that. Check your username and password.";
  if (e.errcode === "M_LIMIT_EXCEEDED") return "Too many attempts. Wait a minute and try again.";
  if (e.name === "ConnectionError") return "Can't reach the server. Check your connection.";
  return e.data?.error ?? e.message ?? "Something went wrong.";
}

export function dialog(title: string, ...content: Child[]): HTMLDialogElement {
  const el = h("dialog", { "aria-label": title }, h("h2", {}, title), ...content);
  el.addEventListener("close", () => el.remove());
  document.body.append(el);
  el.showModal();
  return el;
}

export function confirmDialog(title: string, body: string, yes: string): Promise<boolean> {
  return new Promise((resolve) => {
    let answer = false;
    const el = dialog(
      title,
      h("p", {}, body),
      h("div", { className: "row end" },
        h("button", { className: "quiet", onclick: () => el.close() }, "Cancel"),
        h("button", { className: "danger", onclick: () => { answer = true; el.close(); } }, yes)),
    );
    el.addEventListener("close", () => resolve(answer));
  });
}
