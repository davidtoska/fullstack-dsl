import type { AccessScope } from "../../../../src/dsl/level-1-spec/security.ts";

export type { AuthScheme, AccessScope, PermissionDef, RoleDef, RowPolicyDef, FieldAccessDef, PlanLimitDef, TenancyConfig, SecurityConfig } from "../../../../src/dsl/level-1-spec/security.ts";

export const ACCESS_SCOPES = ["own", "team", "department", "tenant", "all"] as const satisfies readonly AccessScope[];

/** What a row policy can hold for. */
export const ROW_POLICY_OPERATIONS = ["read", "create", "update", "delete", "transition"] as const;

export const TENANCY_MODES = ["single", "sharedSchema", "databasePerTenant"] as const;
