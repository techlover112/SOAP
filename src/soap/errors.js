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

// Error codes observed from the official servers (see docs/soap-protocol for sources).
// Handlers should prefer these over inventing new numbers.
const ERRORS = {
	// Generic
	INTERNAL: [2, 'Database connection error.'],
	// IAS / ECS account errors (observed by replacement servers on 3DS)
	ACCOUNT_NOT_REGISTERED: [902, 'IAS - Account Id is not registered'],
	INVALID_DEVICE_TOKEN: [903, 'IAS - Invalid device token']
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
