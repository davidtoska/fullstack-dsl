import { error, warning, type Diagnostic } from "../core/diagnostics.ts";
import { closestMatch, own } from "../core/naming.ts";
import type { TypeDescriptor } from "../core/types.ts";
import type { AppSpec } from "../dsl/level-1-spec/app.ts";
import {
  dtoFieldAccess,
  findField,
  mayUseField,
  resolveActions,
  resolveSecurity,
  ROW_SCOPES,
  type ResolvedAction,
  type ResolvedDto,
  type ResolvedEntity,
  type RowOperation,
  type RowScope,
} from "./resolve.ts";

/**
 * Third validation pass: access control and tenancy must be *enforceable*.
 *
 * A role, a permission, or a row policy that names things which exist can
 * still describe access nobody can decide: a scope with no field behind it, a
 * permission no role holds, a tenant-scoped table referenced from a shared
 * one. Such a spec compiles to a backend that either lets too much through or
 * nothing at all, so these are reported here rather than discovered there.
 */

const SCOPE_MAPPING_KEYS = [
  ["ownerField", "own"],
  ["teamField", "team"],
  ["departmentField", "department"],
] as const;

const describeType = (type: TypeDescriptor): string =>
  type.kind === "string" && type.format !== undefined ? `a ${type.format} string` : type.kind === "string" ? "free text" : `of type "${type.kind}"`;

const quoteList = (items: readonly string[]): string => items.map((s) => `"${s}"`).join(", ");

