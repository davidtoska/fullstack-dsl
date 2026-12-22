import { f } from "../../../core/types.ts";
import type { Feature } from "../types.ts";

export interface TasksOptions<About extends string = string> {
  /** An entity a task can be about, for example `Contact`. */
  readonly about?: About;
}

/** Things to do, open until they are done. Brings `Task`. */
export const tasks = <const About extends string = never>(options: TasksOptions<About> = {}): Feature<"tasks", "Task", About> => {
  const about = options.about === undefined ? [] : ["aboutId"];
  return {
    name: "tasks",
    ...(options.about !== undefined ? { needs: [options.about] } : {}),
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
          ...(options.about !== undefined ? { aboutId: f.ref(options.about, { label: { en: "About", nb: "Gjelder" }, filterable: true }) } : {}),
        },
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
        list: ["title", "status", ...about, "dueDate"],
        filters: ["status", ...about],
        sort: { field: "dueDate", direction: "asc" },
        detail: [...about, "dueDate", "description"],
        form: ["title", ...about, "dueDate", "description"],
      },
    },
    can: { member: { Task: { read: true, write: true } }, viewer: { Task: { read: true } } },
  };
};
