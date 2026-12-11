// Who has a shared purchase draft open right now (owner, 2026-12-11: "show who is in this draft now").
// Every read or change of a draft (the screen asks every 15 s while the draft is open: client views/purchases/liveDraft.js) counts as
// "I am here"; somebody not heard from for HERE_MS has left (a locked phone, a hidden tab, the screen closed).
// Kept in this process's memory: the app runs as one Node process (Dockerfile CMD, one `app` service), and a restart forgets at most
// 15 s of "who is here" -- nothing that has to survive. No table, nothing to clean up in the database.
export const HERE_MS = 45000;

const drafts = new Map(); // draft id -> Map(user id -> { name, at })
let clock = () => Date.now();

/** Tests only: a clock they can move. */
export function setPresenceClock(fn) {
  clock = fn ?? (() => Date.now());
}

function prune(id, now) {
  const users = drafts.get(id);
  if (!users) return null;
  for (const [uid, p] of users) if (now - p.at > HERE_MS) users.delete(uid);
  if (!users.size) {
    drafts.delete(id);
    return null;
  }
  return users;
}

/**
 * `user` has draft `id` open now; returns the others who have it open: [{ id, name }] (never `user`, in the order they came).
 * `nameOf(userId)` is asked only the first time a person arrives (their name is kept while they stay).
 */
export async function markHere(id, user, nameOf) {
  try {
    return await mark(id, user, nameOf);
  } catch {
    // "who is here" is a hint: a failed name lookup never turns a saved change into an error (review 2026-12-11)
    return [];
  }
}

async function mark(id, user, nameOf) {
  const now = clock();
  // the whole list is pruned now and then, so drafts nobody opens again do not stay in memory
  if (drafts.size > 50) for (const key of [...drafts.keys()]) prune(key, now);
  let users = prune(id, now);
  const me = Number(user.id);
  const had = users?.get(me);
  const name = had ? had.name : String((await nameOf(me)) ?? "");
  users = drafts.get(id) ?? new Map();
  users.set(me, { name, at: now });
  drafts.set(id, users);
  return [...users].filter(([uid]) => uid !== me).map(([uid, p]) => ({ id: uid, name: p.name }));
}

/** The draft is gone (deleted or made into a purchase): nobody is in it any more. */
export function forgetDraft(id) {
  drafts.delete(id);
}
