import type { ListViewDef, DetailViewDef, FormViewDef, BoardViewDef, DashboardViewDef, CustomViewDef, FieldPresentation } from "../../../../src/dsl/level-1-spec/view.ts";

export type { ActionTarget, ActionTriggerDef, FieldPresentation, ColumnDef, FilterControlDef, ListViewDef, DetailSectionDef, DetailViewDef, FormFieldLayoutDef, FormSectionDef, FormViewDef, BoardViewDef, DashboardWidgetDef, DashboardViewDef, CustomViewDef, ViewDef, RouteDef, NavItemDef, NavGroupDef, UiConfig } from "../../../../src/dsl/level-1-spec/view.ts";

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
] as const satisfies readonly FieldPresentation[];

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
