import { error, warning, type Diagnostic } from "../core/diagnostics.ts";
import { closestMatch, own } from "../core/naming.ts";
import { checkShape } from "../core/shape.ts";
import { isHidden, type FieldDef, type FieldMap, type TypeDescriptor } from "../core/types.ts";
import type { AuthRequirement } from "../dsl/level-1-spec/api.ts";
import type { AppSpec } from "../dsl/level-1-spec/app.ts";
import type { RelationDef } from "../dsl/level-1-spec/entity.ts";
import type { EffectStep } from "../dsl/level-1-spec/logic.ts";
import { appShape } from "../dsl/level-1-spec/shapes.ts";
import type { ActionTarget, ActionTriggerDef } from "../dsl/level-1-spec/view.ts";
import { authoringLayerOf, relocateDiagnostics } from "../core/origins.ts";
import { findField, resolveDtos, resolveEntities } from "./resolve.ts";
import { checkSecurity } from "./validate-security.ts";
import { checkSemantics } from "./validate-semantics.ts";
import { checkStyle, checkTranslations } from "./validate-text.ts";
import { checkValues } from "./validate-values.ts";

/**
 * Fullstack semantic validator.
 *
 * Verifies cross-layer referential integrity, security invariants, state
 * machine reachability, DTO projection safety, and UI bindings before any
 * target generator runs.
 *
 * Runs in passes. First the specification is held against the shape of the
 * format, since it may have been run without being type checked; when that
 * fails, nothing else can be relied on and the rest is not attempted. Then this
 * module checks that every name resolves to a definition, and
 * `validate-semantics.ts` that the definitions fit together (expression
 * scopes, wire shapes, payloads, view bindings).
 */

const DECIMAL_LITERAL = /^-?\d+(\.\d+)?$/;

export interface ValidationResult {
  readonly valid: boolean;
  readonly diagnostics: readonly Diagnostic[];
  readonly errors: readonly Diagnostic[];
  readonly warnings: readonly Diagnostic[];
}

/**
 * A copy in which looking up a name finds what the author wrote and nothing
 * else. In an ordinary object `toString` and `constructor` are always found,
 * so a reference to an entity of that name would seem to have one.
 */
function withoutPrototypes<T>(value: T): T {
  if (Array.isArray(value)) return value.map(withoutPrototypes) as T;
  if (typeof value !== "object" || value === null) return value;
  return Object.assign(Object.create(null), Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withoutPrototypes(item)]))) as T;
}

const result = (diagnostics: readonly Diagnostic[]): ValidationResult => {
  const errors = diagnostics.filter((d) => d.severity === "error");
  return { valid: errors.length === 0, diagnostics, errors, warnings: diagnostics.filter((d) => d.severity === "warning") };
};

