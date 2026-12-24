import { defineCompactClient } from "../../../toolkit/index.ts";
import { supportServer } from "../server.ts";

/** For whoever runs the desk: what is urgent and with whom, and the teams. Tickets are read here, and answered at the desk. */
export const lead = defineCompactClient(supportServer, {
  label: { en: "Desk overview", nb: "Oversikt" },
  platform: "web",
  roles: ["admin"],
  home: "Ticket",
  menu: ["Ticket", "Team"],
  screens: {
    Ticket: {
      list: ["subject", "priority", "status", "teamId", "createdAt"],
      filters: ["priority", "teamId", "status"],
      detail: ["priority", "teamId", "description", "internalNote", "resolution", "createdAt", "updatedAt"],
    },
    Team: { list: ["name"], form: ["name"] },
  },
});
