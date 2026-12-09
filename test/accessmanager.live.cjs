const assert = require('node:assert/strict');
const {spawn, execFileSync} = require('node:child_process');
const {once} = require('node:events');
const {closeSync, mkdtempSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync} = require('node:fs');
const {createServer} = require('node:net');
const {join, isAbsolute} = require('node:path');
const {setTimeout: delay} = require('node:timers/promises');
const {test} = require('node:test');
const {
  DaptinClient,
  InMemoryTokenStore,
  DaptinPermissionFlags: flags,
  DaptinPermissionSets: masks,
  DaptinUnsupportedGrantOperationError,
  StateMachineHttpError
} = require('../dist/main');

const modernBinary = process.env.DAPTIN_SCOPED_GRANTS_BINARY;
const legacyBinary = process.env.DAPTIN_LEGACY_GRANTS_BINARY;
const postgresBin = process.env.DAPTIN_TEST_POSTGRES_BIN;
const entity = 'sdk_grant_probe';
const viewer = flags.GroupPeek | flags.GroupRead;
const editor = viewer | flags.GroupUpdate;
const password = 'local-fixture-password';
const schema = `Tables:
  - TableName: ${entity}
    Permission: ${flags.GuestPeek | flags.GuestRead | flags.GuestCreate | flags.GuestUpdate | flags.GuestRefer}
    DefaultPermission: ${masks.UserCrud}
    Columns:
      - Name: title
        DataType: varchar(100)
`;

async function reservePort(used, adjacent = false) {
  for (;;) {
    const first = createServer().listen(0, '127.0.0.1');
    await once(first, 'listening');
    const port = first.address().port;
    if (used.has(port) || (adjacent && (port === 65535 || used.has(port + 1)))) {
      first.close();
      continue;
    }
    if (adjacent) {
      const second = createServer().listen(port + 1, '127.0.0.1');
      try {
        await once(second, 'listening');
        used.add(port + 1);
        second.close();
      } catch (error) {
        first.close();
        if (error.code !== 'EADDRINUSE') throw error;
        continue;
      }
    }
    first.close();
    used.add(port);
    return port;
  }
}

function postgresFixture(directory, bin) {
  assert.ok(isAbsolute(bin), 'DAPTIN_TEST_POSTGRES_BIN must be an absolute directory');
  const data = join(directory, 'pgdata');
  const socket = join(directory, 'pg');
  mkdirSync(socket, {mode: 0o700});
  const pg = (command, ...args) => execFileSync(join(bin, command), args, {timeout: 45_000});
  pg('initdb', '-D', data, '--username=grant_fixture', '--auth-local=trust', '--auth-host=reject',
    '--encoding=UTF8', '--no-locale');
  const stop = () => pg('pg_ctl', '-D', data, '-w', '-t', '15', '-m', 'fast', 'stop');
  pg('pg_ctl', '-D', data, '-w', '-t', '20', '-l', join(directory, 'postgres.log'),
    '-o', `-h '' -p 5432 -k ${socket} -c unix_socket_permissions=0700`, 'start');
  const params = new URLSearchParams({host: socket, port: '5432', user: 'grant_fixture', sslmode: 'disable'});
  return {type: 'postgres', connection: `postgres:///postgres?${params}`, stop};
}

