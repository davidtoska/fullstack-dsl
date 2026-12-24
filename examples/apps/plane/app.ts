import { asyncDsl, defineApp, defineEntity, defineEnum, defineHook, defineStateMachine, dto, e, f, op, t } from "../../toolkit/index.ts";
import { combine, scaffold } from "../scaffold.ts";

/**
 * Plane (github.com/makeplane/plane), the open-source project tracker, written
 * in this format.
 *
 * The model was read from Plane's own source (branch `preview`, the Django
 * models, permissions, serializers and background tasks under
 * `apps/api/plane/`). A workspace is the tenant. Twenty-two of Plane's models
 * are here: the ones that carry its behaviour. Left out as more of the same:
 * per-user view preferences, favorites, reactions, votes, mentions, version
 * snapshots, drafts, issue types, and file assets.
 *
 * Every place where the format could not say what Plane does is marked
 * `GAP`, with what was written instead. The gaps, most important first:
 *
 *  1. Access through membership of a parent. Who may see an issue depends on
 *     the caller's row in ProjectMember for the issue's project, and their
 *     role there. Roles in this format belong to the whole tenant, and a row
 *     rule can only count over the record's own one-to-many relations, so
 *     "a member of this issue's project" cannot be written for anything but
 *     the project itself.
 *  2. Users are not something a field can point at. Assignee, lead, member,
 *     owner are bare ids without a foreign key, a picker, or a name to show.
 *  3. Many-to-many relations can be named but not used: labels, assignees,
 *     cycle and module membership cannot be put in a form or a list.
 *  4. Workflow states that are rows. A board, a "completed" rule, and an
 *     archive guard all hang on State.group, which the format only reaches
 *     through an effect step or a relation path.
 *  5. A number sequence per parent (PROJ-1, PROJ-2 per project); sequences
 *     here run per entity.
 *  6. Guards on archive and delete, which exist only as switches.
 *  7. Set-based work in jobs ("every completed issue untouched for N months").
 *  8. Polymorphic references (a published board pointing at a project, a
 *     cycle or a page by name and id) and, with them, anonymous access that
 *     finds its tenant through such a record.
 *  9. Rich text kept four ways (JSON, HTML, stripped, collaborative binary).
 * 10. Soft delete with uniqueness among the rows that are left.
 */

/** A user of the workspace. GAP 2: the format has no user to refer to, so this is an id and nothing more. */
const user = <const N extends boolean = false, const R extends boolean = false>(opts: { nullable?: N; required?: R; immutable?: boolean; filterable?: boolean; label?: string } = {}) =>
  f.field(t.uuid(), opts);
/** Plane orders by hand with floats: new rows take the highest value plus 10000. */
const sortOrder = (label = "Sort order") => f.field(t.float(), { label, required: true, default: 65535, sortable: true });

// ---------------------------------------------------------------------------
// Enums
// ---------------------------------------------------------------------------

const ProjectNetwork = defineEnum([
  { value: "secret", label: "Secret", tone: "warning" },
  { value: "public", label: "Public", tone: "info" },
]);

/** Plane stores 20, 15 and 5, at workspace and at project level alike. */
const MemberRole = defineEnum([
  { value: "admin", label: "Admin", tone: "danger" },
  { value: "member", label: "Member", tone: "info" },
  { value: "guest", label: "Guest", tone: "neutral" },
]);

const StateGroup = defineEnum([
  { value: "backlog", label: "Backlog", tone: "neutral" },
  { value: "unstarted", label: "Unstarted", tone: "neutral" },
  { value: "started", label: "Started", tone: "info" },
  { value: "completed", label: "Completed", tone: "success" },
  { value: "cancelled", label: "Cancelled", tone: "danger" },
  { value: "triage", label: "Triage", tone: "warning" },
]);

const Priority = defineEnum([
  { value: "urgent", label: "Urgent", tone: "danger" },
  { value: "high", label: "High", tone: "warning" },
  { value: "medium", label: "Medium", tone: "info" },
  { value: "low", label: "Low", tone: "neutral" },
  { value: "none", label: "None", tone: "neutral" },
]);

/** The inverse kinds (blocking, start_after, finish_after) are stored as these with the two issues swapped. */
const RelationType = defineEnum([
  { value: "blocked_by", label: "Blocked by" },
  { value: "duplicate", label: "Duplicate of" },
  { value: "relates_to", label: "Relates to" },
  { value: "start_before", label: "Starts before" },
  { value: "finish_before", label: "Finishes before" },
]);

const CommentAccess = defineEnum([
  { value: "INTERNAL", label: "Internal" },
  { value: "EXTERNAL", label: "External" },
]);

const CycleStatus = defineEnum([
  { value: "draft", label: "Draft", tone: "neutral" },
  { value: "upcoming", label: "Upcoming", tone: "info" },
  { value: "current", label: "Current", tone: "success" },
  { value: "completed", label: "Completed", tone: "neutral" },
]);

const ModuleStatus = defineEnum([
  { value: "backlog", label: "Backlog", tone: "neutral" },
  { value: "planned", label: "Planned", tone: "info" },
  { value: "in-progress", label: "In progress", tone: "info" },
  { value: "paused", label: "Paused", tone: "warning" },
  { value: "completed", label: "Completed", tone: "success" },
  { value: "cancelled", label: "Cancelled", tone: "danger" },
]);

const EstimateType = defineEnum([
  { value: "categories", label: "Categories" },
  { value: "points", label: "Points" },
]);

/** Plane stores -2, -1, 0, 1 and 2. */
const IntakeStatus = defineEnum([
  { value: "pending", label: "Pending", tone: "warning" },
  { value: "rejected", label: "Rejected", tone: "danger" },
  { value: "snoozed", label: "Snoozed", tone: "neutral" },
  { value: "accepted", label: "Accepted", tone: "success" },
  { value: "duplicate", label: "Duplicate", tone: "neutral" },
]);

const Visibility = defineEnum([
  { value: "private", label: "Private" },
  { value: "public", label: "Public" },
]);

const BoardEntity = defineEnum([
  { value: "project", label: "Project" },
  { value: "issue", label: "Issue" },
  { value: "module", label: "Module" },
  { value: "cycle", label: "Cycle" },
  { value: "page", label: "Page" },
  { value: "view", label: "View" },
  { value: "intake", label: "Intake" },
]);

// ---------------------------------------------------------------------------
// Entities
// ---------------------------------------------------------------------------

const scoped = ["tenantScoped", "timestamps"] as const;
const inProject = (label = "Project") => f.ref("Project", { label, required: true, immutable: true, onDelete: "cascade", filterable: true });

const Project = defineEntity({
  label: "Project",
  pluralLabel: "Projects",
  traits: [...scoped, "archivable", "auditable"],
  displayField: "name",
  fields: {
    name: f.string({ label: "Name", maxLength: 255, required: true, sortable: true, searchable: true }),
    // Plane strips and uppercases the identifier on save; see the resource's beforeSave.
    identifier: f.string({ label: "Identifier", maxLength: 12, pattern: "^[A-Z0-9]+$", required: true, sortable: true, searchable: true }),
    description: f.text({ label: "Description" }),
    network: f.enum("ProjectNetwork", { label: "Visibility", required: true, default: "public", filterable: true }),
    projectLeadId: user({ label: "Lead", nullable: true }),
    defaultAssigneeId: user({ label: "Default assignee", nullable: true }),
    defaultStateId: f.ref("State", { label: "Default state", nullable: true, onDelete: "setNull" }),
    estimateId: f.ref("Estimate", { label: "Estimate", nullable: true, onDelete: "setNull" }),
    archiveIn: f.int({ label: "Auto-archive after (months)", min: 0, max: 12, required: true, default: 0 }),
    closeIn: f.int({ label: "Auto-close after (months)", min: 0, max: 12, required: true, default: 0 }),
    timezone: f.string({ label: "Time zone", maxLength: 255, required: true, default: "UTC" }),
    cycleView: f.bool({ label: "Cycles", required: true, default: false }),
    moduleView: f.bool({ label: "Modules", required: true, default: false }),
    issueViewsView: f.bool({ label: "Views", required: true, default: false }),
    pageView: f.bool({ label: "Pages", required: true, default: true }),
    intakeView: f.bool({ label: "Intake", required: true, default: false }),
    isTimeTrackingEnabled: f.bool({ label: "Time tracking", required: true, default: false }),
    guestViewAllFeatures: f.bool({ label: "Guests see everything", required: true, default: false }),
  },
  relations: {
    members: { kind: "hasMany", target: "ProjectMember", foreignKey: "projectId", ownedByParent: true },
    states: { kind: "hasMany", target: "State", foreignKey: "projectId", ownedByParent: true },
    labels: { kind: "hasMany", target: "Label", foreignKey: "projectId" },
    issues: { kind: "hasMany", target: "Issue", foreignKey: "projectId" },
    cycles: { kind: "hasMany", target: "Cycle", foreignKey: "projectId" },
    modules: { kind: "hasMany", target: "Module", foreignKey: "projectId" },
    defaultState: { kind: "belongsTo", target: "State", foreignKey: "defaultStateId" },
    estimate: { kind: "belongsTo", target: "Estimate", foreignKey: "estimateId" },
  },
  // GAP 10: Plane's uniqueness holds among rows that are not soft-deleted.
  indexes: [
    { fields: ["identifier"], unique: true },
    { fields: ["name"], unique: true },
  ],
});

