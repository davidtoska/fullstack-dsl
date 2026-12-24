import {
  asyncDsl,
  defineApp,
  defineEntity,
  defineEnum,
  defineHook,
  defineStateMachine,
  defineStruct,
  dto,
  e,
  f,
  op,
  t,
  view,
} from "../../toolkit/index.ts";

/**
 * Production-grade reference specification: Multi-tenant Invoicing SaaS.
 *
 * Completely independent of any database, backend language, or frontend UI
 * framework. Every rule, relation, DTO, workflow, security scope, background
 * job, and view compiles into a single validated canonical JSON IR.
 */

const Address = defineStruct(
  {
    street: f.string({ maxLength: 160, required: true, label: { en: "Street", nb: "Gateadresse" } }),
    postalCode: f.string({ maxLength: 20, required: true, label: { en: "Postal code", nb: "Postnummer" } }),
    city: f.string({ maxLength: 100, required: true, label: { en: "City", nb: "Poststed" } }),
    country: f.string({
      format: "countryCode",
      minLength: 2,
      maxLength: 2,
      default: "NO",
      required: true,
      label: { en: "Country", nb: "Land" },
    }),
  },
  { en: "Postal address value object", nb: "Postadresse" },
);

const InvoiceStatus = defineEnum([
  { value: "draft", label: { en: "Draft", nb: "Utkast" }, tone: "neutral" },
  { value: "issued", label: { en: "Issued", nb: "Sendt" }, tone: "info" },
  { value: "overdue", label: { en: "Overdue", nb: "Forfalt" }, tone: "warning" },
  { value: "paid", label: { en: "Paid", nb: "Betalt" }, tone: "success" },
  { value: "cancelled", label: { en: "Cancelled", nb: "Kansellert" }, tone: "danger" },
]);

const PaymentMethod = defineEnum([
  { value: "bank_transfer", label: { en: "Bank transfer", nb: "Bankoverføring" } },
  { value: "card", label: { en: "Card", nb: "Kort" } },
  { value: "vipps", label: { en: "Vipps", nb: "Vipps" } },
]);

const Customer = defineEntity({
  label: { en: "Customer", nb: "Kunde" },
  pluralLabel: { en: "Customers", nb: "Kunder" },
  primaryKey: { kind: "uuidv7" },
  traits: ["timestamps", "versioned", "tenantScoped", "owned", "auditable", "archivable", "taggable"],
  displayField: "name",
  fields: {
    name: f.string({
      maxLength: 120,
      required: true,
      sortable: true,
      searchable: true,
      label: { en: "Company name", nb: "Firmanavn" },
    }),
    orgNumber: f.string({
      maxLength: 32,
      unique: true,
      searchable: true,
      label: { en: "Organization number", nb: "Organisasjonsnummer" },
    }),
    email: f.email({
      required: true,
      searchable: true,
      label: { en: "Billing email", nb: "Faktura-e-post" },
    }),
    billingAddress: f.struct("Address", {
      required: true,
      detailOnly: true,
      label: { en: "Billing address", nb: "Fakturaadresse" },
    }),
    creditLimit: f.money({
      defaultCurrency: "NOK",
      minMinor: 0,
      sortable: true,
      label: { en: "Credit limit", nb: "Kredittgrense" },
    }),
    active: f.bool({
      default: true,
      filterable: true,
      label: { en: "Active", nb: "Aktiv" },
    }),
    notes: f.text({
      maxLength: 10_000,
      detailOnly: true,
      label: { en: "Internal notes", nb: "Interne notater" },
    }),
    // Stamped from the creating actor's team by the server; decides the "team" row scope.
    teamId: f.field(t.uuid(), { readOnly: true, filterable: true, label: { en: "Team", nb: "Team" } }),
  },
  relations: {
    invoices: {
      kind: "hasMany",
      target: "Invoice",
      foreignKey: "customerId",
      inverse: "customer",
      onDelete: "restrict",
      label: { en: "Invoices", nb: "Fakturaer" },
    },
  },
  indexes: [
    { fields: ["active", "name"] },
    { fields: ["email"], unique: true, where: e.isNull(e.field("archivedAt")) },
  ],
  fullText: [{ name: "customers_fts", fields: ["name", "orgNumber", "email"] }],
});

const Product = defineEntity({
  label: { en: "Product", nb: "Produkt" },
  pluralLabel: { en: "Products", nb: "Produkter" },
  primaryKey: { kind: "uuidv7" },
  traits: ["timestamps", "versioned", "tenantScoped", "archivable"],
  displayField: "name",
  fields: {
    sku: f.slug({ maxLength: 40, unique: true, required: true, sortable: true, searchable: true }),
    name: f.string({ maxLength: 120, required: true, sortable: true, searchable: true }),
    unitPrice: f.money({ defaultCurrency: "NOK", minMinor: 0, required: true, sortable: true }),
    vatRatePercent: f.decimal({ precision: 5, scale: 2, min: "0.00", max: "100.00", default: "25.00", required: true }),
    active: f.bool({ default: true, filterable: true }),
  },
});

