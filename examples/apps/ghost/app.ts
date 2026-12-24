import { asyncDsl, defineApp, defineEntity, defineEnum, defineHook, defineStateMachine, dto, e, f, op, t, view } from "../../toolkit/index.ts";
import { combine, scaffold } from "../scaffold.ts";

/**
 * Ghost (github.com/TryGhost/Ghost), the open-source publishing platform,
 * written in this format.
 *
 * The model was read from Ghost's source on `main`: the table definitions in
 * `ghost/core/server/data/schema/schema.ts`, the role grants in
 * `auth/permissions/permissions-data.ts`, and the row rules in the models'
 * `permissible` hooks. One installation is one site, so tenancy is `single`.
 * Twenty-five of its tables are here, a minority of them: publishing, staff,
 * members, tiers, newsletters, comments and integrations. Left out: Stripe's mirror
 * tables, email batches and recipients, analytics events, themes, redirects,
 * recommendations, gifts and automations.
 *
 * Every place where the format could not say what Ghost does is marked `GAP`,
 * with what was written instead. The gaps, most important first:
 *
 *  1. A second kind of signed-in person. Staff sign in with a password and
 *     work in the admin; members sign in by emailed link and read, comment
 *     and pay. The format knows one actor. Members are data here, and what a
 *     member may read (a post for members, for payers, for certain tiers)
 *     cannot be a rule, because no rule can ask who the reader is.
 *  2. Who may change which field. A contributor's tags and authors are
 *     dropped without a word; only editors and up may change a post's
 *     visibility. Access here is per record and operation, never per field.
 *  3. Staff as data. Ghost's users have a profile, a status and a role that
 *     other rules read ("an editor may only edit authors and contributors").
 *     The role an account holds is outside the specification, so the copy
 *     kept on the User entity is a second truth nothing keeps in step.
 *  4. Many-to-many with an order. A post's authors and tags are ordered lists
 *     (the first author is the primary one) edited on the post itself.
 *  5. Work at a time taken from a record: a scheduled post goes out at its
 *     own `publishedAt`.
 *  6. Filters that are data. Who gets an email, which tiers see a post, and
 *     what a collection holds are NQL strings stored in columns.
 *  7. A transition whose target depends on the data (publishing an email-only
 *     post makes it `sent`), and lifecycles moved along by the system.
 *  8. Content kept three ways: the editor's document, HTML rendered from it,
 *     and plain text derived from that.
 *  9. Derived values with rules of their own: slugs made unique by counting
 *     (-2, -3), and a member's status worked out from their subscriptions.
 */

// ---------------------------------------------------------------------------
// Enums
// ---------------------------------------------------------------------------

const PostType = defineEnum([
  { value: "post", label: "Post" },
  { value: "page", label: "Page" },
]);

const PostStatus = defineEnum([
  { value: "draft", label: "Draft", tone: "neutral" },
  { value: "scheduled", label: "Scheduled", tone: "info" },
  { value: "published", label: "Published", tone: "success" },
  { value: "sent", label: "Sent", tone: "success", description: "An email-only post, once it has gone out" },
]);

const PostVisibility = defineEnum([
  { value: "public", label: "Public" },
  { value: "members", label: "Members only" },
  { value: "paid", label: "Paid members only" },
  { value: "tiers", label: "Specific tiers" },
]);

const StaffRole = defineEnum([
  { value: "owner", label: "Owner", tone: "danger" },
  { value: "administrator", label: "Administrator", tone: "warning" },
  { value: "editor", label: "Editor", tone: "info" },
  { value: "author", label: "Author", tone: "neutral" },
  { value: "contributor", label: "Contributor", tone: "neutral" },
]);

const UserStatus = defineEnum([
  { value: "active", label: "Active", tone: "success" },
  { value: "inactive", label: "Suspended", tone: "neutral" },
  { value: "locked", label: "Locked", tone: "danger" },
]);

const TagVisibility = defineEnum([
  { value: "public", label: "Public" },
  { value: "internal", label: "Internal" },
]);

const MemberStatus = defineEnum([
  { value: "free", label: "Free", tone: "neutral" },
  { value: "paid", label: "Paid", tone: "success" },
  { value: "comped", label: "Complimentary", tone: "info" },
  { value: "gift", label: "Gift", tone: "info" },
]);

const TierType = defineEnum([
  { value: "paid", label: "Paid" },
  { value: "free", label: "Free" },
]);

const TierVisibility = defineEnum([
  { value: "public", label: "Shown on the sign-up page" },
  { value: "none", label: "Hidden" },
]);

const Cadence = defineEnum([
  { value: "month", label: "Monthly" },
  { value: "year", label: "Yearly" },
]);

const DiscountType = defineEnum([
  { value: "percent", label: "Percentage" },
  { value: "amount", label: "Fixed amount" },
  { value: "trial", label: "Free trial" },
]);

const OfferDuration = defineEnum([
  { value: "once", label: "First payment" },
  { value: "repeating", label: "A number of months" },
  { value: "forever", label: "Forever" },
  { value: "trial", label: "Trial" },
]);

const SubscriptionType = defineEnum([
  { value: "free", label: "Free" },
  { value: "comped", label: "Complimentary" },
  { value: "paid", label: "Paid" },
]);

const SubscriptionStatus = defineEnum([
  { value: "active", label: "Active", tone: "success" },
  { value: "expired", label: "Expired", tone: "neutral" },
  { value: "canceled", label: "Cancelled", tone: "danger" },
]);

const NewsletterStatus = defineEnum([
  { value: "active", label: "Active", tone: "success" },
  { value: "archived", label: "Archived", tone: "neutral" },
]);

const EmailStatus = defineEnum([
  { value: "pending", label: "Pending", tone: "neutral" },
  { value: "submitting", label: "Sending", tone: "info" },
  { value: "submitted", label: "Sent", tone: "success" },
  { value: "failed", label: "Failed", tone: "danger" },
]);

const CommentStatus = defineEnum([
  { value: "published", label: "Published", tone: "success" },
  { value: "hidden", label: "Hidden", tone: "warning" },
  { value: "deleted", label: "Deleted", tone: "neutral" },
]);

const InviteStatus = defineEnum([
  { value: "pending", label: "Not yet sent", tone: "warning" },
  { value: "sent", label: "Sent", tone: "info" },
]);

const SettingType = defineEnum(["array", "string", "number", "boolean", "object"].map((value) => ({ value, label: value })));

const IntegrationType = defineEnum(["internal", "builtin", "custom", "core"].map((value) => ({ value, label: value })));

const ApiKeyType = defineEnum([
  { value: "content", label: "Content", description: "Read-only, and not a secret" },
  { value: "admin", label: "Admin", description: "Signs a short-lived token" },
]);

// ---------------------------------------------------------------------------
// Entities
// ---------------------------------------------------------------------------

const stamped = ["timestamps"] as const;
const slug = (label = "Slug") => f.string({ label, maxLength: 191, required: true, unique: true, sortable: true });
const image = (label: string) => f.url({ label, nullable: true });

/**
 * GAP 3. Ghost's staff table. `identityId` is the account this row stands
 * for; `role` repeats what that account holds, because rules read it.
 */
const User = defineEntity({
  label: "Staff user",
  pluralLabel: "Staff",
  traits: stamped,
  displayField: "name",
  fields: {
    identityId: f.field(t.uuid(), { label: "Account", required: true, immutable: true, unique: true }),
    name: f.string({ label: "Name", maxLength: 191, required: true, sortable: true, searchable: true }),
    slug: slug(),
    email: f.email({ label: "Email", maxLength: 191, required: true, unique: true, privacy: "pii" }),
    role: f.enum("StaffRole", { label: "Role", required: true, default: "author", filterable: true }),
    status: f.enum("UserStatus", { label: "Status", required: true, default: "active", filterable: true }),
    bio: f.text({ label: "Bio", maxLength: 250 }),
    location: f.string({ label: "Location", maxLength: 150 }),
    website: image("Website"),
    profileImage: image("Photo"),
    lastSeen: f.datetime({ label: "Last seen", nullable: true, readOnly: true }),
  },
  relations: { posts: { kind: "hasMany", target: "PostAuthor", foreignKey: "authorId" } },
});

