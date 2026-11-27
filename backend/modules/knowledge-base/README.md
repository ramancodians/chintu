# knowledge-base

A per-business knowledge base: one **Obsidian-compatible vault** per business, holding Markdown notes with strict YAML
frontmatter plus an Obsidian **Bases** file (`.base`) for querying them. No D10 equivalent.

## Storage

- Vault per business: `<KB_ROOT>/<businessId>/`. `KB_ROOT` is `KNOWLEDGE_BASE_ROOT`, or `backend/data/knowledge`
  by default (gitignored).
- All I/O goes through `KnowledgeStore` (`storage.ts`: `read`, `write`, `list`, `delete`). `FsKnowledgeStore` is the
  local-disk implementation. To move to object storage or a mounted volume, implement the interface and pass it to
  `configureKnowledgeBase(prisma, profiles, store)` in `backend/index.ts`.
- **Production:** `KB_ROOT` must sit on a persistent volume that is backed up. A container's filesystem disappears on
  redeploy. Today the vaults can be rebuilt from `BusinessProfile` rows, because every note is generated. Once
  people write notes by hand, the volume is the only copy.
- Writes go to a temp file first and are then renamed, so readers never see a half-written note. Notes are limited to
  1 MB, and a listing returns at most 2,000 entries.

## Tenant isolation

- The `businessId` always comes from the server: REST uses `User.businessId` of the JWT user, and MCP uses
  `principal.businessId`. No route accepts a business id from the client.
- `normalizeNotePath` refuses all of the following: absolute paths, drive letters, backslashes, NUL, empty segments,
  `.` and `..`, hidden segments (a leading dot), characters outside letters, digits and ` _-().,&'+`, and any extension
  other than `.md` or `.base`.
- `FsKnowledgeStore` resolves the path inside the vault. It then checks that the **real** path of the parent
  directory, after following symlinks, is still inside the vault's real path. It also refuses a target that is a
  symlink or not a regular file. A vault directory that is a symlink is refused too. Listing skips symlinks and
  dotfiles.

## Vault layout

```
<businessId>/
  Business Profile.md      generated from the business-profiler (type: business-profile)
  Knowledge.base           Obsidian Bases: one table view per note type + "All notes" grouped by type
  Templates/               Obsidian core Templates plugin files, one per note type
    business-profile.md  person.md  service.md  listing.md  source.md
  people/ services/ listings/ sources/    folders for future note types (created when a note is written)
```

Only `Business Profile.md` is generated today. The other types are scaffolded as templates.

## Templates (`templates.ts`)

`NOTE_TYPES` defines each type's folder and its ordered, snake_case properties. Every note carries all of its type's
properties, and unknown values are left blank. The frontmatter is emitted by `frontmatter.ts`. It follows the Obsidian
property types:

- text is always double-quoted
- numbers are bare
- dates are bare `YYYY-MM-DD`
- lists are YAML block lists
- tags carry no `#`

`business-profile` has these properties: `type`, `template_version`, `business_id`, `place_id`, `name`, `industry`,
`category`, `city`, `state`, `country`, `phone`, `email`, `website`, `rating` (number), `review_count` (number),
`established_year` (number), `socials` (list of URLs), `tags` (list), `sources` (list of URLs that were fetched
successfully), `created` (date), `updated` (date), and `profile_status`.

The body has these sections, and empty ones are left out: About, Contact, Location, Online presence, People, Listings,
Sources. Every fact that has a source in `fieldSources`, or a per-item `sourceUrl`, links to it. Nothing is added
beyond what the profile holds.

### Regeneration

`syncBusinessProfile(businessId)` runs at these points:

- when the profiler reaches DONE (`profiler.onDone`)
- after onboarding (`createBusinessRouter` `onOnboarded`)
- on `GET /business-profile`
- on MCP `list_knowledge_notes`

It uses the profile of the business's **own** `Business.placeId`. It is idempotent:

- The file is rewritten only when its content changes. `updated` is the profile's completion date.
- `created` is kept from the existing note.
- Everything after `<!-- d10:generated:end -->` belongs to the user and is kept.

`Knowledge.base` and the templates are written only when they are missing, so edits made in Obsidian survive.

## Bases (`bases.ts`)

The syntax follows https://obsidian.md/help/bases/syntax. The file has a global `filters` key that combines
`file.ext == "md"`, `file.hasProperty("type")` and `not` with `file.inFolder("Templates")`. It also has one
`formulas` entry, `source_count`, and `properties` with `displayName` values. Under `views` there is a `type: table`
view per note type, each with `filters`, `type == "<type>"` and `order` columns. A final "All notes" view uses
`groupBy: note.type`. Only documented keys are used. Sorting is view state that Obsidian saves once someone changes
it in the app.

## Surfaces

- REST (`router.ts`, JWT, mounted at `/api/knowledge-base`):
  - `GET /business-profile` returns `{ note: { path, markdown, frontmatter, stored } }`, or 404 until the note
    exists.
  - `GET /business-profile?placeId=` is for onboarding. If the place is the business's own, it returns the stored
    note. Otherwise it returns a preview rendered from the public profile with `stored: false`, writes nothing and
    leaves `business_id` blank. It returns 404 until the profile is DONE.
  - `GET /notes` returns `{ notes: [{ path, size, updatedAt }] }`.
  - `GET /note?path=` returns `{ note }`.
  - Clients cannot write.
- MCP (`mcp-tools.ts`, `biz:business:read`): `list_knowledge_notes` and `read_knowledge_note`.
- Client: `@chintu/core` `knowledgeBaseApi`.

## Env

`KNOWLEDGE_BASE_ROOT` is optional.
