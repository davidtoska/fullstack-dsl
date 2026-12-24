import type { AppIR } from "../../toolkit/compiler/ir.ts";
import { findDtoField, type ResolvedAction, type ResolvedDto, type ResolvedDtoField } from "../../toolkit/compiler/resolve.ts";
import { buildOpenApiDocument, RESERVED_QUERY_PARAMS } from "../openapi/index.ts";

/**
 * The JSON API of the generated application: which of the resolved actions
 * the runtime can perform, and the contract that remains.
 *
 * The contract itself is the OpenAPI generator's. What is decided here is only
 * what this target leaves out of it, and the application's own `openapi.json`
 * is the contract without that, so a client can rely on every line.
 */

type Json = Record<string, unknown>;

interface ApiOutput {
  readonly name: string;
  /** The stored field; empty for a nested record. */
  readonly field: string;
  readonly include?: ApiInclude;
}

/** Records nested in another: those whose `match` equals the outer record's `from`. */
interface ApiInclude {
  readonly entity: string;
  readonly match: string;
  readonly from: string;
  readonly many: boolean;
  /** Most records to nest; 0 is all of them. */
  readonly max: number;
  /** Which of them the caller may see. */
  readonly lookup: unknown;
  readonly output: readonly ApiOutput[];
}

interface ApiInput {
  readonly name: string;
  readonly field: string;
  readonly required: boolean;
  /** Where the record a reference points at must be found. */
  readonly lookup?: unknown;
}

interface ApiListing {
  /** Empty for an export, which is not paged. */
  readonly style: "cursor" | "offset" | "";
  readonly size: number;
  readonly max: number;
  readonly sort?: { readonly field: string; readonly desc: boolean };
  readonly sortable: readonly string[];
  readonly filters: readonly string[];
  readonly search: boolean;
}

export interface ApiOperation {
  readonly id: string;
  readonly kind: string;
  readonly method: string;
  readonly path: string;
  readonly status: number;
  /** The path is taken, but the target cannot do what it stands for. */
  readonly unserved?: true;
  /** The action that decides what the caller may read of the record. */
  readonly reads?: string;
  readonly output?: readonly ApiOutput[];
  readonly input?: readonly ApiInput[];
  /** How the caller says which version of the record they saw. */
  readonly version?: "body" | "header";
  readonly list?: ApiListing;
  /** The state machine's name for the transition. */
  readonly transition?: string;
}

export interface ApiBuild {
  readonly operations: readonly ApiOperation[];
  /** DTO -> nested records that are null for a caller who may not read them. */
  readonly withheld: ReadonlyMap<string, ReadonlySet<string>>;
  /** DTO -> properties the contract has and the runtime does not. */
  readonly omitted: ReadonlyMap<string, ReadonlySet<string>>;
}

export interface ApiContext {
  readonly ir: AppIR;
  /** Addresses of pages, as templates with `{id}`. */
  readonly pages: readonly string[];
  /** Fields the entity is searched in; undefined when the target does not serve the entity. */
  readonly searchOf: (entity: string) => readonly string[] | undefined;
  /** Kind of a stored field, or undefined when it has no column of its own. */
  readonly kindOf: (entity: string, field: string) => string | undefined;
  readonly lookup: (target: string) => unknown;
  readonly keyOf: (entity: string) => string | undefined;
  readonly report: (code: string, path: string, message: string) => void;
}

export const SESSION_PATH = "/api/session";
const PASSWORD_PATH = `${SESSION_PATH}/password`;
const MEMBERS_PATH = "/api/workspace/members";
const RESET_PATH = `${MEMBERS_PATH}/{id}/password`;

const SERVED = new Set(["list", "get", "create", "update", "archive", "restore", "delete", "transition", "history", "exportCsv"]);

/** Whether some address fits both templates. */
function overlap(a: string, b: string): boolean {
  const [left, right] = [a.split("/"), b.split("/")];
  const open = (segment: string | undefined): boolean => segment?.startsWith("{") === true;
  return left.length === right.length && left.every((segment, i) => segment === right[i] || open(segment) || open(right[i]));
}

