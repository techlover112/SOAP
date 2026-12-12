// Admin authentication for the web UI.
//
// Passwords are hashed with scrypt. A login creates a random session token,
// stored (hashed) in admin_sessions and sent to the browser as an HttpOnly,
// SameSite=Strict cookie. Every state-changing request must also carry the
// session's CSRF token in the X-CSRF-Token header.

const crypto = require('crypto');

const COOKIE_NAME = 'soap_admin_session';
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const KEY_LENGTH = 64;

function hashPassword(password) {
	const salt = crypto.randomBytes(16);
	const hash = crypto.scryptSync(String(password), salt, KEY_LENGTH, SCRYPT_PARAMS);

	return `scrypt$${SCRYPT_PARAMS.N}$${SCRYPT_PARAMS.r}$${SCRYPT_PARAMS.p}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

function verifyPassword(password, stored) {
	if (typeof stored !== 'string') {
		return false;
	}

	const parts = stored.split('$');

	if (parts.length !== 6 || parts[0] !== 'scrypt') {
		return false;
	}

	const [, N, r, p, saltText, hashText] = parts;
	const expected = Buffer.from(hashText, 'base64');
	const actual = crypto.scryptSync(String(password), Buffer.from(saltText, 'base64'), expected.length, {
		N: Number(N),
		r: Number(r),
		p: Number(p),
		maxmem: SCRYPT_PARAMS.maxmem
	});

	return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function sha256(text) {
	return crypto.createHash('sha256').update(text).digest('hex');
}

function randomToken(bytes = 32) {
	return crypto.randomBytes(bytes).toString('base64url');
}

function parseCookies(header) {
	const cookies = {};

	for (const part of String(header || '').split(';')) {
		const index = part.indexOf('=');

		if (index === -1) {
			continue;
		}

		const name = part.slice(0, index).trim();
		const value = part.slice(index + 1).trim();

		try {
			cookies[name] = decodeURIComponent(value);
		} catch {
			cookies[name] = value;
		}
	}

	return cookies;
}

const MIN_PASSWORD_LENGTH = 8;

function validatePassword(password) {
	if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
		return `Password must be at least ${MIN_PASSWORD_LENGTH} characters`;
	}

	if (password.length > 1024) {
		return 'Password is too long';
	}

	return null;
}

class AdminAuth {
	/**
	 * @param {object} app { db, config, logger }
	 */
	constructor(app) {
		this.app = app;
		this.db = app.db;
		this.cookiePath = app.config.webui.path;
		this.sessionMs = Math.max(1, Number(app.config.webui.sessionHours) || 12) * 60 * 60 * 1000;
		this.failures = new Map();
	}

	userCount() {
		return this.db.get('SELECT COUNT(*) AS count FROM admin_users').count;
	}

	createUser(username, password) {
		const problem = validatePassword(password);

		if (problem) {
			throw new Error(problem);
		}

		if (!/^[A-Za-z0-9_.@-]{1,64}$/.test(username || '')) {
			throw new Error('Username may only contain letters, digits and . _ @ -');
		}

		const now = Date.now();

		return this.db.run('INSERT INTO admin_users (username, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?)', [
			username, hashPassword(password), now, now
		]).lastInsertRowid;
	}

	setPassword(userId, password) {
		const problem = validatePassword(password);

		if (problem) {
			throw new Error(problem);
		}

		this.db.run('UPDATE admin_users SET password_hash = ?, updated_at = ? WHERE id = ?', [hashPassword(password), Date.now(), userId]);
	}

	/**
	 * Create the first admin account on startup if none exists.
	 * Uses config.admin.username/password; generates a password when none is configured.
	 */
	ensureInitialAdmin() {
		if (this.userCount() > 0) {
			return null;
		}

		const { username, password } = this.app.config.admin;
		const generated = !password;
		const initialPassword = password || randomToken(12);

		this.createUser(username || 'admin', initialPassword);

		if (generated) {
			this.app.logger.warn('==================================================================');
			this.app.logger.warn(`Created web UI admin "${username || 'admin'}" with password: ${initialPassword}`);
			this.app.logger.warn('Change it from the web UI (Settings) or with: npm run admin -- set-password');
			this.app.logger.warn('==================================================================');
		} else {
			this.app.logger.info(`Created web UI admin "${username || 'admin'}" from configuration`);
		}

		return { username: username || 'admin', generated };
	}

	isRateLimited(ip) {
		const entry = this.failures.get(ip);

		if (!entry) {
			return false;
		}

		if (Date.now() - entry.first > 15 * 60 * 1000) {
			this.failures.delete(ip);
			return false;
		}

		return entry.count >= 10;
	}

	recordFailure(ip) {
		const entry = this.failures.get(ip);

		if (!entry || Date.now() - entry.first > 15 * 60 * 1000) {
			this.failures.set(ip, { count: 1, first: Date.now() });
		} else {
			entry.count++;
		}
	}

	/** Check credentials; returns the user row or null. */
	authenticate(username, password) {
		const user = this.db.get('SELECT * FROM admin_users WHERE username = ?', [String(username || '')]);

		if (!user) {
			// Spend comparable time so usernames cannot be probed by timing
			verifyPassword(String(password || ''), hashPassword('timing-equaliser'));
			return null;
		}

		return verifyPassword(String(password || ''), user.password_hash) ? user : null;
	}

	createSession(user, request) {
		const token = randomToken();
		const csrfToken = randomToken(24);
		const now = Date.now();

		this.db.run(`INSERT INTO admin_sessions (token_hash, user_id, csrf_token, created_at, expires_at, ip, user_agent)
			VALUES (?, ?, ?, ?, ?, ?, ?)`, [
			sha256(token), user.id, csrfToken, now, now + this.sessionMs, request.ip, String(request.get('user-agent') || '').slice(0, 300)
		]);
		this.db.run('UPDATE admin_users SET last_login_at = ? WHERE id = ?', [now, user.id]);
		this.db.run('DELETE FROM admin_sessions WHERE expires_at < ?', [now]);

		return { token, csrfToken };
	}

	setCookie(response, token, request) {
		response.cookie(COOKIE_NAME, token, {
			httpOnly: true,
			sameSite: 'strict',
			secure: request.secure,
			path: this.cookiePath,
			maxAge: this.sessionMs
		});
	}

	clearCookie(response) {
		response.clearCookie(COOKIE_NAME, { path: this.cookiePath });
	}

	/** Session for a request, or null. */
	getSession(request) {
		const token = parseCookies(request.headers.cookie)[COOKIE_NAME];

		if (!token) {
			return null;
		}

		const session = this.db.get(`SELECT s.token_hash, s.csrf_token, s.expires_at, u.id AS user_id, u.username
			FROM admin_sessions s JOIN admin_users u ON u.id = s.user_id
			WHERE s.token_hash = ?`, [sha256(token)]);

		if (!session || session.expires_at < Date.now()) {
			return null;
		}

		return session;
	}

	destroySession(request) {
		const token = parseCookies(request.headers.cookie)[COOKIE_NAME];

		if (token) {
			this.db.run('DELETE FROM admin_sessions WHERE token_hash = ?', [sha256(token)]);
		}
	}

	destroyAllSessions(userId, exceptTokenHash) {
		this.db.run('DELETE FROM admin_sessions WHERE user_id = ? AND token_hash != ?', [userId, exceptTokenHash || '']);
	}
}

module.exports = {
	AdminAuth,
	COOKIE_NAME,
	hashPassword,
	verifyPassword,
	validatePassword,
	parseCookies,
	sha256
};
