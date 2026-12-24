import { error, warning, type Diagnostic } from "../core/diagnostics.ts";
import type { Expr } from "../core/expr.ts";
import { closestMatch, isAddress, own } from "../core/naming.ts";
import { isHidden, type FieldDef, type FieldMap, type TypeDescriptor } from "../core/types.ts";
import type { AuthRequirement } from "../dsl/level-1-spec/api.ts";
import type { AppSpec } from "../dsl/level-1-spec/app.ts";
import type { EntityDef } from "../dsl/level-1-spec/entity.ts";
import type { EffectStep } from "../dsl/level-1-spec/logic.ts";
import type { ActionTarget, ActionTriggerDef, ColumnDef } from "../dsl/level-1-spec/view.ts";
import {
  expandIncludeMeta,
  findDtoField,
  findField,
  isAlwaysPresent,
  resolveActions,
  resolveDeleteRules,
  resourceFeatures,
  type ResolvedDto,
  type ResolvedEntity,
  pathParamNames,
} from "./resolve.ts";
import { checkExpr, OPAQUE, resolvePath, type Expected, type ExprScope, type ScopeContext, type Shape } from "./scope.ts";
import { BOOL, TEXT, valueTypeOf } from "./value-types.ts";

/**
 * Second validation pass: checks that need the resolved model.
 *
 * The first pass (`validate.ts`) verifies that every name points at something.
 * This pass verifies that what it points at *fits*: expressions only read
 * fields that exist in their scope, DTOs project a coherent wire shape, effect
 * pipelines supply the payloads they promise, and views only bind to data
 * their source operation actually returns.
 */

const ROUTE_PARAM = /:([A-Za-z_][A-Za-z0-9_]*)/g;

/** Kinds of field a database can compare, order and index. */
const ORDERED_KINDS: ReadonlySet<string> = new Set([
  "string", "text", "int", "decimal", "float", "bool", "date", "datetime", "time", "duration", "money", "enum", "ref",
]);
/** Kinds that can identify a row. */
const KEY_KINDS: ReadonlySet<string> = new Set(["string", "int", "decimal", "date", "enum", "ref"]);
/** Kinds that hold words. */
const TEXT_KINDS: ReadonlySet<string> = new Set(["string", "text"]);
/** Kinds that read as a name or a heading. A reference reads as the name of what it points at. */
const LABEL_KINDS: ReadonlySet<string> = new Set([
  "string", "text", "int", "decimal", "float", "date", "datetime", "time", "duration", "money", "enum", "ref",
]);
const withArticle = (kind: string): string => `${/^[aeiou]/.test(kind) ? "an" : "a"} ${kind}`;

/** The parameters an expression reads. */
function collectParams(node: unknown, into: Set<string>): void {
  if (Array.isArray(node)) {
    for (const item of node) collectParams(item, into);
  } else if (node !== null && typeof node === "object") {
    const record = node as Readonly<Record<string, unknown>>;
    if (record["kind"] === "param" && typeof record["name"] === "string") into.add(record["name"]);
    for (const value of Object.values(record)) collectParams(value, into);
  }
}

