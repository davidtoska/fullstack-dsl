import { asyncDsl, defineCompactApp, defineEnum, defineHook, defineStruct, dto, e, f, op, t, view } from "../../toolkit/index.ts";

/**
 * Cal.com in the compact form: the application of `app.ts`, with the same
 * tables, API, roles and row rules.
 *
 * The back office (event types, bookings, schedules, teams, workflows) follows
 * from what each entity says about itself. The product itself does not: the
 * public booking page, finding a free slot, booking, cancelling by link and
 * the payment webhook are written under `extend` as they are in `app.ts`.
 *
 * The places where the format cannot say what Cal.com does are marked `GAP`,
 * as in `app.ts`, which lists them in full.
 */

const minutes = (label: string, fallback?: number) =>
  f.field(t.duration({ unit: "minutes", min: 0 }), { label, required: true, default: fallback ?? 0 });

// ---------------------------------------------------------------------------
// Enums
// ---------------------------------------------------------------------------

const MembershipRole = defineEnum([
  { value: "MEMBER", label: "Member", tone: "neutral" },
  { value: "ADMIN", label: "Admin", tone: "info" },
  { value: "OWNER", label: "Owner", tone: "danger" },
]);

const SchedulingType = defineEnum([
  { value: "ROUND_ROBIN", label: "Round robin", description: "One of the hosts, chosen by priority and weight" },
  { value: "COLLECTIVE", label: "Collective", description: "All fixed hosts must be free" },
  { value: "MANAGED", label: "Managed", description: "A team template copied to each member" },
]);

const PeriodType = defineEnum([
  { value: "UNLIMITED", label: "Any time" },
  { value: "ROLLING", label: "Within a number of days" },
  { value: "ROLLING_WINDOW", label: "Within a rolling window" },
  { value: "RANGE", label: "Within a date range" },
]);

const CancellationReasonRule = defineEnum([
  { value: "MANDATORY_BOTH", label: "Host and attendee must give one" },
  { value: "MANDATORY_HOST_ONLY", label: "Host must give one" },
  { value: "MANDATORY_ATTENDEE_ONLY", label: "Attendee must give one" },
  { value: "OPTIONAL_BOTH", label: "Optional" },
]);

const PaymentOption = defineEnum([
  { value: "ON_BOOKING", label: "Charged on booking" },
  { value: "HOLD", label: "Card held for a no-show fee" },
]);

const AppCategory = defineEnum(
  ["calendar", "messaging", "other", "payment", "video", "web3", "automation", "analytics", "conferencing", "crm"].map((value) => ({ value, label: value })),
);

const TimeUnit = defineEnum([
  { value: "DAY", label: "Days" },
  { value: "HOUR", label: "Hours" },
  { value: "MINUTE", label: "Minutes" },
]);

const WebhookTrigger = defineEnum(
  [
    "BOOKING_CREATED",
    "BOOKING_PAYMENT_INITIATED",
    "BOOKING_PAID",
    "BOOKING_RESCHEDULED",
    "BOOKING_REQUESTED",
    "BOOKING_CANCELLED",
    "BOOKING_REJECTED",
    "BOOKING_NO_SHOW_UPDATED",
    "MEETING_STARTED",
    "MEETING_ENDED",
    "RECORDING_READY",
    "OOO_CREATED",
  ].map((value) => ({ value, label: value })),
);

const WorkflowTrigger = defineEnum(
  ["BEFORE_EVENT", "AFTER_EVENT", "NEW_EVENT", "EVENT_CANCELLED", "RESCHEDULE_EVENT", "BOOKING_REQUESTED", "BOOKING_REJECTED", "BOOKING_PAID", "BOOKING_NO_SHOW_UPDATED"].map(
    (value) => ({ value, label: value }),
  ),
);

const WorkflowAction = defineEnum(
  ["EMAIL_HOST", "EMAIL_ATTENDEE", "EMAIL_ADDRESS", "SMS_ATTENDEE", "SMS_NUMBER", "WHATSAPP_ATTENDEE", "WHATSAPP_NUMBER"].map((value) => ({ value, label: value })),
);

const WorkflowTemplate = defineEnum(["REMINDER", "CUSTOM", "CANCELLED", "RESCHEDULED", "COMPLETED", "RATING"].map((value) => ({ value, label: value })));

// ---------------------------------------------------------------------------
// Structured values Cal.com keeps as JSON
// ---------------------------------------------------------------------------

const EventLocation = defineStruct({
  type: f.string({ required: true }),
  address: f.string(),
  link: f.url(),
  displayLocationPublicly: f.bool(),
  hostPhoneNumber: f.string(),
  customLabel: f.string(),
});

/** One question on an event type's booking form. GAP 5: the answers cannot be held to it. */
const BookingField = defineStruct({
  name: f.string({ required: true }),
  type: f.string({ required: true, pattern: "^(name|text|textarea|number|email|phone|address|multiemail|select|multiselect|checkbox|radio|radioInput|boolean|url)$" }),
  label: f.string(),
  placeholder: f.string(),
  required: f.bool({ required: true, default: false }),
  options: f.json(),
  hidden: f.bool(),
  editable: f.string({ pattern: "^(system|system-but-optional|system-but-hidden|user|user-readonly)$" }),
});

const IntervalLimits = defineStruct({
  PER_DAY: f.int({ min: 0 }),
  PER_WEEK: f.int({ min: 0 }),
  PER_MONTH: f.int({ min: 0 }),
  PER_YEAR: f.int({ min: 0 }),
});

const RecurringEvent = defineStruct({
  freq: f.int({ min: 0, max: 6, required: true }),
  interval: f.int({ min: 1, required: true }),
  count: f.int({ min: 1, required: true }),
  until: f.datetime(),
  tzid: f.string(),
});

const toUser = (label: string, opts: { nullable?: boolean; required?: boolean; immutable?: boolean; onDelete?: "cascade" | "setNull" | "restrict" } = {}) =>
  f.ref("User", { label, filterable: true, onDelete: "cascade", ...opts });
const toTeam = (label = "Team") => f.ref("Team", { label, nullable: true, filterable: true, onDelete: "cascade" });

/** "This row's user is me." GAP 3: written out in every rule, because the `own` scope compares the account id itself. */
const mine = (relation = "user") => e.eq(e.field(relation, "identityId"), e.ctx.actorId);