export function buildApi(context: ApiContext): ApiBuild {
  const { ir, kindOf, report } = context;
  const { resolved } = ir;
  const omitted = new Map<string, Set<string>>();
  const withheld = new Map<string, Set<string>>();
  const operations: ApiOperation[] = [];

  const omit = (dto: ResolvedDto, f: ResolvedDtoField, why: string): void => {
    const names = omitted.get(dto.name) ?? new Set<string>();
    omitted.set(dto.name, names);
    if (names.has(f.name)) return;
    names.add(f.name);
    report("GO_API_FIELD_NOT_SERVED", `dtos.${dto.name}.${f.name}`, `"${f.name}" of "${dto.name}" is ${why}, which the JSON API of the Go target does not carry; it is left out.`);
  };

  /** Properties of a DTO that are a column of the entity's own. */
  const stored = (name: string, entity: string, direction: "in" | "out"): (ResolvedDtoField & { readonly source: string })[] => {
    const dto = resolved.dtos[name];
    const out: (ResolvedDtoField & { readonly source: string })[] = [];
    for (const f of dto?.fields ?? []) {
      if (dto === undefined) break;
      const { source } = f;
      const kind = source !== undefined && (f.origin === "field" || f.origin === "meta") ? kindOf(entity, source) : undefined;
      if (f.origin === "include") {
        if (direction === "in") omit(dto, f, "a nested record");
      } else if (f.origin === "computed" || f.def?.computed !== undefined) omit(dto, f, "computed");
      else if (source === undefined || kind === undefined) omit(dto, f, "not a stored field");
      else if (kind === "other") omit(dto, f, `of type ${f.def?.type.kind ?? "unknown"}`);
      else if (direction === "out" && f.def?.writeOnly === true) omit(dto, f, "write-only");
      // Whose a record is, and when it was changed, is never taken from the request.
      else if (direction === "in" && f.origin === "meta" && source !== "version") omit(dto, f, "set by the server");
      else out.push({ ...f, source });
    }
    return out;
  };

  /** What a record looks like in an answer, nested records and all. */
  const shape = (name: string, entity: string, within: readonly string[] = []): ApiOutput[] => {
    const out: ApiOutput[] = stored(name, entity, "out").map((f) => ({ name: f.name, field: f.source }));
    const dto = resolved.dtos[name];
    for (const f of dto?.fields ?? []) {
      if (dto === undefined || f.include === undefined) continue;
      const relation = ir.spec.entities[entity]?.relations?.[f.source ?? f.name];
      const key = context.keyOf(entity);
      const targetKey = relation !== undefined ? context.keyOf(relation.target) : undefined;
      if (relation === undefined || relation.kind === "manyToMany" || key === undefined || targetKey === undefined) {
        omit(dto, f, "a nested record over a relation without a foreign key");
        continue;
      }
      if (f.include.dto === name || within.includes(f.include.dto)) {
        omit(dto, f, "a nested record that contains itself");
        continue;
      }
      if (!f.include.many) withheld.set(name, (withheld.get(name) ?? new Set()).add(f.name));
      const [match, from] = relation.kind === "belongsTo" ? [targetKey, relation.foreignKey] : [relation.foreignKey, key];
      out.push({
        name: f.name,
        field: "",
        include: { entity: relation.target, match, from, many: f.include.many, max: f.include.maxItems ?? 0, lookup: context.lookup(relation.target), output: shape(f.include.dto, relation.target, [...within, name]) },
      });
    }
    return out;
  };

  const listingOf = (action: ResolvedAction, entity: string, searched: readonly string[]): ApiListing | undefined => {
    const { listing } = action;
    if (listing === undefined) return undefined;
    const usable = (name: string): boolean => ![undefined, "other"].includes(kindOf(entity, name));
    const { defaultSort: sort, pagination } = listing;
    return {
      style: pagination?.style ?? "",
      size: pagination?.defaultPageSize ?? 0,
      max: pagination?.maxPageSize ?? 0,
      ...(sort !== undefined && usable(sort.field) ? { sort: { field: sort.field, desc: sort.direction === "desc" } } : {}),
      sortable: listing.sortable.filter(usable),
      filters: listing.filterable.filter((name) => usable(name) && !RESERVED_QUERY_PARAMS.has(name)),
      search: listing.searchable && searched.length > 0,
    };
  };

  for (const action of resolved.actions) {
    const base = { id: action.id, kind: action.kind, method: action.http.method, path: action.http.path, status: action.http.successStatus };
    const path = `operations.${action.operation}`;
    const clash = [...context.pages, SESSION_PATH, PASSWORD_PATH, MEMBERS_PATH, RESET_PATH].find((page) => overlap(page, action.http.path));
    if (clash !== undefined) {
      report("GO_API_PATH_TAKEN", path, `"${action.id}" would answer at "${action.http.path}", where the application already has "${clash}"; the JSON API leaves it out.`);
      continue;
    }
    const entity = action.entity ?? "";
    const searched = context.searchOf(entity);
    if (!SERVED.has(action.kind) || searched === undefined || action.http.pathParams.length > 1) {
      const why = !SERVED.has(action.kind) ? `is a ${action.kind}` : searched === undefined ? `is about "${entity}", which the target does not serve` : "has more than one path parameter";
      report("GO_API_NOT_SERVED", path, `"${action.id}" ${why}; the JSON API of the Go target answers 501 at ${action.http.method} ${action.http.path}.`);
      operations.push({ ...base, unserved: true });
      continue;
    }

    // An export has the columns of the list it exports; it names no DTO of its own.
    const shown =
      action.output.kind === "dto" ? action.output.dto : resolved.actions.map((a) => (a.id === `${action.operation}.${action.kind === "history" ? "get" : "list"}` && a.output.kind === "dto" ? a.output.dto : "")).find((name) => name !== "");
    const list = listingOf(action, entity, searched);
    const input: ApiInput[] = [];
    if (action.input.kind === "dto" && action.kind !== "transition") {
      for (const f of stored(action.input.dto, entity, "in")) {
        if (f.source === "version") continue;
        input.push({ name: f.name, field: f.source, required: f.required, ...(f.def?.type.kind === "ref" ? { lookup: context.lookup(f.def.type.entity) } : {}) });
      }
    }
    const unmet = action.kind === "create" && action.input.kind === "dto" ? resolved.dtos[action.input.dto]?.fields.find((f) => f.required && !input.some((i) => i.name === f.name)) : undefined;
    if (unmet !== undefined) {
      report("GO_API_NOT_SERVED", path, `"${action.id}" needs "${unmet.name}", which the JSON API of the Go target does not carry, so no record could be created; it answers 501 at ${action.http.method} ${action.http.path}.`);
      operations.push({ ...base, unserved: true });
      continue;
    }
    operations.push({
      ...base,
      reads: `${action.operation}.get`,
      ...(action.kind !== "delete" && shown !== undefined ? { output: shape(shown, entity) } : {}),
      ...(input.length > 0 ? { input } : {}),
      ...(action.requireVersion
        ? { version: action.input.kind === "dto" && findDtoField(resolved.dtos[action.input.dto], "version") !== undefined ? ("body" as const) : ("header" as const) }
        : {}),
      ...(list !== undefined ? { list } : {}),
      ...(action.transition !== undefined ? { transition: action.transition.action } : {}),
    });
  }
  return { operations, omitted, withheld };
}

