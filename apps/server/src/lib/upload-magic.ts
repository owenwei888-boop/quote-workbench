import path from 'node:path';
import { sniffUploadMime } from '../routes/drive.js';

export const INBOX_ATTACHMENT_MAX_BYTES = 12 * 1024 * 1024;
export const CUSTOMER_DOC_MAX_BYTES = 50 * 1024 * 1024;

const OFFICE_MIMES: Record<string, string> = {
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
const LEGACY_OFFICE_MIMES: Record<string, string> = {
  '.doc': 'application/msword',
  '.xls': 'application/vnd.ms-excel',
  '.ppt': 'application/vnd.ms-powerpoint',
};

/**
 * 严格魔数白名单：在既有 sniffUploadMime 基础上，拒绝“声明为图片/PDF 但魔数不匹配”的伪造文件。
 * 允许：PDF、PNG/JPEG/GIF/WebP、ZIP 及 OOXML Office（docx/xlsx/pptx）。
 */
export function strictUploadMime(bytes: Buffer, declaredRaw: string, filename: string): { mime: string } | { error: string; message: string } {
  const sniffed = sniffUploadMime(bytes, declaredRaw, filename);
  if ('error' in sniffed) return sniffed;
  const declared = (declaredRaw || '').split(';')[0]?.trim().toLowerCase() ?? '';
  const at = (offset: number, text: string) => bytes.length >= offset + text.length && bytes.subarray(offset, offset + text.length).toString('latin1') === text;
  let detected = '';
  if (bytes.length >= 8 && bytes[0] === 0x89 && at(1, 'PNG\r\n\x1a\n')) detected = 'image/png';
  else if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) detected = 'image/jpeg';
  else if (at(0, 'GIF87a') || at(0, 'GIF89a')) detected = 'image/gif';
  else if (at(0, 'RIFF') && at(8, 'WEBP')) detected = 'image/webp';
  else if (at(0, '%PDF-')) detected = 'application/pdf';
  else if (at(0, 'PK\x03\x04') || at(0, 'PK\x05\x06')) detected = 'application/zip';
  else if (bytes.length >= 8 && at(0, '\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1')) detected = 'application/ole';
  const ext = path.extname(filename).toLowerCase();
  if (detected === 'image/png' || detected === 'image/jpeg' || detected === 'image/gif' || detected === 'image/webp') {
    if (declared.startsWith('image/') && declared !== detected) return { error: 'FILE_TYPE_MISMATCH', message: '文件内容与声明的图片类型不一致' };
    return { mime: detected };
  }
  if (detected === 'application/pdf') {
    if (declared && declared !== 'application/pdf' && declared !== 'application/octet-stream') return { error: 'FILE_TYPE_MISMATCH', message: '文件内容与声明的类型不一致' };
    return { mime: detected };
  }
  if (detected === 'application/zip') {
    if (declared.startsWith('image/') || declared === 'application/pdf') return { error: 'FILE_TYPE_MISMATCH', message: '文件内容与声明的类型不一致' };
    return { mime: OFFICE_MIMES[ext] ?? 'application/zip' };
  }
  if (detected === 'application/ole') {
    const officeMime = LEGACY_OFFICE_MIMES[ext];
    if (!officeMime) return { error: 'UNSUPPORTED_FILE', message: '仅支持 PDF、图片、Office/ZIP 或文本文件' };
    if (declared && declared !== officeMime && declared !== 'application/octet-stream') return { error: 'FILE_TYPE_MISMATCH', message: '文件内容与声明的类型不一致' };
    return { mime: officeMime };
  }
  if (!bytes.includes(0) && (declared === '' || declared === 'text/plain' || declared === 'text/csv')) {
    return { mime: declared === 'text/csv' ? 'text/csv' : 'text/plain' };
  }
  return { error: 'UNSUPPORTED_FILE', message: '仅支持 PDF、图片、Office/ZIP 或文本文件' };
}
