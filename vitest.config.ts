import { defineConfig } from 'vitest/config';

export default defineConfig({
	test: {
		coverage: {
			thresholds: {
				lines: 89,
				branches: 75,
				functions: 94,
				statements: 87,
			},
		},
	},
});
