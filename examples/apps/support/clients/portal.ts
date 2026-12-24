import { defineCompactClient } from "../../../toolkit/index.ts";
import { supportServer } from "../server.ts";

/** For those who ask: their own tickets, and nothing of how the desk is organised. */
export const portal = defineCompactClient(supportServer, {
  label: { en: "My support", nb: "Min kundestøtte" },
  platform: "mobile",
  roles: ["customer"],
  screens: {
    Ticket: {
      path: "/my-tickets",
      list: ["subject", "status"],
      detail: ["description", "resolution"],
      form: ["subject", "description"],
      newLabel: { en: "Ask for help", nb: "Be om hjelp" },
    },
  },
});