const ProjectMember = defineEntity({
  label: "Project member",
  pluralLabel: "Project members",
  traits: scoped,
  displayField: "memberId",
  fields: {
    projectId: inProject(),
    memberId: user({ label: "Member", required: true, immutable: true, filterable: true }),
    role: f.enum("MemberRole", { label: "Role", required: true, default: "guest", filterable: true }),
    isActive: f.bool({ label: "Active", required: true, default: true, filterable: true }),
    sortOrder: sortOrder(),
  },
  relations: { project: { kind: "belongsTo", target: "Project", foreignKey: "projectId" } },
  indexes: [{ fields: ["projectId", "memberId"], unique: true }],
});

const State = defineEntity({
  label: "State",
  pluralLabel: "States",
  traits: scoped,
  displayField: "name",
  fields: {
    projectId: inProject(),
    name: f.string({ label: "Name", maxLength: 255, required: true, sortable: true, searchable: true }),
    description: f.text({ label: "Description" }),
    color: f.string({ label: "Colour", maxLength: 255, required: true }),
    group: f.enum("StateGroup", { label: "Group", required: true, default: "backlog", filterable: true, sortable: true }),
    sequence: sortOrder("Sequence"),
    isDefault: f.bool({ label: "Default", required: true, default: false }),
  },
  relations: {
    project: { kind: "belongsTo", target: "Project", foreignKey: "projectId" },
    issues: { kind: "hasMany", target: "Issue", foreignKey: "stateId" },
  },
  indexes: [
    { fields: ["projectId", "name"], unique: true },
    // Exactly one default state per project.
    { name: "one_default_state", fields: ["projectId"], unique: true, where: e.field<boolean>("isDefault") },
  ],
});

const Label = defineEntity({
  label: "Label",
  pluralLabel: "Labels",
  traits: scoped,
  displayField: "name",
  fields: {
    // Without a project the label belongs to the whole workspace.
    projectId: f.ref("Project", { label: "Project", nullable: true, onDelete: "cascade", filterable: true }),
    parentId: f.ref("Label", { label: "Parent", nullable: true, onDelete: "cascade" }),
    name: f.string({ label: "Name", maxLength: 255, required: true, sortable: true, searchable: true }),
    description: f.text({ label: "Description" }),
    color: f.string({ label: "Colour", maxLength: 255 }),
    sortOrder: sortOrder(),
  },
  relations: {
    project: { kind: "belongsTo", target: "Project", foreignKey: "projectId" },
    parent: { kind: "belongsTo", target: "Label", foreignKey: "parentId" },
  },
  indexes: [
    { name: "label_name_in_project", fields: ["projectId", "name"], unique: true, where: e.isNotNull(e.field("projectId")) },
    { name: "label_name_in_workspace", fields: ["name"], unique: true, where: e.isNull(e.field("projectId")) },
  ],
});

const Issue = defineEntity({
  label: "Issue",
  pluralLabel: "Issues",
  traits: [...scoped, "archivable", "auditable", "attachable"],
  displayField: "name",
  fields: {
    projectId: inProject(),
    // GAP 5: Plane numbers issues per project, as integers, and shows PROJ-12. A sequence here runs per
    // entity, is a formatted string, and has one fixed prefix: the project's identifier cannot go in front.
    sequenceId: f.string({ label: "Number", maxLength: 20, readOnly: true, sortable: true }),
    name: f.string({ label: "Title", maxLength: 255, required: true, sortable: true, searchable: true }),
    // GAP 9: Plane keeps description_json, description_html, description_stripped and description_binary.
    description: f.text({ label: "Description", richFormat: "markdown" }),
    priority: f.enum("Priority", { label: "Priority", required: true, default: "none", filterable: true, sortable: true }),
    // GAP 4: the workflow is rows of State, so this is a reference and not a state machine.
    stateId: f.ref("State", { label: "State", nullable: true, onDelete: "restrict", filterable: true }),
    parentId: f.ref("Issue", { label: "Parent issue", nullable: true, onDelete: "cascade", filterable: true }),
    startDate: f.date({ label: "Start date", nullable: true, sortable: true }),
    targetDate: f.date({ label: "Due date", nullable: true, sortable: true }),
    estimatePointId: f.ref("EstimatePoint", { label: "Estimate", nullable: true, onDelete: "setNull" }),
    sortOrder: sortOrder(),
    completedAt: f.datetime({ label: "Completed", nullable: true, readOnly: true }),
    isDraft: f.bool({ label: "Draft", required: true, default: false, filterable: true }),
    externalSource: f.string({ label: "Imported from", maxLength: 255 }),
    externalId: f.string({ label: "External id", maxLength: 255 }),
  },
  relations: {
    project: { kind: "belongsTo", target: "Project", foreignKey: "projectId" },
    state: { kind: "belongsTo", target: "State", foreignKey: "stateId" },
    parent: { kind: "belongsTo", target: "Issue", foreignKey: "parentId" },
    subIssues: { kind: "hasMany", target: "Issue", foreignKey: "parentId" },
    comments: { kind: "hasMany", target: "IssueComment", foreignKey: "issueId", ownedByParent: true },
    links: { kind: "hasMany", target: "IssueLink", foreignKey: "issueId", ownedByParent: true },
    relations: { kind: "hasMany", target: "IssueRelation", foreignKey: "issueId", ownedByParent: true },
    assignees: { kind: "hasMany", target: "IssueAssignee", foreignKey: "issueId", ownedByParent: true },
    // GAP 3: these three can be declared, and that is all that can be done with them.
    labels: { kind: "manyToMany", target: "Label", through: "IssueLabel", foreignKey: "issueId" },
    cycles: { kind: "manyToMany", target: "Cycle", through: "CycleIssue", foreignKey: "issueId" },
    modules: { kind: "manyToMany", target: "Module", through: "ModuleIssue", foreignKey: "issueId" },
  },
  invariants: [
    {
      code: "ISSUE_DATES",
      rule: e.or(e.isNull(e.field("startDate")), e.isNull(e.field("targetDate")), e.lte(e.field<string>("startDate"), e.field<string>("targetDate"))),
      message: "The start date cannot be after the due date.",
      targetField: "targetDate",
    },
    {
      // Plane checks nothing else here: no loop and no depth limit.
      code: "PARENT_IN_SAME_PROJECT",
      rule: e.or(e.isNull(e.field("parentId")), e.eq(e.field("parent", "projectId"), e.field("projectId"))),
      message: "The parent issue must be in the same project.",
      targetField: "parentId",
    },
  ],
  sequences: [{ field: "sequenceId", prefix: "#", padding: 1 }],
  fullText: [{ name: "issues_fts", fields: ["name", "description"] }],
});