const Post = defineEntity({
  label: "Post",
  pluralLabel: "Posts",
  traits: [...stamped, "auditable"],
  displayField: "title",
  stateMachine: "PostLifecycle",
  fields: {
    // The table allows 2000 characters; the model's own validation stops at 255. An empty title becomes "(Untitled)".
    title: f.string({ label: "Title", maxLength: 255, required: true, default: "(Untitled)", sortable: true, searchable: true }),
    // GAP 9: made from the title, made unique by appending -2, -3, and regenerated while the post has never been published.
    slug: f.string({ label: "Slug", maxLength: 191, readOnly: true, sortable: true }),
    type: f.enum("PostType", { label: "Kind", required: true, default: "post", immutable: true, filterable: true }),
    status: f.enum("PostStatus", { label: "Status", required: true, default: "draft", readOnly: true, filterable: true }),
    // GAP 8: the editor's document is the truth; html and plaintext are rendered from it on every save.
    lexical: f.json({ label: "Content" }),
    html: f.text({ label: "HTML", readOnly: true }),
    plaintext: f.text({ label: "Plain text", readOnly: true }),
    featured: f.bool({ label: "Featured", required: true, default: false, filterable: true }),
    // GAP 2: only editors and up may change this; and with "tiers", PostTier says which.
    visibility: f.enum("PostVisibility", { label: "Who can read", required: true, default: "public", filterable: true }),
    customExcerpt: f.text({ label: "Excerpt", maxLength: 300 }),
    featureImage: image("Feature image"),
    canonicalUrl: image("Canonical address"),
    codeinjectionHead: f.text({ label: "Code for the head" }),
    codeinjectionFoot: f.text({ label: "Code for the foot" }),
    publishedAt: f.datetime({ label: "Published", nullable: true, readOnly: true, sortable: true }),
    publishedById: f.ref("User", { label: "Published by", nullable: true, readOnly: true, onDelete: "setNull" }),
    // Who the post is mailed to when it is published.
    newsletterId: f.ref("Newsletter", { label: "Newsletter", nullable: true, onDelete: "setNull", filterable: true }),
    // GAP 6: an NQL filter over members, kept as text ("all", "status:-free", "label:vip").
    emailRecipientFilter: f.string({ label: "Recipients", maxLength: 2000, required: true, default: "all" }),
    // Kept in posts_meta in Ghost, with the SEO fields below.
    emailOnly: f.bool({ label: "Email only", required: true, default: false }),
  },
  relations: {
    meta: { kind: "hasOne", target: "PostMeta", foreignKey: "postId", ownedByParent: true },
    // GAP 4: ordered lists of people and tags, edited on the post.
    authors: { kind: "hasMany", target: "PostAuthor", foreignKey: "postId", ownedByParent: true },
    postTags: { kind: "hasMany", target: "PostTag", foreignKey: "postId", ownedByParent: true },
    tags: { kind: "manyToMany", target: "Tag", through: "PostTag", foreignKey: "postId" },
    tiers: { kind: "manyToMany", target: "Tier", through: "PostTier", foreignKey: "postId" },
    revisions: { kind: "hasMany", target: "PostRevision", foreignKey: "postId", ownedByParent: true },
    comments: { kind: "hasMany", target: "Comment", foreignKey: "postId", ownedByParent: true },
    newsletter: { kind: "belongsTo", target: "Newsletter", foreignKey: "newsletterId" },
    publishedBy: { kind: "belongsTo", target: "User", foreignKey: "publishedById" },
    email: { kind: "hasOne", target: "Email", foreignKey: "postId" },
  },
  invariants: [
    {
      code: "SCHEDULED_NEEDS_DATE",
      rule: e.or(e.neq(e.field("status"), e.lit("scheduled")), e.isNotNull(e.field("publishedAt"))),
      message: "A scheduled post needs a publishing time.",
      targetField: "publishedAt",
    },
    {
      // Only an email-only post is ever "sent".
      code: "SENT_IS_EMAIL_ONLY",
      rule: e.or(e.neq(e.field("status"), e.lit("sent")), e.field<boolean>("emailOnly")),
      message: "Only an email-only post can be sent without being published.",
    },
  ],
  indexes: [
    // A post and a page may share a slug.
    { fields: ["slug", "type"], unique: true },
    { fields: ["type", "status", "updatedAt"] },
  ],
  fullText: [{ name: "posts_fts", fields: ["title", "plaintext"] }],
});

const PostMeta = defineEntity({
  label: "Post metadata",
  pluralLabel: "Post metadata",
  traits: stamped,
  displayField: "metaTitle",
  fields: {
    postId: f.ref("Post", { label: "Post", required: true, immutable: true, unique: true, onDelete: "cascade" }),
    metaTitle: f.string({ label: "Search title", maxLength: 300 }),
    metaDescription: f.string({ label: "Search description", maxLength: 500 }),
    ogTitle: f.string({ label: "Facebook title", maxLength: 300 }),
    ogDescription: f.string({ label: "Facebook description", maxLength: 500 }),
    ogImage: image("Facebook image"),
    emailSubject: f.string({ label: "Email subject", maxLength: 300 }),
    featureImageAlt: f.string({ label: "Image description", maxLength: 191 }),
  },
  relations: { post: { kind: "belongsTo", target: "Post", foreignKey: "postId" } },
});

const PostAuthor = defineEntity({
  label: "Author",
  pluralLabel: "Authors",
  // `position` is Ghost's sort_order; the author at 0 is the primary author.
  traits: ["ordered"],
  displayField: "authorId",
  fields: {
    postId: f.ref("Post", { label: "Post", required: true, immutable: true, onDelete: "cascade", filterable: true }),
    authorId: f.ref("User", { label: "Author", required: true, immutable: true, onDelete: "restrict", filterable: true }),
  },
  relations: {
    post: { kind: "belongsTo", target: "Post", foreignKey: "postId" },
    author: { kind: "belongsTo", target: "User", foreignKey: "authorId" },
  },
  indexes: [{ fields: ["postId", "authorId"], unique: true }],
});

const Tag = defineEntity({
  label: "Tag",
  pluralLabel: "Tags",
  traits: stamped,
  displayField: "name",
  fields: {
    name: f.string({
      label: "Name",
      maxLength: 191,
      required: true,
      sortable: true,
      searchable: true,
      validate: e.not(e.startsWith(e.field("name"), e.lit(","))),
      validationMessage: "A tag name cannot start with a comma.",
    }),
    slug: slug(),
    description: f.text({ label: "Description", maxLength: 500 }),
    // A tag whose name starts with # is internal; see the resource's beforeSave.
    visibility: f.enum("TagVisibility", { label: "Visibility", required: true, default: "public", readOnly: true, filterable: true }),
    featureImage: image("Image"),
    accentColor: f.string({ label: "Accent colour", maxLength: 50 }),
    metaTitle: f.string({ label: "Search title", maxLength: 300 }),
    metaDescription: f.string({ label: "Search description", maxLength: 500 }),
  },
  relations: { postTags: { kind: "hasMany", target: "PostTag", foreignKey: "tagId" } },
});

const PostTag = defineEntity({
  label: "Post tag",
  pluralLabel: "Post tags",
  traits: ["ordered"],
  displayField: "tagId",
  fields: {
    postId: f.ref("Post", { label: "Post", required: true, immutable: true, onDelete: "cascade", filterable: true }),
    tagId: f.ref("Tag", { label: "Tag", required: true, immutable: true, onDelete: "cascade", filterable: true }),
  },
  relations: {
    post: { kind: "belongsTo", target: "Post", foreignKey: "postId" },
    tag: { kind: "belongsTo", target: "Tag", foreignKey: "tagId" },
  },
  indexes: [{ fields: ["postId", "tagId"], unique: true }],
});

/** Which tiers may read a post whose visibility is "tiers". */
const PostTier = defineEntity({
  label: "Post tier",
  pluralLabel: "Post tiers",
  traits: ["ordered"],
  displayField: "tierId",
  fields: {
    postId: f.ref("Post", { label: "Post", required: true, immutable: true, onDelete: "cascade", filterable: true }),
    tierId: f.ref("Tier", { label: "Tier", required: true, immutable: true, onDelete: "cascade", filterable: true }),
  },
  relations: {
    post: { kind: "belongsTo", target: "Post", foreignKey: "postId" },
    tier: { kind: "belongsTo", target: "Tier", foreignKey: "tierId" },
  },
  indexes: [{ fields: ["postId", "tierId"], unique: true }],
});

/** A saved copy of a post's content. Ghost keeps 25, at most one per ten minutes unless asked. */
const PostRevision = defineEntity({
  label: "Revision",
  pluralLabel: "Revisions",
  traits: stamped,
  displayField: "title",
  fields: {
    postId: f.ref("Post", { label: "Post", required: true, immutable: true, onDelete: "cascade", filterable: true }),
    authorId: f.ref("User", { label: "Saved by", nullable: true, onDelete: "setNull" }),
    title: f.string({ label: "Title", maxLength: 2000 }),
    lexical: f.json({ label: "Content" }),
    postStatus: f.enum("PostStatus", { label: "Status then", nullable: true }),
    reason: f.string({ label: "Why", maxLength: 50 }),
  },
  relations: { post: { kind: "belongsTo", target: "Post", foreignKey: "postId" } },
});

/** GAP 1. Somebody who reads the site. Signs in by emailed link; never reaches the admin. */
const Member = defineEntity({
  label: "Member",
  pluralLabel: "Members",
  traits: stamped,
  displayField: "email",
  fields: {
    email: f.email({ label: "Email", maxLength: 191, required: true, unique: true, sortable: true, searchable: true, privacy: "pii" }),
    name: f.string({ label: "Name", maxLength: 191, sortable: true, searchable: true, privacy: "pii" }),
    // GAP 9: worked out by Ghost from the member's tiers and subscriptions, and stored.
    status: f.enum("MemberStatus", { label: "Status", required: true, default: "free", readOnly: true, filterable: true }),
    note: f.text({ label: "Note", maxLength: 2000 }),
    geolocation: f.json({ label: "Location", privacy: "pii" }),
    emailDisabled: f.bool({ label: "Email switched off", required: true, default: false, filterable: true }),
    enableCommentNotifications: f.bool({ label: "Comment notifications", required: true, default: true }),
    emailCount: f.int({ label: "Emails sent", min: 0, required: true, default: 0, readOnly: true }),
    emailOpenedCount: f.int({ label: "Emails opened", min: 0, required: true, default: 0, readOnly: true }),
    emailOpenRate: f.int({ label: "Open rate", min: 0, max: 100, nullable: true, readOnly: true, sortable: true }),
    lastSeenAt: f.datetime({ label: "Last seen", nullable: true, readOnly: true, sortable: true }),
    lastCommentedAt: f.datetime({ label: "Last commented", nullable: true, readOnly: true }),
  },
  relations: {
    subscriptions: { kind: "hasMany", target: "Subscription", foreignKey: "memberId", ownedByParent: true },
    memberTiers: { kind: "hasMany", target: "MemberTier", foreignKey: "memberId", ownedByParent: true },
    memberNewsletters: { kind: "hasMany", target: "MemberNewsletter", foreignKey: "memberId", ownedByParent: true },
    labels: { kind: "manyToMany", target: "Label", through: "MemberLabel", foreignKey: "memberId" },
    comments: { kind: "hasMany", target: "Comment", foreignKey: "memberId" },
  },
  fullText: [{ name: "members_fts", fields: ["name", "email"] }],
});

