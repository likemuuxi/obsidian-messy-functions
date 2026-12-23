import { App, MarkdownView, Modal, Notice, TFile, WorkspaceLeaf } from 'obsidian';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/**
 * 为官方「导出为 PDF」增强打印参数：大纲书签（PDF Outlines）与页码。
 *
 * 官方导出弹窗（匿名类 extends ConfirmModal extends Modal）的 printToPdfDesktop(options)
 * 会把 options 通过 ipcRenderer.send("print-to-pdf", options) 交给主进程，
 * 主进程直接调用 webContents.printToPDF(options)。
 * 因此只需 Hook Modal.prototype.open，在导出弹窗实例上包装 printToPdfDesktop，
 * 按设置追加 Electron 原生打印参数即可，无需修改 Obsidian 本体，也无需 pdf-lib 二次处理。
 *
 * 大纲：Chromium 的大纲是从 tagged PDF 的结构树生成的，generateDocumentOutline 单独设置无效，
 *       必须同时开启 generateTaggedPDF。
 * 页码：displayHeaderFooter + footerTemplate，由 Chromium 自动替换 pageNumber / totalPages。
 *       页眉页脚绘制在页边距区域内，而官方在「无 / 最小」边距时会显式传 margins 全 0，
 *       此时需要补足底部边距，否则页码会被裁切。
 */

type PdfExportOptions = Record<string, unknown> & { filepath?: string };

type ExportModalLike = Modal & {
	file?: TFile;
	printToPdfDesktop?: (options: PdfExportOptions) => Promise<void>;
	__pdfOutlineOriginal?: (this: ExportModalLike, options: PdfExportOptions) => Promise<void>;
};

export interface PdfInspection {
	path: string;
	exists: boolean;
	size: number;
	pages: number;
	hasOutlines: boolean; // /Type /Outlines：generateDocumentOutline 生效的标志
	hasStructTree: boolean; // /StructTreeRoot：generateTaggedPDF 生效的标志
	outlineCount: number | null; // 根 Outlines 的 /Count，即大纲条目总数
	titles: string[]; // 含测试标记的 /Title 字符串（含文档信息字典中的文档标题）
	error?: string;
}

export interface ScenarioResult {
	key: string;
	label: string;
	baseOptions: PdfExportOptions; // 场景共用的官方导出参数（主要是边距类型）
	extraOptions: PdfExportOptions; // 注入到打印参数中的额外选项
	identicalToRef: boolean | null; // 与 compareWith 场景产出的 PDF 是否字节级完全相同（null = 未比较）
	pdf: PdfInspection;
}

export interface SelfTestResult {
	timestamp: string;
	electron: string;
	chrome: string;
	hookInstalled: boolean;
	wrappedCount: number;
	capturedExportModal: boolean;
	scenarios: ScenarioResult[];
	conclusion: string;
}

/** 两个功能的开关（由插件设置提供；自测时可临时覆盖以保证结果确定） */
export interface PdfHookFlags {
	outline: boolean;
	pageNumbers: boolean;
}

/** hook 为打印参数追加的 Electron printToPDF 选项：大纲书签 */
export const OUTLINE_PRINT_OPTIONS = { generateTaggedPDF: true, generateDocumentOutline: true } as const;
/** hook 为打印参数追加的 Electron printToPDF 选项：页码。headerTemplate 置空以隐藏页眉；
 *  模板必须显式设置 font-size（Chromium 默认为 0），pageNumber / totalPages 由 Chromium 自动替换 */
export const PAGE_NUMBER_PRINT_OPTIONS = {
	displayHeaderFooter: true,
	headerTemplate: '<span></span>',
	footerTemplate: '<div style="width:100%; text-align:center; font-size:10px;"><span class="pageNumber"></span> / <span class="totalPages"></span></div>'
} as const;
/** 开启页码时保证的最小底部页边距（英寸） */
export const PAGE_NUMBER_BOTTOM_MARGIN_INCH = 0.5;

export const SELF_TEST_RESULT_FILE = join(tmpdir(), 'obsidian-pdf-outline-selftest.json');
const SELF_TEST_MARKER = 'OutlineSelfTest';
const selfTestPdfPath = (key: string): string => join(tmpdir(), `obsidian-pdf-outline-${key}.pdf`);

let hookInstalled = false;
let getFlags: () => PdfHookFlags = () => ({ outline: true, pageNumbers: false });
let flagOverride: PdfHookFlags | null = null; // 自测期间临时覆盖开关
let wrappedCount = 0;
let capturing = false;
let capturedInstance: ExportModalLike | null = null;
let selfTestRunning = false;

