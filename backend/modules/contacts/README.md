# Contacts (contact book)

A per-business contact book. When Chintu calls or messages someone on the owner's behalf, the recipient must come
from this book: never a number the model made up, never another business's people.

## Design

One lookup over three tables. Nothing is copied between them.

| kind       | table      | what it holds                                                     | editable here |
| ---------- | ---------- | ----------------------------------------------------------------- | ------------- |
| `contact`  | `Contact`  | people who are not customers or staff: suppliers, vendors, family | yes           |
| `customer` | `Customer` | the business module's customers (search shows ACTIVE only)        | no            |
| `staff`    | `Staff`    | the business module's staff (search shows active only)            | no            |

- Ids are `<kind>:<row id>` (`contact:clx…`, `customer:clx…`, `staff:clx…`), so an id always says which table it
  points at. A bare row id or an unknown kind resolves to `null`.
- Every read and write filters by `businessId`, and that id always comes from trusted context: the JWT user's
  `User.businessId` (REST), `principal.businessId` (MCP) or `ToolContext.businessId` (Assistant). Model arguments
  never carry a business id. An id from another business resolves to `null` / `NOT_FOUND`.
- Phones are stored and returned as E.164 (`lib/phone.ts`, India default `+91`). Staff phones are free text, so
  they are normalized on the way out (`null` when they cannot be dialled).
- Adding or editing a contact fails with `DUPLICATE` when the number already belongs to a contact, customer or staff
  member of the same business. The same number may exist in two different businesses.
- Guardrail: `checkRecipient` (modules/guardrail/rules.ts) counts a `Contact` of the same business as a known
  recipient (`kind: 'contact'`, not team), so rate limits and quiet hours still apply.

## Interface for other modules (`index.ts`)

```ts
interface BusinessContact {
  id: string;
  kind: 'contact' | 'customer' | 'staff';
  name: string;
  phone: string | null; // E.164
  email: string | null;
  notes?: string | null;
  label?: string | null; // contact-book relationship, null for customers/staff
}
searchBusinessContacts(prisma, businessId, query, limit?) // name or phone fragment, case-insensitive; default 10, max 50
getBusinessContact(prisma, businessId, id) // → BusinessContact | null
```

## Surfaces

- REST `/api/contacts` (`requireUserAuth`): `GET /?q=&limit=`, `GET /:id`, `POST /`, `PATCH /:id`, `DELETE /:id`.
  Writes apply to `Contact` rows only.
- MCP (scopes `biz:customers:read|write`, so existing grants keep working): `search_contacts`, `get_contact`,
  `prepare_contact_create`, `prepare_contact_update`, `prepare_contact_deletion` → `commit_operation`
  (actions `CONTACT_BOOK_CREATE|UPDATE|DELETE`).
- In-app Assistant: `contacts_search`, `contacts_add`, `contacts_update` (registered with `registerDefaultTools`).
  Add/update are marked `sideEffect: true`, so the Guardrail checks them before they run.

## Data

`Contact` (`prisma/schema/contacts.prisma`, migration `20261130120000_contact_book`): businessId, name, nameKey,
phone (E.164), email, label, notes, createdBy. Indexed on (businessId, nameKey) and (businessId, phone).

## Tests

`contacts.test.ts`: id parsing, input normalization, and tenancy (search/get/update/delete/duplicates) against an
in-memory Prisma stand-in, always run. The Postgres block (tenancy + guardrail `checkRecipient`) needs
`CHINTU_TEST_DATABASE_URL` and is skipped without it.
