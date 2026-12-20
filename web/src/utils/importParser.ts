import * as XLSX from 'xlsx';
import {
  ALL_ORIENTATIONS,
  type ImportIssue,
  type ImportMergeInfo,
  type ImportMode,
  type ImportParseResult,
  type ImportPreviewRow,
  type LevelTag,
  type OrderItem,
  type Orientation,
  type Priority,
} from '../types';

export const MAX_IMPORT_FILE_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_IMPORT_ROWS = 10_000;
export const MAX_IMPORT_COLS = 100;

type CanonicalField =
  | 'code'
  | 'name'
  | 'lengthMm'
  | 'widthMm'
  | 'heightMm'
  | 'quantity'
  | 'weightKg'
  | 'maxLoadKg'
  | 'value'
  | 'levelTag'
  | 'orientations'
  | 'priority'
  | 'groupCode'
  | 'unloadSeq';

const FIELD_LABELS: Record<CanonicalField, string> = {
  code: '货物编码',
  name: '货物名称',
  lengthMm: '长度(mm)',
  widthMm: '宽度(mm)',
  heightMm: '高度(mm)',
  quantity: '数量',
  weightKg: '单件重量(kg)',
  maxLoadKg: '最大承压(kg)',
  value: '单件价值(元)',
  levelTag: '层级',
  orientations: '允许朝向',
  priority: '优先级',
  groupCode: '分组编码',
  unloadSeq: '卸货顺序',
};

const HEADER_ALIASES: Record<CanonicalField, string[]> = {
  code: ['code', 'itemcode', 'item_code', 'sku', '编码', '货物编码', '物料编码', '货号'],
  name: ['name', 'itemname', 'item_name', '名称', '货物名称', '品名'],
  lengthMm: ['lengthmm', 'length_mm', 'length', 'l', '长', '长度', '长(mm)', '长度(mm)'],
  widthMm: ['widthmm', 'width_mm', 'width', 'w', '宽', '宽度', '宽(mm)', '宽度(mm)'],
  heightMm: ['heightmm', 'height_mm', 'height', 'h', '高', '高度', '高(mm)', '高度(mm)'],
  quantity: ['quantity', 'qty', 'count', '数量', '件数'],
  weightKg: ['weightkg', 'weight_kg', 'weight', '单重', '重量', '单重(kg)', '重量(kg)', '单件重量', '单件重量(kg)'],
  maxLoadKg: ['maxloadkg', 'max_load_kg', 'maxload', '承压', '承压(kg)', '最大承压', '最大承压(kg)', '承压上限', '承压上限(kg)'],
  value: ['value', 'unitvalue', 'price', '货值', '价值', '单件价值', '单件价值(元)', '金额'],
  levelTag: ['leveltag', 'level_tag', 'level', '层级', '堆叠标签', '层级标签'],
  orientations: ['orientations', 'allowedorientations', 'allowed_orientations', 'orient', '允许朝向', '允许姿态', '朝向'],
  priority: ['priority', '优先级', '必装'],
  groupCode: ['groupcode', 'group_code', 'group', '分组', '分组编码', '组号'],
  unloadSeq: ['unloadseq', 'unload_seq', '卸货序', '卸货顺序'],
};

const REQUIRED_HEADERS: CanonicalField[] = ['code', 'lengthMm', 'widthMm', 'heightMm', 'quantity'];

const VALID_ORIENT_SET = new Set<string>(ALL_ORIENTATIONS);

export function colIndexToLetter(index: number): string {
  let n = index + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out || 'A';
}

function normalizeHeader(raw: string): string {
  return raw
    .replace(/^\uFEFF/, '')
    .trim()
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .replace(/\s+/g, '')
    .toLowerCase();
}

export interface CsvRecord {
  rowNumber: number;
  cells: string[];
}

export interface CsvParseOutput {
  records: CsvRecord[];
  unclosedQuoteLine: number | null;
}