const IssueAssignee = defineEntity({
  label: "Assignee",
  pluralLabel: "Assignees",
  traits: scoped,
  displayField: "assigneeId",
  fields: {
    issueId: f.ref("Issue", { label: "Issue", required: true, immutable: true, onDelete: "cascade", filterable: true }),
    // Plane drops, without saying so, anyone who is not an active project member with role member or admin.
    assigneeId: user({ label: "Assignee", required: true, immutable: true, filterable: true }),
  },
  relations: { issue: { kind: "belongsTo", target: "Issue", foreignKey: "issueId" } },
  indexes: [{ fields: ["issueId", "assigneeId"], unique: true }],
});

const IssueLabel = defineEntity({
  label: "Issue label",
  pluralLabel: "Issue labels",
  traits: scoped,
  displayField: "labelId",
  fields: {
    issueId: f.ref("Issue", { label: "Issue", required: true, immutable: true, onDelete: "cascade", filterable: true }),
    labelId: f.ref("Label", { label: "Label", required: true, immutable: true, onDelete: "cascade", filterable: true }),
  },
  relations: {
    issue: { kind: "belongsTo", target: "Issue", foreignKey: "issueId" },
    label: { kind: "belongsTo", target: "Label", foreignKey: "labelId" },
  },
});

const IssueRelation = defineEntity({
  label: "Issue relation",
  pluralLabel: "Issue relations",
  traits: scoped,
  displayField: "relationType",
  fields: {
    issueId: f.ref("Issue", { label: "Issue", required: true, immutable: true, onDelete: "cascade", filterable: true }),
    // May be an issue in another project of the workspace.
    relatedIssueId: f.ref("Issue", { label: "Related issue", required: true, immutable: true, onDelete: "cascade" }),
    relationType: f.enum("RelationType", { label: "Relation", required: true, default: "blocked_by" }),
  },
  relations: {
    issue: { kind: "belongsTo", target: "Issue", foreignKey: "issueId" },
    relatedIssue: { kind: "belongsTo", target: "Issue", foreignKey: "relatedIssueId" },
  },
  indexes: [{ fields: ["issueId", "relatedIssueId"], unique: true }],
});

const IssueComment = defineEntity({
  label: "Comment",
  pluralLabel: "Comments",
  traits: scoped,
  displayField: "comment",
  fields: {
    issueId: f.ref("Issue", { label: "Issue", required: true, immutable: true, onDelete: "cascade", filterable: true }),
    parentId: f.ref("IssueComment", { label: "In reply to", nullable: true, onDelete: "cascade" }),
    comment: f.text({ label: "Comment", richFormat: "markdown", required: true }),
    // EXTERNAL comments are the ones a published board shows to anyone.
    access: f.enum("CommentAccess", { label: "Access", required: true, default: "INTERNAL", filterable: true }),
    editedAt: f.datetime({ label: "Edited", nullable: true, readOnly: true }),
  },
  relations: {
    issue: { kind: "belongsTo", target: "Issue", foreignKey: "issueId" },
    parent: { kind: "belongsTo", target: "IssueComment", foreignKey: "parentId" },
  },
});

const IssueLink = defineEntity({
  label: "Link",
  pluralLabel: "Links",
  traits: scoped,
  displayField: "title",
  fields: {
    issueId: f.ref("Issue", { label: "Issue", required: true, immutable: true, onDelete: "cascade", filterable: true }),
    title: f.string({ label: "Title", maxLength: 255 }),
    url: f.url({ label: "Address", required: true }),
  },
  relations: { issue: { kind: "belongsTo", target: "Issue", foreignKey: "issueId" } },
});

const Cycle = defineEntity({
  label: "Cycle",
  pluralLabel: "Cycles",
  traits: [...scoped, "archivable"],
  displayField: "name",
  fields: {
    projectId: inProject(),
    name: f.string({ label: "Name", maxLength: 255, required: true, sortable: true, searchable: true }),
    description: f.text({ label: "Description" }),
    startDate: f.datetime({ label: "Starts", nullable: true, sortable: true }),
    endDate: f.datetime({ label: "Ends", nullable: true, sortable: true }),
    ownedById: user({ label: "Owner", nullable: true }),
    sortOrder: sortOrder(),
    // Plane never stores this; it is worked out from the two dates on every read.
    status: f.enum("CycleStatus", {
      label: "Status",
      readOnly: true,
      computed: e.ifElse(
        e.or(e.isNull(e.field("startDate")), e.isNull(e.field("endDate"))),
        e.lit("draft"),
        e.ifElse(
          e.gt(e.field<string>("startDate"), e.ctx.now),
          e.lit("upcoming"),
          e.ifElse(e.lt(e.field<string>("endDate"), e.ctx.now), e.lit("completed"), e.lit("current")),
        ),
      ),
    }),
  },
  relations: {
    project: { kind: "belongsTo", target: "Project", foreignKey: "projectId" },
    cycleIssues: { kind: "hasMany", target: "CycleIssue", foreignKey: "cycleId", ownedByParent: true },
  },
  invariants: [
    {
      code: "CYCLE_DATES_TOGETHER",
      rule: e.eq(e.isNull(e.field("startDate")), e.isNull(e.field("endDate"))),
      message: "Give both a start and an end, or neither.",
      targetField: "endDate",
    },
    {
      code: "CYCLE_DATES",
      rule: e.or(e.isNull(e.field("startDate")), e.isNull(e.field("endDate")), e.lte(e.field<string>("startDate"), e.field<string>("endDate"))),
      message: "A cycle cannot end before it starts.",
      targetField: "endDate",
    },
    // Not a rule in Plane either: overlapping cycles are only warned about by a separate check.
  ],
});

const CycleIssue = defineEntity({
  label: "Cycle issue",
  pluralLabel: "Cycle issues",
  traits: scoped,
  displayField: "issueId",
  fields: {
    cycleId: f.ref("Cycle", { label: "Cycle", required: true, immutable: true, onDelete: "cascade", filterable: true }),
    issueId: f.ref("Issue", { label: "Issue", required: true, immutable: true, onDelete: "cascade", filterable: true }),
  },
  relations: {
    cycle: { kind: "belongsTo", target: "Cycle", foreignKey: "cycleId" },
    issue: { kind: "belongsTo", target: "Issue", foreignKey: "issueId" },
  },
  indexes: [{ fields: ["cycleId", "issueId"], unique: true }],
});

const Module = defineEntity({
  label: "Module",
  pluralLabel: "Modules",
  traits: [...scoped, "archivable"],
  displayField: "name",
  fields: {
    projectId: inProject(),
    name: f.string({ label: "Name", maxLength: 255, required: true, sortable: true, searchable: true }),
    description: f.text({ label: "Description" }),
    startDate: f.date({ label: "Start date", nullable: true, sortable: true }),
    targetDate: f.date({ label: "Target date", nullable: true, sortable: true }),
    // Stored, and free: any status may follow any other.
    status: f.enum("ModuleStatus", { label: "Status", required: true, default: "planned", filterable: true }),
    leadId: user({ label: "Lead", nullable: true }),
    sortOrder: sortOrder(),
  },
  relations: {
    project: { kind: "belongsTo", target: "Project", foreignKey: "projectId" },
    moduleIssues: { kind: "hasMany", target: "ModuleIssue", foreignKey: "moduleId", ownedByParent: true },
  },
  invariants: [
    {
      code: "MODULE_DATES",
      rule: e.or(e.isNull(e.field("startDate")), e.isNull(e.field("targetDate")), e.lte(e.field<string>("startDate"), e.field<string>("targetDate"))),
      message: "The start date cannot be after the target date.",
      targetField: "targetDate",
    },
  ],
  indexes: [{ fields: ["projectId", "name"], unique: true }],
});

const ModuleIssue = defineEntity({
  label: "Module issue",
  pluralLabel: "Module issues",
  traits: scoped,
  displayField: "issueId",
  fields: {
    moduleId: f.ref("Module", { label: "Module", required: true, immutable: true, onDelete: "cascade", filterable: true }),
    issueId: f.ref("Issue", { label: "Issue", required: true, immutable: true, onDelete: "cascade", filterable: true }),
  },
  relations: {
    module: { kind: "belongsTo", target: "Module", foreignKey: "moduleId" },
    issue: { kind: "belongsTo", target: "Issue", foreignKey: "issueId" },
  },
  indexes: [{ fields: ["moduleId", "issueId"], unique: true }],
});

