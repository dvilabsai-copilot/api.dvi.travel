import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as bcrypt from 'bcrypt';
import { StaffService } from '../src/modules/staff/staff.service';
import { LegacyPermissionRole, SystemRole } from '../src/modules/auth/constants/system-role.constants';

const email = 'staff@example.test';
const password = 'Fixture-Password-93!';
const baseStaff = { staff_id: 85, agent_id: 0, staff_name: 'Fixture Staff', staff_email: email,
  staff_mobile: '1234567890', roleID: 3, status: 1, deleted: 0 };
function user(id: number, useremail: string, staff_id = 85, deleted = 0) {
  return { userID: BigInt(id), useremail, staff_id, agent_id: 0, roleID: 3, status: 1,
    deleted, password: 'unchanged-fixture', last_loggedon: null };
}
function fixture(users: ReturnType<typeof user>[], failWrite = false, staff = baseStaff) {
  let state = { staff: { ...staff }, users: structuredClone(users) };
  const writes: bigint[] = [];
  const prisma = {
    dvi_rolemenu: { findFirst: async () => ({ role_name: 'Staff' }) },
    dvi_agent: { findFirst: async () => null },
    $transaction: async (callback: (tx: any) => Promise<any>) => {
      const draft = structuredClone(state);
      const tx = {
        dvi_staff_details: {
          findFirst: async ({ where }: any) => where.staff_id === 85 ? draft.staff : null,
          update: async ({ data }: any) => Object.assign(draft.staff, data),
        },
        dvi_users: {
          findMany: async ({ where }: any) => draft.users.filter(u => u.staff_id === where.staff_id && u.deleted === 0),
          findFirst: async ({ where }: any) => draft.users.find(u => u.deleted === 0 &&
            u.useremail.toLowerCase() === String(where.useremail).toLowerCase() && u.userID !== where.userID?.not) ?? null,
          update: async ({ where, data }: any) => {
            writes.push(where.userID);
            if (failWrite) throw new Error('fixture write failure');
            return Object.assign(draft.users.find(u => u.userID === where.userID)!, data);
          },
          create: async ({ data }: any) => {
            const created = { ...user(3000, data.useremail), ...data };
            draft.users.push(created);
            return created;
          },
        },
      };
      const result = await callback(tx);
      state = draft;
      return result;
    },
  };
  return { svc: new StaffService(prisma as never), get: () => state, writes };
}