const Invoice = defineEntity({
  label: { en: "Invoice", nb: "Faktura" },
  pluralLabel: { en: "Invoices", nb: "Fakturaer" },
  primaryKey: { kind: "uuidv7" },
  traits: [
    "timestamps",
    "versioned",
    "tenantScoped",
    "owned",
    "auditable",
    "archivable",
    "commentable",
    "attachable",
  ],
  stateMachine: "InvoiceLifecycle",
  stateField: "status",
  displayField: "invoiceNumber",
  sequences: [{ field: "invoiceNumber", prefix: "INV", padding: 5, resetPeriod: "yearly" }],
  fields: {
    invoiceNumber: f.string({
      maxLength: 32,
      unique: true,
      immutable: true,
      readOnly: true,
      sortable: true,
      searchable: true,
      label: { en: "Invoice #", nb: "Fakturanr." },
    }),
    customerId: f.ref("Customer", {
      required: true,
      filterable: true,
      onDelete: "restrict",
      label: { en: "Customer", nb: "Kunde" },
    }),
    status: f.enum("InvoiceStatus", {
      required: true,
      default: "draft",
      readOnly: true,
      filterable: true,
      sortable: true,
      label: { en: "Status", nb: "Status" },
    }),
    issueDate: f.date({ required: true, sortable: true, label: { en: "Issue date", nb: "Fakturadato" } }),
    dueDate: f.date({ required: true, sortable: true, label: { en: "Due date", nb: "Forfallsdato" } }),
    paymentMethod: f.enum("PaymentMethod", {
      default: "bank_transfer",
      required: true,
      label: { en: "Payment method", nb: "Betalingsmåte" },
    }),
    bankAccountReference: f.string({
      maxLength: 64,
      label: { en: "Bank reference (KID)", nb: "KID-nummer" },
    }),
    total: f.money({
      defaultCurrency: "NOK",
      minMinor: 0,
      readOnly: true,
      sortable: true,
      label: { en: "Total", nb: "Totalbeløp" },
    }),
    paidAt: f.datetime({ nullable: true, readOnly: true, label: { en: "Paid at", nb: "Betalt" } }),
    notes: f.text({ maxLength: 4_000, detailOnly: true, label: { en: "Notes", nb: "Notater" } }),
    // Stamped from the creating actor's team by the server; decides the "team" row scope.
    teamId: f.field(t.uuid(), { readOnly: true, filterable: true, label: { en: "Team", nb: "Team" } }),
  },
  relations: {
    customer: {
      kind: "belongsTo",
      target: "Customer",
      foreignKey: "customerId",
      inverse: "invoices",
      onDelete: "restrict",
    },
    lines: {
      kind: "hasMany",
      target: "InvoiceLine",
      foreignKey: "invoiceId",
      inverse: "invoice",
      onDelete: "cascade",
      ownedByParent: true,
    },
    payments: {
      kind: "hasMany",
      target: "Payment",
      foreignKey: "invoiceId",
      inverse: "invoice",
      onDelete: "restrict",
    },
  },
  indexes: [
    { fields: ["customerId", "issueDate"] },
    { fields: ["status", "dueDate"] },
  ],
  invariants: [
    {
      code: "DUE_DATE_BEFORE_ISSUE",
      rule: e.gte(e.field<string>("dueDate"), e.field<string>("issueDate")),
      targetField: "dueDate",
      message: {
        en: "Due date cannot be earlier than the issue date.",
        nb: "Forfallsdato kan ikke være tidligere enn fakturadato.",
      },
    },
  ],
});

const InvoiceLine = defineEntity({
  label: { en: "Invoice line", nb: "Fakturalinje" },
  primaryKey: { kind: "uuidv7" },
  traits: ["tenantScoped", "ordered"],
  fields: {
    invoiceId: f.ref("Invoice", { required: true, onDelete: "cascade" }),
    productId: f.ref("Product", { nullable: true, onDelete: "setNull" }),
    description: f.string({ maxLength: 240, required: true }),
    quantity: f.decimal({ precision: 12, scale: 3, min: "0.001", required: true }),
    unitPrice: f.money({ defaultCurrency: "NOK", minMinor: 0, required: true }),
    lineTotal: f.money({ defaultCurrency: "NOK", minMinor: 0, readOnly: true }),
  },
  relations: {
    invoice: { kind: "belongsTo", target: "Invoice", foreignKey: "invoiceId", inverse: "lines" },
  },
  indexes: [{ fields: ["invoiceId", "position"] }],
});

