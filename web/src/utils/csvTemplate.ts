/** 下载 v2.0 订单货物 CSV 导入模板（UTF-8 BOM） */
export function downloadCargoCsvTemplate(): void {
  const header = [
    'code',
    'name',
    'lengthMm',
    'widthMm',
    'heightMm',
    'quantity',
    'weightKg',
    'maxLoadKg',
    'value',
    'levelTag',
    'orientations',
    'priority',
    'groupCode',
    'unloadSeq',
  ].join(',');
  const rows = [
    'A,重型底箱,1000,800,600,20,65,350,1200,BOTTOM,xyz|yxz,MUST,G01,1',
    'B,标准中箱,600,400,400,60,15,100,450,ANY,xyz|xzy|yxz|yzx|zxy|zyx,NORMAL,G02,2',
    'C,易碎顶箱,500,400,300,25,8,0,1800,TOP,xyz|yxz,NORMAL,G03,3',
  ];
  const csv = '\uFEFF' + [header, ...rows].join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'cargo-import-template-v2.csv';
  a.click();
  URL.revokeObjectURL(url);
}
