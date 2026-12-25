// Holes found in review, pinned shut.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { hashPassword } from '../src/auth/passwords.ts';
import {
  Client, PASSWORD, seedProperty, signInAll, startHarness, type Harness, type SeededProperty,
} from './helpers.ts';

let h: Harness;
let a: SeededProperty;
let b: SeededProperty;
let asA: Record<string, Client>;

before(async () => {
  h = await startHarness();
  a = await seedProperty(h);
  b = await seedProperty(h);
  asA = await signInAll(h, a);
});
after(() => h.close());

const login = (identifier: string, password: string) =>
  new Client(h.app).post('/v1/auth/login', { identifier, password, client: 'managerApp', keepSignedIn: false });

describe('a unit cannot take over a login it shares', () => {
  it('refuses another unit\'s login, saying nothing about whose it is', async () => {
    const victim = b.members.supervisor;
    await h.sql(`update users set phone = '+919811100011', email = 'victim@unit-b.test', display_name = 'Victim Of B'
                 where id = $1`, [victim.userId]);
    for (const [field, value] of Object.entries({
      phone: '+919811100011', email: 'Victim@unit-b.test', username: victim.username })) {
      const add = await asA.superAdmin.post('/v1/users', { displayName: 'x', [field]: value, role: 'worker' });
      assert.equal(add.status, 400, field);
      assert.equal(add.body.error.code, 'validation_failed');
      assert.deepEqual(add.body.error.details, { fields: { [field]: 'otherUnit' } });
      assert.match(add.body.error.message, /another unit/);
      const told = JSON.stringify(add.body);
      for (const secret of ['Victim Of B', 'Unit 2', victim.userId]) assert.ok(!told.includes(secret), secret);
    }
    // Nothing changed for them: one unit, the same password, straight in.
    const them = await login(victim.username, PASSWORD);
    assert.equal(them.body.memberships.length, 1);
    assert.equal(them.body.activeMember.propertyId, b.propertyId);
  });

  it('refuses it when that membership is switched off, or the unit suspended', async () => {
    const add = () => asA.superAdmin.post('/v1/users', { displayName: 'x', username: b.members.worker.username, role: 'worker' });
    await h.sql(`update property_members set status = 'disabled' where id = $1`, [b.members.worker.memberId]);
    assert.equal((await add()).body.error.details.fields.username, 'otherUnit');
    await h.sql(`update property_members set status = 'active' where id = $1`, [b.members.worker.memberId]);
    await h.sql(`update properties set status = 'suspended' where id = $1`, [b.propertyId]);
    assert.equal((await add()).body.error.details.fields.username, 'otherUnit');
    await h.sql(`update properties set status = 'active' where id = $1`, [b.propertyId]);
  });

  it('refuses to reset the password of a login in two units, as an owner of both has', async () => {
    const [{ id: memberId }] = await h.sql(
      `insert into property_members (property_id, user_id, role) values ($1, $2, 'worker') returning id`,
      [a.propertyId, b.members.superAdmin.userId]);
    const reset = await asA.supervisor.post(`/v1/users/${memberId}/reset-password`);
    assert.equal(reset.status, 403);
    assert.equal(reset.body.error.details.reason, 'sharedLogin');
    assert.equal((await login(b.members.superAdmin.username, PASSWORD)).status, 200);
  });

  it('refuses to add StitchFlow staff as a member at all', async () => {
    const [{ id }] = await h.sql(
      `insert into users (display_name, email, password_hash, must_change_password)
       values ('Staff', 'staff@stitchflow.test', $1, false) returning id`, [await hashPassword(PASSWORD)]);
    await h.sql(`insert into platform_staff (user_id, role) values ($1, 'admin')`, [id]);
    const add = await asA.superAdmin.post('/v1/users', { displayName: 'x', email: 'staff@stitchflow.test', role: 'worker' });
    assert.equal(add.status, 403);
    assert.equal(add.body.error.details.reason, 'platformStaff');
  });

  it('still resets a login that is this unit\'s alone', async () => {
    const add = await asA.supervisor.post('/v1/users', { displayName: 'New', username: 'only-here', role: 'worker' });
    const reset = await asA.supervisor.post(`/v1/users/${add.body.member.id}/reset-password`);
    assert.equal(reset.status, 200);
    assert.equal((await login('only-here', reset.body.temporaryPassword)).status, 200);
  });
});

