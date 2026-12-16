// API Configuration
const TMDB_AUTH_API = "/.netlify/functions/tmdb_auth";
const BGG_AUTH_API = "/.netlify/functions/bgg_auth";
const USER_DATA_API = "/.netlify/functions/user_data";
const CHAT_API = "/.netlify/functions/chat";
const TMDB_PENDING_REQUEST_TOKEN_KEY = "tmdb_pending_request_token";
const TMDB_PENDING_REQUEST_TOKEN_EXPIRES_KEY = "tmdb_pending_request_token_expires";

const AUTH_DEBUG_VERBOSE = true;

function headersToObject(headers) {
  try {
    return Object.fromEntries(headers.entries());
  } catch {
    return {};
  }
}

async function authFetchWithDebug(label, url, options = {}) {
  const method = options.method || 'GET';
  const normalizedHeaders = { ...(options.headers || {}) };
  const body = options.body ?? null;

  if (!normalizedHeaders.Accept) {
    normalizedHeaders.Accept = 'application/json, text/plain, */*';
  }
  if (body != null && !normalizedHeaders['Content-Type']) {
    normalizedHeaders['Content-Type'] = 'application/json';
  }

  const fetchOptions = {
    ...options,
    headers: normalizedHeaders
  };

  if (AUTH_DEBUG_VERBOSE) {
    console.log(`[AUTH DEBUG][${label}] REQUEST`, {
      url,
      method,
      headers: normalizedHeaders,
      body,
      location: window.location.href,
      timestamp: new Date().toISOString()
    });
  }

  const response = await fetch(url, fetchOptions);
  const responseText = await response.text();
  const responseHeaders = headersToObject(response.headers);

  if (AUTH_DEBUG_VERBOSE) {
    console.log(`[AUTH DEBUG][${label}] RESPONSE`, {
      status: response.status,
      statusText: response.statusText,
      headers: responseHeaders,
      body: responseText,
      redirected: response.redirected,
      finalUrl: response.url,
      timestamp: new Date().toISOString()
    });
  }

  let data;
  try {
    data = responseText ? JSON.parse(responseText) : {};
  } catch (e) {
    data = { _parseError: e.message, _raw: responseText };
  }

  return { response, data, text: responseText };
}

function clearTmdbSessionState() {
  localStorage.removeItem("tmdb_session_id");
  localStorage.removeItem("user_id");
  localStorage.removeItem("tmdb_account_id");
  localStorage.removeItem("tmdb_username");
  localStorage.removeItem(TMDB_PENDING_REQUEST_TOKEN_KEY);
  localStorage.removeItem(TMDB_PENDING_REQUEST_TOKEN_EXPIRES_KEY);
}

function isTmdbSessionInvalid(payload) {
  if (!payload || typeof payload !== 'object') return false;

  const statusCode = Number(payload.status_code);
  const message = String(payload.status_message || '').toLowerCase();

  if (payload.success === false && [3, 7, 30].includes(statusCode)) return true;
  if (payload.success === false && message.includes('session')) return true;
  if (payload.success === false && message.includes('authentication failed')) return true;

  return false;
}

async function requestNewTmdbSession(reason = 'unknown') {
  console.warn(`[AUTH DEBUG][reauth] Requesting new session token. reason=${reason}`);

  clearTmdbSessionState();

  const { data } = await authFetchWithDebug(
    'reauth:request_token',
    `${TMDB_AUTH_API}?action=request_token`
  );

  if (data?.success && data?.request_token) {
    localStorage.setItem(TMDB_PENDING_REQUEST_TOKEN_KEY, String(data.request_token));
    if (data.expires_at) {
      localStorage.setItem(TMDB_PENDING_REQUEST_TOKEN_EXPIRES_KEY, String(data.expires_at));
    }

    // Always use a clean callback URL to avoid stale query param contamination
    const redirectTo = `${window.location.origin}${window.location.pathname}`;
    const isLocalhost = ['localhost', '127.0.0.1'].includes(window.location.hostname);
    const authUrl = isLocalhost
      ? `https://www.themoviedb.org/authenticate/${data.request_token}`
      : `https://www.themoviedb.org/authenticate/${data.request_token}?redirect_to=${encodeURIComponent(redirectTo)}`;

    const probeUrl = `${TMDB_AUTH_API}?action=debug_authenticate_probe&request_token=${encodeURIComponent(data.request_token)}&redirect_to=${encodeURIComponent(redirectTo)}`;
    const { data: probeData } = await authFetchWithDebug('reauth:authenticate_probe', probeUrl);
    const probe = probeData?.probe;

    console.log('[AUTH DEBUG][reauth] Generated request token', {
      request_token: data.request_token,
      expires_at: data.expires_at,
      redirect_to: redirectTo,
      localhost_mode_no_redirect: isLocalhost,
      auth_url: authUrl,
      probe_status: probe?.status,
      probe_status_text: probe?.statusText,
      probe_headers: probe?.headers,
      probe_body: probe?.body,
      reason
    });

    if (probe && Number(probe.status) >= 400) {
      // IMPORTANT: this probe runs server-side (no browser TMDB cookies),
      // so 401/403 here does not necessarily mean the browser redirect will fail.
      console.warn('[AUTH DEBUG][reauth] TMDB authenticate probe returned non-2xx; continuing with browser redirect', {
        status: probe.status,
        statusText: probe.statusText,
        headers: probe.headers,
        body: probe.body
      });
    }

    if (isLocalhost) {
      window.open(authUrl, '_blank', 'noopener,noreferrer');
      alert('Opened TMDB approval in a new tab (no redirect_to to avoid CloudFront 403 locally). After approving, come back and click Login again to complete session creation.');
      return true;
    }

    window.location.href = authUrl;
    return true;
  }

  return false;
}

async function finalizeTmdbSession(sessionId, source = 'unknown') {
  localStorage.setItem("tmdb_session_id", sessionId);

  const { data: accountData } = await authFetchWithDebug(
    `${source}:get_account`,
    `${TMDB_AUTH_API}?action=get_account&session_id=${encodeURIComponent(sessionId)}`
  );

  if (accountData?.id) {
    const userId = `tmdb_${accountData.id}`;
    localStorage.setItem("user_id", userId);
    localStorage.setItem("tmdb_account_id", String(accountData.id));
    localStorage.setItem("tmdb_username", accountData.username || accountData.name || "User");

    console.log(`[Login] User authenticated: ${userId} (${accountData.username})`);
  } else {
    console.error("Failed to get account details", accountData);
  }

  localStorage.removeItem(TMDB_PENDING_REQUEST_TOKEN_KEY);
  localStorage.removeItem(TMDB_PENDING_REQUEST_TOKEN_EXPIRES_KEY);

  const newUrl = `${window.location.origin}${window.location.pathname}`;
  window.history.replaceState({}, document.title, newUrl);
  await updateUI();
}

async function tryCreateSessionFromPendingToken(reason = 'unknown') {
  const pendingToken = localStorage.getItem(TMDB_PENDING_REQUEST_TOKEN_KEY);
  if (!pendingToken) return false;

  console.log('[AUTH DEBUG][pending-token] Attempting create_session with stored pending token', {
    reason,
    pendingToken,
    expiresAt: localStorage.getItem(TMDB_PENDING_REQUEST_TOKEN_EXPIRES_KEY)
  });

  const { data } = await authFetchWithDebug(`${reason}:create_session_from_pending`, `${TMDB_AUTH_API}?action=create_session`, {
    method: 'POST',
    body: JSON.stringify({ request_token: pendingToken })
  });

  if (data?.success && data?.session_id) {
    await finalizeTmdbSession(data.session_id, `${reason}:pending`);
    return true;
  }

  console.warn('[AUTH DEBUG][pending-token] create_session failed', data);
  return false;
}

// Toast notification
function showToast(message) {
  const existingToast = document.querySelector('.toast');
  if (existingToast) existingToast.remove();

  const toast = document.createElement('div');
  toast.className = 'toast';
  toast.textContent = message;
  document.body.appendChild(toast);

  setTimeout(() => {
    toast.remove();
  }, 3000);
}

// Modal helpers
function openModal() {
  const modalOverlay = document.getElementById("modalOverlay");
  if (modalOverlay) {
    modalOverlay.classList.add("open");
    modalOverlay.setAttribute("aria-hidden", "false");
    document.body.style.overflow = "hidden";
  }
}

function closeModal() {
  const modalOverlay = document.getElementById("modalOverlay");
  const modalBody = document.getElementById("modalBody");
  if (modalOverlay) {
    modalOverlay.classList.remove("open");
    modalOverlay.setAttribute("aria-hidden", "true");
    if (modalBody) modalBody.innerHTML = "";
    document.body.style.overflow = "";
  }
}

const spinnerStyle = document.createElement('style');
spinnerStyle.innerHTML = `
@keyframes spin { 0% { transform: rotate(0deg); } 100% { transform: rotate(360deg); } }
.spinner {
  border: 4px solid rgba(0, 0, 0, 0.1);
  width: 40px;
  height: 40px;
  border-radius: 50%;
  border-left-color: #09f;
  animation: spin 1s ease infinite;
}
`;
document.head.appendChild(spinnerStyle);


// ==================== WORKDAY LOGIN (OAuth 2.0 authorization code + PKCE) ====================

const WORKDAY_AUTH_API = "/.netlify/functions/workday_auth";
const WORKDAY_OAUTH_STATE_KEY = "workday_oauth_state";
const WORKDAY_OAUTH_VERIFIER_KEY = "workday_oauth_verifier";
// Workday's token response has no expires_in; Extend access tokens last 60 minutes.
const WORKDAY_DEFAULT_TOKEN_LIFETIME_SECONDS = 3600;

function clearWorkdaySessionState() {
  localStorage.removeItem("workday_access_token");
  localStorage.removeItem("workday_refresh_token");
  localStorage.removeItem("workday_token_expires");
  localStorage.removeItem("workday_user_id");
  localStorage.removeItem("workday_username");
  localStorage.removeItem("user_id");
}

function storeWorkdayTokens(tokens) {
  const lifetimeSeconds = Number(tokens.expires_in) || WORKDAY_DEFAULT_TOKEN_LIFETIME_SECONDS;
  localStorage.setItem("workday_access_token", tokens.access_token);
  // Every refresh returns a new refresh token, and the old one stops working.
  if (tokens.refresh_token) localStorage.setItem("workday_refresh_token", tokens.refresh_token);
  localStorage.setItem("workday_token_expires", String(Date.now() + lifetimeSeconds * 1000));
}

let workdayRefreshInFlight = null;