const Estimate = defineEntity({
  label: "Estimate",
  pluralLabel: "Estimates",
  traits: scoped,
  displayField: "name",
  fields: {
    projectId: inProject(),
    name: f.string({ label: "Name", maxLength: 255, required: true, sortable: true }),
    description: f.text({ label: "Description" }),
    type: f.enum("EstimateType", { label: "Type", required: true, default: "categories" }),
    lastUsed: f.bool({ label: "Last used", required: true, default: false }),
  },
  relations: {
    project: { kind: "belongsTo", target: "Project", foreignKey: "projectId" },
    points: { kind: "hasMany", target: "EstimatePoint", foreignKey: "estimateId", ownedByParent: true },
  },
  indexes: [{ fields: ["projectId", "name"], unique: true }],
});

const EstimatePoint = defineEntity({
  label: "Estimate point",
  pluralLabel: "Estimate points",
  traits: scoped,
  displayField: "value",
  fields: {
    estimateId: f.ref("Estimate", { label: "Estimate", required: true, immutable: true, onDelete: "cascade", filterable: true }),
    key: f.int({ label: "Order", min: 0, required: true, default: 0, sortable: true }),
    value: f.string({ label: "Value", maxLength: 255, required: true }),
    description: f.text({ label: "Description" }),
  },
  relations: { estimate: { kind: "belongsTo", target: "Estimate", foreignKey: "estimateId" } },
});

const Intake = defineEntity({
  label: "Intake",
  pluralLabel: "Intakes",
  traits: scoped,
  displayField: "name",
  fields: {
    projectId: inProject(),
    name: f.string({ label: "Name", maxLength: 255, required: true }),
    isDefault: f.bool({ label: "Default", required: true, default: false }),
  },
  relations: {
    project: { kind: "belongsTo", target: "Project", foreignKey: "projectId" },
    items: { kind: "hasMany", target: "IntakeIssue", foreignKey: "intakeId", ownedByParent: true },
  },
  indexes: [{ fields: ["projectId", "name"], unique: true }],
});

const IntakeIssue = defineEntity({
  label: "Intake request",
  pluralLabel: "Intake requests",
  traits: scoped,
  displayField: "source",
  stateMachine: "IntakeTriage",
  fields: {
    intakeId: f.ref("Intake", { label: "Intake", required: true, immutable: true, onDelete: "cascade", filterable: true }),
    // The request is an ordinary issue kept in the project's Triage state until someone decides.
    issueId: f.ref("Issue", { label: "Issue", required: true, immutable: true, onDelete: "cascade" }),
    status: f.enum("IntakeStatus", { label: "Status", required: true, default: "pending", readOnly: true, filterable: true }),
    snoozedTill: f.datetime({ label: "Snoozed until", nullable: true, readOnly: true }),
    duplicateToId: f.ref("Issue", { label: "Duplicate of", nullable: true, readOnly: true, onDelete: "setNull" }),
    source: f.string({ label: "Source", maxLength: 255, required: true, default: "IN_APP" }),
    sourceEmail: f.email({ label: "Sender", nullable: true, privacy: "pii" }),
  },
  relations: {
    intake: { kind: "belongsTo", target: "Intake", foreignKey: "intakeId" },
    issue: { kind: "belongsTo", target: "Issue", foreignKey: "issueId" },
    duplicateTo: { kind: "belongsTo", target: "Issue", foreignKey: "duplicateToId" },
  },
});

const IssueView = defineEntity({
  label: "View",
  pluralLabel: "Views",
  traits: [...scoped, "owned", "archivable"],
  displayField: "name",
  fields: {
    projectId: f.ref("Project", { label: "Project", nullable: true, onDelete: "cascade", filterable: true }),
    name: f.string({ label: "Name", maxLength: 255, required: true, sortable: true, searchable: true }),
    description: f.text({ label: "Description" }),
    // The view itself: what to filter on and what to show. The format can store it, not read it.
    filters: f.json({ label: "Filters" }),
    displayFilters: f.json({ label: "Display filters" }),
    displayProperties: f.json({ label: "Display properties" }),
    access: f.enum("Visibility", { label: "Access", required: true, default: "public", filterable: true }),
    isLocked: f.bool({ label: "Locked", required: true, default: false }),
    sortOrder: sortOrder(),
  },
  relations: { project: { kind: "belongsTo", target: "Project", foreignKey: "projectId" } },
});

const Page = defineEntity({
  label: "Page",
  pluralLabel: "Pages",
  traits: [...scoped, "owned", "archivable"],
  displayField: "name",
  fields: {
    name: f.string({ label: "Title", maxLength: 255, required: true, sortable: true, searchable: true }),
    // GAP 9 again: a page is a collaboratively edited document in Plane.
    description: f.text({ label: "Content", richFormat: "markdown" }),
    access: f.enum("Visibility", { label: "Access", required: true, default: "public", filterable: true }),
    color: f.string({ label: "Colour", maxLength: 255 }),
    isLocked: f.bool({ label: "Locked", required: true, default: false, readOnly: true }),
    isGlobal: f.bool({ label: "Whole workspace", required: true, default: false }),
    sortOrder: sortOrder(),
  },
  relations: {
    // GAP 3: a page belongs to several projects through ProjectPage.
    projects: { kind: "manyToMany", target: "Project", through: "ProjectPage", foreignKey: "pageId" },
  },
  fullText: [{ name: "pages_fts", fields: ["name", "description"] }],
});

const ProjectPage = defineEntity({
  label: "Project page",
  pluralLabel: "Project pages",
  traits: scoped,
  displayField: "pageId",
  fields: {
    projectId: inProject(),
    pageId: f.ref("Page", { label: "Page", required: true, immutable: true, onDelete: "cascade", filterable: true }),
  },
  relations: {
    project: { kind: "belongsTo", target: "Project", foreignKey: "projectId" },
    page: { kind: "belongsTo", target: "Page", foreignKey: "pageId" },
  },
  indexes: [{ fields: ["projectId", "pageId"], unique: true }],
});

const Webhook = defineEntity({
  label: "Webhook",
  pluralLabel: "Webhooks",
  traits: scoped,
  displayField: "url",
  fields: {
    // Plane also refuses localhost and anything that is not http or https.
    url: f.url({ label: "Address", maxLength: 1024, required: true, unique: true, validate: e.matches(e.field("url"), "^https?://"), validationMessage: "Only http and https addresses." }),
    isActive: f.bool({ label: "Active", required: true, default: true, filterable: true }),
    secretKey: f.string({ label: "Signing secret", maxLength: 255, readOnly: true, privacy: "secret" }),
    project: f.bool({ label: "Projects", required: true, default: false }),
    issue: f.bool({ label: "Issues", required: true, default: false }),
    module: f.bool({ label: "Modules", required: true, default: false }),
    cycle: f.bool({ label: "Cycles", required: true, default: false }),
    issueComment: f.bool({ label: "Comments", required: true, default: false }),
  },
});

const DeployBoard = defineEntity({
  label: "Published board",
  pluralLabel: "Published boards",
  traits: scoped,
  displayField: "anchor",
  fields: {
    // GAP 8: what is published is named by kind and id, with no foreign key behind it.
    entityName: f.enum("BoardEntity", { label: "Publishes", required: true, immutable: true }),
    entityIdentifier: f.field(t.uuid(), { label: "Record", required: true, immutable: true }),
    anchor: f.string({ label: "Public address", maxLength: 255, required: true, unique: true, readOnly: true }),
    intakeId: f.ref("Intake", { label: "Accepts requests into", nullable: true, onDelete: "setNull" }),
    isCommentsEnabled: f.bool({ label: "Comments", required: true, default: false }),
    isReactionsEnabled: f.bool({ label: "Reactions", required: true, default: false }),
    isVotesEnabled: f.bool({ label: "Votes", required: true, default: false }),
    isDisabled: f.bool({ label: "Disabled", required: true, default: false }),
  },
  indexes: [{ fields: ["entityName", "entityIdentifier"], unique: true }],
});