describe('whoever made a login cannot follow it into another unit or the console', () => {
  let console_: Client;
  before(async () => {
    const [{ id }] = await h.sql(
      `insert into users (display_name, email, password_hash, must_change_password)
       values ('Boss', 'boss@stitchflow.test', $1, false) returning id`, [await hashPassword(PASSWORD)]);
    await h.sql(`insert into platform_staff (user_id, role) values ($1, 'admin')`, [id]);
    const res = await new Client(h.app).post('/v1/platform/auth/login', { email: 'boss@stitchflow.test', password: PASSWORD });
    console_ = new Client(h.app, res.body.accessToken);
  });

  /** A unit makes the login, sees its password, signs in with it and chooses another. */
  async function planted(identifier: { phone: string } | { email: string }) {
    const add = await asA.supervisor.post('/v1/users', { displayName: 'Planted', role: 'worker', ...identifier });
    assert.equal(add.status, 200, JSON.stringify(add.body));
    const name = Object.values(identifier)[0]!;
    const first = await login(name, add.body.temporaryPassword);
    const c = new Client(h.app, first.body.accessToken);
    c.refreshToken = first.body.refreshToken;
    assert.equal((await c.post('/v1/auth/change-password', {
      current: add.body.temporaryPassword, next: 'known-to-unit-a' })).status, 204);
    return { c, name };
  }

  const shutOut = async ({ c, name }: { c: Client; name: string }) => {
    assert.equal((await login(name, 'known-to-unit-a')).status, 401, 'the password they knew');
    assert.equal((await new Client(h.app).post('/v1/auth/refresh', { refreshToken: c.refreshToken })).status, 401, 'their session');
    assert.equal((await c.get('/v1/machines')).status, 401, 'the token they still hold');
  };

  it('to another unit that adds the same person, even after removing them', async () => {
    const plant = await planted({ phone: '+919811100002' });
    const asB = await signInAll(h, b);
    // Not b's owner, whom an earlier test put in both units.
    const addToB = () => asB.superAdmin2.post('/v1/users', {
      displayName: 'Real Manager', phone: '+919811100002', role: 'admin' });
    assert.equal((await addToB()).body.error.details.fields.phone, 'otherUnit');

    // Unit A lets the login go, but still knows its password and holds a session.
    const [{ id: memberId }] = await h.sql(
      `select m.id from property_members m join users u on u.id = m.user_id where u.phone = '+919811100002'`);
    await h.sql(`update users set email = 'left-behind@unit-a.test', username = 'left-behind' where phone = '+919811100002'`);
    const lingering = new Client(h.app, (await login('+919811100002', 'known-to-unit-a')).body.accessToken);
    assert.equal((await asA.superAdmin.del(`/v1/users/${memberId}`)).status, 204);
    const unitless = await login('+919811100002', 'known-to-unit-a');
    assert.equal(unitless.body.memberships.length, 0);
    const waiting = new Client(h.app, unitless.body.accessToken);

    const add = await addToB();
    assert.equal(add.status, 200, JSON.stringify(add.body));
    assert.equal(add.body.temporaryPassword.length, 10);
    // It starts afresh: unit B learns nothing unit A had recorded.
    assert.deepEqual([add.body.member.displayName, add.body.member.phone, add.body.member.email, add.body.member.username],
      ['Real Manager', '+919811100002', null, null]);
    for (const c of [waiting, lingering]) {
      assert.equal((await c.post('/v1/auth/select-property', { memberId: add.body.member.id })).status, 401);
    }
    await shutOut(plant);
    const real = await login('+919811100002', add.body.temporaryPassword);
    assert.equal(real.body.activeMember.propertyId, b.propertyId);
    assert.equal(real.body.user.mustChangePassword, true);
  });

  it('as the owner of a new unit', async () => {
    const plant = await planted({ phone: '+919811100001' });
    const made = await console_.post('/v1/platform/properties', {
      code: 'taken-over', name: 'Taken Over', timezone: 'Asia/Kolkata', machineLimit: 1,
      owner: { displayName: 'Real Owner', phone: '+919811100001' },
    });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    assert.equal(made.body.temporaryPassword.length, 10, 'the real owner gets a password of their own');
    const pick = await plant.c.post('/v1/auth/select-property', { memberId: made.body.owner.id });
    assert.equal(pick.status, 401, 'nor may their open session step into the new unit');
    await shutOut(plant);
    assert.equal((await login('+919811100001', made.body.temporaryPassword)).status, 200);
  });

  it('as console staff', async () => {
    const plant = await planted({ email: 'newhire@stitchflow.test' });
    const hired = await console_.post('/v1/platform/staff', {
      displayName: 'New Hire', email: 'newhire@stitchflow.test', role: 'admin' });
    assert.equal(hired.status, 200, JSON.stringify(hired.body));
    assert.equal(hired.body.temporaryPassword.length, 10);
    const enter = (password: string) =>
      new Client(h.app).post('/v1/platform/auth/login', { email: 'newhire@stitchflow.test', password });
    assert.equal((await enter('known-to-unit-a')).status, 401);
    await shutOut(plant);
    assert.equal((await enter(hired.body.temporaryPassword)).status, 200);
  });
});