/**
 * 完整 RFC 4180 CSV 解析器：
 * - 去除 UTF-8 BOM
 * - 支持双引号包裹字段、字段内逗号、转义双引号 ("") 及引号内换行符
 * - 精确记录每条记录在原始文件中的 1-based 起始行号
 */
export function parseRfc4180Csv(text: string): CsvParseOutput {
  const clean = text.replace(/^\uFEFF/, '');
  const records: CsvRecord[] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let lineNo = 1;
  let recordStartLine = 1;
  let quoteStartLine = 1;
  let hasContent = false;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];

    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < clean.length && clean[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
        if (ch === '\r') {
          if (i + 1 < clean.length && clean[i + 1] === '\n') {
            field += '\n';
            i++;
          }
          lineNo++;
        } else if (ch === '\n') {
          lineNo++;
        }
      }
      continue;
    }

    if (ch === '"' && field.length === 0) {
      if (!hasContent) {
        recordStartLine = lineNo;
        hasContent = true;
      }
      inQuotes = true;
      quoteStartLine = lineNo;
    } else if (ch === ',') {
      if (!hasContent) {
        recordStartLine = lineNo;
        hasContent = true;
      }
      row.push(field);
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && i + 1 < clean.length && clean[i + 1] === '\n') {
        i++;
      }
      if (hasContent || row.length > 0 || field.length > 0) {
        row.push(field);
        records.push({ rowNumber: recordStartLine, cells: row });
      }
      row = [];
      field = '';
      hasContent = false;
      lineNo++;
      recordStartLine = lineNo;
    } else {
      if (!hasContent) {
        recordStartLine = lineNo;
        hasContent = true;
      }
      field += ch;
    }
  }

  if (inQuotes) {
    return { records, unclosedQuoteLine: quoteStartLine };
  }

  if (hasContent || row.length > 0 || field.length > 0) {
    row.push(field);
    records.push({ rowNumber: recordStartLine, cells: row });
  }

  return { records, unclosedQuoteLine: null };
}

function makeFatalResult(fileName: string, code: string, message: string, row = 1, sheetName?: string): ImportParseResult {
  const issue: ImportIssue = {
    sheet: sheetName,
    row,
    column: '-',
    field: 'file',
    rawValue: fileName,
    severity: 'ERROR',
    code,
    message,
  };
  return {
    fileName,
    sheetName,
    totalRows: 0,
    validRows: 0,
    warningRows: 0,
    errorRows: 1,
    rows: [],
    items: [],
    issues: [issue],
    merges: [],
    fatalError: message,
  };
}

function parseStrictInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^[+-]?\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) ? n : null;
}

function parseStrictNumber(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : null;
}

function equalNullableNum(a: number | null, b: number | null): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return Math.abs(a - b) <= 1e-6;
}

function equalOrientationSets(a: Orientation[], b: Orientation[]): boolean {
  const sa = Array.from(new Set(a)).sort();
  const sb = Array.from(new Set(b)).sort();
  if (sa.length !== sb.length) return false;
  return sa.every((v, idx) => v === sb[idx]);
}

/**
 * 对照 docs/02-数据契约与测试规范_v2.2.md §8.5：
 * 比较两件同编码货物的全部 12 项业务规格字段（朝向忽略顺序）。
 * 返回存在差异的字段中文名列表；为空数组表示允许合并数量。
 */
export function diffItemSpecFields(a: OrderItem, b: OrderItem): string[] {
  const diffs: string[] = [];
  if (a.name.trim() !== b.name.trim()) diffs.push('货物名称');
  if (a.lengthMm !== b.lengthMm) diffs.push('长度(mm)');
  if (a.widthMm !== b.widthMm) diffs.push('宽度(mm)');
  if (a.heightMm !== b.heightMm) diffs.push('高度(mm)');
  if (!equalNullableNum(a.weightKg, b.weightKg)) diffs.push('单件重量(kg)');
  if (!equalNullableNum(a.maxLoadKg, b.maxLoadKg)) diffs.push('最大承压(kg)');
  if (!equalNullableNum(a.value, b.value)) diffs.push('单件价值');
  if (!equalOrientationSets(a.orientations, b.orientations)) diffs.push('允许朝向');
  if (a.levelTag !== b.levelTag) diffs.push('层级');
  if (a.priority !== b.priority) diffs.push('优先级');
  if ((a.groupCode || '').trim() !== (b.groupCode || '').trim()) diffs.push('分组编码');
  if ((a.unloadSeq || 0) !== (b.unloadSeq || 0)) diffs.push('卸货顺序');
  return diffs;
}