const Label = defineEntity({
  label: "Label",
  pluralLabel: "Labels",
  traits: stamped,
  displayField: "name",
  fields: {
    name: f.string({ label: "Name", maxLength: 191, required: true, unique: true, sortable: true, searchable: true }),
    slug: slug(),
  },
});

const MemberLabel = defineEntity({
  label: "Member label",
  pluralLabel: "Member labels",
  traits: ["ordered"],
  displayField: "labelId",
  fields: {
    memberId: f.ref("Member", { label: "Member", required: true, immutable: true, onDelete: "cascade", filterable: true }),
    labelId: f.ref("Label", { label: "Label", required: true, immutable: true, onDelete: "cascade", filterable: true }),
  },
  relations: {
    member: { kind: "belongsTo", target: "Member", foreignKey: "memberId" },
    label: { kind: "belongsTo", target: "Label", foreignKey: "labelId" },
  },
  indexes: [{ fields: ["memberId", "labelId"], unique: true }],
});

/** A tier is what Ghost's code still calls a product. */
const Tier = defineEntity({
  label: "Tier",
  pluralLabel: "Tiers",
  traits: stamped,
  displayField: "name",
  fields: {
    name: f.string({ label: "Name", maxLength: 191, required: true, sortable: true, searchable: true }),
    slug: slug(),
    type: f.enum("TierType", { label: "Kind", required: true, default: "paid", immutable: true, filterable: true }),
    visibility: f.enum("TierVisibility", { label: "Visibility", required: true, default: "none" }),
    active: f.bool({ label: "Active", required: true, default: true, filterable: true }),
    description: f.string({ label: "Description", maxLength: 191 }),
    // Ghost keeps one currency and two integer prices.
    monthlyPrice: f.money({ label: "Monthly price", nullable: true, minMinor: 0 }),
    yearlyPrice: f.money({ label: "Yearly price", nullable: true, minMinor: 0 }),
    trialDays: f.int({ label: "Trial days", min: 0, required: true, default: 0 }),
    welcomePageUrl: image("Welcome page"),
  },
  relations: { memberTiers: { kind: "hasMany", target: "MemberTier", foreignKey: "tierId" } },
  invariants: [
    {
      code: "PAID_TIER_HAS_PRICES",
      rule: e.or(e.neq(e.field("type"), e.lit("paid")), e.and(e.isNotNull(e.field("monthlyPrice")), e.isNotNull(e.field("yearlyPrice")))),
      message: "A paid tier needs a monthly and a yearly price.",
      targetField: "monthlyPrice",
    },
  ],
});

const MemberTier = defineEntity({
  label: "Member tier",
  pluralLabel: "Member tiers",
  traits: ["ordered"],
  displayField: "tierId",
  fields: {
    memberId: f.ref("Member", { label: "Member", required: true, immutable: true, onDelete: "cascade", filterable: true }),
    tierId: f.ref("Tier", { label: "Tier", required: true, immutable: true, onDelete: "cascade", filterable: true }),
    expiryAt: f.datetime({ label: "Expires", nullable: true }),
  },
  relations: {
    member: { kind: "belongsTo", target: "Member", foreignKey: "memberId" },
    tier: { kind: "belongsTo", target: "Tier", foreignKey: "tierId" },
  },
  // Through the API a member holds at most one tier at a time.
  indexes: [{ fields: ["memberId"], unique: true }],
});

const Offer = defineEntity({
  label: "Offer",
  pluralLabel: "Offers",
  traits: stamped,
  displayField: "name",
  fields: {
    name: f.string({ label: "Name", maxLength: 191, required: true, unique: true, sortable: true }),
    code: f.string({ label: "Code", maxLength: 191, required: true, unique: true }),
    tierId: f.ref("Tier", { label: "Tier", nullable: true, onDelete: "restrict", filterable: true }),
    interval: f.enum("Cadence", { label: "Billing", required: true }),
    discountType: f.enum("DiscountType", { label: "Discount", required: true }),
    discountAmount: f.int({ label: "Amount", min: 0, required: true }),
    duration: f.enum("OfferDuration", { label: "Lasts", required: true }),
    durationInMonths: f.int({ label: "Months", min: 1, nullable: true }),
    active: f.bool({ label: "Active", required: true, default: true, filterable: true }),
    stripeCouponId: f.string({ label: "Stripe coupon", maxLength: 255, nullable: true, unique: true, readOnly: true }),
  },
  relations: { tier: { kind: "belongsTo", target: "Tier", foreignKey: "tierId" } },
  invariants: [
    {
      code: "REPEATING_NEEDS_MONTHS",
      rule: e.eq(e.eq(e.field("duration"), e.lit("repeating")), e.isNotNull(e.field("durationInMonths"))),
      message: "Say for how many months, and only for an offer that repeats.",
      targetField: "durationInMonths",
    },
    {
      code: "PERCENT_RANGE",
      rule: e.or(e.neq(e.field("discountType"), e.lit("percent")), e.lte(e.field<number>("discountAmount"), e.lit(100))),
      message: "A percentage cannot be more than 100.",
      targetField: "discountAmount",
    },
  ],
});

const Subscription = defineEntity({
  label: "Subscription",
  pluralLabel: "Subscriptions",
  traits: stamped,
  displayField: "status",
  fields: {
    memberId: f.ref("Member", { label: "Member", required: true, immutable: true, onDelete: "cascade", filterable: true }),
    tierId: f.ref("Tier", { label: "Tier", required: true, onDelete: "restrict", filterable: true }),
    type: f.enum("SubscriptionType", { label: "Kind", required: true }),
    status: f.enum("SubscriptionStatus", { label: "Status", required: true, filterable: true }),
    cadence: f.enum("Cadence", { label: "Billing", nullable: true }),
    amount: f.money({ label: "Amount", nullable: true, minMinor: 0 }),
    offerId: f.ref("Offer", { label: "Offer", nullable: true, onDelete: "setNull" }),
    expiresAt: f.datetime({ label: "Expires", nullable: true }),
  },
  relations: {
    member: { kind: "belongsTo", target: "Member", foreignKey: "memberId" },
    tier: { kind: "belongsTo", target: "Tier", foreignKey: "tierId" },
  },
});

const Newsletter = defineEntity({
  label: "Newsletter",
  pluralLabel: "Newsletters",
  traits: [...stamped, "ordered"],
  displayField: "name",
  stateMachine: "NewsletterArchive",
  fields: {
    name: f.string({ label: "Name", maxLength: 191, required: true, unique: true, sortable: true }),
    slug: slug(),
    description: f.text({ label: "Description", maxLength: 2000 }),
    status: f.enum("NewsletterStatus", { label: "Status", required: true, default: "active", readOnly: true, filterable: true }),
    subscribeOnSignup: f.bool({ label: "New members are subscribed", required: true, default: true }),
    senderName: f.string({ label: "Sender name", maxLength: 191 }),
    senderEmail: f.email({ label: "Sender address", nullable: true }),
  },
  relations: { subscribers: { kind: "hasMany", target: "MemberNewsletter", foreignKey: "newsletterId" } },
});

const MemberNewsletter = defineEntity({
  label: "Newsletter subscription",
  pluralLabel: "Newsletter subscriptions",
  displayField: "newsletterId",
  fields: {
    memberId: f.ref("Member", { label: "Member", required: true, immutable: true, onDelete: "cascade", filterable: true }),
    newsletterId: f.ref("Newsletter", { label: "Newsletter", required: true, immutable: true, onDelete: "cascade", filterable: true }),
  },
  relations: {
    member: { kind: "belongsTo", target: "Member", foreignKey: "memberId" },
    newsletter: { kind: "belongsTo", target: "Newsletter", foreignKey: "newsletterId" },
  },
  indexes: [{ fields: ["memberId", "newsletterId"], unique: true }],
});

/** One per post: the mailing of that post to a newsletter's subscribers. */
const Email = defineEntity({
  label: "Email",
  pluralLabel: "Emails",
  traits: stamped,
  displayField: "subject",
  stateMachine: "EmailDelivery",
  fields: {
    postId: f.ref("Post", { label: "Post", required: true, immutable: true, unique: true, onDelete: "restrict" }),
    newsletterId: f.ref("Newsletter", { label: "Newsletter", nullable: true, onDelete: "setNull", filterable: true }),
    status: f.enum("EmailStatus", { label: "Status", required: true, default: "pending", readOnly: true, filterable: true }),
    // GAP 6: the post's recipient filter as it stood when the email was made.
    recipientFilter: f.string({ label: "Recipients", maxLength: 2000, required: true }),
    subject: f.string({ label: "Subject", maxLength: 300 }),
    html: f.text({ label: "HTML" }),
    plaintext: f.text({ label: "Plain text" }),
    emailCount: f.int({ label: "Recipients", min: 0, required: true, default: 0, readOnly: true }),
    deliveredCount: f.int({ label: "Delivered", min: 0, required: true, default: 0, readOnly: true }),
    openedCount: f.int({ label: "Opened", min: 0, required: true, default: 0, readOnly: true }),
    failedCount: f.int({ label: "Failed", min: 0, required: true, default: 0, readOnly: true }),
    trackOpens: f.bool({ label: "Track opens", required: true, default: false }),
    submittedAt: f.datetime({ label: "Sent", nullable: true, readOnly: true, sortable: true }),
    error: f.string({ label: "Error", maxLength: 2000, readOnly: true }),
  },
  relations: {
    post: { kind: "belongsTo", target: "Post", foreignKey: "postId" },
    newsletter: { kind: "belongsTo", target: "Newsletter", foreignKey: "newsletterId" },
  },
});

