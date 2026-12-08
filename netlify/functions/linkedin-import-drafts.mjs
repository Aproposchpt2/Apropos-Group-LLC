import { DRAFTS, QUEUE_RESET } from "./_shared/linkedin-draft-manifest.mjs";
import { deleteQueuedPost, linkedinStore, listQueue, saveQueuedPost } from "./_shared/linkedin-automation.mjs";

function pacificEleven(dateText) {
  const noonUtc = new Date(`${dateText}T12:00:00Z`);
  if (Number.isNaN(noonUtc.getTime()) || noonUtc.toISOString().slice(0, 10) !== dateText) throw new Error("Invalid draft date");
  const zone = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", timeZoneName: "shortOffset" })
    .formatToParts(noonUtc).find((part) => part.type === "timeZoneName")?.value;
  const match = zone?.match(/^GMT([+-])(\d{1,2})(?::(\d{2}))?$/);
  if (!match) throw new Error("Pacific time offset unavailable");
  const minutes = (match[1] === "-" ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3] || 0));
  return new Date(noonUtc.getTime() - 60 * 60 * 1000 - minutes * 60 * 1000).toISOString();
}

function dayPlus(dateText, days) {
  const date = new Date(`${dateText}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

// One-time queue replacement: drops unpublished posts that are not in the current manifest.
export async function resetQueue(posts, drafts, store, remove = deleteQueuedPost, resetKey = QUEUE_RESET) {
  if (!resetKey || await store.get(resetKey)) return posts;
  const keep = new Set(drafts.map((d) => d.key));
  const removed = [];
  for (const post of posts) {
    if (post.status === "published" || (post.importKey && keep.has(post.importKey))) continue;
    await remove(post.id);
    removed.push(post.id);
  }
  await store.set(resetKey, JSON.stringify({ removed: removed.length, at: new Date().toISOString() }));
  console.log(`LinkedIn queue reset: ${removed.length} unpublished posts removed`);
  return posts.filter((p) => !removed.includes(p.id));
}

export async function importDrafts(drafts = DRAFTS, existing = null, save = saveQueuedPost, ledger = null, remove = deleteQueuedPost) {
  const store = ledger ?? linkedinStore();
  const posts = await resetQueue(existing ?? await listQueue(), drafts, store, remove);
  const currentTime = new Date();
  const occupied = new Set(posts.filter((p) => p.status !== "published").map((p) => p.scheduledFor));
  const seen = new Set(posts.map((p) => p.text));
  const keys = new Set(posts.map((p) => p.importKey).filter(Boolean));
  const created = [];
  for (const draft of drafts) {
    if (!draft.key || !draft.preferredDate || !draft.text?.trim() || draft.text.length > 3000) throw new Error("Invalid draft manifest entry");
    if (draft.media && (draft.media.type !== "image" || !draft.media.url || !draft.media.previewUrl)) throw new Error("Invalid draft media entry");
    const ledgerKey = `imported/${draft.key}`;
    const current = posts.find((p) => p.importKey === draft.key);
    if (current) {
      // The display title is label-only metadata (never published), so it is kept in step on every post.
      if (draft.title && current.title !== draft.title) {
        current.title = draft.title;
        current._titleChanged = true;
        if (current.status !== "draft" || current.approvedAt) { const { _titleChanged, ...rest } = current; await save({ ...rest, updatedAt: new Date().toISOString() }); }
      }
      // Keep an unapproved draft in step with the manifest (graphic and date); approved drafts are never changed.
      if (current.status === "draft" && !current.approvedAt) {
        const media = draft.media ?? null;
        const wanted = pacificEleven(draft.preferredDate);
        const move = wanted !== current.scheduledFor && new Date(wanted) > currentTime && !occupied.has(wanted);
        const restyle = JSON.stringify(current.media ?? null) !== JSON.stringify(media);
        if (move || restyle || current._titleChanged) {
          if (move) { occupied.delete(current.scheduledFor); occupied.add(wanted); }
          const { _titleChanged, ...rest } = current;
          await save({ ...rest, media, scheduledFor: move ? wanted : current.scheduledFor, updatedAt: new Date().toISOString() });
        }
      }
      continue;
    }
    if (keys.has(draft.key) || await store.get(ledgerKey)) continue;
    if (seen.has(draft.text)) {
      await store.set(ledgerKey, "already-present");
      continue;
    }
    let date = draft.preferredDate;
    let scheduledFor = pacificEleven(date);
    for (let attempt = 0; new Date(scheduledFor) <= currentTime && attempt < 183; attempt++) {
      date = dayPlus(date, 2);
      scheduledFor = pacificEleven(date);
    }
    if (new Date(scheduledFor) <= currentTime) throw new Error("No future cadence slot available for draft");
    for (let attempt = 0; occupied.has(scheduledFor) && attempt < 30; attempt++) {
      date = dayPlus(date, 2);
      scheduledFor = pacificEleven(date);
    }
    if (occupied.has(scheduledFor)) throw new Error("No available cadence slot for draft");
    const now = new Date().toISOString();
    const post = {
      id: draft.id || crypto.randomUUID(), importKey: draft.key, title: draft.title || null, text: draft.text, media: draft.media ?? null, scheduledFor,
      timeZone: "America/Los_Angeles", status: "draft", approvedAt: null,
      publishedAt: null, postId: null, createdAt: now, updatedAt: now, lastError: null,
    };
    await save(post);
    await store.set(ledgerKey, post.id);
    created.push(post);
    occupied.add(scheduledFor);
    seen.add(draft.text);
    keys.add(draft.key);
  }
  return created;
}

export default async () => {
  const created = await importDrafts();
  console.log(`LinkedIn draft import: ${created.length} created`);
};

export const config = { schedule: "0 * * * *" };
