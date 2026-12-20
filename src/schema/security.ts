import type { Expr } from "../core/expr.ts";
import type { LocalizedText } from "../core/locale.ts";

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

export type AccessScope = "own" | "team" | "department" | "tenant" | "all";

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

export interface RowPolicyDef {
  readonly entity: string;
  readonly operations: readonly ("read" | "create" | "update" | "delete" | "transition")[];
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

export interface TenancyConfig {
  readonly mode: "single" | "sharedSchema" | "databasePerTenant";
  readonly allowSelfServiceSignup?: boolean;
  readonly plans?: readonly {
    readonly key: string;
    readonly label: LocalizedText;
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
