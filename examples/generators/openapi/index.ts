import { warning, type Diagnostic } from "../../toolkit/core/diagnostics.ts";
import { resolveText, type LocalizedText } from "../../toolkit/core/locale.ts";
import { camelCase, pascalCase, splitWords } from "../../toolkit/core/naming.ts";
import type { FieldDef, TypeDescriptor } from "../../toolkit/core/types.ts";
import type { TargetGenerator } from "../../toolkit/compiler/generator.ts";
import { stableStringify, type AppIR } from "../../toolkit/compiler/ir.ts";
import {
  dtoFieldAccess,
  findDtoField,
  findField,
  primaryKeyType,
  type PayloadShape,
  type ResolvedAction,
  type ResolvedDto,
} from "../../toolkit/compiler/resolve.ts";
import { momentText, timeText } from "../sql/schema.ts";
import type { ErrorCategory } from "../../toolkit/dsl/level-1-spec/api.ts";

/**
 * OpenAPI 3.1 contract generator.
 *
 * Projects the resolved actions and DTO wire shapes of an `AppIR` onto HTTP.
 * The conventions used (documented in docs/architecture.md) are:
 *
 * - Errors are RFC 9457 problem documents carrying a stable `code`.
 * - Paged results are `{ items, nextCursor }` (cursor) or `{ items, page, pageSize, total }` (offset).
 * - Lists accept `sort` (`field` / `-field`), `q`, paging parameters, and one
 *   query parameter per filterable field.
 * - Optimistic concurrency travels in the body as `version` when the input DTO
 *   carries it, otherwise in an `If-Match` header.
 * - Idempotent commands require an `Idempotency-Key` header.
 */

type Json = Record<string, unknown>;

/**
 * Values copied verbatim from the IR get their keys sorted, so the emitted
 * document is byte-identical whether the IR was just compiled or read back
 * from its canonical JSON file.
 */
const canonical = <T>(value: T): T => (value === undefined ? value : (JSON.parse(stableStringify(value)) as T));

export type OpenApiGeneratorOptions = {
  /** Output path, relative to the generation root. Defaults to `contract/openapi.json`. */
  readonly outFile?: string;
  readonly servers?: readonly { readonly url: string; readonly description?: string }[];
};

export const STATUS_BY_CATEGORY: Readonly<Record<ErrorCategory, number>> = {
  validation: 422,
  domainRule: 422,
  conflict: 409,
  unauthorized: 401,
  forbidden: 403,
  notFound: 404,
  rateLimited: 429,
  unavailable: 503,
};

const STATUS_TEXT: Readonly<Record<number, string>> = {
  401: "Authentication is missing or no longer valid.",
  403: "The caller lacks the permission this action requires.",
  404: "The addressed record does not exist or is not visible to the caller.",
  409: "The request conflicts with the current state of the record.",
  422: "The request is well-formed but violates a validation or domain rule.",
  429: "Too many requests; retry after the indicated delay.",
  503: "A dependency is temporarily unavailable; the request may be retried.",
};

/** Names a filter cannot have as a query parameter. */
export const RESERVED_QUERY_PARAMS = new Set(["cursor", "limit", "page", "pageSize", "sort", "q"]);

export interface OpenApiBuild {
  readonly document: Json;
  readonly diagnostics: readonly Diagnostic[];
}