test('duplicate mapping: reset uniquely matched persisted email only, regardless of row order', async () => {
  for (const rows of [[user(1012, 'other@example.test'), user(1160, email)],
    [user(1160, email), user(1012, 'other@example.test')]]) {
    const f = fixture(rows);
    const out = await f.svc.update(85, SystemRole.ADMIN, { loginEmail: email, password });
    assert.equal(out.login?.userId, 1160);
    assert.deepEqual(f.writes, [1160n]);
    assert.equal(f.get().users.find(u => u.userID === 1012n)?.password, 'unchanged-fixture');
    assert.equal(await bcrypt.compare(password, f.get().users.find(u => u.userID === 1160n)!.password), true);
  }
});
test('duplicate mapping: request email cannot select the conflicting user or change roles', async () => {
  const f = fixture([user(1012, 'other@example.test'), user(1160, email)]);
  await assert.rejects(f.svc.update(85, SystemRole.ADMIN, { loginEmail: 'other@example.test', password }), /Conflicting staff login/);
  await assert.rejects(f.svc.update(85, SystemRole.ADMIN, { roleId: 1, password }), /Conflicting staff login/);
  await assert.rejects(f.svc.update(85, SystemRole.ADMIN, { status: 0 }), /Conflicting staff login/);
  assert.deepEqual(f.writes, []);
});
test('duplicate mapping: no unique match fails closed', async () => {
  for (const rows of [[user(1, email), user(2, email)], [user(1, 'a@example.test'), user(2, 'b@example.test')]]) {
    const f = fixture(rows);
    await assert.rejects(f.svc.update(85, SystemRole.ADMIN, { loginEmail: email, password }), /Conflicting staff login/);
    assert.deepEqual(f.writes, []);
  }
});
test('single mismatched login cannot be reset using staff contact identity', async () => {
  const f = fixture([user(1, 'other@example.test')]);
  await assert.rejects(f.svc.update(85, SystemRole.ADMIN, { loginEmail: email, password }), /Staff and login email do not match/);
  assert.deepEqual(f.writes, []);
});
test('normal single login reset ignores deleted records and rejects another active email owner', async () => {
  const f = fixture([user(1, email), user(2, email, 60, 1), user(3, 'taken@example.test', 60)]);
  await f.svc.update(85, SystemRole.ADMIN, { loginEmail: email, password });
  assert.equal(await bcrypt.compare(password, f.get().users[0].password), true);
  await assert.rejects(f.svc.update(85, SystemRole.ADMIN, { loginEmail: 'taken@example.test', password }), /Login email already exists/);
  assert.deepEqual(f.writes, [1n]);
});
test('unchanged email with a second active owner is rejected', async () => {
  const f = fixture([user(1, email), user(2, email, 60)]);
  await assert.rejects(f.svc.update(85, SystemRole.ADMIN, { password }), /Login email already exists/);
  assert.deepEqual(f.writes, []);
});
test('normal update without password retains existing password and status updates still work', async () => {
  const f = fixture([user(1, email)]);
  await f.svc.update(85, SystemRole.ADMIN, { status: 0 });
  assert.equal(f.get().users[0].password, 'unchanged-fixture');
  assert.equal(f.get().users[0].status, 0);
});
test('existing missing-login creation path remains supported', async () => {
  const f = fixture([]);
  await assert.rejects(f.svc.update(85, SystemRole.ADMIN, { password }), /Both loginEmail and password/);
  const result = await f.svc.update(85, SystemRole.ADMIN, { loginEmail: email, password });
  assert.equal(result.login?.userId, 3000);
  assert.equal(await bcrypt.compare(password, f.get().users[0].password), true);
});
test('staff changes are rolled back if the login write fails (transaction fixture)', async () => {
  const f = fixture([user(1, email)], true);
  await assert.rejects(f.svc.update(85, SystemRole.ADMIN, { staffName: 'Changed fixture name', password }), /fixture write failure/);
  assert.equal(f.get().staff.staff_name, baseStaff.staff_name);
  assert.equal(f.get().users[0].password, 'unchanged-fixture');
});

test('editing agent-owned staff preserves the Staff login role and Staff permission role', async () => {
  const staff = { ...baseStaff, agent_id: 436, roleID: LegacyPermissionRole.STAFF };
  const login = { ...user(1018, email), agent_id: 436, roleID: SystemRole.STAFF };
  const f = fixture([login], false, staff);

  for (const staffName of ['Updated staff name', 'Updated again']) {
    await f.svc.update(85, SystemRole.ADMIN, { staffName, roleId: LegacyPermissionRole.STAFF });
    assert.equal(f.get().staff.roleID, LegacyPermissionRole.STAFF);
    assert.equal(f.get().users[0].roleID, SystemRole.STAFF);
    assert.equal(f.get().users[0].agent_id, 436);
  }
});

test('editing an existing Travel Expert retains its login role', async () => {
  const staff = { ...baseStaff, agent_id: 436, roleID: LegacyPermissionRole.STAFF };
  const login = { ...user(1018, email), agent_id: 436, roleID: SystemRole.TRAVEL_EXPERT };
  const f = fixture([login], false, staff);

  await f.svc.update(85, SystemRole.ADMIN, { staffName: 'Updated travel expert name' });
  assert.equal(f.get().users[0].roleID, SystemRole.TRAVEL_EXPERT);
});
