import { helpdeskCompact } from "../src/examples/helpdesk/compact.ts";
import { helpdeskSuite } from "./suites/helpdesk.ts";

helpdeskSuite("the same application, generated from the compact form", helpdeskCompact, { teamsSearchable: true });