const Comment = defineEntity({
  label: "Comment",
  pluralLabel: "Comments",
  traits: stamped,
  displayField: "html",
  stateMachine: "CommentModeration",
  fields: {
    postId: f.ref("Post", { label: "Post", required: true, immutable: true, onDelete: "cascade", filterable: true }),
    // GAP 1: written by a member, who is not an actor here.
    memberId: f.ref("Member", { label: "Member", nullable: true, onDelete: "setNull", filterable: true }),
    parentId: f.ref("Comment", { label: "Reply to", nullable: true, immutable: true, onDelete: "cascade" }),
    status: f.enum("CommentStatus", { label: "Status", required: true, default: "published", readOnly: true, filterable: true }),
    // Cut down to p, br, a and blockquote before it is stored.
    html: f.text({ label: "Comment" }),
    editedAt: f.datetime({ label: "Edited", nullable: true, readOnly: true }),
    pinnedAt: f.datetime({ label: "Pinned", nullable: true }),
  },
  relations: {
    post: { kind: "belongsTo", target: "Post", foreignKey: "postId" },
    member: { kind: "belongsTo", target: "Member", foreignKey: "memberId" },
    parent: { kind: "belongsTo", target: "Comment", foreignKey: "parentId" },
    replies: { kind: "hasMany", target: "Comment", foreignKey: "parentId" },
  },
  invariants: [
    {
      code: "ONE_LEVEL_OF_REPLIES",
      rule: e.or(e.isNull(e.field("parentId")), e.isNull(e.field("parent", "parentId"))),
      message: "Can not reply to a reply.",
      targetField: "parentId",
    },
    {
      code: "PIN_TOP_LEVEL_ONLY",
      rule: e.or(e.isNull(e.field("pinnedAt")), e.isNull(e.field("parentId"))),
      message: "Only a top-level comment can be pinned.",
      targetField: "pinnedAt",
    },
  ],
});

const Invite = defineEntity({
  label: "Invitation",
  pluralLabel: "Invitations",
  traits: stamped,
  displayField: "email",
  fields: {
    email: f.email({ label: "Email", maxLength: 191, required: true, unique: true, privacy: "pii" }),
    // Never owner. GAP 3: which roles a given role may hand out is a table in Ghost's code.
    role: f.enum("StaffRole", {
      label: "Role",
      required: true,
      default: "contributor",
      filterable: true,
      validate: e.neq(e.field("role"), e.lit("owner")),
      validationMessage: "Nobody can be invited as owner.",
    }),
    status: f.enum("InviteStatus", { label: "Status", required: true, default: "pending", readOnly: true, filterable: true }),
    token: f.string({ label: "Token", maxLength: 191, required: true, unique: true, readOnly: true, privacy: "secret" }),
    // One week after it is made.
    expires: f.datetime({ label: "Expires", required: true, readOnly: true }),
  },
});

/** The site's configuration, one row per key. */
const Setting = defineEntity({
  label: "Setting",
  pluralLabel: "Settings",
  traits: stamped,
  displayField: "key",
  fields: {
    group: f.string({ label: "Group", maxLength: 50, required: true, default: "core", immutable: true, filterable: true }),
    key: f.string({ label: "Key", maxLength: 50, required: true, immutable: true, unique: true, sortable: true, searchable: true }),
    // Text whatever the type: booleans as "true", objects as JSON. Each key has a validator of its own in Ghost.
    value: f.text({ label: "Value", maxLength: 65535 }),
    type: f.enum("SettingType", { label: "Type", required: true, immutable: true }),
    flags: f.string({ label: "Flags", maxLength: 50, immutable: true }),
  },
});

const Integration = defineEntity({
  label: "Integration",
  pluralLabel: "Integrations",
  traits: stamped,
  displayField: "name",
  fields: {
    name: f.string({ label: "Name", maxLength: 191, required: true, sortable: true }),
    slug: slug(),
    type: f.enum("IntegrationType", { label: "Kind", required: true, default: "custom", immutable: true, filterable: true }),
    description: f.string({ label: "Description", maxLength: 2000 }),
    iconImage: image("Icon"),
  },
  relations: {
    apiKeys: { kind: "hasMany", target: "ApiKey", foreignKey: "integrationId", ownedByParent: true },
    webhooks: { kind: "hasMany", target: "Webhook", foreignKey: "integrationId", ownedByParent: true },
  },
});

const ApiKey = defineEntity({
  label: "API key",
  pluralLabel: "API keys",
  traits: stamped,
  displayField: "type",
  fields: {
    type: f.enum("ApiKeyType", { label: "Kind", required: true, immutable: true, filterable: true }),
    secret: f.string({ label: "Secret", minLength: 26, maxLength: 128, required: true, unique: true, readOnly: true, privacy: "secret" }),
    integrationId: f.ref("Integration", { label: "Integration", nullable: true, immutable: true, onDelete: "cascade", filterable: true }),
    // A staff access token is a key that belongs to a person instead.
    userId: f.ref("User", { label: "Staff user", nullable: true, immutable: true, onDelete: "cascade" }),
    lastSeenAt: f.datetime({ label: "Last used", nullable: true, readOnly: true }),
  },
  relations: { integration: { kind: "belongsTo", target: "Integration", foreignKey: "integrationId" } },
});

const Webhook = defineEntity({
  label: "Webhook",
  pluralLabel: "Webhooks",
  traits: stamped,
  displayField: "name",
  fields: {
    integrationId: f.ref("Integration", { label: "Integration", required: true, immutable: true, onDelete: "cascade", filterable: true }),
    name: f.string({ label: "Name", maxLength: 191 }),
    // One of 29 names such as post.published, member.added, site.changed.
    event: f.string({ label: "Event", maxLength: 50, required: true, pattern: "^[a-z]+(\\.[a-z]+)+$" }),
    targetUrl: f.url({ label: "Address", required: true }),
    secret: f.string({ label: "Signing secret", maxLength: 191, privacy: "secret", writeOnly: true }),
    apiVersion: f.string({ label: "API version", maxLength: 50, required: true, default: "v2" }),
    lastTriggeredAt: f.datetime({ label: "Last sent", nullable: true, readOnly: true }),
    lastTriggeredStatus: f.string({ label: "Last result", maxLength: 50, readOnly: true }),
  },
  relations: { integration: { kind: "belongsTo", target: "Integration", foreignKey: "integrationId" } },
});

const Snippet = defineEntity({
  label: "Snippet",
  pluralLabel: "Snippets",
  traits: stamped,
  displayField: "name",
  fields: {
    name: f.string({ label: "Name", maxLength: 191, required: true, unique: true, sortable: true }),
    lexical: f.json({ label: "Content" }),
  },
});

const entities = {
  User,
  Post,
  PostMeta,
  PostAuthor,
  Tag,
  PostTag,
  PostTier,
  PostRevision,
  Member,
  Label,
  MemberLabel,
  Tier,
  MemberTier,
  Offer,
  Subscription,
  Newsletter,
  MemberNewsletter,
  Email,
  Comment,
  Invite,
  Setting,
  Integration,
  ApiKey,
  Webhook,
  Snippet,
};

// ---------------------------------------------------------------------------
// Lifecycles
// ---------------------------------------------------------------------------

/** The staff row of whoever is acting, loaded as `me`. */
const loadMe = { kind: "load", as: "me", entity: "User", by: { identityId: e.ctx.actorId } } as const;

const PostLifecycle = defineStateMachine({
  entity: "Post",
  initial: "draft",
  states: [
    { name: "draft", label: "Draft", tone: "neutral" },
    { name: "scheduled", label: "Scheduled", tone: "info" },
    { name: "published", label: "Published", tone: "success" },
    { name: "sent", label: "Sent", tone: "success", terminal: true },
  ],
  transitions: [
    {
      action: "publish",
      label: "Publish",
      from: ["draft", "scheduled"],
      to: "published",
      permission: "post.publish",
      tone: "success",
      // GAP 7: the same action on an email-only post ends in "sent"; here that is a second action.
      guard: e.not(e.field<boolean>("emailOnly")),
      guardMessage: "An email-only post is sent, not published.",
      confirm: "Publish this now?",
      effects: [
        loadMe,
        { kind: "setFields", target: "self", values: { publishedAt: e.coalesce(e.field("publishedAt"), e.ctx.now), publishedById: e.field("me", "id") } },
        { kind: "emitEvent", event: "post.published", payload: { postId: e.field("id") } },
        {
          kind: "branch",
          condition: e.isNotNull(e.field("newsletterId")),
          then: [{ kind: "enqueueJob", job: "sendNewsletter", payload: { postId: e.field("id") }, dedupKey: e.field("id") }],
        },
      ],
    },
    {
      action: "send",
      label: "Send as email",
      from: ["draft", "scheduled"],
      to: "sent",
      permission: "post.publish",
      tone: "success",
      guard: e.and(e.field<boolean>("emailOnly"), e.isNotNull(e.field("newsletterId"))),
      guardMessage: "Only an email-only post with a newsletter can be sent.",
      confirm: "Send this to the newsletter's subscribers now? It cannot be undone.",
      effects: [
        loadMe,
        { kind: "setFields", target: "self", values: { publishedAt: e.coalesce(e.field("publishedAt"), e.ctx.now), publishedById: e.field("me", "id") } },
        { kind: "enqueueJob", job: "sendNewsletter", payload: { postId: e.field("id") }, dedupKey: e.field("id") },
      ],
    },
    {
      action: "schedule",
      label: "Schedule",
      from: "draft",
      to: "scheduled",
      permission: "post.publish",
      inputDto: "SchedulePost",
      effects: [
        // Ghost allows a time up to two minutes in the past here (GAP: "now minus two minutes").
        {
          kind: "assert",
          condition: e.gt(e.input<string>("publishedAt"), e.ctx.now),
          errorCode: "SCHEDULE_IN_PAST",
          httpCategory: "validation",
          message: "Pick a time in the future.",
        },
        { kind: "setFields", target: "self", values: { publishedAt: e.input("publishedAt") } },
        { kind: "emitEvent", event: "post.scheduled", payload: { postId: e.field("id") } },
      ],
    },
    {
      action: "unschedule",
      label: "Back to draft",
      from: "scheduled",
      to: "draft",
      permission: "post.publish",
      effects: [
        { kind: "setFields", target: "self", values: { publishedAt: e.lit(null) } },
        { kind: "emitEvent", event: "post.unscheduled", payload: { postId: e.field("id") } },
      ],
    },
    {
      // A published post cannot be scheduled; it has to become a draft first.
      action: "unpublish",
      label: "Unpublish",
      from: "published",
      to: "draft",
      permission: "post.publish",
      tone: "warning",
      confirm: "Take this off the site?",
      effects: [{ kind: "emitEvent", event: "post.unpublished", payload: { postId: e.field("id") } }],
    },
  ],
});

