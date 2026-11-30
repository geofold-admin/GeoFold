import { Directory, File, Paths } from 'expo-file-system';

import { utf8Encode } from './bytes';
import { parseDetails } from './details';
import { centroid, pathLength, ringArea, ringPerimeter, type Position } from './geometry';
import type { ExportInput } from './project-data';
import { buildReferences } from './reference';
import { parseSchema, type FormField } from './types';
import { zip } from './zip';

/**
 * A project's data as an Excel workbook, and as KML / KMZ for Google Earth — the formats people
 * open on a laptop without GIS software. The shapefile package (project-data.ts) stays the one for
 * QGIS and ArcGIS; these carry the same records.
 *
 *   .xlsx  one sheet per kind: Surveys (one row per point, every form field a column, a Google Maps
 *          link per row), Features (points, lines and polygons drawn on the phone), Tracks.
 *   .kml   one folder per kind and layer, each point with its form values as a popup table and as
 *          ExtendedData (which ArcGIS and QGIS read back as attribute columns).
 *   .kmz   the same KML zipped as doc.kml — what Google Earth on a phone opens straight from a share.
 *
 * Coordinates are WGS 84 longitude/latitude, as everywhere else in the app. Photos are not
 * included; they stay on the server, and the web portal's export embeds them.
 */

export type ExportFormat = 'xlsx' | 'kml' | 'kmz';

export const FORMAT_INFO: Record<ExportFormat, { label: string; mimeType: string; uti: string }> = {
  xlsx: {
    label: 'Excel (.xlsx)',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    uti: 'org.openxmlformats.spreadsheetml.sheet',
  },
  kml: { label: 'Google Earth (.kml)', mimeType: 'application/vnd.google-earth.kml+xml', uti: 'com.google.earth.kml' },
  kmz: { label: 'Google Earth (.kmz)', mimeType: 'application/vnd.google-earth.kmz', uti: 'com.google.earth.kmz' },
};

type Cell = string | number | null;

/* ── shared records ─────────────────────────────────────────────────── */

interface PointRecord {
  ref: string | null;
  status: string;
  capturedAtUtc: string;
  latitude: number;
  longitude: number;
  accuracy: number | null;
  photos: number;
  note: string | null;
  details: Record<string, unknown>;
  id: string;
}

function surveyRecords(input: ExportInput): PointRecord[] {
  const references = buildReferences(input.surveys, () => input.project.name);
  const record = (
    s: { id: string; latitude: number; longitude: number; accuracyMeters: number | null; capturedAtUtc: string; detailsJson: string | null },
    status: string,
    ref: string | null,
    photos: number,
  ): PointRecord => {
    const details = parseDetails(s.detailsJson);
    return {
      ref,
      status,
      capturedAtUtc: s.capturedAtUtc,
      latitude: s.latitude,
      longitude: s.longitude,
      accuracy: s.accuracyMeters,
      photos,
      note: typeof details.catatan === 'string' ? details.catatan : null,
      details,
      id: s.id,
    };
  };
  return [
    ...input.surveys.map((s) => record(s, s.status || 'synced', references.get(s.id) ?? null, s.photos.length)),
    ...input.pending.map((i) => record(i, 'pending', null, (i.photoUri ? 1 : 0) + (i.extraPhotos?.length ?? 0))),
  ];
}

