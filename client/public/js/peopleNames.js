// People's names in the language of the app (owner, 2026-12-30: "Artakի մոտ -- why half English?"). The server's answers carry the login's
// Latin name under some sixty keys (user_name, changed_by_name, sales_manager_name_snapshot, cash_place.name ...); they are worded in ONE
// place, as an answer arrives (api/core.js), from the list /api/me brings (server team/peopleNames.js). English: nothing changes.
// Only a value that IS a person's name is touched, and never a customer's, a product's or a channel's name.
import { getLang } from "./i18n.js";
import { state } from "./state.js";

const people = () => (getLang() === "hy" ? state.user?.people_hy : null);

/** One name, for a place that writes it by itself. */
export const personName = (name) => people()?.[String(name ?? "").trim()] ?? name;

// keys that hold a person: "..._name", "..._name_snapshot", and a few short ones
const PERSON_KEY = /(^|_)name(_snapshot)?$|^(from|to|by|rep|who|user|holder|manager|driver|sender|receiver|recipient|assignee|author|person|contact)$/;
const NOT_PERSON = /customer|product|brand|supplier|shop|channel|category|account|region|partner|file|legal|line|route|template|field|group|custom/;
// a form that saves a login or a staff card must get the name exactly as it is stored
const RAW_PATH = /^\/((me|auth|staff|settings)(\/|\?|$)|users(\/\d+)?(\?|$))/;
// a bare "name" may be anybody's or anything's (a cash desk, a shop called "Artak"), and a form may save it back: it is worded only in a list
// known to be of people, or on a row with a role or a position
const PEOPLE_LIST = /^(people|reps|managers|users|recipients|senders|drivers|by_person|by_rep|by_user|incoming|outgoing|cash_place|colleagues|assignees|holders|no_desk|reps_without_desk|without_desk)$/;
const PEOPLE_PATH = /^\/(users\/(plannable|assignable-managers)|payments\/eligible-managers|cash-handoffs\/senders|birthdays|dashboard\/rep-progress|delivery\/drivers|audit\/people|visit-plans\/team-today)/;

/** Rewrites the names in an answer, in place. */
export function localizePeople(path, body) {
  const map = people();
  if (!map || !body || typeof body !== "object" || RAW_PATH.test(path)) return body;
  const walk = (node, people) => {
    if (Array.isArray(node)) {
      for (const x of node) if (x && typeof x === "object") walk(x, people);
      return;
    }
    const thing = "erp_customer_id" in node || "erp_product_id" in node || "sales_channel" in node || "code" in node;
    // ("place": where cash is and who holds it -- on a payment and on the totals of the list, matched by name)
    const person = !thing && (people || typeof node.place === "string" || typeof node.role === "string" || typeof node.position === "string");
    for (const key of Object.keys(node)) {
      const value = node[key];
      if (value && typeof value === "object") walk(value, PEOPLE_LIST.test(key));
      else if (typeof value === "string" && PERSON_KEY.test(key) && !NOT_PERSON.test(key) && (key !== "name" || person)) {
        const hy = Object.hasOwn(map, value.trim()) ? map[value.trim()] : null;
        if (hy) node[key] = hy;
      }
    }
  };
  walk(body, PEOPLE_PATH.test(path));
  return body;
}
