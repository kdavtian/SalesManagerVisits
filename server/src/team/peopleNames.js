// A person's name in Armenian (owner, 2026-12-30: "Artakի մոտ -- why half English? Across the entire app"). users.name is the login's Latin
// name, users.name_hy the full Armenian one ("printed on order blanks"). On a screen or in a message the Armenian name is as long as the
// Latin one: "Artak" -> "Արտակ", "Artak Petrosyan" -> "Արտակ Պետրոսյան". Without name_hy a common first name is still known (below); anything
// else stays as it is. The app gets the whole list with /api/me and words every name through it (client/public/js/peopleNames.js); the
// server's own Armenian texts use hyName().
import { pool } from "../db/pool.js";

const FIRST = {
  aharon: "Ահարոն", albert: "Ալբերտ", alina: "Ալինա", amalya: "Ամալյա", ani: "Անի", anahit: "Անահիտ", anna: "Աննա", ara: "Արա", aram: "Արամ", armen: "Արմեն", arman: "Արման",
  armine: "Արմինե", arsen: "Արսեն", artak: "Արտակ", artur: "Արթուր", arthur: "Արթուր", artyom: "Արտյոմ", ashot: "Աշոտ", astghik: "Աստղիկ", avet: "Ավետ", davit: "Դավիթ",
  david: "Դավիթ", edgar: "Էդգար", eduard: "Էդուարդ", emma: "Էմմա", erik: "Էրիկ", gagik: "Գագիկ", garik: "Գարիկ", gayane: "Գայանե", gevorg: "Գևորգ", gor: "Գոռ", grigor: "Գրիգոր",
  gurgen: "Գուրգեն", hakob: "Հակոբ", harutyun: "Հարություն", hasmik: "Հասմիկ", hayk: "Հայկ", hovhannes: "Հովհաննես", hrant: "Հրանտ", karen: "Կարեն", karine: "Կարինե",
  koryun: "Կորյուն", levon: "Լևոն", liana: "Լիանա", lilit: "Լիլիթ", lusine: "Լուսինե", manuk: "Մանուկ", mane: "Մանե", mariam: "Մարիամ", martin: "Մարտին", meri: "Մերի",
  mher: "Մհեր", mikayel: "Միքայել", mkrtich: "Մկրտիչ", nairi: "Նաիրի", narek: "Նարեկ", nare: "Նարե", narine: "Նարինե", nune: "Նունե", poghos: "Պողոս", petros: "Պետրոս",
  rafael: "Ռաֆայել", robert: "Ռոբերտ", ruben: "Ռուբեն", samvel: "Սամվել", sargis: "Սարգիս", sergey: "Սերգեյ", sevak: "Սևակ", sona: "Սոնա", suren: "Սուրեն", tatev: "Տաթև",
  tigran: "Տիգրան", vahan: "Վահան", vahe: "Վահե", vardan: "Վարդան", vazgen: "Վազգեն", vigen: "Վիգեն", yana: "Յանա", zara: "Զառա", zaven: "Զավեն",
};
const words = (s) => String(s ?? "").trim().split(/\s+/).filter(Boolean);

/** The Armenian name to show for a login, or null when none is known. */
export function armenianName(name, nameHy) {
  const latin = words(name);
  const hy = words(nameHy);
  if (!latin.length || /[\u0531-\u0587]/.test(name)) return null; // written in Armenian already
  if (hy.length) return hy.slice(0, latin.length).join(" ");
  return latin.length === 1 ? (FIRST[latin[0].toLowerCase()] ?? null) : null;
}

/** { "Artak": "Արտակ", ... } of every login, also former ones (their names stand on old records). Two people of one name and two Armenian ones: left out. */
export async function peopleHy(db = pool) {
  // the shops' KAD OS logins are no colleagues
  const { rows } = await db.query("SELECT name, name_hy FROM users u WHERE btrim(COALESCE(name, '')) <> '' AND NOT EXISTS (SELECT 1 FROM partner_links l WHERE l.user_id = u.id)");
  const out = new Map();
  for (const r of rows) {
    const key = r.name.trim();
    const hy = armenianName(key, r.name_hy);
    if (!hy) continue;
    if (out.has(key) && out.get(key) !== hy) out.set(key, null);
    else if (!out.has(key)) out.set(key, hy);
  }
  return Object.fromEntries([...out].filter(([, hy]) => hy));
}

/** One name for an Armenian text of the server (a notification, a Telegram post). Never fails: the name as it is at worst. */
export async function hyName(name, db = pool) {
  if (!name) return name ?? "";
  try {
    const { rows } = await db.query("SELECT name, name_hy FROM users WHERE btrim(name) = $1", [String(name).trim()]);
    const known = new Set(rows.map((r) => armenianName(r.name, r.name_hy)).filter(Boolean));
    return known.size === 1 ? [...known][0] : name;
  } catch {
    return name;
  }
}