async function withDaptin(binary, databaseType, run, fixtureSchema = schema) {
  assert.ok(isAbsolute(binary), 'Set the Daptin binary to an absolute executable path');
  const directory = mkdtempSync('/tmp/daptin-sdk-live-');
  let database = {type: 'sqlite3', connection: join(directory, 'fixture.db'), stop() {}};
  let child;
  let exited;
  let passed = false;
  const log = join(directory, 'daptin.log');
  const signal = (name) => {
    if (!child?.pid) return;
    try {
      process.kill(-child.pid, name);
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  };

  try {
    if (databaseType === 'postgres') database = postgresFixture(directory, postgresBin);
    writeFileSync(join(directory, 'schema_sdk_probe.yaml'), fixtureSchema);
    const storage = join(directory, 'storage');
    mkdirSync(storage);
    const ports = new Set();
    const httpPort = await reservePort(ports);
    const httpsPort = await reservePort(ports);
    const cachePort = await reservePort(ports, true);
    const endpoint = `http://127.0.0.1:${httpPort}`;
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('DAPTIN_')));
    const logFile = openSync(log, 'w');
    try {
      child = spawn(binary, [
        '-port', `127.0.0.1:${httpPort}`, '-https_port', `127.0.0.1:${httpsPort}`,
        '-olric_bind_addr', '127.0.0.1', '-olric_port', String(cachePort),
        '-db_type', database.type, '-db_connection_string', database.connection,
        '-local_storage_path', storage, '-runtime', 'test', '-log_level', 'error'
      ], {cwd: directory, env: {...env, DAPTIN_SCHEMA_FOLDER: directory}, detached: true, stdio: ['ignore', logFile, logFile]});
      exited = new Promise((resolve) => {
        child.once('error', resolve);
        child.once('exit', (code, exitSignal) => resolve(new Error(`Daptin exited with ${code ?? exitSignal}`)));
      });
    } finally {
      closeSync(logFile);
    }

    async function waitForReady(afterRestart = false) {
      let sawDrain = !afterRestart;
      for (let attempt = 0; attempt < 300; attempt++) {
        const result = await Promise.race([
          fetch(endpoint + '/ready', {signal: AbortSignal.timeout(1_000)})
            .then(async (response) => { await response.text(); return response.ok; }, () => false),
          exited
        ]);
        if (result instanceof Error) throw result;
        if (!result) sawDrain = true;
        if (result && sawDrain) return;
        await delay(100);
      }
      throw new Error(`Daptin did not become ready (observed drain: ${sawDrain})`);
    }

    async function request(method, path, token, body, status) {
      const headers = {};
      if (token) headers.Authorization = `Bearer ${token}`;
      if (body !== undefined) headers['Content-Type'] = path.startsWith('/api/') ? 'application/vnd.api+json' : 'application/json';
      const response = await fetch(endpoint + path, {
        method, headers, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000)
      });
      const text = await response.text();
      assert.equal(response.status, status, `${method} ${path}: ${text}`);
      return text ? JSON.parse(text) : undefined;
    }

    async function signUp(name, admin) {
      const email = `${name}@test.local`;
      await request('POST', '/action/user_account/signup', admin, {attributes: {
        email, password, passwordConfirm: password, name
      }}, 200);
      const actions = await request('POST', '/action/user_account/signin', undefined, {attributes: {email, password}}, 200);
      const token = actions.find((action) => action.ResponseType === 'client.store.set' && action.Attributes?.key === 'token')?.Attributes.value;
      assert.ok(token, 'sign-in returned a token');
      return token;
    }

    await waitForReady();
    const admin = await signUp('admin');
    await request('POST', '/action/world/become_an_administrator', admin, {}, 200);
    await waitForReady(true);
    await run({endpoint, request, signUp, admin});
    passed = true;
  } catch (error) {
    if (child?.pid) {
      console.error(readFileSync(log, 'utf8').split('\n').slice(-20).join('\n'));
    }
    if (error.isAxiosError) {
      throw new Error(`${error.config?.method} ${error.config?.url}: ${error.message} ${JSON.stringify(error.response?.data)}`);
    }
    throw error;
  } finally {
    try {
      if (child?.pid && child.exitCode === null && child.signalCode === null) {
        signal('SIGTERM');
        const stopped = await Promise.race([
          exited.then(() => true), delay(2_000, false, {ref: false})
        ]);
        if (!stopped && child.exitCode === null && child.signalCode === null) {
          signal('SIGKILL');
          await exited;
        }
      }
    } finally {
      database.stop();
    }
    if (passed) rmSync(directory, {recursive: true, force: true});
    else console.error(`Retained failed fixture at ${directory}`);
  }
}

function clientFor(endpoint, token, scopedUsergroupGrants = false) {
  return new DaptinClient(endpoint, false, {getToken: () => token}, {timeout: 10_000}, {scopedUsergroupGrants}).accessManager;
}

function record(type, attributes, id) {
  return {data: {type, id, attributes}};
}