export function checkSecurity(
  spec: AppSpec,
  entities: Readonly<Record<string, ResolvedEntity>>,
  dtos: Readonly<Record<string, ResolvedDto>>,
  /** Permissions that guard something: an operation, transition, route, menu item, or expression. */
  usedPermissions: ReadonlySet<string>,
  report: (diagnostic: Diagnostic) => void,
): void {
  const { permissions, roles, tenancy } = spec.security;
  const multiTenant = tenancy.mode !== "single";
  const resolved = resolveSecurity(spec, entities);
  const actions = resolveActions(spec, entities, dtos);

  // -------------------------------------------------------------------------
  // Grants: a scope must be one the permission offers
  // -------------------------------------------------------------------------

  for (const [roleName, role] of Object.entries(roles)) {
    for (const [permission, grant] of Object.entries(role.grants)) {
      const declared = permissions[permission];
      if (!declared) continue;
      // True is another way to write "all", so a permission that lists its scopes must have that one.
      const scope = grant === true && declared.scopes !== undefined ? "all" : grant;
      if (scope === true) continue;
      const path = `security.roles.${roleName}.grants.${permission}`;
      if (declared.scopes === undefined) {
        if (scope !== "all") {
          report(
            error(
              "GRANT_SCOPE_NOT_ALLOWED",
              path,
              `Role "${roleName}" grants "${permission}" with scope "${grant}", but the permission declares no scopes.`,
              `Grant it as true, or list the scopes it supports in security.permissions["${permission}"].scopes.`,
            ),
          );
        }
      } else if (!declared.scopes.includes(scope)) {
        report(
          error(
            "GRANT_SCOPE_NOT_ALLOWED",
            path,
            grant === true
              ? `Role "${roleName}" grants "${permission}" as true, which means "all", but the permission only supports ${quoteList(declared.scopes)}.`
              : `Role "${roleName}" grants "${permission}" with scope "${grant}", but the permission only supports ${quoteList(declared.scopes)}.`,
            grant === true ? `Give one of the scopes, for example "${declared.scopes[0] ?? "own"}", or add "all" to those the permission supports.` : undefined,
          ),
        );
      }
    }
  }

  // -------------------------------------------------------------------------
  // Grants: a row scope needs a field of the record to be decided by
  // -------------------------------------------------------------------------

  const guardedBy = new Map<string, ResolvedAction[]>();
  for (const action of actions) {
    if (action.auth.kind !== "permission") continue;
    const list = guardedBy.get(action.auth.permission) ?? [];
    list.push(action);
    guardedBy.set(action.auth.permission, list);
  }

  for (const role of Object.values(resolved.roles)) {
    const source = roles[role.name]?.grants ?? {};
    for (const [permission, scope] of Object.entries(role.grants)) {
      if (!(ROW_SCOPES as readonly string[]).includes(scope)) continue;
      const rowScope = scope as RowScope;
      const path = `security.roles.${role.name}.grants.${permission in source ? permission : "*"}`;

      const undecidable = new Map<string, RowOperation[]>();
      const recordless: string[] = [];
      for (const action of guardedBy.get(permission) ?? []) {
        if (action.entity === undefined || action.rowOperation === undefined) {
          recordless.push(action.id);
          continue;
        }
        const access = own(resolved.rowAccess, action.entity)?.operations[action.rowOperation];
        if (access && access.scopeFields[rowScope] === undefined) {
          const operations = undecidable.get(action.entity) ?? [];
          if (!operations.includes(action.rowOperation)) operations.push(action.rowOperation);
          undecidable.set(action.entity, operations);
        }
      }

      for (const [entityName, operations] of undecidable) {
        const mappingKey = SCOPE_MAPPING_KEYS.find(([, s]) => s === rowScope)?.[0] ?? "ownerField";
        const policy = `{ entity: "${entityName}", operations: [${quoteList(operations)}], scopeMapping: { ${mappingKey}: … } }`;
        report(
          error(
            "SCOPE_NOT_ENFORCEABLE",
            path,
            `Role "${role.name}" holds "${permission}" limited to "${rowScope}", but "${entityName}" has no field that decides "${rowScope}" for ${operations.join(", ")}.`,
            rowScope === "own"
              ? `Add the "owned" trait to "${entityName}", or add a row policy ${policy}.`
              : `Add a row policy ${policy}, or grant a scope "${entityName}" can decide.`,
          ),
        );
      }
      if (recordless.length > 0) {
        report(
          error(
            "SCOPE_NOT_ENFORCEABLE",
            path,
            `Role "${role.name}" holds "${permission}" limited to "${rowScope}", but ${quoteList(recordless)} ${recordless.length === 1 ? "does" : "do"} not address a record the scope could be checked against.`,
            'Grant it as "all" and narrow access inside the operation, with an assert step or an expression rule.',
          ),
        );
      }
    }
  }

  // -------------------------------------------------------------------------
  // Permissions: each one should guard something and be held by someone
  // -------------------------------------------------------------------------

  for (const permission of Object.keys(permissions)) {
    const path = `security.permissions.${permission}`;
    if (!usedPermissions.has(permission)) {
      report(
        warning(
          "PERMISSION_UNUSED",
          path,
          `Permission "${permission}" guards nothing: no operation, transition, route, or expression refers to it.`,
        ),
      );
    } else if (!Object.values(resolved.roles).some((role) => own(role.grants, permission) !== undefined)) {
      report(
        warning(
          "PERMISSION_NEVER_GRANTED",
          path,
          `No role is granted "${permission}", so nothing it guards can be reached.`,
        ),
      );
    }
  }

  // -------------------------------------------------------------------------
  // Row policies
  // -------------------------------------------------------------------------

  const mapped = new Map<string, { readonly field: string; readonly index: number }>();
  spec.security.rowPolicies?.forEach((policy, i) => {
    const path = `security.rowPolicies[${i}]`;
    const entity = entities[policy.entity];
    if (!entity) return;
    const mapping = policy.scopeMapping ?? {};
    const hasMapping = Object.values(mapping).some((fieldName) => fieldName !== undefined);

    if (policy.operations.length === 0) {
      report(warning("ROW_POLICY_NO_EFFECT", path, `Row policy for "${policy.entity}" lists no operations, so it never applies.`));
    } else if (!hasMapping && policy.rule === undefined) {
      report(warning("ROW_POLICY_NO_EFFECT", path, `Row policy for "${policy.entity}" has neither a scope mapping nor a rule.`));
    }

    for (const [key, scope] of SCOPE_MAPPING_KEYS) {
      const fieldName = mapping[key];
      if (fieldName === undefined) continue;
      const type = findField(entity, fieldName)?.def.type;
      if (type && type.kind !== "ref" && !(type.kind === "string" && type.format === "uuid")) {
        report(
          error(
            "SCOPE_FIELD_NOT_AN_IDENTITY",
            `${path}.scopeMapping.${key}`,
            `"${fieldName}" decides the "${scope}" scope of "${policy.entity}" but is ${describeType(type)}; it must be a UUID or a reference, so it can be compared with the actor.`,
          ),
        );
      }
      for (const operation of policy.operations) {
        const slot = `${policy.entity} ${operation} ${scope}`;
        const earlier = mapped.get(slot);
        if (earlier !== undefined && earlier.field !== fieldName) {
          report(
            error(
              "ROW_POLICY_CONFLICT",
              `${path}.scopeMapping.${key}`,
              `Row policies ${earlier.index} and ${i} map the "${scope}" scope of "${policy.entity}" for ${operation} to different fields ("${earlier.field}" and "${fieldName}").`,
            ),
          );
        } else if (earlier === undefined) {
          mapped.set(slot, { field: fieldName, index: i });
        }
      }
    }

    if (mapping.tenantField !== undefined) {
      const traitField = entity.fields.find((f) => f.origin === "tenantScoped")?.name;
      if (traitField === undefined) {
        report(
          error(
            "TENANT_FIELD_WITHOUT_TRAIT",
            `${path}.scopeMapping.tenantField`,
            `"${policy.entity}" is not tenant-scoped. Tenant isolation is declared with the "tenantScoped" trait, which every generator honours; a row policy cannot introduce it.`,
            `Add "tenantScoped" to the traits of "${policy.entity}".`,
          ),
        );
      } else if (mapping.tenantField !== traitField) {
        report(
          error(
            "TENANT_FIELD_WITHOUT_TRAIT",
            `${path}.scopeMapping.tenantField`,
            `Tenant isolation of "${policy.entity}" is by "${traitField}"; a row policy cannot move it to "${mapping.tenantField}".`,
          ),
        );
      }
    }
  });

  // -------------------------------------------------------------------------
  // Field access
  // -------------------------------------------------------------------------

  for (const [entityName, fields] of Object.entries(resolved.fieldAccess)) {
    const entity = entities[entityName];
    if (entity === undefined) continue;
    const written = new Set(
      actions.flatMap((action) => (action.entity === entityName && action.input.kind === "dto" && action.kind !== "transition" ? (dtos[action.input.dto]?.fields ?? []).map((f) => f.source) : [])),
    );
    for (const [fieldName, access] of Object.entries(fields)) {
      const path = `security.fieldAccess.${entityName}.${fieldName}`;
      const field = findField(entity, fieldName);
      if (field === undefined) continue;
      for (const how of ["read", "write"] as const) {
        const permission = access[how];
        if (permission === undefined || permissions[permission]?.scopes === undefined) continue;
        report(
          error(
            "FIELD_ACCESS_SCOPED",
            `${path}.${how}`,
            `"${permission}" is granted by scope, but a field is open or closed for a role in every record alike.`,
            "Use a permission without scopes.",
          ),
        );
      }
      if (access.read !== undefined) {
        // Without these a record cannot be addressed, kept apart, saved, moved along or named.
        const needed =
          entity.primaryKey.includes(fieldName)
            ? "identifies the record"
            : field.origin === "tenantScoped"
              ? "keeps tenants apart"
              : field.origin === "versioned"
                ? "is needed to save the record"
                : entity.stateField === fieldName
                  ? "decides what can be done with the record"
                  : spec.entities[entityName]?.displayField === fieldName
                    ? "names the record wherever it is referred to"
                    : undefined;
        if (needed !== undefined) {
          report(error("FIELD_ACCESS_NOT_ALLOWED", `${path}.read`, `"${fieldName}" ${needed}, so it cannot be kept from someone who may read "${entityName}".`));
        }
      }
      if (access.write !== undefined && !written.has(fieldName)) {
        report(warning("FIELD_ACCESS_NO_EFFECT", `${path}.write`, `No create or update of "${entityName}" takes "${fieldName}", so there is nothing for the permission to guard.`));
      }
    }
  }

  // A role that may create records must be able to fill in what they require.
  for (const action of actions) {
    if (action.kind !== "create" || action.input.kind !== "dto" || action.auth.kind === "public") continue;
    const dto = dtos[action.input.dto];
    for (const field of dto?.fields ?? []) {
      if (dto === undefined || !field.required) continue;
      const access = dtoFieldAccess(resolved, dto, field);
      const { auth } = action;
      const barred = Object.values(resolved.roles).filter((role) => (auth.kind !== "permission" || own(role.grants, auth.permission) !== undefined) && !mayUseField(role, access, "write"));
      if (barred.length === 0) continue;
      report(
        error(
          "FIELD_ACCESS_BLOCKS_CREATE",
          `security.fieldAccess.${dto.sourceEntity}.${field.source}`,
          `"${field.source}" is required to create "${dto.sourceEntity}", but ${quoteList(barred.map((role) => role.name))} may create one and may not set it.`,
          "Give the field a default, make it optional, or grant the permission.",
        ),
      );
    }
  }

  // -------------------------------------------------------------------------
  // Tenancy
  // -------------------------------------------------------------------------

  /** Whether somebody can create, change or delete records of it. */
  const isWritten = (entityName: string): boolean =>
    actions.some(({ entity, rowOperation, auth }) => entity === entityName && rowOperation !== undefined && rowOperation !== "read" && (auth.kind !== "permission" || Object.values(resolved.roles).some((role) => own(role.grants, auth.permission) !== undefined)));

  for (const [entityName, entity] of Object.entries(spec.entities)) {
    const tenantScoped = entity.traits?.includes("tenantScoped") === true;
    if (tenantScoped && entity.traits?.includes("sharedAcrossTenants") === true) {
      report(
        error(
          "TENANT_TRAITS_CONFLICT",
          `entities.${entityName}.traits`,
          `"${entityName}" is both "tenantScoped" and "sharedAcrossTenants"; its rows either belong to one tenant or to all of them.`,
        ),
      );
    }
    if (tenantScoped && !multiTenant) {
      report(
        warning(
          "TENANT_SCOPED_WITHOUT_TENANCY",
          `entities.${entityName}`,
          `"${entityName}" is tenant-scoped, but the application is single-tenant, so the trait has no effect.`,
          'Set security.tenancy.mode to "sharedSchema" or "databasePerTenant", or drop the trait.',
        ),
      );
    }
    if (multiTenant && tenancy.allowSelfServiceSignup === true && entity.traits?.includes("sharedAcrossTenants") === true && isWritten(entityName)) {
      report(
        warning(
          "SHARED_ENTITY_OPEN_TO_STRANGERS",
          `entities.${entityName}`,
          `Anyone can sign up and run a workspace of their own, and whoever may change "${entityName}" there changes it for every workspace, since its rows are shared by all.`,
          "Leave out the permissions to write and delete it, and fill the table in another way; or close sign-up, or give each workspace its own rows.",
        ),
      );
    }
    if (multiTenant && !tenantScoped) {
      for (const [fieldName, def] of Object.entries(entity.fields)) {
        if (def.type.kind !== "ref") continue;
        const target = spec.entities[def.type.entity];
        if (target?.traits?.includes("tenantScoped") === true) {
          report(
            warning(
              "SHARED_ENTITY_REFERENCES_TENANT_DATA",
              `entities.${entityName}.fields.${fieldName}`,
              `"${entityName}" is shared by all tenants but references "${def.type.entity}", which belongs to one tenant.`,
              `Make "${entityName}" tenant-scoped, or remove the reference.`,
            ),
          );
        }
      }
    }
  }

  if (!multiTenant) {
    for (const [part, given] of [["limits", Object.keys(tenancy.limits ?? {}).length], ["plans", tenancy.plans?.length ?? 0]] as const) {
      if (given === 0) continue;
      report(warning("PLANS_WITHOUT_TENANTS", `security.tenancy.${part}`, `There is a single tenant, and ${part} say what each of several may use, so these have no effect.`, `Leave ${part} out, or make room for several tenants.`));
    }
  }

  const planKeys = new Set<string>();
  const offered = new Set<string>();
  tenancy.plans?.forEach((plan, i) => {
    if (planKeys.has(plan.key)) {
      report(error("DUPLICATE_PLAN_KEY", `security.tenancy.plans[${i}]`, `Plan key "${plan.key}" is used more than once.`));
    }
    planKeys.add(plan.key);
    for (const feature of plan.features ?? []) offered.add(feature);
  });

  // A limit says what it counts, and what it counts must be countable per tenant.
  const limits = tenancy.limits ?? {};
  const limited = new Set<string>();
  let countsUsers: string | undefined;
  for (const [limitName, limit] of Object.entries(limits)) {
    const lPath = `security.tenancy.limits.${limitName}`;
    if (limit.counts === "users") {
      if (countsUsers !== undefined) {
        report(error("PLAN_LIMIT_CONFLICT", lPath, `Limits "${countsUsers}" and "${limitName}" both count users.`));
      }
      countsUsers = limitName;
      continue;
    }
    const entity = spec.entities[limit.entity];
    if (!entity) {
      const suggestion = closestMatch(limit.entity, Object.keys(spec.entities));
      report(
        error(
          "UNKNOWN_ENTITY",
          `${lPath}.entity`,
          `Limit "${limitName}" counts rows of unknown entity "${limit.entity}".`,
          suggestion !== undefined ? `Did you mean "${suggestion}"?` : undefined,
        ),
      );
      continue;
    }
    const traits = entity.traits ?? [];
    if (tenancy.mode !== "single" && !traits.includes("tenantScoped")) {
      report(
        error(
          "PLAN_LIMIT_NOT_ENFORCEABLE",
          `${lPath}.entity`,
          `Limit "${limitName}" counts rows of "${limit.entity}", which belong to no tenant.`,
          'Only an entity with the "tenantScoped" trait can be counted per tenant.',
        ),
      );
    }
    if (limit.per === "month" && !traits.includes("timestamps")) {
      report(
        error(
          "PLAN_LIMIT_NOT_ENFORCEABLE",
          `${lPath}.per`,
          `Limit "${limitName}" counts rows of "${limit.entity}" per month, but "${limit.entity}" does not record when a row was created.`,
          'Add the "timestamps" trait.',
        ),
      );
    }
  }
  tenancy.plans?.forEach((plan, i) => {
    for (const [limitName, allowed] of Object.entries(plan.limits ?? {})) {
      const pPath = `security.tenancy.plans[${i}].limits.${limitName}`;
      limited.add(limitName);
      if (own(limits, limitName) === undefined) {
        const suggestion = closestMatch(limitName, Object.keys(limits));
        report(
          error(
            "UNKNOWN_PLAN_LIMIT",
            pPath,
            `Plan "${plan.key}" sets "${limitName}", but nothing says what that limit counts.`,
            suggestion !== undefined ? `Did you mean "${suggestion}"?` : `Declare it in security.tenancy.limits, e.g. ${limitName}: { counts: "users" }.`,
          ),
        );
      }
      if (!Number.isInteger(allowed) || allowed < 0) {
        report(error("INVALID_NUMBER", pPath, `${limitName} is ${allowed}; a limit must be a whole number, zero or more.`));
      }
    }
  });
  for (const limitName of Object.keys(limits)) {
    if ((tenancy.plans?.length ?? 0) > 0 && !limited.has(limitName)) {
      report(warning("PLAN_LIMIT_UNUSED", `security.tenancy.limits.${limitName}`, `No plan sets the limit "${limitName}".`));
    }
  }

  for (const action of actions) {
    const path = `operations.${action.operation}`;
    if (action.auth.kind === "permission" && action.auth.featureFlag !== undefined && planKeys.size > 0) {
      const flag = action.auth.featureFlag;
      if (!offered.has(flag)) {
        const suggestion = closestMatch(flag, offered);
        report(
          warning(
            "UNKNOWN_FEATURE",
            `${path}.auth.featureFlag`,
            `No tenancy plan offers feature "${flag}", so no tenant can reach "${action.id}".`,
            suggestion !== undefined ? `Did you mean "${suggestion}"?` : undefined,
          ),
        );
      }
    }
    if (action.auth.kind === "public" && action.entity !== undefined && own(resolved.rowAccess, action.entity)?.tenantIsolation !== "none") {
      report(
        warning(
          "PUBLIC_ACTION_ON_TENANT_DATA",
          path,
          `"${action.id}" is public, so there is no actor to take the tenant from, yet it addresses "${action.entity}", which is tenant-scoped.`,
          "Require authentication, or serve this from an entity that is shared by all tenants.",
        ),
      );
    }
  }
}
