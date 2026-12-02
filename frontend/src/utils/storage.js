import { recordActivity } from './progressSync.js';

/**
 * Safe localStorage utilities for likes, saves, reading history, streaks, and theme.
 * Single source of truth for storage keys and owner-scoped data isolation.
 */

export const STORAGE_KEYS = {
  LIKES: 'bitbytes_liked_posts',
  SAVES: 'bitbytes_saved_posts',
  READ_POSTS: 'bitbytes_read_posts',
  STREAK: 'bitbytes_streak_data',
  THEME: 'bitbytes_theme_mode',
  OWNER: 'bitbytes_storage_owner',
  GUEST_ACTIVITY: 'bitbytes_guest_activity_dates',
  QUEUE: 'bitbytes_offline_event_queue',
};

const LEGACY_KEYS = ['bitbytes_likes', 'bitbytes_saved'];

export function getUserTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Kolkata';
  } catch {
    return 'Asia/Kolkata';
  }
}

export function toLocalDateString(date = new Date(), tz = getUserTimeZone()) {
  try {
    return new Date(date).toLocaleDateString('en-CA', { timeZone: tz });
  } catch {
    return new Date(date).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  }
}

export function prevCalendarDay(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d - 1, 12, 0, 0));
  return dt.toISOString().slice(0, 10);
}

function safeGet(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function safeSet(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (err) {
    console.warn(`[BitBytes] LocalStorage write failed for ${key}:`, err);
  }
}

export function getStorageOwner() {
  try {
    return localStorage.getItem(STORAGE_KEYS.OWNER) || 'guest';
  } catch {
    return 'guest';
  }
}

export function setStorageOwner(owner) {
  try {
    localStorage.setItem(STORAGE_KEYS.OWNER, owner);
  } catch {}
}

/**
 * Safely migrate legacy keys (`bitbytes_likes`, `bitbytes_saved`) only when
 * ownership is guest/unset; otherwise discard them to prevent cross-account leaks.
 */
export function migrateLegacyKeysIfSafe(currentOwner) {
  try {
    const oldLikesRaw = localStorage.getItem('bitbytes_likes');
    const oldSavesRaw = localStorage.getItem('bitbytes_saved');
    if (!oldLikesRaw && !oldSavesRaw) return;

    const existingOwner = localStorage.getItem(STORAGE_KEYS.OWNER);
    const safeToMerge = !existingOwner || existingOwner === 'guest' || existingOwner === currentOwner;

    if (safeToMerge) {
      if (oldLikesRaw) {
        const oldLikes = JSON.parse(oldLikesRaw);
        if (Array.isArray(oldLikes) && oldLikes.length > 0) {
          const merged = new Set([...getLikedPostIds(), ...oldLikes]);
          safeSet(STORAGE_KEYS.LIKES, Array.from(merged));
        }
      }
      if (oldSavesRaw) {
        const oldSaves = JSON.parse(oldSavesRaw);
        if (Array.isArray(oldSaves) && oldSaves.length > 0) {
          const merged = new Set([...getSavedPostIds(), ...oldSaves]);
          safeSet(STORAGE_KEYS.SAVES, Array.from(merged));
        }
      }
    }

    for (const k of LEGACY_KEYS) {
      localStorage.removeItem(k);
    }
  } catch {}
}

/**
 * Clear all reader account/session data while preserving theme preference.
 */
export function clearReaderAccountData() {
  try {
    localStorage.removeItem(STORAGE_KEYS.LIKES);
    localStorage.removeItem(STORAGE_KEYS.SAVES);
    localStorage.removeItem(STORAGE_KEYS.READ_POSTS);
    localStorage.removeItem(STORAGE_KEYS.STREAK);
    localStorage.removeItem(STORAGE_KEYS.GUEST_ACTIVITY);
    localStorage.removeItem(STORAGE_KEYS.QUEUE);
    for (const k of LEGACY_KEYS) {
      localStorage.removeItem(k);
    }
    setStorageOwner('guest');
  } catch {}
}

// LIKES
export function getLikedPostIds() {
  const ids = safeGet(STORAGE_KEYS.LIKES, []);
  return new Set(Array.isArray(ids) ? ids : []);
}

export function setLikedPostIds(ids) {
  safeSet(STORAGE_KEYS.LIKES, Array.from(ids));
}

export function togglePostLike(postId) {
  const set = getLikedPostIds();
  if (set.has(postId)) {
    set.delete(postId);
    safeSet(STORAGE_KEYS.LIKES, Array.from(set));
    recordActivity(postId, 'unlike');
  } else {
    set.add(postId);
    safeSet(STORAGE_KEYS.LIKES, Array.from(set));
    recordActivity(postId, 'like');
  }
  return set.has(postId);
}

// SAVES
export function getSavedPostIds() {
  const ids = safeGet(STORAGE_KEYS.SAVES, []);
  return new Set(Array.isArray(ids) ? ids : []);
}

export function setSavedPostIds(ids) {
  safeSet(STORAGE_KEYS.SAVES, Array.from(ids));
}

export function togglePostSave(postId) {
  const set = getSavedPostIds();
  if (set.has(postId)) {
    set.delete(postId);
    safeSet(STORAGE_KEYS.SAVES, Array.from(set));
    recordActivity(postId, 'unsave');
  } else {
    set.add(postId);
    safeSet(STORAGE_KEYS.SAVES, Array.from(set));
    recordActivity(postId, 'save');
  }
  return set.has(postId);
}

// READ POSTS (Story Rings & Read tracking)
export function getReadPostIds() {
  const ids = safeGet(STORAGE_KEYS.READ_POSTS, []);
  return new Set(Array.isArray(ids) ? ids : []);
}

export function setReadPostIds(ids) {
  safeSet(STORAGE_KEYS.READ_POSTS, Array.from(ids));
}

export function getGuestActivityByDate() {
  const map = safeGet(STORAGE_KEYS.GUEST_ACTIVITY, {});
  return map && typeof map === 'object' ? map : {};
}

export function markPostAsRead(postId) {
  if (!postId) return;
  const set = getReadPostIds();
  if (!set.has(postId)) {
    set.add(postId);
    safeSet(STORAGE_KEYS.READ_POSTS, Array.from(set));

    const today = toLocalDateString();
    const act = getGuestActivityByDate();
    act[today] = (act[today] || 0) + 1;
    safeSet(STORAGE_KEYS.GUEST_ACTIVITY, act);

    updateStreakOnRead(today);
    recordActivity(postId, 'read');

    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('bitbytes:post-read', { detail: { postId } }));
    }
  }
}

