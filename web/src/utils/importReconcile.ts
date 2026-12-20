import type {
  ImportIssue,
  ImportMergeInfo,
  ImportMode,
  ImportParseResult,
  ImportPreviewRow,
  OrderItem,
  Orientation,
} from '../types';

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