// Refresh tokens are single-use, so concurrent callers must share one request.
function refreshWorkdayToken() {
  if (workdayRefreshInFlight) return workdayRefreshInFlight;

  workdayRefreshInFlight = (async () => {
    const refreshToken = localStorage.getItem("workday_refresh_token");
    if (!refreshToken) return false;
    try {
      const res = await fetch(`${WORKDAY_AUTH_API}?action=refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refresh_token: refreshToken })
      });
      if (!res.ok) return false;
      storeWorkdayTokens(await res.json());
      return true;
    } catch (e) {
      console.error("[Workday] Token refresh failed:", e);
      return false;
    }
  })().finally(() => {
    workdayRefreshInFlight = null;
  });

  return workdayRefreshInFlight;
}

const updateUI = async () => {
  const sessionId = localStorage.getItem("tmdb_session_id");
  const accountId = localStorage.getItem("tmdb_account_id");
  const workdayAccessToken = localStorage.getItem("workday_access_token");
  const btnLogin = document.getElementById("btn-login");
  const btnLogout = document.getElementById("btn-logout");
  const userProfile = document.getElementById("user-profile");

  if (btnLogin) btnLogin.textContent = "Login";

  if (sessionId) {
    // Fetch account details
    try {
        const { data: user } = await authFetchWithDebug(
          "updateUI:get_account",
          `${TMDB_AUTH_API}?action=get_account&session_id=${encodeURIComponent(sessionId)}${accountId ? `&account_id=${encodeURIComponent(accountId)}` : ''}`
        );

        if (isTmdbSessionInvalid(user)) {
             const redirected = await requestNewTmdbSession('updateUI:get_account invalid session');
             if (!redirected) {
               // Fallback: stay logged out if token request failed
               clearTmdbSessionState();
               updateUI();
             }
             return;
        }

        if (btnLogin) btnLogin.style.display = "none";
        if (btnLogout) {
          const displayName = user.username || user.name || localStorage.getItem("tmdb_username") || "User";
          btnLogout.style.display = "inline-flex";
          btnLogout.textContent = "Logout";
          btnLogout.title = `Logged in as ${displayName}`;
        }
        if (userProfile) {
          userProfile.style.display = "none";
          userProfile.innerHTML = "";
        }
    } catch (e) {
        console.error("Error fetching account", e);
    }
  } else if (workdayAccessToken) {
    const tokenExpires = parseInt(localStorage.getItem("workday_token_expires") || "0", 10);
    if (Date.now() > tokenExpires && !(await refreshWorkdayToken())) {
      // The refresh window is over: the user has to sign in again.
      clearWorkdaySessionState();
      updateUI();
      return;
    }

    const displayName = localStorage.getItem("workday_username") || "Workday User";
    if (btnLogin) btnLogin.style.display = "none";
    if (btnLogout) {
      btnLogout.style.display = "inline-flex";
      btnLogout.textContent = `Logout ${displayName}`;
      btnLogout.title = `Logged in with Workday as ${displayName}`;
    }
    if (userProfile) {
      userProfile.style.display = "none";
      userProfile.innerHTML = "";
    }
  } else {
    if (btnLogin) {
      btnLogin.style.display = "inline-flex";
      btnLogin.textContent = "Login";
    }
    if (btnLogout) btnLogout.style.display = "none";
    if (userProfile) userProfile.style.display = "none";
  }

  // BGG UI
  const bggUsername = localStorage.getItem("bgg_username");
  const bggProfile = document.getElementById("bgg-profile");
  const bggUsernameInput = document.getElementById("bgg-username-input");
  const btnBggLogin = document.getElementById("btn-bgg-login");
  const btnBggLogout = document.getElementById("btn-bgg-logout");

  if (bggUsername) {
    if (bggUsernameInput) bggUsernameInput.style.display = "none";
    if (btnBggLogin) btnBggLogin.style.display = "none";
    if (bggProfile) {
      bggProfile.style.display = "block";
      bggProfile.innerHTML = `Connected as <b>${bggUsername}</b>`;
    }
    if (btnBggLogout) btnBggLogout.style.display = "block";
  } else {
    if (bggUsernameInput) bggUsernameInput.style.display = "block";
    if (btnBggLogin) btnBggLogin.style.display = "block";
    if (bggProfile) bggProfile.style.display = "none";
    if (btnBggLogout) btnBggLogout.style.display = "none";
  }

  renderSiriSetup();
};

function setLoginModalOpen(open) {
  const loginModalOverlay = document.getElementById("loginModalOverlay");
  if (!loginModalOverlay) return;
  loginModalOverlay.classList.toggle("open", open);
  loginModalOverlay.setAttribute("aria-hidden", open ? "false" : "true");
  document.body.style.overflow = open ? "hidden" : "";
}

// ==================== SIRI / SHORTCUTS ====================
// Personal voice-control tokens: the server mints one per TMDB account
// (action=link), the user pastes it into the shared Shortcut once.
const SIRI_API = '/.netlify/functions/siri';

function renderSiriSetup() {
  const el = document.getElementById('siri-setup-body');
  if (!el) return;
  const sessionId = localStorage.getItem('tmdb_session_id');
  const token = localStorage.getItem('siri_token');

  if (!sessionId) {
    el.innerHTML = '<span class="subtle">Log in with TMDB, then enable Siri here to add to your watchlist or rate hands-free.</span>';
    return;
  }
  if (!token) {
    el.innerHTML = '<button id="siri-enable-btn" class="tab-button" type="button">Enable Siri / Shortcuts</button> ' +
      '<span class="subtle">Creates your personal voice-control token.</span>';
    document.getElementById('siri-enable-btn')?.addEventListener('click', linkSiri);
    return;
  }
  el.innerHTML = `
    <div style="display: flex; gap: 8px; align-items: center; flex-wrap: wrap;">
      <code id="siri-token-field" style="background: rgba(148,163,184,0.15); padding: 6px 10px; border-radius: 6px; word-break: break-all; font-size: 12px;">${escapeHtml(token)}</code>
      <button id="siri-copy-btn" class="tab-button" type="button">Copy</button>
      <button id="siri-rotate-btn" class="tab-button" type="button">Regenerate</button>
      <button id="siri-disable-btn" class="tab-button" type="button">Disable</button>
    </div>
    <div id="siri-setup-status" class="subtle" style="margin-top: 6px;">Paste this token into the shared "Watchlist This" / "Rate This" shortcuts (the Token text block at the top). Treat it like a password.</div>`;
  document.getElementById('siri-copy-btn')?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(token);
      const status = document.getElementById('siri-setup-status');
      if (status) status.textContent = 'Copied!';
    } catch (e) {
      console.error('[siri] copy failed:', e);
    }
  });
  document.getElementById('siri-rotate-btn')?.addEventListener('click', linkSiri);
  document.getElementById('siri-disable-btn')?.addEventListener('click', unlinkSiri);
}

async function linkSiri() {
  const status = document.getElementById('siri-setup-status');
  const sessionId = localStorage.getItem('tmdb_session_id');
  if (!sessionId) return;
  try {
    const resp = await fetch(`${SIRI_API}?action=link`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: sessionId }),
    });
    const data = await resp.json();
    if (!resp.ok || !data.ok) throw new Error(data.error || `HTTP ${resp.status}`);
    localStorage.setItem('siri_token', data.token);
    renderSiriSetup();
    const statusAfter = document.getElementById('siri-setup-status');
    if (statusAfter) statusAfter.textContent = `Linked as ${data.username}. Copy the token into your shortcuts.`;
  } catch (e) {
    console.error('[siri] link failed:', e);
    if (status) status.textContent = `Couldn't enable Siri: ${e.message}`;
  }
}

async function unlinkSiri() {
  const token = localStorage.getItem('siri_token');
  if (!token) return;
  try {
    await fetch(`${SIRI_API}?action=unlink`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Siri-Token': token },
      body: '{}',
    });
  } catch (e) {
    console.warn('[siri] unlink failed:', e);
  }
  localStorage.removeItem('siri_token');
  renderSiriSetup();
}

// The Login button opens a chooser: Workday or TMDB.
const login = () => setLoginModalOpen(true);

const loginWithWorkday = async () => {
  try {
    const configRes = await fetch(`${WORKDAY_AUTH_API}?action=config`);
    const config = await configRes.json();
    if (!configRes.ok || !config.clientId) {
      throw new Error(config.error || "Could not load the Workday configuration");
    }

    // 32 random bytes as hex = 64 characters (Workday wants 43 to 128).
    const codeVerifier = Array.from(crypto.getRandomValues(new Uint8Array(32)))
      .map(b => b.toString(16).padStart(2, '0'))
      .join('');

    // The challenge is the base64url-encoded SHA-256 hash of the verifier.
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(codeVerifier));
    const codeChallenge = btoa(String.fromCharCode(...new Uint8Array(hash)))
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');

    // A second random value so the callback can tell the response belongs to this login.
    const state = Array.from(crypto.getRandomValues(new Uint8Array(16)))
      .map(b => b.toString(16).padStart(2, '0'))
      .join('');

    sessionStorage.setItem(WORKDAY_OAUTH_STATE_KEY, state);
    sessionStorage.setItem(WORKDAY_OAUTH_VERIFIER_KEY, codeVerifier);

    const params = new URLSearchParams({
      response_type: 'code',
      client_id: config.clientId,
      // Must match a redirect URI registered on the Workday API client, character for character.
      redirect_uri: window.location.origin,
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256'
    });
    // Without the alias Workday shows an extra "which tenant?" page.
    if (config.tenantAlias) params.set('tenantAlias', config.tenantAlias);

    window.location.href = `${config.authBaseUrl}/v1/authorize?${params}`;
  } catch (e) {
    console.error("[Workday] Login error:", e);
    alert("Workday login failed: " + e.message);
  }
};

const handleWorkdayCallback = async () => {
  // Workday's docs show the code coming back in the URL fragment; accept the query string too.
  const query = new URLSearchParams(window.location.search);
  const params = (query.has('code') || query.has('error'))
    ? query
    : new URLSearchParams(window.location.hash.substring(1));

  const code = params.get('code');
  const error = params.get('error');
  if (!code && !error) return;

  const storedState = sessionStorage.getItem(WORKDAY_OAUTH_STATE_KEY);
  const codeVerifier = sessionStorage.getItem(WORKDAY_OAUTH_VERIFIER_KEY);

  // One use only: clear them, and the code in the address bar, whatever happens next.
  sessionStorage.removeItem(WORKDAY_OAUTH_STATE_KEY);
  sessionStorage.removeItem(WORKDAY_OAUTH_VERIFIER_KEY);
  window.history.replaceState({}, document.title, `${window.location.origin}${window.location.pathname}`);

  try {
    if (error) throw new Error(params.get('error_description') || error);
    if (!storedState || params.get('state') !== storedState) throw new Error('State mismatch');
    if (!codeVerifier) throw new Error('Missing PKCE code verifier');

    // The function holds the client secret, trades the code for tokens and asks Workday who this is.
    const response = await fetch(`${WORKDAY_AUTH_API}?action=token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code,
        redirect_uri: window.location.origin,
        code_verifier: codeVerifier
      })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'Token exchange failed');
    if (!data.worker?.id) throw new Error('Workday did not say who logged in');

    storeWorkdayTokens(data);
    localStorage.setItem('user_id', `workday_${data.worker.id}`);
    localStorage.setItem('workday_user_id', data.worker.id);
    localStorage.setItem('workday_username', data.worker.name || 'Workday User');
    console.log(`[Workday] User authenticated: workday_${data.worker.id}`);

    await updateUI();
  } catch (e) {
    console.error("[Workday] Callback error:", e);
    alert("Workday login failed: " + e.message);
  }
};

const loginWithTmdb = async () => {
  try {
      const completedFromPending = await tryCreateSessionFromPendingToken('manual-login');
      if (completedFromPending) {
        return;
      }

      const redirected = await requestNewTmdbSession('manual login click');
      if (!redirected) {
          alert("Login failed: Could not get request token.");
      }
  } catch (e) {
      console.error(e);
      alert("Login failed: " + e.message);
  }
};

const logout = async () => {
  const sessionId = localStorage.getItem("tmdb_session_id");

  // Clear both providers' local state first, so the click logs out even when
  // there is no TMDB session (a Workday login) or the TMDB call is slow or fails.
  clearTmdbSessionState();
  clearWorkdaySessionState();
  console.log("[Logout] User data cleared");
  updateUI();

  if (!sessionId) return;
  try {
    await authFetchWithDebug("logout", `${TMDB_AUTH_API}?action=logout`, {
        method: "POST",
        body: JSON.stringify({ session_id: sessionId })
    });
  } catch (e) {
      console.warn("Logout failed on server", e);
  }
};

const handleTmdbCallback = async () => {
    const params = new URLSearchParams(window.location.search);
    const requestTokens = params.getAll("request_token");
    const requestToken = requestTokens.length > 0 ? requestTokens[requestTokens.length - 1] : null;
    const approved = params.get("approved");
    const expectedToken = localStorage.getItem(TMDB_PENDING_REQUEST_TOKEN_KEY);

    if (AUTH_DEBUG_VERBOSE) {
      console.log('[AUTH DEBUG][callback] URL params received', {
        full_url: window.location.href,
        request_tokens: requestTokens,
        selected_request_token: requestToken,
        approved,
        expected_token: expectedToken,
        expected_expires_at: localStorage.getItem(TMDB_PENDING_REQUEST_TOKEN_EXPIRES_KEY)
      });
    }

    if (requestToken && approved === "true") {
        try {
            if (expectedToken && expectedToken !== requestToken) {
              console.warn('[AUTH DEBUG][callback] Request token mismatch detected', {
                expectedToken,
                callbackToken: requestToken
              });
            }

            // Step 1: Create session
        const { data } = await authFetchWithDebug("callback:create_session", `${TMDB_AUTH_API}?action=create_session`, {
                method: "POST",
                body: JSON.stringify({ request_token: requestToken })
            });

            if (data.success && data.session_id) {
              await finalizeTmdbSession(data.session_id, 'callback');
            } else {
                console.error("Failed to create session", data);

                const statusCode = Number(data?.status_code);
                if ([17, 33, 41].includes(statusCode)) {
                  console.warn('[AUTH DEBUG][callback] Session creation failed due to invalid/unapproved token. Requesting fresh token.', {
                    status_code: statusCode,
                    status_message: data?.status_message
                  });
                  await requestNewTmdbSession(`callback:create_session status_code=${statusCode}`);
                  return;
                }
            }
        } catch (e) {
            console.error("Error creating session", e);
        }
    }
};

// User Data Helper Functions
const getUserData = async (contentType = null) => {
  const userId = localStorage.getItem("user_id");
  const username = localStorage.getItem("tmdb_username") || localStorage.getItem("workday_username");

  if (!userId) {
    console.warn("[getUserData] No user_id found");
    return null;
  }

  let url = `${USER_DATA_API}?action=get_user_data&user_id=${userId}`;
  if (username) {
    url += `&username=${encodeURIComponent(username)}`;
  }
  if (contentType) {
    url += `&content_type=${contentType}`;
  }

  try {
    const response = await fetch(url);
    const data = await response.json();
    return data;
  } catch (e) {
    console.error("[getUserData] Error:", e);
    return null;
  }
};

let currentPage = 1;
let currentGenre = "";
let currentQuery = "";
let totalPages = 0;
let debounceTimer;
const PAGE_SIZE = 20;
let selectedFilters = []; // Array of {type, id, name}
let selectedProviders = new Set();
let searchMode = { stream: true, rentBuy: false, movies: true, tvshows: false, boardgames: false, books: false };
let contentMode = 'movies'; // Always start with movies

const sectionSearchState = {
  movies: { filters: [], query: '', providers: [] },
  tvshows: { filters: [], query: '', providers: [] },
  boardgames: { filters: [], query: '', providers: [] },
  books: { filters: [], query: '', providers: [] }
};

let userHasSelectedContent = false;

// Settings
let settings = {
  showSimilar: true,
  themeMode: 'light' // light | dark
};

const themePreferenceQuery = window.matchMedia('(prefers-color-scheme: dark)');

function getEffectiveTheme(themeMode) {
  if (themeMode === 'light') return 'light';
  if (themeMode === 'dark') return 'dark';
  return themePreferenceQuery.matches ? 'dark' : 'light';
}

const THEME_ICON_SUN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"></circle><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"></path></svg>';
const THEME_ICON_MOON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"></path></svg>';

function updateThemeToggleButton() {
  const button = document.getElementById('theme-toggle-btn');
  if (!button) return;

  const mode = settings.themeMode || 'light';
  const labels = {
    light: 'Light',
    dark: 'Dark'
  };

  const titles = {
    light: 'Switch to Dark mode',
    dark: 'Switch to Light mode'
  };

  button.innerHTML = mode === 'dark' ? THEME_ICON_MOON : THEME_ICON_SUN;
  button.title = titles[mode] || titles.light;
}

function applyTheme() {
  const mode = settings.themeMode || 'light';
  const effectiveTheme = getEffectiveTheme(mode);
  document.documentElement.setAttribute('data-theme', effectiveTheme);
  document.documentElement.setAttribute('data-theme-mode', mode);
  updateThemeToggleButton();
}

function cycleThemeMode() {
  const current = settings.themeMode || 'light';
  const next = current === 'light' ? 'dark' : 'light';
  settings.themeMode = next;
  saveSettings();
  applyTheme();
}

themePreferenceQuery.addEventListener('change', () => {
  // no-op for explicit theme mode (light/dark only)
});

function syncSearchInputPlaceholder() {
  const searchInput = document.getElementById('searchInput');
  if (!searchInput) return;

  const hasTypedText = String(searchInput.value || '').trim().length > 0;

  if (selectedFilters.length > 0 || hasTypedText) {
    searchInput.placeholder = '';
    return;
  }

  if (searchMode.books) {
    searchInput.placeholder = 'Search Books';
  } else if (searchMode.boardgames) {
    searchInput.placeholder = 'Search Boardgames';
  } else if (searchMode.tvshows) {
    searchInput.placeholder = 'Search TV Shows';
  } else {
    searchInput.placeholder = 'Search Movies';
  }
}

function getActiveContentLabel() {
  if (searchMode.books) return "books";
  if (searchMode.boardgames) return "board games";
  if (searchMode.tvshows) return "TV shows";
  return "movies";
}

function getActiveSectionKey() {
  if (searchMode.books) return 'books';
  if (searchMode.boardgames) return 'boardgames';
  if (searchMode.tvshows) return 'tvshows';
  return 'movies';
}

function saveCurrentSectionState() {
  const key = getActiveSectionKey();
  sectionSearchState[key] = {
    filters: selectedFilters.map(f => ({ ...f })),
    query: String(currentQuery || ''),
    providers: Array.from(selectedProviders)
  };
}

function restoreSectionState(sectionKey) {
  const state = sectionSearchState[sectionKey] || { filters: [], query: '', providers: [] };
  selectedFilters = Array.isArray(state.filters) ? state.filters.map(f => ({ ...f })) : [];
  currentQuery = String(state.query || '');
  selectedProviders = new Set(Array.isArray(state.providers) ? state.providers : []);

  const input = document.getElementById('searchInput');
  if (input) input.value = currentQuery;
}

function switchToSection(sectionKey) {
  if (!['movies', 'tvshows', 'boardgames', 'books'].includes(sectionKey)) return;

  const currentKey = getActiveSectionKey();
  saveCurrentSectionState();

  searchMode.movies = sectionKey === 'movies';
  searchMode.tvshows = sectionKey === 'tvshows';
  searchMode.boardgames = sectionKey === 'boardgames';
  searchMode.books = sectionKey === 'books';

  restoreSectionState(sectionKey);
  renderChips();
  updateContentButtons();
  if (currentKey !== sectionKey) {
    loadPage(1);
  }
}

const DISCOVERY_CONTENT = {
  movies: {
    title: 'Find something to watch',
    groups: [
      { label: 'Describe it', kind: 'prompt', wide: true, items: [
        'a cozy mystery with a twist ending',
        'feel-good comedy for a rainy night',
        'mind-bending sci-fi like Inception',
        'slow-burn thriller set in winter'
      ] },
      { label: 'Mood', kind: 'query', items: ['Cozy', 'Feel-good', 'Mind-bending', 'Dark & gritty', 'Heartwarming', 'Edge-of-your-seat'] },
      { label: 'Genre', kind: 'genre', items: ['Action', 'Comedy', 'Drama', 'Horror', 'Science Fiction', 'Romance', 'Thriller', 'Animation', 'Documentary'] }
    ]
  },
  tvshows: {
    title: 'Find your next binge',
    groups: [
      { label: 'Describe it', kind: 'prompt', wide: true, items: [
        'a crime drama with a brilliant detective',
        'comfort sitcom with lovable characters',
        'epic fantasy with political intrigue',
        'limited series I can finish in a weekend'
      ] },
      { label: 'Mood', kind: 'query', items: ['Cozy', 'Binge-worthy', 'Twisty', 'Dark & gritty', 'Light & funny'] },
      { label: 'Genre', kind: 'genre', items: ['Drama', 'Comedy', 'Crime', 'Animation', 'Documentary', 'Mystery', 'Sci-Fi & Fantasy', 'Action & Adventure'] }
    ]
  },
  boardgames: {
    title: 'Find your next game night',
    groups: [
      { label: 'Describe it', kind: 'prompt', wide: true, items: [
        'a cooperative game for family night',
        'quick filler game for two players',
        'deep strategy game with engine building',
        'party game that gets everyone laughing'
      ] },
      { label: 'How you play', kind: 'query', items: ['Cooperative', 'Two players', 'Party game', 'Solo play', 'Quick to learn'] },
      { label: 'Genre', kind: 'genre', items: ['Fantasy', 'Science Fiction', 'Economic', 'Card Game', 'Adventure', 'Horror'] }
    ]
  },
  books: {
    title: 'Find your next read',
    groups: [
      { label: 'Describe it', kind: 'prompt', wide: true, items: [
        'a cozy mystery in a small village',
        'sweeping space opera with great characters',
        'a book that will make me cry in a good way',
        'fast-paced thriller I can\u2019t put down'
      ] },
      { label: 'Mood', kind: 'query', items: ['Cozy', 'Page-turner', 'Heartwarming', 'Dark & atmospheric', 'Thought-provoking'] },
      { label: 'Genre', kind: 'genre', items: ['Fantasy', 'Mystery', 'Science Fiction', 'Romance', 'Thriller', 'Horror'] }
    ]
  }
};

const vibeSelection = new Set();
const vibeGenreSelection = new Set();

// Short chip labels embed poorly (and "Edge-of-your-seat" resembles titles), so each is
// searched as a descriptive phrase.
const VIBE_PHRASES = {
  'Cozy': 'cozy, comforting and warm',
  'Feel-good': 'uplifting feel-good story that leaves you smiling',
  'Mind-bending': 'mind-bending story with twists that challenge reality',
  'Dark & gritty': 'dark, gritty and intense',
  'Heartwarming': 'heartwarming and touching',
  'Edge-of-your-seat': 'gripping, nail-biting and suspenseful, full of tension',
  'Binge-worthy': 'addictive, binge-worthy story that makes you want one more episode',
  'Twisty': 'twisty plot with surprising reveals',
  'Light & funny': 'light, funny and easygoing',
  'Page-turner': 'fast-paced gripping page-turner you cannot put down',
  'Dark & atmospheric': 'dark, moody and atmospheric',
  'Thought-provoking': 'thought-provoking and deeply reflective',
  'Cooperative': 'cooperative game where players work together',
  'Two players': 'game for two players',
  'Party game': 'lively party game for a group',
  'Solo play': 'game that plays well solo',
  'Quick to learn': 'simple, quick to learn game'
};

function getVibeQuery() {
  return Array.from(vibeSelection).map(t => VIBE_PHRASES[t] || t).join(', ');
}

function closeVibePopover() {
  const pop = document.getElementById('vibe-popover');
  const btn = document.getElementById('vibe-btn');
  if (pop) pop.hidden = true;
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

function renderVibePopover() {
  const pop = document.getElementById('vibe-popover');
  const config = DISCOVERY_CONTENT[getActiveSectionKey()];
  if (!pop || !config) return;

  const groups = config.groups.map(group => `
    <div class="vibeGroup">
      <h3>${escapeHtml(group.kind === 'prompt' ? 'Try one' : group.label)}</h3>
      <div class="vibeChips">
        ${group.items.map(item => group.kind === 'prompt'
          ? `<button type="button" class="vibeChip prompt" data-prompt="${escapeHtml(item)}">\u201C${escapeHtml(item)}\u201D</button>`
          : group.kind === 'genre'
            ? `<button type="button" class="vibeChip" data-genre="${escapeHtml(item)}" aria-pressed="${vibeGenreSelection.has(item)}">${escapeHtml(item)}</button>`
            : `<button type="button" class="vibeChip" data-term="${escapeHtml(item)}" aria-pressed="${vibeSelection.has(item)}">${escapeHtml(item)}</button>`).join('')}
      </div>
    </div>`).join('');

  pop.innerHTML = `
    <h2 class="vibeTitle">${escapeHtml(config.title)}</h2>
    <p class="vibeSub">Tap an example, or pick a few words to build your own.</p>
    ${groups}
    <div class="vibeBuild">
      <span class="vibePreview" id="vibe-preview"></span>
      <button type="button" class="vibeGo" id="vibe-go">Search</button>
    </div>`;
  updateVibePreview();
}

function updateVibePreview() {
  const preview = document.getElementById('vibe-preview');
  const go = document.getElementById('vibe-go');
  const query = getVibeQuery();
  const genres = Array.from(vibeGenreSelection);
  const parts = [...genres, ...(query ? [query] : [])];
  if (preview) preview.textContent = parts.join(' + ') || 'Pick words above to build a search';
  if (go) go.disabled = parts.length === 0;
}

let vibeQueryText = '';

// Vibe genre chips are filters, not title text: a text search for "Comedy"
// matches the one movie literally named that, while the genre filter browses
// the whole genre. Mirrors addGenreFilter's rule of unpinning title-id filters.
function applyVibeGenres() {
  if (vibeGenreSelection.size === 0) return;
  selectedFilters = selectedFilters.filter(f => f.type !== 'movie_id' && f.type !== 'boardgame_id');
  for (const genre of vibeGenreSelection) {
    if (!selectedFilters.some(f => f.type === 'genre' && f.name === genre)) {
      selectedFilters.push({ type: 'genre', id: genre, name: genre });
    }
  }
  vibeGenreSelection.clear();
  renderChips();
}

function runVibeQuery(query) {
  applyVibeGenres();
  vibeQueryText = query;
  const input = document.getElementById('searchInput');
  if (input) input.value = query;
  closeVibePopover();
  runFreeformSearch();
}

function clearAllSearch() {
  selectedFilters = [];
  selectedProviders = new Set();
  currentQuery = '';
  const input = document.getElementById('searchInput');
  if (input) input.value = '';
  const suggestionsDiv = document.getElementById('suggestions');
  if (suggestionsDiv) suggestionsDiv.style.display = 'none';
  renderChips();
  updateContentButtons();
  loadPage(1);
}

// Cross-database match bubbles: once the grid is shown, the same search runs quietly against the other
// tabs' databases and each tab gets a count badge.
const TAB_MATCH_TARGETS = [
  { id: 'btn-content-movies', mode: 'movies', scope: 'movies', type: 'movie' },
  { id: 'btn-content-tvshows', mode: 'tvshows', scope: 'tvshows', type: 'tv' },
  { id: 'btn-content-boardgames', mode: 'boardgames', scope: 'boardgames', type: 'boardgame' },
  { id: 'btn-content-books', mode: 'books', scope: 'books', type: 'book' }
];
const TAB_MATCH_CAP = 99;
let tabMatchSeq = 0;
let tabMatchSignature = null;

function getActiveContentMode() {
  if (searchMode.boardgames) return 'boardgames';
  if (searchMode.books) return 'books';
  return searchMode.tvshows ? 'tvshows' : 'movies';
}

function setTabBadge(btn, count, noun) {
  let badge = btn.querySelector('.tabBadge');
  if (!count) {
    if (badge) badge.remove();
    return;
  }
  if (!badge) {
    badge = document.createElement('span');
    badge.className = 'tabBadge';
    btn.appendChild(badge);
  }
  badge.textContent = count > TAB_MATCH_CAP ? `${TAB_MATCH_CAP}+` : String(count);
  badge.title = `${badge.textContent} ${noun}${count === 1 ? '' : 's'} in this tab`;
}

async function countTabMatches(target, plan) {
  if (plan.persons.length > 0) {
    // Board games don't take person filters in their own tab, so a count here would not match what the tab shows.
    if (target.type === 'boardgame') return 0;
    const paymentTypes = [];
    if (searchMode.stream) paymentTypes.push('stream');
    if (searchMode.rentBuy) paymentTypes.push('rent', 'buy');
    if (paymentTypes.length === 0) paymentTypes.push('stream');
    const data = await astraApi('search', {
      content_types: target.mode,
      person: plan.persons.join(','),
      payment_types: paymentTypes.join(','),
      page: '1',
      page_size: '1'
    });
    return Number(data?.total_results ?? (data?.results || []).length) || 0;
  }
  const data = await astraApi('autocomplete', { query: plan.query, scope: target.scope, limit: '10' });
  return (data?.results || []).filter(r => (r.type === 'tvshow' ? 'tv' : r.type) === target.type).length;
}

async function refreshTabMatches() {
  const query = String(currentQuery || '').trim();
  const persons = selectedFilters.filter(f => f.type === 'person').map(f => f.name);
  const otherFilters = selectedFilters.some(f => f.type !== 'person');
  const active = getActiveContentMode();
  const signature = JSON.stringify([active, query, persons, otherFilters, searchMode.stream, searchMode.rentBuy]);
  if (signature === tabMatchSignature) return;
  tabMatchSignature = signature;
  const seq = ++tabMatchSeq;

  const clearAll = () => TAB_MATCH_TARGETS.forEach(t => { const b = document.getElementById(t.id); if (b) setTabBadge(b, 0); });
  // Genre/keyword filters mean different things per database, so counts would not be comparable.
  if (otherFilters || (!query && persons.length === 0) || (query && query.length < 2)) {
    clearAll();
    return;
  }

  const plan = { query, persons };
  if (persons.length === 0) {
    // A typed query that is exactly a person's name behaves like picking that person.
    try {
      const ac = await astraApi('autocomplete', { query, scope: 'movies', limit: '10' });
      const person = (ac?.results || []).find(r => r.type === 'person' && String(r.name).toLowerCase() === query.toLowerCase());
      if (person) plan.persons = [person.name];
    } catch (_) { /* fall back to title matches */ }
    if (seq !== tabMatchSeq) return;
  }

  const noun = plan.persons.length > 0 ? 'result' : 'title match';
  await Promise.all(TAB_MATCH_TARGETS.map(async (t) => {
    const btn = document.getElementById(t.id);
    if (!btn) return;
    if (t.mode === active) { setTabBadge(btn, 0); return; }
    let count = 0;
    try {
      count = await countTabMatches(t, plan);
    } catch (_) { /* badge is best-effort */ }
    if (seq === tabMatchSeq) setTabBadge(btn, count, noun);
  }));
}

function updateSearchSummary() {
  const summaryEl = document.getElementById('search-summary');
  if (!summaryEl) return;

  const activeQuery = String(currentQuery || '').trim();
  const languageText = (document.getElementById('language-button-text')?.textContent || '').trim();
  const hasLanguage = languageText && !/select languages/i.test(languageText);
  const hasProviders = !searchMode.boardgames && !searchMode.books && selectedProviders.size > 0;
  const hasActive = !!activeQuery || selectedFilters.length > 0 || hasProviders || hasLanguage;

  const clearBtn = document.getElementById('clear-all-btn');
  if (clearBtn) clearBtn.hidden = !hasActive;

  const parts = [hasActive ? `Showing ${getActiveContentLabel()}` : `Popular ${getActiveContentLabel()}`];

  if (activeQuery) {
    parts.push(`Search: "${activeQuery}"`);
  }

  if (selectedFilters.length > 0) {
    const filterPreview = selectedFilters.slice(0, 3).map(f => f.name).join(', ');
    const remainder = selectedFilters.length > 3 ? ` +${selectedFilters.length - 3} more` : '';
    parts.push(`Filters: ${filterPreview}${remainder}`);
  }

  if (hasProviders) {
    const providers = Array.from(selectedProviders);
    const providerPreview = providers.slice(0, 2).join(', ');
    const providerRemainder = providers.length > 2 ? ` +${providers.length - 2}` : '';
    parts.push(`Providers: ${providerPreview}${providerRemainder}`);
  }

  if (hasLanguage) {
    parts.push(`Languages: ${languageText}`);
  }

  summaryEl.textContent = parts.join(' • ');
  summaryEl.classList.toggle('is-empty', !hasActive);
}

document.getElementById('clear-all-btn')?.addEventListener('click', clearAllSearch);
document.getElementById('clear')?.addEventListener('click', clearAllSearch);
document.getElementById('vibe-btn')?.addEventListener('click', () => {
  const pop = document.getElementById('vibe-popover');
  const btn = document.getElementById('vibe-btn');
  if (!pop) return;
  if (!pop.hidden) {
    closeVibePopover();
    return;
  }
  vibeSelection.clear();
  vibeGenreSelection.clear();
  renderVibePopover();
  pop.hidden = false;
  btn.setAttribute('aria-expanded', 'true');
});

document.getElementById('vibe-popover')?.addEventListener('click', (e) => {
  const prompt = e.target.closest('[data-prompt]');
  if (prompt) {
    runVibeQuery(prompt.dataset.prompt);
    return;
  }
  const term = e.target.closest('[data-term]');
  if (term) {
    const value = term.dataset.term;
    if (vibeSelection.has(value)) vibeSelection.delete(value);
    else vibeSelection.add(value);
    term.setAttribute('aria-pressed', String(vibeSelection.has(value)));
    updateVibePreview();
    return;
  }
  const genre = e.target.closest('[data-genre]');
  if (genre) {
    const value = genre.dataset.genre;
    if (vibeGenreSelection.has(value)) vibeGenreSelection.delete(value);
    else vibeGenreSelection.add(value);
    genre.setAttribute('aria-pressed', String(vibeGenreSelection.has(value)));
    updateVibePreview();
    return;
  }
  if (e.target.closest('#vibe-go')) {
    const query = getVibeQuery();
    if (query || vibeGenreSelection.size > 0) runVibeQuery(query);
  }
});

document.addEventListener('click', (e) => {
  if (!e.target.closest('#vibe-popover') && !e.target.closest('#vibe-btn')) closeVibePopover();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeVibePopover();
});

// Load settings from localStorage
function loadSettings() {
  const saved = localStorage.getItem('appSettings');
  if (saved) {
    try {
      settings = { ...settings, ...JSON.parse(saved) };
    } catch (e) {
      console.error('Error loading settings:', e);
    }
  }

  // Migrate legacy "auto" to the current system preference.
  if (settings.themeMode === 'auto') {
    settings.themeMode = getEffectiveTheme('auto');
    saveSettings();
  }

  if (!['light', 'dark'].includes(settings.themeMode)) {
    settings.themeMode = getEffectiveTheme('auto');
  }

  applyTheme();
}

// Save settings to localStorage
function saveSettings() {
  localStorage.setItem('appSettings', JSON.stringify(settings));
}

// Common streaming providers configuration
const PROVIDER_CONFIG = [
  { name: "Netflix", logo: "/netflix_logo.jpg", url: "https://www.netflix.com" },
  { name: "Amazon Prime Video", logo: "/amazon_prime.jpg", url: "https://www.amazon.com/Prime-Video/b?node=2676882011" },
  { name: "Disney+", logo: "/disney.jpg", url: "https://www.disneyplus.com" },
  { name: "Hulu", logo: "/hulu.jpg", url: "https://www.hulu.com" },
  { name: "HBO Max", logo: "/hbomax.jpg", url: "https://www.max.com" },
  { name: "Apple TV+", logo: "/appletv.jpg", url: "https://tv.apple.com" },
  { name: "Paramount+", logo: "/paramount.jpg", url: "https://www.paramountplus.com" },
  { name: "Peacock", logo: "/peacock.jpg", url: "https://www.peacocktv.com" },
  { name: "Crunchyroll", logo: "/crunchyroll.jpg", url: "https://www.crunchyroll.com" },
  { name: "YouTube", logo: "/youtube.jpg", url: "https://www.youtube.com" },
  { name: "Tubi", logo: "/tubi.jpg", url: "https://tubitv.com" },
  { name: "Pluto TV", logo: "/pluto.jpg", url: "https://pluto.tv" }
];

function getProviderLogo(name) {
  const config = PROVIDER_CONFIG.find(p => p.name === name || name.includes(p.name));
  return config ? config.logo : null;
}

// Title-search URL templates ({q} = encoded title). Lands on the service's search results.
const PROVIDER_SEARCH_URLS = {
  "Netflix": "https://www.netflix.com/search?q={q}",
  "Amazon Prime Video": "https://www.amazon.com/s?k={q}&i=instant-video",
  "Amazon Video": "https://www.amazon.com/s?k={q}&i=instant-video",
  "Disney+": "https://www.disneyplus.com/search?q={q}",
  "Hulu": "https://www.hulu.com/search?q={q}",
  "HBO Max": "https://play.max.com/search?q={q}",
  "Max": "https://play.max.com/search?q={q}",
  "Apple TV+": "https://tv.apple.com/search?term={q}",
  "Apple TV": "https://tv.apple.com/search?term={q}",
  "Paramount+": "https://www.paramountplus.com/search/?q={q}",
  "Peacock": "https://www.peacocktv.com/search?q={q}",
  "Crunchyroll": "https://www.crunchyroll.com/search?q={q}",
  "YouTube": "https://www.youtube.com/results?search_query={q}",
  "Tubi": "https://tubitv.com/search/{q}",
  "Pluto TV": "https://pluto.tv/search/details?query={q}",
  "Google Play Movies": "https://play.google.com/store/search?q={q}&c=movies",
  "Vudu": "https://www.vudu.com/content/movies/search?searchString={q}",
  "Fandango at Home": "https://www.vudu.com/content/movies/search?searchString={q}"
};

function getProviderUrl(name, title) {
  const key = Object.keys(PROVIDER_SEARCH_URLS).find(k => name === k || name.includes(k));
  if (title && key) return PROVIDER_SEARCH_URLS[key].replace("{q}", encodeURIComponent(title));
  const config = PROVIDER_CONFIG.find(p => p.name === name || name.includes(p.name));
  if (config) return config.url;
  return `https://www.google.com/search?q=${encodeURIComponent((title ? title + " " : "") + name + " watch")}`;
}



// Server-backed autocomplete (Astra collection)
function enableSearchInput() {
  const searchInput = document.getElementById('searchInput');
  if (!searchInput) return;

  searchInput.disabled = false;
  searchInput.title = '';
  syncSearchInputPlaceholder();
}

enableSearchInput();

// ==================== AUTOCOMPLETE FUNCTIONS ====================

let selectedSuggestionIndex = -1;
let autocompleteRequestSeq = 0;
let autocompleteDebounceTimer = null;
let autocompleteAbortController = null;
const autocompleteCache = new Map();
const AUTOCOMPLETE_MIN_QUERY_LEN = 3;

// ==================== BROWSER AUTOCOMPLETE INDEX ====================
// A compact top-popularity index (public/autocomplete-index.json) answers most
// keystrokes instantly in the browser; the API is only consulted for the
// long tail (rare names, books).

const AUTOCOMPLETE_INDEX_URL = '/autocomplete-index.json';
const AUTOCOMPLETE_INDEX_LS_KEY = 'autocompleteIndex:v1';
const AUTOCOMPLETE_INDEX_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
let autocompleteLocalIndex = null; // { media: [...], boardgames: [...] }

function hydrateAutocompleteIndex(data) {
  const types = Array.isArray(data?.types) ? data.types : [];
  const hydrateList = (list) => (Array.isArray(list) ? list : []).map((row) => ({
    type: types[row[0]] || 'movie',
    id: row[1] || '',
    name: row[2],
    searchName: String(row[2] || '').toLowerCase(),
    score: Number(row[3] || 0)
  }));
  return { media: hydrateList(data?.media), boardgames: hydrateList(data?.boardgames) };
}

async function loadAutocompleteIndex() {
  try {
    const raw = localStorage.getItem(AUTOCOMPLETE_INDEX_LS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed?.data && (Date.now() - parsed.ts) < AUTOCOMPLETE_INDEX_MAX_AGE_MS) {
        autocompleteLocalIndex = hydrateAutocompleteIndex(parsed.data);
        return;
      }
    }
  } catch (_) { /* corrupted cache: fall through to network */ }

  try {
    const resp = await fetch(AUTOCOMPLETE_INDEX_URL);
    if (!resp.ok) return;
    const data = await resp.json();
    autocompleteLocalIndex = hydrateAutocompleteIndex(data);
    try {
      localStorage.setItem(AUTOCOMPLETE_INDEX_LS_KEY, JSON.stringify({ ts: Date.now(), data }));
    } catch (_) { /* over quota; the in-memory copy still works for this session */ }
  } catch (err) {
    console.warn('[autocomplete] local index unavailable:', err?.message || err);
  }
}

const AUTOCOMPLETE_SCOPE_TYPES = {
  movies: new Set(['movie', 'person', 'genre']),
  tvshows: new Set(['tv', 'person', 'genre']),
  media: new Set(['movie', 'tv', 'person', 'genre']),
  boardgames: new Set(['boardgame'])
};

function searchAutocompleteIndex(query, scope, limit = 10) {
  if (!autocompleteLocalIndex || scope === 'books') return [];
  const pool = scope === 'boardgames' ? autocompleteLocalIndex.boardgames : autocompleteLocalIndex.media;
  const allowed = AUTOCOMPLETE_SCOPE_TYPES[scope] || AUTOCOMPLETE_SCOPE_TYPES.media;
  const q = String(query || '').trim().toLowerCase();
  if (q.length < AUTOCOMPLETE_MIN_QUERY_LEN) return [];

  const starts = [];
  const others = [];
  for (const entry of pool) {
    if (!allowed.has(entry.type)) continue;
    if (entry.searchName.startsWith(q)) starts.push(entry);
    else if (isTokenWindowPrefixMatch(entry.searchName, q) || entry.searchName.includes(q)) others.push(entry);
  }
  const byScore = (a, b) => b.score - a.score;
  starts.sort(byScore);
  others.sort(byScore);
  return [...starts, ...others].slice(0, limit)
    .map((e) => ({ type: e.type, id: e.id, name: e.name, title: e.name, score: e.score }));
}

function mergeAutocompleteRows(primary, secondary, limit = 10) {
  // Same-name adaptations (1995 vs 2026 "Pride and Prejudice") must survive the
  // merge: dedupe by id when a row has one, falling back to type+name only for
  // id-less rows (people/genres) or rows duplicating an id-bearing entry.
  const seenIds = new Set();
  const seenLooseNames = new Set();
  const out = [];
  for (const row of [...(primary || []), ...(secondary || [])]) {
    if (!row) continue;
    const type = row.type || '';
    const id = row.id != null && row.id !== '' ? String(row.id) : '';
    const name = String(row.name || row.title || '').toLowerCase();
    if (!name) continue;
    if (id) {
      if (seenIds.has(`${type}:${id}`)) continue;
    } else {
      if (seenLooseNames.has(`${type}:${name}`)) continue;
      if (out.some((r) => (r.type || '') === type && String(r.name || r.title || '').toLowerCase() === name)) continue;
    }
    out.push(row);
    if (id) seenIds.add(`${type}:${id}`); else seenLooseNames.add(`${type}:${name}`);
    if (out.length >= limit) break;
  }
  return out;
}

loadAutocompleteIndex();

function tokenizeAutocompleteText(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
}

function isTokenWindowPrefixMatch(name, query) {
  const nameTokens = tokenizeAutocompleteText(name);
  const queryTokens = tokenizeAutocompleteText(query);
  if (queryTokens.length === 0 || nameTokens.length < queryTokens.length) return false;

  for (let start = 0; start <= (nameTokens.length - queryTokens.length); start += 1) {
    let ok = true;
    for (let i = 0; i < queryTokens.length; i += 1) {
      if (!nameTokens[start + i].startsWith(queryTokens[i])) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }

  return false;
}

function autocompleteLexicalMatch(name, query) {
  const n = String(name || '').toLowerCase();
  const q = String(query || '').toLowerCase();
  if (!n || !q) return false;
  return n.startsWith(q) || isTokenWindowPrefixMatch(n, q) || n.includes(q);
}

function getLocalAutocompleteSuggestions(query) {
  const normalized = String(query || '').trim().toLowerCase();
  if (!normalized || normalized.length < AUTOCOMPLETE_MIN_QUERY_LEN) return [];

  const scope = searchMode.books ? 'books' : (searchMode.boardgames ? 'boardgames' : 'media');
  const cacheKey = `${scope}:${normalized}`;
  if (autocompleteCache.has(cacheKey)) return autocompleteCache.get(cacheKey) || [];

  let bestPrefixRows = null;
  let bestPrefixLength = 0;
  for (const [key, rows] of autocompleteCache.entries()) {
    const [keyScope, keyQuery] = String(key).split(':');
    if (keyScope !== scope || !keyQuery) continue;
    if (!normalized.startsWith(keyQuery)) continue;
    if (!Array.isArray(rows) || rows.length === 0) continue;
    if (keyQuery.length > bestPrefixLength) {
      bestPrefixLength = keyQuery.length;
      bestPrefixRows = rows;
    }
  }

  if (!bestPrefixRows) return [];

  const quickRows = bestPrefixRows
    .filter((item) => autocompleteLexicalMatch(item?.name || item?.title || '', normalized))
    .slice(0, 10);

  if (quickRows.length > 0) {
    autocompleteCache.set(cacheKey, quickRows);
    return quickRows;
  }

  return [];
}

function renderAutocompleteSuggestions(matches, suggestionsDiv) {
  suggestionsDiv.innerHTML = matches.map((item, index) => {
    const name = item.name || item.title || '';
    const type = item.type || (searchMode.boardgames ? 'boardgame' : 'movie');
    const typeLabel = type === 'book' ? '📚 Book' :
                     type === 'boardgame' ? '🎲 Game' :
                     type === 'person' ? '👤 Person' :
                     type === 'genre' ? '🎭 Genre' :
                     type === 'tv' ? '📺 TV' : '🎬 Movie';

    return `
      <div class="resultItem ${index === selectedSuggestionIndex ? 'selected' : ''}" data-index="${index}" data-id="${item.id || item.movieId}" data-name="${escapeHtml(name)}" data-type="${type}">
        <span>${escapeHtml(name)}${item.year ? ` (${escapeHtml(String(item.year))})` : ''}</span>
        <span class="suggestionType">${typeLabel}</span>
      </div>
    `;
  }).join('');

  suggestionsDiv.style.display = 'block';

  suggestionsDiv.querySelectorAll('.resultItem').forEach(item => {
    item.addEventListener('click', () => {
      const name = item.dataset.name;
      const id = item.dataset.id;
      const type = item.dataset.type;

      if (type === 'boardgame' || type === 'movie' || type === 'tv' || type === 'book') {
        // Movies and TV share one dropdown, so a pick from the other kind moves to its tab first.
        if (type === 'tv' && searchMode.movies) switchToSection('tvshows');
        else if (type === 'movie' && searchMode.tvshows) switchToSection('movies');
        if (type === 'boardgame') addFilter('boardgame_id', id, name);
        else addFilter('movie_id', id, name);
      } else if (type === 'person') {
        addFilter('person', name, name);
      } else if (type === 'genre') {
        addFilter('genre', name, name);
      }

      currentQuery = '';
      document.getElementById('searchInput').value = '';
      syncSearchInputPlaceholder();
      suggestionsDiv.style.display = 'none';
    });
  });
}

async function fetchAutocompleteSuggestions(query, signal) {
  const normalized = String(query || '').trim().toLowerCase();
  if (!normalized || normalized.length < AUTOCOMPLETE_MIN_QUERY_LEN) return [];

  const scope = searchMode.books
    ? 'books'
    : (searchMode.boardgames ? 'boardgames' : 'media');
  const cacheKey = `${scope}:${normalized}`;
  if (autocompleteCache.has(cacheKey)) return autocompleteCache.get(cacheKey);

  const localRows = getLocalAutocompleteSuggestions(normalized);
  // A full local page needs no network round trip, but a thin one is exactly
  // where fresh or niche entries hide (the in-browser index is capped by
  // popularity), so fall through and let the server fill in what local misses.
  if (localRows.length >= 10) return localRows;

  try {
    const data = await astraApi('autocomplete', { query: normalized, scope, limit: 10 }, { signal });
    const serverRows = Array.isArray(data?.results) ? data.results : [];

    // Server rows are authoritative for ranking; local rows fill out the list.
    const rows = mergeAutocompleteRows(serverRows, localRows, 10);

    // Only cache real matches — an empty result may just mean the database
    // was asleep, and must not stick for the rest of the session.
    if (rows.length > 0) {
      autocompleteCache.set(cacheKey, rows);

      // Keep cache bounded.
      if (autocompleteCache.size > 200) {
        const firstKey = autocompleteCache.keys().next().value;
        if (firstKey) autocompleteCache.delete(firstKey);
      }
    }

    return rows;
  } catch (error) {
    if (error?.name === 'AbortError') return [];
    console.error('[autocomplete] fetch failed:', error);
    return localRows;
  }
}

async function showAutocomplete(query) {
  const suggestionsDiv = document.getElementById('suggestions');
  if (!suggestionsDiv) return;

  if (!query || query.length < AUTOCOMPLETE_MIN_QUERY_LEN) {
    suggestionsDiv.style.display = 'none';
    return;
  }

  const normalized = String(query || '').trim().toLowerCase();
  // Movies and TV share one dropdown; picking a title of the other kind switches tabs.
  const scope = searchMode.books
    ? 'books'
    : (searchMode.boardgames ? 'boardgames' : 'media');

  // Instant local-first results: in-browser index + previously fetched rows.
  const indexMatches = searchAutocompleteIndex(normalized, scope, 10);
  const localMatches = mergeAutocompleteRows(indexMatches, getLocalAutocompleteSuggestions(normalized), 10);
  if (localMatches.length > 0) {
    renderAutocompleteSuggestions(localMatches, suggestionsDiv);
  }

  // The local index fully answered this query: skip the network round trip.
  if (indexMatches.length >= 10) return;

  const reqId = ++autocompleteRequestSeq;
  if (autocompleteAbortController) {
    try { autocompleteAbortController.abort(); } catch (_) {}
  }
  autocompleteAbortController = new AbortController();

  const serverMatches = await fetchAutocompleteSuggestions(query, autocompleteAbortController.signal);
  if (reqId !== autocompleteRequestSeq) return;

  // Server rows are authoritative for ranking; local rows fill out the list.
  const merged = mergeAutocompleteRows(serverMatches, localMatches, 10);
  if (merged.length === 0) {
    suggestionsDiv.style.display = 'none';
    return;
  }

  renderAutocompleteSuggestions(merged, suggestionsDiv);
}

// Search input event handler
const searchInput = document.getElementById('searchInput');
const searchSubmitBtn = document.getElementById('search-submit-btn');

function runFreeformSearch() {
  const input = document.getElementById('searchInput');
  if (!input) return;

  currentQuery = String(input.value || '').trim();

  const suggestionsDiv = document.getElementById('suggestions');
  if (suggestionsDiv) suggestionsDiv.style.display = 'none';
  selectedSuggestionIndex = -1;

  syncSearchInputPlaceholder();
  updateSearchSummary();
  loadPage(1);
}

if (searchInput) {
  searchInput.addEventListener('input', (e) => {
    selectedSuggestionIndex = -1;
    syncSearchInputPlaceholder();

    if (autocompleteDebounceTimer) clearTimeout(autocompleteDebounceTimer);
    autocompleteDebounceTimer = setTimeout(() => {
      showAutocomplete(searchInput.value);
    }, 120);
  });

  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      const suggestionsDiv = document.getElementById('suggestions');
      const hasSuggestions = suggestionsDiv && suggestionsDiv.style.display !== 'none';

      if (hasSuggestions && selectedSuggestionIndex >= 0) {
        e.preventDefault();
        const items = suggestionsDiv.querySelectorAll('.resultItem');
        items[selectedSuggestionIndex]?.click();
      } else {
        e.preventDefault();
        runFreeformSearch();
      }
      return;
    }

    const suggestionsDiv = document.getElementById('suggestions');
    if (!suggestionsDiv || suggestionsDiv.style.display === 'none') return;

    const items = suggestionsDiv.querySelectorAll('.resultItem');

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      selectedSuggestionIndex = Math.min(selectedSuggestionIndex + 1, items.length - 1);
      showAutocomplete(searchInput.value);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      selectedSuggestionIndex = Math.max(selectedSuggestionIndex - 1, -1);
      showAutocomplete(searchInput.value);
    } else if (e.key === 'Escape') {
      suggestionsDiv.style.display = 'none';
      selectedSuggestionIndex = -1;
    }
  });
}

