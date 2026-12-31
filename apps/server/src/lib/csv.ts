/** 统一 CSV 单元格防公式注入：先归一前导空白/控制字符再检测 = + - @，保留正常内容。 */
export function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? '' : String(value);
  const normalized = text.replace(/^[\s\u0000-\u001f\u007f]+/, '');
  if (/^[=+\-@]/.test(normalized)) text = "'" + text;
  return /[",\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
}
