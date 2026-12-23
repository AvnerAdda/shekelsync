const SAFE_EXTERNAL_PROTOCOLS = new Set(['https:', 'http:', 'mailto:']);

/**
 * Guard for shell.openExternal with renderer-influenced URLs.
 * Only web links and mailto are allowed; anything else (file:, smb:,
 * javascript:, OS-registered custom protocol handlers, ...) is rejected so a
 * compromised renderer cannot launch arbitrary local handlers.
 */
function isSafeExternalUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) {
    return false;
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (_error) {
    return false;
  }

  return SAFE_EXTERNAL_PROTOCOLS.has(parsed.protocol);
}

/**
 * Decide whether the main window may navigate in place to `rawUrl`.
 * Packaged builds allow no in-window navigation at all (the renderer is a
 * file:// SPA with client-side routing). Only development builds may move
 * between the local renderer dev servers, so a local process listening on a
 * dev port can never be loaded into a production window.
 */
function isAllowedInAppNavigation(rawUrl, { isDev = false, devRendererUrl } = {}) {
  if (!isDev || typeof rawUrl !== 'string' || rawUrl.length === 0) {
    return false;
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (_error) {
    return false;
  }

  const devOrigins = new Set(['http://localhost:3000', 'http://localhost:5173']);
  if (typeof devRendererUrl === 'string' && devRendererUrl.length > 0) {
    try {
      devOrigins.add(new URL(devRendererUrl).origin);
    } catch (_error) {
      // Ignore a malformed override; the defaults still apply.
    }
  }
  return devOrigins.has(parsed.origin);
}

module.exports = {
  SAFE_EXTERNAL_PROTOCOLS,
  isSafeExternalUrl,
  isAllowedInAppNavigation,
};