// ---------------------------------------------------------------------------
// The contract the application keeps
// ---------------------------------------------------------------------------

const object = (value: unknown): Json => (typeof value === "object" && value !== null ? (value as Json) : {});

/** The OpenAPI document of what the generated application answers. */
export function appContract(ir: AppIR, api: ApiBuild, cookieName: string): Json {
  const document = structuredClone(buildOpenApiDocument(ir).document);
  const served = new Map(api.operations.filter((o) => o.unserved !== true).map((o) => [o.id, o]));
  const components = object(document["components"]);
  const schemas = object(components["schemas"]);

  for (const [dto, names] of api.omitted) {
    const schema = object(schemas[dto]);
    const properties = object(schema["properties"]);
    for (const name of names) delete properties[name];
    if (Array.isArray(schema["required"])) schema["required"] = schema["required"].filter((name) => !names.has(String(name)));
  }

  for (const [dto, names] of api.withheld) {
    const properties = object(object(schemas[dto])["properties"]);
    for (const name of names) {
      const schema = object(properties[name]);
      if (schema["anyOf"] === undefined) properties[name] = { anyOf: [schema, { type: "null" }] };
    }
  }

  const security = [{ sessionCookie: [] }];
  const paths = object(document["paths"]);
  for (const [path, item] of Object.entries(paths)) {
    for (const [method, value] of Object.entries(object(item))) {
      const operation = object(value);
      const own = served.get(String(operation["x-action"]));
      if (own === undefined) {
        delete object(item)[method];
        continue;
      }
      operation["security"] = security;
      const { list } = own;
      if (list !== undefined && Array.isArray(operation["parameters"])) {
        const known = new Set(["cursor", "limit", "page", "pageSize", ...list.filters, ...(list.search ? ["q"] : []), ...(list.sortable.length > 0 ? ["sort"] : [])]);
        const parameters = operation["parameters"].filter((p) => known.has(String(object(p)["name"])));
        // maxSearch in runtime/pages.go.
        for (const p of parameters) if (object(p)["name"] === "q") object(p)["schema"] = { type: "string", maxLength: 200 };
        operation["parameters"] = parameters;
      }
      if (["create", "update", "archive", "restore", "transition"].includes(own.kind)) {
        object(operation["responses"])["204"] = { description: "Done, and the record is now one the caller may not read." };
      }
    }
    if (Object.keys(object(item)).length === 0) delete paths[path];
  }

  // Users are the application's own, and so is signing them in.
  let sessionName = "Session";
  while (schemas[sessionName] !== undefined) sessionName += "Info";
  const text = { type: "string" };
  const problemRef = Object.keys(schemas).find((name) => name.startsWith("Problem") && object(object(schemas[name])["properties"])["instance"] !== undefined) ?? "Problem";
  const problem = (description: string): Json => ({ description, content: { "application/problem+json": { schema: { $ref: `#/components/schemas/${problemRef}` } } } });
  const session = { description: "Who is signed in.", content: { "application/json": { schema: { $ref: `#/components/schemas/${sessionName}` } } } };
  const failure = problem("Any other failure.");
  if (ir.spec.security.defaultRateLimit !== undefined) {
    for (const item of Object.values(paths)) {
      for (const operation of Object.values(object(item))) object(object(operation)["responses"])["429"] ??= problem("Too many requests; Retry-After says when to come back.");
    }
  }
  schemas[sessionName] = {
    type: "object",
    description: "The signed-in user, and what they may do.",
    properties: {
      user: { type: "object", properties: { id: text, name: text, email: { type: "string", format: "email" } }, required: ["id", "name", "email"] },
      workspace: { type: "object", properties: { id: text, name: text, plan: { type: ["string", "null"] } }, required: ["id", "name", "plan"] },
      roles: { type: "array", items: text },
      permissions: {
        type: "object",
        description: "Permission -> the scopes it is held with. For deciding what to offer; the server decides what is allowed.",
        additionalProperties: { type: "array", items: { type: "string", enum: ["all", "department", "own", "team", "tenant"] } },
      },
      mustChangePassword: { type: "boolean", description: `Someone else chose the password. Until it is replaced with PUT ${PASSWORD_PATH}, everything else answers 403 with the code password_change_required.` },
    },
    required: ["user", "workspace", "roles", "permissions", "mustChangePassword"],
  };
  paths[SESSION_PATH] = {
    get: { operationId: "getSession", summary: "Who is signed in", tags: ["session"], responses: { "200": session, "401": problem("Nobody is signed in."), default: failure }, security },
    post: {
      operationId: "signIn",
      summary: "Sign in",
      tags: ["session"],
      requestBody: {
        required: true,
        content: { "application/json": { schema: { type: "object", properties: { email: text, password: { type: "string", writeOnly: true } }, required: ["email", "password"] } } },
      },
      responses: {
        "200": { ...session, headers: { "Set-Cookie": { description: "The session, sent back with every later request.", schema: text } } },
        "401": problem("The email address or the password is wrong."),
        "422": problem("The email address or the password is missing."),
        "429": problem("Too many failed attempts."),
        default: failure,
      },
      security: [],
    },
    delete: { operationId: "signOut", summary: "Sign out", tags: ["session"], responses: { "204": { description: "Signed out." }, default: failure }, security: [] },
  };
  const signedOut = problem("Nobody is signed in.");
  const forbidden = problem("Not an administrator, or their own account.");
  paths[PASSWORD_PATH] = {
    put: {
      operationId: "changePassword",
      summary: "Change one's own password",
      description: "Ends every other session of the user.",
      tags: ["session"],
      requestBody: {
        required: true,
        content: { "application/json": { schema: { type: "object", properties: { currentPassword: { type: "string", writeOnly: true }, newPassword: { type: "string", writeOnly: true } }, required: ["currentPassword", "newPassword"] } } },
      },
      responses: { "204": { description: "The password was changed." }, "401": signedOut, "422": problem("The current password is wrong, or the new one is not accepted."), "429": problem("Too many wrong attempts."), default: failure },
      security,
    },
  };
  let memberName = "WorkspaceMember";
  while (schemas[memberName] !== undefined) memberName += "Info";
  schemas[memberName] = {
    type: "object",
    description: "Someone with an account in the workspace, as its administrator sees them.",
    properties: { id: text, name: text, email: { type: "string", format: "email" }, role: text, teamId: { type: ["string", "null"] }, blocked: { type: "boolean" }, mustChangePassword: { type: "boolean" } },
    required: ["id", "name", "email", "role", "teamId", "blocked", "mustChangePassword"],
  };
  const list = { type: "object", properties: { items: { type: "array", items: { $ref: `#/components/schemas/${memberName}` } } }, required: ["items"] };
  paths[MEMBERS_PATH] = {
    get: { operationId: "listMembers", summary: "Members of the workspace", tags: ["session"], responses: { "200": { description: "Every member.", content: { "application/json": { schema: list } } }, "401": signedOut, "403": forbidden, default: failure }, security },
  };
  const temporary = { type: "object", properties: { temporaryPassword: { type: "string", readOnly: true } }, required: ["temporaryPassword"] };
  paths[RESET_PATH] = {
    post: {
      operationId: "resetMemberPassword",
      summary: "Give a member a temporary password",
      description: "Signs the member out everywhere. The password is answered this once, and must be replaced at the next sign-in.",
      tags: ["session"],
      parameters: [{ name: "id", in: "path", required: true, schema: text }],
      responses: { "200": { description: "The temporary password.", content: { "application/json": { schema: temporary } } }, "401": signedOut, "403": forbidden, "404": problem("There is no such member."), default: failure },
      security,
    },
  };
  const used = new Set(Object.values(paths).flatMap((item) => Object.values(object(item)).flatMap((operation) => object(operation)["tags"] as string[])));
  document["tags"] = [...(document["tags"] as Json[]).filter((tag) => used.has(String(tag["name"]))), { name: "session" }];
  components["schemas"] = Object.fromEntries(Object.entries(schemas).sort(([a], [b]) => a.localeCompare(b, "en")));
  components["securitySchemes"] = { sessionCookie: { type: "apiKey", in: "cookie", name: cookieName } };
  return document;
}
