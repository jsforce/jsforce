/**
 *
 */
import { EventEmitter } from 'events';
import xml2js from 'xml2js';
import { Logger, getLogger } from './util/logger';
import { StreamPromise } from './util/promise';
import Connection from './connection';
import { TracePropagator } from './connection';
import Transport from './transport';
import { parseCSV } from './csv';
import {
  HttpRequest,
  HttpRequestOptions,
  HttpResponse,
  Optional,
  Schema,
} from './types';
import { createLazyStream } from './util/stream';
import { getBodySize } from './util/get-body-size';

/**
 * Requests that already got their one token refresh from `shouldRefreshOnce`.
 * The same request object is re-sent after a refresh, so a WeakSet keyed by it
 * is enough to stop a second refresh without leaking memory.
 * @private
 */
const refreshedOnce = new WeakSet<HttpRequest>();

/** @private */
type RetryState = {
  refreshed?: boolean;
  nonceRetried?: boolean;
};

/** @private */
function parseJSON(str: string) {
  return JSON.parse(str);
}

/** @private */
async function parseXML(str: string) {
  return xml2js.parseStringPromise(str, { explicitArray: false });
}

/** @private */
function parseText(str: string) {
  return str;
}

const TRACEPARENT_RE = /^[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/i;
const ALL_ZERO_32 = /^0{32}$/;
const ALL_ZERO_16 = /^0{16}$/;
const HEADER_UNSAFE_RE = /[\r\n\0]/;
const MAX_TRACESTATE_LENGTH = 512;
const B3_TRACE_ID_RE = /^(?:[0-9a-f]{16}|[0-9a-f]{32})$/i;
const B3_SPAN_ID_RE = /^[0-9a-f]{16}$/i;
const textEncoder = new TextEncoder();

type B3Context = { traceId: string; spanId: string; sampled?: '0' | '1'; debug: boolean };

const environmentVariableName = (key: string): string => {
  const normalized = key.toUpperCase().replace(/[^A-Z0-9_]/g, '_') || '_';
  return /^[0-9]/.test(normalized) ? `_${normalized}` : normalized;
};

const getEnvironmentValue = (key: string): string | undefined => process.env[environmentVariableName(key)]?.trim();

const validB3Ids = (traceId: string, spanId: string): boolean =>
  B3_TRACE_ID_RE.test(traceId) &&
  B3_SPAN_ID_RE.test(spanId) &&
  !/^0+$/.test(traceId) &&
  !/^0+$/.test(spanId);

function getB3Context(): B3Context | undefined {
  const single = getEnvironmentValue('b3');
  if (single && !HEADER_UNSAFE_RE.test(single)) {
    const [traceId, spanId, sampling] = single.split('-');
    if (traceId && spanId && validB3Ids(traceId, spanId) && (sampling === undefined || ['0', '1', 'd'].includes(sampling))) {
      return { traceId: traceId.toLowerCase(), spanId: spanId.toLowerCase(), sampled: sampling === 'd' ? '1' : sampling as '0' | '1' | undefined, debug: sampling === 'd' };
    }
  }

  const traceId = getEnvironmentValue('x-b3-traceid');
  const spanId = getEnvironmentValue('x-b3-spanid');
  const sampled = getEnvironmentValue('x-b3-sampled');
  const flags = getEnvironmentValue('x-b3-flags');
  if (!traceId || !spanId || !validB3Ids(traceId, spanId) || (sampled !== undefined && !['0', '1'].includes(sampled)) || (flags !== undefined && flags !== '1')) {
    return undefined;
  }
  return { traceId: traceId.toLowerCase(), spanId: spanId.toLowerCase(), sampled: flags === '1' ? '1' : sampled as '0' | '1' | undefined, debug: flags === '1' };
}

function trimTracestate(tracestate: string) {
  let trimmed = '';
  for (const member of tracestate.split(',')) {
    const candidate = trimmed ? `${trimmed},${member}` : member;
    if (textEncoder.encode(candidate).byteLength > MAX_TRACESTATE_LENGTH) {
      break;
    }
    trimmed = candidate;
  }
  return trimmed;
}

function getTraceContextHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};
  const tp = getEnvironmentValue('traceparent');
  if (tp && TRACEPARENT_RE.test(tp)) {
    const parts = tp.split('-');
    const version = parts[0].toLowerCase();
    const traceId = parts[1].toLowerCase();
    const parentId = parts[2].toLowerCase();
    if (version !== 'ff' && !ALL_ZERO_32.test(traceId) && !ALL_ZERO_16.test(parentId)) {
      headers['traceparent'] = tp.toLowerCase();
      const ts = getEnvironmentValue('tracestate');
      if (ts && !HEADER_UNSAFE_RE.test(ts)) {
        const trimmed = trimTracestate(ts);
        if (trimmed) {
          headers['tracestate'] = trimmed;
        }
      }
    }
  }
  return headers;
}

