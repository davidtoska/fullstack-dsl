import type { Expr } from "../../core/expr.ts";
import type { LocalizedText } from "../../core/locale.ts";
import type { FieldMap, SemanticTone } from "../../core/types.ts";

/**
 * Semantic Client / UI View specifications.
 *
 * Views describe *user workflows, data bindings, structure, and interactions*
 * rather than HTML tags, CSS classes, or framework components.
 *
 * A generator targeting Elm + Klar maps these to `Klar.Table`, `Klar.Form`,
 * `Klar.Drawer`, `Klar.Kanban`, `Klar.ConflictResolver`, etc.; a generator
 * targeting React, SwiftUI, or Flutter maps the exact same spec to its native
 * design system.
 */

// ---------------------------------------------------------------------------
// Semantic Action Triggers
// ---------------------------------------------------------------------------

export type ActionTarget =
  | { readonly kind: "navigate"; readonly route: string; readonly params?: Readonly<Record<string, Expr<unknown>>> }
  | { readonly kind: "openView"; readonly view: string; readonly presentation: "drawer" | "modal" | "page"; readonly params?: Readonly<Record<string, Expr<unknown>>> }
  | { readonly kind: "invokeCommand"; readonly operation: string; readonly inputMapping?: Readonly<Record<string, Expr<unknown>>> }
  | { readonly kind: "triggerTransition"; readonly stateMachine: string; readonly action: string }
  | { readonly kind: "exportCsv"; readonly operation: string };

export interface ActionTriggerDef {
  readonly id: string;
  readonly label: LocalizedText;
  readonly icon?: string;
  readonly tone?: SemanticTone;
  readonly permission?: string;
  readonly visibleWhen?: Expr<boolean>;
  readonly enabledWhen?: Expr<boolean>;
  readonly confirm?: {
    readonly title: LocalizedText;
    readonly message: LocalizedText;
    readonly confirmLabel?: LocalizedText;
    readonly requireReason?: boolean;
  };
  readonly target: ActionTarget;
  readonly onSuccessToast?: LocalizedText;
}

// ---------------------------------------------------------------------------
// Presentation Hints (semantic, not CSS)
// ---------------------------------------------------------------------------

export const FIELD_PRESENTATIONS = [
  "auto",
  "text",
  "multiline",
  "markdown",
  "number",
  "currency",
  "percentage",
  "badge",
  "date",
  "datetime",
  "relativeTime",
  "boolean",
  "email",
  "link",
  "avatar",
  "select",
  "combobox",
  "radio",
  "checkbox",
  "switch",
  "fileUpload",
  "entityLink",
] as const;
export type FieldPresentation = (typeof FIELD_PRESENTATIONS)[number];

export interface ColumnDef {
  readonly field: string;
  readonly label?: LocalizedText;
  readonly presentation?: FieldPresentation;
  readonly sortable?: boolean;
  readonly pinned?: "start" | "end";
  readonly align?: "start" | "center" | "end";
  readonly hiddenByDefault?: boolean;
  readonly linkToRoute?: string;
}

export interface FilterControlDef {
  readonly field: string;
  readonly label?: LocalizedText;
  readonly operator?: "eq" | "in" | "range" | "contains" | "boolean";
}

// ---------------------------------------------------------------------------
// View Definitions
// ---------------------------------------------------------------------------

export interface ListViewDef {
  readonly kind: "listView";
  readonly title: LocalizedText;
  readonly description?: LocalizedText;
  /** Bound query or resource operation name. */
  readonly source: string;
  readonly columns: readonly ColumnDef[];
  readonly searchable?: boolean;
  readonly filters?: readonly FilterControlDef[];
  readonly savedViews?: boolean;
  readonly primaryAction?: ActionTriggerDef;
  readonly rowActions?: readonly ActionTriggerDef[];
  readonly bulkActions?: readonly ActionTriggerDef[];
  readonly onRowClick?: ActionTarget;
  readonly emptyState?: {
    readonly title: LocalizedText;
    readonly description?: LocalizedText;
    readonly action?: ActionTriggerDef;
  };
  /** Subscribe to live change feed for automatic refresh/staleness banner. */
  readonly liveUpdates?: boolean;
}

export interface DetailSectionDef {
  readonly id: string;
  readonly title: LocalizedText;
  readonly kind: "fields" | "relatedList" | "history" | "comments" | "attachments" | "custom";
  readonly fields?: readonly {
    readonly field: string;
    readonly label?: LocalizedText;
    readonly presentation?: FieldPresentation;
    readonly visibleWhen?: Expr<boolean>;
  }[];
  /** For `relatedList` sections: relation name or query operation name. */
  readonly source?: string;
  readonly columns?: readonly ColumnDef[];
  readonly actions?: readonly ActionTriggerDef[];
  readonly componentName?: string;
}

export interface DetailViewDef {
  readonly kind: "detailView";
  readonly title: LocalizedText;
  /** Bound get query or resource operation name. */
  readonly source: string;
  readonly titleField: string;
  readonly subtitleField?: string;
  readonly statusField?: string;
  readonly stateMachine?: string;
  readonly headerActions?: readonly ActionTriggerDef[];
  readonly summaryMetrics?: readonly {
    readonly label: LocalizedText;
    readonly field: string;
    readonly presentation?: FieldPresentation;
  }[];
  readonly sections: readonly DetailSectionDef[];
  readonly layout?: "stacked" | "tabs" | "twoColumn";
  readonly liveUpdates?: boolean;
}

