// IAS area: extra device columns that 001-core.js does not have.
//
//   eula_agreed_at      when the console last called IAS AgreeEULA (eula_version holds the version)
//   device_code         DeviceCode returned by GetRegistrationInfo/Register when known
//                       (cleaninty parses it as optional; no 3DS/Wii U request is known to send one)
//   created_by          'console' (first SOAP contact) or 'admin' (added in the web UI). With the
//                       ias.autoRegister setting off, only admin-created devices may register.
//   transferred_to_ref  for a device whose account was moved away by MoveAccount/AccountTransfer:
//                       the device that received it (shown in the web UI)

module.exports = {
	up(db) {
		db.exec(`
			ALTER TABLE devices ADD COLUMN eula_agreed_at INTEGER;
			ALTER TABLE devices ADD COLUMN device_code TEXT;
			ALTER TABLE devices ADD COLUMN created_by TEXT NOT NULL DEFAULT 'console' CHECK (created_by IN ('console', 'admin'));
			ALTER TABLE devices ADD COLUMN transferred_to_ref INTEGER REFERENCES devices(id) ON DELETE SET NULL;
			CREATE INDEX devices_transfer_from ON devices (transfer_from_ref);
		`);
	}
};
