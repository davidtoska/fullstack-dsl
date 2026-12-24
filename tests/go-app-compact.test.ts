import { helpdeskCompact } from "../examples/apps/helpdesk/compact.ts";
import { helpdeskSuite } from "./suites/helpdesk.ts";

helpdeskSuite("the same application, generated from the compact form", helpdeskCompact, { teamsSearchable: true });
