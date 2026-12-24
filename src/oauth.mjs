import crypto from 'node:crypto';
import fs from 'node:fs';

const isObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));

export function loadOAuthConfig(filePath) {
  if (!filePath) return null;
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!isObject(raw)) return null;
    const required = [
      'public_url',
      'metadata_url',
      'issuer',
      'introspection_endpoint',
      'introspection_client_id',
      'introspection_client_secret',
    ];
    for (const key of required) {
      if (typeof raw[key] !== 'string' || !raw[key].trim()) {
        return null;
      }
    }
    if (!Array.isArray(raw.allowed_subjects) || raw.allowed_subjects.length === 0) {
      return null;
    }
    return raw;
  } catch {
    return null;
  }
}

export function buildProtectedResourceMetadata(oauthConfig) {
  const scope = String(oauthConfig.required_scope || 'google_flow').trim();
  return {
    resource: oauthConfig.public_url,
    authorization_servers: [oauthConfig.issuer],
    bearer_methods_supported: ['header'],
    scopes_supported: [scope, 'offline_access'],
    resource_name: 'Google Flow MCP',
  };
}

export function createOAuthVerifier(oauthConfig, { fetchImpl = fetch } = {}) {
  const cache = new Map();
  const requiredScope = String(oauthConfig.required_scope || 'google_flow').trim();
  const cacheTtlMs = Number.isFinite(Number(oauthConfig.cache_ttl_ms))
    ? Number(oauthConfig.cache_ttl_ms)
    : 15_000;

  return async function verifyBearer(token) {
    if (!token || typeof token !== 'string' || token.length > 16384) return false;
    const cacheKey = cacheTtlMs > 0
      ? crypto.createHash('sha256').update(`${token}\0${oauthConfig.public_url}\0${requiredScope}`).digest('hex')
      : '';
    if (cacheKey) {
      const hit = cache.get(cacheKey);
      if (hit && hit > Date.now()) return true;
      if (hit) cache.delete(cacheKey);
    }

    try {
      const basicAuth = Buffer.from(
        `${oauthConfig.introspection_client_id}:${oauthConfig.introspection_client_secret}`,
        'utf8'
      ).toString('base64');
      const resp = await fetchImpl(oauthConfig.introspection_endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
          Authorization: `Basic ${basicAuth}`,
        },
        body: new URLSearchParams({ token }).toString(),
        signal: AbortSignal.timeout(10_000),
      });
      if (!resp.ok) return false;
      const payload = await resp.json();
      if (!isObject(payload) || payload.active !== true) return false;
      if (payload.iss !== oauthConfig.issuer) return false;
      if (!oauthConfig.allowed_subjects.includes(payload.sub)) return false;

      const binding = payload.resource ?? payload.aud;
      const audiences = typeof binding === 'string' ? [binding] : Array.isArray(binding) ? binding : [];
      if (!audiences.includes(oauthConfig.public_url)) return false;

      const rawScopes = payload.scope ?? payload.scopes;
      const scopes = typeof rawScopes === 'string'
        ? rawScopes.split(/\s+/)
        : Array.isArray(rawScopes) ? rawScopes : [];
      if (!scopes.includes(requiredScope)) return false;

      const exp = Number(payload.exp);
      if (!Number.isFinite(exp) || exp <= Date.now() / 1000) return false;

      if (cacheKey && exp * 1000 > Date.now() + 2_000) {
        if (cache.size >= 256) {
          const oldest = cache.keys().next().value;
          if (oldest) cache.delete(oldest);
        }
        cache.set(cacheKey, Math.min(Date.now() + cacheTtlMs, exp * 1000 - 1_000));
      }
      return true;
    } catch {
      return false;
    }
  };
}