if (searchSubmitBtn) {
  searchSubmitBtn.addEventListener('click', runFreeformSearch);
}

// Hide suggestions when clicking outside
document.addEventListener('click', (e) => {
  const suggestionsDiv = document.getElementById('suggestions');
  const searchInput = document.getElementById('searchInput');
  if (suggestionsDiv && !searchInput?.contains(e.target) && !suggestionsDiv.contains(e.target)) {
    suggestionsDiv.style.display = 'none';
  }
});

// ==================== FILTER/CHIP FUNCTIONS ====================

function renderChips() {
  const chipsContainer = document.getElementById("chips");
  if (!chipsContainer) return;

  chipsContainer.innerHTML = selectedFilters.map(filter => {
    const safeId = String(filter.id).replace(/'/g, "\\'");
    const typeLabelMap = {
      movie_id: 'Title',
      boardgame_id: 'Board game',
      person: 'Person',
      genre: 'Genre',
      keyword: 'Keyword'
    };
    const displayType = typeLabelMap[filter.type] || filter.type;
    return `
    <span class="chip" title="${escapeHtml(displayType)}">
      <span class="chipText">
        <span class="chipName">${escapeHtml(filter.name)}</span>
      </span>
      <button type="button" onclick="removeFilter('${safeId}')" aria-label="Remove">×</button>
    </span>
  `}).join("");

  syncSearchInputPlaceholder();
  updateSearchSummary();
}

window.removeFilter = function(id) {
  selectedFilters = selectedFilters.filter(f => String(f.id) !== String(id));
  renderChips();
  loadPage(1);
};

function addFilter(type, id, name) {
  const normalizedId = String(id ?? '').replace(/[\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim();
  const normalizedName = String(name ?? '').replace(/[\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!normalizedId || !normalizedName) return;

  if (type === 'person') {
    // A person chip applies to both Movies and TV, so the other tab opens with the same search.
    const other = searchMode.movies ? 'movies' : (searchMode.tvshows ? 'tvshows' : null);
    const otherKey = other === 'movies' ? 'tvshows' : 'movies';
    if (other) {
      const st = sectionSearchState[otherKey] || { filters: [], query: '', providers: [] };
      if (!st.filters.some(f => f.type === 'person' && String(f.id) === normalizedId)) {
        sectionSearchState[otherKey] = { ...st, filters: [...st.filters, { type, id: normalizedId, name: normalizedName }] };
      }
    }
  }

  if (!selectedFilters.some(f => f.type === type && String(f.id) === normalizedId)) {
    selectedFilters.push({ type, id: normalizedId, name: normalizedName });
    renderChips();
    loadPage(1);
  }
}
window.addFilter = addFilter;

// Add keyword filter from pill click (closes modal and updates grid)
function addKeywordFilter(keyword) {
  const normalizedKeyword = String(keyword || '')
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalizedKeyword) return;

  closeModal();
  // Keyword pills should broaden search and must not stay pinned to a prior title-id filter.
  selectedFilters = selectedFilters.filter(f => f.type !== 'movie_id' && f.type !== 'boardgame_id');

  if (!selectedFilters.some(f => f.type === 'keyword' && f.name === normalizedKeyword)) {
    selectedFilters.push({ type: 'keyword', id: 'kw_' + normalizedKeyword, name: normalizedKeyword });
    renderChips();
    loadPage(1);
  }
}
window.addKeywordFilter = addKeywordFilter;

function addGenreFilter(genre) {
  const normalizedGenre = String(genre || '')
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalizedGenre) return;

  closeModal();
  // Genre pills should broaden search and must not stay pinned to a prior title-id filter.
  selectedFilters = selectedFilters.filter(f => f.type !== 'movie_id' && f.type !== 'boardgame_id');

  if (!selectedFilters.some(f => f.type === 'genre' && f.name === normalizedGenre)) {
    selectedFilters.push({ type: 'genre', id: normalizedGenre, name: normalizedGenre });
    renderChips();
    loadPage(1);
  }
}
window.addGenreFilter = addGenreFilter;

// ==================== END FILTER/CHIP FUNCTIONS ====================

const modalOverlay = document.getElementById("modalOverlay");
const modalTitle = document.getElementById("modalTitle");
const modalSubtitle = document.getElementById("modalSubtitle");
const modalBody = document.getElementById("modalBody");
const modalClose = document.getElementById("modalClose");

// Modal close button listener
if (modalClose) {
  modalClose.addEventListener("click", closeModal);
}

// Close modal when clicking overlay background
if (modalOverlay) {
  modalOverlay.addEventListener("click", (e) => {
    if (e.target === modalOverlay) {
      closeModal();
    }
  });
}

// Filters Sidebar Logic
const settingsBtn = document.getElementById("settings-btn");
const mobileCloseSidebarBtn = document.getElementById("mobile-close-sidebar");
const sidebarHideBtn = document.getElementById("sidebar-hide-btn");
const sidebar = document.getElementById("sidebar");
const appLayout = document.getElementById("app-layout");

function isMobileViewport() {
  return window.matchMedia('(max-width: 800px)').matches;
}

function setSidebarVisibility(visible) {
  if (!sidebar) return;

  if (isMobileViewport()) {
    if (visible) {
      sidebar.classList.add("open");
      document.body.style.overflow = "hidden";
    } else {
      sidebar.classList.remove("open");
      document.body.style.overflow = "";
    }
    return;
  }

  if (appLayout) {
    appLayout.classList.toggle('sidebar-collapsed', !visible);
  }
}

if (settingsBtn && sidebar) {
  settingsBtn.addEventListener("click", () => {
    const isOpen = isMobileViewport()
      ? sidebar.classList.contains("open")
      : !appLayout?.classList.contains("sidebar-collapsed");
    setSidebarVisibility(!isOpen);
  });
}

if (mobileCloseSidebarBtn && sidebar) {
  mobileCloseSidebarBtn.addEventListener("click", () => {
    setSidebarVisibility(false);
  });
}

if (sidebarHideBtn) {
  sidebarHideBtn.addEventListener('click', () => {
    setSidebarVisibility(false);
  });
}

window.addEventListener('resize', () => {
  if (!isMobileViewport()) {
    sidebar?.classList.remove('open');
    document.body.style.overflow = '';
  }
});

if (isMobileViewport()) {
  setSidebarVisibility(false);
} else {
  const startVisible = !(appLayout?.classList.contains('sidebar-collapsed'));
  setSidebarVisibility(startVisible);
}

// --- Content Mode Button Logic ---
const btnMovies = document.getElementById("btn-content-movies");
const btnTVShows = document.getElementById("btn-content-tvshows");
const btnBoardGames = document.getElementById("btn-content-boardgames");
const btnBooks = document.getElementById("btn-content-books");

function updateContentButtons() {
    console.log('[updateContentButtons] searchMode:', searchMode);
    
    // 1. Sync Logo
    const logoImg = document.getElementById("logo-img");
    if (logoImg) {
        const logoLink = document.getElementById("logo-link");
        const brand = searchMode.books
            ? { src: "/hardcover.png", alt: "Hardcover", href: "https://hardcover.app" }
            : searchMode.boardgames
                ? { src: "/BGG.jpg", alt: "BoardGameGeek", href: "https://boardgamegeek.com" }
                : { src: "/themoviedb.jpg", alt: "The Movie Database", href: "https://tmdb.org" };
        logoImg.style.visibility = '';
        logoImg.src = brand.src;
        logoImg.alt = brand.alt;
        if (logoLink) logoLink.href = brand.href;
    }

    // 2. Sync Button Highlights
    const buttons = {
        movies: document.getElementById("btn-content-movies"),
        tvshows: document.getElementById("btn-content-tvshows"),
        boardgames: document.getElementById("btn-content-boardgames"),
        books: document.getElementById("btn-content-books")
    };

    if (buttons.movies) {
        buttons.movies.className = (!searchMode.boardgames && !searchMode.books && searchMode.movies) ? 'button' : 'button secondary';
        // Remove inline styles that might interfere
        buttons.movies.style.background = '';
        buttons.movies.style.borderColor = '';
        buttons.movies.style.color = '';
    }
    if (buttons.tvshows) {
        buttons.tvshows.className = (!searchMode.boardgames && !searchMode.books && searchMode.tvshows) ? 'button' : 'button secondary';
    }
    if (buttons.boardgames) {
        buttons.boardgames.className = searchMode.boardgames ? 'button' : 'button secondary';
    }
    if (buttons.books) {
        buttons.books.className = searchMode.books ? 'button' : 'button secondary';
    }

    // 3. Update Search Label and Placeholder
    const searchInput = document.getElementById('searchInput');

    if (searchInput) {
      syncSearchInputPlaceholder();
    }

    updateSearchSummary();

    if (settingsBtn) {
      const activeCount = selectedProviders.size;
      settingsBtn.classList.toggle('filters-active', activeCount > 0);
      settingsBtn.title = activeCount > 0 ? `Filters (${activeCount} provider${activeCount > 1 ? 's' : ''} selected)` : 'Filters';
    }

    // 4. Render Providers
    const providersSection = document.getElementById('providers');
    const providersLabel = document.getElementById('providers-label');

    if (providersSection && providersLabel) {
        if (searchMode.boardgames || searchMode.books) {
            providersSection.style.display = 'none';
            providersLabel.style.display = 'none';
            providersSection.innerHTML = '';
        } else {
            providersSection.style.display = 'grid';
            providersLabel.style.display = 'block';
            
            console.log('[updateContentButtons] rendering providers. config length:', PROVIDER_CONFIG.length);
            
            if (Array.isArray(PROVIDER_CONFIG) && PROVIDER_CONFIG.length > 0) {
                providersSection.innerHTML = PROVIDER_CONFIG.map(p => `
                    <div class="providerItem${selectedProviders.has(p.name) ? ' selected-provider' : ''}" data-provider="${p.name}" title="${p.name}">
                        <img src="${p.logo}" alt="${p.name}" style="height:32px;" />
                    </div>
                `).join('');

                providersSection.querySelectorAll('.providerItem').forEach(item => {
                    item.addEventListener('click', () => {
                        const provider = item.getAttribute('data-provider');
                        if (selectedProviders.has(provider)) {
                            selectedProviders.delete(provider);
                        } else {
                            selectedProviders.add(provider);
                        }
                        updateContentButtons(); // Re-render to show selection
                        loadPage(1);
                    });
                });
            } else {
                providersSection.innerHTML = '<div style="color:#cbd5e1; padding:8px;">No providers configured.</div>';
            }
        }
    } else {
        console.error('[updateContentButtons] Could not find providers elements');
    }
}

if (btnMovies) {
  btnMovies.addEventListener('click', () => {
    switchToSection('movies');
  });
}

if (btnTVShows) {
  btnTVShows.addEventListener('click', () => {
    switchToSection('tvshows');
  });
}

if (btnBoardGames) {
  btnBoardGames.addEventListener('click', () => {
    switchToSection('boardgames');
  });
}

if (btnBooks) {
  btnBooks.addEventListener('click', () => {
    switchToSection('books');
  });
}

// Login/Logout button handlers
const btnLogin = document.getElementById('btn-login');
const btnLogout = document.getElementById('btn-logout');
const themeToggleBtn = document.getElementById('theme-toggle-btn');

if (btnLogin) {
  btnLogin.addEventListener('click', login);
}

if (btnLogout) {
  btnLogout.addEventListener('click', logout);
}

// Login chooser modal
const loginModalOverlay = document.getElementById('loginModalOverlay');

document.getElementById('btn-login-workday')?.addEventListener('click', () => {
  setLoginModalOpen(false);
  loginWithWorkday();
});

document.getElementById('btn-login-tmdb')?.addEventListener('click', () => {
  setLoginModalOpen(false);
  loginWithTmdb();
});

document.getElementById('loginModalClose')?.addEventListener('click', () => setLoginModalOpen(false));

loginModalOverlay?.addEventListener('click', (e) => {
  if (e.target === loginModalOverlay) setLoginModalOpen(false);
});

if (themeToggleBtn) {
  themeToggleBtn.addEventListener('click', cycleThemeMode);
}

// Watchlist button handler
const watchlistBtn = document.getElementById('watchlist-btn');
const watchlistModalOverlay = document.getElementById('watchlistModalOverlay');
const watchlistModalClose = document.getElementById('watchlistModalClose');

if (watchlistBtn) {
  watchlistBtn.addEventListener('click', () => {
    console.log('[watchlistBtn click] CLICKED');
    console.log('[watchlistBtn click] watchlistModalOverlay exists:', !!watchlistModalOverlay);
    if (watchlistModalOverlay) {
      console.log('[watchlistBtn click] showing modal');
      watchlistModalOverlay.style.display = 'flex';
      console.log('[watchlistBtn click] calling loadWatchlistModal');
      loadWatchlistModal();
    }
  });
}

if (watchlistModalClose) {
  watchlistModalClose.addEventListener('click', closeWatchlistModal);
}

if (watchlistModalOverlay) {
  watchlistModalOverlay.addEventListener('click', (e) => {
    if (e.target === watchlistModalOverlay) {
      closeWatchlistModal();
    }
  });
}

function closeWatchlistModal() {
  const overlay = document.getElementById('watchlistModalOverlay');
  if (overlay) {
    overlay.style.display = 'none';
  }
}

async function importFromTmdb() {
  const sessionId = localStorage.getItem("tmdb_session_id");
  const accountId = localStorage.getItem("tmdb_account_id");
  const userId = localStorage.getItem("user_id");
  const btn = document.getElementById('tmdb-import-btn');
  const status = document.getElementById('tmdb-import-status');
  if (!sessionId || !accountId || !userId) return;

  btn.disabled = true;
  status.textContent = 'Fetching your TMDB ratings and watchlist...';
  try {
    const res = await fetch(`${TMDB_AUTH_API}?action=get_account_items&session_id=${encodeURIComponent(sessionId)}&account_id=${encodeURIComponent(accountId)}`);
    const items = await res.json();
    if (!res.ok || items.error) throw new Error(items.error || 'TMDB request failed');

    status.textContent = `Importing ${items.ratings.length} ratings and ${items.watchlist.length} watchlist items...`;
    const saveRes = await fetch(`${USER_DATA_API}?action=import_tmdb`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: userId, ratings: items.ratings, watchlist: items.watchlist })
    });
    const result = await saveRes.json();
    if (!saveRes.ok || !result.success) throw new Error(result.error || 'Import failed');

    status.textContent = `Imported ${result.ratings} ratings and ${result.watchlist} watchlist items` +
      (result.skipped ? ` (${result.skipped} already rated here, kept)` : '') + '.';
    loadWatchlistModal();
  } catch (e) {
    console.error('[importFromTmdb]', e);
    status.textContent = `Import failed: ${e.message}`;
  } finally {
    btn.disabled = false;
  }
}

