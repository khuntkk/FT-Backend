// The property's own logins (API.md §3 Users, HANDOVER §5–§6).
//
// Who may create whom is fn_member_can_create; what may be granted is
// fn_can_grant. A creator also manages who they could create — access,
// password, switching off, removing — so every route on one member goes
// through manageable(). Nobody manages the owner: ownership moves only by
// transfer, and the owner cannot be switched off or removed here.
//
// users has no row-level security (a user is global), so a user row is only
// ever reached through a property_members row, which has it.

import type { AccessLevel, CreatedUser, CreateUserInput, Id, Member, ModuleKey, UserRole } from '@stitchflow/contract';
import type { Tx } from '../db/db.ts';
import { hashPassword, temporaryPassword } from '../auth/passwords.ts';
import { ApiError, invalid, notFound } from '../http/errors.ts';
import type { Member as Caller } from '../http/types.ts';
import { revokeMemberSessions, revokeUserSessions } from './auth.ts';
import { getMember, MEMBER_COLUMNS } from './shapes.ts';

type Modules = Partial<Record<ModuleKey, AccessLevel>>;

/** Everyone in the unit, switched off included, highest role first. */
export function list(tx: Tx): Promise<Member[]> {
  return tx.rows<Member>(
    `select ${MEMBER_COLUMNS} from property_members m join users u on u.id = m.user_id
     order by m.is_owner desc,
              array_position(array['superAdmin', 'admin', 'viewAdmin', 'supervisor', 'worker'], m.role),
              u.display_name, m.id`,
  );
}

export async function get(tx: Tx, memberId: Id): Promise<Member> {
  const m = await getMember(tx, memberId);
  if (!m) throw notFound('No such user.');
  return m;
}

const cannot = (action: string, message: string) => new ApiError('forbidden', message, { action });

/** The member, if the caller may manage them; 403 otherwise. */
async function manageable(tx: Tx, caller: Caller, memberId: Id, action: string): Promise<Member> {
  const target = await get(tx, memberId);
  if (target.isOwner) throw cannot(action, 'The owner is changed only by handing the unit over.');
  const row = await tx.one<{ ok: boolean }>(`select fn_member_can_create($1, $2) as ok`, [caller.memberId, target.role]);
  if (!row?.ok) throw cannot(action, `You do not manage a ${target.role}.`);
  return target;
}

/** 409 grant_exceeds_granter for the first module above the granter's level or the role's ceiling. */
async function checkGrants(tx: Tx, granter: Id, role: UserRole, modules: Modules) {
  const over = await tx.one<{ module: string; level: string }>(
    `select g.key as module, g.value as level from jsonb_each_text($3::jsonb) g
     where not coalesce(fn_can_grant($1, $2, g.key, g.value), false)
     order by g.key limit 1`,
    [granter, role, JSON.stringify(modules)],
  );
  if (over) {
    throw new ApiError('grant_exceeds_granter', `Cannot give ${over.level} on ${over.module}.`, over);
  }
}

