import * as XLSX from 'xlsx';
import { describe, expect, it } from 'vitest';
import type { OrderItem } from '../types';
import { parseImportBuffer, parseRfc4180Csv, reconcileImportWithExisting } from './importParser';

function toUtf8Buffer(text: string): ArrayBuffer {
  return new TextEncoder().encode(text).buffer as ArrayBuffer;
}

describe('RFC 4180 CSV & Excel Bulk Import Parser (§7.5 / §38)', () => {
  it('parses RFC 4180 CSV with BOM, quoted commas, escaped quotes, and embedded newlines while preserving 1-based line numbers', () => {
    const csv = [
      '\uFEFF货物编码,货物名称,长度(mm),宽度(mm),高度(mm),数量,单件重量(kg),最大承压(kg),单件价值(元),允许朝向,层级,优先级,分组编码,卸货顺序',
      'A01,"重型设备, ""含木托盘""",1200,1000,800,4,150.5,500,12000,xyz|yxz,BOTTOM,MUST,G01,2',
      'B02,"多行说明\n第二行备注",600,400,300,10,,0,500,xyz,TOP,NORMAL,G02,1',
      'C03,标准箱,800,600,500,5,20,100,300,xyz|yxz,ANY,NORMAL,,0',
    ].join('\r\n');

    const raw = parseRfc4180Csv(csv);
    expect(raw.unclosedQuoteLine).toBeNull();
    expect(raw.records.map((r) => r.rowNumber)).toEqual([1, 2, 3, 5]);

    const res = parseImportBuffer('cargo.csv', toUtf8Buffer(csv));
    expect(res.fatalError).toBeUndefined();
    expect(res.totalRows).toBe(3);
    expect(res.errorRows).toBe(0);
    expect(res.validRows).toBe(3);
    expect(res.warningRows).toBe(1); // B02 weightKg is empty -> UNKNOWN_WEIGHT warning

    expect(res.items[0].name).toBe('重型设备, "含木托盘"');
    expect(res.items[0].unloadSeq).toBe(2);
    expect(res.items[1].name).toBe('多行说明\n第二行备注');
    expect(res.items[1].weightKg).toBeNull();
    expect(res.rows[2].rowNumber).toBe(5); // C03 starts at physical line 5 because B02 spans lines 3-4
  });

  it('reports exact original row numbers & column letters for invalid cells without silently dropping rows', () => {
    const csv = [
      'code,name,lengthMm,widthMm,heightMm,quantity,weightKg,maxLoadKg,value,levelTag,orientations,priority,groupCode,unloadSeq',
      'OK1,正常箱,600,400,400,5,10,50,100,ANY,xyz|yxz,NORMAL,G1,1',
      'BAD1,负尺寸箱,-600,400,400,0,-5,50,100,INVALID,xyz|bad,SUPER,G1,-1',
    ].join('\n');

    const res = parseImportBuffer('bad.csv', toUtf8Buffer(csv));
    expect(res.totalRows).toBe(2);
    expect(res.validRows).toBe(1);
    expect(res.errorRows).toBe(1);

    const badRow = res.rows[1];
    expect(badRow.rowNumber).toBe(3);
    expect(badRow.status).toBe('ERROR');
    const codes = new Set(badRow.issues.map((i) => i.code));
    expect(codes.has('INVALID_DIMENSION')).toBe(true);
    expect(codes.has('INVALID_QUANTITY')).toBe(true);
    expect(codes.has('INVALID_WEIGHT')).toBe(true);
    expect(codes.has('INVALID_LEVEL_TAG')).toBe(true);
    expect(codes.has('INVALID_ORIENTATION')).toBe(true);
    expect(codes.has('INVALID_PRIORITY')).toBe(true);
    expect(codes.has('INVALID_UNLOAD_SEQUENCE')).toBe(true);

    const dimIssue = badRow.issues.find((i) => i.code === 'INVALID_DIMENSION');
    expect(dimIssue?.row).toBe(3);
    expect(dimIssue?.column).toBe('C');
  });

  it('merges same-code rows with identical specs (ignoring orientation order) and flags ITEM_CODE_CONFLICT on differing specs', () => {
    const csv = [
      'code,name,lengthMm,widthMm,heightMm,quantity,weightKg,maxLoadKg,value,levelTag,orientations,priority,groupCode,unloadSeq',
      'SKU-A,标准件,800,600,400,4,20,100,500,ANY,xyz|yxz,NORMAL,G1,1',
      'SKU-A,标准件,800,600,400,6,20,100,500,ANY,yxz|xyz,NORMAL,G1,1',
      'SKU-B,冲突件,800,600,400,2,20,100,500,BOTTOM,xyz,MUST,G1,1',
      'SKU-B,冲突件,800,600,400,3,25,100,500,BOTTOM,xyz,MUST,G1,1',
    ].join('\n');

    const res = parseImportBuffer('merge.csv', toUtf8Buffer(csv));
    expect(res.totalRows).toBe(4);
    expect(res.errorRows).toBe(1);
    expect(res.merges).toHaveLength(1);
    expect(res.merges[0]).toEqual({
      code: 'SKU-A',
      sourceRows: [2, 3],
      mergedQuantity: 10,
      includesExisting: false,
    });
    expect(res.rows[1].status).toBe('WARNING');
    expect(res.rows[1].mergedIntoRow).toBe(2);
    expect(res.rows[3].status).toBe('ERROR');
    expect(res.rows[3].issues.some((i) => i.code === 'ITEM_CODE_CONFLICT')).toBe(true);
  });

  it('reconciles APPEND vs REPLACE against existing order items', () => {
    const existing: OrderItem[] = [
      {
        code: 'EX-1',
        name: '已有同规格',
        lengthMm: 600,
        widthMm: 400,
        heightMm: 400,
        quantity: 5,
        weightKg: 10,
        maxLoadKg: 80,
        value: 200,
        levelTag: 'ANY',
        orientations: ['xyz', 'yxz'],
        priority: 'NORMAL',
        groupCode: 'G1',
        unloadSeq: 0,
      },
      {
        code: 'EX-2',
        name: '已有异规格',
        lengthMm: 1000,
        widthMm: 800,
        heightMm: 600,
        quantity: 2,
        weightKg: 50,
        maxLoadKg: 200,
        value: 1000,
        levelTag: 'BOTTOM',
        orientations: ['xyz'],
        priority: 'MUST',
        groupCode: 'G1',
        unloadSeq: 1,
      },
    ];

    const csv = [
      'code,name,lengthMm,widthMm,heightMm,quantity,weightKg,maxLoadKg,value,levelTag,orientations,priority,groupCode,unloadSeq',
      'EX-1,已有同规格,600,400,400,3,10,80,200,ANY,yxz|xyz,NORMAL,G1,0',
      'EX-2,已有异规格,1000,800,600,4,55,200,1000,BOTTOM,xyz,MUST,G1,1',
      'NEW-3,新增件,500,500,500,8,12,60,300,ANY,xyz,NORMAL,,0',
    ].join('\n');

    const base = parseImportBuffer('append.csv', toUtf8Buffer(csv));
    expect(base.errorRows).toBe(0);

    // APPEND mode: EX-1 merges (5+3=8), EX-2 conflicts (weight 50 vs 55)
    const app = reconcileImportWithExisting(base, existing, 'APPEND');
    expect(app.preview.errorRows).toBe(1);
    expect(app.preview.rows[0].mergedWithExisting).toBe(true);
    expect(app.preview.rows[1].status).toBe('ERROR');
    expect(app.preview.rows[1].issues.some((i) => i.code === 'ITEM_CODE_CONFLICT')).toBe(true);
    expect(app.preview.merges.find((m) => m.code === 'EX-1')?.mergedQuantity).toBe(8);

    // REPLACE mode: no conflict with existing items
    const rep = reconcileImportWithExisting(base, existing, 'REPLACE');
    expect(rep.preview.errorRows).toBe(0);
    expect(rep.finalItems.map((i) => `${i.code}:${i.quantity}`)).toEqual(['EX-1:3', 'EX-2:4', 'NEW-3:8']);
  });

  it('parses real Excel (.xlsx) workbook preserving exact Excel row numbers and column letters', () => {
    const ws = XLSX.utils.aoa_to_sheet([
      ['货物编码', '货物名称', '长度(mm)', '宽度(mm)', '高度(mm)', '数量', '单件重量(kg)', '允许朝向', '层级', '优先级'],
      ['XL-1', '托盘箱', 1200, 1000, 800, 6, 80, 'xyz|yxz', 'BOTTOM', 'MUST'],
      [], // Excel row 3 blank
      ['XL-2', '错误高度', 600, 400, 0, 2, 10, 'xyz', 'ANY', 'NORMAL'], // Excel row 4
    ]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, '货物清单');
    const out = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;

    const res = parseImportBuffer('order.xlsx', out);
    expect(res.sheetName).toBe('货物清单');
    expect(res.totalRows).toBe(2);
    expect(res.validRows).toBe(1);
    expect(res.errorRows).toBe(1);
    expect(res.rows[0].rowNumber).toBe(2);
    expect(res.rows[1].rowNumber).toBe(4);
    expect(res.rows[1].issues[0].column).toBe('E');
    expect(res.rows[1].issues[0].code).toBe('INVALID_DIMENSION');
  });

  it('rejects unsupported file extensions and missing required headers', () => {
    const badExt = parseImportBuffer('data.txt', toUtf8Buffer('hello'));
    expect(badExt.fatalError).toBeTruthy();
    expect(badExt.issues[0].code).toBe('UNSUPPORTED_FILE_FORMAT');

    const badHeader = parseImportBuffer('missing.csv', toUtf8Buffer('name,weightKg\nBoxA,10\n'));
    expect(badHeader.fatalError).toBeTruthy();
    expect(badHeader.issues[0].code).toBe('INVALID_HEADER');
  });
});