// 页眉页脚绘制在页边距区域内：官方在「无 / 最小」边距时会显式传 margins 全 0（margins 优先于 marginsType），
// 此时把底部边距补足到 PAGE_NUMBER_BOTTOM_MARGIN_INCH，其余三边保持官方设定，避免页码被裁切
function ensureFooterMargin(opts: PdfExportOptions): void {
	const margins = opts.margins;
	if (margins && typeof margins === 'object') {
		const bottom = Number((margins as Record<string, unknown>).bottom) || 0;
		opts.margins = { ...(margins as object), bottom: Math.max(bottom, PAGE_NUMBER_BOTTOM_MARGIN_INCH) };
	} else if (Number(opts.marginsType) === 1 || Number(opts.marginsType) === 2) {
		opts.margins = { top: 0, left: 0, bottom: PAGE_NUMBER_BOTTOM_MARGIN_INCH, right: 0 };
	}
}

function findProtoMethod(obj: unknown, name: string): unknown {
	let proto = Object.getPrototypeOf(obj);
	while (proto) {
		if (Object.prototype.hasOwnProperty.call(proto, name)) return (proto as Record<string, unknown>)[name];
		proto = Object.getPrototypeOf(proto);
	}
	return undefined;
}

// 在导出弹窗实例上包装 printToPdfDesktop，按开关为打印参数追加大纲 / 页码选项
function hookExportModal(instance: ExportModalLike) {
	if (typeof instance.printToPdfDesktop !== 'function' || instance.__pdfOutlineOriginal) return;
	const original = findProtoMethod(instance, 'printToPdfDesktop') as ExportModalLike['__pdfOutlineOriginal'];
	if (typeof original !== 'function') return;

	const wrapped: NonNullable<ExportModalLike['printToPdfDesktop']> = async function (this: ExportModalLike, options) {
		const opts: PdfExportOptions = Object.assign({}, options);
		const flags = flagOverride ?? getFlags();
		if (flags.outline) Object.assign(opts, OUTLINE_PRINT_OPTIONS);
		if (flags.pageNumbers) {
			Object.assign(opts, PAGE_NUMBER_PRINT_OPTIONS);
			ensureFooterMargin(opts);
		}
		console.log(`[pdf-outline] printToPdfDesktop (outline ${flags.outline ? 'ON' : 'OFF'}, page numbers ${flags.pageNumbers ? 'ON' : 'OFF'}):`, JSON.stringify(opts));
		return original.call(this, opts);
	};
	instance.__pdfOutlineOriginal = original;
	instance.printToPdfDesktop = wrapped;
	wrappedCount++;
	console.log('[pdf-outline] hooked printToPdfDesktop on export modal');
}

export function installPdfOutlineHook(flagsGetter: () => PdfHookFlags) {
	if (hookInstalled) return;
	getFlags = flagsGetter;

	const proto = Modal.prototype as unknown as Record<string, any>;
	const originalOpen = proto.open;
	proto.open = function (this: Modal) {
		const modal = this as ExportModalLike;
		if (typeof modal.printToPdfDesktop === 'function') {
			try {
				// 自测捕获模式：只记录官方导出弹窗实例，不真正打开弹窗
				if (capturing) capturedInstance = modal;
				hookExportModal(modal);
			} catch (e) {
				console.error('[pdf-outline] hook error', e);
			}
			if (capturing) return;
		}
		return originalOpen.apply(this, arguments as any);
	};
	(proto.open as any).__pdfOutlineOriginal = originalOpen;
	hookInstalled = true;
	console.log('[pdf-outline] Modal.prototype.open hook installed');
}

export function uninstallPdfOutlineHook() {
	if (!hookInstalled) return;
	const proto = Modal.prototype as unknown as Record<string, any>;
	const current = proto.open;
	if (typeof current === 'function' && current.__pdfOutlineOriginal) proto.open = current.__pdfOutlineOriginal;
	hookInstalled = false;
	capturedInstance = null;
	console.log('[pdf-outline] hook removed');
}