function getPropagationHeaders(propagators: TracePropagator[]): Record<string, string> {
  if (propagators.includes('none')) return {};
  const headers = propagators.includes('tracecontext') ? getTraceContextHeaders() : {};
  if (!propagators.includes('b3') && !propagators.includes('b3multi')) return headers;
  const b3 = getB3Context();
  if (!b3) return headers;
  if (propagators.includes('b3')) {
    headers.b3 = `${b3.traceId}-${b3.spanId}${b3.debug ? '-d' : b3.sampled ? `-${b3.sampled}` : ''}`;
  }
  if (propagators.includes('b3multi')) {
    headers['X-B3-TraceId'] = b3.traceId;
    headers['X-B3-SpanId'] = b3.spanId;
    if (b3.debug) headers['X-B3-Flags'] = '1';
    else if (b3.sampled) headers['X-B3-Sampled'] = b3.sampled;
  }
  return headers;
}

/**
 * HTTP based API class with authorization hook
 */
export class HttpApi<S extends Schema> extends EventEmitter {
  static _logger = getLogger('http-api');

  _conn: Connection<S>;
  _logger: Logger;
  _transport: Transport;
  _responseType: string | void;
  _noContentResponse: string | void;
  _options: HttpRequestOptions;

  constructor(conn: Connection<S>, options: any) {
    super();
    this._conn = conn;
    this._logger = conn._logLevel
      ? HttpApi._logger.createInstance(conn._logLevel)
      : HttpApi._logger;
    this._responseType = options.responseType;
    this._transport = options.transport || conn._transport;
    this._noContentResponse = options.noContentResponse;
    this._options = options;
  }

  /**
   * Callout to API endpoint using http
   */
  request<R = unknown>(request: HttpRequest): StreamPromise<R> {
    return this._request<R>(request, {});
  }

  /**
   * @private
   */
  _request<R = unknown>(
    request: HttpRequest,
    retryState: RetryState,
  ): StreamPromise<R> {
    return StreamPromise.create<R>(() => {
      const { stream, setStream } = createLazyStream();
      const promise = (async () => {
        const refreshDelegate = this.getRefreshDelegate();
        /* TODO decide remove or not this section */
        /*
        // remember previous instance url in case it changes after a refresh
        const lastInstanceUrl = conn.instanceUrl;

        // check to see if the token refresh has changed the instance url
        if(lastInstanceUrl !== conn.instanceUrl){
          // if the instance url has changed
          // then replace the current request urls instance url fragment
          // with the updated instance url
          request.url = request.url.replace(lastInstanceUrl,conn.instanceUrl);
        }
        */
        const dpop = this._conn.oauth2?.dpop;
        if (refreshDelegate && refreshDelegate.isRefreshing()) {
          await refreshDelegate.waitRefresh();
          const bodyPromise = this._request<R>(request, retryState);
          setStream(bodyPromise.stream());
          const body = await bodyPromise;
          return body;
        }

        // hook before sending
        await this.beforeSend(request);
        this.applyTraceContextHeaders(request);

        this.emit('request', request);
        this._logger.debug(
          `<request> method=${request.method}, url=${request.url}`,
        );
        const requestTime = Date.now();
        const { followRedirect } = this._options;
        const options: HttpRequestOptions = dpop
          ? {
              ...this._options,
              // a DPoP proof is single-use, so the request is not idempotent and is not retried
              retry: { ...this._options.retry, methods: [] },
              ...(followRedirect !== false && {
                // a new proof for the redirected request
                followRedirect: async (redirectUrl: string) => {
                  const redirectReq =
                    typeof followRedirect === 'function'
                      ? await followRedirect(redirectUrl)
                      : { method: 'GET' as const, url: redirectUrl, headers: request.headers };
                  const proof = redirectReq && (await this.createProof(redirectReq));
                  return proof
                    ? { ...redirectReq, headers: { ...redirectReq.headers, DPoP: proof } }
                    : redirectReq;
                },
              }),
            }
          : this._options;
        const requestPromise = this._transport.httpRequest(request, options);

        setStream(requestPromise.stream());

        let response: HttpResponse | void;
        try {
          response = await requestPromise;
        } catch (err) {
          this._logger.error(err);
          throw err;
        } finally {
          const responseTime = Date.now();
          this._logger.debug(
            `elapsed time: ${responseTime - requestTime} msec`,
          );
        }
        if (!response) {
          return;
        }
        this._logger.debug(
          `<response> status=${String(response.statusCode)}, url=${
            request.url
          }`,
        );
        this.emit('response', response);
        if (dpop) {
          // a nonce given by the API (RFC 9449, Section 9)
          const nonce = response.headers['dpop-nonce'];
          if (nonce) {
            this._conn.proofNonce = nonce;
            if (response.statusCode === 401 && !retryState.nonceRetried) {
              return this._request<R>(request, {
                ...retryState,
                nonceRetried: true,
              });
            }
          }
        }
        // Refresh token if session has been expired and requires authentication
        // when session refresh delegate is available
        if (
          this.isSessionExpired(response) &&
          refreshDelegate &&
          !(dpop && retryState.refreshed)
        ) {
          await refreshDelegate.refresh(requestTime);
          return this._request<R>(request, { ...retryState, refreshed: true });
        }
        // Some errors are not an expired session but can be fixed by a new token,
        // e.g. a missing OAuth scope the app now grants (JWT bearer re-grants, or a
        // JWT access token minted before the scope was added). Refresh once, retry,
        // and if it fails again fall through and surface the real error.
        if (
          refreshDelegate &&
          !refreshedOnce.has(request) &&
          // only error responses: a successful body (e.g. query results) can contain any text
          this.isErrorResponse(response) &&
          this.shouldRefreshOnce(response)
        ) {
          refreshedOnce.add(request);
          let refreshError: unknown;
          try {
            await refreshDelegate.refresh(requestTime);
          } catch (err) {
            refreshError = err ?? new Error('token refresh failed');
          }
          if (refreshError === undefined) {
            return this.request(request);
          }
          // Throw the original error, with the refresh failure attached as `cause` so a
          // revoked or expired refresh token is not mistaken for only the original error.
          this._logger.debug(
            `refresh failed, surfacing the original error: ${
              (refreshError as Error).message
            }`,
          );
          const err = await this.getError(response);
          (err as Error & { cause?: unknown }).cause = refreshError;
          throw err;
        }
        if (this.isErrorResponse(response)) {
          const err = await this.getError(response);
          throw err;
        }
        const body = await this.getResponseBody(response);
        return body;
      })();
      return { stream, promise };
    });
  }

