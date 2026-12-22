/**
 * Smoke test of the Cloudflare build (Workers + D1 + R2) under `wrangler dev`,
 * over real HTTP (plans/hosting-other-camps.md). The e2e scripts that open the
 * Bun database directly can't drive a Worker, so this one reads D1 through
 * `wrangler d1 execute` instead. Covers: sign-up, camp creation, feature
 * toggles, a prospect merge (one atomic D1 batch of raw SQL), a camp's own
 * structure kind placed on the map, a picture through R2 and back, a pass PDF
 * read and sliced in workerd (unpdf, pdf-lib), and the complete backup.
 *
 * Needs a fresh local database each run (a super admin is the first sign-up):
 *
 *   bun run cf:build
 *   bunx wrangler d1 migrations apply DB --local --persist-to .wrangler/e2e1
 *   bunx wrangler dev --config build/server/wrangler.json \
 *     --persist-to .wrangler/e2e1 --port 17940 --ip localhost
 *   E2E_PERSIST=.wrangler/e2e1 bun e2e/cloudflare-smoke.ts
 *
 * Use `localhost` throughout: React Router refuses an action whose Origin
 * doesn't match the request URL, so 127.0.0.1 vs localhost fails every POST.
 */
import { $ } from "bun";
import bwipjs from "bwip-js/node";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { scanCodesInEmbeddedImages } from "../app/lib/sap-qr.server";

const BASE = process.env.E2E_BASE_URL ?? "http://localhost:17940";
const PERSIST = process.env.E2E_PERSIST ?? ".wrangler/e2e1";
const ORIGIN = { origin: BASE };
let ok = 0;
let bad = 0;
const check = (name: string, cond: boolean, detail = "") => {
  if (cond) ok++;
  else bad++;
  console.log(
    `${cond ? "ok  " : "FAIL"} ${name}${detail ? `  (${detail})` : ""}`,
  );
};
const d1 = async (sql: string) => {
  const out =
    await $`bunx wrangler d1 execute DB --local --persist-to ${PERSIST} --json --command ${sql}`.quiet();
  return JSON.parse(out.stdout.toString())[0].results as Record<
    string,
    unknown
  >[];
};

// Password sign-up is off by default (passkey-first); a script needs it on.
await d1(
  "INSERT INTO instance_setting (id, allow_password_login) VALUES ('singleton', 1) ON CONFLICT(id) DO UPDATE SET allow_password_login = 1",
);

// 1. Sign up; the first account becomes super admin.
const email = `cf-${Date.now()}@example.com`;
const su = await fetch(`${BASE}/api/auth/sign-up/email`, {
  method: "POST",
  headers: { "content-type": "application/json", ...ORIGIN },
  body: JSON.stringify({ email, password: "verify123456", name: "CF Host" }),
});
const cookie = su.headers
  .getSetCookie()
  .map((c) => c.split(";")[0])
  .filter((c) => c?.includes("session_token"))
  .join("; ");
check("sign-up over D1", su.ok && cookie.length > 0, `HTTP ${su.status}`);
const H = { cookie, ...ORIGIN };

// 2. Create a camp and make it active.
const oc = await fetch(`${BASE}/api/auth/organization/create`, {
  method: "POST",
  headers: { "content-type": "application/json", ...H },
  body: JSON.stringify({ name: "Cloud Camp", slug: "cloudcamp" }),
});
const org = (await oc.json()) as { id?: string };
check("create a camp", oc.ok && !!org.id, `HTTP ${oc.status}`);
await fetch(`${BASE}/api/auth/organization/set-active`, {
  method: "POST",
  headers: { "content-type": "application/json", ...H },
  body: JSON.stringify({ organizationId: org.id }),
});

const post = (path: string, fields: Record<string, string>) =>
  fetch(`${BASE}${path}`, {
    method: "POST",
    headers: H,
    body: new URLSearchParams(fields),
    redirect: "manual",
  });
for (const feature of ["prospects", "wiki"]) {
  const r = await post("/settings", { feature, state: "on" });
  check(`turn on ${feature}`, r.ok, `HTTP ${r.status}`);
}