/** A form value as one cell: numbers stay numbers, switches read Yes/No. */
function cellOf(value: unknown): Cell {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

const pad = (n: number) => String(n).padStart(2, '0');

/** Local wall-clock time, the time the photo stamps show: `2026-11-28 19:13:05`. */
function localTime(iso: string | number): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

const round = (n: number, digits: number) => Math.round(n * 10 ** digits) / 10 ** digits;

/** Geometry fields the app writes into a feature's attributes; the sheets give them columns of their own. */
const GEOMETRY_KEYS = new Set(['length_m', 'area_m2', 'perim_m', 'lat', 'lon']);

/** Form fields in form order, then any other keys the points carry (fields since removed, drone data). */
function detailColumns(fields: FormField[], points: PointRecord[]): { key: string; label: string }[] {
  const columns = fields.map((f) => ({ key: f.key, label: f.label || f.key }));
  const seen = new Set([...columns.map((c) => c.key), 'catatan']);
  for (const p of points) {
    for (const key of Object.keys(p.details)) {
      if (seen.has(key)) continue;
      seen.add(key);
      columns.push({ key, label: key });
    }
  }
  return columns;
}

/* ── Excel ──────────────────────────────────────────────────────────── */

interface Sheet {
  name: string;
  headers: string[];
  rows: Cell[][];
}

/** XML 1.0 text: escaped, with the control characters it forbids removed. */
function xmlText(value: string): string {
  return value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function colLetter(index: number): string {
  let n = index + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/** Excel's cap on one cell's text. Longer would make the file fail to open. */
const MAX_CELL_CHARS = 32767;

function cellXml(ref: string, value: Cell): string {
  if (typeof value === 'number') return Number.isFinite(value) ? `<c r="${ref}"><v>${value}</v></c>` : `<c r="${ref}"/>`;
  if (value === null || value === '') return `<c r="${ref}"/>`;
  // Inline strings are always text: a value starting with "=" is never read as a formula.
  return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xmlText(value.slice(0, MAX_CELL_CHARS))}</t></is></c>`;
}

function sheetXml(sheet: Sheet): string {
  const all = [sheet.headers, ...sheet.rows];
  // Wide enough for the header and the longest of the first rows, within reason.
  const widths = sheet.headers.map((header, c) => {
    let longest = header.length;
    for (const row of sheet.rows.slice(0, 300)) longest = Math.max(longest, String(row[c] ?? '').length);
    return Math.min(60, Math.max(9, longest + 2));
  });
  const cols = widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('');
  const rows = all
    .map((row, r) => `<row r="${r + 1}">${row.map((v, c) => cellXml(`${colLetter(c)}${r + 1}`, v)).join('')}</row>`)
    .join('');
  const lastCol = colLetter(Math.max(0, sheet.headers.length - 1));
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    // The header row stays in view while scrolling a few hundred points.
    '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' +
    `<cols>${cols}</cols>` +
    `<sheetData>${rows}</sheetData>` +
    (sheet.rows.length ? `<autoFilter ref="A1:${lastCol}${all.length}"/>` : '') +
    '</worksheet>'
  );
}

/** A workbook of plain sheets, written as the ZIP of XML parts an .xlsx is. */
function workbook(sheets: Sheet[]): Uint8Array {
  const content =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    sheets
      .map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`)
      .join('') +
    '</Types>';

  // Autofilter ranges are also named in the workbook, the way Excel itself saves them.
  const filters = sheets
    .map((s, i) =>
      s.rows.length
        ? `<definedName name="_xlnm._FilterDatabase" localSheetId="${i}" hidden="1">'${s.name}'!$A$1:$${colLetter(Math.max(0, s.headers.length - 1))}$${s.rows.length + 1}</definedName>`
        : '',
    )
    .join('');
  const book =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    `<sheets>${sheets.map((s, i) => `<sheet name="${xmlText(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets>` +
    (filters ? `<definedNames>${filters}</definedNames>` : '') +
    '</workbook>';

  const bookRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    sheets
      .map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`)
      .join('') +
    '</Relationships>';

  return zip([
    { name: '[Content_Types].xml', data: utf8Encode(content) },
    {
      name: '_rels/.rels',
      data: utf8Encode(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
          '</Relationships>',
      ),
    },
    { name: 'xl/workbook.xml', data: utf8Encode(book) },
    { name: 'xl/_rels/workbook.xml.rels', data: utf8Encode(bookRels) },
    ...sheets.map((s, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: utf8Encode(sheetXml(s)) })),
  ]);
}

export function buildXlsx(input: ExportInput): Uint8Array {
  const fields = parseSchema(input.project.formSchema);
  const points = surveyRecords(input);
  const extra = detailColumns(fields, points);

  const surveys: Sheet = {
    name: 'Surveys',
    headers: [
      'Reference',
      'Status',
      'Captured (local)',
      'Captured (UTC)',
      'Latitude',
      'Longitude',
      'Accuracy (m)',
      'Photos',
      ...extra.map((c) => c.label),
      'Note',
      'Google Maps',
      'Survey ID',
    ],
    rows: points.map((p) => [
      p.ref,
      p.status,
      localTime(p.capturedAtUtc),
      p.capturedAtUtc,
      round(p.latitude, 7),
      round(p.longitude, 7),
      p.accuracy == null ? null : round(p.accuracy, 1),
      p.photos,
      ...extra.map((c) => cellOf(p.details[c.key])),
      p.note,
      `https://www.google.com/maps?q=${round(p.latitude, 7)},${round(p.longitude, 7)}`,
      p.id,
    ]),
  };

  const layerName = new Map(input.layers.map((l) => [l.id, l.name]));
  const attributeKeys: string[] = [];
  for (const f of input.features) {
    for (const key of Object.keys(f.attributes)) if (!GEOMETRY_KEYS.has(key) && !attributeKeys.includes(key)) attributeKeys.push(key);
  }
  const features: Sheet = {
    name: 'Features',
    headers: ['Name', 'Layer', 'Type', 'Latitude', 'Longitude', 'Vertices', 'Length (m)', 'Area (m²)', 'Created (local)', ...attributeKeys],
    rows: input.features.map((f) => {
      // A point's own position; the middle of a line or polygon.
      const at = f.kind === 'point' ? f.coordinates[0] : centroid(f.coordinates);
      const length = f.kind === 'line' ? pathLength(f.coordinates) : f.kind === 'polygon' ? ringPerimeter(f.coordinates) : null;
      const area = f.kind === 'polygon' ? ringArea(f.coordinates) : null;
      return [
        f.name,
        layerName.get(f.layerId) ?? '',
        f.kind,
        at ? round(at[1], 7) : null,
        at ? round(at[0], 7) : null,
        f.coordinates.length,
        length == null ? null : round(length, 2),
        area == null ? null : round(area, 2),
        localTime(f.createdAt),
        ...attributeKeys.map((k) => cellOf(f.attributes[k])),
      ];
    }),
  };

  const tracks: Sheet = {
    name: 'Tracks',
    headers: ['Name', 'Started (local)', 'Ended (local)', 'Points', 'Distance (m)'],
    rows: input.tracks.map((t) => [
      t.meta.name,
      localTime(t.meta.startedAt),
      t.meta.endedAt ? localTime(t.meta.endedAt) : null,
      t.points.length,
      round(t.meta.distanceM, 1),
    ]),
  };

  // Surveys always, so an empty project still opens on a sheet with its headers.
  return workbook([surveys, ...(features.rows.length ? [features] : []), ...(tracks.rows.length ? [tracks] : [])]);
}

