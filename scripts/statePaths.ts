/**
 * Where Wardyn's live state is, for the backup and restore scripts. These are
 * the same places the server uses: everything follows DATA_DIR when it is set
 * (the database then sits directly in DATA_DIR, not in a data/ folder), and
 * the current folder otherwise. User-built skills live with the app, in
 * skills/ under the folder Wardyn is started from.
 */
import path from "path";
import { paths } from "../src/paths.js";

export function statePaths() {
  return {
    root: paths.dataDir,
    db: paths.data("secureclaw.db"),
    config: paths.config(),
    memory: paths.memory(),
    logs: paths.logs(),
    skills: path.join(process.cwd(), "skills"),
    backups: paths.backups(),
  };
}
