import journal from "./meta/_journal.json";
import m0000 from "./0000_sticky_aqueduct.sql";
import m0001 from "./0001_git_mirror.sql";
import m0002 from "./0002_resumable_backfill.sql";
import m0003 from "./0003_drop_repo_etag.sql";

export default {
	journal,
	migrations: {
		m0000,
		m0001,
		m0002,
		m0003,
	},
};
