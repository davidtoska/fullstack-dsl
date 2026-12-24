import type { DomainEventDef, JobDef, ScheduleDef, EmailTemplateDef, ExternalPortDef, ExternalPortKind } from "../../../../src/dsl/level-1-spec/async.ts";

export type { RetryPolicy, DomainEventDef, JobDef, ScheduleDef, EmailTemplateDef, ExternalPortKind, ExternalPortDef, AsyncConfig } from "../../../../src/dsl/level-1-spec/async.ts";

export const EXTERNAL_PORT_KINDS = ["email", "webhook", "storage", "payment", "oidc", "sms", "custom"] as const satisfies readonly ExternalPortKind[];

export const asyncDsl = {
  event(spec: Omit<DomainEventDef, "kind">): DomainEventDef {
    return { kind: "domainEvent", ...spec };
  },
  job(spec: Omit<JobDef, "kind">): JobDef {
    return { kind: "job", ...spec };
  },
  schedule(spec: Omit<ScheduleDef, "kind">): ScheduleDef {
    return { kind: "schedule", ...spec };
  },
  emailTemplate(spec: Omit<EmailTemplateDef, "kind">): EmailTemplateDef {
    return { kind: "emailTemplate", ...spec };
  },
  externalPort(spec: Omit<ExternalPortDef, "kind">): ExternalPortDef {
    return { kind: "externalPort", ...spec };
  },
} as const;