const Payment = defineEntity({
  label: { en: "Payment", nb: "Betaling" },
  primaryKey: { kind: "uuidv7" },
  traits: ["timestamps", "tenantScoped", "auditable"],
  fields: {
    invoiceId: f.ref("Invoice", { required: true, onDelete: "restrict" }),
    amount: f.money({ defaultCurrency: "NOK", minMinor: 1, required: true }),
    method: f.enum("PaymentMethod", { required: true }),
    externalRef: f.string({ maxLength: 120, unique: true }),
    receivedAt: f.datetime({ required: true }),
  },
  relations: {
    invoice: { kind: "belongsTo", target: "Invoice", foreignKey: "invoiceId", inverse: "payments" },
  },
});

const InvoiceLifecycle = defineStateMachine({
  entity: "Invoice",
  initial: "draft",
  states: [
    { name: "draft", label: { en: "Draft", nb: "Utkast" }, tone: "neutral" },
    {
      name: "issued",
      label: { en: "Issued", nb: "Sendt" },
      tone: "info",
      lockFields: ["customerId", "issueDate", "total"],
    },
    {
      name: "overdue",
      label: { en: "Overdue", nb: "Forfalt" },
      tone: "warning",
      readOnlyRecord: true,
    },
    {
      name: "paid",
      label: { en: "Paid", nb: "Betalt" },
      tone: "success",
      terminal: true,
      readOnlyRecord: true,
    },
    {
      name: "cancelled",
      label: { en: "Cancelled", nb: "Kansellert" },
      tone: "danger",
      terminal: true,
      readOnlyRecord: true,
    },
  ],
  transitions: [
    {
      action: "issue",
      label: { en: "Issue invoice", nb: "Send faktura" },
      from: "draft",
      to: "issued",
      permission: "invoice.issue",
      tone: "info",
      guard: e.and(
        e.gt(e.count("lines"), e.lit(0)),
        e.gt(e.moneyAmount(e.field("total")), e.lit(0)),
      ),
      guardMessage: {
        en: "An invoice must have at least one line and a positive total before issuing.",
        nb: "En faktura må ha minst én linje og positiv sum før den kan sendes.",
      },
      confirm: {
        en: "Issue this invoice and notify the customer?",
        nb: "Sende denne fakturaen og varsle kunden?",
      },
      effects: [
        {
          kind: "emitEvent",
          event: "invoice.issued",
          payload: {
            invoiceId: e.field("id"),
            customerId: e.field("customerId"),
            total: e.field("total"),
          },
        },
        {
          kind: "enqueueJob",
          job: "generateInvoicePdf",
          payload: { invoiceId: e.field("id") },
          dedupKey: e.field("id"),
        },
        {
          kind: "queueEmail",
          to: e.field("customer", "email"),
          template: "invoiceIssued",
          variables: {
            invoiceNumber: e.field("invoiceNumber"),
            dueDate: e.field("dueDate"),
          },
        },
      ],
    },
    {
      action: "markOverdue",
      label: { en: "Mark overdue", nb: "Marker forfalt" },
      from: "issued",
      to: "overdue",
      permission: "invoice.write",
      guard: e.lt(e.field<string>("dueDate"), e.ctx.today),
    },
    {
      action: "markPaid",
      label: { en: "Mark paid", nb: "Marker betalt" },
      from: ["issued", "overdue"],
      to: "paid",
      permission: "payment.record",
      tone: "success",
      effects: [
        { kind: "setFields", target: "self", values: { paidAt: e.ctx.now } },
        {
          kind: "notify",
          recipient: e.field("ownerId"),
          tone: "success",
          title: { en: "Invoice paid", nb: "Faktura betalt" },
          body: e.field("invoiceNumber"),
          entityRef: { entity: "Invoice", id: e.field("id") },
        },
      ],
    },
    {
      action: "cancel",
      label: { en: "Cancel invoice", nb: "Kanseller faktura" },
      from: ["draft", "issued", "overdue"],
      to: "cancelled",
      permission: "invoice.cancel",
      tone: "danger",
      requireReason: true,
      confirm: {
        en: "Cancel this invoice? Cancelled invoices cannot be reopened.",
        nb: "Kansellere fakturaen? Kansellerte fakturaer kan ikke gjenåpnes.",
      },
    },
  ],
});

