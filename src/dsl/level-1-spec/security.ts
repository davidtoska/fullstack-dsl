import type { Expr } from "../../core/expr.ts";
import type { LocalizedText } from "../../core/locale.ts";

/**
 * Security, authentication, multi-tenancy, RBAC/ABAC, and compliance definitions.
 *
 * Security is a first-class part of the specification so every generator
 * enforces identical authn, authz, row-level scoping, and PII redaction rules.
 */

export type AuthScheme =
  | {
      readonly kind: "sessionCookie";
      readonly cookieName?: string;
      readonly ttlMinutes: number;
      readonly sameSite?: "strict" | "lax";
      readonly requireMfaForAdmins?: boolean;
    }
  | {
      readonly kind: "bearerJwt";
      readonly issuer?: string;
      readonly audience?: string;
      readonly accessTokenMinutes: number;
      readonly refreshTokenDays?: number;
    }
  | {
      readonly kind: "apiKey";
      readonly headerName?: string;
      readonly prefix?: string;
      readonly scopedPermissions: boolean;
    }
  | {
      readonly kind: "oidc";
      readonly providerName: string;
      readonly allowJitProvisioning?: boolean;
    };

export const ACCESS_SCOPES = ["own", "team", "department", "tenant", "all"] as const;
export type AccessScope = (typeof ACCESS_SCOPES)[number];

export interface PermissionDef {
  readonly description: LocalizedText;
  /** Scopes supported when this permission is granted on a role. */
  readonly scopes?: readonly AccessScope[];
  /** Marks high-risk operations (e.g. require MFA, written reason, or dual approval). */
  readonly sensitive?: boolean;
  readonly requireDualApproval?: boolean;
}

export interface RoleDef {
  readonly label: LocalizedText;
  readonly description?: LocalizedText;
  /** Map of permission key -> granted scope (or `true` for unscoped). */
  readonly grants: Readonly<Record<string, AccessScope | true>>;
  readonly isAdmin?: boolean;
}

/** What a row policy can hold for. */
export const ROW_POLICY_OPERATIONS = ["read", "create", "update", "delete", "transition"] as const;

export interface RowPolicyDef {
  readonly entity: string;
  readonly operations: readonly (typeof ROW_POLICY_OPERATIONS)[number][];
  /** Standard hierarchical scope field mapping. */
  readonly scopeMapping?: {
    readonly ownerField?: string;
    readonly teamField?: string;
    readonly departmentField?: string;
    readonly tenantField?: string;
  };
  /** Optional custom ABAC predicate evaluated against record + actor context. */
  readonly rule?: Expr<boolean>;
}

/**
 * Who may see or set one field, when that is fewer than those who may read or
 * write the record.
 *
 * The permission comes on top of the record's own access and never widens it.
 * It is held or not held, for every record alike, so it declares no scopes.
 * Whoever may not see a field may not set it either.
 */
export interface FieldAccessDef {
  /** Permission needed to see the field. Default: whoever may read the record. */
  readonly read?: string;
  /** Permission needed to set or change it in a write DTO. Default: whoever may write the record. Transitions have a permission of their own. */
  readonly write?: string;
}

/**
 * What one limit of a plan counts, per tenant.
 *
 * A number with a name is not a limit: a target must know what to count
 * before it can refuse the one too many.
 */
export type PlanLimitDef =
  | {
      /** Members of the tenant that can sign in. */
      readonly counts: "users";
      /** What is counted, in words: "members". */
      readonly label?: LocalizedText;
    }
  | {
      /** Rows of an entity. */
      readonly counts: "rows";
      readonly entity: string;
      /** Count only the rows created in the current calendar month. The entity needs the "timestamps" trait. */
      readonly per?: "month";
      /** What is counted, in words: "invoices". Defaults to the entity's plural label. */
      readonly label?: LocalizedText;
    };

export const TENANCY_MODES = ["single", "sharedSchema", "databasePerTenant"] as const;

export interface TenancyConfig {
  readonly mode: (typeof TENANCY_MODES)[number];
  readonly allowSelfServiceSignup?: boolean;
  /** The limits plans can set, and what each of them counts. */
  readonly limits?: Readonly<Record<string, PlanLimitDef>>;
  readonly plans?: readonly {
    readonly key: string;
    readonly label: LocalizedText;
    /** How many of each declared limit the plan allows. A limit a plan leaves out is not limited. */
    readonly limits?: Readonly<Record<string, number>>;
    readonly features?: readonly string[];
  }[];
}

export interface SecurityConfig {
  readonly authSchemes: readonly AuthScheme[];
  readonly tenancy: TenancyConfig;
  readonly permissions: Readonly<Record<string, PermissionDef>>;
  readonly roles: Readonly<Record<string, RoleDef>>;
  readonly rowPolicies?: readonly RowPolicyDef[];
  /** Entity -> field -> the permissions the field asks for. A field left out follows the record. */
  readonly fieldAccess?: Readonly<Record<string, Readonly<Record<string, FieldAccessDef>>>>;
  readonly passwordPolicy?: {
    readonly minLength: number;
    readonly requireMfa?: boolean;
  };
  readonly audit?: {
    readonly enabled: boolean;
    readonly immutableLog?: boolean;
    readonly retentionDays?: number;
    readonly redactPrivacyLevels?: readonly ("pii" | "sensitive" | "secret")[];
  };
  readonly defaultRateLimit?: {
    readonly requestsPerMinute: number;
    readonly burst?: number;
  };
}