interface RawSheetRow {
  rowNumber: number;
  cells: string[];
}

function parseRowsFromTable(
  fileName: string,
  sheetName: string | undefined,
  headerRow: RawSheetRow,
  dataRows: RawSheetRow[],
  startColOffset: number,
): ImportParseResult {
  if (headerRow.cells.length > MAX_IMPORT_COLS) {
    return makeFatalResult(
      fileName,
      'IMPORT_LIMIT_EXCEEDED',
      `列数 (${headerRow.cells.length}) 超过上限 (${MAX_IMPORT_COLS})`,
      headerRow.rowNumber,
      sheetName,
    );
  }
  if (dataRows.length > MAX_IMPORT_ROWS) {
    return makeFatalResult(
      fileName,
      'IMPORT_LIMIT_EXCEEDED',
      `数据行数 (${dataRows.length}) 超过上限 (${MAX_IMPORT_ROWS})`,
      headerRow.rowNumber,
      sheetName,
    );
  }

  // 构建规范字段 -> 列索引映射
  const colIndex = new Map<CanonicalField, number>();
  const colLetter = new Map<CanonicalField, string>();
  const aliasLookup = new Map<string, CanonicalField>();
  for (const [field, aliases] of Object.entries(HEADER_ALIASES) as [CanonicalField, string[]][]) {
    for (const alias of aliases) {
      aliasLookup.set(normalizeHeader(alias), field);
    }
  }

  headerRow.cells.forEach((rawHeader, idx) => {
    const matched = aliasLookup.get(normalizeHeader(rawHeader));
    if (matched && !colIndex.has(matched)) {
      colIndex.set(matched, idx);
      colLetter.set(matched, colIndexToLetter(startColOffset + idx));
    }
  });

  const missingHeaders = REQUIRED_HEADERS.filter((f) => !colIndex.has(f));
  if (missingHeaders.length > 0) {
    const missingNames = missingHeaders.map((f) => `${FIELD_LABELS[f]}(${f})`).join('、');
    return makeFatalResult(
      fileName,
      'INVALID_HEADER',
      `表头缺少必填列：${missingNames}。请下载标准模板对照列名。`,
      headerRow.rowNumber,
      sheetName,
    );
  }

  const getCell = (cells: string[], field: CanonicalField): string => {
    const idx = colIndex.get(field);
    if (idx === undefined) return '';
    return (cells[idx] ?? '').trim();
  };
  const getCol = (field: CanonicalField): string => colLetter.get(field) ?? '-';

  const previewRows: ImportPreviewRow[] = [];
  const allIssues: ImportIssue[] = [];
  const mergedItems: OrderItem[] = [];
  const firstByCode = new Map<string, { itemIndex: number; rowNumber: number; sourceRows: number[] }>();

  for (const rawRow of dataRows) {
    // 跳过完全空白行，保留后续真实行号
    if (rawRow.cells.every((c) => c.trim() === '')) {
      continue;
    }

    const rowNo = rawRow.rowNumber;
    const rowIssues: ImportIssue[] = [];
    const addIssue = (
      field: CanonicalField,
      severity: 'ERROR' | 'WARNING',
      code: string,
      rawValue: string | null,
      message: string,
    ) => {
      const iss: ImportIssue = {
        sheet: sheetName,
        row: rowNo,
        column: getCol(field),
        field,
        rawValue,
        severity,
        code,
        message,
      };
      rowIssues.push(iss);
      allIssues.push(iss);
    };

    const rawRecord: Record<string, string> = {};
    for (const field of Object.keys(FIELD_LABELS) as CanonicalField[]) {
      rawRecord[field] = getCell(rawRow.cells, field);
    }

    // 1. 编码校验（§8.4：1~64字符，禁止控制字符，区分大小写）
    const code = rawRecord.code;
    if (!code) {
      addIssue('code', 'ERROR', 'REQUIRED_FIELD_MISSING', '', '货物编码不能为空');
    } else if (code.length > 64) {
      addIssue('code', 'ERROR', 'INVALID_ARGUMENT', code, '货物编码长度不能超过 64 个字符');
    } else if (/[\x00-\x1f\x7f]/.test(code)) {
      addIssue('code', 'ERROR', 'INVALID_ARGUMENT', code, '货物编码不能包含控制字符');
    }

    // 2. 名称
    let name = rawRecord.name;
    if (!name) {
      if (code) {
        name = code;
        addIssue('name', 'WARNING', 'DEFAULT_NAME_USED', '', '未填写货物名称，默认沿用货物编码');
      } else {
        addIssue('name', 'ERROR', 'REQUIRED_FIELD_MISSING', '', '货物名称不能为空');
      }
    }

    // 3. 长宽高（正整数 mm）
    const lengthMm = parseStrictInt(rawRecord.lengthMm);
    if (lengthMm === null || lengthMm <= 0 || lengthMm > 100_000) {
      addIssue('lengthMm', 'ERROR', 'INVALID_DIMENSION', rawRecord.lengthMm || null, '长度必须为正整数毫米 (1~100000)');
    }
    const widthMm = parseStrictInt(rawRecord.widthMm);
    if (widthMm === null || widthMm <= 0 || widthMm > 100_000) {
      addIssue('widthMm', 'ERROR', 'INVALID_DIMENSION', rawRecord.widthMm || null, '宽度必须为正整数毫米 (1~100000)');
    }
    const heightMm = parseStrictInt(rawRecord.heightMm);
    if (heightMm === null || heightMm <= 0 || heightMm > 100_000) {
      addIssue('heightMm', 'ERROR', 'INVALID_DIMENSION', rawRecord.heightMm || null, '高度必须为正整数毫米 (1~100000)');
    }

    // 4. 数量（正整数）
    const quantity = parseStrictInt(rawRecord.quantity);
    if (quantity === null || quantity <= 0 || quantity > 100_000) {
      addIssue('quantity', 'ERROR', 'INVALID_QUANTITY', rawRecord.quantity || null, '数量必须为正整数');
    }

    // 5. 重量（允许空=未知重量，非空须 >= 0）
    let weightKg: number | null = null;
    if (rawRecord.weightKg === '') {
      addIssue('weightKg', 'WARNING', 'UNKNOWN_WEIGHT', null, '未提供单件重量，求解后将标记为未完整验证');
    } else {
      const parsedW = parseStrictNumber(rawRecord.weightKg);
      if (parsedW === null || parsedW < 0) {
        addIssue('weightKg', 'ERROR', 'INVALID_WEIGHT', rawRecord.weightKg, '单件重量必须为非负数字 (kg)');
      } else {
        weightKg = parsedW;
      }
    }

    // 6. 最大承压（允许空，非空须 >= 0）
    let maxLoadKg: number | null = null;
    if (rawRecord.maxLoadKg !== '') {
      const parsedML = parseStrictNumber(rawRecord.maxLoadKg);
      if (parsedML === null || parsedML < 0) {
        addIssue('maxLoadKg', 'ERROR', 'INVALID_MAX_LOAD', rawRecord.maxLoadKg, '最大承压必须为非负数字 (kg)');
      } else {
        maxLoadKg = parsedML;
      }
    }

    // 7. 单件价值（允许空，非空须 >= 0）
    let value: number | null = null;
    if (rawRecord.value !== '') {
      const parsedVal = parseStrictNumber(rawRecord.value);
      if (parsedVal === null || parsedVal < 0) {
        addIssue('value', 'ERROR', 'INVALID_VALUE', rawRecord.value, '单件价值必须为非负数字');
      } else {
        value = parsedVal;
      }
    }

    // 8. 层级（ANY / TOP / BOTTOM）
    let levelTag: LevelTag = 'ANY';
    if (rawRecord.levelTag !== '') {
      const upper = rawRecord.levelTag.toUpperCase();
      if (upper === 'ANY' || upper === 'TOP' || upper === 'BOTTOM') {
        levelTag = upper;
      } else {
        addIssue('levelTag', 'ERROR', 'INVALID_LEVEL_TAG', rawRecord.levelTag, '层级必须为 ANY、TOP 或 BOTTOM');
      }
    }
    if (levelTag === 'TOP' && maxLoadKg !== null && maxLoadKg > 0) {
      addIssue('maxLoadKg', 'WARNING', 'TOP_WITH_MAX_LOAD', rawRecord.maxLoadKg, 'TOP 货物顶面禁压，已填写的承压上限不会生效');
    }

    // 9. 优先级（MUST / NORMAL）
    let priority: Priority = 'NORMAL';
    if (rawRecord.priority !== '') {
      const upper = rawRecord.priority.toUpperCase();
      if (upper === 'MUST' || rawRecord.priority === '必装') {
        priority = 'MUST';
      } else if (upper === 'NORMAL' || rawRecord.priority === '普通') {
        priority = 'NORMAL';
      } else {
        addIssue('priority', 'ERROR', 'INVALID_PRIORITY', rawRecord.priority, '优先级必须为 MUST 或 NORMAL');
      }
    }

    // 10. 允许朝向（默认 | 分隔）
    let orientations: Orientation[] = ['xyz', 'yxz'];
    if (rawRecord.orientations === '') {
      addIssue('orientations', 'WARNING', 'DEFAULT_ORIENTATION_USED', null, '未填写允许朝向，默认采用 xyz|yxz');
    } else {
      const tokens = rawRecord.orientations
        .split(/[|,;\s]+/)
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      const invalidTokens = tokens.filter((t) => !VALID_ORIENT_SET.has(t));
      if (tokens.length === 0 || invalidTokens.length > 0) {
        addIssue(
          'orientations',
          'ERROR',
          'INVALID_ORIENTATION',
          rawRecord.orientations,
          `存在非法朝向编码（${invalidTokens.join(', ') || '空'}），仅允许 xyz/xzy/yxz/yzx/zxy/zyx`,
        );
      } else {
        orientations = Array.from(new Set(tokens)) as Orientation[];
      }
    }

    // 11. 卸货顺序（非负整数，可空）
    let unloadSeq = 0;
    if (rawRecord.unloadSeq !== '') {
      const parsedSeq = parseStrictInt(rawRecord.unloadSeq);
      if (parsedSeq === null || parsedSeq < 0) {
        addIssue('unloadSeq', 'ERROR', 'INVALID_UNLOAD_SEQUENCE', rawRecord.unloadSeq, '卸货顺序必须为非负整数');
      } else {
        unloadSeq = parsedSeq;
      }
    }

    const hasRowError = rowIssues.some((i) => i.severity === 'ERROR');
    let parsedItem: OrderItem | null = null;
    let mergedIntoRow: number | undefined;

    if (!hasRowError && lengthMm !== null && widthMm !== null && heightMm !== null && quantity !== null) {
      parsedItem = {
        code,
        name,
        lengthMm,
        widthMm,
        heightMm,
        quantity,
        weightKg,
        maxLoadKg,
        value,
        levelTag,
        orientations,
        priority,
        groupCode: rawRecord.groupCode,
        unloadSeq,
      };

      const existingEntry = firstByCode.get(code);
      if (!existingEntry) {
        const idx = mergedItems.length;
        mergedItems.push({ ...parsedItem });
        firstByCode.set(code, { itemIndex: idx, rowNumber: rowNo, sourceRows: [rowNo] });
      } else {
        const target = mergedItems[existingEntry.itemIndex];
        const diffs = diffItemSpecFields(target, parsedItem);
        if (diffs.length > 0) {
          addIssue(
            'code',
            'ERROR',
            'ITEM_CODE_CONFLICT',
            code,
            `与第 ${existingEntry.rowNumber} 行编码 "${code}" 重复但规格不一致（差异字段：${diffs.join('、')}）`,
          );
        } else {
          target.quantity += parsedItem.quantity;
          existingEntry.sourceRows.push(rowNo);
          mergedIntoRow = existingEntry.rowNumber;
          addIssue(
            'code',
            'WARNING',
            'ITEM_CODE_MERGED',
            code,
            `与第 ${existingEntry.rowNumber} 行编码 "${code}" 规格完全一致，将自动合并数量（合并后共 ${target.quantity} 件）`,
          );
        }
      }
    }

    const finalError = rowIssues.some((i) => i.severity === 'ERROR');
    const finalWarn = !finalError && rowIssues.some((i) => i.severity === 'WARNING');
    previewRows.push({
      rowNumber: rowNo,
      sheet: sheetName,
      raw: rawRecord,
      item: parsedItem,
      status: finalError ? 'ERROR' : finalWarn ? 'WARNING' : 'VALID',
      issues: rowIssues,
      mergedIntoRow,
    });
  }

  const merges: ImportMergeInfo[] = [];
  for (const [code, info] of firstByCode.entries()) {
    if (info.sourceRows.length > 1) {
      merges.push({
        code,
        sourceRows: [...info.sourceRows],
        mergedQuantity: mergedItems[info.itemIndex].quantity,
        includesExisting: false,
      });
    }
  }

  const errorRows = previewRows.filter((r) => r.status === 'ERROR').length;
  const warningRows = previewRows.filter((r) => r.status === 'WARNING').length;
  const totalRows = previewRows.length;

  return {
    fileName,
    sheetName,
    totalRows,
    validRows: totalRows - errorRows,
    warningRows,
    errorRows,
    rows: previewRows,
    items: mergedItems,
    issues: allIssues,
    merges,
  };
}