async function saveGrants(tx: Tx, memberId: Id, granter: Id, modules: Modules) {
  await tx.exec(
    `insert into member_module_access (member_id, module, level, granted_by_member_id)
     select $1, g.key, g.value, $2 from jsonb_each_text($3::jsonb) g
     on conflict (member_id, module) do update
       set level = excluded.level, granted_by_member_id = excluded.granted_by_member_id, granted_at = now()`,
    [memberId, granter, JSON.stringify(modules)],
  );
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

export async function create(tx: Tx, caller: Caller, input: CreateUserInput): Promise<CreatedUser> {
  const may = await tx.one<{ ok: boolean }>(`select fn_member_can_create($1, $2) as ok`, [caller.memberId, input.role]);
  if (!may?.ok) throw cannot('users.create', `You cannot add a ${input.role}.`);
  const modules = input.modules ?? {};
  await checkGrants(tx, caller.memberId, input.role, modules);
  if (input.staffId != null) {
    const s = await tx.one(`select 1 from staff where id = $1 and deleted_at is null`, [input.staffId]);
    if (!s) throw notFound('No such person.');
  }
  const user = await loginForNewMember(tx, input, caller.propertyId);
  const row = await tx.one<{ id: Id }>(
    `insert into property_members (property_id, user_id, role, staff_id, created_by_member_id)
     values ($1, $2, $3, $4, $5) returning id`,
    [caller.propertyId, user.userId, input.role, input.staffId ?? null, caller.memberId],
  );
  await saveGrants(tx, row!.id, caller.memberId, modules);
  return { member: await get(tx, row!.id), temporaryPassword: user.temporaryPassword };
}

const IDENTIFIERS = ['phone', 'email', 'username'] as const;

// The users table's checks, as the field each one is about.
const USER_CHECKS: Record<string, string> = {
  users_display_name_check: 'displayName', users_phone_check: 'phone',
  users_email_check: 'email', users_username_check: 'username',
};

/**
 * The login for someone joining this unit, with a temporary password.
 *
 * A login that belongs to another unit is refused. That unit made it and may
 * know its password, so it could follow the person in here; and answering with
 * the member would tell this unit another's names, emails and usernames. (Only
 * the console puts one login in two units, by making it an owner.)
 *
 * A login every unit has removed is nobody's, but whoever had it may still
 * know its password or hold a session: it starts afresh, as a new one would.
 */
async function loginForNewMember(tx: Tx, input: CreateUserInput, propertyId: Id) {
  const given = IDENTIFIERS.filter((k) => input[k] != null && String(input[k]).trim() !== '');
  if (!given.length) throw invalid({ phone: 'required' }, 'Give a phone, email or username.');
  const value = (k: (typeof IDENTIFIERS)[number]) => (given.includes(k) ? String(input[k]).trim() : null);
  const login = [input.displayName.trim(), value('phone'), value('email'), value('username')];
  // Locked, so two units adding one free login at once cannot both have it.
  const found = await tx.rows<{ id: Id; matchedOn: string }>(
    `select id, case when phone = $1 then 'phone' when email = $2 then 'email' else 'username' end as "matchedOn"
     from users where phone = $1 or email = $2 or username = $3
     order by id for update`,
    login.slice(1),
  );
  if (found.length > 1) {
    throw invalid(Object.fromEntries(given.map((k) => [k, 'differentUsers'])),
      'Those sign-ins belong to different people.');
  }
  const password = temporaryPassword();
  if (!found.length) {
    const row = await saveLogin(tx,
      `insert into users (display_name, phone, email, username, password_hash, must_change_password)
       values ($1, $2, $3, $4, $5, true) returning id`, [...login, await hashPassword(password)]);
    return { userId: row.id, temporaryPassword: password };
  }

  const { id, matchedOn } = found[0];
  if (await isPlatformStaff(tx, id)) {
    throw new ApiError('forbidden', 'That sign-in belongs to StitchFlow staff.', { reason: 'platformStaff' });
  }
  if (await tx.one(`select 1 from property_members where user_id = $1`, [id])) {
    throw invalid({ [matchedOn]: 'alreadyMember' }, 'That person already has a login here.');
  }
  if ((await otherUnits(tx, id, propertyId)) > 0) {
    throw invalid({ [matchedOn]: 'otherUnit' },
      `That ${matchedOn} already has a login at another unit. Use a different phone, email or username.`);
  }
  await saveLogin(tx,
    `update users set display_name = $1, phone = $2, email = $3, username = $4, password_hash = $5,
                      must_change_password = true
     where id = $6 returning id`, [...login, await hashPassword(password), id]);
  await revokeUserSessions(tx, id, 'passwordReset');
  return { userId: id, temporaryPassword: password };
}

/** Writes a users row, naming the field whose check it breaks. */
async function saveLogin(tx: Tx, sql: string, params: unknown[]): Promise<{ id: Id }> {
  try {
    return (await tx.one<{ id: Id }>(sql, params))!;
  } catch (e) {
    const field = USER_CHECKS[(e as { constraint?: string }).constraint ?? ''];
    if (field) throw invalid({ [field]: 'pattern' }, `That ${field} is not valid.`);
    throw e;
  }
}

const isPlatformStaff = async (tx: Tx, userId: Id) =>
  !!(await tx.one(`select 1 from platform_staff where user_id = $1`, [userId]));

/** How many other units the user belongs to (fn_user_memberships sees past row-level security). */
async function otherUnits(tx: Tx, userId: Id, propertyId: Id): Promise<number> {
  const r = await tx.one<{ n: number }>(
    `select count(*)::int as n from fn_user_memberships($1) where property_id <> $2`, [userId, propertyId]);
  return r!.n;
}

/**
 * A login is one person across every unit, so a unit may only set the
 * password of a login that is its alone: someone the console made an owner
 * elsewhere may still be a member here, and resetting their password would
 * open that unit too. Shared logins are reset by StitchFlow support.
 */
async function assertOwnLogin(tx: Tx, userId: Id, propertyId: Id): Promise<void> {
  if (await isPlatformStaff(tx, userId) || (await otherUnits(tx, userId, propertyId)) > 0) {
    throw new ApiError('forbidden', 'This sign-in is also used elsewhere; StitchFlow support can reset it.', {
      reason: 'sharedLogin',
    });
  }
}

async function issueTemporaryPassword(tx: Tx, userId: Id): Promise<string> {
  const password = temporaryPassword();
  await tx.exec(`update users set password_hash = $2, must_change_password = true where id = $1`,
    [userId, await hashPassword(password)]);
  return password;
}

// ---------------------------------------------------------------------------
// Managing a member
// ---------------------------------------------------------------------------

/** Changes the given modules, within the caller's own levels and the member's ceiling. Returns [before, after]. */
export async function updateAccess(tx: Tx, caller: Caller, memberId: Id, modules: Modules) {
  const before = await manageable(tx, caller, memberId, 'users.update_access');
  await checkGrants(tx, caller.memberId, before.role, modules);
  await saveGrants(tx, memberId, caller.memberId, modules);
  return [before, await get(tx, memberId)] as const;
}

/** A temporary password, shown once. The old one stops working, so do its sessions. */
export async function resetPassword(tx: Tx, caller: Caller, memberId: Id): Promise<string> {
  const target = await manageable(tx, caller, memberId, 'users.reset_password');
  await assertOwnLogin(tx, target.userId, caller.propertyId);
  const password = await issueTemporaryPassword(tx, target.userId);
  await revokeUserSessions(tx, target.userId, 'passwordReset');
  return password;
}

/** Switches a member's sign-in here off (ending their sessions here) or back on. Returns [before, after]. */
export async function setStatus(tx: Tx, caller: Caller, memberId: Id, status: 'active' | 'disabled') {
  const before = await manageable(tx, caller, memberId, 'users.disable');
  await tx.exec(`update property_members set status = $2 where id = $1`, [memberId, status]);
  if (status === 'disabled') await revokeMemberSessions(tx, memberId, 'disabled');
  return [before, await get(tx, memberId)] as const;
}

/**
 * Ends a membership; the user and their audit trail stay (audit rows keep
 * actor_user_id; 0007 clears actor_member_id). References that only say who
 * created or granted something are cleared first. Returns the member as they were.
 */
export async function remove(tx: Tx, caller: Caller, memberId: Id): Promise<Member> {
  const before = await manageable(tx, caller, memberId, 'users.remove');
  await revokeMemberSessions(tx, memberId, 'removed');
  await tx.exec(`update property_members set created_by_member_id = null where created_by_member_id = $1`, [memberId]);
  await tx.exec(`update member_module_access set granted_by_member_id = null where granted_by_member_id = $1`, [memberId]);
  await tx.exec(`update files set created_by_member_id = null where created_by_member_id = $1`, [memberId]);
  await tx.exec(`delete from property_members where id = $1`, [memberId]);
  return before;
}

// ---------------------------------------------------------------------------
// The owner's own (the router has already checked the caller is the owner)
// ---------------------------------------------------------------------------

/**
 * Makes a member a super admin, or a super admin an admin. A role change
 * starts from the new role's defaults: grants chosen for the old role would
 * otherwise cap the new one. Returns [before, after].
 */
export async function setSuperAdmin(tx: Tx, memberId: Id, superAdmin: boolean) {
  const before = await get(tx, memberId);
  if (before.isOwner) throw cannot('users.manage_super_admins', 'The owner stays a super admin; hand the unit over first.');
  const role: UserRole = superAdmin ? 'superAdmin' : 'admin';
  // Removing super admin from someone who is not one changes nothing.
  if ((before.role === 'superAdmin') === superAdmin) return [before, before] as const;
  await tx.exec(`update property_members set role = $2 where id = $1`, [memberId, role]);
  await tx.exec(`delete from member_module_access where member_id = $1`, [memberId]);
  return [before, await get(tx, memberId)] as const;
}

/** Hands the unit to another active super admin. The old owner stays a super admin. */
export async function transferOwnership(tx: Tx, caller: Caller, toMemberId: Id) {
  const target = await get(tx, toMemberId);
  if (target.id === caller.memberId) throw invalid({ toMemberId: 'self' }, 'You already own this unit.');
  if (target.role !== 'superAdmin') throw invalid({ toMemberId: 'notSuperAdmin' }, 'Make them a super admin first.');
  if (target.status !== 'active') throw invalid({ toMemberId: 'disabled' }, 'Switch their sign-in back on first.');
  // One owner per property (property_members_one_owner): clear the old one first.
  await tx.exec(`update property_members set is_owner = false where id = $1`, [caller.memberId]);
  await tx.exec(`update property_members set is_owner = true where id = $1`, [toMemberId]);
  return target;
}