export const calcomCompact = defineCompactApp({
  app: {
    id: "calcom",
    name: "Cal.com",
    version: "0.1.0",
    description: "Cal.com's scheduling, modelled from its source to see how much of it this format can hold.",
  },
  i18n: { defaultLocale: "en", supportedLocales: ["en"], defaultTimezone: "Europe/London" },
  // One installation, many users, no tenant column: rows belong to a user or a team.
  tenancy: "single",
  auth: [
    { kind: "sessionCookie", cookieName: "next-auth.session-token", ttlMinutes: 43200, sameSite: "lax" },
    { kind: "apiKey", prefix: "cal_", scopedPermissions: false },
    { kind: "oidc", providerName: "google", allowJitProvisioning: true },
  ],
  security: { passwordPolicy: { minLength: 7 }, audit: { enabled: true }, defaultRateLimit: { requestsPerMinute: 120 } },
  enums: { MembershipRole, SchedulingType, PeriodType, CancellationReasonRule, PaymentOption, AppCategory, TimeUnit, WebhookTrigger, WorkflowTrigger, WorkflowAction, WorkflowTemplate },
  structs: { EventLocation, BookingField, IntervalLimits, RecurringEvent },

  entities: {
    /**
     * GAP 3. Cal.com's `users` table. Who is signed in lives outside the
     * specification, so this is an ordinary entity with one field, `identityId`,
     * holding the id of the account it stands for.
     */
    User: {
      label: "User",
      pluralLabel: "Users",
      traits: ["timestamps"],
      displayField: "name",
      fields: {
        identityId: f.field(t.uuid(), { label: "Account", required: true, immutable: true, unique: true }),
        username: f.slug({ label: "Username", maxLength: 80, nullable: true, unique: true, sortable: true, searchable: true }),
        name: f.string({ label: "Name", maxLength: 255, sortable: true, searchable: true }),
        email: f.email({ label: "Email", required: true, unique: true, privacy: "pii" }),
        timeZone: f.string({ label: "Time zone", maxLength: 64, required: true, default: "Europe/London" }),
        weekStart: f.string({ label: "Week starts on", maxLength: 16, required: true, default: "Sunday" }),
        bufferTime: minutes("Buffer between meetings"),
        timeFormat: f.int({ label: "Clock", min: 12, max: 24, default: 12 }),
        locale: f.string({ label: "Language", maxLength: 16 }),
        defaultScheduleId: f.ref("Schedule", { label: "Default schedule", nullable: true, onDelete: "setNull" }),
        allowDynamicBooking: f.bool({ label: "May be booked together with others", required: true, default: true }),
        locked: f.bool({ label: "Locked", required: true, default: false, filterable: true }),
      },
      relations: {
        defaultSchedule: { kind: "belongsTo", target: "Schedule", foreignKey: "defaultScheduleId" },
        schedules: { kind: "hasMany", target: "Schedule", foreignKey: "userId", ownedByParent: true },
        eventTypes: { kind: "hasMany", target: "EventType", foreignKey: "userId" },
        memberships: { kind: "hasMany", target: "Membership", foreignKey: "userId", ownedByParent: true },
      },
      access: { read: true, manage: { sensitive: true }, write: "User.manage" },
      // A user changes their own row; an admin any.
      rules: [{ on: ["update", "delete"], rule: e.or(e.ctx.isTenantAdmin, e.eq(e.field("identityId"), e.ctx.actorId)) }],
      list: ["name", "username", "email", "timeZone", "locked"],
      filters: ["locked"],
      sort: { field: "name", direction: "asc" },
      subtitle: "username",
      detail: ["email", "timeZone", "weekStart", "defaultScheduleId", "bufferTime", "locked"],
      form: ["name", "username", "email", "identityId", "timeZone", "weekStart", "timeFormat", "locale", "defaultScheduleId", "bufferTime", "allowDynamicBooking", "locked"],
      related: [{ relation: "eventTypes", title: "Event types", columns: ["title", "slug", "length"] }],
    },

    Team: {
      label: "Team",
      pluralLabel: "Teams",
      traits: ["timestamps"],
      displayField: "name",
      fields: {
        name: f.string({ label: "Name", maxLength: 255, required: true, sortable: true, searchable: true }),
        slug: f.slug({ label: "Address", nullable: true, sortable: true }),
        bio: f.text({ label: "About" }),
        // An organization is a team with this set; its sub-teams point at it.
        isOrganization: f.bool({ label: "Organization", required: true, default: false, filterable: true }),
        parentId: f.ref("Team", { label: "Organization", nullable: true, onDelete: "cascade", filterable: true }),
        isPrivate: f.bool({ label: "Members hidden from each other", required: true, default: false }),
        hideBranding: f.bool({ label: "Hide branding", required: true, default: false }),
        timeZone: f.string({ label: "Time zone", maxLength: 64, required: true, default: "Europe/London" }),
        bookingLimits: f.struct("IntervalLimits", { label: "Booking limits", nullable: true }),
      },
      relations: {
        parent: { kind: "belongsTo", target: "Team", foreignKey: "parentId" },
        members: { kind: "hasMany", target: "Membership", foreignKey: "teamId", ownedByParent: true },
        eventTypes: { kind: "hasMany", target: "EventType", foreignKey: "teamId" },
      },
      indexes: [{ fields: ["slug", "parentId"], unique: true }],
      access: { read: true, manage: { description: "Manage teams and their members" }, write: "Team.manage", delete: "Team.manage" },
      rules: [
        {
          // The one membership rule that can be written: the memberships hang directly on the team.
          on: ["read"],
          rule: e.or(e.ctx.isTenantAdmin, e.exists("members", e.and(e.eq(e.field("user", "identityId"), e.ctx.actorId), e.field<boolean>("accepted")))),
        },
        {
          on: ["update", "delete"],
          rule: e.or(
            e.ctx.isTenantAdmin,
            e.exists(
              "members",
              e.and(e.eq(e.field("user", "identityId"), e.ctx.actorId), e.field<boolean>("accepted"), e.inList(e.field("role"), e.list(["ADMIN", "OWNER"]))),
            ),
          ),
        },
      ],
      list: ["name", "slug", "isOrganization", "parentId"],
      filters: ["isOrganization", "parentId"],
      sort: { field: "name", direction: "asc" },
      subtitle: "slug",
      detail: ["parentId", "isOrganization", "isPrivate", "timeZone", "bio"],
      form: ["name", "slug", "parentId", "isOrganization", "isPrivate", "hideBranding", "timeZone", "bio"],
      related: [
        { relation: "members", title: "Members", columns: ["userId", "role", "accepted"] },
        { relation: "eventTypes", title: "Event types", columns: ["title", "slug", "length"] },
      ],
    },

    Membership: {
      label: "Membership",
      pluralLabel: "Memberships",
      traits: ["timestamps"],
      displayField: "role",
      fields: {
        teamId: f.ref("Team", { label: "Team", required: true, immutable: true, onDelete: "cascade", filterable: true }),
        userId: toUser("User", { required: true, immutable: true }),
        role: f.enum("MembershipRole", { label: "Role", required: true, default: "MEMBER", filterable: true }),
        accepted: f.bool({ label: "Accepted", required: true, default: false, filterable: true }),
      },
      relations: {
        team: { kind: "belongsTo", target: "Team", foreignKey: "teamId" },
        user: { kind: "belongsTo", target: "User", foreignKey: "userId" },
      },
      indexes: [{ fields: ["userId", "teamId"], unique: true }],
      access: { read: "Team.read", write: "Team.manage", delete: "Team.manage" },
      rules: [
        // A member sees their own membership; who else is in the team is GAP 2 again.
        { on: ["read"], rule: e.or(e.ctx.isTenantAdmin, mine()) },
        { on: ["update", "delete"], rule: e.ctx.isTenantAdmin },
      ],
      list: ["userId", "teamId", "role", "accepted"],
      filters: ["teamId", "role", "accepted"],
      detail: ["teamId", "userId", "accepted"],
      form: ["teamId", "userId", "role", "accepted"],
      menu: false,
    },

    Schedule: {
      label: "Schedule",
      pluralLabel: "Schedules",
      traits: ["timestamps"],
      displayField: "name",
      fields: {
        userId: toUser("User", { required: true, immutable: true }),
        name: f.string({ label: "Name", maxLength: 255, required: true, sortable: true }),
        // The weekly hours below are wall-clock times in this zone.
        timeZone: f.string({ label: "Time zone", maxLength: 64 }),
      },
      relations: {
        user: { kind: "belongsTo", target: "User", foreignKey: "userId" },
        availability: { kind: "hasMany", target: "Availability", foreignKey: "scheduleId", ownedByParent: true },
      },
      // Working hours and time off are guarded by the same permission.
      access: { manage: { description: "Manage schedules, working hours and time off" }, read: "Schedule.manage", write: "Schedule.manage", delete: "Schedule.manage" },
      rules: [{ on: ["read", "update", "delete"], rule: e.or(e.ctx.isTenantAdmin, mine()) }],
      path: "/availability",
      list: ["name", "timeZone", "userId"],
      detail: ["userId", "timeZone"],
      form: ["name", "userId", "timeZone"],
      related: [{ relation: "availability", title: "Working hours", columns: ["startTime", "endTime", "date"] }],
    },

    Availability: {
      label: "Working hours",
      pluralLabel: "Working hours",
      traits: ["timestamps"],
      displayField: "startTime",
      fields: {
        scheduleId: f.ref("Schedule", { label: "Schedule", required: true, immutable: true, onDelete: "cascade", filterable: true }),
        // 0 is Sunday. An int[] column in Cal.com.
        days: f.list(t.int({ min: 0, max: 6 }), { label: "Weekdays", required: true, uniqueItems: true, maxItems: 7 }),
        startTime: f.field(t.time(), { label: "From", required: true }),
        endTime: f.field(t.time(), { label: "To", required: true }),
        // With a date this row replaces the weekly hours for that one day.
        date: f.date({ label: "Only on", nullable: true }),
      },
      relations: { schedule: { kind: "belongsTo", target: "Schedule", foreignKey: "scheduleId" } },
      invariants: [
        { code: "HOURS_ORDER", rule: e.lt(e.field<string>("startTime"), e.field<string>("endTime")), message: "The end must be after the start.", targetField: "endTime" },
      ],
      access: { read: "Schedule.manage", write: "Schedule.manage", delete: "Schedule.manage" },
      // Ownership through the parent: these have no user of their own.
      rules: [{ on: ["read", "update", "delete"], rule: e.or(e.ctx.isTenantAdmin, e.eq(e.field("schedule", "user", "identityId"), e.ctx.actorId)) }],
      resource: "availability",
      path: "/working-hours",
      list: ["startTime", "endTime", "date", "scheduleId"],
      filters: ["scheduleId"],
      detail: ["scheduleId", "days", "endTime", "date"],
      form: ["scheduleId", "days", "startTime", "endTime", "date"],
      menu: false,
    },

    EventType: {
      label: "Event type",
      pluralLabel: "Event types",
      traits: ["timestamps"],
      displayField: "title",
      fields: {
        title: f.string({ label: "Title", maxLength: 255, required: true, sortable: true, searchable: true }),
        slug: f.slug({ label: "Address", required: true, sortable: true, searchable: true }),
        description: f.text({ label: "Description", richFormat: "markdown" }),
        length: f.field(t.duration({ unit: "minutes", min: 1 }), { label: "Length", required: true, sortable: true }),
        hidden: f.bool({ label: "Hidden", required: true, default: false, filterable: true }),
        position: f.int({ label: "Position", required: true, default: 0, sortable: true }),
        // Exactly one of these two owns the event type.
        userId: toUser("Owner", { nullable: true }),
        teamId: toTeam(),
        parentId: f.ref("EventType", { label: "Managed by", nullable: true, onDelete: "cascade" }),
        scheduleId: f.ref("Schedule", { label: "Schedule", nullable: true, onDelete: "setNull" }),
        schedulingType: f.enum("SchedulingType", { label: "Hosts", nullable: true, filterable: true }),
        periodType: f.enum("PeriodType", { label: "Bookable", required: true, default: "UNLIMITED" }),
        periodDays: f.int({ label: "Days ahead", min: 0, nullable: true }),
        periodStartDate: f.datetime({ label: "From", nullable: true }),
        periodEndDate: f.datetime({ label: "Until", nullable: true }),
        periodCountCalendarDays: f.bool({ label: "Count calendar days", nullable: true }),
        minimumBookingNotice: minutes("Notice needed", 120),
        beforeEventBuffer: minutes("Buffer before"),
        afterEventBuffer: minutes("Buffer after"),
        slotInterval: f.field(t.duration({ unit: "minutes", min: 1 }), { label: "Slot interval", nullable: true }),
        seatsPerTimeSlot: f.int({ label: "Seats", min: 1, nullable: true }),
        requiresConfirmation: f.bool({ label: "Needs confirmation", required: true, default: false }),
        requiresConfirmationWillBlockSlot: f.bool({ label: "A pending booking blocks the slot", required: true, default: false }),
        requiresBookerEmailVerification: f.bool({ label: "Booker must verify email", required: true, default: false }),
        disableGuests: f.bool({ label: "No guests", required: true, default: false }),
        disableCancelling: f.bool({ label: "Cannot be cancelled", required: true, default: false }),
        disableRescheduling: f.bool({ label: "Cannot be rescheduled", required: true, default: false }),
        maxActiveBookingsPerBooker: f.int({ label: "Open bookings per booker", min: 1, nullable: true }),
        requiresCancellationReason: f.enum("CancellationReasonRule", { label: "Cancellation reason", required: true, default: "MANDATORY_HOST_ONLY" }),
        timeZone: f.string({ label: "Time zone", maxLength: 64 }),
        locations: f.list(t.struct("EventLocation"), { label: "Where" }),
        bookingFields: f.list(t.struct("BookingField"), { label: "Booking questions" }),
        recurringEvent: f.struct("RecurringEvent", { label: "Repeats", nullable: true }),
        bookingLimits: f.struct("IntervalLimits", { label: "Booking limits", nullable: true }),
        durationLimits: f.struct("IntervalLimits", { label: "Duration limits", nullable: true }),
        // Prices live here, per payment app: { apps: { stripe: { price, currency, paymentOption } } }.
        metadata: f.json({ label: "Metadata" }),
      },
      relations: {
        user: { kind: "belongsTo", target: "User", foreignKey: "userId" },
        team: { kind: "belongsTo", target: "Team", foreignKey: "teamId" },
        parent: { kind: "belongsTo", target: "EventType", foreignKey: "parentId" },
        schedule: { kind: "belongsTo", target: "Schedule", foreignKey: "scheduleId" },
        hosts: { kind: "hasMany", target: "Host", foreignKey: "eventTypeId", ownedByParent: true },
        bookings: { kind: "hasMany", target: "Booking", foreignKey: "eventTypeId" },
      },
      invariants: [
        {
          code: "ONE_OWNER",
          rule: e.neq(e.isNull(e.field("userId")), e.isNull(e.field("teamId"))),
          message: "An event type belongs to a user or to a team, not both.",
        },
        {
          code: "PERIOD_RANGE",
          rule: e.or(e.neq(e.field("periodType"), e.lit("RANGE")), e.and(e.isNotNull(e.field("periodStartDate")), e.isNotNull(e.field("periodEndDate")))),
          message: "A date range needs both dates.",
          targetField: "periodEndDate",
        },
      ],
      indexes: [
        { fields: ["userId", "slug"], unique: true },
        { fields: ["teamId", "slug"], unique: true },
      ],
      access: { read: true, write: true, delete: "EventType.write" },
      // GAP 2: "or it is a team event type and I am an admin or owner of that team" has no place to go.
      // Team event types are therefore left to instance admins here.
      rules: [{ on: ["read", "update", "delete"], rule: e.or(e.ctx.isTenantAdmin, mine()) }],
      list: ["title", "slug", "length", "hidden", "schedulingType", "userId", "teamId"],
      filters: ["hidden", "schedulingType", "userId", "teamId"],
      sort: { field: "position", direction: "asc" },
      subtitle: "slug",
      detail: ["userId", "teamId", "scheduleId", "length", "minimumBookingNotice", "beforeEventBuffer", "afterEventBuffer", "requiresConfirmation", "seatsPerTimeSlot", "description"],
      form: [
        "title",
        "slug",
        "length",
        "userId",
        "teamId",
        "scheduleId",
        "schedulingType",
        "periodType",
        "periodDays",
        "minimumBookingNotice",
        "beforeEventBuffer",
        "afterEventBuffer",
        "slotInterval",
        "seatsPerTimeSlot",
        "hidden",
        "requiresConfirmation",
        "disableGuests",
        "disableCancelling",
        "disableRescheduling",
        // GAP 5: the questions of the booking form, and where the meeting is held, are lists of structures.
        "locations",
        "bookingFields",
        "description",
      ],
      related: [{ relation: "bookings", title: "Bookings", columns: ["title", "startTime", "status"] }],
    },

    /** Who hosts a team event type. The key is the pair, as in Cal.com. */
    Host: {
      label: "Host",
      pluralLabel: "Hosts",
      primaryKey: { kind: "composite", fields: ["userId", "eventTypeId"] },
      displayField: "userId",
      fields: {
        userId: toUser("User", { required: true, immutable: true }),
        eventTypeId: f.ref("EventType", { label: "Event type", required: true, immutable: true, onDelete: "cascade", filterable: true }),
        isFixed: f.bool({ label: "Always attends", required: true, default: false }),
        priority: f.int({ label: "Priority", nullable: true }),
        weight: f.int({ label: "Weight", nullable: true }),
        scheduleId: f.ref("Schedule", { label: "Schedule", nullable: true, onDelete: "setNull" }),
      },
      relations: {
        user: { kind: "belongsTo", target: "User", foreignKey: "userId" },
        eventType: { kind: "belongsTo", target: "EventType", foreignKey: "eventTypeId" },
      },
      access: { read: "EventType.read", write: "EventType.write", delete: "EventType.write" },
    },

    Booking: {
      label: "Booking",
      pluralLabel: "Bookings",
      traits: ["timestamps", "auditable"],
      displayField: "title",
      fields: {
        uid: f.string({ label: "Reference", maxLength: 64, required: true, immutable: true, unique: true, searchable: true }),
        // The organizer. Deleting a user deletes their bookings.
        userId: toUser("Host", { nullable: true }),
        // Empty for a dynamic group booking (/alice+bob), which has no event type row at all.
        eventTypeId: f.ref("EventType", { label: "Event type", nullable: true, onDelete: "setNull", filterable: true }),
        title: f.string({ label: "Title", maxLength: 500, required: true, searchable: true }),
        description: f.text({ label: "Notes" }),
        startTime: f.datetime({ label: "Starts", required: true, sortable: true, timezoneAware: true }),
        endTime: f.datetime({ label: "Ends", required: true, sortable: true, timezoneAware: true }),
        location: f.string({ label: "Where", maxLength: 1000 }),
        paid: f.bool({ label: "Paid", required: true, default: false, readOnly: true }),
        cancellationReason: f.string({ label: "Cancellation reason", maxLength: 1000, readOnly: true }),
        rejectionReason: f.string({ label: "Rejection reason", maxLength: 1000, readOnly: true }),
        cancelledBy: f.email({ label: "Cancelled by", nullable: true, readOnly: true }),
        rescheduled: f.bool({ label: "Rescheduled", nullable: true, readOnly: true }),
        // The uid of the booking this one replaces.
        fromReschedule: f.string({ label: "Replaces", maxLength: 64, readOnly: true }),
        // Every occurrence of a recurring meeting is a booking of its own, tied together by this.
        recurringEventId: f.string({ label: "Series", maxLength: 64, readOnly: true }),
        iCalUID: f.string({ label: "iCal UID", maxLength: 255, readOnly: true }),
        iCalSequence: f.int({ label: "iCal sequence", required: true, default: 0, readOnly: true }),
        noShowHost: f.bool({ label: "Host did not show", nullable: true }),
        rating: f.int({ label: "Rating", min: 1, max: 5, nullable: true }),
        // GAP 5: name, email, guests, and one answer per booking question of the event type.
        responses: f.json({ label: "Answers", privacy: "pii" }),
        metadata: f.json({ label: "Metadata" }),
      },
      relations: {
        user: { kind: "belongsTo", target: "User", foreignKey: "userId" },
        eventType: { kind: "belongsTo", target: "EventType", foreignKey: "eventTypeId" },
        attendees: { kind: "hasMany", target: "Attendee", foreignKey: "bookingId", ownedByParent: true },
        references: { kind: "hasMany", target: "BookingReference", foreignKey: "bookingId", ownedByParent: true },
        payments: { kind: "hasMany", target: "Payment", foreignKey: "bookingId", ownedByParent: true },
      },
      invariants: [{ code: "BOOKING_TIMES", rule: e.lt(e.field<string>("startTime"), e.field<string>("endTime")), message: "A booking must end after it starts.", targetField: "endTime" }],
      indexes: [
        // Cal.com's own last line of defence against double booking: a unique key derived from start,
        // end and host, kept only while the booking is accepted. Overlap as such is GAP 1.
        { name: "one_accepted_booking_per_slot", fields: ["userId", "startTime", "endTime"], unique: true, where: e.eq(e.field("status"), e.lit("accepted")) },
        { fields: ["startTime", "endTime", "status"] },
        { fields: ["userId", "status", "startTime"] },
        { fields: ["eventTypeId", "status"] },
      ],
      // Nobody types a booking in; it is made through the public booking page. There is no "write".
      access: { read: true, manage: { description: "Confirm, reject and cancel bookings" } },
      // The host; in Cal.com also the admins of the event type's team, and every host of a collective event.
      rules: [{ on: ["read", "update", "transition"], rule: e.or(e.ctx.isTenantAdmin, mine()) }],
      lifecycle: {
        // GAP 4: the schema's default. A booking that needs confirmation, or payment, starts as pending instead.
        initial: "accepted",
        states: {
          pending: { label: "Pending", tone: "warning" },
          awaiting_host: { label: "Awaiting host", tone: "info" },
          accepted: { label: "Accepted", tone: "success" },
          cancelled: { label: "Cancelled", tone: "neutral", readOnlyRecord: true },
          rejected: { label: "Rejected", tone: "danger", terminal: true, readOnlyRecord: true },
        },
        transitions: {
          confirm: {
            label: "Confirm",
            from: "pending",
            to: "accepted",
            permission: "manage",
            tone: "success",
            effects: [
              { kind: "callHook", hook: "createCalendarEvents", input: { bookingId: e.field("id") } },
              // GAP 7: for a recurring booking Cal.com confirms every pending occurrence of the series here.
              { kind: "emitEvent", event: "booking.created", payload: { bookingId: e.field("id") } },
            ],
          },
          reject: {
            label: "Reject",
            from: "pending",
            to: "rejected",
            permission: "manage",
            tone: "danger",
            input: { rejectionReason: f.string({ label: "Reason", maxLength: 1000 }) },
            effects: [
              { kind: "setFields", target: "self", values: { rejectionReason: e.input("rejectionReason") } },
              { kind: "callHook", hook: "refundPayment", input: { bookingId: e.field("id") } },
              { kind: "emitEvent", event: "booking.rejected", payload: { bookingId: e.field("id") } },
            ],
          },
          cancel: {
            label: "Cancel",
            from: ["accepted", "pending", "awaiting_host"],
            to: "cancelled",
            permission: "manage",
            tone: "danger",
            input: { cancellationReason: f.string({ label: "Reason", maxLength: 1000, required: true }) },
            guard: e.and(e.gt(e.field<string>("endTime"), e.ctx.now), e.not(e.coalesce(e.field<boolean>("eventType", "disableCancelling"), e.lit(false)))),
            guardMessage: "This booking has ended, or its event type does not allow cancelling.",
            confirm: "Cancel this booking and tell the attendees?",
            effects: [
              {
                kind: "setFields",
                target: "self",
                values: { cancellationReason: e.input("cancellationReason"), iCalSequence: e.add(e.field<number>("iCalSequence"), e.lit(1)) },
              },
              { kind: "callHook", hook: "removeCalendarEvents", input: { bookingId: e.field("id") } },
              { kind: "callHook", hook: "refundPayment", input: { bookingId: e.field("id") } },
              { kind: "emitEvent", event: "booking.cancelled", payload: { bookingId: e.field("id") } },
            ],
          },
          reopen: {
            // A seat taken on a seated booking that had been cancelled brings it back.
            label: "Reopen",
            from: "cancelled",
            to: "accepted",
            permission: "manage",
            guard: e.isNotNull(e.field("eventType", "seatsPerTimeSlot")),
            guardMessage: "Only a booking with seats can be reopened.",
          },
        },
      },
      afterSave: [{ kind: "emitEvent", event: "booking.noShowUpdated", payload: { bookingId: e.field("id") } }],
      list: ["title", "startTime", "endTime", "status", "eventTypeId", "userId"],
      filters: ["status", "eventTypeId", "userId"],
      sort: { field: "startTime", direction: "desc" },
      subtitle: "uid",
      detail: ["eventTypeId", "userId", "startTime", "endTime", "location", "paid", "description", "cancellationReason", "rejectionReason", "fromReschedule"],
      related: [{ relation: "attendees", title: "Attendees", columns: ["name", "email", "timeZone", "noShow"] }],
    },

    Attendee: {
      label: "Attendee",
      pluralLabel: "Attendees",
      traits: ["timestamps"],
      displayField: "name",
      fields: {
        bookingId: f.ref("Booking", { label: "Booking", required: true, immutable: true, onDelete: "cascade", filterable: true }),
        email: f.email({ label: "Email", required: true, privacy: "pii" }),
        name: f.string({ label: "Name", maxLength: 255, required: true }),
        timeZone: f.string({ label: "Time zone", maxLength: 64, required: true }),
        phoneNumber: f.string({ label: "Phone", maxLength: 32, privacy: "pii" }),
        locale: f.string({ label: "Language", maxLength: 16, default: "en" }),
        noShow: f.bool({ label: "Did not show", nullable: true }),
      },
      relations: { booking: { kind: "belongsTo", target: "Booking", foreignKey: "bookingId" } },
      access: { read: "Booking.read", write: "Booking.manage" },
      rules: [{ on: ["read", "update"], rule: e.or(e.ctx.isTenantAdmin, e.eq(e.field("booking", "user", "identityId"), e.ctx.actorId)) }],
      list: ["name", "email", "timeZone", "bookingId"],
      filters: ["bookingId"],
      detail: ["bookingId", "email", "timeZone", "phoneNumber", "noShow"],
      // An attendee comes with the booking; afterwards only the no-show mark is changed.
      form: ["noShow"],
      create: false,
      menu: false,
    },

    /** The event a booking became in somebody's calendar or video service. */
    BookingReference: {
      label: "Calendar entry",
      pluralLabel: "Calendar entries",
      traits: ["timestamps"],
      displayField: "type",
      fields: {
        bookingId: f.ref("Booking", { label: "Booking", required: true, immutable: true, onDelete: "cascade", filterable: true }),
        type: f.string({ label: "Service", maxLength: 64, required: true }),
        uid: f.string({ label: "Their id", maxLength: 255, required: true }),
        meetingUrl: f.url({ label: "Meeting link", nullable: true }),
        meetingPassword: f.string({ label: "Meeting password", maxLength: 255, privacy: "secret", writeOnly: true }),
        credentialId: f.ref("Credential", { label: "Connection", nullable: true, onDelete: "setNull" }),
        deleted: f.bool({ label: "Removed", nullable: true }),
      },
      relations: { booking: { kind: "belongsTo", target: "Booking", foreignKey: "bookingId" } },
    },

    /** An installable integration. Keyed by its slug, which other tables point at. */
    App: {
      label: "App",
      pluralLabel: "Apps",
      primaryKey: { kind: "natural", field: "slug" },
      displayField: "slug",
      fields: {
        slug: f.slug({ label: "App", required: true, immutable: true }),
        dirName: f.string({ label: "Directory", maxLength: 255, required: true, unique: true }),
        categories: f.list(t.enum("AppCategory"), { label: "Categories" }),
        enabled: f.bool({ label: "Enabled", required: true, default: false, filterable: true }),
        keys: f.json({ label: "Keys", privacy: "secret", writeOnly: true }),
      },
      access: { read: true, manage: { sensitive: true }, write: "App.manage" },
      list: ["slug", "dirName", "enabled"],
      filters: ["enabled"],
      detail: ["dirName", "enabled", "categories"],
      form: ["slug", "dirName", "enabled", "categories"],
    },

    Credential: {
      label: "Connection",
      pluralLabel: "Connections",
      traits: ["timestamps"],
      displayField: "type",
      fields: {
        type: f.string({ label: "Service", maxLength: 64, required: true, immutable: true }),
        appId: f.ref("App", { label: "App", nullable: true, onDelete: "cascade", filterable: true }),
        userId: toUser("User", { nullable: true }),
        teamId: toTeam(),
        key: f.json({ label: "Tokens", required: true, privacy: "secret", writeOnly: true }),
        invalid: f.bool({ label: "Needs reconnecting", required: true, default: false, filterable: true }),
      },
      relations: {
        user: { kind: "belongsTo", target: "User", foreignKey: "userId" },
        team: { kind: "belongsTo", target: "Team", foreignKey: "teamId" },
        app: { kind: "belongsTo", target: "App", foreignKey: "appId" },
      },
      // Connected through the provider's own sign-in; there is nothing to type in, so no "write".
      access: { manage: { description: "Manage connections to calendars and other apps" }, read: "Credential.manage", delete: "Credential.manage" },
      rules: [{ on: ["read", "update", "delete"], rule: e.or(e.ctx.isTenantAdmin, mine()) }],
      path: "/connections",
      list: ["type", "appId", "userId", "invalid"],
      filters: ["invalid", "appId"],
      detail: ["appId", "userId", "teamId", "invalid"],
    },

    /** A calendar whose events make the user busy. */
    SelectedCalendar: {
      label: "Calendar to check",
      pluralLabel: "Calendars to check",
      traits: ["timestamps"],
      displayField: "externalId",
      fields: {
        userId: toUser("User", { required: true, immutable: true }),
        integration: f.string({ label: "Service", maxLength: 64, required: true }),
        externalId: f.string({ label: "Calendar", maxLength: 255, required: true }),
        credentialId: f.ref("Credential", { label: "Connection", nullable: true, onDelete: "cascade" }),
      },
      relations: { user: { kind: "belongsTo", target: "User", foreignKey: "userId" } },
      indexes: [{ fields: ["userId", "integration", "externalId"], unique: true }],
      access: { read: "Credential.manage", write: "Credential.manage", delete: "Credential.manage" },
      update: false,
    },

    Payment: {
      label: "Payment",
      pluralLabel: "Payments",
      traits: ["timestamps"],
      displayField: "uid",
      fields: {
        uid: f.string({ label: "Reference", maxLength: 64, required: true, immutable: true, unique: true }),
        externalId: f.string({ label: "Provider reference", maxLength: 255, required: true, immutable: true, unique: true }),
        appId: f.ref("App", { label: "Provider", nullable: true, onDelete: "cascade" }),
        bookingId: f.ref("Booking", { label: "Booking", required: true, immutable: true, onDelete: "cascade", filterable: true }),
        // Cal.com keeps amount, fee and currency as two integers and a string.
        amount: f.money({ label: "Amount", required: true, minMinor: 0 }),
        fee: f.money({ label: "Fee", required: true, minMinor: 0 }),
        success: f.bool({ label: "Paid", required: true, default: false }),
        refunded: f.bool({ label: "Refunded", required: true, default: false }),
        paymentOption: f.enum("PaymentOption", { label: "Kind", default: "ON_BOOKING" }),
        data: f.json({ label: "Provider data", required: true }),
      },
      relations: { booking: { kind: "belongsTo", target: "Booking", foreignKey: "bookingId" } },
      access: { read: "Booking.read" },
    },

    Webhook: {
      label: "Webhook",
      pluralLabel: "Webhooks",
      traits: ["timestamps"],
      displayField: "subscriberUrl",
      fields: {
        userId: toUser("User", { nullable: true }),
        teamId: toTeam(),
        eventTypeId: f.ref("EventType", { label: "Only for", nullable: true, onDelete: "cascade" }),
        subscriberUrl: f.url({ label: "Address", required: true }),
        // A Handlebars template; without one the body is { triggerEvent, createdAt, payload }.
        payloadTemplate: f.text({ label: "Payload template" }),
        active: f.bool({ label: "Active", required: true, default: true, filterable: true }),
        eventTriggers: f.list(t.enum("WebhookTrigger"), { label: "Sent on", required: true, minItems: 1, uniqueItems: true }),
        secret: f.string({ label: "Signing secret", maxLength: 255, privacy: "secret", writeOnly: true }),
      },
      relations: {
        user: { kind: "belongsTo", target: "User", foreignKey: "userId" },
        team: { kind: "belongsTo", target: "Team", foreignKey: "teamId" },
      },
      indexes: [{ fields: ["userId", "subscriberUrl"], unique: true }],
      access: { manage: true, read: "Webhook.manage", write: "Webhook.manage", delete: "Webhook.manage" },
      rules: [{ on: ["read", "update", "delete"], rule: e.or(e.ctx.isTenantAdmin, mine()) }],
      list: ["subscriberUrl", "active", "userId", "teamId"],
      filters: ["active"],
      detail: ["userId", "teamId", "eventTypeId", "active", "eventTriggers", "payloadTemplate"],
      form: ["subscriberUrl", "userId", "teamId", "eventTypeId", "active", "eventTriggers", "secret", "payloadTemplate"],
    },

    OutOfOfficeEntry: {
      label: "Out of office",
      pluralLabel: "Out of office",
      traits: ["timestamps"],
      displayField: "start",
      fields: {
        userId: toUser("User", { required: true, immutable: true }),
        start: f.datetime({ label: "From", required: true, sortable: true }),
        end: f.datetime({ label: "Until", required: true, sortable: true }),
        // Bookings are offered to this colleague meanwhile.
        toUserId: toUser("Redirect to", { nullable: true, onDelete: "setNull" }),
        notes: f.text({ label: "Note" }),
        showNotePublicly: f.bool({ label: "Show the note to bookers", required: true, default: false }),
      },
      relations: {
        user: { kind: "belongsTo", target: "User", foreignKey: "userId" },
        toUser: { kind: "belongsTo", target: "User", foreignKey: "toUserId" },
      },
      invariants: [{ code: "OOO_ORDER", rule: e.lte(e.field<string>("start"), e.field<string>("end")), message: "The end cannot be before the start.", targetField: "end" }],
      access: { read: "Schedule.manage", write: "Schedule.manage", delete: "Schedule.manage" },
      rules: [{ on: ["read", "update", "delete"], rule: e.or(e.ctx.isTenantAdmin, mine()) }],
      resource: "outOfOffice",
      list: ["start", "end", "userId", "toUserId"],
      detail: ["userId", "end", "toUserId", "notes", "showNotePublicly"],
      form: ["userId", "start", "end", "toUserId", "showNotePublicly", "notes"],
    },

    /** GAP 9. From tag v6.2.0: an automation somebody put together, kept as rows. */
    Workflow: {
      label: "Workflow",
      pluralLabel: "Workflows",
      traits: ["timestamps"],
      displayField: "name",
      fields: {
        name: f.string({ label: "Name", maxLength: 255, required: true, sortable: true }),
        userId: toUser("User", { nullable: true }),
        teamId: toTeam(),
        trigger: f.enum("WorkflowTrigger", { label: "When", required: true, filterable: true }),
        time: f.int({ label: "How long before or after", min: 0, nullable: true }),
        timeUnit: f.enum("TimeUnit", { label: "Unit", nullable: true }),
        isActiveOnAll: f.bool({ label: "For every event type", required: true, default: false }),
      },
      relations: {
        user: { kind: "belongsTo", target: "User", foreignKey: "userId" },
        team: { kind: "belongsTo", target: "Team", foreignKey: "teamId" },
        steps: { kind: "hasMany", target: "WorkflowStep", foreignKey: "workflowId", ownedByParent: true },
      },
      access: { manage: true, read: "Workflow.manage", write: "Workflow.manage", delete: "Workflow.manage" },
      rules: [{ on: ["read", "update", "delete"], rule: e.or(e.ctx.isTenantAdmin, mine()) }],
      list: ["name", "trigger", "userId", "teamId"],
      filters: ["trigger"],
      detail: ["userId", "teamId", "trigger", "time", "timeUnit", "isActiveOnAll"],
      form: ["name", "userId", "teamId", "trigger", "time", "timeUnit", "isActiveOnAll"],
      related: [{ relation: "steps", title: "Steps", columns: ["stepNumber", "action", "sendTo"] }],
    },

    WorkflowStep: {
      label: "Workflow step",
      pluralLabel: "Workflow steps",
      traits: ["timestamps"],
      displayField: "action",
      fields: {
        workflowId: f.ref("Workflow", { label: "Workflow", required: true, immutable: true, onDelete: "cascade", filterable: true }),
        stepNumber: f.int({ label: "Step", min: 1, required: true, sortable: true }),
        action: f.enum("WorkflowAction", { label: "Do", required: true }),
        sendTo: f.string({ label: "To", maxLength: 255 }),
        emailSubject: f.string({ label: "Subject", maxLength: 255 }),
        reminderBody: f.text({ label: "Message" }),
        template: f.enum("WorkflowTemplate", { label: "Template", required: true, default: "REMINDER" }),
      },
      relations: { workflow: { kind: "belongsTo", target: "Workflow", foreignKey: "workflowId" } },
      access: { read: "Workflow.manage", write: "Workflow.manage", delete: "Workflow.manage" },
      rules: [{ on: ["read", "update", "delete"], rule: e.or(e.ctx.isTenantAdmin, e.eq(e.field("workflow", "user", "identityId"), e.ctx.actorId)) }],
      list: ["stepNumber", "action", "sendTo", "workflowId"],
      filters: ["workflowId"],
      detail: ["workflowId", "action", "sendTo", "template", "emailSubject", "reminderBody"],
      form: ["workflowId", "stepNumber", "action", "sendTo", "template", "emailSubject", "reminderBody"],
      menu: false,
    },
  },

  // Cal.com's instance roles. GAP 2: the roles that matter day to day are the ones in Membership.
  roles: {
    admin: { label: "Instance admin", admin: true },
    user: {
      label: "User",
      can: {
        EventType: { read: true, write: true },
        Booking: { read: true, manage: true },
        Schedule: { manage: true },
        Team: { read: true, manage: true },
        Workflow: { manage: true },
        Webhook: { manage: true },
        Credential: { manage: true },
        User: { read: true, manage: true },
        App: { read: true },
      },
    },
  },

  home: "EventType",
  menu: ["Booking", "EventType", "Schedule", "OutOfOfficeEntry", "Team", "Workflow", { label: "Settings", items: ["Webhook", "Credential", "User", "App"] }],

  extend: {
    dtos: {
      // What the public booking page shows and sends.
      PublicEventType: dto.fromEntity({
        sourceEntity: "EventType",
        direction: "read",
        pick: ["title", "slug", "description", "length", "locations", "bookingFields", "seatsPerTimeSlot", "requiresConfirmation", "recurringEvent"],
        includeMeta: ["id"],
      }),
      SlotQuery: dto.define({
        direction: "write",
        fields: {
          eventTypeId: f.ref("EventType", { required: true }),
          from: f.datetime({ required: true }),
          to: f.datetime({ required: true }),
          timeZone: f.string({ required: true }),
        },
      }),
      Slots: dto.define({ direction: "read", fields: { slots: f.list(t.datetime(), { required: true }) } }),
      BookEvent: dto.define({
        direction: "write",
        fields: {
          eventTypeId: f.ref("EventType", { required: true }),
          start: f.datetime({ required: true }),
          end: f.datetime({ required: true }),
          name: f.string({ maxLength: 255, required: true }),
          email: f.email({ required: true, privacy: "pii" }),
          timeZone: f.string({ maxLength: 64, required: true }),
          guests: f.list(t.email(), { maxItems: 10 }),
          // GAP 5: one answer per question the event type defines; unchecked here.
          responses: f.json(),
          rescheduleUid: f.string({ maxLength: 64 }),
        },
      }),
      BookingConfirmation: dto.fromEntity({ sourceEntity: "Booking", direction: "read", pick: ["uid", "title", "startTime", "endTime", "status", "location"] }),
      CancelByUid: dto.define({ direction: "write", fields: { uid: f.string({ required: true }), cancellationReason: f.string({ maxLength: 1000 }) } }),
      ConfirmByLink: dto.define({ direction: "write", fields: { token: f.string({ required: true }), action: f.string({ required: true, pattern: "^(accept|reject)$" }) } }),
      PaymentEvent: dto.define({
        direction: "write",
        fields: { id: f.string({ required: true }), type: f.string({ required: true }), paymentIntentId: f.string({ required: true }) },
      }),
      WebhookBody: dto.define({
        direction: "read",
        fields: { triggerEvent: f.string({ required: true }), createdAt: f.datetime({ required: true }), payload: f.json({ required: true }) },
      }),
    },

    hooks: {
      // GAP 1: the heart of the product. Everything about time is in here.
      findSlots: defineHook({
        description:
          "Free start times for an event type in a window: the hosts' schedules in their time zones, minus accepted bookings where they are host or attendee, pending ones that block, buffers on both sides, the notice period, the booking window, booking and duration limits, out-of-office entries, and busy times read from their connected calendars.",
        mode: "externalIo",
        portName: "Availability",
        input: { eventTypeId: f.ref("EventType", { required: true }), from: f.datetime({ required: true }), to: f.datetime({ required: true }) },
        output: { slots: f.list(t.datetime(), { required: true }) },
      }),
      claimSlot: defineHook({
        description:
          "Checks one slot again at booking time and picks the host: the owner, every fixed host for a collective event, or the round-robin host by priority and weight. Says why when nobody can take it.",
        mode: "externalIo",
        portName: "Availability",
        input: {
          eventTypeId: f.ref("EventType", { required: true }),
          start: f.datetime({ required: true }),
          end: f.datetime({ required: true }),
          bookerEmail: f.email({ required: true }),
        },
        output: {
          available: f.bool({ required: true }),
          hostId: f.ref("User", { nullable: true }),
          // True when the event type asks for confirmation, or for payment first.
          needsConfirmation: f.bool({ required: true }),
          title: f.string({ required: true }),
          uid: f.string({ required: true }),
        },
      }),
      createCalendarEvents: defineHook({
        description: "Creates the event in the host's destination calendar and the video meeting, and stores what came back as calendar entries.",
        mode: "externalIo",
        portName: "Calendars",
        input: { bookingId: f.ref("Booking", { required: true }) },
        output: { created: f.int({ required: true }) },
      }),
      removeCalendarEvents: defineHook({
        description: "Deletes the booking's events from the calendars they were created in and marks the entries as removed.",
        mode: "externalIo",
        portName: "Calendars",
        input: { bookingId: f.ref("Booking", { required: true }) },
        output: { removed: f.int({ required: true }) },
      }),
      refundPayment: defineHook({
        description: "Refunds a payment taken on booking; for a held card, charges the no-show fee when the event type says so.",
        mode: "externalIo",
        portName: "Payments",
        input: { bookingId: f.ref("Booking", { required: true }) },
        output: { refunded: f.bool({ required: true }) },
      }),
      openBookingLink: defineHook({
        description: "Decrypts the token of a confirm-or-reject link from an email into the booking and the host it was made for.",
        mode: "pure",
        input: { token: f.string({ required: true }) },
        output: { bookingId: f.ref("Booking", { required: true }), valid: f.bool({ required: true }) },
      }),
      runWorkflows: defineHook({
        description: "GAP 9. Finds the workflows that apply to a booking and a trigger, and carries out or schedules their steps.",
        mode: "externalIo",
        portName: "Workflows",
        input: { bookingId: f.ref("Booking", { required: true }), trigger: f.string({ required: true }) },
        output: { scheduled: f.int({ required: true }) },
      }),
      sendWebhooks: defineHook({
        description: "Posts { triggerEvent, createdAt, payload }, or the subscriber's own template, to every active webhook subscribed to the trigger, signed in X-Cal-Signature-256.",
        mode: "externalIo",
        portName: "Webhooks",
        input: { bookingId: f.ref("Booking", { required: true }), trigger: f.string({ required: true }) },
        output: { sent: f.int({ required: true }) },
      }),
      sendDueReminders: defineHook({
        // GAP 6: "a day before each meeting" can only be found by looking, over and over.
        description: "Mails hosts about bookings still pending 48, 24 and 3 hours ahead, and sends the meeting-started and meeting-ended webhooks that have come due.",
        mode: "externalIo",
        input: {},
        output: { sent: f.int({ required: true }) },
      }),
    },

    errors: {
      NO_AVAILABLE_USERS: { code: "NO_AVAILABLE_USERS", category: "conflict", message: "Nobody is free at that time any more." },
      BOOKING_CONFLICT: { code: "BOOKING_CONFLICT", category: "conflict", message: "That time has just been taken.", retryable: false },
      BOOKING_NOT_CANCELLABLE: { code: "BOOKING_NOT_CANCELLABLE", category: "domainRule", message: "This booking can no longer be cancelled." },
      INVALID_LINK: { code: "INVALID_LINK", category: "forbidden", message: "This link is not valid." },
    },

    // The public side: no account needed.
    operations: {
      slots: op.query({
        description: "Free start times for an event type.",
        auth: { kind: "public" },
        params: { eventTypeId: f.ref("EventType", { required: true }), from: f.datetime({ required: true }), to: f.datetime({ required: true }) },
        outputDto: "Slots",
        cardinality: "one",
        cacheTtlSeconds: 10,
        transport: { http: { method: "GET", path: "/api/slots" } },
      }),

      book: op.command({
        description: "Book a time. The same call reschedules when it names the booking it replaces.",
        auth: { kind: "public" },
        inputDto: "BookEvent",
        outputDto: "BookingConfirmation",
        idempotent: true,
        errors: ["NO_AVAILABLE_USERS", "BOOKING_CONFLICT"],
        // Cal.com limits by hashed IP address; the figure is not from its source.
        rateLimit: { requestsPerMinute: 10, keyBy: "ip" },
        transport: { http: { method: "POST", path: "/api/book/event" } },
        steps: [
          { kind: "load", as: "eventType", entity: "EventType", by: { id: e.input("eventTypeId") }, required: true },
          // GAP 8: "start is at least the notice period from now" cannot be asserted here; the hook checks it.
          {
            kind: "callHook",
            hook: "claimSlot",
            input: { eventTypeId: e.input("eventTypeId"), start: e.input("start"), end: e.input("end"), bookerEmail: e.input("email") },
            outputAs: "slot",
          },
          {
            kind: "assert",
            condition: e.field<boolean>("slot", "available"),
            errorCode: "NO_AVAILABLE_USERS",
            httpCategory: "conflict",
            message: "Nobody is free at that time any more.",
          },
          {
            kind: "createEntity",
            as: "booking",
            entity: "Booking",
            values: {
              uid: e.field("slot", "uid"),
              userId: e.field("slot", "hostId"),
              eventTypeId: e.input("eventTypeId"),
              title: e.field("slot", "title"),
              startTime: e.input("start"),
              endTime: e.input("end"),
              // GAP 4: the first state is chosen here, past the state machine.
              status: e.ifElse(e.field<boolean>("slot", "needsConfirmation"), e.lit("pending"), e.lit("accepted")),
              responses: e.input("responses"),
              fromReschedule: e.input("rescheduleUid"),
            },
          },
          {
            kind: "createEntity",
            entity: "Attendee",
            values: { bookingId: e.field("booking", "id"), name: e.input("name"), email: e.input("email"), timeZone: e.input("timeZone") },
          },
          {
            kind: "branch",
            condition: e.isNotNull(e.input("rescheduleUid")),
            then: [
              { kind: "load", as: "previous", entity: "Booking", by: { uid: e.input("rescheduleUid") }, required: true },
              // In the same transaction the old booking is cancelled and marked as rescheduled.
              { kind: "updateEntity", entity: "Booking", id: e.field("previous", "id"), values: { status: e.lit("cancelled"), rescheduled: e.lit(true) } },
              { kind: "callHook", hook: "removeCalendarEvents", input: { bookingId: e.field("previous", "id") } },
            ],
          },
          {
            kind: "branch",
            condition: e.field<boolean>("slot", "needsConfirmation"),
            then: [{ kind: "emitEvent", event: "booking.requested", payload: { bookingId: e.field("booking", "id") } }],
            else: [
              { kind: "callHook", hook: "createCalendarEvents", input: { bookingId: e.field("booking", "id") } },
              { kind: "emitEvent", event: "booking.created", payload: { bookingId: e.field("booking", "id") } },
            ],
          },
        ],
      }),

      cancelByUid: op.command({
        description: "Cancel a booking by its reference, as the attendee does from the link in their email.",
        auth: { kind: "public" },
        inputDto: "CancelByUid",
        errors: ["BOOKING_NOT_CANCELLABLE"],
        rateLimit: { requestsPerMinute: 10, keyBy: "ip" },
        transport: { http: { method: "POST", path: "/api/cancel" } },
        steps: [
          { kind: "load", as: "booking", entity: "Booking", by: { uid: e.input("uid") }, required: true },
          {
            kind: "assert",
            condition: e.and(e.neq(e.field("booking", "status"), e.lit("cancelled")), e.gt(e.field<string>("booking", "endTime"), e.ctx.now)),
            errorCode: "BOOKING_NOT_CANCELLABLE",
            message: "This booking can no longer be cancelled.",
          },
          // GAP 4: this is the "cancel" transition, but a step cannot take it; the status is overwritten.
          {
            kind: "updateEntity",
            entity: "Booking",
            id: e.field("booking", "id"),
            values: { status: e.lit("cancelled"), cancellationReason: e.input("cancellationReason") },
          },
          { kind: "callHook", hook: "removeCalendarEvents", input: { bookingId: e.field("booking", "id") } },
          { kind: "callHook", hook: "refundPayment", input: { bookingId: e.field("booking", "id") } },
          { kind: "emitEvent", event: "booking.cancelled", payload: { bookingId: e.field("booking", "id") } },
        ],
      }),

      confirmByLink: op.command({
        description: "Confirm or reject a pending booking from the link in the host's email, without signing in.",
        auth: { kind: "public" },
        inputDto: "ConfirmByLink",
        errors: ["INVALID_LINK"],
        transport: { http: { method: "POST", path: "/api/link" } },
        steps: [
          { kind: "callHook", hook: "openBookingLink", input: { token: e.input("token") }, outputAs: "link" },
          { kind: "assert", condition: e.field<boolean>("link", "valid"), errorCode: "INVALID_LINK", httpCategory: "forbidden", message: "This link is not valid." },
          {
            kind: "updateEntity",
            entity: "Booking",
            id: e.field("link", "bookingId"),
            values: { status: e.ifElse(e.eq(e.input("action"), e.lit("accept")), e.lit("accepted"), e.lit("rejected")) },
          },
        ],
      }),

      paymentWebhook: op.webhook({
        description: "The payment provider reports that a payment went through.",
        provider: "stripe",
        verification: { kind: "hmacSha256", header: "Stripe-Signature", secretEnv: "STRIPE_WEBHOOK_SECRET", timestampToleranceSeconds: 300 },
        eventIdPath: "id",
        inputDto: "PaymentEvent",
        transport: { http: { method: "POST", path: "/api/integrations/stripepayment/webhook" } },
        steps: [
          { kind: "load", as: "payment", entity: "Payment", by: { externalId: e.input("paymentIntentId") }, required: true },
          { kind: "updateEntity", entity: "Payment", id: e.field("payment", "id"), values: { success: e.lit(true) } },
          { kind: "updateEntity", entity: "Booking", id: e.field("payment", "bookingId"), values: { paid: e.lit(true) } },
          { kind: "emitEvent", event: "booking.paid", payload: { bookingId: e.field("payment", "bookingId") } },
        ],
      }),
    },

    async: {
      events: {
        "booking.created": asyncDsl.event({ version: 1, outbox: true, externalWebhook: true, payload: { bookingId: f.ref("Booking", { required: true }) } }),
        "booking.requested": asyncDsl.event({ version: 1, outbox: true, externalWebhook: true, payload: { bookingId: f.ref("Booking", { required: true }) } }),
        "booking.rejected": asyncDsl.event({ version: 1, outbox: true, externalWebhook: true, payload: { bookingId: f.ref("Booking", { required: true }) } }),
        "booking.cancelled": asyncDsl.event({ version: 1, outbox: true, externalWebhook: true, payload: { bookingId: f.ref("Booking", { required: true }) } }),
        "booking.paid": asyncDsl.event({ version: 1, outbox: true, externalWebhook: true, payload: { bookingId: f.ref("Booking", { required: true }) } }),
        "booking.noShowUpdated": asyncDsl.event({ version: 1, outbox: true, externalWebhook: true, payload: { bookingId: f.ref("Booking", { required: true }) } }),
      },
      jobs: {
        // Cal.com sends a webhook once; there are no retries.
        sendWebhooks: asyncDsl.job({
          payload: { bookingId: f.ref("Booking", { required: true }), trigger: f.string({ required: true }) },
          retry: { maxAttempts: 1, initialDelaySeconds: 0, backoff: "fixed" },
          steps: [{ kind: "callHook", hook: "sendWebhooks", input: { bookingId: e.input("bookingId"), trigger: e.input("trigger") } }],
        }),
        runWorkflows: asyncDsl.job({
          payload: { bookingId: f.ref("Booking", { required: true }), trigger: f.string({ required: true }) },
          retry: { maxAttempts: 3, initialDelaySeconds: 60, backoff: "exponential" },
          steps: [{ kind: "callHook", hook: "runWorkflows", input: { bookingId: e.input("bookingId"), trigger: e.input("trigger") } }],
        }),
        sendDueReminders: asyncDsl.job({
          payload: {},
          retry: { maxAttempts: 1, initialDelaySeconds: 0, backoff: "fixed" },
          steps: [{ kind: "callHook", hook: "sendDueReminders", input: {} }],
        }),
      },
      schedules: {
        // GAP 6: polled every quarter of an hour, because nothing can be set to go off at a booking's own time.
        reminders: asyncDsl.schedule({ cron: "*/15 * * * *", scope: "global", job: "sendDueReminders", enabledByDefault: true }),
      },
      externalPorts: {
        calendar: asyncDsl.externalPort({
          category: "custom",
          description: "A calendar service: Google, Outlook, Apple, CalDAV.",
          operations: {
            busyTimes: {
              input: { calendarId: f.string({ required: true }), from: f.datetime({ required: true }), to: f.datetime({ required: true }) },
              output: { busy: f.json({ required: true }) },
              timeoutSeconds: 10,
            },
            createEvent: { input: { calendarId: f.string({ required: true }), event: f.json({ required: true }) }, output: { uid: f.string({ required: true }) }, idempotent: true },
            deleteEvent: { input: { calendarId: f.string({ required: true }), uid: f.string({ required: true }) }, output: {}, idempotent: true },
          },
        }),
        payments: asyncDsl.externalPort({
          category: "payment",
          description: "Stripe, PayPal and the other payment apps.",
          operations: {
            refund: { input: { externalId: f.string({ required: true }) }, output: { refunded: f.bool({ required: true }) }, idempotent: true },
          },
        }),
      },
    },

    routes: {
      // GAP 10: /username/event-slug. Two path parameters, each naming a different record by a field that is not its id.
      booker: {
        path: "/:username/:slug",
        view: "booker",
        public: true,
        params: { username: f.string({ required: true }), slug: f.string({ required: true }) },
        title: "Book a time",
      },
    },
    views: {
      // A calendar of free times, in the booker's time zone, followed by the event type's own questions.
      booker: view.custom({
        title: "Book a time",
        componentName: "Booker",
        dataSources: { slots: "slots", book: "book" },
        props: { username: f.string({ required: true }), slug: f.string({ required: true }) },
      }),
    },
  },
});

export default calcomCompact;