/**
 * 解析 CSV 或 Excel 文件二进制内容（在 Web Worker 中调用，也可在单元测试直接调用）。
 */
export function parseImportBuffer(fileName: string, buffer: ArrayBuffer): ImportParseResult {
  if (buffer.byteLength === 0) {
    return makeFatalResult(fileName, 'FILE_PARSE_FAILED', '上传的文件为空');
  }
  if (buffer.byteLength > MAX_IMPORT_FILE_BYTES) {
    return makeFatalResult(
      fileName,
      'IMPORT_LIMIT_EXCEEDED',
      `文件大小 (${(buffer.byteLength / (1024 * 1024)).toFixed(2)} MB) 超过 10 MB 限制`,
    );
  }

  const lower = fileName.toLowerCase();
  const isCsv = lower.endsWith('.csv');
  const isExcel = lower.endsWith('.xlsx') || lower.endsWith('.xls');
  if (!isCsv && !isExcel) {
    return makeFatalResult(fileName, 'UNSUPPORTED_FILE_FORMAT', '仅支持 .xlsx、.xls 或 .csv 文件格式');
  }

  if (isCsv) {
    try {
      const text = new TextDecoder('utf-8').decode(buffer);
      const parsed = parseRfc4180Csv(text);
      if (parsed.unclosedQuoteLine !== null) {
        return makeFatalResult(
          fileName,
          'FILE_PARSE_FAILED',
          `CSV 第 ${parsed.unclosedQuoteLine} 行存在未闭合的双引号`,
          parsed.unclosedQuoteLine,
        );
      }
      const nonEmptyHeaderIdx = parsed.records.findIndex((r) => r.cells.some((c) => c.trim() !== ''));
      if (nonEmptyHeaderIdx < 0) {
        return makeFatalResult(fileName, 'FILE_PARSE_FAILED', 'CSV 文件中未找到表头行');
      }
      const headerRow = parsed.records[nonEmptyHeaderIdx];
      const dataRows = parsed.records.slice(nonEmptyHeaderIdx + 1);
      return parseRowsFromTable(fileName, undefined, headerRow, dataRows, 0);
    } catch (e) {
      return makeFatalResult(fileName, 'FILE_PARSE_FAILED', e instanceof Error ? `CSV 解析失败：${e.message}` : 'CSV 解析失败');
    }
  }

  // Excel (.xlsx / .xls)：禁用公式与宏执行（§38.7）
  try {
    const wb = XLSX.read(buffer, {
      type: 'array',
      cellFormula: false,
      cellHTML: false,
      cellNF: false,
    });
    const sheetName = wb.SheetNames[0];
    if (!sheetName) {
      return makeFatalResult(fileName, 'FILE_PARSE_FAILED', 'Excel 文件中没有工作表');
    }
    const ws = wb.Sheets[sheetName];
    const ref = ws['!ref'];
    if (!ref) {
      return makeFatalResult(fileName, 'FILE_PARSE_FAILED', `工作表「${sheetName}」为空`, 1, sheetName);
    }
    const range = XLSX.utils.decode_range(ref);
    const totalRangeRows = range.e.r - range.s.r + 1;
    const totalRangeCols = range.e.c - range.s.c + 1;
    if (totalRangeCols > MAX_IMPORT_COLS) {
      return makeFatalResult(
        fileName,
        'IMPORT_LIMIT_EXCEEDED',
        `工作表列数 (${totalRangeCols}) 超过上限 (${MAX_IMPORT_COLS})`,
        range.s.r + 1,
        sheetName,
      );
    }
    if (totalRangeRows > MAX_IMPORT_ROWS + 1) {
      return makeFatalResult(
        fileName,
        'IMPORT_LIMIT_EXCEEDED',
        `工作表行数 (${totalRangeRows}) 超过上限 (${MAX_IMPORT_ROWS})`,
        range.s.r + 1,
        sheetName,
      );
    }

    const matrix = XLSX.utils.sheet_to_json<unknown[]>(ws, {
      header: 1,
      raw: false,
      defval: '',
      blankrows: true,
    });

    const tableRows: RawSheetRow[] = matrix.map((arr, idx) => ({
      rowNumber: range.s.r + idx + 1,
      cells: Array.isArray(arr) ? arr.map((v) => String(v ?? '')) : [],
    }));
    const headerIdx = tableRows.findIndex((r) => r.cells.some((c) => c.trim() !== ''));
    if (headerIdx < 0) {
      return makeFatalResult(fileName, 'FILE_PARSE_FAILED', `工作表「${sheetName}」中未找到表头行`, 1, sheetName);
    }
    return parseRowsFromTable(fileName, sheetName, tableRows[headerIdx], tableRows.slice(headerIdx + 1), range.s.c);
  } catch (e) {
    return makeFatalResult(fileName, 'FILE_PARSE_FAILED', e instanceof Error ? `Excel 解析失败：${e.message}` : 'Excel 解析失败');
  }
}

