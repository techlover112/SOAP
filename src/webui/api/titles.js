// Title database API.
//
//   GET    /titles?platform&category&q&enabled&sort&order&limit&offset  -> { items, total }
//   POST   /titles                    add a title (title_id required; platform and category automatic)
//   POST   /titles/scan               add/refresh a row for every title folder on disk
//   GET    /titles/:id                row + folder verification + TMD contents + CDN statistics
//   PUT    /titles/:id                edit metadata
//   DELETE /titles/:id?deleteFiles=1  remove the row (and, with deleteFiles=1, its folder on disk)

const { HttpError, badRequest, notFound, requireString, optionalString, optionalInt, optionalBool, intParam, pagination } = require('../http');
const { PLATFORM_IDS, CATEGORIES } = require('../../lib/platforms');

// Longest values accepted for the free-text metadata columns
const TEXT_LIMITS = {
	name: 512,
	publisher: 256,
	description: 10000,
	region: 64,
	product_code: 64,
	notes: 10000
};

/** Metadata fields from a request body (undefined = not sent, null = cleared). */
function readMetadata(body) {
	const values = {};

	for (const [key, max] of Object.entries(TEXT_LIMITS)) {
		const value = optionalString(body, key, { max });
		values[key] = typeof value === 'string' ? value.trim() || null : value;
	}

	values.version = optionalInt(body, 'version', { min: 0, max: 0xFFFF });
	values.size = optionalInt(body, 'size', { min: 0, max: Number.MAX_SAFE_INTEGER });
	values.enabled = optionalBool(body, 'enabled');

	const iconUrl = optionalString(body, 'icon_url', { max: 2048 });

	if (typeof iconUrl === 'string' && iconUrl.trim() && !/^https?:\/\/[^\s]+$/i.test(iconUrl.trim())) {
		throw badRequest('icon_url must be an http:// or https:// URL');
	}

	values.icon_url = typeof iconUrl === 'string' ? iconUrl.trim() || null : iconUrl;

	return values;
}

/** Optional platform: undefined, null (automatic) or wup/ctr. */
function readPlatform(body) {
	const platform = optionalString(body, 'platform', { max: 8 });

	if (platform === undefined || platform === null || platform === 'auto') {
		return platform === 'auto' ? null : platform;
	}

	if (!PLATFORM_IDS.includes(platform)) {
		throw badRequest('platform must be wup or ctr');
	}

	return platform;
}

/** Query string value that must be a single string (not ?x=1&x=2). */
function queryString(query, key, max = 200) {
	const value = query[key];

	if (value === undefined || value === '') {
		return undefined;
	}

	if (typeof value !== 'string' || value.length > max) {
		throw badRequest(`Invalid ${key}`);
	}

	return value;
}

/** JSON shape of a title row: enabled as a boolean. */
function present(row) {
	return row ? { ...row, enabled: Boolean(row.enabled) } : row;
}

module.exports = function register(router, app) {
	const titleDb = () => {
		const service = app.services.titleDb;

		if (!service) {
			throw new HttpError(503, 'The title database service is not available');
		}

		return service;
	};

	const loadTitle = id => {
		const row = titleDb().get(intParam(id));

		if (!row) {
			throw notFound('Title not found');
		}

		return row;
	};

	router.get('/titles', (request, response) => {
		const { query } = request;
		const platform = queryString(query, 'platform', 8);
		const category = queryString(query, 'category', 16);
		const enabled = queryString(query, 'enabled', 5);
		const sort = queryString(query, 'sort', 32);
		const order = queryString(query, 'order', 4);

		if (platform && !PLATFORM_IDS.includes(platform)) {
			throw badRequest('platform must be wup or ctr');
		}

		if (category && !CATEGORIES.includes(category)) {
			throw badRequest(`category must be one of ${CATEGORIES.join(', ')}`);
		}

		if (enabled !== undefined && !['0', '1', 'true', 'false'].includes(enabled)) {
			throw badRequest('enabled must be 0 or 1');
		}

		if (sort && !titleDb().SORTS.includes(sort)) {
			throw badRequest(`sort must be one of ${titleDb().SORTS.join(', ')}`);
		}

		if (order && !['asc', 'desc'].includes(order)) {
			throw badRequest('order must be asc or desc');
		}

		const { limit, offset } = pagination(query, 50);
		const result = titleDb().list({
			platform,
			category,
			q: queryString(query, 'q', 200),
			enabled: enabled === undefined ? undefined : enabled === '1' || enabled === 'true',
			sort,
			order,
			limit,
			offset
		});

		response.json({ items: result.items.map(present), total: result.total });
	});

	router.post('/titles/scan', (request, response) => {
		const result = titleDb().scanDisk();

		app.logger.info(`[TITLES] Folder scan: ${result.created} new, ${result.updated} updated, ${result.unchanged} unchanged`);
		response.json({ ...result, titles: result.titles.map(present) });
	});

	router.post('/titles', (request, response) => {
		const titleId = requireString(request.body, 'title_id', { max: 32 });
		const row = titleDb().create({
			...readMetadata(request.body),
			title_id: titleId,
			platform: readPlatform(request.body)
		});

		app.logger.info(`[TITLES] ${request.admin.username} added ${row.platform} title ${row.title_id}`);
		response.status(201).json(present(titleDb().details(row)));
	});

	router.get('/titles/:id', (request, response) => {
		const row = loadTitle(request.params.id);
		const service = titleDb();
		const verify = app.titles.verifyTitle(row.platform, row.title_id);
		const tmd = verify.exists ? app.titles.readTmd(row.platform, row.title_id) : null;

		response.json({
			...present(service.details(row)),
			// Where the CDN looks for this title's files
			expected_directory: `${row.platform}/${row.category}/${row.title_id}`,
			directory: verify.directory || null,
			verify,
			contents: tmd ? tmd.contents : [],
			stats: service.stats(row.platform, row.title_id),
			maxUploadBytes: Number(app.config.webui.maxUploadBytes) || 0
		});
	});

	router.put('/titles/:id', (request, response) => {
		const row = loadTitle(request.params.id);
		const titleId = optionalString(request.body, 'title_id', { max: 32 });
		const updated = titleDb().update(row.id, {
			...readMetadata(request.body),
			title_id: titleId === null ? undefined : titleId,
			platform: readPlatform(request.body)
		});

		response.json(present(titleDb().details(updated)));
	});

	router.delete('/titles/:id', (request, response) => {
		const row = loadTitle(request.params.id);
		const deleteFiles = optionalBool(request.query, 'deleteFiles') === true;
		const result = titleDb().delete(row.id, { deleteFiles });

		app.logger.info(`[TITLES] ${request.admin.username} deleted ${row.platform} title ${row.title_id}${result.filesDeleted ? ` and ${result.directory}` : ''}`);
		response.json({ deleted: true, filesDeleted: result.filesDeleted, directory: result.directory });
	});
};
