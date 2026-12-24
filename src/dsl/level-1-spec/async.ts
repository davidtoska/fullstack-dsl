import type { LocalizedText } from "../../core/locale.ts";
import type { FieldMap } from "../../core/types.ts";
import type { EffectStep } from "./logic.ts";

/**
 * Asynchronous processing: Domain events, transactional outbox,
 * durable background jobs, cron schedules, and external service ports.
 */

export interface RetryPolicy {
  readonly maxAttempts: number;
  readonly initialDelaySeconds: number;
  readonly backoff: "fixed" | "linear" | "exponential";
  readonly maxDelaySeconds?: number;
  readonly deadLetter?: boolean;
}

export interface DomainEventDef {
  readonly kind: "domainEvent";
  readonly description?: LocalizedText;
  /** Semantic version of the event schema for safe evolution. */
  readonly version: number;
  readonly payload: FieldMap;
  /** Emit through a transactional outbox so rollbacks never leak ghost events. */
  readonly outbox?: boolean;
  /** Expose this event to external tenant webhooks. */
  readonly externalWebhook?: boolean;
}

export interface JobDef {
  readonly kind: "job";
  readonly description?: LocalizedText;
  readonly payload: FieldMap;
  readonly retry: RetryPolicy;
  readonly timeoutSeconds?: number;
  readonly concurrency?: number;
  /** Deduplication window prevents duplicate queued work for the same dedupKey. */
  readonly dedupWindowSeconds?: number;
  readonly steps: readonly EffectStep[];
}

export interface ScheduleDef {
  readonly kind: "schedule";
  readonly description?: LocalizedText;
  /** Standard 5-field cron expression (UTC unless timezone specified). */
  readonly cron: string;
  readonly timezone?: string;
  /** Whether the schedule fans out per active tenant or runs globally once. */
  readonly scope: "global" | "perTenant";
  /** Target job name triggered on each tick. */
  readonly job: string;
  readonly enabledByDefault?: boolean;
}

export interface EmailTemplateDef {
  readonly kind: "emailTemplate";
  readonly subject: LocalizedText;
  readonly variables: FieldMap;
  readonly description?: LocalizedText;
}

export const EXTERNAL_PORT_KINDS = ["email", "webhook", "storage", "payment", "oidc", "sms", "custom"] as const;
export type ExternalPortKind = (typeof EXTERNAL_PORT_KINDS)[number];

export interface ExternalPortDef {
  readonly kind: "externalPort";
  readonly category: ExternalPortKind;
  readonly description: LocalizedText;
  readonly operations: Readonly<
    Record<
      string,
      {
        readonly input: FieldMap;
        readonly output: FieldMap;
        readonly timeoutSeconds?: number;
        readonly idempotent?: boolean;
      }
    >
  >;
}

export interface AsyncConfig {
  readonly events?: Readonly<Record<string, DomainEventDef>>;
  readonly jobs?: Readonly<Record<string, JobDef>>;
  readonly schedules?: Readonly<Record<string, ScheduleDef>>;
  readonly emailTemplates?: Readonly<Record<string, EmailTemplateDef>>;
  readonly externalPorts?: Readonly<Record<string, ExternalPortDef>>;
}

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
