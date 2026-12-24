import { helpdeskApp } from "../src/examples/helpdesk/app.ts";
import { helpdeskSuite } from "./suites/helpdesk.ts";

helpdeskSuite("the generated Go application", helpdeskApp, { teamsSearchable: false });