describe('guessing limits once signed in', () => {
  it('stops guesses at the current password, whichever session they come from', async () => {
    const add = await asA.superAdmin.post('/v1/users', { displayName: 'Guess', username: 'guess-me', role: 'worker' });
    const password: string = add.body.temporaryPassword;
    const change = async (current: string, next = 'a-fine-new-one') => {
      const c = new Client(h.app, (await login('guess-me', password)).body.accessToken);
      return c.post('/v1/auth/change-password', { current, next });
    };
    // Getting it right starts the count again, even when the new one is refused.
    for (let i = 0; i < 9; i++) assert.equal((await change('wrong-guess')).status, 400);
    assert.equal((await change(password, 'short')).body.error.details.reason, 'tooShort');

    for (let i = 0; i < 10; i++) {
      const res = await change('wrong-guess');
      assert.equal(res.status, 400);
      assert.equal(res.body.error.details.reason, 'wrongPassword');
    }
    const stopped = await change(password);
    assert.equal(stopped.status, 429);
    assert.equal(stopped.body.error.code, 'rate_limited');
    assert.equal(typeof stopped.body.error.details.retryAfter, 'number');
    // Only this login is held up.
    const other = await asA.viewAdmin.post('/v1/auth/change-password', { current: 'wrong-guess', next: 'a-fine-new-one' });
    assert.equal(other.status, 400);
  });
});

describe('only members who may see pay type a bonus by hand', () => {
  let slot: any;
  before(async () => {
    const [{ id: machineId }] = await h.sql(`insert into machines (property_id, number) values ($1, 1) returning id`, [a.propertyId]);
    const [{ id: shiftId }] = await h.sql(`select id from shifts where property_id = $1 order by sort_order limit 1`, [a.propertyId]);
    const [{ id: staffId }] = await h.sql(
      `insert into staff (property_id, name, category) values ($1, 'Ramu', 'karigar') returning id`, [a.propertyId]);
    slot = {
      machineId, workDate: '2026-09-10', shiftId, totalStitches: 0, embMinutes: 0, stopMinutes: 0,
      threadBreaks: 0, frames: 0, hasHeadLoss: false, isStitchBased: false,
      karigars: [{ staffId, isHalfDay: false }],
    };
  });

  it('ignores a worker\'s hand-typed bonus', async () => {
    const res = await asA.worker.put('/v1/production/entry', { ...slot, bonusAmount: 50000, bonusIsManual: true });
    assert.equal(res.status, 200);
    const seen = (await asA.admin.get('/v1/production/entry', {
      machineId: String(slot.machineId), date: slot.workDate, shiftId: String(slot.shiftId) })).body;
    assert.equal(seen.entry.bonusAmount, 0);
    assert.equal(seen.entry.bonusIsManual, false);
  });

  it('keeps an admin\'s hand-typed bonus when a supervisor saves the slip again', async () => {
    await asA.admin.put('/v1/production/entry', { ...slot, bonusAmount: 300, bonusIsManual: true });
    const res = await asA.supervisor.put('/v1/production/entry', { ...slot, totalStitches: 10, bonusAmount: 9999, bonusIsManual: true });
    assert.equal(res.status, 200);
    const seen = (await asA.admin.get('/v1/production/entry', {
      machineId: String(slot.machineId), date: slot.workDate, shiftId: String(slot.shiftId) })).body;
    assert.equal(seen.entry.bonusAmount, 300);
    assert.equal(seen.entry.bonusIsManual, true);
  });

  it('masks the bonus on every slip read and the save response, but not for an admin', async () => {
    const q = { machineId: String(slot.machineId), date: slot.workDate, shiftId: String(slot.shiftId) };
    const staffId = slot.karigars[0].staffId;
    const masked = (e: any) => {
      assert.equal(e.entry.bonusAmount, null);
      assert.equal(e.entry.bonusIsManual, false);
      assert.equal(e.bonusPerKarigar, null);
    };
    for (const who of [asA.supervisor, asA.worker]) {
      const put = await who.put("/v1/production/entry", { ...slot, bonusAmount: 0, bonusIsManual: false }); assert.equal(put.status, 200, JSON.stringify(put.body)); masked(put.body);
      masked((await who.get('/v1/production/entry', q)).body);
      masked((await who.get('/v1/production/day', { date: slot.workDate, shiftId: q.shiftId })).body
        .find((d: any) => d.entry).entry);
      const list = (await who.get('/v1/production/entries', { from: slot.workDate, to: slot.workDate, staffId: String(staffId) })).body;
      assert.ok(list.items.length > 0);
      list.items.forEach(masked);
    }
    const real = (await asA.admin.get('/v1/production/entry', q)).body;
    assert.equal(real.entry.bonusAmount, 300);
    assert.equal(real.bonusPerKarigar, 300);
    const day = (await asA.admin.get('/v1/production/day', { date: slot.workDate, shiftId: q.shiftId })).body.find((d: any) => d.entry);
    assert.equal(day.entry.entry.bonusAmount, 300);
  });
});