/** GAP 7: nobody presses these. The sending job moves the email along. */
const EmailDelivery = defineStateMachine({
  entity: "Email",
  initial: "pending",
  states: [
    { name: "pending", label: "Pending", tone: "neutral" },
    { name: "submitting", label: "Sending", tone: "info", readOnlyRecord: true },
    { name: "submitted", label: "Sent", tone: "success", terminal: true, readOnlyRecord: true },
    { name: "failed", label: "Failed", tone: "danger" },
  ],
  transitions: [
    { action: "start", label: "Start sending", from: "pending", to: "submitting", permission: "email.send" },
    {
      action: "finish",
      label: "Mark as sent",
      from: "submitting",
      to: "submitted",
      permission: "email.send",
      effects: [{ kind: "setFields", target: "self", values: { submittedAt: e.ctx.now } }],
    },
    { action: "fail", label: "Mark as failed", from: "submitting", to: "failed", permission: "email.send" },
    { action: "retry", label: "Try again", from: "failed", to: "pending", permission: "email.send" },
  ],
});

const CommentModeration = defineStateMachine({
  entity: "Comment",
  initial: "published",
  states: [
    { name: "published", label: "Published", tone: "success" },
    { name: "hidden", label: "Hidden", tone: "warning" },
    // Kept as a row so the replies under it still make sense.
    { name: "deleted", label: "Deleted", tone: "neutral", terminal: true, readOnlyRecord: true },
  ],
  transitions: [
    { action: "hide", label: "Hide", from: "published", to: "hidden", permission: "comment.moderate", tone: "warning" },
    { action: "show", label: "Show", from: "hidden", to: "published", permission: "comment.moderate" },
    { action: "remove", label: "Delete", from: ["published", "hidden"], to: "deleted", permission: "comment.moderate", tone: "danger", confirm: "Delete this comment?" },
  ],
});

const NewsletterArchive = defineStateMachine({
  entity: "Newsletter",
  initial: "active",
  states: [
    { name: "active", label: "Active", tone: "success" },
    { name: "archived", label: "Archived", tone: "neutral" },
  ],
  transitions: [
    { action: "archive", label: "Archive", from: "active", to: "archived", permission: "newsletter.manage" },
    { action: "reactivate", label: "Reactivate", from: "archived", to: "active", permission: "newsletter.manage" },
  ],
});

// ---------------------------------------------------------------------------
// The mechanical part
// ---------------------------------------------------------------------------

const { crud } = scaffold({
  entities,
  resources: {
    User: "users",
    Post: "posts",
    Tag: "tags",
    Member: "members",
    Label: "labels",
    Tier: "tiers",
    Offer: "offers",
    Subscription: "subscriptions",
    Newsletter: "newsletters",
    Email: "emails",
    Comment: "comments",
    Invite: "invites",
    Setting: "settings",
    Integration: "integrations",
    Webhook: "webhooks",
    Snippet: "snippets",
  },
});

const ui = combine(
  crud({
    entity: "Post",
    name: "posts",
    path: "/posts",
    read: "post.read",
    write: "post.write",
    remove: "post.delete",
    list: ["title", "type", "status", "visibility", "featured", "publishedAt", "updatedAt"],
    filters: ["type", "status", "visibility", "featured", "newsletterId"],
    sort: { field: "updatedAt", direction: "desc" },
    subtitle: "slug",
    detail: ["type", "visibility", "featured", "newsletterId", "emailRecipientFilter", "emailOnly", "publishedAt", "publishedById", "customExcerpt", "plaintext"],
    // GAP 4: authors and tags belong on this form. GAP 8: so does an editor for `lexical`.
    form: ["title", "type", "visibility", "featured", "newsletterId", "emailRecipientFilter", "emailOnly", "featureImage", "canonicalUrl", "customExcerpt"],
    related: [
      { relation: "authors", title: "Authors", columns: ["authorId", "position"] },
      { relation: "postTags", title: "Tags", columns: ["tagId", "position"] },
      { relation: "comments", title: "Comments", linkToRoute: "commentDetail", columns: ["html", "memberId", "status", "createdAt"] },
      { relation: "revisions", title: "Revisions", columns: ["title", "postStatus", "reason", "createdAt"] },
    ],
    stateMachine: "PostLifecycle",
    history: true,
  }),
  crud({
    entity: "Tag",
    name: "tags",
    path: "/tags",
    read: "tag.read",
    write: "tag.write",
    remove: "tag.delete",
    list: ["name", "slug", "visibility"],
    filters: ["visibility"],
    sort: { field: "name", direction: "asc" },
    subtitle: "slug",
    detail: ["visibility", "description", "accentColor", "metaTitle", "metaDescription"],
    form: ["name", "slug", "accentColor", "featureImage", "description", "metaTitle", "metaDescription"],
  }),
  crud({
    entity: "Member",
    name: "members",
    path: "/members",
    read: "member.read",
    write: "member.manage",
    remove: "member.manage",
    list: ["email", "name", "status", "emailOpenRate", "lastSeenAt", "createdAt"],
    filters: ["status", "emailDisabled"],
    sort: { field: "createdAt", direction: "desc" },
    subtitle: "name",
    detail: ["name", "note", "emailDisabled", "enableCommentNotifications", "emailCount", "emailOpenedCount", "lastSeenAt", "lastCommentedAt"],
    form: ["email", "name", "emailDisabled", "enableCommentNotifications", "note"],
    related: [
      { relation: "subscriptions", title: "Subscriptions", linkToRoute: "subscriptionDetail", columns: ["tierId", "status", "cadence", "expiresAt"] },
      { relation: "memberTiers", title: "Tiers", columns: ["tierId", "expiryAt"] },
      { relation: "memberNewsletters", title: "Newsletters", columns: ["newsletterId"] },
      { relation: "comments", title: "Comments", linkToRoute: "commentDetail", columns: ["html", "postId", "status"] },
    ],
  }),
  crud({
    entity: "Comment",
    name: "comments",
    path: "/comments",
    read: "comment.read",
    write: "comment.moderate",
    list: ["html", "postId", "memberId", "status", "createdAt"],
    filters: ["status", "postId", "memberId"],
    sort: { field: "createdAt", direction: "desc" },
    detail: ["postId", "memberId", "parentId", "editedAt", "pinnedAt", "createdAt"],
    // Comments are written by members on the site; staff only moderate and pin.
    form: ["pinnedAt"],
    create: false,
    related: [{ relation: "replies", title: "Replies", linkToRoute: "commentDetail", columns: ["html", "memberId", "status"] }],
    stateMachine: "CommentModeration",
  }),
  crud({
    entity: "Tier",
    name: "tiers",
    path: "/tiers",
    read: "tier.read",
    write: "tier.manage",
    list: ["name", "type", "visibility", "monthlyPrice", "yearlyPrice", "active"],
    filters: ["type", "active"],
    subtitle: "slug",
    detail: ["type", "visibility", "active", "monthlyPrice", "yearlyPrice", "trialDays", "description"],
    form: ["name", "slug", "type", "visibility", "active", "monthlyPrice", "yearlyPrice", "trialDays", "welcomePageUrl", "description"],
  }),
  crud({
    entity: "Offer",
    name: "offers",
    path: "/offers",
    read: "tier.read",
    write: "tier.manage",
    list: ["name", "code", "tierId", "discountType", "discountAmount", "active"],
    filters: ["tierId", "active"],
    detail: ["code", "tierId", "interval", "discountType", "discountAmount", "duration", "durationInMonths", "active"],
    form: ["name", "code", "tierId", "interval", "discountType", "discountAmount", "duration", "durationInMonths", "active"],
  }),
  crud({
    entity: "Subscription",
    name: "subscriptions",
    path: "/subscriptions",
    read: "member.read",
    write: "member.manage",
    list: ["status", "memberId", "tierId", "type", "cadence", "expiresAt"],
    filters: ["status", "tierId", "memberId"],
    // Made by the payment provider's webhook, never typed in.
    detail: ["memberId", "tierId", "type", "cadence", "amount", "offerId", "expiresAt"],
    nav: false,
  }),
  crud({
    entity: "Newsletter",
    name: "newsletters",
    path: "/newsletters",
    read: "newsletter.read",
    write: "newsletter.manage",
    list: ["name", "slug", "status", "subscribeOnSignup"],
    filters: ["status"],
    sort: { field: "position", direction: "asc" },
    detail: ["slug", "subscribeOnSignup", "senderName", "senderEmail", "description"],
    form: ["name", "slug", "subscribeOnSignup", "senderName", "senderEmail", "description"],
    stateMachine: "NewsletterArchive",
  }),
  crud({
    entity: "Email",
    name: "emails",
    path: "/emails",
    read: "email.read",
    write: "email.send",
    list: ["subject", "postId", "newsletterId", "status", "emailCount", "openedCount", "submittedAt"],
    filters: ["status", "newsletterId"],
    sort: { field: "submittedAt", direction: "desc" },
    detail: ["postId", "newsletterId", "recipientFilter", "emailCount", "deliveredCount", "openedCount", "failedCount", "submittedAt", "error"],
    stateMachine: "EmailDelivery",
  }),
  crud({
    entity: "User",
    name: "users",
    path: "/staff",
    read: "user.read",
    write: "user.manage",
    remove: "user.manage",
    list: ["name", "email", "role", "status", "lastSeen"],
    filters: ["role", "status"],
    sort: { field: "name", direction: "asc" },
    subtitle: "slug",
    detail: ["email", "role", "status", "location", "website", "bio", "lastSeen"],
    form: ["name", "slug", "email", "identityId", "role", "status", "location", "website", "profileImage", "bio"],
  }),
  crud({
    entity: "Invite",
    name: "invites",
    path: "/invitations",
    read: "user.read",
    write: "user.invite",
    remove: "user.invite",
    list: ["email", "role", "status", "expires"],
    filters: ["status", "role"],
    detail: ["role", "status", "expires"],
    form: ["email", "role"],
  }),
  crud({
    entity: "Integration",
    name: "integrations",
    path: "/integrations",
    read: "integration.manage",
    write: "integration.manage",
    remove: "integration.manage",
    list: ["name", "slug", "type"],
    filters: ["type"],
    detail: ["slug", "type", "description"],
    form: ["name", "slug", "type", "iconImage", "description"],
    related: [{ relation: "webhooks", title: "Webhooks", linkToRoute: "webhookDetail", columns: ["name", "event", "targetUrl", "lastTriggeredStatus"] }],
  }),
  crud({
    entity: "Webhook",
    name: "webhooks",
    path: "/webhooks",
    read: "integration.manage",
    write: "integration.manage",
    remove: "integration.manage",
    list: ["name", "event", "targetUrl", "integrationId", "lastTriggeredAt"],
    filters: ["integrationId"],
    detail: ["integrationId", "event", "targetUrl", "apiVersion", "lastTriggeredAt", "lastTriggeredStatus"],
    form: ["integrationId", "name", "event", "targetUrl", "secret", "apiVersion"],
    nav: false,
  }),
  crud({
    entity: "Label",
    name: "labels",
    path: "/labels",
    read: "member.read",
    write: "label.manage",
    remove: "label.manage",
    list: ["name", "slug"],
    detail: ["slug"],
    form: ["name", "slug"],
    nav: false,
  }),
  crud({
    entity: "Snippet",
    name: "snippets",
    path: "/snippets",
    read: "post.read",
    write: "snippet.manage",
    remove: "snippet.manage",
    list: ["name", "updatedAt"],
    detail: ["updatedAt"],
    form: ["name"],
    nav: false,
  }),
  crud({
    entity: "Setting",
    name: "settings",
    // "/settings" belongs to the generated Go application itself.
    path: "/site-settings",
    read: "setting.read",
    write: "setting.manage",
    list: ["key", "group", "type", "value"],
    filters: ["group"],
    sort: { field: "key", direction: "asc" },
    detail: ["group", "type", "flags", "value"],
    // Edited by key, and only the value; the rows themselves come with the installation.
    form: ["value"],
    create: false,
  }),
);

