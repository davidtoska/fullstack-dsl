import { checkShape, object } from "../../../core/shape.ts";
import { f, type FieldDef } from "../../../core/types.ts";
import type { Feature } from "../types.ts";
import { aboutShape, connect, type About, type AboutField, type AboutName } from "./about.ts";

export interface TasksOptions<A extends About = About> {
  /** What a task can be about: `"Contact"`, or several, `["Contact", "Deal"]`. The page of each then lists its tasks. */
  readonly about?: A;
}

const optionsShape = object<TasksOptions>({}, { about: aboutShape }, { what: "the options of features.tasks", example: '{ about: "Contact" }' });

type TaskField<A> = "title" | "description" | "dueDate" | AboutField<A>;

/**
 * Things to do, open until they are done. Brings `Task`, with the fields
 * `title`, `description` and `dueDate`, and a reference for each entity under
 * `about`. A member may read, write and complete a task, a viewer only read;
 * deleting is for the administrator.
 */
export const tasks = <const A extends About = never>(options: TasksOptions<A> = {}): Feature<"tasks", "Task", AboutName<A>, TaskField<A>> => {
  const { diagnostics } = checkShape(options, optionsShape, "options");
  if (diagnostics.length > 0) return { name: "tasks", entities: {} as Feature<"tasks", "Task", AboutName<A>, TaskField<A>>["entities"], problems: diagnostics };
  const about = connect(options.about, "tasks", "Task", ["title", "status", "dueDate"]);
  return {
    name: "tasks",
    needs: about.needs,
    adds: about.adds,
    entities: {
      Task: {
        label: { en: "Task", nb: "Oppgave" },
        pluralLabel: { en: "Tasks", nb: "Oppgaver" },
        traits: ["timestamps", "versioned"],
        displayField: "title",
        fields: {
          title: f.string({ label: { en: "Title", nb: "Tittel" }, maxLength: 140, required: true, sortable: true, searchable: true }),
          description: f.text({ label: { en: "Description", nb: "Beskrivelse" }, maxLength: 5000 }),
          dueDate: f.date({ label: { en: "Due date", nb: "Frist" }, sortable: true }),
          ...about.fields,
        } as Readonly<Record<TaskField<A>, FieldDef>>,
        lifecycle: {
          initial: "open",
          states: {
            open: { label: { en: "Open", nb: "Åpen" }, tone: "info" },
            done: { label: { en: "Done", nb: "Ferdig" }, tone: "success" },
          },
          transitions: {
            complete: { label: { en: "Mark as done", nb: "Marker som ferdig" }, from: "open", to: "done", tone: "success" },
            reopen: { label: { en: "Reopen", nb: "Gjenåpne" }, from: "done", to: "open" },
          },
        },
        access: { read: true, write: true, delete: true },
        list: ["title", "status", ...about.names, "dueDate"],
        filters: ["status", ...about.names],
        sort: { field: "dueDate", direction: "asc" },
        detail: [...about.names, "dueDate", "description"],
        form: ["title", ...about.names, "dueDate", "description"],
      },
    },
    can: { member: { Task: { read: true, write: true } }, viewer: { Task: { read: true } } },
  };
};