export function validateApp(authored: AppSpec): ValidationResult {
  // A specification written in a layer above reports its problems where the author wrote them.
  const layer = authoringLayerOf(authored);
  if (layer?.standIn === true) return result(layer.diagnostics);
  const shape = checkShape(authored, appShape);
  if (shape.diagnostics.length > 0) return result([...(layer?.diagnostics ?? []), ...relocateDiagnostics(shape.diagnostics, layer)]);

  const copy = withoutPrototypes(authored);
  const none: Readonly<Record<string, never>> = Object.create(null);
  const spec: AppSpec = {
    ...copy,
    enums: copy.enums ?? none,
    structs: copy.structs ?? none,
    stateMachines: copy.stateMachines ?? none,
    hooks: copy.hooks ?? none,
    errors: copy.errors ?? none,
    async: { events: none, jobs: none, schedules: none, emailTemplates: none, externalPorts: none, ...copy.async },
  };
  const diagnostics: Diagnostic[] = [];

  /** "Did you mean ...?", when one of the known names is close to the one that was written. */
  const near = (name: string, known: Iterable<string> | object): string | undefined => {
    const suggestion = closestMatch(name, Symbol.iterator in known ? known : Object.keys(known));
    return suggestion !== undefined ? `Did you mean "${suggestion}"?` : undefined;
  };

  const enums = spec.enums ?? {};
  const structs = spec.structs ?? {};
  const entities = spec.entities;
  const dtos = spec.dtos;
  const stateMachines = spec.stateMachines ?? {};
  const hooks = spec.hooks ?? {};
  const errorsCatalog = spec.errors ?? {};
  const operations = spec.operations;
  const permissions = spec.security.permissions;
  const events = spec.async?.events ?? {};
  const jobs = spec.async?.jobs ?? {};
  const schedules = spec.async?.schedules ?? {};
  const emailTemplates = spec.async?.emailTemplates ?? {};

  // Fields an entity actually has: declared ones plus those its primary key and traits provide.
  const resolvedEntities = Object.assign(Object.create(null), resolveEntities(spec)) as ReturnType<typeof resolveEntities>;
  const hasField = (entityName: string, fieldName: string): boolean =>
    findField(resolvedEntities[entityName], fieldName) !== undefined;
  const fieldNames = (entityName: string): string[] => resolvedEntities[entityName]?.fields.map((field) => field.name) ?? [];

  /** What can be invalidated: every operation by its own name, and the tags queries are cached under. */
  const cacheTags = new Set<string>(Object.keys(spec.operations));
  for (const operation of Object.values(spec.operations)) {
    if (operation.kind === "query") for (const tag of operation.cacheTags ?? []) cacheTags.add(tag);
  }

  const checkType = (type: TypeDescriptor, path: string): void => {
    switch (type.kind) {
      case "string":
        if (type.minLength !== undefined && type.maxLength !== undefined && type.minLength > type.maxLength) {
          diagnostics.push(error("TYPE_RANGE", path, `minLength (${type.minLength}) exceeds maxLength (${type.maxLength}).`));
        }
        break;
      case "text":
        if (type.minLength !== undefined && type.maxLength !== undefined && type.minLength > type.maxLength) {
          diagnostics.push(error("TYPE_RANGE", path, `minLength (${type.minLength}) exceeds maxLength (${type.maxLength}).`));
        }
        break;
      case "int":
      case "float":
      case "duration":
        if (type.min !== undefined && type.max !== undefined && type.min > type.max) {
          diagnostics.push(error("TYPE_RANGE", path, `min (${type.min}) exceeds max (${type.max}).`));
        }
        break;
      case "decimal":
        if (!Number.isInteger(type.precision) || !Number.isInteger(type.scale) || type.precision <= 0 || type.scale < 0 || type.scale > type.precision) {
          diagnostics.push(
            error("DECIMAL_INVALID", path, `Invalid decimal(precision=${type.precision}, scale=${type.scale}).`),
          );
        }
        for (const bound of [type.min, type.max]) {
          if (bound !== undefined && !DECIMAL_LITERAL.test(bound)) {
            diagnostics.push(error("DECIMAL_INVALID", path, `Decimal bound "${bound}" is not a decimal literal such as "0.00".`));
          }
        }
        break;
      case "money":
        if (type.minMinor !== undefined && type.maxMinor !== undefined && type.minMinor > type.maxMinor) {
          diagnostics.push(error("TYPE_RANGE", path, `minMinor (${type.minMinor}) exceeds maxMinor (${type.maxMinor}).`));
        }
        break;
      case "enum":
        if (!enums[type.enumName]) {
          diagnostics.push(error("UNKNOWN_ENUM", path, `Unknown enum "${type.enumName}".`, near(type.enumName, enums)));
        }
        break;
      case "struct":
        if (!structs[type.structName]) {
          diagnostics.push(error("UNKNOWN_STRUCT", path, `Unknown struct "${type.structName}".`, near(type.structName, structs)));
        }
        break;
      case "ref":
        if (!entities[type.entity]) {
          diagnostics.push(error("UNKNOWN_ENTITY", path, `Reference targets unknown entity "${type.entity}".`, near(type.entity, entities)));
        }
        break;
      case "list":
        if (type.minItems !== undefined && type.maxItems !== undefined && type.minItems > type.maxItems) {
          diagnostics.push(error("TYPE_RANGE", path, `minItems (${type.minItems}) exceeds maxItems (${type.maxItems}).`));
        }
        checkType(type.item, `${path}.item`);
        break;
      case "map":
        checkType(type.value, `${path}.value`);
        break;
      case "bool":
      case "date":
      case "datetime":
      case "time":
      case "file":
      case "json":
      case "bytes":
        break;
    }
  };

  const checkFieldMap = (fields: FieldMap, basePath: string): void => {
    for (const [name, fieldDef] of Object.entries(fields)) {
      const fPath = `${basePath}.${name}`;
      checkType(fieldDef.type, `${fPath}.type`);
      if (fieldDef.readOnly && fieldDef.writeOnly) {
        diagnostics.push(
          error("FIELD_CONFLICT", fPath, `Field "${name}" cannot be both readOnly and writeOnly.`),
        );
      }
      if (fieldDef.computed && !fieldDef.readOnly) {
        diagnostics.push(
          warning(
            "COMPUTED_NOT_READONLY",
            fPath,
            `Computed field "${name}" should be marked readOnly: true.`,
            "Set readOnly: true so write inputs never attempt to assign a computed field.",
          ),
        );
      }
    }
  };

  /** Permissions that guard something, as opposed to merely being granted to a role. */
  const usedPermissions = new Set<string>();
  const checkPermissionRef = (perm: string | undefined, path: string, use: "guards" | "grants" = "guards"): void => {
    if (perm === undefined) return;
    if (use === "guards") usedPermissions.add(perm);
    if (perm !== "*" && !permissions[perm]) {
      diagnostics.push(error("UNKNOWN_PERMISSION", path, `Unknown permission "${perm}".`, near(perm, permissions)));
    }
  };

  const checkAuth = (auth: AuthRequirement, path: string): void => {
    if (auth.kind === "permission") {
      checkPermissionRef(auth.permission, `${path}.permission`);
    }
  };

  const checkSteps = (steps: readonly EffectStep[] | undefined, basePath: string): void => {
    if (!steps) return;
    steps.forEach((step, idx) => {
      const sPath = `${basePath}[${idx}]`;
      switch (step.kind) {
        case "assert":
          if (!errorsCatalog[step.errorCode]) {
            diagnostics.push(
              warning(
                "UNDECLARED_ERROR_CODE",
                sPath,
                `Assert uses errorCode "${step.errorCode}" which is not declared in spec.errors.`,
              ),
            );
          }
          break;
        case "load":
        case "createEntity":
        case "updateEntity":
        case "deleteEntity":
          if (!entities[step.entity]) {
            diagnostics.push(error("UNKNOWN_ENTITY", sPath, `Effect targets unknown entity "${step.entity}".`, near(step.entity, entities)));
          }
          break;
        case "emitEvent":
          if (!events[step.event]) {
            diagnostics.push(error("UNKNOWN_EVENT", sPath, `Effect emits unknown domain event "${step.event}".`, near(step.event, events)));
          }
          break;
        case "enqueueJob":
          if (!jobs[step.job]) {
            diagnostics.push(error("UNKNOWN_JOB", sPath, `Effect enqueues unknown job "${step.job}".`, near(step.job, jobs)));
          }
          break;
        case "queueEmail":
          if (!emailTemplates[step.template]) {
            diagnostics.push(error("UNKNOWN_EMAIL_TEMPLATE", sPath, `Unknown email template "${step.template}".`, near(step.template, emailTemplates)));
          }
          break;
        case "callHook":
          if (!hooks[step.hook]) {
            diagnostics.push(error("UNKNOWN_HOOK", sPath, `Effect calls unknown custom hook "${step.hook}".`, near(step.hook, hooks)));
          }
          break;
        case "branch":
          checkSteps(step.then, `${sPath}.then`);
          checkSteps(step.else, `${sPath}.else`);
          break;
        case "setFields":
        case "notify":
        case "queueWebhook":
        case "audit":
          break;
      }
    });
  };

  const checkActionTarget = (target: ActionTarget, path: string): void => {
    switch (target.kind) {
      case "navigate":
        if (!spec.ui.routes[target.route]) {
          diagnostics.push(error("UNKNOWN_ROUTE", path, `Action navigates to unknown route "${target.route}".`, near(target.route, spec.ui.routes)));
        }
        break;
      case "openView":
        if (!spec.ui.views[target.view]) {
          diagnostics.push(error("UNKNOWN_VIEW", path, `Action opens unknown view "${target.view}".`, near(target.view, spec.ui.views)));
        }
        break;
      case "invokeCommand":
      case "exportCsv":
        if (!operations[target.operation]) {
          diagnostics.push(error("UNKNOWN_OPERATION", path, `Action references unknown operation "${target.operation}".`, near(target.operation, operations)));
        }
        break;
      case "triggerTransition": {
        const sm = stateMachines[target.stateMachine];
        if (!sm) {
          diagnostics.push(
            error("UNKNOWN_STATE_MACHINE", path, `Action references unknown state machine "${target.stateMachine}".`, near(target.stateMachine, stateMachines)),
          );
        } else if (!sm.transitions.some((tr) => tr.action === target.action)) {
          diagnostics.push(
            error(
              "UNKNOWN_TRANSITION",
              path,
              `State machine "${target.stateMachine}" has no transition action "${target.action}".`,
              near(target.action, sm.transitions.map((tr) => tr.action)),
            ),
          );
        }
        break;
      }
    }
  };

  const checkTrigger = (trigger: ActionTriggerDef | undefined, path: string): void => {
    if (!trigger) return;
    checkPermissionRef(trigger.permission, `${path}.permission`);
    checkActionTarget(trigger.target, `${path}.target`);
  };

  // 1. Metadata & i18n
  if (!spec.i18n.supportedLocales.includes(spec.i18n.defaultLocale)) {
    diagnostics.push(
      error(
        "I18N_DEFAULT_LOCALE",
        "i18n.defaultLocale",
        `defaultLocale "${spec.i18n.defaultLocale}" must be included in supportedLocales.`,
      ),
    );
  }

  // 2. Enums & Structs
  for (const [enumName, enumDef] of Object.entries(enums)) {
    if (enumDef.values.length === 0) {
      diagnostics.push(error("EMPTY_ENUM", `enums.${enumName}`, `Enum "${enumName}" must declare at least one value.`));
    }
    const seen = new Set<string>();
    for (const opt of enumDef.values) {
      if (seen.has(opt.value)) {
        diagnostics.push(error("DUPLICATE_ENUM_VALUE", `enums.${enumName}`, `Duplicate enum value "${opt.value}".`));
      }
      seen.add(opt.value);
    }
  }

  for (const [structName, structDef] of Object.entries(structs)) {
    checkFieldMap(structDef.fields, `structs.${structName}.fields`);
  }

  // 3. Entities
  const isMultiTenant = spec.security.tenancy.mode !== "single";
  for (const [entityName, entity] of Object.entries(entities)) {
    const ePath = `entities.${entityName}`;
    checkFieldMap(entity.fields, `${ePath}.fields`);

    const traits = new Set(entity.traits ?? []);
    if (isMultiTenant && !traits.has("tenantScoped") && !traits.has("sharedAcrossTenants")) {
      diagnostics.push(
        warning(
          "ENTITY_NOT_TENANT_SCOPED",
          ePath,
          `Entity "${entityName}" is not marked "tenantScoped" in a multi-tenant application.`,
          'Add "tenantScoped" to its traits, or "sharedAcrossTenants" if every tenant is meant to see the same rows.',
        ),
      );
    }

    if (entity.primaryKey?.kind === "natural" && !entity.fields[entity.primaryKey.field]) {
      diagnostics.push(
        error("UNKNOWN_FIELD", `${ePath}.primaryKey`, `Natural primary key field "${entity.primaryKey.field}" does not exist.`, near(entity.primaryKey.field, fieldNames(entityName))),
      );
    }
    if (entity.primaryKey?.kind === "composite") {
      for (const pkField of entity.primaryKey.fields) {
        if (!entity.fields[pkField]) {
          diagnostics.push(
            error("UNKNOWN_FIELD", `${ePath}.primaryKey`, `Composite primary key field "${pkField}" does not exist.`, near(pkField, fieldNames(entityName))),
          );
        }
      }
    }

    if (entity.displayField && !entity.fields[entity.displayField]) {
      diagnostics.push(
        error("UNKNOWN_FIELD", `${ePath}.displayField`, `displayField "${entity.displayField}" does not exist.`, near(entity.displayField, fieldNames(entityName))),
      );
    }

    if (entity.stateMachine) {
      const sm = stateMachines[entity.stateMachine];
      if (!sm) {
        diagnostics.push(
          error("UNKNOWN_STATE_MACHINE", `${ePath}.stateMachine`, `Unknown state machine "${entity.stateMachine}".`, near(entity.stateMachine, stateMachines)),
        );
      } else if (sm.entity !== entityName) {
        diagnostics.push(
          error(
            "STATE_MACHINE_ENTITY_MISMATCH",
            `${ePath}.stateMachine`,
            `State machine "${entity.stateMachine}" targets entity "${sm.entity}", not "${entityName}".`,
          ),
        );
      }
      const stateField = entity.stateField ?? "status";
      if (!entity.fields[stateField]) {
        diagnostics.push(
          error(
            "MISSING_STATE_FIELD",
            `${ePath}.stateField`,
            `Entity "${entityName}" uses state machine "${entity.stateMachine}" but has no field "${stateField}".`,
          ),
        );
      }
    }

    // Relations
    for (const [relName, rel] of Object.entries(entity.relations ?? {})) {
      const rPath = `${ePath}.relations.${relName}`;
      const targetEntity = entities[rel.target];
      if (!targetEntity) {
        diagnostics.push(error("UNKNOWN_ENTITY", rPath, `Relation targets unknown entity "${rel.target}".`, near(rel.target, entities)));
        continue;
      }
      /** A key on a join entity must point at the entity the relation says it does. */
      const checkPointsAt = (holder: string, key: string, pointsAt: string, keyPath: string): void => {
        const type = entities[holder]?.fields[key]?.type;
        if (type === undefined) return;
        if (type.kind !== "ref" || type.entity !== pointsAt) {
          diagnostics.push(
            error(
              "FOREIGN_KEY_NOT_A_REFERENCE",
              keyPath,
              `Relation "${relName}" uses "${holder}.${key}" as a key, but that field is not a reference to "${pointsAt}".`,
              `Declare it as f.ref("${pointsAt}").`,
            ),
          );
        }
      };
      if (rel.kind === "belongsTo" && !entity.fields[rel.foreignKey]) {
        diagnostics.push(
          error("UNKNOWN_FOREIGN_KEY", rPath, `belongsTo foreignKey "${rel.foreignKey}" does not exist on "${entityName}".`, near(rel.foreignKey, fieldNames(entityName))),
        );
      }

      if ((rel.kind === "hasMany" || rel.kind === "hasOne") && !targetEntity.fields[rel.foreignKey]) {
        diagnostics.push(
          error(
            "UNKNOWN_FOREIGN_KEY",
            rPath,
            `${rel.kind} foreignKey "${rel.foreignKey}" does not exist on target entity "${rel.target}".`,
            near(rel.foreignKey, fieldNames(rel.target)),
          ),
        );
      }
      if (rel.kind === "manyToMany") {
        if (!rel.through) {
          diagnostics.push(error("MISSING_JOIN_ENTITY", rPath, `manyToMany relation "${relName}" requires "through".`));
        } else if (!entities[rel.through]) {
          diagnostics.push(error("UNKNOWN_ENTITY", rPath, `manyToMany join entity "${rel.through}" does not exist.`, near(rel.through, entities)));
        } else {
          // Both ends of the join: one key back to this entity, one on to the target.
          const joinFields = entities[rel.through]?.fields ?? {};
          if (own(joinFields, rel.foreignKey) === undefined) {
            diagnostics.push(
              error(
                "UNKNOWN_FOREIGN_KEY",
                `${rPath}.foreignKey`,
                `manyToMany foreignKey "${rel.foreignKey}" does not exist on join entity "${rel.through}".`,
                'It is the field on the join entity that points back at this entity.',
              ),
            );
          } else {
            checkPointsAt(rel.through, rel.foreignKey, entityName, `${rPath}.foreignKey`);
          }
          if (rel.targetKey !== undefined) {
            if (own(joinFields, rel.targetKey) === undefined) {
              diagnostics.push(
                error("UNKNOWN_FOREIGN_KEY", `${rPath}.targetKey`, `manyToMany targetKey "${rel.targetKey}" does not exist on join entity "${rel.through}".`, near(rel.targetKey, joinFields)),
              );
            } else {
              checkPointsAt(rel.through, rel.targetKey, rel.target, `${rPath}.targetKey`);
            }
          } else {
            const candidates = Object.entries(joinFields)
              .filter(([name, def]) => name !== rel.foreignKey && def.type.kind === "ref" && def.type.entity === rel.target)
              .map(([name]) => name);
            if (candidates.length !== 1) {
              diagnostics.push(
                error(
                  "MANY_TO_MANY_TARGET_KEY",
                  rPath,
                  candidates.length === 0
                    ? `Join entity "${rel.through}" has no reference to "${rel.target}" for relation "${relName}" to follow.`
                    : `Join entity "${rel.through}" references "${rel.target}" more than once (${candidates.join(", ")}); relation "${relName}" cannot tell which to follow.`,
                  candidates.length === 0 ? `Add a field f.ref("${rel.target}") to "${rel.through}".` : "Name the one to follow with targetKey.",
                ),
              );
            }
          }
        }
      } else if (rel.through !== undefined || rel.targetKey !== undefined) {
        diagnostics.push(
          error(
            "RELATION_CONFLICT",
            rPath,
            `"${rel.through !== undefined ? "through" : "targetKey"}" belongs to a manyToMany relation, but "${relName}" is ${rel.kind}.`,
          ),
        );
      }
      if (rel.inverse && !targetEntity.relations?.[rel.inverse]) {
        diagnostics.push(
          error("UNKNOWN_INVERSE_RELATION", rPath, `Inverse relation "${rel.inverse}" does not exist on "${rel.target}".`, near(rel.inverse, targetEntity.relations ?? {})),
        );
      }
    }

    // Indexes & full-text
    entity.indexes?.forEach((idx, i) => {
      for (const fName of idx.fields) {
        if (!hasField(entityName, fName)) {
          diagnostics.push(
            error("UNKNOWN_FIELD", `${ePath}.indexes[${i}]`, `Index references unknown field "${fName}".`, near(fName, fieldNames(entityName))),
          );
        }
      }
    });

    entity.fullText?.forEach((ft, i) => {
      for (const fName of ft.fields) {
        if (!entity.fields[fName]) {
          diagnostics.push(
            error("UNKNOWN_FIELD", `${ePath}.fullText[${i}]`, `Full-text index references unknown field "${fName}".`, near(fName, fieldNames(entityName))),
          );
        }
      }
    });

    entity.sequences?.forEach((seq, i) => {
      if (!entity.fields[seq.field]) {
        diagnostics.push(
          error("UNKNOWN_FIELD", `${ePath}.sequences[${i}]`, `Sequence field "${seq.field}" does not exist.`, near(seq.field, fieldNames(entityName))),
        );
      }
    });
  }

  // 4. DTOs
  for (const [dtoName, dtoDef] of Object.entries(dtos)) {
    const dPath = `dtos.${dtoName}`;
    if (dtoDef.kind === "standaloneDto") {
      checkFieldMap(dtoDef.fields, `${dPath}.fields`);
      continue;
    }

    const sourceEntity = entities[dtoDef.sourceEntity];
    if (!sourceEntity) {
      diagnostics.push(error("UNKNOWN_ENTITY", dPath, `Projected DTO references unknown entity "${dtoDef.sourceEntity}".`, near(dtoDef.sourceEntity, entities)));
      continue;
    }

    if (dtoDef.pick && dtoDef.omit) {
      diagnostics.push(error("DTO_PICK_AND_OMIT", dPath, `Projected DTO cannot specify both "pick" and "omit".`));
    }

    const checkEntityFields = (list: readonly string[] | undefined, prop: string): void => {
      for (const fName of list ?? []) {
        if (!hasField(dtoDef.sourceEntity, fName)) {
          diagnostics.push(
            error("UNKNOWN_FIELD", `${dPath}.${prop}`, `Field "${fName}" does not exist on entity "${dtoDef.sourceEntity}".`, near(fName, fieldNames(dtoDef.sourceEntity))),
          );
        }
      }
    };

    checkEntityFields(dtoDef.pick, "pick");
    checkEntityFields(dtoDef.omit, "omit");

    for (const origField of Object.keys(dtoDef.rename ?? {})) {
      if (!hasField(dtoDef.sourceEntity, origField)) {
        diagnostics.push(
          error("UNKNOWN_FIELD", `${dPath}.rename`, `Renamed field "${origField}" does not exist on "${dtoDef.sourceEntity}".`, near(origField, fieldNames(dtoDef.sourceEntity))),
        );
      }
    }

    for (const [relName, inc] of Object.entries(dtoDef.include ?? {})) {
      if (!sourceEntity.relations?.[relName]) {
        diagnostics.push(
          error("UNKNOWN_RELATION", `${dPath}.include.${relName}`, `Relation "${relName}" does not exist on "${dtoDef.sourceEntity}".`, near(relName, sourceEntity.relations ?? {})),
        );
      }
      if (!dtos[inc.dto]) {
        diagnostics.push(
          error("UNKNOWN_DTO", `${dPath}.include.${relName}`, `Included DTO "${inc.dto}" does not exist.`, near(inc.dto, dtos)),
        );
      }
    }

    if (dtoDef.extraFields) {
      checkFieldMap(dtoDef.extraFields, `${dPath}.extraFields`);
    }

    // Security check: warn if a read DTO exposes secret/writeOnly fields
    if (dtoDef.direction === "read" || dtoDef.direction === "bidirectional") {
      // A record nested through a hidden reference tells what the reference holds.
      for (const relName of Object.keys(dtoDef.include ?? {})) {
        const relation: RelationDef | undefined = sourceEntity.relations?.[relName];
        if (!relation || relation.kind === "manyToMany") continue;
        const holder = relation.kind === "belongsTo" ? dtoDef.sourceEntity : relation.target;
        const reference = spec.entities[holder]?.fields[relation.foreignKey];
        if (!reference || !isHidden(reference)) continue;
        diagnostics.push(
          error(
            "SECRET_EXPOSED_IN_READ_DTO",
            `${dPath}.include.${relName}`,
            `"${relName}" follows "${holder}.${relation.foreignKey}", which is never sent, and whoever sees the records together learns what it holds.`,
            `Leave "${relName}" out, or guard the reference with fieldAccess instead of making it secret or writeOnly.`,
          ),
        );
      }
      const includedNames = dtoDef.pick
        ? dtoDef.pick
        : Object.keys(sourceEntity.fields).filter((k) => !(dtoDef.omit ?? []).includes(k));
      for (const fName of includedNames) {
        const fDef: FieldDef | undefined = sourceEntity.fields[fName];
        if (!fDef) continue;
        if (isHidden(fDef)) {
          diagnostics.push(
            error(
              "SECRET_EXPOSED_IN_READ_DTO",
              dPath,
              `Read DTO "${dtoName}" exposes writeOnly/secret field "${fName}" from "${dtoDef.sourceEntity}".`,
              `Omit "${fName}" from "${dtoName}".`,
            ),
          );
        }
      }
    }
  }

  // 5. State Machines
  for (const [smName, sm] of Object.entries(stateMachines)) {
    const smPath = `stateMachines.${smName}`;
    if (!entities[sm.entity]) {
      diagnostics.push(error("UNKNOWN_ENTITY", smPath, `State machine targets unknown entity "${sm.entity}".`, near(sm.entity, entities)));
    }
    const stateNames = new Set(sm.states.map((s) => s.name));
    if (!stateNames.has(sm.initial)) {
      diagnostics.push(error("UNKNOWN_STATE", `${smPath}.initial`, `Initial state "${sm.initial}" is not in states list.`, near(sm.initial, stateNames)));
    }

    const adjacency = new Map<string, string[]>();
    for (const tr of sm.transitions) {
      const trPath = `${smPath}.transitions.${tr.action}`;
      const fromList = Array.isArray(tr.from) ? tr.from : [tr.from];
      for (const fromState of fromList) {
        if (!stateNames.has(fromState)) {
          diagnostics.push(error("UNKNOWN_STATE", trPath, `Transition "from" state "${fromState}" does not exist.`, near(fromState, stateNames)));
        }
        const edges = adjacency.get(fromState) ?? [];
        edges.push(tr.to);
        adjacency.set(fromState, edges);
      }
      if (!stateNames.has(tr.to)) {
        diagnostics.push(error("UNKNOWN_STATE", trPath, `Transition "to" state "${tr.to}" does not exist.`, near(tr.to, stateNames)));
      }
      checkPermissionRef(tr.permission, `${trPath}.permission`);
      if (tr.inputDto && !dtos[tr.inputDto]) {
        diagnostics.push(error("UNKNOWN_DTO", `${trPath}.inputDto`, `Unknown inputDto "${tr.inputDto}".`, near(tr.inputDto, dtos)));
      }
      checkSteps(tr.effects, `${trPath}.effects`);
    }

    // BFS reachability check
    if (stateNames.has(sm.initial)) {
      const reachable = new Set<string>([sm.initial]);
      const queue = [sm.initial];
      while (queue.length > 0) {
        const current = queue.shift()!;
        for (const next of adjacency.get(current) ?? []) {
          if (!reachable.has(next)) {
            reachable.add(next);
            queue.push(next);
          }
        }
      }
      for (const state of sm.states) {
        if (!reachable.has(state.name)) {
          diagnostics.push(
            warning("UNREACHABLE_STATE", smPath, `State "${state.name}" is unreachable from initial state "${sm.initial}".`),
          );
        }
      }
    }
  }

  // 6. Security
  if (spec.security.authSchemes.length === 0) {
    diagnostics.push(warning("NO_AUTH_SCHEME", "security.authSchemes", "No authentication scheme declared."));
  }
  for (const [roleName, role] of Object.entries(spec.security.roles)) {
    for (const perm of Object.keys(role.grants)) {
      checkPermissionRef(perm, `security.roles.${roleName}.grants.${perm}`, "grants");
    }
  }
  spec.security.rowPolicies?.forEach((policy, i) => {
    const pPath = `security.rowPolicies[${i}]`;
    const ent = entities[policy.entity];
    if (!ent) {
      diagnostics.push(error("UNKNOWN_ENTITY", pPath, `Row policy references unknown entity "${policy.entity}".`, near(policy.entity, entities)));
      return;
    }
    const sm = policy.scopeMapping;
    if (sm) {
      for (const [k, fName] of Object.entries(sm)) {
        if (fName && !hasField(policy.entity, fName)) {
          diagnostics.push(
            error("UNKNOWN_FIELD", `${pPath}.scopeMapping.${k}`, `Scope field "${fName}" does not exist on "${policy.entity}".`, near(fName, fieldNames(policy.entity))),
          );
        }
      }
    }
  });

  for (const [entityName, fields] of Object.entries(spec.security.fieldAccess ?? {})) {
    const aPath = `security.fieldAccess.${entityName}`;
    if (!entities[entityName]) {
      const suggestion = closestMatch(entityName, Object.keys(entities));
      diagnostics.push(error("UNKNOWN_ENTITY", aPath, `Field access is given for unknown entity "${entityName}".`, suggestion !== undefined ? `Did you mean "${suggestion}"?` : undefined));
      continue;
    }
    for (const [fieldName, access] of Object.entries(fields)) {
      if (!hasField(entityName, fieldName)) {
        const suggestion = closestMatch(fieldName, resolvedEntities[entityName]?.fields.map((f) => f.name) ?? []);
        diagnostics.push(error("UNKNOWN_FIELD", `${aPath}.${fieldName}`, `"${entityName}" has no field "${fieldName}".`, suggestion !== undefined ? `Did you mean "${suggestion}"?` : undefined));
      }
      checkPermissionRef(access.read, `${aPath}.${fieldName}.read`);
      checkPermissionRef(access.write, `${aPath}.${fieldName}.write`);
    }
  }

  // 7. Custom Hooks
  for (const [hookName, hook] of Object.entries(hooks)) {
    checkFieldMap(hook.input, `hooks.${hookName}.input`);
    checkFieldMap(hook.output, `hooks.${hookName}.output`);
  }

  // 8. Operations
  for (const [opName, opDef] of Object.entries(operations)) {
    const oPath = `operations.${opName}`;
    switch (opDef.kind) {
      case "query":
        checkAuth(opDef.auth, `${oPath}.auth`);
        if (opDef.entity && !entities[opDef.entity]) {
          diagnostics.push(error("UNKNOWN_ENTITY", oPath, `Query references unknown entity "${opDef.entity}".`, near(opDef.entity, entities)));
        }
        if (!dtos[opDef.outputDto]) {
          diagnostics.push(error("UNKNOWN_DTO", `${oPath}.outputDto`, `Unknown outputDto "${opDef.outputDto}".`, near(opDef.outputDto, dtos)));
        }
        if (opDef.params) checkFieldMap(opDef.params, `${oPath}.params`);
        break;
      case "command":
        checkAuth(opDef.auth, `${oPath}.auth`);
        opDef.invalidates?.forEach((tag, index) => {
          if (!cacheTags.has(tag)) {
            const suggestion = closestMatch(tag, cacheTags);
            diagnostics.push(
              error(
                "UNKNOWN_CACHE_TAG",
                `${oPath}.invalidates[${index}]`,
                `Command invalidates "${tag}", which is neither an operation nor a cache tag of one.`,
                suggestion !== undefined ? `Did you mean "${suggestion}"?` : undefined,
              ),
            );
          }
        });
        if (opDef.entity) {
          const ent = entities[opDef.entity];
          if (!ent) {
            diagnostics.push(error("UNKNOWN_ENTITY", oPath, `Command references unknown entity "${opDef.entity}".`, near(opDef.entity, entities)));
          } else if (opDef.optimisticLock && !(ent.traits ?? []).includes("versioned")) {
            diagnostics.push(
              warning(
                "OPTIMISTIC_LOCK_WITHOUT_VERSIONED",
                oPath,
                `Command enables optimisticLock on "${opDef.entity}", which lacks the "versioned" trait.`,
              ),
            );
          }
        }
        if (opDef.inputDto && !dtos[opDef.inputDto]) {
          diagnostics.push(error("UNKNOWN_DTO", `${oPath}.inputDto`, `Unknown inputDto "${opDef.inputDto}".`, near(opDef.inputDto, dtos)));
        }
        if (opDef.outputDto && !dtos[opDef.outputDto]) {
          diagnostics.push(error("UNKNOWN_DTO", `${oPath}.outputDto`, `Unknown outputDto "${opDef.outputDto}".`, near(opDef.outputDto, dtos)));
        }
        if (opDef.params) checkFieldMap(opDef.params, `${oPath}.params`);
        for (const errCode of opDef.errors ?? []) {
          if (!errorsCatalog[errCode]) {
            diagnostics.push(error("UNKNOWN_ERROR_CODE", `${oPath}.errors`, `Unknown error code "${errCode}".`, near(errCode, errorsCatalog)));
          }
        }
        checkSteps(opDef.steps, `${oPath}.steps`);
        break;
      case "resource": {
        const ent = entities[opDef.entity];
        if (!ent) {
          diagnostics.push(error("UNKNOWN_ENTITY", oPath, `Resource references unknown entity "${opDef.entity}".`, near(opDef.entity, entities)));
        } else if (opDef.defaultSort && !hasField(opDef.entity, opDef.defaultSort.field)) {
          diagnostics.push(
            error("UNKNOWN_FIELD", `${oPath}.defaultSort`, `defaultSort field "${opDef.defaultSort.field}" does not exist.`, near(opDef.defaultSort.field, fieldNames(opDef.entity))),
          );
        }
        checkPermissionRef(opDef.readPermission, `${oPath}.readPermission`);
        checkPermissionRef(opDef.writePermission, `${oPath}.writePermission`);
        checkPermissionRef(opDef.deletePermission, `${oPath}.deletePermission`);
        for (const [k, dName] of [
          ["listDto", opDef.listDto],
          ["detailDto", opDef.detailDto],
          ["createDto", opDef.createDto],
          ["updateDto", opDef.updateDto],
        ] as const) {
          if (dName && !dtos[dName]) {
            diagnostics.push(error("UNKNOWN_DTO", `${oPath}.${k}`, `Unknown DTO "${dName}".`, near(dName, dtos)));
          }
        }
        checkSteps(opDef.beforeSave, `${oPath}.beforeSave`);
        checkSteps(opDef.afterSave, `${oPath}.afterSave`);
        break;
      }
      case "stream":
        checkAuth(opDef.auth, `${oPath}.auth`);
        if (!dtos[opDef.outputDto]) {
          diagnostics.push(error("UNKNOWN_DTO", `${oPath}.outputDto`, `Unknown outputDto "${opDef.outputDto}".`, near(opDef.outputDto, dtos)));
        }
        break;
      case "upload":
        checkAuth(opDef.auth, `${oPath}.auth`);
        if (opDef.attachToEntity && !entities[opDef.attachToEntity]) {
          diagnostics.push(error("UNKNOWN_ENTITY", oPath, `Upload targets unknown entity "${opDef.attachToEntity}".`, near(opDef.attachToEntity, entities)));
        }
        if (!dtos[opDef.outputDto]) {
          diagnostics.push(error("UNKNOWN_DTO", `${oPath}.outputDto`, `Unknown outputDto "${opDef.outputDto}".`, near(opDef.outputDto, dtos)));
        }
        break;
      case "webhook":
        if (!dtos[opDef.inputDto]) {
          diagnostics.push(error("UNKNOWN_DTO", `${oPath}.inputDto`, `Unknown inputDto "${opDef.inputDto}".`, near(opDef.inputDto, dtos)));
        }
        if (opDef.verification.kind === "customHook" && !hooks[opDef.verification.hook]) {
          diagnostics.push(
            error("UNKNOWN_HOOK", `${oPath}.verification`, `Webhook verification hook "${opDef.verification.hook}" does not exist.`, near(opDef.verification.hook, hooks)),
          );
        }
        checkSteps(opDef.steps, `${oPath}.steps`);
        break;
    }
  }

  // 9. Async (Events, Jobs, Schedules, Templates)
  for (const [eventName, ev] of Object.entries(events)) {
    checkFieldMap(ev.payload, `async.events.${eventName}.payload`);
  }
  for (const [jobName, job] of Object.entries(jobs)) {
    checkFieldMap(job.payload, `async.jobs.${jobName}.payload`);
    checkSteps(job.steps, `async.jobs.${jobName}.steps`);
  }
  for (const [schedName, sched] of Object.entries(schedules)) {
    const sPath = `async.schedules.${schedName}`;
    if (!jobs[sched.job]) {
      diagnostics.push(error("UNKNOWN_JOB", sPath, `Schedule references unknown job "${sched.job}".`, near(sched.job, jobs)));
    }
    if (sched.cron.trim().split(/\s+/).length !== 5) {
      diagnostics.push(error("INVALID_CRON", `${sPath}.cron`, `Cron expression "${sched.cron}" must have 5 fields.`));
    }
  }
  for (const [tplName, tpl] of Object.entries(emailTemplates)) {
    checkFieldMap(tpl.variables, `async.emailTemplates.${tplName}.variables`);
  }
  for (const [portName, port] of Object.entries(spec.async?.externalPorts ?? {})) {
    for (const [operationName, operation] of Object.entries(port.operations)) {
      const oPath = `async.externalPorts.${portName}.operations.${operationName}`;
      checkFieldMap(operation.input, `${oPath}.input`);
      checkFieldMap(operation.output, `${oPath}.output`);
    }
  }

  // 10. UI (Routes, Navigation, Views)
  if (!spec.ui.routes[spec.ui.defaultRoute]) {
    diagnostics.push(
      error("UNKNOWN_ROUTE", "ui.defaultRoute", `defaultRoute "${spec.ui.defaultRoute}" is not declared in ui.routes.`, near(spec.ui.defaultRoute, spec.ui.routes)),
    );
  }

  for (const [routeName, route] of Object.entries(spec.ui.routes)) {
    const rPath = `ui.routes.${routeName}`;
    if (!spec.ui.views[route.view]) {
      diagnostics.push(error("UNKNOWN_VIEW", rPath, `Route references unknown view "${route.view}".`, near(route.view, spec.ui.views)));
    }
    checkPermissionRef(route.permission, `${rPath}.permission`);
    if (route.params) checkFieldMap(route.params, `${rPath}.params`);
    if (route.queryParams) checkFieldMap(route.queryParams, `${rPath}.queryParams`);
  }

  spec.ui.navigation.forEach((group, gIdx) => {
    group.items.forEach((item, iIdx) => {
      const nPath = `ui.navigation[${gIdx}].items[${iIdx}]`;
      if (!spec.ui.routes[item.route]) {
        diagnostics.push(error("UNKNOWN_ROUTE", nPath, `Navigation item references unknown route "${item.route}".`, near(item.route, spec.ui.routes)));
      }
      checkPermissionRef(item.permission, `${nPath}.permission`);
      if (item.badgeQuery && !operations[item.badgeQuery]) {
        diagnostics.push(error("UNKNOWN_OPERATION", `${nPath}.badgeQuery`, `Unknown badgeQuery "${item.badgeQuery}".`, near(item.badgeQuery, operations)));
      }
    });
  });

  for (const [viewName, viewDef] of Object.entries(spec.ui.views)) {
    const vPath = `ui.views.${viewName}`;
    switch (viewDef.kind) {
      case "listView":
        if (!operations[viewDef.source]) {
          diagnostics.push(error("UNKNOWN_OPERATION", `${vPath}.source`, `Unknown operation "${viewDef.source}".`, near(viewDef.source, operations)));
        }
        checkTrigger(viewDef.primaryAction, `${vPath}.primaryAction`);
        viewDef.rowActions?.forEach((a, i) => checkTrigger(a, `${vPath}.rowActions[${i}]`));
        viewDef.bulkActions?.forEach((a, i) => checkTrigger(a, `${vPath}.bulkActions[${i}]`));
        if (viewDef.onRowClick) checkActionTarget(viewDef.onRowClick, `${vPath}.onRowClick`);
        checkTrigger(viewDef.emptyState?.action, `${vPath}.emptyState.action`);
        break;
      case "detailView":
        if (!operations[viewDef.source]) {
          diagnostics.push(error("UNKNOWN_OPERATION", `${vPath}.source`, `Unknown operation "${viewDef.source}".`, near(viewDef.source, operations)));
        }
        if (viewDef.stateMachine && !stateMachines[viewDef.stateMachine]) {
          diagnostics.push(
            error("UNKNOWN_STATE_MACHINE", `${vPath}.stateMachine`, `Unknown state machine "${viewDef.stateMachine}".`, near(viewDef.stateMachine, stateMachines)),
          );
        }
        viewDef.headerActions?.forEach((a, i) => checkTrigger(a, `${vPath}.headerActions[${i}]`));
        viewDef.sections.forEach((sec, i) => {
          sec.actions?.forEach((a, j) => checkTrigger(a, `${vPath}.sections[${i}].actions[${j}]`));
        });
        break;
      case "formView":
        if (!operations[viewDef.submitOperation]) {
          diagnostics.push(
            error("UNKNOWN_OPERATION", `${vPath}.submitOperation`, `Unknown operation "${viewDef.submitOperation}".`, near(viewDef.submitOperation, operations)),
          );
        }
        if (viewDef.loadOperation && !operations[viewDef.loadOperation]) {
          diagnostics.push(
            error("UNKNOWN_OPERATION", `${vPath}.loadOperation`, `Unknown loadOperation "${viewDef.loadOperation}".`, near(viewDef.loadOperation, operations)),
          );
        }
        if (viewDef.cancelAction) checkActionTarget(viewDef.cancelAction, `${vPath}.cancelAction`);
        if (viewDef.onSuccess) checkActionTarget(viewDef.onSuccess, `${vPath}.onSuccess`);
        viewDef.sections.forEach((sec, sIdx) => {
          sec.fields.forEach((fld, fIdx) => {
            if (fld.lookupOperation && !operations[fld.lookupOperation]) {
              diagnostics.push(
                error(
                  "UNKNOWN_OPERATION",
                  `${vPath}.sections[${sIdx}].fields[${fIdx}].lookupOperation`,
                  `Unknown lookupOperation "${fld.lookupOperation}".`,
                  near(fld.lookupOperation, operations),
                ),
              );
            }
          });
        });
        break;
      case "boardView":
        if (!operations[viewDef.source]) {
          diagnostics.push(error("UNKNOWN_OPERATION", `${vPath}.source`, `Unknown operation "${viewDef.source}".`, near(viewDef.source, operations)));
        }
        if (!stateMachines[viewDef.stateMachine]) {
          diagnostics.push(
            error("UNKNOWN_STATE_MACHINE", `${vPath}.stateMachine`, `Unknown state machine "${viewDef.stateMachine}".`, near(viewDef.stateMachine, stateMachines)),
          );
        }
        if (viewDef.onCardClick) checkActionTarget(viewDef.onCardClick, `${vPath}.onCardClick`);
        checkTrigger(viewDef.primaryAction, `${vPath}.primaryAction`);
        break;
      case "dashboardView":
        viewDef.widgets.forEach((w, i) => {
          if (!operations[w.source]) {
            diagnostics.push(error("UNKNOWN_OPERATION", `${vPath}.widgets[${i}].source`, `Unknown operation "${w.source}".`, near(w.source, operations)));
          }
        });
        break;
      case "customView":
        for (const [key, opRef] of Object.entries(viewDef.dataSources ?? {})) {
          if (!operations[opRef]) {
            diagnostics.push(error("UNKNOWN_OPERATION", `${vPath}.dataSources.${key}`, `Unknown operation "${opRef}".`, near(opRef, operations)));
          }
        }
        break;
    }
  }

  // 11. Semantic pass over the resolved model
  const resolvedDtos = Object.assign(Object.create(null), resolveDtos(spec, resolvedEntities)) as ReturnType<typeof resolveDtos>;
  checkSemantics(spec, resolvedEntities, resolvedDtos, (d) => diagnostics.push(d), usedPermissions);

  // 12. Access control and tenancy must be enforceable, not merely well-formed
  checkSecurity(spec, resolvedEntities, resolvedDtos, usedPermissions, (d) => diagnostics.push(d));

  // 13. Numbers, defaults, patterns and other values that cannot be right
  checkValues(spec, (d) => diagnostics.push(d));

  // 14. How things are called, and whether every text is there in every language
  checkStyle(spec, (d) => diagnostics.push(d));
  checkTranslations(spec, shape.texts, layer, (d) => diagnostics.push(d));

  return result([...(layer?.diagnostics ?? []), ...relocateDiagnostics(diagnostics, layer)]);
}