/** The same resource with steps to run around a save. */
const withSteps = <T extends object>(resource: T | undefined, extra: object): T => ({ ...(resource as T), ...extra });

/** A join table's resource: add and remove, nothing to change. */
const joinResource = (entity: string, read: string, write: string) =>
  op.resource({
    entity,
    readPermission: read,
    writePermission: write,
    deletePermission: write,
    listDto: `${entity}Read`,
    detailDto: `${entity}Read`,
    createDto: `${entity}Write`,
    enableUpdate: false,
    enableDelete: true,
  });
const joinDtos = (entity: string) => ({
  [`${entity}Read`]: dto.fromEntity({ sourceEntity: entity, direction: "read", includeMeta: ["id", "position"] }),
  [`${entity}Write`]: dto.fromEntity({ sourceEntity: entity, direction: "write" }),
});

// Row rules. The actor's staff row is found through the join rows that hang on the post.
const editorial = e.or(e.ctx.isTenantAdmin, e.hasRole("administrator"), e.hasRole("editor"));
const coAuthor = e.exists("authors", e.eq(e.field("author", "identityId"), e.ctx.actorId));
const primaryAuthor = e.exists("authors", e.and(e.eq(e.field("author", "identityId"), e.ctx.actorId), e.eq(e.field("position"), e.lit(0))));
const isDraft = e.eq(e.field("status"), e.lit("draft"));

// ---------------------------------------------------------------------------
// The application
// ---------------------------------------------------------------------------

