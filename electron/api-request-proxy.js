const SERVICE_UNAVAILABLE_STATUS = 503;
const DEFAULT_EMBEDDED_API_TIMEOUT_MS = 10_000;
const DEFAULT_API_GET_TIMEOUT_MS = 30_000;
const DEFAULT_EXTERNAL_DEV_BASE_URL = 'http://localhost:3000';

function buildUnavailableResponse(message) {
  return {
    status: SERVICE_UNAVAILABLE_STATUS,
    statusText: 'Service Unavailable',
    ok: false,
    data: {
      error: 'Embedded API unavailable',
      message,
    },
  };
}

function buildRejectedEndpointResponse(endpoint) {
  return {
    status: 400,
    statusText: 'Bad Request',
    ok: false,
    data: {
      error: 'Invalid API endpoint',
      message: `Endpoint must be a local path on the embedded API server: ${String(endpoint)}`,
    },
  };
}

/**
 * Resolve the renderer-supplied endpoint against the embedded API base URL
 * and require the result to stay on that origin. Rejects host-hijack shapes
 * such as "@evil.com/x", "//evil.com/x", "\\evil.com" and absolute URLs,
 * which would otherwise receive the Authorization and API-key headers.
 */
function resolveLocalApiUrl(baseUrl, endpoint) {
  if (typeof endpoint !== 'string' || !endpoint.startsWith('/') || endpoint.startsWith('//') || endpoint.startsWith('/\\')) {
    return null;
  }

  let base;
  let resolved;
  try {
    base = new URL(baseUrl);
    resolved = new URL(endpoint, base);
  } catch (_error) {
    return null;
  }

  if (resolved.origin !== base.origin) {
    return null;
  }

  return resolved.toString();
}

function withTimeout(promise, timeoutMs) {
  if (!promise || typeof promise.then !== 'function') {
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    const timeoutId = setTimeout(() => {
      reject(new Error(`Embedded API did not become ready within ${timeoutMs}ms`));
    }, timeoutMs);

    Promise.resolve(promise)
      .then((value) => {
        clearTimeout(timeoutId);
        resolve(value);
      })
      .catch((error) => {
        clearTimeout(timeoutId);
        reject(error);
      });
  });
}

// Connection-level failures that mean the request never reached a handler:
// typically undici reusing a keep-alive socket the embedded server has just
// closed for idleness. Safe to retry once for idempotent methods.
const STALE_SOCKET_ERROR_CODES = new Set(['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET']);

function getFetchErrorCode(error) {
  return error?.cause?.code || error?.code || null;
}

function isStaleSocketError(error) {
  return STALE_SOCKET_ERROR_CODES.has(getFetchErrorCode(error));
}

function withRequestTimeout(task, timeoutMs) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return task(undefined);
  }

  const controller = new AbortController();
  return new Promise((resolve, reject) => {
    const timeoutId = setTimeout(() => {
      controller.abort();
      const error = new Error(`Embedded API request timed out after ${timeoutMs}ms`);
      error.code = 'EMBEDDED_API_REQUEST_TIMEOUT';
      reject(error);
    }, timeoutMs);

    Promise.resolve()
      .then(() => task(controller.signal))
      .then((value) => {
        clearTimeout(timeoutId);
        resolve(value);
      })
      .catch((error) => {
        clearTimeout(timeoutId);
        reject(error);
      });
  });
}

async function resolveApiTarget({
  getState,
  waitForEmbeddedApi,
  embeddedApiTimeoutMs = DEFAULT_EMBEDDED_API_TIMEOUT_MS,
  externalDevBaseUrl = DEFAULT_EXTERNAL_DEV_BASE_URL,
}) {
  const currentState = typeof getState === 'function' ? getState() || {} : {};

  if (currentState.skipEmbeddedApi) {
    return {
      baseUrl: externalDevBaseUrl,
      apiToken: null,
    };
  }

  if (currentState.apiPort) {
    return {
      baseUrl: `http://localhost:${currentState.apiPort}`,
      apiToken: currentState.apiToken || null,
    };
  }

  try {
    await withTimeout(Promise.resolve(waitForEmbeddedApi?.()), embeddedApiTimeoutMs);
  } catch (error) {
    return {
      error: buildUnavailableResponse(error.message || 'Embedded API server is still starting'),
    };
  }

  const nextState = typeof getState === 'function' ? getState() || {} : {};
  if (!nextState.apiPort) {
    return {
      error: buildUnavailableResponse('Embedded API server is not available yet'),
    };
  }

  return {
    baseUrl: `http://localhost:${nextState.apiPort}`,
    apiToken: nextState.apiToken || null,
  };
}