function loadWatchlistModal() {
  const importBar = document.getElementById('tmdb-import-bar');
  if (importBar) {
    const hasTmdb = !!(localStorage.getItem("tmdb_session_id") && localStorage.getItem("tmdb_account_id"));
    importBar.style.display = hasTmdb ? 'flex' : 'none';
    const importBtn = document.getElementById('tmdb-import-btn');
    if (importBtn && !importBtn.dataset.bound) {
      importBtn.dataset.bound = '1';
      importBtn.addEventListener('click', importFromTmdb);
    }
  }
  console.log('[loadWatchlistModal] CALLED');
  const userId = localStorage.getItem("user_id");
  console.log('[loadWatchlistModal] userId from localStorage:', userId);
  
  const watchlistContent = document.getElementById('watchlist-content');
  console.log('[loadWatchlistModal] watchlistContent element found:', !!watchlistContent);
  
  if (!watchlistContent) {
    console.error('[loadWatchlistModal] watchlist-content element not found!');
    return;
  }
  
  if (!userId) {
    console.warn('[loadWatchlistModal] No user ID, showing login prompt');
    watchlistContent.innerHTML = '<p style="padding: 24px; text-align: center;">Please log in to view your watchlist.</p>';
    return;
  }
  
  // Fetch user data from API
  console.log('[loadWatchlistModal] fetching user data from API');
  getUserData().then(userData => {
    console.log('[loadWatchlistModal] received userData from API:', userData);
    
    if (!userData) {
      console.error('[loadWatchlistModal] Failed to fetch user data');
      watchlistContent.innerHTML = '<p style="padding: 24px; text-align: center;">Error loading your lists.</p>';
      return;
    }
    
    // Extract watchlists and ratings from API response
    // API structure: userData.lists = { movie: { watchlist, favorites }, tvshow: { watchlist, favorites }, boardgame: { wishlist, favorites } }
    // API structure: userData.ratings = { movie: {}, tvshow: {}, boardgame: {} }
    // API structure: userData.item_metadata = { movie: {itemId: {title, thumbnail}}, tvshow: {...}, boardgame: {...} }
    
    const watchlists = {
      'movie': userData.lists?.movie?.watchlist || [],
      'tvshow': userData.lists?.tvshow?.watchlist || [],
      'boardgame': userData.lists?.boardgame?.wishlist || [],
      'book': userData.lists?.book?.want_to_read || []
    };
    
    const itemMetadata = userData.item_metadata || { movie: {}, tvshow: {}, boardgame: {}, book: {} };
    const ratingsData = userData.ratings || { movie: {}, tvshow: {}, boardgame: {}, book: {} };
    console.log('[loadWatchlistModal] extracted watchlists:', watchlists);
    console.log('[loadWatchlistModal] extracted item_metadata:', itemMetadata);
    console.log('[loadWatchlistModal] extracted ratings:', ratingsData);
    
    // Cache to localStorage
    localStorage.setItem(`watchlists_${userId}`, JSON.stringify(watchlists));
    localStorage.setItem(`ratings_${userId}`, JSON.stringify(ratingsData));
    
    // Setup tab click handlers
    const tabButtons = document.querySelectorAll('#watchlist-modal .tab-button, #watchlist-tabs .tab-button');
    console.log('[loadWatchlistModal] found tab buttons:', tabButtons.length);
    
    tabButtons.forEach((btn, idx) => {
      console.log(`[loadWatchlistModal] setting up tab button ${idx}:`, btn.getAttribute('data-type'));
      // Remove old listeners by cloning and replacing
      const newBtn = btn.cloneNode(true);
      btn.parentNode.replaceChild(newBtn, btn);
      
      newBtn.addEventListener('click', () => {
        const tabType = newBtn.getAttribute('data-type');
        console.log('[loadWatchlistModal] tab clicked:', tabType, 'watchlists:', watchlists);
        displayWatchlistContent(tabType, watchlists, ratingsData, itemMetadata);
        
        // Update active tab styling
        document.querySelectorAll('#watchlist-modal .tab-button, #watchlist-tabs .tab-button').forEach(b => {
          b.classList.toggle('active', b === newBtn);
        });
      });
    });
    
    // Show movies by default
    console.log('[loadWatchlistModal] showing movies by default');
    displayWatchlistContent('movie', watchlists, ratingsData, itemMetadata);
  }).catch(error => {
    console.error('[loadWatchlistModal] Error fetching user data:', error);
    watchlistContent.innerHTML = '<p style="padding: 24px; text-align: center;">Error loading your lists.</p>';
  });
}

const REC_LIST_WEIGHTS = { watchlist: 0.4, wishlist: 0.4, want_to_read: 0.4, favorites: 0.9, watched: 0.3, watching: 0.3, played: 0.3, owned: 0.3, want_to_play: 0.4, reading: 0.4, read: 0.3 };

// Turns a user's ratings and lists into weighted seeds: ratings (0-10) map to -1..+1 around 5,
// list membership is a softer positive signal. A rating always wins over list membership.
function buildRecommendationSeeds(userData, tabType) {
  const weights = new Map();
  const lists = userData?.lists?.[tabType] || {};
  for (const [listName, ids] of Object.entries(lists)) {
    const w = REC_LIST_WEIGHTS[listName] ?? 0.3;
    (ids || []).forEach((id) => weights.set(String(id), Math.max(weights.get(String(id)) || 0, w)));
  }
  for (const [id, r] of Object.entries(userData?.ratings?.[tabType] || {})) {
    const rating = Number(r?.rating);
    if (Number.isFinite(rating)) weights.set(String(id), Math.max(-1, Math.min(1, (rating - 5) / 4)));
  }
  const seeds = [...weights].map(([id, weight]) => ({ id, weight })).filter((s) => Math.abs(s.weight) >= 0.1);
  return { seeds, exclude: [...weights.keys()] };
}

async function loadRecommendations(tabType, container) {
  const userId = localStorage.getItem('user_id');
  const slot = container.querySelector('#recommendations-slot');
  if (!slot || !userId) return;
  const userData = await getUserData();
  const { seeds, exclude } = buildRecommendationSeeds(userData, tabType);
  if (!seeds.some((s) => s.weight > 0)) {
    slot.innerHTML = '<p style="padding: 12px; text-align: center; color: #cbd5e1;">Rate or save a few items to get recommendations.</p>';
    return;
  }
  try {
    const res = await fetch('/.netlify/functions/astra?action=recommend', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content_type: tabType, seeds, exclude, limit: 12 })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    // The user may have switched tabs while this was loading.
    if (!document.body.contains(slot)) return;
    const results = data.results || [];
    if (!results.length) {
      slot.innerHTML = '<p style="padding: 12px; text-align: center; color: #cbd5e1;">No recommendations yet.</p>';
      return;
    }
    const modalType = ['tvshow', 'boardgame', 'book'].includes(tabType) ? tabType : 'movie';
    slot.innerHTML = results.map((m) => {
      const title = m.title || m.name || 'Unknown';
      const img = m.poster_path ? `https://image.tmdb.org/t/p/w185${m.poster_path}` : (m.cover_url || m.image || m.thumbnail || '');
      const posterStyle = img
        ? `background-image: url('${escapeHtml(img)}'); background-size: cover; background-position: center;`
        : 'background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);';
      const year = m.release_year || String(m.release_date || m.first_air_date || '').slice(0, 4);
      return `<div class="watchlist-modal-item" data-item-id="${escapeHtml(String(m.id))}" data-content-type="${modalType}" style="display: flex; gap: 12px; padding: 12px; border: 1px solid #475569; border-radius: 8px; margin-bottom: 12px; align-items: flex-start; cursor: pointer;">
        <div style="width: 60px; height: 90px; min-width: 60px; border-radius: 4px; ${posterStyle}; border: 1px solid #64748b;"></div>
        <div style="flex: 1; min-width: 0;">
          <strong style="display: block;">${escapeHtml(title)}${year ? ` <span style="font-weight:400; color:#94a3b8;">(${escapeHtml(String(year))})</span>` : ''}</strong>
          ${m.because ? `<small style="color: #94a3b8;">Because you liked ${escapeHtml(m.because)}</small>` : '<small style="color: #94a3b8;">Matches your overall taste</small>'}
        </div>
      </div>`;
    }).join('');
    bindWatchlistItemClicks(slot);
  } catch (e) {
    console.error('[recommendations]', e);
    slot.innerHTML = '<p style="padding: 12px; text-align: center; color: #cbd5e1;">Could not load recommendations.</p>';
  }
}

function bindWatchlistItemClicks(root) {
  root.querySelectorAll('.watchlist-modal-item').forEach((el) => {
    el.addEventListener('mouseenter', () => {
      el.style.borderColor = '#64748b';
      el.style.backgroundColor = 'rgba(59, 130, 246, 0.08)';
    });
    el.addEventListener('mouseleave', () => {
      el.style.borderColor = '#475569';
      el.style.backgroundColor = 'transparent';
    });
    el.addEventListener('click', () => {
      const itemId = el.getAttribute('data-item-id');
      const contentType = el.getAttribute('data-content-type') || 'movie';
      if (!itemId) return;
      closeWatchlistModal();
      openMovieModal(itemId, contentType);
    });
  });
}

function displayWatchlistContent(tabType, watchlists, ratingsData, itemMetadata = {}) {
  console.log('[displayWatchlistContent] CALLED with tabType:', tabType);
  console.log('[displayWatchlistContent] watchlists:', watchlists);
  console.log('[displayWatchlistContent] itemMetadata:', itemMetadata);
  
  const content = document.getElementById('watchlist-content');
  console.log('[displayWatchlistContent] content element found:', !!content);
  
  if (!content) {
    console.error('[displayWatchlistContent] watchlist-content element not found!');
    return;
  }
  
  let html = '<div style="padding: 16px;">';
  const contentTypeLabel = { movie: 'Movie', tvshow: 'TV Show', boardgame: 'Board Game', book: 'Book' }[tabType] || 'Movie';
  const modalContentType = ['tvshow', 'boardgame', 'book'].includes(tabType) ? tabType : 'movie';
  const listHeading = tabType === 'book' ? 'Want to Read' : (tabType === 'boardgame' ? 'Wishlist' : 'Watchlist');
  let items = watchlists[tabType] || [];
  
  // WATCHLIST SECTION
  console.log('[displayWatchlistContent] rendering watchlist for tabType:', tabType);
  console.log('[displayWatchlistContent] items for', tabType, ':', items);
  
  if (items.length === 0) {
    html += `<p style="padding: 12px; text-align: center; color: #cbd5e1;">No items in your ${listHeading.toLowerCase()}.</p>`;
  } else {
    html += '<h3 style="margin: 0 0 12px 0; color: #e2e8f0; font-size: 14px; text-transform: uppercase; letter-spacing: 0.5px;">' + listHeading + '</h3>';
    items.forEach((itemId, idx) => {
      const metadata = itemMetadata[tabType]?.[itemId] || {};
      const title = metadata.title || 'Unknown';
      const thumbnail = metadata.thumbnail || null;
      
      console.log('[displayWatchlistContent] item', idx, 'id:', itemId, 'title:', title, 'thumbnail:', thumbnail);
      
      const thumbnailStyle = thumbnail 
        ? `background-image: url('${thumbnail}'); background-size: cover; background-position: center;`
        : `background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);`;
      
      html += `<div class="watchlist-modal-item" data-item-id="${String(itemId)}" data-content-type="${modalContentType}" style="display: flex; gap: 12px; padding: 12px; border: 1px solid #475569; border-radius: 8px; margin-bottom: 12px; align-items: flex-start; cursor: pointer; transition: border-color 0.2s, background-color 0.2s;">
        <div style="width: 60px; height: 90px; min-width: 60px; border-radius: 4px; ${thumbnailStyle}; border: 1px solid #64748b;"></div>
        <div style="flex: 1;">
          <strong style="display: block;">${title}</strong><br>
          <small style="color: #cbd5e1;">${contentTypeLabel}</small>
        </div>
      </div>`;
    });
  }
  
  // RATED SECTION
  console.log('[displayWatchlistContent] rendering rated items for tabType:', tabType);
  const ratedItems = [];
  
  if (ratingsData[tabType]) {
    Object.entries(ratingsData[tabType]).forEach(([itemId, ratingObj]) => {
      ratedItems.push({
        id: itemId,
        rating: ratingObj.rating,
        title: ratingObj.title || 'Unknown',
        poster: ratingObj.poster || null
      });
    });
  }
  
  console.log('[displayWatchlistContent] rated items for', tabType, ':', ratedItems.length);
  
  if (ratedItems.length === 0) {
    html += `<p style="padding: 12px; text-align: center; color: #cbd5e1;">No ratings yet.</p>`;
  } else {
    html += '<h3 style="margin: 24px 0 12px 0; color: #e2e8f0; font-size: 14px; text-transform: uppercase; letter-spacing: 0.5px;">Rated</h3>';
    ratedItems.forEach(item => {
      console.log('[displayWatchlistContent] adding rated item:', item.id, item.title, item.rating);
      const posterStyle = item.poster 
        ? `background-image: url('${item.poster}'); background-size: cover; background-position: center;`
        : `background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);`;
      
      html += `<div class="watchlist-modal-item" data-item-id="${String(item.id)}" data-content-type="${modalContentType}" style="display: flex; gap: 12px; padding: 12px; border: 1px solid #475569; border-radius: 8px; margin-bottom: 12px; align-items: flex-start; cursor: pointer; transition: border-color 0.2s, background-color 0.2s;">
        <div style="width: 60px; height: 90px; min-width: 60px; border-radius: 4px; ${posterStyle}; border: 1px solid #64748b;"></div>
        <div style="flex: 1;">
          <strong style="display: block; margin-bottom: 4px;">${item.title}</strong>
          <div style="font-size: 18px;">⭐ ${item.rating.toFixed(1)}</div>
        </div>
      </div>`;
    });
  }
  
  if (['movie', 'tvshow', 'boardgame', 'book'].includes(tabType)) html += '<h3 style="margin: 24px 0 12px 0; color: #e2e8f0; font-size: 14px; text-transform: uppercase; letter-spacing: 0.5px;">Recommended for you</h3>';
  if (['movie', 'tvshow', 'boardgame', 'book'].includes(tabType)) html += '<div id="recommendations-slot"><p style="padding: 12px; text-align: center; color: #94a3b8;">Finding recommendations…</p></div>';
  html += '</div>';
  
  console.log('[displayWatchlistContent] setting innerHTML, html length:', html.length);
  content.innerHTML = html;
  console.log('[displayWatchlistContent] innerHTML set successfully');

  bindWatchlistItemClicks(content);
  if (['movie', 'tvshow', 'boardgame', 'book'].includes(tabType)) loadRecommendations(tabType, content);
}

// BGG Login/Logout button handlers
const btnBggLogin = document.getElementById('btn-bgg-login');
const btnBggLogout = document.getElementById('btn-bgg-logout');

if (btnBggLogin) {
  btnBggLogin.addEventListener('click', async () => {
    const usernameInput = document.getElementById('bgg-username-input');
    const username = usernameInput?.value.trim();

    if (!username) {
      showToast('Please enter a BGG username');
      return;
    }

    try {
      // Verify username exists
      const response = await fetch(`${BGG_AUTH_API}?action=get_user&username=${encodeURIComponent(username)}`);
      const user = await response.json();

      if (response.status === 404 || user.error) {
        showToast('BGG user not found');
        return;
      }

      localStorage.setItem('bgg_username', username);
      updateUI();
      showToast(`Connected to BGG as ${username}`);
    } catch (e) {
      console.error('BGG login error:', e);
      showToast('Error connecting to BGG');
    }
  });
}

if (btnBggLogout) {
  btnBggLogout.addEventListener('click', () => {
    localStorage.removeItem('bgg_username');
    updateUI();
    showToast('Disconnected from BGG');
  });
}

async function astraApi(action, params = {}, requestOptions = {}) {
  try {
    const url = new URL("/.netlify/functions/astra", window.location.origin);
    url.searchParams.set("action", action);
    const isAutocomplete = action === 'autocomplete';
    
    // Add settings to API calls
    if (settings.showSimilar !== undefined) {
      url.searchParams.set("show_similar", settings.showSimilar ? "true" : "false");
    }
    
    // Add content_mode for relevant actions
    if (action === "details" || action === "similar" || action === "similar_boardgames" || action === "similar_books") {
      url.searchParams.set("content_mode", contentMode);
    }
    
    Object.entries(params).forEach(([key, value]) => {
      url.searchParams.set(key, value);
    });

    if (!isAutocomplete) {
      console.log(`[astraApi] Sending request: action=${action}, full URL=${url.toString()}, params=`, params);
    }

    const response = await fetch(url.toString(), {
      signal: requestOptions?.signal
    });
    if (!isAutocomplete) {
      console.log(`[astraApi] Response status: ${response.status}, headers:`, Object.fromEntries(response.headers.entries()));
    }

    if (!response.ok) {
      const errorText = await response.text();
      console.error(`[astraApi] HTTP error: ${response.status}, response text:`, errorText);
      let parsed = null;
      try { parsed = JSON.parse(errorText); } catch (_) { /* non-JSON error body */ }
      if (response.status === 503 || parsed?.error === 'database_unavailable') {
        const err = new Error(parsed?.message || 'The database is waking up. Please try again in about 5 minutes.');
        err.dbUnavailable = true;
        throw err;
      }
      throw new Error(`HTTP error! status: ${response.status}, body: ${errorText}`);
    }

    const data = await response.json();
    if (!isAutocomplete) {
      console.log(`[astraApi] Received data:`, data);
    }
    return data;
  } catch (error) {
    console.error("[astraApi] Error:", error);
    throw error;
  }
}

