// Workday OAuth 2.0 (authorization code + PKCE) helper.
// The browser makes the PKCE verifier/challenge and redirects to Workday; this function
// holds the client secret, trades the code for tokens, and asks Workday who the user is.

const CLIENT_ID = process.env.WORKDAY_CLIENT_ID;
const CLIENT_SECRET = process.env.WORKDAY_CLIENT_SECRET;
const TENANT_ALIAS = process.env.WORKDAY_TENANT_ALIAS || '';
const API_BASE = (process.env.WORKDAY_API_BASE_URL || 'https://api.us.wcp.workday.com').replace(/\/+$/, '');
const AUTH_BASE = (process.env.WORKDAY_AUTH_BASE_URL || `${API_BASE}/auth`).replace(/\/+$/, '');

const json = (statusCode, payload) => ({
  statusCode,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(payload)
});

function parseBody(event) {
  try {
    return event.body ? JSON.parse(event.body) : {};
  } catch {
    return {};
  }
}

// Workday's docs show both "ID" and "Basic" for the token endpoint's Authorization scheme,
// so try one and then the other.
async function requestToken(params) {
  const credentials = Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64');
  const body = new URLSearchParams({ ...params, client_id: CLIENT_ID }).toString();

  let lastStatus = 500;
  let lastBody = {};
  for (const scheme of ['ID', 'Basic']) {
    const response = await fetch(`${AUTH_BASE}/v1/token`, {
      method: 'POST',
      headers: {
        Authorization: `${scheme} ${credentials}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json'
      },
      body
    });
    const text = await response.text();
    let data;
    try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
    if (response.ok) return { ok: true, data };
    lastStatus = response.status;
    lastBody = data;
    console.warn(`[workday_auth] token request with "${scheme}" failed`, response.status, data);
  }
  return { ok: false, status: lastStatus, data: lastBody };
}

async function fetchWorker(accessToken) {
  const response = await fetch(`${API_BASE}/common/v1/workers/me`, {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' }
  });
  if (!response.ok) {
    const text = await response.text();
    console.warn('[workday_auth] workers/me failed', response.status, text.slice(0, 300));
    return null;
  }
  const worker = await response.json();
  return { id: worker.id, name: worker.descriptor || 'Workday User' };
}

export async function handler(event) {
  const action = event.queryStringParameters?.action;

  if (!CLIENT_ID || !CLIENT_SECRET) {
    return json(503, { error: 'Workday login is not configured' });
  }

  try {
    if (action === 'config') {
      return json(200, { clientId: CLIENT_ID, tenantAlias: TENANT_ALIAS, authBaseUrl: AUTH_BASE });
    }

    if (event.httpMethod !== 'POST') {
      return json(405, { error: 'POST required' });
    }
    const body = parseBody(event);

    if (action === 'token') {
      const { code, redirect_uri: redirectUri, code_verifier: codeVerifier } = body;
      if (!code || !redirectUri || !codeVerifier) {
        return json(400, { error: 'Missing code, redirect_uri or code_verifier' });
      }

      const result = await requestToken({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        code_verifier: codeVerifier
      });
      if (!result.ok) {
        return json(result.status, { error: result.data.error_description || result.data.error || 'Token request failed' });
      }

      const { access_token: accessToken, refresh_token: refreshToken, expires_in: expiresIn } = result.data;
      const worker = await fetchWorker(accessToken);
      if (!worker?.id) return json(502, { error: 'Could not identify the Workday user' });

      return json(200, { access_token: accessToken, refresh_token: refreshToken, expires_in: expiresIn, worker });
    }

    if (action === 'refresh') {
      if (!body.refresh_token) return json(400, { error: 'Missing refresh_token' });

      const result = await requestToken({ grant_type: 'refresh_token', refresh_token: body.refresh_token });
      if (!result.ok) {
        return json(result.status, { error: result.data.error_description || result.data.error || 'Refresh failed' });
      }
      // Each refresh returns a new refresh token that must be used next time.
      return json(200, {
        access_token: result.data.access_token,
        refresh_token: result.data.refresh_token || body.refresh_token,
        expires_in: result.data.expires_in
      });
    }

    return json(400, { error: `Unknown action: ${action}` });
  } catch (e) {
    console.error('[workday_auth]', e);
    return json(500, { error: e.message });
  }
}
