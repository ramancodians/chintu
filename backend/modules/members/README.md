# members

Owner-issued team invitations for a business (port of D10 `modules/mcp/membership.ts` + `routes/mcp-membership.ts`).

- Model: `BusinessInvitation` (`prisma/schema/members.prisma`); accepting upserts `BusinessMembership` (base.prisma).
- Roles: `MANAGER | STAFF | FRONT_DESK` (generic; the UI shows industry words from `shared/industries.ts`).
- Delegable scopes: every `biz:*` scope except the owner-only `biz:business:write`, `biz:members:manage` and
  `biz:website:write` (`MEMBER_SCOPES` here, `MCP_OWNER_ONLY_SCOPES` in `modules/mcp/auth.ts`).
- Invitations are link-only (`APP_URL/invite#token=...`, 72 h). Only a verified account whose email matches can accept.
  The token is `HMAC(JWT_SECRET, invitationId)`; only its sha256 is stored.
- REST: `createMembersRouter(prisma, jwtSecret)` mounted at `/api/members` (see `router.ts` for routes). Owner routes act on
  the caller's primary business (`User.businessId`). Preview/accept responses carry `business: { id, name }`.
- MCP: `mcp-tools.ts` — `list_memberships`, `prepare_membership_invitation` (MEMBERSHIP_INVITE),
  `prepare_membership_revocation` (MEMBERSHIP_REVOKE). Owner only; scopes `biz:members:manage` + `biz:business:read`.
- Revoking a member sets `BusinessMembership.status = REVOKED`; the MCP credential verifier refuses non-ACTIVE members
  and lazily revokes their grants.
