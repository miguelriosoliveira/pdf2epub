import JSZip from 'jszip';
import { type Block, control, inject, type Sample, type scenarios } from './cases.ts';
import type { Book } from './reference.ts';

// Small, independent renderers for this fixed alphabet of original text.
// Never send the controls through the converter under test.
function render({ blocks }: Sample, format: 'markdown' | 'xhtml') {
	const html = format === 'xhtml';
	const parts: string[] = [];
	for (const block of blocks) {
		const text = block.lines.join('\n');
		switch (block.kind) {
			case 'figure':
				parts.push(
					html ? '<img src="path.svg" alt="Signal diagram"/>' : '![Signal diagram](path.svg)',
				);
				break;
			case 'heading':
				parts.push(html ? `<h1>${text}</h1>` : `# ${text}`);
				break;
			case 'table':
				parts.push(table(block));
				break;
			case 'code': {
				const open = html ? '<pre><code>' : '```\n';
				const close = html ? '</code></pre>' : '\n```';
				const prefix = block.continues ? parts.pop()?.slice(0, -close.length) : undefined;
				parts.push(`${prefix === undefined ? open : `${prefix}\n`}${text}${close}`);
				break;
			}
			default:
				if (block.marks?.some(mark => mark.kind === 'rule')) parts.push(html ? '<hr/>' : '---');
				parts.push(html ? `<p>${text}</p>` : text);
		}
	}
	return parts.join('\n\n');
}

function table(block: Block) {
	const rows = block.lines.map(line => {
		const cells = line.split('|').map(cell => {
			const underline = cell === '4' && block.marks?.some(mark => mark.kind === 'underline');
			return `<td>${underline ? `<u>${cell}</u>` : cell}</td>`;
		});
		return `<tr>${cells.join('')}</tr>`;
	});
	return `<table>${rows.join('')}</table>`;
}

const xhtml = (
	body: string,
) => `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>Sample</title></head><body>${body}</body></html>`;

// Keep the OPF and image reference intact when only the archived asset is lost.
async function epub(sample: Sample) {
	const zip = new JSZip();
	const options = { createFolders: false, date: new Date('2026-01-01T00:00:00Z') };
	zip.file('mimetype', 'application/epub+zip', options);
	zip.file(
		'META-INF/container.xml',
		`<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
<rootfiles><rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
		options,
	);
	zip.file(
		'book.opf',
		`<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">urn:fixture:${sample.book}</dc:identifier>
<dc:title>Sample</dc:title><dc:language>en</dc:language><meta property="dcterms:modified">2026-01-01T00:00:00Z</meta></metadata>
<manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
<item id="body" href="body.xhtml" media-type="application/xhtml+xml"/>
${sample.book === 'signals' ? '<item id="diagram" href="path.svg" media-type="image/svg+xml"/>' : ''}
</manifest><spine><itemref idref="body"/></spine></package>`,
		options,
	);
	zip.file(
		'nav.xhtml',
		xhtml('<nav epub:type="toc"><ol><li><a href="body.xhtml">Sample</a></li></ol></nav>'),
		options,
	);
	zip.file('body.xhtml', xhtml(render(sample, 'xhtml')), options);
	if (sample.asset) zip.file('path.svg', sample.asset, options);
	return zip.generateAsync({ type: 'nodebuffer' });
}

async function checkpoints(
	extraction: Sample,
	transformation = extraction,
	packaging = transformation,
) {
	return {
		extraction,
		transformation: {
			markdown: render(transformation, 'markdown'),
			asset: transformation.asset,
			exclusions: transformation.exclusions,
		},
		packaging: await epub(packaging),
	};
}

// Only notes has multi-line prose. Reflow starts after the untouched extraction.
export function controlRun(variant: Book | 'reflowed-notes') {
	if (variant !== 'reflowed-notes') return checkpoints(control(variant));
	const original = control('notes');
	const reflowed = structuredClone(original);
	for (const block of reflowed.blocks) {
		if (block.kind === 'prose') block.lines = [block.lines.join(' ')];
	}
	return checkpoints(original, reflowed);
}

// Only propagate a defect downstream. Earlier checkpoints remain pristine so
// the future verifier can be tested for attribution to the first bad stage.
export function exercise(scenario: (typeof scenarios)[number]) {
	const original = control(scenario.book);
	const changed = inject(scenario);
	switch (scenario.checkpoint) {
		case 'extraction':
			return checkpoints(changed);
		case 'transformation':
			return checkpoints(original, changed);
		case 'packaging':
			return checkpoints(original, original, changed);
	}
}
