# Daptin Access API Shapes

## Permission Bits

Permission bit constants match Daptin backend `auth.AuthPermission` values:

| Scope | Peek | Read | Create | Update | Delete | Execute | Refer |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Guest | 1 | 2 | 4 | 8 | 16 | 32 | 64 |
| User | 128 | 256 | 512 | 1024 | 2048 | 4096 | 8192 |
| Group | 16384 | 32768 | 65536 | 131072 | 262144 | 524288 | 1048576 |

Backend aggregate values exposed by the SDK:

| Name | Value |
| --- | ---: |
| GuestCrud | 95 |
| UserCrud | 12160 |
| GroupCrud | 1556480 |
| Default | 561441 |
| AllowAll | 2097151 |

## Add Object Usergroup

Adding an object to a usergroup uses the parent resource PATCH shape. Daptin
creates or keeps the join row.

```http
PATCH /api/template/{template_reference_id}
Authorization: Bearer <token>
Content-Type: application/json

{
  "data": {
    "type": "template",
    "id": "{template_reference_id}",
    "relationships": {
      "usergroup_id": {
        "data": [
          {
            "type": "usergroup",
            "id": "{usergroup_reference_id}"
          }
        ]
      }
    }
  }
}
```

This helper uses the server's default mask. Use the scoped upsert below to
supply a mask at creation time.

## List Object Usergroups

Fetching object usergroups uses Daptin's relation endpoint and preserves caller
pagination/query params.

```http
GET /api/template/{template_reference_id}/usergroup_id?page[size]=10&page[number]=1
Authorization: Bearer <token>
```

The response rows use two different reference ids:

```json
{
  "data": [
    {
      "type": "usergroup",
      "id": "019e5e2a-e14b-72bf-8330-a09655fdb4ce",
      "attributes": {
        "name": "sdk-access-read-{suffix}",
        "permission": 2097151,
        "reference_id": "019e5e2a-e14b-72bf-8330-a09655fdb4ce",
        "relation_reference_id": "019e5e2a-e147-7b2f-8c40-b19954dc324c",
        "relation_created_at": "2026-05-25T13:35:29...",
        "relation_updated_at": "2026-05-25T13:35:29..."
      }
    }
  ]
}
```

Important:

- `data[].id` and `attributes.reference_id` are the relation row reference id.
- `attributes.relation_reference_id` is the target `usergroup` reference id.
- `attributes.permission` is the relation row permission for that group on that
  object.

The SDK normalizes this into `DaptinObjectUsergroupAccess` rows with explicit
`relationReferenceId`, `groupReferenceId`, `permission`, relation timestamps,
and a `group` object.

## Write a Scoped Grant

Daptin v0.13.79 introduced the supported grant contract. Enable
`scopedUsergroupGrants` on `DaptinClient` only for a server implementing it.
Older servers such as v0.13.76 can accept the linkage write while ignoring
its `permission` field.

```http
PATCH /api/template/{template_reference_id}/relationships/usergroup_id
Authorization: Bearer <token>
Content-Type: application/vnd.api+json

{
  "data": [{
    "type": "usergroup",
    "id": "{usergroup_reference_id}",
    "attributes": {
      "permission": 180224,
      "expected_permission": 49152
    }
  }]
}
```

- `updateObjectUsergroupPermission` sends PATCH and requires an existing grant.
  A missing link returns `404` when the caller omits the precondition.
- `upsertObjectUsergroupPermission` sends POST to create a grant with an explicit
  mask or update an existing grant. Each request targets exactly one link.
- `expectedPermission` is optional. If supplied, a missing link or a different
  stored mask returns `409`. The precondition can use a legacy stored mask
  containing nongroup bits. The new mask accepts Group bits only.
- Both methods resolve with no response body. Read the persisted mask through
  the list route and match on `groupReferenceId`. Readback requires permission
  to see the relationship.
- An administrator can manage grants. A resource owner needs Update access to
  the resource and its table, and Refer access to the group and its table.
  Account membership uses its separate identifier-only relationship API.

The historical `updateObjectUsergroupRelationPermission` helper now rejects with
`DaptinUnsupportedGrantOperationError`. Use the resource ID and target group ID
with the scoped helper. The SDK retains the old `params` option for source
compatibility. Scoped writes use no lookup or list query parameters.

## Remove Object Usergroup

Removing one object/usergroup relation uses Daptin's relationship linkage route:

```http
DELETE /api/template/{template_reference_id}/relationships/usergroup_id
Authorization: Bearer <token>
Content-Type: application/json

{
  "data": [
    {
      "type": "usergroup",
      "id": "{usergroup_reference_id}"
    }
  ]
}
```

A permission mask of `0` clears the grant and leaves the relationship in place.
Targeted DELETE removes the relationship under the server's unlink permissions.

## Run the Live SDK Tests

Build the SDK, then supply absolute paths to the released Daptin binaries.
Each test starts a separate loopback-only server with a temporary schema,
database, and storage directory. The PostgreSQL test also starts its own
cluster on a private Unix socket. Omit the PostgreSQL path to run SQLite only.

```sh
npm run build
DAPTIN_SCOPED_GRANTS_BINARY=/path/to/v0.13.79/daptin \
DAPTIN_LEGACY_GRANTS_BINARY=/path/to/v0.13.76/daptin \
DAPTIN_TEST_POSTGRES_BIN=/path/to/postgres/bin \
node --test test/accessmanager.live.cjs
```