function getGenreName(genreData) {
  if (!genreData || genreData.length === 0) return "Unknown";
  // If genreData is array of objects with .name
  if (typeof genreData[0] === 'object') {
    return genreData.map(g => g.name || "Unknown").join(", ");
  }
  // If genreData is
  if (typeof genreData[0] === 'string') {
    return genreData.join(", ");
  }
  // If genreData is array of numbers (legacy TMDB IDs), fallback to 'Unknown' or show as-is
  return genreData.map(id => String(id)).join(", ");
}

function getLanguageName(code) {
  const languageMap = {
    'af': 'Afrikaans', 'am': 'Amharic', 'ar': 'Arabic', 'bg': 'Bulgarian', 'bn': 'Bengali',
    'ca': 'Catalan', 'cn': 'Cantonese', 'cs': 'Czech', 'cy': 'Welsh', 'da': 'Danish',
    'de': 'German', 'dv': 'Divehi', 'el': 'Greek', 'en': 'English', 'es': 'Spanish',
    'et': 'Estonian', 'eu': 'Basque', 'fa': 'Persian', 'fi': 'Finnish', 'fr': 'French',
    'gl': 'Galician', 'gu': 'Gujarati', 'he': 'Hebrew', 'hi': 'Hindi', 'hr': 'Croatian',
    'hu': 'Hungarian', 'hy': 'Armenian', 'id': 'Indonesian', 'is': 'Icelandic', 'it': 'Italian',
    'ja': 'Japanese', 'ka': 'Georgian', 'kk': 'Kazakh', 'ko': 'Korean', 'ku': 'Kurdish',
    'lt': 'Lithuanian', 'lv': 'Latvian', 'ml': 'Malayalam', 'ms': 'Malay', 'nb': 'Norwegian Bokmål',
    'nl': 'Dutch', 'no': 'Norwegian', 'pa': 'Punjabi', 'pl': 'Polish', 'pt': 'Portuguese',
    'ro': 'Romanian', 'ru': 'Russian', 'sr': 'Serbian', 'sv': 'Swedish', 'ta': 'Tamil',
    'te': 'Telugu', 'th': 'Thai', 'tl': 'Tagalog', 'tr': 'Turkish', 'uk': 'Ukrainian',
    'ur': 'Urdu', 'uz': 'Uzbek', 'xx': 'Unknown', 'zh': 'Chinese'
  };
  return languageMap[code] || code.toUpperCase();
}

function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

// Store the current movies array globally so click handlers can access it
let currentMoviesData = [];

function renderGrid(movies) {
  setTimeout(refreshTabMatches, 0);
  const output = document.getElementById("output");
  if (!output) {
    btnBoardGames.className = 'button';
    return;
  }

  // Always clear output before rendering
  output.innerHTML = "";

  if (!Array.isArray(movies) || movies.length === 0) {
    if (selectedProviders.size > 0) {
      const providersList = Array.from(selectedProviders).join(", ");
      output.textContent = `No results from selected providers (${providersList})`;
    } else {
      output.textContent = "No results.";
    }
    return;
  }

  currentMoviesData = movies;

  const isBoardGame = searchMode.boardgames;
  const isBook = searchMode.books;

  let filteredMovies = movies;

  // If filteredMovies is empty, show "No results"
  if (!Array.isArray(filteredMovies) || filteredMovies.length === 0) {
    output.textContent = "No results.";
    return;
  }

  output.innerHTML = `
    <div class="grid">
      ${filteredMovies.map((m, index) => {
        if (isBook) {
          const title = m.title || "Unknown Book";
          const authorLine = Array.isArray(m.authors) ? m.authors.slice(0, 2).join(', ') : '';
          const ratingText = m.rating ? ` • ⭐ ${Number(m.rating).toFixed(1)}` : '';
          return `
            <div class="card" data-index="${index}" data-content-type="book" data-id="${escapeHtml(String(m.id || m._id))}">
              ${m.cover_url
                ? `<img src="${escapeHtml(m.cover_url)}" alt="${escapeHtml(title)}" onerror="this.outerHTML='<div class=&quot;noposter&quot;>No cover</div>';" />`
                : `<div class="noposter">No cover</div>`
              }
              <div class="movieTitle">${escapeHtml(title)}</div>
              <div class="meta">
                ${authorLine ? `${escapeHtml(authorLine)}<br>` : ''}${m.release_year ? `${m.release_year}` : ''}${ratingText}
              </div>
            </div>
          `;
        }
        if (isBoardGame) {
          const title = m.name0 || m.name || m.title || "Unknown Game";
          const year = m.year ? Math.floor(m.year) : 0;
          const rating = m.average || m.bayesaverage || 0;
          const usersRated = m.usersrated ? Math.floor(m.usersrated) : null;
          const minPlayers = m.minplayers ? Math.floor(m.minplayers) : null;
          const maxPlayers = m.maxplayers ? Math.floor(m.maxplayers) : null;
          const players = (minPlayers && maxPlayers) ? `${minPlayers}-${maxPlayers} players` : "";
          const thumbnail = m.image || m.thumbnail || null;
          const itemId = m.bggid || m.bgg_id;

          // --- FIX: Always show usersRated if present ---
          let ratingHtml = "";
          if (rating) {
            ratingHtml = ` • ⭐ ${rating.toFixed(1)}`;
            if (usersRated !== null) {
              ratingHtml += ` (${usersRated.toLocaleString()} ratings)`;
            }
          }

          return `
            <div class="card" data-index="${index}" data-content-type="boardgame" data-id="${itemId}">
              ${thumbnail 
                ? `<img src="${escapeHtml(thumbnail)}" alt="${escapeHtml(title)}" style="width:100%; aspect-ratio: 1; object-fit: cover;" onerror="this.closest('.card').style.display='none';" />` 
                : `<div class="noposter" style="aspect-ratio: 1; background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); display: flex; align-items: center; justify-content: center; color: white; font-size: 48px; border-radius: 8px;">\n     🎲\n   </div>`
              }
              <div class="movieTitle" style="margin-top: 8px;">${escapeHtml(title)}</div>
              <div class="meta" style="font-size: 12px; color: #666;">\n        Year: ${year !== undefined ? year : "0"}\n        ${ratingHtml}\n        ${players ? `<br>👥 ${players}` : ""}\n      </div>
            </div>
          `;
        } else {
          // ...existing code for movies/tv...
          const title = m.name || m.title;
          const releaseDate = m.first_air_date || m.release_date;
          const contentType = m.content_type || 'movie';
          return `
            <div class="card" data-index="${index}" data-content-type="${contentType}">
              ${m.poster_path
                ? `<img src="https://image.tmdb.org/t/p/w500${m.poster_path}" alt="${escapeHtml(title)}" />`
                : `<div class="noposter">No poster</div>`
              }
              <div class="movieTitle">${escapeHtml(title)}</div>
              <div class="meta">
                ${releaseDate ? `Released ${new Date(releaseDate).getFullYear()}` : ""}
                ${m.vote_average ? ` • ⭐ ${m.vote_average.toFixed(1)}` : ""}
              </div>
            </div>
          `;
        }
      }).join("")}
    </div>
  `;

  // --- FIX: Use event delegation for .card clicks to ensure modal opens for all cards, including boardgames ---
  const grid = output.querySelector('.grid');
  if (grid) {
    grid.addEventListener('click', (e) => {
      const card = e.target.closest('.card');
      if (!card) return;
      const index = parseInt(card.getAttribute('data-index'));
      const item = currentMoviesData[index];
      if (item) {
        if (searchMode.books) {
          openMovieModal(item.id || item._id, 'book');
        } else if (searchMode.boardgames) {
          const itemId = item.bggid || item.bgg_id;
          openMovieModal(itemId, 'boardgame');
        } else {
          const itemId = item.id || item._id;
          const contentType = item.content_type === 'tvshow' || item.content_type === 'tv' ? 'tvshow' : 'movie';
          openMovieModal(itemId, contentType);
        }
      }
    });
  }
}

function renderPagination(page, totalPages = 1, totalResults = null, hasMore = false, estimatedTotalResults = null) {
  const output = document.getElementById("output");
  if (!output) return;

  let paginationEl = document.getElementById("pagination");
  if ((Number(totalPages) || 1) <= 1 && !hasMore && (Number(page) || 1) <= 1) {
    if (paginationEl) paginationEl.remove();
    return;
  }

  if (!paginationEl) {
    paginationEl = document.createElement("div");
    paginationEl.id = "pagination";
    paginationEl.style.display = "flex";
    paginationEl.style.flexDirection = "column";
    paginationEl.style.alignItems = "center";
    paginationEl.style.justifyContent = "center";
    paginationEl.style.gap = "10px";
    paginationEl.style.marginTop = "18px";
    output.insertAdjacentElement("afterend", paginationEl);
  }

  const safeTotalPages = Math.max(1, Number(totalPages) || 1);
  const safePage = Math.min(Math.max(1, Number(page) || 1), safeTotalPages);
  const canPrev = safePage > 1;
  const canNext = safePage < safeTotalPages || !!hasMore;

  const pageItems = [];
  pageItems.push(1);

  const start = Math.max(2, safePage - 1);
  const end = Math.min(safeTotalPages, safePage + 1);

  if (start > 2) pageItems.push('ellipsis-left');
  for (let p = start; p <= end; p++) {
    pageItems.push(p);
  }
  if (end < safeTotalPages) pageItems.push('ellipsis-right');
  if (safeTotalPages > 1 && pageItems[pageItems.length - 1] !== safeTotalPages) {
    pageItems.push(safeTotalPages);
  }

  const pageButtonsHtml = pageItems.map((item) => {
    if (typeof item !== 'number') {
      return `<span style="padding: 0 4px; color:#94a3b8;">…</span>`;
    }

    const isCurrent = item === safePage;
    return `
      <button
        type="button"
        class="button ${isCurrent ? '' : 'secondary'} pagination-page-btn"
        data-page="${item}"
        ${isCurrent ? 'disabled' : ''}
        style="width:auto; margin:0; padding:8px 12px; min-width:38px; ${isCurrent ? 'cursor:default;' : ''}"
      >${item}</button>
    `;
  }).join('');

  paginationEl.innerHTML = `
    <div style="display:flex; align-items:center; justify-content:center; gap:10px;">
      <button id="pagination-prev" class="button secondary" style="width:auto; margin:0; padding:8px 14px;" ${canPrev ? "" : "disabled"}>← Prev</button>
      <div style="display:flex; align-items:center; gap:6px;">${pageButtonsHtml}</div>
      <button id="pagination-next" class="button secondary" style="width:auto; margin:0; padding:8px 14px;" ${canNext ? "" : "disabled"}>Next →</button>
    </div>
  `;

  if (totalResults != null) {
    const count = Number(totalResults) || 0;
    const estimatedCount = Number(estimatedTotalResults);
    const summary = document.createElement('div');
    summary.style.fontSize = '12px';
    summary.style.color = '#94a3b8';
    summary.style.textAlign = 'center';
    summary.style.marginTop = '6px';
    summary.textContent = `${count.toLocaleString()} filtered results • Page ${safePage} of ${safeTotalPages}`;
    if (Number.isFinite(estimatedCount) && estimatedCount > 0 && estimatedCount >= count) {
      const subSummary = document.createElement('div');
      subSummary.style.fontSize = '11px';
      subSummary.style.color = '#64748b';
      subSummary.style.textAlign = 'center';
      subSummary.textContent = `Approx collection total: ${estimatedCount.toLocaleString()}`;
      paginationEl.appendChild(summary);
      paginationEl.appendChild(subSummary);
    } else {
      paginationEl.appendChild(summary);
    }
  }

  const prevBtn = document.getElementById("pagination-prev");
  const nextBtn = document.getElementById("pagination-next");
  const pageBtns = paginationEl.querySelectorAll('.pagination-page-btn');
  if (prevBtn) prevBtn.addEventListener("click", () => loadPage(safePage - 1));
  if (nextBtn) nextBtn.addEventListener("click", () => loadPage(safePage + 1));
  pageBtns.forEach(btn => {
    btn.addEventListener('click', () => {
      const targetPage = Number(btn.getAttribute('data-page'));
      if (Number.isFinite(targetPage) && targetPage > 0 && targetPage !== safePage) {
        loadPage(targetPage);
      }
    });
  });
}

// ==================== MAIN PAGE CACHE (stale-while-revalidate) ====================
// Fresh cache: serve it as-is. Stale cache: serve it immediately, then refresh
// in the background. No cache + database asleep: show a friendly retry message.

const PAGE_CACHE_PREFIX = 'pageCache:v1:';
const PAGE_CACHE_FRESH_MS = 5 * 60 * 1000;
const PAGE_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
let loadPageSeq = 0;

function pageCacheKey(params) {
  return `${PAGE_CACHE_PREFIX}${params.content_types}:${params.page}:${params.page_size}`;
}

function readPageCache(key) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed?.data?.results) || parsed.data.results.length === 0) return null;
    if ((Date.now() - parsed.ts) > PAGE_CACHE_MAX_AGE_MS) {
      localStorage.removeItem(key);
      return null;
    }
    return parsed;
  } catch (_) {
    return null;
  }
}

function writePageCache(key, data) {
  // Never cache empty pages — they may just mean the database was asleep.
  if (!Array.isArray(data?.results) || data.results.length === 0) return;
  const payload = JSON.stringify({ ts: Date.now(), data });
  try {
    localStorage.setItem(key, payload);
  } catch (_) {
    // Quota exceeded: drop existing page cache entries and retry once.
    try {
      for (const k of Object.keys(localStorage)) {
        if (k.startsWith(PAGE_CACHE_PREFIX)) localStorage.removeItem(k);
      }
      localStorage.setItem(key, payload);
    } catch (_) { /* give up quietly */ }
  }
}

async function fetchDiscoverCached(params, onBackgroundRefresh) {
  // Only the first page (the "main page" view) is worth persisting.
  const cacheable = String(params.page) === '1';
  const key = pageCacheKey(params);

  if (cacheable) {
    const cached = readPageCache(key);
    if (cached) {
      if ((Date.now() - cached.ts) > PAGE_CACHE_FRESH_MS) {
        astraApi('discover', params)
          .then((fresh) => {
            if (Array.isArray(fresh?.results) && fresh.results.length > 0) {
              writePageCache(key, fresh);
              onBackgroundRefresh?.(fresh);
            }
          })
          .catch((err) => console.warn('[pageCache] background refresh failed:', err?.message || err));
      }
      return cached.data;
    }
  }

  const data = await astraApi('discover', params);
  if (cacheable) writePageCache(key, data);
  return data;
}

async function loadPage(page = 1) {
  console.log('[LoadPage] ===== LOADPAGE CALLED =====');
  console.log('[LoadPage] contentMode:', contentMode);
  console.log('[LoadPage] selectedFilters:', selectedFilters);
  console.log('[LoadPage] selectedProviders:', Array.from(selectedProviders));

  currentPage = page;
  const pageLoadToken = ++loadPageSeq;
  updateSearchSummary();
  const output = document.getElementById("output");
  const existingPagination = document.getElementById("pagination");
  if (existingPagination) existingPagination.remove();
  if (output) {
    output.innerHTML = `<div style="display:flex; justify-content:center; padding:50px;"><div class="spinner"></div></div>`;
  }

  try {
    let results = [];
    let data;
    const activeQuery = String(currentQuery || '').trim();

    const renderDiscoverData = (d) => {
      const rows = (d && d.results) ? d.results : [];
      renderGrid(rows);
      renderPagination(
        Number(d?.page || currentPage),
        Number(d?.total_pages || 1),
        Number(d?.total_results ?? rows.length),
        !!d?.has_more,
        Number(d?.estimated_total_results)
      );
    };
    // Re-render quietly when a stale cached page finishes refreshing,
    // but only if the user hasn't navigated away in the meantime.
    const onDiscoverRefresh = (fresh) => {
      if (pageLoadToken === loadPageSeq) renderDiscoverData(fresh);
    };

    // --- FIX: Only one of boardgames or (movies/tvshows) can be enabled ---
    if (searchMode.boardgames) {
      const normalizeToken = (value) => String(value ?? '')
        .replace(/[\u0000-\u001F\u007F]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

      const uniqueNormalizedNames = (filters) => {
        const seen = new Set();
        const out = [];
        for (const filter of filters) {
          const normalized = normalizeToken(filter?.name);
          if (!normalized) continue;
          const key = normalized.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          out.push(normalized);
        }
        return out;
      };

      const personFilters = selectedFilters.filter(f => f.type === 'person');
      const genreFilters = selectedFilters.filter(f => f.type === 'genre' || f.type === 'category');
      const keywordFilters = selectedFilters.filter(f => f.type === 'keyword' || f.type === 'tag' || f.type === 'mechanic');
      const legacyTextFilters = selectedFilters.filter(f => f.type === 'text');
      const nonPersonFilters = selectedFilters.filter(f => f.type !== 'person' && f.type !== 'movie_id' && f.type !== 'boardgame_id');

      if (personFilters.length > 0) {
        console.log('[LoadPage][Boardgames] Ignoring person filters for boardgame search:', personFilters.map(f => f.name));
      }

      // Check if there's a specific boardgame ID filter (from autocomplete)
      const boardgameIdFilter = selectedFilters.find(f => f.type === 'boardgame_id' || f.type === 'movie_id');
      
      const hasBoardgameFilterContext = genreFilters.length > 0 || keywordFilters.length > 0 || legacyTextFilters.length > 0 || nonPersonFilters.length > 0;

      if (activeQuery.length > 0) {
        const params = { content_types: "boardgames", query: activeQuery, page: String(currentPage), page_size: String(PAGE_SIZE) };
        const normalizedGenres = uniqueNormalizedNames(genreFilters);
        if (normalizedGenres.length > 0) {
          params.genre = normalizedGenres.join(',');
        }
        const keywordFallbackFilters = nonPersonFilters.filter(f => f.type !== 'genre' && f.type !== 'category');
        const allKeywordFilters = [...keywordFilters, ...legacyTextFilters, ...keywordFallbackFilters];
        const normalizedKeywords = uniqueNormalizedNames(allKeywordFilters);
        if (normalizedKeywords.length > 0) {
          params.keywords = normalizedKeywords.join(',');
        }

        const dataBG = await astraApi("search", params);
        results = (dataBG && dataBG.results) ? dataBG.results : [];
        renderGrid(results);
        renderPagination(
          Number(dataBG?.page || currentPage),
          Number(dataBG?.total_pages || 1),
          Number(dataBG?.total_results ?? results.length),
          !!dataBG?.has_more,
          Number(dataBG?.estimated_total_results)
        );
        window.scrollTo({ top: 0, behavior: "smooth" });
        return;
      }

      if (boardgameIdFilter && !hasBoardgameFilterContext) {
        // Use search with specific ID
        const params = { bgg_id: boardgameIdFilter.id, content_types: "boardgames", page: String(currentPage), page_size: String(PAGE_SIZE) };
        const dataBG = await astraApi("search", params);
        results = (dataBG && dataBG.results) ? dataBG.results : [];
        renderGrid(results);
        renderPagination(
          Number(dataBG?.page || currentPage),
          Number(dataBG?.total_pages || 1),
          Number(dataBG?.total_results ?? results.length),
          !!dataBG?.has_more,
          Number(dataBG?.estimated_total_results)
        );
      } else if (hasBoardgameFilterContext) {
        // Use filtered boardgame search (person pills intentionally ignored)
        const params = { content_types: "boardgames", page: String(currentPage), page_size: String(PAGE_SIZE) };
        const normalizedGenres = uniqueNormalizedNames(genreFilters);
        if (normalizedGenres.length > 0) {
          params.genre = normalizedGenres.join(',');
        }
        // Any non-person filter that is not a genre should be treated as keyword/tag for boardgames.
        const keywordFallbackFilters = nonPersonFilters.filter(f => f.type !== 'genre' && f.type !== 'category');
        const allKeywordFilters = [...keywordFilters, ...legacyTextFilters, ...keywordFallbackFilters];
        const normalizedKeywords = uniqueNormalizedNames(allKeywordFilters);
        if (normalizedKeywords.length > 0) {
          params.keywords = normalizedKeywords.join(',');
        }

        const dataBG = await astraApi("search", params);
        results = (dataBG && dataBG.results) ? dataBG.results : [];
        renderGrid(results);
        renderPagination(
          Number(dataBG?.page || currentPage),
          Number(dataBG?.total_pages || 1),
          Number(dataBG?.total_results ?? results.length),
          !!dataBG?.has_more,
          Number(dataBG?.estimated_total_results)
        );
      } else {
        // Use discover for browsing (served from local cache when available)
        const params = { sort: "usersrated", sort_order: "desc", content_types: "boardgames", page: String(currentPage), page_size: String(PAGE_SIZE) };
        const dataBG = await fetchDiscoverCached(params, onDiscoverRefresh);
        renderDiscoverData(dataBG);
      }
      window.scrollTo({ top: 0, behavior: "smooth" });
      return;
    }

    // Movies OR TV shows (single-section mode)
    const contentTypesValue = searchMode.books ? 'books' : (searchMode.tvshows ? 'tvshows' : 'movies');
    
    // Check if there's a specific movie/show ID filter (from autocomplete)
    const movieIdFilter = selectedFilters.find(f => f.type === 'movie_id');
    const personFilters = selectedFilters.filter(f => f.type === 'person');
    const genreFilters = selectedFilters.filter(f => f.type === 'genre');
    const keywordFilters = selectedFilters.filter(f => f.type === 'keyword');
    const hasProviderFilters = selectedProviders.size > 0;
    const hasFilters = personFilters.length > 0 || genreFilters.length > 0 || keywordFilters.length > 0 || hasProviderFilters;
    const paymentTypes = [];
    if (searchMode.stream) paymentTypes.push('stream');
    if (searchMode.rentBuy) {
      paymentTypes.push('rent');
      paymentTypes.push('buy');
    }
    if (paymentTypes.length === 0) paymentTypes.push('stream');
    let dataCombined;
    
    if (movieIdFilter) {
      dataCombined = await astraApi("search", {
        movie_id: movieIdFilter.id,
        content_types: contentTypesValue,
        page: String(currentPage),
        page_size: String(PAGE_SIZE)
      });
      results = dataCombined?.results || [];
    } else {
      if (activeQuery.length > 0 || hasFilters) {
        const params = {
          content_types: contentTypesValue,
          page: String(currentPage),
          page_size: String(PAGE_SIZE)
        };
        if (activeQuery.length > 0) {
          params.query = activeQuery;
          if (activeQuery === vibeQueryText) params.vibe = 'true';
        }
        if (personFilters.length > 0) {
          params.person = personFilters.map(f => f.id).join(',');
        }
        if (genreFilters.length > 0) {
          params.genre = genreFilters.map(f => f.id).join(',');
        }
        if (keywordFilters.length > 0) {
          params.keywords = keywordFilters.map(f => f.name).join(',');
        }
        if (hasProviderFilters) {
          // Providers are OR'ed in backend; this remains AND with person/genre/keyword filters.
          params.providers = Array.from(selectedProviders).join(',');
        }
        params.payment_types = paymentTypes.join(',');
        dataCombined = await astraApi("search", params);
        results = dataCombined?.results || [];
      } else {
        dataCombined = await fetchDiscoverCached({
          sort: "popularity",
          sort_order: "desc",
          content_types: contentTypesValue,
          page: String(currentPage),
          page_size: String(PAGE_SIZE)
        }, onDiscoverRefresh);
        results = dataCombined?.results || [];
      }
    }

    renderGrid(results);
    renderPagination(
      Number(dataCombined?.page || currentPage),
      Number(dataCombined?.total_pages || 1),
      Number(dataCombined?.total_results ?? results.length),
      !!dataCombined?.has_more,
      Number(dataCombined?.estimated_total_results)
    );
    window.scrollTo({ top: 0, behavior: "smooth" });
  } catch (error) {
    console.error("Error loading page:", error);
    const output = document.getElementById("output");
    const pagination = document.getElementById("pagination");
    if (pagination) pagination.remove();
    if (output) {
      if (error?.dbUnavailable) {
        output.innerHTML = `
          <div style="text-align:center; padding:60px 20px;">
            <div style="font-size:2.5rem;">💤</div>
            <h3 style="margin:12px 0 8px;">The database is waking up</h3>
            <p style="opacity:0.8;">Please try again in about 5 minutes.</p>
          </div>`;
      } else {
        output.textContent = "Error loading content. Please try again.";
      }
    }
  }
}

// Adds an "i" button after each person name we have a profile for.
async function decoratePersonInfo(root) {
  const targets = Array.from(root.querySelectorAll('.cast-link[data-name], .crew-pill[data-name], .author-pill[data-name]'));
  const names = [...new Set(targets.map(t => (t.dataset.name || '').trim().toLowerCase()).filter(Boolean))];
  if (!names.length) return;
  let people = {};
  try {
    for (let i = 0; i < names.length; i += 60) {
      const data = await astraApi('person_lookup', { names: names.slice(i, i + 60).join('|') });
      Object.assign(people, data?.people || {});
    }
  } catch (e) {
    return;
  }
  targets.forEach(el => {
    const match = people[(el.dataset.name || '').trim().toLowerCase()];
    if (!match || el.nextElementSibling?.classList.contains('personInfoBtn')) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'personInfoBtn';
    btn.textContent = 'i';
    btn.title = `About ${match.name}`;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openPersonModal(match.id);
    });
    el.insertAdjacentElement('afterend', btn);
  });
}