/* ── KML / KMZ ──────────────────────────────────────────────────────── */

/** `#rrggbb` as KML's `aabbggrr`. */
function kmlColor(hex: string, alpha = 'ff'): string {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(hex);
  if (!m) return `${alpha}ffffff`;
  return `${alpha}${m[3]}${m[2]}${m[1]}`.toLowerCase();
}

const coords = (points: Position[]) => points.map((p) => `${p[0]},${p[1]},0`).join(' ');

/** A popup table, escaped as text rather than wrapped in CDATA, so a "]]>" in a note cannot end it. */
function describe(rows: [string, Cell][]): string {
  const filled = rows.filter(([, v]) => v !== null && v !== '');
  return xmlText(`<table>${filled.map(([k, v]) => `<tr><th align="left">${xmlText(k)}</th><td>${xmlText(String(v))}</td></tr>`).join('')}</table>`);
}

function extendedData(rows: [string, string, Cell][]): string {
  const filled = rows.filter(([, , v]) => v !== null && v !== '');
  if (!filled.length) return '';
  return `<ExtendedData>${filled
    .map(([name, label, v]) => `<Data name="${xmlText(name)}"><displayName>${xmlText(label)}</displayName><value>${xmlText(String(v))}</value></Data>`)
    .join('')}</ExtendedData>`;
}

