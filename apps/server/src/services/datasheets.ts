import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { asc, eq, inArray } from 'drizzle-orm';
import type { AppDb } from '../db/index.js';
import { companyProfiles, driveFiles, productCategories, productImages, products } from '../db/schema.js';
import { renderDatasheetHtml, type DatasheetProduct, type DatasheetSpecField } from '../documents/datasheet.js';
import { parseJsonArray, parseJsonObject } from '../lib/http.js';

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const ALLOWED_DB_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);

function baseUploadDir(): string {
  return process.env.QW_UPLOAD_DIR?.trim()
    ? path.resolve(process.env.QW_UPLOAD_DIR.trim())
    : fileURLToPath(new URL('../../../../data/uploads', import.meta.url));
}

function detectImageMime(buffer: Buffer): 'image/png' | 'image/jpeg' | 'image/webp' | null {
  if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'image/png';
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return null;
}

function readImageAsDataUrl(storedName: string | null, filePath: string, label: string, declaredMime?: string): string | null {
  if (!storedName) return null;
  if (declaredMime && !ALLOWED_DB_MIMES.has(declaredMime.toLowerCase())) {
    console.warn('[datasheet] skip image (unsupported mime): ' + label + ' · ' + declaredMime);
    return null;
  }
  if (path.basename(storedName) !== storedName) {
    console.warn('[datasheet] skip image (invalid stored name): ' + label);
    return null;
  }
  try {
    if (!fs.existsSync(filePath)) {
      console.warn('[datasheet] skip image (missing file): ' + label);
      return null;
    }
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size <= 0) {
      console.warn('[datasheet] skip image (empty or not file): ' + label);
      return null;
    }
    if (stat.size > MAX_IMAGE_BYTES) {
      console.warn('[datasheet] skip image (>5MB): ' + label);
      return null;
    }
    const buffer = fs.readFileSync(filePath);
    if (buffer.length > MAX_IMAGE_BYTES) {
      console.warn('[datasheet] skip image (>5MB): ' + label);
      return null;
    }
    const mime = detectImageMime(buffer);
    if (!mime) {
      console.warn('[datasheet] skip image (invalid image content): ' + label);
      return null;
    }
    return 'data:' + mime + ';base64,' + buffer.toString('base64');
  } catch (error) {
    console.warn('[datasheet] skip image (read failed): ' + label + ' · ' + (error instanceof Error ? error.message : String(error)));
    return null;
  }
}

function productMainImage(storedName: string | null, productLabel: string): string | null {
  if (!storedName) return null;
  if (!/^[a-f0-9-]+\.(png|jpg|jpeg|webp)$/i.test(storedName)) {
    console.warn('[datasheet] skip image (invalid main image name): ' + productLabel);
    return null;
  }
  return readImageAsDataUrl(storedName, path.join(baseUploadDir(), 'products', storedName), productLabel + ' · 主图');
}

export interface DatasheetOptions {
  ids: number[];
  lang?: string;
  brand?: string;
  paper?: string;
  title?: string;
  gallery?: boolean;
}

/** 唯一规格书构建入口：预览、PDF、分享短链均由这里生成，图片全部内联为 data URI。 */
export function buildDatasheetHtml(db: AppDb, opts: DatasheetOptions): string {
  const ids = opts.ids.slice(0, 60);
  const language = opts.lang === 'zh' ? 'zh' : 'en';
  const brand = opts.brand === 'neutral' ? 'neutral' : 'official';
  const paper = opts.paper === 'Letter' ? 'Letter' : 'A4';
  const gallery = opts.gallery !== false;
  const company = db.select().from(companyProfiles).where(eq(companyProfiles.isDefault, true)).get() ?? db.select().from(companyProfiles).orderBy(asc(companyProfiles.id)).limit(1).get();
  const cats = new Map(db.select().from(productCategories).all().map((cat) => [cat.id, cat]));
  const rows = ids.length ? db.select().from(products).where(inArray(products.id, ids)).all() : [];
  const productMap = new Map(rows.map((product) => [product.id, product]));
  const galleryRows = ids.length
    ? db
        .select({
          id: productImages.id,
          productId: productImages.productId,
          caption: productImages.caption,
          sortOrder: productImages.sortOrder,
          storedName: driveFiles.storedName,
          mimeType: driveFiles.mimeType,
          sizeBytes: driveFiles.sizeBytes,
          space: driveFiles.space,
          deletedAt: driveFiles.deletedAt,
        })
        .from(productImages)
        .innerJoin(driveFiles, eq(productImages.driveFileId, driveFiles.id))
        .where(inArray(productImages.productId, ids))
        .orderBy(asc(productImages.productId), asc(productImages.sortOrder), asc(productImages.id))
        .all()
    : [];
  const galleryByProduct = new Map<number, { dataUrl: string; caption: string }[]>();
  for (const row of galleryRows) {
    if (row.space !== 'public') {
      console.warn('[datasheet] skip image (non-public space): product#' + row.productId + ' · image#' + row.id);
      continue;
    }
    if (row.deletedAt) {
      console.warn('[datasheet] skip image (deleted drive file): product#' + row.productId + ' · image#' + row.id);
      continue;
    }
    if (row.sizeBytes > MAX_IMAGE_BYTES) {
      console.warn('[datasheet] skip image (>5MB): product#' + row.productId + ' · image#' + row.id);
      continue;
    }
    const dataUrl = readImageAsDataUrl(
      row.storedName,
      path.join(baseUploadDir(), row.storedName),
      'product#' + row.productId + ' · image#' + row.id,
      row.mimeType,
    );
    if (!dataUrl) continue;
    const list = galleryByProduct.get(row.productId) ?? [];
    list.push({ dataUrl, caption: row.caption });
    galleryByProduct.set(row.productId, list);
  }

  const items: DatasheetProduct[] = ids.flatMap((id) => {
    const p = productMap.get(id);
    if (!p) return [];
    const cat = p.categoryId !== null ? cats.get(p.categoryId) : undefined;
    const rawSpecs = parseJsonObject<Record<string, unknown>>(p.specsJson, {});
    const specs = Object.fromEntries(Object.entries(rawSpecs).map(([k, v]) => [k, String(v ?? '')]));
    const allImages: { dataUrl: string; caption: string }[] = [];
    const main = productMainImage(p.imagePath, 'product#' + p.id);
    if (main) allImages.push({ dataUrl: main, caption: '' });
    allImages.push(...(galleryByProduct.get(p.id) ?? []));
    const hero = allImages[0]?.dataUrl ?? null;
    return [{
      id: p.id,
      sku: p.sku,
      nameZh: p.nameZh,
      nameEn: p.nameEn,
      descZh: p.descZh,
      descEn: p.descEn,
      unit: p.unit,
      hsCode: p.hsCode,
      moq: p.moq,
      specs,
      fields: cat ? parseJsonArray<DatasheetSpecField>(cat.specFieldsJson, []) : [],
      categoryName: cat ? (language === 'zh' ? cat.name : cat.nameEn || cat.name) : '',
      imageDataUrl: hero,
      galleryItems: gallery ? allImages.slice(1, 4) : [],
    }];
  });
  return renderDatasheetHtml({
    language,
    paper,
    brand,
    gallery,
    products: items,
    title: opts.title,
    company: company
      ? {
          nameZh: company.nameZh,
          nameEn: company.nameEn,
          addressZh: company.addressZh,
          addressEn: company.addressEn,
          phone: company.phone,
          email: company.email,
          website: company.website,
        }
      : { nameZh: '', nameEn: '', addressZh: '', addressEn: '', phone: '', email: '', website: '' },
  });
}