// 读取 PDF 内容并检测大纲 / 结构树。data 传入时不再重复读文件
function inspectPdf(filePath: string, data?: Buffer | null): PdfInspection {
	const info: PdfInspection = {
		path: filePath, exists: false, size: 0, pages: 0, hasOutlines: false, hasStructTree: false, outlineCount: null, titles: []
	};
	const buf = data === undefined ? (existsSync(filePath) ? readFileSync(filePath) : null) : data;
	if (!buf) {
		info.error = 'PDF file was not written';
		return info;
	}
	const text = buf.toString('latin1');
	info.exists = true;
	info.size = buf.length;
	info.pages = (text.match(/\/Type\s*\/Page\b/g) || []).length;
	info.hasOutlines = /\/Type\s*\/Outlines\b/.test(text);
	info.hasStructTree = /\/StructTreeRoot\b/.test(text);

	// 根 Outlines 字典形如 << /Type /Outlines /First 5 0 R /Last 7 0 R /Count 3 >>
	const countMatch = text.match(/\/Type\s*\/Outlines[^>]*?\/Count\s+(\d+)/i)
		?? text.match(/\/Count\s+(\d+)[^>]*?\/Type\s*\/Outlines/i);
	if (countMatch) info.outlineCount = parseInt(countMatch[1], 10);

	// 大纲标题：UTF-16BE hex 字符串 <FEFF....> 或字面字符串 (....)
	const titleRe = /\/Title\s*(?:<FEFF([0-9A-Fa-f]+)>|\(((?:\\.|[^\\)])*)\))/g;
	const titles = new Set<string>();
	let m: RegExpExecArray | null;
	while ((m = titleRe.exec(text)) !== null) {
		try {
			const title = m[1] !== undefined
				? Buffer.from(m[1], 'hex').swap16().toString('utf16le')
				: m[2].replace(/\\\)/g, ')');
			if (title.includes(SELF_TEST_MARKER)) titles.add(title);
		} catch (e) {
			// 忽略无法解码的标题
		}
	}
	info.titles = [...titles];
	return info;
}

// 触发官方 MarkdownView.printToPdf() 创建导出弹窗；capturing 模式下 hook 截获 open()，
// 只记录弹窗实例（其 file 即当前笔记）而不真正显示弹窗
async function captureExportModalInstance(view: MarkdownView): Promise<ExportModalLike | null> {
	if (typeof (view as any).printToPdf !== 'function') {
		throw new Error('MarkdownView.printToPdf() not found on this Obsidian version');
	}
	capturedInstance = null;
	capturing = true;
	try {
		(view as any).printToPdf();
		// printToPdf 可能是 async，稍等片刻让弹窗创建完成
		await sleep(100);
	} finally {
		capturing = false;
	}
	const instance = capturedInstance as ExportModalLike | null;
	capturedInstance = null;
	return instance;
}

