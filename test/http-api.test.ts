import { HttpApi } from '../src/http-api';
import { SOAP } from '../src/soap';
import { Connection } from '../src/connection';
import { HttpRequest } from '../src/types';
import { Transport } from '../src/transport';
import assert from 'assert';
import xml2js from 'xml2js';
import http from 'http';
import { AddressInfo } from 'net';
import { Agent, MockAgent, errors } from 'undici';
import { HttpRequestOptions, HttpResponse } from '../src/types/common';
import { setDispatcher } from '../src/request';

const loginUrl = 'https://heaven-party-2429-dev-ed.scratch.my.salesforce.com';

let mockAgent: MockAgent;

beforeEach(() => {
  mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setDispatcher(mockAgent);
});

afterEach(async () => {
  setDispatcher();
  await mockAgent.close();
});

describe('HTTP API', () => {
  const accessToken = '1234';

  const conn = new Connection({
    accessToken,
    loginUrl,
  });

  describe('network retry', () => {
    async function fetch(req: HttpRequest, httpOpts?: HttpRequestOptions) {
      let retryCounter = 0;
      const transport = new Transport();

      const requestPromise = transport.httpRequest(req, httpOpts ?? {});
      const stream = requestPromise.stream();

      stream.on('retry', () => {
        retryCounter++;
      });

      let res: HttpResponse;
      try {
        res = await requestPromise;
      } catch (err) {
        return { res: {}, retryCounter, err };
      }
      return { res, retryCounter };
    }

    it('returns response after retry limit is reached', async () => {
      const pool = mockAgent.get(loginUrl);
      pool.intercept({ path: '/services/data/v59.0', method: 'GET' }).reply(429, JSON.stringify({
        errorCode: 'INTERNAL_SERVER_ERROR',
        message: 'Invalid AiEvaluation identifier'
      })).times(4);

      const { retryCounter,res } = await fetch({
        method: 'GET',
        url: `${loginUrl}/services/data/v59.0`,
      }, {
          retry: {
            maxRetries: 3
          }
        });
      assert.ok('body' in res)
      assert.equal(res.body, '{"errorCode":"INTERNAL_SERVER_ERROR","message":"Invalid AiEvaluation identifier"}')
      assert.ok(retryCounter === 3);
    })

    it('retries on specified status code', async () => {
      const attempts = 2;
      const pool = mockAgent.get(loginUrl);
      pool.intercept({ path: '/services/data/v59.0', method: 'GET' }).reply(429).times(attempts);
      pool.intercept({ path: '/services/data/v59.0', method: 'GET' }).reply(200, JSON.stringify({ success: true }));

      const { retryCounter } = await fetch({
        method: 'GET',
        url: `${loginUrl}/services/data/v59.0`,
      });
      assert.ok(retryCounter === attempts);
    });

    it('does not retry on unsupported status codes', async () => {
      const pool = mockAgent.get(loginUrl);
      pool.intercept({ path: '/services/data/v60.0', method: 'GET' }).reply(404);

      const { retryCounter } = await fetch({
        method: 'GET',
        url: `${loginUrl}/services/data/v60.0`,
      });
      assert.ok(retryCounter === 0);
    });

    it('retries on socket error until it succeeds', async () => {
      const attempts = 2;
      const pool = mockAgent.get(loginUrl);
      pool.intercept({ path: '/services/data/v59.0', method: 'GET' }).replyWithError(Object.assign(new Error('ECONNRESET'), {code: 'ECONNRESET'})).times(attempts);
      pool.intercept({ path: '/services/data/v59.0', method: 'GET' }).reply(200, JSON.stringify({ success: true }));

      const { retryCounter } = await fetch({
        method: 'GET',
        url: `${loginUrl}/services/data/v59.0`,
      });
      assert.ok(retryCounter === attempts);
    });

    it('stops retries after max is reached', async () => {
      const pool = mockAgent.get(loginUrl);
      pool.intercept({ path: '/services/data/v59.0', method: 'GET' }).replyWithError(Object.assign(new Error('ECONNRESET'), {code: 'ECONNRESET'})).times(6);

      const { retryCounter, err } = await fetch(
        {
          method: 'GET',
          url: `${loginUrl}/services/data/v59.0`,
        },
        {
          retry: {
            maxRetries: 5,
          },
        },
      );
      assert.ok(retryCounter === 5);
      assert.ok(err instanceof Error);
    });

    it('retries when the server closes the connection ("other side closed")', async () => {
      const pool = mockAgent.get(loginUrl);
      pool.intercept({ path: '/services/data/v59.0', method: 'GET' }).replyWithError(new errors.SocketError('other side closed'));
      pool.intercept({ path: '/services/data/v59.0', method: 'GET' }).reply(200, JSON.stringify({ success: true }));

      const { retryCounter, err } = await fetch({
        method: 'GET',
        url: `${loginUrl}/services/data/v59.0`,
      });
      assert.ifError(err);
      assert.ok(retryCounter === 1);
    });

    it('does not retry a socket error when UND_ERR_SOCKET is not in the error codes', async () => {
      const pool = mockAgent.get(loginUrl);
      pool.intercept({ path: '/services/data/v59.0', method: 'GET' }).replyWithError(new errors.SocketError('other side closed'));

      const { retryCounter, err } = await fetch(
        {
          method: 'GET',
          url: `${loginUrl}/services/data/v59.0`,
        },
        {
          retry: {
            errorCodes: ['ECONNRESET'],
          },
        },
      );
      assert.ok(err instanceof Error);
      assert.ok(retryCounter === 0);
    });

    it('retries when a real server closes the connection before responding', async () => {
      let requests = 0;
      const server = http.createServer((req, res) => {
        requests++;
        if (requests === 1) {
          // Close our side of the connection without sending a response.
          req.socket.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const agent = new Agent();
      setDispatcher(agent);

      try {
        const { port } = server.address() as AddressInfo;
        const { res, retryCounter, err } = await fetch({
          method: 'GET',
          url: `http://127.0.0.1:${port}/services/data/v59.0`,
        });
        assert.ifError(err);
        assert.ok('body' in res);
        assert.equal(res.body, JSON.stringify({ success: true }));
        assert.ok(retryCounter === 1);
        assert.ok(requests === 2);
      } finally {
        await agent.close();
        await new Promise((resolve) => server.close(resolve));
      }
    });

    it('retries only on specified methods', async () => {
      const pool = mockAgent.get(loginUrl);
      pool.intercept({ path: '/services/data/v59.0/limits', method: 'GET' }).replyWithError(new Error('ECONNRESET'));

      const { retryCounter } = await fetch(
        {
          method: 'GET',
          url: `${loginUrl}/services/data/v59.0/limits`,
        },
        {
          retry: {
            methods: ['DELETE'],
          },
        },
      );
      assert.ok(retryCounter === 0);
    });

    it('retries only on specified errors', async () => {
      const pool = mockAgent.get(loginUrl);
      pool.intercept({ path: '/services/data/v59.0/limits', method: 'GET' }).replyWithError(new Error('ECONNRESET'));

      const { retryCounter } = await fetch(
        {
          method: 'GET',
          url: `${loginUrl}/services/data/v59.0/limits`,
        },
        {
          retry: {
            errorCodes: ['ECONNREFUSED'],
          },
        },
      );
      assert.ok(retryCounter === 0);
    });

    it('does not retry on unsupported errors', async () => {
      const pool = mockAgent.get(loginUrl);
      pool.intercept({ path: '/services/data/v59.0/limits', method: 'GET' }).replyWithError(new Error('UNKNOWN_ERROR'));

      const { retryCounter } = await fetch({
        method: 'GET',
        url: `${loginUrl}/services/data/v59.0/limits`,
      });
      assert.ok(retryCounter === 0);
    });

    it('should retry only 2 times on 420 response', async () => {
      const pool = mockAgent.get(loginUrl);
      pool.intercept({ path: '/services/data/v59.0', method: 'GET' }).reply(420, JSON.stringify({ error: "We've hit a snag" })).times(3);

      const { retryCounter } = await fetch({
        method: 'GET',
        url: `${loginUrl}/services/data/v59.0`,
      });
      assert.ok(retryCounter === 2);
    });

    it('does not retry on unsupported methods', async () => {
      const pool = mockAgent.get(loginUrl);
      pool.intercept({ path: '/services/data/v59.0', method: 'POST' }).replyWithError(new Error('ECONNRESET'));

      const { retryCounter } = await fetch({
        method: 'POST',
        url: `${loginUrl}/services/data/v59.0`,
        body: 'body',
      });

      assert.ok(retryCounter === 0);
    });

    it('does not retry cancelled requests', async () => {
      const pool = mockAgent.get(loginUrl);
      pool.intercept({ path: '/services/data/v60.0', method: 'GET' }).reply(200, JSON.stringify({ success: true })).delay(5000);

      const { retryCounter } = await fetch(
        {
          method: 'GET',
          url: `${loginUrl}/services/data/v60.0`,
        },
        {
          timeout: 1,
        },
      );
      assert.ok(retryCounter === 0);
    });

    it('throws after 5 seconds timeout', async () => {
      const pool = mockAgent.get(loginUrl);
      pool.intercept({ path: '/services/data/v59.0', method: 'GET' }).reply(200, JSON.stringify({ success: true })).delay(7000);

      const { err } = await fetch(
        {
          method: 'GET',
          url: `${loginUrl}/services/data/v59.0`,
        },
        {
          timeout: 5000,
        },
      );

      assert.ok(err instanceof DOMException);
      assert.ok(err.name === 'AbortError' || err.message.includes('aborted'));
    });
  });

  describe('headers', () => {
    it('sets `Authorization` header', async () => {
      let testPassed = false;

      const httpApi = new HttpApi(conn, {});

      httpApi.on('request', (req: HttpRequest) => {
        assert.ok(req?.headers?.['Authorization'] === `Bearer ${accessToken}`);
        testPassed = true;
      });

      const pool = mockAgent.get(loginUrl);
      pool.intercept({ path: '/services/data/v59.0', method: 'GET' }).reply(200, JSON.stringify({}));

      await httpApi.request({
        method: 'GET',
        url: `${loginUrl}/services/data/v59.0`,
      });
      assert.ok(testPassed);
    });

    it('sets `Call Options` header', async () => {
      const conn = new Connection({
        accessToken,
        loginUrl,
        callOptions: {
          client: 'caseSensitiveToken',
          defaultNamespace: 'battle',
        },
      });

      const httpApi = new HttpApi(conn, {});

      let testPassed = false;

      httpApi.on('request', (req: HttpRequest) => {
        assert.equal(
          req?.headers?.['Sforce-Call-Options'],
          'client=caseSensitiveToken, defaultNamespace=battle',
        );
        testPassed = true;
      });

      const pool = mockAgent.get(loginUrl);
      pool.intercept({ path: '/services/data/v59.0', method: 'GET' }).reply(200, JSON.stringify({}));

      await httpApi.request({
        method: 'GET',
        url: `${loginUrl}/services/data/v59.0`,
      });
      assert.ok(testPassed);
    });

    it('sets `Content-Length` header', async () => {
      let testPassed = false;

      const httpApi = new HttpApi(conn, {});

      httpApi.on('request', (req: HttpRequest) => {
        assert.equal(req?.headers?.['content-length'], '19');
        testPassed = true;
      });

      const pool = mockAgent.get(loginUrl);
      pool.intercept({ path: '/services/data/v59.0/sobjects/Account', method: 'POST' }).reply(200, JSON.stringify({}));

      await httpApi.request({
        method: 'POST',
        body: JSON.stringify({
          Name: 'John Doe',
        }),
        url: `${loginUrl}/services/data/v59.0/sobjects/Account`,
      });
      assert.ok(testPassed);
    });

    describe('W3C trace context', () => {
      afterEach(() => {
        delete process.env.TRACEPARENT;
        delete process.env.TRACESTATE;
        delete process.env.BAGGAGE;
        delete process.env.B3;
        delete process.env.X_B3_TRACEID;
        delete process.env.X_B3_SPANID;
        delete process.env.X_B3_SAMPLED;
        delete process.env.X_B3_FLAGS;
      });

      const createTraceContextConnection = () =>
        new Connection({
          loginUrl,
          accessToken,
          propagators: ['tracecontext'],
        });

      it('forwards valid TRACEPARENT as a header', async () => {
        process.env.TRACEPARENT = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
        let testPassed = false;
        const httpApi = new HttpApi(createTraceContextConnection(), {});
        httpApi.on('request', (req: HttpRequest) => {
          assert.equal(req?.headers?.['traceparent'], '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01');
          testPassed = true;
        });
        const pool = mockAgent.get(loginUrl);
        pool.intercept({ path: '/services/data/v59.0', method: 'GET' }).reply(200, JSON.stringify({}));
        await httpApi.request({ method: 'GET', url: `${loginUrl}/services/data/v59.0` });
        assert.ok(testPassed);
      });

      it('forwards TRACESTATE but not BAGGAGE when present', async () => {
        process.env.TRACEPARENT = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
        process.env.TRACESTATE = 'congo=t61rcWkgMzE';
        process.env.BAGGAGE = 'client=coding-agent-platform';
        let testPassed = false;
        const httpApi = new HttpApi(createTraceContextConnection(), {});
        httpApi.on('request', (req: HttpRequest) => {
          assert.equal(req?.headers?.['tracestate'], 'congo=t61rcWkgMzE');
          assert.equal(req?.headers?.['baggage'], undefined);
          testPassed = true;
        });
        const pool = mockAgent.get(loginUrl);
        pool.intercept({ path: '/services/data/v59.0', method: 'GET' }).reply(200, JSON.stringify({}));
        await httpApi.request({ method: 'GET', url: `${loginUrl}/services/data/v59.0` });
        assert.ok(testPassed);
      });

      it('truncates TRACESTATE at whole members within the W3C limit', async () => {
        process.env.TRACEPARENT = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
        const first = `first=${'a'.repeat(250)}`;
        const second = `second=${'b'.repeat(250)}`;
        const third = `third=${'c'.repeat(250)}`;
        process.env.TRACESTATE = `${first},${second},${third}`;
        let testPassed = false;
        const httpApi = new HttpApi(createTraceContextConnection(), {});
        httpApi.on('request', (req: HttpRequest) => {
          assert.equal(req?.headers?.['tracestate'], first);
          testPassed = true;
        });
        const pool = mockAgent.get(loginUrl);
        pool.intercept({ path: '/services/data/v59.0', method: 'GET' }).reply(200, JSON.stringify({}));
        await httpApi.request({ method: 'GET', url: `${loginUrl}/services/data/v59.0` });
        assert.ok(testPassed);
      });

      it('omits an oversized TRACESTATE member', async () => {
        process.env.TRACEPARENT = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
        process.env.TRACESTATE = `vendor=${'a'.repeat(513)}`;
        let testPassed = false;
        const httpApi = new HttpApi(createTraceContextConnection(), {});
        httpApi.on('request', (req: HttpRequest) => {
          assert.equal(req?.headers?.['tracestate'], undefined);
          testPassed = true;
        });
        const pool = mockAgent.get(loginUrl);
        pool.intercept({ path: '/services/data/v59.0', method: 'GET' }).reply(200, JSON.stringify({}));
        await httpApi.request({ method: 'GET', url: `${loginUrl}/services/data/v59.0` });
        assert.ok(testPassed);
      });

      it('does not include trace headers when env vars are absent', async () => {
        let testPassed = false;
        const httpApi = new HttpApi(createTraceContextConnection(), {});
        httpApi.on('request', (req: HttpRequest) => {
          assert.equal(req?.headers?.['traceparent'], undefined);
          assert.equal(req?.headers?.['tracestate'], undefined);
          assert.equal(req?.headers?.['baggage'], undefined);
          testPassed = true;
        });
        const pool = mockAgent.get(loginUrl);
        pool.intercept({ path: '/services/data/v59.0', method: 'GET' }).reply(200, JSON.stringify({}));
        await httpApi.request({ method: 'GET', url: `${loginUrl}/services/data/v59.0` });
        assert.ok(testPassed);
      });

      it('does not include trace headers unless the connection opts in', async () => {
        process.env.TRACEPARENT = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
        process.env.TRACESTATE = 'congo=t61rcWkgMzE';
        process.env.BAGGAGE = 'client=coding-agent-platform';
        let testPassed = false;
        const httpApi = new HttpApi(conn, {});
        httpApi.on('request', (req: HttpRequest) => {
          assert.equal(req?.headers?.['traceparent'], undefined);
          assert.equal(req?.headers?.['tracestate'], undefined);
          assert.equal(req?.headers?.['baggage'], undefined);
          testPassed = true;
        });
        const pool = mockAgent.get(loginUrl);
        pool.intercept({ path: '/services/data/v59.0', method: 'GET' }).reply(200, JSON.stringify({}));
        await httpApi.request({ method: 'GET', url: `${loginUrl}/services/data/v59.0` });
        assert.ok(testPassed);
      });

      it('does not include trace headers when the connection opts out', async () => {
        process.env.TRACEPARENT = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
        let testPassed = false;
        const httpApi = new HttpApi(
          new Connection({
            loginUrl,
            accessToken,
            propagators: ['none'],
          }),
          {},
        );
        httpApi.on('request', (req: HttpRequest) => {
          assert.equal(req?.headers?.['traceparent'], undefined);
          testPassed = true;
        });
        const pool = mockAgent.get(loginUrl);
        pool.intercept({ path: '/services/data/v59.0', method: 'GET' }).reply(200, JSON.stringify({}));
        await httpApi.request({ method: 'GET', url: `${loginUrl}/services/data/v59.0` });
        assert.ok(testPassed);
      });

      it('rejects invalid TRACEPARENT', async () => {
        process.env.TRACEPARENT = 'not-valid';
        let testPassed = false;
        const httpApi = new HttpApi(createTraceContextConnection(), {});
        httpApi.on('request', (req: HttpRequest) => {
          assert.equal(req?.headers?.['traceparent'], undefined);
          testPassed = true;
        });
        const pool = mockAgent.get(loginUrl);
        pool.intercept({ path: '/services/data/v59.0', method: 'GET' }).reply(200, JSON.stringify({}));
        await httpApi.request({ method: 'GET', url: `${loginUrl}/services/data/v59.0` });
        assert.ok(testPassed);
      });

      it('rejects version ff (case-insensitive)', async () => {
        process.env.TRACEPARENT = 'FF-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
        let testPassed = false;
        const httpApi = new HttpApi(createTraceContextConnection(), {});
        httpApi.on('request', (req: HttpRequest) => {
          assert.equal(req?.headers?.['traceparent'], undefined);
          testPassed = true;
        });
        const pool = mockAgent.get(loginUrl);
        pool.intercept({ path: '/services/data/v59.0', method: 'GET' }).reply(200, JSON.stringify({}));
        await httpApi.request({ method: 'GET', url: `${loginUrl}/services/data/v59.0` });
        assert.ok(testPassed);
      });

      it('rejects all-zero trace-id', async () => {
        process.env.TRACEPARENT = '00-00000000000000000000000000000000-b7ad6b7169203331-01';
        let testPassed = false;
        const httpApi = new HttpApi(createTraceContextConnection(), {});
        httpApi.on('request', (req: HttpRequest) => {
          assert.equal(req?.headers?.['traceparent'], undefined);
          testPassed = true;
        });
        const pool = mockAgent.get(loginUrl);
        pool.intercept({ path: '/services/data/v59.0', method: 'GET' }).reply(200, JSON.stringify({}));
        await httpApi.request({ method: 'GET', url: `${loginUrl}/services/data/v59.0` });
        assert.ok(testPassed);
      });

      it('normalizes traceparent to lowercase', async () => {
        process.env.TRACEPARENT = '00-0AF7651916CD43DD8448EB211C80319C-B7AD6B7169203331-01';
        let testPassed = false;
        const httpApi = new HttpApi(createTraceContextConnection(), {});
        httpApi.on('request', (req: HttpRequest) => {
          assert.equal(req?.headers?.['traceparent'], '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01');
          testPassed = true;
        });
        const pool = mockAgent.get(loginUrl);
        pool.intercept({ path: '/services/data/v59.0', method: 'GET' }).reply(200, JSON.stringify({}));
        await httpApi.request({ method: 'GET', url: `${loginUrl}/services/data/v59.0` });
        assert.ok(testPassed);
      });

      it('rejects TRACESTATE with control characters', async () => {
        process.env.TRACEPARENT = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
        process.env.TRACESTATE = 'evil\r\nX-Injected: true';
        let testPassed = false;
        const httpApi = new HttpApi(createTraceContextConnection(), {});
        httpApi.on('request', (req: HttpRequest) => {
          assert.equal(req?.headers?.['traceparent'], '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01');
          assert.equal(req?.headers?.['tracestate'], undefined);
          testPassed = true;
        });
        const pool = mockAgent.get(loginUrl);
        pool.intercept({ path: '/services/data/v59.0', method: 'GET' }).reply(200, JSON.stringify({}));
        await httpApi.request({ method: 'GET', url: `${loginUrl}/services/data/v59.0` });
        assert.ok(testPassed);
      });

      it('does not override caller-supplied trace headers', async () => {
        process.env.TRACEPARENT = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
        let testPassed = false;
        const httpApi = new HttpApi(createTraceContextConnection(), {});
        httpApi.on('request', (req: HttpRequest) => {
          assert.equal(req?.headers?.['traceparent'], 'custom-value');
          testPassed = true;
        });
        const pool = mockAgent.get(loginUrl);
        pool.intercept({ path: '/services/data/v59.0', method: 'GET' }).reply(200, JSON.stringify({}));
        await httpApi.request({ method: 'GET', url: `${loginUrl}/services/data/v59.0`, headers: { traceparent: 'custom-value' } });
        assert.ok(testPassed);
      });

      it('does not override caller-supplied trace headers with different casing', async () => {
        process.env.TRACEPARENT = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
        let testPassed = false;
        const httpApi = new HttpApi(createTraceContextConnection(), {});
        httpApi.on('request', (req: HttpRequest) => {
          assert.equal(req?.headers?.['Traceparent'], 'custom-value');
          assert.equal(Object.keys(req?.headers ?? {}).filter(k => k.toLowerCase() === 'traceparent').length, 1);
          testPassed = true;
        });
        const pool = mockAgent.get(loginUrl);
        pool.intercept({ path: '/services/data/v59.0', method: 'GET' }).reply(200, JSON.stringify({}));
        await httpApi.request({ method: 'GET', url: `${loginUrl}/services/data/v59.0`, headers: { Traceparent: 'custom-value' } });
        assert.ok(testPassed);
      });

      it('trims whitespace from TRACEPARENT env var', async () => {
        process.env.TRACEPARENT = '  00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01  ';
        let testPassed = false;
        const httpApi = new HttpApi(createTraceContextConnection(), {});
        httpApi.on('request', (req: HttpRequest) => {
          assert.equal(req?.headers?.['traceparent'], '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01');
          testPassed = true;
        });
        const pool = mockAgent.get(loginUrl);
        pool.intercept({ path: '/services/data/v59.0', method: 'GET' }).reply(200, JSON.stringify({}));
        await httpApi.request({ method: 'GET', url: `${loginUrl}/services/data/v59.0` });
        assert.ok(testPassed);
      });

      it('forwards B3 single-header context from B3', async () => {
        process.env.B3 = '0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-d';
        let testPassed = false;
        const httpApi = new HttpApi(new Connection({ loginUrl, accessToken, propagators: ['b3'] }), {});
        httpApi.on('request', (req: HttpRequest) => {
          assert.equal(req?.headers?.b3, process.env.B3);
          testPassed = true;
        });
        const pool = mockAgent.get(loginUrl);
        pool.intercept({ path: '/services/data/v59.0', method: 'GET' }).reply(200, JSON.stringify({}));
        await httpApi.request({ method: 'GET', url: `${loginUrl}/services/data/v59.0` });
        assert.ok(testPassed);
      });

      it('forwards B3 multi-header context when configured', async () => {
        process.env.X_B3_TRACEID = '0af7651916cd43dd8448eb211c80319c';
        process.env.X_B3_SPANID = 'b7ad6b7169203331';
        process.env.X_B3_SAMPLED = '1';
        let testPassed = false;
        const httpApi = new HttpApi(new Connection({ loginUrl, accessToken, propagators: ['b3multi'] }), {});
        httpApi.on('request', (req: HttpRequest) => {
          assert.equal(req?.headers?.['X-B3-TraceId'], process.env.X_B3_TRACEID);
          assert.equal(req?.headers?.['X-B3-SpanId'], process.env.X_B3_SPANID);
          assert.equal(req?.headers?.['X-B3-Sampled'], '1');
          testPassed = true;
        });
        const pool = mockAgent.get(loginUrl);
        pool.intercept({ path: '/services/data/v59.0', method: 'GET' }).reply(200, JSON.stringify({}));
        await httpApi.request({ method: 'GET', url: `${loginUrl}/services/data/v59.0` });
        assert.ok(testPassed);
      });

      it('prefers B3 single-header context over B3 multi-header context', async () => {
        process.env.B3 = '0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-1';
        process.env.X_B3_TRACEID = '463ac35c9f6413ad48485a3953bb6124';
        process.env.X_B3_SPANID = 'a2fb4a1d1a96d312';
        let testPassed = false;
        const httpApi = new HttpApi(new Connection({ loginUrl, accessToken, propagators: ['b3multi'] }), {});
        httpApi.on('request', (req: HttpRequest) => {
          assert.equal(req?.headers?.['X-B3-TraceId'], '0af7651916cd43dd8448eb211c80319c');
          assert.equal(req?.headers?.['X-B3-SpanId'], 'b7ad6b7169203331');
          testPassed = true;
        });
        const pool = mockAgent.get(loginUrl);
        pool.intercept({ path: '/services/data/v59.0', method: 'GET' }).reply(200, JSON.stringify({}));
        await httpApi.request({ method: 'GET', url: `${loginUrl}/services/data/v59.0` });
        assert.ok(testPassed);
      });

      it('falls back to B3 multi-header context when B3 is invalid', async () => {
        process.env.B3 = 'garbage';
        process.env.X_B3_TRACEID = '0af7651916cd43dd8448eb211c80319c';
        process.env.X_B3_SPANID = 'b7ad6b7169203331';
        process.env.X_B3_SAMPLED = '1';
        let testPassed = false;
        const httpApi = new HttpApi(new Connection({ loginUrl, accessToken, propagators: ['b3'] }), {});
        httpApi.on('request', (req: HttpRequest) => {
          assert.equal(req?.headers?.b3, '0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-1');
          testPassed = true;
        });
        const pool = mockAgent.get(loginUrl);
        pool.intercept({ path: '/services/data/v59.0', method: 'GET' }).reply(200, JSON.stringify({}));
        await httpApi.request({ method: 'GET', url: `${loginUrl}/services/data/v59.0` });
        assert.ok(testPassed);
      });

      it('forwards both W3C and B3 when configured', async () => {
        process.env.TRACEPARENT = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
        process.env.B3 = '0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-1';
        let testPassed = false;
        const httpApi = new HttpApi(new Connection({ loginUrl, accessToken, propagators: ['tracecontext', 'b3'] }), {});
        httpApi.on('request', (req: HttpRequest) => {
          assert.equal(req?.headers?.traceparent, process.env.TRACEPARENT);
          assert.equal(req?.headers?.b3, process.env.B3);
          testPassed = true;
        });
        const pool = mockAgent.get(loginUrl);
        pool.intercept({ path: '/services/data/v59.0', method: 'GET' }).reply(200, JSON.stringify({}));
        await httpApi.request({ method: 'GET', url: `${loginUrl}/services/data/v59.0` });
        assert.ok(testPassed);
      });

      it('does not forward any format when propagators includes none', async () => {
        process.env.TRACEPARENT = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
        process.env.B3 = '0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-1';
        let testPassed = false;
        const httpApi = new HttpApi(new Connection({ loginUrl, accessToken, propagators: ['tracecontext', 'b3', 'none'] }), {});
        httpApi.on('request', (req: HttpRequest) => {
          assert.equal(req?.headers?.traceparent, undefined);
          assert.equal(req?.headers?.b3, undefined);
          testPassed = true;
        });
        const pool = mockAgent.get(loginUrl);
        pool.intercept({ path: '/services/data/v59.0', method: 'GET' }).reply(200, JSON.stringify({}));
        await httpApi.request({ method: 'GET', url: `${loginUrl}/services/data/v59.0` });
        assert.ok(testPassed);
      });

      it('rejects an unsupported propagator', () => {
        assert.throws(
          () => new Connection({ loginUrl, accessToken, propagators: ['tracecontex' as 'tracecontext'] }),
          /Unsupported trace propagator: tracecontex/
        );
      });

    });

    it('does not set `Content-Length` when `Transfer-Encoding` header is set', async () => {
      let testPassed = false;

      const httpApi = new HttpApi(conn, {});

      httpApi.on('request', (req: HttpRequest) => {
        assert.equal(req?.headers?.['content-length'], undefined);
        testPassed = true;
      });

      const pool = mockAgent.get(loginUrl);
      pool.intercept({ path: '/services/data/v59.0/sobjects/Account', method: 'POST' }).reply(200, JSON.stringify({}));

      await httpApi.request({
        method: 'POST',
        headers: {
          'transfer-encoding': 'chunked',
        },
        body: JSON.stringify({
          Name: 'John Doe',
        }),
        url: `${loginUrl}/services/data/v59.0/sobjects/Account`,
      });
      assert.ok(testPassed);
    });
  });

  describe('session refresh', () => {
    it('refreshes expired session', async () => {
      const conn = new Connection({
        loginUrl,
        accessToken: 'invalid_token',
        refreshFn: (_c, callback) => {
          setTimeout(() => callback(null, 'refreshed_token'), 200);
        },
      });

      const httpApi = new HttpApi(conn, {});

      let testPassed = false;
      let firstRoundTrip = true;

      httpApi.on('request', (req: HttpRequest) => {
        if (firstRoundTrip) {
          assert.equal(req?.headers?.['Authorization'], 'Bearer invalid_token');
          firstRoundTrip = false;
        } else {
          assert.equal(
            req?.headers?.['Authorization'],
            'Bearer refreshed_token',
          );
          testPassed = true;
        }
      });

      const pool = mockAgent.get(loginUrl);
      pool.intercept({ path: '/services/data/v59.0', method: 'GET' }).reply(401);
      pool.intercept({ path: '/services/data/v59.0', method: 'GET' }).reply(200);

      await httpApi.request({
        method: 'GET',
        url: `${loginUrl}/services/data/v59.0`,
      });
      assert.ok(testPassed);
    });

    it('does not refresh session when response contains "This session is not valid for use with the REST API"', async () => {
      let refreshCalled = false;
      const conn = new Connection({
        loginUrl,
        accessToken: 'invalid_token',
        refreshFn: (_c, callback) => {
          refreshCalled = true;
          setTimeout(() => callback(null, 'refreshed_token'), 200);
        },
      });

      const httpApi = new HttpApi(conn, {});

      let requestCount = 0;
      httpApi.on('request', (req: HttpRequest) => {
        requestCount++;
        assert.equal(req?.headers?.['Authorization'], 'Bearer invalid_token');
      });

      const errorBody = JSON.stringify({
        errorCode: 'INVALID_SESSION_ID',
        message: 'This session is not valid for use with the REST API',
      });

      const pool = mockAgent.get(loginUrl);
      pool.intercept({ path: '/services/data/v59.0', method: 'GET' }).reply(401, errorBody, {
        headers: { 'content-type': 'application/json' },
      });

      await assert.rejects(
        async () => {
          await httpApi.request({
            method: 'GET',
            url: `${loginUrl}/services/data/v59.0`,
          });
        },
        {
          errorCode: 'INVALID_SESSION_ID',
        },
      );

      assert.ok(!refreshCalled, 'Refresh function should not be called');
      assert.equal(requestCount, 1, 'Should only make one request');
    });
  });

  describe('error handling', () => {
    it('JSON response', async () => {
      const conn = new Connection({
        accessToken,
        loginUrl,
      });

      const httpApi = new HttpApi(conn, {});

      const missingRequiredFieldErr = [
        {
          message: 'Required fields are missing: [Name]',
          errorCode: 'REQUIRED_FIELD_MISSING',
          fields: ['Name'],
        },
      ];

      const pool = mockAgent.get(loginUrl);
      pool.intercept({ path: '/services/data/v59.0', method: 'POST' }).reply(400, JSON.stringify(missingRequiredFieldErr), {
        headers: { 'content-type': 'application/json' },
      });

      await assert.rejects(
        async () => {
          await httpApi.request({
            method: 'POST',
            body: JSON.stringify({
              Description: 'Accountant',
            }),
            url: `${loginUrl}/services/data/v59.0`,
          });
        },
        {
          errorCode: missingRequiredFieldErr[0].errorCode,
          message: missingRequiredFieldErr[0].message,
          content: {...missingRequiredFieldErr[0]}
        },
      );
    });

    it('XML response', async () => {
      const conn = new Connection({
        accessToken,
        loginUrl,
      });

      const httpApi = new HttpApi(conn, {});

      const xmlErr = `
<?xml version="1.0" encoding="UTF-8"?>
<Errors>
	<Error>
		<errorCode>NOT_FOUND</errorCode>
		<message>The requested resource does not exist</message>
	</Error>
</Errors>`;

      const pool = mockAgent.get(loginUrl);
      pool.intercept({ path: '/services/data/v59.0/sobjects/Broker__c/a008N0000032UmoQAA', method: 'GET' }).reply(400, xmlErr, {
        headers: { 'content-type': 'application/xml' },
      });

      await assert.rejects(
        async () => {
          await httpApi.request({
            method: 'GET',
            url: `${loginUrl}/services/data/v59.0/sobjects/Broker__c/a008N0000032UmoQAA`,
          });
        },
        {
          errorCode: 'NOT_FOUND',
          message: 'The requested resource does not exist',
        },
      );
    });

    it('HTML response', async () => {
      const conn = new Connection({
        accessToken,
        loginUrl,
      });

      const httpApi = new HttpApi(conn, {});

      const htmlErr = `
<!DOCTYPE HTML>
<html lang=en-US>
<head>
<meta charset=UTF-8>
<title>Error Page</title>
</head>
<body>
    <p>Error</p>
</body>
</html>
`;

      const pool = mockAgent.get(loginUrl);
      pool.intercept({ path: '/services/data/v59.0/sobjects/Broker__c/a008N0000032UmoQAA', method: 'GET' }).reply(404, htmlErr, {
        headers: { 'content-type': 'text/html' },
      });

      await assert.rejects(
        async () => {
          await httpApi.request({
            method: 'GET',
            url: `${loginUrl}/services/data/v59.0/sobjects/Broker__c/a008N0000032UmoQAA`,
          });
        },
        {
          errorCode: 'ERROR_HTTP_404',
          message: `HTTP response contains html content.
Check that the org exists and can be reached.

HTTP status code: 404.
REST API Status Codes and Error Responses:
https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/api_rest/errorcodes.htm

See \`error.data\` for the full html response.`,
        },
      );
    });

    it('returns `noContentResponse` on 204', async () => {
      const conn = new Connection({
        accessToken,
        loginUrl,
      });

      const noContentResponse = {
        id: 'a008N0000032UmoQAA ',
        success: true,
        errors: [],
      };

      const httpApi = new HttpApi(conn, {
        noContentResponse,
      });

      const pool = mockAgent.get(loginUrl);
      pool.intercept({ path: '/services/data/v59.0/sobjects/Broker__c/a008N0000032UmoQAA', method: 'DELETE' }).reply(204);

      const body = await httpApi.request({
        method: 'DELETE',
        url: `${loginUrl}/services/data/v59.0/sobjects/Broker__c/a008N0000032UmoQAA`,
      });

      assert.deepEqual(body, noContentResponse);
    });

    it('JSON: handle multiple errors', async () => {
      const conn = new Connection({
        accessToken,
        loginUrl,
      });

      const httpApi = new HttpApi(conn, {});

      const errors = [
        {
          message: 'no ACME accounts',
          errorCode: 'FIELD_CUSTOM_VALIDATION_EXCEPTION',
          fields: [],
        },
        {
          message: 'no 123 phone',
          errorCode: 'FIELD_CUSTOM_VALIDATION_EXCEPTION',
          fields: [],
        }
      ];

      const pool = mockAgent.get(loginUrl);
      pool.intercept({ path: '/services/data/v59.0', method: 'POST' }).reply(400, JSON.stringify(errors), {
        headers: { 'content-type': 'application/json' },
      });

      await assert.rejects(
        async () => {
          await httpApi.request({
            method: 'POST',
            body: JSON.stringify({
              Description: 'Accountant',
            }),
            url: `${loginUrl}/services/data/v59.0`,
          });
        },
        {
          errorCode: 'MULTIPLE_API_ERRORS',
          content: errors,
        },
      );
    })


  });
});

describe('SOAP API', () => {
  async function parseXML(str: string) {
    return xml2js.parseStringPromise(str, { explicitArray: false });
  }

  describe('headers', () => {
    it('sets required HTTP headers', async () => {
      let testPassed = false;

      const conn = new Connection({
        loginUrl,
        accessToken: 'access_token',
      });

      const soapApi = new SOAP(conn, {
        xmlns: 'urn:partner.soap.sforce.com',
        endpointUrl: `${loginUrl}/services/Soap/u/59`,
      });

      soapApi.on('request', (req: HttpRequest) => {
        assert.equal(req?.headers?.['Content-Type'], 'text/xml');
        assert.equal(req?.headers?.['SOAPAction'], '""');
        testPassed = true;
      });

      const pool = mockAgent.get(loginUrl);
      pool.intercept({ path: '/services/Soap/u/59', method: 'POST' }).reply(200);

      await soapApi.invoke('describeMetadata', {
        asOfVersion: '59.0',
      });

      assert.ok(testPassed);
    });

    it('sets SOAP "Session" header', async () => {
      let testPassed = false;

      const conn = new Connection({
        loginUrl,
        accessToken: 'access_token',
      });

      const soapApi = new SOAP(conn, {
        xmlns: 'urn:partner.soap.sforce.com',
        endpointUrl: `${loginUrl}/services/Soap/u/59`,
      });

      soapApi.on('request', async (req: HttpRequest) => {
        const parsedBody = await parseXML(req.body as string);
        assert.deepEqual(
          parsedBody['soapenv:Envelope']['soapenv:Header']['SessionHeader'],
          { sessionId: conn.accessToken },
        );
        testPassed = true;
      });

      const pool = mockAgent.get(loginUrl);
      pool.intercept({ path: '/services/Soap/u/59', method: 'POST' }).reply(200);

      await soapApi.invoke('describeMetadata', {
        asOfVersion: '59.0',
      });

      assert.ok(testPassed);
    });

    it('forwards W3C trace context headers on SOAP requests', async () => {
      process.env.TRACEPARENT = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
      process.env.TRACESTATE = 'congo=t61rcWkgMzE';
      process.env.BAGGAGE = 'client=coding-agent-platform';
      let testPassed = false;

      const conn = new Connection({
        loginUrl,
        accessToken: 'access_token',
        propagators: ['tracecontext'],
      });

      const soapApi = new SOAP(conn, {
        xmlns: 'urn:partner.soap.sforce.com',
        endpointUrl: `${loginUrl}/services/Soap/u/59`,
      });

      soapApi.on('request', (req: HttpRequest) => {
        assert.equal(req?.headers?.['traceparent'], '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01');
        assert.equal(req?.headers?.['tracestate'], 'congo=t61rcWkgMzE');
        assert.equal(req?.headers?.['baggage'], undefined);
        testPassed = true;
      });

      const pool = mockAgent.get(loginUrl);
      pool.intercept({ path: '/services/Soap/u/59', method: 'POST' }).reply(200);

      await soapApi.invoke('describeMetadata', { asOfVersion: '59.0' });

      delete process.env.TRACEPARENT;
      delete process.env.TRACESTATE;
      delete process.env.BAGGAGE;
      assert.ok(testPassed);
    });

    it('sets SOAP "Call options" header', async () => {
      let testPassed = false;

      const conn = new Connection({
        loginUrl,
        accessToken: 'access_token',
        callOptions: {
          client: 'caseSensitiveToken',
          defaultNamespace: 'battle',
        },
      });

      const soapApi = new SOAP(conn, {
        xmlns: 'urn:partner.soap.sforce.com',
        endpointUrl: `${loginUrl}/services/Soap/u/59`,
      });

      soapApi.on('request', async (req: HttpRequest) => {
        const parsedBody = await parseXML(req.body as string);
        assert.deepEqual(
          parsedBody['soapenv:Envelope']['soapenv:Header']['CallOptions'],
          conn._callOptions,
        );
        testPassed = true;
      });

      const pool = mockAgent.get(loginUrl);
      pool.intercept({ path: '/services/Soap/u/59', method: 'POST' }).reply(200);

      await soapApi.invoke('describeMetadata', {
        asOfVersion: '59.0',
      });

      assert.ok(testPassed);
    });
  });

  describe('session refresh', () => {
    it('fails if passwordExpired=true', async () => {
      const conn = new Connection({
        loginUrl,
      });

      const passwordExpiredXml =
`<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope
	xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"
	xmlns="urn:partner.soap.sforce.com"
	xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
	<soapenv:Body>
		<loginResponse>
			<result>
				<passwordExpired>true</passwordExpired>
			</result>
		</loginResponse>
	</soapenv:Body>
</soapenv:Envelope>`

      const pool = mockAgent.get(loginUrl);
      pool.intercept({ path: '/services/Soap/u/50.0', method: 'POST' }).reply(200, passwordExpiredXml);


      await assert.rejects(async () => {
        await conn.login('username','password')
      }, {
          message: 'Unable to login because the used password has expired.'
        })
    })

    it('handle `Content-Length` header after session refresh', async () => {
      const conn = new Connection({
        loginUrl,
        accessToken: 'invalid_token',
        refreshFn: (_c, callback) => {
          setTimeout(() => callback(null, 'refreshed_token'), 200);
        },
      });

      const soapApi = new SOAP(conn, {
        xmlns: 'urn:partner.soap.sforce.com',
        endpointUrl: `${loginUrl}/services/Soap/u/59`,
      });

      let testPassed = false;
      let firstRoundTrip = true;

      /*
       * SOAP requests include the access token in the body.
       * The first req will have `content-length` calculated with the invalid AT,
       * the second one should have it re-calculated with the refreshed AT.
       */
      soapApi.on('request', (req: HttpRequest) => {
        if (firstRoundTrip) {
          assert.equal(req?.headers?.['content-length'], '473');
          firstRoundTrip = false;
        } else {
          assert.equal(req?.headers?.['content-length'], '475');
          testPassed = true;
        }
      });

      const pool = mockAgent.get(loginUrl);
      pool.intercept({ path: '/services/Soap/u/59', method: 'POST' }).reply(500, '<faultcode>test:INVALID_SESSION_ID</faultcode>');
      pool.intercept({ path: '/services/Soap/u/59', method: 'POST' }).reply(200);

      await soapApi.invoke('create', {
        Account: 'test',
      });
      assert.ok(testPassed);
    });
  });

  describe('JWT access token guard', () => {
    // A token that isJWTToken() recognizes: 3 dot-separated parts where the
	// first part is base64-encoded JSON (here: {"alg":"RS256"}). The payload
    // and signature are obvious placeholders, not a real credential.
    const jwtToken = 'eyJhbGciOiJSUzI1NiJ9.NOT_A_REAL_PAYLOAD.NOT_A_REAL_SIGNATURE';

    function createSoap(version: string) {
      const conn = new Connection({
        loginUrl,
        accessToken: jwtToken,
        version,
      });
      return () =>
        new SOAP(conn, {
          xmlns: 'urn:partner.soap.sforce.com',
          endpointUrl: `${loginUrl}/services/Soap/u/${version}`,
        });
    }

    it('throws for a JWT access token on API versions below 68.0', () => {
      assert.throws(createSoap('67.0'), {
        message:
          'SOAP API does not support JWT-based access tokens for API versions below 68.0. Either use API version 68.0 or later, or disable the "Issue JSON Web Token (JWT)-based access tokens" setting in your Connected App or External Client App',
      });
    });

    it('allows a JWT access token on API version 68.0 (core 264+)', () => {
      assert.doesNotThrow(createSoap('68.0'));
    });

    it('allows a JWT access token on API versions above 68.0', () => {
      assert.doesNotThrow(createSoap('69.0'));
    });

    it('allows a non-JWT access token on API versions below 68.0', () => {
      const conn = new Connection({
        loginUrl,
        accessToken: 'not-a-jwt',
        version: '67.0',
      });
      assert.doesNotThrow(
        () =>
          new SOAP(conn, {
            xmlns: 'urn:partner.soap.sforce.com',
            endpointUrl: `${loginUrl}/services/Soap/u/67.0`,
          }),
      );
    });
  });

  it('parses errors in XML responses', () => {
    const conn = new Connection({
      loginUrl,
      accessToken: 'access_token',
    });

    const soapApi = new SOAP(conn, {
      xmlns: 'urn:partner.soap.sforce.com',
      endpointUrl: `${loginUrl}/services/Soap/u/59`,
    });

    const xmlErr = `
<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:sf="http://soap.sforce.com/2006/04/metadata">
    <soapenv:Body>
        <soapenv:Fault>
            <faultcode>sf:INVALID_SESSION_ID</faultcode>
            <faultstring>INVALID_SESSION_ID: Invalid Session ID found in SessionHeader: Illegal Session</faultstring>
        </soapenv:Fault>
    </soapenv:Body>
</soapenv:Envelope>
`;
    const pool = mockAgent.get(loginUrl);
    pool.intercept({ path: '/services/Soap/u/59', method: 'POST' }).reply(400, xmlErr, {
      headers: { 'content-type': 'application/xml' },
    });

    void assert.rejects(
      async () => {
        await soapApi.invoke('create', {
          Account: 'test',
        });
      },
      {
        errorCode: 'sf:INVALID_SESSION_ID',
        message:
          'INVALID_SESSION_ID: Invalid Session ID found in SessionHeader: Illegal Session',
      },
    );
  });
});
