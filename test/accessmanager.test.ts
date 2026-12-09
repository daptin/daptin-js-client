import {
  AccessManager,
  addPermission,
  decodePermission,
  DaptinPermissionFlags,
  DaptinPermissionSets,
  DaptinUnsupportedGrantOperationError,
  hasPermission,
  removePermission,
  summarizePermission
} from '../lib/clients/accessmanager';

describe('AccessManager permission helpers', () => {
  test('exports Daptin backend permission bit values', () => {
    expect(DaptinPermissionFlags.GuestPeek).toBe(1);
    expect(DaptinPermissionFlags.GuestRead).toBe(2);
    expect(DaptinPermissionFlags.UserRead).toBe(256);
    expect(DaptinPermissionFlags.GroupRead).toBe(32768);
    expect(DaptinPermissionFlags.GroupUpdate).toBe(131072);
    expect(DaptinPermissionSets.Default).toBe(561441);
    expect(DaptinPermissionSets.AllowAll).toBe(2097151);
  });

  test('adds removes decodes and summarizes permission bits', () => {
    const readWrite = addPermission(DaptinPermissionFlags.GroupRead, DaptinPermissionFlags.GroupUpdate);

    expect(hasPermission(readWrite, DaptinPermissionFlags.GroupRead)).toBe(true);
    expect(hasPermission(readWrite, DaptinPermissionFlags.GroupDelete)).toBe(false);
    expect(removePermission(readWrite, DaptinPermissionFlags.GroupRead)).toBe(DaptinPermissionFlags.GroupUpdate);
    expect(decodePermission(readWrite).group.update).toBe(true);
    expect(summarizePermission(readWrite)).toEqual([
      {scope: 'group', action: 'read', flag: DaptinPermissionFlags.GroupRead},
      {scope: 'group', action: 'update', flag: DaptinPermissionFlags.GroupUpdate}
    ]);
  });

  test('supports finite numeric strings through the manager permission methods', () => {
    const manager = new AccessManager({endpoint: ''} as any, {getToken: () => ''}, jest.fn() as any);
    const flag = DaptinPermissionFlags.GroupRead;

    expect(manager.hasPermission(String(flag), flag)).toBe(true);
    expect(manager.addPermission('invalid', flag)).toBe(flag);
    expect(manager.removePermission(String(flag), flag)).toBe(0);
    expect(manager.decodePermission(Infinity).group.read).toBe(false);
    expect(manager.summarizePermission(' ')).toEqual([]);
  });
});

