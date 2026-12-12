// Country / region / currency data used by IAS, ECS and CAS.
//
// Region codes are the ones consoles send (JPN, USA, EUR, KOR, TWN, CHN; Wii U
// and 3DS treat Australia/New Zealand as EUR). Country codes are ISO 3166-1
// alpha-2. Currencies are what Balance/Price elements report.
// The table can be extended or overridden from the web UI (setting shop.countries).

const settingsModule = require('../database/settings');

const REGIONS = ['JPN', 'USA', 'EUR', 'KOR', 'TWN', 'CHN'];

const REGION_CURRENCY = {
	JPN: 'JPY',
	USA: 'USD',
	EUR: 'EUR',
	KOR: 'KRW',
	TWN: 'TWD',
	CHN: 'CNY'
};

// [code, name, region, currency]
const COUNTRIES = [
	['JP', 'Japan', 'JPN', 'JPY'],
	['US', 'United States', 'USA', 'USD'],
	['CA', 'Canada', 'USA', 'CAD'],
	['MX', 'Mexico', 'USA', 'MXN'],
	['BR', 'Brazil', 'USA', 'BRL'],
	['AR', 'Argentina', 'USA', 'USD'],
	['CL', 'Chile', 'USA', 'USD'],
	['CO', 'Colombia', 'USA', 'USD'],
	['PE', 'Peru', 'USA', 'USD'],
	['GB', 'United Kingdom', 'EUR', 'GBP'],
	['IE', 'Ireland', 'EUR', 'EUR'],
	['DE', 'Germany', 'EUR', 'EUR'],
	['FR', 'France', 'EUR', 'EUR'],
	['ES', 'Spain', 'EUR', 'EUR'],
	['IT', 'Italy', 'EUR', 'EUR'],
	['NL', 'Netherlands', 'EUR', 'EUR'],
	['BE', 'Belgium', 'EUR', 'EUR'],
	['LU', 'Luxembourg', 'EUR', 'EUR'],
	['AT', 'Austria', 'EUR', 'EUR'],
	['PT', 'Portugal', 'EUR', 'EUR'],
	['GR', 'Greece', 'EUR', 'EUR'],
	['FI', 'Finland', 'EUR', 'EUR'],
	['CH', 'Switzerland', 'EUR', 'CHF'],
	['SE', 'Sweden', 'EUR', 'SEK'],
	['NO', 'Norway', 'EUR', 'NOK'],
	['DK', 'Denmark', 'EUR', 'DKK'],
	['PL', 'Poland', 'EUR', 'PLN'],
	['CZ', 'Czech Republic', 'EUR', 'CZK'],
	['HU', 'Hungary', 'EUR', 'HUF'],
	['RU', 'Russia', 'EUR', 'RUB'],
	['ZA', 'South Africa', 'EUR', 'ZAR'],
	['AU', 'Australia', 'EUR', 'AUD'],
	['NZ', 'New Zealand', 'EUR', 'NZD'],
	['KR', 'South Korea', 'KOR', 'KRW'],
	['TW', 'Taiwan', 'TWN', 'TWD'],
	['HK', 'Hong Kong', 'TWN', 'HKD'],
	['CN', 'China', 'CHN', 'CNY']
];

const LANGUAGES = ['ja', 'en', 'fr', 'de', 'it', 'es', 'zh', 'ko', 'nl', 'pt', 'ru'];

settingsModule.define('shop.countries', {
	group: 'Shop',
	type: 'json',
	default: [],
	description: 'Extra or overriding countries: [{ "code": "US", "name": "...", "region": "USA", "currency": "USD", "attributes": [{ "Name": "...", "Value": "..." }] }]. Built-in countries are used when empty.'
});

function create(app) {
	const builtIn = new Map(COUNTRIES.map(([code, name, region, currency]) => [code, { code, name, region, currency, attributes: [] }]));

	const service = {
		REGIONS,
		LANGUAGES,

		/** Every known country (built-in merged with the shop.countries setting). */
		list() {
			const merged = new Map(builtIn);
			const extra = app.settings.get('shop.countries');

			for (const entry of Array.isArray(extra) ? extra : []) {
				if (!entry || typeof entry.code !== 'string') {
					continue;
				}

				const code = entry.code.toUpperCase();
				merged.set(code, {
					...(merged.get(code) || { code, name: code, region: 'USA', currency: 'USD', attributes: [] }),
					...entry,
					code
				});
			}

			return [...merged.values()].sort((a, b) => a.code.localeCompare(b.code));
		},

		get(code) {
			if (!code) {
				return null;
			}

			return service.list().find(country => country.code === String(code).toUpperCase()) || null;
		},

		/** Region for a country, falling back to the given region or USA. */
		regionFor(code, fallback = 'USA') {
			const country = service.get(code);

			return country ? country.region : fallback;
		},

		/** Currency for a country (or for the region when the country is unknown). */
		currencyFor(code, region) {
			const country = service.get(code);

			if (country && country.currency) {
				return country.currency;
			}

			return REGION_CURRENCY[region] || 'USD';
		},

		isRegion(region) {
			return REGIONS.includes(String(region || '').toUpperCase());
		}
	};

	return service;
}

module.exports = {
	create,
	REGIONS,
	REGION_CURRENCY,
	COUNTRIES,
	LANGUAGES
};
