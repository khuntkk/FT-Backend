// The per-IP limit on the unauthenticated POST routes, in its own harness so
// the requests it spends do not count against other tests.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { ApiError } from '../src/http/errors.ts';
import { FailureLimiter } from '../src/services/rateLimit.ts';
import { Client, seedProperty, signIn, startHarness, type Harness } from './helpers.ts';

let h: Harness;
let admin: Client;
before(async () => {
  h = await startHarness({ unauthLimit: 30, uploadLimit: 3 });
  // Signed in now: the first test uses up this address's sign-ins.
  admin = await signIn(h, (await seedProperty(h)).members.admin.username);
});
after(() => h.close());

describe('per-IP limit on unauthenticated routes', () => {
  it('answers 429 rate_limited in the contract shape past the limit', async () => {
    let last: { status: number; body: any } | undefined;
    let limitedAt = 0;
    for (let i = 1; i <= 40 && !limitedAt; i++) {
      last = await new Client(h.app).post('/v1/auth/login', {
        identifier: `nobody${i}`, password: 'x', client: 'managerApp', keepSignedIn: false,
      });
      if (last.status === 429) limitedAt = i;
    }
    assert.ok(limitedAt > 1, 'limited, but not on the first request');
    assert.equal(last!.body.error.code, 'rate_limited');
    assert.equal(typeof last!.body.error.details.retryAfter, 'number');
  });

  it('does not limit authenticated or health routes', async () => {
    for (let i = 0; i < 40; i++) assert.equal((await new Client(h.app).get('/health')).status, 200);
  });

  it('sets x-request-id and no-store', async () => {
    const res = await h.app.inject({ method: 'GET', url: '/health' });
    assert.match(String(res.headers['x-request-id']), /^[0-9a-f-]{36}$/);
    assert.equal(res.headers['cache-control'], 'no-store');
  });
});

describe('per-IP limit on photo uploads', () => {
  it('answers 429 past the limit, before reading the photo', async () => {
    const send = () => admin.call('POST', '/v1/files', {
      body: '--b\r\nContent-Disposition: form-data; name="purpose"\r\n\r\nmachinePhoto\r\n--b--\r\n',
      headers: { 'content-type': 'multipart/form-data; boundary=b' },
    });
    for (let i = 0; i < 3; i++) assert.equal((await send()).status, 400, 'read, and refused for having no file');
    const res = await send();
    assert.equal(res.status, 429);
    assert.equal(res.body.error.code, 'rate_limited');
  });
});

describe('FailureLimiter.take', () => {
  it('counts a try before it is checked, so a burst sent at once gets no more than the limit', () => {
    const limiter = new FailureLimiter(5);
    const tries = Array.from({ length: 50 }, () => {
      try {
        limiter.take('someone');
        return 'checked';
      } catch (e) {
        assert.equal((e as ApiError).code, 'rate_limited');
        return 'refused';
      }
    });
    assert.equal(tries.filter((t) => t === 'checked').length, 5);
    limiter.reset('someone');
    limiter.take('someone');
  });
});
