import { syncProgressEvents, getProgress } from '../services/readerAuth.js';
import {
  STORAGE_KEYS,
  getLikedPostIds,
  setLikedPostIds,
  getSavedPostIds,
  setSavedPostIds,
  getReadPostIds,
  setReadPostIds,
  getStorageOwner,
  setStorageOwner,
  clearReaderAccountData,
  migrateLegacyKeysIfSafe,
  setStreakDataFromServer,
  setStoredTheme,
  toLocalDateString,
} from './storage.js';

export const ACTIVITY_QUALIFYING_CRITERIA = 'Finishing a lesson (read event) or viewing a story slide';

let syncTimer = null;
let isSyncing = false;
let activeUserId = null;
let syncEpoch = 0;

function getQueue() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.QUEUE);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveQueue(queue) {
  try {
    localStorage.setItem(STORAGE_KEYS.QUEUE, JSON.stringify(queue));
  } catch {}
}

export function getSyncEpoch() {
  return syncEpoch;
}

export function setActiveSyncUser(userId) {
  syncEpoch++;
  activeUserId = userId || null;
  if (!activeUserId && syncTimer) {
    clearTimeout(syncTimer);
    syncTimer = null;
  }
}

export function hasPendingSyncEvents() {
  if (!activeUserId) return false;
  const owner = `user:${activeUserId}`;
  return getQueue().some((ev) => ev.owner === owner);
}

/**
 * Queues an activity event only when signed in. Guests stay strictly local.
 */
export function recordActivity(postId, type) {
  if (!postId || !['read', 'like', 'save', 'unlike', 'unsave'].includes(type)) return;
  if (!activeUserId) return; // Guests send no sync requests

  const now = new Date();
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Kolkata';

  const event = {
    id: `${postId}_${type}_${now.getTime()}_${Math.random().toString(36).slice(2, 7)}`,
    owner: `user:${activeUserId}`,
    postId,
    type,
    timestamp: now.toISOString(),
    tz,
  };

  const queue = getQueue();
  queue.push(event);
  saveQueue(queue);

  scheduleFlush();
}

export function scheduleFlush(delayMs = 2000) {
  if (!activeUserId) return;
  if (syncTimer) clearTimeout(syncTimer);
  syncTimer = setTimeout(flushQueue, delayMs);
}

export async function flushQueue() {
  if (!activeUserId || isSyncing) return false;
  if (typeof navigator !== 'undefined' && !navigator.onLine) return false;

  const owner = `user:${activeUserId}`;
  const epochAtStart = syncEpoch;
  const queue = getQueue().filter((ev) => ev.owner === owner);
  if (queue.length === 0) return true;

  isSyncing = true;
  try {
    const batch = queue.slice(0, 100);
    const res = await syncProgressEvents(batch);
    if (epochAtStart !== syncEpoch) return false;

    if (res && res.ok) {
      const sentIds = new Set(batch.map((e) => e.id));
      // Re-read the latest queue so events added while the request was in flight are preserved
      const remaining = getQueue().filter((e) => !sentIds.has(e.id));
      saveQueue(remaining);
      if (remaining.some((e) => e.owner === owner)) {
        scheduleFlush(1000);
      }
      return true;
    }
    return false;
  } catch (err) {
    if (err.status === 401) {
      // Session expired; stop retrying until user re-authenticates
      setActiveSyncUser(null);
      return false;
    }
    console.warn('[progressSync] Background sync delayed:', err.message);
    if (epochAtStart === syncEpoch && activeUserId) {
      scheduleFlush(10000);
    }
    return false;
  } finally {
    isSyncing = false;
  }
}

/**
 * Flush all pending events before logout; returns true if queue is now empty or no pending events.
 */
export async function flushBeforeLogout() {
  if (!activeUserId) return true;
  if (!hasPendingSyncEvents()) return true;
  const ok = await flushQueue();
  return ok && !hasPendingSyncEvents();
}

/**
 * On login or session restore:
 * - Isolate accounts so Account A's cached data never leaks into Account B.
 * - Merge guest activity only if signing in from a guest session.
 * - Replay pending events, fetch server progress, and notify UI to update without reload.
 */
export async function initialSyncOnLogin(userId) {
  if (!userId) return null;
  const targetOwner = `user:${userId}`;
  const prevOwner = getStorageOwner();

  if (prevOwner && prevOwner !== 'guest' && prevOwner !== targetOwner) {
    // Previous account's session expired without explicit logout -> wipe its cached data
    clearReaderAccountData();
  }

  migrateLegacyKeysIfSafe(targetOwner);
  setActiveSyncUser(userId);
  const epochAtStart = syncEpoch;

  // If signing in from a guest session, queue guest likes/saves/reads for upload
  if (prevOwner === 'guest') {
    const guestLikes = getLikedPostIds();
    const guestSaves = getSavedPostIds();
    const guestReads = getReadPostIds();
    for (const id of guestLikes) recordActivity(id, 'like');
    for (const id of guestSaves) recordActivity(id, 'save');
    for (const id of guestReads) recordActivity(id, 'read');
  }

  setStorageOwner(targetOwner);

  try {
    // Flush pending events first so server reflects offline unlike/unsave/like/save
    await flushQueue();
    if (epochAtStart !== syncEpoch) return null;

    const { progress } = await getProgress();
    if (epochAtStart !== syncEpoch || !progress) return null;

    const likesSet = new Set(progress.likes || []);
    const savesSet = new Set(progress.saves || []);
    const readsSet = new Set(progress.readPostIds || []);

    // Apply any still-pending local events on top of server state (latest action wins)
    const pending = getQueue().filter((e) => e.owner === targetOwner);
    for (const ev of pending) {
      if (ev.type === 'like') likesSet.add(ev.postId);
      else if (ev.type === 'unlike') likesSet.delete(ev.postId);
      else if (ev.type === 'save') savesSet.add(ev.postId);
      else if (ev.type === 'unsave') savesSet.delete(ev.postId);
      else if (ev.type === 'read') readsSet.add(ev.postId);
    }

    setLikedPostIds(likesSet);
    setSavedPostIds(savesSet);
    setReadPostIds(readsSet);

    const streakCount = Number(progress.currentStreak) || 0;
    setStreakDataFromServer(streakCount, streakCount > 0 ? toLocalDateString() : '');

    if (progress.preferences?.theme) {
      setStoredTheme(progress.preferences.theme);
    }

    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('bitbytes:progress-synced', { detail: { userId, progress } }));
    }

    return progress;
  } catch (err) {
    console.warn('[progressSync] Initial sync failed:', err.message);
    return null;
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    if (activeUserId && hasPendingSyncEvents()) {
      scheduleFlush(500);
    }
  });
}
