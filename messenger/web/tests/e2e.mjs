// End-to-end check against a real Synapse. See ../README.md for how to start one.
// INVITE=<code for 3+ people> HS_DIR=<server data folder> SHOTS=<folder, optional> node tests/e2e.mjs
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const base = process.env.BASE ?? "http://localhost:4173";
const { INVITE, HS_DIR, SHOTS } = process.env;
const run = Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
const password = "correct horse " + run;
const secretText = `SECRETTEXT${run}`;
const secretFile = `SECRETFILE${run}`;
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

const browser = await chromium.launch();
const problems = [];
const open = [];
async function device(options = {}) {
  const context = await browser.newContext({ viewport: { width: 1180, height: 760 }, deviceScaleFactor: SHOTS ? 2 : 1, ignoreHTTPSErrors: base === "https://localhost", ...options });
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  page.on("pageerror", (e) => problems.push(`page error: ${e.message}`));
  page.on("console", (m) => { if (/Content Security Policy/i.test(m.text())) problems.push(m.text()); });
  open.push(page);
  return page;
}
const button = (page, name) => page.getByRole("button", { name, exact: true });
const chat = (page, name) => page.locator("nav .chat", { hasText: name });
const step = (name) => console.log(`ok  ${name}  (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
const shot = (page, name) => SHOTS && page.screenshot({ path: `${SHOTS}/${name}.png` });
const t0 = Date.now();

async function signUp(name, options) {
  const page = await device(options);
  await page.goto(`${base}/#invite=${INVITE}`);
  await page.getByLabel("Username").fill(name);
  await page.getByLabel("Password").fill(password);
  await button(page, "Create account").click();
  const key = (await page.locator("output.key").textContent()).trim();
  await shot(page, `recovery-${name}`);
  await page.getByLabel("I've stored it somewhere safe").check();
  await button(page, "Open Burrow").click();
  await chat(page, "Saved Messages").waitFor();
  return { page, key, name };
}
async function say(page, text) {
  await page.getByLabel("Message", { exact: true }).fill(text);
  await page.keyboard.press("Enter");
}
const sees = (page, text, timeout) => page.locator(".bubble", { hasText: text }).waitFor({ timeout });