export function buildOpenApiDocument(ir: AppIR, options: OpenApiGeneratorOptions = {}): OpenApiBuild {
  const { spec, resolved } = ir;
  const diagnostics: Diagnostic[] = [];
  const locale = spec.i18n.defaultLocale;
  const text = (value: LocalizedText | undefined): string | undefined =>
    value === undefined ? undefined : resolveText(value, locale, spec.i18n.fallbackLocale ?? "en");

  // -- Component naming: DTOs keep their names; other kinds yield on collision --

  const taken = new Set(Object.keys(resolved.dtos));
  const claim = (name: string, suffix: string): string => {
    let candidate = name;
    while (taken.has(candidate)) candidate += suffix;
    taken.add(candidate);
    return candidate;
  };
  const structNames = new Map(Object.keys(spec.structs).sort().map((n) => [n, claim(n, "Struct")]));
  const enumNames = new Map(Object.keys(spec.enums).sort().map((n) => [n, claim(n, "Enum")]));
  const builtinNames = {
    Money: claim("Money", "Value"),
    FileRef: claim("FileRef", "Value"),
    Problem: claim("Problem", "Document"),
    AuditEntry: claim("AuditEntry", "Record"),
    ImportReport: claim("ImportReport", "Result"),
  };
  const usedBuiltins = new Set<keyof typeof builtinNames>(["Problem"]);

  const ref = (name: string): Json => ({ $ref: `#/components/schemas/${name}` });
  const builtin = (name: keyof typeof builtinNames): Json => {
    usedBuiltins.add(name);
    return ref(builtinNames[name]);
  };
  const dtoRef = (name: string): Json => ref(name);

  // -- Schemas --------------------------------------------------------------

  const defined = (entries: Json): Json => Object.fromEntries(Object.entries(entries).filter(([, v]) => v !== undefined));

  const typeSchema = (type: TypeDescriptor): Json => {
    switch (type.kind) {
      case "string": {
        const format = type.format === "email" ? "email" : type.format === "url" ? "uri" : type.format === "uuid" ? "uuid" : undefined;
        return defined({ type: "string", format, minLength: type.minLength, maxLength: type.maxLength, pattern: type.pattern });
      }
      case "text":
        return defined({ type: "string", minLength: type.minLength, maxLength: type.maxLength });
      case "int":
        return defined({ type: "integer", format: type.bits === 64 ? "int64" : "int32", minimum: type.min, maximum: type.max });
      case "decimal":
        return {
          type: "string",
          format: "decimal",
          pattern: type.scale > 0 ? `^-?\\d+(\\.\\d{1,${type.scale}})?$` : "^-?\\d+$",
          "x-precision": type.precision,
          "x-scale": type.scale,
        };
      case "float":
        return defined({ type: "number", minimum: type.min, maximum: type.max });
      case "bool":
        return { type: "boolean" };
      case "date":
        return { type: "string", format: "date" };
      case "datetime":
        return { type: "string", format: "date-time" };
      case "time":
        // The format "time" of JSON Schema has seconds and an offset. A time of day has no offset, and seconds only when they matter.
        return { type: "string", pattern: "^([01]\\d|2[0-3]):[0-5]\\d(:[0-5]\\d)?$" };
      case "duration":
        return defined({ type: "integer", minimum: type.min, maximum: type.max, "x-unit": type.unit });
      case "money":
        return builtin("Money");
      case "enum":
        return ref(enumNames.get(type.enumName) ?? type.enumName);
      case "struct":
        return ref(structNames.get(type.structName) ?? type.structName);
      case "ref":
        return { ...typeSchema(primaryKeyType(resolved.entities[type.entity]) ?? { kind: "string", format: "uuid" }), "x-references": type.entity };
      case "list":
        return defined({ type: "array", items: typeSchema(type.item), minItems: type.minItems, maxItems: type.maxItems, uniqueItems: type.uniqueItems });
      case "map":
        return defined({ type: "object", additionalProperties: typeSchema(type.value), maxProperties: type.maxEntries });
      case "file":
        return builtin("FileRef");
      case "json":
        return {};
      case "bytes":
        return { type: "string", contentEncoding: "base64" };
    }
  };

  /**
   * Limits the server enforces that JSON Schema has no keyword for: it cannot
   * compare numbers and dates written as strings, and money is one shared
   * schema. They stand beside the type, as extensions for tools that know them
   * and in words for everybody else.
   */
  const limitsOf = (type: TypeDescriptor): { readonly extensions: Json; readonly text?: string } => {
    const range = (min: unknown, max: unknown, unit = ""): string[] => [
      ...(min !== undefined ? [`Minimum ${String(min)}${unit}.`] : []),
      ...(max !== undefined ? [`Maximum ${String(max)}${unit}.`] : []),
    ];
    let extensions: Json = {};
    let words: string[] = [];
    if (type.kind === "decimal" || type.kind === "date") {
      extensions = { "x-minimum": type.min, "x-maximum": type.max };
      words = range(type.min, type.max);
    } else if (type.kind === "money") {
      const min = type.minMinor ?? (type.allowNegative === false ? 0 : undefined);
      const currencies = type.allowedCurrencies !== undefined && type.allowedCurrencies.length > 0 ? type.allowedCurrencies : undefined;
      extensions = { "x-minimum": min, "x-maximum": type.maxMinor, "x-currencies": currencies };
      words = [...range(min, type.maxMinor, " in minor units"), ...(currencies !== undefined ? [`Currency: ${currencies.join(", ")}.`] : [])];
    }
    return { extensions: defined(extensions), ...(words.length > 0 ? { text: words.join(" ") } : {}) };
  };

  const nullable = (schema: Json): Json =>
    typeof schema["type"] === "string" ? { ...schema, type: [schema["type"], "null"] } : { anyOf: [schema, { type: "null" }] };

  const fieldSchema = (def: FieldDef, isNullable: boolean): Json => {
    const base = typeSchema(def.type);
    const limits = limitsOf(def.type);
    const description = [text(def.description), limits.text].filter((part) => part !== undefined && part !== "").join("\n\n");
    return {
      ...(isNullable ? nullable(base) : base),
      ...limits.extensions,
      ...defined({
        title: text(def.label),
        description: description !== "" ? description : undefined,
        default: canonical(typeof def.default !== "string" ? def.default : def.type.kind === "time" ? timeText(def.default) : def.type.kind === "datetime" ? momentText(def.default) : def.default),
        readOnly: def.readOnly === true || def.computed !== undefined ? true : undefined,
        writeOnly: def.writeOnly === true ? true : undefined,
        "x-privacy": def.privacy,
      }),
    };
  };

  const objectSchema = (
    fields: readonly { readonly name: string; readonly schema: Json; readonly required: boolean }[],
    description?: string,
  ): Json => {
    const required = fields.filter((f) => f.required).map((f) => f.name);
    return defined({
      type: "object",
      description,
      properties: Object.fromEntries(fields.map((f) => [f.name, f.schema])),
      required: required.length > 0 ? required : undefined,
    });
  };

  const dtoSchema = (dto: ResolvedDto): Json =>
    objectSchema(
      dto.fields.map((f) => {
        if (f.include) {
          const target = dtoRef(f.include.dto);
          const schema = f.include.many
            ? defined({ type: "array", items: target, maxItems: f.include.maxItems })
            : f.nullable
              ? nullable(target)
              : target;
          return { name: f.name, schema, required: f.required };
        }
        const access = dtoFieldAccess(resolved.security, dto, f);
        const asks = dto.direction === "read" ? { "x-read-permission": access.read } : { "x-read-permission": access.read, "x-write-permission": access.write };
        // Not everyone gets it, or can send it, so nobody can count on it being there.
        const open = Object.values(asks).every((permission) => permission === undefined);
        return { name: f.name, schema: { ...(f.def ? fieldSchema(f.def, f.nullable) : {}), ...defined(asks) }, required: f.required && open };
      }),
      text(spec.dtos[dto.name]?.description),
    );

  const schemas: Record<string, Json> = {};
  for (const dto of Object.values(resolved.dtos)) {
    schemas[dto.name] = dtoSchema(dto);
  }
  for (const struct of Object.values(resolved.structs)) {
    schemas[structNames.get(struct.name) ?? struct.name] = objectSchema(
      struct.fields.map((f) => ({ name: f.name, schema: fieldSchema(f.def, f.nullable), required: f.required })),
      text(spec.structs[struct.name]?.description),
    );
  }
  for (const [name, enumDef] of Object.entries(spec.enums)) {
    schemas[enumNames.get(name) ?? name] = defined({
      type: "string",
      description: text(enumDef.description),
      enum: enumDef.values.map((o) => o.value),
      "x-enum-labels": Object.fromEntries(enumDef.values.map((o) => [o.value, text(o.label)])),
    });
  }

  const builtinSchemas: Readonly<Record<keyof typeof builtinNames, () => Json>> = {
    Money: () => ({
      type: "object",
      description: "Monetary amount in minor units (for example øre or cents) with its ISO 4217 currency.",
      properties: {
        amountMinor: { type: "integer", format: "int64" },
        currency: { type: "string", minLength: 3, maxLength: 3 },
      },
      required: ["amountMinor", "currency"],
    }),
    FileRef: () => ({
      type: "object",
      description: "Reference to a stored file.",
      properties: {
        id: { type: "string" },
        filename: { type: "string" },
        mimeType: { type: "string" },
        sizeBytes: { type: "integer", format: "int64", minimum: 0 },
        sha256: { type: "string" },
      },
      required: ["id", "filename", "mimeType", "sizeBytes"],
    }),
    Problem: () => ({
      type: "object",
      description: "RFC 9457 problem document. `code` is stable and safe to branch on; `detail` is for humans.",
      properties: {
        type: { type: "string", format: "uri-reference" },
        title: { type: "string" },
        status: { type: "integer" },
        code: { type: "string" },
        detail: { type: "string" },
        instance: { type: "string", format: "uri-reference" },
        requestId: { type: "string", description: "What the server's log knows this request by; quote it when asking for help." },
        errors: {
          type: "array",
          description: "Field-level failures, when the problem is a validation error.",
          items: {
            type: "object",
            properties: { field: { type: "string" }, code: { type: "string" }, message: { type: "string" } },
            required: ["field", "code", "message"],
          },
        },
        current: { description: "On a version conflict: the record as it is now, for three-way resolution." },
      },
      required: ["type", "title", "status", "code"],
    }),
    AuditEntry: () => ({
      type: "object",
      description: "One recorded change to an auditable record.",
      properties: {
        id: { type: "string" },
        action: { type: "string" },
        actorId: { type: ["string", "null"], format: "uuid" },
        reason: { type: ["string", "null"] },
        summary: { type: ["string", "null"] },
        changes: {
          type: "array",
          items: {
            type: "object",
            properties: { field: { type: "string" }, old: {}, new: {} },
            required: ["field"],
          },
        },
        occurredAt: { type: "string", format: "date-time" },
      },
      required: ["id", "action", "actorId", "changes", "occurredAt"],
    }),
    ImportReport: () => ({
      type: "object",
      description: "Outcome of a bulk import.",
      properties: {
        created: { type: "integer", minimum: 0 },
        updated: { type: "integer", minimum: 0 },
        failed: {
          type: "array",
          items: {
            type: "object",
            properties: { row: { type: "integer", minimum: 1 }, code: { type: "string" }, message: { type: "string" } },
            required: ["row", "code", "message"],
          },
        },
      },
      required: ["created", "updated", "failed"],
    }),
  };

  // -- Operations -----------------------------------------------------------

  const paged = (items: Json, style: "cursor" | "offset"): Json =>
    style === "cursor"
      ? {
          type: "object",
          properties: { items: { type: "array", items }, nextCursor: { type: ["string", "null"] } },
          required: ["items", "nextCursor"],
        }
      : {
          type: "object",
          properties: {
            items: { type: "array", items },
            page: { type: "integer", minimum: 1 },
            pageSize: { type: "integer", minimum: 1 },
            total: { type: "integer", minimum: 0 },
          },
          required: ["items", "page", "pageSize", "total"],
        };

  const json = (schema: Json): Json => ({ "application/json": { schema } });

  const outputContent = (output: PayloadShape, action: ResolvedAction): Json | undefined => {
    const style = action.listing?.pagination?.style ?? "cursor";
    switch (output.kind) {
      case "none":
        return undefined;
      case "dto":
        return json(
          output.cardinality === "one"
            ? dtoRef(output.dto)
            : output.cardinality === "list"
              ? { type: "array", items: dtoRef(output.dto) }
              : paged(dtoRef(output.dto), style),
        );
      case "eventStream":
        return { "text/event-stream": { schema: { type: "string", description: "Each event's data is a JSON document.", "x-event-schema": dtoRef(output.dto) } } };
      case "auditTrail":
        return json(paged(builtin("AuditEntry"), "cursor"));
      case "csv":
        return { "text/csv": { schema: { type: "string" } } };
      case "importReport":
        return json(builtin("ImportReport"));
      case "file":
        return { "application/octet-stream": { schema: { type: "string", format: "binary" } } };
    }
  };

  const versionInBody = (action: ResolvedAction): boolean =>
    action.requireVersion && action.input.kind === "dto" && findDtoField(resolved.dtos[action.input.dto], "version") !== undefined;

  const requestBody = (action: ResolvedAction): Json | undefined => {
    const input = action.input;
    const reason: Json = {
      type: "object",
      properties: { reason: { type: "string", minLength: 1, description: "Why the action is taken; recorded in the audit trail." } },
      required: ["reason"],
    };
    switch (input.kind) {
      case "none":
        return action.requireReason ? { required: true, content: json(reason) } : undefined;
      case "dto": {
        const parts: Json[] = [dtoRef(input.dto)];
        if (versionInBody(action)) parts.push({ type: "object", required: ["version"] });
        if (action.requireReason) parts.push(reason);
        return { required: true, content: json(parts.length === 1 ? (parts[0] ?? {}) : { allOf: parts }) };
      }
      case "file":
        return {
          required: true,
          content: {
            "multipart/form-data": {
              schema: {
                type: "object",
                properties: { file: { type: "string", format: "binary" } },
                required: ["file"],
                "x-max-size-bytes": input.maxSizeBytes,
              },
              encoding: { file: { contentType: input.acceptMimeTypes.join(", ") } },
            },
          },
        };
      case "csv":
        return { required: true, content: { "text/csv": { schema: { type: "string" } } } };
      default:
        return undefined;
    }
  };

  const parameters = (action: ResolvedAction): Json[] => {
    const out: Json[] = [];
    const names = new Set<string>();
    const add = (param: Json): void => {
      names.add(String(param["name"]));
      out.push(param);
    };
    const describe = (def: FieldDef): string | undefined => text(def.description) ?? text(def.label);

    for (const name of action.http.pathParams) {
      const def = action.params[name];
      add(defined({ name, in: "path", required: true, description: def ? describe(def) : undefined, schema: def ? typeSchema(def.type) : { type: "string" } }));
    }
    for (const name of action.http.queryParams) {
      const def = action.params[name];
      if (!def) continue;
      add(defined({ name, in: "query", required: def.required === true ? true : undefined, description: describe(def), schema: fieldSchema(def, false) }));
    }

    const listing = action.listing;
    if (listing) {
      const page = listing.pagination;
      if (page?.style === "cursor") {
        add({ name: "cursor", in: "query", description: "Opaque position returned as `nextCursor` by the previous page.", schema: { type: "string" } });
        add({ name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: page.maxPageSize, default: page.defaultPageSize } });
      } else if (page) {
        add({ name: "page", in: "query", schema: { type: "integer", minimum: 1, default: 1 } });
        add({ name: "pageSize", in: "query", schema: { type: "integer", minimum: 1, maximum: page.maxPageSize, default: page.defaultPageSize } });
      }
      if (listing.sortable.length > 0) {
        const fallback = listing.defaultSort;
        add(
          defined({
            name: "sort",
            in: "query",
            description: "Field to sort by; prefix with `-` for descending order.",
            schema: defined({
              type: "string",
              enum: listing.sortable.flatMap((f) => [f, `-${f}`]),
              default: fallback ? `${fallback.direction === "desc" ? "-" : ""}${fallback.field}` : undefined,
            }),
          }),
        );
      }
      if (listing.searchable) {
        add({ name: "q", in: "query", description: "Free-text search.", schema: { type: "string" } });
      }
      const entity = action.entity !== undefined ? resolved.entities[action.entity] : undefined;
      for (const fieldName of listing.filterable) {
        const def = findField(entity, fieldName)?.def;
        if (!def) continue;
        if (names.has(fieldName) || RESERVED_QUERY_PARAMS.has(fieldName)) {
          diagnostics.push(
            warning(
              "OPENAPI_FILTER_NAME_CLASH",
              `operations.${action.operation}`,
              `Filter "${fieldName}" of "${action.id}" is omitted from the contract: the query parameter name is already in use.`,
            ),
          );
          continue;
        }
        add(defined({ name: fieldName, in: "query", description: `Only return records whose ${text(def.label) ?? fieldName} equals this value.`, schema: typeSchema(def.type) }));
      }
    }

    if (action.kind === "command" && action.idempotent) {
      add({
        name: "Idempotency-Key",
        in: "header",
        required: true,
        description: "Unique key per logical request. A retry with the same key returns the original outcome instead of repeating the action.",
        schema: { type: "string", minLength: 1, maxLength: 255 },
      });
    }
    if (action.output.kind === "auditTrail") {
      add({ name: "cursor", in: "query", description: "Opaque position returned as `nextCursor` by the previous page.", schema: { type: "string" } });
      add({ name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 200, default: 50 } });
    }
    if (action.requireVersion && !versionInBody(action)) {
      add({
        name: "If-Match",
        in: "header",
        required: true,
        description: "Version of the record the caller last read. A stale version yields 409.",
        schema: { type: "string" },
      });
    }
    const source = spec.operations[action.operation];
    if (source?.kind === "webhook" && source.verification.kind === "hmacSha256") {
      add({
        name: source.verification.header,
        in: "header",
        required: true,
        description: "HMAC-SHA256 signature of the raw request body.",
        schema: { type: "string" },
      });
    }
    return out;
  };

  const problem = (description: string): Json => ({
    description,
    content: { "application/problem+json": { schema: builtin("Problem") } },
  });

  const responses = (action: ResolvedAction): Json => {
    const codesByStatus = new Map<number, string[]>();
    const expect = (status: number, code?: string): void => {
      const codes = codesByStatus.get(status) ?? [];
      if (code !== undefined) codes.push(code);
      codesByStatus.set(status, codes);
    };

    // A webhook has no actor, but an invalid signature is still an authentication failure.
    if (action.auth.kind !== "public" || action.kind === "webhook") expect(401);
    if (action.auth.kind === "permission" || action.auth.kind === "expression") expect(403);
    if (action.http.pathParams.length > 0) expect(404);
    // A record others refer to stays, and one in a read-only state is not edited.
    const machine = spec.stateMachines?.[action.entity !== undefined ? (spec.entities[action.entity]?.stateMachine ?? "") : ""];
    const guarded = action.kind === "update" && machine?.states.some((state) => state.readOnlyRecord === true || (state.lockFields?.length ?? 0) > 0) === true;
    if (action.requireVersion || guarded || action.kind === "transition" || action.kind === "delete") expect(409);
    if (action.input.kind !== "none" || action.requireReason || action.listing || action.output.kind === "auditTrail" || action.http.queryParams.length > 0) expect(422);
    if (action.rateLimit || spec.security.defaultRateLimit) expect(429);
    const asserted = (machine?.transitions.find((t) => t.action === action.transition?.action)?.effects ?? []).flatMap((step) => (step.kind === "assert" ? [step.errorCode] : []));
    for (const code of [...action.errors, ...asserted]) {
      const declared = spec.errors[code];
      if (declared) expect(STATUS_BY_CATEGORY[declared.category], code);
    }

    const content = outputContent(action.output, action);
    const success: Json = defined({
      description: action.http.successStatus === 204 ? "Done; there is nothing to return." : action.http.successStatus === 202 ? "Accepted for processing." : "Success.",
      content,
    });
    const out: Json = { [String(action.http.successStatus)]: success };
    for (const status of [...codesByStatus.keys()].sort((a, b) => a - b)) {
      const codes = codesByStatus.get(status) ?? [];
      const base = STATUS_TEXT[status] ?? "Error.";
      out[String(status)] = problem(codes.length > 0 ? `${base} Possible codes: ${codes.map((c) => `\`${c}\``).join(", ")}.` : base);
    }
    out["default"] = problem("Any other failure: a malformed request, or a fault in the server.");
    return out;
  };

  const schemeNames: string[] = [];
  for (const scheme of spec.security.authSchemes) {
    const base = scheme.kind === "oidc" ? `oidc${pascalCase(scheme.providerName)}` : scheme.kind;
    let name = base;
    for (let n = 2; schemeNames.includes(name); n++) name = `${base}${n}`;
    schemeNames.push(name);
  }

  const sentence = (name: string): string => {
    const joined = splitWords(name).join(" ");
    return joined.charAt(0).toUpperCase() + joined.slice(1);
  };

  const summary = (action: ResolvedAction): string => {
    const described = text(action.description);
    if (described !== undefined && action.kind !== "list") return described;
    const entity = action.entity !== undefined ? spec.entities[action.entity] : undefined;
    const one = text(entity?.label) ?? action.entity ?? sentence(action.operation);
    const many = text(entity?.pluralLabel) ?? sentence(action.operation);
    switch (action.kind) {
      case "list":
        return `List ${many.toLowerCase()}`;
      case "get":
        return `Get ${one.toLowerCase()}`;
      case "create":
        return `Create ${one.toLowerCase()}`;
      case "update":
        return `Update ${one.toLowerCase()}`;
      case "archive":
        return `Archive ${one.toLowerCase()}`;
      case "restore":
        return `Restore ${one.toLowerCase()}`;
      case "delete":
        return `Delete ${one.toLowerCase()}`;
      case "history":
        return `Change history of ${one.toLowerCase()}`;
      case "exportCsv":
        return `Export ${many.toLowerCase()} as CSV`;
      case "importCsv":
        return `Import ${many.toLowerCase()} from CSV`;
      default:
        return sentence(action.id);
    }
  };

  const paths: Record<string, Json> = {};
  const tags = new Map<string, string | undefined>();

  for (const action of resolved.actions) {
    const source = spec.operations[action.operation];
    if (!tags.has(action.operation)) tags.set(action.operation, text(source?.description));

    const body = requestBody(action);
    const operation: Json = defined({
      operationId: camelCase(action.id),
      summary: summary(action),
      tags: [action.operation],
      parameters: parameters(action),
      requestBody: body,
      responses: responses(action),
      security: action.auth.kind === "public" ? [] : schemeNames.map((name) => ({ [name]: [] })),
      "x-action": action.id,
      "x-action-kind": action.kind,
      "x-entity": action.entity,
      "x-permission": action.auth.kind === "permission" ? action.auth.permission : undefined,
      "x-auth-rule": action.auth.kind === "expression" ? canonical(action.auth.rule) : undefined,
      "x-transition": canonical(action.transition),
      "x-rate-limit": canonical(action.rateLimit),
    });
    if ((operation["parameters"] as Json[]).length === 0) delete operation["parameters"];

    const item = (paths[action.http.path] ??= {});
    item[action.http.method.toLowerCase()] = operation;
  }

  for (const name of Object.keys(builtinNames) as (keyof typeof builtinNames)[]) {
    if (usedBuiltins.has(name)) schemas[builtinNames[name]] = builtinSchemas[name]();
  }

  const securitySchemes: Record<string, Json> = {};
  spec.security.authSchemes.forEach((scheme, i) => {
    const name = schemeNames[i] ?? scheme.kind;
    switch (scheme.kind) {
      case "sessionCookie":
        securitySchemes[name] = { type: "apiKey", in: "cookie", name: scheme.cookieName ?? "session" };
        break;
      case "bearerJwt":
        securitySchemes[name] = { type: "http", scheme: "bearer", bearerFormat: "JWT" };
        break;
      case "apiKey":
        securitySchemes[name] = defined({
          type: "apiKey",
          in: "header",
          name: scheme.headerName ?? "X-Api-Key",
          description: scheme.prefix !== undefined ? `Keys start with \`${scheme.prefix}\`.` : undefined,
        });
        break;
      case "oidc":
        securitySchemes[name] = {
          type: "openIdConnect",
          // The issuer is deployment configuration, not part of the specification.
          openIdConnectUrl: "https://issuer.invalid/.well-known/openid-configuration",
          description: `OpenID Connect via "${scheme.providerName}". Replace the discovery URL with the deployment's issuer.`,
        };
        break;
    }
  });

  const sortedSchemas = Object.fromEntries(Object.entries(schemas).sort(([a], [b]) => a.localeCompare(b, "en")));
  const document: Json = defined({
    openapi: "3.1.0",
    info: defined({
      title: text(spec.app.name) ?? spec.app.id,
      version: spec.app.version,
      description: text(spec.app.description),
    }),
    servers: options.servers,
    tags: [...tags].map(([name, description]) => defined({ name, description })),
    paths,
    components: { schemas: sortedSchemas, securitySchemes },
  });

  return { document, diagnostics };
}

export const openApiGenerator: TargetGenerator<OpenApiGeneratorOptions> = {
  id: "openapi",
  layer: "contract",
  system: "server",
  description: "OpenAPI 3.1 contract for every resolved action, with JSON Schemas for all DTOs.",
  generate(ir, options = {}) {
    const built = buildOpenApiDocument(ir, options);
    return {
      files: [
        { path: options.outFile ?? "contract/openapi.json", content: `${JSON.stringify(built.document, null, 2)}\n`, mode: "overwrite" },
      ],
      diagnostics: built.diagnostics,
    };
  },
};