async function exerciseScopedGrants({endpoint, request, signUp, admin}) {
  const member = await signUp('member', admin);
  const nonmember = await signUp('nonmember', admin);
  const access = clientFor(endpoint, admin, true);
  const memberAccess = clientFor(endpoint, member, true);
  const nonmemberAccess = clientFor(endpoint, nonmember, true);
  const scopedGuest = clientFor(endpoint, undefined, true);
  const status = (code) => (error) => {
    assert.equal(error.response?.status, code, JSON.stringify(error.response?.data) || error.message);
    return true;
  };
  const create = async (type, attributes, token = admin) =>
    (await request('POST', '/api/' + type, token, record(type, attributes), 201)).data.id;

  const group = await create('usergroup', {name: 'Grant team'});
  const secondGroup = await create('usergroup', {name: 'Other team'});
  const first = await create(entity, {title: 'One'});
  const second = await create(entity, {title: 'Two'});
  const list = async (id) => (await access.fetchObjectUsergroups(entity, id)).data;
  const checkGrant = async (id, groupId, permission) => {
    const rows = (await list(id)).filter((row) => row.groupReferenceId === groupId);
    assert.equal(rows.length, 1, `expected one link for ${id} and ${groupId}`);
    const [row] = rows;
    assert.equal(row.permission, permission);
    assert.equal(row.raw.attributes.permission, permission);
    assert.equal(row.raw.attributes.relation_reference_id, groupId);
    assert.equal(row.relationReferenceId, row.raw.id);
    assert.equal(row.group.id, groupId);
    return row;
  };
  const checkAccess = async (id, token, read, update) => {
    await request('GET', `/api/${entity}/${id}`, token, undefined, read);
    await request('PATCH', `/api/${entity}/${id}`, token, record(entity, {title: 'Edited'}, id), update);
  };
  const users = await request('GET', '/api/user_account?page[size]=200', admin, undefined, 200);
  const memberId = users.data.find((entry) => entry.attributes.email === 'member@test.local').id;
  await request('POST', `/api/user_account/${memberId}/relationships/usergroup_id`, admin,
    {data: [{type: 'usergroup', id: group}]}, 204);

  await assert.rejects(access.updateObjectUsergroupPermission(entity, first, group, viewer), status(404));
  await assert.rejects(access.upsertObjectUsergroupPermission(entity, first, group, viewer, {expectedPermission: 0}), status(409));
  await assert.rejects(access.upsertObjectUsergroupPermission('user_account', memberId, group, viewer), status(400));
  await assert.rejects(access.upsertObjectUsergroupPermission(entity, first, 'invalid-group-id', viewer), status(400));
  assert.equal(await access.upsertObjectUsergroupPermission(entity, first, group, viewer), undefined);
  await access.upsertObjectUsergroupPermission(entity, first, secondGroup, editor);
  await access.addObjectUsergroup(entity, second, group);
  const defaultGrant = await checkGrant(second, group, masks.Default);
  await access.upsertObjectUsergroupPermission(entity, second, group, viewer, {expectedPermission: defaultGrant.permission});
  const initial = await checkGrant(first, group, viewer);
  await checkAccess(first, member, 200, 403);
  await checkAccess(first, nonmember, 403, 403);
  await assert.rejects(access.updateObjectUsergroupRelationPermission(entity, initial.relationReferenceId, editor),
    DaptinUnsupportedGrantOperationError);
  await assert.rejects(nonmemberAccess.updateObjectUsergroupPermission(entity, first, group, editor), status(403));
  await assert.rejects(scopedGuest.updateObjectUsergroupPermission(entity, first, group, editor), status(403));
  await assert.rejects(nonmemberAccess.upsertObjectUsergroupPermission(entity, second, secondGroup, editor), status(403));
  await assert.rejects(access.updateObjectUsergroupPermission(entity, first, group, flags.GuestRead), status(422));
  await assert.rejects(access.updateObjectUsergroupPermission(entity, first, group, undefined), TypeError);
  await assert.rejects(access.upsertObjectUsergroupPermission(entity, first, group, editor, {expectedPermission: -1}), TypeError);
  await checkGrant(first, group, viewer);
  assert.equal((await list(second)).length, 1);

  const updates = await Promise.allSettled([
    access.updateObjectUsergroupPermission(entity, first, group, editor, {expectedPermission: viewer}),
    access.updateObjectUsergroupPermission(entity, first, group, editor, {expectedPermission: viewer})
  ]);
  assert.equal(updates.filter((update) => update.status === 'fulfilled').length, 1);
  assert.equal(updates.find((update) => update.status === 'rejected')?.reason.response?.status, 409);
  await checkGrant(first, group, editor);
  await checkAccess(first, member, 200, 200);
  await checkAccess(first, nonmember, 403, 403);
  await assert.rejects(memberAccess.updateObjectUsergroupPermission(entity, first, group, masks.GroupCrud), status(403));
  await assert.rejects(memberAccess.removeObjectUsergroup(entity, first, secondGroup), status(403));

  await access.updateObjectUsergroupPermission(entity, first, group, viewer, {expectedPermission: editor});
  const downgraded = await checkGrant(first, group, viewer);
  assert.equal(downgraded.relationReferenceId, initial.relationReferenceId);
  await checkAccess(first, member, 200, 403);
  await checkAccess(first, nonmember, 403, 403);
  await access.updateObjectUsergroupPermission(entity, first, group, 0);
  await checkGrant(first, group, 0);
  await checkAccess(first, member, 403, 403);
  await access.updateObjectUsergroupPermission(entity, first, group, viewer, {expectedPermission: 0});
  await checkAccess(first, member, 200, 403);
  await access.removeObjectUsergroup(entity, first, group);
  assert.deepEqual((await list(first)).map((row) => row.groupReferenceId), [secondGroup]);
  await assert.rejects(access.updateObjectUsergroupPermission(entity, first, group, viewer, {expectedPermission: 0}), status(409));
  await checkAccess(first, member, 403, 403);
  await checkGrant(first, secondGroup, editor);
  await checkGrant(second, group, viewer);
  await checkAccess(second, member, 200, 403);

  // A resource owner needs Refer on the group and its table, with no group Update.
  const owned = await create(entity, {title: 'Owned by nonmember'}, nonmember);
  const world = await request('GET', '/api/world?page[size]=200', admin, undefined, 200);
  const groupTable = world.data.find((entry) => entry.attributes.table_name === 'usergroup').id;
  const setPermission = (type, id, permission) => request('PATCH', `/api/${type}/${id}`, admin,
    record(type, {permission}, id), 200);
  await setPermission('world', groupTable, flags.GuestPeek | flags.GuestRefer);
  await setPermission('usergroup', group, flags.GuestPeek);
  await assert.rejects(nonmemberAccess.upsertObjectUsergroupPermission(entity, owned, group, viewer), status(403));
  assert.deepEqual(await list(owned), []);
  await setPermission('usergroup', group, flags.GuestPeek | flags.GuestRefer);
  await request('PATCH', `/api/usergroup/${group}`, nonmember, record('usergroup', {name: 'Forbidden'}, group), 403);
  await nonmemberAccess.upsertObjectUsergroupPermission(entity, owned, group, viewer);
  await nonmemberAccess.updateObjectUsergroupPermission(entity, owned, group, editor, {expectedPermission: viewer});
  await checkGrant(owned, group, editor);
  await checkGrant(first, secondGroup, editor);
  await checkGrant(second, group, viewer);
}

