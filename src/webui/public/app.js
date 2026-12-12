// Admin app shell: login screen, navigation built from ./pages, hash routing.

import { api, h, mount, setCsrfToken, setUnauthorizedHandler, currentRoute, errorBox, loading, toast, formFields } from './lib.js';

const root = document.getElementById('app');
let pages = [];
let user = null;
let activePage = null;

async function loadPages() {
	const { pages: files } = await api.get('ui/pages');
	const modules = await Promise.all(files.map(async file => {
		try {
			const module = await import(`./pages/${file}`);

			return module.default;
		} catch (error) {
			console.error(`Failed to load page ${file}`, error);
			return null;
		}
	}));

	return modules
		.filter(page => page && page.id && typeof page.render === 'function')
		.sort((a, b) => (a.order || 100) - (b.order || 100) || a.title.localeCompare(b.title));
}

function showLogin(message) {
	user = null;
	setCsrfToken(null);

	const form = formFields([
		{ name: 'username', label: 'Username', required: true, autocomplete: 'username' },
		{ name: 'password', label: 'Password', type: 'password', required: true, autocomplete: 'current-password' }
	]);

	if (message) {
		form.setError(message);
	}

	const submit = async event => {
		event.preventDefault();
		form.setError(null);

		try {
			const values = form.getValues();
			const session = await api.post('auth/login', values);
			await start(session);
		} catch (error) {
			form.setError(error.message);
		}
	};

	mount(root,
		h('div', { class: 'login-wrap' },
			h('form', { class: 'login card', onSubmit: submit },
				h('h1', 'SOAP Server'),
				h('p', { class: 'muted' }, 'Sign in to manage titles, tickets, devices and the eShop services.'),
				form.element,
				h('button', { type: 'submit', class: 'btn primary block' }, 'Sign in'))));

	const first = root.querySelector('input');

	if (first) {
		first.focus();
	}
}

function buildShell() {
	const nav = h('nav', { class: 'sidebar' },
		h('div', { class: 'brand' }, h('span', { class: 'brand-mark' }, 'SOAP'), h('span', 'Admin')));

	let group = null;

	for (const page of pages) {
		if (page.group && page.group !== group) {
			group = page.group;
			nav.append(h('div', { class: 'nav-group' }, group));
		}

		nav.append(h('a', { href: `#/${page.id}`, class: 'nav-link', dataset: { page: page.id } }, page.title));
	}

	nav.append(h('div', { class: 'nav-footer' },
		h('span', { class: 'muted' }, user.username),
		h('button', { type: 'button', class: 'btn small', onClick: logout }, 'Sign out')));

	const main = h('main', { class: 'content', id: 'page' });

	mount(root, h('div', { class: 'layout' }, nav, main));
}

async function logout() {
	try {
		await api.post('auth/logout');
	} catch {
		// ignore
	}

	showLogin();
}

async function route() {
	if (!user) {
		return;
	}

	const routeInfo = currentRoute();
	const page = pages.find(entry => entry.id === routeInfo.id) || pages[0];

	if (!page) {
		mount(document.getElementById('page'), errorBox('No pages are installed.'));
		return;
	}

	if (!routeInfo.id) {
		history.replaceState(null, '', `#/${page.id}`);
	}

	for (const linkElement of document.querySelectorAll('.nav-link')) {
		linkElement.classList.toggle('active', linkElement.dataset.page === page.id);
	}

	if (activePage && activePage.destroy) {
		try {
			activePage.destroy();
		} catch (error) {
			console.error(error);
		}
	}

	activePage = page;
	document.title = `${page.title} · SOAP Admin`;

	const container = document.getElementById('page');
	mount(container, loading());

	try {
		const pageRoot = h('div', { class: 'page' });
		mount(container, pageRoot);
		await page.render(pageRoot, { ...routeInfo, id: page.id });
	} catch (error) {
		console.error(error);
		mount(container, errorBox(error));
	}
}

async function start(session) {
	user = session;
	setCsrfToken(session.csrfToken);
	pages = await loadPages();
	buildShell();
	await route();
}

setUnauthorizedHandler(() => {
	if (user) {
		toast('Your session expired, please sign in again', 'error');
	}

	showLogin();
});

window.addEventListener('hashchange', route);

(async () => {
	try {
		const session = await api.get('auth/me');

		if (session.authenticated) {
			await start(session);
		} else {
			showLogin();
		}
	} catch (error) {
		mount(root, errorBox(error));
	}
})();