  /**
   * @protected
   */
  getRefreshDelegate() {
    return this._conn._refreshDelegate;
  }

  /**
   * @protected
   */
  beforeSend(request: HttpRequest): void | Promise<void>;
  async beforeSend(request: HttpRequest) {
    const headers = request.headers || {};
    const { accessToken } = this._conn;
    if (accessToken) {
      const proof = await this.createProof(request);
      headers.Authorization = `${proof ? 'DPoP' : 'Bearer'} ${accessToken}`;
      if (proof) {
        headers.DPoP = proof;
      }
    }
    if (this._conn._callOptions) {
      const callOptions = [];
      for (const name of Object.keys(this._conn._callOptions)) {
        callOptions.push(`${name}=${this._conn._callOptions[name]}`);
      }
      headers['Sforce-Call-Options'] = callOptions.join(', ');
    }

    const bodySize = getBodySize(request.body, headers);

    const cannotHaveBody = ['GET', 'HEAD', 'OPTIONS'].includes(request.method);

    // Don't set content-length in browsers as it's not allowed
    const isBrowser = 'window' in globalThis || 'self' in globalThis;

    if (
      !isBrowser && // Don't set content-length in browsers as it's not allowed
      !cannotHaveBody &&
      !!request.body &&
      !('transfer-encoding' in headers) &&
      !('content-length' in headers) &&
      !!bodySize
    ) {
      this._logger.debug(
        `missing 'content-length' header, setting it to: ${bodySize}`,
      );
      headers['content-length'] = String(bodySize);
    }
    request.headers = headers;
  }

  /**
   * Create a DPoP proof of the request for the access token of the connection, when DPoP is used
   * @protected
   */
  async createProof(request: HttpRequest) {
    const { accessToken, proofNonce } = this._conn;
    const dpop = this._conn.oauth2?.dpop;
    return dpop && accessToken
      ? dpop.createProof({
          method: request.method,
          url: request.url,
          accessToken,
          nonce: proofNonce ?? undefined,
        })
      : undefined;
  }

  /**
   * Apply selected trace propagation headers from environment variables.
   * Headers are only added when not already set by the caller.
   * @protected
   */
  applyTraceContextHeaders(request: HttpRequest) {
    const traceHeaders = getPropagationHeaders(this._conn._propagators);
    if (Object.keys(traceHeaders).length === 0) return;
    const headers = request.headers || {};
    const existing = new Set(Object.keys(headers).map((k) => k.toLowerCase()));
    for (const [key, value] of Object.entries(traceHeaders)) {
      if (!existing.has(key.toLowerCase())) {
        headers[key] = value;
      }
    }
    request.headers = headers;
  }

  /**
   * Detect response content mime-type
   * @protected
   */
  getResponseContentType(response: HttpResponse): Optional<string> {
    return (
      this._responseType ||
      (response.headers && response.headers['content-type'])
    );
  }