export function checkSemantics(
  spec: AppSpec,
  entities: Readonly<Record<string, ResolvedEntity>>,
  dtos: Readonly<Record<string, ResolvedDto>>,
  report: (diagnostic: Diagnostic) => void,
  usedPermissions?: Set<string>,
): void {
  const ctx: ScopeContext = { spec, entities, dtos, report, ...(usedPermissions !== undefined ? { usedPermissions } : {}) };
  const enums = spec.enums ?? {};
  const stateMachines = spec.stateMachines ?? {};
  const hooks = spec.hooks ?? {};
  const events = spec.async?.events ?? {};
  const jobs = spec.async?.jobs ?? {};
  const emailTemplates = spec.async?.emailTemplates ?? {};
  const operations = spec.operations;

  const entityShape = (name: string | undefined): Shape | undefined =>
    name !== undefined && entities[name] ? { kind: "entity", entity: name } : undefined;
  const dtoShape = (name: string | undefined): Shape => (name !== undefined && dtos[name] ? { kind: "dto", dto: name } : OPAQUE);
  const fieldsShape = (fields: FieldMap, label: string): Shape => ({ kind: "fields", fields, label });
  const hint = (name: string, candidates: Iterable<string>): string | undefined => {
    const suggestion = closestMatch(name, candidates);
    return suggestion !== undefined ? `Did you mean "${suggestion}"?` : undefined;
  };
  const expr = (value: Expr<unknown> | undefined, scope: ExprScope, path: string, expected?: Expected): void => {
    if (value !== undefined) checkExpr(ctx, value, scope, path, expected);
  };
  /** The expression decides something: it must be true or false. */
  const truth = (what: string): Expected => ({ type: BOOL, what });
  /** The expression is put where a value of this declared type belongs. */
  const typed = (type: TypeDescriptor | undefined, what: string): Expected | undefined =>
    type !== undefined ? { type: valueTypeOf(ctx, type), what } : undefined;
  const text = (what: string): Expected => ({ type: TEXT, what });
  type TypeOf = (key: string) => TypeDescriptor | undefined;
  const fieldTypes =
    (fields: FieldMap | undefined): TypeOf =>
    (key) =>
      own(fields, key)?.type;
  const entityTypes =
    (entityName: string): TypeOf =>
    (key) =>
      findField(entities[entityName], key)?.def.type;
  const requiredKeys = (fields: FieldMap): string[] =>
    Object.entries(fields)
      .filter(([, def]) => def.required === true && def.default === undefined)
      .map(([name]) => name);

  /** Checks a `{ key: expr }` assignment block against the names it may assign. */
  /** A field used for something its kind cannot do: a JSON column sorted by, a flag searched as text. */
  const checkFieldKind = (
    entity: ResolvedEntity | undefined,
    name: string | undefined,
    allowed: ReadonlySet<string>,
    path: string,
    use: string,
  ): void => {
    const field = entity !== undefined && name !== undefined ? findField(entity, name) : undefined;
    if (!entity || !field || allowed.has(field.def.type.kind)) return;
    report(
      error("FIELD_KIND_UNSUPPORTED", path, `"${field.name}" on "${entity.name}" is ${withArticle(field.def.type.kind)} field and cannot be ${use}.`),
    );
  };

  /** A list that is ordered or narrowed by a value tells what the value is, one question at a time. */
  const checkNotHidden = (entity: ResolvedEntity | undefined, name: string | undefined, path: string, use: string): void => {
    const field = name !== undefined ? findField(entity, name) : undefined;
    if (entity === undefined || field === undefined || !isHidden(field.def)) return;
    const why = field.def.privacy === "secret" ? "is secret" : "is write-only";
    report(error("HIDDEN_FIELD_IN_LIST", path, `"${field.name}" on "${entity.name}" ${why}, so records cannot be ${use} it: whoever asks often enough would learn the value.`, "Leave the field out here, or let it be read."));
  };

  /** What stands for a record is read by everyone who may read something that refers to it. */
  const checkNotHiddenName = (entity: ResolvedEntity, name: string | undefined, path: string, use: string): void => {
    const field = name !== undefined ? findField(entity, name) : undefined;
    if (field === undefined || !isHidden(field.def)) return;
    const why = field.def.privacy === "secret" ? "is secret" : "is write-only";
    report(error("HIDDEN_FIELD_AS_NAME", path, `"${field.name}" on "${entity.name}" ${why}, so it cannot be ${use}: everyone who sees a reference to the record would read it.`, "Choose a field that may be read, or let this one be."));
  };

  const checkAssignments = (
    values: Readonly<Record<string, Expr<unknown>>>,
    known: readonly string[] | undefined,
    required: readonly string[],
    target: string,
    scope: ExprScope,
    path: string,
    typeOf?: TypeOf,
  ): void => {
    for (const [key, value] of Object.entries(values)) {
      if (known && !known.includes(key)) {
        report(error("UNKNOWN_FIELD", `${path}.${key}`, `"${key}" does not exist on ${target}.`, hint(key, known)));
      }
      expr(value, scope, `${path}.${key}`, typed(typeOf?.(key), `"${key}" of ${target}`));
    }
    for (const key of required) {
      if (!(key in values)) {
        report(error("MISSING_REQUIRED_VALUE", path, `Required "${key}" of ${target} is not supplied.`));
      }
    }
  };

  // -------------------------------------------------------------------------
  // Field-level checks shared by entities, structs, DTOs, and payloads
  // -------------------------------------------------------------------------

  const checkFieldDefs = (fields: FieldMap, basePath: string, self: Shape): void => {
    for (const [name, def] of Object.entries(fields)) {
      const path = `${basePath}.${name}`;
      expr(def.validate, { self }, `${path}.validate`, truth("A validation rule"));
      expr(def.computed, { self }, `${path}.computed`, typed(def.type, `Computed field "${name}"`));
      if (def.type.kind === "ref") {
        const target = entities[def.type.entity];
        if (target && target.primaryKey.length !== 1) {
          report(
            error(
              "REF_TO_COMPOSITE_KEY",
              path,
              `Field "${name}" references "${def.type.entity}", which has a composite primary key and cannot be referenced by a single field.`,
            ),
          );
        }
        if (def.type.onDelete === "setNull" && isAlwaysPresent(def)) {
          report(
            error(
              "SET_NULL_ON_REQUIRED_REF",
              path,
              `Field "${name}" uses onDelete "setNull" but can never be null.`,
              'Mark the field nullable, or use onDelete "restrict" / "cascade".',
            ),
          );
        }
      }
    }
  };

  // -------------------------------------------------------------------------
  // Effect pipelines
  // -------------------------------------------------------------------------

  const entityAssignable = (entityName: string): readonly string[] | undefined =>
    entities[entityName]?.fields.map((f) => f.name);

  /** Declared fields a caller must supply when creating a record. */
  const entityRequiredOnCreate = (entityName: string): string[] => {
    const entity = entities[entityName];
    const def = spec.entities[entityName];
    if (!entity || !def) return [];
    const serverManaged = new Set([...(def.sequences ?? []).map((s) => s.field), ...(entity.stateField ? [entity.stateField] : [])]);
    return entity.fields
      .filter((f) => f.origin === "declared" && !serverManaged.has(f.name))
      .filter((f) => f.def.required === true && f.def.default === undefined)
      .filter((f) => f.def.readOnly !== true && f.def.computed === undefined)
      .map((f) => f.name);
  };

  const checkImmutableWrites = (entityName: string, keys: readonly string[], path: string): void => {
    for (const key of keys) {
      if (findField(entities[entityName], key)?.def.immutable === true) {
        report(
          error("IMMUTABLE_FIELD_ASSIGNED", `${path}.${key}`, `"${key}" on "${entityName}" is immutable and cannot be reassigned.`),
        );
      }
    }
  };

  const checkPipeline = (
    steps: readonly EffectStep[] | undefined,
    basePath: string,
    base: Omit<ExprScope, "bindings">,
    bindings: Map<string, Shape> = new Map(),
  ): void => {
    (steps ?? []).forEach((stepDef, index) => {
      const path = `${basePath}[${index}]`;
      const scope: ExprScope = { ...base, bindings };
      switch (stepDef.kind) {
        case "assert":
          expr(stepDef.condition, scope, `${path}.condition`, truth("A condition"));
          break;
        case "load":
          checkAssignments(stepDef.by, entityAssignable(stepDef.entity), [], `entity "${stepDef.entity}"`, scope, `${path}.by`, entityTypes(stepDef.entity));
          bindings.set(stepDef.as, entityShape(stepDef.entity) ?? OPAQUE);
          break;
        case "createEntity":
          checkAssignments(
            stepDef.values,
            entityAssignable(stepDef.entity),
            entityRequiredOnCreate(stepDef.entity),
            `entity "${stepDef.entity}"`,
            scope,
            `${path}.values`,
            entityTypes(stepDef.entity),
          );
          if (stepDef.as !== undefined) bindings.set(stepDef.as, entityShape(stepDef.entity) ?? OPAQUE);
          break;
        case "updateEntity":
          expr(stepDef.id, scope, `${path}.id`);
          checkAssignments(stepDef.values, entityAssignable(stepDef.entity), [], `entity "${stepDef.entity}"`, scope, `${path}.values`, entityTypes(stepDef.entity));
          checkImmutableWrites(stepDef.entity, Object.keys(stepDef.values), `${path}.values`);
          break;
        case "deleteEntity":
          expr(stepDef.id, scope, `${path}.id`);
          break;
        case "setFields": {
          const target = stepDef.target === "self" ? base.self : bindings.get(stepDef.target);
          if (!target) {
            report(
              error(
                "UNKNOWN_STEP_TARGET",
                `${path}.target`,
                stepDef.target === "self"
                  ? "setFields targets the current record, but this pipeline has none."
                  : `setFields targets "${stepDef.target}", which no earlier step has bound.`,
                hint(stepDef.target, bindings.keys()),
              ),
            );
            checkAssignments(stepDef.values, undefined, [], "target", scope, `${path}.values`);
            break;
          }
          const known = target.kind === "entity" ? entityAssignable(target.entity) : undefined;
          checkAssignments(
            stepDef.values,
            known,
            [],
            target.kind === "entity" ? `entity "${target.entity}"` : "target",
            scope,
            `${path}.values`,
            target.kind === "entity" ? entityTypes(target.entity) : undefined,
          );
          if (target.kind === "entity") checkImmutableWrites(target.entity, Object.keys(stepDef.values), `${path}.values`);
          break;
        }
        case "emitEvent": {
          const payload = events[stepDef.event]?.payload;
          checkAssignments(
            stepDef.payload,
            payload ? Object.keys(payload) : undefined,
            payload ? requiredKeys(payload) : [],
            `event "${stepDef.event}"`,
            scope,
            `${path}.payload`,
            fieldTypes(payload),
          );
          break;
        }
        case "enqueueJob": {
          const payload = jobs[stepDef.job]?.payload;
          checkAssignments(
            stepDef.payload,
            payload ? Object.keys(payload) : undefined,
            payload ? requiredKeys(payload) : [],
            `job "${stepDef.job}"`,
            scope,
            `${path}.payload`,
            fieldTypes(payload),
          );
          expr(stepDef.dedupKey, scope, `${path}.dedupKey`);
          break;
        }
        case "queueEmail": {
          const variables = emailTemplates[stepDef.template]?.variables;
          expr(stepDef.to, scope, `${path}.to`, text("The address an email goes to"));
          checkAssignments(
            stepDef.variables,
            variables ? Object.keys(variables) : undefined,
            variables ? requiredKeys(variables) : [],
            `email template "${stepDef.template}"`,
            scope,
            `${path}.variables`,
            fieldTypes(variables),
          );
          break;
        }
        case "callHook": {
          const hook = hooks[stepDef.hook];
          checkAssignments(
            stepDef.input,
            hook ? Object.keys(hook.input) : undefined,
            hook ? requiredKeys(hook.input) : [],
            `hook "${stepDef.hook}"`,
            scope,
            `${path}.input`,
            fieldTypes(hook?.input),
          );
          if (stepDef.outputAs !== undefined) {
            bindings.set(stepDef.outputAs, hook ? fieldsShape(hook.output, `output of hook "${stepDef.hook}"`) : OPAQUE);
          }
          break;
        }
        case "notify":
          expr(stepDef.recipient, scope, `${path}.recipient`);
          expr(stepDef.body, scope, `${path}.body`, text("The body of a notification"));
          if (stepDef.entityRef) {
            if (!spec.entities[stepDef.entityRef.entity]) {
              report(error("UNKNOWN_ENTITY", `${path}.entityRef`, `Notification links to unknown entity "${stepDef.entityRef.entity}".`));
            }
            expr(stepDef.entityRef.id, scope, `${path}.entityRef.id`);
          }
          break;
        case "queueWebhook":
          checkAssignments(stepDef.payload, undefined, [], "webhook payload", scope, `${path}.payload`);
          break;
        case "audit":
          expr(stepDef.summary, scope, `${path}.summary`, text("The summary of an audit entry"));
          break;
        case "branch":
          expr(stepDef.condition, scope, `${path}.condition`, truth("A condition"));
          // Bindings made inside a branch are not visible after it.
          checkPipeline(stepDef.then, `${path}.then`, base, new Map(bindings));
          checkPipeline(stepDef.else, `${path}.else`, base, new Map(bindings));
          break;
      }
    });
  };

  const checkAuthRule = (auth: AuthRequirement, scope: ExprScope, path: string): void => {
    if (auth.kind === "expression") expr(auth.rule, scope, `${path}.rule`, truth("An access rule"));
  };

  // -------------------------------------------------------------------------
  // 1. Structs
  // -------------------------------------------------------------------------

  for (const [structName, struct] of Object.entries(spec.structs ?? {})) {
    checkFieldDefs(struct.fields, `structs.${structName}.fields`, fieldsShape(struct.fields, `struct "${structName}"`));
  }

  // -------------------------------------------------------------------------
  // 2. Entities
  // -------------------------------------------------------------------------

  resolveDeleteRules(spec).problems.forEach(report);
  const served = new Set(Object.values(operations).flatMap((operation) => (operation.kind === "resource" ? [operation.entity] : [])));
  for (const [entityName, entity] of Object.entries(spec.entities)) {
    const ePath = `entities.${entityName}`;
    const resolved = entities[entityName];
    const self: Shape = { kind: "entity", entity: entityName };
    if (!resolved) continue;

    checkFieldDefs(entity.fields, `${ePath}.fields`, self);

    // Trait-materialized fields may not be redeclared.
    const traits = new Set(entity.traits ?? []);
    const reserved = new Map<string, string>();
    const pkKind = entity.primaryKey?.kind ?? "uuidv7";
    if (pkKind === "uuidv7" || pkKind === "autoincrement") reserved.set("id", `the "${pkKind}" primary key`);
    const reserve = (trait: string, names: readonly string[]): void => {
      if (traits.has(trait as never)) for (const n of names) reserved.set(n, `the "${trait}" trait`);
    };
    reserve("tenantScoped", ["tenantId"]);
    reserve("owned", ["ownerId"]);
    reserve("ordered", ["position"]);
    reserve("versioned", ["version"]);
    reserve("timestamps", ["createdAt", "createdBy", "updatedAt", "updatedBy"]);
    reserve("archivable", ["archivedAt", "archivedBy"]);
    for (const fieldName of Object.keys(entity.fields)) {
      const owner = reserved.get(fieldName);
      if (owner !== undefined) {
        report(
          error(
            "FIELD_SHADOWS_TRAIT",
            `${ePath}.fields.${fieldName}`,
            `Field "${fieldName}" is already provided by ${owner} and must not be declared explicitly.`,
          ),
        );
      }
    }

    // Relations must be backed by a matching reference field.
    for (const [relationName, relation] of Object.entries(entity.relations ?? {})) {
      const rPath = `${ePath}.relations.${relationName}`;
      const [holder, pointsAt] =
        relation.kind === "belongsTo"
          ? [entityName, relation.target]
          : relation.kind === "hasMany" || relation.kind === "hasOne"
            ? [relation.target, entityName]
            : [undefined, undefined];
      if (holder === undefined) continue;
      const foreignKey = findField(entities[holder], relation.foreignKey);
      if (foreignKey && (foreignKey.def.type.kind !== "ref" || foreignKey.def.type.entity !== pointsAt)) {
        report(
          error(
            "FOREIGN_KEY_NOT_A_REFERENCE",
            rPath,
            `Relation "${relationName}" uses "${holder}.${relation.foreignKey}" as its foreign key, but that field is not a reference to "${pointsAt}".`,
            `Declare it as f.ref("${pointsAt}").`,
          ),
        );
      }
    }

    entity.indexes?.forEach((index, i) => expr(index.where, { self }, `${ePath}.indexes[${i}].where`, truth("The condition of an index")));

    // What a field is used for must be something its kind can do.
    entity.indexes?.forEach((index, i) =>
      index.fields.forEach((name, n) => checkFieldKind(resolved, name, ORDERED_KINDS, `${ePath}.indexes[${i}].fields[${n}]`, "indexed")),
    );
    entity.fullText?.forEach((index, i) =>
      index.fields.forEach((name, n) => {
        checkFieldKind(resolved, name, TEXT_KINDS, `${ePath}.fullText[${i}].fields[${n}]`, "searched as text");
        checkNotHidden(resolved, name, `${ePath}.fullText[${i}].fields[${n}]`, "searched by");
      }),
    );
    for (const [name, def] of Object.entries(entity.fields)) {
      const uses = ([["searchable", "searched"], ["sortable", "sorted"], ["filterable", "filtered"]] as const).filter(([option]) => def[option] === true).map(([, use]) => use);
      if (uses.length > 0) checkNotHidden(resolved, name, `${ePath}.fields.${name}`, `${uses.join(" or ")} by`);
    }
    checkFieldKind(resolved, entity.displayField, LABEL_KINDS, `${ePath}.displayField`, "shown as the name of a row");
    checkNotHiddenName(resolved, entity.displayField, `${ePath}.displayField`, "what a record is known by");
    const names = (name: string): boolean => entity.fields[name] !== undefined && !isHidden(entity.fields[name]);
    // A generated key tells nobody which record it is. What is called name or title is taken for the name; beyond that somebody has to say.
    if (entity.displayField === undefined && entity.primaryKey?.kind !== "natural" && !names("name") && !names("title") && served.has(entityName)) {
      const referrer = Object.entries(spec.entities).find(([, other]) => Object.values(other.fields).some((field) => field.type.kind === "ref" && field.type.entity === entityName));
      if (referrer !== undefined) {
        report(
          warning(
            "NO_DISPLAY_FIELD",
            ePath,
            `"${referrer[0]}" refers to "${entityName}", which has no display field, so lists and dropdowns show its key.`,
            `Say which field a ${entityName} is known by: displayField: "...".`,
          ),
        );
      }
    }
    const keyFields =
      entity.primaryKey?.kind === "natural" ? [entity.primaryKey.field] : entity.primaryKey?.kind === "composite" ? entity.primaryKey.fields : [];
    for (const name of keyFields) {
      checkFieldKind(resolved, name, KEY_KINDS, `${ePath}.primaryKey`, "part of a primary key");
      checkNotHiddenName(resolved, name, `${ePath}.primaryKey`, "part of its key");
      const key = entity.fields[name];
      if (key !== undefined && key.required !== true) {
        report(
          error(
            "PRIMARY_KEY_OPTIONAL",
            `${ePath}.fields.${name}`,
            `"${name}" is ${keyFields.length > 1 ? "part of the" : "the"} primary key of "${entityName}" and must be required.`,
          ),
        );
      }
    }

    // A key that refers to a record holds that record's key, which must end in a value.
    const trail = [entityName];
    for (let at: string | undefined = entityName; at !== undefined; ) {
      const holder: EntityDef | undefined = spec.entities[at];
      const type: TypeDescriptor | undefined = holder?.primaryKey?.kind === "natural" ? holder.fields[holder.primaryKey.field]?.type : undefined;
      at = type?.kind === "ref" ? type.entity : undefined;
      if (at === undefined) break;
      const again = trail.includes(at);
      trail.push(at);
      if (!again) continue;
      if (at === entityName) {
        report(error("KEY_REFERENCE_CYCLE", `${ePath}.primaryKey`, `The key of "${entityName}" is the key of another record, which leads back to itself: ${trail.join(" -> ")}.`, "One of them must have a key of its own: leave primaryKey out, or name a field that is not a reference."));
      }
      break;
    }

    entity.invariants?.forEach((invariant, i) => {
      const iPath = `${ePath}.invariants[${i}]`;
      expr(invariant.rule, { self }, `${iPath}.rule`, truth("An invariant"));
      if (invariant.targetField !== undefined && !findField(resolved, invariant.targetField)) {
        report(
          error(
            "UNKNOWN_FIELD",
            `${iPath}.targetField`,
            `Invariant "${invariant.code}" targets unknown field "${invariant.targetField}".`,
            hint(invariant.targetField, resolved.fields.map((f) => f.name)),
          ),
        );
      }
    });

    entity.sequences?.forEach((sequence, i) => {
      const def = entity.fields[sequence.field];
      if (def && def.type.kind !== "string") {
        report(
          error(
            "SEQUENCE_FIELD_NOT_STRING",
            `${ePath}.sequences[${i}]`,
            `Sequence field "${sequence.field}" must be a string to hold a formatted number such as "${sequence.prefix}-${"0".repeat(sequence.padding)}".`,
          ),
        );
      }
    });
  }

  // -------------------------------------------------------------------------
  // 3. State machines
  // -------------------------------------------------------------------------

  for (const [machineName, machine] of Object.entries(stateMachines)) {
    const mPath = `stateMachines.${machineName}`;
    const entity = entities[machine.entity];
    const entityDef = spec.entities[machine.entity];
    const self = entityShape(machine.entity);
    const stateNames = machine.states.map((s) => s.name);

    // The state field's enum and the machine's states must describe the same set.
    const stateFieldName = entityDef?.stateField ?? "status";
    const stateField = entityDef?.stateMachine === machineName ? entityDef.fields[stateFieldName] : undefined;
    if (stateField !== undefined && stateField.type.kind !== "enum") {
      report(
        error(
          "STATE_FIELD_NOT_AN_ENUM",
          `entities.${machine.entity}.fields.${stateFieldName}`,
          `"${machine.entity}.${stateFieldName}" holds the state of "${machineName}" and must be an enum of its states, not ${withArticle(stateField.type.kind)} field.`,
        ),
      );
    }
    if (stateField?.type.kind === "enum") {
      const enumName = stateField.type.enumName;
      const options = enums[enumName]?.values.map((o) => o.value);
      if (options) {
        for (const state of stateNames) {
          if (!options.includes(state)) {
            report(
              error(
                "STATE_NOT_IN_ENUM",
                `${mPath}.states`,
                `State "${state}" is not a value of enum "${enumName}" used by "${machine.entity}.${stateFieldName}".`,
              ),
            );
          }
        }
        for (const option of options) {
          if (!stateNames.includes(option)) {
            report(
              warning(
                "ENUM_VALUE_NOT_A_STATE",
                `${mPath}.states`,
                `Enum "${enumName}" value "${option}" is not a state of "${machineName}", so "${machine.entity}.${stateFieldName}" can never hold it.`,
              ),
            );
          }
        }
      }
      if (stateField.default !== undefined && stateField.default !== machine.initial) {
        report(
          warning(
            "STATE_DEFAULT_MISMATCH",
            `entities.${machine.entity}.fields.${stateFieldName}.default`,
            `Default "${String(stateField.default)}" differs from the initial state "${machine.initial}" of "${machineName}".`,
          ),
        );
      }
    }

    const terminal = new Set(machine.states.filter((s) => s.terminal === true).map((s) => s.name));
    const outgoing = new Set<string>();
    const seenActions = new Set<string>();

    machine.states.forEach((state, i) => {
      for (const locked of state.lockFields ?? []) {
        if (entity && !findField(entity, locked)) {
          report(
            error(
              "UNKNOWN_FIELD",
              `${mPath}.states[${i}].lockFields`,
              `State "${state.name}" locks unknown field "${locked}".`,
              hint(locked, entity.fields.map((f) => f.name)),
            ),
          );
        }
      }
    });

    for (const transition of machine.transitions) {
      const tPath = `${mPath}.transitions.${transition.action}`;
      if (seenActions.has(transition.action)) {
        report(error("DUPLICATE_TRANSITION", tPath, `Transition action "${transition.action}" is declared more than once.`));
      }
      seenActions.add(transition.action);
      for (const from of Array.isArray(transition.from) ? transition.from : [transition.from]) {
        outgoing.add(from);
        if (terminal.has(from)) {
          report(
            warning("TRANSITION_FROM_TERMINAL", tPath, `Transition "${transition.action}" leaves "${from}", which is marked terminal.`),
          );
        }
      }
      const input = transition.inputDto !== undefined ? dtoShape(transition.inputDto) : undefined;
      const scope = { ...(self ? { self } : {}), ...(input ? { input } : {}) };
      expr(transition.guard, scope, `${tPath}.guard`, truth("A guard"));
      checkPipeline(transition.effects, `${tPath}.effects`, scope);
    }

    for (const state of machine.states) {
      if (!terminal.has(state.name) && !outgoing.has(state.name) && machine.transitions.length > 0) {
        report(
          warning(
            "DEAD_END_STATE",
            `${mPath}.states`,
            `State "${state.name}" has no outgoing transition but is not marked terminal.`,
            "Mark it terminal: true, or add a transition out of it.",
          ),
        );
      }
    }
  }

  // -------------------------------------------------------------------------
  // 4. DTOs
  // -------------------------------------------------------------------------

  for (const [dtoName, dto] of Object.entries(spec.dtos)) {
    const dPath = `dtos.${dtoName}`;
    const resolved = dtos[dtoName];

    if (dto.kind === "standaloneDto") {
      checkFieldDefs(dto.fields, `${dPath}.fields`, fieldsShape(dto.fields, `DTO "${dtoName}"`));
      continue;
    }
    const entity = entities[dto.sourceEntity];
    if (!entity || !resolved) continue;
    const self: Shape = { kind: "entity", entity: dto.sourceEntity };

    for (const key of expandIncludeMeta(dto.includeMeta, entity).unavailable) {
      report(
        error(
          "DTO_META_UNAVAILABLE",
          `${dPath}.includeMeta`,
          `includeMeta "${key}" is not available on "${dto.sourceEntity}".`,
          "Add the trait that provides it to the entity, or drop it from includeMeta.",
        ),
      );
    }

    if (dto.direction === "write") {
      for (const picked of dto.pick ?? []) {
        const def = findField(entity, picked)?.def;
        if (picked === entity.stateField && def?.readOnly !== true) {
          report(
            error(
              "READONLY_IN_WRITE_DTO",
              `${dPath}.pick`,
              `Write DTO "${dtoName}" picks "${picked}", which holds the state of "${dto.sourceEntity}". Written directly, it would go past the transitions and what they ask for.`,
              "Leave it out: a new record begins in the initial state, and transitions move it from there.",
            ),
          );
        } else if (def && (def.readOnly === true || def.computed !== undefined)) {
          report(
            error(
              "READONLY_IN_WRITE_DTO",
              `${dPath}.pick`,
              `Write DTO "${dtoName}" picks "${picked}", which is read-only on "${dto.sourceEntity}".`,
            ),
          );
        }
      }
    }

    if (dto.requireVersion === true && !findField(entity, "version")) {
      report(
        error(
          "VERSION_WITHOUT_VERSIONED",
          `${dPath}.requireVersion`,
          `DTO "${dtoName}" requires a version, but "${dto.sourceEntity}" lacks the "versioned" trait.`,
        ),
      );
    }

    const wireNames = new Set<string>();
    for (const wireField of resolved.fields) {
      if (wireNames.has(wireField.name)) {
        report(error("DTO_DUPLICATE_FIELD", dPath, `DTO "${dtoName}" produces the wire field "${wireField.name}" more than once.`));
      }
      wireNames.add(wireField.name);
    }

    for (const [fieldName, computed] of Object.entries(dto.computed ?? {})) {
      expr(computed.expr, { self }, `${dPath}.computed.${fieldName}`, typed(computed.field.type, `Computed field "${fieldName}"`));
    }
    if (dto.extraFields) {
      checkFieldDefs(dto.extraFields, `${dPath}.extraFields`, fieldsShape(dto.extraFields, `DTO "${dtoName}"`));
    }

    for (const [relationName, include] of Object.entries(dto.include ?? {})) {
      const relation = spec.entities[dto.sourceEntity]?.relations?.[relationName];
      const nested = spec.dtos[include.dto];
      if (relation && nested?.kind === "projectedDto" && nested.sourceEntity !== relation.target) {
        report(
          error(
            "INCLUDE_DTO_ENTITY_MISMATCH",
            `${dPath}.include.${relationName}`,
            `Relation "${relationName}" targets "${relation.target}", but DTO "${include.dto}" projects "${nested.sourceEntity}".`,
          ),
        );
      }
    }
  }

  // Nested includes must not recurse forever.
  const includeState = new Map<string, "visiting" | "done">();
  const visitIncludes = (dtoName: string, trail: readonly string[]): void => {
    if (includeState.get(dtoName) === "done") return;
    if (includeState.get(dtoName) === "visiting") {
      const cycle = [...trail.slice(trail.indexOf(dtoName)), dtoName].join(" -> ");
      report(error("DTO_INCLUDE_CYCLE", `dtos.${dtoName}.include`, `DTO includes form a cycle: ${cycle}.`));
      return;
    }
    includeState.set(dtoName, "visiting");
    for (const wireField of dtos[dtoName]?.fields ?? []) {
      if (wireField.include && dtos[wireField.include.dto]) {
        visitIncludes(wireField.include.dto, [...trail, dtoName]);
      }
    }
    includeState.set(dtoName, "done");
  };
  for (const dtoName of Object.keys(dtos)) visitIncludes(dtoName, []);

  // -------------------------------------------------------------------------
  // 5. Security
  // -------------------------------------------------------------------------

  // Grants, scopes, and tenancy are checked for enforceability in validate-security.ts.
  spec.security.rowPolicies?.forEach((policy, i) => {
    const self = entityShape(policy.entity);
    if (self) expr(policy.rule, { self }, `security.rowPolicies[${i}].rule`, truth("A row rule"));
  });
  for (const [code, def] of Object.entries(spec.errors ?? {})) {
    if (def.code !== code) {
      report(warning("ERROR_CODE_KEY_MISMATCH", `errors.${code}`, `Error is registered as "${code}" but declares code "${def.code}".`));
    }
  }

  // -------------------------------------------------------------------------
  // 6. Operations
  // -------------------------------------------------------------------------

  const checkDirection = (dtoName: string | undefined, role: "input" | "output", path: string): void => {
    const direction = dtoName !== undefined ? spec.dtos[dtoName]?.direction : undefined;
    if (direction === (role === "input" ? "read" : "write")) {
      report(
        error(
          "DTO_DIRECTION_MISMATCH",
          path,
          `DTO "${dtoName}" has direction "${direction}" and cannot be used as an operation ${role}.`,
        ),
      );
    }
  };

  const checkEntityFieldRefs = (
    names: readonly string[] | undefined,
    entityName: string | undefined,
    path: string,
    use?: string,
  ): void => {
    const entity = entityName !== undefined ? entities[entityName] : undefined;
    if (!entity) return;
    for (const name of names ?? []) {
      if (!findField(entity, name)) {
        report(
          error("UNKNOWN_FIELD", path, `Field "${name}" does not exist on "${entity.name}".`, hint(name, entity.fields.map((f) => f.name))),
        );
      } else if (use !== undefined) {
        checkFieldKind(entity, name, ORDERED_KINDS, path, use);
        checkNotHidden(entity, name, path, use);
      }
    }
  };

  // The fields some step gives a value. Which entity a step works on is not looked into: this only keeps a warning from being wrong.
  const assigned = new Set<string>();
  const collectAssigned = (steps: readonly EffectStep[] | undefined): void =>
    steps?.forEach((step) => {
      if (step.kind === "setFields" || step.kind === "createEntity" || step.kind === "updateEntity") for (const name of Object.keys(step.values)) assigned.add(name);
      if (step.kind === "branch") [step.then, step.else].forEach(collectAssigned);
    });
  for (const op of Object.values(operations)) {
    if (op.kind === "resource") [op.beforeSave, op.afterSave].forEach(collectAssigned);
    if (op.kind === "command" || op.kind === "webhook") collectAssigned(op.steps);
  }
  for (const machine of Object.values(stateMachines)) for (const transition of machine.transitions) collectAssigned(transition.effects);
  for (const job of Object.values(jobs)) collectAssigned(job.steps);

  const checkAddress = (address: string | undefined, path: string): void => {
    if (address === undefined || isAddress(address)) return;
    const better = `/${address.trim().replace(/[?#].*$/, "").split("/").filter((part) => part !== "").map((part) => part.replace(/\s+/g, "-")).join("/")}`;
    report(error("INVALID_ROUTE_PATH", path, `"${address}" is not an address: it starts with one "/", and has no spaces, "//", "?" or "#".`, `Write "${better}".`));
  };

  for (const [opName, op] of Object.entries(operations)) {
    const oPath = `operations.${opName}`;
    if (op.kind === "resource") checkAddress(op.basePath, `${oPath}.basePath`);
    else checkAddress(op.transport?.http?.path, `${oPath}.transport.http.path`);
    switch (op.kind) {
      case "resource": {
        const entityDef = spec.entities[op.entity];
        const entity = entities[op.entity];
        if (!entityDef || !entity) break;
        checkFieldKind(entity, op.defaultSort?.field, ORDERED_KINDS, `${oPath}.defaultSort`, "sorted by");
        checkNotHidden(entity, op.defaultSort?.field, `${oPath}.defaultSort`, "sorted by");
        const traits = new Set(entityDef.traits ?? []);
        const unsupported = (flag: string, enabled: boolean | undefined, ok: boolean, needs: string): void => {
          if (enabled === true && !ok) {
            report(error("RESOURCE_FEATURE_UNSUPPORTED", `${oPath}.${flag}`, `${flag} requires "${op.entity}" to ${needs}.`));
          }
        };
        unsupported("enableArchive", op.enableArchive, traits.has("archivable"), 'have the "archivable" trait');
        unsupported("enableHistory", op.enableHistory, traits.has("auditable"), 'have the "auditable" trait');
        unsupported("enableTransitions", op.enableTransitions, entityDef.stateMachine !== undefined, "declare a stateMachine");
        if (op.enableCreate === true && op.createDto === undefined) {
          report(error("RESOURCE_MISSING_DTO", `${oPath}.createDto`, "enableCreate requires a createDto."));
        }
        if (op.enableUpdate === true && op.updateDto === undefined) {
          report(error("RESOURCE_MISSING_DTO", `${oPath}.updateDto`, "enableUpdate requires an updateDto."));
        }

        if (resourceFeatures(op, entityDef).create) {
          const stamped = new Set([entityDef.stateField ?? "status", ...(entityDef.sequences ?? []).map((sequence) => sequence.field)]);
          for (const policy of spec.security.rowPolicies ?? []) {
            if (policy.entity === op.entity) for (const field of Object.values(policy.scopeMapping ?? {})) stamped.add(field);
          }
          for (const [name, def] of Object.entries(entityDef.fields)) {
            if (def.readOnly !== true || !isAlwaysPresent(def) || def.default !== undefined || def.computed !== undefined || stamped.has(name) || assigned.has(name)) continue;
            report(
              warning(
                "REQUIRED_FIELD_NEVER_SET",
                `entities.${op.entity}.fields.${name}`,
                `"${name}" is required but read-only, and nothing gives it a value, so no "${op.entity}" can be created.`,
                "Give it a default, set it in beforeSave, or take away required or readOnly.",
              ),
            );
          }
        }

        for (const [key, dtoName, role] of [
          ["listDto", op.listDto, "output"],
          ["detailDto", op.detailDto, "output"],
          ["createDto", op.createDto, "input"],
          ["updateDto", op.updateDto, "input"],
        ] as const) {
          checkDirection(dtoName, role, `${oPath}.${key}`);
          const dto = dtoName !== undefined ? spec.dtos[dtoName] : undefined;
          if (dto?.kind === "projectedDto" && dto.sourceEntity !== op.entity) {
            report(
              error(
                "RESOURCE_DTO_ENTITY_MISMATCH",
                `${oPath}.${key}`,
                `Resource exposes "${op.entity}", but DTO "${dtoName}" projects "${dto.sourceEntity}".`,
              ),
            );
          }
        }

        for (const wireField of dtos[op.listDto]?.fields ?? []) {
          if (wireField.def?.detailOnly === true) {
            report(
              warning(
                "DETAIL_ONLY_IN_LIST_DTO",
                `${oPath}.listDto`,
                `List DTO "${op.listDto}" carries "${wireField.name}", which is marked detailOnly.`,
                "Pick an explicit set of fields for the list DTO.",
              ),
            );
          }
        }

        const self: Shape = { kind: "entity", entity: op.entity };
        const input = dtoShape(op.createDto ?? op.updateDto);
        checkPipeline(op.beforeSave, `${oPath}.beforeSave`, { self, input });
        checkPipeline(op.afterSave, `${oPath}.afterSave`, { self, input });
        break;
      }
      case "query": {
        const self = entityShape(op.entity);
        checkDirection(op.outputDto, "output", `${oPath}.outputDto`);
        checkEntityFieldRefs(op.filterableFields, op.entity, `${oPath}.filterableFields`, "filtered by");
        checkEntityFieldRefs(op.sortableFields, op.entity, `${oPath}.sortableFields`, "sorted by");
        checkEntityFieldRefs(op.defaultSort ? [op.defaultSort.field] : [], op.entity, `${oPath}.defaultSort`, "sorted by");
        const scope: ExprScope = { self: self ?? OPAQUE, params: op.params ?? {} };
        expr(op.defaultWhere, scope, `${oPath}.defaultWhere`, truth("The filter of a query"));
        checkAuthRule(op.auth, scope, `${oPath}.auth`);
        // What an entity's query returns follows from the specification alone, so a parameter
        // that neither its filter nor its access rule reads changes nothing.
        if (op.entity !== undefined) {
          const read = new Set<string>();
          collectParams(op.defaultWhere, read);
          if (op.auth.kind === "expression") collectParams(op.auth.rule, read);
          const declared = new Set([...Object.keys(op.params ?? {}), ...pathParamNames(op.transport?.http?.path ?? "")]);
          for (const name of declared) {
            if (!read.has(name)) {
              report(
                warning(
                  "QUERY_PARAM_UNUSED",
                  own(op.params, name) !== undefined ? `${oPath}.params.${name}` : `${oPath}.transport`,
                  `Parameter "${name}" of query "${opName}" is read by neither its filter nor its access rule, so every value gives the same rows.`,
                  `Use e.param("${name}") in defaultWhere, or remove the parameter.`,
                ),
              );
            }
          }
        }
        if (op.cardinality === "one" && op.pagination) {
          report(warning("PAGINATION_ON_SINGLE_RESULT", `${oPath}.pagination`, 'Pagination has no effect on a query with cardinality "one".'));
        }
        break;
      }
      case "command": {
        checkDirection(op.inputDto, "input", `${oPath}.inputDto`);
        checkDirection(op.outputDto, "output", `${oPath}.outputDto`);
        const self = entityShape(op.entity);
        const input: Shape =
          op.inputDto !== undefined ? dtoShape(op.inputDto) : fieldsShape(op.params ?? {}, `parameters of "${opName}"`);
        const scope = { ...(self ? { self } : {}), input, params: op.params ?? {} };
        checkAuthRule(op.auth, scope, `${oPath}.auth`);
        checkPipeline(op.steps, `${oPath}.steps`, scope);
        break;
      }
      case "stream":
        checkDirection(op.outputDto, "output", `${oPath}.outputDto`);
        for (const topic of op.topics) {
          if (!spec.entities[topic] && !events[topic]) {
            report(
              error(
                "UNKNOWN_TOPIC",
                `${oPath}.topics`,
                `Stream topic "${topic}" is neither an entity nor a domain event.`,
                hint(topic, [...Object.keys(spec.entities), ...Object.keys(events)]),
              ),
            );
          }
        }
        break;
      case "upload":
        checkDirection(op.outputDto, "output", `${oPath}.outputDto`);
        break;
      case "webhook":
        checkDirection(op.inputDto, "input", `${oPath}.inputDto`);
        if (!op.eventIdPath.startsWith("header:") && dtos[op.inputDto]) {
          const resolved = resolvePath(ctx, dtoShape(op.inputDto), op.eventIdPath.split("."));
          if (!resolved.ok) {
            report(
              error(
                "UNKNOWN_FIELD",
                `${oPath}.eventIdPath`,
                `eventIdPath "${op.eventIdPath}": ${resolved.message}`,
                resolved.hint ?? 'An id carried in a header is written "header:<Name>".',
              ),
            );
          }
        }
        checkPipeline(op.steps, `${oPath}.steps`, { input: dtoShape(op.inputDto) });
        break;
    }
  }

  // Two actions may not answer the same request.
  const routes = new Map<string, string>();
  for (const resolvedAction of resolveActions(spec, entities, dtos)) {
    const key = `${resolvedAction.http.method} ${resolvedAction.http.path.replace(/\{[^}]+\}/g, "{}")}`;
    const previous = routes.get(key);
    if (previous !== undefined) {
      report(
        error(
          "HTTP_ROUTE_COLLISION",
          `operations.${resolvedAction.operation}`,
          `"${resolvedAction.id}" and "${previous}" both resolve to ${resolvedAction.http.method} ${resolvedAction.http.path}.`,
          "Give one of them an explicit transport.http path or a different basePath.",
        ),
      );
    } else {
      routes.set(key, resolvedAction.id);
    }
  }

  // -------------------------------------------------------------------------
  // 7. Async
  // -------------------------------------------------------------------------

  for (const [jobName, job] of Object.entries(jobs)) {
    checkPipeline(job.steps, `async.jobs.${jobName}.steps`, { input: fieldsShape(job.payload, `payload of job "${jobName}"`) });
  }
  for (const [scheduleName, schedule] of Object.entries(spec.async?.schedules ?? {})) {
    const required = requiredKeys(jobs[schedule.job]?.payload ?? {});
    if (required.length > 0) {
      report(
        error(
          "SCHEDULE_JOB_REQUIRES_PAYLOAD",
          `async.schedules.${scheduleName}.job`,
          `Schedule triggers job "${schedule.job}" without a payload, but the job requires ${required.map((r) => `"${r}"`).join(", ")}.`,
        ),
      );
    }
  }

  // -------------------------------------------------------------------------
  // 8. UI
  // -------------------------------------------------------------------------

  const ui = spec.ui;

  const routePaths = new Map<string, string>();
  for (const [routeName, route] of Object.entries(ui.routes)) {
    const rPath = `ui.routes.${routeName}`;
    checkAddress(route.path, `${rPath}.path`);
    const placeholders = [...route.path.matchAll(ROUTE_PARAM)].map((m) => m[1] ?? "");
    for (const declared of Object.keys(route.params ?? {})) {
      if (!placeholders.includes(declared)) {
        report(
          error(
            "ROUTE_PARAM_NOT_IN_PATH",
            `${rPath}.params.${declared}`,
            `Route parameter "${declared}" has no ":${declared}" placeholder in path "${route.path}".`,
          ),
        );
      }
    }
    for (const placeholder of placeholders) {
      if (!own(route.params, placeholder)) {
        report(
          warning(
            "ROUTE_PARAM_UNDECLARED",
            `${rPath}.path`,
            `Path placeholder ":${placeholder}" is not declared in route params and will be treated as a string.`,
          ),
        );
      }
    }
    const shapeKey = route.path.replace(ROUTE_PARAM, ":");
    const previous = routePaths.get(shapeKey);
    if (previous !== undefined) {
      report(error("DUPLICATE_ROUTE_PATH", `${rPath}.path`, `Routes "${previous}" and "${routeName}" share the path "${route.path}".`));
    }
    routePaths.set(shapeKey, routeName);
  }

  /** Reports a view binding to a field its source DTO does not carry. */
  const checkMember = (dtoName: string | undefined, fieldName: string | undefined, path: string): void => {
    if (dtoName === undefined || fieldName === undefined) return;
    const dto = dtos[dtoName];
    if (!dto || findDtoField(dto, fieldName)) return;
    report(
      error(
        "UNKNOWN_VIEW_FIELD",
        path,
        `"${fieldName}" is not a field of DTO "${dtoName}".`,
        hint(fieldName, dto.fields.map((f) => f.name)) ?? `Add it to "${dtoName}" (pick / includeMeta / include).`,
      ),
    );
  };

  /** DTO a collection-style view reads from, or undefined when the source cannot provide one. */
  const collectionDto = (source: string, path: string): string | undefined => {
    const op = operations[source];
    if (!op) return undefined;
    if (op.kind === "resource") return op.listDto;
    if (op.kind === "query" && op.cardinality !== "one") return op.outputDto;
    report(
      error("INVALID_VIEW_SOURCE", path, `"${source}" does not return a collection; bind a resource or a list/paged query instead.`),
    );
    return undefined;
  };

  const recordDto = (source: string, path: string): string | undefined => {
    const op = operations[source];
    if (!op) return undefined;
    if (op.kind === "resource") return op.detailDto;
    if (op.kind === "query") return op.outputDto;
    report(error("INVALID_VIEW_SOURCE", path, `"${source}" does not return a record; bind a resource or a query instead.`));
    return undefined;
  };

  const sourceEntity = (source: string): { name: string; resolved: ResolvedEntity } | undefined => {
    const op = operations[source];
    const name = op && (op.kind === "resource" || op.kind === "query") ? op.entity : undefined;
    const resolved = name !== undefined ? entities[name] : undefined;
    return name !== undefined && resolved ? { name, resolved } : undefined;
  };

  const checkTarget = (target: ActionTarget, row: Shape | undefined, path: string): void => {
    const scope: ExprScope = row ? { self: row } : {};
    switch (target.kind) {
      case "navigate": {
        const route = ui.routes[target.route];
        if (!route) break;
        const declared = route.params ?? {};
        for (const [name, value] of Object.entries(target.params ?? {})) {
          if (own(declared, name) === undefined) {
            report(
              error("UNKNOWN_ROUTE_PARAM", `${path}.params.${name}`, `Route "${target.route}" has no parameter "${name}".`, hint(name, Object.keys(declared))),
            );
          }
          expr(value, scope, `${path}.params.${name}`, typed(own(declared, name)?.type, `Parameter "${name}" of route "${target.route}"`));
        }
        for (const name of requiredKeys(declared)) {
          if (!target.params || !(name in target.params)) {
            report(error("ROUTE_PARAM_MISSING", path, `Navigation to "${target.route}" must supply its required parameter "${name}".`));
          }
        }
        break;
      }
      case "openView":
        for (const [name, value] of Object.entries(target.params ?? {})) expr(value, scope, `${path}.params.${name}`);
        break;
      case "invokeCommand": {
        const op = operations[target.operation];
        if (op && op.kind !== "command") {
          report(error("INVALID_ACTION_TARGET", path, `invokeCommand targets "${target.operation}", which is a ${op.kind}, not a command.`));
        }
        const input = op?.kind === "command" && op.inputDto !== undefined ? dtos[op.inputDto] : undefined;
        for (const [name, value] of Object.entries(target.inputMapping ?? {})) {
          if (input && !findDtoField(input, name)) {
            report(
              error(
                "UNKNOWN_FIELD",
                `${path}.inputMapping.${name}`,
                `"${name}" is not an input of "${target.operation}".`,
                hint(name, input.fields.map((f) => f.name)),
              ),
            );
          }
          expr(value, scope, `${path}.inputMapping.${name}`, typed(input ? findDtoField(input, name)?.def?.type : undefined, `Input "${name}" of "${target.operation}"`));
        }
        break;
      }
      case "exportCsv": {
        const op = operations[target.operation];
        if (op && !(op.kind === "resource" && resourceFeatures(op, spec.entities[op.entity]).csvExport)) {
          report(
            error("INVALID_ACTION_TARGET", path, `exportCsv targets "${target.operation}", which does not offer a CSV export.`, "Set enableCsvExport: true on the resource."),
          );
        }
        break;
      }
      case "triggerTransition":
        break;
    }
  };

  const checkTrigger = (trigger: ActionTriggerDef | undefined, row: Shape | undefined, path: string): void => {
    if (!trigger) return;
    const scope: ExprScope = row ? { self: row } : {};
    expr(trigger.visibleWhen, scope, `${path}.visibleWhen`, truth("A visibility condition"));
    expr(trigger.enabledWhen, scope, `${path}.enabledWhen`, truth("An enabling condition"));
    checkTarget(trigger.target, row, `${path}.target`);
  };

  const checkColumns = (columns: readonly ColumnDef[] | undefined, dtoName: string | undefined, source: string | undefined, path: string): void => {
    const entity = source !== undefined ? sourceEntity(source) : undefined;
    (columns ?? []).forEach((column, i) => {
      const cPath = `${path}[${i}]`;
      checkMember(dtoName, column.field, `${cPath}.field`);
      if (column.linkToRoute !== undefined && !ui.routes[column.linkToRoute]) {
        report(error("UNKNOWN_ROUTE", `${cPath}.linkToRoute`, `Column links to unknown route "${column.linkToRoute}".`, hint(column.linkToRoute, Object.keys(ui.routes))));
      }
      if (column.sortable === true && entity) {
        const dtoField = dtoName !== undefined ? findDtoField(dtos[dtoName], column.field) : undefined;
        const backing = findField(entity.resolved, dtoField?.source ?? column.field);
        if (backing && backing.def.sortable !== true) {
          report(
            warning(
              "COLUMN_NOT_SORTABLE",
              `${cPath}.sortable`,
              `Column "${column.field}" is sortable in the view, but "${entity.name}.${backing.name}" is not marked sortable.`,
              "Add sortable: true to the field so the backend indexes and accepts it.",
            ),
          );
        }
      }
    });
  };

  const usedViews = new Set<string>(Object.values(ui.routes).map((r) => r.view));
  const noteOpenedViews = (target: ActionTarget | undefined): void => {
    if (target?.kind === "openView") usedViews.add(target.view);
  };

  for (const [viewName, viewDef] of Object.entries(ui.views)) {
    const vPath = `ui.views.${viewName}`;
    switch (viewDef.kind) {
      case "listView": {
        const dtoName = collectionDto(viewDef.source, `${vPath}.source`);
        const row = dtoShape(dtoName);
        const entity = sourceEntity(viewDef.source);
        checkColumns(viewDef.columns, dtoName, viewDef.source, `${vPath}.columns`);

        const op = operations[viewDef.source];
        viewDef.filters?.forEach((filter, i) => {
          if (!entity) return;
          const fPath = `${vPath}.filters[${i}].field`;
          const backing = findField(entity.resolved, filter.field);
          if (!backing) {
            report(
              error("UNKNOWN_FIELD", fPath, `Filter field "${filter.field}" does not exist on "${entity.name}".`, hint(filter.field, entity.resolved.fields.map((f) => f.name))),
            );
          } else if (op?.kind === "query" ? !(op.filterableFields ?? []).includes(filter.field) : backing.def.filterable !== true) {
            report(
              warning(
                "FILTER_NOT_FILTERABLE",
                fPath,
                `The view filters on "${filter.field}", but the source does not expose it as filterable.`,
                op?.kind === "query" ? "Add it to the query's filterableFields." : "Add filterable: true to the field.",
              ),
            );
          }
        });
        if (viewDef.searchable === true && entity) {
          const def = spec.entities[entity.name];
          const searchable =
            op?.kind === "query"
              ? op.searchable === true
              : (def?.fullText?.length ?? 0) > 0 || Object.values(def?.fields ?? {}).some((f) => f.searchable === true);
          if (!searchable) {
            report(warning("VIEW_SEARCH_UNSUPPORTED", `${vPath}.searchable`, `The view offers search, but "${viewDef.source}" has nothing searchable.`));
          }
        }

        checkTrigger(viewDef.primaryAction, undefined, `${vPath}.primaryAction`);
        viewDef.rowActions?.forEach((a, i) => checkTrigger(a, row, `${vPath}.rowActions[${i}]`));
        viewDef.bulkActions?.forEach((a, i) => checkTrigger(a, row, `${vPath}.bulkActions[${i}]`));
        if (viewDef.onRowClick) checkTarget(viewDef.onRowClick, row, `${vPath}.onRowClick`);
        checkTrigger(viewDef.emptyState?.action, undefined, `${vPath}.emptyState.action`);
        [viewDef.primaryAction, ...(viewDef.rowActions ?? []), ...(viewDef.bulkActions ?? []), viewDef.emptyState?.action].forEach((a) =>
          noteOpenedViews(a?.target),
        );
        noteOpenedViews(viewDef.onRowClick);
        break;
      }
      case "detailView": {
        const dtoName = recordDto(viewDef.source, `${vPath}.source`);
        const record = dtoShape(dtoName);
        const entity = sourceEntity(viewDef.source);
        const op = operations[viewDef.source];
        const traits = new Set(entity ? (spec.entities[entity.name]?.traits ?? []) : []);

        checkMember(dtoName, viewDef.titleField, `${vPath}.titleField`);
        checkMember(dtoName, viewDef.subtitleField, `${vPath}.subtitleField`);
        for (const [prop, name] of [["titleField", viewDef.titleField], ["subtitleField", viewDef.subtitleField]] as const) {
          const kind = dtoName !== undefined && name !== undefined ? findDtoField(dtos[dtoName], name)?.def?.type.kind : undefined;
          if (kind !== undefined && !LABEL_KINDS.has(kind)) {
            report(error("FIELD_KIND_UNSUPPORTED", `${vPath}.${prop}`, `"${name}" is ${withArticle(kind)} field and cannot be shown as a heading.`));
          }
        }
        checkMember(dtoName, viewDef.statusField, `${vPath}.statusField`);
        viewDef.summaryMetrics?.forEach((m, i) => checkMember(dtoName, m.field, `${vPath}.summaryMetrics[${i}].field`));
        if (viewDef.stateMachine !== undefined && entity && stateMachines[viewDef.stateMachine]) {
          if (stateMachines[viewDef.stateMachine]?.entity !== entity.name) {
            report(
              error(
                "STATE_MACHINE_ENTITY_MISMATCH",
                `${vPath}.stateMachine`,
                `View shows "${entity.name}" records, but state machine "${viewDef.stateMachine}" governs "${stateMachines[viewDef.stateMachine]?.entity}".`,
              ),
            );
          }
        }
        viewDef.headerActions?.forEach((a, i) => {
          checkTrigger(a, record, `${vPath}.headerActions[${i}]`);
          noteOpenedViews(a.target);
        });

        viewDef.sections.forEach((section, i) => {
          const sPath = `${vPath}.sections[${i}]`;
          section.actions?.forEach((a, j) => {
            checkTrigger(a, record, `${sPath}.actions[${j}]`);
            noteOpenedViews(a.target);
          });
          const needsTrait = (trait: "auditable" | "commentable" | "attachable"): void => {
            if (entity && !traits.has(trait)) {
              report(
                error(
                  "SECTION_FEATURE_UNAVAILABLE",
                  sPath,
                  `Section "${section.id}" shows ${section.kind}, but "${entity.name}" lacks the "${trait}" trait.`,
                ),
              );
            }
          };
          switch (section.kind) {
            case "fields":
              section.fields?.forEach((f, j) => {
                checkMember(dtoName, f.field, `${sPath}.fields[${j}].field`);
                expr(f.visibleWhen, { self: record }, `${sPath}.fields[${j}].visibleWhen`, truth("A visibility condition"));
              });
              break;
            case "relatedList": {
              if (section.source === undefined) {
                report(error("SECTION_SOURCE_MISSING", sPath, `relatedList section "${section.id}" needs a source.`));
                break;
              }
              const included = dtoName !== undefined ? findDtoField(dtos[dtoName], section.source)?.include : undefined;
              if (included) {
                if (!included.many) {
                  report(error("INVALID_VIEW_SOURCE", `${sPath}.source`, `"${section.source}" is a single record, not a list.`));
                }
                checkColumns(section.columns, included.dto, undefined, `${sPath}.columns`);
              } else if (operations[section.source]) {
                checkColumns(section.columns, collectionDto(section.source, `${sPath}.source`), section.source, `${sPath}.columns`);
              } else {
                report(
                  error(
                    "UNKNOWN_SECTION_SOURCE",
                    `${sPath}.source`,
                    `"${section.source}" is neither a relation included in DTO "${dtoName ?? "?"}" nor an operation.`,
                    dtoName !== undefined ? `Add include: { ${section.source}: { dto: ... } } to "${dtoName}".` : undefined,
                  ),
                );
              }
              break;
            }
            case "history":
              needsTrait("auditable");
              if (op?.kind === "resource" && !resourceFeatures(op, spec.entities[op.entity]).history) {
                report(
                  error("SECTION_FEATURE_UNAVAILABLE", sPath, `Section "${section.id}" shows history, but resource "${viewDef.source}" does not expose it.`, "Set enableHistory: true on the resource."),
                );
              }
              break;
            case "comments":
              needsTrait("commentable");
              break;
            case "attachments":
              needsTrait("attachable");
              break;
            case "custom":
              if (section.componentName === undefined) {
                report(error("SECTION_COMPONENT_MISSING", sPath, `Custom section "${section.id}" needs a componentName.`));
              }
              break;
          }
        });
        break;
      }
      case "formView": {
        const op = operations[viewDef.submitOperation];
        const formDtos: string[] = [];
        if (op?.kind === "resource") {
          const wanted: (readonly ["create" | "update", string | undefined])[] = [];
          if (viewDef.mode !== "edit") wanted.push(["create", op.createDto]);
          if (viewDef.mode !== "create") wanted.push(["update", op.updateDto]);
          for (const [capability, dtoName] of wanted) {
            if (dtoName === undefined) {
              report(
                error(
                  "FORM_OPERATION_UNSUPPORTED",
                  `${vPath}.submitOperation`,
                  `Form mode "${viewDef.mode}" needs resource "${viewDef.submitOperation}" to support ${capability}, but it has no ${capability}Dto.`,
                ),
              );
            } else if (!formDtos.includes(dtoName)) {
              formDtos.push(dtoName);
            }
          }
        } else if (op?.kind === "command") {
          if (op.inputDto !== undefined) formDtos.push(op.inputDto);
        } else if (op) {
          report(error("INVALID_VIEW_SOURCE", `${vPath}.submitOperation`, `A form cannot submit to "${viewDef.submitOperation}", which is a ${op.kind}.`));
        }

        const values = dtoShape(formDtos[0]);
        viewDef.sections.forEach((section, i) => {
          section.fields.forEach((formField, j) => {
            const fPath = `${vPath}.sections[${i}].fields[${j}]`;
            for (const dtoName of formDtos) checkMember(dtoName, formField.field, `${fPath}.field`);
            expr(formField.visibleWhen, { self: values }, `${fPath}.visibleWhen`, truth("A visibility condition"));
            expr(formField.disabledWhen, { self: values }, `${fPath}.disabledWhen`, truth("A disabling condition"));
            if (formField.lookupOperation !== undefined && formField.lookupLabelField !== undefined && operations[formField.lookupOperation]) {
              checkMember(collectionDto(formField.lookupOperation, `${fPath}.lookupOperation`), formField.lookupLabelField, `${fPath}.lookupLabelField`);
            }
          });
        });
        // Every value the caller must supply needs an input in the form.
        const laidOut = new Set(viewDef.sections.flatMap((s) => s.fields.map((f) => f.field)));
        for (const dtoName of formDtos) {
          for (const wireField of dtos[dtoName]?.fields ?? []) {
            if (wireField.required && wireField.origin !== "meta" && !laidOut.has(wireField.name)) {
              report(
                warning(
                  "FORM_MISSING_REQUIRED_FIELD",
                  `${vPath}.sections`,
                  `Form never collects "${wireField.name}", which "${dtoName}" requires.`,
                ),
              );
            }
          }
        }
        if (viewDef.cancelAction) checkTarget(viewDef.cancelAction, undefined, `${vPath}.cancelAction`);
        if (viewDef.onSuccess) checkTarget(viewDef.onSuccess, undefined, `${vPath}.onSuccess`);
        noteOpenedViews(viewDef.cancelAction);
        noteOpenedViews(viewDef.onSuccess);
        break;
      }
      case "boardView": {
        const dtoName = collectionDto(viewDef.source, `${vPath}.source`);
        const card = dtoShape(dtoName);
        const entity = sourceEntity(viewDef.source);
        checkMember(dtoName, viewDef.cardTitleField, `${vPath}.cardTitleField`);
        checkMember(dtoName, viewDef.cardSubtitleField, `${vPath}.cardSubtitleField`);
        checkMember(dtoName, viewDef.cardMetricField, `${vPath}.cardMetricField`);
        const machine = stateMachines[viewDef.stateMachine];
        if (machine && entity) {
          if (machine.entity !== entity.name) {
            report(
              error(
                "STATE_MACHINE_ENTITY_MISMATCH",
                `${vPath}.stateMachine`,
                `Board shows "${entity.name}" records, but state machine "${viewDef.stateMachine}" governs "${machine.entity}".`,
              ),
            );
          } else if (dtoName !== undefined && dtos[dtoName] && entity.resolved.stateField !== undefined) {
            const stateField = entity.resolved.stateField;
            if (!dtos[dtoName]?.fields.some((f) => f.source === stateField)) {
              report(
                error(
                  "BOARD_MISSING_STATE_FIELD",
                  `${vPath}.source`,
                  `Board columns are states, but DTO "${dtoName}" does not carry the state field "${stateField}".`,
                ),
              );
            }
          }
        }
        if (viewDef.onCardClick) checkTarget(viewDef.onCardClick, card, `${vPath}.onCardClick`);
        checkTrigger(viewDef.primaryAction, undefined, `${vPath}.primaryAction`);
        noteOpenedViews(viewDef.onCardClick);
        noteOpenedViews(viewDef.primaryAction?.target);
        break;
      }
      case "dashboardView":
        viewDef.widgets.forEach((widget, i) => {
          const wPath = `${vPath}.widgets[${i}]`;
          const op = operations[widget.source];
          if (!op) return;
          const dtoName =
            widget.kind === "metric" ? recordDto(widget.source, `${wPath}.source`) : collectionDto(widget.source, `${wPath}.source`);
          checkMember(dtoName, widget.valueField, `${wPath}.valueField`);
          checkMember(dtoName, widget.labelField, `${wPath}.labelField`);
          checkColumns(widget.columns, dtoName, widget.source, `${wPath}.columns`);
        });
        break;
      case "customView":
        break;
    }
  }

  for (const viewName of Object.keys(ui.views)) {
    if (!usedViews.has(viewName)) {
      report(
        warning("UNUSED_VIEW", `ui.views.${viewName}`, `View "${viewName}" is not reachable from any route or openView action.`),
      );
    }
  }
}