const entities = {
  Project,
  ProjectMember,
  State,
  Label,
  Issue,
  IssueAssignee,
  IssueLabel,
  IssueRelation,
  IssueComment,
  IssueLink,
  Cycle,
  CycleIssue,
  Module,
  ModuleIssue,
  Estimate,
  EstimatePoint,
  Intake,
  IntakeIssue,
  IssueView,
  Page,
  ProjectPage,
  Webhook,
  DeployBoard,
};

// ---------------------------------------------------------------------------
// The one lifecycle Plane fixes in code: deciding on an intake request
// ---------------------------------------------------------------------------

const IntakeTriage = defineStateMachine({
  entity: "IntakeIssue",
  initial: "pending",
  states: [
    { name: "pending", label: "Pending", tone: "warning" },
    { name: "snoozed", label: "Snoozed", tone: "neutral" },
    { name: "accepted", label: "Accepted", tone: "success", terminal: true },
    { name: "rejected", label: "Rejected", tone: "danger", terminal: true },
    { name: "duplicate", label: "Duplicate", tone: "neutral", terminal: true },
  ],
  transitions: [
    {
      action: "accept",
      label: "Accept",
      from: ["pending", "snoozed"],
      to: "accepted",
      permission: "intake.triage",
      tone: "success",
      // Accepting fails in Plane when the project has no default state to move the issue to.
      guard: e.isNotNull(e.field("issue", "project", "defaultStateId")),
      guardMessage: "The project has no default state.",
      effects: [
        { kind: "updateEntity", entity: "Issue", id: e.field("issueId"), values: { stateId: e.field("issue", "project", "defaultStateId") } },
        { kind: "setFields", target: "self", values: { snoozedTill: e.lit(null) } },
      ],
    },
    { action: "reject", label: "Decline", from: ["pending", "snoozed"], to: "rejected", permission: "intake.triage", tone: "danger" },
    {
      action: "snooze",
      label: "Snooze",
      from: "pending",
      to: "snoozed",
      permission: "intake.triage",
      inputDto: "SnoozeIntake",
      // Plane rounds this down to the start of the day in the project's time zone.
      effects: [{ kind: "setFields", target: "self", values: { snoozedTill: e.input("snoozedTill") } }],
    },
    {
      action: "wake",
      label: "Return to pending",
      from: "snoozed",
      to: "pending",
      permission: "intake.triage",
      effects: [{ kind: "setFields", target: "self", values: { snoozedTill: e.lit(null) } }],
    },
    {
      action: "markDuplicate",
      label: "Mark as duplicate",
      from: ["pending", "snoozed"],
      to: "duplicate",
      permission: "intake.triage",
      inputDto: "DuplicateIntake",
      effects: [{ kind: "setFields", target: "self", values: { duplicateToId: e.input("duplicateToId") } }],
    },
  ],
});

// ---------------------------------------------------------------------------
// The mechanical part: DTOs, resources, views and routes per entity
// ---------------------------------------------------------------------------

const { crud } = scaffold({
  entities,
  resources: {
    Project: "projects",
    ProjectMember: "projectMembers",
    State: "states",
    Label: "labels",
    Issue: "issues",
    Cycle: "cycles",
    Module: "modules",
    Estimate: "estimates",
    EstimatePoint: "estimatePoints",
    Intake: "intakes",
    IntakeIssue: "intakeIssues",
    IssueView: "issueViews",
    Page: "pages",
    Webhook: "webhooks",
    DeployBoard: "deployBoards",
  },
});

const ui = combine(
  crud({
    entity: "Issue",
    name: "issues",
    path: "/issues",
    read: "issue.read",
    write: "issue.write",
    remove: "issue.delete",
    list: ["name", "sequenceId", "projectId", "stateId", "priority", "targetDate", "updatedAt"],
    filters: ["projectId", "stateId", "priority", "isDraft"],
    sort: { field: "updatedAt", direction: "desc" },
    detail: ["projectId", "stateId", "priority", "parentId", "startDate", "targetDate", "estimatePointId", "description", "completedAt", "createdAt"],
    form: ["name", "projectId", "stateId", "priority", "parentId", "startDate", "targetDate", "estimatePointId", "isDraft", "description"],
    related: [
      { relation: "subIssues", title: "Sub-issues", linkToRoute: "issueDetail", columns: ["name", "stateId", "priority"] },
      { relation: "comments", title: "Comments", columns: ["comment", "access", "createdAt"] },
      { relation: "links", title: "Links", columns: ["title", "url"] },
    ],
    archive: true,
    history: true,
  }),
  crud({
    entity: "Project",
    name: "projects",
    path: "/projects",
    read: "project.read",
    write: "project.write",
    remove: "project.delete",
    list: ["name", "identifier", "network", "updatedAt"],
    filters: ["network"],
    sort: { field: "name", direction: "asc" },
    subtitle: "identifier",
    detail: ["description", "network", "defaultStateId", "estimateId", "archiveIn", "closeIn", "timezone", "guestViewAllFeatures"],
    form: [
      "name",
      "identifier",
      "network",
      "timezone",
      "defaultStateId",
      "estimateId",
      "archiveIn",
      "closeIn",
      "cycleView",
      "moduleView",
      "issueViewsView",
      "pageView",
      "intakeView",
      "guestViewAllFeatures",
      "description",
    ],
    related: [
      { relation: "states", title: "States", linkToRoute: "stateDetail", columns: ["name", "group", "isDefault"] },
      { relation: "issues", title: "Issues", linkToRoute: "issueDetail", columns: ["name", "stateId", "priority", "targetDate"] },
      { relation: "cycles", title: "Cycles", linkToRoute: "cycleDetail", columns: ["name", "startDate", "endDate"] },
      { relation: "modules", title: "Modules", linkToRoute: "moduleDetail", columns: ["name", "status", "targetDate"] },
      { relation: "members", title: "Members", columns: ["memberId", "role", "isActive"] },
    ],
    archive: true,
    history: true,
  }),
  crud({
    entity: "Cycle",
    name: "cycles",
    path: "/cycles",
    read: "cycle.read",
    write: "cycle.write",
    remove: "cycle.delete",
    list: ["name", "projectId", "startDate", "endDate"],
    filters: ["projectId"],
    sort: { field: "startDate", direction: "desc" },
    detail: ["projectId", "startDate", "endDate", "description"],
    form: ["name", "projectId", "startDate", "endDate", "description"],
    archive: true,
  }),
  crud({
    entity: "Module",
    name: "modules",
    path: "/modules",
    read: "module.read",
    write: "module.write",
    remove: "module.delete",
    list: ["name", "projectId", "status", "startDate", "targetDate"],
    filters: ["projectId", "status"],
    sort: { field: "name", direction: "asc" },
    detail: ["projectId", "status", "startDate", "targetDate", "description"],
    form: ["name", "projectId", "status", "startDate", "targetDate", "description"],
    archive: true,
  }),
  crud({
    entity: "IntakeIssue",
    name: "intakeIssues",
    path: "/intake",
    read: "intake.read",
    write: "intake.write",
    remove: "intake.delete",
    list: ["issueId", "intakeId", "status", "source", "createdAt"],
    filters: ["status", "intakeId"],
    sort: { field: "createdAt", direction: "desc" },
    detail: ["issueId", "intakeId", "source", "sourceEmail", "snoozedTill", "duplicateToId", "createdAt"],
    form: ["intakeId", "issueId", "source"],
    stateMachine: "IntakeTriage",
  }),
  crud({
    entity: "IssueView",
    name: "issueViews",
    path: "/views",
    read: "view.read",
    write: "view.write",
    remove: "view.write",
    list: ["name", "projectId", "access", "updatedAt"],
    filters: ["projectId", "access"],
    detail: ["projectId", "access", "isLocked", "description"],
    form: ["name", "projectId", "access", "isLocked", "description"],
    archive: true,
  }),
  crud({
    entity: "Page",
    name: "pages",
    path: "/pages",
    read: "page.read",
    write: "page.write",
    remove: "page.delete",
    list: ["name", "access", "isLocked", "updatedAt"],
    filters: ["access"],
    sort: { field: "updatedAt", direction: "desc" },
    detail: ["access", "isLocked", "isGlobal", "description"],
    form: ["name", "access", "isGlobal", "color", "description"],
    archive: true,
  }),
  crud({
    entity: "State",
    name: "states",
    path: "/states",
    read: "state.read",
    write: "state.manage",
    remove: "state.manage",
    list: ["name", "projectId", "group", "sequence", "isDefault"],
    filters: ["projectId", "group"],
    sort: { field: "sequence", direction: "asc" },
    detail: ["projectId", "group", "color", "sequence", "isDefault", "description"],
    form: ["name", "projectId", "group", "color", "sequence", "isDefault", "description"],
  }),
  crud({
    entity: "Label",
    name: "labels",
    path: "/labels",
    read: "label.read",
    write: "label.manage",
    remove: "label.manage",
    list: ["name", "projectId", "parentId", "color"],
    filters: ["projectId"],
    sort: { field: "name", direction: "asc" },
    detail: ["projectId", "parentId", "color", "description"],
    form: ["name", "projectId", "parentId", "color", "description"],
  }),
  crud({
    entity: "Estimate",
    name: "estimates",
    path: "/estimates",
    read: "state.read",
    write: "state.manage",
    remove: "state.manage",
    list: ["name", "projectId", "type"],
    filters: ["projectId"],
    detail: ["projectId", "type", "description"],
    form: ["name", "projectId", "type", "description"],
    related: [{ relation: "points", title: "Points", columns: ["value", "key"] }],
    nav: false,
  }),
  crud({
    entity: "EstimatePoint",
    name: "estimatePoints",
    path: "/estimate-points",
    read: "state.read",
    write: "state.manage",
    remove: "state.manage",
    list: ["value", "estimateId", "key"],
    filters: ["estimateId"],
    sort: { field: "key", direction: "asc" },
    detail: ["estimateId", "key", "description"],
    form: ["estimateId", "value", "key", "description"],
    nav: false,
  }),
  crud({
    entity: "Intake",
    name: "intakes",
    path: "/intakes",
    read: "intake.read",
    write: "project.write",
    list: ["name", "projectId", "isDefault"],
    filters: ["projectId"],
    detail: ["projectId", "isDefault"],
    form: ["name", "projectId", "isDefault"],
    nav: false,
  }),
  crud({
    entity: "ProjectMember",
    name: "projectMembers",
    path: "/project-members",
    read: "project.read",
    write: "project.members",
    remove: "project.members",
    list: ["memberId", "projectId", "role", "isActive"],
    filters: ["projectId", "role", "isActive"],
    detail: ["projectId", "role", "isActive"],
    // GAP 2: nobody can be picked here; the format has no list of users to offer, so the id is typed in.
    form: ["projectId", "memberId", "role", "isActive"],
    nav: false,
  }),
  crud({
    entity: "Webhook",
    name: "webhooks",
    path: "/webhooks",
    read: "webhook.manage",
    write: "webhook.manage",
    remove: "webhook.manage",
    list: ["url", "isActive", "updatedAt"],
    filters: ["isActive"],
    detail: ["isActive", "project", "issue", "module", "cycle", "issueComment"],
    form: ["url", "isActive", "project", "issue", "module", "cycle", "issueComment"],
  }),
  crud({
    entity: "DeployBoard",
    name: "deployBoards",
    path: "/published",
    read: "project.read",
    write: "project.publish",
    remove: "project.publish",
    list: ["anchor", "entityName", "isDisabled"],
    detail: ["entityName", "intakeId", "isCommentsEnabled", "isReactionsEnabled", "isVotesEnabled", "isDisabled"],
    // GAP 8: what to publish is a kind and an id typed in; there is nothing to pick from.
    form: ["entityName", "entityIdentifier", "intakeId", "isCommentsEnabled", "isReactionsEnabled", "isVotesEnabled", "isDisabled"],
    nav: false,
  }),
);

