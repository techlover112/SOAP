import { act, button, formFields, h } from './lib.js';

export function settingEditor(entry, save, reset) {
	const type = entry.options ? 'select' : ({ boolean: 'checkbox', json: 'json', number: 'number' }[entry.type] || 'text');
	const form = formFields([{ name: 'value', label: entry.key, type, options: entry.options, help: entry.description }], { value: entry.value });
	return h('div', { class: 'setting-row' }, form.element, h('div', { class: 'toolbar' },
		button('Save', () => act(() => save(form.getValues().value), 'Setting saved'), 'small'),
		reset && button('Reset', () => act(async () => {
			const { value } = await reset();
			const field = form.inputs.get('value').input;
			if (type === 'checkbox') field.checked = value;
			else field.value = type === 'json' ? JSON.stringify(value, null, 2) : value ?? '';
		}, 'Default restored'), 'small')));
}