  /**
   * @private
   */
  // eslint-disable-next-line @typescript-eslint/require-await
  async parseResponseBody(response: HttpResponse) {
    const contentType = this.getResponseContentType(response) || '';
    const parseBody = /^(text|application)\/xml(;|$)/.test(contentType)
      ? parseXML
      : /^application\/json(;|$)/.test(contentType)
      ? parseJSON
      : /^text\/csv(;|$)/.test(contentType)
      ? parseCSV
      : parseText;
    try {
      return parseBody(response.body);
    } catch (e) {
      // TODO(next major): we could throw a new "invalid response body" error instead.
      this._logger.debug(
        `Failed to parse body of content-type: ${contentType}. Error: ${
          (e as Error).message
        }`,
      );
      return response.body;
    }
  }

  /**
   * Get response body
   * @protected
   */
  async getResponseBody(response: HttpResponse) {
    if (response.statusCode === 204) {
      // No Content
      return this._noContentResponse;
    }
    const body = await this.parseResponseBody(response);
    let err;
    if (this.hasErrorInResponseBody(body)) {
      err = await this.getError(response, body);
      throw err;
    }
    if (response.statusCode === 300) {
      // Multiple Choices
      throw new HttpApiError(
        'Multiple records found',
        'MULTIPLE_CHOICES',
        body,
      );
    }
    return body;
  }

  /**
   * Detect session expiry
   * @protected
   */
  isSessionExpired(response: HttpResponse) {
    // REST API status codes: https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/api_rest/errorcodes.htm
    //
    // "401 - The session ID or OAuth token used has expired or is invalid. The response body contains the message and errorCode."
    if (response.statusCode === 401) {
      // Known list of 401 responses that shouldn't be considered as "session expired".
      //
      // These usualy come from an CA/ECA, OAuth, IP restriction change in the org that block connections, we need to skip these
      // org jsforce will enter into an infinite loop trying to get a valid token.
      const responsesToSkip = ['Connected app is not attached to Agent', 'This session is not valid for use with the REST API'];
      for (const p of responsesToSkip) {
        if (response.body.includes(p)) return false
      }

      return true
    }

    return false
  }

  /**
   * Detect an error that is not an expired session but may be fixed by one token
   * refresh. Unlike `isSessionExpired`, it triggers at most one refresh per request.
   * @protected
   */
  shouldRefreshOnce(_response: HttpResponse): boolean {
    return false;
  }

  /**
   * Detect error response
   * @protected
   */
  isErrorResponse(response: HttpResponse) {
    return response.statusCode >= 400;
  }

  /**
   * Detect error in response body
   * @protected
   */
  hasErrorInResponseBody(_body: Optional<string>) {
    return false;
  }

  /**
   * Parsing error message in response
   * @protected
   */
  parseError(body: any) {
    const errors = body;

    // XML response
    if (errors.Errors) {
      return errors.Errors.Error;
    }

    return errors;
  }

  /**
   * Get error message in response
   * @protected
   */
  async getError(response: HttpResponse, body?: any): Promise<Error> {
    let error;
    try {
      error = this.parseError(body || (await this.parseResponseBody(response)));
    } catch (e) {
    }

    if (Array.isArray(error)) {
      if (error.length === 1) {
        error = error[0];
      } else {
        return new HttpApiError(
          `Multiple errors returned.
  Check \`error.data\` for the error details`,
          'MULTIPLE_API_ERRORS',
          error,
        );
      }
    }

    error =
      typeof error === 'object' &&
      error !== null &&
      typeof error.message === 'string'
        ? error
        : {
            errorCode: `ERROR_HTTP_${response.statusCode}`,
            message: response.body,
          };

    if (response.headers['content-type'] === 'text/html') {
      this._logger.debug(`html response.body: ${response.body}`);
      return new HttpApiError(
        `HTTP response contains html content.
Check that the org exists and can be reached.

HTTP status code: ${response.statusCode}.
REST API Status Codes and Error Responses:
https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/api_rest/errorcodes.htm

See \`error.data\` for the full html response.`,
        error.errorCode,
        error.message,
      );
    }

    return error instanceof HttpApiError
      ? error
      : new HttpApiError(error.message, error.errorCode, error);
  }
}

/**
 *
 */
class HttpApiError extends Error {
  /**
   * This contains error-specific details, usually returned from the API.
   */
  data: any;
  errorCode: string;

  constructor(message: string, errorCode?: string | undefined, data?: any) {
    super(message);
    this.name = errorCode || this.name;
    this.errorCode = this.name;
    this.data = data;
  }

  /**
   * This will be removed in the next major (v4)
   *
   * @deprecated use `error.data` instead
   */
  get content() {
    return this.data;
  }
}

export default HttpApi;
export const isBrowser = 'window' in globalThis || 'self' in globalThis;