async function exerciseLegacyGrants({endpoint, request, admin}) {
  const access = clientFor(endpoint, admin);
  const group = (await request('POST', '/api/usergroup', admin, record('usergroup', {name: 'Legacy team'}), 201)).data.id;
  const object = (await request('POST', '/api/' + entity, admin, record(entity, {title: 'Legacy resource'}), 201)).data.id;
  await access.addObjectUsergroup(entity, object, group);
  const list = async () => (await access.listObjectUsergroups(entity, object)).data;
  const before = await list();
  assert.equal(before.length, 1);
  assert.equal(before[0].groupReferenceId, group);
  assert.notEqual(before[0].permission, viewer);
  await assert.rejects(access.updateObjectUsergroupPermission(entity, object, group, viewer), DaptinUnsupportedGrantOperationError);
  await assert.rejects(access.upsertObjectUsergroupPermission(entity, object, group, viewer), DaptinUnsupportedGrantOperationError);
  await assert.rejects(access.updateObjectUsergroupRelationPermission(entity, before[0].relationReferenceId, viewer),
    DaptinUnsupportedGrantOperationError);
  assert.deepEqual(await list(), before);

  // Demonstrate why a successful linkage response cannot detect scoped-write support.
  await request('PATCH', `/api/${entity}/${object}/relationships/usergroup_id`, admin,
    {data: [{type: 'usergroup', id: group, attributes: {permission: viewer}}]}, 204);
  assert.equal((await list())[0].permission, before[0].permission);
  await access.removeObjectUsergroup(entity, object, group);
  assert.deepEqual(await list(), []);
}

test('scoped grants on Daptin with SQLite', {timeout: 90_000, skip: !modernBinary}, () =>
  withDaptin(modernBinary, 'sqlite3', exerciseScopedGrants));
test('scoped grants on Daptin with PostgreSQL', {timeout: 90_000, skip: !modernBinary || !postgresBin}, () =>
  withDaptin(modernBinary, 'postgres', exerciseScopedGrants));
test('compatibility guard and linkage on legacy Daptin', {timeout: 90_000, skip: !legacyBinary}, () =>
  withDaptin(legacyBinary, 'sqlite3', exerciseLegacyGrants));

const stateEntity = 'sdk_state_probe';
const stateSchema = `Tables:
  - TableName: ${stateEntity}
    Permission: 63
    DefaultPermission: ${masks.UserCrud}
    IsStateTrackingEnabled: true
    Columns:
      - Name: title
        ColumnType: label
        DataType: varchar(100)
StateMachineDescriptions:
  - Name: sdk_state_workflow
    InitialState: pending
    Events:
      - Name: approve
        Src: [pending]
        Dst: approved
`;