async function openPersonModal(personId) {
  openModal();
  modalTitle.textContent = 'Loading…';
  modalSubtitle.textContent = '';
  modalBody.innerHTML = '';
  try {
    const data = await astraApi('person_details', { id: personId });
    const p = data?.person;
    if (!p) throw new Error('Person not found');
    modalTitle.textContent = p.name;
    const fmt = (d) => d ? new Date(d + 'T00:00:00').toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' }) : '';
    const life = [p.birthday ? `Born ${fmt(p.birthday)}` : '', p.deathday ? `Died ${fmt(p.deathday)}` : ''].filter(Boolean).join(' • ');
    modalSubtitle.textContent = [p.known_for_department, p.place_of_birth].filter(Boolean).join(' • ');
    const photoUrl = p.profile_path ? `https://image.tmdb.org/t/p/w342${p.profile_path}` : (p.image_url || '');
    const photo = photoUrl
      ? `<img src="${escapeHtml(photoUrl)}" alt="${escapeHtml(p.name)}" style="width:100%; border-radius:12px;">`
      : '';
    const links = [
      p.imdb_id ? `<a href="https://www.imdb.com/name/${escapeHtml(p.imdb_id)}" target="_blank" rel="noopener noreferrer">IMDb</a>` : '',
      p.tmdb_id ? `<a href="https://www.themoviedb.org/person/${p.tmdb_id}" target="_blank" rel="noopener noreferrer">TMDB</a>` : '',
      p.hardcover_url ? `<a href="${escapeHtml(p.hardcover_url)}" target="_blank" rel="noopener noreferrer">Hardcover</a>` : '',
      p.homepage ? `<a href="${escapeHtml(p.homepage)}" target="_blank" rel="noopener noreferrer">Website</a>` : ''
    ].filter(Boolean).join(' • ');
    const castCredits = (p.cast_credits || []);
    const crewCredits = (p.crew_credits || []);
    const hasType = (t) => [...castCredits, ...crewCredits].some(c => c.type === t);
    const creditTable = (title, count, credits, roleHeader, roleOf) => credits.length ? `
      <div class="sectionTitle">${title}${count > credits.length ? ` <span class="subtle">(top ${credits.length} of ${count})</span>` : ''}</div>
      <table style="width:100%; border-collapse: collapse; margin-top:8px; font-size:13px;">
        <thead>
          <tr style="border-bottom: 1px solid var(--border-soft); text-align:left;">
            <th style="padding:6px 4px; font-weight:600; color:var(--text-main);">Title</th>
            <th style="padding:6px 4px; font-weight:600; color:var(--text-main); width:60px;">Year</th>
            <th style="padding:6px 4px; font-weight:600; color:var(--text-main);">${roleHeader}</th>
          </tr>
        </thead>
        <tbody>
          ${credits.map(c => `
            <tr style="border-bottom: 1px solid var(--border-soft);">
              <td style="padding:6px 4px;"><span class="personCredit" data-id="${c.id}" data-type="${c.type}" style="font-weight:500; color:#0a84ff; cursor:pointer;">${escapeHtml(c.title)}</span>${c.type === 'tv' ? ' <span class="subtle" style="font-size:11px;">TV</span>' : ''}</td>
              <td style="padding:6px 4px; color:var(--text-muted);">${escapeHtml(c.year || '')}</td>
              <td style="padding:6px 4px; color:var(--text-muted);">${escapeHtml(roleOf(c) || '')}</td>
            </tr>`).join('')}
        </tbody>
      </table>` : '';
    const books = p.books || [];
    const booksHtml = books.length ? `
      <div class="sectionTitle">Books${p.books_count > books.length ? ` <span class="subtle">(top ${books.length} of ${p.books_count})</span>` : ''}</div>
      <table style="width:100%; border-collapse: collapse; margin-top:8px; font-size:13px;">
        <thead>
          <tr style="border-bottom: 1px solid var(--border-soft); text-align:left;">
            <th style="padding:6px 4px; font-weight:600; color:var(--text-main);">Title</th>
            <th style="padding:6px 4px; font-weight:600; color:var(--text-main); width:60px;">Year</th>
            <th style="padding:6px 4px; font-weight:600; color:var(--text-main);">Rating</th>
          </tr>
        </thead>
        <tbody>
          ${books.map(b => `
            <tr style="border-bottom: 1px solid var(--border-soft);">
              <td style="padding:6px 4px;"><span class="personBook" data-id="${escapeHtml(String(b.id))}" style="font-weight:500; color:#0a84ff; cursor:pointer;">${escapeHtml(b.title || '')}</span></td>
              <td style="padding:6px 4px; color:var(--text-muted);">${escapeHtml(String(b.year || ''))}</td>
              <td style="padding:6px 4px; color:var(--text-muted);">${b.rating ? `⭐ ${Number(b.rating).toFixed(2)}` : ''}</td>
            </tr>`).join('')}
        </tbody>
      </table>` : '';
    modalBody.innerHTML = `
      <div class="poster">${photo}</div>
      <div>
        ${life ? `<div class="subtle" style="margin-bottom:8px;">${escapeHtml(life)}</div>` : ''}
        ${links ? `<div style="margin-bottom:8px; font-size:13px;">${links}</div>` : ''}
        ${p.biography ? `<div class="sectionTitle" style="margin-top:0;">Biography</div><p style="white-space:pre-line; line-height:1.5;">${escapeHtml(p.biography)}</p>` : ''}
        ${booksHtml}
        ${creditTable('Acting', p.cast_credit_count || castCredits.length, castCredits, 'Character', c => c.character)}
        ${creditTable('Behind the Camera', p.crew_credit_count || crewCredits.length, crewCredits, 'Job', c => c.job)}
        <div style="margin-top:16px; display:flex; gap:8px; flex-wrap:wrap;">
          ${hasType('movie') ? `<button type="button" class="personSectionBtn pill" data-section="movies" style="cursor:pointer;">Movies with ${escapeHtml(p.name)}</button>` : ''}
          ${hasType('tv') ? `<button type="button" class="personSectionBtn pill" data-section="tvshows" style="cursor:pointer;">TV shows with ${escapeHtml(p.name)}</button>` : ''}
          ${(p.roles || []).includes('author') ? `<button type="button" class="personSectionBtn pill" data-section="books" style="cursor:pointer;">Books by ${escapeHtml(p.name)}${p.books_count ? ` (${p.books_count})` : ''}</button>` : ''}
        </div>
      </div>
    `;
    modalBody.querySelectorAll('.personCredit').forEach(el => {
      el.addEventListener('click', () => openMovieModal(el.dataset.id, el.dataset.type === 'tv' ? 'tvshow' : 'movie'));
    });
    modalBody.querySelectorAll('.personBook').forEach(el => {
      el.addEventListener('click', () => openMovieModal(el.dataset.id, 'book'));
    });
    modalBody.querySelectorAll('.personSectionBtn').forEach(btn => {
      btn.addEventListener('click', () => {
        closeModal();
        switchToSection(btn.dataset.section);
        if (!selectedFilters.some(f => f.type === 'person' && f.name === p.name)) {
          selectedFilters.push({ type: 'person', id: p.name, name: p.name });
        }
        renderChips();
        loadPage(1);
      });
    });
  } catch (e) {
    modalTitle.textContent = 'Person not found';
    modalBody.innerHTML = '<div class="subtle">No profile available.</div>';
  }
}

