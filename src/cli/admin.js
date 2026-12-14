const path = require('node:path');
const readline = require('node:readline/promises');
const { Writable } = require('node:stream');
const { loadConfig } = require('../config');
const { openDatabase } = require('../database');
const { AdminAuth } = require('../webui/auth');

async function passwordInput(argument) {
	if (argument !== undefined) return argument;
	if (process.env.SOAP_ADMIN_NEW_PASSWORD) return process.env.SOAP_ADMIN_NEW_PASSWORD;
	if (!process.stdin.isTTY) throw new Error('Set SOAP_ADMIN_NEW_PASSWORD for non-interactive input');
	const silent = new Writable({ write(chunk, encoding, callback) { callback(); } });
	const prompt = readline.createInterface({ input: process.stdin, output: silent, terminal: true });
	process.stderr.write('New password: ');
	try {
		return await prompt.question('');
	} finally {
		prompt.close();
		process.stderr.write('\n');
	}
}

async function main([command, username, password]) {
	const commands = ['create-user', 'set-password', 'delete-user'];
	if (command !== 'list-users' && (!commands.includes(command) || !username)) {
		throw new Error('Usage: npm run admin -- list-users | create-user <name> [password] | set-password <name> [password] | delete-user <name>');
	}
	const config = loadConfig();
	const db = openDatabase(path.join(config.paths.data, 'soap.db'));
	try {
		const auth = new AdminAuth({ config, db });
		if (command === 'list-users') {
			for (const user of db.all('SELECT username FROM admin_users ORDER BY username')) console.log(user.username);
			return;
		}
		const secret = command === 'delete-user' ? null : await passwordInput(password);
		db.transaction(() => {
			if (command === 'create-user') {
				auth.createUser(username, secret);
				return;
			}
			const user = db.get('SELECT id FROM admin_users WHERE username = ?', [username]);
			if (!user) throw new Error('Unknown administrator');
			if (command === 'set-password') {
				auth.setPassword(user.id, secret);
				auth.destroyAllSessions(user.id);
			} else {
				if (auth.userCount() <= 1) throw new Error('Keep at least one administrator');
				db.run('DELETE FROM admin_users WHERE id = ?', [user.id]);
			}
		});
	} finally {
		db.close();
	}
}

main(process.argv.slice(2)).catch(error => {
	console.error(error.message);
	process.exitCode = 1;
});