export interface FormFieldLayoutDef {
  readonly field: string;
  readonly label?: LocalizedText;
  readonly presentation?: FieldPresentation;
  readonly span?: "half" | "full";
  readonly visibleWhen?: Expr<boolean>;
  readonly disabledWhen?: Expr<boolean>;
  /** For reference fields: query operation used to populate async picker options. */
  readonly lookupOperation?: string;
  readonly lookupLabelField?: string;
}

export interface FormSectionDef {
  readonly title?: LocalizedText;
  readonly description?: LocalizedText;
  readonly fields: readonly FormFieldLayoutDef[];
}

export interface FormViewDef {
  readonly kind: "formView";
  readonly title: LocalizedText;
  readonly description?: LocalizedText;
  /** Create or update command / resource operation. */
  readonly submitOperation: string;
  /** Optional query operation to hydrate existing record in edit mode. */
  readonly loadOperation?: string;
  readonly mode: "create" | "edit" | "createOrEdit";
  readonly sections: readonly FormSectionDef[];
  readonly submitLabel?: LocalizedText;
  readonly cancelAction?: ActionTarget;
  readonly onSuccess?: ActionTarget;
  /** How to handle optimistic locking conflicts (HTTP 409). */
  readonly conflictStrategy?: "threeWayResolver" | "reloadAndWarn" | "fail";
  /** Warn the user when navigating away with unsaved changes. */
  readonly guardUnsavedChanges?: boolean;
}

export interface BoardViewDef {
  readonly kind: "boardView";
  readonly title: LocalizedText;
  readonly source: string;
  readonly stateMachine: string;
  readonly cardTitleField: string;
  readonly cardSubtitleField?: string;
  readonly cardMetricField?: string;
  readonly onCardClick?: ActionTarget;
  readonly primaryAction?: ActionTriggerDef;
}

export interface DashboardWidgetDef {
  readonly id: string;
  readonly title: LocalizedText;
  readonly kind: "metric" | "lineChart" | "barChart" | "areaChart" | "pieChart" | "recentList";
  readonly source: string;
  readonly span?: 1 | 2 | 3 | 4;
  readonly valueField?: string;
  readonly labelField?: string;
  readonly presentation?: FieldPresentation;
  readonly columns?: readonly ColumnDef[];
}

export interface DashboardViewDef {
  readonly kind: "dashboardView";
  readonly title: LocalizedText;
  readonly widgets: readonly DashboardWidgetDef[];
}

export interface CustomViewDef {
  readonly kind: "customView";
  readonly title: LocalizedText;
  /** Name of the handwritten client component/module implementing this view. */
  readonly componentName: string;
  readonly dataSources?: Readonly<Record<string, string>>;
  readonly props?: FieldMap;
}

export type ViewDef =
  | ListViewDef
  | DetailViewDef
  | FormViewDef
  | BoardViewDef
  | DashboardViewDef
  | CustomViewDef;

// ---------------------------------------------------------------------------
// Routes & Navigation Shell
// ---------------------------------------------------------------------------

export interface RouteDef {
  readonly path: string;
  readonly view: string;
  readonly params?: FieldMap;
  readonly queryParams?: FieldMap;
  readonly permission?: string;
  readonly public?: boolean;
  readonly title?: LocalizedText;
}

export interface NavItemDef {
  readonly label: LocalizedText;
  readonly route: string;
  readonly icon?: string;
  readonly permission?: string;
  readonly badgeQuery?: string;
}

export interface NavGroupDef {
  readonly label?: LocalizedText;
  readonly items: readonly NavItemDef[];
}

export interface UiConfig {
  readonly routes: Readonly<Record<string, RouteDef>>;
  readonly navigation: readonly NavGroupDef[];
  readonly views: Readonly<Record<string, ViewDef>>;
  readonly defaultRoute: string;
  readonly enableCommandPalette?: boolean;
  readonly enableNotifications?: boolean;
  readonly enableThemeSwitch?: boolean;
  readonly enableLocaleSwitch?: boolean;
}

export const view = {
  list(spec: Omit<ListViewDef, "kind">): ListViewDef {
    return { kind: "listView", ...spec };
  },
  detail(spec: Omit<DetailViewDef, "kind">): DetailViewDef {
    return { kind: "detailView", ...spec };
  },
  form(spec: Omit<FormViewDef, "kind">): FormViewDef {
    return { kind: "formView", ...spec };
  },
  board(spec: Omit<BoardViewDef, "kind">): BoardViewDef {
    return { kind: "boardView", ...spec };
  },
  dashboard(spec: Omit<DashboardViewDef, "kind">): DashboardViewDef {
    return { kind: "dashboardView", ...spec };
  },
  custom(spec: Omit<CustomViewDef, "kind">): CustomViewDef {
    return { kind: "customView", ...spec };
  },
} as const;