/** GeoFold orange, the colour survey pins are everywhere else. */
const SURVEY_COLOR = '#f35d19';

export function buildKml(input: ExportInput): string {
  const fields = parseSchema(input.project.formSchema);
  const points = surveyRecords(input);
  const extra = detailColumns(fields, points);
  const out: string[] = [];

  out.push('<?xml version="1.0" encoding="UTF-8"?>');
  out.push('<kml xmlns="http://www.opengis.net/kml/2.2"><Document>');
  out.push(`<name>${xmlText(input.project.name)}</name>`);
  out.push(
    `<Style id="survey"><IconStyle><color>${kmlColor(SURVEY_COLOR)}</color><scale>1.1</scale>` +
      '<Icon><href>https://maps.google.com/mapfiles/kml/paddle/wht-blank.png</href></Icon></IconStyle></Style>',
  );
  out.push(
    '<Style id="survey-pending"><IconStyle><color>ff9e9e9e</color><scale>1.1</scale>' +
      '<Icon><href>https://maps.google.com/mapfiles/kml/paddle/wht-blank.png</href></Icon></IconStyle></Style>',
  );
  input.layers.forEach((layer, i) => {
    out.push(
      `<Style id="layer-${i}"><IconStyle><color>${kmlColor(layer.color)}</color>` +
        '<Icon><href>https://maps.google.com/mapfiles/kml/shapes/placemark_circle.png</href></Icon></IconStyle>' +
        `<LineStyle><color>${kmlColor(layer.color)}</color><width>3</width></LineStyle>` +
        `<PolyStyle><color>${kmlColor(layer.color, '59')}</color></PolyStyle></Style>`,
    );
  });
  out.push('<Style id="track"><LineStyle><color>ffbb7000</color><width>4</width></LineStyle></Style>');

  if (points.length) {
    out.push('<Folder><name>Survey points</name>');
    for (const p of points) {
      const values = extra.map((c) => [c.key, c.label, cellOf(p.details[c.key])] as [string, string, Cell]);
      const rows: [string, string, Cell][] = [
        ['status', 'Status', p.status],
        ['captured', 'Captured', localTime(p.capturedAtUtc)],
        ['lat', 'Latitude', round(p.latitude, 7)],
        ['lon', 'Longitude', round(p.longitude, 7)],
        ['accuracy_m', 'Accuracy (m)', p.accuracy == null ? null : round(p.accuracy, 1)],
        ['photos', 'Photos', p.photos],
        ...values,
        ['catatan', 'Note', p.note],
        ['survey_id', 'Survey ID', p.id],
      ];
      out.push(
        `<Placemark><name>${xmlText(p.ref ?? `Pending ${p.id.slice(0, 8)}`)}</name>` +
          `<styleUrl>#${p.status === 'pending' ? 'survey-pending' : 'survey'}</styleUrl>` +
          `<description>${describe(rows.map(([, label, v]) => [label, v]))}</description>` +
          extendedData(rows) +
          `<Point><coordinates>${p.longitude},${p.latitude},0</coordinates></Point></Placemark>`,
      );
    }
    out.push('</Folder>');
  }

  input.layers.forEach((layer, i) => {
    const inLayer = input.features.filter((f) => f.layerId === layer.id);
    const placemarks = inLayer
      .map((f) => {
        let geometry = '';
        if (f.kind === 'point' && f.coordinates.length >= 1) geometry = `<Point><coordinates>${coords([f.coordinates[0]])}</coordinates></Point>`;
        else if (f.kind === 'line' && f.coordinates.length >= 2)
          geometry = `<LineString><tessellate>1</tessellate><coordinates>${coords(f.coordinates)}</coordinates></LineString>`;
        else if (f.kind === 'polygon' && f.coordinates.length >= 3)
          // KML rings are closed: the first position again at the end.
          geometry = `<Polygon><outerBoundaryIs><LinearRing><coordinates>${coords([...f.coordinates, f.coordinates[0]])}</coordinates></LinearRing></outerBoundaryIs></Polygon>`;
        if (!geometry) return '';
        const attributes = Object.entries(f.attributes).map(([k, v]) => [k, k, cellOf(v)] as [string, string, Cell]);
        return (
          `<Placemark><name>${xmlText(f.name || layer.name)}</name><styleUrl>#layer-${i}</styleUrl>` +
          `<description>${describe(attributes.map(([, label, v]) => [label, v]))}</description>` +
          extendedData(attributes) +
          `${geometry}</Placemark>`
        );
      })
      .filter(Boolean);
    if (placemarks.length) out.push(`<Folder><name>${xmlText(layer.name)}</name>${placemarks.join('')}</Folder>`);
  });

  const tracks = input.tracks.filter((t) => t.points.length >= 2);
  if (tracks.length) {
    out.push('<Folder><name>Tracks</name>');
    for (const t of tracks) {
      const rows: [string, string, Cell][] = [
        ['started', 'Started', localTime(t.meta.startedAt)],
        ['ended', 'Ended', t.meta.endedAt ? localTime(t.meta.endedAt) : null],
        ['points', 'Points', t.points.length],
        ['dist_m', 'Distance (m)', round(t.meta.distanceM, 1)],
      ];
      out.push(
        `<Placemark><name>${xmlText(t.meta.name)}</name><styleUrl>#track</styleUrl>` +
          `<description>${describe(rows.map(([, label, v]) => [label, v]))}</description>${extendedData(rows)}` +
          `<LineString><tessellate>1</tessellate><coordinates>${coords(t.points.map((p) => [p[0], p[1]] as Position))}</coordinates></LineString>` +
          '</Placemark>',
      );
    }
    out.push('</Folder>');
  }

  out.push('</Document></kml>');
  return out.join('\n');
}