export const ghostApp = defineApp({
  app: {
    id: "ghost",
    name: "Ghost",
    version: "0.1.0",
    description: "Ghost's publishing platform, modelled from its source to see how much of it this format can hold.",
  },
  i18n: { defaultLocale: "en", supportedLocales: ["en"] },
  enums: {
    PostType,
    PostStatus,
    PostVisibility,
    StaffRole,
    UserStatus,
    TagVisibility,
    MemberStatus,
    TierType,
    TierVisibility,
    Cadence,
    DiscountType,
    OfferDuration,
    SubscriptionType,
    SubscriptionStatus,
    NewsletterStatus,
    EmailStatus,
    CommentStatus,
    InviteStatus,
    SettingType,
    IntegrationType,
    ApiKeyType,
  },
  entities,
  stateMachines: { PostLifecycle, EmailDelivery, CommentModeration, NewsletterArchive },

  dtos: {
    ...ui.dtos,
    ...joinDtos("PostAuthor"),
    ...joinDtos("PostTag"),
    ...joinDtos("PostTier"),
    ...joinDtos("MemberLabel"),
    ...joinDtos("MemberTier"),
    MemberNewsletterRead: dto.fromEntity({ sourceEntity: "MemberNewsletter", direction: "read", includeMeta: ["id"] }),
    MemberNewsletterWrite: dto.fromEntity({ sourceEntity: "MemberNewsletter", direction: "write" }),
    PostMetaRead: dto.fromEntity({ sourceEntity: "PostMeta", direction: "read", includeMeta: ["id"] }),
    PostMetaWrite: dto.fromEntity({ sourceEntity: "PostMeta", direction: "write" }),
    PostRevisionRead: dto.fromEntity({ sourceEntity: "PostRevision", direction: "read", includeMeta: true }),
    ApiKeyRead: dto.fromEntity({ sourceEntity: "ApiKey", direction: "read", omit: ["secret"], includeMeta: true }),
    SchedulePost: dto.define({ direction: "write", fields: { publishedAt: f.datetime({ label: "Publish at", required: true }) } }),

    // What the site and the Content API hand out.
    PublicPost: dto.fromEntity({
      sourceEntity: "Post",
      direction: "read",
      pick: ["title", "slug", "html", "customExcerpt", "featureImage", "featured", "visibility", "publishedAt"],
      includeMeta: ["id"],
    }),
    MagicLinkRequest: dto.define({ direction: "write", fields: { email: f.email({ required: true, privacy: "pii" }), emailType: f.string({ required: true, pattern: "^(signin|signup|subscribe)$" }) } }),
    NewComment: dto.define({
      direction: "write",
      fields: { memberToken: f.string({ required: true, privacy: "secret" }), postId: f.ref("Post", { required: true }), parentId: f.ref("Comment"), html: f.text({ required: true, maxLength: 20000 }) },
    }),
    TransferOwnership: dto.define({ direction: "write", fields: { toUserId: f.ref("User", { required: true }) } }),
    StripeEvent: dto.define({ direction: "write", fields: { id: f.string({ required: true }), type: f.string({ required: true }), data: f.json({ required: true }) } }),
  },

  hooks: {
    renderPost: defineHook({
      description: "GAP 8. Renders the editor's document to HTML, and the HTML to plain text.",
      mode: "pure",
      input: { lexical: f.json() },
      output: { html: f.text(), plaintext: f.text() },
    }),
    uniqueSlug: defineHook({
      description:
        "GAP 9. Makes a slug from a title or name: lower case and dashes, at most 185 characters, -2, -3 and so on when it is taken, and a suffix for the reserved words ghost, rss and amp.",
      mode: "transactional",
      input: { text: f.string({ required: true }), kind: f.string({ required: true }), current: f.string() },
      output: { slug: f.string({ required: true }) },
    }),
    sendNewsletter: defineHook({
      description:
        "GAP 6. Makes the post's one email, freezes its recipients (the members matching the post's filter who subscribe to the newsletter), and hands them to the mail provider in batches of a thousand.",
      mode: "externalIo",
      portName: "BulkEmail",
      input: { postId: f.ref("Post", { required: true }) },
      output: { emailId: f.ref("Email", { required: true }), recipients: f.int({ required: true }) },
    }),
    publishDuePosts: defineHook({
      description: "GAP 5. Publishes every scheduled post whose time has come, as the scheduler integration would by calling the API at that minute.",
      mode: "transactional",
      input: {},
      output: { published: f.int({ required: true }) },
    }),
    memberFromToken: defineHook({
      description: "GAP 1. Says which member a signed session or one-time code belongs to, and whether they may read and comment on a post given its visibility and tiers.",
      mode: "transactional",
      input: { token: f.string({ required: true }), postId: f.ref("Post") },
      output: { memberId: f.ref("Member", { nullable: true }), mayRead: f.bool({ required: true }), mayComment: f.bool({ required: true }) },
    }),
    createMagicLink: defineHook({
      description: "Makes a single-use sign-in token for an email address, creating the member on first sign-up.",
      mode: "transactional",
      input: { email: f.email({ required: true }), emailType: f.string({ required: true }) },
      output: { link: f.url({ required: true }) },
    }),
    syncStripe: defineHook({
      description: "Applies a Stripe event: customers, subscriptions and their status, the member's tier, and with them the member's own status.",
      mode: "transactional",
      portName: "Stripe",
      input: { type: f.string({ required: true }), data: f.json({ required: true }) },
      output: { memberId: f.ref("Member", { nullable: true }) },
    }),
    deliverWebhooks: defineHook({
      description: "Posts an event to every webhook registered for its name. Nothing is sent while content is being imported.",
      mode: "externalIo",
      portName: "Webhooks",
      input: { event: f.string({ required: true }), recordId: f.field(t.uuid(), { required: true }) },
      output: { sent: f.int({ required: true }) },
    }),
    changeAccountRole: defineHook({
      description: "GAP 3. Changes the role an account holds; the format has no step that can.",
      mode: "transactional",
      input: { identityId: f.field(t.uuid(), { required: true }), role: f.string({ required: true }) },
      output: { changed: f.bool({ required: true }) },
    }),
  },

  errors: {
    SCHEDULE_IN_PAST: { code: "SCHEDULE_IN_PAST", category: "validation", message: "Pick a time in the future." },
    NOT_OWNER: { code: "NOT_OWNER", category: "forbidden", message: "Only the owner can hand the site over." },
    NEW_OWNER_NOT_ADMIN: { code: "NEW_OWNER_NOT_ADMIN", category: "domainRule", message: "The new owner must be an active administrator." },
    COMMENTING_NOT_ALLOWED: { code: "COMMENTING_NOT_ALLOWED", category: "forbidden", message: "You cannot comment on this post." },
  },

  security: {
    tenancy: { mode: "single" },
    authSchemes: [
      { kind: "sessionCookie", cookieName: "ghost-admin-api-session", ttlMinutes: 259200, sameSite: "lax", requireMfaForAdmins: true },
      { kind: "apiKey", headerName: "Authorization", prefix: "Ghost ", scopedPermissions: true },
    ],
    passwordPolicy: { minLength: 10 },
    audit: { enabled: true },
    permissions: {
      "post.read": { description: "See posts and pages" },
      "post.write": { description: "Write and change posts" },
      "post.delete": { description: "Delete posts" },
      "post.publish": { description: "Publish, schedule and unpublish" },
      "tag.read": { description: "See tags" },
      "tag.write": { description: "Create and change tags" },
      "tag.delete": { description: "Delete tags" },
      "member.read": { description: "See members and their subscriptions" },
      "member.manage": { description: "Change members" },
      "label.manage": { description: "Change member labels" },
      "comment.read": { description: "See comments" },
      "comment.moderate": { description: "Hide, delete and pin comments" },
      "tier.read": { description: "See tiers and offers" },
      "tier.manage": { description: "Change tiers and offers" },
      "newsletter.read": { description: "See newsletters" },
      "newsletter.manage": { description: "Change newsletters" },
      "email.read": { description: "See emails and their figures" },
      "email.send": { description: "Send and retry emails", sensitive: true },
      "user.read": { description: "See staff" },
      "user.manage": { description: "Change staff", sensitive: true },
      "user.invite": { description: "Invite staff" },
      "snippet.manage": { description: "Change snippets" },
      "setting.read": { description: "See settings" },
      "setting.manage": { description: "Change settings", sensitive: true },
      "integration.manage": { description: "Manage integrations, keys and webhooks", sensitive: true },
    },
    // From permissions-data.ts. Super Editor and the four integration roles are left out.
    roles: {
      owner: { label: "Owner", isAdmin: true, grants: { "*": "all" } },
      administrator: { label: "Administrator", grants: { "*": "all" } },
      editor: {
        label: "Editor",
        grants: {
          "post.read": true,
          "post.write": true,
          "post.delete": true,
          "post.publish": true,
          "tag.read": true,
          "tag.write": true,
          "tag.delete": true,
          "tier.read": true,
          "newsletter.read": true,
          "email.read": true,
          "email.send": true,
          "user.read": true,
          "user.manage": true,
          "user.invite": true,
          "snippet.manage": true,
          "setting.read": true,
        },
      },
      author: {
        label: "Author",
        grants: {
          "post.read": true,
          "post.write": true,
          "post.delete": true,
          "post.publish": true,
          "tag.read": true,
          "tag.write": true,
          "tier.read": true,
          "newsletter.read": true,
          "email.read": true,
          "user.read": true,
          "setting.read": true,
        },
      },
      contributor: {
        label: "Contributor",
        grants: { "post.read": true, "post.write": true, "post.delete": true, "tag.read": true, "user.read": true, "setting.read": true },
      },
    },
    rowPolicies: [
      {
        // An author changes posts they are an author of; a contributor only while those are drafts.
        // GAP 2: what is missing is that neither may change the list of authors, and a contributor not the tags.
        entity: "Post",
        operations: ["update"],
        rule: e.or(editorial, e.and(e.hasRole("author"), coAuthor), e.and(e.hasRole("contributor"), coAuthor, isDraft)),
      },
      {
        // Deleting takes the primary author.
        entity: "Post",
        operations: ["delete"],
        rule: e.or(editorial, e.and(e.hasRole("author"), primaryAuthor), e.and(e.hasRole("contributor"), primaryAuthor, isDraft)),
      },
      { entity: "Post", operations: ["transition"], rule: e.or(editorial, e.and(e.hasRole("author"), coAuthor)) },
      {
        // Anyone changes their own profile. An editor changes authors and contributors, and the owner's row is the owner's.
        // GAP 3: this reads the role kept on the row, not the one the account holds.
        entity: "User",
        operations: ["update"],
        rule: e.or(
          e.eq(e.field("identityId"), e.ctx.actorId),
          e.ctx.isTenantAdmin,
          e.and(e.hasRole("administrator"), e.neq(e.field("role"), e.lit("owner"))),
          e.and(e.hasRole("editor"), e.inList(e.field("role"), e.list(["author", "contributor"]))),
        ),
      },
      {
        // The owner is never deleted. Deleting anyone else hands their posts to the owner first.
        entity: "User",
        operations: ["delete"],
        rule: e.and(
          e.neq(e.field("role"), e.lit("owner")),
          e.or(e.ctx.isTenantAdmin, e.hasRole("administrator"), e.and(e.hasRole("editor"), e.inList(e.field("role"), e.list(["author", "contributor"])))),
        ),
      },
    ],
  },

  operations: {
    ...ui.operations,

    posts: withSteps(ui.operations["posts"], {
      beforeSave: [
        { kind: "callHook", hook: "renderPost", input: { lexical: e.input("lexical") }, outputAs: "rendered" },
        { kind: "callHook", hook: "uniqueSlug", input: { text: e.input("title"), kind: e.lit("post"), current: e.field("slug") }, outputAs: "slugged" },
        { kind: "setFields", target: "self", values: { html: e.field("rendered", "html"), plaintext: e.field("rendered", "plaintext"), slug: e.field("slugged", "slug") } },
      ],
      afterSave: [
        loadMe,
        // The first save makes the writer the post's first author; at least one is always required.
        {
          kind: "branch",
          condition: e.eq(e.count("authors"), e.lit(0)),
          then: [{ kind: "createEntity", entity: "PostAuthor", values: { postId: e.field("id"), authorId: e.field("me", "id"), position: e.lit(0) } }],
        },
        { kind: "createEntity", entity: "PostRevision", values: { postId: e.field("id"), authorId: e.field("me", "id"), title: e.field("title"), lexical: e.field("lexical"), postStatus: e.field("status") } },
        { kind: "enqueueJob", job: "deliverWebhooks", payload: { event: e.lit("post.edited"), recordId: e.field("id") } },
      ],
    }),

    tags: withSteps(ui.operations["tags"], {
      beforeSave: [
        { kind: "setFields", target: "self", values: { visibility: e.ifElse(e.startsWith(e.input("name"), e.lit("#")), e.lit("internal"), e.lit("public")) } },
      ],
    }),

    postAuthors: joinResource("PostAuthor", "post.read", "post.write"),
    postTags: joinResource("PostTag", "post.read", "post.write"),
    postTiers: joinResource("PostTier", "post.read", "post.write"),
    memberLabels: joinResource("MemberLabel", "member.read", "member.manage"),
    memberTiers: joinResource("MemberTier", "member.read", "member.manage"),
    memberNewsletters: joinResource("MemberNewsletter", "member.read", "member.manage"),
    postMeta: op.resource({
      entity: "PostMeta",
      readPermission: "post.read",
      writePermission: "post.write",
      listDto: "PostMetaRead",
      detailDto: "PostMetaRead",
      createDto: "PostMetaWrite",
      updateDto: "PostMetaWrite",
    }),
    postRevisions: op.resource({
      entity: "PostRevision",
      readPermission: "post.read",
      writePermission: "post.write",
      listDto: "PostRevisionRead",
      detailDto: "PostRevisionRead",
      enableCreate: false,
      enableUpdate: false,
    }),
    apiKeys: op.resource({
      entity: "ApiKey",
      readPermission: "integration.manage",
      writePermission: "integration.manage",
      listDto: "ApiKeyRead",
      detailDto: "ApiKeyRead",
      enableCreate: false,
      enableUpdate: false,
    }),

    // A list of pages is the list of posts with one condition added.
    pages: op.query({
      description: "Pages: the posts whose kind is page.",
      auth: { kind: "permission", permission: "post.read" },
      entity: "Post",
      outputDto: "PostRead",
      cardinality: "paged",
      pagination: { style: "offset", defaultPageSize: 30, maxPageSize: 100 },
      sortableFields: ["title", "updatedAt"],
      defaultSort: { field: "updatedAt", direction: "desc" },
      defaultWhere: e.eq(e.field("type"), e.lit("page")),
    }),

    transferOwnership: op.command({
      description: "Hand the site to an administrator; the old owner becomes an administrator.",
      auth: { kind: "expression", rule: e.hasRole("owner") },
      inputDto: "TransferOwnership",
      errors: ["NEW_OWNER_NOT_ADMIN"],
      transport: { http: { method: "PUT", path: "/api/admin/users/owner" } },
      steps: [
        loadMe,
        { kind: "load", as: "next", entity: "User", by: { id: e.input("toUserId") }, required: true },
        {
          kind: "assert",
          condition: e.and(e.eq(e.field("next", "role"), e.lit("administrator")), e.eq(e.field("next", "status"), e.lit("active"))),
          errorCode: "NEW_OWNER_NOT_ADMIN",
          message: "The new owner must be an active administrator.",
        },
        { kind: "updateEntity", entity: "User", id: e.field("next", "id"), values: { role: e.lit("owner") } },
        { kind: "updateEntity", entity: "User", id: e.field("me", "id"), values: { role: e.lit("administrator") } },
        // GAP 3: the rows now say so; the accounts have to be told separately.
        { kind: "callHook", hook: "changeAccountRole", input: { identityId: e.field("next", "identityId"), role: e.lit("owner") } },
        { kind: "callHook", hook: "changeAccountRole", input: { identityId: e.field("me", "identityId"), role: e.lit("administrator") } },
      ],
    }),

    // -- The site: readers and members ---------------------------------------

    publishedPosts: op.query({
      description: "What anyone may read. GAP 1: posts for members, payers or tiers need to know who is asking.",
      auth: { kind: "public" },
      entity: "Post",
      outputDto: "PublicPost",
      cardinality: "paged",
      pagination: { style: "offset", defaultPageSize: 15, maxPageSize: 100 },
      filterableFields: ["featured"],
      sortableFields: ["publishedAt"],
      defaultSort: { field: "publishedAt", direction: "desc" },
      defaultWhere: e.and(e.eq(e.field("status"), e.lit("published")), e.eq(e.field("type"), e.lit("post")), e.eq(e.field("visibility"), e.lit("public"))),
      cacheTtlSeconds: 60,
      cacheTags: ["posts"],
      transport: { http: { method: "GET", path: "/ghost/api/content/posts" } },
    }),

    sendMagicLink: op.command({
      description: "Email a sign-in link to a member, or a sign-up link to somebody new.",
      auth: { kind: "public" },
      inputDto: "MagicLinkRequest",
      rateLimit: { requestsPerMinute: 5, keyBy: "ip" },
      transport: { http: { method: "POST", path: "/members/api/send-magic-link" } },
      steps: [
        { kind: "callHook", hook: "createMagicLink", input: { email: e.input("email"), emailType: e.input("emailType") }, outputAs: "made" },
        { kind: "queueEmail", to: e.input("email"), template: "magicLink", variables: { link: e.field("made", "link") } },
      ],
    }),

    addComment: op.command({
      description: "A member comments on a post, or replies to a comment.",
      // GAP 1: public, because the member is not an actor; who they are comes out of a hook.
      auth: { kind: "public" },
      inputDto: "NewComment",
      outputDto: "CommentRead",
      errors: ["COMMENTING_NOT_ALLOWED"],
      rateLimit: { requestsPerMinute: 10, keyBy: "ip" },
      transport: { http: { method: "POST", path: "/members/api/comments" } },
      steps: [
        { kind: "callHook", hook: "memberFromToken", input: { token: e.input("memberToken"), postId: e.input("postId") }, outputAs: "reader" },
        {
          kind: "assert",
          condition: e.field<boolean>("reader", "mayComment"),
          errorCode: "COMMENTING_NOT_ALLOWED",
          httpCategory: "forbidden",
          message: "You cannot comment on this post.",
        },
        {
          kind: "createEntity",
          as: "comment",
          entity: "Comment",
          values: { postId: e.input("postId"), parentId: e.input("parentId"), memberId: e.field("reader", "memberId"), html: e.input("html") },
        },
        { kind: "updateEntity", entity: "Member", id: e.field("reader", "memberId"), values: { lastCommentedAt: e.ctx.now } },
      ],
    }),

    stripeWebhook: op.webhook({
      description: "Stripe reports a checkout, a renewal, a cancellation.",
      provider: "stripe",
      verification: { kind: "hmacSha256", header: "Stripe-Signature", secretEnv: "STRIPE_WEBHOOK_SECRET", timestampToleranceSeconds: 300 },
      eventIdPath: "id",
      inputDto: "StripeEvent",
      transport: { http: { method: "POST", path: "/members/webhooks/stripe" } },
      steps: [{ kind: "callHook", hook: "syncStripe", input: { type: e.input("type"), data: e.input("data") } }],
    }),
  },

  async: {
    events: {
      "post.published": asyncDsl.event({ version: 1, outbox: true, externalWebhook: true, payload: { postId: f.ref("Post", { required: true }) } }),
      "post.unpublished": asyncDsl.event({ version: 1, outbox: true, externalWebhook: true, payload: { postId: f.ref("Post", { required: true }) } }),
      "post.scheduled": asyncDsl.event({ version: 1, outbox: true, externalWebhook: true, payload: { postId: f.ref("Post", { required: true }) } }),
      "post.unscheduled": asyncDsl.event({ version: 1, outbox: true, externalWebhook: true, payload: { postId: f.ref("Post", { required: true }) } }),
    },
    jobs: {
      sendNewsletter: asyncDsl.job({
        payload: { postId: f.ref("Post", { required: true }) },
        retry: { maxAttempts: 3, initialDelaySeconds: 60, backoff: "exponential", deadLetter: true },
        timeoutSeconds: 3600,
        concurrency: 2,
        dedupWindowSeconds: 86400,
        steps: [{ kind: "callHook", hook: "sendNewsletter", input: { postId: e.input("postId") }, outputAs: "mailing" }],
      }),
      publishDuePosts: asyncDsl.job({
        payload: {},
        retry: { maxAttempts: 1, initialDelaySeconds: 0, backoff: "fixed" },
        steps: [{ kind: "callHook", hook: "publishDuePosts", input: {} }],
      }),
      deliverWebhooks: asyncDsl.job({
        payload: { event: f.string({ required: true }), recordId: f.field(t.uuid(), { required: true }) },
        retry: { maxAttempts: 5, initialDelaySeconds: 60, backoff: "exponential" },
        steps: [{ kind: "callHook", hook: "deliverWebhooks", input: { event: e.input("event"), recordId: e.input("recordId") } }],
      }),
    },
    schedules: {
      // GAP 5: looked for every minute. Ghost instead sets a timer for each post's own time.
      publishing: asyncDsl.schedule({ cron: "* * * * *", scope: "global", job: "publishDuePosts", enabledByDefault: true }),
    },
    emailTemplates: {
      magicLink: asyncDsl.emailTemplate({ subject: "Your sign-in link", variables: { link: f.url({ required: true }) } }),
    },
    externalPorts: {
      bulkEmail: asyncDsl.externalPort({
        category: "email",
        description: "The bulk mail provider (Mailgun).",
        operations: {
          sendBatch: { input: { emailId: f.ref("Email", { required: true }), recipients: f.json({ required: true }) }, output: { providerId: f.string({ required: true }) }, timeoutSeconds: 60 },
        },
      }),
      stripe: asyncDsl.externalPort({
        category: "payment",
        description: "Stripe: checkout sessions, the billing portal, products and prices for tiers, coupons for offers.",
        operations: {
          createCheckoutSession: { input: { tierId: f.ref("Tier", { required: true }), cadence: f.string({ required: true }), email: f.email() }, output: { url: f.url({ required: true }) } },
        },
      }),
    },
  },

  ui: {
    defaultRoute: "posts",
    routes: {
      ...ui.routes,
      pages: { path: "/pages", view: "pageList", permission: "post.read" },
    },
    navigation: [
      { items: [...ui.nav.filter((item) => item.route === "posts"), { label: "Pages", route: "pages", permission: "post.read" }, ...ui.nav.filter((item) => ["tags", "members", "comments"].includes(item.route))] },
      { label: "Membership", items: ui.nav.filter((item) => ["tiers", "offers", "newsletters", "emails"].includes(item.route)) },
      { label: "Settings", items: ui.nav.filter((item) => ["users", "invites", "integrations", "settings"].includes(item.route)) },
    ],
    views: {
      ...ui.views,
      pageList: view.list({
        title: "Pages",
        source: "pages",
        columns: [
          { field: "title", sortable: true, linkToRoute: "postDetail" },
          { field: "status", presentation: "badge" },
          { field: "updatedAt", presentation: "datetime", sortable: true },
        ],
      }),
    },
  },
});