export async function runPdfOutlineSelfTest(app: App): Promise<SelfTestResult> {
	if (selfTestRunning) {
		new Notice('PDF export self-test is already running');
		throw new Error('self-test already running');
	}
	selfTestRunning = true;

	// 官方弹窗提交时构造的导出参数：marginsType 0 默认 / 1 无 / 2 最小（后两者会附带 margins 全 0）
	const defaultBase: PdfExportOptions = { includeName: false, pageSize: 'A4', landscape: false, marginsType: 0, scale: 1, open: false };
	const noMarginBase: PdfExportOptions = { ...defaultBase, marginsType: 1, margins: { top: 0, left: 0, bottom: 0, right: 0 } };
	// A–C、E 直接调用官方原方法验证单个 Electron 参数；D、F 走 hook 包装（即生产路径），用 flagOverride 固定开关
	const scenarios: Array<{ key: string; label: string; base: PdfExportOptions; extraOptions: PdfExportOptions; flags?: PdfHookFlags; compareWith?: string }> = [
		{ key: 'baseline', label: 'A: official behaviour (no extra options)', base: defaultBase, extraOptions: {} },
		{ key: 'outline-only', label: 'B: generateDocumentOutline only', base: defaultBase, extraOptions: { generateDocumentOutline: true }, compareWith: 'baseline' },
		{ key: 'tagged-only', label: 'C: generateTaggedPDF only', base: defaultBase, extraOptions: { generateTaggedPDF: true } },
		{ key: 'hooked', label: 'D: via hook, outline + page numbers (default margins)', base: defaultBase, extraOptions: {}, flags: { outline: true, pageNumbers: true } },
		{ key: 'baseline-nomargin', label: 'E: official behaviour, no margins (reference for F)', base: noMarginBase, extraOptions: {} },
		{ key: 'hooked-pagenum-nomargin', label: 'F: via hook, page numbers only, no margins', base: noMarginBase, extraOptions: {}, flags: { outline: false, pageNumbers: true }, compareWith: 'baseline-nomargin' },
	];
	for (const s of scenarios) rmSync(selfTestPdfPath(s.key), { force: true });

	const result: SelfTestResult = {
		timestamp: new Date().toISOString(),
		electron: (process as any).versions?.electron ?? 'unknown',
		chrome: (process as any).versions?.chrome ?? 'unknown',
		hookInstalled,
		wrappedCount,
		capturedExportModal: false,
		scenarios: scenarios.map(s => ({
			key: s.key, label: s.label, baseOptions: s.base, extraOptions: s.extraOptions, identicalToRef: null,
			pdf: { path: selfTestPdfPath(s.key), exists: false, size: 0, pages: 0, hasOutlines: false, hasStructTree: false, outlineCount: null, titles: [] }
		})),
		conclusion: ''
	};

	let tempFile: TFile | null = null;
	let leaf: WorkspaceLeaf | null = null;

	try {
		// 1. 创建临时测试笔记并在新标签页打开（官方 printToPdf 需要一个已打开文件的 MarkdownView）；
		//    足够多的段落使文档超过一页，以便验证页码
		const tempPath = `${SELF_TEST_MARKER}-${Date.now()}.md`;
		const paragraphs = Array.from({ length: 60 }, (_, i) => `Paragraph ${i + 1}: the quick brown fox jumps over the lazy dog.`);
		tempFile = await app.vault.create(tempPath, [
			`# ${SELF_TEST_MARKER} H1`, '', 'Paragraph one.', '',
			`## ${SELF_TEST_MARKER} H2`, '', 'Paragraph two.', '',
			`### ${SELF_TEST_MARKER} H3`, '', 'Paragraph three.', '',
			...paragraphs.flatMap(p => [p, ''])
		].join('\n'));
		leaf = app.workspace.getLeaf(true);
		await leaf.openFile(tempFile);
		const view = leaf.view;
		if (!(view instanceof MarkdownView)) {
			throw new Error(`temp note opened as "${view.getViewType()}" instead of markdown`);
		}

		// 2. 捕获官方导出弹窗实例（hook 截获 open()，不真正显示弹窗），其 file 即临时笔记
		const modal = await captureExportModalInstance(view);
		result.capturedExportModal = !!modal;
		result.wrappedCount = wrappedCount;
		if (!modal) {
			throw new Error('Could not capture the official export-to-PDF modal (hook not installed?)');
		}
		const original = modal.__pdfOutlineOriginal;
		const hooked = modal.printToPdfDesktop;
		if (typeof original !== 'function' || typeof hooked !== 'function') {
			throw new Error('captured export modal has no printToPdfDesktop');
		}

		// 3. 依次执行各场景导出（hook 自身的日志会打印注入后的完整打印参数），并检测产出的 PDF
		const buffers: Record<string, Buffer | null> = {};
		for (let i = 0; i < scenarios.length; i++) {
			const s = scenarios[i];
			const r = result.scenarios[i];
			const filepath = selfTestPdfPath(s.key);
			console.log(`[pdf-outline] self-test ${s.label} -> ${filepath}`);
			const options = Object.assign({}, s.base, s.extraOptions, { filepath });
			if (s.flags) {
				// 生产路径：走 hook 包装，仅临时覆盖开关
				flagOverride = s.flags;
				try {
					await hooked.call(modal, options);
				} finally {
					flagOverride = null;
				}
			} else {
				await original.call(modal, options);
			}
			buffers[s.key] = existsSync(filepath) ? readFileSync(filepath) : null;
			r.pdf = inspectPdf(filepath, buffers[s.key]);
		}
		for (let i = 0; i < scenarios.length; i++) {
			const s = scenarios[i];
			if (!s.compareWith) continue;
			const a = buffers[s.key];
			const b = buffers[s.compareWith];
			result.scenarios[i].identicalToRef = !!a && !!b ? a.equals(b) : null;
		}

		// 4. 结论：以 PDF 产物为准
		const pick = (key: string): ScenarioResult => {
			const r = result.scenarios.find(x => x.key === key);
			if (!r) throw new Error(`scenario ${key} missing`);
			return r;
		};
		const baseline = pick('baseline').pdf;
		const outlineOnly = pick('outline-only');
		const injected = pick('hooked').pdf;
		// titles 还会匹配到文档信息字典中的 /Title（即笔记文件名），大纲条目数以 /Count 为准
		const noteName = tempPath.replace(/\.md$/, '');
		const headings = injected.titles.filter(t => t !== noteName);

		// 大纲：/StructTreeRoot 证明 generateTaggedPDF 已到达主进程，/Outlines 证明 generateDocumentOutline 已到达主进程
		let outlineOk = false;
		let outlineNote: string;
		if (!injected.exists) {
			outlineNote = 'hooked export did not produce a PDF file';
		} else if (injected.hasOutlines && headings.length > 0) {
			outlineOk = true;
			const outlineOnlyNote = outlineOnly.pdf.hasOutlines
				? 'also produced an outline'
				: outlineOnly.identicalToRef
					? 'produced a PDF byte-identical to baseline (no outline)'
					: 'produced no outline';
			outlineNote = `hooked PDF has /Outlines with /Count ${injected.outlineCount ?? '?'} and ${headings.length} test headings (${headings.join(' | ')}); `
				+ `baseline PDF ${baseline.hasOutlines ? 'also has' : 'has no'} /Outlines; generateDocumentOutline alone ${outlineOnlyNote}`;
		} else if (injected.hasOutlines) {
			outlineNote = '/Outlines object exists but no test headings were found in it';
		} else {
			outlineNote = `did not generate a PDF outline even with generateTaggedPDF + generateDocumentOutline `
				+ `(tagged structure tree ${injected.hasStructTree ? 'present' : 'absent'} in output)`;
		}

		// 页码：页脚文本由 Chromium 以内嵌字形的矢量文本绘制，无法直接从二进制中读取，
		// 以「与同边距的无页脚参考 PDF 不同且体积更大」作为 displayHeaderFooter + footerTemplate 已生效的证据，
		// 排版效果（是否居中、是否被裁切）需人工查看产出的 PDF
		const pageNum = pick('hooked-pagenum-nomargin');
		const pageNumRef = pick('baseline-nomargin').pdf;
		let pageNumOk = false;
		let pageNumNote: string;
		if (!pageNum.pdf.exists) {
			pageNumNote = 'page-number export did not produce a PDF file';
		} else {
			const delta = pageNum.pdf.size - pageNumRef.size;
			if (pageNum.identicalToRef === false && delta > 0 && pageNum.pdf.pages >= 2) {
				pageNumOk = true;
				pageNumNote = `page-number PDF (${pageNum.pdf.pages} pages, margins {top:0,left:0,bottom:${PAGE_NUMBER_BOTTOM_MARGIN_INCH},right:0}) differs from the same-margin no-footer reference (+${delta} bytes), `
					+ `so displayHeaderFooter + footerTemplate reached Electron. Check layout visually: ${pageNum.pdf.path}`;
			} else {
				pageNumNote = `page-number PDF is ${pageNum.identicalToRef === false ? 'different but not larger than' : 'byte-identical to'} the no-footer reference — `
					+ `displayHeaderFooter + footerTemplate had no effect (${pageNum.pdf.path})`;
			}
		}

		const status = outlineOk && pageNumOk ? 'SUCCESS' : outlineOk || pageNumOk ? 'PARTIAL' : 'FAILED';
		result.conclusion = `${status} on Electron ${result.electron} / Chrome ${result.chrome}. `
			+ `Outline ${outlineOk ? 'works' : 'FAILED'}: ${outlineNote}. `
			+ `Page numbers ${pageNumOk ? 'work' : 'FAILED'}: ${pageNumNote}.`;
	} catch (e) {
		result.conclusion = `ERROR: ${e?.message ?? e}`;
		console.error('[pdf-outline] self-test error', e);
	} finally {
		selfTestRunning = false;
		// 清理：关闭临时标签页、删除临时笔记
		try {
			leaf?.detach();
		} catch (e) {
			console.error('[pdf-outline] failed to detach temp leaf', e);
		}
		if (tempFile) {
			try {
				await app.vault.delete(tempFile, true);
			} catch (e) {
				console.error('[pdf-outline] failed to delete temp note', e);
			}
		}
		try {
			writeFileSync(SELF_TEST_RESULT_FILE, JSON.stringify(result, null, 2));
		} catch (e) {
			console.error('[pdf-outline] failed to write result file', e);
		}
		console.log('[pdf-outline] self-test result:', JSON.stringify(result, null, 2));
		new Notice(`PDF export self-test: ${result.conclusion.split(':')[0]}`);
	}
	return result;
}