/** KML zipped as `doc.kml`, the name Google Earth looks for first inside a KMZ. */
export function buildKmz(input: ExportInput): Uint8Array {
  return zip([{ name: 'doc.kml', data: utf8Encode(buildKml(input)) }]);
}

/**
 * Copies a written export into a folder the surveyor picks. As application/octet-stream on
 * purpose: given a MIME type it does not map to the extension, Android's storage provider appends
 * one of its own and `x.kmz` arrives as `x.kmz.zip`.
 */
export async function saveFileToFolder(file: File): Promise<{ folder: string; name: string } | null> {
  let dir: Directory;
  try {
    dir = await Directory.pickDirectoryAsync();
  } catch {
    return null; // cancelled
  }
  const target = dir.createFile(file.name, 'application/octet-stream');
  target.write(await file.bytes());
  return { folder: decodeURIComponent(dir.uri.split('/').pop() ?? dir.uri), name: file.name };
}

/** Builds the chosen format and writes it to the cache, ready to share. */
export function writeExport(format: ExportFormat, input: ExportInput, baseName: string): File {
  const data = format === 'xlsx' ? buildXlsx(input) : format === 'kmz' ? buildKmz(input) : utf8Encode(buildKml(input));
  const dir = new Directory(Paths.cache, 'exports');
  if (!dir.exists) dir.create({ intermediates: true });
  const file = new File(dir, `${baseName}.${format}`);
  if (file.exists) file.delete();
  file.create();
  file.write(data);
  return file;
}
