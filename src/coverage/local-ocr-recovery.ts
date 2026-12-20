import { existsSync } from 'node:fs';
import type { OcrProvider } from '../ocr/provider.ts';
import { TesseractOcrProvider } from '../ocr/tesseract-provider.ts';
import { VisionOcrProvider } from '../ocr/vision-provider.ts';
import type { NormalizedBBox, OcrLine } from '../types/domain.ts';
import { ENGINE_CAPABILITIES } from './provenance.ts';
import type {
	LocalRecoveryRequest,
	LocalRecoveryResult,
	LocalStrategyExecutor,
} from './recovery.ts';

function overlaps(a: NormalizedBBox, b: NormalizedBBox): boolean {
	return (
		Math.min(a.x + a.width, b.x + b.width) > Math.max(a.x, b.x) &&
		Math.min(a.y + a.height, b.y + b.height) > Math.max(a.y, b.y)
	);
}

function unionLines(lines: readonly OcrLine[]): NormalizedBBox {
	const x = Math.min(...lines.map(line => line.bbox.x));
	const y = Math.min(...lines.map(line => line.bbox.y));
	const right = Math.max(...lines.map(line => line.bbox.x + line.bbox.width));
	const bottom = Math.max(...lines.map(line => line.bbox.y + line.bbox.height));
	return { x, y, width: right - x, height: bottom - y };
}

export type LocalOcrRecoveryExecutorOptions = {
	sourcePdf: string;
	dpi?: number;
	language?: string;
	provider?: OcrProvider;
};

/**
 * Runs an existing local OCR adapter on the smallest requested page region. It never calls
 * cloud services, creates synthetic text, or claims support for unavailable preprocessing.
 */
export class LocalOcrRecoveryExecutor implements LocalStrategyExecutor {
	private readonly provider: OcrProvider;
	private readonly cache = new Map<string, Promise<OcrLine[]>>();
	private readonly options: LocalOcrRecoveryExecutorOptions;

	constructor(options: LocalOcrRecoveryExecutorOptions) {
		this.options = options;
		this.provider =
			options.provider ??
			(process.platform === 'darwin' ? new VisionOcrProvider() : new TesseractOcrProvider());
	}

	async runStrategy(request: LocalRecoveryRequest): Promise<LocalRecoveryResult> {
		if (request.strategy === 'native-text') {
			return this.fromNativeText(request);
		}
		if (request.strategy !== 'higher-resolution') {
			return {
				observations: [],
				note: `${request.strategy} is not implemented by the available local OCR adapters`,
			};
		}
		if (!existsSync(this.options.sourcePdf)) {
			return { observations: [], note: 'Source PDF is unavailable for higher-resolution OCR' };
		}

		const dpi = Math.max(400, (this.options.dpi ?? 220) * 2);
		const key = `${request.region.page}:${dpi}`;
		let pending = this.cache.get(key);
		if (!pending) {
			pending = this.provider
				.recognizePages({
					pdfPath: this.options.sourcePdf,
					pages: [request.region.page],
					...(this.options.language ? { language: this.options.language } : {}),
					dpi,
					batchSize: 1,
				})
				.then(output => output.pages[0]?.lines ?? []);
			this.cache.set(key, pending);
		}
		const lines = (await pending).filter(line => overlaps(line.bbox, request.area));
		return this.resultFromLines(request, lines, this.provider.engine, dpi);
	}

	private fromNativeText(request: LocalRecoveryRequest): LocalRecoveryResult {
		const lines = request.region.lines.filter(
			line =>
				typeof line.nativeText === 'string' &&
				line.nativeText.length > 0 &&
				line.bbox !== undefined,
		);
		if (lines.length === 0) {
			return { observations: [], note: 'Source region has no measured native-text evidence' };
		}
		const bbox = unionLines(
			lines.flatMap(line =>
				line.bbox ? [{ text: line.nativeText ?? '', confidence: 1, bbox: line.bbox }] : [],
			),
		);
		return this.resultFromText(
			request,
			lines.map(line => line.nativeText ?? '').join('\n'),
			bbox,
			'pdf-native-text',
		);
	}

	private resultFromLines(
		request: LocalRecoveryRequest,
		lines: readonly OcrLine[],
		engine: OcrProvider['engine'],
		dpi: number,
	): LocalRecoveryResult {
		if (lines.length === 0) {
			return {
				observations: [],
				note: `Local ${engine} OCR returned no measured lines in the region`,
			};
		}
		return this.resultFromText(
			request,
			lines.map(line => line.text).join('\n'),
			unionLines(lines),
			`${engine};dpi=${dpi};identity=${ENGINE_CAPABILITIES[engine].defaultEngineVersion}`,
		);
	}

	private resultFromText(
		request: LocalRecoveryRequest,
		text: string,
		bbox: NormalizedBBox,
		source: string,
	): LocalRecoveryResult {
		const observation = { source, version: source, bbox, text };
		const current = request.currentOutputItems[0];
		const replacement = {
			location: current?.location ?? `recovery:p${request.region.page}:${request.region.id}`,
			...(current?.page !== undefined ? { page: current.page } : { page: request.region.page }),
			order: current?.order ?? request.region.order,
			kind: request.region.kind,
			bbox,
			bboxMeasured: true,
			lines: text.split('\n'),
			text,
			...(request.region.headingLevel !== undefined
				? { headingLevel: request.region.headingLevel }
				: {}),
			observations: [observation],
		};
		return { observations: [observation], replacementItems: [replacement] };
	}
}