test('Node auth, typed updates, and state transitions with a live Daptin server',
  {timeout: 90_000, skip: !modernBinary}, () =>
    withDaptin(modernBinary, 'sqlite3', async ({endpoint, request, signUp, admin}) => {
      const other = await signUp('unprivileged', admin);
      const create = async (title) =>
        (await request('POST', '/api/' + stateEntity, admin, record(stateEntity, {title}), 201)).data.id;
      const first = await create('First');
      const second = await create('Second');

      const sdk = new DaptinClient(endpoint);
      assert.ok(sdk.tokenGetter instanceof InMemoryTokenStore);
      assert.equal(sdk.tokenGetter.getToken(), null);
      sdk.jsonApi.define(stateEntity, {title: ''});
      assert.deepEqual((await sdk.jsonApi.findAll(stateEntity)).data, []);
      const actions = await sdk.authManager.signin('admin@test.local', password);
      const token = sdk.authManager.extractToken(actions);
      assert.ok(token);
      sdk.tokenGetter.setToken(token);
      assert.equal((await sdk.jsonApi.findAll(stateEntity)).data.length, 2);

      await sdk.jsonApi.update(stateEntity, {id: first, title: 'Two-argument update'});
      let persisted = await request('GET', `/api/${stateEntity}/${first}`, admin, undefined, 200);
      assert.equal(persisted.data.attributes.title, 'Two-argument update');
      await sdk.jsonApi.update(stateEntity, first, {id: second, title: 'Three-argument update'});
      persisted = await request('GET', `/api/${stateEntity}/${first}`, admin, undefined, 200);
      assert.equal(persisted.data.attributes.title, 'Three-argument update');
      persisted = await request('GET', `/api/${stateEntity}/${second}`, admin, undefined, 200);
      assert.equal(persisted.data.attributes.title, 'Second');

      const definitions = await request('GET', '/api/smd', admin, undefined, 200);
      const definition = definitions.data.find((row) => row.attributes.name === 'sdk_state_workflow').id;
      const states = sdk.stateMachineManager;
      assert.deepEqual((await states.getForObject(stateEntity, first)).data, []);
      const started = await states.start(definition, {typeName: stateEntity, referenceId: first});
      assert.equal(started.status, 200);
      await states.start(definition, {typeName: stateEntity, referenceId: second});
      const firstState = (await states.getForObject(stateEntity, first, definition)).data;
      const secondState = (await states.getForObject(stateEntity, second)).data;
      assert.equal(firstState.length, 1);
      assert.equal(secondState.length, 1);
      assert.notEqual(firstState[0].id, secondState[0].id);
      assert.equal(firstState[0].attributes.current_state, 'pending');
      assert.equal((await states.event(stateEntity, firstState[0].id, 'approve')).status, 200);
      assert.equal((await states.getForObject(stateEntity, first, definition)).data[0].attributes.current_state, 'approved');
      assert.equal((await states.getForObject(stateEntity, second)).data[0].attributes.current_state, 'pending');
      await assert.rejects(states.event(stateEntity, firstState[0].id, 'approve'), (error) => {
        assert.ok(error instanceof StateMachineHttpError);
        assert.equal(error.status, 400);
        assert.equal(error.data.errors[0].title, 'Invalid Transition');
        return true;
      });

      // Let a non-owner see the state and subject while denying the definition's Execute permission.
      const grantRead = (type, id) => request('PATCH', `/api/${type}/${id}`, admin,
        record(type, {permission: masks.UserCrud | flags.GuestPeek | flags.GuestRead}, id), 200);
      await grantRead(stateEntity, second);
      await grantRead(stateEntity + '_state', secondState[0].id);
      await grantRead('smd', definition);
      const tables = await request('GET', '/api/world?page[size]=200', admin, undefined, 200);
      const stateTable = tables.data.find((row) => row.attributes.table_name === stateEntity + '_state').id;
      await request('PATCH', '/api/world/' + stateTable, admin,
        record('world', {permission: flags.GuestPeek | flags.GuestRead | flags.GuestCreate}, stateTable), 200);
      const denied = new DaptinClient(endpoint, false, new InMemoryTokenStore(other));
      await assert.rejects(denied.stateMachineManager.event(stateEntity, secondState[0].id, 'approve'), (error) => {
        assert.ok(error instanceof StateMachineHttpError);
        assert.equal(error.status, 403);
        return true;
      });

      await sdk.authManager.signout();
      assert.equal(sdk.tokenGetter.getToken(), null);
      assert.deepEqual((await sdk.jsonApi.findAll(stateEntity)).data.map((row) => row.id), [second]);
    }, stateSchema));