// 3. Prospect merge: reads, then one atomic D1 batch of raw SQL.
await post("/prospects", {
  intent: "addProspect",
  name: "Jenny Thread",
  status: "lead",
  handleKind: "facebook",
  handleValue: "https://facebook.com/jennythread",
});
await post("/prospects", {
  intent: "addProspect",
  name: "J. Thread",
  email: "jenny@example.com",
  status: "lead",
  handleKind: "facebook",
  handleValue: "https://facebook.com/jennythread",
});
const ps = await d1("SELECT id, name FROM prospect ORDER BY name");
const jenny = ps.find((p) => p.name === "Jenny Thread")?.id as string;
const dup = ps.find((p) => p.name === "J. Thread")?.id as string;
check("two prospects", ps.length === 2);
const m = await post(`/prospects/${dup}`, {
  intent: "merge",
  survivorId: jenny,
});
check(
  "merge redirects to the survivor",
  m.status === 302 && m.headers.get("location") === `/prospects/${jenny}`,
  `HTTP ${m.status} → ${m.headers.get("location")}`,
);
const after = await d1("SELECT id, email FROM prospect");
const handles = await d1("SELECT prospect_id FROM prospect_handle");
check(
  "merged: one prospect, email filled, duplicate handle collapsed",
  after.length === 1 &&
    after[0]?.email === "jenny@example.com" &&
    handles.length === 1 &&
    handles[0]?.prospect_id === jenny,
  JSON.stringify({ after, handles }),
);

// 4. Picture upload to R2 and back.
// biome-ignore format: a 1x1 PNG
const png = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
const fd = new FormData();
fd.append("file", new Blob([png], { type: "image/png" }), "dot.png");
const up = await fetch(`${BASE}/api/media`, {
  method: "POST",
  headers: H,
  body: fd,
});
const upBody = (await up.json()) as { id?: string };
check("upload a picture", up.ok && !!upBody.id, `HTTP ${up.status}`);
const got = await fetch(`${BASE}/media/${upBody.id}/full`, { headers: H });
const gotBytes = new Uint8Array(await got.arrayBuffer());
check(
  "the original comes back byte-for-byte",
  got.ok &&
    gotBytes.length === png.length &&
    gotBytes.every((b, i) => b === png[i]),
  `HTTP ${got.status}, ${gotBytes.length} bytes`,
);

// 4b. A camp's own structure kind (plans/custom-structures.md): defined over
// D1, placed on the map, and refused once archived.
await post("/settings", { feature: "map", state: "on" });
await post("/editions", {
  intent: "create",
  year: "2026",
  event: "burning-man",
});
const mk = await post("/map/structures.data", {
  intent: "save",
  label: "L kitchen",
  groupName: "Camp",
  color: "#e64980",
  shape: "outline",
  outline: JSON.stringify([
    { x: 0, y: 0 },
    { x: 0.5, y: 0 },
    { x: 0.5, y: 0.5 },
    { x: 1, y: 0.5 },
    { x: 1, y: 1 },
    { x: 0, y: 1 },
  ]),
  width: "30",
  height: "20",
  tallFt: "9",
  tags: '["structure"]',
});
const [sk] = await d1("SELECT id, value FROM structure_kind");
check(
  "define a camp structure",
  mk.ok && String(sk?.value ?? "").startsWith("x-"),
  `HTTP ${mk.status}`,
);
const placeIt = () =>
  post("/map.data", {
    intent: "addObject",
    kind: String(sk?.value),
    x: "10",
    y: "10",
  });
const placed = await placeIt();
const objs = await d1(
  `SELECT width, tall_ft FROM map_object WHERE kind = '${sk?.value}'`,
);
check(
  "place it on the map at its own size",
  placed.ok && objs[0]?.width === 30 && objs[0]?.tall_ft === 9,
  `HTTP ${placed.status} ${JSON.stringify(objs)}`,
);
const mapPage = await fetch(`${BASE}/map`, { headers: H });
check("the map renders with it", mapPage.ok, `HTTP ${mapPage.status}`);
await post("/map/structures.data", { intent: "archive", id: String(sk?.id) });
const refused = await placeIt();
check(
  "an archived kind can't be placed",
  refused.status === 400,
  `HTTP ${refused.status}`,
);

