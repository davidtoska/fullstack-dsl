// Removes what the last build wrote, so that a file that was renamed or removed
// does not live on in the package. Takes the folder, when it is not dist/.
import { rmSync } from "node:fs";

rmSync(new URL(`../${process.argv[2] ?? "dist"}`, import.meta.url), { recursive: true, force: true });