function updateStreakOnRead(today) {
  const data = safeGet(STORAGE_KEYS.STREAK, { count: 0, lastDate: '' });
  if (data.lastDate === today) {
    if (!data.count) {
      safeSet(STORAGE_KEYS.STREAK, { count: 1, lastDate: today });
    }
    return;
  }
  const yest = prevCalendarDay(today);
  const nextCount = data.lastDate === yest ? (data.count || 0) + 1 : 1;
  safeSet(STORAGE_KEYS.STREAK, { count: nextCount, lastDate: today });
}

// STREAK TRACKING (new users start at 0; opening the app never increments)
export function getStreakData() {
  const data = safeGet(STORAGE_KEYS.STREAK, { count: 0, lastDate: '' });
  if (!data || !data.lastDate) {
    return { count: 0, lastDate: '' };
  }

  const today = toLocalDateString();
  const yest = prevCalendarDay(today);

  if (data.lastDate === today || data.lastDate === yest) {
    return { count: Number(data.count) || 0, lastDate: data.lastDate };
  }

  // Missed at least one full day -> reset to 0
  const reset = { count: 0, lastDate: '' };
  safeSet(STORAGE_KEYS.STREAK, reset);
  return reset;
}

export function setStreakDataFromServer(count, lastDate = '') {
  safeSet(STORAGE_KEYS.STREAK, { count: Number(count) || 0, lastDate });
}

// THEME
export function getStoredTheme() {
  try {
    const stored = localStorage.getItem(STORAGE_KEYS.THEME);
    if (stored === 'light' || stored === 'dark') return stored;
    return 'light';
  } catch {
    return 'light';
  }
}

export function setStoredTheme(theme) {
  try {
    localStorage.setItem(STORAGE_KEYS.THEME, theme);
  } catch {}
}