/**
 * 结合当前订单已有货物与导入方式（APPEND / REPLACE），实时执行跨订单同码合并/冲突检查，
 * 返回更新后的预览结果及确认导入后应写入订单的最终货物列表。
 */
export function reconcileImportWithExisting(
  base: ImportParseResult,
  existingItems: OrderItem[],
  mode: ImportMode,
): { preview: ImportParseResult; finalItems: OrderItem[] } {
  if (mode === 'REPLACE' || existingItems.length === 0 || base.fatalError) {
    return {
      preview: base,
      finalItems: base.items.map((it) => ({ ...it, orientations: [...it.orientations] })),
    };
  }

  const existingByCode = new Map<string, OrderItem>();
  for (const ex of existingItems) {
    existingByCode.set(ex.code, ex);
  }

  const extraIssues: ImportIssue[] = [];
  const mergeMap = new Map<string, ImportMergeInfo>();
  for (const m of base.merges) {
    mergeMap.set(m.code, { ...m, sourceRows: [...m.sourceRows] });
  }

  const importedQtyByCode = new Map<string, number>();
  for (const it of base.items) {
    importedQtyByCode.set(it.code, it.quantity);
  }

  const nextRows: ImportPreviewRow[] = base.rows.map((row) => {
    if (!row.item) return row;
    const ex = existingByCode.get(row.item.code);
    if (!ex) return row;

    const alreadyConflict = row.issues.some((i) => i.code === 'ITEM_CODE_CONFLICT');
    if (alreadyConflict) return row;

    const diffs = diffItemSpecFields(ex, row.item);
    const nextRowIssues = [...row.issues];
    if (diffs.length > 0) {
      const iss: ImportIssue = {
        sheet: row.sheet,
        row: row.rowNumber,
        column: 'A',
        field: 'code',
        rawValue: row.item.code,
        severity: 'ERROR',
        code: 'ITEM_CODE_CONFLICT',
        message: `与当前订单已有货物 "${row.item.code}" 规格不一致（差异字段：${diffs.join('、')}），追加模式禁止合并，请修正文件或切换为「替换现有货物」`,
      };
      nextRowIssues.push(iss);
      extraIssues.push(iss);
      return {
        ...row,
        status: 'ERROR',
        issues: nextRowIssues,
      };
    }

    const totalQty = ex.quantity + (importedQtyByCode.get(row.item.code) ?? row.item.quantity);
    const iss: ImportIssue = {
      sheet: row.sheet,
      row: row.rowNumber,
      column: 'A',
      field: 'code',
      rawValue: row.item.code,
      severity: 'WARNING',
      code: 'ITEM_CODE_MERGED_EXISTING',
      message: `与当前订单已有货物 "${row.item.code}"（原有 ${ex.quantity} 件）规格一致，追加后将合并为 ${totalQty} 件`,
    };
    nextRowIssues.push(iss);
    extraIssues.push(iss);

    const existingMerge = mergeMap.get(row.item.code);
    if (existingMerge) {
      existingMerge.includesExisting = true;
      existingMerge.mergedQuantity = totalQty;
      if (!existingMerge.sourceRows.includes(row.rowNumber)) {
        existingMerge.sourceRows.push(row.rowNumber);
      }
    } else {
      mergeMap.set(row.item.code, {
        code: row.item.code,
        sourceRows: [row.rowNumber],
        mergedQuantity: totalQty,
        includesExisting: true,
      });
    }

    return {
      ...row,
      status: row.status === 'ERROR' ? 'ERROR' : 'WARNING',
      issues: nextRowIssues,
      mergedWithExisting: true,
    };
  });

  const errorRows = nextRows.filter((r) => r.status === 'ERROR').length;
  const warningRows = nextRows.filter((r) => r.status === 'WARNING').length;
  const totalRows = nextRows.length;

  // 构建 APPEND 最终货物列表
  const finalItems: OrderItem[] = existingItems.map((it) => ({ ...it, orientations: [...it.orientations] }));
  const finalIdxByCode = new Map<string, number>();
  finalItems.forEach((it, idx) => finalIdxByCode.set(it.code, idx));

  for (const imp of base.items) {
    const idx = finalIdxByCode.get(imp.code);
    if (idx !== undefined) {
      if (diffItemSpecFields(finalItems[idx], imp).length === 0) {
        finalItems[idx] = { ...finalItems[idx], quantity: finalItems[idx].quantity + imp.quantity };
      }
    } else {
      finalIdxByCode.set(imp.code, finalItems.length);
      finalItems.push({ ...imp, orientations: [...imp.orientations] });
    }
  }

  return {
    preview: {
      ...base,
      totalRows,
      validRows: totalRows - errorRows,
      warningRows,
      errorRows,
      rows: nextRows,
      issues: [...base.issues, ...extraIssues],
      merges: Array.from(mergeMap.values()),
    },
    finalItems,
  };
}