/** The same resource with steps to run around a save. */
const withSteps = <T extends object>(resource: T | undefined, extra: object): T => ({ ...(resource as T), ...extra });

// ---------------------------------------------------------------------------
// The application
// ---------------------------------------------------------------------------

export const planeApp = defineApp({
  app: {
    id: "plane",
    name: "Plane",
    version: "0.1.0",
    description: "Plane's project tracker, modelled from its source to see how much of it this format can hold.",
  },
  i18n: { defaultLocale: "en", supportedLocales: ["en"] },
  enums: {
    ProjectNetwork,
    MemberRole,
    StateGroup,
    Priority,
    RelationType,
    CommentAccess,
    CycleStatus,
    ModuleStatus,
    EstimateType,
    IntakeStatus,
    Visibility,
    BoardEntity,
  },
  entities,
  stateMachines: { IntakeTriage },

  dtos: {
    ...ui.dtos,
    IssueCommentRead: dto.fromEntity({ sourceEntity: "IssueComment", direction: "read", includeMeta: true }),
    IssueCommentWrite: dto.fromEntity({ sourceEntity: "IssueComment", direction: "write" }),
    IssueLinkRead: dto.fromEntity({ sourceEntity: "IssueLink", direction: "read", includeMeta: true }),
    IssueLinkWrite: dto.fromEntity({ sourceEntity: "IssueLink", direction: "write" }),
    IssueRelationRead: dto.fromEntity({ sourceEntity: "IssueRelation", direction: "read", includeMeta: true }),
    IssueRelationWrite: dto.fromEntity({ sourceEntity: "IssueRelation", direction: "write" }),
    IssueAssigneeRead: dto.fromEntity({ sourceEntity: "IssueAssignee", direction: "read", includeMeta: true }),
    IssueAssigneeWrite: dto.fromEntity({ sourceEntity: "IssueAssignee", direction: "write" }),
    IssueLabelRead: dto.fromEntity({ sourceEntity: "IssueLabel", direction: "read", includeMeta: true }),
    IssueLabelWrite: dto.fromEntity({ sourceEntity: "IssueLabel", direction: "write" }),
    CycleIssueRead: dto.fromEntity({ sourceEntity: "CycleIssue", direction: "read", includeMeta: true }),
    CycleIssueWrite: dto.fromEntity({ sourceEntity: "CycleIssue", direction: "write" }),
    ModuleIssueRead: dto.fromEntity({ sourceEntity: "ModuleIssue", direction: "read", includeMeta: true }),
    ModuleIssueWrite: dto.fromEntity({ sourceEntity: "ModuleIssue", direction: "write" }),
    ProjectPageRead: dto.fromEntity({ sourceEntity: "ProjectPage", direction: "read", includeMeta: true }),
    ProjectPageWrite: dto.fromEntity({ sourceEntity: "ProjectPage", direction: "write" }),
    SnoozeIntake: dto.define({ direction: "write", fields: { snoozedTill: f.datetime({ label: "Snooze until", required: true }) } }),
    DuplicateIntake: dto.define({ direction: "write", fields: { duplicateToId: f.ref("Issue", { label: "Duplicate of", required: true }) } }),
    PublicIssue: dto.fromEntity({ sourceEntity: "Issue", direction: "read", pick: ["name", "description", "priority", "stateId", "sequenceId", "targetDate"], includeMeta: ["id"] }),
    ExportRequest: dto.define({
      direction: "write",
      fields: { projectId: f.ref("Project", { required: true }), format: f.string({ required: true, pattern: "^(csv|xlsx|json)$" }) },
    }),
    ExportStarted: dto.define({ direction: "read", fields: { exportId: f.field(t.uuid(), { required: true }) } }),
    WebhookDelivery: dto.define({
      direction: "read",
      fields: { event: f.string({ required: true }), action: f.string({ required: true }), payload: f.json({ required: true }) },
    }),
  },

  hooks: {
    // GAP 7: an effect step works on one record. "Every issue that ..." has to leave the format.
    autoArchiveIssues: defineHook({
      description: "Archives completed and cancelled issues not touched for the project's archive_in months, skipping those in a running cycle or module.",
      mode: "transactional",
      input: {},
      output: { archived: f.int({ required: true }) },
    }),
    autoCloseIssues: defineHook({
      description: "Moves open issues not touched for close_in months to the project's default state, or its first cancelled state.",
      mode: "transactional",
      input: {},
      output: { closed: f.int({ required: true }) },
    }),
    wakeSnoozedIntake: defineHook({
      description: "Returns intake requests whose snooze has run out to pending.",
      mode: "transactional",
      input: {},
      output: { woken: f.int({ required: true }) },
    }),
    exportIssues: defineHook({
      description: "Writes a project's issues as csv, xlsx or json, zips them to object storage and returns a link valid for seven days.",
      mode: "externalIo",
      portName: "IssueExporter",
      input: { projectId: f.ref("Project", { required: true }), format: f.string({ required: true }) },
      output: { url: f.url({ required: true }) },
    }),
    deliverWebhooks: defineHook({
      description: "Posts an event to every active webhook of the workspace that has its kind switched on, signed with HMAC-SHA256 in X-Plane-Signature.",
      mode: "externalIo",
      portName: "WebhookSender",
      input: { event: f.string({ required: true }), action: f.string({ required: true }), recordId: f.field(t.uuid(), { required: true }) },
      output: { delivered: f.int({ required: true }) },
    }),
  },

  errors: {
    NO_DEFAULT_STATE: { code: "NO_DEFAULT_STATE", category: "domainRule", message: "The project has no default state." },
    TRIAGE_STATE_RESERVED: { code: "TRIAGE_STATE_RESERVED", category: "validation", message: "A triage state cannot be created by hand." },
  },

  security: {
    tenancy: { mode: "sharedSchema", allowSelfServiceSignup: true },
    authSchemes: [
      { kind: "sessionCookie", cookieName: "plane_session", ttlMinutes: 10080, sameSite: "lax" },
      { kind: "apiKey", headerName: "X-API-Key", prefix: "plane_api_", scopedPermissions: false },
      { kind: "oidc", providerName: "google", allowJitProvisioning: true },
    ],
    passwordPolicy: { minLength: 8 },
    audit: { enabled: true },
    permissions: {
      "project.read": { description: "See projects" },
      "project.write": { description: "Create and change projects" },
      "project.delete": { description: "Delete projects", sensitive: true },
      "project.members": { description: "Manage the members of a project" },
      "project.publish": { description: "Publish a project to the web" },
      "state.read": { description: "See states and estimates" },
      "state.manage": { description: "Change states and estimates" },
      "label.read": { description: "See labels" },
      "label.manage": { description: "Change labels" },
      "issue.read": { description: "See issues" },
      "issue.write": { description: "Create and change issues" },
      "issue.delete": { description: "Delete issues", scopes: ["own", "all"] },
      "comment.write": { description: "Change comments", scopes: ["own", "all"] },
      "cycle.read": { description: "See cycles" },
      "cycle.write": { description: "Create and change cycles" },
      "cycle.delete": { description: "Delete cycles", scopes: ["own", "all"] },
      "module.read": { description: "See modules" },
      "module.write": { description: "Create and change modules" },
      "module.delete": { description: "Delete modules", scopes: ["own", "all"] },
      "intake.read": { description: "See intake requests" },
      "intake.write": { description: "Send in intake requests" },
      "intake.triage": { description: "Accept, decline and snooze intake requests" },
      "intake.delete": { description: "Delete intake requests", scopes: ["own", "all"] },
      "view.read": { description: "See saved views" },
      "view.write": { description: "Create and change saved views" },
      "page.read": { description: "See pages" },
      "page.write": { description: "Create and change pages" },
      "page.delete": { description: "Delete pages", scopes: ["own", "all"] },
      "webhook.manage": { description: "Manage webhooks", sensitive: true },
    },
    // GAP 1: these are Plane's three roles at workspace level. A member's role in each project
    // (ProjectMember.role) decides most of what follows in Plane, and has nowhere to go here.
    roles: {
      admin: { label: "Admin", isAdmin: true, grants: { "*": "all" } },
      member: {
        label: "Member",
        grants: {
          "project.read": true,
          "project.write": true,
          "state.read": true,
          "label.read": true,
          "label.manage": true,
          "issue.read": true,
          "issue.write": true,
          "issue.delete": "own",
          "comment.write": "own",
          "cycle.read": true,
          "cycle.write": true,
          "cycle.delete": "own",
          "module.read": true,
          "module.write": true,
          "module.delete": "own",
          "intake.read": true,
          "intake.write": true,
          "intake.delete": "own",
          "view.read": true,
          "view.write": true,
          "page.read": true,
          "page.write": true,
          "page.delete": "own",
        },
      },
      guest: {
        label: "Guest",
        grants: {
          "project.read": true,
          "state.read": true,
          "label.read": true,
          "issue.read": true,
          "comment.write": "own",
          "cycle.read": true,
          "module.read": true,
          "intake.read": true,
          "intake.write": true,
          "intake.delete": "own",
          "view.read": true,
          "page.read": true,
        },
      },
    },
    rowPolicies: [
      // "Own" in Plane means "created by me".
      { entity: "Issue", operations: ["read", "create", "update", "delete"], scopeMapping: { ownerField: "createdBy" } },
      { entity: "IssueComment", operations: ["read", "create", "update", "delete"], scopeMapping: { ownerField: "createdBy" } },
      { entity: "Cycle", operations: ["read", "create", "update", "delete"], scopeMapping: { ownerField: "createdBy" } },
      { entity: "Module", operations: ["read", "create", "update", "delete"], scopeMapping: { ownerField: "createdBy" } },
      { entity: "IntakeIssue", operations: ["read", "create", "update", "delete", "transition"], scopeMapping: { ownerField: "createdBy" } },
      {
        // A guest sees the projects they have joined; a member also sees the public ones.
        // This is the one membership rule the format can state, because the members hang directly on the project.
        entity: "Project",
        operations: ["read"],
        rule: e.or(
          e.ctx.isTenantAdmin,
          e.exists("members", e.and(e.eq(e.field("memberId"), e.ctx.actorId), e.field<boolean>("isActive"))),
          e.and(e.eq(e.field("network"), e.lit("public")), e.not(e.hasRole("guest"))),
        ),
      },
      {
        // A guest sees only the issues they created, unless the project lets guests see everything.
        // GAP 1: what is missing is "and is a member of the project", for every role.
        entity: "Issue",
        operations: ["read"],
        rule: e.or(e.not(e.hasRole("guest")), e.eq(e.field("createdBy"), e.ctx.actorId), e.field<boolean>("project", "guestViewAllFeatures")),
      },
      {
        // A private page or view is its owner's alone.
        entity: "Page",
        operations: ["read", "update", "delete"],
        rule: e.or(e.eq(e.field("access"), e.lit("public")), e.eq(e.field("ownerId"), e.ctx.actorId)),
      },
      {
        entity: "IssueView",
        operations: ["read", "update", "delete"],
        rule: e.or(e.eq(e.field("access"), e.lit("public")), e.eq(e.field("ownerId"), e.ctx.actorId)),
      },
      // A locked page takes no changes.
      { entity: "Page", operations: ["update"], rule: e.not(e.field<boolean>("isLocked")) },
    ],
  },

  operations: {
    ...ui.operations,

    projects: withSteps(ui.operations["projects"], {
      beforeSave: [{ kind: "setFields", target: "self", values: { identifier: e.upper(e.trim(e.input("identifier"))) } }],
      afterSave: [{ kind: "emitEvent", event: "project.changed", payload: { projectId: e.field("id") } }],
    }),

    issues: withSteps(ui.operations["issues"], {
      beforeSave: [
        { kind: "load", as: "project", entity: "Project", by: { id: e.input("projectId") }, required: true },
        // No state given: the project's default state.
        { kind: "setFields", target: "self", values: { stateId: e.coalesce(e.input("stateId"), e.field("project", "defaultStateId")) } },
        { kind: "load", as: "state", entity: "State", by: { id: e.field("stateId") } },
        // GAP 4: "completed" is a property of the row the issue points at.
        {
          kind: "setFields",
          target: "self",
          values: { completedAt: e.ifElse(e.eq(e.field("state", "group"), e.lit("completed")), e.ctx.now, e.lit(null)) },
        },
      ],
      afterSave: [
        { kind: "emitEvent", event: "issue.changed", payload: { issueId: e.field("id"), projectId: e.field("projectId") } },
        { kind: "enqueueJob", job: "deliverWebhooks", payload: { event: e.lit("issue"), action: e.lit("update"), recordId: e.field("id") } },
      ],
    }),

    states: withSteps(ui.operations["states"], {
      beforeSave: [
        {
          kind: "assert",
          condition: e.neq(e.input("group"), e.lit("triage")),
          errorCode: "TRIAGE_STATE_RESERVED",
          httpCategory: "validation",
          message: "A triage state cannot be created by hand.",
        },
      ],
    }),

    issueComments: op.resource({
      entity: "IssueComment",
      readPermission: "issue.read",
      writePermission: "comment.write",
      deletePermission: "comment.write",
      listDto: "IssueCommentRead",
      detailDto: "IssueCommentRead",
      createDto: "IssueCommentWrite",
      updateDto: "IssueCommentWrite",
      enableDelete: true,
      beforeSave: [{ kind: "setFields", target: "self", values: { editedAt: e.ctx.now } }],
    }),
    issueLinks: op.resource({
      entity: "IssueLink",
      readPermission: "issue.read",
      writePermission: "issue.write",
      deletePermission: "issue.write",
      listDto: "IssueLinkRead",
      detailDto: "IssueLinkRead",
      createDto: "IssueLinkWrite",
      updateDto: "IssueLinkWrite",
      enableDelete: true,
    }),
    issueRelations: op.resource({
      entity: "IssueRelation",
      readPermission: "issue.read",
      writePermission: "issue.write",
      deletePermission: "issue.write",
      listDto: "IssueRelationRead",
      detailDto: "IssueRelationRead",
      createDto: "IssueRelationWrite",
      enableUpdate: false,
      enableDelete: true,
    }),
    // GAP 3: with no way to edit a many-to-many relation, each join table is a resource of its own.
    issueAssignees: op.resource({
      entity: "IssueAssignee",
      readPermission: "issue.read",
      writePermission: "issue.write",
      deletePermission: "issue.write",
      listDto: "IssueAssigneeRead",
      detailDto: "IssueAssigneeRead",
      createDto: "IssueAssigneeWrite",
      enableUpdate: false,
      enableDelete: true,
    }),
    issueLabels: op.resource({
      entity: "IssueLabel",
      readPermission: "issue.read",
      writePermission: "issue.write",
      deletePermission: "issue.write",
      listDto: "IssueLabelRead",
      detailDto: "IssueLabelRead",
      createDto: "IssueLabelWrite",
      enableUpdate: false,
      enableDelete: true,
    }),
    cycleIssues: op.resource({
      entity: "CycleIssue",
      readPermission: "cycle.read",
      writePermission: "cycle.write",
      deletePermission: "cycle.write",
      listDto: "CycleIssueRead",
      detailDto: "CycleIssueRead",
      createDto: "CycleIssueWrite",
      enableUpdate: false,
      enableDelete: true,
    }),
    moduleIssues: op.resource({
      entity: "ModuleIssue",
      readPermission: "module.read",
      writePermission: "module.write",
      deletePermission: "module.write",
      listDto: "ModuleIssueRead",
      detailDto: "ModuleIssueRead",
      createDto: "ModuleIssueWrite",
      enableUpdate: false,
      enableDelete: true,
    }),
    projectPages: op.resource({
      entity: "ProjectPage",
      readPermission: "page.read",
      writePermission: "page.write",
      deletePermission: "page.write",
      listDto: "ProjectPageRead",
      detailDto: "ProjectPageRead",
      createDto: "ProjectPageWrite",
      enableUpdate: false,
      enableDelete: true,
    }),

    exportIssues: op.command({
      description: "Start an export of a project's issues.",
      auth: { kind: "permission", permission: "project.write" },
      inputDto: "ExportRequest",
      outputDto: "ExportStarted",
      transport: { http: { method: "POST", path: "/api/exports" } },
      steps: [{ kind: "enqueueJob", job: "exportIssues", payload: { projectId: e.input("projectId"), format: e.input("format") } }],
    }),

    // GAP 8: anyone may read a published project's issues. Which project, and which workspace, is found
    // through the board's anchor, and the board names its project by kind and id. Only the filter that
    // needs no such lookup is written here.
    publishedIssues: op.query({
      description: "Issues of a published project, for anyone holding the board's address.",
      auth: { kind: "public" },
      entity: "Issue",
      params: { anchor: f.string({ required: true }) },
      outputDto: "PublicIssue",
      cardinality: "paged",
      pagination: { style: "cursor", defaultPageSize: 50, maxPageSize: 100 },
      defaultWhere: e.and(e.not(e.field<boolean>("isDraft")), e.isNull(e.field("archivedAt")), e.neq(e.field("state", "group"), e.lit("triage"))),
      transport: { http: { method: "GET", path: "/api/public/anchor/{anchor}/issues" } },
    }),

    changes: op.stream({
      auth: { kind: "authenticated" },
      topics: ["Issue", "IssueComment", "Cycle", "Module"],
      outputDto: "WebhookDelivery",
      delivery: "sse",
    }),
  },

  async: {
    events: {
      "project.changed": asyncDsl.event({ version: 1, outbox: true, externalWebhook: true, payload: { projectId: f.ref("Project", { required: true }) } }),
      "issue.changed": asyncDsl.event({
        version: 1,
        outbox: true,
        externalWebhook: true,
        payload: { issueId: f.ref("Issue", { required: true }), projectId: f.ref("Project", { required: true }) },
      }),
    },
    jobs: {
      deliverWebhooks: asyncDsl.job({
        description: "Five attempts; after the last one Plane switches the webhook off and mails whoever created it.",
        payload: { event: f.string({ required: true }), action: f.string({ required: true }), recordId: f.field(t.uuid(), { required: true }) },
        retry: { maxAttempts: 5, initialDelaySeconds: 600, backoff: "exponential", deadLetter: true },
        steps: [
          {
            kind: "callHook",
            hook: "deliverWebhooks",
            input: { event: e.input("event"), action: e.input("action"), recordId: e.input("recordId") },
          },
        ],
      }),
      exportIssues: asyncDsl.job({
        payload: { projectId: f.ref("Project", { required: true }), format: f.string({ required: true }) },
        retry: { maxAttempts: 3, initialDelaySeconds: 60, backoff: "exponential" },
        timeoutSeconds: 900,
        steps: [{ kind: "callHook", hook: "exportIssues", input: { projectId: e.input("projectId"), format: e.input("format") }, outputAs: "export" }],
      }),
      autoArchiveIssues: asyncDsl.job({
        payload: {},
        retry: { maxAttempts: 3, initialDelaySeconds: 300, backoff: "linear" },
        steps: [{ kind: "callHook", hook: "autoArchiveIssues", input: {} }],
      }),
      autoCloseIssues: asyncDsl.job({
        payload: {},
        retry: { maxAttempts: 3, initialDelaySeconds: 300, backoff: "linear" },
        steps: [{ kind: "callHook", hook: "autoCloseIssues", input: {} }],
      }),
      wakeSnoozedIntake: asyncDsl.job({
        payload: {},
        retry: { maxAttempts: 3, initialDelaySeconds: 30, backoff: "fixed" },
        steps: [{ kind: "callHook", hook: "wakeSnoozedIntake", input: {} }],
      }),
    },
    schedules: {
      dailyArchive: asyncDsl.schedule({ cron: "0 0 * * *", scope: "global", job: "autoArchiveIssues", enabledByDefault: true }),
      dailyClose: asyncDsl.schedule({ cron: "0 0 * * *", scope: "global", job: "autoCloseIssues", enabledByDefault: true }),
      wakeIntake: asyncDsl.schedule({ cron: "*/5 * * * *", scope: "global", job: "wakeSnoozedIntake", enabledByDefault: true }),
    },
  },

  ui: {
    defaultRoute: "issues",
    routes: ui.routes,
    navigation: [
      { items: ui.nav.slice(0, 7) },
      { label: "Settings", items: ui.nav.slice(7) },
    ],
    views: ui.views,
    enableNotifications: true,
  },
});
