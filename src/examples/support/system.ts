import { defineCompactSystem } from "../../index.ts";
import { desk } from "./clients/desk.ts";
import { portal } from "./clients/portal.ts";
import { supportServer } from "./server.ts";

/** One server, two clients, written at level 2. */
export const supportSystem = defineCompactSystem({ server: supportServer, clients: { desk, portal } });

export default supportSystem;
