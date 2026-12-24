import { defineCompactClient } from "../../../toolkit/index.ts";
import { supportServer } from "../server.ts";

/** For those who answer: every ticket, sorted by team and priority. */
export const desk = defineCompactClient(supportServer, {
  label: { en: "Service desk", nb: "Saksbehandling" },
  platform: "web",
  roles: ["admin", "agent"],
  home: "Ticket",
  menu: ["Ticket", "Team"],
  screens: {
    Ticket: {
      list: ["subject", "status", "priority", "teamId", "updatedAt"],
      filters: ["status", "priority", "teamId"],
      summary: ["priority"],
      detail: ["teamId", "description", "internalNote", "resolution", "createdAt"],
      form: ["subject", "priority", "teamId", "description", "internalNote"],
    },
    Team: { list: ["name"], form: ["name"] },
  },
});