async function proxyApiRequest({
  method,
  endpoint,
  data,
  headers = {},
  fetchImpl = globalThis.fetch,
  getState,
  waitForEmbeddedApi,
  embeddedApiTimeoutMs,
  apiGetTimeoutMs = DEFAULT_API_GET_TIMEOUT_MS,
  externalDevBaseUrl,
  logError = console.error,
}) {
  const target = await resolveApiTarget({
    getState,
    waitForEmbeddedApi,
    embeddedApiTimeoutMs,
    externalDevBaseUrl,
  });

  if (target.error) {
    return target.error;
  }

  const url = resolveLocalApiUrl(target.baseUrl, endpoint);
  if (!url) {
    return buildRejectedEndpointResponse(endpoint);
  }
  const requestHeaders = {
    'Content-Type': 'application/json',
    ...headers,
  };

  if (target.apiToken) {
    requestHeaders.Authorization = `Bearer ${target.apiToken}`;
  }

  const fetchOptions = {
    method,
    headers: requestHeaders,
  };

  if (data && (method === 'POST' || method === 'PUT' || method === 'PATCH')) {
    fetchOptions.body = JSON.stringify(data);
  }

  const endpointPath = String(endpoint).split('?')[0];
  try {
    const isIdempotent = ['GET', 'HEAD'].includes(String(method).toUpperCase());
    const shouldTimeOut = (
      isIdempotent
      && !endpointPath.startsWith('/api/data/export')
    );
    const performFetch = () => withRequestTimeout(async (signal) => {
      const nextFetchOptions = {
        ...fetchOptions,
        headers: { ...requestHeaders },
        ...(signal ? { signal } : {}),
      };
      const nextResponse = await fetchImpl(url, nextFetchOptions);
      const nextResponseData = await nextResponse.text();
      return { response: nextResponse, responseData: nextResponseData };
    }, shouldTimeOut ? apiGetTimeoutMs : 0);
    let fetched;
    try {
      fetched = await performFetch();
    } catch (error) {
      if (!isIdempotent || !isStaleSocketError(error)) {
        throw error;
      }
      fetched = await performFetch();
    }
    let { response, responseData } = fetched;

    // Close the tiny boundary race where a process-lifetime token expires
    // between target resolution and server middleware validation.
    if (response.status === 401 && target.apiToken && typeof getState === 'function') {
      const refreshedState = getState() || {};
      const refreshedBaseUrl = refreshedState.apiPort
        ? `http://localhost:${refreshedState.apiPort}`
        : null;
      if (
        refreshedBaseUrl === target.baseUrl
        && refreshedState.apiToken
        && refreshedState.apiToken !== target.apiToken
      ) {
        requestHeaders.Authorization = `Bearer ${refreshedState.apiToken}`;
        ({ response, responseData } = await performFetch());
      }
    }

    let parsedData;
    try {
      parsedData = JSON.parse(responseData);
    } catch {
      parsedData = responseData;
    }

    return {
      status: response.status,
      statusText: response.statusText,
      data: parsedData,
      ok: response.ok,
    };
  } catch (error) {
    const timedOut = error?.code === 'EMBEDDED_API_REQUEST_TIMEOUT';
    // Log the path only: query strings can carry filters over financial data.
    logError('[api-proxy] Request to embedded API failed', {
      method,
      endpoint: endpointPath,
      error: error?.message,
      code: getFetchErrorCode(error),
    });
    return {
      status: timedOut ? 504 : 500,
      statusText: timedOut ? 'Gateway Timeout' : 'Internal Server Error',
      data: { error: error.message },
      ok: false,
    };
  }
}

module.exports = {
  DEFAULT_API_GET_TIMEOUT_MS,
  DEFAULT_EMBEDDED_API_TIMEOUT_MS,
  DEFAULT_EXTERNAL_DEV_BASE_URL,
  SERVICE_UNAVAILABLE_STATUS,
  buildUnavailableResponse,
  proxyApiRequest,
  resolveApiTarget,
  resolveLocalApiUrl,
  withRequestTimeout,
  withTimeout,
};