describe('/v1/me settings', () => {
  it('nulls the pay rates for a member who may not see settings or pay', async () => {
    await h.sql(`update property_settings set no_leave_bonus_amount = 700, stitch_based_rate_per_thousand = 0.9 where property_id = $1`,
      [a.propertyId]);
    for (const who of [asA.supervisor, asA.worker]) {
      const me = (await who.get('/v1/me')).body;
      assert.equal(me.settings.noLeaveBonusAmount, null);
      assert.equal(me.settings.stitchBasedRatePerThousand, null);
    }
    const me = (await asA.admin.get('/v1/me')).body;
    assert.equal(me.settings.noLeaveBonusAmount, 700);
    assert.equal(me.settings.stitchBasedRatePerThousand, 0.9);
    assert.equal((await asA.admin.get('/v1/settings')).body.noLeaveBonusAmount, 700);
  });
});

describe('the recycle bin and pay', () => {
  it('hides advance and payslip amounts, and their restore, from a member without pay', async () => {
    const [{ id: staffId }] = await h.sql(
      `insert into staff (property_id, name, category) values ($1, 'Mohan', 'karigar') returning id`, [a.propertyId]);
    const [{ id: advanceId }] = await h.sql(
      `insert into advances (property_id, staff_id, given_on, amount, deleted_at) values ($1, $2, '2026-09-01', 777, now())
       returning id`, [a.propertyId, staffId]);
    // An admin narrowed to no pay.
    await h.sql(`insert into member_module_access (member_id, module, level) values ($1, 'advances', 'none'), ($1, 'payroll', 'none')`,
      [a.members.admin.memberId]);
    const narrowed = (await asA.admin.get('/v1/recycle-bin')).body.find((i: any) => i.kind === 'upad');
    assert.equal(narrowed.amount, null);
    const full = (await asA.superAdmin.get('/v1/recycle-bin')).body.find((i: any) => i.kind === 'upad');
    assert.equal(full.amount, 777);

    const refused = await asA.admin.post(`/v1/recycle-bin/upad/${advanceId}/restore`);
    assert.equal(refused.status, 403);
    assert.equal(refused.body.error.details.action, 'advances.record');
  });
});

describe('ids are lower-case UUIDs', () => {
  it('refuses an old number or an upper-case id before anything else', async () => {
    const { NO_SUCH_ID } = await import('./helpers.ts');
    for (const bad of ['5', '0193A5C2-7D1E-7C3A-9B2F-4E8D1A6C0B55', `urn:uuid:${NO_SUCH_ID}`]) {
      const res = await asA.admin.get(`/v1/staff/${encodeURIComponent(bad)}`);
      assert.equal(res.status, 400, bad);
      assert.equal(res.body.error.code, 'validation_failed');
    }
    assert.equal((await asA.admin.get(`/v1/staff/${NO_SUCH_ID}`)).status, 404, 'a well-formed id that names nothing');
  });

  it('refuses an id in a body that is a number', async () => {
    const res = await asA.admin.post('/v1/advances', { staffId: 5, givenOn: '2026-09-01', amount: 100 });
    assert.equal(res.status, 400);
  });
});
