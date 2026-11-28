import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { createXlsxBlob } from '../src/xlsx.js';

test('生成包含完整 OOXML 结构的 XLSX，并安全转义单元格文本', async () => {
  const rows = [
    ['组号', '输入', '一致'],
    [1, '<script>alert("x")</script> & \u0001', '✔️'],
  ];
  const blob = await createXlsxBlob(rows);
  assert.equal(blob.type, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');

  const zip = await JSZip.loadAsync(await blob.arrayBuffer());
  assert.deepEqual(Object.keys(zip.files).filter(name => !zip.files[name].dir).sort(), [
    '[Content_Types].xml',
    '_rels/.rels',
    'xl/_rels/workbook.xml.rels',
    'xl/workbook.xml',
    'xl/worksheets/sheet1.xml',
  ]);

  const sheet = await zip.file('xl/worksheets/sheet1.xml').async('string');
  assert.match(sheet, /<c r="A2" t="n"><v>1<\/v><\/c>/);
  assert.match(sheet, /&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt; &amp;/);
  assert.equal(sheet.includes('\u0001'), false);
  assert.match(sheet, /✔️/);

  const workbook = await zip.file('xl/workbook.xml').async('string');
  assert.match(workbook, /name="对拍结果"/);
  assert.match(workbook, /r:id="rId1"/);
});

test('超长单元格按 Excel 的 32767 字符上限截断', async () => {
  const blob = await createXlsxBlob([['x'.repeat(40000)]]);
  const zip = await JSZip.loadAsync(await blob.arrayBuffer());
  const sheet = await zip.file('xl/worksheets/sheet1.xml').async('string');
  const value = sheet.match(/<t xml:space="preserve">(.*?)<\/t>/s)?.[1];
  assert.equal(value?.length, 32767);
  assert.ok(value?.endsWith('...'));
});