async function openMovieModal(movieId, contentType = 'movie') {
  openModal();
  modalTitle.textContent = "Loading…";
  modalSubtitle.textContent = "";
  modalBody.innerHTML = "";

  try {
    console.log('[OpenModal] Fetching details for:', movieId, 'contentType:', contentType);
    let data;
    if (contentType === 'book') {
      data = await astraApi("details", { id: movieId, type: 'book' });
    } else if (contentType === 'boardgame') {
      data = await astraApi("details", { id: movieId, type: 'boardgame' });
    } else if (contentType === 'tvshow' || contentType === 'tv') {
      data = await astraApi("details", { id: movieId, type: 'tvshow' });
    } else {
      data = await astraApi("details", { id: movieId, type: 'movie' });
    }
    console.log('[OpenModal] Received data:', data);

    // Always use data.results[0] as the movie object
    let movie = null;
    if (data && Array.isArray(data.results) && data.results.length > 0) {
      movie = data.results[0];
    } else if (data && data.results && typeof data.results === 'object' && Object.keys(data.results).length > 0) {
      movie = data.results;
    } else if (data && !data.results && Object.keys(data).length > 0) {
      movie = data;
    }

    if (!movie || Object.keys(movie).length === 0) {
      modalTitle.textContent = "Content not found";
      modalBody.innerHTML = "<div style='padding:16px;'>Content not found.</div>";
      return;
    }

    if (contentType === 'book') {
      renderBookModal(movie, movieId);
      return;
    }

    const isBoardGame = contentType === 'boardgame' || movie.name0 !== undefined || movie.bggid !== undefined;

    if (isBoardGame) {
      console.log('[BoardGame Modal] Full movie object:', movie);
      console.log('[BoardGame Modal] Keys:', Object.keys(movie));
      console.log('[BoardGame Modal] Raw categories:', movie.categories, 'type:', typeof movie.categories);
      console.log('[BoardGame Modal] Raw mechanics:', movie.mechanics, 'type:', typeof movie.mechanics);
      console.log('[BoardGame Modal] Raw designers:', movie.designers, 'type:', typeof movie.designers);
      console.log('[BoardGame Modal] Raw publishers:', movie.publishers, 'type:', typeof movie.publishers);
      
      modalTitle.textContent = movie.name0 || movie.name || movie.title || "Unknown Game";
      
      const year = movie.year ? Math.floor(movie.year) : 0;
      const rating = movie.average || movie.bayesaverage;
      const usersRated = movie.usersrated ? Math.floor(movie.usersrated) : null;
      
      const subtitleParts = [
        year !== undefined ? year : null,
        rating ? `⭐ ${rating.toFixed(2)}` : null,
        usersRated ? `${usersRated.toLocaleString()} ratings` : null
      ].filter(x => x != null).join(" • ");
      
      modalSubtitle.textContent = subtitleParts;

      const minPlayers = movie.minplayers ? Math.floor(movie.minplayers) : null;
      const maxPlayers = movie.maxplayers ? Math.floor(movie.maxplayers) : null;
      const playingTime = movie.playingtime ? Math.floor(movie.playingtime) : null;
      const minPlayTime = movie.minplaytime ? Math.floor(movie.minplaytime) : null;
      const maxPlayTime = movie.maxplaytime ? Math.floor(movie.maxplaytime) : null;
      const minAge = movie.minage ? Math.floor(movie.minage) : null;
      const rank = movie.boardgamerank ? Math.floor(movie.boardgamerank) : null;
      const usersRatedCount = movie.usersrated ? Math.floor(movie.usersrated) : null;

      const gameDetailsHtml = `
        <div style="display: grid; grid-template-columns: repeat(2, 1fr); gap: 12px; margin-top: 16px; padding: 12px; background: #f8f9fa; border-radius: 8px;">
          ${(minPlayers || maxPlayers) ? `
            <div style="display: flex; align-items: center; gap: 6px;">
              <span style="font-size: 20px;">👥</span>
              <div>
                <div style="font-size: 10px; color: #666; text-transform: uppercase; letter-spacing: 0.5px;">Players</div>
                <div style="font-weight: 600; color: #222; font-size: 13px;">${minPlayers || '?'}-${maxPlayers || '?'}</div>
              </div>
            </div>
          ` : ''}
          ${(playingTime || minPlayTime || maxPlayTime) ? `
            <div style="display: flex; align-items: center; gap: 6px;">
              <span style="font-size: 20px;">⏱️</span>
              <div>
                <div style="font-size: 10px; color: #666; text-transform: uppercase; letter-spacing: 0.5px;">Play Time</div>
                <div style="font-weight: 600; color: #222; font-size: 13px;">
                  ${minPlayTime && maxPlayTime ? `${minPlayTime}-${maxPlayTime} min` : `${playingTime || '?'} min`}
                </div>
              </div>
            </div>
          ` : ''}
          ${minAge ? `
            <div style="display: flex; align-items: center; gap: 6px;">
              <span style="font-size: 20px;">🎂</span>
              <div>
                <div style="font-size: 10px; color: #666; text-transform: uppercase; letter-spacing: 0.5px;">Age</div>
                <div style="font-weight: 600; color: #222; font-size: 13px;">${minAge}+</div>
              </div>
            </div>
          ` : ''}
          ${rank ? `
            <div style="display: flex; align-items: center; gap: 6px;">
              <span style="font-size: 20px;">🏆</span>
              <div>
                <div style="font-size: 10px; color: #666; text-transform: uppercase; letter-spacing: 0.5px;">BGG Rank</div>
                <div style="font-weight: 600; color: #222; font-size: 13px;">#${rank.toLocaleString()}</div>
              </div>
            </div>
          ` : ''}
          ${movie.weight ? `
            <div style="display: flex; align-items: center; gap: 6px;">
              <span style="font-size: 20px;">🎓</span>
              <div>
                <div style="font-size: 10px; color: #666; text-transform: uppercase; letter-spacing: 0.5px;">Complexity</div>
                <div style="font-weight: 600; color: #222; font-size: 13px;">${movie.weight.toFixed(2)} / 5</div>
              </div>
            </div>
          ` : ''}
          ${rating ? `
            <div style="display: flex; align-items: center; gap: 6px;">
              <span style="font-size: 20px;">⭐</span>
              <div>
                <div style="font-size: 10px; color: #666; text-transform: uppercase; letter-spacing: 0.5px;">Rating</div>
                <div style="font-weight: 600; color: #222; font-size: 13px;">${rating.toFixed(2)} / 10</div>
              </div>
            </div>
          ` : ''}
        </div>
      `;

      // Handle both array format and comma-separated string format
      let publishers = [];
      console.log('[DEBUG] movie.publishers value:', movie.publishers, '| isArray:', Array.isArray(movie.publishers), '| typeof:', typeof movie.publishers);
      if (Array.isArray(movie.publishers)) {
        publishers = movie.publishers;
      } else if (typeof movie.publishers === 'string' && movie.publishers.trim()) {
        publishers = movie.publishers.split(',').map(s => s.trim()).filter(Boolean);
        console.log('[DEBUG] Split publishers into:', publishers);
      } else {
        for (let i = 0; i < 10; i++) {
          if (movie[`publisher${i}`]) publishers.push(movie[`publisher${i}`]);
        }
      }
      console.log('[BoardGame Modal] Publishers found:', publishers);
      
      const publishersHtml = publishers.length > 0 ? `
        <div class="sectionTitle" style="margin-top: 8px;">Publishers</div>
        <div class="pillRow" style="margin-top: 4px;">
          ${publishers.map(p => `<span class="pill publisher-pill" style="cursor: pointer; background: #e3f2fd; color: #1976d2; border: 1px solid #bbdefb;">${escapeHtml(p)}</span>`).join("")}
        </div>
      ` : '';

      let categories = [];
      if (Array.isArray(movie.categories)) {
        categories = movie.categories;
      } else if (typeof movie.categories === 'string' && movie.categories.trim()) {
        categories = movie.categories.split(',').map(s => s.trim()).filter(Boolean);
      } else if (Array.isArray(movie.boardgamecategory)) {
        categories = movie.boardgamecategory;
      } else {
        for (let i = 0; i < 10; i++) {
          if (movie[`category${i}`]) categories.push(movie[`category${i}`]);
        }
      }
      console.log('[BoardGame Modal] Categories found:', categories);
      
      const categoriesHtml = categories.length > 0 ? `
        <div class="sectionTitle" style="margin-top: 8px;">Categories</div>
        <div class="pillRow" style="margin-top: 4px;">
          ${categories.map(c => `<span class="pill category-pill" style="cursor: pointer; background: #f3e5f5; color: #7b1fa2; border: 1px solid #e1bee7;">${escapeHtml(c)}</span>`).join("")}
        </div>
      ` : '';

      let mechanics = [];
      if (Array.isArray(movie.mechanics)) {
        mechanics = movie.mechanics;
      } else if (typeof movie.mechanics === 'string' && movie.mechanics.trim()) {
        mechanics = movie.mechanics.split(',').map(s => s.trim()).filter(Boolean);
      } else if (Array.isArray(movie.boardgamemechanic)) {
        mechanics = movie.boardgamemechanic;
      } else {
        for (let i = 0; i < 10; i++) {
          if (movie[`mechanic${i}`]) mechanics.push(movie[`mechanic${i}`]);
        }
      }
      console.log('[BoardGame Modal] Mechanics found:', mechanics);
      
      const mechanicsHtml = mechanics.length > 0 ? `
        <div class="sectionTitle" style="margin-top: 8px;">Mechanics</div>
        <div class="pillRow" style="margin-top: 4px;">
          ${mechanics.map(m => `<span class="pill mechanic-pill" style="cursor: pointer; background: #e8f5e9; color: #388e3c; border: 1px solid #c8e6c9;">${escapeHtml(m)}</span>`).join("")}
        </div>
      ` : '';

      // Handle designers and artists arrays (or comma-separated strings)
      let designers = [];
      if (Array.isArray(movie.designers)) {
        designers = movie.designers;
      } else if (typeof movie.designers === 'string' && movie.designers.trim()) {
        designers = movie.designers.split(',').map(s => s.trim()).filter(Boolean);
      } else {
        for (let i = 0; i < 10; i++) {
          if (movie[`designer${i}`]) designers.push(movie[`designer${i}`]);
        }
      }
      const designersHtml = designers.length > 0 ? `
        <div class="sectionTitle" style="margin-top: 8px;">Designers</div>
        <div class="pillRow" style="margin-top: 4px;">
          ${designers.map(d => `<span class="pill designer-pill" style="cursor: pointer; background: #fff3e0; color: #e65100; border: 1px solid #ffe0b2;">${escapeHtml(d)}</span>`).join("")}
        </div>
      ` : '';

      let artists = [];
      if (Array.isArray(movie.artists)) {
        artists = movie.artists;
      } else if (typeof movie.artists === 'string' && movie.artists.trim()) {
        artists = movie.artists.split(',').map(s => s.trim()).filter(Boolean);
      } else {
        for (let i = 0; i < 10; i++) {
          if (movie[`artist${i}`]) artists.push(movie[`artist${i}`]);
        }
      }
      const artistsHtml = artists.length > 0 ? `
        <div class="sectionTitle" style="margin-top: 8px;">Artists</div>
        <div class="pillRow" style="margin-top: 4px;">
          ${artists.map(a => `<span class="pill artist-pill" style="cursor: pointer; background: #fce4ec; color: #c2185b; border: 1px solid #f8bbd9;">${escapeHtml(a)}</span>`).join("")}
        </div>
      ` : '';

      const owned = movie.owned ? Math.floor(movie.owned) : null;
      const trading = movie.trading ? Math.floor(movie.trading) : null;
      const wanting = movie.wanting ? Math.floor(movie.wanting) : null;
      const wishing = movie.wishing ? Math.floor(movie.wishing) : null;

      const communityStatsHtml = (owned || trading || wanting || wishing) ? `
        <div class="sectionTitle" style="margin-top: 8px;">Community</div>
        <div style="display: grid; grid-template-columns: repeat(2, 1fr); gap: 8px; margin-top: 8px; padding: 12px; background: #fafafa; border-radius: 8px;">
          ${owned ? `
            <div style="display: flex; align-items: center; gap: 6px;">
              <span style="font-size: 18px;">👥</span>
              <div>
                <div style="font-size: 10px; color: #666;">Owned</div>
                <div style="font-weight: 600; font-size: 13px;">${owned.toLocaleString()}</div>
              </div>
            </div>
          ` : ''}
          ${trading ? `
            <div style="display: flex; align-items: center; gap: 6px;">
              <span style="font-size: 18px;">🔄</span>
              <div>
                <div style="font-size: 10px, color: #666;">Trading</div>
                <div style="font-weight: 600; font-size: 13px;">${trading.toLocaleString()}</div>
              </div>
            </div>
          ` : ''}
          ${wanting ? `
                <div style="font-size: 10px, color: #666;">Trading</div>
                <div style="font-weight: 600; font-size: 13px;">${trading.toLocaleString()}</div>
              </div>
            </div>
          ` : ''}
          ${wanting ? `
            <div style="display: flex; align-items: center; gap: 6px;">
              <span style="font-size: 18px;">🎯</span>
              <div>
                <div style="font-size: 10px, color: #666;">Wanting</div>
                <div style="font-weight: 600; font-size: 13px;">${wanting.toLocaleString()}</div>
              </div>
            </div>
          ` : ''}
          ${wishing ? `
            <div style="display: flex; align-items: center; gap: 6px;">
              <span style="font-size: 18px;">⭐</span>
              <div>
                <div style="font-size: 10px, color: #666;">Wishlisted</div>
                <div style="font-weight: 600; font-size: 13px;">${wishing.toLocaleString()}</div>
              </div>
            </div>
          ` : ''}
        </div>
      ` : '';
      
      const bggId = movie.id || movie.bgg_id;
      const bggLinkHtml = bggId ? `
        <div style="margin-top: 24px;">
          <a href="https://boardgamegeek.com/boardgame/${bggId}" target="_blank" rel="noopener noreferrer" 
             style="display: inline-flex; align-items: center; gap: 8px; padding: 12px 20px; background: #ff5722; color: white; text-decoration: none; border-radius: 8px; font-weight: 600; transition: background 0.2s;"
             onmouseover="this.style.background='#e64a19'" onmouseout="this.style.background='#ff5722'">
            <span style="font-size: 20px;">🎲</span>
            View on BoardGameGeek
          </a>
        </div>
      ` : '';
      
      // Prefer image over thumbnail for modal display
      const modalImage = movie.image || movie.thumbnail || null;
      const description = movie.description || "No description available.";

      // Create a temporary div to safely parse HTML and convert to readable text
      const tempDiv = document.createElement('div');
      tempDiv.innerHTML = description;
      
      // Replace <br/> and <br> tags with actual line breaks
      tempDiv.innerHTML = tempDiv.innerHTML.replace(/<br\s*\/?>/gi, '\n');
      
      // Get the text content (this automatically strips tags and decodes HTML entities)
      const cleanDescription = tempDiv.textContent || tempDiv.innerText || "No description available.";

      console.log('[BoardGame Modal] HTML sections:');
      console.log('  designersHtml:', designersHtml ? 'YES' : 'EMPTY');
      console.log('  publishersHtml:', publishersHtml ? 'YES' : 'EMPTY');
      console.log('  categoriesHtml:', categoriesHtml ? 'YES' : 'EMPTY');
      console.log('  mechanicsHtml:', mechanicsHtml ? 'YES' : 'EMPTY');

      modalBody.innerHTML = `
        <div class="poster">
          ${modalImage
            ? `<img src="${escapeHtml(modalImage)}" alt="${escapeHtml(movie.name || movie.title || "")}" style="width:100%; aspect-ratio: 1; object-fit: cover; border-radius:8px; box-shadow: 0 4px 12px rgba(0,0,0,0.15);" />`
            : `<div class="noposter" style="aspect-ratio: 1; background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); display: flex; align-items: center; justify-content: center; color: white; font-size: 48px; border-radius: 8px;">
                 🎲
               </div>`
          }
          ${bggLinkHtml}
        </div>
        <div style="background: white; padding: 16px; border-radius: 8px;">
          <div id="user-rating-section"></div>

          ${gameDetailsHtml}

          <div class="sectionTitle" style="margin-top: 16px; margin-bottom: 8px;">Description</div>
          <div class="overview" style="line-height: 1.6; color: #333; background: #f9fafb; padding: 12px; border-radius: 8px; border-left: 4px solid #667eea; white-space: pre-line; font-size: 13px;">${escapeHtml(cleanDescription)}</div>
          ${categoriesHtml}
          ${mechanicsHtml}
          ${designersHtml}
          ${artistsHtml}
          ${publishersHtml}
          ${communityStatsHtml}
        </div>

        <div id="similar-boardgames-container" style="grid-column: 1 / -1; margin-top: 20px; border-top: 2px solid #eee; padding-top: 16px;">
          <h3 class="sectionTitle" style="margin-bottom: 12px; font-size: 16px;">Similar Board Games</h3>
          <div id="similar-boardgames-grid" style="display: flex; gap: 12px; overflow-x: auto; padding-bottom: 8px;">
            <div class="subtle">Loading...</div>
          </div>
        </div>
      `;
      
      // Debug: log the actual HTML to see if pills are there
      console.log('[BoardGame Modal] Pills in DOM:', {
        publishers: modalBody.querySelectorAll('.publisher-pill').length,
        categories: modalBody.querySelectorAll('.category-pill').length,
        mechanics: modalBody.querySelectorAll('.mechanic-pill').length,
        designers: modalBody.querySelectorAll('.designer-pill').length
      });

      modalBody.querySelectorAll(".publisher-pill").forEach(pill => {
        pill.addEventListener("click", () => {
          const publisher = (pill.textContent || '').trim();
          addKeywordFilter(publisher);
        });
      });

      modalBody.querySelectorAll(".category-pill").forEach(pill => {
        pill.addEventListener("click", () => {
          const category = (pill.textContent || '').trim();
          addGenreFilter(category);
        });
      });

      modalBody.querySelectorAll(".mechanic-pill").forEach(pill => {
        pill.addEventListener("click", () => {
          const mechanic = (pill.textContent || '').trim();
          addKeywordFilter(mechanic);
        });
      });

      modalBody.querySelectorAll(".designer-pill").forEach(pill => {
        pill.addEventListener("click", () => {
          const designer = (pill.textContent || '').trim();
          addKeywordFilter(designer);
        });
      });

      modalBody.querySelectorAll(".artist-pill").forEach(pill => {
        pill.addEventListener("click", () => {
          const artist = (pill.textContent || '').trim();
          addKeywordFilter(artist);
        });
      });

      // Store board game data globally for rating functions
      window.currentModalMovie = {
        movieId: movieId,
        isTVShow: false,
        isBoardGame: true,
        title: movie.name || movie.name0 || 'Unknown',
        poster: movie.thumbnail || movie.image || null
      };
      console.log('[OpenModal] SET window.currentModalMovie for boardgame:', window.currentModalMovie);

      loadSimilarBoardGames(movieId);
      loadUserSection(movieId, false, true); // movieId, isTVShow=false, isBoardGame=true

      return;
    }

    // For movies/TV: always use movie.name or movie.title directly
    const isTVShow = movie.content_type === 'tv' || movie.content_type === 'tvshow';

    modalTitle.textContent = movie.name || movie.title || (isTVShow ? "TV Show" : "Movie");

    const subtitleParts = [
      movie.first_air_date || movie.release_date ? new Date(movie.first_air_date || movie.release_date).getFullYear() : "",
      isTVShow && movie.number_of_seasons ? `${movie.number_of_seasons} Season${movie.number_of_seasons > 1 ? 's' : ''}` : "",
      !isTVShow && movie.runtime ? `${movie.runtime} min` : "",
      movie.vote_average ? `⭐ ${movie.vote_average.toFixed(1)} (${movie.vote_count || 0} votes)` : "",
      movie.popularity ? `📈 ${Math.round(movie.popularity)}` : ""
    ].filter(Boolean).join(" • ");

    modalSubtitle.textContent = subtitleParts;

    const posterHtml = movie.poster_path
      ? `<img src="https://image.tmdb.org/t/p/w500${movie.poster_path}" alt="${escapeHtml(movie.name || movie.title || "")}" />`
      : `<div class="noposter" style="height:320px;">No poster</div>`;

    const validId = movie.id || movieId;
    const tmdbUrl = `https://www.themoviedb.org/${isTVShow ? 'tv' : 'movie'}/${validId}`;

    const tmdbLinkHtml = `
      <div style="margin-top: 24px; text-align: left;">
        <a href="${tmdbUrl}" target="_blank" rel="noopener noreferrer" style="text-decoration: none; color: #666; font-size: 11px; display: inline-flex; flex-direction: column; align-items: flex-start; gap: 4px;">
          <span style="text-transform: uppercase; letter-spacing: 0.5px; font-weight: 600; color: #888;">View on</span>
          <img src="/themoviedb.jpg" alt="TMDB" style="width: 50px; height: auto; border-radius: 0; box-shadow: none; aspect-ratio: auto; object-fit: contain;">
        </a>
      </div>
    `;

    let spokenLanguagesStr = "";
    if (movie.spoken_languages && Array.isArray(movie.spoken_languages)) {
      spokenLanguagesStr = movie.spoken_languages
        .map(l => l.english_name || l.name)
        .filter(Boolean)
        .join(", ");
    }    

    let genresHtml = "";
    if (Array.isArray(movie.genres)) {
      genresHtml = movie.genres.map(g => 
        typeof g === 'object' ? `<span class="pill genre-pill">${escapeHtml(g.name)}</span>` : `<span class="pill genre-pill">${escapeHtml(g)}</span>`
      ).join("");
    }

    let providersHtml = "";
    if (movie.watch_providers && movie.watch_providers.US) {
      const us = movie.watch_providers.US;
      const providerMap = {};
      const addToMap = (list, type) => {
        if (list && list.length > 0) {
          list.forEach(p => {
            if (!providerMap[p]) providerMap[p] = new Set();
            providerMap[p].add(type);
          });
        }
      };
      addToMap(us.stream, 'Stream');
      addToMap(us.rent, 'Rent');
      addToMap(us.buy, 'Buy');

      if (Object.keys(providerMap).length > 0) {
        providersHtml = `
          <table style="width:100%; border-collapse: collapse; margin-top:8px; font-size:13px;">
            <thead>
              <tr style="border-bottom: 1px solid var(--border-soft); text-align:left;">
                <th style="padding:8px 4px; font-weight:600; color:var(--text-main);">Provider</th>
                <th style="padding:8px 4px; font-weight:600; color:var(--text-main);">Availability</th>
              </tr>
            </thead>
            <tbody>
              ${Object.entries(providerMap).map(([name, types]) => {
                const logo = getProviderLogo(name);
                const url = getProviderUrl(name, movie.title || movie.name);
                const typeList = Array.from(types).sort().join(', ');
                return `
                  <tr class="provider-row" data-provider="${escapeHtml(name)}" style="border-bottom: 1px solid var(--border-soft);">
                    <td style="padding:8px 4px;">
                      <a href="${url}" target="_blank" rel="noopener noreferrer" style="display:flex; align-items:center; gap:8px; text-decoration:none; color:var(--text-main);">
                        ${logo ? `<img src="${logo}" alt="${escapeHtml(name)}" style="width:24px; height:24px; object-fit:contain; border-radius:4px;">` : ''}
                        <span style="font-weight:500;">${escapeHtml(name)}</span>
                      </a>
                    </td>
                    <td style="padding:8px 4px; color:var(--text-muted);">${typeList}</td>
                  </tr>
                `;
              }).join("")}
            </tbody>
          </table>
        `;
      }
    }

    let castHtml = "";
    const castList = Array.isArray(movie.cast_details) ? movie.cast_details : (Array.isArray(movie.cast) ? movie.cast : (movie.credits?.cast || []));
    
    if (castList.length > 0) {
      castHtml = `
        <table style="width:100%; border-collapse: collapse; margin-top:8px; font-size:13px;">
          <thead>
            <tr style="border-bottom: 1px solid var(--border-soft); text-align:left;">
              <th style="padding:6px 4px; font-weight:600; color:var(--text-main);">Actor</th>
              <th style="padding:6px 4px; font-weight:600; color:var(--text-main); text-align:right;">Character</th>
            </tr>
          </thead>
          <tbody>
            ${castList.slice(0, 10).map(c => {
              const name = typeof c === 'object' ? c.name : c;
              const character = (typeof c === 'object' && c.character) ? c.character : "";
              return `
                <tr style="border-bottom: 1px solid var(--border-soft);">
                  <td style="padding:6px 4px;">
                    <span class="cast-link" data-name="${escapeHtml(name)}" style="font-weight:500; color:#0a84ff; cursor:pointer;">${escapeHtml(name)}</span>
                  </td>
                  <td style="padding:6px 4px; color:var(--text-muted); text-align:right;">${escapeHtml(character)}</td>
                </tr>
              `;
            }).join("")}
          </tbody>
        </table>
      `;
    }

    let keywordsHtml = "";
    if (Array.isArray(movie.keywords)) {
      keywordsHtml = movie.keywords.slice(0, 12).map(k => 
        typeof k === 'object' ? `<span class="pill keyword-pill">${escapeHtml(k.name)}</span>` : `<span class="pill keyword-pill">${escapeHtml(k)}</span>`
      ).join("");
    }

    const asNameList = (value) => {
      if (!value) return [];
      if (Array.isArray(value)) {
        return value
          .map(v => typeof v === 'object' ? (v.name || v.original_name || '') : String(v))
          .map(v => String(v).trim())
          .filter(Boolean);
      }
      if (typeof value === 'string') {
        return value.split(',').map(v => v.trim()).filter(Boolean);
      }
      return [];
    };

    const crewDetails = Array.isArray(movie.crew_details)
      ? movie.crew_details
      : (Array.isArray(movie.credits?.crew) ? movie.credits.crew : []);

    const directors = asNameList(
      movie.directors ||
      movie.director ||
      crewDetails.filter(c => c?.job === 'Director').map(c => c?.name)
    );

    const writers = asNameList(
      movie.writers ||
      movie.writer ||
      movie.screenplay ||
      crewDetails.filter(c => c?.department === 'Writing' || c?.job === 'Writer' || c?.job === 'Screenplay' || c?.job === 'Story').map(c => c?.name)
    );

    const producers = asNameList(
      movie.producers ||
      movie.producer ||
      crewDetails.filter(c => c?.department === 'Production' || c?.job === 'Producer' || c?.job === 'Executive Producer').map(c => c?.name)
    );

    const uniqueNames = (arr) => {
      const seen = new Set();
      return arr.filter(name => {
        const key = String(name).toLowerCase();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    };

    const renderCrewPills = (names) => {
      const pills = uniqueNames(names).slice(0, 8).map(name => `<span class="pill crew-pill" data-name="${escapeHtml(name)}">${escapeHtml(name)}</span>`).join('');
      return pills || `<span class="subtle" style="font-size:12px;">Not available</span>`;
    };

    const directorsHtml = renderCrewPills(directors);
    const writersHtml = renderCrewPills(writers);
    const producersHtml = renderCrewPills(producers);

    modalBody.innerHTML = `
      <div class="poster">
        ${posterHtml}
        ${tmdbLinkHtml}
      </div>
      <div>
        ${movie.vote_average ? `
        <div class="sectionTitle" style="margin-top: 0;">Rating</div>
        <div style="margin-top:8px; display:flex; align-items:center; gap:8px;">
            <span style="font-size:16px; font-weight:600;">⭐ ${movie.vote_average.toFixed(1)}</span>
          <span style="color:var(--text-muted); font-size:13px;">(${movie.vote_count || 0} votes)</span>
        </div>
        <div id="user-rating-section" style="margin-top: 12px;"></div>
        ` : ''}

        <div class="overview" style="margin-top: ${movie.vote_average ? '16px' : '0'};">${escapeHtml(movie.overview || "No overview available.")}</div>

        ${movie.original_language || movie.production_countries ? `
        <div style="margin-top:8px; font-size:13px;">
            ${movie.original_language ? `
              <div ${spokenLanguagesStr ? `title="Available/Spoken Languages: ${escapeHtml(spokenLanguagesStr)}"` : ''} 
                    style="${spokenLanguagesStr ? 'cursor: help; text-decoration-line: underline; text-decoration-style: dotted; text-decoration-color: var(--text-muted);' : ''}">
                <strong>Original Language:</strong> ${escapeHtml(getLanguageName(movie.original_language))}
              </div>` : ''}
            ${movie.production_countries && movie.production_countries.length > 0 ? `<div style="margin-top:4px;"><strong>Country:</strong> ${escapeHtml(movie.production_countries.join(', '))}</div>` : ''}
        </div>
        ` : ''}

        ${genresHtml ? `
        <div class="sectionTitle">Genres</div>
        <div style="margin-top:8px;">${genresHtml}</div>
        ` : ''}

        ${castHtml ? `
        <div class="sectionTitle">Top Cast</div>
        <div style="margin-top:8px;">${castHtml}</div>
        ` : ''}

        <div class="sectionTitle">Directors</div>
        <div class="pillRow">${directorsHtml}</div>

        <div class="sectionTitle">Writers</div>
        <div class="pillRow">${writersHtml}</div>

        <div class="sectionTitle">Producers</div>
        <div class="pillRow">${producersHtml}</div>

        ${keywordsHtml ? `
        <div class="sectionTitle">Keywords</div>
        <div class="pillRow">${keywordsHtml}</div>
        ` : ''}

        ${providersHtml ? `
        <div class="sectionTitle">Select which providers to include</div>
        <div>${providersHtml}</div>
        ` : ''}
      </div>

      <div id="similar-movies-container" style="grid-column: 1 / -1; margin-top: 24px; border-top: 1px solid #eee; padding-top: 16px;">
        <h3 class="sectionTitle" style="margin-bottom: 12px;">Similar ${isTVShow ? 'TV Shows' : 'Movies'}</h3>
        <div id="similar-movies-grid" style="display: flex; gap: 12px; overflow-x: auto; padding-bottom: 8px;">
          <div class="subtle">Loading...</div>
        </div>
      </div>
    `;

    loadSimilarMovies(movieId, isTVShow);

    modalBody.querySelectorAll(".cast-link").forEach(link => {
      link.addEventListener("click", () => {
        const actorName = link.getAttribute("data-name");
        addFilter("person", actorName, actorName);
        renderChips();
        loadPage(1);
        closeModal();
      });
    });

    modalBody.querySelectorAll(".genre-pill").forEach(pill => {
      pill.style.cursor = 'pointer';
      pill.addEventListener("click", () => {
        const genreName = pill.textContent;
        addFilter("genre", genreName, genreName);
        renderChips();
        loadPage(1);
        closeModal();
      });
    });

    modalBody.querySelectorAll(".keyword-pill").forEach(pill => {
      pill.style.cursor = 'pointer';
      pill.addEventListener("click", () => {
        const keyword = pill.textContent;
        addFilter("keyword", keyword, keyword);
        renderChips();
        loadPage(1);
        closeModal();
      });
    });

    modalBody.querySelectorAll('.crew-pill').forEach(pill => {
      pill.style.cursor = 'pointer';
      pill.addEventListener('click', () => {
        const personName = (pill.dataset.name || pill.textContent || '').trim();
        if (!personName) return;
        addFilter('person', personName, personName);
        renderChips();
        loadPage(1);
        closeModal();
      });
    });

    decoratePersonInfo(modalBody);
    
    modalBody.querySelectorAll(".provider-row").forEach(row => {
      row.style.cursor = 'pointer';
      row.addEventListener("click", (e) => {
        if (e.target.closest('a')) return;
        const providerName = row.dataset.provider;
        if (!selectedProviders.has(providerName)) {
          selectedProviders.add(providerName);
          const sidebarItem = document.querySelector(`.providerItem[data-provider="${CSS.escape(providerName)}"]`);
          if (sidebarItem) {
            sidebarItem.classList.add("selected");
            const checkbox = sidebarItem.querySelector("input[type='checkbox']");
            if (checkbox) {
              checkbox.checked = true;
            }
          }
          renderChips();
          loadPage(1);
          closeModal();
        } else {
          // Already selected, just close the modal
          closeModal();
        }
      });
    });

    // Preload similar movies/shows
    loadSimilarMovies(movieId, isTVShow);

    // Store movie data globally for rating functions
    let posterUrl = null;
    if (movie.poster_path) {
      posterUrl = `https://image.tmdb.org/t/p/w185${movie.poster_path}`;
    } else if (movie.image) {
      posterUrl = movie.image;
    }
    
    window.currentModalMovie = {
      movieId: movieId,
      isTVShow: isTVShow,
      isBoardGame: isBoardGame,
      title: isBoardGame ? (movie.name || movie.name0 || 'Unknown') : (movie.title || movie.name || 'Unknown'),
      poster: isBoardGame ? (movie.thumbnail || movie.image || null) : posterUrl
    };
    console.log('[OpenModal] SET window.currentModalMovie:', window.currentModalMovie);

    // Load user section if logged in
    loadUserSection(movieId, isTVShow, false);
  } catch (error) {
    console.error("Error opening modal:", error);
    modalTitle.textContent = "Error loading content";
    modalBody.innerHTML = "<div style='padding:16px;'>Error loading content. Please try again later.</div>";
  }
}

// Load user section with watchlist, rating, etc.
const userContentType = (isTVShow, isBoardGame, isBook) => isBook ? 'book' : (isBoardGame ? 'boardgame' : (isTVShow ? 'tvshow' : 'movie'));
const userListName = (isBoardGame, isBook) => isBook ? 'want_to_read' : (isBoardGame ? 'wishlist' : 'watchlist');

async function loadUserSection(movieId, isTVShow = false, isBoardGame = false, movie = null, isBook = false) {
  const userRatingSection = document.getElementById("user-rating-section");
  if (!userRatingSection) return;

  const userId = localStorage.getItem("user_id");
  if (!userId) {
    userRatingSection.style.display = "none";
    return;
  }

  try {
    const contentType = userContentType(isTVShow, isBoardGame, isBook);
    const userData = await getUserData(contentType);

    // Check if user has rated this item in our database
    const userRating = userData?.ratings?.[contentType]?.[movieId]?.rating || null;

    // Check if item is in user's watchlist in our database
    const listName = userListName(isBoardGame, isBook);
    const isInWatchlist = userData?.lists?.[contentType]?.[listName]?.includes(String(movieId)) || false;

    const contentLabel = isBook ? "book" : (isBoardGame ? "game" : (isTVShow ? "show" : "movie"));
    const listLabel = isBook ? "Want to Read" : (isBoardGame ? "Wishlist" : "Watchlist");

    userRatingSection.innerHTML = `
      <div style="padding: 12px; background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); border-radius: 8px; color: white;">
        <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 12px;">
          <div style="font-weight: 600; font-size: 14px;">
            ${userRating ? `Your Rating: ⭐ ${userRating.toFixed(1)}` : `Rate this ${contentLabel}`}
          </div>
          <button id="toggle-watchlist-btn" style="background: rgba(255,255,255,0.25); border: 1px solid rgba(255,255,255,0.4); color: white; padding: 4px 12px; border-radius: 16px; cursor: pointer; font-size: 12px; font-weight: 500;">
            ${isInWatchlist ? `✓ ${listLabel}` : `+ ${listLabel}`}
          </button>
        </div>

        <div style="display: flex; gap: 4px; flex-wrap: wrap;">
          ${[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(rating => `
            <button class="rating-btn" data-rating="${rating}" style="background: ${userRating === rating ? 'rgba(255,215,0,0.5)' : 'rgba(255,255,255,0.2)'}; border: 1px solid ${userRating === rating ? 'rgba(255,215,0,0.8)' : 'rgba(255,255,255,0.3)'}; color: white; padding: 6px 10px; border-radius: 6px; cursor: pointer; font-size: 12px; font-weight: 500; transition: all 0.2s; min-width: 36px;">
              ${rating}
            </button>
          `).join('')}
        </div>

        ${userRating ? `
          <button id="delete-rating-btn" style="margin-top: 8px; background: rgba(220,38,38,0.3); border: 1px solid rgba(220,38,38,0.5); color: white; padding: 4px 12px; border-radius: 6px; cursor: pointer; font-size: 11px; font-weight: 500; width: 100%;">
            Remove Rating
          </button>
        ` : ''}
      </div>
    `;

    // Add event listeners
    const toggleWatchlistBtn = document.getElementById('toggle-watchlist-btn');
    if (toggleWatchlistBtn) {
      toggleWatchlistBtn.addEventListener('click', async () => {
        await toggleWatchlist(movieId, isTVShow, !isInWatchlist, isBoardGame, isBook);
      });
    }

    const ratingBtns = userRatingSection.querySelectorAll('.rating-btn');
    ratingBtns.forEach(btn => {
      btn.addEventListener('click', async () => {
        const rating = parseFloat(btn.dataset.rating);
        await rateMedia(movieId, isTVShow, rating, isBoardGame, isBook);
      });
    });

    const deleteRatingBtn = document.getElementById('delete-rating-btn');
    if (deleteRatingBtn) {
      deleteRatingBtn.addEventListener('click', async () => {
        await deleteRating(movieId, isTVShow, isBoardGame, isBook);
      });
    }

  } catch (error) {
    console.error("[loadUserSection] Error:", error);
    userRatingSection.innerHTML = `<div style="padding: 8px; background: #fee; border-radius: 6px; color: #c00; font-size: 12px;">Error loading user data</div>`;
  }
}

// Toggle watchlist
async function toggleWatchlist(movieId, isTVShow, addToWatchlist, isBoardGame = false, isBook = false) {
  const userId = localStorage.getItem("user_id");
  if (!userId) return;

  try {
    const contentType = userContentType(isTVShow, isBoardGame, isBook);
    const listName = userListName(isBoardGame, isBook);
    const action = addToWatchlist ? 'add_to_list' : 'remove_from_list';
    
    // Get title and thumbnail from current modal movie
    let title = 'Unknown';
    let thumbnail = null;
    
    if (window.currentModalMovie && window.currentModalMovie.movieId === movieId) {
      title = window.currentModalMovie.title || 'Unknown';
      thumbnail = window.currentModalMovie.poster || null;
      console.log('[toggleWatchlist] Using modal movie data:', { title, thumbnail });
    } else {
      console.warn('[toggleWatchlist] No currentModalMovie data found for movieId:', movieId);
    }

    console.log('[toggleWatchlist] Adding to list - title:', title, 'thumbnail:', thumbnail);

    const response = await fetch(`${USER_DATA_API}?action=${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_id: userId,
        item_id: String(movieId),
        list_name: listName,
        content_type: contentType,
        title: title,
        thumbnail: thumbnail
      })
    });

    const result = await response.json();
    console.log('[toggleWatchlist] Response:', result);
    
    if (result.success) {
      // Reload user section
      loadUserSection(movieId, isTVShow, isBoardGame, null, isBook);
      showToast(addToWatchlist ? `Added to ${listName}` : `Removed from ${listName}`);
    }
  } catch (error) {
    console.error("Error toggling watchlist:", error);
    showToast('Error updating list');
  }
}

// Rate media
async function rateMedia(movieId, isTVShow, rating, isBoardGame = false, isBook = false) {
  const userId = localStorage.getItem("user_id");
  if (!userId) return;

  try {
    const contentType = userContentType(isTVShow, isBoardGame, isBook);
    
    // Get title and poster from the current modal movie or API
    let title = 'Unknown';
    let poster = null;
    
    console.log('[rateMedia] movieId:', movieId, 'currentModalMovie.movieId:', window.currentModalMovie?.movieId);
    console.log('[rateMedia] currentModalMovie:', window.currentModalMovie);
    
    if (window.currentModalMovie && String(window.currentModalMovie.movieId) === String(movieId)) {
      title = window.currentModalMovie.title;
      poster = window.currentModalMovie.poster;
      console.log('[rateMedia] Using currentModalMovie - title:', title, 'poster:', poster);
    } else {
      console.log('[rateMedia] currentModalMovie mismatch or not set!');
    }

    console.log('[rateMedia] Sending: title=', title, 'poster=', poster);

    const response = await fetch(`${USER_DATA_API}?action=rate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_id: userId,
        item_id: String(movieId),
        rating: rating,
        content_type: contentType,
        title: title,
        poster: poster
      })
    });

    const result = await response.json();
    if (result.success) {
      loadUserSection(movieId, isTVShow, isBoardGame, null, isBook);
      showToast(`Rated ${rating}/10`);
    }
  } catch (error) {
    console.error("Error rating media:", error);
    showToast('Error rating');
  }
}

