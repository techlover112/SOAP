// SOAP-level errors: the response is still HTTP 200, with a non-zero
// <ErrorCode> and an <ErrorMessage>, which is how BroadOn servers report failures.

class SoapError extends Error {
	/**
	 * @param {number} code ErrorCode sent to the console
	 * @param {string} message ErrorMessage sent to the console
	 * @param {object} [fields] extra response elements to include after the header
	 */
	constructor(code, message, fields) {
		super(message);
		this.code = code;
		this.fields = fields || null;
	}
}

// Error codes observed from the official servers (sources: cleaninty, Cemu, shopdeck).
// Handlers should prefer these over inventing new numbers.
const ERRORS = {
	// Generic
	INTERNAL: [2, 'Database connection error.'],
	// IAS / ECS account errors (cleaninty: 901 with AccountStatus U; 902/903 make the console re-run registration)
	DEVICE_NOT_REGISTERED: [901, 'IAS - Device Id is not registered'],
	ACCOUNT_NOT_REGISTERED: [902, 'IAS - Account Id is not registered'],
	INVALID_DEVICE_TOKEN: [903, 'IAS - Invalid device token'],
	// Wii U (Cemu napi.h): device certificate and challenge errors
	DEVICE_CERT_ERROR: [928, 'IAS - Device cert does not verify'],
	INVALID_CHALLENGE: [954, 'IAS - Invalid Challenge']
};

function soapError(key, fields) {
	const [code, message] = ERRORS[key];

	return new SoapError(code, message, fields);
}

module.exports = {
	SoapError,
	ERRORS,
	soapError
};
