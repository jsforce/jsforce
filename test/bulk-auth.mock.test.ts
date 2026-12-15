import assert from 'assert';
import { MockAgent } from 'undici';
import { Connection } from '../src/connection';
import '../src/api/bulk';
import '../src/api/bulk2';
import { setDispatcher } from '../src/request';

const instanceUrl = 'https://example.my.salesforce.com';
const version = '69.0';
const jobPath = `/services/async/${version}/job`;

// Obviously fake tokens. Only the shape matters: `isJWTToken` checks for three
// dot-separated parts with a base64 JSON header. Built at runtime so no
// real-looking token appears in the source.
const fakeJwtHeader = Buffer.from(
  JSON.stringify({ alg: 'none', typ: 'JWT', note: 'fake token for tests' }),
).toString('base64');
const jwtToken = `${fakeJwtHeader}.fake-payload.fake-signature`;
const opaqueToken = 'fake-opaque-session-id';

const jobXml =
  '<?xml version="1.0" encoding="UTF-8"?><jobInfo xmlns="http://www.force.com/2009/06/asyncapi/dataload"><id>750xx0000000001AAA</id><state>Open</state></jobInfo>';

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

function createJob(conn: Connection) {
  return conn.bulk._request({
    method: 'POST',
    path: '/job',
    body: '<jobInfo/>',
    headers: { 'Content-Type': 'application/xml; charset=utf-8' },
    responseType: 'application/xml',
  });
}

describe('Bulk API v1 auth header', () => {
  it('sends a JWT access token as `Authorization: Bearer`', async () => {
    const conn = new Connection({
      instanceUrl,
      version,
      accessToken: jwtToken,
    });
    mockAgent
      .get(instanceUrl)
      .intercept({
        path: jobPath,
        method: 'POST',
        headers: (h: Record<string, string>) =>
          h['authorization'] === `Bearer ${jwtToken}` &&
          h['x-sfdc-session'] === undefined,
      })
      .reply(201, jobXml, { headers: { 'content-type': 'application/xml' } });

    const res: any = await createJob(conn);
    assert.strictEqual(res.jobInfo.state, 'Open');
  });

  it('sends an opaque session id as `X-SFDC-SESSION`', async () => {
    const conn = new Connection({
      instanceUrl,
      version,
      accessToken: opaqueToken,
    });
    mockAgent
      .get(instanceUrl)
      .intercept({
        path: jobPath,
        method: 'POST',
        headers: (h: Record<string, string>) =>
          h['x-sfdc-session'] === opaqueToken &&
          h['authorization'] === undefined,
      })
      .reply(201, jobXml, { headers: { 'content-type': 'application/xml' } });

    const res: any = await createJob(conn);
    assert.strictEqual(res.jobInfo.state, 'Open');
  });
});

// Real response bodies captured from a v69.0 org with a token that lacks the `bulk_api` scope.
const scopeMessage =
  'The bulk_api scope is required to access the Bulk API at version 69.0 and later.';
const v1ScopeRequiredXml = `<?xml version="1.0" encoding="UTF-8"?><error
   xmlns="http://www.force.com/2009/06/asyncapi/dataload">
 <exceptionCode>InvalidSessionId</exceptionCode>
 <exceptionMessage>${scopeMessage}</exceptionMessage>
</error>`;
const v1InvalidSessionXml =
  '<?xml version="1.0" encoding="UTF-8"?><error xmlns="http://www.force.com/2009/06/asyncapi/dataload"><exceptionCode>InvalidSessionId</exceptionCode><exceptionMessage>Invalid session id</exceptionMessage></error>';
const v2ScopeRequiredJson = JSON.stringify([
  { message: scopeMessage, errorCode: 'INVALID_SESSION_ID' },
]);
const v2InvalidSessionJson = JSON.stringify([
  { message: 'Session expired or invalid', errorCode: 'INVALID_SESSION_ID' },
]);
const v2IngestPath = `/services/data/v${version}/jobs/ingest`;
const v2JobJson = JSON.stringify({
  id: '750xx0000000001AAA',
  state: 'Open',
});

function connWithRefresh() {
  let refreshCount = 0;
  const conn = new Connection({
    instanceUrl,
    version,
    accessToken: jwtToken,
    refreshFn: (_conn, callback) => {
      refreshCount++;
      callback(null, jwtToken);
    },
  });
  return { conn, refreshCount: () => refreshCount };
}

function openIngestJobV2(conn: Connection) {
  const job = conn.bulk2.createJob({ object: 'Account', operation: 'insert' });
  job.on('error', () => {});
  return job.open();
}

describe('missing bulk_api scope (v69.0+)', () => {
  it('Bulk API 1.0: throws the scope error without refreshing the session', async () => {
    const { conn, refreshCount } = connWithRefresh();
    mockAgent
      .get(instanceUrl)
      .intercept({ path: jobPath, method: 'POST' })
      .reply(400, v1ScopeRequiredXml, {
        headers: { 'content-type': 'application/xml' },
      });

    await assert.rejects(createJob(conn), (err: any) => {
      assert.strictEqual(err.errorCode, 'InvalidSessionId');
      assert.strictEqual(err.message, scopeMessage);
      return true;
    });
    assert.strictEqual(refreshCount(), 0);
  });

  it('Bulk API 1.0: still refreshes on a plain InvalidSessionId', async () => {
    const { conn, refreshCount } = connWithRefresh();
    const pool = mockAgent.get(instanceUrl);
    pool
      .intercept({ path: jobPath, method: 'POST' })
      .reply(400, v1InvalidSessionXml, {
        headers: { 'content-type': 'application/xml' },
      });
    pool
      .intercept({ path: jobPath, method: 'POST' })
      .reply(201, jobXml, { headers: { 'content-type': 'application/xml' } });

    const res: any = await createJob(conn);
    assert.strictEqual(res.jobInfo.state, 'Open');
    assert.strictEqual(refreshCount(), 1);
  });

  it('Bulk API 2.0: throws the scope error without refreshing the session', async () => {
    const { conn, refreshCount } = connWithRefresh();
    mockAgent
      .get(instanceUrl)
      .intercept({ path: v2IngestPath, method: 'POST' })
      .reply(401, v2ScopeRequiredJson, {
        headers: { 'content-type': 'application/json' },
      });

    await assert.rejects(openIngestJobV2(conn), (err: any) => {
      assert.strictEqual(err.errorCode, 'INVALID_SESSION_ID');
      assert.strictEqual(err.message, scopeMessage);
      return true;
    });
    assert.strictEqual(refreshCount(), 0);
  });

  it('Bulk API 2.0: still refreshes on a plain INVALID_SESSION_ID', async () => {
    const { conn, refreshCount } = connWithRefresh();
    const pool = mockAgent.get(instanceUrl);
    pool
      .intercept({ path: v2IngestPath, method: 'POST' })
      .reply(401, v2InvalidSessionJson, {
        headers: { 'content-type': 'application/json' },
      });
    pool
      .intercept({ path: v2IngestPath, method: 'POST' })
      .reply(200, v2JobJson, {
        headers: { 'content-type': 'application/json' },
      });

    const res: any = await openIngestJobV2(conn);
    assert.strictEqual(res.id, '750xx0000000001AAA');
    assert.strictEqual(refreshCount(), 1);
  });
});