// Delete rating
async function deleteRating(movieId, isTVShow, isBoardGame = false, isBook = false) {
  const userId = localStorage.getItem("user_id");
  if (!userId) return;

  try {
    const contentType = userContentType(isTVShow, isBoardGame, isBook);

    const response = await fetch(`${USER_DATA_API}?action=delete_rating`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_id: userId,
        item_id: String(movieId),
        content_type: contentType
      })
    });

    const result = await response.json();
    if (result.success) {
      loadUserSection(movieId, isTVShow, isBoardGame, null, isBook);
      showToast('Rating removed');
    }
  } catch (error) {
    console.error("Error deleting rating:", error);
    showToast('Error removing rating');
  }
}

// Load similar movies (fix for missing function)
async function loadSimilarMovies(movieId, isTVShow = false) {
  const container = document.getElementById("similar-movies-grid");
  if (!container) return;
  try {
    const data = await astraApi("similar", { id: movieId, limit: 10 });
    if (!data || !data.results || data.results.length === 0) {
      container.innerHTML = `<div class='subtle'>No similar titles found.</div>`;
      return;
    }
    container.innerHTML = data.results.map(m => {
      const title = m.name || m.title;
      return `
      <div class="card similar-card" data-movie-id="${m.id}" style="min-width: 100px; width: 100px; cursor: pointer; border:none; box-shadow:none; background:transparent;">
        <img src="${m.poster_path ? 'https://image.tmdb.org/t/p/w154' + m.poster_path : ''}"
             alt="${escapeHtml(title)}"
             style="width:100%; border-radius:8px; aspect-ratio: 2/3; object-fit: cover; background: #eee;">
        <div style="font-size:11px; margin-top:4px; line-height:1.2; max-height:2.4em; overflow:hidden; text-align:center;">${escapeHtml(title)}</div>
      </div>
    `}).join("");
    container.querySelectorAll(".similar-card").forEach(card => {
      card.addEventListener("click", () => {
        const newId = card.getAttribute("data-movie-id");
        openMovieModal(newId);
      });
    });
  } catch (e) {
    console.error(e);
    container.innerHTML = `<div class='subtle'>Error loading similar titles.</div>`;
  }
}

function addAuthorFilter(author) {
  const name = String(author || '').replace(/\s+/g, ' ').trim();
  if (!name) return;
  closeModal();
  selectedFilters = selectedFilters.filter(f => f.type !== 'movie_id');
  if (!selectedFilters.some(f => f.type === 'person' && f.name === name)) {
    selectedFilters.push({ type: 'person', id: name, name });
  }
  renderChips();
  loadPage(1);
}

function renderBookModal(book, bookId) {
  modalTitle.textContent = book.title || 'Unknown Book';
  const subtitleParts = [
    book.release_year || '',
    book.rating ? `⭐ ${Number(book.rating).toFixed(2)} (${Number(book.ratings_count || 0).toLocaleString()} ratings)` : '',
    book.pages ? `${book.pages} pages` : ''
  ].filter(Boolean).join(' • ');
  modalSubtitle.textContent = subtitleParts;

  const pills = (items, cls, label = '') => (Array.isArray(items) ? items : [])
    .map(v => `<span class="pill ${cls}" data-name="${escapeHtml(v)}" title="${label}" style="cursor:pointer;">${escapeHtml(v)}</span>`).join(' ');
  const authors = pills(book.authors, 'author-pill', 'Author');
  const genres = pills((book.genres || []).slice(0, 8), 'category-pill', 'Genre');
  const tags = pills((book.tags || []).slice(0, 12), 'tag-pill', 'Keyword');
  const series = book.series
    ? `<span class="pill series-pill" title="Series" style="cursor:pointer;">${escapeHtml(book.series)}</span>${book.series_position ? ` #${escapeHtml(String(book.series_position))}` : ''}`
    : '';
  const moods = pills((book.moods || []).slice(0, 8), 'mood-pill', 'Mood');
  const warnings = (Array.isArray(book.content_warnings) ? book.content_warnings : [])
    .slice(0, 10).map(v => `<span class="pill" title="Content warning">${escapeHtml(v)}</span>`).join(' ');

  modalBody.innerHTML = `
    <div style="grid-column:1 / -1; min-width:0;">
    <div style="display:flex; gap:24px; flex-wrap:wrap;">
      ${book.cover_url ? `<img src="${escapeHtml(book.cover_url)}" alt="${escapeHtml(book.title || '')}" style="width:180px; border-radius:8px; align-self:flex-start;" />` : ''}
      <div style="flex:1; min-width:240px;">
        ${book.subtitle ? `<div class="subtle" style="margin-bottom:8px;">${escapeHtml(book.subtitle)}</div>` : ''}
        ${authors ? `<div style="margin-bottom:8px;"><strong>By</strong> ${authors}</div>` : ''}
        ${series ? `<div style="margin-bottom:8px;"><strong>Series:</strong> ${series}</div>` : ''}
        ${book.description ? `<p style="line-height:1.5;">${escapeHtml(book.description)}</p>` : ''}
        ${genres ? `<div style="margin:8px 0;"><strong>Genres</strong><br>${genres}</div>` : ''}
        ${moods ? `<div style="margin:8px 0;"><strong>Moods</strong><br>${moods}</div>` : ''}
        ${tags ? `<div style="margin:8px 0;"><strong>Tags</strong><br>${tags}</div>` : ''}
        ${warnings ? `<div style="margin:8px 0;"><strong>Content warnings</strong><br>${warnings}</div>` : ''}
        ${book.publisher || book.language ? `<div class="subtle">${[book.publisher, book.language].filter(Boolean).map(escapeHtml).join(' • ')}</div>` : ''}
        ${book.hardcover_url ? `<div style="margin-top:8px;"><a href="${escapeHtml(book.hardcover_url)}" target="_blank" rel="noopener noreferrer">View on Hardcover</a></div>` : ''}
      </div>
    </div>
    <div id="user-rating-section" style="margin-top: 16px;"></div>
    <div style="margin-top:20px; border-top:2px solid #eee; padding-top:16px;">
      <h3 style="margin:0 0 10px;">Similar Books</h3>
      <div id="similar-books-grid" style="display:flex; gap:12px; overflow-x:auto; padding-bottom:8px;"></div>
    </div>
    </div>
  `;

  window.currentModalMovie = {
    movieId: bookId,
    isTVShow: false,
    isBoardGame: false,
    isBook: true,
    title: book.title || 'Unknown',
    poster: book.cover_url || null
  };
  loadUserSection(bookId, false, false, null, true);

  modalBody.querySelectorAll('.author-pill').forEach(el => el.addEventListener('click', () => addAuthorFilter(el.textContent)));
  decoratePersonInfo(modalBody);
  modalBody.querySelectorAll('.category-pill').forEach(el => el.addEventListener('click', () => addGenreFilter(el.textContent)));
  modalBody.querySelectorAll('.tag-pill, .mood-pill, .series-pill').forEach(el => el.addEventListener('click', () => addKeywordFilter(el.textContent)));

  loadSimilarBooks(bookId);
}

async function loadSimilarBooks(bookId) {
  const container = document.getElementById('similar-books-grid');
  if (!container) return;
  try {
    const data = await astraApi('similar_books', { id: bookId, limit: 10 });
    const results = data?.results || [];
    if (results.length === 0) {
      container.innerHTML = "<div class='subtle'>No similar books found.</div>";
      return;
    }
    container.innerHTML = results.map(m => `
      <div class="card similar-card" data-book-id="${escapeHtml(String(m.id || m._id))}" style="min-width:100px; width:100px; cursor:pointer; border:none; box-shadow:none; background:transparent;">
        ${m.cover_url
          ? `<img src="${escapeHtml(m.cover_url)}" alt="${escapeHtml(m.title || '')}" style="width:100%; border-radius:8px; aspect-ratio:2/3; object-fit:cover; background:#eee;" />`
          : `<div class="noposter" style="aspect-ratio:2/3;">No cover</div>`}
        <div style="font-size:11px; margin-top:4px; line-height:1.2; max-height:2.4em; overflow:hidden; text-align:center;">${escapeHtml(m.title || '')}</div>
      </div>
    `).join('');
    container.querySelectorAll('.similar-card').forEach(card => {
      card.addEventListener('click', () => openMovieModal(card.getAttribute('data-book-id'), 'book'));
    });
  } catch (e) {
    console.error(e);
    container.innerHTML = "<div class='subtle'>Error loading similar books.</div>";
  }
}

// Load similar board games
async function loadSimilarBoardGames(gameId) {
  const container = document.getElementById("similar-boardgames-grid");
  if (!container) return;
  try {
    const data = await astraApi("similar_boardgames", { id: gameId, limit: 10 });
    if (!data || !data.results || data.results.length === 0) {
      container.innerHTML = `<div class='subtle'>No similar games found.</div>`;
      return;
    }
    container.innerHTML = data.results.map(m => {
      const title = m.name0 || m.name || m.title;
      const thumbnail = m.image || m.thumbnail || null;
      const gameIdAttr = m.bggid || m.id;
      return `
      <div class="card similar-card" data-game-id="${gameIdAttr}" style="min-width: 100px; width: 100px; cursor: pointer; border:none; box-shadow:none; background:transparent;">
        ${thumbnail 
          ? `<img src="${escapeHtml(thumbnail)}" alt="${escapeHtml(title)}" style="width:100%; border-radius:8px; aspect-ratio: 1; object-fit: cover; background: #eee;">` 
          : `<div style="width:100%; border-radius:8px; aspect-ratio: 1; background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); display: flex; align-items: center; justify-content: center; color: white; font-size: 24px;">🎲</div>`
        }
        <div style="font-size:11px; margin-top:4px; line-height:1.2; max-height:2.4em; overflow:hidden; text-align:center;">${escapeHtml(title)}</div>
      </div>
    `}).join("");
    container.querySelectorAll(".similar-card").forEach(card => {
      card.addEventListener("click", () => {
        const newId = card.getAttribute("data-game-id");
        openMovieModal(newId, 'boardgame', 'bgg_board_games');
      });
    });
  } catch (e) {
    console.error(e);
    container.innerHTML = `<div class='subtle'>Error loading similar games.</div>`;
  }
}

// Load BGG user section for board games
async function loadBGGUserSection(gameId) {
  const userSection = document.getElementById("bgg-user-section");
  const userActions = document.getElementById("bgg-user-actions");
  if (!userSection || !userActions) return;

  const bggUsername = localStorage.getItem("bgg_username");
  if (!bggUsername) {
    userSection.style.display = "none";
    return;
  }

  try {
    // Get user's rating for this game
    const response = await fetch(`${BGG_AUTH_API}?action=get_rating&username=${encodeURIComponent(bggUsername)}&game_id=${gameId}`);

    if (response.status === 202) {
      // BGG is processing the request, show message
      userActions.innerHTML = `<div class="subtle" style="color: rgba(255,255,255,0.8);">Loading your BGG data...</div>`;
      // Retry after a delay
      setTimeout(() => loadBGGUserSection(gameId), 2000);
      return;
    }

    const data = await response.json();

    const userRating = data.rating;
    const owned = data.owned || false;
    const inCollection = data.inCollection || false;

    userActions.innerHTML = `
      <div style="display: flex; flex-direction: column; gap: 12px;">
        <div style="background: rgba(255,255,255,0.15); padding: 12px; border-radius: 8px;">
          <div style="display: flex; align-items: center; justify-content: space-between;">
            <div style="display: flex; align-items: center; gap: 8px;">
              <span style="font-size: 20px;">${owned ? '✓' : '📦'}</span>
              <span style="font-weight: 500;">${owned ? 'In Your Collection' : 'Not Owned'}</span>
            </div>
          </div>
        </div>

        <div style="background: rgba(255,255,255,0.15); padding: 12px; border-radius: 8px;">
          <div style="font-weight: 500; margin-bottom: 8px; display: flex; align-items: center; gap: 8px;">
            <span>⭐</span>
            <span>Your BGG Rating: ${userRating ? userRating.toFixed(1) : 'Not rated'}</span>
          </div>
          ${!inCollection ? `
            <div style="font-size: 12px; color: rgba(255,255,255,0.7); margin-top: 8px;">
              Rate this game on BoardGameGeek to see your rating here
            </div>
          ` : ''}
        </div>

        <a href="https://boardgamegeek.com/boardgame/${gameId}" target="_blank" rel="noopener noreferrer"
           style="display: block; text-align: center; background: rgba(255,255,255,0.25); border: 1px solid rgba(255,255,255,0.4); color: white; padding: 10px; border-radius: 8px; text-decoration: none; font-weight: 500; font-size: 13px; transition: all 0.2s;">
          View on BoardGameGeek →
        </a>
      </div>
    `;

  } catch (error) {
    console.error("Error loading BGG user section:", error);
    userActions.innerHTML = `<div class="subtle" style="color: rgba(255,255,255,0.8);">Error loading BGG data</div>`;
  }
}

// ==================== GENAI CHAT ====================
function initGenAIChat() {
  const toggleBtn = document.getElementById('ai-chat-toggle');
  const panel = document.getElementById('ai-chat-panel');
  const closeBtn = document.getElementById('ai-chat-close');
  const clearBtn = document.getElementById('ai-chat-clear');
  const sendBtn = document.getElementById('ai-chat-send');
  const input = document.getElementById('ai-chat-input');
  const messagesEl = document.getElementById('ai-chat-messages');
  const statusEl = document.getElementById('ai-chat-status');

  if (!toggleBtn || !panel || !sendBtn || !input || !messagesEl || !statusEl) {
    return;
  }

  let sending = false;
  let chatHistory = [];

  const setStatus = (text = '') => {
    statusEl.textContent = text;
  };

  const scrollToBottom = () => {
    messagesEl.scrollTop = messagesEl.scrollHeight;
  };

  const openSourceItem = (source) => {
    const sourceType = String(source?.type || '').toLowerCase();
    const itemId = source?.id ?? source?._id ?? source?.bggid;

    if (itemId == null || String(itemId).trim() === '') {
      setStatus('Source item is missing an id');
      return;
    }

    let modalType = 'movie';
    if (sourceType === 'boardgame') {
      modalType = 'boardgame';
    } else if (sourceType === 'tv' || sourceType === 'tvshow') {
      modalType = 'tvshow';
    } else if (sourceType === 'book') {
      modalType = 'book';
    }

    closePanel();
    openMovieModal(String(itemId), modalType);
  };

  const openPerson = async (name) => {
    try {
      const data = await astraApi('person_lookup', { names: name.toLowerCase() });
      const match = data?.people?.[name.toLowerCase()];
      if (!match) {
        setStatus(`No profile found for ${name}`);
        return;
      }
      closePanel();
      openPersonModal(match.id);
    } catch (e) {
      setStatus('Could not open person');
    }
  };

  const appendMessage = (role, content, sources = []) => {
    const bubble = document.createElement('div');
    bubble.className = `aiChatBubble ${role}`;

    const linkable = role === 'assistant' && Array.isArray(sources)
      ? sources.filter((s) => s && s.title && String(s.title).length > 2)
        .sort((x, y) => String(y.title).length - String(x.title).length)
      : [];

    const byTitle = new Map();
    linkable.forEach((s) => {
      const key = String(s.title).toLowerCase();
      if (!byTitle.has(key)) byTitle.set(key, s);
    });
    const escapeRe = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = linkable.length
      ? new RegExp(`(${linkable.map((s) => escapeRe(String(s.title))).join('|')})`, 'gi')
      : null;

    // Titles are pills; the same words used as a role ("as Steve", "Robert Oppenheimer", "Scarecrow in ...") stay text.
    const peopleNames = role === 'assistant' && Array.isArray(sources)
      ? [...new Set(sources.flatMap((s) => (Array.isArray(s?.people) ? s.people : [])).filter((n) => n && n.length > 3))]
        .sort((x, y) => y.length - x.length)
      : [];
    const peoplePattern = peopleNames.length ? new RegExp(`(${peopleNames.map(escapeRe).join('|')})`, 'gi') : null;
    const peopleByLower = new Map(peopleNames.map((n) => [n.toLowerCase(), n]));

    const appendText = (parent, text) => {
      if (!peoplePattern) {
        parent.appendChild(document.createTextNode(text));
        return;
      }
      text.split(peoplePattern).forEach((part, i) => {
        const name = i % 2 === 1 ? peopleByLower.get(part.toLowerCase()) : null;
        if (!name) {
          if (part) parent.appendChild(document.createTextNode(part));
          return;
        }
        const link = document.createElement('button');
        link.type = 'button';
        link.className = 'aiChatPerson';
        link.textContent = part;
        link.title = `About ${name}`;
        link.addEventListener('click', () => openPerson(name));
        parent.appendChild(link);
      });
    };

    const appendInline = (parent, text) => {
      if (!pattern) {
        appendText(parent, text);
        return;
      }
      const parts = text.split(pattern);
      let before = '';
      parts.forEach((part, i) => {
        const source = i % 2 === 1 ? byTitle.get(part.toLowerCase()) : null;
        const next = parts[i + 1] || '';
        const isRole = source && (/\bas\s$/i.test(before) || /[A-Z][\w.'-]*\s$/.test(before) || /^\s+in\s/i.test(next));
        if (!source || isRole) {
          appendText(parent, part);
        } else {
          const badge = document.createElement('button');
          badge.type = 'button';
          badge.className = 'aiChatSource';
          badge.textContent = part;
          badge.title = source.type ? `Open ${source.type} details` : 'Open details';
          badge.addEventListener('click', () => openSourceItem(source));
          parent.appendChild(badge);
        }
        before += part;
      });
    };

    if (role !== 'assistant') {
      bubble.textContent = content;
    } else {
      // Models sometimes flatten bullets onto one line; split " - Item" runs back into lines.
      const lines = String(content).replace(/\s+-\s+(?=[A-Z0-9])/g, '\n- ').split('\n').map((l) => l.trim()).filter(Boolean);
      let list = null;
      lines.forEach((line) => {
        if (line.startsWith('- ')) {
          if (!list) {
            list = document.createElement('ul');
            list.className = 'aiChatList';
            bubble.appendChild(list);
          }
          const li = document.createElement('li');
          appendInline(li, line.slice(2));
          list.appendChild(li);
        } else {
          list = null;
          const p = document.createElement('div');
          appendInline(p, line);
          bubble.appendChild(p);
        }
      });
    }

    messagesEl.appendChild(bubble);
    scrollToBottom();
  };

  const openPanel = () => {
    panel.classList.add('open');
    panel.setAttribute('aria-hidden', 'false');
    input.focus();
  };

  const closePanel = () => {
    panel.classList.remove('open');
    panel.setAttribute('aria-hidden', 'true');
  };

  const resetChat = () => {
    chatHistory = [];
    messagesEl.innerHTML = '';
    appendMessage('assistant', 'Hi. Ask me about movies, TV shows, books, and board games from The Intersect data.');
    setStatus('');
  };

  const sendChatMessage = async () => {
    const text = String(input.value || '').trim();
    if (!text || sending) return;

    sending = true;
    input.value = '';
    input.style.height = '44px';

    appendMessage('user', text);
    setStatus('Thinking...');

    const requestHistory = chatHistory.slice(-8);
    chatHistory.push({ role: 'user', content: text });

    try {
      const response = await fetch(CHAT_API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: text,
          history: requestHistory
        })
      });

      const data = await response.json();
      if (!response.ok) {
        throw new Error(data?.error || 'Chat request failed');
      }

      const answer = String(data?.answer || "I don't know based on current data.");
      appendMessage('assistant', answer, data?.sources || []);
      chatHistory.push({ role: 'assistant', content: answer });
      setStatus('');
    } catch (error) {
      console.error('[AI Chat] Error:', error);
      appendMessage('assistant', 'I could not complete that request right now. Please try again.');
      setStatus('Chat error');
    } finally {
      sending = false;
    }
  };

  input.addEventListener('input', () => {
    input.style.height = '44px';
    input.style.height = `${Math.min(input.scrollHeight, 110)}px`;
  });

  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      sendChatMessage();
    }
  });

  sendBtn.addEventListener('click', sendChatMessage);
  toggleBtn.addEventListener('click', () => {
    if (panel.classList.contains('open')) {
      closePanel();
    } else {
      openPanel();
    }
  });

  if (closeBtn) {
    closeBtn.addEventListener('click', closePanel);
  }

  if (clearBtn) {
    clearBtn.addEventListener('click', resetChat);
  }

  resetChat();
}

// Initialize on page load - handle both cases (DOM ready or not)
if (document.readyState === 'loading') {
  document.addEventListener("DOMContentLoaded", () => {
    initGenAIChat();
    updateContentButtons();
    loadPage(1);
  });
} else {
  // DOM already loaded, run immediately
  initGenAIChat();
  updateContentButtons();
  loadPage(1);
}

// Initial UI update
updateUI();
loadSettings();

// Handle OAuth callback from TMDB or Workday
handleTmdbCallback();
handleWorkdayCallback();

// On phones, move Intersect/Login into the header's top row so they don't push the grid down.
(function () {
  const mq = window.matchMedia('(max-width: 640px)');
  const place = () => {
    const brand = document.querySelector('.headerBrandColumn');
    const row = document.querySelector('.summaryRow');
    const lists = document.getElementById('watchlist-btn');
    const auth = document.getElementById('auth-container');
    const toggle = document.getElementById('theme-toggle-btn');
    if (!brand || !row || !lists || !auth || !toggle) return;
    if (mq.matches) {
      brand.insertBefore(lists, toggle);
      brand.insertBefore(auth, toggle);
    } else {
      row.appendChild(lists);
      row.appendChild(auth);
    }
  };
  place();
  mq.addEventListener('change', place);
})();
