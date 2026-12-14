// Downloads area: the persistent queue of the CDN downloader (src/services/downloader.js),
// which mirrors titles from Nintendo's content CDN into the titles folder.
//
//   platform       wup | ctr
//   title_id       16 upper-case hex digits
//   version        requested title version; NULL = whatever the CDN calls the latest ("tmd")
//   title_version  version of the TMD that was actually downloaded (set once the TMD is fetched)
//   include_cetk   also fetch the common ticket (cetk) when the CDN publishes one
//   include_idbe   also mirror the title's icon data (IDBE) into titles/<platform>/idbe
//   status         queued -> running -> done | failed | cancelled
//                  (a job left "running" when the server stopped is queued again on startup)
//   total_bytes    bytes the job needs (sum of the TMD's content sizes, .h3 files and the TMD)
//   done_bytes     bytes downloaded or already present so far
//   files          JSON [{ name, kind, size, status, done, downloaded, message }], one entry per file
//                  (downloaded = this job wrote the file, so "delete with files" may remove it)
//   warnings       JSON array of non-fatal problems (cetk/icon/title database)
//   source         upstream used: cdn | ccs-https
//   created_by     admin user name that queued the job

module.exports = {
	up(db) {
		db.exec(`
			CREATE TABLE download_jobs (
				id INTEGER PRIMARY KEY,
				platform TEXT NOT NULL CHECK (platform IN ('wup', 'ctr')),
				title_id TEXT NOT NULL,
				version INTEGER,
				title_version INTEGER,
				include_cetk INTEGER NOT NULL DEFAULT 1,
				include_idbe INTEGER NOT NULL DEFAULT 0,
				status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed', 'cancelled')),
				total_bytes INTEGER NOT NULL DEFAULT 0,
				done_bytes INTEGER NOT NULL DEFAULT 0,
				files TEXT NOT NULL DEFAULT '[]',
				warnings TEXT NOT NULL DEFAULT '[]',
				error TEXT,
				source TEXT,
				created_by TEXT,
				created_at INTEGER NOT NULL,
				started_at INTEGER,
				finished_at INTEGER,
				updated_at INTEGER NOT NULL
			);
			CREATE INDEX download_jobs_status ON download_jobs (status, id);
			CREATE INDEX download_jobs_title ON download_jobs (platform, title_id);
		`);
	}
};
