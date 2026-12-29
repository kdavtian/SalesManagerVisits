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
// a form that saves a login or a staff card must get the name exactly as it is stored; a customer, product or supplier may be called like a person
const RAW_PATH = /^\/((me|auth|staff|settings)(\/|\?|$)|users(\/\d+)?(\?|$))/;
const PLAIN_NAME_PATH = /^\/(customers|products|suppliers|purchases|pricelist|competitors|market|map)(\/|\?|$)/;

/** Rewrites the names in an answer, in place. */
export function localizePeople(path, body) {
  const map = people();
  if (!map || !body || typeof body !== "object" || RAW_PATH.test(path)) return body;
  const plain = !PLAIN_NAME_PATH.test(path);
  const walk = (node) => {
    if (Array.isArray(node)) {
      for (const x of node) if (x && typeof x === "object") walk(x);
      return;
    }
    // {name} of a row that is a customer, a product or a channel, whatever the address
    const thing = "erp_customer_id" in node || "erp_product_id" in node || "sales_channel" in node || "size_l" in node || "brand" in node || "code" in node;
    for (const key of Object.keys(node)) {
      const value = node[key];
      if (value && typeof value === "object") walk(value);
      else if (typeof value === "string" && PERSON_KEY.test(key) && !NOT_PERSON.test(key) && (key !== "name" || (plain && !thing))) {
        const hy = Object.hasOwn(map, value.trim()) ? map[value.trim()] : null;
        if (hy) node[key] = hy;
      }
    }
  };
  walk(body);
  return body;
}
