import { defineCompactSystem } from "../../toolkit/index.ts";
import { desk } from "./clients/desk.ts";
import { lead } from "./clients/lead.ts";
import { portal } from "./clients/portal.ts";
import { supportServer } from "./server.ts";

/** One server, three clients, written at level 2. */
export const supportSystem = defineCompactSystem({ server: supportServer, clients: { desk, portal, lead } });

export default supportSystem;