// Deleting an unused kind is one atomic batch (its wiki links + the row).
await post("/map/structures.data", {
  intent: "save",
  label: "Spare",
  color: "#868e96",
  shape: "rect",
  width: "10",
  height: "10",
  tallFt: "8",
  tags: "[]",
});
const [spare] = await d1("SELECT id FROM structure_kind WHERE label = 'Spare'");
const del = await post("/map/structures.data", {
  intent: "delete",
  id: String(spare?.id),
});
const left = await d1("SELECT id FROM structure_kind WHERE label = 'Spare'");
check(
  "delete an unused kind",
  del.ok && left.length === 0,
  `HTTP ${del.status}`,
);

// 4c. Setup passes: import a vendor-shaped PDF, then download one pass. Reading
// text and QR images (unpdf) and slicing (pdf-lib) both run in workerd here,
// which `bun test` can't show. Invented codes: a real pass never goes in a repo.
await post("/settings", { feature: "passes", state: "on" });
const PASS_CODES = ["1010100001", "2020200002"];
const pdf = await PDFDocument.create();
const font = await pdf.embedFont(StandardFonts.Helvetica);
for (const [i, scan] of PASS_CODES.entries()) {
  const qr = await pdf.embedPng(
    new Uint8Array(
      await bwipjs.toBuffer({
        bcid: "qrcode",
        text: scan,
        scale: 3,
        backgroundcolor: "FFFFFF",
      }),
    ),
  );
  const page = pdf.addPage([612, 792]);
  const line = (t: string, y: number, size = 10) =>
    page.drawText(t, { x: 55, y, size, font });
  line(`Ticket ID 99000000${i}`, 700);
  line("Confirmation Id", 685);
  line("1ZZZZZZ000000000", 670);
  line("Placement Setup Pass (SAP) 8/24 & Later", 655);
  line("Black Rock City: Access 2026", 640);
  line(`Security code: 1/Zz/aaa+bbb/ccc${i}`, 50, 8);
  page.drawImage(qr, { x: 400, y: 600, width: 120, height: 120 });
}
const order = new FormData();
order.set("intent", "importPasses");
order.set(
  "file",
  new File([new Uint8Array(await pdf.save())], "order.pdf", {
    type: "application/pdf",
  }),
);
const imp = await fetch(`${BASE}/passes.data`, {
  method: "POST",
  headers: H,
  body: order,
});
const stock = await d1(
  "SELECT id, scan_code FROM setup_pass_stock ORDER BY scan_code",
);
check(
  "import a pass PDF: text and QR codes read",
  imp.ok && stock.map((s) => s.scan_code).join() === PASS_CODES.join(),
  `HTTP ${imp.status} ${JSON.stringify(stock)}`,
);
const [me] = await d1("SELECT id FROM membership");
const passId = String(stock[0]?.id);
await post("/passes.data", {
  intent: "assignStock",
  id: passId,
  granteeRef: `m:${me?.id}`,
});
await post("/passes.data", { intent: "releaseStock", id: passId });
const passPdf = await fetch(`${BASE}/sap/pass/${passId}`, { headers: H });
const codes = passPdf.ok
  ? await scanCodesInEmbeddedImages(new Uint8Array(await passPdf.arrayBuffer()))
  : [];
check(
  "download a pass: a PDF holding only its own code",
  codes.join() === PASS_CODES[0],
  `HTTP ${passPdf.status} ${codes.join()}`,
);

// 5. The complete backup: SQL dump + the R2 file.
const bk = await fetch(`${BASE}/export-db`, { headers: H });
const tgz = new Uint8Array(await bk.arrayBuffer());
await Bun.write("data/cf-backup.tar.gz", tgz);
const list = (
  await $`tar -tzf data/cf-backup.tar.gz`.quiet()
).stdout.toString();
check(
  "backup holds the SQL dump and the picture",
  bk.ok &&
    list.includes("camptool.sql") &&
    list.includes(`uploads/${org.id}/${upBody.id}`),
  list.replaceAll("\n", " "),
);

console.log(`\n${ok} passed, ${bad} failed`);
process.exit(bad ? 1 : 0);
