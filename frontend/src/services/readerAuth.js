/**
 * Reader Authentication & Progress Sync API Client
 * Sends cookies with credentials: 'include' and CSRF header X-Requested-With.
 * Automatically refreshes expired access tokens once (shared across concurrent requests and tabs).
 */

const API_BASE = (import.meta.env.VITE_API_BASE || '').replace(/\/+$/, '') + '/api';

const DEFAULT_HEADERS = {
  'Content-Type': 'application/json',
  'X-Requested-With': 'XMLHttpRequest',
  'X-BitBytes-Client': '1',
};

const LAST_REFRESH_KEY = 'bitbytes_last_refresh_at';
let inflightRefresh = null;

async function handleResponse(res) {
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const errorMsg = data.error?.message || data.error || `HTTP ${res.status}`;
    const err = new Error(errorMsg);
    err.code = data.error?.code || 'API_ERROR';
    err.status = res.status;
    throw err;
  }
  return data;
}

async function performRefreshRequest() {
  // If another tab refreshed within the last 1.5s, reuse that fresh cookie
  try {
    const last = Number(localStorage.getItem(LAST_REFRESH_KEY) || '0');
    if (Date.now() - last < 1500) {
      return true;
    }
  } catch {}

  const res = await fetch(`${API_BASE}/auth/refresh`, {
    method: 'POST',
    headers: DEFAULT_HEADERS,
    credentials: 'include',
  });

  if (!res.ok) {
    return false;
  }

  try {
    localStorage.setItem(LAST_REFRESH_KEY, String(Date.now()));
  } catch {}
  return true;
}

export async function refreshSessionOnce() {
  if (inflightRefresh) {
    return inflightRefresh;
  }

  const run = async () => {
    if (typeof navigator !== 'undefined' && navigator.locks && navigator.locks.request) {
      return navigator.locks.request('bitbytes_refresh_lock', async () => {
        return performRefreshRequest();
      });
    }
    return performRefreshRequest();
  };

  inflightRefresh = run().finally(() => {
    inflightRefresh = null;
  });

  return inflightRefresh;
}

async function authFetch(url, options = {}, { retryOnAuth = true } = {}) {
  const res = await fetch(url, {
    ...options,
    headers: { ...DEFAULT_HEADERS, ...(options.headers || {}) },
    credentials: 'include',
  });

  if (res.status === 401 && retryOnAuth) {
    const refreshed = await refreshSessionOnce().catch(() => false);
    if (refreshed) {
      return fetch(url, {
        ...options,
        headers: { ...DEFAULT_HEADERS, ...(options.headers || {}) },
        credentials: 'include',
      });
    }
  }

  return res;
}

export async function signup({ username, password, consent, rememberMe }) {
  const res = await fetch(`${API_BASE}/auth/signup`, {
    method: 'POST',
    headers: DEFAULT_HEADERS,
    credentials: 'include',
    body: JSON.stringify({ username, password, consent, rememberMe }),
  });
  return handleResponse(res);
}

export async function login({ username, password, rememberMe }) {
  const res = await fetch(`${API_BASE}/auth/login`, {
    method: 'POST',
    headers: DEFAULT_HEADERS,
    credentials: 'include',
    body: JSON.stringify({ username, password, rememberMe }),
  });
  return handleResponse(res);
}

export async function logout() {
  const res = await fetch(`${API_BASE}/auth/logout`, {
    method: 'POST',
    headers: DEFAULT_HEADERS,
    credentials: 'include',
  });
  return handleResponse(res);
}

export async function getMe() {
  const res = await authFetch(`${API_BASE}/auth/me`, { method: 'GET' });
  return handleResponse(res);
}

export async function deleteAccount() {
  const res = await authFetch(`${API_BASE}/auth/delete-account`, { method: 'DELETE' });
  return handleResponse(res);
}

export async function exportMyData() {
  const res = await authFetch(`${API_BASE}/auth/export-my-data`, { method: 'GET' });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    const err = new Error(data.error?.message || `Failed to export data (HTTP ${res.status})`);
    err.status = res.status;
    throw err;
  }
  const blob = await res.blob();
  const url = window.URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `bitbytes-export-${Date.now()}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.URL.revokeObjectURL(url);
}

export async function getProgress() {
  const res = await authFetch(`${API_BASE}/progress`, { method: 'GET' });
  return handleResponse(res);
}

export async function syncProgressEvents(events) {
  if (!events || events.length === 0) return { ok: true, inserted: 0 };
  const res = await authFetch(`${API_BASE}/progress/events`, {
    method: 'POST',
    body: JSON.stringify({ events }),
  });
  return handleResponse(res);
}

export async function updatePreferences(prefs) {
  const res = await authFetch(`${API_BASE}/progress/preferences`, {
    method: 'PUT',
    body: JSON.stringify(prefs),
  });
  return handleResponse(res);
}