export const invoicingApp = defineApp({
  app: {
    id: "invoicing-saas",
    name: { en: "Nordic Invoicing", nb: "Nordisk Faktura" },
    version: "1.0.0",
    description: {
      en: "Multi-tenant B2B invoicing, customers, and payment tracking.",
      nb: "Flerbrukertjeneste for B2B-fakturering, kunder og betalingsoppfølging.",
    },
  },

  i18n: {
    defaultLocale: "en",
    supportedLocales: ["en", "nb"],
    fallbackLocale: "en",
    defaultCurrency: "NOK",
    defaultTimezone: "Europe/Oslo",
  },

  enums: {
    InvoiceStatus,
    PaymentMethod,
  },

  structs: {
    Address,
  },

  entities: {
    Customer,
    Product,
    Invoice,
    InvoiceLine,
    Payment,
  },

  stateMachines: {
    InvoiceLifecycle,
  },

  hooks: {
    renderInvoicePdf: defineHook({
      description: { en: "Render a compliant PDF document for an issued invoice." },
      mode: "externalIo",
      portName: "PdfRenderer",
      input: { invoiceId: f.ref("Invoice", { required: true }) },
      output: { file: f.file({ acceptMimeTypes: ["application/pdf"], required: true }) },
    }),
  },

  errors: {
    INVOICE_NOT_PAYABLE: {
      code: "INVOICE_NOT_PAYABLE",
      category: "conflict",
      message: {
        en: "Payments can only be recorded for issued or overdue invoices.",
        nb: "Betalinger kan bare registreres for sendte eller forfalte fakturaer.",
      },
    },
    PAYMENT_EXCEEDS_TOTAL: {
      code: "PAYMENT_EXCEEDS_TOTAL",
      category: "domainRule",
      message: {
        en: "Payment amount exceeds the invoice total.",
        nb: "Betalingsbeløpet overstiger fakturasummen.",
      },
    },
  },

  dtos: {
    CustomerRow: dto.fromEntity({
      sourceEntity: "Customer",
      direction: "read",
      pick: ["name", "orgNumber", "email", "creditLimit", "active"],
      includeMeta: ["id", "version", "timestamps"],
    }),
    CustomerDetail: dto.fromEntity({
      sourceEntity: "Customer",
      direction: "read",
      includeMeta: true,
    }),
    CustomerWrite: dto.fromEntity({
      sourceEntity: "Customer",
      direction: "write",
      omit: [],
      requireVersion: true,
    }),

    InvoiceLineRead: dto.fromEntity({
      sourceEntity: "InvoiceLine",
      direction: "read",
      includeMeta: ["id", "position"],
    }),
    InvoiceRow: dto.fromEntity({
      sourceEntity: "Invoice",
      direction: "read",
      pick: ["invoiceNumber", "customerId", "status", "issueDate", "dueDate", "total"],
      includeMeta: ["id", "version", "timestamps"],
    }),
    InvoiceDetail: dto.fromEntity({
      sourceEntity: "Invoice",
      direction: "read",
      includeMeta: true,
      include: {
        customer: { dto: "CustomerRow" },
        lines: { dto: "InvoiceLineRead", maxItems: 500 },
      },
    }),
    InvoiceWrite: dto.fromEntity({
      sourceEntity: "Invoice",
      direction: "write",
      pick: ["customerId", "issueDate", "dueDate", "paymentMethod", "bankAccountReference", "notes"],
      requireVersion: true,
    }),

    RecordPaymentInput: dto.define({
      direction: "write",
      fields: {
        invoiceId: f.ref("Invoice", { required: true }),
        amount: f.money({ defaultCurrency: "NOK", minMinor: 1, required: true }),
        method: f.enum("PaymentMethod", { required: true }),
        externalRef: f.string({ maxLength: 120 }),
      },
    }),
    PaymentRead: dto.fromEntity({
      sourceEntity: "Payment",
      direction: "read",
      includeMeta: ["id", "timestamps"],
    }),
    DashboardStats: dto.define({
      direction: "read",
      fields: {
        openInvoicesCount: f.int({ min: 0, required: true }),
        overdueInvoicesCount: f.int({ min: 0, required: true }),
        outstandingAmount: f.money({ defaultCurrency: "NOK", required: true }),
        paidThisMonth: f.money({ defaultCurrency: "NOK", required: true }),
      },
    }),
    ChangeFeedEvent: dto.define({
      direction: "read",
      fields: {
        cursor: f.int({ bits: 64, required: true }),
        entity: f.string({ required: true }),
        entityId: f.string({ required: true }),
        action: f.string({ required: true }),
        summary: f.string({ required: true }),
        occurredAt: f.datetime({ required: true }),
      },
    }),
    UploadedAttachment: dto.define({
      direction: "read",
      fields: {
        file: f.file({ required: true }),
      },
    }),
    PaymentWebhookPayload: dto.define({
      direction: "write",
      fields: {
        eventId: f.string({ required: true }),
        invoiceId: f.ref("Invoice", { required: true }),
        amountMinor: f.int({ min: 1, required: true }),
        currency: f.string({ format: "currencyCode", required: true }),
      },
    }),
  },

  security: {
    tenancy: {
      mode: "databasePerTenant",
      allowSelfServiceSignup: true,
      limits: {
        maxUsers: { counts: "users" },
        maxInvoicesPerMonth: { counts: "rows", entity: "Invoice", per: "month", label: { en: "invoices", nb: "fakturaer" } },
      },
      plans: [
        {
          key: "starter",
          label: { en: "Starter", nb: "Start" },
          limits: { maxUsers: 5, maxInvoicesPerMonth: 200 },
          features: ["invoicing"],
        },
        {
          key: "pro",
          label: { en: "Professional", nb: "Profesjonell" },
          limits: { maxUsers: 50, maxInvoicesPerMonth: 10_000 },
          features: ["invoicing", "webhooks", "apiKeys"],
        },
      ],
    },
    authSchemes: [
      { kind: "sessionCookie", ttlMinutes: 480, sameSite: "strict", requireMfaForAdmins: true },
      { kind: "apiKey", headerName: "Authorization", prefix: "inv_", scopedPermissions: true },
    ],
    permissions: {
      "customer.read": { description: { en: "View customers", nb: "Se kunder" }, scopes: ["own", "team", "department", "all"] },
      "customer.write": { description: { en: "Create and edit customers", nb: "Opprette og endre kunder" }, scopes: ["own", "team", "all"] },
      "invoice.read": { description: { en: "View invoices", nb: "Se fakturaer" }, scopes: ["own", "team", "department", "all"] },
      "invoice.write": { description: { en: "Create and edit draft invoices", nb: "Opprette og endre fakturautkast" }, scopes: ["own", "team", "all"] },
      "invoice.issue": { description: { en: "Issue invoices to customers", nb: "Sende fakturaer til kunder" }, scopes: ["team", "all"] },
      "invoice.cancel": {
        description: { en: "Cancel issued invoices", nb: "Kansellere sendte fakturaer" },
        scopes: ["all"],
        sensitive: true,
      },
      "payment.record": { description: { en: "Record invoice payments", nb: "Registrere betalinger" }, scopes: ["all"] },
    },
    roles: {
      admin: {
        label: { en: "Administrator", nb: "Administrator" },
        isAdmin: true,
        grants: { "*": "all" },
      },
      accountant: {
        label: { en: "Accountant", nb: "Regnskapsfører" },
        grants: {
          "customer.read": "all",
          "customer.write": "all",
          "invoice.read": "all",
          "invoice.write": "all",
          "invoice.issue": "all",
          "invoice.cancel": "all",
          "payment.record": "all",
        },
      },
      sales: {
        label: { en: "Sales", nb: "Salg" },
        grants: {
          "customer.read": "team",
          "customer.write": "own",
          "invoice.read": "team",
          "invoice.write": "own",
        },
      },
    },
    rowPolicies: [
      {
        entity: "Customer",
        operations: ["read", "update"],
        scopeMapping: { ownerField: "ownerId", teamField: "teamId", tenantField: "tenantId" },
      },
      {
        entity: "Invoice",
        operations: ["read", "update", "transition"],
        scopeMapping: { ownerField: "ownerId", teamField: "teamId", tenantField: "tenantId" },
      },
    ],
    passwordPolicy: { minLength: 12, requireMfa: false },
    audit: {
      enabled: true,
      immutableLog: true,
      retentionDays: 1825,
      redactPrivacyLevels: ["secret"],
    },
    defaultRateLimit: { requestsPerMinute: 120, burst: 30 },
  },

  operations: {
    customers: op.resource({
      entity: "Customer",
      basePath: "/api/customers",
      readPermission: "customer.read",
      writePermission: "customer.write",
      listDto: "CustomerRow",
      detailDto: "CustomerDetail",
      createDto: "CustomerWrite",
      updateDto: "CustomerWrite",
      defaultSort: { field: "name", direction: "asc" },
      enableCreate: true,
      enableUpdate: true,
      enableArchive: true,
      enableHistory: true,
      enableCsvExport: true,
    }),

    invoices: op.resource({
      entity: "Invoice",
      basePath: "/api/invoices",
      readPermission: "invoice.read",
      writePermission: "invoice.write",
      listDto: "InvoiceRow",
      detailDto: "InvoiceDetail",
      createDto: "InvoiceWrite",
      updateDto: "InvoiceWrite",
      defaultSort: { field: "issueDate", direction: "desc" },
      enableCreate: true,
      enableUpdate: true,
      enableArchive: true,
      enableTransitions: true,
      enableHistory: true,
      enableCsvExport: true,
    }),

    recordPayment: op.command({
      description: { en: "Record a payment against an issued or overdue invoice." },
      auth: { kind: "permission", permission: "payment.record" },
      entity: "Invoice",
      inputDto: "RecordPaymentInput",
      outputDto: "PaymentRead",
      idempotent: true,
      optimisticLock: true,
      errors: ["INVOICE_NOT_PAYABLE", "PAYMENT_EXCEEDS_TOTAL"],
      invalidates: ["invoices", "dashboardStats"],
      transport: { http: { method: "POST", path: "/api/payments" } },
      steps: [
        { kind: "load", as: "invoice", entity: "Invoice", by: { id: e.input("invoiceId") }, required: true },
        {
          kind: "assert",
          condition: e.inList(e.field("invoice", "status"), e.list(["issued", "overdue"])),
          errorCode: "INVOICE_NOT_PAYABLE",
          httpCategory: "conflict",
          message: { en: "Invoice is not open for payment." },
        },
        {
          kind: "createEntity",
          as: "payment",
          entity: "Payment",
          values: {
            invoiceId: e.input("invoiceId"),
            amount: e.input("amount"),
            method: e.input("method"),
            externalRef: e.input("externalRef"),
            receivedAt: e.ctx.now,
          },
        },
        {
          kind: "emitEvent",
          event: "payment.recorded",
          payload: {
            paymentId: e.field("payment", "id"),
            invoiceId: e.input("invoiceId"),
            amount: e.input("amount"),
          },
        },
      ],
    }),

    dashboardStats: op.query({
      description: { en: "Aggregated KPI summary for the active tenant." },
      auth: { kind: "permission", permission: "invoice.read" },
      // Aggregates invoices, so the caller's row scope on invoices bounds what is counted.
      entity: "Invoice",
      outputDto: "DashboardStats",
      cardinality: "one",
      cacheTtlSeconds: 30,
      cacheTags: ["dashboardStats"],
      transport: { http: { method: "GET", path: "/api/dashboard/stats" } },
    }),

    changesFeed: op.stream({
      auth: { kind: "authenticated" },
      topics: ["Customer", "Invoice", "Payment"],
      outputDto: "ChangeFeedEvent",
      delivery: "cursorPoll",
      transport: { http: { method: "GET", path: "/api/changes" } },
    }),

    uploadReceipt: op.upload({
      auth: { kind: "permission", permission: "invoice.write" },
      acceptMimeTypes: ["application/pdf", "image/png", "image/jpeg"],
      maxSizeBytes: 10 * 1024 * 1024,
      attachToEntity: "Invoice",
      outputDto: "UploadedAttachment",
      transport: { http: { method: "POST", path: "/api/invoices/{id}/attachments" } },
    }),

    paymentWebhook: op.webhook({
      provider: "payment-gateway",
      verification: {
        kind: "hmacSha256",
        header: "X-Gateway-Signature",
        secretEnv: "PAYMENT_WEBHOOK_SECRET",
        timestampToleranceSeconds: 300,
      },
      eventIdPath: "eventId",
      inputDto: "PaymentWebhookPayload",
      transport: { http: { method: "POST", path: "/webhooks/payments" } },
      steps: [
        {
          kind: "emitEvent",
          event: "payment.recorded",
          payload: {
            invoiceId: e.input("invoiceId"),
          },
        },
      ],
    }),
  },

  async: {
    events: {
      "invoice.issued": asyncDsl.event({
        version: 1,
        outbox: true,
        externalWebhook: true,
        payload: {
          invoiceId: f.ref("Invoice", { required: true }),
          customerId: f.ref("Customer", { required: true }),
          total: f.money({ required: true }),
        },
      }),
      "payment.recorded": asyncDsl.event({
        version: 1,
        outbox: true,
        payload: {
          paymentId: f.ref("Payment"),
          invoiceId: f.ref("Invoice", { required: true }),
          amount: f.money(),
        },
      }),
    },

    jobs: {
      generateInvoicePdf: asyncDsl.job({
        description: { en: "Generates and archives the official PDF for an issued invoice." },
        payload: { invoiceId: f.ref("Invoice", { required: true }) },
        retry: { maxAttempts: 5, initialDelaySeconds: 15, backoff: "exponential", deadLetter: true },
        timeoutSeconds: 60,
        dedupWindowSeconds: 300,
        steps: [
          {
            kind: "callHook",
            hook: "renderInvoicePdf",
            input: { invoiceId: e.input("invoiceId") },
            outputAs: "rendered",
          },
        ],
      }),

      markOverdueInvoices: asyncDsl.job({
        description: { en: "Daily sweep marking issued invoices past dueDate as overdue." },
        payload: {},
        retry: { maxAttempts: 3, initialDelaySeconds: 60, backoff: "linear", deadLetter: true },
        steps: [],
      }),
    },

    schedules: {
      nightlyOverdueSweep: asyncDsl.schedule({
        description: { en: "Checks overdue invoices every morning at 06:00 Oslo time." },
        cron: "0 6 * * *",
        timezone: "Europe/Oslo",
        scope: "perTenant",
        job: "markOverdueInvoices",
        enabledByDefault: true,
      }),
    },

    emailTemplates: {
      invoiceIssued: asyncDsl.emailTemplate({
        subject: { en: "Invoice {{invoiceNumber}} issued", nb: "Faktura {{invoiceNumber}} sendt" },
        variables: {
          invoiceNumber: f.string({ required: true }),
          dueDate: f.date({ required: true }),
        },
      }),
    },

    externalPorts: {
      emailDelivery: asyncDsl.externalPort({
        category: "email",
        description: { en: "Transactional email transport (SMTP or API provider)." },
        operations: {
          send: {
            input: {
              to: f.email({ required: true }),
              subject: f.string({ required: true }),
              bodyHtml: f.text({ required: true }),
            },
            output: { messageId: f.string({ required: true }) },
            timeoutSeconds: 10,
            idempotent: true,
          },
        },
      }),
    },
  },

  ui: {
    defaultRoute: "dashboard",
    enableCommandPalette: true,
    enableNotifications: true,
    enableThemeSwitch: true,
    enableLocaleSwitch: true,

    routes: {
      dashboard: { path: "/", view: "dashboard", permission: "invoice.read" },
      customers: { path: "/customers", view: "customerList", permission: "customer.read" },
      customerNew: { path: "/customers/new", view: "customerForm", permission: "customer.write" },
      invoices: { path: "/invoices", view: "invoiceList", permission: "invoice.read" },
      invoiceBoard: { path: "/invoices/board", view: "invoiceBoard", permission: "invoice.read" },
      invoiceNew: { path: "/invoices/new", view: "invoiceForm", permission: "invoice.write" },
      invoiceDetail: {
        path: "/invoices/:id",
        view: "invoiceDetail",
        params: { id: f.string({ required: true }) },
        permission: "invoice.read",
      },
    },

    navigation: [
      {
        label: { en: "Workspace", nb: "Arbeidsområde" },
        items: [
          { label: { en: "Overview", nb: "Oversikt" }, route: "dashboard", icon: "layout-dashboard" },
          { label: { en: "Invoices", nb: "Fakturaer" }, route: "invoices", icon: "file-text" },
          { label: { en: "Pipeline", nb: "Tavle" }, route: "invoiceBoard", icon: "kanban" },
          { label: { en: "Customers", nb: "Kunder" }, route: "customers", icon: "users" },
        ],
      },
    ],

    views: {
      dashboard: view.dashboard({
        title: { en: "Financial overview", nb: "Økonomisk oversikt" },
        widgets: [
          {
            id: "outstanding",
            title: { en: "Outstanding", nb: "Utestående" },
            kind: "metric",
            source: "dashboardStats",
            valueField: "outstandingAmount",
            presentation: "currency",
            span: 2,
          },
          {
            id: "paidMonth",
            title: { en: "Paid this month", nb: "Betalt denne måneden" },
            kind: "metric",
            source: "dashboardStats",
            valueField: "paidThisMonth",
            presentation: "currency",
            span: 2,
          },
          {
            id: "recentInvoices",
            title: { en: "Recent invoices", nb: "Siste fakturaer" },
            kind: "recentList",
            source: "invoices",
            span: 4,
            columns: [
              { field: "invoiceNumber", presentation: "text", linkToRoute: "invoiceDetail" },
              { field: "status", presentation: "badge" },
              { field: "dueDate", presentation: "date" },
              { field: "total", presentation: "currency", align: "end" },
            ],
          },
        ],
      }),

      customerList: view.list({
        title: { en: "Customers", nb: "Kunder" },
        source: "customers",
        searchable: true,
        savedViews: true,
        liveUpdates: true,
        filters: [{ field: "active", operator: "boolean" }],
        columns: [
          { field: "name", sortable: true, pinned: "start" },
          { field: "orgNumber" },
          { field: "email", presentation: "email" },
          { field: "creditLimit", presentation: "currency", sortable: true, align: "end" },
          { field: "active", presentation: "boolean" },
        ],
        primaryAction: {
          id: "newCustomer",
          label: { en: "New customer", nb: "Ny kunde" },
          permission: "customer.write",
          tone: "info",
          target: { kind: "navigate", route: "customerNew" },
        },
      }),

      customerForm: view.form({
        title: { en: "Customer", nb: "Kunde" },
        submitOperation: "customers",
        mode: "createOrEdit",
        conflictStrategy: "threeWayResolver",
        guardUnsavedChanges: true,
        onSuccess: { kind: "navigate", route: "customers" },
        cancelAction: { kind: "navigate", route: "customers" },
        sections: [
          {
            title: { en: "General", nb: "Generelt" },
            fields: [
              { field: "name", span: "half" },
              { field: "orgNumber", span: "half" },
              { field: "email", span: "half" },
              { field: "creditLimit", presentation: "currency", span: "half" },
              { field: "notes", presentation: "multiline", span: "full" },
            ],
          },
          {
            title: { en: "Billing address", nb: "Fakturaadresse" },
            fields: [{ field: "billingAddress", span: "full" }],
          },
        ],
      }),

      invoiceList: view.list({
        title: { en: "Invoices", nb: "Fakturaer" },
        source: "invoices",
        searchable: true,
        savedViews: true,
        liveUpdates: true,
        filters: [{ field: "status", operator: "in" }],
        columns: [
          { field: "invoiceNumber", sortable: true, pinned: "start", linkToRoute: "invoiceDetail" },
          { field: "status", presentation: "badge", sortable: true },
          { field: "issueDate", presentation: "date", sortable: true },
          { field: "dueDate", presentation: "date", sortable: true },
          { field: "total", presentation: "currency", sortable: true, align: "end" },
        ],
        onRowClick: { kind: "navigate", route: "invoiceDetail", params: { id: e.field("id") } },
        primaryAction: {
          id: "newInvoice",
          label: { en: "New invoice", nb: "Ny faktura" },
          permission: "invoice.write",
          tone: "info",
          target: { kind: "navigate", route: "invoiceNew" },
        },
        rowActions: [
          {
            id: "issue",
            label: { en: "Issue", nb: "Send" },
            permission: "invoice.issue",
            visibleWhen: e.eq(e.field("status"), e.lit("draft")),
            target: { kind: "triggerTransition", stateMachine: "InvoiceLifecycle", action: "issue" },
            onSuccessToast: { en: "Invoice issued", nb: "Faktura sendt" },
          },
        ],
      }),

      invoiceBoard: view.board({
        title: { en: "Invoice pipeline", nb: "Fakturatavle" },
        source: "invoices",
        stateMachine: "InvoiceLifecycle",
        cardTitleField: "invoiceNumber",
        cardSubtitleField: "dueDate",
        cardMetricField: "total",
        onCardClick: { kind: "navigate", route: "invoiceDetail", params: { id: e.field("id") } },
      }),

      invoiceDetail: view.detail({
        title: { en: "Invoice", nb: "Faktura" },
        source: "invoices",
        titleField: "invoiceNumber",
        statusField: "status",
        stateMachine: "InvoiceLifecycle",
        layout: "twoColumn",
        liveUpdates: true,
        summaryMetrics: [
          { label: { en: "Total", nb: "Sum" }, field: "total", presentation: "currency" },
          { label: { en: "Due date", nb: "Forfall" }, field: "dueDate", presentation: "date" },
        ],
        sections: [
          {
            id: "overview",
            title: { en: "Details", nb: "Detaljer" },
            kind: "fields",
            fields: [
              { field: "customerId", presentation: "entityLink" },
              { field: "issueDate", presentation: "date" },
              { field: "dueDate", presentation: "date" },
              { field: "paymentMethod", presentation: "badge" },
              {
                field: "bankAccountReference",
                visibleWhen: e.eq(e.field("paymentMethod"), e.lit("bank_transfer")),
              },
              { field: "notes", presentation: "multiline" },
            ],
          },
          {
            id: "lines",
            title: { en: "Line items", nb: "Fakturalinjer" },
            kind: "relatedList",
            source: "lines",
            columns: [
              { field: "description" },
              { field: "quantity", presentation: "number", align: "end" },
              { field: "unitPrice", presentation: "currency", align: "end" },
              { field: "lineTotal", presentation: "currency", align: "end" },
            ],
          },
          { id: "history", title: { en: "History", nb: "Historikk" }, kind: "history" },
          { id: "comments", title: { en: "Comments", nb: "Kommentarer" }, kind: "comments" },
          { id: "attachments", title: { en: "Attachments", nb: "Vedlegg" }, kind: "attachments" },
        ],
      }),

      invoiceForm: view.form({
        title: { en: "New invoice", nb: "Ny faktura" },
        submitOperation: "invoices",
        mode: "create",
        conflictStrategy: "threeWayResolver",
        guardUnsavedChanges: true,
        onSuccess: { kind: "navigate", route: "invoices" },
        cancelAction: { kind: "navigate", route: "invoices" },
        sections: [
          {
            title: { en: "Invoice details", nb: "Fakturadetaljer" },
            fields: [
              { field: "customerId", presentation: "combobox", lookupOperation: "customers", lookupLabelField: "name", span: "full" },
              { field: "issueDate", span: "half" },
              { field: "dueDate", span: "half" },
              { field: "paymentMethod", presentation: "radio", span: "half" },
              {
                field: "bankAccountReference",
                span: "half",
                visibleWhen: e.eq(e.field("paymentMethod"), e.lit("bank_transfer")),
              },
              { field: "notes", presentation: "multiline", span: "full" },
            ],
          },
        ],
      }),
    },
  },
});