try {
  // A made-up invite is refused.
  const stranger = await device();
  await stranger.goto(`${base}/#invite=nope`);
  await stranger.getByLabel("Username").fill(`x${run}`);
  await stranger.getByLabel("Password").fill(password);
  await button(stranger, "Create account").click();
  await stranger.getByText("That invite isn't valid").waitFor();
  await stranger.context().close();
  step("bad invite refused");

  const [a, b, c] = await Promise.all([signUp(`alice${run}`), signUp(`bob${run}`), signUp(`carol${run}`, { viewport: { width: 390, height: 780 } })]);
  step("three people signed up");

  // Saved Messages: note, file, image.
  await chat(a.page, "Saved Messages").click();
  await say(a.page, `note ${secretText}`);
  await sees(a.page, `note ${secretText}`);
  await a.page.locator("input[type=file]").setInputFiles([
    { name: `${secretFile}.txt`, mimeType: "text/plain", buffer: Buffer.from(`inside ${secretFile}`) },
    { name: "photo.png", mimeType: "image/png", buffer: png }]);
  await a.page.locator(".file", { hasText: secretFile }).waitFor();
  await a.page.waitForFunction(() => document.querySelector(".image img")?.naturalWidth > 0);
  await shot(a.page, "saved");
  step("saved a note, a file and an image");

  // One to one.
  await button(a.page, "New chat").click();
  await a.page.getByLabel("Username", { exact: true }).fill(b.name);
  await button(a.page, "Start chat").click();
  await a.page.getByPlaceholder("Message").waitFor();
  await say(a.page, `hello ${secretText}`);
  await chat(b.page, a.name).click();
  await button(b.page, "Accept").click();
  await sees(b.page, `hello ${secretText}`);
  await say(b.page, "hi back");
  await sees(a.page, "hi back");
  step("one-to-one chat both ways, first message readable");

  await b.page.locator(".msg", { hasText: "hello" }).hover();
  await b.page.locator(".msg", { hasText: "hello" }).getByRole("button", { name: "Save" }).click();
  await b.page.getByText("Added to Saved Messages.").waitFor();
  await say(a.page, "delete me");
  await sees(b.page, "delete me");
  await a.page.locator(".msg", { hasText: "delete me" }).getByRole("button", { name: "Delete" }).click();
  await a.page.locator("dialog").getByRole("button", { name: "Delete" }).click();
  await b.page.locator(".bubble", { hasText: "delete me" }).waitFor({ state: "detached" });
  step("save to Saved Messages, delete for everyone");

  // Emoji verification.
  await button(a.page, "Details").click();
  await button(a.page, "Verify").click();
  await button(b.page, "Accept").click();
  const emoji = async (p) => { await p.locator(".emoji li").nth(6).waitFor(); return p.locator(".emoji").textContent(); };
  const [ea, eb] = await Promise.all([emoji(a.page), emoji(b.page)]);
  assert.equal(ea, eb);
  await shot(a.page, "verify");
  await button(a.page, "They match").click();
  await button(b.page, "They match").click();
  await a.page.getByText(`${b.name} is verified.`).waitFor();
  step("emoji verification matches on both sides");

  // Group.
  await button(a.page, "New chat").click();
  await a.page.getByLabel("Group name").fill("Weekend");
  await a.page.getByLabel("Usernames, separated by commas").fill(`${b.name}, ${c.name}`);
  await button(a.page, "Create group").click();
  await a.page.getByRole("heading", { name: "Weekend" }).waitFor();
  await say(a.page, `group ${secretText}`);
  for (const { page } of [b, c]) {
    await chat(page, "Weekend").click();
    await button(page, "Accept").click();
    await sees(page, `group ${secretText}`);
  }
  await say(c.page, "count me in");
  await sees(b.page, "count me in");
  await shot(b.page, "group"); await shot(c.page, "group-phone");
  step("three-person group");

  // Reload keeps everything.
  await a.page.reload();
  await chat(a.page, b.name).click();
  await sees(a.page, "hi back");
  step("reload keeps chats readable");

  // New device: wrong key refused, right key restores history and files.
  const a2 = await device();
  await a2.goto(base);
  await a2.getByLabel("Username").fill(a.name);
  await a2.getByLabel("Password").fill(password);
  await button(a2, "Sign in").click();
  await a2.getByLabel("Recovery key").fill(b.key);
  await button(a2, "Unlock").click();
  await a2.getByText("doesn't match this account").waitFor();
  await a2.getByLabel("Recovery key").fill(a.key);
  await button(a2, "Unlock").click();
  await chat(a2, "Saved Messages").click();
  await sees(a2, `note ${secretText}`, 45000); // the first device may still be uploading keys
  const [download] = await Promise.all([a2.waitForEvent("download"), a2.locator(".file", { hasText: secretFile }).click()]);
  assert.equal(readFileSync(await download.path(), "utf8"), `inside ${secretFile}`);
  await a2.locator("textarea").fill("");
  await say(a2, "from my second device");
  await chat(a.page, "Saved Messages").click();
  await sees(a.page, "from my second device");
  step("second device unlocked with the recovery key, file moved across intact");

  // Signing out right after sending must not lose the message.
  await say(c.page, "sent just before leaving");
  await sees(c.page, "sent just before leaving");
  await c.page.getByRole("button", { name: "Back to chats" }).click();
  await button(c.page, "Settings").click();
  await button(c.page, "Sign out").click();
  await c.page.getByRole("dialog", { name: "Sign out?" }).getByRole("button", { name: "Sign out" }).click();
  await c.page.getByRole("heading", { name: "Sign in" }).waitFor({ timeout: 30000 });
  assert.equal(await c.page.evaluate(async () => localStorage.length + (await indexedDB.databases()).length), 0, "sign-out leaves data behind");
  await c.page.getByLabel("Username").fill(c.name);
  await c.page.getByLabel("Password").fill(password);
  await button(c.page, "Sign in").click();
  await c.page.getByLabel("Recovery key").fill(c.key);
  await button(c.page, "Unlock").click();
  await chat(c.page, "Weekend").click();
  await sees(c.page, "sent just before leaving", 45000);
  step("sign-out waits for backup, wipes the device, and history comes back");

  // Lost key: contacts are warned and sending stops until they check.
  const b2 = await device();
  await b2.goto(base);
  await b2.getByLabel("Username").fill(b.name);
  await b2.getByLabel("Password").fill(password);
  await button(b2, "Sign in").click();
  await button(b2, "I lost my recovery key").click();
  await button(b2, "Erase and start over").click();
  await b2.getByLabel("Password").fill(password);
  await button(b2, "Continue").click();
  await b2.locator("output.key").waitFor();
  await b2.getByLabel("I've stored it somewhere safe").check();
  await button(b2, "Open Burrow").click();
  await chat(b2, "Saved Messages").waitFor();
  await chat(a.page, b.name).click();
  await a.page.getByText("security keys changed").first().waitFor();
  await say(a.page, "should be held back");
  await a.page.getByText("Not sent. Someone's security keys changed").waitFor();
  assert.equal(await a.page.locator(".bubble", { hasText: "should be held back" }).count(), 0);
  await shot(a.page, "keys-changed");
  await button(a.page, "I've checked").click();
  await a.page.locator(".trust").waitFor({ state: "hidden" });
  await say(a.page, "after the reset");
  await chat(b2, a.name).click();
  await sees(b2, "after the reset");
  step("key reset warns contacts and blocks sending until reviewed");

  // The server must hold nothing readable.
  if (HS_DIR) {
    const found = (needle) => { try { return execFileSync("grep", ["-rlaF", needle, HS_DIR], { encoding: "utf8" }).trim(); } catch { return ""; } };
    assert.ok(found(a.name), "the scan should be able to find usernames");
    for (const needle of [secretText, secretFile, "photo.png", "hi back", "after the reset"]) assert.equal(found(needle), "", `server stores "${needle}" in the clear`);
    step("server storage has no message text, file names or file contents");
  }
  assert.deepEqual(problems, []);
  console.log("all passed");
} catch (error) {
  console.error(error, problems);
  await Promise.all(open.filter((p) => !p.isClosed()).map((p, i) => p.screenshot({ path: `${SHOTS ?? tmpdir()}/fail-${i}.png` })));
  process.exitCode = 1;
}
await browser.close();