describe('AccessManager object usergroup helpers', () => {
  const appConfig = {endpoint: 'http://localhost:6336'};
  const tokenGetter = {getToken: jest.fn(() => 'test-token')};

  beforeEach(() => {
    tokenGetter.getToken.mockClear();
  });

  test('fetches object usergroups and normalizes relation and group reference ids', async () => {
    const response = {
      data: [{
        type: 'usergroup',
        id: 'relation-row-ref',
        attributes: {
          name: 'Editors',
          permission: 32768,
          reference_id: 'relation-row-ref',
          relation_reference_id: 'target-usergroup-ref',
          relation_created_at: '2026-05-25T10:35:46+05:30',
          relation_updated_at: '2026-05-25T10:36:46+05:30'
        }
      }],
      meta: {total: 1}
    };
    const axios = jest.fn().mockResolvedValue({data: response});
    const accessManager = new AccessManager(appConfig as any, tokenGetter, axios as any);

    const result = await accessManager.listObjectUsergroups('template', 'template-ref', {
      'page[size]': 10,
      'page[number]': 1
    });

    expect(result.data[0]).toMatchObject({
      type: 'usergroup',
      relationReferenceId: 'relation-row-ref',
      groupReferenceId: 'target-usergroup-ref',
      permission: 32768,
      relationCreatedAt: '2026-05-25T10:35:46+05:30',
      relationUpdatedAt: '2026-05-25T10:36:46+05:30',
      group: {
        id: 'target-usergroup-ref',
        reference_id: 'target-usergroup-ref',
        name: 'Editors'
      }
    });
    expect(result.raw).toBe(response);
    expect(axios).toHaveBeenCalledWith({
      url: 'http://localhost:6336/api/template/template-ref/usergroup_id',
      method: 'GET',
      headers: {
        Authorization: 'Bearer test-token'
      },
      params: {
        'page[size]': 10,
        'page[number]': 1
      },
      data: undefined
    });
  });

  test('preserves grant readback with string masks, missing masks and partial metadata', async () => {
    const raw = {
      data: [
        {attributes: {permission: '49152', reference_id: 'link', relation_reference_id: 'group'}},
        {type: 'usergroup', attributes: {permission: null}},
        {type: 'usergroup'}
      ],
      links: {next: '/next'}
    };
    const axios = jest.fn().mockResolvedValueOnce({data: raw}).mockResolvedValueOnce({data: null});
    const accessManager = new AccessManager(appConfig as any, {getToken: () => ''}, axios as any);

    const result = await accessManager.fetchObjectUsergroups('template', 'template-ref');

    expect(result.links).toEqual(raw.links);
    expect(result.data[0]).toMatchObject({
      type: 'usergroup', relationReferenceId: 'link', groupReferenceId: 'group', permission: 49152
    });
    expect(result.data.slice(1).map((row) => row.permission)).toEqual([null, null]);
    expect(axios.mock.calls[0][0].headers).toEqual({});
    await expect(accessManager.listObjectUsergroups('template', 'template-ref')).resolves.toMatchObject({data: []});
  });

  test('adds an object usergroup relation through the parent relationship payload', async () => {
    const axios = jest.fn().mockResolvedValue({data: {data: {type: 'template'}}});
    const accessManager = new AccessManager(appConfig as any, tokenGetter, axios as any);

    await accessManager.addObjectUsergroup('template', 'template-ref', 'group-ref');

    expect(axios).toHaveBeenCalledWith({
      url: 'http://localhost:6336/api/template/template-ref',
      method: 'PATCH',
      headers: {
        Authorization: 'Bearer test-token'
      },
      params: undefined,
      data: {
        data: {
          type: 'template',
          id: 'template-ref',
          relationships: {
            usergroup_id: {
              data: [{type: 'usergroup', id: 'group-ref'}]
            }
          }
        }
      }
    });
  });

  test('removes an object usergroup relation through the relationship linkage route', async () => {
    const axios = jest.fn().mockResolvedValue({data: ''});
    const accessManager = new AccessManager(appConfig as any, tokenGetter, axios as any);

    await accessManager.removeObjectUsergroup('template', 'template-ref', 'group-ref');

    expect(axios).toHaveBeenCalledWith({
      url: 'http://localhost:6336/api/template/template-ref/relationships/usergroup_id',
      method: 'DELETE',
      headers: {
        Authorization: 'Bearer test-token'
      },
      params: undefined,
      data: {
        data: [{type: 'usergroup', id: 'group-ref'}]
      }
    });
  });

  const viewer = DaptinPermissionFlags.GroupPeek | DaptinPermissionFlags.GroupRead;
  const editor = viewer | DaptinPermissionFlags.GroupUpdate;

  function scopedManager(axios: jest.Mock) {
    return new AccessManager(appConfig as any, tokenGetter, axios as any, {scopedUsergroupGrants: true});
  }

  test('patches one existing grant by group ID with zero as a valid precondition', async () => {
    const axios = jest.fn().mockResolvedValue({status: 204, data: ''});
    const result = await scopedManager(axios).updateObjectUsergroupPermission(
      'team notes', 'note/ref', 'group-ref', editor,
      {expectedPermission: 0, params: {'page[size]': 1}}
    );

    expect(result).toBeUndefined();
    expect(axios).toHaveBeenCalledTimes(1);
    expect(axios).toHaveBeenCalledWith({
      url: 'http://localhost:6336/api/team%20notes/note%2Fref/relationships/usergroup_id',
      method: 'PATCH',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/vnd.api+json'
      },
      params: undefined,
      data: {data: [{type: 'usergroup', id: 'group-ref', attributes: {
        permission: editor,
        expected_permission: 0
      }}]}
    });
  });

  test('upserts one grant with an explicit zero mask and no precondition', async () => {
    const axios = jest.fn().mockResolvedValue({status: 204, data: ''});
    const result = await scopedManager(axios).upsertObjectUsergroupPermission(
      'template', 'template-ref', 'group-ref', 0
    );

    expect(result).toBeUndefined();
    expect(axios).toHaveBeenCalledTimes(1);
    expect(axios).toHaveBeenCalledWith({
      url: 'http://localhost:6336/api/template/template-ref/relationships/usergroup_id',
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/vnd.api+json'
      },
      params: undefined,
      data: {data: [{type: 'usergroup', id: 'group-ref', attributes: {permission: 0}}]}
    });
  });

  test.each([403, 404, 409, 422])('propagates server status %i without retrying', async (status) => {
    const error = {response: {status}};
    const axios = jest.fn().mockRejectedValue(error);

    await expect(scopedManager(axios).updateObjectUsergroupPermission(
      'template', 'template-ref', 'group-ref', viewer
    )).rejects.toBe(error);
    expect(axios).toHaveBeenCalledTimes(1);
  });

  test('blocks grant writes by default and retires the join-row method', async () => {
    const axios = jest.fn();
    const accessManager = new AccessManager(appConfig as any, tokenGetter, axios as any);

    await expect(accessManager.updateObjectUsergroupPermission('template', 'template-ref', 'group-ref', viewer))
      .rejects.toBeInstanceOf(DaptinUnsupportedGrantOperationError);
    await expect(accessManager.upsertObjectUsergroupPermission('template', 'template-ref', 'group-ref', viewer))
      .rejects.toBeInstanceOf(DaptinUnsupportedGrantOperationError);
    await expect(scopedManager(axios).updateObjectUsergroupRelationPermission('template', 'join-row-ref', viewer))
      .rejects.toBeInstanceOf(DaptinUnsupportedGrantOperationError);
    expect(axios).not.toHaveBeenCalled();
  });

  test.each([undefined, null, NaN, Infinity, -1, 1.5, '49152', Number.MAX_SAFE_INTEGER + 1])(
    'rejects an invalid mask %p before making a relationship request',
    async (mask) => {
      const axios = jest.fn();
      await expect(scopedManager(axios).updateObjectUsergroupPermission(
        'template', 'template-ref', 'group-ref', mask as number
      )).rejects.toThrow('permission must be a non-negative safe integer');
      expect(axios).not.toHaveBeenCalled();
    }
  );

  test.each([-1, 0.5])('rejects invalid precondition %p before making a relationship request', async (expectedPermission) => {
    const axios = jest.fn();
    await expect(scopedManager(axios).upsertObjectUsergroupPermission(
      'template', 'template-ref', 'group-ref', viewer, {expectedPermission}
    )).rejects.toThrow('expectedPermission must be a non-negative safe integer');
    expect(axios).not.toHaveBeenCalled();
  });
});
